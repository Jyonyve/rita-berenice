/**
 * Deterministic deletion-impact classifier.
 *
 * Phase 2 of the deletion-hardening checklist. Pure: no SQL, no clock, no randomness, no provider, and
 * it reads no text. Given the same candidates it returns the same classification, which is what makes
 * the preview reviewable and the later phases testable.
 *
 * ## The rule that shapes everything
 *
 * **String occurrence is never causation.** This classifier does not receive the artifact's text and
 * would refuse to use it. A field that contains the term's English spelling is not evidence that the
 * term produced it, because the entire reason `delete --confirm-not-a-proper-noun` exists is that
 * ordinary prose contains those spellings for reasons that have nothing to do with the term.
 * `샘플단어`/Sample Word in a summary is a correct sentence about a sample_word, not a corrupted name.
 *
 * So a disposition is justified by exactly two things:
 *
 * 1. **Artifact kind.** A source-of-truth record is preserved, full stop.
 * 2. **Recorded lineage.** `appliedTermIds` naming a deleted term proves derivation; `inputChanged`
 *    being explicitly `true` proves the input moved.
 *
 * Anything else is `unknown`, and an unknown artifact is `review_required`.
 */
import {
  TERM_DELETION_ARTIFACT_KINDS,
  type TermDeletionChangeState,
  type TermDeletionDisposition,
  type TermDeletionImpact,
  type TermDeletionProvenanceConfidence,
  type TermDeletionLineage,
  type TermDeletionImpactArtifactKind,
  type TermDeletionInventory,
} from '@rita-berenice/shared/domain';

/**
 * One artifact under consideration.
 *
 * `lineage` and `inputChanged` are the only inputs that can move an artifact off `unknown`. Both are
 * optional because Phase 5 has not persisted either yet, so in production today almost everything is
 * `unknown`. That is the correct output, not a gap in the classifier.
 */
export interface DeletionImpactCandidate {
  kind: TermDeletionImpactArtifactKind;
  artifactId: string;
  scopeId?: string;
  /** Recorded provenance. Absent means unknown. */
  lineage?: TermDeletionLineage;
  /**
   * Whether the artifact's recorded input differs from the post-deletion input. `undefined` means
   * nobody compared them, which is not the same as `false`.
   */
  inputChanged?: boolean;
  /**
   * `enrichment_cache_entry` only: the term-map hash the consuming session will have once this deletion
   * is applied.
   *
   * It lives on the candidate rather than on the context because it is a property of *this* artifact's
   * scope. A single delete routinely affects both a character scope and every session that inherits it, and
   * those scopes hash differently, so one context-wide value could only ever be right for one of them.
   * Resolving it per candidate is what makes the comparison honest instead of approximately right.
   *
   * Optional, and its absence is meaningful: there is nothing to compare a recorded hash against, so the
   * line stays `review_required`. It is omitted rather than defaulted because inventing a hash would turn
   * an unknown into a fabricated proof.
   */
  postDeletionTermMapHash?: string;
}

export interface DeletionImpactContext {
  /** Term row IDs being deleted. A lineage must name one of these to prove derivation. */
  deletedTermIds: readonly string[];
  /**
   * Phase 5. The term-map hash each scope has **right now**, keyed by the scope an artifact belongs to
   * (a session id, or the character id for a character-scoped artifact).
   *
   * This is what lets a recorded `lineage.termMapHash` prove derivation for an artifact that recorded no
   * `appliedTermIds`. It is provenance, not text, and the proof is exact equality: an artifact whose
   * recorded hash equals the pre-deletion hash of its own scope was generated from the precise term map
   * this delete is about to change. A recorded hash that matches nothing is not a weaker match, it is no
   * proof at all, and the artifact stays `review_required`.
   *
   * Optional because a scope whose hash cannot be recomputed must contribute nothing. Omitting a scope
   * rather than defaulting it would turn an absent hash into a fabricated one.
   */
  preDeletionTermMapHashes?: ReadonlyMap<string, string>;
  /** Previous session-first dictionaries whose recorded hash is still exact evidence for this deletion. */
  historicalPreDeletionTermMapHashes?: ReadonlyMap<string, string>;
  /**
   * Phase 6. The scopes whose term map this delete **provably changes**, keyed the same way.
   *
   * This is what reaches the legacy rows. A derived index row written before lineage existed records
   * nothing, so `appliedTermIds` and `termMapHash` are both absent and every proof above evaluates to
   * nothing. What is still true, and is enough to act on, is structural: the row was produced by a
   * generator that consumes its scope's term map, and this delete moves that map. So the row's generator
   * input changed, which is precisely when a *projection* must be re-derived rather than trusted.
   *
   * Membership must be established by comparing the scope's pre- and post-deletion hashes, never by
   * asking whether the row's own value looks like the deleted term. A scope whose two hashes are equal
   * is absent from this map, and a scope that cannot be hashed at all is absent rather than defaulted.
   */
  changedTermMapScopes?: ReadonlySet<string>;
}

const UNKNOWN: TermDeletionChangeState = 'unknown';
const UNCHANGED: TermDeletionChangeState = 'unchanged';
const CHANGES: TermDeletionChangeState = 'changes';

/**
 * Artifact kinds that are the authoritative record of what was said or imported.
 *
 * These are preserved regardless of lineage, because "this text contains the spelling" is not a reason
 * to edit history. Raw conversation entries, imported Rofan episode summaries, authored lore and
 * historical audit records all fall here.
 */
const AUTHORITATIVE_KINDS = new Set<TermDeletionImpactArtifactKind>([
  'chat_turn_authoritative_text',
  'recap_authoritative_summary',
  'lore_authored',
  'historical_audit',
]);

interface DispositionRule {
  disposition: TermDeletionDisposition;
  contentChange: TermDeletionChangeState;
  metadataChange: TermDeletionChangeState;
  vectorChange: TermDeletionChangeState;
  paidCallEstimate: 0 | 1;
  costConfidence: 'exact' | 'unknown';
  requiresPaidApproval: boolean;
  reason: string;
}

/**
 * What to do with a *demonstrably term-derived* artifact whose input provably changed.
 *
 * The distinction that matters is what the artifact's vector is built from, because that is the only
 * thing that costs money. `embedding_metadata` is a metadata write beside an unchanged vector, so it is
 * free. `embedding_vector` is one recomputed vector for one source, so it costs exactly one call and
 * must be fenced. `recap_content` and `chat_turn_derived` are derived documents that must be rebuilt,
 * and no deterministic rule can price a model call, so their cost is honestly `unknown`.
 */
const DERIVED_RULES: Partial<Record<TermDeletionImpactArtifactKind, DispositionRule>> = {
  canonical_term_row: {
    disposition: 'invalidate',
    contentChange: CHANGES,
    metadataChange: CHANGES,
    vectorChange: UNCHANGED,
    paidCallEstimate: 0,
    costConfidence: 'exact',
    requiresPaidApproval: false,
    reason: 'This canonical row is the artifact being removed; it stops being authoritative immediately.',
  },
  chat_turn_derived: {
    disposition: 'regenerate',
    contentChange: CHANGES,
    metadataChange: CHANGES,
    vectorChange: UNCHANGED,
    paidCallEstimate: 0,
    costConfidence: 'unknown',
    requiresPaidApproval: true,
    reason:
      'Recorded lineage names the deleted term and its input changed, so this derived turn field is stale and must be rebuilt. The rebuild is a model call whose cost cannot be known in advance.',
  },
  recap_flags: {
    disposition: 'invalidate',
    contentChange: UNCHANGED,
    metadataChange: CHANGES,
    vectorChange: UNCHANGED,
    paidCallEstimate: 0,
    costConfidence: 'exact',
    requiresPaidApproval: false,
    reason:
      'Recorded lineage names the deleted term, so these flags are stale. A recap flag is not the text its vector was built from, so replacing it costs no provider call.',
  },
  recap_content: {
    disposition: 'regenerate',
    contentChange: CHANGES,
    metadataChange: CHANGES,
    vectorChange: UNCHANGED,
    paidCallEstimate: 0,
    costConfidence: 'unknown',
    requiresPaidApproval: true,
    reason:
      'Recorded lineage names the deleted term and its input changed, so this recap body is stale and must be regenerated before its vector can be trusted.',
  },
  embedding_metadata: {
    disposition: 'invalidate',
    contentChange: UNCHANGED,
    metadataChange: CHANGES,
    vectorChange: UNCHANGED,
    paidCallEstimate: 0,
    costConfidence: 'exact',
    requiresPaidApproval: false,
    reason:
      'Recorded lineage names the deleted term, so this stored metadata is stale. The vector text is untouched, so the write needs no provider call.',
  },
  embedding_vector: {
    disposition: 'targeted_reembed',
    contentChange: CHANGES,
    metadataChange: UNCHANGED,
    vectorChange: CHANGES,
    paidCallEstimate: 1,
    costConfidence: 'exact',
    requiresPaidApproval: true,
    reason:
      'Recorded lineage names the deleted term and its recorded input hash differs from the post-deletion input, so this vector is provably stale. Exactly one vector for this one source must be recomputed.',
  },
};

/**
 * Phase 4: an index record is a *derived projection* of a generated field, not an independent document.
 *
 * `keywordList`, `entityList`, `flagList` and the rest are reconstructed from these rows
 * (`shared/util/dbConvertUtils.ts`), and `buildKeywordSearchSql` groups by `source_id` with no
 * `contentType` filter — so a row holding the deleted term's English form keeps scoring keyword hits for
 * its parent turn indefinitely.
 *
 * Its disposition therefore follows its *content*, not its own kind:
 *
 * - proven derivation + changed input → `regenerate`. The row is rebuilt from the corrected field. An
 *   index row is a token, so re-embedding it is not obviously a provider call, and claiming otherwise
 *   would invent a cost. Unknown, and fenced.
 * - proven derivation + explicitly unchanged input → `preserve`, by the shared rule below.
 * - no lineage → `review_required`. An index row whose value happens to contain the spelling is exactly
 *   the ordinary-prose case this whole module exists to refuse to guess at: `sample_word` as a keyword is
 *   a correct keyword, not a corrupted name.
 */
const INDEX_RECORD_RULE: DispositionRule = {
  disposition: 'regenerate',
  contentChange: CHANGES,
  metadataChange: CHANGES,
  vectorChange: UNCHANGED,
  paidCallEstimate: 0,
  costConfidence: 'unknown',
  requiresPaidApproval: true,
  reason:
    'Recorded lineage names the deleted term and its input changed, so this derived index record is stale and must be rebuilt from the corrected field. Whether rebuilding it costs a provider call is not provable from the snapshot, so the cost is reported as unknown.',
};

/**
 * Phase 4: an enrichment cache line, and the one artifact kind whose derivation is *already* provable in
 * production.
 *
 * `computeEnrichmentCacheKey` embeds `computeTermMapHash(termMap)` in the key, and every cache line
 * records the `termMapHash` it was written under. So unlike every other kind, causation here is not
 * hypothetical: compare the recorded hash against the post-deletion hash and the answer is arithmetic.
 *
 * - recorded hash differs from the post-deletion hash → the key can never be hit again, the line is an
 *   orphan, and the session regenerates on its next enrichment pass. That regeneration is one model call
 *   per source whose price cannot be known in advance, so the cost is `unknown`, fenced.
 * - recorded hash equals the post-deletion hash → the key is still live and correct. `preserve`.
 * - no recorded hash, or no post-deletion hash to compare against → `review_required`. Comparing hashes
 *   is what proves this, and an absent hash is not the same as a matching one.
 *
 * Note this never reads the line's generated text. The hash is provenance; the prose inside is ordinary
 * output that happens to sit in a file.
 */
const ENRICHMENT_CACHE_RULES = (
  recordedTermMapHash: string | undefined,
  postDeletionTermMapHash: string | undefined,
): DispositionRule | undefined => {
  if (!recordedTermMapHash || !postDeletionTermMapHash) return undefined;
  if (recordedTermMapHash === postDeletionTermMapHash) {
    return {
      disposition: 'preserve',
      contentChange: UNCHANGED,
      metadataChange: UNCHANGED,
      vectorChange: UNCHANGED,
      paidCallEstimate: 0,
      costConfidence: 'exact',
      requiresPaidApproval: false,
      reason:
        'This cache line records the same term-map hash the session has after this deletion, so its key is still live and correct and it needs nothing.',
    };
  }
  return {
    disposition: 'regenerate',
    contentChange: CHANGES,
    metadataChange: CHANGES,
    vectorChange: UNCHANGED,
    paidCallEstimate: 0,
    costConfidence: 'unknown',
    requiresPaidApproval: true,
    reason:
      'This cache line was written under a different term-map hash than the one this deletion produces, so its key can never be hit again. It is an orphan, and the session regenerates this source on its next enrichment pass, which is a model call whose cost cannot be known in advance.',
  };
};

/**
 * Artifacts that are enumerated but deliberately not classified, because classifying them needs a later
 * phase. Each reason names the phase, so a reviewer is told *why* a row is unresolved rather than being
 * left to assume it was forgotten.
 */
const DEFERRED_REASONS: Partial<Record<TermDeletionImpactArtifactKind, string>> = {
  pending_job:
    'A queued job can still write a value derived from this term, but superseding it for a delete has different semantics from superseding it for a correction. Left for Phase 6.',
};

/**
 * Phase 6: what to do with a derived index row whose **scope's** term map moved, when the row itself
 * recorded nothing.
 *
 * The disposition is the same as `INDEX_RECORD_RULE` — `regenerate` — because the remedy is the same: the
 * projection is rebuilt from the authoritative source under the post-delete map rather than edited. What
 * differs is only how the row was reached, and the reason string says so explicitly so a reviewer reading
 * the preview is never told this row was proven to contain the deleted term.
 *
 * The action is still `regenerate`, never `preserve` and never a rewrite of the token. Regeneration is
 * what makes the weaker evidence safe: an incorrect effect cannot survive it, because the replacement is
 * derived from the source instead of from the stale projection.
 */
const LEGACY_SCOPE_INDEX_RECORD_RULE: DispositionRule = {
  ...INDEX_RECORD_RULE,
  reason:
    "This index row records no lineage, but its generator consumes its scope's canonical term map and this " +
    'deletion provably changes that map, so the row was projected from an input that no longer exists. It is ' +
    'rebuilt from the authoritative source under the post-deletion map rather than edited, so no assumption is ' +
    'made about what this particular token contains.',
};

const unknownReview = (reason: string): DispositionRule => ({
  disposition: 'review_required',
  contentChange: UNKNOWN,
  metadataChange: UNKNOWN,
  vectorChange: UNKNOWN,
  paidCallEstimate: 0,
  costConfidence: 'unknown',
  requiresPaidApproval: false,
  reason,
});

/**
 * Classifies one candidate.
 *
 * Exported so a reviewer can read the decision table without tracing the whole function, and so tests
 * can exercise each branch directly.
 */
export const classifyDeletionImpact = (
  candidate: DeletionImpactCandidate,
  context: DeletionImpactContext,
): TermDeletionImpact => {
  const deleted = new Set(context.deletedTermIds);
  const base = {
    kind: candidate.kind,
    artifactId: candidate.artifactId,
    scopeId: candidate.scopeId,
  };

  // 1. Authoritative records are preserved unconditionally. This branch deliberately precedes every
  // other check, so no lineage combination can ever make a source-of-truth record a deletion target.
  if (AUTHORITATIVE_KINDS.has(candidate.kind)) {
    return {
      ...base,
      provenance: 'authoritative_source',
      disposition: 'preserve',
      contentChange: UNCHANGED,
      metadataChange: UNCHANGED,
      vectorChange: UNCHANGED,
      paidCallEstimate: 0,
      costConfidence: 'exact',
      requiresPaidApproval: false,
      reason:
        candidate.kind === 'historical_audit'
          ? 'A historical audit record is the evidence of what was decided at the time and is never rewritten.'
          : 'This is an authoritative source record. It is the record of what was actually said or imported, so a term deletion never rewrites it.',
    };
  }

  // 2. Artifacts this phase refuses to classify.
  const deferred = DEFERRED_REASONS[candidate.kind];
  if (deferred) {
    return {
      ...base,
      provenance: 'unknown',
      ...unknownReview(deferred),
    };
  }

  // 2a. An enrichment cache line, classified by comparing recorded provenance against arithmetic rather
  //     than by matching text. This branch precedes the lineage check because a cache line's proof lives
  //     in `termMapHash`, not in `appliedTermIds` — no cache line ever records which term produced it.
  if (candidate.kind === 'enrichment_cache_entry') {
    const rule = ENRICHMENT_CACHE_RULES(candidate.lineage?.termMapHash, candidate.postDeletionTermMapHash);
    if (rule) {
      return { ...base, provenance: 'demonstrably_term_derived', ...rule };
    }
    return {
      ...base,
      provenance: 'unknown',
      ...unknownReview(
        candidate.lineage?.termMapHash && !candidate.postDeletionTermMapHash
          ? 'This cache line records the term-map hash it was written under, but no post-deletion hash was computed for its scope, so the two cannot be compared and nothing can be proven.'
          : 'No recorded term-map hash on this cache line, so it cannot be proven whether this deletion orphans it. A human must decide.',
      ),
    };
  }

  // 3. The canonical row itself. Removing it is the operation, so it needs no lineage to act.
  if (candidate.kind === 'canonical_term_row') {
    return {
      ...base,
      provenance: 'demonstrably_term_derived',
      ...DERIVED_RULES.canonical_term_row!,
    };
  }

  const applied = candidate.lineage?.appliedTermIds ?? [];
  const provesDerivation = applied.some((termId) => deleted.has(termId));
  // Phase 5: a second, independent way to prove derivation. `appliedTermIds` names the terms directly,
  // but almost nothing records them, whereas a row that recorded the term map it was generated under
  // proves the same thing by arithmetic: if that hash is exactly the hash its own scope has right now,
  // the artifact was built from the term map this delete is about to change. It stays a *recorded* value
  // matched against a *recomputed* one, so a hash that matches nothing proves nothing.
  const provesDerivationByTermMapHash =
    candidate.scopeId !== undefined &&
    candidate.lineage?.termMapHash !== undefined &&
    (candidate.lineage.termMapHash === context.preDeletionTermMapHashes?.get(candidate.scopeId) ||
      candidate.lineage.termMapHash === context.historicalPreDeletionTermMapHashes?.get(candidate.scopeId));
  const derivationProven = provesDerivation || provesDerivationByTermMapHash;

  // 4. Lineage that positively excludes the term. The artifact was built from a term map that did not
  // contain this term, so there is nothing to propagate. The disposition is `preserve`, but the
  // provenance stays `unknown` because "term-derived" was never established, and a `preserve` backed by
  // `unknown` reads as "no reason to touch it" rather than "proven safe".
  if (candidate.lineage && !derivationProven) {
    return {
      ...base,
      provenance: 'unknown',
      disposition: 'preserve',
      contentChange: UNCHANGED,
      metadataChange: UNCHANGED,
      vectorChange: UNCHANGED,
      paidCallEstimate: 0,
      costConfidence: 'exact',
      requiresPaidApproval: false,
      reason:
        'Recorded lineage does not name the deleted term, so this artifact was not built from it and needs no change.',
    };
  }

  // 5. No lineage, or lineage that does not prove anything about this deletion.
  if (!derivationProven) {
    // Phase 6: the legacy path, for the one artifact kind whose generator provably consumes the scope's
    // term map. It is placed here rather than at the end so that it applies only where nothing stronger
    // applied, and it is gated on `changedTermMapScopes`, which the planner builds by comparing a scope's
    // pre- and post-deletion hashes. A scope absent from that set contributes nothing.
    //
    // Note what this branch does *not* consult: `candidate.content`. The row's own value is never read,
    // so a keyword row holding `sample_word` cannot be selected by that resemblance and an ordinary word
    // is never mistaken for a corrupted name.
    if (
      candidate.kind === 'embedding_index_record' &&
      candidate.scopeId !== undefined &&
      context.changedTermMapScopes?.has(candidate.scopeId)
    ) {
      return { ...base, provenance: 'scope_generator_derived', ...LEGACY_SCOPE_INDEX_RECORD_RULE };
    }
    return {
      ...base,
      provenance: 'unknown',
      ...unknownReview(
        'No recorded lineage names the deleted term, so causation cannot be established from anything provable. Occurrence of the spelling is not causation, so a human must decide.',
      ),
    };
  }

  // 6. Derivation is proven. Whether the input actually moved is a separate, independent fact, and
  // `false` and `undefined` mean different things: `false` is a positive finding that the recorded input
  // hash still matches, so nothing is stale; `undefined` means nobody compared them.
  if (candidate.inputChanged === undefined) {
    return {
      ...base,
      provenance: 'demonstrably_term_derived',
      ...unknownReview(
        'Recorded lineage names the deleted term, but nobody recorded whether this artifact input changed, so the correct disposition cannot be chosen automatically.',
      ),
    };
  }

  // The recorded input hash still matches after the deletion, so the artifact is already correct.
  if (candidate.inputChanged === false) {
    return {
      ...base,
      provenance: 'demonstrably_term_derived',
      disposition: 'preserve',
      contentChange: UNCHANGED,
      metadataChange: UNCHANGED,
      vectorChange: UNCHANGED,
      paidCallEstimate: 0,
      costConfidence: 'exact',
      requiresPaidApproval: false,
      reason:
        'Recorded lineage names the deleted term, but its recorded input hash is unchanged by this deletion, so the artifact is already correct and needs nothing.',
    };
  }

  // An index record is a derived projection of a generated field, so it has its own rule rather than
  // falling through to "no automatic disposition yet".
  if (candidate.kind === 'embedding_index_record') {
    return { ...base, provenance: 'demonstrably_term_derived', ...INDEX_RECORD_RULE };
  }

  const rule = DERIVED_RULES[candidate.kind];
  if (!rule) {
    return {
      ...base,
      provenance: 'demonstrably_term_derived',
      ...unknownReview(
        'Recorded lineage names the deleted term and its input changed, but this artifact kind has no automatic disposition yet.',
      ),
    };
  }

  return { ...base, provenance: 'demonstrably_term_derived', ...rule };
};

/** Classifies a whole nomination list, in input order. */
export const classifyDeletionImpacts = (
  candidates: readonly DeletionImpactCandidate[],
  context: DeletionImpactContext,
): TermDeletionImpact[] => candidates.map((candidate) => classifyDeletionImpact(candidate, context));

/**
 * Phase 5: the one artifact kind an applied delete is allowed to act on.
 *
 * A derived index row is a *projection* of a generated field, not a document. Nothing else is eligible,
 * and the exclusions are deliberate rather than a matter of scope:
 *
 * - **A chat turn's document embedding is excluded.** Its embedded text is the raw conversation, which a
 *   delete never rewrites, so deactivating it would remove *correct* retrieval for a turn whose content
 *   is untouched. Losing recall to fix a stale keyword is the wrong trade in that direction.
 * - **Generated documents and their metadata are excluded.** They are readable prose that this
 *   repository deliberately leaves alone for a delete, so deactivating them would hide a record that
 *   still says something true.
 * - **Anything unproven is excluded.** The classifier already returns `review_required` for it, and this
 *   list additionally demands `demonstrably_term_derived`, so a row whose token merely happens to equal
 *   the removed spelling cannot be selected by any path.
 *
 * `preserve` is excluded because a provably-correct artifact is not stale, and `blocked` because a
 * refusal is not an instruction to write.
 */
const DEACTIVATABLE_KINDS = new Set<TermDeletionImpactArtifactKind>(['embedding_index_record']);

/**
 * The evidence levels a deactivation may rest on.
 *
 * `demonstrably_term_derived` is a recorded term id. `scope_generator_derived` is Phase 6's weaker,
 * structural proof: the row's generator consumed a scope term map this delete moves. Both are admitted
 * for exactly one artifact kind, and both are admitted only as **deactivation**.
 *
 * Why the weaker level is safe here and nowhere else: deactivation is reversible, costs nothing, and is
 * completed by a regeneration that derives the replacement from the authoritative source rather than
 * from the row. So an incorrect effect cannot survive it. That is what lets scope-level evidence be
 * enough — and it is why no document embedding, no generated document, and no authoritative record is
 * admitted at either level: those would need a rewrite, and a rewrite under weaker evidence is exactly
 * the guess this repository refuses.
 */
const DEACTIVATABLE_PROVENANCE = new Set<TermDeletionProvenanceConfidence>([
  'demonstrably_term_derived',
  'scope_generator_derived',
]);

export interface DeletionDeactivation {
  kind: TermDeletionImpactArtifactKind;
  artifactId: string;
  scopeId?: string;
  /** Why the classifier proved this row stale, carried into the preview sample. */
  reason: string;
}

/**
 * Selects the artifacts an applied delete will take out of retrieval.
 *
 * Pure, so the selection is reviewable in the preview and testable without a database. It returns ids and
 * reasons only — never artifact text — because a caller must not be able to justify a write by reading
 * the value it is about to deactivate.
 *
 * The action is **deactivation** (`active = false`), never regeneration and never re-embedding: it is
 * reversible, it stops the stale contribution to retrieval immediately, and it costs nothing. Rebuilding
 * the row is reported as deferred instead, because every rebuild of a projected field costs a provider
 * call that this operation has no approval to spend.
 */
export const selectDeletionDeactivations = (impacts: readonly TermDeletionImpact[]): DeletionDeactivation[] =>
  impacts
    .filter(
      (impact) =>
        DEACTIVATABLE_PROVENANCE.has(impact.provenance) &&
        impact.disposition !== 'preserve' &&
        impact.disposition !== 'blocked' &&
        DEACTIVATABLE_KINDS.has(impact.kind),
    )
    .map((impact) => ({
      kind: impact.kind,
      artifactId: impact.artifactId,
      scopeId: impact.scopeId,
      reason: impact.reason,
    }))
    .sort((left, right) => left.artifactId.localeCompare(right.artifactId));

/**
 * Rolls a classification up for the preview.
 *
 * `costIsFullyKnown` is reported separately from the estimate on purpose. A preview that prints
 * "0 provider calls" while some artifacts are `review_required` would be misleading, so the two are
 * never collapsed into a single number.
 */
export const summarizeDeletionImpact = (
  impacts: readonly TermDeletionImpact[],
): {
  byDisposition: Record<TermDeletionDisposition, number>;
  knownPaidCallEstimate: number;
  costIsFullyKnown: boolean;
  reviewRequiredCount: number;
} => {
  const byDisposition = {
    preserve: 0,
    invalidate: 0,
    regenerate: 0,
    targeted_reembed: 0,
    review_required: 0,
    blocked: 0,
  } satisfies Record<TermDeletionDisposition, number>;
  let knownPaidCallEstimate = 0;
  let costIsFullyKnown = true;
  for (const impact of impacts) {
    byDisposition[impact.disposition] += 1;
    knownPaidCallEstimate += impact.paidCallEstimate;
    if (impact.costConfidence === 'unknown') costIsFullyKnown = false;
  }
  return {
    byDisposition,
    knownPaidCallEstimate,
    costIsFullyKnown,
    reviewRequiredCount: byDisposition.review_required,
  };
};

/**
 * Which artifact kinds a snapshot actually loaded.
 *
 * Phase 4's whole purpose is that an un-counted artifact kind is an invisible one. A kind the snapshot
 * never queried reports `enumerated: 0, loaded: false`, which reads as "we did not look", and is
 * therefore different from `enumerated: 0, loaded: true` — "we looked and there are none". Collapsing
 * those two is how a delete ends up reporting a clean bill of health for an artifact nobody queried.
 */
export const buildDeletionInventory = (
  impacts: readonly TermDeletionImpact[],
  loadedKinds: ReadonlySet<TermDeletionImpactArtifactKind>,
): TermDeletionInventory => {
  const byKind = new Map<TermDeletionImpactArtifactKind, TermDeletionImpact[]>();
  for (const impact of impacts) {
    const bucket = byKind.get(impact.kind);
    if (bucket) bucket.push(impact);
    else byKind.set(impact.kind, [impact]);
  }

  let totalEnumerated = 0;
  // Every kind is emitted, in the contract's declared order, whether or not any row of it was found. A
  // kind missing from the array would read as an oversight rather than as a stated zero.
  const entries = TERM_DELETION_ARTIFACT_KINDS.map((kind) => {
    const rows = byKind.get(kind) ?? [];
    totalEnumerated += rows.length;
    const byDisposition = {
      preserve: 0,
      invalidate: 0,
      regenerate: 0,
      targeted_reembed: 0,
      review_required: 0,
      blocked: 0,
    } satisfies Record<TermDeletionDisposition, number>;
    let knownPaidCallEstimate = 0;
    let costIsFullyKnown = true;
    for (const row of rows) {
      byDisposition[row.disposition] += 1;
      knownPaidCallEstimate += row.paidCallEstimate;
      if (row.costConfidence === 'unknown') costIsFullyKnown = false;
    }
    return {
      kind,
      enumerated: rows.length,
      loaded: loadedKinds.has(kind),
      byDisposition,
      knownPaidCallEstimate,
      costIsFullyKnown,
    };
  });

  return { entries, totalEnumerated };
};
