import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { toJsonSchema } from '@langchain/core/utils/json_schema';

// This suite is only run by scripts/test-document-batch-lifecycle.ps1. It refuses any database
// outside the unique review_test_<uuid> database on the designated disposable PostgreSQL port.
const databaseUrl = new URL(process.env.DATABASE_URL ?? '');
assert.ok(['localhost', '127.0.0.1'].includes(databaseUrl.hostname));
assert.equal(databaseUrl.port, process.env.REVIEW_TEST_PORT ?? '');
assert.ok(['55432', '25432'].includes(databaseUrl.port));
assert.match(databaseUrl.pathname.slice(1), /^review_test_[a-f0-9]{32}$/u);

process.env.SECRET_ENCRYPTION_KEY = 'document-batch-lifecycle-disposable-test-key';

import { eq } from 'drizzle-orm';
import type { AiModelInfo, DocumentInfo, DocumentSourceRefs, SessionInfo } from '@rita-berenice/shared/domain';
import { closeDatabase, getDatabase } from '../db/postgresClient.js';
import {
  characters,
  documentBatchItems,
  documentBatchJobs,
  documents,
  profiles,
  sessions,
  users,
} from '../db/schema.js';
import { credentialStore } from '../store/credentialStore.js';
import { buildDocumentDraft } from '../store/documentStore.js';
import { stopDurableBackgroundWorkers } from '../util/durableBackgroundQueue.js';
import { documentBatchService } from './documentBatchService.js';
import { runDocumentBatchWorkerTick, type DocumentBatchWorkerDependencies } from './documentBatchService.js';
import { generatedDocumentSchema } from './documentGenerationService.js';
import type { ProviderBatchClient, DocumentBatchRequest } from './documentBatchProvider.js';

const now = () => new Date().toISOString();
const sourceRefs: DocumentSourceRefs = { chatTurnIds: [], loreIds: [], historyIds: [], recapIds: [], documentIds: [] };
const model: AiModelInfo = {
  platform: 'direct',
  provider: 'openai',
  model: 'gpt-5.6-luna',
  maxTokens: 512,
  temperature: 0.2,
};

interface Fixture {
  userId: string;
  otherUserId: string;
  characterId: string;
  sessionId: string;
  session: SessionInfo;
}

const fixture = async (): Promise<Fixture> => {
  const db = getDatabase();
  const stamp = now();
  const userId = `batch-user-${randomUUID()}`;
  const otherUserId = `batch-other-${randomUUID()}`;
  const characterId = `batch-character-${randomUUID()}`;
  const sessionId = `batch-session-${randomUUID()}`;
  for (const id of [userId, otherUserId]) {
    await db.insert(users).values({
      userId: id,
      email: `${id}@example.invalid`,
      showName: id,
      data: {} as never,
      createdAt: stamp,
      updatedAt: stamp,
    });
  }
  await db
    .insert(characters)
    .values({ characterId, userId, showName: characterId, data: {} as never, createdAt: stamp, updatedAt: stamp });
  const session = { sessionId, userId, characterId, profileId: '', status: 'active' } as SessionInfo;
  await db.insert(sessions).values({
    sessionId,
    userId,
    characterId,
    profileId: '',
    status: 'active',
    data: session,
    createdAt: stamp,
    updatedAt: stamp,
  });
  await db.insert(profiles).values({
    profileId: `profile-${sessionId}`,
    sessionId,
    userId,
    showName: 'Synthetic profile',
    data: {} as never,
    createdAt: stamp,
    updatedAt: stamp,
  });
  await credentialStore.storeUserApiKeys(userId, { openaiApiKey: 'test-only-fake-key' });
  return { userId, otherUserId, characterId, sessionId, session };
};

const createInput = (
  f: Fixture,
  clientRequestId = randomUUID(),
  operation: 'generate' | 'rewrite' = 'generate',
  originalDocument?: DocumentInfo,
) => ({
  operation,
  userId: f.userId,
  session: f.session,
  clientRequestId,
  aiModelInfo: model,
  promptMessages: [
    { role: 'system' as const, content: 'Generate one test document.' },
    { role: 'user' as const, content: 'Write a document.' },
  ],
  inputSnapshot:
    operation === 'generate'
      ? { requestText: 'Write a test document.' }
      : { editInstruction: 'Revise the draft.', expectedRevision: originalDocument?.revision ?? 1 },
  sourceRefs,
  retrievalEnabled: false,
  originalDocument,
});

const generated = (title: string, body: string) =>
  JSON.stringify({
    title,
    body,
    documentKind: 'letter',
    issuer: null,
    viewpoint: null,
    claimMode: 'statement',
    eventKey: null,
    timelineOrder: null,
    inWorldTime: null,
    includesInventedDetails: false,
  });

type Reply = { status: string; results?: unknown[]; error?: unknown; raw?: unknown };
const providerHarness = (options: {
  retrieve: (externalId: string) => Promise<Reply> | Reply;
  submit?: (batchId: string, requests: DocumentBatchRequest[]) => Promise<{ externalId: string; raw: unknown }>;
  reconcile?: ProviderBatchClient['reconcile'];
}) => {
  const submissions: Array<{ batchId: string; requests: DocumentBatchRequest[] }> = [];
  let submitCount = 0;
  let reconcileCount = 0;
  const provider: ProviderBatchClient = {
    preflight: async () => undefined,
    submit: async (batchId, requests) => {
      submitCount += 1;
      submissions.push({ batchId, requests });
      if (options.submit) return options.submit(batchId, requests);
      return { externalId: `provider-${batchId}`, raw: { id: `provider-${batchId}` } };
    },
    retrieve: async (externalId) => options.retrieve(externalId),
    reconcile: async (batchId, itemIds, createdAt) => {
      reconcileCount += 1;
      return options.reconcile ? options.reconcile(batchId, itemIds, createdAt) : { status: 'unresolved', raw: null };
    },
  };
  const deps: DocumentBatchWorkerDependencies = {
    providerFactory: async () => provider,
    withEvidence: async (_input, operation) => operation(),
    withWireEvidence: async (_input, operation) => operation(),
    recordRequest: async () => undefined,
    recordResponse: async () => undefined,
  };
  return {
    deps,
    provider,
    submissions,
    get submitCount() {
      return submitCount;
    },
    get reconcileCount() {
      return reconcileCount;
    },
  };
};

const outputFor = (itemId: string, title: string, body: string) => ({
  custom_id: itemId,
  response: { body: { choices: [{ message: { content: generated(title, body) } }] } },
});

const makeOriginalDraft = (f: Fixture, documentId: string): DocumentInfo =>
  buildDocumentDraft(
    {
      userId: f.userId,
      sessionId: f.sessionId,
      characterId: f.characterId,
      origin: 'manual',
      title: 'Original title',
      body: 'Original body',
      documentKind: 'letter',
      issuer: 'Author',
      viewpoint: 'Author',
      claimMode: 'statement',
      eventKey: undefined,
      timelineOrder: undefined,
      inWorldTime: undefined,
      groundingMode: 'grounded',
      requestText: 'Original request',
      sourceRefs,
      modelName: 'fixture-model',
      promptVersion: 'fixture',
      retrievalEnabled: false,
    },
    documentId,
  );

describe('document batch service lifecycle against disposable PostgreSQL', { concurrency: false }, () => {
  const originalFetch = globalThis.fetch;
  before(() => {
    // Creation must persist intent without letting this module's production queue race the explicit ticks below.
    stopDurableBackgroundWorkers();
    // Service preflight is a read-only model GET; intercept every URL so tests cannot reach a real provider.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ id: model.model }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    await closeDatabase();
  });

  it('replays the same client intent and submits once; a second owner cannot read the batch', async () => {
    const f = await fixture();
    const intent = createInput(f, randomUUID());
    const first = await documentBatchService.create(intent);
    const [storedParent] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, first.batchId));
    const [storedItem] = await getDatabase()
      .select()
      .from(documentBatchItems)
      .where(eq(documentBatchItems.batchId, first.batchId));
    assert.equal(storedParent?.sessionId, intent.session.sessionId);
    assert.equal(storedParent?.operation, intent.operation);
    assert.equal(storedParent?.platform, intent.aiModelInfo.platform);
    assert.equal(storedParent?.provider, intent.aiModelInfo.provider);
    assert.equal(storedParent?.model, intent.aiModelInfo.model);
    assert.deepEqual(
      { ...(storedItem?.inputSnapshot as object), sourceFence: undefined, sessionInputFingerprint: undefined },
      {
        ...intent.inputSnapshot,
        characterId: intent.session.characterId,
        retrievalEnabled: intent.retrievalEnabled,
        temperature: intent.aiModelInfo.temperature,
        sourceFence: undefined,
        sessionInputFingerprint: undefined,
      },
    );
    assert.deepEqual(storedItem?.promptSnapshot, intent.promptMessages);
    assert.deepEqual(storedItem?.sourceRefsSnapshot, intent.sourceRefs);
    assert.deepEqual(storedItem?.schemaSnapshot, toJsonSchema(generatedDocumentSchema as any));
    const replay = await documentBatchService.create(intent);
    assert.equal(replay.batchId, first.batchId);
    assert.equal(
      (await getDatabase().select().from(documentBatchJobs).where(eq(documentBatchJobs.userId, f.userId))).length,
      1,
    );
    await assert.rejects(documentBatchService.get(first.batchId, f.otherUserId), (error: any) => error?.status === 404);

    const harness = providerHarness({ retrieve: () => ({ status: 'processing' }) });
    await runDocumentBatchWorkerTick({ batchId: first.batchId, sequence: 0 }, harness.deps);
    assert.equal(harness.submitCount, 1);
    assert.equal(harness.submissions[0]?.requests.length, 1);
    const [parent] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, first.batchId));
    assert.equal(parent?.status, 'submitted');
    assert.equal(parent?.workerSequence, 1);
  });

  it('lists owner/session failures and keeps acknowledgement durable and idempotent', async () => {
    const f = await fixture();
    const failed = await documentBatchService.create(createInput(f));
    const failedHarness = providerHarness({
      retrieve: () => ({ status: 'failed', error: { message: 'private provider payload' } }),
    });
    await runDocumentBatchWorkerTick({ batchId: failed.batchId, sequence: 0 }, failedHarness.deps);
    await runDocumentBatchWorkerTick({ batchId: failed.batchId, sequence: 1 }, failedHarness.deps);
    const entries = await documentBatchService.listFailures(f.userId, f.sessionId);
    assert.equal(entries.failures.length, 1);
    assert.equal(entries.failures[0]?.requestText, 'Write a test document.');
    assert.equal(entries.failures[0]?.model, model.model);
    assert.equal(JSON.stringify(entries).includes('private provider payload'), false);
    assert.deepEqual((await documentBatchService.listFailures(f.otherUserId, f.sessionId)).failures, []);
    assert.deepEqual((await documentBatchService.listFailures(f.userId, 'other-session')).failures, []);

    await documentBatchService.acknowledgeFailures([failed.batchId], f.otherUserId, f.sessionId);
    await documentBatchService.acknowledgeFailures([failed.batchId], f.userId, 'other-session');
    let [parent] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, failed.batchId));
    assert.equal(parent?.notificationAcknowledgedAt, null);
    await documentBatchService.acknowledgeFailures([failed.batchId], f.userId, f.sessionId);
    [parent] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, failed.batchId));
    const firstAcknowledgement = parent?.notificationAcknowledgedAt;
    assert.ok(firstAcknowledgement);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await documentBatchService.acknowledgeFailures([failed.batchId], f.userId, f.sessionId);
    [parent] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, failed.batchId));
    assert.equal(parent?.notificationAcknowledgedAt, firstAcknowledgement);
    const retained = await documentBatchService.listFailures(f.userId, f.sessionId);
    assert.equal(retained.failures.length, 1);
    assert.equal(retained.failures[0]?.notificationAcknowledgedAt, firstAcknowledgement);

    const queued = await documentBatchService.create(createInput(f));
    await documentBatchService.acknowledgeFailures([queued.batchId], f.userId, f.sessionId);
    assert.equal((await documentBatchService.get(queued.batchId, f.userId)).notificationAcknowledgedAt, undefined);

    const completed = await documentBatchService.create(createInput(f));
    const successHarness = providerHarness({
      retrieve: () => {
        const itemId = successHarness.submissions[0]?.requests[0]?.itemId;
        return { status: 'completed', results: itemId ? [outputFor(itemId, 'Successful', 'saved separately')] : [] };
      },
    });
    await runDocumentBatchWorkerTick({ batchId: completed.batchId, sequence: 0 }, successHarness.deps);
    await runDocumentBatchWorkerTick({ batchId: completed.batchId, sequence: 1 }, successHarness.deps);
    assert.deepEqual(
      (await documentBatchService.listFailures(f.userId, f.sessionId)).failures.map((item) => item.batchId),
      [failed.batchId],
    );
  });

  it('paginates equal-time terminal failures without dropping items across a cursor boundary', async () => {
    const f = await fixture();
    const db = getDatabase();
    const stamp = now();
    const batches = Array.from({ length: 52 }, () => randomUUID());
    await db.insert(documentBatchJobs).values(
      batches.map((batchId) => ({
        batchId,
        userId: f.userId,
        sessionId: f.sessionId,
        operation: 'generate',
        platform: model.platform,
        provider: model.provider,
        model: model.model,
        status: 'failed',
        clientRequestId: randomUUID(),
        externalBatchId: null,
        workerSequence: 0,
        retryDisposition: 'none',
        failureKind: 'provider_terminal',
        terminalAt: stamp,
        errorSummary: null,
        modelSnapshot: model,
        createdAt: stamp,
        updatedAt: stamp,
      })),
    );
    await db.insert(documentBatchItems).values(
      batches.map((batchId) => ({
        itemId: randomUUID(),
        batchId,
        status: 'failed',
        promptSnapshot: [{ role: 'system', content: 'private' }],
        schemaSnapshot: {},
        inputSnapshot: { requestText: 'Original request.', privateEvidence: 'not public' },
        sourceRefsSnapshot: sourceRefs,
        originalDocumentId: null,
        originalRevision: null,
        failureKind: 'provider_terminal',
        errorSummary: 'private detail',
        createdAt: stamp,
        updatedAt: stamp,
      })),
    );
    const first = await documentBatchService.listFailures(f.userId, f.sessionId);
    assert.equal(first.failures.length, 50);
    assert.ok(first.nextCursor);
    const split = first.nextCursor.lastIndexOf('~');
    const second = await documentBatchService.listFailures(f.userId, f.sessionId, {
      createdAt: first.nextCursor.slice(0, split),
      batchId: first.nextCursor.slice(split + 1),
    });
    assert.equal(second.failures.length, 2);
    assert.equal(second.nextCursor, undefined);
    assert.deepEqual(
      [...first.failures, ...second.failures].map((failure) => failure.batchId),
      batches.sort((left, right) => (right < left ? -1 : right > left ? 1 : 0)),
    );
    assert.equal(JSON.stringify(first).includes('private'), false);
  });

  it('does not resubmit after a lost submit response and keeps provider reconciliation explicit', async () => {
    const f = await fixture();
    const accepted = await documentBatchService.create(createInput(f));
    const harness = providerHarness({
      submit: async () => {
        throw new Error('connection dropped after provider acceptance');
      },
      retrieve: () => ({ status: 'processing' }),
    });
    await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 0 }, harness.deps);
    let [parent] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, accepted.batchId));
    assert.equal(parent?.status, 'submission_unknown');
    assert.equal(parent?.failureKind, 'submission_unknown');
    await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: parent!.workerSequence }, harness.deps);
    [parent] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, accepted.batchId));
    assert.equal(parent?.status, 'submission_unknown');
    assert.equal(harness.submitCount, 1);
    assert.equal(harness.reconcileCount, 1);
  });

  it('reconciles only a completed exact full ID set and applies the matched output once', async () => {
    const f = await fixture();
    const accepted = await documentBatchService.create(createInput(f));
    const [first] = await getDatabase()
      .select()
      .from(documentBatchItems)
      .where(eq(documentBatchItems.batchId, accepted.batchId));
    assert.ok(first);
    const secondId = randomUUID();
    await getDatabase().insert(documentBatchItems).values({
      itemId: secondId,
      batchId: accepted.batchId,
      status: 'queued',
      promptSnapshot: first.promptSnapshot,
      schemaSnapshot: first.schemaSnapshot,
      inputSnapshot: first.inputSnapshot,
      sourceRefsSnapshot: first.sourceRefsSnapshot,
      originalDocumentId: null,
      originalRevision: null,
      failureKind: 'none',
      createdAt: now(),
      updatedAt: now(),
    });
    const expected = [first.itemId, secondId].sort();
    const harness = providerHarness({
      submit: async () => {
        throw new Error('response lost after accept');
      },
      reconcile: async (_batchId, itemIds) => {
        assert.deepEqual([...itemIds].sort(), expected);
        return {
          status: 'matched',
          externalId: 'recovered-openrouter-batch',
          results: [
            outputFor(secondId, 'Recovered second', 'second recovered body'),
            outputFor(first.itemId, 'Recovered first', 'first recovered body'),
          ],
          raw: { id: 'recovered-openrouter-batch' },
        };
      },
      retrieve: () => {
        throw new Error('captured completed results should be applied without a second provider read');
      },
    });
    await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 0 }, harness.deps);
    const afterSubmit = await getDatabase().query.documentBatchJobs.findFirst({
      where: eq(documentBatchJobs.batchId, accepted.batchId),
    });
    await runDocumentBatchWorkerTick(
      { batchId: accepted.batchId, sequence: afterSubmit!.workerSequence },
      harness.deps,
    );
    let [parent] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, accepted.batchId));
    assert.equal(parent?.status, 'completed');
    assert.equal(parent?.externalBatchId, 'recovered-openrouter-batch');
    assert.equal(parent?.errorSummary, null);
    assert.equal(harness.submitCount, 1);
    await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 0 }, harness.deps);
    await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 0 }, harness.deps);
    [parent] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, accepted.batchId));
    assert.equal(parent?.status, 'completed');
    assert.equal(harness.submitCount, 1);
    const items = await getDatabase()
      .select()
      .from(documentBatchItems)
      .where(eq(documentBatchItems.batchId, accepted.batchId));
    assert.equal(items.filter((item) => item.status === 'completed' && item.appliedDocumentId).length, 2);
    assert.equal((await getDatabase().select().from(documents).where(eq(documents.sessionId, f.sessionId))).length, 2);
  });

  it('resumes persisted poll ticks for two jobs without one processing job blocking the other', async () => {
    const f = await fixture();
    const first = await documentBatchService.create(createInput(f));
    const second = await documentBatchService.create(createInput(f));
    const polls = new Map<string, number>();
    const harness = providerHarness({
      retrieve: (externalId) => {
        const count = (polls.get(externalId) ?? 0) + 1;
        polls.set(externalId, count);
        if (externalId === `provider-${first.batchId}` && count === 1) return { status: 'processing' };
        const itemId = harness.submissions.find((submission) => `provider-${submission.batchId}` === externalId)
          ?.requests[0]?.itemId;
        return {
          status: 'completed',
          results: itemId ? [outputFor(itemId, `Result ${externalId}`, `body ${externalId}`)] : [],
        };
      },
    });

    await runDocumentBatchWorkerTick({ batchId: first.batchId, sequence: 0 }, harness.deps);
    await runDocumentBatchWorkerTick({ batchId: second.batchId, sequence: 0 }, harness.deps);
    await runDocumentBatchWorkerTick({ batchId: first.batchId, sequence: 1 }, harness.deps);
    let [waiting] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, first.batchId));
    assert.equal(waiting?.status, 'processing');
    assert.equal(waiting?.workerSequence, 2);
    await runDocumentBatchWorkerTick({ batchId: second.batchId, sequence: 1 }, harness.deps);
    let [progressed] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, second.batchId));
    assert.equal(progressed?.status, 'completed');
    await runDocumentBatchWorkerTick({ batchId: first.batchId, sequence: 2 }, harness.deps);
    [waiting] = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, first.batchId));
    assert.equal(waiting?.status, 'completed');
    assert.equal(polls.get(`provider-${first.batchId}`), 2);
    assert.equal(polls.get(`provider-${second.batchId}`), 1);
  });

  it('retains successful output from an expired provider job, maps unordered item identities, and applies once under duplicate ticks', async () => {
    const f = await fixture();
    const accepted = await documentBatchService.create(createInput(f));
    const db = getDatabase();
    const [firstItem] = await db
      .select()
      .from(documentBatchItems)
      .where(eq(documentBatchItems.batchId, accepted.batchId));
    assert.ok(firstItem);
    const secondItemId = randomUUID();
    const missingItemId = randomUUID();
    const stamp = now();
    for (const [itemId, requestText] of [
      [secondItemId, 'Second item.'],
      [missingItemId, 'Missing item.'],
    ] as const) {
      await db.insert(documentBatchItems).values({
        itemId,
        batchId: accepted.batchId,
        status: 'queued',
        promptSnapshot: firstItem.promptSnapshot,
        schemaSnapshot: firstItem.schemaSnapshot,
        inputSnapshot: { ...(firstItem.inputSnapshot as object), requestText },
        sourceRefsSnapshot: firstItem.sourceRefsSnapshot,
        originalDocumentId: null,
        originalRevision: null,
        failureKind: 'none',
        createdAt: stamp,
        updatedAt: stamp,
      });
    }
    const harness = providerHarness({
      retrieve: () => ({
        status: 'expired',
        // Deliberately reverse provider order and omit one item: successful paid results must survive.
        results: [
          outputFor(secondItemId, 'Second result', 'second body'),
          outputFor(firstItem.itemId, 'First result', 'first body'),
        ],
        raw: { status: 'expired', outputAvailable: true },
      }),
    });
    await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 0 }, harness.deps);
    assert.deepEqual(
      harness.submissions[0]?.requests.map((request) => request.itemId).sort(),
      [firstItem.itemId, secondItemId, missingItemId].sort(),
    );
    await Promise.all([
      runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 1 }, harness.deps),
      runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 1 }, harness.deps),
    ]);
    const items = await db.select().from(documentBatchItems).where(eq(documentBatchItems.batchId, accepted.batchId));
    const successful = items.find((item) => item.itemId === firstItem.itemId);
    const second = items.find((item) => item.itemId === secondItemId);
    const missing = items.find((item) => item.itemId === missingItemId);
    assert.equal(successful?.status, 'completed');
    assert.equal(second?.status, 'completed');
    assert.ok(successful?.appliedDocumentId);
    assert.ok(second?.appliedDocumentId);
    assert.equal(
      successful?.appliedDocumentId,
      `${f.sessionId}_${firstItem.itemId.replace(/[^a-zA-Z0-9]/gu, '').slice(0, 8)}_document`,
    );
    assert.equal(
      second?.appliedDocumentId,
      `${f.sessionId}_${secondItemId.replace(/[^a-zA-Z0-9]/gu, '').slice(0, 8)}_document`,
    );
    assert.equal(missing?.status, 'failed');
    assert.equal(missing?.failureKind, 'provider_terminal');
    const [saved] = await db.select().from(documents).where(eq(documents.documentId, successful!.appliedDocumentId!));
    assert.equal(saved?.data.body, 'first body');
    const [savedSecond] = await db.select().from(documents).where(eq(documents.documentId, second!.appliedDocumentId!));
    assert.equal(savedSecond?.data.body, 'second body');
    assert.equal((await db.select().from(documents).where(eq(documents.sessionId, f.sessionId))).length, 2);
    const [parent] = await db.select().from(documentBatchJobs).where(eq(documentBatchJobs.batchId, accepted.batchId));
    assert.equal(parent?.status, 'partial');
    assert.equal(parent?.retryDisposition, 'none');
    const history = await documentBatchService.listFailures(f.userId, f.sessionId);
    assert.deepEqual(
      history.failures.filter((failure) => failure.batchId === accepted.batchId).map((failure) => failure.itemId),
      [missingItemId],
    );
    await documentBatchService.acknowledgeFailures([accepted.batchId], f.userId, f.sessionId);
    const retained = (await documentBatchService.listFailures(f.userId, f.sessionId)).failures.find(
      (failure) => failure.batchId === accepted.batchId,
    );
    assert.equal(retained?.itemId, missingItemId);
    assert.ok(retained?.notificationAcknowledgedAt);
  });

  it('keeps successful output when the provider cancels a batch', async () => {
    const f = await fixture();
    const accepted = await documentBatchService.create(createInput(f));
    const [item] = await getDatabase()
      .select()
      .from(documentBatchItems)
      .where(eq(documentBatchItems.batchId, accepted.batchId));
    assert.ok(item);
    const harness = providerHarness({
      retrieve: () => ({
        status: 'cancelled',
        results: [outputFor(item.itemId, 'Recovered result', 'retained after cancellation')],
      }),
    });
    await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 0 }, harness.deps);
    await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 1 }, harness.deps);
    const [applied] = await getDatabase()
      .select()
      .from(documentBatchItems)
      .where(eq(documentBatchItems.itemId, item.itemId));
    assert.equal(applied?.status, 'completed');
    assert.ok(applied?.appliedDocumentId);
    const [document] = await getDatabase()
      .select()
      .from(documents)
      .where(eq(documents.documentId, applied!.appliedDocumentId!));
    assert.equal(document?.data.body, 'retained after cancellation');
    const status = await documentBatchService.get(accepted.batchId, f.userId);
    assert.equal(status.status, 'completed');
    assert.equal(status.completedCount, 1);
  });

  it('fences stale, deleted, and transferred rewrite sources without overwriting them', async (t) => {
    for (const mode of ['revision', 'deleted', 'ownership'] as const) {
      await t.test(`source ${mode}`, async () => {
        const f = await fixture();
        const documentId = `rewrite-${randomUUID()}`;
        const original = makeOriginalDraft(f, documentId);
        const stamp = now();
        await getDatabase().insert(documents).values({
          documentId,
          userId: f.userId,
          sessionId: f.sessionId,
          characterId: f.characterId,
          origin: 'manual',
          status: 'draft',
          retrievalEnabled: false,
          data: original,
          createdAt: original.createdAt,
          updatedAt: original.updatedAt,
        });
        const accepted = await documentBatchService.create(createInput(f, randomUUID(), 'rewrite', original));
        const harness = providerHarness({ retrieve: () => ({ status: 'completed', results: [] }) });
        await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 0 }, harness.deps);
        if (mode === 'revision') {
          await getDatabase()
            .update(documents)
            .set({ data: { ...original, revision: 2, body: 'newer body' }, updatedAt: stamp })
            .where(eq(documents.documentId, documentId));
        } else if (mode === 'deleted') {
          await getDatabase().delete(documents).where(eq(documents.documentId, documentId));
        } else {
          await getDatabase()
            .update(documents)
            .set({ userId: f.otherUserId })
            .where(eq(documents.documentId, documentId));
        }
        const resultHarness = providerHarness({
          retrieve: () => ({
            status: 'completed',
            results: [outputFor(harness.submissions[0]?.requests[0]?.itemId ?? '', 'Rewritten', 'provider body')],
          }),
        });
        // The submitted external id is persisted. Use the same provider transcript on the completion tick.
        await runDocumentBatchWorkerTick({ batchId: accepted.batchId, sequence: 1 }, resultHarness.deps);
        const [item] = await getDatabase()
          .select()
          .from(documentBatchItems)
          .where(eq(documentBatchItems.batchId, accepted.batchId));
        assert.equal(item?.status, 'failed');
        if (mode === 'revision') assert.equal(item?.failureKind, 'source_stale');
        assert.equal(item?.appliedDocumentId, null);
        assert.equal(
          (await getDatabase().select().from(documents).where(eq(documents.sessionId, f.sessionId))).length,
          mode === 'deleted' ? 0 : 1,
        );
        if (mode === 'revision') {
          const [current] = await getDatabase().select().from(documents).where(eq(documents.documentId, documentId));
          assert.equal(current?.data.body, 'newer body');
        }
      });
    }
  });
});
