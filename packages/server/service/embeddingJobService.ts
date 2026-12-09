import { DurableBackgroundQueue } from '../util/durableBackgroundQueue.js';
import type { DurableQueueDatabase } from '../util/durableBackgroundQueue.js';
import { withDatabaseJobLock } from '../db/postgresClient.js';
import { createHash } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';
import { backgroundJobs, recaps } from '../db/schema.js';
import { BackgroundJobSnapshot, BackgroundJobQueue } from '../util/backgroundJobQueue.js';
import { createOperationLogger, serializeError } from '../util/jsonlLogger.js';
import { ReplaceMemoryEmbeddingInput, replaceMemoryEmbedding } from './embeddingService.js';

export interface MemoryEmbeddingJobResult {
  sourceType: ReplaceMemoryEmbeddingInput['sourceType'];
  sourceId: string;
}

export type MemoryEmbeddingJobSnapshot = BackgroundJobSnapshot<MemoryEmbeddingJobResult>;

type ReplaceEmbeddingWorker = (input: ReplaceMemoryEmbeddingInput) => Promise<void>;

interface EmbeddingJobServiceOptions {
  retryDelayMs?: number;
}

const buildEmbeddingJobId = (input: ReplaceMemoryEmbeddingInput, generation = 0): string =>
  `${input.sourceType}:${input.sourceId}:${generation}:${createHash('sha256').update(input.content).digest('hex')}`;

export const createEmbeddingJobService = (
  worker: ReplaceEmbeddingWorker = replaceMemoryEmbedding,
  options: EmbeddingJobServiceOptions = {},
) => {
  const latestJobIdsBySource = new Map<string, string>();
  const generationsBySource = new Map<string, number>();
  const queue = new BackgroundJobQueue<ReplaceMemoryEmbeddingInput, MemoryEmbeddingJobResult>({
    worker: async (input) => {
      const logger = createOperationLogger('embeddingJobService', 'replaceMemoryEmbedding', {
        jobId: buildEmbeddingJobId(input),
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        userId: input.userId,
        characterId: input.characterId,
        sessionId: input.sessionId,
      });
      logger.info('start');

      try {
        await worker(input);
        const result = { sourceType: input.sourceType, sourceId: input.sourceId };
        logger.complete(result);
        return result;
      } catch (error) {
        logger.error('failed', serializeError(error));
        throw error;
      }
    },
    maxAttempts: 3,
    retryDelayMs: options.retryDelayMs ?? 500,
    maxRetainedJobs: 1_000,
  });

  return {
    enqueue(input: ReplaceMemoryEmbeddingInput): MemoryEmbeddingJobSnapshot {
      const sourceKey = `${input.sourceType}:${input.sourceId}`;
      const jobId = buildEmbeddingJobId(input, generationsBySource.get(sourceKey) ?? 0);
      latestJobIdsBySource.set(sourceKey, jobId);
      return queue.enqueue(jobId, input);
    },

    invalidate(input: Pick<ReplaceMemoryEmbeddingInput, 'sourceType' | 'sourceId'>): void {
      const sourceKey = `${input.sourceType}:${input.sourceId}`;
      generationsBySource.set(sourceKey, (generationsBySource.get(sourceKey) ?? 0) + 1);
      latestJobIdsBySource.delete(sourceKey);
    },

    get(input: Pick<ReplaceMemoryEmbeddingInput, 'sourceType' | 'sourceId'>) {
      const jobId = latestJobIdsBySource.get(`${input.sourceType}:${input.sourceId}`);
      return jobId ? queue.get(jobId) : undefined;
    },
  };
};

export const runMemoryEmbeddingJob = async (input: ReplaceMemoryEmbeddingInput): Promise<MemoryEmbeddingJobResult> =>
  withDatabaseJobLock(`embedding:${input.sourceType}:${input.sourceId}`, async () => {
    await replaceMemoryEmbedding(input);
    return { sourceType: input.sourceType, sourceId: input.sourceId };
  });

const durableQueue = new DurableBackgroundQueue<ReplaceMemoryEmbeddingInput, MemoryEmbeddingJobResult>(
  'embedding',
  runMemoryEmbeddingJob,
);
export const embeddingJobService = {
  enqueue: async (input: ReplaceMemoryEmbeddingInput, db?: DurableQueueDatabase) => {
    if (input.sourceType === 'recap') {
      const row = await getDatabase().query.recaps.findFirst({ where: eq(recaps.recapId, input.sourceId) });
      if (
        row?.recapType === 'summary' ||
        row?.data.flagList.includes('rofan_episode') ||
        (input.metadata as { type?: string })?.type === 'summary'
      )
        return undefined;
    }
    return durableQueue.enqueue(
      `${buildEmbeddingJobId(input)}:${
        input.expectedSourceUpdatedAt ??
        createHash('sha256')
          .update(JSON.stringify(input.metadata ?? {}))
          .digest('hex')
      }`,
      input,
      {
        db,
        deferWake: db !== undefined,
        ...(input.sessionId ? { requiredSession: { sessionId: input.sessionId, userId: input.userId } } : {}),
      },
    );
  },
  /**
   * Durable jobs cannot be reconstructed from a source ID alone because the ID includes the
   * content hash. The smoke tool and operational status readers therefore ask PostgreSQL for
   * the newest persisted job for that exact source instead of consulting process-local state.
   */
  get: async (
    input: Pick<ReplaceMemoryEmbeddingInput, 'sourceType' | 'sourceId'>,
  ): Promise<MemoryEmbeddingJobSnapshot | undefined> => {
    const [row] = await getDatabase()
      .select()
      .from(backgroundJobs)
      .where(
        and(
          eq(backgroundJobs.kind, 'embedding'),
          sql`${backgroundJobs.input}->>'sourceType' = ${input.sourceType}`,
          sql`${backgroundJobs.input}->>'sourceId' = ${input.sourceId}`,
        ),
      )
      .orderBy(desc(backgroundJobs.updatedAt))
      .limit(1);
    return row
      ? {
          jobId: row.jobId,
          status: row.status as MemoryEmbeddingJobSnapshot['status'],
          attempts: row.attempts,
          maxAttempts: 3,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          result: row.result as MemoryEmbeddingJobResult | undefined,
          error: row.error ?? undefined,
        }
      : undefined;
  },
  // Source-version/eligibility checks fence workers already in flight, including other processes.
  invalidate: (_input: Pick<ReplaceMemoryEmbeddingInput, 'sourceType' | 'sourceId'>): void => {},
};
