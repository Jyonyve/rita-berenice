import { LANG_KEYS, type LangCode, type LangKey } from '@rita-berenice/shared/config';
import type {
  ApplyTermChangeRequest,
  TermChangeOperation,
  TermChangePreview,
  TermChangeRequest,
} from '@rita-berenice/shared/domain';

import { formatLang } from '../../util/translateUtils.js';

/**
 * Presentation logic for the canonical term manager.
 *
 * Kept free of React and MUI so the rules that decide what a reviewer is shown, and whether Apply is
 * offered at all, can be tested directly. The server is the authority on what a plan contains; this
 * module's only job is to make sure the screen cannot offer to apply something the reviewer did not
 * actually see.
 *
 * The screen manages all four operations, not just spelling fixes. A character whose generated data
 * mentions a proper noun it has no canonical term row for cannot be corrected at all through a
 * correct-only form, which is the common case when a name first appears in an imported transcript:
 * the audit reports the variant, and the reviewer has no way to register the correct spelling.
 */

export interface TermChangeFormValues {
  operation: TermChangeOperation;
  koreanTerm: string;
  canonicalEnglishTerm: string;
  /** The losing row for `merge` only. */
  duplicateKoreanTerm: string;
  includeLore: boolean;
  includeAuthoritativeSourceText: boolean;
  allowPaidReembed: boolean;
  maxPaidEmbeddingCalls: number;
  maxFieldUpdates: number;
  /**
   * `delete` only: the reviewer states this term is an ordinary noun that was never a proper name.
   * It is deliberately absent from `pickTerms`, because it is a judgement about the term rather than
   * a value typed into the form, and it must not survive an operation switch by accident.
   */
  confirmNotAProperNoun: boolean;
}

export const emptyTermChangeForm = (operation: TermChangeOperation = 'correct'): TermChangeFormValues => ({
  operation,
  koreanTerm: '',
  canonicalEnglishTerm: '',
  duplicateKoreanTerm: '',
  includeLore: false,
  includeAuthoritativeSourceText: false,
  allowPaidReembed: false,
  maxPaidEmbeddingCalls: 0,
  maxFieldUpdates: 500,
  confirmNotAProperNoun: false,
});

/** `delete` removes the row and has no replacement spelling, so it asks for no English value. */
const needsEnglishSpelling = (operation: TermChangeOperation): boolean => operation !== 'delete';

export interface TermChangeFormProblem {
  field: keyof TermChangeFormValues;
  message: string;
}

/**
 * Everything wrong with the form, in the order a reviewer should fix it.
 *
 * The screen shows these inline and keeps Preview disabled, rather than letting the server reject
 * them after a round trip. The server still validates independently: this is a usability affordance,
 * not the fence.
 */
export const termChangeFormProblems = (characterId: string, values: TermChangeFormValues): TermChangeFormProblem[] => {
  const problems: TermChangeFormProblem[] = [];
  if (characterId.trim().length === 0) {
    problems.push({ field: 'operation', message: 'No character is selected.' });
  }
  if (values.koreanTerm.trim().length === 0) {
    problems.push({ field: 'koreanTerm', message: 'Enter the Korean term this canonical row belongs to.' });
  }
  if (!needsEnglishSpelling(values.operation)) return problems;
  const english = values.canonicalEnglishTerm.trim();
  if (english.length === 0) {
    problems.push({ field: 'canonicalEnglishTerm', message: 'Enter the canonical English spelling.' });
    return problems;
  }
  if (english.toLowerCase() === values.koreanTerm.trim().toLowerCase()) {
    problems.push({
      field: 'canonicalEnglishTerm',
      message: 'The canonical English spelling must differ from the Korean term.',
    });
  }
  if (values.operation === 'merge' && values.duplicateKoreanTerm.trim() === values.koreanTerm.trim()) {
    problems.push({
      field: 'duplicateKoreanTerm',
      message: 'The duplicate Korean term must differ from the Korean term.',
    });
  }
  return problems;
};

/** True when the form has enough input to ask the server for a plan. */
export const canPreview = (characterId: string, values: TermChangeFormValues): boolean =>
  termChangeFormProblems(characterId, values).length === 0;

export const buildTermChangeRequest = (characterId: string, values: TermChangeFormValues): TermChangeRequest => {
  const request: TermChangeRequest = {
    operation: values.operation,
    characterId: characterId.trim(),
    koreanTerm: values.koreanTerm.trim(),
    includeLore: values.includeLore,
    includeAuthoritativeSourceText: values.includeAuthoritativeSourceText,
    allowPaidReembed: values.allowPaidReembed,
    maxPaidEmbeddingCalls: Math.max(0, Math.trunc(values.maxPaidEmbeddingCalls)),
    maxFieldUpdates: Math.max(0, Math.trunc(values.maxFieldUpdates)),
    // Session scopes are the propagation unit, so a partial character correction is not offered.
    includeSessionScopes: true,
    // Always present so the built request matches the schema's resolved shape. The server refuses it
    // on any operation other than a delete, so the value sent below decides the real behaviour.
    confirmNotAProperNoun: false,
  };
  if (needsEnglishSpelling(values.operation)) {
    request.canonicalEnglishTerm = values.canonicalEnglishTerm.trim();
  }
  if (values.operation === 'merge') {
    request.duplicateKoreanTerm = values.duplicateKoreanTerm.trim();
  }
  // Only ever sent on a delete. The server rejects it on any other operation, and sending it blindly
  // would make a correct operation fail validation for a field that has no meaning there.
  if (values.operation === 'delete' && values.confirmNotAProperNoun) {
    request.confirmNotAProperNoun = true;
  }
  return request;
};

/**
 * True when the plan on screen was produced by the request currently in the form.
 *
 * A reviewer who edits the form after previewing must see that the plan no longer describes what
 * they are about to apply. Comparing the request rather than trusting local state means changing a
 * field cannot silently leave a matching-looking plan behind.
 */
export const matchesRequest = (
  preview: TermChangePreview | undefined,
  request: TermChangeRequest | undefined,
): boolean => {
  if (!preview || !request) return false;
  return (
    preview.characterId === request.characterId &&
    preview.koreanTerm === request.koreanTerm &&
    preview.operation === request.operation &&
    (preview.toEnglishTerm ?? '') === (request.canonicalEnglishTerm ?? '') &&
    // The delete confirmation changes what the plan is allowed to do, so a plan previewed without it
    // must not be treated as matching a form that now has it.
    (preview.confirmNotAProperNoun ?? false) === (request.confirmNotAProperNoun ?? false) &&
    preview.planVersion === 1
  );
};

export interface TermPreviewRow {
  group: string;
  title: string;
  description: string;
  applicable: boolean;
  skipReason?: string;
  updateCount: number;
  requiresPaidReembed: boolean;
  destructive: boolean;
  samples: Array<{ targetId: string; field: string; before: string; after: string }>;
}

export interface TermPreviewSummary {
  headline: string;
  /** Groups the plan will change, in the order the server reported them. */
  changing: TermPreviewRow[];
  /** Groups that were found but deliberately not written, with the reason. */
  reportedOnly: TermPreviewRow[];
  /** Groups the plan looked at and found nothing in. */
  untouched: TermPreviewRow[];
  blocking: string[];
  warnings: string[];
  paidCallNotice?: string;
  totalUpdates: number;
  /** Phase 4. Absent for any preview without a deletion inventory, i.e. every non-delete operation. */
  deletionInventory?: TermDeletionInventorySummary;
  /** Phase 6. Absent when no legacy artifact was in reach, i.e. every non-delete operation. */
  legacyPropagation?: TermDeletionLegacyScopeSummary;
}

/**
 * Phase 4's read-only artifact inventory, shaped for a reviewer rather than for a database.
 *
 * `notInventoried` is the half that matters. An artifact kind nothing counts is a kind nothing sees, so the
 * kinds the server never queried are listed separately from the kinds it queried and found empty — those
 * two are different facts, and showing only the second would claim a clean bill of health for something
 * nobody looked at.
 */
export interface TermDeletionInventorySummary {
  totalEnumerated: number;
  /** Kinds with at least one enumerated artifact, in server order. */
  found: Array<{ kind: string; enumerated: number; label: string }>;
  /** Kinds the server never loaded. Their counts are unknown, not zero. */
  notInventoried: Array<{ kind: string; label: string }>;
}

/** A short readable label for an artifact kind, without leaking the enum's snake_case. */
const ARTIFACT_KIND_LABELS: Record<string, string> = {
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

const artifactKindLabel = (kind: string): string => ARTIFACT_KIND_LABELS[kind] ?? kind.replace(/_/g, ' ');

const deletionInventoryOf = (preview: TermChangePreview): TermDeletionInventorySummary | undefined => {
  const inventory = preview.deletionImpact?.inventory;
  // Absent inventory means this preview did not run Phase 4. Non-delete operations have no inventory by
  // design, so returning undefined keeps the screen from implying a delete-time audit happened for a correction.
  if (!inventory) return undefined;
  return {
    totalEnumerated: inventory.totalEnumerated,
    found: inventory.entries
      .filter((entry) => entry.enumerated > 0)
      .map((entry) => ({ kind: entry.kind, enumerated: entry.enumerated, label: artifactKindLabel(entry.kind) })),
    notInventoried: inventory.entries
      .filter((entry) => !entry.loaded)
      .map((entry) => ({ kind: entry.kind, label: artifactKindLabel(entry.kind) })),
  };
};

/**
 * Phase 6: what a delete will do to derived artifacts that record no per-term lineage.
 *
 * Shown per scope, and the per-scope line is the point. "We reached rows we could not prove anything
 * about" is only reviewable if the reviewer can see *which scope* and *how many*, and the recorded hashes
 * are what make the next delete in that scope precise rather than scope-inferred.
 *
 * Absent means "no legacy artifact was in reach", never "the legacy path did not run" — the same
 * distinction Phase 4's inventory exists to protect.
 */
export interface TermDeletionLegacyScopeSummary {
  totalLegacyIndexRecords: number;
  totalDeactivatedIndexRecords: number;
  totalRegenerationSources: number;
  scopes: Array<{
    scopeId: string;
    scopeType: string;
    legacyIndexRecordCount: number;
    legacySourceCount: number;
    deactivatedIndexRecordCount: number;
    preDeletionTermMapHash: string;
    postDeletionTermMapHash: string;
  }>;
}

const legacyPropagationOf = (preview: TermChangePreview): TermDeletionLegacyScopeSummary | undefined =>
  preview.deletionImpact?.legacyPropagation ?? undefined;

const rowOf = (group: TermChangePreview['groups'][number]): TermPreviewRow => ({
  group: group.group,
  title: group.title,
  description: group.description,
  applicable: group.applicable,
  skipReason: group.skipReason,
  updateCount: group.updateCount,
  requiresPaidReembed: group.requiresPaidReembed,
  destructive: group.destructive,
  samples: group.samples.map((sample) => ({
    targetId: sample.targetId,
    field: sample.field,
    before: sample.before,
    after: sample.after,
  })),
});

export const summarizePreview = (preview: TermChangePreview, lang?: LangCode): TermPreviewSummary => {
  const changing = preview.groups.filter((group) => group.updateCount > 0 && group.applicable).map(rowOf);
  const reportedOnly = preview.groups.filter((group) => group.updateCount > 0 && !group.applicable).map(rowOf);
  const untouched = preview.groups.filter((group) => group.updateCount === 0).map(rowOf);
  const created = preview.totals.termRowsCreated;
  return {
    headline: headlineFor(preview, created),
    changing,
    reportedOnly,
    untouched,
    blocking: preview.blocked,
    warnings: preview.warnings,
    paidCallNotice: paidCallNoticeFor(preview, lang),
    totalUpdates: preview.totals.termRows + preview.totals.fieldUpdates + preview.totals.metadataOnlyEmbeddingRows,
    deletionInventory: deletionInventoryOf(preview),
    legacyPropagation: legacyPropagationOf(preview),
  };
};

/**
 * Which fence is holding Apply back, decided before any words are chosen.
 *
 * A `reason` string cannot be translated or re-graded without either re-deriving the fence from plan prose
 * or pattern-matching the previous language's sentences. Both are how a screen silently stops working when
 * its wording changes. Naming the fence means the sentence is a pure rendering of a fact this module
 * already proved, and the server's own blocker is still shown verbatim beside it rather than replaced.
 */
export type ApplyFence = 'no_preview' | 'request_changed' | 'blocked' | 'nothing_to_change' | 'unreviewed';

const APPLY_FENCE_KEYS: Record<ApplyFence, LangKey> = {
  no_preview: LANG_KEYS.TERM_PLAN_REASON_NO_PREVIEW,
  request_changed: LANG_KEYS.TERM_PLAN_REASON_REQUEST_CHANGED,
  blocked: LANG_KEYS.TERM_PLAN_REASON_BLOCKED,
  nothing_to_change: LANG_KEYS.TERM_PLAN_REASON_NOTHING_TO_CHANGE,
  unreviewed: LANG_KEYS.TERM_PLAN_REASON_UNREVIEWED,
};

/**
 * What this plan is expected to spend on embedding provider calls, stated in the reviewer's terms.
 *
 * Three cases, kept apart on purpose, and all three are decided here rather than by the wording:
 *
 * - **A delete's rebuild jobs count.** They cost one batched request per parent, and a delete emits no
 *   `embedding_reembed` mutation at all, so a screen that only looked at regenerated rows told a reviewer
 *   that a plan spending several embedding calls needed none.
 * - **An unknown total is never printed as zero.** `paidEmbeddingCallsFullyKnown: false` means the plan
 *   never loaded the artifact kind that reveals paid work, so the count is a floor.
 * - **Zero is stated only when zero is what the plan does.** Silence is the right answer for a
 *   metadata-only correction, and wrong for anything else.
 *
 * The counts are decided once here and only the *wording* is localized, so a translated screen cannot
 * disagree with the English one about what a plan costs.
 */
const paidCallNoticeFor = (preview: TermChangePreview, lang?: LangCode): string | undefined => {
  const { expectedPaidEmbeddingCalls, expectedIndexRebuildEmbeddingCalls, paidEmbeddingCallsFullyKnown } =
    preview.totals;
  const floor = paidEmbeddingCallsFullyKnown
    ? ''
    : formatLang(LANG_KEYS.TERM_PLAN_PAID_CALL_FLOOR_CAVEAT, undefined, lang);
  if (expectedPaidEmbeddingCalls === 0) {
    return paidEmbeddingCallsFullyKnown
      ? undefined
      : `${formatLang(LANG_KEYS.TERM_PLAN_PAID_CALL_NONE_INCOMPLETE, undefined, lang)}${floor}`;
  }
  const parts: string[] = [];
  const regenerated = expectedPaidEmbeddingCalls - expectedIndexRebuildEmbeddingCalls;
  if (regenerated > 0) {
    parts.push(
      formatLang(
        regenerated === 1
          ? LANG_KEYS.TERM_PLAN_PAID_CALL_REGENERATION
          : LANG_KEYS.TERM_PLAN_PAID_CALL_REGENERATION_PLURAL,
        { count: regenerated },
        lang,
      ),
    );
  }
  if (expectedIndexRebuildEmbeddingCalls > 0) {
    parts.push(
      formatLang(
        expectedIndexRebuildEmbeddingCalls === 1
          ? LANG_KEYS.TERM_PLAN_PAID_CALL_INDEX_REBUILD
          : LANG_KEYS.TERM_PLAN_PAID_CALL_INDEX_REBUILD_PLURAL,
        { count: expectedIndexRebuildEmbeddingCalls },
        lang,
      ),
    );
  }
  return `${parts.join(formatLang(LANG_KEYS.TERM_PLAN_LIST_JOIN, undefined, lang))}${formatLang(LANG_KEYS.TERM_PLAN_PAID_CALL_AUTHORIZES, undefined, lang)}${floor}`;
};

const headlineFor = (preview: TermChangePreview, created: number): string => {
  switch (preview.operation) {
    case 'delete':
      return `Remove the term for ${preview.koreanTerm}.`;
    case 'merge':
      return `Merge ${preview.duplicateKoreanTerm} into ${preview.koreanTerm} as "${preview.toEnglishTerm}".`;
    case 'create':
      return created > 0
        ? `Register ${preview.koreanTerm} as "${preview.toEnglishTerm}". This creates a canonical term row that does not exist yet.`
        : `${preview.koreanTerm} already has a canonical row; this sets it to "${preview.toEnglishTerm}".`;
    case 'correct':
    default:
      return `Set ${preview.koreanTerm} to the canonical spelling "${preview.toEnglishTerm}".`;
  }
};

export interface ApplyAvailability {
  canApply: boolean;
  /** Why Apply is unavailable, in words a reviewer can act on. */
  reason?: string;
  /**
   * Which fence held, so a caller can render its own language without re-deriving the decision.
   *
   * Present alongside `reason` rather than instead of it: `reason` stays a ready-to-print sentence, and a
   * caller translating this screen reads `fence` rather than trying to recognize one language's sentences
   * out of five.
   */
  fence?: ApplyFence;
}

/**
 * The first fence that holds, or undefined when the plan may be applied.
 *
 * Split out from {@link applyAvailability} so the decision exists exactly once. A screen that localizes the
 * reason cannot accidentally disagree about *whether* Apply is allowed, because it never re-derives that —
 * only the sentence is localized.
 */
export const availabilityFence = (
  preview: TermChangePreview | undefined,
  request: TermChangeRequest | undefined,
  reviewed: boolean,
): ApplyFence | undefined => {
  if (!preview || !request) return 'no_preview';
  if (!matchesRequest(preview, request)) return 'request_changed';
  if (preview.blocked.length > 0) return 'blocked';
  if (summarizePreview(preview).totalUpdates === 0) return 'nothing_to_change';
  if (!reviewed) return 'unreviewed';
  return undefined;
};

/**
 * Decides whether Apply may be offered.
 *
 * Three independent reasons block it, and all three are shown rather than silently disabling a button: the
 * form may not match the plan on screen, the plan may be blocked, and the reviewer has to confirm they
 * read it.
 *
 * The fences are evaluated in the same order in every language, because the order is also the order a
 * reviewer should fix them in.
 */
export const applyAvailability = (
  preview: TermChangePreview | undefined,
  request: TermChangeRequest | undefined,
  reviewed: boolean,
  lang?: LangCode,
): ApplyAvailability => {
  const fence = availabilityFence(preview, request, reviewed);
  if (!fence) return { canApply: true };
  // A blocked plan quotes the server's own first blocker verbatim, in whatever language the server wrote it.
  // Substituting a generic sentence here would be a real loss rather than a presentation choice: the button's
  // `aria-describedby` text and the disabled reason are the *only* place a screen reader user reaches the
  // reason the control is unavailable, and "this plan is blocked" does not say what to fix. A caller that
  // localizes this screen renders the blockers themselves through `localizeServerNotice` and uses `fence`
  // only to decide what kind of refusal to announce.
  const reason =
    fence === 'blocked' && preview ? preview.blocked[0]! : formatLang(APPLY_FENCE_KEYS[fence], undefined, lang);
  return { canApply: false, reason, fence };
};

/**
 * Builds the apply request that echoes the reviewed plan.
 *
 * The digest is what lets the server reject a plan that went stale between preview and apply, so it
 * is never filled in optimistically and never reused from an earlier plan.
 */
export const buildApplyRequest = (
  preview: TermChangePreview | undefined,
  request: TermChangeRequest | undefined,
  reviewed: boolean,
): ApplyTermChangeRequest | undefined => {
  if (!applyAvailability(preview, request, reviewed).canApply || !preview || !request) return undefined;
  // A delete has no replacement spelling to echo, so the key is left absent rather than sent as an empty
  // string: the shared contract requires a real value for the other three operations and refuses one on
  // a delete. The empty string this used to send was rejected as a malformed request before the reviewed
  // plan was ever reached, which made a reviewed delete impossible to apply from this screen.
  //
  // For the other three operations `matchesRequest` has already proved `toEnglishTerm` equals the
  // spelling in the form, so echoing the preview's value cannot lose what the reviewer confirmed.
  const echoedSpelling =
    preview.operation === 'delete'
      ? {}
      : { canonicalEnglishTerm: preview.toEnglishTerm ?? request.canonicalEnglishTerm };
  return {
    ...request,
    ...echoedSpelling,
    apply: true,
    planId: preview.planId,
    characterId: preview.characterId,
    koreanTerm: preview.koreanTerm,
  };
};

/**
 * A one-line report of what an apply did, for the success state.
 *
 * The counts are read here and only the wording is localized, so the sentence about money has exactly one
 * implementation per language. `reembedQueued`, `indexRebuildQueued` and `indexRebuildAlreadyCompleted`
 * are reduced to lengths before any sentence is built, which is deliberate: a composer that could see the
 * arrays could fold a completed rebuild back into "queued" and make that sentence a lie about a provider
 * call.
 */
export const summarizeApplyResult = (
  result: {
    planId: string;
    appliedGroups: { group: string; updates: number }[];
    reembedQueued: string[];
    /** Phase 6: durable rebuild jobs left outstanding. Each one makes a provider call when it runs. */
    indexRebuildQueued?: string[];
    /** Phase 6: jobs whose exact work had already completed, so nothing was queued for them. */
    indexRebuildAlreadyCompleted?: string[];
    verification: { remainingStaleOccurrences: number };
  },
  lang?: LangCode,
): string =>
  [
    formatLang(
      LANG_KEYS.TERM_PLAN_APPLIED,
      { groups: result.appliedGroups.map((group) => `${group.updates} ${group.group}`).join(', ') },
      lang,
    ),
    paidWorkSentence(
      result.reembedQueued.length,
      result.indexRebuildQueued?.length ?? 0,
      result.indexRebuildAlreadyCompleted?.length ?? 0,
      lang,
    ),
    result.verification.remainingStaleOccurrences === 0
      ? formatLang(LANG_KEYS.TERM_PLAN_VERIFIED_CLEAN, undefined, lang)
      : formatLang(
          LANG_KEYS.TERM_PLAN_VERIFIED_REMAINING,
          { count: result.verification.remainingStaleOccurrences },
          lang,
        ),
  ].join(formatLang(LANG_KEYS.TERM_PLAN_SENTENCE_JOIN, undefined, lang));

/**
 * What an apply actually queued, for a provider call or for nothing at all.
 *
 * A delete queues its rebuild jobs *after* its transaction commits, and each of those jobs calls the
 * embedding provider when it runs. Reporting only `reembedQueued` therefore told a reviewer that "No paid
 * re-embedding was needed" immediately after the very apply they had just confirmed had authorized several
 * embedding calls — the one sentence on this screen that must never be a lie about money. So zero is
 * printed only when both queues are genuinely empty, and an already-completed job is stated separately
 * rather than folded into either count, because "queued" is a claim that work will run.
 */
const paidWorkSentence = (queued: number, rebuilds: number, alreadyCompleted: number, lang?: LangCode): string => {
  const parts: string[] = [];
  if (queued > 0) {
    parts.push(
      formatLang(
        queued === 1 ? LANG_KEYS.TERM_PLAN_REGENERATION_NOUN_SINGULAR : LANG_KEYS.TERM_PLAN_REGENERATION_NOUN_PLURAL,
        { count: queued },
        lang,
      ) + formatLang(LANG_KEYS.TERM_PLAN_QUEUED_SUFFIX, undefined, lang),
    );
  }
  if (rebuilds > 0) {
    parts.push(
      formatLang(
        rebuilds === 1 ? LANG_KEYS.TERM_PLAN_REBUILD_NOUN_SINGULAR : LANG_KEYS.TERM_PLAN_REBUILD_NOUN_PLURAL,
        { count: rebuilds },
        lang,
      ) + formatLang(LANG_KEYS.TERM_PLAN_REBUILD_QUEUED_SUFFIX, undefined, lang),
    );
  }
  if (parts.length === 0) return formatLang(LANG_KEYS.TERM_PLAN_NO_PAID_WORK, undefined, lang);
  if (alreadyCompleted > 0) {
    parts.push(
      formatLang(
        alreadyCompleted === 1
          ? LANG_KEYS.TERM_PLAN_REBUILD_ALREADY_COMPLETED_SINGULAR
          : LANG_KEYS.TERM_PLAN_REBUILD_ALREADY_COMPLETED,
        { count: alreadyCompleted },
        lang,
      ),
    );
  }
  return `${parts.join(formatLang(LANG_KEYS.TERM_PLAN_QUEUE_JOIN, undefined, lang))}.`;
};
