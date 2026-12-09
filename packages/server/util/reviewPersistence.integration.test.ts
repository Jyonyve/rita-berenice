import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { ApiError, type ChatTurn, type ChatTurnCdo, type TempChatTurn } from '@rita-berenice/shared/domain';
import { createBasicChatTurn } from '@rita-berenice/shared/util';
import { getDatabase, closeDatabase } from '../db/postgresClient.js';
import {
  backgroundJobs,
  chatTurns,
  memoryEmbeddings,
  recaps,
  relationshipRecapPendingWindows,
  relationshipRecapStates,
  tempChatTurns,
} from '../db/schema.js';
import { DurableBackgroundQueue } from './durableBackgroundQueue.js';
import { tempStore } from '../store/tempStore.js';
import { chatStore } from '../store/chatStore.js';
import { invalidateFactualRecaps, INVALIDATED_FACTUAL_RECAP_FLAG } from '../store/factualRecapInvalidation.js';
import { lockCurrentEmbeddingSource, NATIVE_EMBEDDING_DIMENSIONS } from '../service/embeddingService.js';
import { createFinalizationJobService, finalizationJobService } from '../service/finalizationJobService.js';
import { credentialStore } from '../store/credentialStore.js';
import { recapStore } from '../store/recapStore.js';
import {
  createRelationshipRecapJobService,
  databaseRelationshipRecapJobDeps,
  relationshipRecapJobService,
  type GeneratedRelationshipSnapshot,
} from '../service/relationshipRecapGenerationService.js';
import { assertDisposableReviewDatabase } from './reviewTestDatabase.js';

// This suite writes only to its disposable CI database.
const reviewUrl = assertDisposableReviewDatabase('reviewPersistence integration suite');
const db = getDatabase();
const now = new Date().toISOString();
const userId = 'review-user';
const characterId = 'review_character';
const sessionId = 'review_character_session';
// Disposable fixture users hold no real credentials by design: no paid providers or
// secrets in tests. The recap pre-flight skips un-routable users before any durable
// write, so this suite runs as a routable fixture user to exercise the post-guard
// lifecycle and recovery paths. Guard-first skipping itself stays pinned by
// recapModelRoute.test.ts.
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

const insertActiveChatEmbedding = async (turn: ChatTurn, content: string): Promise<void> => {
  await db.execute(sql`insert into memory_embeddings
    (embedding_id, source_type, source_id, content_type, user_id, character_id, session_id, content,
     content_hash, embedding_model, embedding_version, embedding, metadata, active, created_at, updated_at)
    values (${randomUUID()}, 'chat', ${turn.chatTurnId}, 'primary', ${turn.userId}, ${turn.characterId},
      ${turn.sessionId}, ${content}, ${randomUUID()}, 'text-embedding-3-large', 1,
      array_fill(0::real, array[${NATIVE_EMBEDDING_DIMENSIONS}::int])::vector, '{}'::jsonb, true, ${now}::timestamptz, ${now}::timestamptz)`);
};

const activeChatEmbeddingCount = async (chatTurnId: string): Promise<number> =>
  (
    await db
      .select({ embeddingId: memoryEmbeddings.embeddingId })
      .from(memoryEmbeddings)
      .where(
        and(
          eq(memoryEmbeddings.sourceType, 'chat'),
          eq(memoryEmbeddings.sourceId, chatTurnId),
          eq(memoryEmbeddings.active, true),
        ),
      )
  ).length;

test('durable work survives a new queue instance and two claimants execute once', async () => {
  const kind = randomUUID();
  const id = randomUUID();
  let calls = 0;
  const worker = async (input: { value: number }) => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return input.value;
  };
  const producer = new DurableBackgroundQueue(kind, worker);
  await producer.enqueue(id, { value: 42 });
  assert.equal((await producer.get(id))?.status, 'queued');
  const restarted = new DurableBackgroundQueue(kind, worker);
  const competitor = new DurableBackgroundQueue(kind, worker);
  await Promise.all([restarted.drain(), competitor.drain()]);
  assert.equal(calls, 1);
  assert.equal((await restarted.get(id))?.result, 42);
  await producer.enqueue(id, { value: 999 });
  await producer.drain();
  assert.equal(calls, 1);
});

test('expired leases recover, while exhausted jobs stop retrying', async () => {
  const kind = randomUUID();
  const id = randomUUID();
  let calls = 0;
  const queue = new DurableBackgroundQueue(kind, async () => ++calls);
  await queue.enqueue(id, {});
  await db
    .update(backgroundJobs)
    .set({ status: 'running', attempts: 1, leaseToken: 'dead-worker', leaseUntil: '2000-01-01T00:00:00Z' })
    .where(eq(backgroundJobs.jobId, id));
  await queue.drain();
  assert.equal((await queue.get(id))?.status, 'completed');
  assert.equal((await queue.get(id))?.attempts, 2);
  const exhaustedId = randomUUID();
  await queue.enqueue(exhaustedId, {});
  await db
    .update(backgroundJobs)
    .set({ status: 'running', attempts: 3, leaseUntil: '2000-01-01T00:00:00Z' })
    .where(eq(backgroundJobs.jobId, exhaustedId));
  await queue.drain();
  assert.equal((await queue.get(exhaustedId))?.status, 'failed');
  assert.equal(calls, 1);
});

test('only an explicit retry resets an exhausted durable job', async () => {
  const kind = randomUUID();
  const id = randomUUID();
  let allowCompletion = false;
  let calls = 0;
  const queue = new DurableBackgroundQueue(kind, async () => {
    calls += 1;
    if (!allowCompletion) throw new Error('fixture failure');
    return 'recovered';
  });

  await queue.enqueue(id, {});
  await queue.drain();
  await queue.drain();
  await queue.drain();
  const failed = await queue.get(id);
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.attempts, 3);

  // Automatic scheduling stays idempotent and does not buy another three provider attempts.
  await queue.enqueue(id, {});
  assert.equal((await queue.get(id))?.attempts, 3);

  allowCompletion = true;
  const [firstRetry, concurrentRetry] = await Promise.all([queue.retryFailed(id), queue.retryFailed(id)]);
  assert.equal(firstRetry?.status, 'queued');
  assert.equal(concurrentRetry?.status, 'queued');
  await queue.drain();
  const completed = await queue.get(id);
  assert.equal(completed?.status, 'completed');
  assert.equal(completed?.attempts, 1);
  assert.equal(completed?.result, 'recovered');
  assert.equal(calls, 4);

  // Completed work and live leases are never reset by the explicit failed-only operation.
  assert.equal((await queue.retryFailed(id))?.status, 'completed');
  assert.equal((await queue.get(id))?.attempts, 1);
});

test('version guards prevent lost temp writes, resurrection and stale memory', async () => {
  await db.execute(
    sql`insert into users values (${userId}, 'review@example.invalid', 'review-user', '{}'::jsonb, ${now}::timestamptz, ${now}::timestamptz)`,
  );
  await db.execute(
    sql`insert into characters values (${characterId}, ${userId}, 'review-character', '{}'::jsonb, ${now}::timestamptz, ${now}::timestamptz)`,
  );
  await db.execute(
    sql`insert into sessions (session_id,user_id,character_id,data,created_at,updated_at) values (${sessionId},${userId},${characterId},'{}'::jsonb,${now}::timestamptz,${now}::timestamptz)`,
  );
  const temp = {
    tempTurnId: 'temp-review',
    sessionId,
    userId,
    sequence: 0,
    createdAt: now,
    updatedAt: now,
    chatTurnSets: [],
    setCount: 0,
    fixedSetNo: -1,
    type: 'temp',
  } as TempChatTurn;
  const created = await tempStore.saveTempChatTurn(temp, { createOnly: true });
  temp.updatedAt = created.updatedAt;
  const writes = await Promise.allSettled([tempStore.saveTempChatTurn(temp), tempStore.saveTempChatTurn(temp)]);
  assert.equal(writes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(writes.filter((result) => result.status === 'rejected').length, 1);
  await db.delete(tempChatTurns).where(eq(tempChatTurns.sessionId, sessionId));
  await assert.rejects(tempStore.saveTempChatTurn(temp), (error) => error instanceof ApiError && error.status === 409);

  const turn = {
    chatTurnId: 'review-turn',
    sessionId,
    userId,
    characterId,
    profileId: 'profile',
    sequence: 0,
    createdAt: now,
    updatedAt: now,
    request: { entries: [] },
    response: { entries: [] },
    summary: '',
    memoryChunk: '',
  } as unknown as ChatTurn;
  await chatStore.storeChatTurn(turn, { enqueueEmbedding: false, insertOnly: true });
  const input = {
    sourceType: 'chat' as const,
    sourceId: turn.chatTurnId,
    userId,
    content: 'test',
    expectedSourceUpdatedAt: now,
  };
  assert.equal(await db.transaction((tx) => lockCurrentEmbeddingSource(tx, input)), true);
  assert.equal(
    await db.transaction((tx) =>
      lockCurrentEmbeddingSource(tx, { ...input, expectedSourceUpdatedAt: '2000-01-01T00:00:00Z' }),
    ),
    false,
  );
  await db.delete(chatTurns).where(eq(chatTurns.chatTurnId, turn.chatTurnId));
  await assert.rejects(
    chatStore.storeChatTurn(turn, { enqueueEmbedding: false, expectedUpdatedAt: now }),
    (error) => error instanceof ApiError && error.status === 409,
  );
  assert.equal(await db.transaction((tx) => lockCurrentEmbeddingSource(tx, input)), false);

  for (const type of ['recap', 'relationship']) {
    await db.execute(sql`insert into recaps (recap_id, session_id, character_id, user_id, recap_type, turn_start, turn_end, data, created_at, updated_at)
      values (${type},${sessionId},${characterId},${userId},${type},0,3,'{"flagList":[],"content":"preserved"}'::jsonb,${now}::timestamptz,${now}::timestamptz)`);
  }
  await db.transaction((tx) => invalidateFactualRecaps(tx, sessionId, 1, 1));
  const factual = await db.query.recaps.findFirst({ where: eq(recaps.recapId, 'recap') });
  const relational = await db.query.recaps.findFirst({ where: eq(recaps.recapId, 'relationship') });
  assert.equal(factual?.data.content, 'preserved');
  assert.ok(factual?.data.flagList.includes(INVALIDATED_FACTUAL_RECAP_FLAG));
  assert.deepEqual(relational?.data.flagList, []);
  await chatStore.storeChatTurn(turn, { enqueueEmbedding: false, insertOnly: true });
  const queued = new DurableBackgroundQueue('embedding', async () => ({}));
  const queuedId = randomUUID();
  await queued.enqueue(queuedId, input);
  assert.equal((await chatStore.deleteChatTurnsFromSequence(sessionId, 0)).deletedCount, 1);
  assert.equal(await queued.get(queuedId), undefined);
  assert.equal(await chatStore.hasChatTurn(turn.chatTurnId), false);
});

test('a local relationship edit leaves the chronological cursor and unrelated pending work intact', async () => {
  await db.delete(relationshipRecapPendingWindows).where(eq(relationshipRecapPendingWindows.sessionId, sessionId));
  await db.delete(relationshipRecapStates).where(eq(relationshipRecapStates.sessionId, sessionId));
  await db.insert(relationshipRecapStates).values({
    sessionId,
    userId,
    generation: 0,
    pendingFrom: 0,
    pendingThrough: 3,
    completedThrough: -1,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(relationshipRecapPendingWindows).values({
    sessionId,
    userId,
    windowStart: 0,
    windowEnd: 3,
    generation: 0,
    createdAt: now,
    updatedAt: now,
  });
  await db.transaction((tx) => recapStore.invalidateRelationshipRecaps(tx, sessionId, userId, 5));
  let state = await recapStore.getRelationshipRecapState(sessionId, userId);
  let [pending] = await db
    .select()
    .from(relationshipRecapPendingWindows)
    .where(
      and(eq(relationshipRecapPendingWindows.sessionId, sessionId), eq(relationshipRecapPendingWindows.windowStart, 0)),
    );
  assert.equal(state?.generation, 0);
  assert.equal(state?.pendingFrom, 0);
  assert.equal(pending?.generation, 0);

  await db.delete(relationshipRecapPendingWindows).where(eq(relationshipRecapPendingWindows.sessionId, sessionId));
  await db.delete(relationshipRecapStates).where(eq(relationshipRecapStates.sessionId, sessionId));
  await db.transaction((tx) => recapStore.invalidateRelationshipRecaps(tx, sessionId, userId, 5));
  state = await recapStore.getRelationshipRecapState(sessionId, userId);
  assert.equal(state, undefined);
  await recapStore.markRelationshipWindowPending({
    sessionId,
    userId,
    windowStart: 8,
    windowEnd: 11,
    generation: 0,
  });
  state = await recapStore.getRelationshipRecapState(sessionId, userId);
  assert.equal(state?.pendingFrom, 8);
  assert.equal(state?.pendingThrough, 11);
});

test('PostgreSQL relationship lifecycle advances across a no-signal window without restart', async () => {
  const lifecycleSessionId = `${sessionId}_relationship_${randomUUID()}`;
  await db.execute(sql`insert into sessions (session_id,user_id,character_id,data,created_at,updated_at)
    values (${lifecycleSessionId},${userId},${characterId},'{}'::jsonb,${now}::timestamptz,${now}::timestamptz)`);
  const makeMessage = (sequence: number, role: 'user' | 'assistant') =>
    ({
      entries: [{ type: 'dialogue', prompt: `${role} ${sequence}` }],
      type: 'message',
      model: 'fixture',
      emotion: 'neutral',
      showName: role,
      role,
      messageType: role === 'user' ? 'request' : 'response',
      sequence,
      sessionId: lifecycleSessionId,
      updatedAt: now,
      createdAt: now,
      messageId: `${lifecycleSessionId}_${sequence}_${role}`,
    }) as ChatTurnCdo['request'];
  const turns = Array.from({ length: 12 }, (_, sequence) => ({
    ...createBasicChatTurn({
      userId,
      sessionId: lifecycleSessionId,
      characterId,
      profileId: 'profile',
      sequence,
      request: makeMessage(sequence, 'user'),
      response: makeMessage(sequence, 'assistant'),
    } as ChatTurnCdo),
    relationshipShiftList: sequence === 3 || sequence === 11 ? ['Character-User:boundary_changed'] : [],
  }));
  for (const turn of turns) await chatStore.storeChatTurn(turn, { enqueueEmbedding: false, insertOnly: true });
  let releaseFirst: (() => void) | undefined;
  const firstStarted = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstCall = true;
  const changed: GeneratedRelationshipSnapshot = {
    stateChange: 'changed',
    relationshipNarrative: '샘플캐릭터와 가상인물는 서로의 경계를 다시 확인했다.',
    relationshipStatus: '관계가 바뀌었다.',
    characterStance: null,
    userStance: null,
    establishedBoundaries: [],
    activeCommitments: [],
    unresolvedTensions: [],
    interactionNorms: [],
    stablePatterns: [],
    relationshipTrajectory: null,
    recentChanges: ['경계가 바뀌었다.'],
    evidenceSequences: [3],

    observation: null,
    observationEvidenceSequences: [],
    flags: [],
  };
  const service = createRelationshipRecapJobService(
    {
      ...databaseRelationshipRecapJobDeps,
      getTurnsBySequences: async (id, sequences) => (await chatStore.getChatTurnsBySequences(id, sequences)).chatTurns,
      getLatestRelationshipRecap: (id, owner) => recapStore.getLatestRecap(id, owner, 'relationship'),
      generateSnapshot: async (source) => {
        if (firstCall) {
          firstCall = false;
          await firstStarted;
        }
        return { ...changed, evidenceSequences: [source.at(-1)!.sequence] };
      },
      storeRecapIfAbsent: (recap, source, guard) => recapStore.storeRecapIfAbsent(recap, source, guard),
      pendingWindowStore: {
        getEarliest: (id, owner) => recapStore.getEarliestPendingRelationshipWindow(id, owner),
        markPending: (window) => recapStore.markRelationshipWindowPending(window),
        clear: (window) => recapStore.clearRelationshipWindowPending(window),
        listPending: (limit) => recapStore.listPendingRelationshipWindows(limit),
      },
      assessmentStore: {
        getAssessment: (id, owner, start) => recapStore.getRelationshipAssessment(id, owner, start, true),
        recordAssessment: (assessment) => recapStore.recordRelationshipAssessment(assessment),
      },
      stateStore: {
        getState: (id, owner) => recapStore.getRelationshipRecapState(id, owner),
        listNeedingResume: (limit) => recapStore.listRelationshipRecapStatesNeedingResume(limit),
        advance: (id, owner, generation, start, end) =>
          recapStore.advanceRelationshipRecapState(id, owner, generation, start, end),
      },
    },
    { retryDelayMs: 1 },
  );
  await service.enqueueForFinalizedTurn(turns[11]!);
  releaseFirst?.();
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const state = await recapStore.getRelationshipRecapState(lifecycleSessionId, userId);
    if (state?.pendingFrom === undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(
    (await recapStore.getRelationshipRecapState(lifecycleSessionId, userId))?.pendingFrom,
    undefined,
    JSON.stringify(service.get(`relationship-assessment:${lifecycleSessionId}:8-11`)),
  );
  assert.equal((await recapStore.getLatestRecap(lifecycleSessionId, userId, 'relationship'))?.turnEnd, 11);
  const finalAssessment = await recapStore.getRelationshipAssessment(lifecycleSessionId, userId, 8);
  assert.equal(finalAssessment?.windowEnd, 11);
  assert.equal(finalAssessment?.outcome, 'changed');
  assert.equal(finalAssessment?.generation, 0);
});

test('relationship recovery preserves completed history after a later source edit', async () => {
  const editSessionId = `${sessionId}_relationship_edit_${randomUUID()}`;
  await db.execute(sql`insert into sessions (session_id,user_id,character_id,data,created_at,updated_at)
    values (${editSessionId},${userId},${characterId},'{}'::jsonb,${now}::timestamptz,${now}::timestamptz)`);
  const makeMessage = (sequence: number, role: 'user' | 'assistant', prompt = `${role} ${sequence}`) =>
    ({
      entries: [{ type: 'dialogue', prompt }],
      type: 'message',
      model: 'fixture',
      emotion: 'neutral',
      showName: role,
      role,
      messageType: role === 'user' ? 'request' : 'response',
      sequence,
      sessionId: editSessionId,
      updatedAt: now,
      createdAt: now,
      messageId: `${editSessionId}_${sequence}_${role}`,
    }) as ChatTurnCdo['request'];
  const makeTurn = (sequence: number) => ({
    ...createBasicChatTurn({
      userId,
      sessionId: editSessionId,
      characterId,
      profileId: 'profile',
      sequence,
      request: makeMessage(sequence, 'user'),
      response: makeMessage(sequence, 'assistant'),
    } as ChatTurnCdo),
    relationshipShiftList: sequence % 4 === 3 ? [`Character-User:window_${sequence}`] : [],
    summary: 'Finalized relationship fixture',
    memoryChunk: 'Finalized source',
  });
  const turns = Array.from({ length: 12 }, (_, sequence) => makeTurn(sequence));
  for (const turn of turns) await chatStore.storeChatTurn(turn, { enqueueEmbedding: false, insertOnly: true });

  const generatedWindows: Array<{ end: number; sourceNine?: string }> = [];
  const service = createRelationshipRecapJobService(
    {
      ...databaseRelationshipRecapJobDeps,
      getTurnsBySequences: async (id, sequences) => (await chatStore.getChatTurnsBySequences(id, sequences)).chatTurns,
      getLatestRelationshipRecap: (id, owner) => recapStore.getLatestRecap(id, owner, 'relationship'),
      generateSnapshot: async (source) => {
        generatedWindows.push({
          end: source.at(-1)!.sequence,
          sourceNine: source
            .find((turn) => turn.sequence === 9)
            ?.request.entries.map((entry) => entry.prompt)
            .join(' '),
        });
        return {
          stateChange: 'changed',
          relationshipNarrative: `두 사람은 현재 ${source.at(-1)!.sequence}번 턴에서 이전보다 서로를 다르게 대했다.`,
          relationshipStatus: `state through ${source.at(-1)!.sequence}`,
          characterStance: null,
          userStance: null,
          establishedBoundaries: [],
          activeCommitments: [],
          unresolvedTensions: [],
          interactionNorms: [],
          stablePatterns: [],
          relationshipTrajectory: null,
          recentChanges: [`source through ${source.at(-1)!.sequence}`],
          evidenceSequences: [source.at(-1)!.sequence],

          observation: null,
          observationEvidenceSequences: [],
          flags: [],
        } satisfies GeneratedRelationshipSnapshot;
      },
      storeRecapIfAbsent: (recap, source, guard) => recapStore.storeRecapIfAbsent(recap, source, guard),
      pendingWindowStore: {
        getEarliest: (id, owner) => recapStore.getEarliestPendingRelationshipWindow(id, owner),
        markPending: (window) => recapStore.markRelationshipWindowPending(window),
        clear: (window) => recapStore.clearRelationshipWindowPending(window),
        listPending: (limit) => recapStore.listPendingRelationshipWindows(limit),
      },
      assessmentStore: {
        getAssessment: (id, owner, start) => recapStore.getRelationshipAssessment(id, owner, start, true),
        recordAssessment: (assessment) => recapStore.recordRelationshipAssessment(assessment),
      },
      stateStore: {
        getState: (id, owner) => recapStore.getRelationshipRecapState(id, owner),
        listNeedingResume: (limit) => recapStore.listRelationshipRecapStatesNeedingResume(limit),
        advance: (id, owner, generation, start, end) =>
          recapStore.advanceRelationshipRecapState(id, owner, generation, start, end),
      },
    },
    { retryDelayMs: 1 },
  );
  const waitForIdle = async (expectedEnd: number) => {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const state = await recapStore.getRelationshipRecapState(editSessionId, userId);
      const latest = await recapStore.getLatestRecap(editSessionId, userId, 'relationship');
      if (state?.pendingFrom === undefined && latest?.turnEnd === expectedEnd) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(
      `relationship recovery did not finish: ${JSON.stringify(await recapStore.getRelationshipRecapState(editSessionId, userId))}`,
    );
  };

  // Online enqueue owns exactly one cadence window per finalized turn (bounded
  // candidate set): earlier windows are covered when their own fourth turn
  // finalizes, not as a side effect of a later turn. Drive each window the way
  // production does instead of relying on the removed full-history walk.
  await service.enqueueForFinalizedTurn(turns[3]!);
  await service.enqueueForFinalizedTurn(turns[7]!);
  await service.enqueueForFinalizedTurn(turns[11]!);
  await waitForIdle(11);
  assert.deepEqual(
    generatedWindows.map((window) => window.end),
    [3, 7, 11],
  );
  const readRecap = async (recapId: string) =>
    (await db.query.recaps.findFirst({ where: eq(recaps.recapId, recapId) }))?.data;
  const preservedRecap3 = await readRecap(`${editSessionId}_0to3_relationship`);
  const preservedRecap7 = await readRecap(`${editSessionId}_4to7_relationship`);
  assert.ok(preservedRecap3);
  assert.ok(preservedRecap7);
  const assessment0 = await recapStore.getRelationshipAssessment(editSessionId, userId, 0);
  const assessment4 = await recapStore.getRelationshipAssessment(editSessionId, userId, 4);

  const originalResume = relationshipRecapJobService.resumePendingJobs;
  const originalFinalizationEnqueue = finalizationJobService.enqueue;
  relationshipRecapJobService.resumePendingJobs = async () => 0;
  finalizationJobService.enqueue = async () => undefined as never;
  try {
    await chatStore.updateChatTurn(
      turns[9]!.chatTurnId,
      {
        request: makeMessage(9, 'user', 'edited user 9'),
      },
      turns[9]!.updatedAt,
    );
  } finally {
    relationshipRecapJobService.resumePendingJobs = originalResume;
    finalizationJobService.enqueue = originalFinalizationEnqueue;
  }
  const invalidatedState = await recapStore.getRelationshipRecapState(editSessionId, userId);
  assert.equal(invalidatedState?.generation, 0);
  assert.equal(invalidatedState?.pendingFrom, undefined);
  assert.equal(invalidatedState?.completedThrough, 11);

  // Complete mock enrichment of the actual persisted edit before local eligibility.
  const editedSource = (await db.query.chatTurns.findFirst({ where: eq(chatTurns.chatTurnId, turns[9]!.chatTurnId) }))!
    .data;
  const finalizedEdit = {
    ...editedSource,
    summary: 'latest fixture enrichment',
    memoryChunk: 'latest fixture',
    updatedAt: new Date(Date.parse(editedSource.updatedAt) + 1).toISOString(),
  };
  await chatStore.storeChatTurn(finalizedEdit, { expectedUpdatedAt: editedSource.updatedAt, enqueueEmbedding: false });
  await service.enqueueForFinalizedTurn(finalizedEdit, true);
  await waitForIdle(11);
  assert.deepEqual(await readRecap(`${editSessionId}_0to3_relationship`), preservedRecap3);
  assert.deepEqual(await readRecap(`${editSessionId}_4to7_relationship`), preservedRecap7);
  assert.deepEqual(await recapStore.getRelationshipAssessment(editSessionId, userId, 0), assessment0);
  assert.deepEqual(await recapStore.getRelationshipAssessment(editSessionId, userId, 4), assessment4);
  assert.equal((await recapStore.getRelationshipAssessment(editSessionId, userId, 8))?.generation, 0);
  assert.ok(generatedWindows.some((window) => window.end === 11 && window.sourceNine === 'edited user 9'));
  assert.deepEqual(
    generatedWindows.map((window) => window.end),
    [3, 7, 11, 11],
  );

  const laterTurns = Array.from({ length: 4 }, (_, index) => makeTurn(index + 12));
  for (const turn of laterTurns) await chatStore.storeChatTurn(turn, { enqueueEmbedding: false, insertOnly: true });
  await service.enqueueForFinalizedTurn(laterTurns[3]!);
  await waitForIdle(15);
  assert.equal((await recapStore.getRelationshipAssessment(editSessionId, userId, 12))?.generation, 0);
  assert.equal((await recapStore.getRelationshipRecapState(editSessionId, userId))?.pendingFrom, undefined);
  assert.deepEqual(
    generatedWindows.map((window) => window.end),
    [3, 7, 11, 11, 15],
  );
});

test('an edited PostgreSQL turn is re-finalized from its newly persisted source', async () => {
  const sequence = 100;
  const turnId = `review-edit-${randomUUID()}`;
  const message = (role: 'user' | 'assistant', prompt: string) =>
    ({
      entries: [{ type: 'dialogue', prompt }],
      type: 'message',
      model: 'fixture',
      emotion: 'neutral',
      showName: role === 'user' ? 'Review user' : 'Review character',
      role,
      messageType: role === 'user' ? 'request' : 'response',
      sequence,
      sessionId,
      updatedAt: now,
      createdAt: now,
      messageId: `${turnId}-${role}`,
    }) as ChatTurnCdo['request'];
  const original = {
    userId,
    sessionId,
    sequence,
    request: message('user', 'old source'),
    response: message('assistant', 'old response'),
  } as ChatTurnCdo;
  const finalized = {
    ...createBasicChatTurn(original),
    summary: 'Old metadata must not survive the edit.',
    memoryChunk: 'Old source.',
  };
  await chatStore.storeChatTurn(finalized, { enqueueEmbedding: false, insertOnly: true });
  await insertActiveChatEmbedding(finalized, 'old source');
  assert.equal(await activeChatEmbeddingCount(finalized.chatTurnId), 1);

  const edited = {
    ...original,
    request: message('user', 'edited source'),
  } as ChatTurnCdo;
  const basicEdited = createBasicChatTurn(edited);
  basicEdited.createdAt = finalized.createdAt;
  basicEdited.updatedAt = new Date(Math.max(Date.now(), Date.parse(finalized.updatedAt) + 1)).toISOString();
  await chatStore.storeChatTurn(basicEdited, {
    enqueueEmbedding: false,
    expectedUpdatedAt: finalized.updatedAt,
    invalidateRecaps: true,
    deactivateExistingEmbedding: true,
  });
  assert.equal((await chatStore.getChatTurn(basicEdited.chatTurnId)).chatTurns[0]?.summary, '');
  assert.equal(await activeChatEmbeddingCount(basicEdited.chatTurnId), 0);
  assert.equal(
    await db.transaction((tx) =>
      lockCurrentEmbeddingSource(tx, {
        sourceType: 'chat',
        sourceId: finalized.chatTurnId,
        userId,
        content: 'old source',
        expectedSourceUpdatedAt: finalized.updatedAt,
      }),
    ),
    false,
  );

  let enrichCalls = 0;
  const recapSources: string[] = [];
  const service = createFinalizationJobService({
    storeChatTurn: (turn, options) => chatStore.storeChatTurn(turn, { ...options }),
    getStoredTurn: async (chatTurnId) => (await chatStore.getChatTurn(chatTurnId)).chatTurns[0],
    enrichChatTurn: async (turn) => {
      enrichCalls += 1;
      return { ...turn, summary: `Fresh: ${turn.request.entries[0].prompt}`, memoryChunk: 'Fresh source.' };
    },
    enqueueRecapForTurn: async (turn) => {
      recapSources.push(turn.request.entries[0].prompt);
    },
    persistJob: async () => undefined,
    readPersistedJob: async () => undefined,
    listResumableJobs: async () => [],
    markResumed: async () => undefined,
  });
  await service.enqueue(edited);
  for (let attempt = 0; attempt < 100 && (await service.get(sessionId, sequence))?.status !== 'completed'; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));

  const stored = (await chatStore.getChatTurn(basicEdited.chatTurnId)).chatTurns[0];
  assert.equal(enrichCalls, 1);
  assert.equal(stored?.request.entries[0].prompt, 'edited source');
  assert.equal(stored?.summary, 'Fresh: edited source');
  assert.deepEqual(recapSources, ['edited source']);
});

test("a failed re-finalization keeps an edited turn's prior embedding out of PostgreSQL retrieval", async () => {
  const sequence = 101;
  const input = {
    userId,
    sessionId,
    sequence,
    request: {
      entries: [{ type: 'dialogue', prompt: 'old searchable request' }],
      type: 'message',
      model: 'fixture',
      emotion: 'neutral',
      showName: 'Review user',
      role: 'user',
      messageType: 'request',
      sessionId,
      sequence,
      messageId: `review-failed-${randomUUID()}`,
      createdAt: now,
      updatedAt: now,
    },
    response: {
      entries: [{ type: 'dialogue', prompt: 'old searchable response' }],
      type: 'message',
      model: 'fixture',
      emotion: 'neutral',
      showName: 'Review character',
      role: 'assistant',
      messageType: 'response',
      sessionId,
      sequence,
      messageId: `review-failed-${randomUUID()}`,
      createdAt: now,
      updatedAt: now,
    },
  } as ChatTurnCdo;
  const finalized = { ...createBasicChatTurn(input), summary: 'Old metadata.', memoryChunk: 'Old source.' };
  await chatStore.storeChatTurn(finalized, { enqueueEmbedding: false, insertOnly: true });
  await insertActiveChatEmbedding(finalized, 'old searchable request');

  const edited = {
    ...input,
    request: { ...input.request, entries: [{ type: 'dialogue', prompt: 'edited request' }] },
  } as ChatTurnCdo;
  const basicEdited = createBasicChatTurn(edited);
  basicEdited.createdAt = finalized.createdAt;
  basicEdited.updatedAt = new Date(Math.max(Date.now(), Date.parse(finalized.updatedAt) + 1)).toISOString();
  await chatStore.storeChatTurn(basicEdited, {
    enqueueEmbedding: false,
    expectedUpdatedAt: finalized.updatedAt,
    deactivateExistingEmbedding: true,
  });
  assert.equal(await activeChatEmbeddingCount(basicEdited.chatTurnId), 0);

  const service = createFinalizationJobService({
    storeChatTurn: (turn, options) => chatStore.storeChatTurn(turn, options),
    getStoredTurn: async (chatTurnId) => (await chatStore.getChatTurn(chatTurnId)).chatTurns[0],
    enrichChatTurn: async () => {
      throw new Error('fixture enrichment failure');
    },
    enqueueRecapForTurn: async () => undefined,
    persistJob: async () => undefined,
    readPersistedJob: async () => undefined,
    listResumableJobs: async () => [],
    markResumed: async () => undefined,
  });
  await service.enqueue(edited);
  for (let attempt = 0; attempt < 500 && (await service.get(sessionId, sequence))?.status !== 'failed'; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));

  assert.equal((await service.get(sessionId, sequence))?.status, 'failed');
  assert.equal(await activeChatEmbeddingCount(basicEdited.chatTurnId), 0);
});

test('PostgreSQL JSONB canonicalization preserves finalization retry identity', async () => {
  const sequence = 99;
  const turnId = `review-jsonb-${randomUUID()}`;
  const message = (role: 'user' | 'assistant', prompt: string) =>
    ({
      entries: [{ type: 'dialogue', prompt }],
      type: 'message',
      model: 'fixture',
      emotion: 'neutral',
      showName: role === 'user' ? 'Review user' : 'Review character',
      role,
      messageType: role === 'user' ? 'request' : 'response',
      sequence,
      sessionId,
      updatedAt: now,
      createdAt: now,
      messageId: `${turnId}-${role}`,
    }) as ChatTurnCdo['request'];
  const input = {
    userId,
    sessionId,
    sequence,
    request: message('user', 'same JSONB input'),
    response: message('assistant', 'same JSONB response'),
  } as ChatTurnCdo;
  const service = createFinalizationJobService({
    storeChatTurn: (turn, options) => chatStore.storeChatTurn(turn, { ...options, enqueueEmbedding: false }),
    getStoredTurn: async (chatTurnId) => {
      if (!(await chatStore.hasChatTurn(chatTurnId))) return undefined;
      return (await chatStore.getChatTurn(chatTurnId)).chatTurns[0];
    },
    enrichChatTurn: async (turn) => ({ ...turn, summary: 'JSONB identity verified.', memoryChunk: 'JSONB identity.' }),
    enqueueRecapForTurn: async () => undefined,
    persistJob: async () => undefined,
    readPersistedJob: async () => undefined,
    listResumableJobs: async () => [],
    markResumed: async () => undefined,
  });

  const initial = await service.enqueue(input);
  for (let attempt = 0; attempt < 100 && (await service.get(sessionId, sequence))?.status !== 'completed'; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await service.get(sessionId, sequence))?.status, 'completed');

  const retry = await service.enqueue({
    ...input,
    request: { ...input.request, entries: [...input.request.entries] },
    response: { ...input.response, entries: [...input.response.entries] },
  });
  assert.equal(retry.job.status, 'completed');
  await assert.rejects(
    service.enqueue({ ...input, request: { ...input.request, role: 'assistant' } }),
    (error) => error instanceof ApiError && error.status === 409,
  );
  assert.equal(initial.job.jobId, `${sessionId}_${sequence}_turn`);
});
