/**
 * The durable rebuild-job contract for a canonical-term delete (Phase 6).
 *
 * ## Why this payload is persisted at all
 *
 * A delete's own transaction deactivates the derived index rows it proved stale and removes the canonical
 * row. Rebuilding those rows costs an embedding provider call, so the rebuild cannot run inside that
 * transaction: it is enqueued **after** the commit. That ordering is the safety property — the obsolete
 * effect is out of retrieval at commit, and a crash costs recall rather than correctness — but it
 * creates a window: a process that dies between the commit and the enqueue leaves rows inactive with
 * nothing queued to replace them.
 *
 * Re-planning does not close that window. By the time recovery runs, the term row is gone and the index
 * rows are inactive, so a fresh snapshot proves nothing to rebuild: the plan is empty. The work itself
 * was already decided, so the *decision* has to survive the crash rather than be recomputed from data
 * the delete has since destroyed.
 *
 * That is this payload. It is written inside the delete's transaction, next to the run record, in exactly
 * the form the worker executes, and recovery enqueues it verbatim. It is Zod because it is read back out
 * of a `jsonb` column written by a previous process: an unvalidated cast would let a malformed row reach
 * the executor as a job whose parent fence and row targets were never set.
 */
import { z } from 'zod';

/** The parent sources whose derived index rows this path knows how to re-project. */
export const TERM_INDEX_REBUILD_SOURCE_TYPES = ['chat', 'recap'] as const;

/**
 * One parent rebuild, in the exact shape the durable worker consumes.
 *
 * `staleEmbeddingIds` is the identity of the work, not a convenience. It is the exact set of rows the
 * delete's transaction deactivated, so:
 *
 * - Two deletes that happen to touch the same parent and the same content types are still **distinct**
 *   jobs, because they supersede distinct row sets. Without it the second delete's insert would collide
 *   with the first job's id and silently never run.
 * - A retry of the *same* delete — a crash, a lease expiry, a re-planned apply — produces the *same* id
 *   and therefore enqueues rather than duplicates.
 *
 * The rows are the only thing the rebuild is permitted to take out of retrieval, and the parent fence
 * means it will not even do that once the parent has moved.
 */
export const termIndexRebuildJobSchema = z.object({
  sourceType: z.enum(TERM_INDEX_REBUILD_SOURCE_TYPES),
  sourceId: z.string().min(1),
  sessionId: z.string(),
  characterId: z.string(),
  userId: z.string().min(1),
  /** Optimistic fence on the parent. A parent that moved since the delete makes the job skip. */
  expectedSourceUpdatedAt: z.string().min(1),
  /** Only the content types whose rows the delete deactivated for this parent. */
  contentTypes: z.array(z.string().min(1)).min(1),
  /** The exact rows this job supersedes. Never a `sourceType`/`sourceId`/`contentType` sweep. */
  staleEmbeddingIds: z.array(z.string().min(1)).min(1),
});
export type TermIndexRebuildJob = z.infer<typeof termIndexRebuildJobSchema>;
