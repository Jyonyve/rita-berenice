import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  type ChatTurn,
  type ChatTurnCdo,
  type RecapInfo,
  RELATIONSHIP_RECAP_ASSESSMENT_VERSION,
} from '@rita-berenice/shared/domain';
import { buildRecapId, buildRelationshipRecapId, createBasicChatTurn } from '@rita-berenice/shared/util';
import { closeDatabase, getDatabase } from '../db/postgresClient.js';
import {
  backgroundJobs,
  chatTurns,
  finalizationJobs,
  memoryEmbeddings,
  recapEditIntents,
  recaps,
  relationshipRecapAssessments,
  relationshipRecapStates,
} from '../db/schema.js';
import { chatStore } from '../store/chatStore.js';
import { recapStore } from '../store/recapStore.js';
import { getReadyRecapEditTurns } from '../store/recapEditIntentStore.js';
import {
  finalizationJobService,
  createFinalizationJobService,
  databaseFinalizationJobDeps,
} from '../service/finalizationJobService.js';
import {
  createRecapGenerationJobService,
  databaseRecapGenerationJobDeps,
  recoverLocalRecapEdits,
  enqueueRecapGenerationAfterFinalization,
} from '../service/recapGenerationJobService.js';
import {
  createRelationshipRecapJobService,
  databaseRelationshipRecapJobDeps,
  relationshipRecapJobService,
  hashRelationshipAssessmentSourceTurns,
  type GeneratedRelationshipSnapshot,
} from '../service/relationshipRecapGenerationService.js';
import { reserveRecapModelRequest, withRecapModelBudget } from '../service/recapModelBudget.js';
import { llmService } from '../service/llmService.js';
import { generateCanonicalFactualRecap } from '../service/factualRecapGenerationService.js';
import { NATIVE_EMBEDDING_DIMENSIONS } from '../service/embeddingService.js';
import { credentialStore } from '../store/credentialStore.js';
import { DEFAULT_EXTRACTION_MODEL, type AiModelInfo } from '@rita-berenice/shared/domain';
import { assertDisposableReviewDatabase } from './reviewTestDatabase.js';

const url = assertDisposableReviewDatabase('recapEditPolicy integration suite');
const db = getDatabase();
// Disposable fixture users hold no real credentials by design: no paid providers or
// secrets in tests. The recap pre-flight skips un-routable users before any durable
// write, so this suite runs as a routable fixture user to exercise the post-guard
// paths. Guard-first skipping itself stays pinned by recapModelRoute.test.ts.
const originalGetDecryptedUserApiKeys = credentialStore.getDecryptedUserApiKeys;
credentialStore.getDecryptedUserApiKeys = async () => ({
  openaiApiKey: 'fixture-only',
  anthropicApiKey: 'fixture-only',
  googleApiKey: 'fixture-only',
  openrouterApiKey: 'fixture-only',
});
after(async () => {
  credentialStore.getDecryptedUserApiKeys = originalGetDecryptedUserApiKeys;
  await closeDatabase();
});
const unchanged: GeneratedRelationshipSnapshot = {
  stateChange: 'unchanged',
  relationshipNarrative: null,
  relationshipStatus: null,
  characterStance: null,
  userStance: null,
  establishedBoundaries: [],
  activeCommitments: [],
  unresolvedTensions: [],
  interactionNorms: [],
  stablePatterns: [],
  relationshipTrajectory: null,
  recentChanges: [],
  evidenceSequences: [],

  observation: null,
  observationEvidenceSequences: [],
  flags: [],
};

const fixture = async (count = 20) => {
  const id = randomUUID();
  const userId = `edit-${id}`;
  const characterId = `edit_${id}`;
  const sessionId = `${characterId}_session`;
  const now = new Date().toISOString();
  await db.execute(
    sql`insert into users values (${userId}, ${`${id}@example.invalid`}, ${userId}, '{}'::jsonb, now(), now())`,
  );
  await db.execute(
    sql`insert into characters values (${characterId}, ${userId}, 'fixture',
        ${JSON.stringify({ characterId, userId, name: 'Fixture', visibility: 'private' })}::jsonb, now(), now())`,
  );
  await db.execute(
    sql`insert into sessions (session_id,user_id,character_id,data,created_at,updated_at)
        values (${sessionId},${userId},${characterId},${JSON.stringify({ sessionId, userId, characterId })}::jsonb,now(),now())`,
  );
  const turns = Array.from({ length: count }, (_, sequence) => {
    const message = (role: 'user' | 'assistant') => ({
      sessionId,
      sequence,
      role,
      showName: role,
      messageType: role === 'user' ? 'request' : 'response',
      messageId: `${sessionId}:${sequence}:${role}`,
      createdAt: now,
      updatedAt: now,
      emotion: 'neutral',
      type: 'message',
      model: 'gpt-5.6-luna',
      entries: [{ type: 'dialogue', prompt: `quiet ${sequence}` }],
    });
    return {
      ...createBasicChatTurn({
        sessionId,
        userId,
        sequence,
        request: message('user'),
        response: message('assistant'),
      } as ChatTurnCdo),
      characterId,
      summary: 'finalized fixture',
      memoryChunk: 'fixture',
    };
  });
  for (let i = 0; i < turns.length; i += 100)
    await db.insert(chatTurns).values(
      turns.slice(i, i + 100).map((turn) => ({
        chatTurnId: turn.chatTurnId,
        sessionId,
        userId,
        characterId,
        profileId: turn.profileId,
        sequence: turn.sequence,
        data: turn,
        createdAt: turn.createdAt,
        updatedAt: turn.updatedAt,
      })),
    );
  return { turns, sessionId, userId, characterId, now };
};

/** Simulate process death at the route's first post-transaction handoff, without calling a provider. */
const crashAfterEdit = async (turn: ChatTurn, text = 'edited source') => {
  const enqueue = finalizationJobService.enqueue;
  finalizationJobService.enqueue = async () => {
    throw new Error('simulated post-commit crash');
  };
  try {
    await assert.rejects(
      chatStore.updateChatTurn(
        turn.chatTurnId,
        {
          request: { ...turn.request, entries: [{ type: 'dialogue', prompt: text }] },
        },
        turn.updatedAt,
      ),
      /simulated post-commit crash/,
    );
  } finally {
    finalizationJobService.enqueue = enqueue;
  }
  return (await db.select().from(chatTurns).where(eq(chatTurns.chatTurnId, turn.chatTurnId)))[0]!.data;
};
const enrich = async (raw: ChatTurn) => {
  const turn = {
    ...raw,
    summary: 'latest enrichment',
    memoryChunk: 'latest',
    updatedAt: new Date(Date.parse(raw.updatedAt) + 1).toISOString(),
  };
  await chatStore.storeChatTurn(turn, { expectedUpdatedAt: raw.updatedAt, enqueueEmbedding: false });
  return turn;
};
const intentFor = async (sessionId: string, start: number) =>
  (
    await db
      .select()
      .from(recapEditIntents)
      .where(and(eq(recapEditIntents.sessionId, sessionId), eq(recapEditIntents.windowStart, start)))
  )[0]!;

const barrier = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};
const localInput = (turns: ChatTurn[], start = turns[0]!.sequence) => ({
  turns,
  windowStart: start,
  windowEnd: start + 3,
  sourceHash: hashRelationshipAssessmentSourceTurns(turns),
  assessmentReasons: [],
  explicitSignals: [],
  trendSignals: [],
  assessmentFlags: [],
  generation: 0,
  expectedRevision: 0,
  localEdit: true,
});

test('raw edit and coalesced local intent survive post-commit crash; latest enrichment gates readiness', async () => {
  const f = await fixture();
  const first = await crashAfterEdit(f.turns[11]!);
  let intent = await intentFor(f.sessionId, 8);
  assert.equal(intent.revision, 1);
  assert.equal(intent.editedSources[first.chatTurnId], first.updatedAt);
  assert.equal(await getReadyRecapEditTurns(intent), undefined);
  const [job] = await db.select().from(finalizationJobs).where(eq(finalizationJobs.jobId, first.chatTurnId));
  assert.equal(job?.status, 'queued');
  assert.deepEqual((job?.input as ChatTurnCdo).request, first.request);
  const second = await crashAfterEdit(first, 'second edit');
  intent = await intentFor(f.sessionId, 8);
  assert.equal(intent.revision, 2);
  await assert.rejects(enrich(first), /changed or was deleted/);
  assert.equal(await getReadyRecapEditTurns(intent), undefined);
  await enrich(second);
  assert.equal((await getReadyRecapEditTurns(intent))?.length, 4);
  const another = await crashAfterEdit(f.turns[10]!);
  assert.equal(await getReadyRecapEditTurns(await intentFor(f.sessionId, 8)), undefined);
  await enrich(another);
  assert.equal((await getReadyRecapEditTurns(await intentFor(f.sessionId, 8)))?.length, 4);
  await crashAfterEdit(f.turns[15]!);
  assert.equal((await intentFor(f.sessionId, 8)).revision, 3);
  assert.equal((await intentFor(f.sessionId, 12)).revision, 1);
});

test('local edit waits for every source turn when an unedited neighbour is pending or failed finalization', async (t) => {
  t.mock.method(relationshipRecapJobService, 'resumePendingJobs', async () => 0);
  const f = await fixture(8);
  const rawNeighbour = { ...f.turns[6]!, summary: '', memoryChunk: 'N/A' };
  await db.update(chatTurns).set({ data: rawNeighbour }).where(eq(chatTurns.chatTurnId, rawNeighbour.chatTurnId));
  await db.insert(finalizationJobs).values({
    jobId: rawNeighbour.chatTurnId,
    sessionId: f.sessionId,
    sequence: 6,
    status: 'queued',
    input: rawNeighbour,
    createdAt: f.now,
    updatedAt: f.now,
  });
  const edited = await enrich(await crashAfterEdit(f.turns[7]!));
  for (const status of ['queued', 'failed']) {
    await db.update(finalizationJobs).set({ status }).where(eq(finalizationJobs.jobId, rawNeighbour.chatTurnId));
    assert.equal(await getReadyRecapEditTurns(await intentFor(f.sessionId, 4)), undefined);
    await enqueueRecapGenerationAfterFinalization(edited);
    await recoverLocalRecapEdits();
    assert.equal((await intentFor(f.sessionId, 4)).status, 'awaiting_finalization');
    assert.equal(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4), undefined);
    assert.equal(
      (
        await db
          .select()
          .from(backgroundJobs)
          .where(sql`${backgroundJobs.input}->'turns'->0->>'sessionId' = ${f.sessionId}`)
      ).length,
      0,
    );
  }
  const enrichedNeighbour = await enrich(rawNeighbour);
  await enqueueRecapGenerationAfterFinalization(enrichedNeighbour);
  assert.equal((await intentFor(f.sessionId, 4)).status, 'scheduled');
  const jobs = await db
    .select()
    .from(backgroundJobs)
    .where(sql`${backgroundJobs.input}->'turns'->0->>'sessionId' = ${f.sessionId}`);
  const factual = jobs.find((job) => job.kind === 'factual-recap');
  assert.ok(factual);
  assert.equal(
    (factual.input as { turns: ChatTurn[] }).turns.find((turn) => turn.sequence === 6)?.updatedAt,
    enrichedNeighbour.updatedAt,
  );
  assert.equal(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4), undefined);
  assert.ok(jobs.some((job) => job.kind === 'relationship-recap'));
});

test('restart resumes the transactionally saved finalization input and rejects old same-text edit status writes', async () => {
  const f = await fixture(4);
  const first = await crashAfterEdit(f.turns[3]!, 'same text');
  const [oldJob] = await db.select().from(finalizationJobs).where(eq(finalizationJobs.jobId, first.chatTurnId));
  const second = await crashAfterEdit(first, 'same text');
  const [newJob] = await db.select().from(finalizationJobs).where(eq(finalizationJobs.jobId, first.chatTurnId));
  await assert.rejects(
    databaseFinalizationJobDeps.assertInputVersion!(oldJob!.input as ChatTurnCdo),
    /revision changed/,
  );
  await databaseFinalizationJobDeps.persistJob(
    {
      jobId: first.chatTurnId,
      status: 'failed',
      attempts: 3,
      maxAttempts: 3,
      createdAt: first.createdAt,
      updatedAt: new Date(Date.now() + 1000).toISOString(),
      error: 'stale worker',
    },
    oldJob!.input as ChatTurnCdo,
  );
  assert.equal(
    (await db.select().from(finalizationJobs).where(eq(finalizationJobs.jobId, first.chatTurnId)))[0]?.status,
    'queued',
  );
  const finalized = barrier();
  let enrichCalls = 0;
  const restart = createFinalizationJobService({
    ...databaseFinalizationJobDeps,
    listResumableJobs: async () => [{ jobId: second.chatTurnId, input: newJob!.input as ChatTurnCdo }],
    enrichChatTurn: async (source) => {
      enrichCalls++;
      assert.equal(source.updatedAt, second.updatedAt);
      return { ...source, summary: 'recovered latest', memoryChunk: 'recovered' };
    },
    enqueueRecapForTurn: async () => {
      finalized.release();
    },
  });
  assert.equal(await restart.resumePendingJobs(), 1);
  await finalized.promise;
  assert.equal(enrichCalls, 1);
  assert.equal((await getReadyRecapEditTurns(await intentFor(f.sessionId, 0)))?.at(-1)?.summary, 'recovered latest');
});

test('resumed finalization refuses to store after character visibility is revoked', { timeout: 15_000 }, async () => {
  const f = await fixture(4);
  const ownerId = `fixture-owner-${randomUUID()}`;
  await db.execute(
    sql`insert into users values (${ownerId}, ${`${ownerId}@example.invalid`}, ${ownerId}, '{}'::jsonb, now(), now())`,
  );
  await db.execute(
    sql`update characters set user_id = ${ownerId}, data = data || ${JSON.stringify({ userId: ownerId, visibility: 'public' })}::jsonb where character_id = ${f.characterId}`,
  );
  const raw = await crashAfterEdit(f.turns[3]!);
  const [job] = await db.select().from(finalizationJobs).where(eq(finalizationJobs.jobId, raw.chatTurnId));
  assert.ok(job);
  const started = barrier();
  const release = barrier();
  const finished = barrier();
  let enrichCalls = 0;
  let storeCalls = 0;
  const statuses: string[] = [];
  let failedHasResult = false;
  const restart = createFinalizationJobService({
    ...databaseFinalizationJobDeps,
    listResumableJobs: async () => [{ jobId: raw.chatTurnId, input: job.input as ChatTurnCdo }],
    enrichChatTurn: async (source) => {
      enrichCalls++;
      started.release();
      await release.promise;
      return { ...source, summary: 'must not be stored', memoryChunk: 'must not be stored' };
    },
    storeChatTurn: async (...args) => {
      storeCalls++;
      return databaseFinalizationJobDeps.storeChatTurn(...args);
    },
    persistJob: async (snapshot, input) => {
      await databaseFinalizationJobDeps.persistJob(snapshot, input);
      statuses.push(snapshot.status);
      if (snapshot.status === 'failed') {
        failedHasResult = Boolean(snapshot.result);
        finished.release();
      }
    },
  });
  try {
    assert.equal(await restart.resumePendingJobs(), 1);
    await started.promise;
    await db.execute(
      sql`update characters set data = jsonb_set(data, '{visibility}', '"private"'::jsonb) where character_id = ${f.characterId}`,
    );
    release.release();
    await finished.promise;
    assert.equal(enrichCalls, 1);
    assert.equal(storeCalls, 0);
    assert.ok(!statuses.includes('completed'));
    assert.equal(failedHasResult, false);
    const [persisted] = await db.select().from(finalizationJobs).where(eq(finalizationJobs.jobId, raw.chatTurnId));
    assert.equal(persisted?.status, 'failed');
    const [stored] = await db.select().from(chatTurns).where(eq(chatTurns.chatTurnId, raw.chatTurnId));
    assert.deepEqual(stored?.data, raw);
  } finally {
    release.release();
  }
});

test('actual PostgreSQL budget admits only three total reservations across independent callers and restarts', async () => {
  const f = await fixture(4);
  const budget = { sessionId: f.sessionId, windowStart: 0, kind: 'relationship' as const, inputVersion: 'same-input' };
  const attempts = await Promise.allSettled(
    Array.from({ length: 12 }, () => withRecapModelBudget(budget, () => reserveRecapModelRequest())),
  );
  assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 3);
  await assert.rejects(reserveRecapModelRequest({ ...budget }), /budget exhausted/);
  await reserveRecapModelRequest({ ...budget, inputVersion: 'edited-input' });
  await reserveRecapModelRequest({ ...budget, kind: 'factual' });
});

test('claim extraction and JSON repair share three durable requests across a retried invocation', async () => {
  const f = await fixture(4);
  const create = llmService.createLlmInstance;
  const validate = llmService.validateTokenCount;
  let requests = 0;
  const invoke = async () => {
    requests += 1;
    const parsed = requests < 3 ? undefined : { claims: [], termCandidates: [] };
    return { parsed, raw: { content: 'invalid-json' }, content: parsed ? JSON.stringify(parsed) : 'invalid-json' };
  };
  llmService.validateTokenCount = async () => undefined;
  llmService.createLlmInstance = async () => ({ invoke, withStructuredOutput: () => ({ invoke }) }) as never;
  try {
    await assert.rejects(generateCanonicalFactualRecap(f.turns, f.userId));
    assert.equal(requests, 2, 'initial request and JSON repair each consume a reservation');
    await assert.rejects(generateCanonicalFactualRecap(f.turns, f.userId), /budget exhausted/);
    assert.equal(requests, 3);
    await assert.rejects(generateCanonicalFactualRecap(f.turns, f.userId), /budget exhausted/);
    assert.equal(requests, 3, 'exhaustion is checked before invoking the mock provider');
  } finally {
    llmService.createLlmInstance = create;
    llmService.validateTokenCount = validate;
  }
});

test('recap scope disables adapter retries for all providers without changing ordinary chat defaults', async () => {
  const credentials = credentialStore.getDecryptedUserApiKeys;
  credentialStore.getDecryptedUserApiKeys = async () => ({
    openaiApiKey: 'fixture-only',
    anthropicApiKey: 'fixture-only',
    googleApiKey: 'fixture-only',
    openrouterApiKey: 'fixture-only',
  });
  try {
    for (const [platform, provider, model] of [
      ['direct', 'openai', 'gpt-4o-mini'],
      ['direct', 'anthropic', 'claude-sonnet-5'],
      ['direct', 'google', 'gemini-3.8-flash'],
      ['openrouter', 'openai', 'openai/gpt-5.6-terra'],
    ]) {
      const info = { ...DEFAULT_EXTRACTION_MODEL, platform, provider, model } as AiModelInfo;
      const client = await withRecapModelBudget(
        { sessionId: 'not-used', windowStart: 0, kind: 'factual', inputVersion: 'not-used' },
        () => llmService.createLlmInstance(info, 'fixture'),
      );
      assert.equal(Reflect.get(client.caller, 'maxRetries'), 0, `${platform}/${provider}`);
      const ordinary = await llmService.createLlmInstance(info, 'fixture');
      assert.ok(Reflect.get(ordinary.caller, 'maxRetries') > 0);
    }
  } finally {
    credentialStore.getDecryptedUserApiKeys = credentials;
  }
});

test('publication rejects stale source, revision and predecessor without partial assessment or outbox writes', async () => {
  const f = await fixture(8);
  const assessment = {
    sessionId: f.sessionId,
    userId: f.userId,
    windowStart: 4,
    windowEnd: 7,
    sourceTurnStart: 4,
    sourceTurnEnd: 7,
    sourceHash: hashRelationshipAssessmentSourceTurns(f.turns.slice(4)),
    assessmentVersion: RELATIONSHIP_RECAP_ASSESSMENT_VERSION,
    revision: 1,
    outcome: 'unchanged' as const,
    completedAt: f.now,
  };
  const publication = { assessment, sourceTurns: f.turns.slice(4), expectedRevision: 0, localEdit: true };
  await assert.rejects(
    recapStore.publishRelationshipAssessment({ ...publication, expectedRevision: 9 }),
    /revision changed/,
  );
  const edited = await crashAfterEdit(f.turns[7]!);
  await assert.rejects(recapStore.publishRelationshipAssessment(publication), /source changed/);
  const fresh = [...f.turns.slice(4, 7), await enrich(edited)];
  const current = {
    ...publication,
    sourceTurns: fresh,
    assessment: { ...assessment, sourceHash: hashRelationshipAssessmentSourceTurns(fresh) },
    editRevision: 1,
  };
  await assert.rejects(
    recapStore.publishRelationshipAssessment({ ...current, editRevision: 99 }),
    /edit revision changed/,
  );
  const predecessor: RecapInfo = {
    type: 'relationship',
    recapId: buildRelationshipRecapId(f.sessionId, 0, 3),
    sessionId: f.sessionId,
    userId: f.userId,
    characterId: f.characterId,
    profileId: f.turns[0]!.profileId,
    turnStart: 0,
    turnEnd: 3,
    content: 'new predecessor',
    model: 'fixture',
    flagList: [],
    loreReferenceList: [],
    historyReferenceList: [],
    createdAt: f.now,
    updatedAt: f.now,
  };
  await db.insert(recaps).values({
    recapId: predecessor.recapId,
    sessionId: f.sessionId,
    userId: f.userId,
    characterId: f.characterId,
    recapType: 'relationship',
    turnStart: 0,
    turnEnd: 3,
    data: predecessor,
    createdAt: f.now,
    updatedAt: f.now,
  });
  await assert.rejects(recapStore.publishRelationshipAssessment(current), /predecessor changed/);
  assert.equal(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4), undefined);
  assert.equal(
    (
      await db
        .select()
        .from(backgroundJobs)
        .where(sql`${backgroundJobs.input}->>'sessionId' = ${f.sessionId}`)
    ).length,
    0,
  );
});

test('independent workers and restart after domain commit consume one generation and one assessment revision', async () => {
  const f = await fixture(4);
  const entered = barrier();
  const finish = barrier();
  let calls = 0;
  const deps = {
    ...databaseRelationshipRecapJobDeps,
    generateSnapshot: async () => {
      calls += 1;
      entered.release();
      await finish.promise;
      return unchanged;
    },
  };
  const first = createRelationshipRecapJobService(deps);
  const second = createRelationshipRecapJobService(deps);
  const input = localInput(f.turns);
  const running = first.run(input);
  await entered.promise;
  const competing = second.run(input);
  finish.release();
  await Promise.all([running, competing]);
  assert.equal(calls, 1);
  const restarted = createRelationshipRecapJobService(deps);
  await restarted.run(input); // Domain commit survived, queue completion did not.
  assert.equal(calls, 1);
  assert.equal((await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 0))?.revision, 1);
});

test('editing while an old worker is generating rejects its publication and permits the new revision', async () => {
  const f = await fixture(4);
  const entered = barrier();
  const finish = barrier();
  const old = createRelationshipRecapJobService({
    ...databaseRelationshipRecapJobDeps,
    generateSnapshot: async () => {
      entered.release();
      await finish.promise;
      return unchanged;
    },
  });
  const running = old.run(localInput(f.turns));
  await entered.promise;
  const fresh = [...f.turns.slice(0, 3), await enrich(await crashAfterEdit(f.turns[3]!))];
  finish.release();
  await assert.rejects(running, /source changed during generation/);
  assert.equal(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 0), undefined);
  const replacement = createRelationshipRecapJobService({
    ...databaseRelationshipRecapJobDeps,
    generateSnapshot: async () => unchanged,
  });
  await replacement.run({ ...localInput(fresh), editRevision: 1 });
  assert.equal(
    (await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 0))?.sourceHash,
    hashRelationshipAssessmentSourceTurns(fresh),
  );
});

test('removing latest local snapshot falls back by turnEnd and removing the only snapshot leaves no state', async () => {
  const f = await fixture(8);
  for (const start of [0, 4]) {
    const recap: RecapInfo = {
      type: 'relationship',
      recapId: buildRelationshipRecapId(f.sessionId, start, start + 3),
      sessionId: f.sessionId,
      userId: f.userId,
      characterId: f.characterId,
      profileId: f.turns[0]!.profileId,
      turnStart: start,
      turnEnd: start + 3,
      content: `state ${start}`,
      model: 'fixture',
      flagList: [],
      loreReferenceList: [],
      historyReferenceList: [],
      createdAt: f.now,
      updatedAt: f.now,
    };
    await db.insert(recaps).values({
      recapId: recap.recapId,
      sessionId: f.sessionId,
      userId: f.userId,
      characterId: f.characterId,
      recapType: 'relationship',
      turnStart: start,
      turnEnd: start + 3,
      data: recap,
      createdAt: f.now,
      updatedAt: f.now,
    });
  }
  const service = createRelationshipRecapJobService({
    ...databaseRelationshipRecapJobDeps,
    generateSnapshot: async () => unchanged,
  });
  await service.run(localInput(f.turns.slice(4)));
  assert.equal((await recapStore.getLatestRecap(f.sessionId, f.userId, 'relationship'))?.turnEnd, 3);
  await service.run(localInput(f.turns.slice(0, 4)));
  assert.equal(await recapStore.getLatestRecap(f.sessionId, f.userId, 'relationship'), undefined);
});

test('source edit reruns the semantic assessment for unchanged, legacy no_signal, and absent history', async () => {
  for (const outcome of ['unchanged', 'no_signal', undefined] as const) {
    const f = await fixture(4);
    if (outcome)
      await db.insert(relationshipRecapAssessments).values({
        sessionId: f.sessionId,
        userId: f.userId,
        windowStart: 0,
        windowEnd: 3,
        sourceTurnStart: 0,
        sourceTurnEnd: 3,
        sourceHash: hashRelationshipAssessmentSourceTurns(f.turns),
        assessmentVersion: outcome === 'no_signal' ? 2 : RELATIONSHIP_RECAP_ASSESSMENT_VERSION,
        revision: 1,
        outcome,
        completedAt: f.now,
        createdAt: f.now,
        updatedAt: f.now,
      });
    const fresh = await enrich(await crashAfterEdit(f.turns[3]!));
    let calls = 0;
    let service: ReturnType<typeof createRelationshipRecapJobService>;
    service = createRelationshipRecapJobService(
      {
        ...databaseRelationshipRecapJobDeps,
        generateSnapshot: async () => {
          calls++;
          return unchanged;
        },
      },
      {
        schedule: async (id, input) => ({
          jobId: id,
          status: 'completed',
          attempts: 1,
          maxAttempts: 3,
          result: await service.run(input),
          createdAt: f.now,
          updatedAt: f.now,
        }),
      },
    );
    await service.enqueueForFinalizedTurn(fresh, true);
    assert.equal(calls, 1);
    const assessment = await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 0);
    assert.equal(assessment?.outcome, 'unchanged');
    assert.equal(assessment?.revision, outcome ? 2 : 1);
    assert.equal(assessment?.invalidatedAt, undefined);
  }
});

test('new chronological completion during local generation is not rewound by the old-window commit', async () => {
  const f = await fixture(12);
  for (const start of [0, 4])
    await db.insert(relationshipRecapAssessments).values({
      sessionId: f.sessionId,
      userId: f.userId,
      windowStart: start,
      windowEnd: start + 3,
      sourceTurnStart: start,
      sourceTurnEnd: start + 3,
      sourceHash: hashRelationshipAssessmentSourceTurns(f.turns.slice(start, start + 4)),
      assessmentVersion: RELATIONSHIP_RECAP_ASSESSMENT_VERSION,
      revision: 1,
      outcome: 'unchanged',
      completedAt: f.now,
      createdAt: f.now,
      updatedAt: f.now,
    });
  await db.insert(relationshipRecapStates).values({
    sessionId: f.sessionId,
    userId: f.userId,
    generation: 0,
    completedThrough: 7,
    createdAt: f.now,
    updatedAt: f.now,
  });
  const fresh = [...f.turns.slice(0, 3), await enrich(await crashAfterEdit(f.turns[3]!))];
  const entered = barrier();
  const finish = barrier();
  const old = createRelationshipRecapJobService({
    ...databaseRelationshipRecapJobDeps,
    generateSnapshot: async () => {
      entered.release();
      await finish.promise;
      return unchanged;
    },
  });
  const running = old.run({ ...localInput(fresh), expectedRevision: 1, editRevision: 1 });
  await entered.promise;
  const normal = createRelationshipRecapJobService({
    ...databaseRelationshipRecapJobDeps,
    generateSnapshot: async () => {
      return unchanged;
    },
  });
  await normal.enqueueForFinalizedTurn(f.turns[11]!); // A complete quiet window still goes through semantic assessment.
  try {
    assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.completedThrough, 7);
  } finally {
    // The old-window run holds its advisory lock inside withDatabaseJobLock until its
    // operation settles. Releasing the barrier here (not after the assertions) guarantees
    // a failed assertion surfaces as a bounded failure instead of stranding the lock's
    // dedicated Client and hanging the suite forever.
    finish.release();
  }
  await running;
  for (let attempt = 0; attempt < 500; attempt++) {
    if ((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.completedThrough === 11) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.completedThrough, 11);
  assert.equal((await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 8))?.outcome, 'unchanged');
  const lockProbe = (await db.execute(
    sql`select pg_try_advisory_lock(hashtextextended(${'relationship-recap:' + f.sessionId}, 0)) as free`,
  )) as unknown as { rows: Array<{ free: boolean }> };
  assert.equal(lockProbe.rows[0]?.free, true, 'the settled run must have released its advisory lock');
  await db.execute(sql`select pg_advisory_unlock(hashtextextended(${'relationship-recap:' + f.sessionId}, 0))`);
});

test('transaction rechecks the predecessor after the worker precommit check', async () => {
  const f = await fixture(8);
  const entered = barrier();
  const finish = barrier();
  const service = createRelationshipRecapJobService({
    ...databaseRelationshipRecapJobDeps,
    generateSnapshot: async () => unchanged,
    publishAssessment: async (input) => {
      entered.release();
      await finish.promise;
      await recapStore.publishRelationshipAssessment(input);
    },
  });
  const running = service.run(localInput(f.turns.slice(4)));
  await entered.promise;
  const recap = {
    type: 'relationship' as const,
    recapId: buildRelationshipRecapId(f.sessionId, 0, 3),
    sessionId: f.sessionId,
    userId: f.userId,
    characterId: f.characterId,
    profileId: f.turns[0]!.profileId,
    turnStart: 0,
    turnEnd: 3,
    content: 'concurrent predecessor',
    model: 'fixture',
    flagList: [],
    loreReferenceList: [],
    historyReferenceList: [],
    createdAt: f.now,
    updatedAt: f.now,
  };
  await recapStore.storeRecap(recap);
  finish.release();
  await assert.rejects(running, /predecessor changed before commit/);
  assert.equal(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4), undefined);
});

test('20-turn actual model input is stored as evaluation 16–19; editing context11 never reopens that completed window', async () => {
  const f = await fixture(20);
  const sources = f.turns.map((turn) => ({
    ...turn,
    request: { ...turn.request, entries: [{ type: 'dialogue' as const, prompt: '사랑해. 네 곁에 있고 싶어.' }] },
    response: { ...turn.response, entries: [{ type: 'dialogue' as const, prompt: '나도 사랑해. 네가 소중해.' }] },
  }));
  for (const turn of sources)
    await chatStore.storeChatTurn(turn, { expectedUpdatedAt: turn.updatedAt, enqueueEmbedding: false });
  let calls = 0;
  const service = createRelationshipRecapJobService(
    {
      ...databaseRelationshipRecapJobDeps,
      generateSnapshot: async (turns) => {
        calls++;
        assert.equal(turns.length, 20);
        return {
          ...unchanged,
          stateChange: 'changed',
          relationshipNarrative: '서로의 애정을 확인하며 관계를 이어가기로 했다.',
          relationshipStatus: 'stable mutual affection',
          evidenceSequences: [0, 19],
        };
      },
    },
    {
      schedule: async (id, input) => ({
        jobId: id,
        status: 'completed',
        attempts: 1,
        maxAttempts: 3,
        result: await service.run(input),
        createdAt: f.now,
        updatedAt: f.now,
      }),
    },
  );
  await service.enqueueForFinalizedTurn(sources[19]!);
  assert.equal(calls, 1);
  const assessment = await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 16);
  assert.equal(assessment?.sourceTurnStart, 0);
  assert.equal(assessment?.sourceTurnEnd, 19);
  assert.equal(assessment?.windowStart, 16);
  assert.equal(assessment?.windowEnd, 19);
  assert.equal((await recapStore.getLatestRecap(f.sessionId, f.userId, 'relationship'))?.turnStart, 16);
  const edited19 = await enrich(await crashAfterEdit(sources[19]!, 'I love you, still'));
  await service.enqueueForFinalizedTurn(edited19, true);
  assert.equal(calls, 2);
  const completedEdit = await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 16);
  assert.ok(await intentFor(f.sessionId, 16));
  await enrich(await crashAfterEdit(sources[11]!));
  await service.enqueueForFinalizedTurn(edited19);
  assert.equal(calls, 2);
  assert.deepEqual(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 16), completedEdit);
});

test('ordinary recovery consumes a locally completed barrier after re-assessing legacy no_signal without a second call', async (t) => {
  t.mock.method(relationshipRecapJobService, 'resumePendingJobs', async () => 0);
  for (const outcome of ['no_signal', 'changed', 'unchanged'] as const) {
    const f = await fixture(8);
    for (const start of [0, 4])
      await recapStore.markRelationshipWindowPending({
        sessionId: f.sessionId,
        userId: f.userId,
        windowStart: start,
        windowEnd: start + 3,
        generation: 0,
      });
    const latest = await enrich(await crashAfterEdit(f.turns[3]!));
    const current = (await chatStore.getChatTurnsBySequences(f.sessionId, [0, 1, 2, 3])).chatTurns;
    let calls = 0;
    let service: ReturnType<typeof createRelationshipRecapJobService>;
    service = createRelationshipRecapJobService(
      {
        ...databaseRelationshipRecapJobDeps,
        generateSnapshot: async (turns) => {
          calls++;
          return outcome === 'changed'
            ? {
                ...unchanged,
                stateChange: 'changed',
                relationshipNarrative: '두 사람은 현재의 갈등 뒤에도 관계를 이어가기로 했다.',
                relationshipStatus: 'friends',
                evidenceSequences: [turns.at(-1)!.sequence],
              }
            : unchanged;
        },
      },
      {
        schedule: async (id, input) => ({
          jobId: id,
          status: 'completed',
          attempts: 1,
          maxAttempts: 3,
          result: await service.run(input),
          createdAt: f.now,
          updatedAt: f.now,
        }),
      },
    );
    if (outcome === 'no_signal') await service.enqueueForFinalizedTurn(latest, true);
    else await service.run({ ...localInput(current), editRevision: 1 });
    await service.run(localInput(f.turns.slice(4)));
    assert.equal(
      (await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 0))?.outcome,
      outcome === 'no_signal' ? 'unchanged' : outcome,
    );
    assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.pendingFrom, 0);
    const completed = (await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 0))!;
    assert.equal(await recapStore.consumeCompletedRelationshipBarrier({ ...completed, assessmentVersion: 2 }), false);
    // Even an active result cannot advance recovery if its persisted inputs no longer match.
    await db
      .update(chatTurns)
      .set({
        data: {
          ...current[0]!,
          request: { ...current[0]!.request, entries: [{ type: 'dialogue', prompt: 'unreviewed drift' }] },
        },
      })
      .where(eq(chatTurns.chatTurnId, current[0]!.chatTurnId));
    assert.equal(await recapStore.consumeCompletedRelationshipBarrier(completed), false);
    assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.pendingFrom, 0);
    assert.equal((await recapStore.getEarliestPendingRelationshipWindow(f.sessionId, f.userId))?.windowStart, 0);
    await db.update(chatTurns).set({ data: current[0]! }).where(eq(chatTurns.chatTurnId, current[0]!.chatTurnId));
    if (outcome === 'changed') {
      const [snapshot] = await db.select().from(recaps).where(eq(recaps.recapId, completed.recapId!));
      await db
        .update(recaps)
        .set({ data: { ...snapshot!.data, flagList: ['relationship_source_invalidated'] } })
        .where(eq(recaps.recapId, completed.recapId!));
      assert.equal(await recapStore.consumeCompletedRelationshipBarrier(completed), false);
      await db.update(recaps).set({ data: snapshot!.data }).where(eq(recaps.recapId, completed.recapId!));
    }
    const callsBeforeResume = calls;
    await service.enqueueForFinalizedTurn(f.turns[7]!);
    assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.completedThrough, 7, outcome);
    assert.equal(await recapStore.getEarliestPendingRelationshipWindow(f.sessionId, f.userId), undefined);
    assert.equal(calls, callsBeforeResume);
  }
});

test('PostgreSQL barrier recovery compares predecessor instants and rejects changed or invalid versions for every outcome', async (t) => {
  t.mock.method(relationshipRecapJobService, 'resumePendingJobs', async () => 0);
  for (const outcome of ['changed', 'unchanged', 'uncertain'] as const) {
    const f = await fixture(8);
    let calls = 0;
    const service = createRelationshipRecapJobService({
      ...databaseRelationshipRecapJobDeps,
      generateSnapshot: async (turns) => {
        calls++;
        if (turns[0]!.sequence === 0 || outcome === 'changed')
          return {
            ...unchanged,
            stateChange: 'changed',
            relationshipNarrative: '두 사람은 현재의 갈등 뒤에도 관계를 이어가기로 했다.',
            relationshipStatus: 'friends',
            evidenceSequences: [turns.at(-1)!.sequence],
          };
        if (outcome === 'uncertain')
          return {
            ...unchanged,
            stateChange: 'uncertain',
            observation: {
              version: 1,
              text: 'The current source leaves a question open.',
              evidenceSequences: [turns.at(-1)!.sequence],
            },
            observationEvidenceSequences: [turns.at(-1)!.sequence],
          };
        return unchanged;
      },
    });
    await service.run(localInput(f.turns.slice(0, 4)));
    const previous = (await recapStore.getLatestRecap(f.sessionId, f.userId, 'relationship'))!;
    await recapStore.markRelationshipWindowPending({
      sessionId: f.sessionId,
      userId: f.userId,
      windowStart: 4,
      windowEnd: 7,
      generation: 0,
    });
    const latest = await enrich(await crashAfterEdit(f.turns[7]!));
    await service.run({
      ...localInput((await chatStore.getChatTurnsBySequences(f.sessionId, [4, 5, 6, 7])).chatTurns),
      editRevision: 1,
    });
    const completed = (await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4))!;
    assert.equal(completed.outcome, outcome);
    assert.notEqual(
      completed.previousRecapUpdatedAt,
      previous.updatedAt,
      'PostgreSQL and JSON use different timestamp spellings',
    );
    assert.equal(Date.parse(completed.previousRecapUpdatedAt!), Date.parse(previous.updatedAt));
    const assertBlocked = async () => {
      assert.equal(await recapStore.consumeCompletedRelationshipBarrier(completed), false);
      assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.pendingFrom, 4);
      assert.equal((await recapStore.getEarliestPendingRelationshipWindow(f.sessionId, f.userId))?.windowStart, 4);
    };
    for (const changed of [
      { ...previous, updatedAt: new Date(Date.parse(previous.updatedAt) + 1).toISOString() },
      { ...previous, content: 'changed predecessor content' },
      { ...previous, updatedAt: 'not-a-time' },
    ]) {
      await db.update(recaps).set({ data: changed }).where(eq(recaps.recapId, previous.recapId));
      await assertBlocked();
    }
    await db.update(recaps).set({ data: previous }).where(eq(recaps.recapId, previous.recapId));
    // A real sub-millisecond difference must not disappear through Date.parse's millisecond precision.
    await db
      .update(relationshipRecapAssessments)
      .set({ previousRecapUpdatedAt: sql`${previous.updatedAt}::timestamptz + interval '1 microsecond'` })
      .where(
        and(eq(relationshipRecapAssessments.sessionId, f.sessionId), eq(relationshipRecapAssessments.windowStart, 4)),
      );
    await assertBlocked();
    // PostgreSQL accepts infinity as timestamptz, but it is not a valid workflow version.
    await db
      .update(relationshipRecapAssessments)
      .set({ previousRecapUpdatedAt: 'infinity' })
      .where(
        and(eq(relationshipRecapAssessments.sessionId, f.sessionId), eq(relationshipRecapAssessments.windowStart, 4)),
      );
    await assertBlocked();
    await db
      .update(relationshipRecapAssessments)
      .set({ previousRecapUpdatedAt: previous.updatedAt })
      .where(
        and(eq(relationshipRecapAssessments.sessionId, f.sessionId), eq(relationshipRecapAssessments.windowStart, 4)),
      );
    const before = calls;
    assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.pendingFrom, 4);
    assert.deepEqual(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4), completed);
    await service.enqueueForFinalizedTurn(latest);
    assert.equal(calls, before, outcome);
    assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.completedThrough, 7);
    assert.equal(await recapStore.getEarliestPendingRelationshipWindow(f.sessionId, f.userId), undefined);
    assert.deepEqual(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4), completed);
  }
});

test('unchanged and uncertain assessments preserve the confirmed predecessor and pass only the prior window observation after restart', async () => {
  for (const outcome of ['unchanged', 'uncertain'] as const) {
    const f = await fixture(12);
    const predecessor: RecapInfo = {
      type: 'relationship',
      recapId: buildRelationshipRecapId(f.sessionId, 0, 3),
      sessionId: f.sessionId,
      userId: f.userId,
      characterId: f.characterId,
      profileId: f.turns[0]!.profileId,
      turnStart: 0,
      turnEnd: 3,
      content: 'confirmed predecessor state',
      model: 'fixture',
      flagList: [],
      loreReferenceList: [],
      historyReferenceList: [],
      createdAt: f.now,
      updatedAt: f.now,
    };
    await db.insert(recaps).values({
      recapId: predecessor.recapId,
      sessionId: f.sessionId,
      userId: f.userId,
      characterId: f.characterId,
      recapType: 'relationship',
      turnStart: 0,
      turnEnd: 3,
      data: predecessor,
      createdAt: f.now,
      updatedAt: f.now,
    });
    await db.insert(relationshipRecapStates).values({
      sessionId: f.sessionId,
      userId: f.userId,
      generation: 0,
      pendingFrom: 4,
      pendingThrough: 7,
      completedThrough: 3,
      createdAt: f.now,
      updatedAt: f.now,
    });
    await recapStore.markRelationshipWindowPending({
      sessionId: f.sessionId,
      userId: f.userId,
      windowStart: 4,
      windowEnd: 7,
      generation: 0,
    });
    const observation = {
      version: 1 as const,
      text: 'The current turns leave one matter unresolved.',
      evidenceSequences: [7],
    };
    let laterObservation: { windowStart: number; windowEnd: number; sourceHash: string; text: string } | undefined;
    const service = createRelationshipRecapJobService({
      ...databaseRelationshipRecapJobDeps,
      generateSnapshot: async (_turns, _previous, _userId, _model, invocation) => {
        if (_turns[0]!.sequence === 8) laterObservation = invocation?.previousObservation;
        return _turns[0]!.sequence === 4
          ? {
              ...unchanged,
              stateChange: outcome,
              observation: outcome === 'uncertain' ? observation : null,
              observationEvidenceSequences: outcome === 'uncertain' ? [7] : [],
            }
          : unchanged;
      },
    });
    await service.run(localInput(f.turns.slice(4, 8)));
    const reloaded = (await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4))!;
    assert.equal(reloaded.outcome, outcome);
    assert.equal(reloaded.observation?.text, outcome === 'uncertain' ? observation.text : undefined);
    assert.deepEqual(await recapStore.getLatestRecap(f.sessionId, f.userId, 'relationship'), predecessor);
    assert.equal(await recapStore.consumeCompletedRelationshipBarrier(reloaded), true);
    assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.completedThrough, 7);

    await recapStore.markRelationshipWindowPending({
      sessionId: f.sessionId,
      userId: f.userId,
      windowStart: 8,
      windowEnd: 11,
      generation: 0,
    });
    await service.run(localInput(f.turns.slice(8, 12)));
    if (outcome === 'uncertain')
      assert.deepEqual(laterObservation, {
        windowStart: 4,
        windowEnd: 7,
        sourceHash: reloaded.sourceHash,
        text: observation.text,
      });
    else assert.equal(laterObservation, undefined);
    assert.equal(
      await recapStore.consumeCompletedRelationshipBarrier(
        (await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 8))!,
      ),
      true,
    );
    assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.completedThrough, 11);
  }
});

test('local recovery visits ready intent after 100 unready rows without discarding blocked work', async () => {
  const blocked = await fixture(404);
  const now = blocked.now;
  await db.insert(recapEditIntents).values(
    Array.from({ length: 100 }, (_, i) => ({
      sessionId: blocked.sessionId,
      userId: blocked.userId,
      windowStart: i * 4,
      windowEnd: i * 4 + 3,
      revision: 1,
      editedSources: { [blocked.turns[i * 4]!.chatTurnId]: blocked.turns[i * 4]!.updatedAt },
      status: 'awaiting_finalization',
      createdAt: now,
      updatedAt: now,
    })),
  );
  const ready = blocked;
  await enrich(await crashAfterEdit(ready.turns[403]!));
  await recoverLocalRecapEdits();
  assert.equal((await intentFor(ready.sessionId, 400)).status, 'awaiting_finalization');
  for (let i = 0; i < 4; i++) await recoverLocalRecapEdits();
  assert.equal((await intentFor(ready.sessionId, 400)).status, 'scheduled');
  assert.equal(
    (await db.select().from(recapEditIntents).where(eq(recapEditIntents.sessionId, blocked.sessionId))).filter(
      (row) => row.status === 'awaiting_finalization',
    ).length,
    100,
  );
  const jobs = await db
    .select()
    .from(backgroundJobs)
    .where(sql`${backgroundJobs.input}->'turns'->0->>'sessionId' = ${ready.sessionId}`);
  assert.ok(jobs.some((job) => job.kind === 'factual-recap'));
  assert.equal(await recapStore.getRelationshipAssessment(ready.sessionId, ready.userId, 400), undefined);
  assert.ok(
    jobs.some(
      (job) => job.kind === 'relationship-recap' && (job.input as { windowStart?: number }).windowStart === 400,
    ),
  );
});

test('completed barrier consumption cannot skip gaps or accept stale results and is atomic across consumers', async (t) => {
  t.mock.method(relationshipRecapJobService, 'resumePendingJobs', async () => 0);
  const f = await fixture(12);
  for (const start of [0, 4, 8])
    await recapStore.markRelationshipWindowPending({
      sessionId: f.sessionId,
      userId: f.userId,
      windowStart: start,
      windowEnd: start + 3,
      generation: 0,
    });
  let service: ReturnType<typeof createRelationshipRecapJobService>;
  service = createRelationshipRecapJobService(
    {
      ...databaseRelationshipRecapJobDeps,
      generateSnapshot: async () => unchanged,
    },
    {
      schedule: async (id, input) => ({
        jobId: id,
        status: 'completed',
        attempts: 1,
        maxAttempts: 3,
        result: await service.run(input),
        createdAt: f.now,
        updatedAt: f.now,
      }),
    },
  );
  await service.enqueueForFinalizedTurn(await enrich(await crashAfterEdit(f.turns[7]!)), true);
  const later = (await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4))!;
  await recapStore.consumeCompletedRelationshipBarrier(later);
  assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.pendingFrom, 0);
  assert.equal((await recapStore.getEarliestPendingRelationshipWindow(f.sessionId, f.userId))?.windowStart, 0);
  await service.enqueueForFinalizedTurn(await enrich(await crashAfterEdit(f.turns[3]!)), true);
  const first = (await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 0))!;
  assert.deepEqual(
    await Promise.all([
      recapStore.consumeCompletedRelationshipBarrier(first),
      recapStore.consumeCompletedRelationshipBarrier(first),
    ]),
    [true, true],
  );
  assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.pendingFrom, 4);
  assert.equal(await recapStore.consumeCompletedRelationshipBarrier({ ...later, revision: later.revision + 1 }), false);
  const current = (await chatStore.getChatTurnsBySequences(f.sessionId, [7])).chatTurns[0]!;
  const raw = await crashAfterEdit(current);
  assert.equal(await recapStore.consumeCompletedRelationshipBarrier(later), false);
  assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.pendingFrom, 4);
  await service.enqueueForFinalizedTurn(await enrich(raw), true);
  const replaced = (await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 4))!;
  assert.equal(await recapStore.consumeCompletedRelationshipBarrier(later), false);
  await db
    .update(relationshipRecapAssessments)
    .set({ previousRecapHash: '0'.repeat(64) })
    .where(
      and(eq(relationshipRecapAssessments.sessionId, f.sessionId), eq(relationshipRecapAssessments.windowStart, 4)),
    );
  assert.equal(await recapStore.consumeCompletedRelationshipBarrier(replaced), false);
  assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.pendingFrom, 4);
  await db
    .update(relationshipRecapAssessments)
    .set({ previousRecapHash: null })
    .where(
      and(eq(relationshipRecapAssessments.sessionId, f.sessionId), eq(relationshipRecapAssessments.windowStart, 4)),
    );
  assert.equal(await recapStore.consumeCompletedRelationshipBarrier(replaced), true);
  assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.pendingFrom, 8);
  assert.equal((await recapStore.getEarliestPendingRelationshipWindow(f.sessionId, f.userId))?.windowStart, 8);
});

test('production edit dispatch distinguishes scheduled work from domain completion through restart and a new revision', async (t) => {
  t.mock.method(relationshipRecapJobService, 'resumePendingJobs', async () => 0);
  const f = await fixture(20);
  for (const turn of f.turns)
    await chatStore.storeChatTurn(
      {
        ...turn,
        request: { ...turn.request, entries: [{ type: 'dialogue', prompt: '사랑해. 네 곁에 있고 싶어.' }] },
        response: { ...turn.response, entries: [{ type: 'dialogue', prompt: '나도 사랑해. 네가 소중해.' }] },
      },
      { expectedUpdatedAt: turn.updatedAt, enqueueEmbedding: false },
    );
  let calls = 0;
  t.mock.method(databaseRelationshipRecapJobDeps, 'generateSnapshot', async (turns: ChatTurn[]) => {
    calls++;
    assert.equal(turns.length, 20);
    return {
      ...unchanged,
      stateChange: 'changed',
      relationshipNarrative: '두 사람은 서로의 애정을 확인하며 관계를 이어가기로 했다.',
      relationshipStatus: 'mutual affection',
      evidenceSequences: [0, 19],
    };
  });
  const load19 = async () => (await chatStore.getChatTurnsBySequences(f.sessionId, [19])).chatTurns[0]!;
  const baseline = createRelationshipRecapJobService(databaseRelationshipRecapJobDeps, {
    schedule: async (id, input) => ({
      jobId: id,
      status: 'completed',
      attempts: 1,
      maxAttempts: 3,
      result: await baseline.run(input),
      createdAt: f.now,
      updatedAt: f.now,
    }),
  });
  await baseline.enqueueForFinalizedTurn(await load19());
  assert.equal(calls, 1);
  assert.equal((await recapStore.getRelationshipRecapState(f.sessionId, f.userId))?.completedThrough, 19);
  const jobs16 = () =>
    db
      .select()
      .from(backgroundJobs)
      .where(
        and(
          eq(backgroundJobs.kind, 'relationship-recap'),
          sql`${backgroundJobs.input}->'turns'->0->>'sessionId' = ${f.sessionId}`,
          sql`${backgroundJobs.input}->>'windowStart' = '16'`,
        ),
      );
  const edited = await enrich(await crashAfterEdit(await load19(), '사랑해. 함께 있고 싶어.'));
  await enqueueRecapGenerationAfterFinalization(edited);
  assert.equal((await intentFor(f.sessionId, 16)).status, 'scheduled');
  assert.equal(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 16), undefined);
  const [job] = await jobs16();
  assert.equal(job?.status, 'queued');
  type Input = Parameters<typeof relationshipRecapJobService.run>[0];
  await createRelationshipRecapJobService(databaseRelationshipRecapJobDeps).run(job!.input as Input);
  const completed = await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 16);
  assert.equal(completed?.sourceTurnStart, 0);
  assert.equal(calls, 2);
  // Simulated crash before the durable queue's completion write: replay the persisted input in a fresh worker.
  await createRelationshipRecapJobService(databaseRelationshipRecapJobDeps).run(job!.input as Input);
  assert.equal(calls, 2);
  const source11 = (await chatStore.getChatTurnsBySequences(f.sessionId, [11])).chatTurns[0]!;
  await enrich(await crashAfterEdit(source11));
  await relationshipRecapJobService.enqueueForFinalizedTurn(await load19());
  await enqueueRecapGenerationAfterFinalization(await load19());
  assert.equal((await jobs16()).length, 1);
  assert.deepEqual(await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 16), completed);
  const next = await enrich(await crashAfterEdit(await load19(), '사랑해. 지금도 네가 소중해.'));
  await enqueueRecapGenerationAfterFinalization(next);
  const nextJobs = await jobs16();
  assert.equal(nextJobs.length, 2);
  const nextJob = nextJobs.find((row) => row.jobId !== job!.jobId)!;
  await assert.rejects(
    createRelationshipRecapJobService(databaseRelationshipRecapJobDeps).run(job!.input as Input),
    /revision changed/,
  );
  await createRelationshipRecapJobService(databaseRelationshipRecapJobDeps).run(nextJob.input as Input);
  await createRelationshipRecapJobService(databaseRelationshipRecapJobDeps).run(nextJob.input as Input);
  assert.equal(calls, 3);
  assert.equal((await intentFor(f.sessionId, 16)).revision, 2);
  assert.equal((await recapStore.getRelationshipAssessment(f.sessionId, f.userId, 16))?.revision, 3);
});

test('one local recovery enqueue error does not starve another session and remains retryable', async (t) => {
  t.mock.method(relationshipRecapJobService, 'resumePendingJobs', async () => 0);
  const bad = await fixture(4);
  const good = await fixture(4);
  await enrich(await crashAfterEdit(bad.turns[3]!));
  await enrich(await crashAfterEdit(good.turns[3]!));
  const original = relationshipRecapJobService.enqueueForFinalizedTurn;
  let errors = 0;
  const mocked = t.mock.method(
    relationshipRecapJobService,
    'enqueueForFinalizedTurn',
    async (turn: ChatTurn, local?: boolean) => {
      if (turn.sessionId === bad.sessionId) {
        errors++;
        throw new Error('fixture isolated enqueue failure');
      }
      return original(turn, local);
    },
  );
  for (let i = 0; i < 5; i++) await recoverLocalRecapEdits();
  assert.ok(errors > 0);
  assert.equal((await intentFor(good.sessionId, 0)).status, 'scheduled');
  assert.equal((await intentFor(bad.sessionId, 0)).status, 'awaiting_finalization');
  mocked.mock.restore();
  for (let i = 0; i < 5; i++) await recoverLocalRecapEdits();
  assert.equal((await intentFor(bad.sessionId, 0)).status, 'scheduled');
});

test('tail deletion removes obsolete local intent and retains chronological rewind behavior', async () => {
  const f = await fixture(8);
  await crashAfterEdit(f.turns[7]!);
  assert.ok(await intentFor(f.sessionId, 4));
  const resume = (await import('../service/relationshipRecapGenerationService.js')).relationshipRecapJobService
    .resumePendingJobs;
  const globalService = (await import('../service/relationshipRecapGenerationService.js')).relationshipRecapJobService;
  globalService.resumePendingJobs = async () => 0;
  try {
    assert.equal((await chatStore.deleteChatTurnsFromSequence(f.sessionId, 4)).deletedCount, 4);
  } finally {
    globalService.resumePendingJobs = resume;
  }
  assert.equal(await intentFor(f.sessionId, 4), undefined);
  const state = await recapStore.getRelationshipRecapState(f.sessionId, f.userId);
  assert.equal(state?.generation, 1);
  assert.equal(state?.completedThrough, 3);
  assert.equal((await db.select().from(chatTurns).where(eq(chatTurns.sessionId, f.sessionId))).length, 4);
});

test('3000-turn actual service local edit evaluates only 8–11 and preserves every other assessment and recap', async () => {
  const f = await fixture(3000);
  const makeRecap = (start: number): RecapInfo => ({
    type: 'relationship',
    recapId: buildRelationshipRecapId(f.sessionId, start, start + 3),
    sessionId: f.sessionId,
    userId: f.userId,
    characterId: f.characterId,
    profileId: f.turns[0]!.profileId,
    turnStart: start,
    turnEnd: start + 3,
    content: `state ${start}`,
    model: 'fixture',
    flagList: [],
    loreReferenceList: [],
    historyReferenceList: [],
    createdAt: f.now,
    updatedAt: f.now,
  });
  for (let start = 0; start < 3000; start += 4) {
    const recap = makeRecap(start);
    await db.insert(recaps).values({
      recapId: recap.recapId,
      sessionId: f.sessionId,
      userId: f.userId,
      characterId: f.characterId,
      recapType: 'relationship',
      turnStart: start,
      turnEnd: start + 3,
      data: recap,
      createdAt: f.now,
      updatedAt: f.now,
    });
    await db.insert(relationshipRecapAssessments).values({
      sessionId: f.sessionId,
      userId: f.userId,
      windowStart: start,
      windowEnd: start + 3,
      sourceTurnStart: start,
      sourceTurnEnd: start + 3,
      sourceHash: hashRelationshipAssessmentSourceTurns(f.turns.slice(start, start + 4)),
      assessmentVersion: RELATIONSHIP_RECAP_ASSESSMENT_VERSION,
      revision: 1,
      outcome: 'changed',
      recapId: recap.recapId,
      completedAt: f.now,
      createdAt: f.now,
      updatedAt: f.now,
    });
    const factual: RecapInfo = {
      ...recap,
      type: 'recap',
      recapId: buildRecapId(f.sessionId, start, start + 3),
      content: `facts ${start}`,
      flagList: ['canonical_factual_recap:v1', 'fixed_turn_window:4'],
    };
    await db.insert(recaps).values({
      recapId: factual.recapId,
      sessionId: f.sessionId,
      userId: f.userId,
      characterId: f.characterId,
      recapType: 'recap',
      turnStart: start,
      turnEnd: start + 3,
      data: factual,
      createdAt: f.now,
      updatedAt: f.now,
    });
  }
  const beforeRecaps = await db.select().from(recaps).where(eq(recaps.sessionId, f.sessionId));
  await db.execute(sql`insert into memory_embeddings
    (embedding_id,source_type,source_id,content_type,user_id,character_id,session_id,content,content_hash,embedding_model,embedding_version,embedding,metadata,active,created_at,updated_at)
    select recap_id,'recap',recap_id,'primary',user_id,character_id,session_id,'fixture',recap_id,'text-embedding-3-large',1,
      array_fill(0::real,array[${NATIVE_EMBEDDING_DIMENSIONS}::int])::vector,'{}'::jsonb,true,now(),now() from recaps where session_id=${f.sessionId}`);
  const beforeEmbeddings = await db
    .select({
      sourceId: memoryEmbeddings.sourceId,
      active: memoryEmbeddings.active,
      updatedAt: memoryEmbeddings.updatedAt,
    })
    .from(memoryEmbeddings)
    .where(eq(memoryEmbeddings.sessionId, f.sessionId));
  const beforeAssessments = await db
    .select()
    .from(relationshipRecapAssessments)
    .where(eq(relationshipRecapAssessments.sessionId, f.sessionId));
  const raw = await crashAfterEdit(f.turns[11]!);
  const finalized = await enrich(raw);
  const windows: number[][] = [];
  let predecessor: RecapInfo | undefined;
  const relation = createRelationshipRecapJobService(
    {
      ...databaseRelationshipRecapJobDeps,
      generateSnapshot: async (turns, previous) => {
        windows.push(turns.map((turn) => turn.sequence));
        predecessor = previous;
        return unchanged;
      },
    },
    {
      schedule: async (id, input) => {
        const result = await relation.run(input);
        return {
          jobId: id,
          status: 'completed',
          attempts: 1,
          maxAttempts: 3,
          result,
          createdAt: f.now,
          updatedAt: f.now,
        };
      },
    },
  );
  await relation.enqueueForFinalizedTurn(finalized, true);
  assert.deepEqual(windows, [[8, 9, 10, 11]]);
  assert.equal(predecessor?.recapId, makeRecap(4).recapId);
  const afterRecaps = await db.select().from(recaps).where(eq(recaps.sessionId, f.sessionId));
  const afterAssessments = await db
    .select()
    .from(relationshipRecapAssessments)
    .where(eq(relationshipRecapAssessments.sessionId, f.sessionId));
  assert.deepEqual(
    afterRecaps.filter((row) => row.turnStart !== 8),
    beforeRecaps.filter((row) => row.turnStart !== 8),
  );
  assert.deepEqual(
    afterAssessments.filter((row) => row.windowStart !== 8),
    beforeAssessments.filter((row) => row.windowStart !== 8),
  );
  assert.equal(afterAssessments.find((row) => row.windowStart === 8)?.outcome, 'unchanged');
  assert.equal(afterAssessments.find((row) => row.windowStart === 8)?.revision, 2);
  const afterEmbeddings = await db
    .select({
      sourceId: memoryEmbeddings.sourceId,
      active: memoryEmbeddings.active,
      updatedAt: memoryEmbeddings.updatedAt,
    })
    .from(memoryEmbeddings)
    .where(eq(memoryEmbeddings.sessionId, f.sessionId));
  const editedRecapId = makeRecap(8).recapId;
  const editedFactualId = buildRecapId(f.sessionId, 8, 11);
  const unrelated = (row: { sourceId: string }) => ![editedRecapId, editedFactualId].includes(row.sourceId);
  assert.deepEqual(afterEmbeddings.filter(unrelated), beforeEmbeddings.filter(unrelated));
  assert.equal(afterEmbeddings.find((row) => row.sourceId === editedRecapId)?.active, false);
  assert.equal(afterEmbeddings.find((row) => row.sourceId === editedFactualId)?.active, false);
  assert.equal((await recapStore.getLatestRecap(f.sessionId, f.userId, 'relationship'))?.turnEnd, 2999);
  const factualWindows: number[][] = [];
  const factual = createRecapGenerationJobService(
    {
      ...databaseRecapGenerationJobDeps,
      generateRecap: async (turns) => {
        factualWindows.push(turns.map((turn) => turn.sequence));
        return { entries: [{ turnStart: 8, turnEnd: 11, fact: 'edited facts' }], confirmedState: null, flags: [] };
      },
    },
    {
      schedule: async (id, input) => {
        const result = await factual.run(input);
        return {
          jobId: id,
          status: 'completed',
          attempts: 1,
          maxAttempts: 3,
          result,
          createdAt: f.now,
          updatedAt: f.now,
        };
      },
    },
  );
  await factual.enqueueForFinalizedTurn(finalized, true, 1);
  assert.deepEqual(factualWindows, [[8, 9, 10, 11]]);
  assert.equal(await recapStore.hasRecap(buildRecapId(f.sessionId, 8, 11), f.sessionId, f.userId), true);
  const jobs = await db
    .select()
    .from(backgroundJobs)
    .where(sql`${backgroundJobs.input}->>'sessionId' = ${f.sessionId}`);
  assert.ok(
    jobs.some(
      (job) =>
        job.kind === 'embedding' && (job.input as { sourceId: string }).sourceId === buildRecapId(f.sessionId, 8, 11),
    ),
  );
});
