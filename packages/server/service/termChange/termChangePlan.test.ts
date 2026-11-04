import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { METADATA_TYPES } from '@rita-berenice/shared/config';
import {
  TERM_CHANGE_GROUPS,
  TERM_DELETION_ARTIFACT_KINDS,
  termChangeRequestSchema,
  type TermChangePreview,
  type TermChangeRequest,
} from '@rita-berenice/shared/domain';

import {
  confirmTermChangePlan,
  deterministicCharacterTermId,
  planTermChange,
  type TermChangeIndexRecordRow,
  type TermChangeMutation,
  type TermChangeSnapshot,
  type TermChangeTurnRow,
} from './termChangePlan.js';
import { computeTermMapHash } from '../../util/enrichmentCacheUtils.js';

/**
 * The default request carries a replacement spelling, because three of the four operations require one.
 *
 * A `delete` must not carry any, so the helper drops it rather than letting each delete case remember
 * to: a case that passes `canonicalEnglishTerm` for a delete would then fail as a malformed request
 * rather than testing the delete it was written for.
 */
const request = (overrides: Partial<Parameters<typeof termChangeRequestSchema.parse>[0]> = {}): TermChangeRequest => {
  const merged: Record<string, unknown> = {
    characterId: 'sample_character_abc',
    koreanTerm: '샘플용어',
    canonicalEnglishTerm: 'SampleTerm',
    ...overrides,
  };
  return termChangeRequestSchema.parse(
    merged.operation === 'delete' && !('canonicalEnglishTerm' in overrides)
      ? { ...merged, canonicalEnglishTerm: undefined }
      : merged,
  );
};

const turn = (
  overrides: Partial<Omit<TermChangeTurnRow, 'data'>> & { data?: Record<string, unknown> } = {},
): TermChangeTurnRow => ({
  chatTurnId: 'turn-1',
  sessionId: 'sample_character_abc_0_11111111',
  characterId: 'sample_character_abc',
  sequence: 0,
  updatedAt: '2026-01-01T00:00:00.000Z',
  data: {},
  ...overrides,
});

const snapshot = (overrides: Partial<TermChangeSnapshot> = {}): TermChangeSnapshot => ({
  characterId: 'sample_character_abc',
  termRows: [
    {
      termId: 'term-character',
      termType: METADATA_TYPES.CHARACTER,
      scopeId: 'sample_character_abc',
      characterId: 'sample_character_abc',
      sessionId: null,
      koreanTerm: '샘플용어',
      englishTerm: 'SampleTermOld',
      data: {
        termId: 'term-character',
        koreanTerm: '샘플용어',
        initialTerm: 'SampleTermOld',
        englishTerm: 'SampleTermOld',
      },
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      termId: 'term-session',
      termType: METADATA_TYPES.SESSION,
      scopeId: 'sample_character_abc_0_11111111',
      characterId: 'sample_character_abc',
      sessionId: 'sample_character_abc_0_11111111',
      koreanTerm: '샘플용어',
      englishTerm: 'SampleTerm',
      data: { termId: 'term-session', koreanTerm: '샘플용어', initialTerm: 'SampleTerm', englishTerm: 'SampleTerm' },
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  chatTurns: [],
  recaps: [],
  embeddings: [],
  lores: [],
  histories: [],
  pendingJobs: [],
  ...overrides,
});

const staleTurn = () =>
  turn({
    data: {
      chatTurnId: 'turn-1',
      summary: 'SampleTermOld watched the core from a distance.',
      memoryChunk: 'The SampleTermOld core answered sample_character_cares_for_sampletermold quietly.',
      dialogueAct: 'reflect',
      keywordList: ['sampletermold', 'core'],
      topicList: ['core_activation'],
      entityList: ['character:SampleTermOld', 'location:DarkForest'],
      actionList: ['sample_character_watches_sampletermold'],
      flagList: ['first_sampletermold_sighting'],
      relationshipShiftList: ['sample_character-sampletermold:trust_increased'],
      request: { entries: [{ type: 'dialogue', prompt: '샘플용어 코어는 빛났다.' }] },
      response: { entries: [{ type: 'dialogue', prompt: 'The SampleTermOld core answered.' }] },
    },
  });

const groupsOf = (mutations: TermChangeMutation[]) => mutations.map((mutation) => mutation.group);
const findMutation = <K extends TermChangeMutation['kind']>(mutations: TermChangeMutation[], kind: K) =>
  mutations.find((mutation) => mutation.kind === kind);
/** `find` alone does not narrow a discriminated union, so a typed lookup is needed to read a field. */
const findTypedMutation = <K extends TermChangeMutation['kind']>(
  mutations: TermChangeMutation[],
  kind: K,
): Extract<TermChangeMutation, { kind: K }> | undefined =>
  mutations.find((mutation): mutation is Extract<TermChangeMutation, { kind: K }> => mutation.kind === kind);

describe('planTermChange: request contract', () => {
  it('requires a canonical replacement for a correction', () => {
    const parsed = termChangeRequestSchema.safeParse({ characterId: 'c', koreanTerm: 'k' });
    assert.equal(parsed.success, false);
  });

  it('refuses a canonical replacement equal to the Korean term', () => {
    const parsed = termChangeRequestSchema.safeParse({
      characterId: 'c',
      koreanTerm: 'SampleTerm',
      canonicalEnglishTerm: 'sampleterm',
    });
    assert.equal(parsed.success, false);
  });

  it('requires a distinct duplicate for a merge', () => {
    const parsed = termChangeRequestSchema.safeParse({
      operation: 'merge',
      characterId: 'c',
      koreanTerm: 'a',
      duplicateKoreanTerm: 'a',
      canonicalEnglishTerm: 'SampleTerm',
    });
    assert.equal(parsed.success, false);
  });
});

describe('planTermChange: canonical term rows', () => {
  it('sets the canonical English spelling on every scope and keeps the first LLM suggestion', () => {
    const { preview, mutations } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request());
    const update = findMutation(mutations, 'term_row_update');
    assert.ok(update && update.kind === 'term_row_update');
    assert.equal(update.englishTerm, 'SampleTerm');
    // The superseded spelling stays as history and never becomes a second active value.
    assert.equal(update.data.initialTerm, 'SampleTermOld');
    assert.equal(update.data.englishTerm, 'SampleTerm');
    assert.equal(
      preview.affectedScopes.filter((scope) => scope.action === 'keep').length,
      1,
      'the session row that already says SampleTerm is left alone',
    );
  });

  it('leaves session rows alone when session scopes are excluded', () => {
    const { mutations } = planTermChange(
      snapshot({ chatTurns: [staleTurn()] }),
      request({ includeSessionScopes: false }),
    );
    assert.equal(mutations.filter((mutation) => mutation.kind === 'term_row_update').length, 1);
  });

  it('is blocked when the character has no row for the Korean term', () => {
    const { preview } = planTermChange(snapshot({ termRows: [] }), request());
    assert.ok(preview.blocked.some((reason) => reason.includes('No term row')));
  });
});

describe('planTermChange: field-aware propagation', () => {
  it('rewrites the named generated fields of a turn', () => {
    const { mutations } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request());
    const update = findMutation(mutations, 'chat_turn_update');
    assert.ok(update && update.kind === 'chat_turn_update');
    const data = update.data;
    assert.equal(data.summary, 'SampleTerm watched the core from a distance.');
    assert.equal(data.memoryChunk, 'The SampleTerm core answered sample_character_cares_for_sampleterm quietly.');
    assert.deepEqual(data.keywordList, ['sampleterm', 'core']);
    assert.deepEqual(data.entityList, ['character:SampleTerm', 'location:DarkForest']);
    assert.deepEqual(data.actionList, ['sample_character_watches_sampleterm']);
    assert.deepEqual(data.flagList, ['first_sampleterm_sighting']);
    assert.deepEqual(data.relationshipShiftList, ['sample_character-sampleterm:trust_increased']);
  });

  it('never touches the raw conversation unless authoritative text is explicitly included', () => {
    const before = snapshot({ chatTurns: [staleTurn()] });
    const excluded = planTermChange(before, request());
    const rawMutation = excluded.mutations.find(
      (mutation) => mutation.kind === 'chat_turn_update' && mutation.group === 'chat_turn_authoritative_text',
    );
    assert.equal(rawMutation, undefined, 'no raw-text write by default');
    const derived = excluded.mutations.find(
      (mutation): mutation is Extract<TermChangeMutation, { kind: 'chat_turn_update' }> =>
        mutation.kind === 'chat_turn_update' && mutation.group === 'chat_turn_derived',
    );
    assert.deepEqual(
      (derived?.data.response as { entries: Array<{ prompt: string }> }).entries[0]?.prompt,
      'The SampleTermOld core answered.',
    );

    const reported = excluded.preview.groups.find((group) => group.group === 'chat_turn_authoritative_text');
    assert.equal(reported?.applicable, false);
    assert.equal(reported?.updateCount, 1, 'the raw occurrence is still reported');

    const included = planTermChange(before, request({ includeAuthoritativeSourceText: true }));
    assert.ok(included.mutations.some((mutation) => mutation.group === 'chat_turn_authoritative_text'));
  });

  it('rewrites recap flags but reports imported Rofan summaries instead of rewriting them', () => {
    const { preview, mutations } = planTermChange(
      snapshot({
        recaps: [
          {
            recapId: 'recap-generated',
            sessionId: 'sample_character_abc_0_11111111',
            characterId: 'sample_character_abc',
            userId: 'u1',
            recapType: METADATA_TYPES.RECAP,
            data: {
              content: 'SampleTermOld remained silent.',
              flagList: ['sample_character_cares_for_sampletermold'],
              type: 'recap',
            },
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            recapId: 'recap-rofan',
            sessionId: 'sample_character_abc_0_11111111',
            characterId: 'sample_character_abc',
            userId: 'u1',
            recapType: METADATA_TYPES.SUMMARY,
            data: { content: 'SampleTermOld appeared in the episode.', flagList: [], type: 'summary' },
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      request({ allowPaidReembed: true }),
    );
    const flags = mutations.find((mutation) => mutation.group === 'recap_flags');
    assert.ok(flags && flags.kind === 'recap_update');
    assert.deepEqual(flags.data.flagList as string[], ['sample_character_cares_for_sampleterm']);
    assert.equal(
      mutations.some((mutation) => mutation.kind === 'recap_update' && mutation.recapId === 'recap-rofan'),
      false,
      'an imported Rofan summary is never rewritten',
    );
    const rofan = preview.groups.find((group) => group.group === 'recap_authoritative_summary');
    assert.equal(rofan?.applicable, false);
    assert.equal(rofan?.updateCount, 1);
    assert.ok(preview.warnings.some((warning) => warning.includes('Rofan')));
  });

  it('reports a noncanonical variant that no term row stores', () => {
    const { preview } = planTermChange(
      snapshot({
        termRows: [snapshot().termRows[1]!],
        chatTurns: [staleTurn()],
      }),
      request(),
    );
    const variants = preview.replacements
      .filter((item) => item.origin === 'noncanonical_variant')
      .map((item) => item.from);
    assert.ok(variants.includes('SampleTermOld'), `expected SampleTermOld, got ${JSON.stringify(variants)}`);
  });
});

describe('planTermChange: re-embedding classification', () => {
  it('treats a chat turn correction as metadata-only, with no paid call', () => {
    const { preview, mutations } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request());
    assert.equal(mutations.filter((mutation) => mutation.kind === 'embedding_reembed').length, 0);
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 0);
    assert.equal(preview.totals.metadataOnlyEmbeddingRows, 0);
    assert.equal(preview.blocked.length, 0);
  });

  it('writes chat embedding metadata without asking for a provider call', () => {
    const { preview, mutations } = planTermChange(
      snapshot({
        chatTurns: [staleTurn()],
        embeddings: [
          {
            embeddingId: 'emb-1',
            sourceType: 'chat',
            sourceId: 'turn-1',
            contentType: 'primary',
            content: 'User (u): "샘플용어 코어는 빛났다."\nCharacter (c): "The SampleTermOld core answered."',
            contentHash: 'hash',
            metadata: {
              summary: 'SampleTermOld watched the core from a distance.',
              memoryChunk: 'x',
              dialogueAct: 'reflect',
            },
            active: true,
            userId: 'u1',
            characterId: 'sample_character_abc',
            sessionId: 'sample_character_abc_0_11111111',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      request(),
    );
    const update = findMutation(mutations, 'embedding_metadata_update');
    assert.ok(update && update.kind === 'embedding_metadata_update');
    assert.equal(update.metadata.summary, 'SampleTerm watched the core from a distance.');
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 0);
    assert.equal(preview.totals.metadataOnlyEmbeddingRows, 1);
  });

  it('does not re-embed a recap whose flags changed but whose content did not', () => {
    // A flag is tag text, not embedded text. Billing a regeneration for it would spend money to
    // produce the same vector, which is the mistake this classification exists to prevent.
    const sample_character = {
      termRows: [
        {
          termId: 'term-sample_character',
          termType: METADATA_TYPES.CHARACTER,
          scopeId: 'sample_character_abc',
          characterId: 'sample_character_abc',
          sessionId: null,
          koreanTerm: '샘플캐릭터',
          englishTerm: 'Sample Character',
          data: {
            termId: 'term-sample_character',
            koreanTerm: '샘플캐릭터',
            initialTerm: 'Sample Character',
            englishTerm: 'Sample Character',
          },
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      recaps: [
        {
          recapId: 'recap-1',
          sessionId: 'sample_character_abc_0_11111111',
          characterId: 'sample_character_abc',
          userId: 'u1',
          recapType: METADATA_TYPES.RECAP,
          data: {
            content: 'Sample Character stayed quiet the whole time.',
            flagList: ['hanso_apologized'],
            type: 'recap',
          },
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      embeddings: [
        {
          embeddingId: 'emb-recap',
          sourceType: 'recap',
          sourceId: 'recap-1',
          contentType: 'primary',
          content: 'Sample Character stayed quiet the whole time.',
          contentHash: 'hash',
          metadata: {},
          active: true,
          userId: 'u1',
          characterId: 'sample_character_abc',
          sessionId: 'sample_character_abc_0_11111111',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    };
    const sample_characterRequest = request({ koreanTerm: '샘플캐릭터', canonicalEnglishTerm: 'Sample Character' });
    const { preview, mutations } = planTermChange(snapshot(sample_character), sample_characterRequest);
    assert.equal(mutations.filter((mutation) => mutation.group === 'recap_flags').length, 1);
    assert.equal(mutations.filter((mutation) => mutation.kind === 'embedding_reembed').length, 0);
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 0);
    assert.equal(preview.blocked.length, 0, 'a tag-only change must never be blocked on a paid re-embed');
  });

  it('classifies a recap content change as a paid re-embed and blocks it until confirmed', () => {
    const base = snapshot({
      recaps: [
        {
          recapId: 'recap-1',
          sessionId: 'sample_character_abc_0_11111111',
          characterId: 'sample_character_abc',
          userId: 'u1',
          recapType: METADATA_TYPES.RELATIONSHIP,
          data: { content: 'Sample Character grew closer to SampleTermOld.', flagList: [], type: 'relationship' },
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      embeddings: [
        {
          embeddingId: 'emb-recap',
          sourceType: 'recap',
          sourceId: 'recap-1',
          contentType: 'primary',
          content: 'Sample Character grew closer to SampleTermOld.',
          contentHash: 'hash',
          metadata: {},
          active: true,
          userId: 'u1',
          characterId: 'sample_character_abc',
          sessionId: 'sample_character_abc_0_11111111',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const unconfirmed = planTermChange(base, request());
    assert.equal(unconfirmed.preview.totals.contentChangedEmbeddingRows, 1);
    assert.equal(unconfirmed.preview.totals.expectedPaidEmbeddingCalls, 1);
    assert.ok(unconfirmed.preview.blocked.some((reason) => reason.includes('paid re-embed')));
    assert.equal(unconfirmed.mutations.filter((mutation) => mutation.kind === 'embedding_reembed').length, 1);

    const confirmed = planTermChange(base, request({ allowPaidReembed: true, maxPaidEmbeddingCalls: 1 }));
    assert.equal(confirmed.preview.blocked.length, 0);

    const overCeiling = planTermChange(base, request({ allowPaidReembed: true, maxPaidEmbeddingCalls: 0 }));
    assert.ok(overCeiling.preview.blocked.some((reason) => reason.includes('ceiling')));
  });
});

describe('planTermChange: merge and delete semantics', () => {
  const duplicate = {
    termId: 'term-duplicate',
    termType: METADATA_TYPES.CHARACTER,
    scopeId: 'sample_character_abc',
    characterId: 'sample_character_abc',
    sessionId: null,
    koreanTerm: '샘플용어',
    englishTerm: 'SampleTermOld',
    data: {
      termId: 'term-duplicate',
      koreanTerm: '샘플용어',
      initialTerm: 'SampleTermOld',
      englishTerm: 'SampleTermOld',
    },
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('deletes the losing row of a merge and replaces its spelling in generated data', () => {
    const { preview, mutations } = planTermChange(
      snapshot({ termRows: [...snapshot().termRows, duplicate], chatTurns: [staleTurn()] }),
      request({ operation: 'merge', duplicateKoreanTerm: '샘플용어' }),
    );
    assert.ok(
      mutations.some((mutation) => mutation.kind === 'term_row_delete' && mutation.termId === 'term-duplicate'),
    );
    assert.ok(
      mutations.some((mutation) => mutation.kind === 'term_row_update' && mutation.termId === 'term-character'),
    );
    assert.equal(preview.totals.termRowsDeleted, 1);
    const derived = mutations.find(
      (mutation): mutation is Extract<TermChangeMutation, { kind: 'chat_turn_update' }> =>
        mutation.kind === 'chat_turn_update' && mutation.group === 'chat_turn_derived',
    );
    assert.equal(derived?.data.summary, 'SampleTerm watched the core from a distance.');
  });

  it('never leaves a superseded spelling as an active value after a merge', () => {
    const { preview } = planTermChange(
      snapshot({ termRows: [...snapshot().termRows, duplicate], chatTurns: [staleTurn()] }),
      request({ operation: 'merge', duplicateKoreanTerm: '샘플용어' }),
    );
    assert.equal(preview.toEnglishTerm, 'SampleTerm');
    assert.ok(preview.replacements.every((rule) => rule.to === 'SampleTerm'));
  });

  it('blocks a delete while generated values still spell the removed term', () => {
    const { preview, mutations } = planTermChange(
      snapshot({ chatTurns: [staleTurn()] }),
      request({ operation: 'delete' }),
    );
    assert.ok(mutations.some((mutation) => mutation.kind === 'term_row_delete'));
    assert.equal(mutations.filter((mutation) => mutation.group === 'chat_turn_derived').length, 0);
    assert.ok(preview.blocked.some((reason) => reason.includes('does not choose a replacement')));
  });

  it('allows a delete once nothing spells the removed term', () => {
    const { preview } = planTermChange(snapshot(), request({ operation: 'delete' }));
    assert.equal(preview.blocked.length, 0);
    assert.equal(preview.toEnglishTerm, undefined);
    assert.equal('toEnglishTerm' in preview, false);
  });

  /**
   * Production found `샘플단어`/Sample Word with 18 generated occurrences, which made the row permanently
   * undeletable: a delete is refused while occurrences remain, and no operation could remove them
   * without rewriting ordinary English prose. Confirming the term was never a proper noun is the
   * reviewed way out, and it removes only the row.
   */
  it('permits a delete of a confirmed ordinary noun and rewrites none of its occurrences', () => {
    const { preview, mutations } = planTermChange(
      snapshot({ chatTurns: [staleTurn()] }),
      request({ operation: 'delete', confirmNotAProperNoun: true }),
    );
    assert.equal(preview.blocked.length, 0);
    assert.ok(mutations.some((mutation) => mutation.kind === 'term_row_delete'));
    // The occurrences are ordinary prose and must be left exactly as they are.
    assert.equal(mutations.filter((mutation) => mutation.group === 'chat_turn_derived').length, 0);
    assert.ok(preview.warnings.some((warning) => warning.includes('ordinary prose')));
  });

  it('still refuses the same delete without the confirmation', () => {
    const { preview } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request({ operation: 'delete' }));
    assert.ok(preview.blocked.some((reason) => reason.includes('confirm that instead')));
  });

  it('changes the plan digest when the confirmation is added, so a blocked plan cannot be applied', () => {
    // Without this, a plan previewed as a refused proper-noun delete could be applied by setting the
    // flag afterwards, because the digest would not have covered it.
    const blocked = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request({ operation: 'delete' }));
    const confirmed = planTermChange(
      snapshot({ chatTurns: [staleTurn()] }),
      request({ operation: 'delete', confirmNotAProperNoun: true }),
    );
    assert.notEqual(blocked.preview.planId, confirmed.preview.planId);
    assert.equal(confirmed.preview.confirmNotAProperNoun, true);
  });

  it('refuses to read a delete with no term row to remove', () => {
    const { preview } = planTermChange(snapshot({ termRows: [] }), request({ operation: 'delete' }));
    assert.ok(preview.blocked.some((reason) => reason.includes('nothing to delete')));
  });
});

describe('planTermChange: delete preview impact classification (Phase 2)', () => {
  const deleteRequest = request({ operation: 'delete', confirmNotAProperNoun: true });

  it('attaches a per-artifact classification to a delete preview', () => {
    const { preview } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), deleteRequest);
    const impact = preview.deletionImpact;
    assert.ok(impact, 'a delete preview must carry the impact classification');
    assert.ok(impact.artifacts.length > 0);
    // The rows being removed are classified alongside everything they might affect.
    assert.ok(impact.artifacts.some((a) => a.kind === 'canonical_term_row' && a.disposition === 'invalidate'));
    // The authoritative transcript is nominated and stated as preserved, not silently omitted.
    assert.ok(impact.artifacts.some((a) => a.kind === 'chat_turn_authoritative_text' && a.disposition === 'preserve'));
    assert.equal(impact.totals.byDisposition.preserve > 0, true);
  });

  it('reports the cost as NOT fully known while lineage is absent, rather than claiming zero', () => {
    const { preview } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), deleteRequest);
    const impact = preview.deletionImpact!;
    // No row in the snapshot carries recorded lineage, so most artifacts must be review-required.
    assert.equal(impact.totals.reviewRequiredCount > 0, true);
    assert.equal(impact.totals.costIsFullyKnown, false);
    const warning = preview.warnings.find((w) => w.includes('Impact classification'));
    assert.ok(warning, 'the preview must state the classification');
    assert.match(warning!, /NOT fully known/);
    assert.match(warning!, /review-required rather than being rewritten/);
    // Phase 5 changed the claim from "this plan touches nothing" to a precise one: the delete itself
    // spends nothing, and the unknown cost belongs to regeneration that is deliberately deferred.
    assert.match(warning!, /this delete makes none/);
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 0);
  });

  it('classifies a vector as a targeted re-embed only when recorded lineage and a changed input both prove it', () => {
    const embedding = {
      embeddingId: 'emb-1',
      sourceType: 'chat',
      sourceId: 'turn-1',
      contentType: 'conversation',
      content: 'raw conversation text',
      contentHash: 'h-content',
      // Lineage names the deleted term row, and the recorded input hash differs post-deletion.
      metadata: { appliedTermIds: ['term-session'], inputHash: 'h-stale' },
      active: true,
      userId: 'user-1',
      characterId: 'sample_character_abc',
      sessionId: 'sample_character_abc_0_11111111',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const withLineage = planTermChange(
      snapshot({ chatTurns: [], embeddings: [embedding] }),
      request({ operation: 'delete', confirmNotAProperNoun: true }),
    ).preview.deletionImpact!;
    // `inputChanged` is never asserted by the planner, so proven lineage alone still cannot re-embed.
    const vector = withLineage.artifacts.find((a) => a.kind === 'embedding_vector')!;
    assert.equal(vector.disposition, 'review_required');
    assert.equal(vector.costConfidence, 'unknown');
    assert.equal(withLineage.totals.costIsFullyKnown, false);
  });

  it('omits the classification entirely for non-delete operations, so their previews are unchanged', () => {
    const operations = [
      { operation: 'correct' as const },
      { operation: 'create' as const },
      { operation: 'merge' as const, duplicateKoreanTerm: '샘플용어' },
    ];
    for (const overrides of operations) {
      const { preview } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request(overrides));
      assert.equal(preview.deletionImpact, undefined, `${overrides.operation} must not carry a delete classification`);
    }
  });

  it('keeps the classification outside the plan digest, so it cannot invalidate a reviewed plan', () => {
    // Two plans over identical data must digest identically even though only one carries the
    // advisory section, because the digest covers what will be written and nothing else.
    const a = planTermChange(snapshot({ chatTurns: [staleTurn()] }), deleteRequest).preview;
    const b = planTermChange(snapshot({ chatTurns: [staleTurn()] }), deleteRequest).preview;
    assert.equal(a.planId, b.planId);
    assert.ok(a.deletionImpact);
  });
});

/**
 * Phase 4: the read-only artifact inventory.
 *
 * The property under test throughout is that an artifact kind the server never looked at is reported as
 * *unknown* rather than as zero. That distinction is the whole reason this phase exists: index rows and
 * enrichment cache lines both outlived a delete precisely because no preview ever counted them, so a
 * silent empty result would have been the same bug with better manners.
 */
describe('planTermChange: delete preview artifact inventory (Phase 4)', () => {
  const deleteRequest = request({ operation: 'delete', confirmNotAProperNoun: true });

  const indexRecord = (overrides: Partial<TermChangeIndexRecordRow> = {}): TermChangeIndexRecordRow => ({
    embeddingId: 'idx-1',
    contentType: 'KEYWORD',
    sourceType: 'chat',
    sourceId: 'turn-1',
    content: 'sampletermold',
    contentHash: 'h-idx',
    metadata: {},
    active: true,
    sessionId: 'sample_character_abc_0_11111111',
    characterId: 'sample_character_abc',
    userId: 'user-1',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  const entryOf = (preview: TermChangePreview, kind: (typeof TERM_DELETION_ARTIFACT_KINDS)[number]) =>
    preview.deletionImpact!.inventory!.entries.find((entry) => entry.kind === kind)!;

  it('enumerates every declared artifact kind, so no kind can be silently omitted', () => {
    const { preview } = planTermChange(snapshot(), deleteRequest);
    const inventory = preview.deletionImpact!.inventory!;
    assert.deepEqual(
      inventory.entries.map((entry) => entry.kind),
      [...TERM_DELETION_ARTIFACT_KINDS],
      'the inventory must name every kind in the contract, in contract order',
    );
    assert.ok(inventory.totalEnumerated >= 2, 'the two term rows are classified and counted');
  });

  it('counts index rows that the document query alone would never have found', () => {
    const { preview } = planTermChange(snapshot({ indexRecords: [indexRecord()] }), deleteRequest);
    const entry = entryOf(preview, 'embedding_index_record');
    assert.equal(entry.loaded, true);
    assert.equal(entry.enumerated, 1);
    assert.ok(preview.warnings.some((warning) => warning.includes('Artifact inventory')));
    assert.match(
      preview.warnings.find((warning) => warning.includes('Artifact inventory'))!,
      /read-only - nothing is cleaned up or regenerated/,
    );
  });

  it('reports an un-queried kind as loaded: false rather than as a count of zero', () => {
    // `indexRecords` is absent, exactly as it is when the loader is not given one. The count is unknown.
    const { preview } = planTermChange(snapshot(), deleteRequest);
    const entry = entryOf(preview, 'embedding_index_record');
    assert.equal(entry.loaded, false);
    assert.equal(entry.enumerated, 0);
    const warning = preview.warnings.find((line) => line.includes('Artifact inventory'))!;
    assert.match(warning, /NOT loaded, so these counts are unknown rather than zero/);
    assert.match(warning, /derived index rows/);
  });

  it('separates a loaded-and-empty kind from a never-loaded kind', () => {
    // This is the distinction the whole phase turns on, so it is asserted directly rather than inferred.
    const { preview } = planTermChange(snapshot({ indexRecords: [] }), deleteRequest);
    const indexEntry = entryOf(preview, 'embedding_index_record');
    const cacheEntry = entryOf(preview, 'enrichment_cache_entry');
    assert.deepEqual([indexEntry.loaded, indexEntry.enumerated], [true, 0]);
    assert.equal(cacheEntry.loaded, false, 'the enrichment cache is a local file, never a server-side query');
    assert.equal(cacheEntry.enumerated, 0);
  });

  it('never selects an index row on the strength of its token matching the deleted spelling', () => {
    // The row's token is `sampletermold`, the very spelling being deleted. That coincidence is not evidence: an
    // index row holding an ordinary word is a correct keyword, not a corrupted name.
    //
    // Phase 6 changed the outcome for this row, and deliberately not because of the token. It is now reached
    // through `scope_generator_derived` — the scope argument — and the assertion that pins *why* is the one
    // that runs it against an unrelated token and requires the identical result. So the evidence is the scope,
    // and this test's job is to say so.
    const matching = planTermChange(
      snapshot({ indexRecords: [indexRecord({ content: 'sampletermold', metadata: {} })] }),
      deleteRequest,
    );
    const unrelated = planTermChange(
      snapshot({ indexRecords: [indexRecord({ content: 'common_word', metadata: {} })] }),
      deleteRequest,
    );
    const artifactOf = (plan: { preview: TermChangePreview }) =>
      plan.preview.deletionImpact!.artifacts.find((a) => a.kind === 'embedding_index_record')!;

    assert.equal(artifactOf(matching).provenance, artifactOf(unrelated).provenance);
    assert.equal(artifactOf(matching).disposition, artifactOf(unrelated).disposition);
    // Not `demonstrably_term_derived`: nothing recorded that this term produced this row, and the preview
    // must not read as though it did.
    assert.equal(artifactOf(matching).provenance, 'scope_generator_derived');
    assert.notEqual(artifactOf(matching).provenance, 'demonstrably_term_derived');
  });

  it('regenerates an index row only on explicit term-derived lineage plus a changed input', () => {
    const { preview } = planTermChange(
      snapshot({
        indexRecords: [
          indexRecord({
            metadata: { appliedTermIds: ['term-session'], inputHash: 'h-stale' },
          }),
        ],
      }),
      deleteRequest,
    );
    const artifact = preview.deletionImpact!.artifacts.find((a) => a.kind === 'embedding_index_record')!;
    // The planner never asserts `inputChanged`, so proven lineage alone still cannot act — exactly as for
    // a vector. The row is classified, not deleted or re-embedded.
    assert.equal(artifact.disposition, 'review_required');
    assert.equal(artifact.provenance, 'demonstrably_term_derived');
  });

  it('preserves an enrichment cache line whose recorded term-map hash still matches after the delete', () => {
    const { preview } = planTermChange(
      snapshot({
        enrichmentCacheEntries: [
          { cacheKey: 'cache-keep', sourceId: 'sample_character_abc_0_11111111_0_turn', termMapHash: 'empty' },
        ],
      }),
      deleteRequest,
    );
    const artifact = preview.deletionImpact!.artifacts.find((a) => a.kind === 'enrichment_cache_entry')!;
    // Both term rows in the fixture are being deleted, so the session's post-deletion term map is empty and
    // `computeTermMapHash` returns the literal `'empty'` for it. The comparison is arithmetic, not textual:
    // nothing about the line's own generated text was read to reach it.
    assert.equal(artifact.disposition, 'preserve');
    assert.equal(artifact.provenance, 'demonstrably_term_derived');
    assert.equal(artifact.costConfidence, 'exact');
    assert.equal(artifact.paidCallEstimate, 0);
    assert.equal(entryOf(preview, 'enrichment_cache_entry').loaded, true);
  });

  it('regenerates an enrichment cache line whose recorded hash is provably orphaned, at unknown cost', () => {
    const survivingCharacterRow = {
      termId: 'term-other',
      termType: METADATA_TYPES.CHARACTER,
      scopeId: 'sample_character_abc',
      characterId: 'sample_character_abc',
      sessionId: null,
      koreanTerm: '샘플캐릭터',
      englishTerm: 'Sample Character',
      data: {} as Record<string, unknown>,
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const { preview } = planTermChange(
      snapshot({
        termRows: [...snapshot().termRows, survivingCharacterRow],
        enrichmentCacheEntries: [
          { cacheKey: 'cache-orphan', sourceId: 'sample_character_abc_0_11111111_0_turn', termMapHash: 'stale-hash' },
        ],
      }),
      deleteRequest,
    );
    const artifact = preview.deletionImpact!.artifacts.find((a) => a.kind === 'enrichment_cache_entry')!;
    assert.equal(artifact.disposition, 'regenerate');
    assert.equal(artifact.costConfidence, 'unknown', 'a model call cannot be priced in advance');
    assert.equal(artifact.requiresPaidApproval, true);
    assert.match(artifact.reason, /can never be hit again/);
  });

  it('withholds the hash comparison rather than guessing when the consuming scope cannot be resolved', () => {
    // A cache line whose `sourceId` does not decode to a session has no scope to compute a post-deletion
    // hash for, so nothing can be proven about it. Inventing a hash here would manufacture a proof.
    const { preview } = planTermChange(
      snapshot({
        enrichmentCacheEntries: [{ cacheKey: 'cache-ambiguous', sourceId: 'opaque', termMapHash: 'stale-hash' }],
      }),
      deleteRequest,
    );
    const artifact = preview.deletionImpact!.artifacts.find((a) => a.kind === 'enrichment_cache_entry')!;
    assert.equal(artifact.disposition, 'review_required');
    assert.equal(artifact.provenance, 'unknown');
    assert.match(artifact.reason, /no post-deletion hash was computed/);
  });

  it('keeps a cache line with no recorded hash unresolved, since a missing hash is not a matching one', () => {
    const { preview } = planTermChange(
      snapshot({
        enrichmentCacheEntries: [
          { cacheKey: 'cache-nohash', sourceId: 'sample_character_abc_0_11111111_0_turn', termMapHash: null },
        ],
      }),
      deleteRequest,
    );
    const artifact = preview.deletionImpact!.artifacts.find((a) => a.kind === 'enrichment_cache_entry')!;
    assert.equal(artifact.disposition, 'review_required');
    assert.equal(artifact.provenance, 'unknown');
    assert.match(artifact.reason, /No recorded term-map hash/);
  });

  it('recomputes the post-deletion hash from surviving rows only, not from the whole deleted scope', () => {
    // Every character-scope row shares one `scopeId`, so a scope-based filter would drop the character's
    // other surviving terms too. The comparison would then be against a term map that does not exist, which
    // is how a real orphan turns into a false "still live". Asserted against an independently computed hash
    // rather than a disposition, because only the exact value can catch this.
    const survivor = {
      termId: 'term-other',
      termType: METADATA_TYPES.CHARACTER,
      scopeId: 'sample_character_abc',
      characterId: 'sample_character_abc',
      sessionId: null,
      koreanTerm: '샘플캐릭터',
      englishTerm: 'Sample Character',
      data: {} as Record<string, unknown>,
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    // Only the character-scope row is deleted, so the character keeps `샘플캐릭터:Sample Character`.
    const characterOnly = request({
      operation: 'delete',
      canonicalEnglishTerm: undefined,
      includeSessionScopes: false,
      confirmNotAProperNoun: true,
    });
    const { preview } = planTermChange(
      snapshot({
        termRows: [snapshot().termRows[0]!, survivor],
        enrichmentCacheEntries: [
          // The literal `'empty'` is `computeTermMapHash`'s answer for a map with no entries. A line recorded
          // under it was written when the session's prompt term map was empty. After deleting only the
          // character row, the session still inherits `샘플캐릭터:Sample Character`, so the map is *not* empty and the line
          // is a genuine orphan.
          { cacheKey: 'cache-a', sourceId: 'sample_character_abc_0_11111111_0_turn', termMapHash: 'empty' },
        ],
      }),
      characterOnly,
    );
    const artifact = preview.deletionImpact!.artifacts.find((a) => a.kind === 'enrichment_cache_entry')!;
    // `regenerate` is only reachable if the survivor was counted. A scope-based filter would empty the map,
    // hash it to `'empty'`, match the recorded hash and wrongly report the line as `preserve` — the exact
    // "false still-live" this fix exists to prevent.
    assert.notEqual(computeTermMapHash(new Map([['샘플캐릭터', 'Sample Character']])), 'empty');
    assert.equal(artifact.disposition, 'regenerate');
    assert.match(artifact.reason, /can never be hit again/);
  });

  it('preserves authoritative rows and does not act on a queued job, while enumerating both', () => {
    const { preview } = planTermChange(
      snapshot({
        chatTurns: [staleTurn()],
        histories: [
          {
            historyId: 'history-1',
            title: 't',
            summary: 's',
            content: 'c',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        pendingJobs: [
          {
            jobId: 'job-1',
            source: 'background_jobs',
            kind: 'embedding',
            status: 'queued',
            input: {},
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      deleteRequest,
    );
    const byKind = (kind: string) => preview.deletionImpact!.artifacts.filter((a) => a.kind === kind);
    // Ordinary prose and the raw transcript are preserved even though they contain the spelling.
    for (const artifact of [...byKind('chat_turn_authoritative_text'), ...byKind('recap_authoritative_summary')]) {
      assert.equal(artifact.disposition, 'preserve');
      assert.equal(artifact.provenance, 'authoritative_source');
    }
    assert.ok(byKind('historical_audit').every((a) => a.disposition === 'preserve'));
    // The queued job is enumerated and named as unresolved, with the phase that owns it.
    const jobs = byKind('pending_job');
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.disposition, 'review_required');
    assert.match(jobs[0]!.reason, /Phase 6/);
  });

  it('keeps the inventory outside the digest, like the classification it summarises', () => {
    // The isolating pair has to be two plans whose *mutations* are identical and only their advisory
    // inventory differs. An enrichment cache entry is that: injecting one changes every inventory count and
    // changes no mutation, so the digests must match. Index records cannot be used here any more, because
    // Phase 6 legitimately turned them into planned writes.
    const withCache = planTermChange(
      snapshot({
        enrichmentCacheEntries: [{ cacheKey: 'cache-1', sourceId: 'turn-1', termMapHash: 'any-hash' }],
      }),
      deleteRequest,
    ).preview;
    const withoutCache = planTermChange(snapshot(), deleteRequest).preview;
    assert.notEqual(
      withCache.deletionImpact!.inventory!.totalEnumerated,
      withoutCache.deletionImpact!.inventory!.totalEnumerated,
    );
    assert.equal(
      withCache.planId,
      withoutCache.planId,
      'an advisory inventory must never invalidate a plan a reviewer already approved',
    );
  });

  it('executes nothing beyond the term-row delete and the index-row writes Phase 6 added', () => {
    // Phase 4 is read-only by construction, so this asserts it at the level that matters: the plan's
    // mutations are untouched, and no index row, cache line or job is written, superseded or queued.
    const { preview, mutations } = planTermChange(
      snapshot({
        indexRecords: [indexRecord()],
        enrichmentCacheEntries: [{ cacheKey: 'cache-1', sourceId: 'turn-1', termMapHash: 'stale' }],
        pendingJobs: [
          {
            jobId: 'job-1',
            source: 'background_jobs',
            kind: 'embedding',
            status: 'queued',
            input: { content: 'The SampleTermOld core answered.' },
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      deleteRequest,
    );
    // Phase 6 does add one index-row mutation, and that is the point of the phase — so the assertion is
    // narrowed to what must remain true: no *prose* is rewritten, no document embedding is re-embedded, no
    // enrichment cache line is written, and no queued job is superseded by a mere inventory. No rebuild is
    // queued here either, because this fixture has no chat turn to rebuild from.
    assert.deepEqual(
      [...new Set(mutations.map((mutation) => mutation.kind))],
      ['term_row_delete', 'embedding_index_deactivate'],
    );
    assert.equal(
      mutations.some(
        (mutation) =>
          mutation.kind === 'chat_turn_update' ||
          mutation.kind === 'recap_update' ||
          mutation.kind === 'lore_update' ||
          mutation.kind === 'history_update' ||
          mutation.kind === 'pending_job_supersede' ||
          mutation.kind === 'embedding_reembed',
      ),
      false,
      'the inventory and the classification still write no prose, no job and no document vector',
    );
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 0);
    assert.equal(preview.deletionImpact!.totals.knownPaidCallEstimate, 0);
  });
});

describe('planTermChange: stale operational pending jobs', () => {
  it('supersedes a queued job that still carries the superseded spelling', () => {
    const { preview, mutations } = planTermChange(
      snapshot({
        pendingJobs: [
          {
            jobId: 'embedding:turn-2:0:abc',
            source: 'background_jobs',
            kind: 'embedding',
            status: 'queued',
            input: { content: 'Character (c): "The SampleTermOld core answered."' },
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            jobId: 'embedding:turn-3:0:def',
            source: 'background_jobs',
            kind: 'embedding',
            status: 'completed',
            input: { content: 'The SampleTermOld core answered.' },
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      request(),
    );
    const superseded = mutations.filter((mutation) => mutation.kind === 'pending_job_supersede');
    assert.equal(superseded.length, 1, 'a completed job is history, not pending work');
    assert.equal(superseded[0]?.jobId, 'embedding:turn-2:0:abc');
    assert.equal(preview.groups.find((group) => group.group === 'pending_jobs')?.updateCount, 1);
  });
});

describe('planTermChange: determinism and fences', () => {
  const base = () => snapshot({ chatTurns: [staleTurn()] });

  it('produces the same plan digest for the same snapshot', () => {
    const first = planTermChange(base(), request()).preview;
    const second = planTermChange(base(), request()).preview;
    assert.equal(first.planId, second.planId);
  });

  it('produces a different digest when any target row changed', () => {
    const first = planTermChange(base(), request()).preview;
    const drifted = base();
    drifted.chatTurns[0]!.updatedAt = '2026-01-02T00:00:00.000Z';
    assert.notEqual(planTermChange(drifted, request()).preview.planId, first.planId);
  });

  it('produces a different digest when the current spelling differs', () => {
    const first = planTermChange(base(), request()).preview;
    const corrected = base();
    corrected.termRows[0]!.englishTerm = 'SampleTerm';
    corrected.termRows[0]!.updatedAt = '2026-01-03T00:00:00.000Z';
    assert.notEqual(planTermChange(corrected, request()).preview.planId, first.planId);
  });

  it('produces a different digest for different options', () => {
    const first = planTermChange(base(), request()).preview;
    assert.notEqual(planTermChange(base(), request({ includeLore: true })).preview.planId, first.planId);
  });

  it('rejects a confirmation that does not echo the reviewed plan', () => {
    const { preview } = planTermChange(base(), request());
    const confirmation = {
      ...request(),
      apply: true as const,
      planId: preview.planId,
      canonicalEnglishTerm: 'SampleTerm',
    };
    assert.deepEqual(confirmTermChangePlan(preview, confirmation), []);

    assert.ok(
      confirmTermChangePlan(preview, { ...confirmation, planId: 'f'.repeat(64) }).some((problem) =>
        problem.includes('planId'),
      ),
    );
    assert.ok(
      confirmTermChangePlan(preview, { ...confirmation, canonicalEnglishTerm: 'Lyrium' }).some((problem) =>
        problem.includes('canonicalEnglishTerm'),
      ),
    );
    assert.ok(
      confirmTermChangePlan(preview, { ...confirmation, characterId: 'other' }).some((problem) =>
        problem.includes('characterId'),
      ),
    );
  });

  it('rejects a confirmation when the plan is blocked', () => {
    const { preview } = planTermChange(snapshot(), request({ operation: 'delete' }));
    const blockedPlan = planTermChange(
      snapshot({ chatTurns: [staleTurn()] }),
      request({ operation: 'delete' }),
    ).preview;
    assert.ok(blockedPlan.blocked.length > 0);
    assert.ok(
      confirmTermChangePlan(blockedPlan, {
        ...request({ operation: 'delete' }),
        apply: true as const,
        planId: blockedPlan.planId,
      }).length > 0,
    );
    assert.equal(preview.operation, 'delete');
  });

  it('fences a delete on the absence of a replacement spelling, not on a self-comparison', () => {
    // A delete's plan omits `toEnglishTerm`, so there is no spelling a reviewer could have read off
    // it and echoed back. The old check compared the echoed value against itself and could never fail;
    // the apply-time fence now refuses a delete that carries one at all, which is also what the shared
    // request contract requires, so preview and apply cannot disagree about a delete's shape.
    const { preview } = planTermChange(snapshot(), request({ operation: 'delete' }));
    const deleteConfirmation = {
      ...request({ operation: 'delete' }),
      apply: true as const,
      planId: preview.planId,
    };
    assert.deepEqual(confirmTermChangePlan(preview, deleteConfirmation), []);

    const problems = confirmTermChangePlan(preview, { ...deleteConfirmation, canonicalEnglishTerm: 'SampleTerm' });
    assert.ok(
      problems.some((problem) => problem.includes('canonicalEnglishTerm must be absent for a delete')),
      `expected the echoed spelling to be refused, got ${JSON.stringify(problems)}`,
    );
  });
});

describe('planTermChange: scale fence', () => {
  it('blocks a plan that rewrites more generated values than the confirmed ceiling', () => {
    const base = snapshot({ chatTurns: [staleTurn()] });
    const { preview } = planTermChange(base, request({ maxFieldUpdates: 0 }));
    assert.ok(preview.blocked.some((reason) => reason.includes('above the confirmed ceiling')));
    assert.ok(preview.totals.fieldUpdates > 0);
  });

  it('allows a plan inside the ceiling', () => {
    const { preview } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request({ maxFieldUpdates: 5_000 }));
    assert.equal(preview.blocked.length, 0);
  });

  it('defaults the ceiling to a conservative value rather than unlimited', () => {
    const parsed = termChangeRequestSchema.parse({ characterId: 'c', koreanTerm: 'k', canonicalEnglishTerm: 'Term' });
    assert.equal(parsed.maxFieldUpdates, 500);
  });

  it('fences the ceiling into the digest, so raising it is a new plan', () => {
    const base = () => snapshot({ chatTurns: [staleTurn()] });
    assert.notEqual(
      planTermChange(base(), request({ maxFieldUpdates: 5_000 })).preview.planId,
      planTermChange(base(), request({ maxFieldUpdates: 10 })).preview.planId,
    );
  });
});

describe('planTermChange: group coverage', () => {
  it('always reports every group so a reviewer sees an explicit zero too', () => {
    const { preview } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request());
    assert.deepEqual(
      preview.groups.map((group) => group.group),
      [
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
      ],
    );
    assert.deepEqual(
      preview.groups.map((group) => group.group),
      [...TERM_CHANGE_GROUPS],
      'the rendered order must track the contract, so a new group cannot be silently omitted from the screen',
    );
  });

  it('reports lore occurrences without writing them by default', () => {
    const { preview, mutations } = planTermChange(
      snapshot({
        chatTurns: [staleTurn()],
        lores: [
          {
            loreId: 'lore-1',
            title: 'The SampleTermOld core',
            content: 'SampleTermOld hums.',
            keywordList: ['sampletermold'],
            topicList: [],
            entityList: [],
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      request(),
    );
    assert.equal(mutations.filter((mutation) => mutation.group === 'lore_derived').length, 0);
    assert.equal(preview.groups.find((group) => group.group === 'lore_derived')?.updateCount, 1);

    const withLore = planTermChange(
      snapshot({
        chatTurns: [staleTurn()],
        lores: [
          {
            loreId: 'lore-1',
            title: 'The SampleTermOld core',
            content: 'SampleTermOld hums.',
            keywordList: ['sampletermold'],
            topicList: [],
            entityList: [],
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      request({ includeLore: true }),
    );
    assert.equal(withLore.mutations.filter((mutation) => mutation.group === 'lore_derived').length, 1);
  });

  it('keeps every mutation in a group the preview reported', () => {
    const { preview, mutations } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request());
    const reported = new Set(preview.groups.filter((group) => group.updateCount > 0).map((group) => group.group));
    for (const group of groupsOf(mutations)) {
      assert.ok(reported.has(group), `group ${group} was mutated but not reported`);
    }
  });
});

const MISSING_KOREAN = String.fromCodePoint(0xc0c8, 0xbde4, 0xb880, 0xb2e4, 0xb880);

describe('planTermChange: create', () => {
  const emptyForNewTerm = () =>
    snapshot({
      termRows: [],
      chatTurns: [
        turn({
          chatTurnId: 'turn-new',
          data: { summary: 'Charlemarie signed the letter.', keywordList: ['charlemarie'] },
        }),
      ],
    });

  it('inserts a character-scope row when the character has none for the Korean term', () => {
    const { preview, mutations } = planTermChange(
      emptyForNewTerm(),
      request({ operation: 'create', koreanTerm: MISSING_KOREAN, canonicalEnglishTerm: 'Charles-Marie' }),
    );
    const create = findTypedMutation(mutations, 'term_row_create');
    assert.ok(create, 'a create operation must plan an insert');
    assert.equal(create.scopeId, 'sample_character_abc');
    assert.equal(create.englishTerm, 'Charles-Marie');
    assert.equal(preview.totals.termRowsCreated, 1);
    assert.deepEqual(preview.blocked, []);
  });

  it('gives the created row a deterministic ID, so the digest fence can recompute the plan', () => {
    const createRequest = request({
      operation: 'create',
      koreanTerm: MISSING_KOREAN,
      canonicalEnglishTerm: 'Charles-Marie',
    });
    const first = planTermChange(emptyForNewTerm(), createRequest);
    const second = planTermChange(emptyForNewTerm(), createRequest);
    assert.equal(first.preview.planId, second.preview.planId);
    assert.equal(
      findTypedMutation(first.mutations, 'term_row_create')?.termId,
      deterministicCharacterTermId('sample_character_abc', MISSING_KOREAN),
    );
  });

  it('never collides two different Korean terms, which a naive concatenation would', () => {
    assert.notEqual(
      deterministicCharacterTermId('sample_character_abc', 'ab'),
      deterministicCharacterTermId('sample_character_abc', 'a_b'),
    );
    assert.notEqual(
      deterministicCharacterTermId('sample_character_abc', MISSING_KOREAN),
      deterministicCharacterTermId('sample_character_abc_other', MISSING_KOREAN),
    );
  });

  it('is an upsert: it corrects the existing row instead of creating a second one', () => {
    const { preview, mutations } = planTermChange(snapshot(), request({ operation: 'create' }));
    assert.equal(findTypedMutation(mutations, 'term_row_create'), undefined);
    assert.equal(findTypedMutation(mutations, 'term_row_update')?.termId, 'term-character');
    assert.equal(preview.totals.termRowsCreated, 0);
    assert.deepEqual(preview.blocked, []);
  });

  it('creates the row and corrects session scopes in one plan', () => {
    const mixed = snapshot({
      termRows: [
        {
          termId: 'term-session',
          termType: METADATA_TYPES.SESSION,
          scopeId: 'sample_character_abc_0_11111111',
          characterId: 'sample_character_abc',
          sessionId: 'sample_character_abc_0_11111111',
          koreanTerm: MISSING_KOREAN,
          englishTerm: 'Charlemarie',
          data: {
            termId: 'term-session',
            koreanTerm: MISSING_KOREAN,
            initialTerm: 'Charlemarie',
            englishTerm: 'Charlemarie',
          },
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const { preview, mutations } = planTermChange(
      mixed,
      request({ operation: 'create', koreanTerm: MISSING_KOREAN, canonicalEnglishTerm: 'Charles-Marie' }),
    );
    assert.equal(findTypedMutation(mutations, 'term_row_create')?.scopeId, 'sample_character_abc');
    assert.equal(findTypedMutation(mutations, 'term_row_update')?.termId, 'term-session');
    assert.equal(preview.totals.termRowsCreated, 1);
    assert.deepEqual(preview.affectedScopes.map((scope) => scope.action).sort(), ['create', 'update']);
  });

  it('is not blocked just because nothing needs replacing, since registering the term is the change', () => {
    const alreadyRight = snapshot({
      termRows: [],
      chatTurns: [turn({ data: { summary: 'Charles-Marie signed the letter.' } })],
    });
    const { preview, mutations } = planTermChange(
      alreadyRight,
      request({ koreanTerm: MISSING_KOREAN, canonicalEnglishTerm: 'Charles-Marie', operation: 'create' }),
    );
    assert.deepEqual(preview.replacements, []);
    assert.deepEqual(preview.blocked, []);
    assert.equal(mutations.length, 1);
  });

  it('blocks a create that would change nothing at all', () => {
    // The character already stores this exact canonical spelling in both scopes, so there is no row
    // to insert and no value to replace. A plan that changed nothing must say so rather than
    // reporting a successful no-op.
    const alreadyCanonical = snapshot({
      termRows: [
        {
          ...snapshot().termRows[0]!,
          englishTerm: 'SampleTerm',
          data: { ...snapshot().termRows[0]!.data, englishTerm: 'SampleTerm' },
        },
        {
          ...snapshot().termRows[1]!,
          englishTerm: 'SampleTerm',
          data: { ...snapshot().termRows[1]!.data, englishTerm: 'SampleTerm' },
        },
      ],
    });
    const { preview, mutations } = planTermChange(alreadyCanonical, request({ operation: 'create' }));
    assert.equal(mutations.length, 0);
    assert.ok(
      preview.blocked.some((reason) => reason.includes('nothing to create')),
      `expected a nothing-to-create block, got ${JSON.stringify(preview.blocked)}`,
    );
  });

  it('still refuses to create for a character with no rows through a plain correct', () => {
    const { preview } = planTermChange(
      emptyForNewTerm(),
      request({ koreanTerm: MISSING_KOREAN, canonicalEnglishTerm: 'Charles-Marie' }),
    );
    assert.ok(preview.blocked.some((reason) => reason.includes('No term row exists')));
  });

  it('warns when session scopes are excluded, because the character would then resolve two spellings', () => {
    const withSession = snapshot();
    const { preview } = planTermChange(withSession, request({ operation: 'create', includeSessionScopes: false }));
    assert.ok(preview.warnings.some((warning) => warning.includes('two different spellings')));
  });

  it('reports the create in the term_rows group so the reviewer sees the insert', () => {
    const { preview } = planTermChange(
      emptyForNewTerm(),
      request({ koreanTerm: MISSING_KOREAN, canonicalEnglishTerm: 'Charles-Marie', operation: 'create' }),
    );
    const termRows = preview.groups.find((group) => group.group === 'term_rows')!;
    assert.equal(termRows.updateCount, 1);
    assert.match(termRows.description, /Inserts the character-scope canonical term/);
    assert.equal(preview.groups.find((group) => group.group === 'term_rows')?.destructive, false);
  });

  it('omits a current spelling for the row that does not exist yet', () => {
    const { preview } = planTermChange(
      emptyForNewTerm(),
      request({ koreanTerm: MISSING_KOREAN, canonicalEnglishTerm: 'Charles-Marie', operation: 'create' }),
    );
    assert.deepEqual(preview.fromEnglishTerms, []);
    assert.equal(preview.affectedScopes[0]?.currentEnglishTerm, undefined);
    assert.equal('currentEnglishTerm' in preview.affectedScopes[0]!, false);
  });

  it('fences a create against a duplicate Korean term supplied out of habit', () => {
    const parsed = termChangeRequestSchema.safeParse({
      characterId: 'c',
      koreanTerm: 'a',
      canonicalEnglishTerm: 'Alpha',
      operation: 'create',
      duplicateKoreanTerm: 'b',
    });
    assert.equal(parsed.success, false);
  });

  it('rejects a canonical spelling with an interior control character or line break', () => {
    for (const bad of ['Briand' + String.fromCharCode(10) + 'City', String.fromCharCode(0) + 'Briand']) {
      const parsed = termChangeRequestSchema.safeParse({
        characterId: 'c',
        koreanTerm: 'a',
        canonicalEnglishTerm: bad,
        operation: 'create',
      });
      assert.equal(parsed.success, false, `expected ${JSON.stringify(bad)} to be rejected`);
    }
  });

  it('trims surrounding whitespace rather than rejecting it, so a pasted value still works', () => {
    const parsed = termChangeRequestSchema.safeParse({
      characterId: 'c',
      koreanTerm: 'a',
      canonicalEnglishTerm: '  Briand\n',
      operation: 'create',
    });
    assert.equal(parsed.success, true);
    assert.equal((parsed.success ? parsed.data : null)?.canonicalEnglishTerm, 'Briand');
  });

  it('keeps a created row shaped like a model-created one, so the read paths need no special case', () => {
    const create = findTypedMutation(
      planTermChange(
        emptyForNewTerm(),
        request({ koreanTerm: MISSING_KOREAN, canonicalEnglishTerm: 'Charles-Marie', operation: 'create' }),
      ).mutations,
      'term_row_create',
    )!;
    assert.equal(create.data.type, METADATA_TYPES.CHARACTER);
    assert.equal(create.data.characterId, 'sample_character_abc');
    assert.equal(create.data.koreanTerm, MISSING_KOREAN);
    assert.equal(create.data.englishTerm, 'Charles-Marie');
    // A created term has no prior model suggestion, so the first suggestion is the reviewed spelling.
    assert.equal(create.data.initialTerm, 'Charles-Marie');
  });
});

describe('planTermChange: delete execution of proved-stale index rows (Phase 5)', () => {
  const deleteRequest = request({ operation: 'delete', confirmNotAProperNoun: true });

  /**
   * The fixture deletes both term rows, so the session's term map before the delete is exactly the merged
   * map and after it is empty. These are the two hashes the planner recomputes, so a row carrying one of
   * them as recorded lineage is making a provable claim rather than an assertion.
   */
  const preDeletionHash = computeTermMapHash(new Map([['샘플용어', 'SampleTerm']]));

  const indexRecord = (overrides: Partial<TermChangeIndexRecordRow> = {}): TermChangeIndexRecordRow => ({
    embeddingId: 'idx-1',
    contentType: 'KEYWORD',
    sourceType: 'chat',
    sourceId: 'turn-1',
    content: 'sampletermold',
    contentHash: 'h-idx',
    metadata: { termMapHash: preDeletionHash },
    active: true,
    sessionId: 'sample_character_abc_0_11111111',
    characterId: 'sample_character_abc',
    userId: 'user-1',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  const deactivationsOf = (mutations: TermChangeMutation[]) =>
    mutations.filter((mutation) => mutation.kind === 'embedding_index_deactivate');
  const groupOf = (preview: TermChangePreview, group: string) => preview.groups.find((item) => item.group === group)!;

  it('deactivates a proved-stale index row in the same plan as the row deletion', () => {
    const { preview, mutations } = planTermChange(snapshot({ indexRecords: [indexRecord()] }), deleteRequest);
    const deactivations = deactivationsOf(mutations);
    assert.equal(deactivations.length, 1);
    assert.equal(deactivations[0]!.embeddingId, 'idx-1');
    assert.equal(deactivations[0]!.contentType, 'KEYWORD');
    // The fence every other mutation carries is carried here too, so a row that moved after the preview
    // invalidates the plan instead of being deactivated on stale evidence.
    assert.equal(deactivations[0]!.expectedUpdatedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(groupOf(preview, 'embedding_index_deactivate').updateCount, 1);
    assert.equal(preview.totals.termRowsDeleted, 2);
  });

  it('reaches a legacy index row by scope and generator, never by its token', () => {
    // The token is `sampletermold`, the very spelling being removed, and there is no recorded lineage at all.
    //
    // Phase 6 reaches this row — but on completely different grounds than Phase 2 refused it. It is *not*
    // selected because the token resembles the deleted spelling; a keyword row holding an ordinary word is a
    // correct keyword. It is selected because its generator consumes a scope term map this delete provably
    // changes, and because the replacement is re-derived from the parent rather than edited. The provenance
    // is what distinguishes the two, so it is asserted directly.
    const withMatchingToken = planTermChange(
      snapshot({ indexRecords: [indexRecord({ metadata: {}, content: 'sampletermold' })] }),
      deleteRequest,
    );
    const withUnrelatedToken = planTermChange(
      snapshot({ indexRecords: [indexRecord({ metadata: {}, content: 'common_word', embeddingId: 'idx-2' })] }),
      deleteRequest,
    );
    const artifactOf = (plan: { preview: TermChangePreview }) =>
      plan.preview.deletionImpact!.artifacts.find((a) => a.kind === 'embedding_index_record')!;

    assert.equal(artifactOf(withMatchingToken).provenance, 'scope_generator_derived');
    assert.equal(artifactOf(withMatchingToken).disposition, 'regenerate');
    // The decisive assertion: an unrelated token is reached identically. If selection depended on the value,
    // this row would be `review_required`.
    assert.equal(artifactOf(withUnrelatedToken).provenance, artifactOf(withMatchingToken).provenance);
    assert.equal(artifactOf(withUnrelatedToken).disposition, artifactOf(withMatchingToken).disposition);
    assert.equal(deactivationsOf(withMatchingToken.mutations).length, 1);
    assert.equal(groupOf(withMatchingToken.preview, 'embedding_index_deactivate').updateCount, 1);
  });

  it('never selects an index row whose recorded lineage matches nothing in its own scope', () => {
    // A hash from some other term-map revision proves nothing about this delete, so the row stays
    // untouched rather than being treated as approximately derived.
    const { mutations } = planTermChange(
      snapshot({ indexRecords: [indexRecord({ metadata: { termMapHash: 'a-hash-from-another-revision' } })] }),
      deleteRequest,
    );
    assert.equal(deactivationsOf(mutations).length, 0);
  });

  it('preserves an index row already generated under the term map this delete produces', () => {
    // Recorded hash equals the post-deletion hash, so the row is correct as it stands. `false` here is a
    // positive finding, not an absence of evidence.
    const { preview, mutations } = planTermChange(
      snapshot({ indexRecords: [indexRecord({ metadata: { termMapHash: 'empty' } })] }),
      deleteRequest,
    );
    assert.equal(deactivationsOf(mutations).length, 0);
    assert.equal(
      preview.deletionImpact!.artifacts.find((a) => a.kind === 'embedding_index_record')!.disposition,
      'preserve',
    );
  });

  it('leaves generated documents and their embeddings alone, because a delete rewrites no text', () => {
    // The chat document's embedded text is the raw conversation, which this operation never touches, so
    // deactivating it would remove correct retrieval rather than a stale contribution.
    const embedding = {
      embeddingId: 'emb-1',
      sourceType: 'chat',
      sourceId: 'turn-1',
      contentType: 'conversation',
      content: 'raw conversation text',
      contentHash: 'h-content',
      metadata: { termMapHash: preDeletionHash },
      active: true,
      userId: 'user-1',
      characterId: 'sample_character_abc',
      sessionId: 'sample_character_abc_0_11111111',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const { mutations } = planTermChange(
      snapshot({
        chatTurns: [staleTurn()],
        embeddings: [embedding],
        indexRecords: [indexRecord()],
      }),
      deleteRequest,
    );
    assert.deepEqual(
      [...new Set(mutations.map((mutation) => mutation.kind))],
      // The document embedding is still not re-embedded: its embedded text is the raw conversation, which this
      // operation never rewrites, so its own semantic retrieval survives a delete intact.
      ['term_row_delete', 'embedding_index_deactivate', 'embedding_index_regenerate'],
    );
    assert.equal(
      mutations.some(
        (mutation) =>
          mutation.kind === 'embedding_reembed' ||
          mutation.kind === 'embedding_metadata_update' ||
          mutation.kind === 'chat_turn_update' ||
          mutation.kind === 'recap_update',
      ),
      false,
      'no document embedding is re-embedded and no generated document is rewritten',
    );
  });

  it('spends no provider call inside the delete transaction', () => {
    // Phase 6 splits the cost in two. Nothing is embedded *during* the transaction: the rebuild is queued and
    // runs afterwards, so a transaction never holds a connection open across a provider call. The embedding
    // calls it eventually makes are authorized by this same single confirmation, which is why there is no
    // second approval to ask for.
    //
    // The snapshot here deliberately has no parent turn, so the deactivation is the only write and the plan
    // genuinely expects zero calls. That is the honest zero: it is reached by having nothing queued, not by
    // counting the wrong field. The queued-rebuild case below is the one this test used to get wrong.
    const { preview, mutations } = planTermChange(snapshot({ indexRecords: [indexRecord()] }), deleteRequest);
    assert.equal(
      mutations.some((mutation) => mutation.kind === 'embedding_reembed'),
      false,
    );
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 0);
    assert.equal(preview.totals.expectedIndexRebuildEmbeddingCalls, 0);
    assert.equal(preview.totals.contentChangedEmbeddingRows, 0);
    assert.match(
      preview.warnings.find((warning) => warning.includes('Execution (Phase 5/6)'))!,
      /Provider calls made inside the delete transaction: 0/,
    );
    assert.match(
      preview.warnings.find((warning) => warning.includes('Execution (Phase 5/6)'))!,
      /This delete therefore expects 0 paid embedding call\(s\)\./,
    );
    assert.equal(
      preview.warnings.filter((warning) => warning.includes('Execution (Phase 5/6)')).length,
      1,
      'the execution statement is stated exactly once',
    );
  });

  it('reports the paid calls a queued rebuild will make, because a delete pays in rebuilds not re-embeds', () => {
    // A delete emits no `embedding_reembed` mutation by design — it has no replacement text — so counting
    // only regenerated rows reported 0 paid calls for a delete that was about to spend one. The rebuild is
    // batched per parent, so the count is per parent rather than per row.
    const { preview } = planTermChange(
      snapshot({
        chatTurns: [staleTurn()],
        indexRecords: [
          indexRecord({ metadata: {}, embeddingId: 'idx-1', contentType: 'KEYWORD' }),
          indexRecord({ metadata: {}, embeddingId: 'idx-2', contentType: 'TOPIC' }),
        ],
      }),
      deleteRequest,
    );
    assert.equal(preview.totals.contentChangedEmbeddingRows, 0, 'the false zero: a delete re-embeds nothing');
    assert.equal(
      preview.totals.expectedIndexRebuildEmbeddingCalls,
      1,
      'two rows of one parent are one batched request, not two',
    );
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 1);
    assert.equal(preview.totals.paidEmbeddingCallsFullyKnown, true);
  });

  it('counts one expected call per parent, because each rebuild is a separate request', () => {
    const secondTurn = staleTurn();
    secondTurn.chatTurnId = 'turn-2';
    const { preview } = planTermChange(
      snapshot({
        chatTurns: [staleTurn(), secondTurn],
        indexRecords: [
          indexRecord({ metadata: {}, embeddingId: 'idx-1' }),
          indexRecord({ metadata: {}, embeddingId: 'idx-2', sourceId: 'turn-2' }),
        ],
      }),
      deleteRequest,
    );
    assert.equal(preview.totals.expectedIndexRebuildEmbeddingCalls, 2);
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 2);
  });

  it('marks the rebuild group as costing a provider call, so the screen labels it', () => {
    // The Term Manager renders `requiresPaidReembed` as a "costs a provider call" caption. A group that will
    // spend money must not be the one group rendered without it.
    const { preview } = planTermChange(
      snapshot({ chatTurns: [staleTurn()], indexRecords: [indexRecord({ metadata: {} })] }),
      deleteRequest,
    );
    assert.equal(groupOf(preview, 'embedding_index_regenerate').requiresPaidReembed, true);
    assert.equal(
      groupOf(preview, 'embedding_index_deactivate').requiresPaidReembed,
      false,
      'deactivation itself still costs nothing, which is why the two are separate groups',
    );
  });

  it('states the authorized paid calls in words, and does not gate them', () => {
    const { preview, mutations } = planTermChange(
      snapshot({ chatTurns: [staleTurn()], indexRecords: [indexRecord({ metadata: {} })] }),
      deleteRequest,
    );
    const warning = preview.warnings.find((line) => line.includes('Execution (Phase 5/6)'))!;
    assert.match(warning, /Expected paid embedding calls once those rebuilds run: 1/);
    assert.match(warning, /one batched provider request per parent source/);
    assert.match(warning, /no second cost approval and no call ceiling/);
    assert.match(warning, /retried by the durable queue/);
    // Explicitly: the rebuild cost is authorized by the same confirmation and never blocks the delete.
    assert.deepEqual(preview.blocked, []);
    assert.equal(mutations.filter((mutation) => mutation.kind === 'embedding_index_regenerate').length > 0, true);
  });

  it('never claims a complete paid-call total when the index rows were never loaded', () => {
    // `indexRecords` is optional in the snapshot, and an absent kind is unknown rather than zero — the same
    // rule Phase 4's inventory protects. Printing 0 here would be a fabricated clean bill of health.
    const { preview } = planTermChange(snapshot(), deleteRequest);
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 0);
    assert.equal(preview.totals.paidEmbeddingCallsFullyKnown, false);
    assert.match(
      preview.warnings.find((warning) => warning.includes('Execution (Phase 5/6)'))!,
      /treat this as a floor rather than a total/,
    );
  });

  it("leaves a non-delete plan's paid-call total and its completeness flag untouched", () => {
    const { preview } = planTermChange(snapshot({ chatTurns: [staleTurn()] }), request());
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 0);
    assert.equal(preview.totals.expectedIndexRebuildEmbeddingCalls, 0);
    assert.equal(
      preview.totals.paidEmbeddingCallsFullyKnown,
      true,
      "a correction's paid calls come from required snapshot fields, so they are always complete",
    );
  });

  it('says what it does, what it defers, and what it will not touch', () => {
    const { preview } = planTermChange(snapshot({ indexRecords: [indexRecord()] }), deleteRequest);
    const warning = preview.warnings.find((line) => line.includes('Execution (Phase 5/6)'))!;
    assert.match(warning, /1 derived index row\(s\)/);
    assert.match(warning, /are deactivated in the same transaction/s);
    assert.match(warning, /the change is reversible/);
    assert.match(warning, /Authoritative source text.*are untouched/s);
  });

  it('does not sample the indexed token, because a reviewer must not judge it by its spelling', () => {
    const { preview } = planTermChange(snapshot({ indexRecords: [indexRecord()] }), deleteRequest);
    const group = groupOf(preview, 'embedding_index_deactivate');
    assert.equal(group.samples.length, 1);
    assert.equal(group.samples[0]!.targetId, 'idx-1');
    assert.equal(group.samples[0]!.field, 'KEYWORD');
    assert.equal(group.samples[0]!.before.includes('sampletermold'), false);
    assert.equal(group.samples[0]!.after.includes('sampletermold'), false);
  });

  it('folds the deactivation into the plan digest, so a plan reviewed without it cannot be applied', () => {
    // The deactivation is a real write, so unlike the advisory impact section it must invalidate the plan
    // when the row it targets changes.
    const withRow = planTermChange(snapshot({ indexRecords: [indexRecord()] }), deleteRequest).preview;
    const drifted = planTermChange(
      snapshot({ indexRecords: [indexRecord({ updatedAt: '2026-02-02T00:00:00.000Z' })] }),
      deleteRequest,
    ).preview;
    // The digest has to cover the *write*, not the reasoning that produced it. A row reached by recorded
    // lineage and the same row reached by the Phase 6 scope rule are the same row being taken out of
    // retrieval, so they are the same plan — which is exactly what a reviewer confirmed. What must change the
    // digest is the presence or version of a row that is actually written.
    const legacyRow = planTermChange(
      snapshot({ indexRecords: [indexRecord({ metadata: {} })] }),
      deleteRequest,
    ).preview;
    const noRow = planTermChange(snapshot(), deleteRequest).preview;
    assert.notEqual(withRow.planId, drifted.planId, 'a row whose version moved invalidates the plan');
    assert.notEqual(
      withRow.planId,
      noRow.planId,
      'a legacy row reached by scope is still a planned write, so it must be inside the digest',
    );
    assert.notEqual(legacyRow.planId, noRow.planId);
    assert.equal(
      withRow.planId,
      legacyRow.planId,
      'the same row produces the same write whichever rule selected it, so the reasoning is not in the digest',
    );
  });

  it('converges rather than writing twice, so an interrupted run has nothing left to redo', () => {
    // The snapshot loader only ever reads active rows, so a replay after a committed deactivation sees a
    // snapshot with no such row and produces no second mutation. That is what makes `recoverTermChangeRuns`
    // safe: re-planning yields only the outstanding work.
    const first = planTermChange(snapshot({ indexRecords: [indexRecord()] }), deleteRequest);
    const replayed = planTermChange(snapshot({ indexRecords: [] }), deleteRequest);
    assert.equal(deactivationsOf(first.mutations).length, 1);
    assert.equal(deactivationsOf(replayed.mutations).length, 0);
    assert.equal(
      replayed.preview.totals.termRowsDeleted,
      2,
      'the term rows are re-planned, because an interrupted run may not have committed them',
    );
  });

  it('states the legacy scope impact and the exact count', () => {
    // The preview has to show the reviewer the scope and the number, because "we reached rows we could not
    // prove anything about" is only reviewable if the reviewer can see how many there were.
    const { preview } = planTermChange(snapshot({ indexRecords: [indexRecord({ metadata: {} })] }), deleteRequest);
    const legacy = preview.deletionImpact!.legacyPropagation!;
    assert.equal(legacy.totalLegacyIndexRecords, 1);
    assert.equal(legacy.totalDeactivatedIndexRecords, 1);
    assert.equal(legacy.totalRegenerationSources, 1);
    // The invariant this whole path rests on, reported rather than assumed.
    assert.equal(legacy.readArtifactText, false);

    const scope = legacy.scopes[0]!;
    assert.equal(scope.scopeId, 'sample_character_abc_0_11111111');
    assert.equal(scope.scopeType, 'session');
    assert.equal(scope.legacyIndexRecordCount, 1);
    assert.equal(scope.deactivatedIndexRecordCount, 1);
    // The two hashes must differ, because that comparison is the only thing that opens this path.
    assert.notEqual(scope.preDeletionTermMapHash, scope.postDeletionTermMapHash);
    // And the pre-deletion hash is recorded, which is what makes a *future* delete in this scope precise
    // rather than scope-inferred.
    assert.equal(scope.preDeletionTermMapHash, preDeletionHash);

    const warning = preview.warnings.find((line) => line.includes('Legacy scope propagation (Phase 6)'))!;
    assert.match(warning, /1 derived index row\(s\) record no per-term lineage/);
    assert.match(warning, /no second cost approval/);
    assert.match(warning, /No artifact text is read/);
  });

  it('omits the legacy section entirely when no index row lacks lineage', () => {
    // Absent means "no legacy artifact was in reach", never "the legacy path did not run".
    const { preview } = planTermChange(snapshot({ indexRecords: [indexRecord()] }), deleteRequest);
    assert.equal(preview.deletionImpact!.legacyPropagation, undefined);
    assert.match(
      preview.warnings.find((line) => line.includes('Legacy scope propagation (Phase 6)'))!,
      /nothing for the scope-level path to reach/,
    );
  });

  it('attributes a legacy row to its own scope, and reaches every session a character-scope delete moves', () => {
    // This fixture deletes a character-scope row *and* its session row, and `getExistingTermsForPrompt`
    // merges character terms into every session. So the honest expectation is that a sibling session's map
    // moved too — which is the point of computing each scope's own two hashes rather than assuming the
    // deleted row's own scope is the only one affected.
    const sibling = planTermChange(
      snapshot({ indexRecords: [indexRecord({ metadata: {}, sessionId: 'sample_character_abc_0_99999999' })] }),
      deleteRequest,
    );
    assert.equal(
      sibling.preview.deletionImpact!.legacyPropagation!.scopes[0]!.scopeId,
      'sample_character_abc_0_99999999',
      'the row is attributed to the scope that actually owns it',
    );
    assert.equal(deactivationsOf(sibling.mutations).length, 1);
  });

  it('leaves a legacy row untouched when the delete does not move its scope', () => {
    // The gate is a comparison of that scope's own two hashes. To get a scope that genuinely does not move,
    // the delete must target only a *session* row: `getExistingTermsForPrompt` merges character terms into
    // every session, so a sibling session inherits the deleted character row and its map does move. With only
    // the session row deleted, the sibling session's merged map is identical before and after — its hash
    // comparison is equal, so it is absent from `changedTermMapScopes` and the row is left serving retrieval.
    const sibling = planTermChange(
      snapshot({
        // Drop the character-scope row, so `includeSessionScopes: false` deletes the session row alone.
        termRows: [snapshot().termRows[1]!],
        indexRecords: [indexRecord({ metadata: {}, sessionId: 'sample_character_abc_0_99999999' })],
      }),
      { ...deleteRequest, includeSessionScopes: false },
    );
    assert.equal(deactivationsOf(sibling.mutations).length, 0);
    const scope = sibling.preview.deletionImpact!.legacyPropagation!.scopes[0]!;
    assert.equal(scope.scopeId, 'sample_character_abc_0_99999999');
    assert.equal(
      scope.preDeletionTermMapHash,
      scope.postDeletionTermMapHash,
      "this scope's map is untouched, which is exactly why the row is left alone",
    );
    assert.equal(scope.deactivatedIndexRecordCount, 0);
    assert.equal(
      sibling.preview.deletionImpact!.artifacts.find((a) => a.kind === 'embedding_index_record')!.provenance,
      'unknown',
      'an unmoved scope proves nothing, so the row stays review-required rather than being reached',
    );
  });

  it('queues a rebuild per parent, scoped to the content types it deactivated', () => {
    const { preview, mutations } = planTermChange(
      snapshot({
        chatTurns: [staleTurn()],
        indexRecords: [indexRecord({ metadata: {} })],
      }),
      deleteRequest,
    );
    const rebuilds = mutations.filter((mutation) => mutation.kind === 'embedding_index_regenerate');
    assert.equal(rebuilds.length, 1);
    assert.deepEqual(
      rebuilds.map((mutation) => ({
        sourceType: mutation.sourceType,
        sourceId: mutation.sourceId,
        contentTypes: mutation.contentTypes,
      })),
      [{ sourceType: 'chat', sourceId: 'turn-1', contentTypes: ['KEYWORD'] }],
    );
    // The parent's version is the fence, so a parent edited after the preview is skipped rather than
    // projected from a void expectation.
    assert.equal(rebuilds[0]!.expectedSourceUpdatedAt, staleTurn().updatedAt);
    assert.equal(groupOf(preview, 'embedding_index_regenerate').updateCount, 1);
  });

  it('names the exact rows the rebuild supersedes, so it can never sweep the parent', () => {
    // The rebuild's deactivation target. A target built from `(sourceType, sourceId, contentType)` cannot
    // distinguish a row this plan superseded from one a concurrent writer projected from the same field
    // afterwards, and the second is a correct projection the reviewer never saw.
    const { mutations } = planTermChange(
      snapshot({
        chatTurns: [staleTurn()],
        indexRecords: [
          indexRecord({ metadata: {}, embeddingId: 'idx-2', contentType: 'TOPIC' }),
          indexRecord({ metadata: {}, embeddingId: 'idx-1', contentType: 'KEYWORD' }),
        ],
      }),
      deleteRequest,
    );
    const rebuild = mutations.find((mutation) => mutation.kind === 'embedding_index_regenerate');
    assert.ok(rebuild);
    assert.deepEqual(
      rebuild.staleEmbeddingIds,
      ['idx-1', 'idx-2'],
      'the deactivated row ids, sorted, and nothing derived from the parent',
    );
    assert.deepEqual(
      [...rebuild.contentTypes].sort(),
      ['KEYWORD', 'TOPIC'],
      'many rows of one parent still cost one queue entry',
    );
  });

  it('fences the superseded row set into the digest, so a different target is a different plan', () => {
    const planIdFor = (indexRecords: TermChangeIndexRecordRow[]) =>
      planTermChange(snapshot({ chatTurns: [staleTurn()], indexRecords }), deleteRequest).preview.planId;
    const first = planIdFor([indexRecord({ metadata: {}, embeddingId: 'idx-1' })]);
    // Same parent, same content type, different row: a different write, so a different plan.
    assert.notEqual(first, planIdFor([indexRecord({ metadata: {}, embeddingId: 'idx-9' })]));
  });

  it('never puts a token in a rebuild sample, because the rebuild does not judge tokens', () => {
    const { preview } = planTermChange(
      snapshot({ chatTurns: [staleTurn()], indexRecords: [indexRecord({ metadata: {} })] }),
      deleteRequest,
    );
    const sample = groupOf(preview, 'embedding_index_regenerate').samples[0]!;
    assert.equal(sample.targetId, 'turn-1');
    assert.equal(JSON.stringify(sample).includes('sampletermold'), false);
  });

  it('skips a rebuild whose parent the snapshot never loaded, leaving the row inactive', () => {
    // The snapshot loads turns by a text prefilter, so a turn whose document never contained the spelling can
    // be absent while its index rows exist. Skipping costs recall; guessing would cost correctness.
    const { preview, mutations } = planTermChange(
      snapshot({ chatTurns: [], indexRecords: [indexRecord({ metadata: {} })] }),
      deleteRequest,
    );
    assert.equal(deactivationsOf(mutations).length, 1, 'the stale row still goes inactive');
    assert.equal(
      mutations.filter((mutation) => mutation.kind === 'embedding_index_regenerate').length,
      0,
      'no rebuild is queued for a parent this plan cannot read',
    );
    assert.equal(groupOf(preview, 'embedding_index_regenerate').updateCount, 0);
  });

  it('folds the rebuild into the plan digest, like every other write', () => {
    const withRebuild = planTermChange(
      snapshot({ chatTurns: [staleTurn()], indexRecords: [indexRecord({ metadata: {} })] }),
      deleteRequest,
    ).preview;
    const withoutParent = planTermChange(
      snapshot({ indexRecords: [indexRecord({ metadata: {} })] }),
      deleteRequest,
    ).preview;
    assert.notEqual(withRebuild.planId, withoutParent.planId);
  });

  it('leaves the rebuild group inapplicable to every other operation', () => {
    const { preview } = planTermChange(snapshot({ indexRecords: [indexRecord()] }), request());
    const group = groupOf(preview, 'embedding_index_regenerate');
    assert.equal(group.applicable, false);
    assert.equal(group.updateCount, 0);
    assert.match(group.skipReason!, /only to replace rows a delete deactivated/);
  });

  it('leaves the group inapplicable to every other operation', () => {
    const { preview } = planTermChange(snapshot({ indexRecords: [indexRecord()] }), request());
    const group = groupOf(preview, 'embedding_index_deactivate');
    assert.equal(group.applicable, false);
    assert.equal(group.updateCount, 0);
    assert.match(group.skipReason!, /Only a delete can prove an index row is stale/);
  });

  it('marks the group applicable on a delete, so a written row is never shown as merely reported', () => {
    // The Term Manager splits groups on `applicable`: an inapplicable group with a non-zero count renders as
    // "found but deliberately not written", which is the opposite of what this plan does.
    const { preview } = planTermChange(snapshot({ indexRecords: [indexRecord()] }), deleteRequest);
    const group = groupOf(preview, 'embedding_index_deactivate');
    assert.equal(group.applicable, true);
    assert.equal(group.requiresPaidReembed, false);
    assert.equal(group.destructive, false);
    assert.equal(group.updateCount, 1);
  });
});
