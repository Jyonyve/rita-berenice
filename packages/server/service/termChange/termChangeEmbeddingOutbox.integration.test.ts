import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { closeDatabase, getDatabase } from '../../db/postgresClient.js';
import { backgroundJobs } from '../../db/schema.js';
import { assertDisposableReviewDatabase } from '../../util/reviewTestDatabase.js';
import { recoverTermChangeRun, type TermChangeRecoveryDeps } from './termChangeService.js';
import {
  chatTurnOutboxEntry,
  createTermChangeRunInput,
  readTermChangeEmbeddingOutbox,
  type TermChangeEmbeddingOutboxEntry,
} from './termChangeEmbeddingOutbox.js';
import type { TermChangeRequest } from '@rita-berenice/shared/domain';

const enabled = Boolean(process.env.DATABASE_URL && process.env.REVIEW_TEST_PORT);
if (enabled) assertDisposableReviewDatabase('term-change embedding outbox integration suite');
const db = enabled ? getDatabase() : undefined;
const jobId = `review-term-change-outbox-${randomUUID()}`;
const originalFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = async () => {
    throw new Error('Unexpected provider access in synthetic test');
  };
});

after(async () => {
  globalThis.fetch = originalFetch;
  if (!enabled) return;
  await db!.delete(backgroundJobs).where(eq(backgroundJobs.jobId, jobId));
  await closeDatabase();
});

test(
  'a committed correction retains its exact embedding intent across enqueue failure and recovery',
  { skip: !enabled },
  async () => {
    assert.ok(db);
    const request: TermChangeRequest = {
      operation: 'delete',
      characterId: 'fixture-character',
      koreanTerm: '예시',
      includeSessionScopes: false,
      includeLore: false,
      includeAuthoritativeSourceText: false,
      allowPaidReembed: false,
      maxPaidEmbeddingCalls: 0,
      maxFieldUpdates: 1,
      confirmNotAProperNoun: true,
    };
    const entry: TermChangeEmbeddingOutboxEntry = {
      sourceType: 'recap',
      sourceId: `fixture-recap-${randomUUID()}`,
      expectedSourceUpdatedAt: '2026-11-06T00:00:00.000Z',
      userId: 'fixture-user',
      characterId: 'fixture-character',
      sessionId: 'fixture-session',
      content: '수정된 factual recap',
      metadata: { type: 'factual', recapId: 'fixture-recap' },
    };
    const runInput = JSON.parse(
      JSON.stringify(
        createTermChangeRunInput({
          planId: 'fixture-plan',
          requestedBy: 'fixture-operator',
          request,
          groups: { recap_content: 1 },
          indexRebuilds: [],
          reembeds: [entry],
        }),
      ),
    );
    await db.insert(backgroundJobs).values({
      jobId,
      kind: 'term-change',
      status: 'running',
      input: runInput,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    let enqueueAttempts = 0;
    const queued: TermChangeEmbeddingOutboxEntry[] = [];
    const deps: TermChangeRecoveryDeps = {
      listOpenRuns: async () => [],
      plan: async () => ({ preview: {} as never, mutations: [] }),
      applyPlan: async () => ({
        reembedQueued: [],
        indexRebuildQueued: { queued: [], alreadyCompleted: [], skipped: [] },
      }),
      enqueueIndexRebuilds: async () => ({ queued: [], alreadyCompleted: [], skipped: [] }),
      enqueueEmbeddingOutbox: async (entries) => {
        enqueueAttempts += 1;
        if (enqueueAttempts === 1) throw new Error('simulated queue unavailable after source commit');
        queued.push(...entries);
        return entries.map((item) => item.sourceId);
      },
      complete: async (id, result) => {
        await db!
          .update(backgroundJobs)
          .set({ status: 'completed', result, updatedAt: new Date().toISOString() })
          .where(eq(backgroundJobs.jobId, id));
      },
      recordError: async (id, error) => {
        await db!
          .update(backgroundJobs)
          .set({ error, updatedAt: new Date().toISOString() })
          .where(eq(backgroundJobs.jobId, id));
      },
    };

    const [persisted] = await db
      .select({ input: backgroundJobs.input })
      .from(backgroundJobs)
      .where(eq(backgroundJobs.jobId, jobId));
    const parsed = readTermChangeEmbeddingOutbox(persisted!.input);
    assert.deepEqual(parsed.problems, []);
    assert.deepEqual(
      parsed.entries,
      [entry],
      'the exact content, owner and source version survive the JSONB transaction record',
    );

    const first = await recoverTermChangeRun({ jobId, input: persisted!.input }, deps);
    assert.equal(first.status, 'failed');
    assert.match(first.error ?? '', /simulated queue unavailable/);
    const [afterFailure] = await db.select().from(backgroundJobs).where(eq(backgroundJobs.jobId, jobId));
    assert.equal(afterFailure!.status, 'running', 'failed delivery leaves the durable intent open for retry');
    assert.equal(afterFailure!.error, 'simulated queue unavailable after source commit');

    const second = await recoverTermChangeRun({ jobId, input: afterFailure!.input }, deps);
    assert.equal(second.status, 'completed');
    assert.equal(second.reembedQueued, 1);
    assert.deepEqual(queued, [entry], 'recovery enqueues the original source-version intent without replanning');
    const [completed] = await db.select().from(backgroundJobs).where(eq(backgroundJobs.jobId, jobId));
    assert.equal(completed!.status, 'completed');
  },
);

test('malformed durable embedding intents are reported rather than silently discarded', () => {
  const parsed = readTermChangeEmbeddingOutbox({
    reembeds: [{ sourceType: 'chat', sourceId: 'turn-without-version' }],
  });
  assert.deepEqual(parsed.entries, []);
  assert.equal(parsed.problems.length, 1);
});

test('chat correction outbox content is derived from the corrected turn and carries its exact source version', () => {
  const updatedAt = '2026-11-06T01:02:03.000Z';
  const turn = {
    type: 'turn',
    chatTurnId: 'turn-fixture',
    sessionId: 'session-fixture',
    userId: 'user-fixture',
    characterId: 'character-fixture',
    profileId: 'profile-fixture',
    sequence: 7,
    createdAt: updatedAt,
    updatedAt,
    keywordList: [],
    topicList: [],
    entityList: [],
    actionList: [],
    flagList: [],
    relationshipShiftList: [],
    userEmotion: { primary: 'neutral', intensity: 0, nuanceList: [] },
    characterEmotion: { primary: 'neutral', intensity: 0, nuanceList: [] },
    loreReferenceList: [],
    historyReferenceList: [],
    request: { showName: 'User', actionKind: undefined, entries: [{ type: 'dialogue', prompt: 'corrected request' }] },
    response: { showName: 'Character', entries: [{ type: 'dialogue', prompt: 'corrected answer' }] },
  } as never;
  const entry = chatTurnOutboxEntry({
    chatTurnId: 'turn-fixture',
    sessionId: 'session-fixture',
    userId: 'user-fixture',
    characterId: 'character-fixture',
    updatedAt,
    data: turn,
  });
  assert.equal(entry.sourceType, 'chat');
  assert.equal(entry.expectedSourceUpdatedAt, updatedAt);
  assert.match(entry.content, /corrected request/);
  assert.match(entry.content, /corrected answer/);
  assert.equal(entry.metadata.chatTurnId, 'turn-fixture');
});
