/**
 * Canonical term management contracts.
 *
 * A canonical term is the single authoritative English spelling for a Korean proper noun. A
 * spelling correction (for example `SampleTermOld` -> `SampleTerm`) is a *replacement* of the canonical
 * value, never an additional active alias: the term row keeps `initialTerm` as the immutable
 * first LLM suggestion (history), and `englishTerm` becomes the new canonical spelling. Nothing in
 * this module ever registers a superseded spelling as a lookup alias.
 *
 * Every contract here is Zod so the HTTP boundary, the migration CLI, and the planner all validate
 * the same shape.
 */
import { z } from 'zod';

import { METADATA_TYPES } from '../../config/constants.js';
import type {
  TermDeletionImpact,
  TermDeletionImpactTotals,
  TermDeletionInventory,
  TermDeletionLegacyPropagation,
} from './termDeletionImpact.type.js';

export const TERM_CHANGE_OPERATIONS = ['correct', 'create', 'merge', 'delete'] as const;
export type TermChangeOperation = (typeof TERM_CHANGE_OPERATIONS)[number];

export const TERM_CHANGE_PLAN_VERSION = 1;

/**
 * Groups are the unit a reviewer reads and confirms. Order is stable so preview rendering and
 * `planId` hashing are deterministic.
 */
export const TERM_CHANGE_GROUPS = [
  'term_rows',
  'chat_turn_derived',
  'chat_turn_authoritative_text',
  'recap_flags',
  'recap_content',
  'recap_authoritative_summary',
  'embedding_metadata',
  'embedding_content',
  // Phase 5, `delete` only. The retrieval-facing half of the impact executor: an index row whose
  // recorded lineage proves it was projected from a generated field built with the mapping this delete
  // removes is taken out of retrieval by deactivating it. Deactivation is reversible and costs no
  // provider call.
  //
  // Phase 6 widens the evidence that opens this group. It no longer requires recorded lineage: a
  // derived index row in a scope whose term map this delete changes is *also* eligible, because the
  // row's generator consumes that map and its input therefore moved. That is weaker proof than a
  // recorded term id, so it is still deactivation rather than rewriting, and the replacement is
  // regenerated from the authoritative source rather than edited.
  'embedding_index_deactivate',
  // Phase 6, `delete` only. The parent sources whose derived index rows were deactivated, queued for
  // deterministic regeneration from the authoritative source plus the post-delete term map. Separate
  // from the group above because it runs *after* the delete commits, through the durable queue, so a
  // crash mid-regeneration leaves the row inactive (stale output stays unavailable) rather than
  // half-restored.
  'embedding_index_regenerate',
  'lore_derived',
  'pending_jobs',
] as const;
export type TermChangeGroup = (typeof TERM_CHANGE_GROUPS)[number];

/** How a text value is rewritten. The two modes are deliberately not interchangeable. */
export const TERM_REPLACEMENT_KINDS = ['prose', 'token'] as const;
export type TermReplacementKind = (typeof TERM_REPLACEMENT_KINDS)[number];

export const TERM_REPLACEMENT_ORIGINS = ['canonical', 'noncanonical_variant'] as const;
export type TermReplacementOrigin = (typeof TERM_REPLACEMENT_ORIGINS)[number];

const termText = z.string().trim().min(1).max(200);

/**
 * A canonical English spelling is a proper noun, not a sentence. Control characters and line breaks
 * are rejected outright because they would break the `snake_case` flag and `type:name` token forms
 * the replacer writes, and would make a stored spelling indistinguishable from surrounding prose in
 * a review sample.
 */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const canonicalEnglishSpelling = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => !CONTROL_CHARACTERS.test(value), {
    message: 'canonicalEnglishTerm must not contain control characters or line breaks.',
  });

const termChangeBaseShape = {
  characterId: termText,
  koreanTerm: z.string().trim().min(1).max(80),
  /** Required for `correct`, `create` and `merge`; the new canonical English spelling. */
  canonicalEnglishTerm: canonicalEnglishSpelling.optional(),
  /** The losing row for `merge`. Its own English value is replaced by `canonicalEnglishTerm`. */
  duplicateKoreanTerm: z.string().trim().min(1).max(80).optional(),
  reason: z.string().trim().max(500).optional(),
  /**
   * Session-scoped rows for the same Korean term. A character is the propagation unit, so leaving
   * this on avoids a partially corrected character.
   */
  includeSessionScopes: z.boolean().default(true),
  /**
   * Lores and histories are character-authored baseline. They are reported but never written
   * unless explicitly requested, because rewriting authored lore is not a spelling correction.
   */
  includeLore: z.boolean().default(false),
  /**
   * Raw conversation entries and imported Rofan episode summaries are authoritative source text.
   * They are reported so a reviewer can judge them, and never written by default.
   */
  includeAuthoritativeSourceText: z.boolean().default(false),
  /**
   * Recap content is the authoritative text of its embedding row, so changing it invalidates the
   * vector. Apply refuses to touch recap content unless the reviewer accepts the paid re-embed.
   */
  allowPaidReembed: z.boolean().default(false),
  /**
   * Hard ceiling on expected paid embedding calls. Apply is refused when the plan needs more, so a
   * reviewed plan can never silently turn into a larger bill.
   */
  maxPaidEmbeddingCalls: z.number().int().min(0).max(10_000).default(0),
  /**
   * Hard ceiling on how many generated values the plan may rewrite.
   *
   * The spelling rules are deliberately general, which means a canonical term that is one edit away
   * from an ordinary English word (`Hunter`/`hunger`) can propose replacing that word across a whole
   * character. The plan shows samples and a reviewer sees them, but a wrong confirmation should not
   * be able to rewrite thousands of rows, so the size of the write is fenced explicitly.
   */
  maxFieldUpdates: z.number().int().min(0).max(1_000_000).default(500),
  /**
   * `delete` only: the reviewer states that this Korean term is an ordinary noun or setting
   * vocabulary that was never a proper name, so the occurrences of its English form in generated
   * text are ordinary words rather than an unresolved name.
   *
   * Without this, a `delete` is refused whenever generated data still contains the spelling, which is
   * correct for a proper noun and makes an ordinary-noun false positive permanently undeletable:
   * production `샘플단어`/Sample Word had 18 generated occurrences, so there was no operation that could
   * ever remove it. Setting it does not rewrite those occurrences — deleting the row is enough,
   * because the prose was never wrong — and the plan still reports them.
   */
  confirmNotAProperNoun: z.boolean().default(false),
};

export const termChangeRequestSchema = z
  .object({ operation: z.enum(TERM_CHANGE_OPERATIONS).default('correct'), ...termChangeBaseShape })
  .superRefine((value, ctx) => {
    if (value.operation !== 'delete' && !value.canonicalEnglishTerm) {
      ctx.addIssue({
        code: 'custom',
        path: ['canonicalEnglishTerm'],
        message: 'canonicalEnglishTerm is required for correct, create and merge operations.',
      });
    }
    if (value.operation === 'merge' && !value.duplicateKoreanTerm) {
      ctx.addIssue({
        code: 'custom',
        path: ['duplicateKoreanTerm'],
        message: 'duplicateKoreanTerm is required for a merge.',
      });
    }
    if (value.operation === 'merge' && value.duplicateKoreanTerm === value.koreanTerm) {
      ctx.addIssue({
        code: 'custom',
        path: ['duplicateKoreanTerm'],
        message: 'duplicateKoreanTerm must differ from koreanTerm.',
      });
    }
    // `create` is an upsert, so it never carries a merge target: accepting one would be ambiguous
    // about which row is the duplicate.
    if (value.operation === 'create' && value.duplicateKoreanTerm) {
      ctx.addIssue({
        code: 'custom',
        path: ['duplicateKoreanTerm'],
        message: 'duplicateKoreanTerm is not used by a create. Use the merge operation to resolve a duplicate.',
      });
    }
    if (
      value.operation !== 'delete' &&
      value.canonicalEnglishTerm &&
      value.canonicalEnglishTerm.toLowerCase() === value.koreanTerm.toLowerCase()
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['canonicalEnglishTerm'],
        message: 'canonicalEnglishTerm must differ from koreanTerm.',
      });
    }
    if (value.operation !== 'delete' && value.confirmNotAProperNoun) {
      ctx.addIssue({
        code: 'custom',
        path: ['confirmNotAProperNoun'],
        message: 'confirmNotAProperNoun only applies to a delete.',
      });
    }
    // A delete has no replacement spelling, so a `canonicalEnglishTerm` on one is not merely redundant.
    //
    // It is refused outright rather than ignored, because the planner uses it as the snapshot prefilter
    // seed. Accepting a spelling that is then discarded would let a preview and an apply disagree about
    // which rows a delete even looks at, and the plan digest would then trip on a plan the reviewer
    // never saw. An absent field keeps the delete's snapshot a function of stored data alone.
    if (value.operation === 'delete' && value.canonicalEnglishTerm !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['canonicalEnglishTerm'],
        message:
          'canonicalEnglishTerm is not used by a delete. A delete removes the row and chooses no replacement spelling.',
      });
    }
  });
export type TermChangeRequest = z.infer<typeof termChangeRequestSchema>;

/**
 * The confirmation a reviewer must echo back. `planId` is a digest of the exact plan they read, so
 * any drift between preview and apply is rejected instead of silently applied.
 *
 * `canonicalEnglishTerm` is the reviewed replacement spelling, so it is required for `correct`,
 * `create` and `merge`. It is **not** required for a `delete`: a delete chooses no replacement, and a
 * non-empty echo of one is not something a reviewer can actually read off the plan they approved
 * (`toEnglishTerm` is absent). Requiring it made the Term Manager's delete impossible to apply over
 * HTTP, because the only value a client could send was `''`, which this schema rejected before the
 * plan was ever reached. The requirement is now enforced per operation in
 * {@link applyTermChangeRequestSchema} instead of unconditionally here.
 */
export const termChangeConfirmationSchema = z.object({
  apply: z.literal(true),
  planId: z.string().regex(/^[0-9a-f]{16,64}$/),
  characterId: termText,
  koreanTerm: z.string().trim().min(1).max(80),
  canonicalEnglishTerm: canonicalEnglishSpelling.optional(),
});
export type TermChangeConfirmation = z.infer<typeof termChangeConfirmationSchema>;

/**
 * An apply is a preview request plus the reviewer's confirmation.
 *
 * The replacement spelling is validated per operation rather than unconditionally: it is required for
 * `correct`, `create` and `merge`, and **forbidden** for a `delete`, which removes a row without
 * choosing a replacement. Both directions come from re-running {@link termChangeRequestSchema} on the
 * echoed values, so the apply can never carry a request the preview endpoint would have rejected.
 */
export const applyTermChangeRequestSchema = z
  .object({ operation: z.enum(TERM_CHANGE_OPERATIONS).default('correct'), ...termChangeBaseShape })
  .and(termChangeConfirmationSchema)
  .superRefine((value, ctx) => {
    const parsed = termChangeRequestSchema.safeParse({
      operation: value.operation,
      characterId: value.characterId,
      koreanTerm: value.koreanTerm,
      canonicalEnglishTerm: value.canonicalEnglishTerm,
      duplicateKoreanTerm: value.duplicateKoreanTerm,
      reason: value.reason,
      includeSessionScopes: value.includeSessionScopes,
      includeLore: value.includeLore,
      includeAuthoritativeSourceText: value.includeAuthoritativeSourceText,
      allowPaidReembed: value.allowPaidReembed,
      maxPaidEmbeddingCalls: value.maxPaidEmbeddingCalls,
      maxFieldUpdates: value.maxFieldUpdates,
      confirmNotAProperNoun: value.confirmNotAProperNoun,
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
      }
    }
  });
export type ApplyTermChangeRequest = z.infer<typeof applyTermChangeRequestSchema>;

export interface TermChangeReplacement {
  /** The spelling currently present in the data. */
  from: string;
  /** The canonical spelling it is replaced with. */
  to: string;
  origin: TermReplacementOrigin;
}

export interface TermChangeAffectedScope {
  termId: string;
  type: typeof METADATA_TYPES.CHARACTER | typeof METADATA_TYPES.SESSION;
  scopeId: string;
  /** Absent for a row the plan will create: it does not exist yet. */
  currentEnglishTerm?: string | null;
  /** Optimistic version fence: the row is only written when it still carries this timestamp. */
  updatedAt: string;
  /**
   * `create` means the row does not exist yet and the plan will insert it. The fence for that case is
   * the absence of the row, checked by PostgreSQL at write time rather than by a timestamp.
   */
  action: 'create' | 'update' | 'delete' | 'keep';
}

export interface TermChangeFieldSample {
  targetId: string;
  field: string;
  before: string;
  after: string;
  matched: string;
}

export interface TermChangeGroupPreview {
  group: TermChangeGroup;
  title: string;
  description: string;
  /** False when an option excluded the group; `skipReason` then says why. */
  applicable: boolean;
  skipReason?: string;
  replacementKind: TermReplacementKind;
  updateCount: number;
  samples: TermChangeFieldSample[];
  /** True when applying this group invalidates authoritative embedding content. */
  requiresPaidReembed: boolean;
  /** True when the group rewrites authoritative source text or deletes rows. */
  destructive: boolean;
}

export interface TermChangeTotals {
  termRows: number;
  termRowsCreated: number;
  termRowsDeleted: number;
  fieldUpdates: number;
  metadataOnlyEmbeddingRows: number;
  contentChangedEmbeddingRows: number;
  /**
   * Expected paid embedding **provider requests** this plan will cause, and never a per-row figure: a
   * rebuild batches every row it re-projects for one parent into a single request, so a parent with a
   * dozen derived index rows costs one call, not twelve.
   *
   * Two sources, and they are not interchangeable:
   *
   * - `contentChangedEmbeddingRows` — one request each, for a vector whose authoritative embedded text
   *   this plan replaces. Only a non-delete operation produces these.
   * - {@link TermChangeTotals.expectedIndexRebuildEmbeddingCalls} — the `delete` path's legacy rebuild
   *   jobs, which re-embed each deactivated row's parent. A delete's own `embedding_reembed` count is
   *   always 0, so counting only that would report **0 paid calls for a delete that will spend them** —
   *   the false zero this field exists to remove.
   *
   * Expected, not a ceiling: a rebuild whose parent moved, or whose projection is now empty, makes no
   * call at all, while a rebuild that fails is retried by the durable queue and each attempt costs one
   * more. It is never a gate. A confirmed delete authorizes these calls outright, so there is no
   * `allowPaidReembed`/`maxPaidEmbeddingCalls` fence on this path — see
   * {@link TermChangeTotals.paidEmbeddingCallsFullyKnown} for the case where even the expectation is unknown.
   */
  expectedPaidEmbeddingCalls: number;
  /**
   * `delete` only: the legacy index rebuild jobs this plan queues, which is exactly the number of
   * provider requests their first attempts will make (one batched request per parent source). Zero for
   * every other operation, and zero for a delete that deactivates nothing or whose parents the snapshot
   * could not resolve.
   */
  expectedIndexRebuildEmbeddingCalls: number;
  /**
   * Whether {@link TermChangeTotals.expectedPaidEmbeddingCalls} covers everything this operation can cost.
   *
   * `false` means the count is a floor, not a total: the snapshot was never given the artifact kind that
   * would have revealed more paid work, so the honest statement is "at least this many" rather than
   * "this many". A preview must not collapse the two — an un-queried kind is unknown, never zero, which
   * is the same rule Phase 4's inventory exists to protect.
   */
  paidEmbeddingCallsFullyKnown: boolean;
}

export interface TermChangePreview {
  planVersion: number;
  planId: string;
  createdAt: string;
  characterId: string;
  operation: TermChangeOperation;
  koreanTerm: string;
  duplicateKoreanTerm?: string;
  /**
   * `delete` only, echoed into the plan. Present here so the digest and the apply-time confirmation
   * can both prove the reviewer saw a plan built with this exact flag, rather than one that was
   * blocked because the flag was absent.
   */
  confirmNotAProperNoun?: boolean;
  /** Distinct canonical values currently stored for this Korean term across scopes. */
  fromEnglishTerms: string[];
  toEnglishTerm?: string | null;
  affectedScopes: TermChangeAffectedScope[];
  replacements: TermChangeReplacement[];
  groups: TermChangeGroupPreview[];
  totals: TermChangeTotals;
  /** Non-empty means apply is refused. */
  blocked: string[];
  /** Non-fatal consequences a reviewer should know about before confirming. */
  warnings: string[];
  /**
   * `delete` only: the per-artifact impact classification, Phase 2 of the deletion-hardening checklist.
   *
   * Optional and advisory. It is deliberately **outside** `planId`, because it describes what a reviewer
   * ought to think about rather than what will be written; a plan's digest must keep covering only the
   * mutations, so adding a classification can never invalidate a plan someone already reviewed.
   *
   * Phase 2 classifies and reports. It executes nothing: no disposition here is acted on until the
   * Phase 6 executor and the Phase 7 cleanup exist.
   *
   * Phase 4 adds `inventory`, a per-kind count of what the preview actually enumerated. It exists
   * because a kind nothing counts is a kind nothing sees: index records kept scoring keyword hits and
   * enrichment cache lines kept forcing paid regeneration long after a delete, precisely because no
   * preview ever mentioned them. `inventory` is also outside `planId` for the same reason the
   * classification is.
   */
  deletionImpact?: {
    artifacts: TermDeletionImpact[];
    totals: TermDeletionImpactTotals;
    /** Phase 4. Absent only where Phase 4 does not run, i.e. never on a delete preview. */
    inventory?: TermDeletionInventory;
    /**
     * Phase 6. What the delete does to derived artifacts that carry **no** per-term lineage.
     *
     * Present only when the delete actually reaches such a row, so an absent section means "no
     * legacy artifact was in reach" rather than "the legacy path did not run". The scope hashes are
     * recorded here so the next delete of a term in the same scope has real lineage to compare
     * against instead of guessing.
     */
    legacyPropagation?: TermDeletionLegacyPropagation;
  };
}

export interface TermChangeApplyResult {
  planId: string;
  appliedAt: string;
  characterId: string;
  operation: TermChangeOperation;
  koreanTerm: string;
  toEnglishTerm?: string | null;
  appliedGroups: { group: TermChangeGroup; updates: number }[];
  /** Recap sources whose embedding content changed and were queued for regeneration. */
  reembedQueued: string[];
  /**
   * Phase 6. Durable rebuild jobs that are outstanding for parent sources whose derived index rows a delete
   * deactivated.
   *
   * Queued rather than run inline, and always after the delete's own transaction committed, so a stale row
   * is out of retrieval before its replacement is built. Reported as an outcome rather than requested as an
   * approval: the reviewer's single confirmation of the delete already authorizes the embedding calls these
   * jobs make.
   *
   * Truthful by construction: a job whose exact work already completed is **not** in this list, and an
   * exhausted job is retried rather than reported as newly queued. See `indexRebuildAlreadyCompleted`.
   */
  indexRebuildQueued?: string[];
  /**
   * Phase 6. Rebuild jobs that were deliberately **not** re-queued because this exact work had already
   * completed — the replay of an interrupted apply, or a recovery run that found its own job already done.
   *
   * Reported separately rather than folded into `indexRebuildQueued` because "queued" is a claim that work
   * will run, and reporting an already-finished job as queued would be a claim that never becomes true.
   */
  indexRebuildAlreadyCompleted?: string[];
  /** Post-apply verification counts. `remainingStaleOccurrences` must be 0 for an applied plan. */
  verification: {
    termRowsUpdated: number;
    fieldUpdates: number;
    remainingStaleOccurrences: number;
  };
}

/** The read-only inventory the term manager screen lists. */
export interface CharacterTermAudit {
  characterId: string;
  generatedAt: string;
  scannedChatTurns: number;
  scannedRecaps: number;
  terms: Array<{
    koreanTerm: string;
    storedSpellings: string[];
    noncanonicalVariants: Array<{ variant: string; canonical: string }>;
  }>;
}
