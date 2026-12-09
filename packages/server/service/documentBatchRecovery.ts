import { sql, type SQL } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';
import { flowLogger } from '../util/jsonlLogger.js';

export interface DocumentRecoveryTick {
  batchId: string;
  sequence: number;
}
export interface DocumentRecoveryCandidate extends DocumentRecoveryTick {
  status: string;
}
export interface DocumentRecoveryQueue {
  get(id: string): Promise<{ status: string } | undefined>;
  enqueue(id: string, tick: DocumentRecoveryTick): Promise<unknown>;
  drain(): Promise<unknown>;
}
export interface DocumentRecoveryOptions {
  queue: DocumentRecoveryQueue;
  jobKind: string;
  tickId(tick: DocumentRecoveryTick): string;
  /** SQL expression producing the same ID as tickId for the selected parent. */
  tickIdSql(batchId: SQL, sequence: SQL): SQL;
  /** Callbacks must recheck status and sequence under the appropriate lock. */
  markAbandoned(tick: DocumentRecoveryTick): Promise<void>;
  handleExhausted(tick: DocumentRecoveryTick): Promise<void>;
  now?: () => Date;
  scanLimit?: number;
  abandonedAfterMs?: number;
  /** Test seam; production uses the bounded PostgreSQL selection. */
  selectCandidates?: (now: Date, cutoff: Date, limit: number) => Promise<DocumentRecoveryCandidate[]>;
}

export const createDocumentBatchRecovery = (options: DocumentRecoveryOptions) => {
  const limit = options.scanLimit ?? 50;
  const abandonedAfterMs = options.abandonedAfterMs ?? 120_000;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 500 ||
    !Number.isFinite(abandonedAfterMs) ||
    abandonedAfterMs < 1
  )
    throw new Error('Invalid document recovery scan limits.');
  const selectCandidates =
    options.selectCandidates ??
    (async (now: Date, cutoff: Date, count: number) => {
      const tickId = options.tickIdSql(sql`d.batch_id`, sql`d.worker_sequence`);
      const result = await getDatabase().execute(sql`
      select d.batch_id as "batchId", d.worker_sequence as sequence, d.status
      from document_batch_jobs d
      left join background_jobs b on b.job_id = ${tickId} and b.kind = ${options.jobKind}
      where d.terminal_at is null and (
        (d.status = 'submitting' and coalesce(d.submit_intent_at, d.created_at) <= ${cutoff.toISOString()}::timestamptz)
        or (d.status in ('queued', 'submitted', 'processing', 'applying', 'submission_unknown')
          and coalesce(d.next_poll_at, d.created_at) <= ${now.toISOString()}::timestamptz
          and (b.job_id is null or b.status in ('failed', 'completed')))
      )
      order by coalesce(d.next_poll_at, d.submit_intent_at, d.created_at), d.batch_id
      limit ${count}`);
      return result.rows as unknown as DocumentRecoveryCandidate[];
    });

  const scan = async (): Promise<void> => {
    const now = (options.now ?? (() => new Date()))();
    const candidates = await selectCandidates(now, new Date(now.getTime() - abandonedAfterMs), limit);
    let failed = false;
    for (const candidate of candidates.slice(0, limit)) {
      const tick = { batchId: candidate.batchId, sequence: candidate.sequence };
      try {
        if (candidate.status === 'submitting') {
          await options.markAbandoned(tick);
          continue;
        }
        const id = options.tickId(tick);
        const existing = await options.queue.get(id);
        if (!existing) await options.queue.enqueue(id, tick);
        else if (existing.status === 'failed' || existing.status === 'completed') await options.handleExhausted(tick);
      } catch (error) {
        failed = true;
        flowLogger.error('documentBatchRecovery', 'row.failed', {
          batchId: tick.batchId,
          message: 'Recovery row failed.',
        });
      }
    }
    if (failed) throw new Error('Document recovery scan failed for one or more rows.');
  };
  return {
    scan,
    wake: async (): Promise<void> => {
      let failure: unknown;
      try {
        await scan();
      } catch (error) {
        failure = error;
      }
      await options.queue.drain();
      if (failure) throw failure;
    },
  };
};
