/**
 * Canonical-term deletion impact contract.
 *
 * `delete` removes a canonical row and currently reports nothing about the artifacts that might be
 * affected. Phase 2 of the deletion-hardening checklist makes that impact a first-class, runtime
 * validated value so later phases can select behaviour from it instead of each re-deriving causation.
 *
 * Two rules govern everything below.
 *
 * **String occurrence is never causation.** A field containing the term's English spelling is not
 * evidence that the term produced it: `샘플단어`/Sample Word appearing in a summary is ordinary prose, and
 * the whole reason this deletion path exists is that such a row was admitted by mistake. So a
 * disposition is justified by the artifact *kind* (a source-of-truth record is preserved) or by
 * **recorded lineage** (this artifact names the deleted term as an input), never by matching text.
 *
 * **Missing lineage is `unknown`, never silent.** An artifact with no recorded lineage classifies as
 * `review_required` with `unknown` cost. It is never deleted, never rewritten, and never silently
 * preserved-and-forgotten: `review_required` is the honest state, and the zero-versus-unknown cost
 * distinction is carried explicitly so a reviewer is never told a cost is zero when nobody knows it.
 *
 * This module is contract only. It classifies nothing, executes nothing, and calls no provider. The
 * pure classifier lives in `server/service/termChange/termDeletionImpact.ts`, and the phases that
 * actually *act* on a disposition are Phases 6 and 7 and do not exist yet.
 */
import { z } from 'zod';

/**
 * What kind of thing this is.
 *
 * The authoritative kinds are the record of what was actually said or imported, and are never a target
 * of a deletion no matter what their text contains.
 */
export const TERM_DELETION_ARTIFACT_KINDS = [
  'canonical_term_row',
  'chat_turn_authoritative_text',
  'chat_turn_derived',
  'recap_authoritative_summary',
  'recap_flags',
  'recap_content',
  'lore_authored',
  'historical_audit',
  'embedding_metadata',
  'embedding_vector',
  // Phase 4: the derived index projection (`memory_embeddings` rows whose `contentType` is a KEYWORD /
  // TOPIC / ENTITY / ACTION / FLAG / RELATIONSHIP_SHIFT / RECAP_FLAG index type). These are what
  // `keywordList`/`entityList`/`flagList` are reconstructed from, and `buildKeywordSearchSql` groups by
  // `source_id` with no `contentType` filter, so an index row is a live retrieval input that a delete
  // otherwise leaves behind unseen.
  'embedding_index_record',
  // Phase 4: one append-only enrichment-cache line, whose key embeds the term-map hash. Removing a term
  // changes that hash, so the line becomes unreachable and the session regenerates on its next pass.
  'enrichment_cache_entry',
  'pending_job',
] as const;
export type TermDeletionImpactArtifactKind = (typeof TERM_DELETION_ARTIFACT_KINDS)[number];

/**
 * How the disposition was justified.
 *
 * `unknown` means nothing provable was available. It is deliberately not a synonym for "safe": a
 * `preserve` justified by `unknown` means "we have no reason to touch it", and a `review_required`
 * justified by `unknown` means "we cannot tell, so a human must". The disposition carries the
 * decision; this carries the honesty about how it was reached.
 */
/**
 * Phase 6 adds `scope_generator_derived`, which sits deliberately **between** the two existing
 * values rather than beside them.
 *
 * `demonstrably_term_derived` means a row recorded *which term produced it*. That is the strongest
 * evidence and nothing short of it should ever write. But no production row records it, so a delete
 * gated only on it acts on nothing — which is the honest Phase 5 output and also an unhelpful one.
 *
 * `scope_generator_derived` is the weaker, still non-textual proof: the artifact was produced by a
 * generator that consumes its scope's canonical term map, and this delete changes that map. It does
 * **not** claim the deleted term produced this particular token — a keyword row holding `sample_word`
 * is still a correct keyword. What it proves is that the artifact's *generator input* moved, which is
 * exactly the condition under which a projection must be re-derived rather than trusted.
 *
 * It is a distinct value rather than a widened `demonstrably_term_derived` because conflating them
 * would let a reviewer read "we know this term made this token" on a row where we only know the
 * generator's inputs changed. Every executor that writes requires its own stated evidence level.
 */
export const TERM_DELETION_PROVENANCE_CONFIDENCE = [
  'authoritative_source',
  'demonstrably_term_derived',
  'scope_generator_derived',
  'unknown',
] as const;
export type TermDeletionProvenanceConfidence = (typeof TERM_DELETION_PROVENANCE_CONFIDENCE)[number];

/**
 * What should happen to this artifact.
 *
 * `preserve` — leave byte-for-byte alone. `invalidate` — the stored value stops being trustworthy and
 * a metadata-only fix replaces it, with no provider call. `regenerate` — a derived document must be
 * rebuilt because an input changed. `targeted_reembed` — exactly one vector for one source must be
 * recomputed. `review_required` — a human decides; nothing may be done automatically.
 * `blocked` — the artifact forbids the change outright.
 */
export const TERM_DELETION_DISPOSITIONS = [
  'preserve',
  'invalidate',
  'regenerate',
  'targeted_reembed',
  'review_required',
  'blocked',
] as const;
export type TermDeletionDisposition = (typeof TERM_DELETION_DISPOSITIONS)[number];

/** Tri-state change flags. `unknown` is required: a boolean would claim more than we know. */
export const TERM_DELETION_CHANGE_STATES = ['unchanged', 'changes', 'unknown'] as const;
export type TermDeletionChangeState = (typeof TERM_DELETION_CHANGE_STATES)[number];

/**
 * Whether the paid-call estimate is the whole cost.
 *
 * `exact` means the classifier can prove this artifact's provider cost is exactly `paidCallEstimate` —
 * either provably nothing, or exactly one recomputed vector. `unknown` means the estimate is only a
 * lower bound and a provider call may still be required, which is the honest state whenever nobody
 * recorded whether an input moved.
 *
 * These are deliberately not collapsed into a single "cost" number. A preview that printed
 * "0 provider calls" while most artifacts were `unknown` would be lying, and the reviewer's protection
 * against that is this field plus `termDeletionImpactTotalsSchema.costIsFullyKnown`.
 */
export const TERM_DELETION_COST_CONFIDENCE = ['exact', 'unknown'] as const;
export type TermDeletionCostConfidence = (typeof TERM_DELETION_COST_CONFIDENCE)[number];

/**
 * Recorded lineage for one artifact.
 *
 * Phase 2 only *reads* this; Phase 5 is what persists it. Every field is optional because in practice
 * today no row carries it, and the classifier's behaviour on its absence is the point.
 */
export const termDeletionLineageSchema = z.object({
  /** Term row IDs this artifact was generated from. */
  appliedTermIds: z.array(z.string().min(1)).default([]),
  /** Hash of the exact input the artifact was generated from, when one was recorded. */
  inputHash: z.string().min(1).optional(),
  /**
   * `enrichment_cache_entry` only: the `termMapHash` this cache line was written under.
   *
   * This is the one lineage field a row in production *does* already carry, because
   * `computeEnrichmentCacheKey` embeds it. It is what makes an orphaned cache line provable rather than
   * inferred: the line recorded the exact term map it was generated from, so comparing that hash against
   * the post-deletion hash proves the key can never be hit again.
   */
  termMapHash: z.string().min(1).optional(),
});
export type TermDeletionLineage = z.infer<typeof termDeletionLineageSchema>;

export const termDeletionImpactSchema = z
  .object({
    kind: z.enum(TERM_DELETION_ARTIFACT_KINDS),
    /** Stable identity of the artifact within its kind. */
    artifactId: z.string().min(1),
    /** Character or session the artifact belongs to, when it has one. */
    scopeId: z.string().min(1).optional(),
    provenance: z.enum(TERM_DELETION_PROVENANCE_CONFIDENCE),
    disposition: z.enum(TERM_DELETION_DISPOSITIONS),
    /** Why this disposition, in one sentence a reviewer can check. */
    reason: z.string().min(1).max(500),
    contentChange: z.enum(TERM_DELETION_CHANGE_STATES),
    metadataChange: z.enum(TERM_DELETION_CHANGE_STATES),
    vectorChange: z.enum(TERM_DELETION_CHANGE_STATES),
    /** Provider calls this artifact would need. Exactly 0 or 1; never an invented larger number. */
    paidCallEstimate: z.number().int().min(0).max(1),
    costConfidence: z.enum(TERM_DELETION_COST_CONFIDENCE),
    /** True when applying this disposition requires an explicit paid-call ceiling, as re-embed does. */
    requiresPaidApproval: z.boolean(),
  })
  .superRefine((value, ctx) => {
    // A targeted re-embed is the one disposition that spends money, so it must be the one disposition
    // that is fenced by a ceiling. Deriving this rather than trusting the caller is what stops a
    // classification from quietly becoming an unbilled provider call.
    if (value.disposition === 'targeted_reembed' && !value.requiresPaidApproval) {
      ctx.addIssue({
        code: 'custom',
        path: ['requiresPaidApproval'],
        message: 'A targeted re-embed must require explicit paid-call approval.',
      });
    }
    if (value.paidCallEstimate > 0 && !value.requiresPaidApproval) {
      ctx.addIssue({
        code: 'custom',
        path: ['requiresPaidApproval'],
        message: 'Any disposition with a paid call estimate must require explicit paid-call approval.',
      });
    }
    // A positive estimate is a claim that at least one provider call happens. Claiming that while also
    // saying the cost is unknown is incoherent, so the schema refuses the combination.
    if (value.paidCallEstimate > 0 && value.costConfidence !== 'exact') {
      ctx.addIssue({
        code: 'custom',
        path: ['costConfidence'],
        message: 'A positive paid call estimate cannot be paired with an unknown cost confidence.',
      });
    }
    // `exact` is a claim that nothing else will be spent. It cannot sit beside an unknown vector
    // outcome, because an unknown vector could turn out to need a re-embed nobody has counted.
    if (value.costConfidence === 'exact' && value.vectorChange === 'unknown') {
      ctx.addIssue({
        code: 'custom',
        path: ['costConfidence'],
        message: 'An unknown vector change cannot be paired with an exact cost confidence.',
      });
    }
    if (value.disposition === 'preserve' && value.vectorChange === 'changes') {
      ctx.addIssue({
        code: 'custom',
        path: ['disposition'],
        message: 'A preserved artifact cannot also declare that its vector changes.',
      });
    }
    // A blocked artifact is a refusal, so it has to say why in the reason rather than in a code a
    // reviewer would have to look up.
    if (value.disposition === 'blocked' && !/refus|must not|cannot/i.test(value.reason)) {
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'A blocked disposition must state the refusal in its reason.',
      });
    }
  });
export type TermDeletionImpact = z.infer<typeof termDeletionImpactSchema>;

/** Totals a preview shows, kept separate from the per-artifact list. */
export const termDeletionImpactTotalsSchema = z.object({
  byDisposition: z.record(z.enum(TERM_DELETION_DISPOSITIONS), z.number().int().min(0)),
  /** Sum of known paid call estimates. Only meaningful when `costIsFullyKnown`. */
  knownPaidCallEstimate: z.number().int().min(0),
  /**
   * False when any artifact's cost is `unknown`. A preview that says "0 calls" while some artifacts are
   * `review_required` would be lying, so the two are separate fields rather than one number.
   */
  costIsFullyKnown: z.boolean(),
  reviewRequiredCount: z.number().int().min(0),
});
export type TermDeletionImpactTotals = z.infer<typeof termDeletionImpactTotalsSchema>;

/**
 * How many rows of one artifact kind the preview actually enumerated.
 *
 * `enumerated` is a count of rows the preview *read and classified*, never of rows it inferred. A kind
 * with `enumerated: 0` therefore means "no such row exists in the loaded scope", which is a real and
 * useful statement — it is different from `loaded: false`, which means "this kind was never queried and
 * the count is unknown".
 *
 * The distinction is the point. A delete that silently reported 0 index records because the query was
 * never written would read as "there is nothing to clean up", which is the exact opposite of the truth.
 */
export const termDeletionInventoryEntrySchema = z.object({
  kind: z.enum(TERM_DELETION_ARTIFACT_KINDS),
  /** Rows of this kind the preview enumerated and classified. */
  enumerated: z.number().int().min(0),
  /** False when the snapshot never queried for this kind, so `enumerated` is not a statement about it. */
  loaded: z.boolean(),
  /** How many of the enumerated rows landed on each disposition. */
  byDisposition: z.record(z.enum(TERM_DELETION_DISPOSITIONS), z.number().int().min(0)),
  /** Provider calls this kind would need, counted only where the cost is exact. */
  knownPaidCallEstimate: z.number().int().min(0),
  /** False when any enumerated row of this kind has an unknown cost. */
  costIsFullyKnown: z.boolean(),
});
export type TermDeletionInventoryEntry = z.infer<typeof termDeletionInventoryEntrySchema>;

/**
 * The per-kind read-only artifact inventory a delete preview exposes.
 *
 * This is a count of what was *found*, not a plan of what will be done: Phase 4 executes nothing. Its
 * purpose is to make an invisible artifact kind impossible to overlook. Index records and enrichment
 * cache lines both kept scoring retrieval hits or forcing regeneration long after a delete, precisely
 * because nothing counted them.
 */
export const termDeletionInventorySchema = z.object({
  /** Every kind, always present, ordered as the artifact-kind list, so a missing entry is impossible. */
  entries: z.array(termDeletionInventoryEntrySchema).min(1),
  /** Rows enumerated across every kind. */
  totalEnumerated: z.number().int().min(0),
});
export type TermDeletionInventory = z.infer<typeof termDeletionInventorySchema>;

/**
 * Parses a classification list, dropping nothing and failing loudly.
 *
 * A malformed impact is a bug in the classifier, not something to silently skip: silently dropping a
 * row is exactly how an artifact stops being reviewed at all.
 */
export const parseTermDeletionImpacts = (value: unknown): TermDeletionImpact[] => {
  const parsed = z.array(termDeletionImpactSchema).safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `Invalid canonical term deletion impact: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return parsed.data;
};

/**
 * Phase 6: one scope whose derived artifacts a delete is about to rebuild.
 *
 * A "scope" is what a canonical term map is keyed by — a session, or the character every session
 * inherits. Recording the scope rather than the row is what makes the legacy path work at all: the
 * term map is the generator's input, so a scope is where a delete's effect is *known* to land even
 * when no individual row recorded which term produced it.
 */
export const termDeletionLegacyScopeSchema = z.object({
  /** The session id, or the character id for a character-scoped map. */
  scopeId: z.string().min(1),
  /** Whether this scope's map is the character's own or one session's merged view of it. */
  scopeType: z.enum(['character', 'session']),
  /**
   * The scope's term-map hash **before** this delete.
   *
   * Recorded so a future delete, an audit, or an operator can compare a row's lineage against the map
   * the row was actually generated under. Every value here is recomputed from the snapshot's own term
   * rows by mirroring `getExistingTermsForPrompt`, so it is arithmetic over stored data rather than a
   * claim.
   */
  preDeletionTermMapHash: z.string().min(1),
  /** The same map after this delete. Equality with the above means nothing about this scope moved. */
  postDeletionTermMapHash: z.string().min(1),
  /**
   * Derived index rows in this scope that carry no recorded `termMapHash` and are therefore reached
   * only by the legacy scope+generator rule.
   */
  legacyIndexRecordCount: z.number().int().min(0),
  /** Distinct parent sources (`source_type` + `source_id`) those rows belong to. */
  legacySourceCount: z.number().int().min(0),
  /** How many of those rows this plan actually deactivates. */
  deactivatedIndexRecordCount: z.number().int().min(0),
});
export type TermDeletionLegacyScope = z.infer<typeof termDeletionLegacyScopeSchema>;

/**
 * Phase 6's preview section: what a delete will do to artifacts that carry **no** per-term lineage.
 *
 * This exists because "no production row records that hash, so a real delete currently deactivates
 * nothing" was true and unhelpful. A delete still has to remove the obsolete canonical-term effect
 * from RAG for rows written before lineage existed, and this section is how the reviewer sees that
 * happening: the exact scope, the exact count, and the hash recorded so the next delete is precise.
 *
 * Outside `planId`, like the rest of `deletionImpact`: it describes the blast radius a reviewer is
 * consenting to, not a mutation list. The writes it describes are inside the digest.
 */
export const termDeletionLegacyPropagationSchema = z.object({
  /** Every scope whose term map this delete changes. Empty when nothing legacy is in reach. */
  scopes: z.array(termDeletionLegacyScopeSchema),
  /** Rows reached only by the legacy rule, across every scope. */
  totalLegacyIndexRecords: z.number().int().min(0),
  /** Rows this plan deactivates. */
  totalDeactivatedIndexRecords: z.number().int().min(0),
  /** Distinct parent sources queued for deterministic regeneration. */
  totalRegenerationSources: z.number().int().min(0),
  /**
   * True when a row's own value was read to decide its fate.
   *
   * Always false, and asserted rather than assumed: it is the single fact that would mean this path
   * had started guessing from string occurrence. It is reported so a reviewer can check the invariant
   * instead of trusting it.
   */
  readArtifactText: z.literal(false),
});
export type TermDeletionLegacyPropagation = z.infer<typeof termDeletionLegacyPropagationSchema>;
