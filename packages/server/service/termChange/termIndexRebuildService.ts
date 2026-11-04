/**
 * Phase 6 executor: rebuild a derived index row after the delete removed the mapping it was projected from.
 *
 * ## Why this exists as its own service
 *
 * Phases 2-5 made a delete *classify* its artifacts and then, at line-proven confidence only, deactivate a
 * derived index row. Production records no `termMapHash` and no per-term lineage, so a real delete
 * deactivated nothing and the stale rows kept scoring keyword hits for as long as they existed. Phase 6
 * closes that by reaching the same rows through scope and generator, then replacing them.
 *
 * ## The ordering that makes failure safe
 *
 * The delete's own transaction deactivates the stale rows and removes the term row. **Only after that
 * commits** is this work enqueued. The sequence matters in both directions:
 *
 * - Deactivate first: from the moment the delete commits, the obsolete effect is out of retrieval. If the
 *   rebuild then fails, retries, or the process dies, the row is still inactive — the safe direction.
 * - Never the reverse: reactivating before deactivating would leave a window in which a stale token is
 *   retrievable, which is the entire failure this phase exists to prevent.
 *
 * A crash therefore costs recall, never correctness. The window that ordering opens — dying between the
 * commit and the enqueue — is closed by the durable payload, not by this file: the delete transaction
 * stores the exact job it will need and recovery enqueues that (see `termIndexRebuild.type.ts`).
 *
 * Within one attempt, the parent fence comes first and the deactivation second. That is not a weakening of
 * the ordering above: the plan-named rows were already deactivated by the delete's transaction before this
 * job existed, so the rows this job has to take out of retrieval are only its *own* earlier output. Reading
 * the fence first means a parent that has since moved causes the job to touch nothing at all, rather than
 * disabling a row a concurrent writer projected from the same field.
 *
 * ## What is rebuilt, and from what
 *
 * The replacement is **derived from the authoritative parent**, never from the row being replaced and never
 * from the deleted term's spelling. The parent document is the record; the index row is a projection of one
 * of its fields. Re-projecting is therefore the honest operation, and it is why no token is ever matched,
 * compared, or rewritten anywhere on this path.
 *
 * ## Paid calls
 *
 * Each rebuilt row costs one embedding call, made through `embeddingService.createEmbeddingVectors` — the
 * same provider abstraction every other embedding in the codebase goes through. There is no second cost
 * approval and no separate budget: the user's single confirmation of the delete authorizes it, which is why
 * this runs as a plain durable job rather than behind a gate.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, or, sql } from 'drizzle-orm';

import { METADATA_TYPES } from '@rita-berenice/shared/config';
import {
  termIndexRebuildJobSchema,
  type ChatTurn,
  type RecapInfo,
  type TermIndexRebuildJob,
} from '@rita-berenice/shared/domain';

import { getDatabase } from '../../db/postgresClient.js';
import { chatTurns, memoryEmbeddings, recaps } from '../../db/schema.js';
import {
  EMBEDDING_MODEL,
  EMBEDDING_VERSION,
  LEGACY_EMBEDDING_DIMENSIONS,
  LEGACY_VECTOR_TYPE,
  NATIVE_VECTOR_TYPE,
  createEmbeddingVectors,
  type EmbeddingUsage,
} from '../embeddingService.js';
import { getEmbeddingStoragePhase, type EmbeddingStoragePhase } from '../../db/embeddingColumnCapability.js';
import { DurableBackgroundQueue, registerDurableRecovery } from '../../util/durableBackgroundQueue.js';
import type { BackgroundJobSnapshot } from '../../util/backgroundJobQueue.js';
import { flowLogger, serializeError } from '../../util/jsonlLogger.js';
import { isIndexContentType } from '../../util/indexContentTypes.js';
import {
  indexRebuildDeactivationTarget,
  isRebuildableRecap,
  legacyIndexRebuildJobId,
  projectIndexRecords,
  projectedContentHash,
  type LegacyIndexRebuildJob,
} from './termDeletionPropagation.js';

export const TERM_INDEX_REBUILD_JOB_KIND = 'term-index-rebuild';

/**
 * The metadata key that marks a replacement row as this job's own output.
 *
 * It is how a retry finds the rows a previous attempt wrote, so a second attempt supersedes them instead of
 * accumulating a second generation. It is a job id rather than a boolean because "my own earlier output" is
 * per-job: another delete's rebuild wrote a different generation, and that one is its own problem.
 */
const REBUILD_MARKER_KEY = 'termDeletionRebuild';

export interface LegacyIndexRebuildResult {
  sourceType: string;
  sourceId: string;
  /** Rows written. Zero means the parent no longer projects these fields, which is a valid outcome. */
  written: number;
  /**
   * Rows this job itself took out of retrieval: the plan-named rows, plus any earlier replacement of its own.
   *
   * Not a count of "rows that are now inactive because of this delete" — that is the delete transaction's
   * number, and it is reported by the plan. This is what an operator reads to see how much work a retry
   * superseded.
   */
  leftInactive: number;
  skipped?: 'parent_changed' | 'parent_missing' | 'authoritative_recap';
}

/**
 * The parent read, injected so the executor's ordering and fencing are testable without a database and
 * without a provider.
 */
interface RebuildDeps {
  /** Fenced parent read. Must return `undefined` when the version moved or the row is gone. */
  loadParent: (
    job: LegacyIndexRebuildJob,
  ) => Promise<
    | { kind: 'chat'; document: ChatTurn; version: string }
    | { kind: 'recap'; document: RecapInfo; version: string }
    | undefined
  >;
  /** One provider call for a batch of projected rows. */
  embed: (contents: string[], onUsage?: (usage: EmbeddingUsage) => void) => Promise<number[][]>;
  /** Writes replacement rows and deactivates superseded ones, atomically. */
  persist: (
    job: LegacyIndexRebuildJob,
    rows: Array<{ contentType: string; content: string; contentHash: string; embedding: number[] }>,
  ) => Promise<void>;
  /** Marks the rows this job owns inactive. Always runs after the fence, even with zero new rows. */
  deactivateOwned: (job: LegacyIndexRebuildJob) => Promise<number>;
}

/**
 * The rows this job may deactivate, as a SQL predicate.
 *
 * Built from {@link indexRebuildDeactivationTarget} rather than from the parent, so the only rows it can
 * ever match are the ones the plan named and the ones this job wrote. `active = true` is in the predicate
 * so a row another path already deactivated is left alone and simply not counted.
 */
const ownedRowPredicate = (job: LegacyIndexRebuildJob) => {
  const target = indexRebuildDeactivationTarget(job);
  const byMarker = sql`${memoryEmbeddings.metadata} ->> ${REBUILD_MARKER_KEY} = ${target.marker}`;
  if (target.embeddingIds.length === 0) return and(eq(memoryEmbeddings.active, true), byMarker);
  return and(
    eq(memoryEmbeddings.active, true),
    or(inArray(memoryEmbeddings.embeddingId, target.embeddingIds), byMarker)!,
  );
};

/**
 * The vector widths to store, for the schema phase the database is actually in.
 *
 * One paid call is always made at native width, and `text-embedding-3-*` is a Matryoshka model, so the
 * legacy 1536 vector is exactly the leading 1536 values of that response — truncating locally is
 * equivalent to asking the provider for 1536, and it means a dual-phase write costs one request, not two.
 *
 * The phase decides which columns exist and what width `embedding` has, so getting it wrong is a hard
 * PostgreSQL error rather than a degradation. This mirrors `replaceMemoryEmbedding` exactly; a rebuild that
 * wrote the full 3072-value response into the pre-cutover `vector(1536)` column would fail every write on a
 * legacy or dual database, which is precisely the database a private deployment is most likely to be on.
 */
export const legacyIndexRebuildStoredVectors = (
  phase: EmbeddingStoragePhase,
  vectors: readonly number[][],
): { stored: number[][]; native: number[][] | undefined } => ({
  stored:
    phase === 'native'
      ? vectors.map((vector) => [...vector])
      : vectors.map((vector) => vector.slice(0, LEGACY_EMBEDDING_DIMENSIONS)),
  native: phase === 'dual' ? vectors.map((vector) => [...vector]) : undefined,
});

type RebuildTransaction = Parameters<Parameters<ReturnType<typeof getDatabase>['transaction']>[0]>[0];

/**
 * The parent version fence, re-asserted inside the write transaction.
 *
 * Same rule as the pre-flight read: the parent must still carry the version this job was planned against. It
 * is a `SELECT` rather than a `SELECT … FOR UPDATE` because the rebuild holds no lock it needs — a parent
 * being edited right now is exactly the case the fence exists to exclude, and taking a row lock across a
 * provider call is what the job queue exists to avoid.
 */
const parentFenceHolds = async (tx: RebuildTransaction, job: LegacyIndexRebuildJob): Promise<boolean> => {
  const rows =
    job.sourceType === 'chat'
      ? await tx
          .select({ updatedAt: chatTurns.updatedAt })
          .from(chatTurns)
          .where(
            and(
              eq(chatTurns.chatTurnId, job.sourceId),
              sql`${chatTurns.updatedAt} = ${job.expectedSourceUpdatedAt}::timestamptz`,
            ),
          )
      : await tx
          .select({ updatedAt: recaps.updatedAt })
          .from(recaps)
          .where(
            and(
              eq(recaps.recapId, job.sourceId),
              sql`${recaps.updatedAt} = ${job.expectedSourceUpdatedAt}::timestamptz`,
            ),
          );
  return rows.length === 1;
};

const databaseRebuildDeps: RebuildDeps = {
  loadParent: async (job) => {
    const db = getDatabase();
    if (job.sourceType === 'chat') {
      const rows = await db
        .select({ data: chatTurns.data, updatedAt: chatTurns.updatedAt })
        .from(chatTurns)
        .where(
          and(
            eq(chatTurns.chatTurnId, job.sourceId),
            sql`${chatTurns.updatedAt} = ${job.expectedSourceUpdatedAt}::timestamptz`,
          ),
        );
      const row = rows[0];
      if (!row) return undefined;
      return { kind: 'chat', document: row.data, version: new Date(row.updatedAt).toISOString() };
    }
    const rows = await db
      .select({ data: recaps.data, updatedAt: recaps.updatedAt, recapType: recaps.recapType })
      .from(recaps)
      .where(
        and(eq(recaps.recapId, job.sourceId), sql`${recaps.updatedAt} = ${job.expectedSourceUpdatedAt}::timestamptz`),
      );
    const row = rows[0];
    if (!row) return undefined;
    return { kind: 'recap', document: row.data, version: new Date(row.updatedAt).toISOString() };
  },

  embed: (contents, onUsage) => createEmbeddingVectors(contents, onUsage),

  persist: async (job, rows) => {
    if (rows.length === 0) return;
    const db = getDatabase();
    const phase = await getEmbeddingStoragePhase();
    const now = new Date().toISOString();
    await db.transaction(async (tx) => {
      // The fence is re-asserted here, inside the write transaction, and this is the last point at which a
      // void expectation can be caught: the parent was read, and the vectors were paid for, before this
      // transaction opened. A parent edited in between would otherwise receive a projection of a state that
      // no longer exists — and, worse, this is the transaction that disables rows, so it is exactly where a
      // stale expectation must not be allowed to disable anything. Skipping leaves every row as it is, which
      // is correct: the plan-named rows are already inactive from the delete's own transaction.
      const fenced = await parentFenceHolds(tx, job);
      if (!fenced) return;
      // This job's own earlier rows go inactive in the same transaction as their replacements, so a crash can
      // never leave both a previous generation and the new one live. The predicate names row identities, so
      // a row a concurrent writer projected from the same field after this delete is never matched.
      await tx.update(memoryEmbeddings).set({ active: false, updatedAt: now }).where(ownedRowPredicate(job));
      if (phase === 'dual') {
        // Mirrors `replaceMemoryEmbedding`'s dual-phase write: the native column exists but is not yet
        // authoritative, so both widths are stored and the backfill treats a NULL as pending work.
        const { stored, native } = legacyIndexRebuildStoredVectors(
          phase,
          rows.map((row) => row.embedding),
        );
        await tx.execute(sql`
          insert into memory_embeddings (
            embedding_id, source_type, source_id, content_type, user_id, character_id, session_id,
            content, content_hash, embedding_model, embedding_version, embedding, embedding_native,
            metadata, active, created_at, updated_at
          )
          select
            v.embedding_id, v.source_type, v.source_id, v.content_type, v.user_id, v.character_id,
            v.session_id, v.content, v.content_hash, v.embedding_model, v.embedding_version,
            v.embedding::${LEGACY_VECTOR_TYPE}, v.native::${NATIVE_VECTOR_TYPE},
            v.metadata, v.active, v.created_at, v.updated_at
          from jsonb_to_recordset(${JSON.stringify(
            rows.map((row, index) => ({
              embeddingId: randomUUID(),
              sourceType: job.sourceType,
              sourceId: job.sourceId,
              contentType: row.contentType,
              userId: job.userId,
              characterId: job.characterId,
              sessionId: job.sessionId,
              content: row.content,
              contentHash: row.contentHash,
              embeddingModel: EMBEDDING_MODEL,
              embeddingVersion: EMBEDDING_VERSION,
              // The provider was called once, at native width; each width is a local prefix of that one
              // response, and the phase decides which of the two columns is authoritative.
              embedding: `[${stored[index]!.join(',')}]`,
              native: `[${native![index]!.join(',')}]`,
              metadata: { indexProjection: true, [REBUILD_MARKER_KEY]: legacyIndexRebuildJobId(job) },
              active: true,
              createdAt: now,
              updatedAt: now,
            })),
          )}::jsonb) as v(
            embedding_id text, source_type text, source_id text, content_type text, user_id text,
            character_id text, session_id text, content text, content_hash text, embedding_model text,
            embedding_version integer, embedding text, native text, metadata jsonb, active boolean,
            created_at timestamptz, updated_at timestamptz
          )
        `);
        return;
      }
      const { stored } = legacyIndexRebuildStoredVectors(
        phase,
        rows.map((row) => row.embedding),
      );
      await tx.insert(memoryEmbeddings).values(
        rows.map((row, index) => ({
          embeddingId: randomUUID(),
          sourceType: job.sourceType,
          sourceId: job.sourceId,
          contentType: row.contentType,
          userId: job.userId,
          characterId: job.characterId,
          sessionId: job.sessionId,
          content: row.content,
          contentHash: row.contentHash,
          embeddingModel: EMBEDDING_MODEL,
          embeddingVersion: EMBEDDING_VERSION,
          // The provider was called once, at native width; the width this column accepts is a local prefix
          // of that one response.
          embedding: stored[index]!,
          metadata: { indexProjection: true, [REBUILD_MARKER_KEY]: legacyIndexRebuildJobId(job) },
          active: true,
          createdAt: now,
          updatedAt: now,
        })),
      );
    });
  },

  deactivateOwned: async (job) => {
    const now = new Date().toISOString();
    const rows = await getDatabase()
      .update(memoryEmbeddings)
      .set({ active: false, updatedAt: now })
      .where(ownedRowPredicate(job))
      .returning({ embeddingId: memoryEmbeddings.embeddingId });
    return rows.length;
  },
};

/**
 * One rebuild, end to end.
 *
 * The order inside is the safety property. The parent fence is read **first**, and a job whose expectation
 * is void then touches nothing at all: it writes no row and deactivates no row. That is what keeps a
 * concurrent artifact — a fresh projection of the same field written after this delete, which the plan never
 * reviewed and which is truthful as it stands — from being disabled by a rebuild that is no longer entitled
 * to say anything about the parent.
 *
 * Once the fence holds, the order is deactivate-then-write, so every exit from that point leaves the
 * retrieval state consistent: a provider failure cannot leave a previous generation live, and a parent that
 * no longer projects these fields cannot leave a row deactivated with nothing standing in for it.
 */
export const runLegacyIndexRebuild = async (
  job: LegacyIndexRebuildJob,
  deps: RebuildDeps = databaseRebuildDeps,
): Promise<LegacyIndexRebuildResult> => {
  const parent = await deps.loadParent(job);
  if (!parent) {
    // Either the parent moved since the plan or it is gone. Both mean this job must not write: its
    // expectation is void, and the parent's own path owns the correct projection.
    //
    // It also must not deactivate anything. The rows the plan named are already inactive — the delete's
    // transaction did that before this job was ever enqueued — and the only other rows this job could touch
    // are its own earlier output, which the parent's own regeneration path supersedes like any other row.
    // Disabling rows here on the strength of a void expectation is the exact harm the fence prevents.
    return {
      sourceType: job.sourceType,
      sourceId: job.sourceId,
      written: 0,
      leftInactive: 0,
      skipped: 'parent_changed',
    };
  }
  if (parent.kind === 'recap' && !isRebuildableRecap({ recapType: METADATA_TYPES.RECAP, data: parent.document })) {
    return {
      sourceType: job.sourceType,
      sourceId: job.sourceId,
      written: 0,
      leftInactive: 0,
      skipped: 'authoritative_recap',
    };
  }

  const leftInactive = await deps.deactivateOwned(job);

  // The projection reads the parent's own field. Nothing here is derived from the stale row, and nothing
  // consults the deleted term's spelling: the parent's current state is the only input.
  const projected = projectIndexRecords(parent.document, job.contentTypes);
  if (projected.length === 0) {
    // The parent no longer projects these fields at all. Writing nothing is correct — there is no
    // replacement to build — and this job's own rows stay inactive.
    return { sourceType: job.sourceType, sourceId: job.sourceId, written: 0, leftInactive };
  }

  // One provider call for the whole batch, which is why a parent with a dozen index rows costs one call
  // rather than a dozen.
  const vectors = await deps.embed(projected.map((row) => row.content));
  await deps.persist(
    job,
    projected.map((row, index) => ({
      contentType: row.contentType,
      content: row.content,
      contentHash: projectedContentHash(row.content),
      embedding: vectors[index]!,
    })),
  );
  return { sourceType: job.sourceType, sourceId: job.sourceId, written: projected.length, leftInactive };
};

const durableQueue = new DurableBackgroundQueue<LegacyIndexRebuildJob, LegacyIndexRebuildResult>(
  TERM_INDEX_REBUILD_JOB_KIND,
  async (job) => {
    const parsed = termIndexRebuildJobSchema.safeParse(job);
    if (!parsed.success) {
      // Refused before any provider call. A malformed payload has no parent fence and no row targets, and
      // running it would mean writing rows chosen by an unvalidated record.
      throw new Error(
        `Refusing to run a ${TERM_INDEX_REBUILD_JOB_KIND} job with an unrecognised payload: ${parsed.error.issues
          .map((issue) => issue.message)
          .join('; ')}`,
      );
    }
    try {
      const result = await runLegacyIndexRebuild(parsed.data);
      flowLogger.info('termIndexRebuild', 'job.complete', { ...job, result });
      return result;
    } catch (error) {
      flowLogger.error('termIndexRebuild', 'job.failed', { ...job, ...serializeError(error) });
      throw error;
    }
  },
);

export interface LegacyIndexRebuildEnqueueReport {
  /** Job ids that are outstanding: newly queued, already pending, or retried after exhaustion. */
  queued: string[];
  /** Job ids whose exact work had already completed. Deliberately **not** re-queued. */
  alreadyCompleted: string[];
  /** Job ids dropped because they ask for something that is not a rebuildable index projection. */
  skipped: string[];
}

/** The queue operations this module needs, so the enqueue policy can be tested without a database. */
export interface LegacyIndexRebuildQueue {
  enqueue(jobId: string, job: LegacyIndexRebuildJob): Promise<BackgroundJobSnapshot<LegacyIndexRebuildResult>>;
  retryFailed(jobId: string): Promise<BackgroundJobSnapshot<LegacyIndexRebuildResult> | undefined>;
}

/**
 * Queues a rebuild, and reports honestly what it did.
 *
 * `insert … on conflict do nothing` is what made enqueueing idempotent, but it is also what made the old
 * report untrue: a conflicting insert returned the *existing* row, and the count was taken as "queued" no
 * matter what that row's status was. So a second delete whose job id collided with an already-completed
 * rebuild reported work queued that would never run, and a rebuild that had exhausted its attempts reported
 * queued while sitting permanently at `failed` with nothing that would ever pick it up.
 *
 * Three outcomes, each read from the row that actually exists:
 *
 * - `queued` / `running`: outstanding, whether this call created it or found it.
 * - `completed`: the exact work is already done. Not re-queued, and reported apart from `queued` so the
 *   apply result never claims work that will not happen.
 * - `failed`: attempts exhausted. `retryFailed` resets it, which is the reachable retry path — the durable
 *   drain only claims `queued` rows and expired `running` leases, so without this an exhausted rebuild
 *   needed an operator to find its id by hand and no code path could restart it.
 */
export const enqueueLegacyIndexRebuild = async (
  jobs: readonly LegacyIndexRebuildJob[],
  queue: LegacyIndexRebuildQueue = durableQueue,
): Promise<LegacyIndexRebuildEnqueueReport> => {
  const report: LegacyIndexRebuildEnqueueReport = { queued: [], alreadyCompleted: [], skipped: [] };
  for (const job of jobs) {
    const parsed = termIndexRebuildJobSchema.safeParse(job);
    if (!parsed.success || !parsed.data.contentTypes.every(isIndexContentType)) {
      report.skipped.push(parsed.success ? legacyIndexRebuildJobId(parsed.data) : '<invalid payload>');
      continue;
    }
    const payload = parsed.data;
    const jobId = legacyIndexRebuildJobId(payload);
    let snapshot = await queue.enqueue(jobId, payload);
    if (snapshot.status === 'failed') {
      // Reachable retry for an exhausted job. `retryFailed` only touches a `failed` row of this kind, so a
      // job some other worker owns is never reset here.
      const retried = await queue.retryFailed(jobId);
      if (retried) snapshot = retried;
    }
    if (snapshot.status === 'completed') report.alreadyCompleted.push(jobId);
    else if (snapshot.status === 'failed') report.skipped.push(jobId);
    else report.queued.push(jobId);
  }
  if (report.queued.length > 0 || report.alreadyCompleted.length > 0 || report.skipped.length > 0) {
    flowLogger.info('termIndexRebuild', 'jobs.enqueued', {
      queued: report.queued.length,
      alreadyCompleted: report.alreadyCompleted.length,
      skipped: report.skipped,
    });
  }
  return report;
};

/**
 * Recovery hook.
 *
 * Registered with the durable workers so a process that restarted mid-rebuild finishes the outstanding work
 * on its own. The queue's lease mechanism already resumes an expired claim, so this drain is what turns that
 * from "the next poll notices" into "the restart notices".
 */
registerDurableRecovery(async () => {
  await durableQueue.drain();
});

export const __testing = { databaseRebuildDeps, ownedRowPredicate };
