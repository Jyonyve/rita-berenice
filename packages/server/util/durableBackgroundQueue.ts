import { randomUUID } from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';
import { backgroundJobs, sessions } from '../db/schema.js';
import { flowLogger, serializeError } from './jsonlLogger.js';
import { type BackgroundJobSnapshot } from './backgroundJobQueue.js';

const queues = new Set<{ drain(): Promise<unknown> }>();
const recoveries = new Set<{ drain(): Promise<unknown> }>();
/** Durable outboxes that need readiness checks before creating bounded-attempt jobs. */
export const registerDurableRecovery = (
  drain: () => Promise<void>,
  options: { safeErrors?: boolean } = {},
): (() => Promise<boolean>) => {
  let running: Promise<boolean> | undefined;
  const recovery = {
    drain: (): Promise<boolean> => {
      if (running) return running;
      running = Promise.resolve()
        .then(async () => {
          await drain();
          return true;
        })
        .catch((error) => {
          flowLogger.error(
            'durableBackgroundQueue',
            'recovery.failed',
            options.safeErrors ? { message: 'Document batch recovery failed.' } : serializeError(error),
          );
          return false;
        })
        .finally(() => {
          running = undefined;
        });
      return running;
    },
  };
  recoveries.add(recovery);
  queues.add(recovery);
  return recovery.drain;
};
export const drainDurableRecoveries = async (): Promise<void> => {
  await Promise.all([...recoveries].map((recovery) => recovery.drain()));
};
let poller: ReturnType<typeof setInterval> | undefined;
let stopped = false;
const LEASE_MS = 120_000;
export type DurableQueueDatabase = Parameters<Parameters<ReturnType<typeof getDatabase>['transaction']>[0]>[0];
type QueueDb = ReturnType<typeof getDatabase> | DurableQueueDatabase;
export interface RequiredQueueSession {
  sessionId: string;
  userId: string;
}

/** At-least-once delivery with atomic claims, bounded retries and lease-token completion fencing. */
export class DurableBackgroundQueue<TInput, TResult> {
  private running: Promise<boolean> | undefined;
  constructor(
    private readonly kind: string,
    private readonly worker: (input: TInput) => Promise<TResult>,
    private readonly admission?: (input: TInput, run: () => Promise<void>) => Promise<void>,
    private readonly limits: {
      maxClaims?: number;
      maxCandidates?: number;
      candidatePredicate?: SQL;
      safeErrors?: boolean;
    } = {},
  ) {
    for (const limit of [limits.maxClaims, limits.maxCandidates]) {
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1))
        throw new Error('Queue limits must be positive integers.');
    }
    queues.add(this);
  }

  async enqueue(
    jobId: string,
    input: TInput,
    options: { db?: QueueDb; deferWake?: boolean; requiredSession?: RequiredQueueSession } = {},
  ): Promise<BackgroundJobSnapshot<TResult>> {
    const now = new Date().toISOString();
    const enqueueAndRead = async (db: QueueDb) => {
      if (options.requiredSession) {
        const [session] = await db
          .select({ sessionId: sessions.sessionId })
          .from(sessions)
          .where(
            and(
              eq(sessions.sessionId, options.requiredSession.sessionId),
              eq(sessions.userId, options.requiredSession.userId),
            ),
          )
          .for('key share');
        if (!session) throw new Error(`Cannot enqueue durable job '${jobId}': required session scope is unavailable.`);
      }
      await db
        .insert(backgroundJobs)
        .values({ jobId, kind: this.kind, input, status: 'queued', createdAt: now, updatedAt: now })
        .onConflictDoNothing({ target: backgroundJobs.jobId });
      const [row] = await db
        .select()
        .from(backgroundJobs)
        .where(and(eq(backgroundJobs.jobId, jobId), eq(backgroundJobs.kind, this.kind)))
        .limit(1);
      if (!row) throw new Error(`Durable job '${jobId}' could not be read after enqueue.`);
      return {
        jobId,
        status: row.status as BackgroundJobSnapshot<TResult>['status'],
        attempts: row.attempts,
        maxAttempts: 3,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        result: row.result as TResult | undefined,
        error: row.error ?? undefined,
      };
    };
    const db: QueueDb = options.db ?? getDatabase();
    const snapshot =
      options.requiredSession && !options.db
        ? await getDatabase().transaction((transaction) => enqueueAndRead(transaction))
        : await enqueueAndRead(db);
    if (poller && !options.deferWake) void this.drain();
    return snapshot;
  }

  /** Explicit operator retry only: ordinary enqueue never resets an exhausted job. */
  async retryFailed(jobId: string): Promise<BackgroundJobSnapshot<TResult> | undefined> {
    const now = new Date().toISOString();
    await getDatabase()
      .update(backgroundJobs)
      .set({ status: 'queued', attempts: 0, error: null, leaseToken: null, leaseUntil: null, updatedAt: now })
      .where(
        and(eq(backgroundJobs.jobId, jobId), eq(backgroundJobs.kind, this.kind), eq(backgroundJobs.status, 'failed')),
      );
    const snapshot = await this.get(jobId);
    if (snapshot?.status === 'queued' && poller) void this.drain();
    return snapshot;
  }

  async get(jobId: string): Promise<BackgroundJobSnapshot<TResult> | undefined> {
    const row = await getDatabase().query.backgroundJobs.findFirst({
      where: and(eq(backgroundJobs.jobId, jobId), eq(backgroundJobs.kind, this.kind)),
    });
    return row
      ? {
          jobId,
          status: row.status as BackgroundJobSnapshot<TResult>['status'],
          attempts: row.attempts,
          maxAttempts: 3,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          result: row.result as TResult | undefined,
          error: row.error ?? undefined,
        }
      : undefined;
  }

  drain(): Promise<boolean> {
    if (this.running) return this.running;
    if (stopped) return Promise.resolve(true);
    this.running = Promise.resolve()
      .then(() => this.drainOnce())
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  private errorDetails(error: unknown): Record<string, unknown> {
    return this.limits.safeErrors ? { message: 'Document batch queue operation failed.' } : serializeError(error);
  }

  private async drainOnce(): Promise<boolean> {
    let ok = true;
    try {
      const db = getDatabase();
      const visited: string[] = [];
      let claims = 0;
      while (
        !stopped &&
        visited.length < (this.limits.maxCandidates ?? Infinity) &&
        claims < (this.limits.maxClaims ?? Infinity)
      ) {
        const token = randomUUID();
        const candidate = await db.execute(sql`select job_id,input from background_jobs
          where kind=${this.kind}
          and ((status='queued' and attempts < 3) or (status='running' and lease_until < now()))
          and (${this.limits.candidatePredicate ?? sql`true`})
          and not (${JSON.stringify(visited)}::jsonb ? job_id) order by created_at limit 1`);
        const next = candidate.rows[0] as { job_id: string; input: TInput } | undefined;
        if (!next) break;
        visited.push(next.job_id);
        let failed = false;
        const run = async () => {
          await db.execute(sql`update background_jobs set status = 'failed', error = 'Worker lease expired after final attempt', updated_at = now()
            where job_id=${next.job_id} and kind=${this.kind} and status='running' and lease_until < now() and attempts >= 3`);
          const claim = await db.execute(sql`update background_jobs set status = 'running', attempts = attempts + 1,
          lease_token = ${token}, lease_until = now() + interval '120 seconds', updated_at = now()
          where job_id = (select job_id from background_jobs where job_id=${next.job_id} and kind = ${this.kind} and attempts < 3
            and (status = 'queued' or (status = 'running' and lease_until < now()))
            order by created_at for update skip locked limit 1)
          returning job_id, input`);
          const row = claim.rows[0] as { job_id: string; input: TInput } | undefined;
          if (!row) return;
          claims += 1;
          const owned = and(
            eq(backgroundJobs.jobId, row.job_id),
            eq(backgroundJobs.leaseToken, token),
            eq(backgroundJobs.status, 'running'),
          );
          const heartbeat = setInterval(() => {
            void db
              .update(backgroundJobs)
              .set({ leaseUntil: new Date(Date.now() + LEASE_MS).toISOString() })
              .where(owned)
              .catch((error) =>
                flowLogger.error('durableBackgroundQueue', 'heartbeat.failed', this.errorDetails(error)),
              );
          }, LEASE_MS / 4);
          heartbeat.unref();
          try {
            const result = await this.worker(row.input);
            await db
              .update(backgroundJobs)
              .set({ status: 'completed', result, error: null, leaseUntil: null, updatedAt: new Date().toISOString() })
              .where(owned);
          } catch (error) {
            failed = true;
            ok = false;
            await db
              .update(backgroundJobs)
              .set({
                status: sql`case when attempts >= 3 then 'failed' else 'queued' end`,
                error: this.limits.safeErrors
                  ? 'Background work failed.'
                  : error instanceof Error
                    ? error.message
                    : 'Background work failed',
                leaseUntil: null,
                updatedAt: new Date().toISOString(),
              })
              .where(owned);
            flowLogger.error('durableBackgroundQueue', 'worker.failed', {
              kind: this.kind,
              jobId: row.job_id,
              ...this.errorDetails(error),
            });
            // Retry on the next poll, rather than immediately spending three provider calls.
            return;
          } finally {
            clearInterval(heartbeat);
          }
        };
        // Admission surrounds the atomic claim AND execution. A deferred row is untouched,
        // including attempts/lease/error, and cannot starve other rows in this poll.
        try {
          if (this.admission) await this.admission(next.input, run);
          else await run();
        } catch (error) {
          ok = false;
          flowLogger.error('durableBackgroundQueue', 'candidate.failed', this.errorDetails(error));
        }
        if (failed) break;
      }
    } catch (error) {
      flowLogger.error('durableBackgroundQueue', 'claim.failed', this.errorDetails(error));
      ok = false;
    }
    return ok;
  }
}

export const startDurableBackgroundWorkers = (): void => {
  if (poller) return;
  stopped = false;
  const drain = () => {
    for (const queue of queues) void queue.drain();
  };
  poller = setInterval(drain, 5_000);
  poller.unref();
  drain();
};
export const stopDurableBackgroundWorkers = (): void => {
  stopped = true;
  if (poller) clearInterval(poller);
  poller = undefined;
};
