import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseTermDeletionImpacts,
  TERM_DELETION_ARTIFACT_KINDS,
  termDeletionImpactSchema,
  termDeletionInventoryEntrySchema,
  termDeletionLineageSchema,
  type TermDeletionImpact,
} from '@rita-berenice/shared/domain';

import {
  buildDeletionInventory,
  classifyDeletionImpact,
  classifyDeletionImpacts,
  selectDeletionDeactivations,
  summarizeDeletionImpact,
  type DeletionImpactCandidate,
} from './termDeletionImpact.js';

/**
 * Phase 2 deletion-impact classification.
 *
 * Every case is expressed over `흔한말`/`Common Word`, a synthetic false positive: an ordinary noun
 * admitted as a canonical term with no grounded source. The point of the whole exercise is that the
 * word "midnight" may appear in prose without the term having anything to do with it, so none of these
 * fixtures passes the classifier any text at all.
 */

/** The session-scope row that production actually holds for 흔한말. */
const SAMPLESESSION_ROW = 'sample_character_spinoff_11111111_iRmU_session_term';
const CONTEXT = { deletedTermIds: [SAMPLESESSION_ROW] };

const classify = (candidate: DeletionImpactCandidate): TermDeletionImpact => classifyDeletionImpact(candidate, CONTEXT);

describe('classifyDeletionImpact: the 흔한말/Common Word decision table', () => {
  // Each row is [name, candidate, expected disposition, expected provenance].
  const table: Array<
    [string, DeletionImpactCandidate, TermDeletionImpact['disposition'], TermDeletionImpact['provenance']]
  > = [
    [
      'authoritative raw chat source is preserved, even though it contains the spelling',
      { kind: 'chat_turn_authoritative_text', artifactId: 'turn-1' },
      'preserve',
      'authoritative_source',
    ],
    [
      'an imported Rofan episode summary is preserved as the single source of truth',
      { kind: 'recap_authoritative_summary', artifactId: 'recap-rofan-1' },
      'preserve',
      'authoritative_source',
    ],
    [
      'character-authored lore is preserved',
      { kind: 'lore_authored', artifactId: 'lore-1' },
      'preserve',
      'authoritative_source',
    ],
    [
      'a historical audit record is preserved as the evidence of what was decided',
      { kind: 'historical_audit', artifactId: 'audit-1' },
      'preserve',
      'authoritative_source',
    ],
    [
      'the canonical row being deleted is invalidated as the artifact under removal',
      { kind: 'canonical_term_row', artifactId: SAMPLESESSION_ROW },
      'invalidate',
      'demonstrably_term_derived',
    ],
    [
      'generated turn metadata with explicit term lineage and a changed input is regenerated',
      {
        kind: 'chat_turn_derived',
        artifactId: 'turn-2',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW], inputHash: 'h1' },
        inputChanged: true,
      },
      'regenerate',
      'demonstrably_term_derived',
    ],
    [
      'recap flags with explicit term lineage are invalidated without a provider call',
      {
        kind: 'recap_flags',
        artifactId: 'recap-2',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW] },
        inputChanged: true,
      },
      'invalidate',
      'demonstrably_term_derived',
    ],
    [
      'an embedding with matching appliedTermId and a changed input is a targeted re-embed',
      {
        kind: 'embedding_vector',
        artifactId: 'emb-1',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW], inputHash: 'h1' },
        inputChanged: true,
      },
      'targeted_reembed',
      'demonstrably_term_derived',
    ],
    [
      'embedding metadata with explicit lineage is invalidated and costs nothing',
      {
        kind: 'embedding_metadata',
        artifactId: 'emb-1',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW], inputHash: 'h1' },
        inputChanged: true,
      },
      'invalidate',
      'demonstrably_term_derived',
    ],
    [
      'an embedding whose only evidence is a matching string and no lineage is blocked as unknown',
      { kind: 'embedding_vector', artifactId: 'emb-2' },
      'review_required',
      'unknown',
    ],
    [
      'lineage that names a different term proves non-derivation, so nothing is propagated',
      {
        kind: 'chat_turn_derived',
        artifactId: 'turn-3',
        lineage: { appliedTermIds: ['some-other-term'], inputHash: 'h9' },
        inputChanged: true,
      },
      'preserve',
      'unknown',
    ],
    [
      'lineage that names the term but nobody recorded whether the input moved stays review-required',
      {
        kind: 'embedding_vector',
        artifactId: 'emb-3',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW], inputHash: 'h1' },
      },
      'review_required',
      'demonstrably_term_derived',
    ],
    [
      'an embedding naming the term with an explicitly unchanged input is preserved, not re-embedded',
      {
        kind: 'embedding_vector',
        artifactId: 'emb-4',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW], inputHash: 'h1' },
        inputChanged: false,
      },
      'preserve',
      'demonstrably_term_derived',
    ],
    [
      'an index record with no lineage is not classified on the strength of holding the spelling',
      { kind: 'embedding_index_record', artifactId: 'idx-1' },
      'review_required',
      'unknown',
    ],
    [
      'an index record with explicit term lineage is regenerated at unknown cost',
      {
        kind: 'embedding_index_record',
        artifactId: 'idx-2',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW], inputHash: 'h1' },
        inputChanged: true,
      },
      'regenerate',
      'demonstrably_term_derived',
    ],
    [
      'an enrichment cache line with no recorded hash cannot be compared against anything',
      { kind: 'enrichment_cache_entry', artifactId: 'cache-1' },
      'review_required',
      'unknown',
    ],
    [
      'pending jobs are deferred to Phase 6',
      { kind: 'pending_job', artifactId: 'job-1' },
      'review_required',
      'unknown',
    ],
  ];

  for (const [name, candidate, disposition, provenance] of table) {
    it(name, () => {
      const impact = classify(candidate);
      assert.equal(impact.disposition, disposition);
      assert.equal(impact.provenance, provenance);
      assert.ok(impact.reason.length > 0, 'every classification must carry a reason');
      assert.equal(impact.artifactId, candidate.artifactId);
    });
  }
});

describe('classifyDeletionImpact: cost is never overstated', () => {
  it('a targeted re-embed costs exactly one call, is fenced, and is a fully known cost', () => {
    const impact = classify({
      kind: 'embedding_vector',
      artifactId: 'emb-1',
      lineage: { appliedTermIds: [SAMPLESESSION_ROW] },
      inputChanged: true,
    });
    assert.equal(impact.disposition, 'targeted_reembed');
    assert.equal(impact.paidCallEstimate, 1);
    assert.equal(impact.requiresPaidApproval, true);
    assert.equal(impact.costConfidence, 'exact', 'one vector for one source is a known cost, not an unknown one');
    assert.equal(impact.vectorChange, 'changes');
  });

  it('an invalidate costs nothing and is a provable zero', () => {
    const impact = classify({
      kind: 'embedding_metadata',
      artifactId: 'emb-1',
      lineage: { appliedTermIds: [SAMPLESESSION_ROW] },
      inputChanged: true,
    });
    assert.equal(impact.disposition, 'invalidate');
    assert.equal(impact.paidCallEstimate, 0);
    assert.equal(impact.requiresPaidApproval, false);
    assert.equal(impact.costConfidence, 'exact');
    assert.equal(impact.vectorChange, 'unchanged', 'a metadata write must not claim the vector changed');
  });

  it('a regenerate has an unknown cost, because no rule can price a model call', () => {
    const impact = classify({
      kind: 'chat_turn_derived',
      artifactId: 'turn-2',
      lineage: { appliedTermIds: [SAMPLESESSION_ROW] },
      inputChanged: true,
    });
    assert.equal(impact.disposition, 'regenerate');
    assert.equal(impact.costConfidence, 'unknown');
    assert.equal(impact.requiresPaidApproval, true);
  });

  it('a review_required artifact never claims a provably zero cost', () => {
    for (const kind of ['chat_turn_derived', 'embedding_vector', 'embedding_metadata'] as const) {
      const impact = classify({ kind, artifactId: 'x' });
      assert.equal(impact.disposition, 'review_required');
      assert.equal(impact.costConfidence, 'unknown');
      assert.equal(impact.vectorChange, 'unknown', 'nothing is known about the vector without lineage');
      assert.equal(impact.contentChange, 'unknown');
      assert.equal(impact.metadataChange, 'unknown');
    }
  });
});

describe('classifyDeletionImpact: occurrence is never causation', () => {
  it('never receives or reads artifact text, so the API cannot be misused to infer causation', () => {
    // The candidate type carries no text field at all. A caller cannot smuggle a string match in.
    const candidate: DeletionImpactCandidate = { kind: 'chat_turn_derived', artifactId: 'turn-1' };
    assert.deepEqual(Object.keys(candidate).sort(), ['artifactId', 'kind']);
  });

  it('preserves an authoritative artifact even when it is given fabricated lineage', () => {
    // The authoritative branch precedes lineage, so no combination of provenance fields can make a
    // source-of-truth record a deletion target.
    const impact = classify({
      kind: 'chat_turn_authoritative_text',
      artifactId: 'turn-1',
      lineage: { appliedTermIds: [SAMPLESESSION_ROW], inputHash: 'h1' },
      inputChanged: true,
    });
    assert.equal(impact.disposition, 'preserve');
    assert.equal(impact.provenance, 'authoritative_source');
  });
});

describe('summarizeDeletionImpact', () => {
  it('reports the cost as unknown whenever any artifact is unknown, even if others are free', () => {
    const impacts = classifyDeletionImpacts(
      [
        // free + provable
        {
          kind: 'embedding_metadata',
          artifactId: 'emb-1',
          lineage: { appliedTermIds: [SAMPLESESSION_ROW] },
          inputChanged: true,
        },
        // unknown
        { kind: 'chat_turn_derived', artifactId: 'turn-1' },
      ],
      CONTEXT,
    );
    const totals = summarizeDeletionImpact(impacts);
    assert.equal(totals.byDisposition.invalidate, 1);
    assert.equal(totals.byDisposition.review_required, 1);
    assert.equal(totals.knownPaidCallEstimate, 0);
    assert.equal(totals.costIsFullyKnown, false, 'a 0 estimate must never be presented as a known cost');
    assert.equal(totals.reviewRequiredCount, 1);
  });

  it('counts a targeted re-embed into the known estimate', () => {
    const totals = summarizeDeletionImpact(
      classifyDeletionImpacts(
        [
          {
            kind: 'embedding_vector',
            artifactId: 'emb-1',
            lineage: { appliedTermIds: [SAMPLESESSION_ROW] },
            inputChanged: true,
          },
        ],
        CONTEXT,
      ),
    );
    assert.equal(totals.knownPaidCallEstimate, 1);
    assert.equal(totals.byDisposition.targeted_reembed, 1);
    assert.equal(totals.costIsFullyKnown, true);
  });
});

/**
 * Phase 4: the per-kind read-only inventory.
 *
 * The invariant under test is that "we did not look" and "we looked and there is nothing" stay
 * distinguishable. An artifact kind nothing counts is a kind nothing sees, and index rows plus enrichment
 * cache lines both outlived a delete exactly that way.
 */
describe('buildDeletionInventory', () => {
  const impacts = classifyDeletionImpacts(
    [
      { kind: 'embedding_index_record', artifactId: 'idx-1' },
      { kind: 'embedding_index_record', artifactId: 'idx-2' },
      {
        kind: 'embedding_vector',
        artifactId: 'emb-1',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW] },
        inputChanged: true,
      },
    ],
    CONTEXT,
  );

  it('emits every declared kind in contract order, whether or not any were found', () => {
    const inventory = buildDeletionInventory(impacts, new Set(['embedding_index_record', 'embedding_vector']));
    assert.deepEqual(
      inventory.entries.map((entry) => entry.kind),
      [...TERM_DELETION_ARTIFACT_KINDS],
      'a kind absent from the array would read as an oversight rather than a stated zero',
    );
    assert.equal(inventory.totalEnumerated, 3);
  });

  it('separates a loaded kind from one that was never queried', () => {
    const inventory = buildDeletionInventory(impacts, new Set(['embedding_index_record']));
    const index = inventory.entries.find((entry) => entry.kind === 'embedding_index_record')!;
    const cache = inventory.entries.find((entry) => entry.kind === 'enrichment_cache_entry')!;
    assert.deepEqual([index.loaded, index.enumerated], [true, 2]);
    assert.deepEqual([cache.loaded, cache.enumerated], [false, 0], 'an un-queried kind is unknown, not empty');
  });

  it('rolls dispositions and known cost up per kind without inventing certainty', () => {
    const inventory = buildDeletionInventory(impacts, new Set(['embedding_index_record', 'embedding_vector']));
    const index = inventory.entries.find((entry) => entry.kind === 'embedding_index_record')!;
    const vector = inventory.entries.find((entry) => entry.kind === 'embedding_vector')!;
    assert.equal(index.byDisposition.review_required, 2);
    assert.equal(index.costIsFullyKnown, false, 'an unproven artifact cannot claim a known cost');
    // Proven lineage plus a changed input is the one path to a bounded, fenced cost.
    assert.equal(vector.byDisposition.targeted_reembed, 1);
    assert.equal(vector.knownPaidCallEstimate, 1);
    assert.equal(vector.costIsFullyKnown, true);
  });

  it('reports a loaded-but-empty kind as a real zero rather than as unknown', () => {
    const inventory = buildDeletionInventory([], new Set(['embedding_index_record']));
    const index = inventory.entries.find((entry) => entry.kind === 'embedding_index_record')!;
    assert.deepEqual([index.loaded, index.enumerated], [true, 0]);
    assert.equal(index.costIsFullyKnown, true, 'nothing found means nothing to price');
    assert.equal(inventory.totalEnumerated, 0);
  });
});

describe('deletion impact contract: schema parsing and rejection', () => {
  const valid: TermDeletionImpact = {
    kind: 'embedding_vector',
    artifactId: 'emb-1',
    scopeId: 'sample_character_spinoff_11111111',
    provenance: 'demonstrably_term_derived',
    disposition: 'targeted_reembed',
    reason: 'Recorded lineage names the deleted term and its input hash differs.',
    contentChange: 'changes',
    metadataChange: 'unchanged',
    vectorChange: 'changes',
    paidCallEstimate: 1,
    costConfidence: 'exact',
    requiresPaidApproval: true,
  };

  it('accepts a well-formed impact', () => {
    assert.deepEqual(termDeletionImpactSchema.parse(valid), valid);
    assert.deepEqual(parseTermDeletionImpacts([valid]), [valid]);
  });

  it('rejects a targeted re-embed that is not fenced behind paid approval', () => {
    const result = termDeletionImpactSchema.safeParse({ ...valid, requiresPaidApproval: false });
    assert.equal(result.success, false);
  });

  it('rejects a positive paid estimate that is not fenced behind paid approval', () => {
    const result = termDeletionImpactSchema.safeParse({
      ...valid,
      disposition: 'regenerate',
      paidCallEstimate: 1,
      requiresPaidApproval: false,
    });
    assert.equal(result.success, false, 'any spend must require approval, not just a re-embed');
  });

  it('rejects a provably-zero cost that hides an unknown vector change', () => {
    const result = termDeletionImpactSchema.safeParse({
      ...valid,
      disposition: 'preserve',
      paidCallEstimate: 0,
      requiresPaidApproval: false,
      vectorChange: 'unknown',
      costConfidence: 'exact',
    });
    assert.equal(result.success, false);
  });

  it('rejects a preserved artifact that also claims its vector changes', () => {
    const result = termDeletionImpactSchema.safeParse({
      ...valid,
      disposition: 'preserve',
      requiresPaidApproval: false,
      vectorChange: 'changes',
    });
    assert.equal(result.success, false);
  });

  it('rejects an unknown kind, disposition, or provenance rather than coercing it', () => {
    for (const patch of [
      { kind: 'whatever' },
      { disposition: 'delete_everything' },
      { provenance: 'probably_fine' },
      { contentChange: 'maybe' },
      { costConfidence: 'cheap' },
    ]) {
      assert.equal(termDeletionImpactSchema.safeParse({ ...valid, ...patch }).success, false, JSON.stringify(patch));
    }
  });

  it('parseTermDeletionImpacts throws rather than silently dropping a malformed artifact', () => {
    // Dropping a row is exactly how an artifact stops being reviewed, so this must fail loudly.
    assert.throws(() => parseTermDeletionImpacts([{ kind: 'nonsense' }]), /Invalid canonical term deletion impact/);
  });

  it('defaults lineage.appliedTermIds so a partial lineage record still parses', () => {
    assert.deepEqual(termDeletionLineageSchema.parse({}), { appliedTermIds: [] });
    assert.throws(() => termDeletionLineageSchema.parse({ appliedTermIds: 'not-an-array' }));
  });

  it('accepts a recorded term-map hash, the one lineage field production already stores', () => {
    assert.deepEqual(termDeletionLineageSchema.parse({ termMapHash: 'abc123' }), {
      appliedTermIds: [],
      termMapHash: 'abc123',
    });
    assert.throws(() => termDeletionLineageSchema.parse({ termMapHash: '' }));
  });

  it('parses an inventory whose entries declare every disposition, and rejects an unknown one', () => {
    const entry = {
      kind: 'embedding_index_record',
      enumerated: 2,
      loaded: true,
      byDisposition: {
        preserve: 0,
        invalidate: 0,
        regenerate: 0,
        targeted_reembed: 0,
        review_required: 2,
        blocked: 0,
      },
      knownPaidCallEstimate: 0,
      costIsFullyKnown: false,
    };
    assert.equal(termDeletionInventoryEntrySchema.safeParse(entry).success, true);
    // A disposition count with an unknown key would make the record's totals silently incomplete.
    assert.equal(
      termDeletionInventoryEntrySchema.safeParse({
        ...entry,
        byDisposition: { ...entry.byDisposition, deleted_everything: 3 },
      }).success,
      false,
    );
  });
});

/**
 * Phase 5: proving derivation from a recorded term-map hash, and the narrow list of artifacts an applied
 * delete is allowed to write.
 *
 * The hash is provenance, not text: a recorded value matched against a recomputed one. No case below passes
 * the classifier any string that could be compared against a spelling.
 */
describe('classifyDeletionImpact: derivation proven by a recorded term-map hash', () => {
  const SESSION = 'sample_character_spinoff_11111111_iRmU';
  const withHashes = {
    deletedTermIds: [SAMPLESESSION_ROW],
    preDeletionTermMapHashes: new Map([[SESSION, 'hash-of-the-map-that-contains-the-term']]),
  };
  const indexRow: DeletionImpactCandidate = {
    kind: 'embedding_index_record',
    artifactId: 'idx-1',
    scopeId: SESSION,
    lineage: { appliedTermIds: [], termMapHash: 'hash-of-the-map-that-contains-the-term' },
    inputChanged: true,
  };

  it('treats a recorded hash equal to the scope current hash as proof of derivation', () => {
    const impact = classifyDeletionImpact(indexRow, withHashes);
    assert.equal(impact.provenance, 'demonstrably_term_derived');
    assert.equal(impact.disposition, 'regenerate');
  });

  it('leaves a recorded hash that matches nothing unproven, because a near miss is not a proof', () => {
    const impact = classifyDeletionImpact(
      { ...indexRow, lineage: { appliedTermIds: [], termMapHash: 'a-different-revisions-hash' } },
      withHashes,
    );
    // `preserve` backed by `unknown` — "there is no reason to touch this", not "proven safe" — which is the
    // same honest state every other unprovable lineage lands in, and the selector leaves it alone.
    assert.equal(impact.provenance, 'unknown');
    assert.equal(impact.disposition, 'preserve');
    assert.equal(selectDeletionDeactivations([impact]).length, 0);
  });

  it('leaves a recorded hash unproven when the scope hash was never recomputed', () => {
    const impact = classifyDeletionImpact(indexRow, { deletedTermIds: [SAMPLESESSION_ROW] });
    assert.equal(impact.provenance, 'unknown');
    assert.equal(selectDeletionDeactivations([impact]).length, 0);
  });

  it('does not match a recorded hash against another scope hash', () => {
    const impact = classifyDeletionImpact(
      { ...indexRow, scopeId: 'sample_character_spinoff_other_11111111_iRmU' },
      withHashes,
    );
    assert.equal(impact.provenance, 'unknown');
    assert.equal(selectDeletionDeactivations([impact]).length, 0);
  });
});

describe('selectDeletionDeactivations: only a proved-stale projection may be written', () => {
  const proved = (overrides: Partial<Parameters<typeof classifyDeletionImpact>[0]> = {}): TermDeletionImpact =>
    classifyDeletionImpact(
      {
        kind: 'embedding_index_record',
        artifactId: 'idx-1',
        scopeId: 'session-1',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW] },
        inputChanged: true,
        ...overrides,
      } as Parameters<typeof classifyDeletionImpact>[0],
      CONTEXT,
    );

  it('selects a proved-stale index row and reports its own reason', () => {
    const selected = selectDeletionDeactivations([proved()]);
    assert.equal(selected.length, 1);
    assert.equal(selected[0]!.artifactId, 'idx-1');
    assert.ok(selected[0]!.reason.length > 0);
  });

  it('never selects an artifact with no proof of derivation', () => {
    const unproven = classifyDeletionImpact({ kind: 'embedding_index_record', artifactId: 'idx-1' }, CONTEXT);
    assert.equal(unproven.disposition, 'review_required');
    assert.equal(selectDeletionDeactivations([unproven]).length, 0);
  });

  it('never selects an artifact that is proved correct', () => {
    const correct = proved({ inputChanged: false });
    assert.equal(correct.disposition, 'preserve');
    assert.equal(selectDeletionDeactivations([correct]).length, 0);
  });

  it('never selects a document or a generated field, so a delete cannot remove correct retrieval', () => {
    for (const kind of ['embedding_vector', 'embedding_metadata', 'chat_turn_derived', 'recap_content'] as const) {
      const impact = classifyDeletionImpact(
        { kind, artifactId: 'a-1', lineage: { appliedTermIds: [SAMPLESESSION_ROW] }, inputChanged: true },
        CONTEXT,
      );
      assert.equal(selectDeletionDeactivations([impact]).length, 0, `${kind} must not be written by a delete`);
    }
  });

  it('never selects an authoritative record, even with fabricated lineage and a changed input', () => {
    const impact = classifyDeletionImpact(
      {
        kind: 'chat_turn_authoritative_text',
        artifactId: 'turn-1',
        lineage: { appliedTermIds: [SAMPLESESSION_ROW] },
        inputChanged: true,
      },
      CONTEXT,
    );
    assert.equal(impact.disposition, 'preserve');
    assert.equal(selectDeletionDeactivations([impact]).length, 0);
  });

  it('returns ids in a stable order, so the same classification always yields the same plan', () => {
    const second = proved({ artifactId: 'idx-0' });
    const first = proved();
    assert.deepEqual(
      selectDeletionDeactivations([second, first]).map((item) => item.artifactId),
      selectDeletionDeactivations([first, second]).map((item) => item.artifactId),
    );
  });
});
