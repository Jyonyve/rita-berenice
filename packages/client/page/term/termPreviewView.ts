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
export const termChangeFormProblems = (
  characterId: string,
  values: TermChangeFormValues,
  lang: LangCode = 'eng',
): TermChangeFormProblem[] => {
  const problems: TermChangeFormProblem[] = [];
  if (characterId.trim().length === 0) {
    problems.push({ field: 'operation', message: formatLang(LANG_KEYS.TERM_MANAGER_NO_CHARACTER, undefined, lang) });
  }
  if (values.koreanTerm.trim().length === 0) {
    problems.push({ field: 'koreanTerm', message: formatLang(LANG_KEYS.TERM_MANAGER_ENTER_KOREAN, undefined, lang) });
  }
  if (!needsEnglishSpelling(values.operation)) return problems;
  const english = values.canonicalEnglishTerm.trim();
  if (english.length === 0) {
    problems.push({
      field: 'canonicalEnglishTerm',
      message: formatLang(LANG_KEYS.TERM_MANAGER_ENTER_ENGLISH, undefined, lang),
    });
    return problems;
  }
  if (english.toLowerCase() === values.koreanTerm.trim().toLowerCase()) {
    problems.push({
      field: 'canonicalEnglishTerm',
      message: formatLang(LANG_KEYS.TERM_MANAGER_DIFFERENT_ENGLISH, undefined, lang),
    });
  }
  if (values.operation === 'merge' && values.duplicateKoreanTerm.trim() === values.koreanTerm.trim()) {
    problems.push({
      field: 'duplicateKoreanTerm',
      message: formatLang(LANG_KEYS.TERM_MANAGER_DIFFERENT_DUPLICATE, undefined, lang),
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
  deletionNotices: ReadonlyMap<string, { phase: number; text: string; detail?: string }>;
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
const ARTIFACT_KIND_KEYS: Record<string, LangKey> = {
  canonical_term_row: LANG_KEYS.TERM_ARTIFACT_CANONICAL_TERM_ROW,
  chat_turn_authoritative_text: LANG_KEYS.TERM_ARTIFACT_CHAT_TURN_AUTHORITATIVE_TEXT,
  chat_turn_derived: LANG_KEYS.TERM_ARTIFACT_CHAT_TURN_DERIVED,
  recap_authoritative_summary: LANG_KEYS.TERM_ARTIFACT_RECAP_AUTHORITATIVE_SUMMARY,
  recap_flags: LANG_KEYS.TERM_ARTIFACT_RECAP_FLAGS,
  recap_content: LANG_KEYS.TERM_ARTIFACT_RECAP_CONTENT,
  lore_authored: LANG_KEYS.TERM_ARTIFACT_LORE_AUTHORED,
  historical_audit: LANG_KEYS.TERM_ARTIFACT_HISTORICAL_AUDIT,
  embedding_metadata: LANG_KEYS.TERM_ARTIFACT_EMBEDDING_METADATA,
  embedding_vector: LANG_KEYS.TERM_ARTIFACT_EMBEDDING_VECTOR,
  embedding_index_record: LANG_KEYS.TERM_ARTIFACT_EMBEDDING_INDEX_RECORD,
  enrichment_cache_entry: LANG_KEYS.TERM_ARTIFACT_ENRICHMENT_CACHE_ENTRY,
  pending_job: LANG_KEYS.TERM_ARTIFACT_PENDING_JOB,
};
const artifactKindLabel = (kind: string, lang: LangCode = 'eng'): string =>
  ARTIFACT_KIND_KEYS[kind] ? formatLang(ARTIFACT_KIND_KEYS[kind], undefined, lang) : kind.replace(/_/g, ' ');

const deletionInventoryOf = (preview: TermChangePreview, lang?: LangCode): TermDeletionInventorySummary | undefined => {
  const inventory = preview.deletionImpact?.inventory;
  // Absent inventory means this preview did not run Phase 4. Non-delete operations have no inventory by
  // design, so returning undefined keeps the screen from implying a delete-time audit happened for a correction.
  if (!inventory) return undefined;
  return {
    totalEnumerated: inventory.totalEnumerated,
    found: inventory.entries
      .filter((entry) => entry.enumerated > 0)
      .map((entry) => ({ kind: entry.kind, enumerated: entry.enumerated, label: artifactKindLabel(entry.kind, lang) })),
    notInventoried: inventory.entries
      .filter((entry) => !entry.loaded)
      .map((entry) => ({ kind: entry.kind, label: artifactKindLabel(entry.kind, lang) })),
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

const GROUP_TITLE_KEYS: Record<string, LangKey> = {
  term_rows: LANG_KEYS.TERM_GROUP_TERM_ROWS_TITLE,
  chat_turn_derived: LANG_KEYS.TERM_GROUP_CHAT_TURN_DERIVED_TITLE,
  chat_turn_authoritative_text: LANG_KEYS.TERM_GROUP_CHAT_TURN_AUTHORITATIVE_TEXT_TITLE,
  recap_flags: LANG_KEYS.TERM_GROUP_RECAP_FLAGS_TITLE,
  recap_content: LANG_KEYS.TERM_GROUP_RECAP_CONTENT_TITLE,
  recap_authoritative_summary: LANG_KEYS.TERM_GROUP_RECAP_AUTHORITATIVE_SUMMARY_TITLE,
  embedding_metadata: LANG_KEYS.TERM_GROUP_EMBEDDING_METADATA_TITLE,
  embedding_content: LANG_KEYS.TERM_GROUP_EMBEDDING_CONTENT_TITLE,
  embedding_index_deactivate: LANG_KEYS.TERM_GROUP_EMBEDDING_INDEX_DEACTIVATE_TITLE,
  embedding_index_regenerate: LANG_KEYS.TERM_GROUP_EMBEDDING_INDEX_REGENERATE_TITLE,
  lore_derived: LANG_KEYS.TERM_GROUP_LORE_DERIVED_TITLE,
  pending_jobs: LANG_KEYS.TERM_GROUP_PENDING_JOBS_TITLE,
};

const GROUP_COPY_KEYS: LangKey[] = [
  LANG_KEYS.TERM_SKIP_1,
  LANG_KEYS.TERM_SKIP_2,
  LANG_KEYS.TERM_SKIP_3,
  LANG_KEYS.TERM_SKIP_4,
  LANG_KEYS.TERM_SKIP_5,
  LANG_KEYS.TERM_SKIP_6,
  LANG_KEYS.TERM_SKIP_7,

  LANG_KEYS.TERM_GROUP_TERM_ROWS_TITLE,
  LANG_KEYS.TERM_GROUP_TERM_ROWS_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_CHAT_TURN_DERIVED_TITLE,
  LANG_KEYS.TERM_GROUP_CHAT_TURN_DERIVED_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_CHAT_TURN_AUTHORITATIVE_TEXT_TITLE,
  LANG_KEYS.TERM_GROUP_CHAT_TURN_AUTHORITATIVE_TEXT_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_RECAP_FLAGS_TITLE,
  LANG_KEYS.TERM_GROUP_RECAP_FLAGS_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_RECAP_CONTENT_TITLE,
  LANG_KEYS.TERM_GROUP_RECAP_CONTENT_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_RECAP_AUTHORITATIVE_SUMMARY_TITLE,
  LANG_KEYS.TERM_GROUP_RECAP_AUTHORITATIVE_SUMMARY_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_EMBEDDING_METADATA_TITLE,
  LANG_KEYS.TERM_GROUP_EMBEDDING_METADATA_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_EMBEDDING_CONTENT_TITLE,
  LANG_KEYS.TERM_GROUP_EMBEDDING_CONTENT_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_EMBEDDING_INDEX_DEACTIVATE_TITLE,
  LANG_KEYS.TERM_GROUP_EMBEDDING_INDEX_DEACTIVATE_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_EMBEDDING_INDEX_REGENERATE_TITLE,
  LANG_KEYS.TERM_GROUP_EMBEDDING_INDEX_REGENERATE_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_LORE_DERIVED_TITLE,
  LANG_KEYS.TERM_GROUP_LORE_DERIVED_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_PENDING_JOBS_TITLE,
  LANG_KEYS.TERM_GROUP_PENDING_JOBS_DESCRIPTION,
  LANG_KEYS.TERM_GROUP_CREATE_TITLE,
  LANG_KEYS.TERM_GROUP_CREATE_DESCRIPTION,
];
const localizeGroupCopy = (text: string, lang: LangCode = 'eng'): string => {
  const key = GROUP_COPY_KEYS.find((candidate) => formatLang(candidate, undefined, 'eng') === text);
  return key ? formatLang(key, undefined, lang) : text;
};

const rowOf = (group: TermChangePreview['groups'][number], lang?: LangCode): TermPreviewRow => ({
  group: group.group,
  title: localizeGroupCopy(group.title, lang),
  description: localizeGroupCopy(group.description, lang),
  applicable: group.applicable,
  skipReason: group.skipReason ? localizeGroupCopy(group.skipReason, lang) : undefined,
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

/** Translate only exact known server contracts; unknown or changed messages remain visible verbatim. */
export const localizePlanNotice = (line: string, lang: LangCode = 'eng'): string => {
  const fixed: LangKey[] = [
    LANG_KEYS.TERM_NOTICE_NO_DELETE,
    LANG_KEYS.TERM_NOTICE_NO_CORRECT,
    LANG_KEYS.TERM_NOTICE_NO_REPLACE,
    LANG_KEYS.TERM_NOTICE_ROFAN,
    LANG_KEYS.TERM_NOTICE_BACKFILL,
  ];
  const key = fixed.find((candidate) => formatLang(candidate, undefined, 'eng') === line);
  if (key) return formatLang(key, undefined, lang);
  const patterns: Array<[RegExp, LangKey, string[]]> = [
    [
      /^(\d+) generated value\(s\) still contain the removed spelling\. A delete does not choose a replacement spelling, so review them by hand or correct the term instead\. If this is an ordinary noun that was never a proper name, confirm that instead: its occurrences are ordinary prose and do not need rewriting\.$/,
      LANG_KEYS.TERM_NOTICE_ORPHAN,
      ['count'],
    ],
    [
      /^(\d+) generated value\(s\) contain "(.+)"\. You confirmed this is an ordinary noun rather than a proper name, so those occurrences are ordinary prose and are deliberately left unchanged\. Only the canonical row is removed\.$/,
      LANG_KEYS.TERM_NOTICE_ORDINARY,
      ['count', 'spellings'],
    ],
    [
      /^(\d+) embedding row\(s\) would need regeneration because their authoritative content changed\. Confirm the paid re-embed to continue\.$/,
      LANG_KEYS.TERM_NOTICE_REEMBED,
      ['count'],
    ],
    [
      /^The plan needs (\d+) paid embedding call\(s\), which is above the confirmed ceiling of (\d+)\.$/,
      LANG_KEYS.TERM_NOTICE_CALL_LIMIT,
      ['count', 'limit'],
    ],
    [
      /^The character already stores (.+) with the canonical spelling "(.+)", and no generated value needs changing\. There is nothing to create\.$/,
      LANG_KEYS.TERM_NOTICE_ALREADY_EXISTS,
      ['term', 'spelling'],
    ],
    [
      /^(\d+) session-scope row\(s\) for (.+) are left on their stored spelling because session scopes are excluded\. The character would then resolve the same Korean term to two different spellings, so this is rarely what you want\.$/,
      LANG_KEYS.TERM_NOTICE_SESSIONS,
      ['count', 'term'],
    ],
    [
      /^The plan rewrites (\d+) generated value\(s\), which is above the confirmed ceiling of (\d+)\. Review the samples and raise the ceiling deliberately if the change really is this large\.$/,
      LANG_KEYS.TERM_NOTICE_FIELD_LIMIT,
      ['count', 'limit'],
    ],
  ];
  for (const [pattern, noticeKey, names] of patterns) {
    const match = pattern.exec(line);
    if (match)
      return formatLang(noticeKey, Object.fromEntries(names.map((name, index) => [name, match[index + 1]!])), lang);
  }
  return line;
};

// Compare the complete server paragraph before replacing it. A changed policy or new warning
// with a familiar heading still reaches the reviewer verbatim.
const deletionNoticesFor = (
  preview: TermChangePreview,
  lang: LangCode = 'eng',
): TermPreviewSummary['deletionNotices'] => {
  const notices = new Map<string, { phase: number; text: string; detail?: string }>();
  const impact = preview.deletionImpact;
  if (preview.operation !== 'delete' || !impact) return notices;

  // The delete dialog already has inventory, scope totals, index work and cost summaries.
  const parts = (language: LangCode, phase: number, dialog = false): string => {
    const copy = (key: LangKey, params?: Record<string, string | number>) => formatLang(key, params, language);
    const { totals, legacyPropagation: legacy } = impact;
    if (phase === 2) {
      return [
        copy(LANG_KEYS.TERM_NOTICE_IMPACT, totals.byDisposition),
        copy(totals.costIsFullyKnown ? LANG_KEYS.TERM_NOTICE_IMPACT_KNOWN : LANG_KEYS.TERM_NOTICE_IMPACT_UNKNOWN, {
          count: totals.knownPaidCallEstimate,
        }),
        copy(LANG_KEYS.TERM_NOTICE_IMPACT_LINEAGE, {
          count: impact.artifacts.filter((artifact) => artifact.provenance === 'unknown').length,
        }),
      ].join(' ');
    }
    if (phase === 4) {
      const inventory = deletionInventoryOf(preview, language);
      if (!inventory) return '';
      const found = inventory.found.map(({ enumerated, label }) => `${enumerated} ${label}`).join(', ');
      return [
        copy(dialog ? LANG_KEYS.TERM_NOTICE_INVENTORY_DETAIL : LANG_KEYS.TERM_NOTICE_INVENTORY, {
          total: inventory.totalEnumerated,
          kinds: inventory.found.length,
          found: found ? (language === 'eng' ? `: ${found}` : ` (${found})`) : '',
        }),
        ...(inventory.notInventoried.length
          ? [
              copy(LANG_KEYS.TERM_NOTICE_INVENTORY_UNKNOWN, {
                items: inventory.notInventoried.map(({ label }) => label).join(', '),
              }),
              copy(LANG_KEYS.TERM_NOTICE_INVENTORY_CACHE),
            ]
          : [copy(LANG_KEYS.TERM_MANAGER_ALL_LOADED).trimStart()]),
      ].join(' ');
    }
    if (phase === 6) {
      if (!legacy) return dialog ? '' : copy(LANG_KEYS.TERM_NOTICE_LEGACY_NONE);
      const scopes = legacy.scopes.map((scope) =>
        copy(LANG_KEYS.TERM_NOTICE_LEGACY_SCOPE, {
          type:
            language === 'eng'
              ? scope.scopeType
              : copy(scope.scopeType === 'character' ? LANG_KEYS.TERM_SCOPE_CHARACTER : LANG_KEYS.TERM_SCOPE_SESSION),
          id: scope.scopeId,
          rows: scope.legacyIndexRecordCount,
          sources: scope.legacySourceCount,
          deactivated: scope.deactivatedIndexRecordCount,
          before: scope.preDeletionTermMapHash,
          after: scope.postDeletionTermMapHash,
        }),
      );
      return [
        ...(dialog
          ? [copy(LANG_KEYS.TERM_NOTICE_LEGACY_POLICY_DETAIL)]
          : [
              copy(LANG_KEYS.TERM_NOTICE_LEGACY_POLICY, { rows: legacy.totalLegacyIndexRecords }),
              copy(LANG_KEYS.TERM_NOTICE_LEGACY_COUNTS, {
                deactivated: legacy.totalDeactivatedIndexRecords,
                sources: legacy.totalRegenerationSources,
              }),
            ]),
        copy(LANG_KEYS.TERM_NOTICE_LEGACY_UNTOUCHED),
        copy(LANG_KEYS.TERM_NOTICE_LEGACY_DETAIL, { scopes: scopes.join('. ') }),
        copy(LANG_KEYS.TERM_NOTICE_LEGACY_HASH),
      ].join(' ');
    }

    const rows = preview.groups.find((group) => group.group === 'embedding_index_deactivate')?.updateCount ?? 0;
    const sources = preview.totals.expectedIndexRebuildEmbeddingCalls;
    const { regenerate, targeted_reembed, invalidate } = totals.byDisposition;
    const deferred = Math.max(0, regenerate + targeted_reembed + invalidate - rows);
    return [
      copy(
        rows
          ? dialog
            ? LANG_KEYS.TERM_NOTICE_EXEC_ROWS_DETAIL
            : LANG_KEYS.TERM_NOTICE_EXEC_ROWS
          : dialog
            ? LANG_KEYS.TERM_NOTICE_EXEC_ZERO_DETAIL
            : LANG_KEYS.TERM_NOTICE_EXEC_ZERO,
        { rows },
      ),
      ...(dialog && !sources
        ? []
        : [
            copy(
              sources
                ? dialog
                  ? LANG_KEYS.TERM_NOTICE_EXEC_REBUILD_DETAIL
                  : LANG_KEYS.TERM_NOTICE_EXEC_REBUILD
                : LANG_KEYS.TERM_NOTICE_EXEC_NO_REBUILD,
              { sources },
            ),
          ]),
      copy(deferred ? LANG_KEYS.TERM_NOTICE_EXEC_DEFERRED : LANG_KEYS.TERM_NOTICE_EXEC_NO_DEFERRED, {
        count: deferred,
      }),
      copy(LANG_KEYS.TERM_NOTICE_EXEC_UNTOUCHED),
      ...(dialog && !sources && !preview.totals.paidEmbeddingCallsFullyKnown
        ? []
        : [
            copy(
              sources
                ? dialog
                  ? LANG_KEYS.TERM_NOTICE_EXEC_COST_DETAIL
                  : LANG_KEYS.TERM_NOTICE_EXEC_COST
                : LANG_KEYS.TERM_NOTICE_EXEC_COST_ZERO,
              { sources },
            ),
          ]),
      ...(dialog || preview.totals.paidEmbeddingCallsFullyKnown ? [] : [copy(LANG_KEYS.TERM_NOTICE_EXEC_COST_FLOOR)]),
    ].join(' ');
  };

  for (const phase of [2, 6, 5, 4]) {
    const original = parts('eng', phase);
    if (original && preview.warnings.includes(original)) {
      const detail = parts(lang, phase, true);
      notices.set(original, { phase, text: parts(lang, phase), ...(detail ? { detail } : {}) });
    }
  }
  return notices;
};

export const summarizePreview = (preview: TermChangePreview, lang?: LangCode): TermPreviewSummary => {
  const deletionNotices = deletionNoticesFor(preview, lang);
  const changing = preview.groups
    .filter((group) => group.updateCount > 0 && group.applicable)
    .map((group) => rowOf(group, lang));
  const reportedOnly = preview.groups
    .filter((group) => group.updateCount > 0 && !group.applicable)
    .map((group) => rowOf(group, lang));
  const untouched = preview.groups.filter((group) => group.updateCount === 0).map((group) => rowOf(group, lang));
  const created = preview.totals.termRowsCreated;
  return {
    headline: headlineFor(preview, created, lang),
    changing,
    reportedOnly,
    untouched,
    blocking: preview.blocked.map((line) => localizePlanNotice(line, lang)),
    warnings: preview.warnings.map((line) => deletionNotices.get(line)?.text ?? localizePlanNotice(line, lang)),
    deletionNotices,
    paidCallNotice: paidCallNoticeFor(preview, lang),
    totalUpdates: preview.totals.termRows + preview.totals.fieldUpdates + preview.totals.metadataOnlyEmbeddingRows,
    deletionInventory: deletionInventoryOf(preview, lang),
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

const headlineFor = (preview: TermChangePreview, created: number, lang: LangCode = 'eng'): string => {
  const params = {
    term: preview.koreanTerm,
    duplicate: preview.duplicateKoreanTerm ?? '',
    spelling: preview.toEnglishTerm ?? '',
  };
  const key =
    preview.operation === 'delete'
      ? LANG_KEYS.TERM_MANAGER_HEAD_DELETE
      : preview.operation === 'merge'
        ? LANG_KEYS.TERM_MANAGER_HEAD_MERGE
        : preview.operation === 'create'
          ? created > 0
            ? LANG_KEYS.TERM_MANAGER_HEAD_CREATE
            : LANG_KEYS.TERM_MANAGER_HEAD_EXISTING
          : LANG_KEYS.TERM_MANAGER_HEAD_CORRECT;
  return formatLang(key, params, lang);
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
    fence === 'blocked' && preview
      ? localizePlanNotice(preview.blocked[0]!, lang)
      : formatLang(APPLY_FENCE_KEYS[fence], undefined, lang);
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
      {
        groups: result.appliedGroups
          .map(
            (group) =>
              `${group.updates} ${GROUP_TITLE_KEYS[group.group] ? formatLang(GROUP_TITLE_KEYS[group.group], undefined, lang) : group.group}`,
          )
          .join(', '),
      },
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
