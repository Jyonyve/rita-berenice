/**
 * The `memory_embeddings.content_type` values that are **derived index rows** rather than documents.
 *
 * A row whose `contentType` is not in this list is the embedded document itself: the raw conversation for
 * a chat turn, the narrative for a recap, the body for a lore or history. A row whose `contentType` is in
 * this list is one indexed *token* projected out of a generated field — `keywordList`, `entityList`,
 * `flagList`, `relationshipShiftList`, the emotion nuance lists, recap flags — and
 * `shared/util/dbConvertUtils.ts` reconstructs those fields from exactly these rows.
 *
 * That distinction matters for a canonical-term delete. Index rows are live retrieval inputs:
 * `buildKeywordSearchSql` has **no `contentType` filter** and groups by `source_id`, so a row holding a
 * deleted term's English form keeps scoring keyword hits for its parent turn indefinitely. Enumerating them
 * is what lets a delete preview report that instead of leaving it behind unseen.
 *
 * The list is derived from the shared index-content-type unions rather than re-typed by hand, so adding a
 * member to `ChatIndexContentType` cannot silently leave this module behind.
 */
import type {
  ChatIndexContentType,
  HistoryIndexContentType,
  LoreIndexContentType,
  RecapIndexContentType,
} from '@rita-berenice/shared/domain';

/** Every index content type any source can produce. */
export type IndexContentType =
  | ChatIndexContentType
  | HistoryIndexContentType
  | LoreIndexContentType
  | RecapIndexContentType;

/**
 * Exhaustive by construction: `Record<IndexContentType, true>` fails to compile the moment a new member is
 * added to any of the four unions above, which is the only mechanism that keeps this list from drifting.
 */
export const INDEX_CONTENT_TYPES = {
  KEYWORD: true,
  TOPIC: true,
  ENTITY: true,
  ACTION: true,
  FLAG: true,
  RELATIONSHIP_SHIFT: true,
  USER_EMOTION_NUANCE: true,
  CHARACTER_EMOTION_NUANCE: true,
  AFFECTED_CHARACTER: true,
  RELATED_EVENT: true,
  RECAP_FLAG: true,
} satisfies Record<IndexContentType, true>;

/** Ordered for a stable SQL predicate and a stable preview line. */
export const INDEX_CONTENT_TYPE_VALUES: readonly string[] = Object.keys(INDEX_CONTENT_TYPES);

/** True when a `content_type` denotes a derived index row rather than an embedded document. */
export const isIndexContentType = (contentType: string): boolean =>
  Object.prototype.hasOwnProperty.call(INDEX_CONTENT_TYPES, contentType);
