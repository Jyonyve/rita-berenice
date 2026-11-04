/**
 * Presentation logic for deleting one canonical term from the Term Manager.
 *
 * The Delete button is not a shortcut around the plan/apply contract: it drives the *same* contract the
 * advanced change screen already uses, from one row. Nothing here decides anything the server decides.
 * Every rule below exists so the button cannot offer to do something the reviewer has not been shown,
 * and so a plan that went stale between preview and apply is re-planned rather than retried blindly.
 *
 * Four properties are load-bearing and are asserted by `termDeleteView.test.ts`:
 *
 * - **A delete carries no replacement spelling.** `canonicalEnglishTerm` is absent, because the shared
 *   contract refuses one on a delete rather than ignoring it, and the server uses it as the snapshot
 *   prefilter seed.
 * - **The ordinary-noun acknowledgement is never asserted for the reviewer.** It is a judgement about
 *   whether the term was ever a proper name, so it stays false until a person ticks it. A plan
 *   previewed without it can never be applied with it, because the flag is inside the plan digest.
 * - **What is removed is read from the plan, never from the row that was clicked.** A delete is
 *   character-scoped: it removes every canonical row for that Korean term in that character, including
 *   the sessions that inherited it. A confirmation written from the clicked row alone would understate
 *   the operation, so the affected scopes come from the returned plan instead.
 * - **What is retained is stated, not left to be inferred.** The reason this flow exists is an ordinary
 *   noun whose occurrences are correct prose, so a confirmation that only said "this will be removed"
 *   would describe a far more destructive operation than the one being confirmed.
 * - **Search-index work is read from the plan's own index groups, and a zero is only ever stated where
 *   the plan counts one.** `deletionImpact.legacyPropagation` reports only rows with no recorded
 *   lineage, so it is legitimately absent for a deletion proved by recorded lineage that still
 *   deactivates rows and queues paid rebuilds. Deriving the copy from its presence made that case
 *   announce that nothing was in reach while a provider call was authorized — the single sentence on this
 *   screen that must never be a lie about money. Provenance stays a separate statement, because "no row
 *   lacked recorded lineage" and "no row was touched" are different facts.
 *
 * This module is split in two by *audience*, and the split is the reason the new copy is so much shorter
 * than the copy it replaced:
 *
 * - The **default view** — {@link buildDeleteAssurances}, {@link deleteConfirmHeadline},
 *   {@link buildDeleteRefusal} — is everything a non-developer needs to decide. Two assurances, a quoted
 *   question, and a refusal when there is one. No counts, no ids, no internal vocabulary, and a test
 *   asserts those are absent rather than trusting the component to leave them out.
 * - The **details** — {@link buildDeleteReview} — is every exact count, the affected scopes, the paid-call
 *   notice, the not-queried inventory kinds and the server's verbatim lines, collapsed by default.
 *
 * Progressive disclosure must never become progressive *concealment*: every fact the old default view
 * carried is still on screen one click away, and the two audiences draw from the same predicates so a
 * summary can never contradict the numbers it expands into.
 */
import { LANG_KEYS, type LangCode } from '@rita-berenice/shared/config';
import type {
  ApplyTermChangeRequest,
  TermChangeGroup,
  TermChangePreview,
  TermChangeRequest,
} from '@rita-berenice/shared/domain';

import { formatLang } from '../../util/translateUtils.js';
import {
  applyAvailability,
  buildApplyRequest,
  buildTermChangeRequest,
  emptyTermChangeForm,
  matchesRequest,
  summarizePreview,
  type ApplyAvailability,
} from './termPreviewView.js';
import { presentServerNotices, type ServerNoticePresentation } from './termDeleteCopy.js';

/** The one row a Delete was pressed on. */
export interface TermDeleteTarget {
  characterId: string;
  koreanTerm: string;
  /** The spellings currently stored, so the confirmation can name what is being unmapped. */
  storedSpellings: string[];
  /**
   * Whether the button's row is the character's own mapping or one session's override.
   *
   * Recorded because it decides what the reviewer is being asked about, not what will be deleted: a
   * delete never stops at one scope.
   */
  scopeType: 'character' | 'session';
}

/**
 * True only for a term that is actually persisted.
 *
 * The Term Manager's new-term entry is a structurally separate form below the saved rows — its own
 * fields and its own 추가 button — so a term typed there has no canonical row yet and therefore nothing
 * to delete; the server refuses with "nothing to delete". Offering Delete for one would teach a reviewer
 * that a button can exist for something that cannot be done. This is the backstop for that rule, not the
 * mechanism: the form is not a row in the list at all, and a row without a `termId` reaching this
 * predicate means the list itself changed shape.
 */
export const canDeleteTerm = (term: { termId?: string; koreanTerm?: string } | undefined): boolean =>
  Boolean(term?.termId?.trim()) && Boolean(term?.koreanTerm?.trim());

/**
 * Whether a delete target carries enough to plan against.
 *
 * Separate from {@link canDeleteTerm} because they answer different questions: that one asks whether a
 * *row* is persisted enough to have a mapping, and this one asks whether a target names a character and a
 * Korean term for the plan. Checking the wrong one would either disable a valid delete or offer one with
 * nothing to act on.
 */
export const canPlanDelete = (target: { characterId?: string; koreanTerm?: string } | undefined): boolean =>
  Boolean(target?.characterId?.trim()) && Boolean(target?.koreanTerm?.trim());

export interface TermDeleteAffordance {
  /** Whether the Delete button is rendered at all. */
  offered: boolean;
}

/**
 * Whether this screen may render a Delete button beside Save at all.
 *
 * Two independent reasons, and both are checked here rather than in the component so that neither can be
 * dropped by a later edit:
 *
 * - **Authorization.** `previewTermChange` and `applyTermChange` both assert character ownership, so for
 *   anyone else there is no reachable delete and a button would only ever produce a rejection. The server
 *   stays authoritative; this refuses to render a control the server will refuse.
 * - **The contract.** Without both plan/apply handlers there is nothing to call, and a button that
 *   silently does nothing is worse than no button.
 *
 * This reports presence and nothing else. It previously also returned a `reason`, but the button is
 * *absent* rather than disabled in every case where `offered` is false, so there is no control for a
 * reason to hang off, no element for a tooltip or `aria-describedby` to reference, and no rendered
 * surface on which the words could become visible to a reviewer. A host that later wants to explain the
 * absence must render an explanation of its own; a reason returned into nothing is documentation of a
 * feature that does not exist.
 */
export const deleteAffordance = (options: {
  canEditCharacterTerms: boolean;
  hasPreviewContract: boolean;
  hasApplyContract: boolean;
}): TermDeleteAffordance => ({
  offered: options.canEditCharacterTerms && options.hasPreviewContract && options.hasApplyContract,
});

/**
 * The preview request for a delete, built from the same form defaults every other operation uses.
 *
 * Reusing {@link buildTermChangeRequest} rather than assembling the object here is deliberate: that is
 * the operation-aware contract, so the delete inherits its "no replacement spelling on a delete" rule
 * and its "session scopes are included, because a partial character correction is not offered" rule
 * instead of a second copy of them that could drift apart from the one the advanced screen uses.
 *
 * Every paid and destructive option stays at its safe default. A delete rewrites no generated field, so
 * `allowPaidReembed`/`maxPaidEmbeddingCalls` are not consulted on this path at all; sending them off is
 * the honest value rather than a ceiling pretending to bound something.
 */
export const buildDeletePreviewRequest = (
  characterId: string,
  koreanTerm: string,
  ordinaryNounAcknowledged: boolean,
): TermChangeRequest =>
  buildTermChangeRequest(characterId, {
    ...emptyTermChangeForm('delete'),
    koreanTerm,
    confirmNotAProperNoun: ordinaryNounAcknowledged,
  });

export interface TermDeleteConfirmation {
  /** The reviewer has read the plan on screen. */
  reviewed: boolean;
  /** The reviewer has stated this term is an ordinary noun rather than a proper name. */
  ordinaryNounAcknowledged: boolean;
}

/**
 * The confirmation this dialog collects, from a single destructive button rather than a separate tick.
 *
 * The advanced plan screen has a form and a neutral Apply button, so it needs an explicit "I have read this"
 * step to separate reading from acting. This dialog has one question, one plan and one destructive button:
 * asking the reviewer to tick a second box before the button they just opened the dialog to press teaches
 * them that the tick is decoration. So the fence is *satisfied* rather than removed — `reviewed` is true
 * exactly when a plan is on screen, and every other fence in `applyAvailability` still runs unchanged
 * (`no_preview`, `request_changed`, `blocked`, `nothing_to_change`). A dialog with no plan on it still
 * reports `canApply: false` with the server's own reason.
 *
 * The ordinary-noun acknowledgement is *not* folded in here. It is a judgement about whether the term was
 * ever a proper name, and it stays the reviewer's alone: it is a question the server may require, it
 * changes the plan digest, and it is never inferred. When the server asks, the blocked fence holds Apply
 * until it is answered and the plan re-planned.
 */
export const deleteDialogConfirmation = (
  preview: TermChangePreview | undefined,
  ordinaryNounAcknowledged: boolean,
): TermDeleteConfirmation => ({
  reviewed: !!preview,
  ordinaryNounAcknowledged,
});

/**
 * Whether a stale plan may be re-planned automatically.
 *
 * A stale plan is never applied under any circumstances — the request digest no longer describes it, and
 * `buildDeleteApplyRequest` refuses to build one. Re-planning it *automatically* is a convenience rather
 * than a decision, and it is safe precisely because it is read-only: no row changes, no provider is called,
 * and the reviewer sees the result before the destructive button becomes available. So the only things
 * that may withhold it are a busy dialog (a second request would race the first) and having already tried
 * once for this same staleness — a loop guard, because a server that keeps returning a plan that does not
 * match the request must surface as a failure rather than as an endless spinner.
 *
 * The caller passes `alreadyReplanned` rather than this module tracking it, so the retry count lives with
 * the state that can reset it (ticking the acknowledgement, closing the dialog) instead of in a module-level
 * variable that would survive a remount.
 */
export const shouldAutoReplanStale = (options: { stale: boolean; busy: boolean; alreadyReplanned: boolean }): boolean =>
  options.stale && !options.busy && !options.alreadyReplanned;

export interface TermDeleteDecision extends ApplyAvailability {
  /**
   * Whether the plan on screen was produced by a different request than the one now standing.
   *
   * Reported separately from {@link ApplyAvailability.reason} because the two need different words in the
   * UI: `reason` is the button's disabled explanation, which a stale plan already produces on its own
   * ("The form changed after this preview"), while this drives a warning that appears *while the plan is
   * still on screen* — the reviewer has read a plan that no longer describes the request, and silently
   * disabling Apply is not enough to say so.
   */
  stale: boolean;
  /**
   * True when a row would be removed but the plan is refused, so the ordinary-noun acknowledgement is
   * the one question left for the reviewer to answer.
   *
   * This is a question, not a switch that unblocks the plan. Whether the acknowledgement resolves the
   * refusal is the server's decision: if the plan stays blocked after it, Apply stays disabled with the
   * server's own reason. Nothing here inspects the wording of a blocking reason, because a screen that
   * pattern-matches server prose silently stops working when that prose changes. Requiring an
   * *unblocked-and-still-has-a-row* plan keeps the question from being asked when it cannot help — a
   * delete refused for having no row at all is not an ordinary-noun question.
   */
  requiresOrdinaryNounAcknowledgement: boolean;
}

/**
 * Whether Apply may be offered for the plan on screen.
 *
 * The fences are the shared ones, unchanged: the plan must exist, must match the standing request,
 * must be unblocked, must actually change something, and must have been reviewed. This flow adds no
 * fence of its own — it only reports which of the existing ones is currently holding Apply back.
 */
export const deleteDecision = (
  preview: TermChangePreview | undefined,
  request: TermChangeRequest | undefined,
  confirmation: TermDeleteConfirmation,
  lang?: LangCode,
): TermDeleteDecision => {
  const removesARow = !!preview && preview.affectedScopes.some((scope) => scope.action === 'delete');
  return {
    // The shared fences are unchanged and still evaluated in `termPreviewView`; only the sentence is localized.
    ...applyAvailability(preview, request, confirmation.reviewed, lang),
    stale: !!preview && !!request && !matchesRequest(preview, request),
    requiresOrdinaryNounAcknowledgement: removesARow && preview!.blocked.length > 0,
  };
};

/**
 * The apply request that echoes the reviewed plan.
 *
 * A delete's only confirmation is its `planId`, so this delegates to the shared builder rather than
 * reimplementing it: that builder is already what keeps `canonicalEnglishTerm` off a delete, and a
 * second copy here is how a client ends up sending a field the contract refuses.
 */
export const buildDeleteApplyRequest = (
  preview: TermChangePreview | undefined,
  request: TermChangeRequest | undefined,
  reviewed: boolean,
): ApplyTermChangeRequest | undefined => buildApplyRequest(preview, request, reviewed);

/**
 * Whether this dialog may show a confirmation at all, before any plan exists.
 *
 * A delete dialog exists to ask one question about one persisted row, and the plan is read-only, so the
 * dialog asks it the moment it opens rather than making a reviewer press a "preview" button first. This is
 * the same `canPlanDelete` predicate the button used to be gated on, now the gate on the automatic request:
 * without a character and a Korean term there is nothing to plan against, and asking anyway would only
 * produce a request the contract refuses.
 *
 * Kept as a predicate rather than inlined so the component has exactly one thing to ask, and so a test can
 * assert that opening the dialog is what triggers the read-only call rather than a click.
 */
export const shouldAutoPreviewDelete = canPlanDelete;

/**
 * The two phases the dialog can be in, as far as the automatic preview is concerned.
 *
 * `checking` covers both the in-flight request and the moment after it failed, because a failed check is
 * not a different *kind* of screen — it is the same question with no answer yet, and the reviewer either
 * retries it or leaves. The distinction lives in `previewFailure` rather than here, so no state can render
 * "what will be deleted?" over a plan that does not exist.
 */
export type TermDeletePhase = 'checking' | 'ready';

/**
 * Which phase the dialog is in, derived rather than stored.
 *
 * Derived on purpose: a stored phase can disagree with the plan it claims to describe, which is the exact
 * failure the fences exist to prevent — the dialog would offer a destructive button over a plan nobody
 * read, or over no plan at all. Here the phase *is* a function of whether a plan is on screen and whether a
 * check is in flight, so the two cannot drift apart.
 */
export const deletePhase = (preview: TermChangePreview | undefined, checking: boolean): TermDeletePhase =>
  !!preview && !checking ? 'ready' : 'checking';

/**
 * The default view: what a non-developer reads before pressing the destructive button.
 *
 * Two sentences, both properties of the operation rather than counts, and both read from the plan:
 *
 * - Existing conversations and original text are kept. A delete removes a mapping and rewrites no recorded
 *   text, so this is true of the operation rather than of one plan.
 * - Search data is cleaned up afterwards. This one is *conditional*: the assurance is only printed where
 *   the plan's own index groups prove there is cleanup or a rebuild to do. Asserting it unconditionally
 *   would promise work that does not exist, which is the same class of lie as the "no work" sentence that
 *   was here before — just aimed the other way. The counts themselves live in the collapsed details.
 *
 * `searchCleanup` reports the decision rather than only the sentence so the dialog can also decide whether
 * the details section has anything worth expanding into.
 */
export interface TermDeleteAssurances {
  /** Always present, in this order. */
  lines: string[];
  /** Whether the plan's own numbers prove search cleanup or a rebuild will happen. */
  searchCleanup: boolean;
}

/**
 * Whether this delete touches the derived search index at all, from the plan's own index groups.
 *
 * Same source as the details copy, deliberately: one predicate, so the headline can never claim cleanup
 * that the expanded numbers contradict, or omit it where the numbers show it. `provesNoIndexWork` is reused
 * rather than re-implemented because it is the only place that knows a plan whose totals still count a paid
 * call has not proven the absence of index work.
 */
export const deleteTouchesSearchIndex = (preview: TermChangePreview): boolean => {
  const deactivations = indexGroupCount(preview, 'embedding_index_deactivate');
  const rebuilds = rebuildCount(preview, indexGroupCount(preview, 'embedding_index_regenerate'));
  return !provesNoIndexWork(preview, deactivations, rebuilds);
};

/**
 * The two core assurances, decided from the plan and worded by the catalog.
 *
 * Nothing technical reaches this function's output. There is deliberately no place here for a scope id, a
 * `planId`, an embedding count or an implementation name: those are the details section's job, and a test
 * asserts their absence from this function's result rather than trusting the component to keep them out.
 */
export const buildDeleteAssurances = (preview: TermChangePreview, lang?: LangCode): TermDeleteAssurances => {
  const searchCleanup = deleteTouchesSearchIndex(preview);
  return {
    lines: [
      formatLang(LANG_KEYS.TERM_DELETE_ASSURANCE_CONVERSATIONS, undefined, lang),
      ...(searchCleanup ? [formatLang(LANG_KEYS.TERM_DELETE_ASSURANCE_SEARCH_CLEANUP, undefined, lang)] : []),
    ],
    searchCleanup,
  };
};

/**
 * The headline question.
 *
 * It takes no term. A Korean particle has to agree with the last syllable of the word it follows, so any
 * template ending in a particle is wrong for most terms — `부정을(를)` is correct for neither — and no other
 * screen in this repo carries a per-syllable particle helper worth introducing for one sentence. The dialog
 * shows the term on its own line next to the question, where it reads identically for every term, and this
 * sentence stays the same for all of them.
 */
export const deleteConfirmHeadline = (lang?: LangCode): string =>
  formatLang(LANG_KEYS.TERM_DELETE_CONFIRM_HEADLINE, undefined, lang);

/**
 * The short main message for a refused plan, plus the actionable reason.
 *
 * A refusal is never hidden and never buried: the short sentence is the headline and the localized reason
 * sits directly under it. The reason is the server's own line through `presentServerNotices`, so a modelled
 * sentence is translated and an unmodelled one stays verbatim — this function never decides *which* notice
 * a line is, it only decides where a refusal is announced.
 */
export interface TermDeleteRefusal {
  headline: string;
  /** `korean` and `raw` notices only: `covered` renders nothing anywhere. */
  reasons: ServerNoticePresentation[];
}

export const buildDeleteRefusal = (
  preview: TermChangePreview | undefined,
  lang?: LangCode,
): TermDeleteRefusal | undefined => {
  if (!preview || preview.blocked.length === 0) return undefined;
  return {
    headline: formatLang(LANG_KEYS.TERM_DELETE_BLOCKED_HEADLINE, undefined, lang),
    reasons: presentServerNotices(preview.blocked, lang).filter((notice) => notice.kind !== 'covered'),
  };
};

export interface TermDeleteReview {
  /** One line per canonical row this plan removes, naming its scope and its current spelling. */
  removedMappings: string[];
  /**
   * What the delete leaves alone.
   *
   * A delete rewrites no recorded text by construction, so the first line states a property of the
   * operation rather than a count this screen derived. Artifact counts belong to the plan's own
   * inventory and are quoted from there, including the kinds it never loaded.
   */
  retainedProse: string[];
  /** What happens to derived index artifacts this delete reaches, in the plan's own numbers. */
  derivedArtifacts: string[];
  /** What this single confirmation spends on provider calls, or undefined when the plan spends nothing. */
  paidWork?: string;
  /**
   * Every non-fatal consequence the plan reported, ready to render. Shown, never filtered.
   *
   * `covered` entries are the server's 2·4·5·6단계 paragraphs, which this screen restates from the plan's
   * own numbers in `derivedArtifacts` and `retainedProse`; re-rendering the English paragraph as well would
   * state the same fact twice in two languages. `raw` entries are lines this screen does not model, and
   * they are passed through verbatim under an `원문` label — never dropped.
   */
  warnings: ServerNoticePresentation[];
  /** As {@link TermDeleteReview.warnings}, and non-empty means the plan cannot be applied at all. */
  blockers: ServerNoticePresentation[];
}

/**
 * The count of one of the plan's own index groups, read from the plan rather than from Phase 6.
 *
 * The delete's search-index work is *planned as plan mutations*, so `embedding_index_deactivate` and
 * `embedding_index_regenerate` are where the real numbers live and where they are inside `planId`.
 * Phase 6's `legacyPropagation` is a separate, weaker observation: it is present only when a row with
 * **no** recorded lineage was in reach, so a deletion proved purely by recorded lineage has
 * deactivations and rebuilds with no `legacyPropagation` at all. Deriving the copy from its presence
 * therefore made a paid, reviewed delete announce that nothing was in reach — the one sentence on this
 * screen that must never be a lie about money.
 */
const indexGroupCount = (preview: TermChangePreview, group: TermChangeGroup): number =>
  preview.groups.find((candidate) => candidate.group === group)?.updateCount ?? 0;

/**
 * How many parents this delete rebuilds, from whichever of the two accounts is larger.
 *
 * The `embedding_index_regenerate` group count and `expectedIndexRebuildEmbeddingCalls` are derived from
 * the same mutation list, so they agree in practice. Taking the larger rather than trusting either one
 * alone is what keeps a statement and its cost from contradicting each other: a plan whose group list
 * somehow omitted the group while its totals still count the rebuild would otherwise print "0 parent
 * sources queued" directly above a paid-call notice for one of them.
 */
const rebuildCount = (preview: TermChangePreview, groupCount: number): number =>
  Math.max(groupCount, preview.totals.expectedIndexRebuildEmbeddingCalls);

/** True only where the plan's own numbers prove this delete does no derived-index work at all. */
const provesNoIndexWork = (preview: TermChangePreview, deactivations: number, rebuilds: number): boolean =>
  deactivations === 0 && rebuilds === 0 && preview.totals.expectedPaidEmbeddingCalls === 0;

/**
 * The scope label for one removed row, localized but not invented.
 *
 * `character` / `session` are the contract's own scope kinds, so they are translated rather than replaced
 * with a term this repo does not already use. The scope id, the Korean term and the stored spelling are
 * values the reviewer is matching against the list behind this dialog, so they are passed through
 * untouched.
 */
const SCOPE_LABEL_KEYS = { character: LANG_KEYS.TERM_SCOPE_CHARACTER, session: LANG_KEYS.TERM_SCOPE_SESSION } as const;

/**
 * What the confirmation says, derived entirely from the returned plan.
 *
 * Every number is read from the plan rather than counted locally, because a client that recomputed an
 * inventory could disagree with the server about what exists — and the disagreement would run in the
 * direction of telling a reviewer a delete is smaller or cheaper than it is.
 *
 * `lang` localizes the sentences only. The counts, the "unknown rather than zero" distinction and the
 * "never claim a zero the plan does not count" rule are all decided below, once, before any wording is
 * chosen — so a translated screen cannot say something the English one would not.
 */
export const buildDeleteReview = (preview: TermChangePreview, lang?: LangCode): TermDeleteReview => {
  const summary = summarizePreview(preview, lang);
  const removedMappings = preview.affectedScopes
    .filter((scope) => scope.action === 'delete')
    .map((scope) =>
      formatLang(
        LANG_KEYS.TERM_DELETE_REMOVED_ROW,
        {
          scope: formatLang(SCOPE_LABEL_KEYS[scope.type], undefined, lang),
          scopeId: scope.scopeId,
          koreanTerm: preview.koreanTerm,
          spelling: scope.currentEnglishTerm ?? formatLang(LANG_KEYS.TERM_DELETE_NO_STORED_SPELLING, undefined, lang),
        },
        lang,
      ),
    );
  const retainedProse = [formatLang(LANG_KEYS.TERM_DELETE_RETAINED_ORIGINAL, undefined, lang)];
  if (preview.confirmNotAProperNoun) {
    retainedProse.push(formatLang(LANG_KEYS.TERM_DELETE_RETAINED_ORDINARY_NOUN, undefined, lang));
  }
  if (summary.deletionInventory) {
    const inventory = summary.deletionInventory;
    // "Never queried" is stated as its own clause and never folded into the enumerated count. A kind the
    // plan never loaded has an unknown count, and reporting it as zero — or leaving it out — is the exact
    // failure this sentence exists to prevent.
    retainedProse.push(
      formatLang(LANG_KEYS.TERM_DELETE_RETAINED_ENUMERATED, { count: inventory.totalEnumerated }, lang) +
        (inventory.notInventoried.length > 0
          ? formatLang(
              inventory.notInventoried.length === 1
                ? LANG_KEYS.TERM_DELETE_RETAINED_NOT_INVENTORIED_SINGULAR
                : LANG_KEYS.TERM_DELETE_RETAINED_NOT_INVENTORIED,
              { count: inventory.notInventoried.length },
              lang,
            )
          : formatLang(LANG_KEYS.TERM_DELETE_RETAINED_ALL_INVENTORIED, undefined, lang)),
    );
  }
  // The plan's own index groups decide what this delete does to the search index. Phase 6's
  // `legacyPropagation` only reports rows that carry **no** recorded lineage, so it is absent for a
  // deletion whose proof is recorded lineage — which still deactivates and still costs a provider call.
  // Reading the copy off its presence made that case report "nothing in reach" while a paid rebuild was
  // queued, which is the exact lie this confirmation must never tell.
  const deactivations = indexGroupCount(preview, 'embedding_index_deactivate');
  const rebuilds = rebuildCount(preview, indexGroupCount(preview, 'embedding_index_regenerate'));
  const derivedArtifacts: string[] = [];
  if (provesNoIndexWork(preview, deactivations, rebuilds)) {
    // Reached only where the plan itself counts nothing, never inferred from a missing group.
    derivedArtifacts.push(formatLang(LANG_KEYS.TERM_DELETE_INDEX_NO_WORK, undefined, lang));
  } else {
    derivedArtifacts.push(
      formatLang(
        deactivations === 1
          ? LANG_KEYS.TERM_DELETE_INDEX_ROWS_DEACTIVATED_SINGULAR
          : LANG_KEYS.TERM_DELETE_INDEX_ROWS_DEACTIVATED,
        { deactivations },
        lang,
      ) +
        formatLang(LANG_KEYS.TERM_DELETE_INDEX_CLAUSE_JOIN, undefined, lang) +
        formatLang(
          rebuilds === 1
            ? LANG_KEYS.TERM_DELETE_INDEX_SOURCES_QUEUED_SINGULAR
            : LANG_KEYS.TERM_DELETE_INDEX_SOURCES_QUEUED,
          { rebuilds },
          lang,
        ),
    );
    derivedArtifacts.push(formatLang(LANG_KEYS.TERM_DELETE_INDEX_REBUILD_NOTE, undefined, lang));
  }
  // Provenance is a separate fact from the work itself, so it gets its own line. `legacyPropagation`
  // absent means no row lacking recorded lineage was in reach; it does not mean the deactivations above
  // did not happen, and folding the two together is what produced the contradiction.
  if (summary.legacyPropagation) {
    const legacy = summary.legacyPropagation;
    derivedArtifacts.push(
      formatLang(
        legacy.totalLegacyIndexRecords === 1
          ? LANG_KEYS.TERM_DELETE_PROVENANCE_LEGACY_ROWS_SINGULAR
          : LANG_KEYS.TERM_DELETE_PROVENANCE_LEGACY_ROWS,
        { legacy: legacy.totalLegacyIndexRecords },
        lang,
      ) +
        formatLang(
          legacy.totalDeactivatedIndexRecords === 1
            ? LANG_KEYS.TERM_DELETE_PROVENANCE_DEACTIVATED_ROWS_SINGULAR
            : LANG_KEYS.TERM_DELETE_PROVENANCE_DEACTIVATED_ROWS,
          { deactivated: legacy.totalDeactivatedIndexRecords },
          lang,
        ) +
        formatLang(
          legacy.totalRegenerationSources === 1
            ? LANG_KEYS.TERM_DELETE_PROVENANCE_QUEUED_SOURCES_SINGULAR
            : LANG_KEYS.TERM_DELETE_PROVENANCE_QUEUED_SOURCES,
          { sources: legacy.totalRegenerationSources },
          lang,
        ),
    );
  } else {
    derivedArtifacts.push(formatLang(LANG_KEYS.TERM_DELETE_PROVENANCE_LINEAGE_PROVEN, undefined, lang));
  }
  return {
    removedMappings,
    retainedProse,
    derivedArtifacts,
    paidWork: summary.paidCallNotice,
    warnings: presentServerNotices(preview.warnings, lang),
    blockers: presentServerNotices(preview.blocked, lang),
  };
};
