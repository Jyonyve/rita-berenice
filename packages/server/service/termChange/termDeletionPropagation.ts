/**
 * Phase 6: rebuilding a derived index row after the delete removed the mapping it was projected from.
 *
 * ## What regeneration means here, and why it is not a rewrite
 *
 * A derived index row is a **projection** of one field on its parent source: a `KEYWORD` row is one
 * entry of the parent chat turn's `keywordList`, a `RECAP_FLAG` row is one entry of the recap's
 * `flagList`. The row holds no text of its own beyond that token, and it is not the record of anything —
 * the parent document is.
 *
 * So a delete must never edit the token. There is no replacement spelling to write (a delete chooses
 * none), and the token may be a perfectly correct word that happens to match the removed spelling. The
 * remedy is to **re-derive the projection from the parent**, which is what this module does: read the
 * parent's current field, project it, and embed the result through the existing provider abstraction.
 *
 * Three consequences follow, and each is deliberate:
 *
 * - Where the parent field still holds the word, the rebuilt row holds it too. That is correct: the
 *   prose is ordinary and a delete leaves ordinary prose alone, so the row is an honest projection of it
 *   rather than a corrupted name.
 * - Where the parent field no longer holds the word, the rebuilt row does not. The obsolete effect is
 *   therefore gone without anything ever matching, rewriting, or "cleaning" a string.
 * - The parent's own **document** embedding is never touched. A chat turn's document holds the raw
 *   conversation, which a delete does not rewrite, so it stays retrievable throughout.
 *
 * ## Why this is a job, and why the job payload is durable
 *
 * Rebuilding a row costs one embedding provider call. A transaction must not hold a connection open
 * across a provider call, and a crash mid-flight must not leave a half-restored projection. So the
 * delete commits first — deactivating the stale row, which is what makes it unavailable — and only then
 * enqueues this work. A failure therefore leaves the row **inactive**, which is the safe direction:
 * stale output stays unavailable and a retry converges. The reverse ordering would expose exactly the
 * window Phase 6 exists to close.
 *
 * That ordering opens a second window, and it is the one recovery has to close: a process that dies
 * between the commit and the enqueue leaves rows inactive with nothing queued. Re-planning cannot fix
 * that, because the term row is now gone and the stale rows are inactive — a fresh snapshot has nothing
 * left to prove. So the decision is persisted with the run: the delete's own transaction stores this
 * exact payload, and recovery enqueues it verbatim. The work was decided; recovery replays the decision
 * rather than re-deriving it from data the delete has already destroyed.
 *
 * ## What regeneration must never do
 *
 * It never reads the deleted term's spelling, never scans for it, and never treats a token that resembles
 * it as a match. Its only inputs are the parent's own field and the fact that the scope's map changed.
 * That is what keeps this path on the same side of "string occurrence is never causation" as the rest of
 * the module.
 */
import { createHash } from 'node:crypto';

import { METADATA_TYPES } from '@rita-berenice/shared/config';
import type { ChatTurn, RecapInfo, TermIndexRebuildJob } from '@rita-berenice/shared/domain';

import { canonicalJson } from '../../util/canonicalHash.js';
import { INDEX_CONTENT_TYPES, type IndexContentType } from '../../util/indexContentTypes.js';
import type { DeletionDeactivation } from './termDeletionImpact.js';

/** The parent sources a derived index row can belong to. */
export type LegacyIndexSourceType = TermIndexRebuildJob['sourceType'];

export interface LegacyIndexRegenerationTarget {
  sourceType: LegacyIndexSourceType;
  sourceId: string;
  sessionId: string;
  characterId: string;
  userId: string;
  /**
   * Optimistic fence on the parent. The rebuild reads the parent's current field, so a parent that
   * changed since the delete must not be projected from a stale expectation — the job re-reads it and
   * skips if the version moved.
   */
  expectedSourceUpdatedAt: string;
}

/**
 * Maps an index content type to the field on its parent that it projects.
 *
 * Exhaustive by construction: `satisfies Record<IndexContentType, true>` fails to compile when a new
 * member is added to any of the four shared index-type unions, so adding an index type cannot leave
 * this map — and therefore the regeneration path — silently behind.
 *
 * The values are read paths, not replacements. `userEmotion.nuanceList` and `characterEmotion.nuanceList`
 * are the two non-flat ones because those live inside the emotion object on a chat turn.
 */
const PROJECTED_FIELD_BY_CONTENT_TYPE = {
  KEYWORD: 'keywordList',
  TOPIC: 'topicList',
  ENTITY: 'entityList',
  ACTION: 'actionList',
  FLAG: 'flagList',
  RELATIONSHIP_SHIFT: 'relationshipShiftList',
  USER_EMOTION_NUANCE: 'userEmotion.nuanceList',
  CHARACTER_EMOTION_NUANCE: 'characterEmotion.nuanceList',
  // Lore and history rows. Their `AFFECTED_CHARACTER` and `RELATED_EVENT` types project the character and
  // topic lists respectively, which is what `loreStore` writes for them; this path never rebuilds a lore or
  // history source (see `planLegacyIndexRegeneration`), so these entries exist to keep the map exhaustive
  // rather than to be reached.
  AFFECTED_CHARACTER: 'keywordList',
  RELATED_EVENT: 'topicList',
  RECAP_FLAG: 'flagList',
} as const satisfies Record<IndexContentType, string>;

const readPath = (document: unknown, path: string): unknown => {
  let current: unknown = document;
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
};

/**
 * Every index row the given parent document should currently project.
 *
 * Pure and deterministic: the same parent always yields the same rows in the same order. Order is the
 * field's own order, deduplicated case-insensitively, so a field that happens to repeat a token
 * produces one row rather than two rows competing for the same keyword hit.
 */
export const projectIndexRecords = (
  parent: ChatTurn | RecapInfo,
  contentTypes: readonly string[],
): Array<{ contentType: string; content: string }> => {
  const rows: Array<{ contentType: string; content: string }> = [];
  for (const contentType of contentTypes) {
    if (!Object.prototype.hasOwnProperty.call(INDEX_CONTENT_TYPES, contentType)) continue;
    const path = PROJECTED_FIELD_BY_CONTENT_TYPE[contentType as IndexContentType];
    const values = readPath(parent, path);
    if (!Array.isArray(values)) continue;
    const seen = new Set<string>();
    for (const value of values) {
      // A projection writes a bare token. Anything that is not a non-empty string cannot have come
      // from a keyword list and is skipped rather than stringified into a row nobody can use.
      if (typeof value !== 'string') continue;
      const content = value.trim();
      if (!content) continue;
      const key = content.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ contentType, content });
    }
  }
  return rows;
};

/**
 * Turns deactivations into the distinct parent sources that need rebuilding.
 *
 * Deduplicated by `source_type` + `source_id`, because a single parent typically owns many index rows
 * and re-embedding it once per row would spend a provider call per token for no reason. Sorted so the
 * queue order is deterministic and a test can assert an exact sequence.
 *
 * Rows whose source type is not one this module can rebuild are dropped rather than guessed at: an
 * index row belonging to a source this path does not understand must stay inactive rather than be
 * reconstructed from a field this module would be guessing at.
 */
export const selectRegenerationTargets = (
  deactivations: readonly DeletionDeactivation[],
  resolve: (deactivation: DeletionDeactivation) => LegacyIndexRegenerationTarget | undefined,
): LegacyIndexRegenerationTarget[] => {
  const bySource = new Map<string, LegacyIndexRegenerationTarget>();
  for (const deactivation of deactivations) {
    if (deactivation.kind !== 'embedding_index_record') continue;
    const target = resolve(deactivation);
    if (!target) continue;
    bySource.set(`${target.sourceType}:${target.sourceId}`, target);
  }
  return [...bySource.values()].sort((left, right) =>
    `${left.sourceType}:${left.sourceId}`.localeCompare(`${right.sourceType}:${right.sourceId}`),
  );
};

/**
 * The queue input for one parent rebuild.
 *
 * This is the shared durable payload, not a server-local shape: the delete's transaction writes it into the
 * run record and recovery reads it back out of `jsonb`, so it is validated by the shared
 * `termIndexRebuildJobSchema` rather than cast.
 *
 * `expectedSourceUpdatedAt` is carried rather than looked up at run time so the durable row is a
 * complete, replayable description of the work. A parent edited after the delete is skipped, because
 * its own regeneration path will produce the correct projection anyway.
 */
export type LegacyIndexRebuildJob = TermIndexRebuildJob;

/**
 * Stable, collision-resistant job id.
 *
 * The identity of the work is the **superseded row set**, not the parent. `(sourceType, sourceId,
 * contentTypes)` alone was not enough: two separate deletes that each deactivated a different generation of
 * rows for the same parent and the same content types produced the same id, so the second delete's insert
 * conflicted with a row that had already completed and its rebuild never ran — while the apply still
 * reported it as queued. Hashing the exact superseded ids separates those two deletes while still giving a
 * replay of one delete (a crash, a lease expiry, a re-planned apply) the same id, so enqueueing stays
 * idempotent.
 */
export const legacyIndexRebuildJobId = (job: LegacyIndexRebuildJob): string =>
  `term-index-rebuild:${job.sourceType}:${job.sourceId}:${createHash('sha256')
    .update(
      canonicalJson({
        contentTypes: job.contentTypes.slice().sort(),
        staleEmbeddingIds: job.staleEmbeddingIds.slice().sort(),
      }),
    )
    .digest('hex')
    .slice(0, 16)}`;

/**
 * Exactly the rows one rebuild job is allowed to take out of retrieval.
 *
 * Two sets, and no others:
 *
 * 1. The rows the plan named (`staleEmbeddingIds`) — the ones the delete's own transaction deactivated. If
 *    anything reactivated one, the job puts it back out of retrieval, because that is what the reviewed
 *    plan said.
 * 2. The rows this same job wrote on an earlier attempt, identified by the job's own id recorded in their
 *    metadata. This is what makes a retry idempotent: a crash between the write and the completion record
 *    leaves replacement rows behind, and a retry must supersede those rather than accumulate a second
 *    generation of them.
 *
 * Deliberately **not** a `(sourceType, sourceId, contentType)` sweep. A concurrent writer that projects
 * the same field again after the delete produces a fresh row that is a correct projection of the parent's
 * current state; disabling it would remove correct retrieval, and the plan never reviewed it. A target
 * built from a parent and a content type cannot tell that row apart from this job's own output, which is
 * why the target is a set of row identities.
 */
export const indexRebuildDeactivationTarget = (
  job: LegacyIndexRebuildJob,
): { embeddingIds: string[]; marker: string } => ({
  embeddingIds: Array.from(new Set(job.staleEmbeddingIds)).sort(),
  marker: legacyIndexRebuildJobId(job),
});

/** Content hash for one projected row, matching how the rest of the codebase identifies embedded text. */
export const projectedContentHash = (content: string): string => createHash('sha256').update(content).digest('hex');

/**
 * The recap types whose text is authoritative and whose index rows must therefore never be rebuilt.
 *
 * An imported Rofan episode summary is the single source of truth for episode text, and `lockCurrentEmbeddingSource`
 * already refuses it. Mirroring the rule here means the rebuild refuses it too, rather than relying on a
 * downstream fence to be the thing that stops it.
 */
export const isRebuildableRecap = (recap: { recapType: string; data: RecapInfo }): boolean =>
  recap.recapType !== METADATA_TYPES.SUMMARY &&
  !recap.data.flagList.includes('rofan_episode') &&
  recap.data.type !== METADATA_TYPES.SUMMARY;
