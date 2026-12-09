/**
 * Deterministic, field-aware planning for a canonical term change.
 *
 * This module is pure: it takes a snapshot of the rows a change could touch and returns the exact
 * mutations plus a human-readable grouped preview. It never issues SQL and never guesses, so the
 * same snapshot always produces the same `planId`, and an apply that recomputes a different plan is
 * refused instead of writing something the reviewer did not see.
 *
 * Two rules shape every group:
 *
 * 1. Only the fields listed in `CHAT_TURN_DERIVED_FIELDS`, `RECAP_FLAG_FIELDS`, and friends are ever
 *    read for a replacement. There is no global text substitution anywhere: a term is a proper
 *    noun, and rewriting every column that happens to contain its letters would corrupt unrelated
 *    prose, Korean source text, and imported Rofan summaries.
 * 2. Authoritative source text is reported, never written, unless a reviewer explicitly asks. That
 *    covers raw conversation entries and imported Rofan episode summaries, which are the record of
 *    what actually happened.
 */
import { createHash } from 'node:crypto';

import {
  TERM_CHANGE_GROUPS,
  TERM_CHANGE_PLAN_VERSION,
  termDeletionLineageSchema,
  type ApplyTermChangeRequest,
  type TermChangeAffectedScope,
  type TermChangeFieldSample,
  type TermChangeGroup,
  type TermChangeGroupPreview,
  type TermChangePreview,
  type TermChangeReplacement,
  type TermChangeRequest,
  type TermDeletionImpact,
  type TermDeletionImpactTotals,
  type TermDeletionImpactArtifactKind,
  type TermDeletionInventory,
  type TermDeletionLegacyPropagation,
  type TermDeletionLegacyScope,
  type TermReplacementKind,
} from '@rita-berenice/shared/domain';
import { METADATA_TYPES } from '@rita-berenice/shared/config';

import { buildCanonicalPromptTermMap } from '../../util/termAdmissionUtils.js';
import { canonicalJson } from '../../util/canonicalHash.js';
import {
  buildCanonicalTermIndex,
  createTermReplacer,
  findNoncanonicalVariants,
  replaceInStringList,
  type TermReplacerResult,
} from '../../util/termVariantUtils.js';
import { computeTermMapHash, deriveSessionId } from '../../util/enrichmentCacheUtils.js';
import {
  buildDeletionInventory,
  classifyDeletionImpacts,
  selectDeletionDeactivations,
  summarizeDeletionImpact,
  type DeletionDeactivation,
  type DeletionImpactCandidate,
} from './termDeletionImpact.js';

export interface TermChangeTermRow {
  termId: string;
  termType: string;
  scopeId: string;
  characterId: string;
  sessionId: string | null;
  koreanTerm: string;
  englishTerm: string;
  data: Record<string, unknown>;
  updatedAt: string;
}

export interface TermChangeTurnRow {
  chatTurnId: string;
  sessionId: string;
  characterId: string;
  sequence: number;
  data: Record<string, unknown>;
  updatedAt: string;
}

export interface TermChangeRecapRow {
  recapId: string;
  sessionId: string;
  characterId: string;
  userId: string;
  recapType: string;
  data: Record<string, unknown>;
  updatedAt: string;
}

export interface TermChangeEmbeddingRow {
  embeddingId: string;
  sourceType: string;
  sourceId: string;
  contentType: string;
  content: string;
  contentHash: string;
  metadata: Record<string, unknown>;
  active: boolean;
  userId: string;
  characterId: string | null;
  sessionId: string | null;
  updatedAt: string;
}

export interface TermChangeLoreRow {
  loreId: string;
  title: string;
  content: string;
  keywordList: string[];
  topicList: string[];
  entityList: string[];
  updatedAt: string;
}

export interface TermChangeHistoryRow {
  historyId: string;
  title: string;
  summary: string;
  content: string;
  updatedAt: string;
}

/**
 * Phase 4: one derived index row.
 *
 * `content` is the indexed token itself (`sample_word`, `sample_character_cares_for_sampletermold`) rather than a document,
 * which is exactly why it matters and exactly why its provenance cannot be guessed: a keyword row holding
 * `sample_word` is a correct keyword, not a corrupted name. Only `lineage` may move it off `review_required`.
 */
export interface TermChangeIndexRecordRow {
  embeddingId: string;
  /** `KEYWORD` / `TOPIC` / `ENTITY` / `ACTION` / `FLAG` / `RELATIONSHIP_SHIFT` / `RECAP_FLAG`. */
  contentType: string;
  /** The chat turn, recap, lore or history this row indexes. */
  sourceType: string;
  sourceId: string;
  content: string;
  contentHash: string;
  metadata: Record<string, unknown>;
  active: boolean;
  sessionId: string | null;
  characterId: string | null;
  updatedAt: string;
  /**
   * Phase 6. The owning user.
   *
   * Absent from this row's earlier shape because nothing read it: Phase 5's deactivation only flips a
   * flag, and `user_id` is part of no retrieval predicate the delete touched. A rebuild has to *write* a
   * row, and a row with no owner is invisible to every owner-scoped query, so the snapshot carries it now
   * rather than the rebuild inventing or omitting one.
   */
  userId: string;
}

/**
 * Phase 4: one append-only enrichment-cache line, projected down to only what the classifier is allowed
 * to see.
 *
 * There is deliberately no field for the line's `summary`/`memoryChunk`/keyword lists. The classifier must
 * not be able to compare that text against the deleted spelling, because occurrence is not causation — and
 * the cheapest way to guarantee a function cannot misuse a value is to not hand it the value.
 */
export interface TermChangeEnrichmentCacheRow {
  /** `EnrichmentCacheEntry.cacheKey`, which embeds the term-map hash. */
  cacheKey: string;
  sourceId: string;
  /** The `termMapHash` the line was written under, when the line recorded one. */
  termMapHash: string | null;
}

export interface TermChangePendingJobRow {
  jobId: string;
  /** Which queue table the row lives in; both carry the same status vocabulary. */
  source: 'background_jobs' | 'finalization_jobs';
  kind: string;
  status: string;
  /** Text fields of the job payload that are written by this plan. */
  input: Record<string, unknown>;
  updatedAt: string;
}

export interface TermChangeSnapshot {
  characterId: string;
  termRows: TermChangeTermRow[];
  chatTurns: TermChangeTurnRow[];
  recaps: TermChangeRecapRow[];
  embeddings: TermChangeEmbeddingRow[];
  lores: TermChangeLoreRow[];
  histories: TermChangeHistoryRow[];
  pendingJobs: TermChangePendingJobRow[];
  /**
   * Phase 4. Absent means the snapshot loader never queried for them, which is reported as
   * `loaded: false` rather than as a count of zero — an un-queried artifact kind is exactly what this
   * phase exists to stop hiding.
   */
  indexRecords?: TermChangeIndexRecordRow[];
  /**
   * Phase 4. Supplied explicitly by the caller, because the enrichment cache is a local append-only JSONL
   * file rather than a database table: the server must not go looking for it on an HTTP request.
   */
  enrichmentCacheEntries?: TermChangeEnrichmentCacheRow[];
}

interface FieldSpec {
  /** Dotted path inside the stored JSON document. */
  path: string;
  kind: TermReplacementKind;
  label: string;
}

const stringField = (path: string, kind: TermReplacementKind, label: string): FieldSpec => ({ path, kind, label });
const listField = (path: string, label: string): FieldSpec => ({ path, kind: 'token', label });

/**
 * LLM-generated chat-turn fields. `request` and `response` are deliberately absent: they hold the
 * raw conversation and are authoritative source text.
 */
export const CHAT_TURN_DERIVED_FIELDS: readonly FieldSpec[] = [
  stringField('summary', 'prose', 'summary'),
  stringField('memoryChunk', 'prose', 'memoryChunk'),
  stringField('dialogueAct', 'token', 'dialogueAct'),
  listField('keywordList', 'keywordList'),
  listField('topicList', 'topicList'),
  listField('entityList', 'entityList'),
  listField('actionList', 'actionList'),
  listField('flagList', 'flagList'),
  listField('relationshipShiftList', 'relationshipShiftList'),
];

/** Authoritative conversation text. Reported only, unless explicitly requested. */
export const CHAT_TURN_AUTHORITATIVE_FIELDS: readonly FieldSpec[] = [
  stringField('request.entries', 'prose', 'request.entries'),
  stringField('response.entries', 'prose', 'response.entries'),
];

export const RECAP_CONTENT_FIELDS: readonly FieldSpec[] = [stringField('content', 'prose', 'content')];
export const RECAP_FLAG_FIELDS: readonly FieldSpec[] = [listField('flagList', 'flagList')];
export const RECAP_SUMMARY_FIELDS: readonly FieldSpec[] = [
  stringField('content', 'prose', 'content'),
  stringField('summarySource.summary', 'prose', 'summarySource.summary'),
];
/** Chat embedding metadata mirrors these three fields; the rest is identifiers and raw source. */
export const EMBEDDING_CHAT_METADATA_FIELDS: readonly FieldSpec[] = [
  stringField('summary', 'prose', 'summary'),
  stringField('memoryChunk', 'prose', 'memoryChunk'),
  stringField('dialogueAct', 'token', 'dialogueAct'),
];
export const LORE_FIELDS: readonly FieldSpec[] = [
  stringField('title', 'prose', 'title'),
  stringField('content', 'prose', 'content'),
  listField('keywordList', 'keywordList'),
  listField('topicList', 'topicList'),
  listField('entityList', 'entityList'),
];
export const HISTORY_FIELDS: readonly FieldSpec[] = [
  stringField('title', 'prose', 'title'),
  stringField('summary', 'prose', 'summary'),
  stringField('content', 'prose', 'content'),
];

const readPath = (document: Record<string, unknown>, path: string): unknown => {
  let current: unknown = document;
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
};

const writePath = (document: Record<string, unknown>, path: string, value: unknown): void => {
  const keys = path.split('.');
  let current: Record<string, unknown> = document;
  for (const key of keys.slice(0, -1)) {
    const next = current[key];
    if (next === null || typeof next !== 'object') return;
    current = next as Record<string, unknown>;
  }
  current[keys.at(-1)!] = value;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** JSON arrays of entries, e.g. `request.entries[].prompt`. Reported as one joined text field. */
const readEntryText = (document: Record<string, unknown>, messageKey: 'request' | 'response'): string => {
  const message = document[messageKey];
  if (!isPlainObject(message)) return '';
  const entries = message.entries;
  if (!Array.isArray(entries)) return '';
  return entries
    .map((entry) => (isPlainObject(entry) && typeof entry.prompt === 'string' ? entry.prompt : ''))
    .filter(Boolean)
    .join('\n');
};

interface FieldChange {
  field: string;
  before: string;
  after: string;
  matched: string[];
}

const applySpecs = (
  document: Record<string, unknown>,
  specs: readonly FieldSpec[],
  replacers: Map<TermReplacementKind, (text: string) => TermReplacerResult>,
): { next: Record<string, unknown>; changes: FieldChange[] } => {
  const next = { ...document };
  const changes: FieldChange[] = [];
  for (const spec of specs) {
    const current = readPath(next, spec.path);
    const replacer = replacers.get(spec.kind);
    if (!replacer) continue;
    if (Array.isArray(current)) {
      const result = replaceInStringList(current as string[], replacer);
      if (result.changes.length === 0) continue;
      writePath(next, spec.path, result.values);
      for (const change of result.changes) {
        changes.push({
          field: `${spec.path}[${change.index}]`,
          before: change.before,
          after: change.after,
          matched: change.matched,
        });
      }
      continue;
    }
    if (typeof current !== 'string') continue;
    const result = replacer(current);
    if (!result.changed) continue;
    writePath(next, spec.path, result.text);
    changes.push({ field: spec.path, before: current, after: result.text, matched: result.matched });
  }
  return { next, changes };
};

export type TermChangeMutation =
  | {
      kind: 'term_row_update';
      group: 'term_rows';
      termId: string;
      expectedUpdatedAt: string;
      koreanTerm: string;
      englishTerm: string;
      data: Record<string, unknown>;
    }
  | {
      kind: 'term_row_create';
      group: 'term_rows';
      termId: string;
      koreanTerm: string;
      englishTerm: string;
      scopeId: string;
      data: Record<string, unknown>;
    }
  | { kind: 'term_row_delete'; group: 'term_rows'; termId: string; expectedUpdatedAt: string }
  | {
      kind: 'chat_turn_update';
      group: 'chat_turn_derived' | 'chat_turn_authoritative_text';
      additionalGroups?: TermChangeGroup[];
      chatTurnId: string;
      expectedUpdatedAt: string;
      data: Record<string, unknown>;
      changes: FieldChange[];
    }
  | {
      kind: 'recap_update';
      group: 'recap_content' | 'recap_flags' | 'recap_authoritative_summary';
      additionalGroups?: TermChangeGroup[];
      recapId: string;
      expectedUpdatedAt: string;
      data: Record<string, unknown>;
      changes: FieldChange[];
    }
  | {
      kind: 'embedding_metadata_update';
      group: 'embedding_metadata';
      embeddingId: string;
      expectedUpdatedAt: string;
      metadata: Record<string, unknown>;
    }
  | {
      kind: 'embedding_reembed';
      group: 'embedding_content';
      embeddingId: string;
      sourceType: string;
      sourceId: string;
      userId: string;
      characterId: string;
      sessionId: string;
      content: string;
    }
  | {
      /**
       * Phase 5, `delete` only: take one derived index row out of retrieval by deactivating it.
       *
       * Deactivation rather than deletion, and never a rebuild. The row is a projection of a generated
       * field, so flipping `active` stops its stale contribution to keyword and entity scoring the moment
       * the transaction commits, costs no provider call, and is undone by flipping the flag back. The
       * `expectedUpdatedAt` fence is the same one every other mutation carries, plus `active = true`, so a
       * row that was already deactivated concurrently makes the run fail loudly instead of being counted
       * as done.
       */
      kind: 'embedding_index_deactivate';
      group: 'embedding_index_deactivate';
      embeddingId: string;
      contentType: string;
      expectedUpdatedAt: string;
    }
  | {
      /**
       * Phase 6, `delete` only: rebuild one parent source's derived index rows after they were
       * deactivated, by re-projecting the parent's own field under the post-delete term map.
       *
       * A **plan mutation**, so it is inside `planId` — a plan reviewed before this ran recomputes to a
       * different digest and is refused, exactly as for a deactivation. The write itself happens after
       * the delete commits, through the durable queue, which is why this carries the parent fence rather
       * than row content: the projection is computed at run time from the parent's current field, so a
       * parent that moved makes the job skip rather than rebuild from a stale expectation.
       *
       * It is never a rewrite. No token is read, matched, or replaced here or downstream.
       */
      kind: 'embedding_index_regenerate';
      group: 'embedding_index_regenerate';
      /**
       * Narrower than the index rows' own `sourceType` (`string`): only the two parents this path knows how
       * to re-project are ever emitted, and typing it that way means the executor cannot be handed a source
       * it would have to guess a field for.
       */
      sourceType: 'chat' | 'recap';
      sourceId: string;
      sessionId: string;
      characterId: string;
      userId: string;
      contentTypes: string[];
      /**
       * The exact rows this rebuild supersedes — the deactivated mutations it was grouped from.
       *
       * Carried rather than re-derived at run time, for two reasons that both have teeth:
       *
       * - It is the job's identity. Two deletes reaching the same parent and content types deactivate
       *   different generations of rows, so a job id built from the parent alone would collide and the
       *   second delete's rebuild would never run.
       * - It is the rebuild's only legitimate deactivation target. A concurrent writer that projects the
       *   same field again after this delete produced a row the plan never reviewed and that is a correct
       *   projection of the parent's current state; deactivating it would remove correct retrieval.
       */
      staleEmbeddingIds: string[];
      expectedSourceUpdatedAt: string;
    }
  | {
      kind: 'lore_update';
      group: 'lore_derived';
      loreId: string;
      expectedUpdatedAt: string;
      next: Record<string, unknown>;
    }
  | {
      kind: 'history_update';
      group: 'lore_derived';
      historyId: string;
      expectedUpdatedAt: string;
      next: Record<string, unknown>;
    }
  | { kind: 'pending_job_supersede'; group: 'pending_jobs'; jobId: string; source: string; expectedUpdatedAt: string };

export interface TermChangePlan {
  preview: TermChangePreview;
  mutations: TermChangeMutation[];
}

const GROUP_COPY: Record<TermChangeGroup, { title: string; description: string; destructive: boolean }> = {
  term_rows: {
    title: 'Canonical term rows',
    description:
      'Sets the canonical English spelling on every scope row for this Korean term. The first LLM suggestion is kept as history; the superseded spelling is never registered as an alias.',
    destructive: false,
  },
  chat_turn_derived: {
    title: 'Chat turn summaries, memory chunks and tag fields',
    description:
      'LLM-generated per-turn fields: summary, memory chunk, dialogue act, keywords, topics, entities, actions, flags and relationship shifts. The raw conversation is not touched.',
    destructive: false,
  },
  chat_turn_authoritative_text: {
    title: 'Raw conversation entries',
    description:
      'Authoritative source text. Only a reviewer who has judged the raw transcript wrong should include this; imported Rofan history is the record of what happened.',
    destructive: true,
  },
  recap_flags: {
    title: 'Recap flags',
    description:
      'Snake_case recap flags such as sample_character_cares_for_sampletermold. Flag text is not embedded text.',
    destructive: false,
  },
  recap_content: {
    title: 'Recap content',
    description:
      'Generated recap narrative. This is the authoritative text of the recap embedding, so correcting it invalidates that vector and requires a paid re-embed.',
    destructive: true,
  },
  recap_authoritative_summary: {
    title: 'Imported Rofan episode summaries',
    description:
      'Rofan is the single source of truth for episode text, so imported summaries are only reported and never rewritten by a spelling change.',
    destructive: true,
  },
  embedding_metadata: {
    title: 'Embedding metadata',
    description:
      'Retrieval metadata for rows whose embedded content is unchanged. Updating it costs nothing because no provider call is made.',
    destructive: false,
  },
  embedding_content: {
    title: 'Embedding rows needing regeneration',
    description:
      'Only rows whose authoritative embedded content actually changed. Each one costs one embedding call and is queued, not run inline.',
    destructive: false,
  },
  embedding_index_deactivate: {
    title: 'Derived index rows deactivated',
    description:
      'Index rows that were projected from a generated field built with the mapping this delete removes. They are deactivated, not deleted and not edited: retrieval stops using them immediately, the change is reversible, and no provider is called. A row whose token merely contains the removed spelling is never selected. The replacement is re-derived from the authoritative source, never edited — see the next group.',
    destructive: false,
  },
  embedding_index_regenerate: {
    title: 'Derived index rows rebuilt from the authoritative source',
    description:
      "Each deactivated row's parent source is re-projected from its own stored field under the post-deletion term map, and the result is re-embedded. This is a rebuild, not a rewrite: no token is read, matched or replaced, so ordinary prose that happens to contain the removed spelling stays, and the obsolete canonical-term effect cannot survive. One embedding call per rebuilt parent, not per row — every row re-projected for one parent is batched into a single request — and authorized by this single confirmation: there is no second cost approval. Queued after the delete commits, so a failure leaves the row inactive rather than half-restored.",
    destructive: false,
  },
  lore_derived: {
    title: 'Lore and history documents',
    description:
      'Character-authored lore and history. Reported because they feed retrieval, and written only on explicit request.',
    destructive: true,
  },
  pending_jobs: {
    title: 'Stale queued jobs',
    description:
      'Queued work that still carries the superseded spelling. It is marked superseded so it cannot write the old spelling back after this change.',
    destructive: false,
  },
};

const GROUP_REPLACEMENT_KIND: Record<TermChangeGroup, TermReplacementKind> = {
  term_rows: 'token',
  chat_turn_derived: 'prose',
  chat_turn_authoritative_text: 'prose',
  recap_flags: 'token',
  recap_content: 'prose',
  recap_authoritative_summary: 'prose',
  embedding_metadata: 'prose',
  embedding_content: 'prose',
  embedding_index_deactivate: 'token',
  embedding_index_regenerate: 'token',
  lore_derived: 'prose',
  pending_jobs: 'prose',
};

const EMPTY_GROUP = (group: TermChangeGroup, skipReason?: string): TermChangeGroupPreview => ({
  group,
  title: GROUP_COPY[group].title,
  description: GROUP_COPY[group].description,
  applicable: skipReason ? false : true,
  skipReason,
  replacementKind: GROUP_REPLACEMENT_KIND[group],
  updateCount: 0,
  samples: [],
  // A rebuild costs one provider call per parent it re-projects, exactly like `embedding_content` costs
  // one per regenerated row. Marking only `embedding_content` here made the Term Manager render a group
  // that will spend money with no "costs a provider call" label at all.
  requiresPaidReembed: group === 'embedding_content' || group === 'embedding_index_regenerate',
  destructive: GROUP_COPY[group].destructive,
});

/** Every group always appears in a preview so a reviewer sees an explicit "nothing here" too. */
const seedGroups = (request: TermChangeRequest): Map<TermChangeGroup, TermChangeGroupPreview> => {
  const reasons: Partial<Record<TermChangeGroup, string>> = {};
  if (!request.includeAuthoritativeSourceText) {
    reasons.chat_turn_authoritative_text =
      'Not selected. Raw conversation entries are the authoritative record of what was said, so they are never rewritten by default.';
  }
  if (!request.includeLore) {
    reasons.lore_derived = 'Not selected. Lore and history are character-authored documents, not generated spellings.';
  }
  reasons.recap_authoritative_summary =
    'Never applied. Imported Rofan episode summaries are the single source of truth for episode text.';
  if (request.operation === 'delete') {
    reasons.embedding_content = 'Not applicable. A delete has no replacement text, so no vector is invalidated.';
  } else {
    // Deliberately not a `delete` reason: the delete is the one operation that *does* deactivate index rows,
    // and a group that is `applicable: false` is rendered as "found but deliberately not written", which
    // would be the opposite of what this plan does.
    reasons.embedding_index_deactivate =
      'Not applicable. Only a delete can prove an index row is stale, because only a delete removes the mapping the row was projected from; a correction leaves the projection and its source in step.';
    reasons.embedding_index_regenerate =
      'Not applicable. A rebuild exists only to replace rows a delete deactivated, so it is empty for every operation that deactivates nothing.';
  }
  const map = new Map<TermChangeGroup, TermChangeGroupPreview>();
  for (const group of TERM_CHANGE_GROUPS) map.set(group, EMPTY_GROUP(group, reasons[group]));
  if (request.operation === 'create') {
    // The reviewer needs to know that this is not only a spelling fix. Saying "Sets the canonical
    // spelling on every scope row" would understate a plan that also inserts a row that did not
    // exist before.
    const termRows = map.get('term_rows')!;
    termRows.title = 'Canonical term rows, including a new row';
    termRows.description =
      'Inserts the character-scope canonical term when the character has no row for this Korean term, and sets the canonical spelling on every existing scope row. A created row has no prior model suggestion, so the spelling the reviewer typed becomes both its canonical value and its first-suggestion history.';
  }
  return map;
};

const SAMPLE_CHAR_BUDGET = 400;

const toSample = (targetId: string, change: FieldChange): TermChangeFieldSample => ({
  targetId,
  field: change.field,
  before: change.before.length > SAMPLE_CHAR_BUDGET ? `${change.before.slice(0, SAMPLE_CHAR_BUDGET)}…` : change.before,
  after: change.after.length > SAMPLE_CHAR_BUDGET ? `${change.after.slice(0, SAMPLE_CHAR_BUDGET)}…` : change.after,
  matched: change.matched.join(', '),
});

const hashPlan = (payload: unknown): string => createHash('sha256').update(canonicalJson(payload)).digest('hex');

const groupMutations = <K extends TermChangeMutation['kind']>(
  mutations: TermChangeMutation[],
  kind: K,
): Extract<TermChangeMutation, { kind: K }>[] =>
  mutations.filter((mutation): mutation is Extract<TermChangeMutation, { kind: K }> => mutation.kind === kind);

export const termChangeMutationGroups = (mutation: TermChangeMutation): TermChangeGroup[] => [
  mutationGroupFor(mutation),
  ...(mutation.kind === 'chat_turn_update' || mutation.kind === 'recap_update'
    ? (mutation.additionalGroups ?? [])
    : []),
];

const mutationGroupFor = (mutation: TermChangeMutation): TermChangeGroup =>
  mutation.kind === 'term_row_delete' ? 'term_rows' : mutation.group;

const mutationHasGroup = (mutation: TermChangeMutation, group: TermChangeGroup): boolean =>
  termChangeMutationGroups(mutation).includes(group);

const mergeChangedFields = (
  current: Record<string, unknown>,
  incoming: Record<string, unknown>,
  changes: FieldChange[],
): Record<string, unknown> => {
  const merged = JSON.parse(JSON.stringify(current)) as Record<string, unknown>;
  for (const change of changes) {
    const indexed = /^(.*)\[(\d+)\]$/.exec(change.field);
    const path = indexed?.[1] ?? change.field;
    let value: unknown = incoming;
    for (const part of path.split('.')) {
      if (value === null || typeof value !== 'object') {
        value = undefined;
        break;
      }
      value = (value as Record<string, unknown>)[part];
    }
    if (indexed && Array.isArray(value)) value = value;
    writePath(merged, path, value);
  }
  return merged;
};

const coalesceRowUpdates = (mutations: TermChangeMutation[]): TermChangeMutation[] => {
  const result: TermChangeMutation[] = [];
  const seen = new Map<string, number>();
  for (const mutation of mutations) {
    if (mutation.kind !== 'chat_turn_update' && mutation.kind !== 'recap_update') {
      result.push(mutation);
      continue;
    }
    const key = `${mutation.kind}:${mutation.kind === 'chat_turn_update' ? mutation.chatTurnId : mutation.recapId}`;
    const priorIndex = seen.get(key);
    if (priorIndex === undefined) {
      seen.set(key, result.length);
      result.push(mutation);
      continue;
    }
    const prior = result[priorIndex]!;
    if (prior.kind !== mutation.kind || prior.expectedUpdatedAt !== mutation.expectedUpdatedAt) {
      // Same-row mutations are expected to come from one snapshot; retaining separate conflicting CAS
      // mutations is unsafe, so fail closed if a future planner violates that invariant.
      throw new Error(`Conflicting term-change versions for ${key}`);
    }
    const groups = Array.from(new Set([...termChangeMutationGroups(prior), ...termChangeMutationGroups(mutation)]));
    const primaryGroup = mutationGroupFor(prior);
    const additionalGroups = groups.filter((group) => group !== primaryGroup);
    const combinedData = mergeChangedFields(prior.data, mutation.data, mutation.changes);
    result[priorIndex] = {
      ...prior,
      data: combinedData,
      changes: [...prior.changes, ...mutation.changes],
      ...(additionalGroups.length ? { additionalGroups } : { additionalGroups: undefined }),
    } as TermChangeMutation;
  }
  return result;
};

const planIdentity = (mutations: TermChangeMutation[]): unknown =>
  mutations
    .map((mutation) => {
      switch (mutation.kind) {
        case 'term_row_update':
          return ['term_row_update', mutation.termId, mutation.expectedUpdatedAt, mutation.englishTerm];
        case 'term_row_create':
          // The fence is the row's absence, so the identity is the deterministic ID and the value.
          // A concurrent insert with the same value produces the same plan identity, which is why
          // the write itself also has to assert that it inserted rather than conflicted.
          return ['term_row_create', mutation.termId, mutation.scopeId, mutation.englishTerm];
        case 'term_row_delete':
          return ['term_row_delete', mutation.termId, mutation.expectedUpdatedAt];
        case 'chat_turn_update':
          return ['chat_turn_update', mutation.chatTurnId, mutation.expectedUpdatedAt, mutation.changes];
        case 'recap_update':
          return ['recap_update', mutation.recapId, mutation.expectedUpdatedAt, mutation.changes];
        case 'embedding_metadata_update':
          return [
            'embedding_metadata_update',
            mutation.embeddingId,
            mutation.expectedUpdatedAt,
            Object.keys(mutation.metadata).sort(),
          ];
        case 'embedding_reembed':
          return ['embedding_reembed', mutation.embeddingId, mutation.sourceId];
        case 'embedding_index_deactivate':
          // The deactivation is a real write, so it belongs inside the digest: a plan reviewed without
          // it must not be applied as if it had been, and a row that changed since the preview must
          // invalidate the plan rather than be deactivated on stale evidence.
          return ['embedding_index_deactivate', mutation.embeddingId, mutation.contentType, mutation.expectedUpdatedAt];
        case 'embedding_index_regenerate':
          // Also a real write, so also inside the digest. `contentTypes` and `staleEmbeddingIds` are
          // sorted so the identity does not depend on the order the deactivated rows happened to arrive
          // in, and the ids are included because they are the write's target: a plan whose row set
          // changed is a different plan.
          return [
            'embedding_index_regenerate',
            mutation.sourceType,
            mutation.sourceId,
            mutation.expectedSourceUpdatedAt,
            mutation.contentTypes.slice().sort(),
            mutation.staleEmbeddingIds.slice().sort(),
          ];
        case 'lore_update':
          return ['lore_update', mutation.loreId, mutation.expectedUpdatedAt, mutation.next];
        case 'history_update':
          return ['history_update', mutation.historyId, mutation.expectedUpdatedAt, mutation.next];
        case 'pending_job_supersede':
          return ['pending_job_supersede', mutation.jobId, mutation.expectedUpdatedAt];
      }
    })
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

const buildReplacers = (
  rules: TermChangeReplacement[],
): Map<TermReplacementKind, (text: string) => TermReplacerResult> =>
  new Map<TermReplacementKind, (text: string) => TermReplacerResult>([
    ['prose', createTermReplacer(rules, 'prose')],
    ['token', createTermReplacer(rules, 'token')],
  ]);

/**
 * Collects the spellings a change must replace: every canonical value currently stored for the
 * Korean term, plus every noncanonical variant of the new canonical spelling found in the rows.
 */
const collectReplacements = (
  currentCanonicals: string[],
  toEnglishTerm: string,
  detected: Iterable<{ variant: string; canonical: string }>,
): TermChangeReplacement[] => {
  const byLowercase = new Map<string, TermChangeReplacement>();
  for (const value of currentCanonicals) {
    const trimmed = value.trim();
    if (!trimmed || trimmed.toLowerCase() === toEnglishTerm.toLowerCase()) continue;
    byLowercase.set(trimmed.toLowerCase(), { from: trimmed, to: toEnglishTerm, origin: 'canonical' });
  }
  for (const item of detected) {
    if (item.canonical.toLowerCase() !== toEnglishTerm.toLowerCase()) continue;
    const key = item.variant.toLowerCase();
    if (!byLowercase.has(key)) {
      byLowercase.set(key, { from: item.variant, to: toEnglishTerm, origin: 'noncanonical_variant' });
    }
  }
  return Array.from(byLowercase.values()).sort((left, right) => left.from.localeCompare(right.from));
};

const detectAll = (
  snapshot: TermChangeSnapshot,
  koreanTerm: string,
  toEnglishTerm: string | undefined,
  extra: readonly string[],
  options: { authoritative: boolean; lore: boolean; pendingJobs: boolean },
): { variant: string; canonical: string }[] => {
  if (!toEnglishTerm) return [];
  const index = buildCanonicalTermIndex([[koreanTerm, toEnglishTerm]]);
  const found = new Map<string, string>();
  const absorb = (text: string) => {
    for (const item of findNoncanonicalVariants(text, index)) {
      if (!found.has(item.variant.toLowerCase())) found.set(item.variant.toLowerCase(), item.variant);
    }
  };
  for (const row of snapshot.termRows) {
    if (row.koreanTerm !== koreanTerm) continue;
    absorb(row.englishTerm);
  }
  for (const turn of snapshot.chatTurns) {
    for (const spec of CHAT_TURN_DERIVED_FIELDS) {
      const value = readPath(turn.data, spec.path);
      absorb(Array.isArray(value) ? value.join(' ') : typeof value === 'string' ? value : '');
    }
    if (options.authoritative) {
      absorb(readEntryText(turn.data, 'request'));
      absorb(readEntryText(turn.data, 'response'));
    }
  }
  for (const recap of snapshot.recaps) {
    absorb(typeof recap.data.content === 'string' ? recap.data.content : '');
    for (const spec of RECAP_FLAG_FIELDS) {
      const value = readPath(recap.data, spec.path);
      absorb(Array.isArray(value) ? value.join(' ') : '');
    }
  }
  for (const embedding of snapshot.embeddings) {
    for (const spec of EMBEDDING_CHAT_METADATA_FIELDS) {
      const value = readPath(embedding.metadata, spec.path);
      absorb(typeof value === 'string' ? value : '');
    }
  }
  if (options.lore) {
    for (const lore of snapshot.lores) {
      absorb(lore.title);
      absorb(lore.content);
      absorb(lore.keywordList.join(' '));
      absorb(lore.topicList.join(' '));
      absorb(lore.entityList.join(' '));
    }
    for (const history of snapshot.histories) {
      absorb(history.title);
      absorb(history.summary);
      absorb(history.content);
    }
  }
  if (options.pendingJobs) {
    for (const job of snapshot.pendingJobs) {
      const text = [job.input.content, job.input.planId, job.input.summary, job.input.memoryChunk]
        .filter((value): value is string => typeof value === 'string')
        .join('\n');
      absorb(text);
    }
  }
  for (const value of extra) absorb(value);
  return Array.from(found, ([, variant]) => ({ variant, canonical: toEnglishTerm }));
};

const planTermRowMutations = (
  snapshot: TermChangeSnapshot,
  request: TermChangeRequest,
  toEnglishTerm: string | undefined,
): { mutations: TermChangeMutation[]; scopes: TermChangeAffectedScope[] } => {
  const mutations: TermChangeMutation[] = [];
  const scopes: TermChangeAffectedScope[] = [];
  const targets = [request.koreanTerm, ...(request.operation === 'merge' ? [request.duplicateKoreanTerm!] : [])];
  for (const row of snapshot.termRows) {
    if (row.characterId !== request.characterId) continue;
    if (!targets.includes(row.koreanTerm)) continue;
    // Session scope exclusion applies before merge-specific duplicate deletion as well as ordinary
    // correction. A duplicate row outside the reviewed scope is explicitly retained.
    if (row.termType === METADATA_TYPES.SESSION && !request.includeSessionScopes) {
      scopes.push({ ...rowShape(row), action: 'keep' });
      continue;
    }
    if (request.operation === 'merge' && row.koreanTerm === request.duplicateKoreanTerm) {
      scopes.push({ ...rowShape(row), action: 'delete' });
      mutations.push({
        kind: 'term_row_delete',
        group: 'term_rows',
        termId: row.termId,
        expectedUpdatedAt: row.updatedAt,
      });
      continue;
    }
    if (request.operation === 'delete') {
      scopes.push({ ...rowShape(row), action: 'delete' });
      mutations.push({
        kind: 'term_row_delete',
        group: 'term_rows',
        termId: row.termId,
        expectedUpdatedAt: row.updatedAt,
      });
      continue;
    }
    if (row.englishTerm === toEnglishTerm) {
      scopes.push({ ...rowShape(row), action: 'keep' });
      continue;
    }
    scopes.push({ ...rowShape(row), action: 'update' });
    // `initialTerm` stays untouched: it is the immutable first LLM suggestion, and the superseded
    // spelling must remain history rather than become a second active value. `updatedAt` is stamped
    // at apply time so the plan itself stays a pure function of the snapshot.
    const data = { ...row.data, englishTerm: toEnglishTerm };
    mutations.push({
      kind: 'term_row_update',
      group: 'term_rows',
      termId: row.termId,
      expectedUpdatedAt: row.updatedAt,
      koreanTerm: row.koreanTerm,
      englishTerm: toEnglishTerm!,
      data,
    });
  }

  // A `create` is an upsert: every existing scope row above is corrected, and a character-scope row
  // is inserted when the character has none for this Korean term. Creating only the character scope
  // is deliberate — a session scope is created by whichever session first needs the term, and
  // inventing one here would attach a canonical term to a session that may not exist.
  if (request.operation === 'create' && toEnglishTerm) {
    // The check is on the scope *type*, not just the character: every term row carries the
    // character's ID, so a session-scoped row for the same Korean term would otherwise look like an
    // existing character row and silently suppress the insert, leaving the character resolving the
    // term only through whichever session happened to create it first.
    const hasCharacterRow = snapshot.termRows.some(
      (row) =>
        row.characterId === request.characterId &&
        row.termType === METADATA_TYPES.CHARACTER &&
        row.koreanTerm === request.koreanTerm,
    );
    if (!hasCharacterRow) {
      const termId = deterministicCharacterTermId(request.characterId, request.koreanTerm);
      scopes.push({
        termId,
        type: METADATA_TYPES.CHARACTER as TermChangeAffectedScope['type'],
        scopeId: request.characterId,
        updatedAt: '',
        action: 'create',
      });
      mutations.push({
        kind: 'term_row_create',
        group: 'term_rows',
        termId,
        koreanTerm: request.koreanTerm,
        englishTerm: toEnglishTerm,
        scopeId: request.characterId,
        // A newly created canonical term has no prior LLM suggestion, so the first spelling a model
        // ever proposed for it is the one the reviewer typed. `initialTerm` and `englishTerm` are
        // therefore the same value, and both stay that way until a later correction replaces only
        // `englishTerm`.
        data: buildCreatedTermData(request.characterId, request.koreanTerm, toEnglishTerm),
      });
    }
  }

  scopes.sort((left, right) => left.termId.localeCompare(right.termId));
  return { mutations, scopes };
};

/**
 * The ID a created character term row will get.
 *
 * `buildCharacterTermId` uses a random suffix, which is right for a row a model is creating at
 * conversation time. It is wrong here: a plan has to be reproducible, because the digest fence
 * recomputes the plan at apply time and compares it with the one the reviewer read. A random ID
 * would make every recomputation differ and the apply would never be accepted. Hashing the
 * (character, Korean term) pair gives the same row the same ID across previews, applies and recovery
 * runs, and keeps the `<characterId>_<suffix>_character_term` shape.
 *
 * The NUL separator matters: without it `("ab", "c")` and `("a", "bc")` would hash identically, and
 * a character could end up sharing one row with a differently-spelled Korean term.
 */
export const deterministicCharacterTermId = (characterId: string, koreanTerm: string): string =>
  `${characterId}_${createHash('sha256')
    .update(`${characterId}\0${koreanTerm}`)
    .digest('hex')
    .slice(0, 8)}_character_term`;

/**
 * The stored `data` document of a created term row. It mirrors what `termStore` writes for a
 * character term so a created row is indistinguishable from a model-created one, which is what keeps
 * the read paths (`getTermsByCharacterId`, prompt assembly, the audit) working without a special
 * case.
 */
const buildCreatedTermData = (
  characterId: string,
  koreanTerm: string,
  englishTerm: string,
): Record<string, unknown> => {
  const termId = deterministicCharacterTermId(characterId, koreanTerm);
  // `createdAt` is filled in at apply time. The plan must stay a pure function of the snapshot, so it
  // cannot stamp a clock, and the apply overwrites this value with the real insert time.
  return {
    termId,
    type: METADATA_TYPES.CHARACTER,
    characterId,
    koreanTerm,
    englishTerm,
    initialTerm: englishTerm,
    createdAt: '',
    updatedAt: '',
  };
};

const rowShape = (row: TermChangeTermRow): Omit<TermChangeAffectedScope, 'action'> => ({
  termId: row.termId,
  type: row.termType as TermChangeAffectedScope['type'],
  scopeId: row.scopeId,
  currentEnglishTerm: row.englishTerm,
  updatedAt: row.updatedAt,
});

const AUTHORITATIVE_TEXT_SKIP =
  'Not applied. Raw conversation entries are the authoritative record of what was said. Include them only after reviewing the samples below.';

export const planTermChange = (snapshot: TermChangeSnapshot, request: TermChangeRequest): TermChangePlan => {
  const toEnglishTerm = request.operation === 'delete' ? undefined : request.canonicalEnglishTerm!.trim();
  const affectedKoreanTerms = [
    request.koreanTerm,
    ...(request.operation === 'merge' ? [request.duplicateKoreanTerm!] : []),
  ];
  const anyScopeCanonicals = Array.from(
    new Set(
      snapshot.termRows.filter((row) => affectedKoreanTerms.includes(row.koreanTerm)).map((row) => row.englishTerm),
    ),
  );

  const detected = detectAll(
    snapshot,
    request.koreanTerm,
    toEnglishTerm ?? '',
    request.operation === 'merge' ? anyScopeCanonicals : [],
    { authoritative: true, lore: true, pendingJobs: true },
  );
  const replacements = toEnglishTerm ? collectReplacements(anyScopeCanonicals, toEnglishTerm, detected) : [];
  const replacers = buildReplacers(replacements);

  const mutations: TermChangeMutation[] = [];
  const groups = seedGroups(request);
  const groupFor = (group: TermChangeGroup): TermChangeGroupPreview => {
    const existing = groups.get(group);
    if (!existing) throw new Error(`Unknown term change group: ${group}`);
    return existing;
  };
  const recordSamples = (group: TermChangeGroup, targetId: string, changes: FieldChange[], rows: number) => {
    const preview = groupFor(group);
    preview.updateCount += rows;
    for (const change of changes) {
      if (preview.samples.length < 5) preview.samples.push(toSample(targetId, change));
    }
  };

  // 1. Term rows.
  const termPlan = planTermRowMutations(snapshot, request, toEnglishTerm);
  mutations.push(...termPlan.mutations);
  groupFor('term_rows').updateCount = termPlan.mutations.length;
  const excludedSessionIds = new Set(
    request.includeSessionScopes
      ? []
      : termPlan.scopes
          .filter((scope) => scope.type === METADATA_TYPES.SESSION && scope.action === 'keep')
          .map((scope) => scope.scopeId),
  );

  if (request.operation === 'delete') {
    // A delete has no canonical replacement, so there is nothing to propagate. Occurrences of the
    // removed spelling stay where they are: they are ordinary text in generated fields, and
    // rewriting them without a canonical value would only invent a new spelling. They are reported
    // instead, because a term that still appears everywhere but resolves nowhere is a real problem.
    const orphans = countStaleOccurrences(snapshot, anyScopeCanonicals, {
      authoritative: true,
      lore: true,
      pendingJobs: true,
    });
    const blocked: string[] = [];
    const warnings: string[] = [];
    if (orphans > 0) {
      // Two different situations hide behind the same count, and the reviewer is the only thing that
      // can tell them apart.
      //
      // A proper noun whose occurrences survive a delete is an orphan: a name in the text that
      // resolves nowhere. That is a genuine problem, so the delete is refused.
      //
      // An ordinary noun that was admitted by mistake is not an orphan at all. `샘플단어`/Sample Word had
      // 18 generated occurrences in production, and every one of them is ordinary prose that was
      // never wrong — so the occurrences are not a reason to keep a row that should not exist. This
      // branch exists because that row was otherwise permanently undeletable: any operation that
      // removed the occurrences would have to rewrite ordinary English, which is precisely the blind
      // global substitution this feature refuses to do.
      if (request.confirmNotAProperNoun) {
        warnings.push(
          `${orphans} generated value(s) contain "${anyScopeCanonicals.join(', ')}". You confirmed this is an ordinary noun rather than a proper name, so those occurrences are ordinary prose and are deliberately left unchanged. Only the canonical row is removed.`,
        );
      } else {
        blocked.push(
          `${orphans} generated value(s) still contain the removed spelling. A delete does not choose a replacement spelling, so review them by hand or correct the term instead. If this is an ordinary noun that was never a proper name, confirm that instead: its occurrences are ordinary prose and do not need rewriting.`,
        );
      }
    }
    if (termPlan.scopes.length === 0) {
      blocked.push('No term row exists for this Korean term in this character, so there is nothing to delete.');
    }
    // Phase 5: classify, report, and act on the one artifact kind a delete may write. The deactivations
    // are exact planned ids and they enter `mutations`, so they are inside `planId` and fenced by the
    // digest: a plan reviewed before this ran still recomputes to a different digest and is refused.
    const impact = buildDeletionImpact(snapshot, termPlan);
    warnings.push(impact.warning);
    const indexRecordById = new Map((snapshot.indexRecords ?? []).map((record) => [record.embeddingId, record]));
    const deactivationMutations: TermChangeMutation[] = [];
    for (const deactivation of impact.deactivations) {
      const record = indexRecordById.get(deactivation.artifactId);
      // The id came from the classifier, which read the same snapshot, so a missing row would be a bug
      // rather than a race. Skipping keeps the plan a pure function of its snapshot rather than throwing
      // from inside a preview.
      if (!record) continue;
      deactivationMutations.push({
        kind: 'embedding_index_deactivate',
        group: 'embedding_index_deactivate',
        embeddingId: record.embeddingId,
        contentType: record.contentType,
        expectedUpdatedAt: record.updatedAt,
      });
    }
    mutations.push(...deactivationMutations);
    const indexGroup = groupFor('embedding_index_deactivate');
    indexGroup.updateCount = deactivationMutations.length;
    // The token itself is deliberately not sampled. A review sample would show the reviewer a value whose
    // only relevance is that it might contain the deleted spelling, which is exactly the reasoning this
    // path refuses to use; identity, kind and the classifier's own reason are what justify the write.
    for (const deactivation of impact.deactivations.slice(0, 5)) {
      const record = indexRecordById.get(deactivation.artifactId);
      if (!record) continue;
      indexGroup.samples.push({
        targetId: record.embeddingId,
        field: record.contentType,
        before: 'active (contributes to keyword and entity retrieval)',
        after: 'inactive (excluded from retrieval; reversible)',
        matched: deactivation.reason,
      });
    }
    // Phase 6: rebuild each parent whose rows were just deactivated. Grouped by parent so a source with
    // many index rows costs one queue entry, and scoped to exactly the content types that were removed so
    // a delete never re-embeds a field it did not touch.
    const regenerationMutations = planLegacyIndexRegeneration(snapshot, deactivationMutations);
    mutations.push(...regenerationMutations);
    const regenerateGroup = groupFor('embedding_index_regenerate');
    regenerateGroup.updateCount = regenerationMutations.length;
    for (const mutation of regenerationMutations.slice(0, 5)) {
      regenerateGroup.samples.push({
        targetId: mutation.sourceId,
        field: mutation.contentTypes.slice().sort().join(', '),
        before: 'deactivated derived index rows (stale output unavailable)',
        after: 're-projected from the parent document under the post-deletion term map, then re-embedded',
        matched: `Rebuild derives the replacement from the parent source; it does not read, match or rewrite any token. Parent version ${mutation.expectedSourceUpdatedAt} is the fence.`,
      });
    }
    // Stated before the Phase 5 line so the pair reads in execution order: what goes away now, and what
    // replaces it afterwards. Both are always stated, including when both counts are zero, so "this
    // applied nothing beyond the row removal" is a stated fact rather than an inference from an absent group.
    warnings.push(legacyPropagationWarning(impact.legacyPropagation));
    warnings.push(
      deletionExecutionWarning(
        impact.deactivations,
        impact.totals,
        regenerationMutations.length,
        snapshot.indexRecords !== undefined,
      ),
    );
    // Phase 4's inventory gets its own warning line rather than being folded into Phase 2's, because the
    // two answer different questions: one asks what should happen to each artifact, the other asks which
    // artifact kinds were even looked at. A kind that was never queried is named explicitly.
    warnings.push(deletionInventoryWarning(impact.inventory));
    return {
      preview: assemblePreview(
        request,
        toEnglishTerm,
        termPlan.scopes,
        [],
        mutations,
        groups,
        blocked,
        warnings,
        {
          artifacts: impact.artifacts,
          totals: impact.totals,
          inventory: impact.inventory,
          ...(impact.legacyPropagation ? { legacyPropagation: impact.legacyPropagation } : {}),
        },
        // A delete's paid calls are exactly its rebuild jobs, and the rebuild targets come from
        // `indexRecords`. An absent `indexRecords` therefore means the count below is a floor, so it is
        // reported as one rather than as a total — the same rule Phase 4's inventory applies to counts.
        snapshot.indexRecords !== undefined,
      ),
      mutations,
    };
  }

  // 2. Chat turn derived fields.
  for (const turn of snapshot.chatTurns) {
    if (turn.characterId !== request.characterId) continue;
    if (excludedSessionIds.has(turn.sessionId)) continue;
    const result = applySpecs(turn.data, CHAT_TURN_DERIVED_FIELDS, replacers);
    if (result.changes.length === 0) continue;
    mutations.push({
      kind: 'chat_turn_update',
      group: 'chat_turn_derived',
      chatTurnId: turn.chatTurnId,
      expectedUpdatedAt: turn.updatedAt,
      data: { ...result.next, updatedAt: turn.updatedAt },
      changes: result.changes,
    });
    recordSamples('chat_turn_derived', turn.chatTurnId, result.changes, 1);
  }

  // 3. Raw conversation entries, reported and only written on explicit request.
  if (request.includeAuthoritativeSourceText) {
    for (const turn of snapshot.chatTurns) {
      if (turn.characterId !== request.characterId) continue;
      if (excludedSessionIds.has(turn.sessionId)) continue;
      const next = { ...turn.data };
      const changes: FieldChange[] = [];
      for (const key of ['request', 'response'] as const) {
        const text = readEntryText(next, key);
        if (!text) continue;
        const result = replacers.get('prose')!(text);
        if (!result.changed) continue;
        const message = next[key];
        if (!isPlainObject(message) || !Array.isArray(message.entries)) continue;
        const entries = (message.entries as unknown[]).map((entry) => {
          if (!isPlainObject(entry) || typeof entry.prompt !== 'string') return entry;
          const replaced = replacers.get('prose')!(entry.prompt);
          return replaced.changed ? { ...entry, prompt: replaced.text } : entry;
        });
        writePath(next, `${key}.entries`, entries);
        changes.push({ field: `${key}.entries`, before: text, after: result.text, matched: result.matched });
      }
      if (changes.length === 0) continue;
      mutations.push({
        kind: 'chat_turn_update',
        group: 'chat_turn_authoritative_text',
        chatTurnId: turn.chatTurnId,
        expectedUpdatedAt: turn.updatedAt,
        data: next,
        changes,
      });
      recordSamples('chat_turn_authoritative_text', turn.chatTurnId, changes, 1);
    }
  } else {
    const reported = reportAuthoritativeOccurrences(snapshot, request, replacers.get('prose')!);
    const preview = groupFor('chat_turn_authoritative_text');
    preview.updateCount = reported.updateCount;
    preview.samples = reported.samples;
    if (reported.updateCount > 0) preview.skipReason = AUTHORITATIVE_TEXT_SKIP;
  }

  // The derived and authoritative passes above are intentionally independent for preview accounting,
  // but the write plan must contain one source-row CAS with both field deltas composed.
  mutations.splice(0, mutations.length, ...coalesceRowUpdates(mutations));

  // 4. Recaps. Imported Rofan episode summaries are never rewritten.
  for (const recap of snapshot.recaps) {
    if (recap.characterId !== request.characterId) continue;
    if (excludedSessionIds.has(recap.sessionId)) continue;
    if (recap.recapType === METADATA_TYPES.SUMMARY) {
      const result = applySpecs(recap.data, RECAP_SUMMARY_FIELDS, replacers);
      if (result.changes.length === 0) continue;
      const preview = groupFor('recap_authoritative_summary');
      preview.updateCount += 1;
      for (const change of result.changes) {
        if (preview.samples.length < 5) preview.samples.push(toSample(recap.recapId, change));
      }
      continue;
    }
    const flagResult = applySpecs(recap.data, RECAP_FLAG_FIELDS, replacers);
    if (flagResult.changes.length > 0) {
      mutations.push({
        kind: 'recap_update',
        group: 'recap_flags',
        recapId: recap.recapId,
        expectedUpdatedAt: recap.updatedAt,
        data: flagResult.next,
        changes: flagResult.changes,
      });
      recordSamples('recap_flags', recap.recapId, flagResult.changes, 1);
    }
    const contentResult = applySpecs(recap.data, RECAP_CONTENT_FIELDS, replacers);
    if (contentResult.changes.length > 0) {
      mutations.push({
        kind: 'recap_update',
        group: 'recap_content',
        recapId: recap.recapId,
        expectedUpdatedAt: recap.updatedAt,
        data: contentResult.next,
        changes: contentResult.changes,
      });
      recordSamples('recap_content', recap.recapId, contentResult.changes, 1);
    }
  }

  // Flags and content are separate review groups but one recap document/version. Compose them before
  // deriving embedding work so apply can write one merged document with one external CAS fence.
  mutations.splice(0, mutations.length, ...coalesceRowUpdates(mutations));

  // 5. Embeddings. Chat rows only ever need a metadata write, because chatTurnToDocument embeds the
  //    raw conversation and this plan never rewrites it. Recap rows whose content changed lost the
  //    text their vector was built from, so they are the only rows that need regeneration.
  for (const embedding of snapshot.embeddings) {
    if (embedding.sourceType !== 'chat') continue;
    if (!embedding.active) continue;
    if (embedding.sessionId && excludedSessionIds.has(embedding.sessionId)) continue;
    const result = applySpecs(embedding.metadata, EMBEDDING_CHAT_METADATA_FIELDS, replacers);
    if (result.changes.length === 0) continue;
    mutations.push({
      kind: 'embedding_metadata_update',
      group: 'embedding_metadata',
      embeddingId: embedding.embeddingId,
      expectedUpdatedAt: embedding.updatedAt,
      metadata: result.next,
    });
    const preview = groupFor('embedding_metadata');
    preview.updateCount += 1;
    if (preview.samples.length < 5) {
      preview.samples.push(...result.changes.slice(0, 1).map((change) => toSample(embedding.embeddingId, change)));
    }
  }
  // Only a recap whose *content* changed lost the text its vector was built from. A flag-only change
  // leaves `recaps.data.content` byte-identical, so its vector is still truthful and re-embedding it
  // would spend money for nothing.
  const changedRecapIds = new Set(
    groupMutations(mutations, 'recap_update')
      .filter((item) => mutationHasGroup(item, 'recap_content'))
      .map((item) => item.recapId),
  );
  const reembedIds = new Set(
    groupMutations(mutations, 'chat_turn_update')
      .filter((item) => mutationHasGroup(item, 'chat_turn_authoritative_text'))
      .map((item) => item.chatTurnId),
  );
  for (const embedding of snapshot.embeddings) {
    if (!embedding.active) continue;
    if (embedding.sessionId && excludedSessionIds.has(embedding.sessionId)) continue;
    if (embedding.sourceType === 'recap' && changedRecapIds.has(embedding.sourceId)) {
      mutations.push({
        kind: 'embedding_reembed',
        group: 'embedding_content',
        embeddingId: embedding.embeddingId,
        sourceType: embedding.sourceType,
        sourceId: embedding.sourceId,
        userId: embedding.userId,
        characterId: embedding.characterId ?? request.characterId,
        sessionId: embedding.sessionId ?? '',
        content: embedding.content,
      });
      groupFor('embedding_content').updateCount += 1;
      continue;
    }
    // A raw conversation rewrite changes chatTurnToDocument, so those rows genuinely need a new
    // vector. The plan only reaches this branch when authoritative text was explicitly included.
    if (embedding.sourceType === 'chat' && reembedIds.has(embedding.sourceId)) {
      mutations.push({
        kind: 'embedding_reembed',
        group: 'embedding_content',
        embeddingId: embedding.embeddingId,
        sourceType: embedding.sourceType,
        sourceId: embedding.sourceId,
        userId: embedding.userId,
        characterId: embedding.characterId ?? request.characterId,
        sessionId: embedding.sessionId ?? '',
        content: embedding.content,
      });
      groupFor('embedding_content').updateCount += 1;
    }
  }

  // 6. Lore and history, only on explicit request.
  if (request.includeLore) {
    for (const lore of snapshot.lores) {
      const document = {
        title: lore.title,
        content: lore.content,
        keywordList: lore.keywordList,
        topicList: lore.topicList,
        entityList: lore.entityList,
      };
      const result = applySpecs(document, LORE_FIELDS, replacers);
      if (result.changes.length === 0) continue;
      mutations.push({
        kind: 'lore_update',
        group: 'lore_derived',
        loreId: lore.loreId,
        expectedUpdatedAt: lore.updatedAt,
        next: result.next,
      });
      recordSamples('lore_derived', lore.loreId, result.changes, 1);
    }
    for (const history of snapshot.histories) {
      const document = { title: history.title, summary: history.summary, content: history.content };
      const result = applySpecs(document, HISTORY_FIELDS, replacers);
      if (result.changes.length === 0) continue;
      mutations.push({
        kind: 'history_update',
        group: 'lore_derived',
        historyId: history.historyId,
        expectedUpdatedAt: history.updatedAt,
        next: result.next,
      });
      recordSamples('lore_derived', history.historyId, result.changes, 1);
    }
  } else {
    const reported = reportLoreOccurrences(snapshot, replacers);
    const preview = groupFor('lore_derived');
    preview.updateCount = reported;
  }

  // 7. Stale queued jobs. A queued embedding or finalization job still holding the old spelling
  //    would write it back after this change, so it is marked superseded.
  for (const job of snapshot.pendingJobs) {
    if (!['queued', 'running', 'pending'].includes(job.status)) continue;
    if (typeof job.input.sessionId === 'string' && excludedSessionIds.has(job.input.sessionId)) continue;
    const text = [job.input.content, job.input.summary, job.input.memoryChunk]
      .filter((value): value is string => typeof value === 'string')
      .join('\n');
    if (!replacers.get('prose')!(text).changed) continue;
    mutations.push({
      kind: 'pending_job_supersede',
      group: 'pending_jobs',
      jobId: job.jobId,
      source: job.source,
      expectedUpdatedAt: job.updatedAt,
    });
    groupFor('pending_jobs').updateCount += 1;
  }

  const blocked: string[] = [];
  const warnings: string[] = [];
  const reembedCount = groupMutations(mutations, 'embedding_reembed').length;
  if (reembedCount > 0 && !request.allowPaidReembed) {
    blocked.push(
      `${reembedCount} embedding row(s) would need regeneration because their authoritative content changed. Confirm the paid re-embed to continue.`,
    );
  }
  if (reembedCount > request.maxPaidEmbeddingCalls) {
    blocked.push(
      `The plan needs ${reembedCount} paid embedding call(s), which is above the confirmed ceiling of ${request.maxPaidEmbeddingCalls}.`,
    );
  }
  const createCount = groupMutations(mutations, 'term_row_create').length;
  if (termPlan.scopes.length === 0) {
    blocked.push('No term row exists for this Korean term in this character, so there is nothing to correct.');
  }
  // A create is allowed to have nothing to replace: registering a canonical term is itself the
  // change, and the character may already spell it correctly everywhere while still having no row
  // for it. What it is not allowed to do is change nothing at all.
  if (replacements.length === 0 && createCount === 0) {
    blocked.push(
      'No stored spelling or detected variant of this term is present in the character, so there is nothing to replace.',
    );
  }
  if (request.operation === 'create' && createCount === 0 && mutations.length === 0) {
    blocked.push(
      `The character already stores ${request.koreanTerm} with the canonical spelling "${toEnglishTerm}", and no generated value needs changing. There is nothing to create.`,
    );
  }
  if (request.operation === 'create' && !request.includeSessionScopes) {
    const keptSessions = termPlan.scopes.filter(
      (scope) => scope.type === METADATA_TYPES.SESSION && scope.action === 'keep',
    ).length;
    if (keptSessions > 0) {
      warnings.push(
        `${keptSessions} session-scope row(s) for ${request.koreanTerm} are left on their stored spelling because session scopes are excluded. The character would then resolve the same Korean term to two different spellings, so this is rarely what you want.`,
      );
    }
  }
  const derivedUpdates = mutations.filter(
    (mutation) =>
      mutation.kind === 'chat_turn_update' ||
      mutation.kind === 'recap_update' ||
      mutation.kind === 'lore_update' ||
      mutation.kind === 'history_update',
  ).length;
  if (derivedUpdates > request.maxFieldUpdates) {
    blocked.push(
      `The plan rewrites ${derivedUpdates} generated value(s), which is above the confirmed ceiling of ${request.maxFieldUpdates}. Review the samples and raise the ceiling deliberately if the change really is this large.`,
    );
  }
  if (groupFor('recap_authoritative_summary').updateCount > 0) {
    warnings.push(
      'Some imported Rofan episode summaries still contain the superseded spelling. They are preserved on purpose; Rofan remains the source of truth for episode text.',
    );
  }
  if (groupFor('chat_turn_derived').updateCount > 0) {
    warnings.push(
      'Editing derived chat-turn fields changes the source hash a relationship recap window was assessed from, so a future relationship backfill will re-evaluate those windows. No recap is invalidated by this change.',
    );
  }

  const preview = assemblePreview(
    request,
    toEnglishTerm,
    termPlan.scopes,
    replacements,
    mutations,
    groups,
    blocked,
    warnings,
  );
  return { preview, mutations };
};

const reportAuthoritativeOccurrences = (
  snapshot: TermChangeSnapshot,
  request: TermChangeRequest,
  replacer: (text: string) => TermReplacerResult,
): { updateCount: number; samples: TermChangeFieldSample[] } => {
  const samples: TermChangeFieldSample[] = [];
  let updateCount = 0;
  for (const turn of snapshot.chatTurns) {
    if (turn.characterId !== request.characterId) continue;
    for (const key of ['request', 'response'] as const) {
      const text = readEntryText(turn.data, key);
      if (!text) continue;
      const result = replacer(text);
      if (!result.changed) continue;
      updateCount += 1;
      if (samples.length < 5) {
        samples.push(
          toSample(turn.chatTurnId, {
            field: `${key}.entries`,
            before: text,
            after: result.text,
            matched: result.matched,
          }),
        );
      }
    }
  }
  return { updateCount, samples };
};

const reportLoreOccurrences = (
  snapshot: TermChangeSnapshot,
  replacers: Map<TermReplacementKind, (text: string) => TermReplacerResult>,
): number => {
  let count = 0;
  for (const lore of snapshot.lores) {
    const document = {
      title: lore.title,
      content: lore.content,
      keywordList: lore.keywordList,
      topicList: lore.topicList,
      entityList: lore.entityList,
    };
    if (applySpecs(document, LORE_FIELDS, replacers).changes.length > 0) count += 1;
  }
  for (const history of snapshot.histories) {
    const document = { title: history.title, summary: history.summary, content: history.content };
    if (applySpecs(document, HISTORY_FIELDS, replacers).changes.length > 0) count += 1;
  }
  return count;
};

/** A replacement target that can never equal a real spelling, used for detection-only counting. */
const DETECTION_ONLY_TARGET = '__detection_only__';

const buildDetectionReplacers = (spellings: string[]) =>
  buildReplacers(spellings.map((from) => ({ from, to: DETECTION_ONLY_TARGET, origin: 'canonical' as const })));

/**
 * Counts generated values that still contain one of `spellings`. Used by a delete, which has no
 * replacement text and therefore can only report.
 */
const countStaleOccurrences = (
  snapshot: TermChangeSnapshot,
  spellings: string[],
  options: { authoritative: boolean; lore: boolean; pendingJobs: boolean },
): number => {
  const replacers = buildDetectionReplacers(spellings);
  let count = 0;
  for (const turn of snapshot.chatTurns) {
    count += applySpecs(turn.data, CHAT_TURN_DERIVED_FIELDS, replacers).changes.length;
    if (options.authoritative) {
      if (replacers.get('prose')!(readEntryText(turn.data, 'request')).changed) count += 1;
      if (replacers.get('prose')!(readEntryText(turn.data, 'response')).changed) count += 1;
    }
  }
  for (const recap of snapshot.recaps) {
    count += applySpecs(recap.data, RECAP_FLAG_FIELDS, replacers).changes.length;
    if (recap.recapType !== METADATA_TYPES.SUMMARY) {
      count += applySpecs(recap.data, RECAP_CONTENT_FIELDS, replacers).changes.length;
    }
  }
  for (const embedding of snapshot.embeddings) {
    if (!embedding.active) continue;
    count += applySpecs(embedding.metadata, EMBEDDING_CHAT_METADATA_FIELDS, replacers).changes.length;
  }
  if (options.lore) count += reportLoreOccurrences(snapshot, replacers);
  if (options.pendingJobs) {
    for (const job of snapshot.pendingJobs) {
      if (!['queued', 'running', 'pending'].includes(job.status)) continue;
      const text = [job.input.content, job.input.summary, job.input.memoryChunk]
        .filter((value): value is string => typeof value === 'string')
        .join('\n');
      if (replacers.get('prose')!(text).changed) count += 1;
    }
  }
  return count;
};

/**
 * The artifact kinds this planner nominates from a snapshot, and therefore the kinds whose count in the
 * Phase 4 inventory is a real statement rather than a silent zero.
 *
 * `enrichment_cache_entry` is absent because it is only ever nominated from data a caller injects. When
 * a caller injects none, the loader did not look, and the inventory says `loaded: false`.
 */
const SNAPSHOT_NOMINATED_KINDS = new Set<TermDeletionImpactArtifactKind>([
  'canonical_term_row',
  'chat_turn_derived',
  'chat_turn_authoritative_text',
  'recap_authoritative_summary',
  'recap_flags',
  'recap_content',
  'lore_authored',
  'historical_audit',
  'embedding_metadata',
  'embedding_vector',
  'pending_job',
]);

/**
 * Nominates the artifacts a delete might affect, for the Phase 2 impact classification and the Phase 4
 * inventory.
 *
 * Nomination is deliberately generous — anything that could conceivably hold the term's spelling is
 * offered to the classifier — and the classifier, not this function, decides what is justified. The
 * reverse arrangement would let this function quietly decide causation by choosing what to look at.
 *
 * No artifact text is read here. Candidates carry only identity, scope and whatever lineage was
 * recorded, so occurrence can never become causation. That includes index rows: a `KEYWORD` row's token
 * is deliberately not passed on, because a keyword row holding `sample_word` is a correct keyword.
 */
const nominateDeletionImpactCandidates = (snapshot: TermChangeSnapshot): DeletionImpactCandidate[] => {
  const candidates: DeletionImpactCandidate[] = [];
  const lineageOf = (document: Record<string, unknown>) => {
    const appliedTermIds = document.appliedTermIds;
    const inputHash = document.inputHash;
    const termMapHash = document.termMapHash;
    if (!Array.isArray(appliedTermIds) && typeof inputHash !== 'string' && typeof termMapHash !== 'string') {
      return undefined;
    }
    const parsed = termDeletionLineageSchema.safeParse({
      appliedTermIds: Array.isArray(appliedTermIds)
        ? appliedTermIds.filter((v): v is string => typeof v === 'string')
        : [],
      ...(typeof inputHash === 'string' ? { inputHash } : {}),
      ...(typeof termMapHash === 'string' ? { termMapHash } : {}),
    });
    return parsed.success ? parsed.data : undefined;
  };

  for (const turn of snapshot.chatTurns) {
    candidates.push({
      kind: 'chat_turn_derived',
      artifactId: turn.chatTurnId,
      scopeId: turn.sessionId,
      lineage: lineageOf(turn.data),
    });
    // The authoritative transcript is nominated too, precisely so the preview can state that it is
    // being preserved rather than leaving the reviewer to infer it.
    candidates.push({ kind: 'chat_turn_authoritative_text', artifactId: turn.chatTurnId, scopeId: turn.sessionId });
  }
  for (const recap of snapshot.recaps) {
    candidates.push({
      kind: 'recap_flags',
      artifactId: recap.recapId,
      scopeId: recap.sessionId,
      lineage: lineageOf(recap.data),
    });
    if (recap.recapType === METADATA_TYPES.SUMMARY) {
      candidates.push({ kind: 'recap_authoritative_summary', artifactId: recap.recapId, scopeId: recap.sessionId });
    } else {
      candidates.push({
        kind: 'recap_content',
        artifactId: recap.recapId,
        scopeId: recap.sessionId,
        lineage: lineageOf(recap.data),
      });
    }
  }
  for (const lore of snapshot.lores) {
    candidates.push({ kind: 'lore_authored', artifactId: lore.loreId, scopeId: snapshot.characterId });
  }
  for (const embedding of snapshot.embeddings) {
    candidates.push({
      kind: 'embedding_metadata',
      artifactId: embedding.embeddingId,
      scopeId: embedding.sessionId ?? embedding.characterId ?? undefined,
      lineage: lineageOf(embedding.metadata),
    });
    // A vector is nominated only as a candidate; it becomes `targeted_reembed` solely on proven
    // lineage plus a proven changed input.
    candidates.push({
      kind: 'embedding_vector',
      artifactId: embedding.embeddingId,
      scopeId: embedding.sessionId ?? embedding.characterId ?? undefined,
      lineage: lineageOf(embedding.metadata),
    });
  }
  // Phase 4: index rows. Nominated by identity and content type only — the indexed token is never read,
  // so an index row cannot be classified by the accident of holding the spelling.
  for (const record of snapshot.indexRecords ?? []) {
    candidates.push({
      kind: 'embedding_index_record',
      artifactId: record.embeddingId,
      scopeId: record.sessionId ?? record.characterId ?? undefined,
      lineage: lineageOf(record.metadata),
    });
  }
  for (const entry of snapshot.enrichmentCacheEntries ?? []) {
    candidates.push({
      kind: 'enrichment_cache_entry',
      artifactId: entry.cacheKey,
      lineage: { appliedTermIds: [], ...(entry.termMapHash ? { termMapHash: entry.termMapHash } : {}) },
    });
  }
  for (const job of snapshot.pendingJobs) {
    candidates.push({ kind: 'pending_job', artifactId: job.jobId, lineage: lineageOf(job.input) });
  }
  for (const history of snapshot.histories) {
    // A history row is the audit record of what was decided, so it is nominated precisely so the preview
    // can state that it is preserved rather than leaving the reviewer to infer it.
    candidates.push({ kind: 'historical_audit', artifactId: history.historyId, scopeId: snapshot.characterId });
  }
  return candidates;
};

/** The one scope a delete removes: an exact term row, identified by id rather than by scope. */
interface DeletedTermRowRef {
  termId: string;
  termType: string;
  scopeId: string;
}

/**
 * The term rows that survive this delete.
 *
 * Filtered by **`termId`**, never by `scopeId`, and the distinction is not cosmetic. Every character-scope row
 * shares one `scopeId` — the character — so a scope-based filter would drop the character's *other*
 * surviving terms along with the deleted one, and the recomputed post-deletion hash would then describe a
 * term map that does not exist. The resulting "proof" would compare a recorded hash against a fiction, which
 * is precisely the kind of unfounded conclusion this phase refuses to draw.
 */
const survivingTermRows = (
  snapshot: TermChangeSnapshot,
  deletedScopes: readonly DeletedTermRowRef[],
): TermChangeTermRow[] => {
  const deletedTermIds = new Set(deletedScopes.map((scope) => scope.termId));
  return snapshot.termRows.filter((row) => !deletedTermIds.has(row.termId));
};

/**
 * A session's prompt term map after this deletion: its character's surviving terms plus its own.
 *
 * Share the prompt dictionary's precedence and normalization so the projected cache hash agrees with
 * the runtime dictionary after apply.
 */
const mergeScopeTermMaps = (
  snapshot: TermChangeSnapshot,
  deletedScopes: readonly DeletedTermRowRef[],
  sessionId: string,
): Map<string, string> => {
  const surviving = survivingTermRows(snapshot, deletedScopes);
  return buildCanonicalPromptTermMap(
    surviving.filter((row) => row.termType === METADATA_TYPES.CHARACTER),
    surviving.filter((row) => row.termType === METADATA_TYPES.SESSION && row.scopeId === sessionId),
  );
};

/**
 * Builds the `delete` preview's impact section.
 *
 * The warning is deliberately blunt about what Phase 2 can and cannot know. No recorded lineage exists
 * in production yet, so almost every generated artifact classifies as `review_required` with an unknown
 * cost, and saying "0 provider calls" at that point would be a lie.
 */
const buildDeletionImpact = (snapshot: TermChangeSnapshot, termPlan: { scopes: TermChangeAffectedScope[] }) => {
  const candidates = nominateDeletionImpactCandidates(snapshot);
  // The canonical rows being removed are classified alongside everything else, so the reviewer sees the
  // row's own disposition in the same table as its consequences.
  for (const scope of termPlan.scopes) {
    candidates.push({
      kind: 'canonical_term_row',
      artifactId: scope.termId,
      scopeId: scope.scopeId,
    });
  }
  const deletedScopes = termPlan.scopes.filter((scope) => scope.action === 'delete');
  const deletedTermIds = deletedScopes.map((scope) => scope.termId);
  // The exact rows being removed, normalized to the shape the hash helpers take. `scope.type` is the
  // affected-scope spelling of what a term row calls `termType`.
  const deletedRows: DeletedTermRowRef[] = deletedScopes.map((scope) => ({
    termId: scope.termId,
    termType: scope.type,
    scopeId: scope.scopeId,
  }));
  const characterMapOf = (removed: readonly DeletedTermRowRef[]): Map<string, string> => {
    const map = new Map<string, string>();
    for (const row of survivingTermRows(snapshot, removed)) {
      if (row.termType === METADATA_TYPES.CHARACTER) map.set(row.koreanTerm, row.englishTerm);
    }
    return map;
  };
  /**
   * The term-map hash one scope has before, and has after, this delete. Exact for *any* scope id rather
   * than only the scopes the delete names: an artifact can belong to a session that inherits a
   * character-scope deletion, and returning "unknown" for it would understate a result that is arithmetic.
   *
   * The character id is handled separately because a session's map is the character's map plus its own,
   * so merging on the character id would add nothing and hashing it through that path would only obscure
   * that this is the plain character map.
   */
  const scopeHashes = (scopeId: string): { before: string; after: string } => ({
    before: computeTermMapHash(
      scopeId === snapshot.characterId ? characterMapOf([]) : mergeScopeTermMaps(snapshot, [], scopeId),
    ),
    after: computeTermMapHash(
      scopeId === snapshot.characterId
        ? characterMapOf(deletedRows)
        : mergeScopeTermMaps(snapshot, deletedRows, scopeId),
    ),
  });

  // Each cache line is compared against the hash of the scope that will actually consume it, resolved from
  // its own `sourceId`. A delete usually touches a character scope *and* every session inheriting it, and
  // those hash differently, so one shared value could only ever be right for one of them.
  //
  // Reuses the cache module's own `deriveSessionId` rather than repeating the `a_b_c_d` split rule: two
  // copies of that rule could drift, and a line resolved to the wrong session would be compared against the
  // wrong scope's hash, turning a real orphan into a false "still live". An undecodable `sourceId` yields
  // no session, and therefore no hash, rather than a guess.
  const hashFor = (sourceId: string): string | undefined => {
    const sessionId = deriveSessionId(sourceId);
    if (!sessionId) return undefined;
    return scopeHashes(sessionId).after;
  };
  const sourceIdOfCacheKey = new Map(
    (snapshot.enrichmentCacheEntries ?? []).map((entry) => [entry.cacheKey, entry.sourceId]),
  );
  for (const candidate of candidates) {
    if (candidate.kind !== 'enrichment_cache_entry') continue;
    const sourceId = sourceIdOfCacheKey.get(candidate.artifactId);
    if (sourceId === undefined) continue;
    const postDeletionTermMapHash = hashFor(sourceId);
    if (postDeletionTermMapHash !== undefined) candidate.postDeletionTermMapHash = postDeletionTermMapHash;
  }

  // Phase 5: resolve each recorded `termMapHash` against its own scope. Two separate facts come out of
  // the same arithmetic and both are needed:
  //
  // - `preDeletionHashes` lets the classifier *prove* derivation for an artifact that recorded no
  //   `appliedTermIds`: a recorded hash equal to its scope's current hash means it was generated from the
  //   very map this delete changes.
  // - `inputChanged` is the independent question of whether that map actually moves. A recorded hash that
  //   already equals the post-deletion hash means the artifact is correct as it stands, so `false` is a
  //   positive finding rather than an absence of evidence.
  //
  // A candidate with no scope, or no recorded hash, is left untouched here, which keeps it `unknown` rather
  // than turning missing provenance into a default.
  const preDeletionHashes = new Map<string, string>();
  const historicalPreDeletionHashes = new Map<string, string>();
  const historicalSessionHash = (scopeId: string, removed: readonly DeletedTermRowRef[]): string => {
    const surviving = survivingTermRows(snapshot, removed);
    const character = surviving.filter((row) => row.termType === METADATA_TYPES.CHARACTER);
    const session = surviving.filter((row) => row.termType === METADATA_TYPES.SESSION && row.scopeId === scopeId);
    return computeTermMapHash(new Map([...character, ...session].map((row) => [row.koreanTerm, row.englishTerm])));
  };
  for (const candidate of candidates) {
    if (candidate.scopeId === undefined || candidate.lineage?.termMapHash === undefined) continue;
    const { before, after } = scopeHashes(candidate.scopeId);
    if (candidate.scopeId !== snapshot.characterId && !preDeletionHashes.has(candidate.scopeId)) {
      const historicalBefore = historicalSessionHash(candidate.scopeId, []);
      // A legacy hash still proves derivation when the historical dictionary itself changes in this delete.
      if (historicalBefore !== historicalSessionHash(candidate.scopeId, deletedRows))
        historicalPreDeletionHashes.set(candidate.scopeId, historicalBefore);
    }
    preDeletionHashes.set(candidate.scopeId, before);
    candidate.inputChanged = candidate.lineage.termMapHash !== after;
  }

  // Phase 6. Every scope an index row belongs to, with its hash before and after this delete. Computed for
  // *all* such scopes rather than only the ones a recorded hash already named, because the legacy rows this
  // phase exists to reach are exactly the ones that recorded nothing.
  //
  // A scope is "changed" only when its two hashes differ. That comparison is the whole gate: it is
  // arithmetic over the snapshot's own term rows, it never consults an artifact's value, and a scope whose
  // map is untouched contributes nothing rather than being assumed to have moved.
  interface LegacyScopeTally {
    scope: TermDeletionLegacyScope;
    legacySources: Set<string>;
  }
  const legacyTallies = new Map<string, LegacyScopeTally>();
  for (const record of snapshot.indexRecords ?? []) {
    const scopeId = record.sessionId ?? record.characterId;
    // A row belonging to no scope at all cannot be attributed to a term map, so it is not tallied. It is
    // still classified above — it just cannot be reached by a scope-level rule.
    if (!scopeId) continue;
    const legacy = record.metadata?.termMapHash === undefined;
    let tally = legacyTallies.get(scopeId);
    if (!tally) {
      const { before, after } = scopeHashes(scopeId);
      tally = {
        scope: {
          scopeId,
          scopeType: scopeId === snapshot.characterId ? 'character' : 'session',
          preDeletionTermMapHash: before,
          postDeletionTermMapHash: after,
          legacyIndexRecordCount: 0,
          legacySourceCount: 0,
          deactivatedIndexRecordCount: 0,
        },
        legacySources: new Set(),
      };
      legacyTallies.set(scopeId, tally);
    }
    if (!legacy) continue;
    tally.scope.legacyIndexRecordCount += 1;
    tally.legacySources.add(`${record.sourceType}:${record.sourceId}`);
  }
  for (const tally of legacyTallies.values()) {
    tally.scope.legacySourceCount = tally.legacySources.size;
  }
  const changedTermMapScopes = new Set(
    [...legacyTallies.values()]
      .filter((tally) => tally.scope.preDeletionTermMapHash !== tally.scope.postDeletionTermMapHash)
      .map((tally) => tally.scope.scopeId),
  );

  const artifacts = classifyDeletionImpacts(candidates, {
    deletedTermIds,
    preDeletionTermMapHashes: preDeletionHashes,
    historicalPreDeletionTermMapHashes: historicalPreDeletionHashes,
    changedTermMapScopes,
  });
  const totals = summarizeDeletionImpact(artifacts);
  // Phase 5/6. The only writes this plan makes beyond the term-row delete, and each one is an id the
  // classification selected. An artifact the classification did not select is absent from this list by
  // construction, so it is never written.
  const deactivations = selectDeletionDeactivations(artifacts);
  // Phase 6: fold the deactivation count back into the per-scope tally, so the preview reports the exact
  // number of rows this plan actually takes out of retrieval in each scope — which is the number a reviewer
  // needs, as distinct from the number of rows that merely exist there.
  const deactivatedByScope = new Map<string, number>();
  for (const deactivation of deactivations) {
    if (!deactivation.scopeId) continue;
    deactivatedByScope.set(deactivation.scopeId, (deactivatedByScope.get(deactivation.scopeId) ?? 0) + 1);
  }
  const legacyScopes = [...legacyTallies.values()].map((tally) => ({
    ...tally.scope,
    deactivatedIndexRecordCount: deactivatedByScope.get(tally.scope.scopeId) ?? 0,
  }));
  // Present only when the delete actually reaches a legacy row. An absent section therefore means "no
  // legacy artifact was in reach", never "the legacy path did not run" — the distinction Phase 4 exists to
  // protect, applied to Phase 6's own section.
  const totalLegacyIndexRecords = legacyScopes.reduce((sum, scope) => sum + scope.legacyIndexRecordCount, 0);
  const legacyPropagation: TermDeletionLegacyPropagation | undefined =
    totalLegacyIndexRecords === 0
      ? undefined
      : {
          scopes: legacyScopes.filter((scope) => scope.legacyIndexRecordCount > 0),
          totalLegacyIndexRecords,
          totalDeactivatedIndexRecords: legacyScopes.reduce((sum, scope) => sum + scope.deactivatedIndexRecordCount, 0),
          totalRegenerationSources: new Set(
            deactivations.flatMap((deactivation) => {
              const record = (snapshot.indexRecords ?? []).find((row) => row.embeddingId === deactivation.artifactId);
              return record ? [`${record.sourceType}:${record.sourceId}`] : [];
            }),
          ).size,
          readArtifactText: false,
        };
  // `enrichment_cache_entry` is only ever loaded when a caller injects it, so its presence in the
  // snapshot is what marks the kind as looked-up rather than skipped.
  const loadedKinds = new Set(SNAPSHOT_NOMINATED_KINDS);
  if (snapshot.indexRecords !== undefined) loadedKinds.add('embedding_index_record');
  if (snapshot.enrichmentCacheEntries !== undefined) loadedKinds.add('enrichment_cache_entry');
  const inventory = buildDeletionInventory(artifacts, loadedKinds);
  const unknownCount = artifacts.filter((impact) => impact.provenance === 'unknown').length;
  return {
    artifacts,
    totals,
    inventory,
    deactivations,
    legacyPropagation,
    warning:
      `Impact classification (Phase 2). ${totals.byDisposition.preserve} preserved, ` +
      `${totals.byDisposition.invalidate} to invalidate, ` +
      `${totals.byDisposition.regenerate} to regenerate, ${totals.byDisposition.targeted_reembed} targeted re-embed, ` +
      `${totals.byDisposition.review_required} needing review. ` +
      `Provider calls: this delete makes none directly. ` +
      (totals.costIsFullyKnown
        ? `Known provider calls for the deferred work above: ${totals.knownPaidCallEstimate}.`
        : `Provider calls for the deferred work above are NOT fully known: ${totals.knownPaidCallEstimate} identified, but at least one artifact has an unknown cost.`) +
      ` ${unknownCount} artifact(s) have no recorded lineage naming the deleted term, so causation could not be established and they are marked review-required rather than being rewritten.`,
  } satisfies {
    artifacts: TermDeletionImpact[];
    totals: TermDeletionImpactTotals;
    inventory: TermDeletionInventory;
    deactivations: DeletionDeactivation[];
    legacyPropagation?: TermDeletionLegacyPropagation;
    warning: string;
  };
};

/**
 * Phase 6: the parent sources whose deactivated index rows will be rebuilt.
 *
 * Grouped by parent, because a chat turn with a dozen keyword rows must produce one queue entry rather
 * than a dozen — re-embedding it once per row would spend a provider call per token for the same result.
 * The content types are narrowed to exactly the ones that were deactivated, so a delete never re-embeds a
 * field it did not remove.
 *
 * The parent version is carried as a fence rather than the parent's content. The projection is computed at
 * run time from the parent's current field, so this says "rebuild the projection this parent had *when the
 * plan was made*" and a parent edited since is skipped instead of being projected from a stale expectation —
 * its own regeneration path will produce the correct projection anyway.
 *
 * The deactivated row ids are carried for the same reason. A rebuild that re-derives from `(sourceType,
 * sourceId, contentTypes)` cannot tell a row this plan superseded from one a concurrent writer projected
 * from the same field afterwards, and the second is a correct projection the reviewer never saw. Naming the
 * rows keeps the executor's deactivation set equal to the plan's.
 */
type TermChangeIndexRegenerateMutation = Extract<TermChangeMutation, { kind: 'embedding_index_regenerate' }>;

const planLegacyIndexRegeneration = (
  snapshot: TermChangeSnapshot,
  deactivations: readonly TermChangeMutation[],
): TermChangeIndexRegenerateMutation[] => {
  const indexRecordById = new Map((snapshot.indexRecords ?? []).map((record) => [record.embeddingId, record]));
  const turnById = new Map(snapshot.chatTurns.map((turn) => [turn.chatTurnId, turn]));
  const recapById = new Map(snapshot.recaps.map((recap) => [recap.recapId, recap]));

  // `sourceType:sourceId` -> the deactivated rows for it. Insertion order follows the sorted deactivation
  // list, and the ids are sorted at the end, so the emitted mutation is deterministic.
  const bySource = new Map<
    string,
    { record: TermChangeIndexRecordRow; contentTypes: Set<string>; staleEmbeddingIds: Set<string> }
  >();
  for (const mutation of deactivations) {
    if (mutation.kind !== 'embedding_index_deactivate') continue;
    const record = indexRecordById.get(mutation.embeddingId);
    if (!record) continue;
    const key = `${record.sourceType}:${record.sourceId}`;
    const existing = bySource.get(key);
    if (existing) {
      existing.contentTypes.add(record.contentType);
      existing.staleEmbeddingIds.add(mutation.embeddingId);
    } else {
      bySource.set(key, {
        record,
        contentTypes: new Set([record.contentType]),
        staleEmbeddingIds: new Set([mutation.embeddingId]),
      });
    }
  }

  const mutations: TermChangeIndexRegenerateMutation[] = [];
  for (const key of [...bySource.keys()].sort()) {
    const entry = bySource.get(key)!;
    const { record, contentTypes, staleEmbeddingIds } = entry;
    // Only chat turns and recaps are rebuilt. An index row belonging to a lore or history source is left
    // inactive rather than reconstructed from a field this path does not own — a stale row costs some
    // recall, a wrongly rebuilt one costs correctness, and the second is not recoverable by flipping a flag.
    if (record.sourceType === 'chat') {
      const turn = turnById.get(record.sourceId);
      // The parent must be in the snapshot. It is loaded by a *text* prefilter, so a turn whose document
      // never contained the spelling may be absent even though its index rows exist. Skipping leaves those
      // rows inactive, which is the safe direction, and the count is reported rather than hidden.
      if (!turn || !record.sessionId || !record.characterId || !record.userId) continue;
      mutations.push({
        kind: 'embedding_index_regenerate',
        group: 'embedding_index_regenerate',
        sourceType: 'chat',
        sourceId: record.sourceId,
        sessionId: record.sessionId,
        characterId: record.characterId,
        userId: record.userId,
        contentTypes: [...contentTypes],
        staleEmbeddingIds: [...staleEmbeddingIds].sort(),
        expectedSourceUpdatedAt: turn.updatedAt,
      });
      continue;
    }
    if (record.sourceType === 'recap') {
      const recap = recapById.get(record.sourceId);
      if (!recap || !record.sessionId || !record.characterId || !record.userId) continue;
      // An imported Rofan episode summary is the single source of truth for episode text. Its flags are never
      // rebuilt here, mirroring the rule that its document embedding is never rebuilt either.
      if (recap.recapType === METADATA_TYPES.SUMMARY) continue;
      mutations.push({
        kind: 'embedding_index_regenerate',
        group: 'embedding_index_regenerate',
        sourceType: 'recap',
        sourceId: record.sourceId,
        sessionId: record.sessionId,
        characterId: record.characterId,
        userId: record.userId,
        contentTypes: [...contentTypes],
        staleEmbeddingIds: [...staleEmbeddingIds].sort(),
        expectedSourceUpdatedAt: recap.updatedAt,
      });
    }
  }
  return mutations;
};

/**
 * States what Phase 6 reaches, in the reviewer's terms: which scopes, how many legacy rows, how many are
 * taken out of retrieval now, and how many parents are queued to replace them.
 *
 * The recorded hashes are named explicitly because they are the durable part of this phase. Without them a
 * future delete is back to guessing; with them, the next delete of a term in the same scope has a recorded
 * value to compare against and the legacy path is no longer needed.
 *
 * Stated unconditionally when a legacy row exists, including when the plan deactivated none of them, because
 * "reached but changed nothing" and "not reached" are different facts.
 */
const legacyPropagationWarning = (propagation: TermDeletionLegacyPropagation | undefined): string => {
  if (!propagation) {
    return (
      "Legacy scope propagation (Phase 6): no derived index row in this character's scopes lacks recorded " +
      'lineage, so there is nothing for the scope-level path to reach.'
    );
  }
  const scopeLines = propagation.scopes
    .map(
      (scope) =>
        `${scope.scopeType} ${scope.scopeId}: ${scope.legacyIndexRecordCount} legacy row(s) across ` +
        `${scope.legacySourceCount} source(s), ${scope.deactivatedIndexRecordCount} deactivated now, ` +
        `term-map hash ${scope.preDeletionTermMapHash} -> ${scope.postDeletionTermMapHash}`,
    )
    .join('. ');
  return (
    `Legacy scope propagation (Phase 6). ${propagation.totalLegacyIndexRecords} derived index row(s) record no ` +
    `per-term lineage, so they are reached by scope and generator rather than by recorded provenance: their ` +
    `generator consumes the scope's canonical term map and this deletion provably changes that map. ` +
    `${propagation.totalDeactivatedIndexRecords} row(s) are deactivated in the same transaction as the row ` +
    `deletion, and ${propagation.totalRegenerationSources} parent source(s) are queued to be re-projected from ` +
    `their own stored field and re-embedded, which is authorized by this single confirmation with no second ` +
    `cost approval. No artifact text is read to make any of these decisions, and raw conversation, imported ` +
    `Rofan summaries and every document embedding are untouched. Scope detail: ${scopeLines}. The recorded ` +
    `term-map hashes make a future deletion in these scopes precise rather than scope-inferred.`
  );
};

/**
 * States what an applied delete will actually do about artifacts, so a reviewer never has to infer it from
 * a disposition table.
 *
 * Three outcomes are named separately because they are genuinely different: something is *deactivated*
 * (a reversible write that happens now), something else is *deferred* (proved stale, deliberately not
 * rebuilt, and needing a separately approved paid re-embed), and everything unproven is left alone. A
 * delete that silently rebuilt its artifacts, or silently did nothing, would be indistinguishable from the
 * other.
 */
const deletionExecutionWarning = (
  deactivations: readonly DeletionDeactivation[],
  totals: TermDeletionImpactTotals,
  regenerationSources: number,
  paidEmbeddingCallsFullyKnown: boolean,
): string => {
  const actionable =
    totals.byDisposition.regenerate + totals.byDisposition.targeted_reembed + totals.byDisposition.invalidate;
  // The deactivated rows are themselves `regenerate`, so they are subtracted rather than double-counted as
  // work that is being left behind.
  const deferred = Math.max(0, actionable - deactivations.length);
  return (
    `Execution (Phase 5/6). ${deactivations.length} derived index row(s) whose generator input this deletion ` +
    `provably changes ` +
    (deactivations.length === 0
      ? `qualify for deactivation, so the only write this delete makes is the canonical row removal itself. `
      : `are deactivated in the same transaction as the row deletion: retrieval stops using them immediately, ` +
        `the change is reversible, and no provider is called during the transaction. `) +
    (regenerationSources > 0
      ? `${regenerationSources} parent source(s) are then queued to be re-projected from their own stored field ` +
        `under the post-deletion term map and re-embedded through the existing provider abstraction. That rebuild ` +
        `derives its replacement from the authoritative source, so no token is ever read, matched or rewritten. `
      : `No parent source needs rebuilding. `) +
    (deferred > 0
      ? `${deferred} other proved-stale artifact(s) are NOT rebuilt here, because regenerating a generated ` +
        `document is a model call this operation does not make. They are left deferred rather than silently ` +
        `rewritten. `
      : `Nothing else is regenerated or re-embedded by this plan. `) +
    `Authoritative source text, generated documents, and every artifact whose generator input this deletion ` +
    `does not provably change are untouched. Provider calls made inside the delete transaction: 0. ` +
    queuedRebuildCostSentence(regenerationSources, paidEmbeddingCallsFullyKnown)
  );
};

/**
 * What this delete is expected to spend once the rebuilds run.
 *
 * Stated here, in the delete's own execution sentence, because the alternative was a Term Manager that
 * said "No paid re-embedding was needed" immediately after authorizing several embedding calls. The count
 * is per parent rather than per row — the rebuild batches every row it re-projects for one parent into a
 * single provider request — and it is an expectation rather than a ceiling, so the retry behaviour is
 * named instead of implied. `paidEmbeddingCallsFullyKnown` false means the snapshot never loaded the
 * artifact kind that reveals rebuild targets at all, and an un-queried kind is unknown rather than zero.
 */
const queuedRebuildCostSentence = (regenerationSources: number, paidEmbeddingCallsFullyKnown: boolean): string => {
  // The caveat is stated in both branches, not only the positive one: "0 paid calls" is exactly the claim a
  // never-loaded index-row count cannot support, so it needs the caveat most of all.
  const caveat = paidEmbeddingCallsFullyKnown
    ? ''
    : ` The index-row count was never loaded for this plan, so treat this as a floor rather than a total.`;
  if (regenerationSources === 0) {
    return `This delete therefore expects 0 paid embedding call(s).${caveat}`;
  }
  return (
    `Expected paid embedding calls once those rebuilds run: ${regenerationSources}, one batched provider ` +
    `request per parent source, made after the commit rather than inside it. Your confirmation of this ` +
    `delete authorizes exactly those calls; there is no second cost approval and no call ceiling to ` +
    `raise. It is an expectation and not a guarantee in either direction: a parent that moved or no longer ` +
    `projects these fields costs nothing, and a rebuild that fails is retried by the durable queue, so each ` +
    `attempt costs one more.${caveat}`
  );
};

/**
 * Readable labels for the artifact kinds, so a warning line and the Term Manager say "derived index rows"
 * rather than leaking an enum member at a reviewer.
 */
const ARTIFACT_KIND_LABELS: Record<TermDeletionImpactArtifactKind, string> = {
  canonical_term_row: 'canonical term rows',
  chat_turn_authoritative_text: 'raw conversation text',
  chat_turn_derived: 'generated turn fields',
  recap_authoritative_summary: 'imported episode summaries',
  recap_flags: 'recap flags',
  recap_content: 'recap narratives',
  lore_authored: 'authored lore',
  historical_audit: 'historical audit records',
  embedding_metadata: 'embedding metadata',
  embedding_vector: 'embedding vectors',
  embedding_index_record: 'derived index rows',
  enrichment_cache_entry: 'enrichment cache lines',
  pending_job: 'queued jobs',
};

/**
 * States which artifact kinds the delete preview actually looked at, and which it did not.
 *
 * This exists because a kind nothing counts is a kind nothing sees. Index records kept scoring keyword hits
 * for a deleted term's parent turn, and enrichment cache lines kept forcing paid regeneration, long after a
 * delete — not because the delete was wrong but because no preview ever said those rows were there. A kind
 * reported as `loaded: false` is a standing reminder that its count is unknown, not zero.
 */
const deletionInventoryWarning = (inventory: TermDeletionInventory): string => {
  const found = inventory.entries.filter((entry) => entry.enumerated > 0);
  const notLoaded = inventory.entries.filter((entry) => !entry.loaded);
  const summary = found.map((entry) => `${entry.enumerated} ${ARTIFACT_KIND_LABELS[entry.kind]}`).join(', ');
  return (
    `Artifact inventory (Phase 4, read-only - nothing is cleaned up or regenerated by this plan). ` +
    `${inventory.totalEnumerated} artifact(s) enumerated across ${found.length} kind(s)${summary ? `: ${summary}` : ''}. ` +
    (notLoaded.length === 0
      ? 'Every artifact kind was loaded.'
      : `NOT loaded, so these counts are unknown rather than zero: ${notLoaded.map((entry) => ARTIFACT_KIND_LABELS[entry.kind]).join(', ')}. ` +
        `The enrichment cache is a local append-only JSONL file rather than a database table, so it is only inventoried when a caller injects it explicitly.`)
  );
};

const assemblePreview = (
  request: TermChangeRequest,
  toEnglishTerm: string | undefined,
  scopes: TermChangeAffectedScope[],
  replacements: TermChangeReplacement[],
  mutations: TermChangeMutation[],
  groups: Map<TermChangeGroup, TermChangeGroupPreview>,
  blocked: string[],
  warnings: string[],
  /** `delete` only. Optional so every other operation's preview is byte-identical to before. */
  deletionImpact?: TermChangePreview['deletionImpact'],
  /**
   * Whether every artifact kind that can cost a provider call was actually loaded, so
   * `expectedPaidEmbeddingCalls` can be stated as a total rather than as a floor.
   *
   * Defaults to `true` because a non-delete plan's paid calls come from `snapshot.embeddings`, which is a
   * required field rather than an optional one, so its count is always complete. A `delete` passes
   * `snapshot.indexRecords !== undefined`, because a delete's rebuild targets come from a kind the
   * snapshot is allowed not to have queried at all — and an un-queried kind is unknown, never zero.
   */
  paidEmbeddingCallsFullyKnown = true,
): TermChangePreview => {
  const ordered = [...groups.values()].sort(
    (left, right) => TERM_GROUP_ORDER.indexOf(left.group) - TERM_GROUP_ORDER.indexOf(right.group),
  );
  const metadataOnly = groupMutations(mutations, 'embedding_metadata_update').length;
  const contentChanged = groupMutations(mutations, 'embedding_reembed').length;
  const created = groupMutations(mutations, 'term_row_create').length;
  // One queued rebuild job per parent source, and one batched provider request per job. Counting these is
  // what makes a delete's cost visible at all: a delete emits no `embedding_reembed` mutation by design, so
  // `contentChanged` alone reported 0 paid calls for a delete that was about to spend them.
  const indexRebuilds = groupMutations(mutations, 'embedding_index_regenerate').length;
  const planId = hashPlan({
    planVersion: TERM_CHANGE_PLAN_VERSION,
    operation: request.operation,
    characterId: request.characterId,
    koreanTerm: request.koreanTerm,
    duplicateKoreanTerm: request.duplicateKoreanTerm ?? null,
    // Keep the established hash shape for delete plans; null here is an internal digest sentinel,
    // not an app or API absence value.
    toEnglishTerm: toEnglishTerm ?? null,
    options: {
      includeSessionScopes: request.includeSessionScopes,
      includeLore: request.includeLore,
      includeAuthoritativeSourceText: request.includeAuthoritativeSourceText,
      allowPaidReembed: request.allowPaidReembed,
      maxPaidEmbeddingCalls: request.maxPaidEmbeddingCalls,
      maxFieldUpdates: request.maxFieldUpdates,
      // This flag changes whether the delete is permitted at all, so it has to be inside the digest:
      // without it, a plan previewed as a blocked proper-noun delete could be applied by adding the
      // flag afterwards, and the fence would accept a plan the reviewer never saw.
      confirmNotAProperNoun: request.confirmNotAProperNoun,
    },
    mutations: planIdentity(mutations),
  });
  return {
    planVersion: TERM_CHANGE_PLAN_VERSION,
    planId,
    createdAt: new Date().toISOString(),
    characterId: request.characterId,
    operation: request.operation,
    koreanTerm: request.koreanTerm,
    duplicateKoreanTerm: request.duplicateKoreanTerm,
    confirmNotAProperNoun: request.confirmNotAProperNoun,
    fromEnglishTerms: Array.from(
      new Set(scopes.map((scope) => scope.currentEnglishTerm).filter((value): value is string => Boolean(value))),
    ).sort(),
    ...(toEnglishTerm !== undefined ? { toEnglishTerm } : {}),
    affectedScopes: scopes,
    replacements,
    groups: ordered,
    totals: {
      termRows:
        groupMutations(mutations, 'term_row_update').length +
        groupMutations(mutations, 'term_row_create').length +
        groupMutations(mutations, 'term_row_delete').length,
      termRowsCreated: created,
      termRowsDeleted: groupMutations(mutations, 'term_row_delete').length,
      fieldUpdates: mutations.filter(
        (mutation) =>
          mutation.kind === 'chat_turn_update' ||
          mutation.kind === 'recap_update' ||
          mutation.kind === 'lore_update' ||
          mutation.kind === 'history_update',
      ).length,
      metadataOnlyEmbeddingRows: metadataOnly,
      contentChangedEmbeddingRows: contentChanged,
      expectedPaidEmbeddingCalls: contentChanged + indexRebuilds,
      expectedIndexRebuildEmbeddingCalls: indexRebuilds,
      paidEmbeddingCallsFullyKnown,
    },
    blocked,
    warnings,
    ...(deletionImpact ? { deletionImpact } : {}),
  };
};

const TERM_GROUP_ORDER: TermChangeGroup[] = [
  'term_rows',
  'chat_turn_derived',
  'chat_turn_authoritative_text',
  'recap_flags',
  'recap_content',
  'recap_authoritative_summary',
  'embedding_metadata',
  'embedding_content',
  'embedding_index_deactivate',
  'embedding_index_regenerate',
  'lore_derived',
  'pending_jobs',
];

export const confirmTermChangePlan = (preview: TermChangePreview, request: ApplyTermChangeRequest): string[] => {
  const problems: string[] = [];
  if (request.characterId !== preview.characterId) problems.push('characterId does not match the reviewed plan.');
  if (request.koreanTerm !== preview.koreanTerm) problems.push('koreanTerm does not match the reviewed plan.');
  if (preview.operation === 'delete') {
    // A delete chooses no replacement spelling, so there is nothing for the reviewer to echo. This
    // used to compare the echoed value against itself, which could never fail and therefore proved
    // nothing; the fence that actually protects a delete is `planId`, which already covers the
    // operation, the `confirmNotAProperNoun` flag, every option and the exact mutations.
    if (request.canonicalEnglishTerm !== undefined) {
      problems.push('canonicalEnglishTerm must be absent for a delete; a delete chooses no replacement spelling.');
    }
  } else if (request.canonicalEnglishTerm !== preview.toEnglishTerm) {
    problems.push('canonicalEnglishTerm does not match the reviewed plan.');
  }
  if (request.operation !== preview.operation) problems.push('operation does not match the reviewed plan.');
  if (request.confirmNotAProperNoun !== preview.confirmNotAProperNoun) {
    problems.push('confirmNotAProperNoun does not match the reviewed plan.');
  }
  if (request.planId !== preview.planId) {
    problems.push('planId does not match the reviewed plan. Re-run the preview and review the new plan.');
  }
  if (preview.blocked.length > 0) problems.push(...preview.blocked);
  return problems;
};
