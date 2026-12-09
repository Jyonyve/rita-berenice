import { EnqueueFinalizationResponse, FinalizationJobSnapshot, FinalizationJobStatus } from '@rita-berenice/shared/api';
import { ApiError, ApiKeyError, ApiKeyType, ChatTurn, ChatTurnCdo, DisplayTurn } from '@rita-berenice/shared/domain';
import { buildChatTurnId, createBasicChatTurn } from '@rita-berenice/shared/util';
import { and, asc, eq, gte, gt, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';
import { getDatabase, withDatabaseJobLock } from '../db/postgresClient.js';
import { finalizationJobs, chatTurns, recapEditIntents } from '../db/schema.js';
import { getRecapEditIntent } from '../store/recapEditIntentStore.js';
import { chatStore, StoreChatTurnOptions } from '../store/chatStore.js';
import { BackgroundJobErrorMeta, BackgroundJobQueue, BackgroundJobSnapshot } from '../util/backgroundJobQueue.js';
import { flowLogger, serializeError } from '../util/jsonlLogger.js';
import { enrichChatTurn } from './orchestrationService.js';
import { assertChatTurnVisibility } from './memoryEngine.js';
import { matchesInput, isEnrichedChatTurn } from '../util/finalizationIdentity.js';
import { enqueueRecapGenerationAfterFinalization } from './recapGenerationJobService.js';

const FINALIZATION_MAX_ATTEMPTS = 3;
type FinalizationSourceInput = ChatTurnCdo & { sourceVersion?: string };
const PENDING_FINALIZATION_STATUSES: FinalizationJobStatus[] = ['queued', 'running', 'retrying'];

/**
 * Guards on resuming failed jobs at startup.
 *
 * Failed jobs are resumed because the common failure - a missing API key the user has since
 * registered - is entirely recoverable. The failures that are not recoverable are the expensive
 * ones: an exhausted quota or a revoked key issues a real, billable provider call on every
 * restart. So a failed job is only picked back up while it is both recent and has not already
 * been resumed several times.
 */
const MAX_FAILED_RESUME_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FAILED_RESUME_COUNT = 3;

const readApiKeyErrorMeta = (error: unknown): BackgroundJobErrorMeta | undefined =>
  error instanceof ApiKeyError ? { code: error.code, keyType: error.keyType } : undefined;

const toDisplayTurn = (turn: ChatTurn): DisplayTurn => ({
  chatTurnId: turn.chatTurnId,
  sessionId: turn.sessionId,
  characterId: turn.characterId,
  userId: turn.userId,
  profileId: turn.profileId,
  sequence: turn.sequence,
  createdAt: turn.createdAt,
  updatedAt: turn.updatedAt,
  request: turn.request,
  response: turn.response,
});

const toFinalizationSnapshot = (job: BackgroundJobSnapshot<ChatTurn>): FinalizationJobSnapshot => ({
  jobId: job.jobId,
  status: job.status,
  attempts: job.attempts,
  maxAttempts: job.maxAttempts,
  createdAt: job.createdAt,
  updatedAt: job.updatedAt,
  result: job.result,
  error: job.error,
  errorCode: job.errorMeta?.code,
  keyType: job.errorMeta?.keyType as ApiKeyType | undefined,
});

export interface ResumableFinalizationJob {
  jobId: string;
  input: ChatTurnCdo;
}

/**
 * Everything the service touches outside itself. Injected so the ordering and completion rules
 * below can be tested without a database or a live LLM - they are the parts that, when wrong,
 * lose a user's message.
 */
export interface FinalizationJobDeps {
  assertInputVersion?: (input: FinalizationSourceInput) => Promise<void>;
  storeChatTurn: (turn: ChatTurn, options?: StoreChatTurnOptions) => Promise<unknown>;
  getStoredTurn: (chatTurnId: string) => Promise<ChatTurn | undefined>;
  enrichChatTurn: (basicTurn: ChatTurn) => Promise<ChatTurn>;
  assertTurnVisibility?: (turn: ChatTurn) => Promise<unknown>;
  enqueueRecapForTurn: (turn: ChatTurn) => Promise<void>;
  persistJob: (job: FinalizationJobSnapshot, input: ChatTurnCdo) => Promise<void>;
  readPersistedJob: (jobId: string) => Promise<{ job: FinalizationJobSnapshot; input?: ChatTurnCdo } | undefined>;
  listResumableJobs: (limit: number, afterJobId?: string) => Promise<ResumableFinalizationJob[]>;
  markResumed: (jobIds: string[]) => Promise<void>;
  runExclusive?: <T>(jobId: string, operation: () => Promise<T>) => Promise<T>;
}

const persistFinalizationJob = async (job: FinalizationJobSnapshot, input: ChatTurnCdo): Promise<void> => {
  const now = new Date().toISOString();
  const lockedAt = job.status === 'running' || job.status === 'retrying' ? now : null;
  await getDatabase().transaction(async (tx) => {
    const [source] = await tx
      .select({ data: chatTurns.data })
      .from(chatTurns)
      .where(eq(chatTurns.chatTurnId, job.jobId))
      .for('share');
    if (!source || !matchesInput(source.data, input)) return;
    const [intent] = await tx
      .select()
      .from(recapEditIntents)
      .where(
        and(
          eq(recapEditIntents.sessionId, input.sessionId),
          eq(recapEditIntents.windowStart, Math.floor(input.sequence / 4) * 4),
        ),
      );
    const editVersion = intent?.editedSources[job.jobId];
    if (editVersion && editVersion !== (input as FinalizationSourceInput).sourceVersion) return;
    await tx
      .insert(finalizationJobs)
      .values({
        jobId: job.jobId,
        sessionId: input.sessionId,
        sequence: input.sequence,
        status: job.status,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        input,
        result: job.result ?? null,
        error: job.error ?? null,
        errorCode: job.errorCode ?? null,
        keyType: job.keyType ?? null,
        lockedAt,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      })
      .onConflictDoUpdate({
        target: finalizationJobs.jobId,
        setWhere: and(
          sql`${finalizationJobs.updatedAt} <= ${job.updatedAt}::timestamptz`,
          sql`(${finalizationJobs.status} <> 'completed' or ${job.status} = 'completed')`,
        ),
        set: {
          status: job.status,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          input,
          result: job.result ?? null,
          error: job.error ?? null,
          errorCode: job.errorCode ?? null,
          keyType: job.keyType ?? null,
          lockedAt,
          updatedAt: job.updatedAt,
        },
      });
  });
};

const rowToSnapshot = (row: typeof finalizationJobs.$inferSelect): FinalizationJobSnapshot => ({
  jobId: row.jobId,
  status: row.status as FinalizationJobStatus,
  attempts: row.attempts,
  maxAttempts: row.maxAttempts,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  result: row.result ?? undefined,
  error: row.error ?? undefined,
  errorCode: row.errorCode ?? undefined,
  keyType: (row.keyType as ApiKeyType | null) ?? undefined,
});

export const databaseFinalizationJobDeps: FinalizationJobDeps = {
  assertInputVersion: async (input) => {
    const intent = await getRecapEditIntent(input.sessionId, Math.floor(input.sequence / 4) * 4);
    const version = intent?.editedSources[buildChatTurnId(input.sessionId, input.sequence)];
    if (version && version !== input.sourceVersion) throw new ApiError(409, 'Finalization source revision changed.');
  },
  runExclusive: (jobId, operation) => withDatabaseJobLock(`finalization:${jobId}`, operation),
  storeChatTurn: (turn, options) => chatStore.storeChatTurn(turn, options),

  getStoredTurn: async (chatTurnId) => {
    if (!(await chatStore.hasChatTurn(chatTurnId))) return undefined;
    const response = await chatStore.getChatTurn(chatTurnId);
    return response.chatTurns[0];
  },

  enrichChatTurn: (basicTurn) => enrichChatTurn(basicTurn),
  assertTurnVisibility: assertChatTurnVisibility,

  enqueueRecapForTurn: (turn) => enqueueRecapGenerationAfterFinalization(turn),

  persistJob: persistFinalizationJob,

  readPersistedJob: async (jobId) => {
    const row = await getDatabase().query.finalizationJobs.findFirst({
      where: eq(finalizationJobs.jobId, jobId),
    });
    if (!row) return undefined;
    return { job: rowToSnapshot(row), input: row.input as ChatTurnCdo | undefined };
  },

  listResumableJobs: async (limit, afterJobId) => {
    const failedResumeCutoff = new Date(Date.now() - MAX_FAILED_RESUME_AGE_MS).toISOString();
    const rows = await getDatabase()
      .select({ jobId: finalizationJobs.jobId, input: finalizationJobs.input })
      .from(finalizationJobs)
      .where(
        and(
          or(
            inArray(finalizationJobs.status, PENDING_FINALIZATION_STATUSES),
            and(
              eq(finalizationJobs.status, 'failed'),
              gte(finalizationJobs.updatedAt, failedResumeCutoff),
              lt(finalizationJobs.resumeCount, MAX_FAILED_RESUME_COUNT),
            ),
          ),
          isNotNull(finalizationJobs.input),
          afterJobId ? gt(finalizationJobs.jobId, afterJobId) : undefined,
        ),
      )
      .orderBy(asc(finalizationJobs.jobId))
      .limit(limit);

    return rows.map((row) => ({ jobId: row.jobId, input: row.input as ChatTurnCdo }));
  },

  markResumed: async (jobIds) => {
    if (!jobIds.length) return;
    await getDatabase()
      .update(finalizationJobs)
      .set({ resumeCount: sql`${finalizationJobs.resumeCount} + 1` })
      .where(inArray(finalizationJobs.jobId, jobIds));
  },
};

export const createFinalizationJobService = (deps: FinalizationJobDeps = databaseFinalizationJobDeps) => {
  const enrichedTurnCache = new Map<string, { turn: ChatTurn; sourceUpdatedAt: string }>();
  const runExclusive: NonNullable<FinalizationJobDeps['runExclusive']> =
    deps.runExclusive ?? ((_id, operation) => operation());

  const queue = new BackgroundJobQueue<FinalizationSourceInput, ChatTurn>({
    worker: async (input) =>
      runExclusive(buildChatTurnId(input.sessionId, input.sequence), async () => {
        await deps.assertInputVersion?.(input);
        const chatTurnId = buildChatTurnId(input.sessionId, input.sequence);
        const source = await deps.getStoredTurn(chatTurnId);
        if (!source || !matchesInput(source, input)) {
          enrichedTurnCache.delete(chatTurnId);
          throw new ApiError(409, 'Finalization source was edited or deleted.');
        }
        await deps.assertTurnVisibility?.(source);
        if (isEnrichedChatTurn(source)) {
          // A previous attempt may have committed the turn but failed to persist its embedding job.
          await deps.storeChatTurn(source, { expectedUpdatedAt: source.updatedAt });
          await deps.enqueueRecapForTurn(source);
          return source;
        }
        const cached = enrichedTurnCache.get(chatTurnId);
        const enrichedTurn =
          cached?.sourceUpdatedAt === source.updatedAt ? cached.turn : await deps.enrichChatTurn(source);
        if (enrichedTurnCache.size >= 500) enrichedTurnCache.delete(enrichedTurnCache.keys().next().value!);
        enrichedTurnCache.set(chatTurnId, { turn: enrichedTurn, sourceUpdatedAt: source.updatedAt });
        await deps.assertTurnVisibility?.(source);
        enrichedTurn.updatedAt = new Date(Math.max(Date.now(), Date.parse(source.updatedAt) + 1)).toISOString();
        await deps.storeChatTurn(enrichedTurn, { expectedUpdatedAt: source.updatedAt, preserveTracker: true });
        await deps.enqueueRecapForTurn(enrichedTurn);
        enrichedTurnCache.delete(chatTurnId);
        return enrichedTurn;
      }),
    maxAttempts: FINALIZATION_MAX_ATTEMPTS,
    retryDelayMs: 500,
    maxRetainedJobs: 500,
    readErrorMeta: readApiKeyErrorMeta,
    onChange: (snapshot, input) => deps.persistJob(toFinalizationSnapshot(snapshot), input),
    onChangeError: (error, snapshot, input) => {
      flowLogger.error('finalizationJobService', 'job.persist.failed', {
        jobId: snapshot.jobId,
        status: snapshot.status,
        attempts: snapshot.attempts,
        sessionId: input.sessionId,
        turn: input.sequence,
        ...serializeError(error),
      });
    },
  });

  /** Only a fully enriched stored turn counts as a finished finalization. */
  const findFinalizedTurn = async (chatTurnId: string): Promise<ChatTurn | undefined> => {
    const turn = await deps.getStoredTurn(chatTurnId);
    return turn && isEnrichedChatTurn(turn) ? turn : undefined;
  };

  return {
    invalidate(sessionId: string, sequence: number): void {
      const jobId = buildChatTurnId(sessionId, sequence);
      queue.forget(jobId);
      enrichedTurnCache.delete(jobId);
    },

    async enqueue(chatTurnCdo: ChatTurnCdo): Promise<EnqueueFinalizationResponse> {
      const basicTurn = createBasicChatTurn(chatTurnCdo);
      let stored = await deps.getStoredTurn(basicTurn.chatTurnId);
      if (!stored) {
        await deps.assertTurnVisibility?.(basicTurn);
        queue.forget(basicTurn.chatTurnId);
        enrichedTurnCache.delete(basicTurn.chatTurnId);
        // The acknowledgement guarantees raw message durability and prompt continuity.
        try {
          await deps.storeChatTurn(basicTurn, { enqueueEmbedding: false, insertOnly: true });
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 409) throw error;
        }
        stored = await deps.getStoredTurn(basicTurn.chatTurnId);
      }
      if (!stored || !matchesInput(stored, chatTurnCdo)) {
        throw new ApiError(409, 'A different turn already occupies this sequence.');
      }
      await deps.assertTurnVisibility?.(stored);
      const existingJob = queue.get(basicTurn.chatTurnId);
      if (existingJob && existingJob.status !== 'failed') {
        if (existingJob.result && !matchesInput(stored, existingJob.result))
          throw new ApiError(409, 'Finalization result does not match its source.');
        const job = toFinalizationSnapshot(existingJob);
        return { job, displayTurn: toDisplayTurn(job.result ?? basicTurn) };
      }

      const persisted = await deps.readPersistedJob(basicTurn.chatTurnId);
      if (persisted && persisted.job.status !== 'failed') {
        if (
          (persisted.input && !matchesInput(stored, persisted.input)) ||
          (persisted.job.result && !matchesInput(stored, persisted.job.result))
        )
          throw new ApiError(409, 'Finalization job does not match its source.');
        if (PENDING_FINALIZATION_STATUSES.includes(persisted.job.status)) {
          const job = persisted.input
            ? toFinalizationSnapshot(queue.enqueue(basicTurn.chatTurnId, persisted.input))
            : persisted.job;
          return { job, displayTurn: toDisplayTurn(job.result ?? basicTurn) };
        }
        if (persisted.job.status === 'completed' && persisted.job.result) {
          await deps.assertTurnVisibility?.(stored);
          await deps.enqueueRecapForTurn(persisted.job.result);
        }
        return { job: persisted.job, displayTurn: toDisplayTurn(persisted.job.result ?? basicTurn) };
      }

      const finalizedTurn = await findFinalizedTurn(basicTurn.chatTurnId);
      if (finalizedTurn) {
        await deps.assertTurnVisibility?.(finalizedTurn);
        await deps.enqueueRecapForTurn(finalizedTurn);
      }
      const job = toFinalizationSnapshot(
        finalizedTurn
          ? queue.recordCompleted(basicTurn.chatTurnId, chatTurnCdo, finalizedTurn)
          : queue.enqueue(basicTurn.chatTurnId, { ...chatTurnCdo, sourceVersion: stored.updatedAt }),
      );
      await deps.persistJob(job, chatTurnCdo);

      return { job, displayTurn: toDisplayTurn(finalizedTurn ?? basicTurn) };
    },

    async get(sessionId: string, sequence: number): Promise<FinalizationJobSnapshot | undefined> {
      const jobId = buildChatTurnId(sessionId, sequence);
      const stored = await deps.getStoredTurn(jobId);
      if (!stored) {
        queue.forget(jobId);
        enrichedTurnCache.delete(jobId);
        return undefined;
      }
      await deps.assertTurnVisibility?.(stored);
      const existingJob = queue.get(jobId);
      if (existingJob) {
        const snapshot = toFinalizationSnapshot(existingJob);
        if (snapshot.result && !matchesInput(stored, snapshot.result)) {
          queue.forget(jobId);
          return undefined;
        }
        return snapshot;
      }

      const persisted = await deps.readPersistedJob(jobId);
      if (persisted) {
        if (
          (persisted.input && !matchesInput(stored, persisted.input)) ||
          (persisted.job.result && !matchesInput(stored, persisted.job.result))
        )
          return undefined;
        if (PENDING_FINALIZATION_STATUSES.includes(persisted.job.status) && persisted.input) {
          return toFinalizationSnapshot(queue.enqueue(jobId, persisted.input));
        }
        return persisted.job;
      }

      const finalizedTurn = await findFinalizedTurn(jobId);
      if (!finalizedTurn) return undefined;

      return {
        jobId,
        status: 'completed',
        attempts: 0,
        maxAttempts: FINALIZATION_MAX_ATTEMPTS,
        createdAt: finalizedTurn.createdAt,
        updatedAt: finalizedTurn.updatedAt,
        result: finalizedTurn,
      };
    },

    async resumePendingJobs(limit = 50): Promise<number> {
      let cursor: string | undefined;
      let resumedCount = 0;
      while (true) {
        const resumable = await deps.listResumableJobs(limit, cursor);
        if (!resumable.length) break;
        const resumedJobIds: string[] = [];
        for (const row of resumable) {
          try {
            queue.enqueue(row.jobId, row.input);
            resumedJobIds.push(row.jobId);
          } catch (error) {
            flowLogger.error('finalizationJobService', 'resume.enqueue.failed', {
              jobId: row.jobId,
              ...serializeError(error),
            });
          }
        }
        // Counted before the work runs: failed jobs get a bounded resume budget across restarts.
        await deps.markResumed(resumedJobIds);
        resumedCount += resumedJobIds.length;
        cursor = resumable.at(-1)!.jobId;
        if (resumable.length < limit) break;
      }
      return resumedCount;
    },
  };
};

export const finalizationJobService = createFinalizationJobService();
