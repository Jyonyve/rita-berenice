import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  applyTermChangeRequestSchema,
  TERM_DELETION_ARTIFACT_KINDS,
  termChangeRequestSchema,
  type TermChangeApplyResult,
  type TermChangePreview,
} from '@rita-berenice/shared/domain';

import {
  applyAvailability,
  buildApplyRequest,
  buildTermChangeRequest,
  canPreview,
  emptyTermChangeForm,
  matchesRequest,
  summarizeApplyResult,
  summarizePreview,
  termChangeFormProblems,
  type TermChangeFormValues,
} from './termPreviewView.js';

const form = (overrides: Partial<TermChangeFormValues> = {}): TermChangeFormValues => ({
  ...emptyTermChangeForm(),
  koreanTerm: '샘플용어',
  canonicalEnglishTerm: 'SampleTerm',
  ...overrides,
});
const preview = (overrides: Partial<TermChangePreview> = {}): TermChangePreview => {
  const group = {
    group: 'chat_turn_derived' as const,
    title: 'Chat turn summaries, memory chunks and tag fields',
    description: 'LLM-generated per-turn fields.',
    applicable: true,
    replacementKind: 'prose' as const,
    updateCount: 3,
    samples: [
      {
        targetId: 'turn-1',
        field: 'summary',
        before: 'SampleTermOld waits',
        after: 'SampleTerm waits',
        matched: 'SampleTermOld',
      },
    ],
    requiresPaidReembed: false,
    destructive: false,
  };
  const value: TermChangePreview = {
    planVersion: 1,
    planId: 'b'.repeat(64),
    createdAt: '2026-01-01T00:00:00.000Z',
    characterId: 'sample_character',
    operation: 'correct',
    koreanTerm: '샘플용어',
    fromEnglishTerms: ['SampleTermOld'],
    toEnglishTerm: 'SampleTerm',
    affectedScopes: [],
    replacements: [{ from: 'SampleTermOld', to: 'SampleTerm', origin: 'canonical' }],
    groups: [
      group,
      { ...group, group: 'recap_flags', updateCount: 0 },
      { ...group, group: 'lore_derived', updateCount: 0 },
    ],
    totals: {
      termRows: 1,
      termRowsCreated: 0,
      termRowsDeleted: 0,
      fieldUpdates: 3,
      metadataOnlyEmbeddingRows: 2,
      contentChangedEmbeddingRows: 0,
      expectedPaidEmbeddingCalls: 0,
      expectedIndexRebuildEmbeddingCalls: 0,
      paidEmbeddingCallsFullyKnown: true,
    },
    blocked: [],
    warnings: [],
    ...overrides,
  };
  if (value.operation === 'delete') {
    const { toEnglishTerm: _unusedReplacement, ...deleteValue } = value;
    return deleteValue;
  }
  return value;
};

const request = (overrides: Partial<ReturnType<typeof buildTermChangeRequest>> = {}) =>
  buildTermChangeRequest('sample_character', form(overrides as Partial<TermChangeFormValues>));

/**
 * A delete plan: no replacement spelling, and a `term_rows`-only change because a delete rewrites no
 * generated field. `deletionImpact` is Phase 2's advisory classification and rides along unchanged.
 */
const deletePreview = (overrides: Partial<TermChangePreview> = {}): TermChangePreview =>
  preview({
    operation: 'delete',
    confirmNotAProperNoun: true,
    fromEnglishTerms: ['SampleTermOld'],
    replacements: [],
    groups: [
      {
        ...preview().groups[0]!,
        group: 'term_rows',
        title: 'Canonical term rows',
        updateCount: 2,
        samples: [],
        destructive: true,
      },
    ],
    totals: {
      termRows: 2,
      termRowsCreated: 0,
      termRowsDeleted: 2,
      fieldUpdates: 0,
      metadataOnlyEmbeddingRows: 0,
      contentChangedEmbeddingRows: 0,
      expectedPaidEmbeddingCalls: 0,
      expectedIndexRebuildEmbeddingCalls: 0,
      paidEmbeddingCallsFullyKnown: true,
    },
    ...overrides,
  });

describe('buildTermChangeRequest', () => {
  it('always includes session scopes, because a partial character correction is not offered', () => {
    assert.equal(request().includeSessionScopes, true);
  });

  it('leaves every paid or destructive option off by default, and keeps a scale fence', () => {
    const built = request();
    assert.equal(built.allowPaidReembed, false);
    assert.equal(built.includeLore, false);
    assert.equal(built.includeAuthoritativeSourceText, false);
    assert.equal(built.maxPaidEmbeddingCalls, 0);
    assert.equal(built.maxFieldUpdates, 500);
  });

  it('produces a request the shared contract accepts', () => {
    assert.equal(termChangeRequestSchema.safeParse(request()).success, true);
  });

  it('never sends a negative paid-call or field-update ceiling', () => {
    const built = buildTermChangeRequest(
      ' sample_character ',
      form({ maxPaidEmbeddingCalls: -5, maxFieldUpdates: -5 }),
    );
    assert.equal(built.maxPaidEmbeddingCalls, 0);
    assert.equal(built.maxFieldUpdates, 0);
  });
});

describe('canPreview', () => {
  it('needs a character, a Korean term, and a canonical replacement', () => {
    assert.equal(canPreview('sample_character', form()), true);
    assert.equal(canPreview('', form()), false);
    assert.equal(canPreview('sample_character', form({ koreanTerm: '  ' })), false);
    assert.equal(canPreview('sample_character', form({ canonicalEnglishTerm: '' })), false);
  });

  it('does not demand a replacement spelling from a delete', () => {
    assert.equal(canPreview('sample_character', form({ operation: 'delete', canonicalEnglishTerm: '' })), true);
  });
});

describe('termChangeFormProblems', () => {
  it('names the field each problem belongs to, so the message can sit under that input', () => {
    assert.deepEqual(termChangeFormProblems('', form()), [
      { field: 'operation', message: 'No character is selected.' },
    ]);
    assert.equal(termChangeFormProblems('sample_character', form({ koreanTerm: '' }))[0]?.field, 'koreanTerm');
    assert.equal(
      termChangeFormProblems('sample_character', form({ canonicalEnglishTerm: '  ' }))[0]?.field,
      'canonicalEnglishTerm',
    );
  });

  it('rejects a canonical spelling that is just the Korean term again', () => {
    const problems = termChangeFormProblems('sample_character', form({ canonicalEnglishTerm: '샘플용어' }));
    assert.equal(problems.length, 1);
    assert.match(problems[0]!.message, /must differ from the Korean term/);
  });

  it('compares case-insensitively, because a spelling differing only in case is not a correction', () => {
    assert.equal(
      termChangeFormProblems('sample_character', form({ koreanTerm: 'SampleTerm', canonicalEnglishTerm: 'sampleterm' }))
        .length,
      1,
    );
    assert.equal(
      termChangeFormProblems('sample_character', form({ koreanTerm: '샘플용어', canonicalEnglishTerm: 'SampleTerm' }))
        .length,
      0,
    );
  });

  it('accepts a create for a Korean term the character has no row for', () => {
    assert.equal(canPreview('sample_character', form({ operation: 'create', koreanTerm: '샤를마리' })), true);
  });

  it('rejects a merge whose duplicate term is the same as the surviving term', () => {
    const problems = termChangeFormProblems(
      'sample_character',
      form({ operation: 'merge', koreanTerm: '브리앙', duplicateKoreanTerm: '브리앙' }),
    );
    assert.equal(problems[0]?.field, 'duplicateKoreanTerm');
  });
});

describe('buildTermChangeRequest for every operation', () => {
  it('sends the create operation the reviewer selected', () => {
    const built = buildTermChangeRequest('sample_character', form({ operation: 'create', koreanTerm: '샤를마리' }));
    assert.equal(built.operation, 'create');
    assert.equal(built.koreanTerm, '샤를마리');
    assert.equal(termChangeRequestSchema.safeParse(built).success, true);
  });

  it('sends no replacement spelling for a delete, so the server cannot be handed one to apply', () => {
    const built = buildTermChangeRequest('sample_character', form({ operation: 'delete', canonicalEnglishTerm: '' }));
    assert.equal(built.operation, 'delete');
    assert.equal(built.canonicalEnglishTerm, undefined);
    assert.equal(termChangeRequestSchema.safeParse(built).success, true);
  });

  it('sends the duplicate term only for a merge', () => {
    assert.equal(
      buildTermChangeRequest('sample_character', form({ operation: 'merge', duplicateKoreanTerm: '브리앙' }))
        .duplicateKoreanTerm,
      '브리앙',
    );
    assert.equal(
      buildTermChangeRequest('sample_character', form({ operation: 'correct' })).duplicateKoreanTerm,
      undefined,
    );
  });

  it('keeps a create fenced like every other operation: no paid calls and no destructive groups by default', () => {
    const built = buildTermChangeRequest('sample_character', form({ operation: 'create' }));
    assert.equal(built.allowPaidReembed, false);
    assert.equal(built.includeLore, false);
    assert.equal(built.includeAuthoritativeSourceText, false);
    assert.equal(built.includeSessionScopes, true);
  });

  it('sends the ordinary-noun confirmation only for a delete that the reviewer ticked', () => {
    assert.equal(
      buildTermChangeRequest('sample_character', form({ operation: 'delete', confirmNotAProperNoun: true }))
        .confirmNotAProperNoun,
      true,
    );
    // Unticked, and on any other operation, it stays `false`. It is never left undefined because the
    // resolved schema shape requires it, and an absent value would be ambiguous about intent.
    assert.equal(
      buildTermChangeRequest('sample_character', form({ operation: 'delete' })).confirmNotAProperNoun,
      false,
    );
    assert.equal(
      buildTermChangeRequest('sample_character', form({ operation: 'correct', confirmNotAProperNoun: true }))
        .confirmNotAProperNoun,
      false,
    );
    assert.equal(
      termChangeRequestSchema.safeParse(
        buildTermChangeRequest('sample_character', form({ operation: 'correct', confirmNotAProperNoun: true })),
      ).success,
      true,
      'a correct operation must not be made invalid by a delete-only field',
    );
  });
});

describe('matchesRequest', () => {
  it('accepts the plan the current form would produce', () => {
    assert.equal(matchesRequest(preview(), request()), true);
  });

  it('rejects a plan once the form was edited', () => {
    assert.equal(matchesRequest(preview(), request({ canonicalEnglishTerm: 'Lyrium' })), false);
    assert.equal(matchesRequest(preview(), request({ koreanTerm: '다른' })), false);
  });

  it('rejects when there is no plan or no request', () => {
    assert.equal(matchesRequest(undefined, request()), false);
    assert.equal(matchesRequest(preview(), undefined), false);
  });

  it('consumes legacy nullable delete preview fields like omitted absence', () => {
    const omitted = deletePreview();
    const legacyNullable: TermChangePreview = {
      ...deletePreview({
        affectedScopes: [
          {
            termId: 'term-character',
            type: 'character',
            scopeId: 'sample_character',
            currentEnglishTerm: null,
            updatedAt: '2026-01-01T00:00:00.000Z',
            action: 'delete',
          },
        ],
      }),
      toEnglishTerm: null,
    };
    const deleteRequest = request({ operation: 'delete' });

    assert.equal(matchesRequest(legacyNullable, deleteRequest), matchesRequest(omitted, deleteRequest));
    assert.equal(summarizePreview(legacyNullable).headline, summarizePreview(omitted).headline);
  });

  it('rejects a delete plan previewed without the confirmation once the reviewer ticks it', () => {
    // Otherwise the reviewer would be offered an Apply button for a plan built under different rules
    // from the ones now in the form.
    const reviewedWithoutConfirmation = preview({
      operation: 'delete',
      confirmNotAProperNoun: false,
    });
    assert.equal(
      matchesRequest(reviewedWithoutConfirmation, request({ operation: 'delete', confirmNotAProperNoun: true })),
      false,
    );
    assert.equal(matchesRequest(reviewedWithoutConfirmation, request({ operation: 'delete' })), true);
  });
});

describe('summarizePreview', () => {
  it('separates what will change, what is only reported, and what was untouched', () => {
    const summary = summarizePreview(
      preview({
        groups: [
          { ...preview().groups[0]! },
          { ...preview().groups[1]!, updateCount: 2, applicable: false, skipReason: 'Rofan is the source of truth.' },
          { ...preview().groups[2]! },
        ],
      }),
    );
    assert.deepEqual(
      summary.changing.map((row) => row.group),
      ['chat_turn_derived'],
    );
    assert.deepEqual(
      summary.reportedOnly.map((row) => row.group),
      ['recap_flags'],
    );
    assert.equal(summary.reportedOnly[0]?.skipReason, 'Rofan is the source of truth.');
    assert.deepEqual(
      summary.untouched.map((row) => row.group),
      ['lore_derived'],
    );
    assert.equal(summary.totalUpdates, 6);
  });

  it('surfaces the paid call count when the plan needs regeneration', () => {
    const summary = summarizePreview(
      preview({ totals: { ...preview().totals, contentChangedEmbeddingRows: 4, expectedPaidEmbeddingCalls: 4 } }),
      'eng',
    );
    assert.equal(
      summary.paidCallNotice,
      '4 automatic refreshes will each use one automatic refresh. Confirming this plan authorizes those refreshes.',
    );
  });

  it('says the same thing in Korean, from the same counts', () => {
    // The wording lives in the shared catalog now, so this screen follows the app's language instead of
    // carrying English of its own. The point of the assertion is that translation changed the sentence and
    // nothing else: the count, the two clauses, and the authorization are still all there.
    const summary = summarizePreview(
      preview({ totals: { ...preview().totals, contentChangedEmbeddingRows: 4, expectedPaidEmbeddingCalls: 4 } }),
      'kor',
    );
    assert.match(summary.paidCallNotice!, /자동 갱신 작업 4건/);
    assert.match(summary.paidCallNotice!, /자동 갱신 1회/);
    assert.match(summary.paidCallNotice!, /확인하면 해당 작업이 승인됩니다/);
    assert.doesNotMatch(summary.paidCallNotice!, /embedding|provider call/);
  });

  it("counts a delete's queued index rebuilds, which are paid calls the old notice reported as none", () => {
    // The false zero this fixes. A delete emits no `embedding_reembed` mutation at all, so a screen that only
    // looked at regenerated rows showed nothing while the delete was about to queue rebuilds that each call
    // the embedding provider.
    const summary = summarizePreview(
      deletePreview({
        totals: {
          ...deletePreview().totals,
          expectedPaidEmbeddingCalls: 2,
          expectedIndexRebuildEmbeddingCalls: 2,
        },
      }),
      'eng',
    );
    assert.match(summary.paidCallNotice!, /2 queued search-data refreshes/);
    assert.match(summary.paidCallNotice!, /use one automatic refresh/);
    assert.match(summary.paidCallNotice!, /authorizes those refreshes/);
  });

  it("names a delete's queued rebuilds in Korean too, never as zero", () => {
    const summary = summarizePreview(
      deletePreview({
        totals: {
          ...deletePreview().totals,
          expectedPaidEmbeddingCalls: 2,
          expectedIndexRebuildEmbeddingCalls: 2,
        },
      }),
      'kor',
    );
    assert.match(summary.paidCallNotice!, /재구성 작업 2건/);
    assert.match(summary.paidCallNotice!, /확인하면 해당 작업이 승인됩니다/);
    assert.doesNotMatch(summary.paidCallNotice!, /없습니다|0건|필요하지 않/);
  });

  it('says no paid re-embedding is needed when none is', () => {
    assert.equal(summarizePreview(preview()).paidCallNotice, undefined);
    // Silence is the answer in every language: a plan that provably spends nothing gets no cost notice,
    // rather than a translated "no paid re-embedding was needed" that a reviewer still has to read.
    assert.equal(summarizePreview(preview(), 'kor').paidCallNotice, undefined);
  });

  it('never reports an incomplete count as zero', () => {
    // `paidEmbeddingCallsFullyKnown: false` means the plan never loaded the artifact kind that reveals paid
    // work. Silence there would read as "nothing costs anything", which is the claim this flag refuses.
    const summary = summarizePreview(
      preview({ totals: { ...preview().totals, paidEmbeddingCallsFullyKnown: false } }),
      'eng',
    );
    assert.match(summary.paidCallNotice!, /count is not complete/);
    assert.match(summary.paidCallNotice!, /floor rather than a total/);
  });

  it('keeps an incomplete count from becoming a Korean zero either', () => {
    // The "unknown rather than zero" rule is the one claim on this screen that must survive translation
    // intact, so it is asserted in Korean rather than assumed to follow from the English assertion above.
    const summary = summarizePreview(
      preview({ totals: { ...preview().totals, paidEmbeddingCallsFullyKnown: false } }),
      'kor',
    );
    assert.match(summary.paidCallNotice!, /집계는 완전하지 않습니다/);
    assert.match(summary.paidCallNotice!, /총합이 아니라 최소치/);
  });

  it('carries the before and after of each sample so the reviewer sees the real text', () => {
    assert.equal(summarizePreview(preview()).changing[0]?.samples[0]?.before, 'SampleTermOld waits');
    assert.equal(summarizePreview(preview()).changing[0]?.samples[0]?.after, 'SampleTerm waits');
  });

  it('passes blocking reasons and warnings through unchanged', () => {
    const summary = summarizePreview(preview({ blocked: ['stop'], warnings: ['careful'] }));
    assert.deepEqual(summary.blocking, ['stop']);
    assert.deepEqual(summary.warnings, ['careful']);
  });

  it('says a create inserts a new row, so the reviewer is not left thinking it only re-spells one', () => {
    const summary = summarizePreview(
      preview({
        operation: 'create',
        koreanTerm: '샤를마리',
        affectedScopes: [],
        totals: { ...preview().totals, termRows: 1, termRowsCreated: 1, fieldUpdates: 2, metadataOnlyEmbeddingRows: 0 },
      }),
      'eng',
    );
    assert.match(summary.headline, /creates a canonical term row that does not exist yet/);
    assert.equal(summary.totalUpdates, 3);
  });

  it('says plainly that a create which found an existing row is only re-spelling it', () => {
    const summary = summarizePreview(preview({ operation: 'create', koreanTerm: '샘플용어' }), 'eng');
    assert.match(summary.headline, /already has a canonical row/);
  });

  it('names the losing row for a merge', () => {
    const summary = summarizePreview(
      preview({ operation: 'merge', koreanTerm: '브리앙', duplicateKoreanTerm: '브리안' }),
    );
    assert.match(summary.headline, /Merge 브리안 into 브리앙/);
  });
});

/**
 * Phase 4: the read-only artifact inventory as the screen presents it.
 *
 * The screen's job is not to re-decide anything — the server owns the classification — but to make the
 * difference between "we looked and found none" and "we never looked" impossible to miss. An artifact kind
 * shown as zero when it was simply never queried is exactly how a delete appears cleaner than it is.
 */
describe('summarizePreview: the deletion artifact inventory (Phase 4)', () => {
  const inventory = (overrides: { loadedKinds?: string[]; counts?: Record<string, number> } = {}) => {
    // Mirrors what the planner actually loads: every snapshot-derived kind, plus the index rows the
    // loader reads. `enrichment_cache_entry` is deliberately absent, because the cache is a local JSONL
    // file that no HTTP preview loads.
    const loaded = new Set(
      overrides.loadedKinds ?? [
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
        'embedding_index_record',
        'pending_job',
      ],
    );
    const counts = overrides.counts ?? { canonical_term_row: 2, embedding_index_record: 5 };
    return deletePreview({
      deletionImpact: {
        artifacts: [],
        totals: {
          byDisposition: {
            preserve: 0,
            invalidate: 0,
            regenerate: 0,
            targeted_reembed: 0,
            review_required: 0,
            blocked: 0,
          },
          knownPaidCallEstimate: 0,
          costIsFullyKnown: false,
          reviewRequiredCount: 0,
        },
        inventory: {
          totalEnumerated: Object.values(counts).reduce((sum, value) => sum + value, 0),
          entries: TERM_DELETION_ARTIFACT_KINDS.map((kind) => ({
            kind,
            enumerated: counts[kind] ?? 0,
            loaded: loaded.has(kind),
            byDisposition: {
              preserve: 0,
              invalidate: 0,
              regenerate: 0,
              targeted_reembed: 0,
              review_required: 0,
              blocked: 0,
            },
            knownPaidCallEstimate: 0,
            costIsFullyKnown: true,
          })),
        },
      },
    });
  };

  it('lists the kinds that were enumerated, with readable labels rather than enum members', () => {
    const summary = summarizePreview(inventory(), 'eng');
    const labels = summary.deletionInventory!.found.map((entry) => entry.label);
    assert.deepEqual(labels, ['canonical term rows', 'derived index rows']);
    assert.equal(summary.deletionInventory!.totalEnumerated, 7);
    assert.ok(
      summary.deletionInventory!.found.every((entry) => !entry.label.includes('_')),
      'a reviewer must not be shown a snake_case enum member',
    );
  });

  it('lists the kinds that were never loaded separately from the kinds that were empty', () => {
    const summary = summarizePreview(inventory(), 'eng');
    const notInventoried = summary.deletionInventory!.notInventoried.map((entry) => entry.kind);
    // The enrichment cache is a local JSONL file, so an HTTP preview never loads it. Saying "0 enrichment
    // cache lines" would be a claim the server has no basis for.
    assert.ok(notInventoried.includes('enrichment_cache_entry'));
    // `embedding_vector` was loaded and genuinely empty, so it is absent from both lists.
    assert.ok(!notInventoried.includes('embedding_vector'));
    assert.ok(!summary.deletionInventory!.found.some((entry) => entry.kind === 'embedding_vector'));
  });

  it('reports no inventory for a non-delete preview, rather than implying one was produced', () => {
    assert.equal(summarizePreview(preview()).deletionInventory, undefined);
    assert.equal(summarizePreview(preview(), 'kor').deletionInventory, undefined);
  });

  it('does not make the inventory a condition for applying a reviewed delete', () => {
    // The inventory is advisory. Folding it into the apply fence would let an accounting change block a
    // delete a reviewer already approved, which is the digest fence's job and nothing else's.
    const availability = applyAvailability(
      inventory(),
      request({ operation: 'delete', canonicalEnglishTerm: '', confirmNotAProperNoun: true }),
      true,
      'kor',
    );
    assert.equal(availability.canApply, true);
  });
});

describe('applyAvailability', () => {
  it('asks for a preview before offering anything', () => {
    assert.equal(applyAvailability(undefined, request(), true, 'eng').canApply, false);
    assert.match(applyAvailability(undefined, request(), true, 'eng').reason ?? '', /preview/i);
    assert.match(applyAvailability(undefined, request(), true, 'kor').reason ?? '', /미리보기/);
  });

  it('refuses to apply a plan that the current form no longer matches', () => {
    const availability = applyAvailability(preview(), request({ canonicalEnglishTerm: 'Lyrium' }), true, 'eng');
    assert.equal(availability.canApply, false);
    assert.match(availability.reason ?? '', /form changed/i);
    assert.match(
      applyAvailability(preview(), request({ canonicalEnglishTerm: 'Lyrium' }), true, 'kor').reason ?? '',
      /변경되었습니다/,
    );
  });

  it('names the fence rather than leaving a caller to match on wording', () => {
    // The reason is localized, so a screen must not decide *what kind* of refusal this is by recognizing a
    // sentence. The fence is that fact, and it is language-independent by construction.
    assert.equal(applyAvailability(undefined, request(), true, 'kor').fence, 'no_preview');
    assert.equal(
      applyAvailability(preview(), request({ canonicalEnglishTerm: 'Lyrium' }), true, 'kor').fence,
      'request_changed',
    );
    assert.equal(applyAvailability(preview({ blocked: ['stop'] }), request(), true, 'kor').fence, 'blocked');
    assert.equal(
      applyAvailability(
        preview({ totals: { ...preview().totals, termRows: 0, fieldUpdates: 0, metadataOnlyEmbeddingRows: 0 } }),
        request(),
        true,
        'kor',
      ).fence,
      'nothing_to_change',
    );
    assert.equal(applyAvailability(preview(), request(), false, 'kor').fence, 'unreviewed');
    assert.equal(applyAvailability(preview(), request(), true, 'kor').fence, undefined);
  });

  it('refuses a blocked plan and repeats the first reason', () => {
    const availability = applyAvailability(
      preview({ blocked: ['3 embeddings need a paid re-embed'] }),
      request(),
      true,
      'eng',
    );
    assert.equal(availability.canApply, false);
    assert.equal(availability.reason, '3 embeddings need a paid re-embed');
  });

  it('refuses a plan that would change nothing', () => {
    const empty = preview({
      totals: { ...preview().totals, termRows: 0, fieldUpdates: 0, metadataOnlyEmbeddingRows: 0 },
    });
    const availability = applyAvailability(empty, request(), true, 'eng');
    assert.equal(availability.canApply, false);
    assert.match(availability.reason ?? '', /change nothing/i);
    assert.match(applyAvailability(empty, request(), true, 'kor').reason ?? '', /아무것도 바뀌지 않습니다/);
  });

  it('requires the reviewer to confirm they read the plan', () => {
    assert.equal(applyAvailability(preview(), request(), false, 'eng').canApply, false);
    assert.match(applyAvailability(preview(), request(), false, 'eng').reason ?? '', /reviewed/i);
    assert.match(applyAvailability(preview(), request(), false, 'kor').reason ?? '', /동의해 주세요/);
  });

  it('allows apply once a matching, unblocked plan has been confirmed', () => {
    assert.deepEqual(applyAvailability(preview(), request(), true, 'eng'), {
      canApply: true,
    });
  });
});

describe('buildApplyRequest', () => {
  it('echoes the exact plan the reviewer saw', () => {
    const applied = buildApplyRequest(preview(), request(), true);
    assert.equal(applied?.apply, true);
    assert.equal(applied?.planId, 'b'.repeat(64));
    assert.equal(applied?.characterId, 'sample_character');
    assert.equal(applied?.koreanTerm, '샘플용어');
    assert.equal(applied?.canonicalEnglishTerm, 'SampleTerm');
  });

  it('returns undefined rather than a partial request when apply is unavailable', () => {
    assert.equal(buildApplyRequest(undefined, request(), true), undefined);
    assert.equal(buildApplyRequest(preview(), request(), false), undefined);
    assert.equal(buildApplyRequest(preview({ blocked: ['stop'] }), request(), true), undefined);
  });

  it('never reuses an earlier plan digest after the form changes', () => {
    assert.equal(buildApplyRequest(preview(), request({ canonicalEnglishTerm: 'Lyrium' }), true), undefined);
  });

  it('refuses to reuse a correct plan when the reviewer switched the form to create', () => {
    // The digest and the plan are operation-specific, so a stale plan from another operation must not
    // be applicable even though the Korean term and spelling on screen are identical.
    const createRequest = buildTermChangeRequest('sample_character', form({ operation: 'create' }));
    assert.equal(matchesRequest(preview({ operation: 'correct' }), createRequest), false);
    assert.equal(buildApplyRequest(preview({ operation: 'correct' }), createRequest, true), undefined);
  });

  it('serializes a reviewed delete the shared apply contract accepts', () => {
    // This is the deletion blocker: the apply body used to carry `canonicalEnglishTerm: ''`, which the
    // runtime schema rejected with a 400 before the reviewed plan was ever reached, so a delete that a
    // reviewer had previewed and confirmed could not be applied from this screen at all.
    const deleteRequest = buildTermChangeRequest(
      'sample_character',
      form({ operation: 'delete', canonicalEnglishTerm: '', confirmNotAProperNoun: true }),
    );
    const applied = buildApplyRequest(deletePreview(), deleteRequest, true);
    assert.ok(applied, 'a reviewed, unblocked delete must offer an apply request');
    assert.equal('canonicalEnglishTerm' in applied!, false, 'a delete must not carry a replacement spelling');
    assert.equal(applied?.canonicalEnglishTerm, undefined);
    const parsed = applyTermChangeRequestSchema.safeParse(JSON.parse(JSON.stringify(applied)));
    assert.equal(parsed.success, true, `the serialized delete must be accepted: ${JSON.stringify(parsed)}`);
  });

  it('carries the delete-only ordinary-noun confirmation into the apply, where the digest fences it', () => {
    const confirmed = buildApplyRequest(
      deletePreview({ confirmNotAProperNoun: true }),
      buildTermChangeRequest('sample_character', form({ operation: 'delete', confirmNotAProperNoun: true })),
      true,
    );
    assert.equal(confirmed?.confirmNotAProperNoun, true);
    // A plan previewed without the flag must not be applicable to a form that now has it.
    assert.equal(
      buildApplyRequest(
        deletePreview({ confirmNotAProperNoun: false }),
        buildTermChangeRequest('sample_character', form({ operation: 'delete', confirmNotAProperNoun: true })),
        true,
      ),
      undefined,
    );
  });

  it('serializes a reviewed create the shared apply contract still accepts', () => {
    // The other three operations must be untouched by the delete fix: they still echo the spelling.
    const createRequest = buildTermChangeRequest('sample_character', form({ operation: 'create' }));
    const applied = buildApplyRequest(
      preview({ operation: 'create', toEnglishTerm: 'SampleTerm' }),
      createRequest,
      true,
    );
    assert.equal(applied?.canonicalEnglishTerm, 'SampleTerm');
    assert.equal(applyTermChangeRequestSchema.safeParse(JSON.parse(JSON.stringify(applied))).success, true);
  });
});

describe('summarizeApplyResult', () => {
  const applied = (overrides: Record<string, unknown> = {}) => ({
    planId: 'x',
    toEnglishTerm: 'SampleTerm',
    appliedGroups: [{ group: 'chat_turn_derived', updates: 3 }],
    reembedQueued: [],
    verification: { remainingStaleOccurrences: 0 },
    ...overrides,
  });

  it('reports a metadata-only apply with no paid call', () => {
    const text = summarizeApplyResult(applied(), 'eng');
    assert.match(text, /No paid re-embedding was needed/);
    assert.match(text, /no remaining stale spelling/);
  });

  it('accepts a legacy nullable apply spelling at the response boundary', () => {
    const legacyResult: TermChangeApplyResult = {
      planId: 'legacy-plan',
      appliedAt: '2026-01-01T00:00:00.000Z',
      characterId: 'sample_character',
      operation: 'delete',
      koreanTerm: '샘플단어',
      toEnglishTerm: null,
      appliedGroups: [{ group: 'term_rows', updates: 1 }],
      reembedQueued: [],
      verification: { termRowsUpdated: 1, fieldUpdates: 0, remainingStaleOccurrences: 0 },
    };
    const omittedResult: TermChangeApplyResult = { ...legacyResult, toEnglishTerm: undefined };

    assert.equal(summarizeApplyResult(legacyResult, 'eng'), summarizeApplyResult(omittedResult, 'eng'));
  });

  it('says the same in Korean, and says no paid work only when there was none', () => {
    const text = summarizeApplyResult(applied(), 'kor');
    assert.match(text, /유료 재임베딩은 필요하지 않았습니다/);
    assert.match(text, /남아 있는 이전 표기는 발견되지 않았습니다/);
    assert.doesNotMatch(text, /embedding|provider/);
  });

  it('reports queued regeneration and a failure to reach zero', () => {
    const text = summarizeApplyResult(
      applied({ reembedQueued: ['recap-1'], verification: { remainingStaleOccurrences: 2 } }),
      'eng',
    );
    assert.match(text, /1 embedding regeneration queued/);
    assert.match(text, /still found 2 stale value/);
  });

  it('never says no paid re-embedding was needed when the delete queued index rebuilds', () => {
    // The exact sentence this finding was about: a confirmed delete authorizes embedding calls through its
    // rebuild jobs, and they run *after* the apply returns, so `reembedQueued` alone read as zero money.
    const queuedRebuild = summarizeApplyResult(
      applied({
        appliedGroups: [{ group: 'term_rows', updates: 2 }],
        indexRebuildQueued: ['term-index-rebuild:chat:turn-1:abc123'],
      }),
      'eng',
    );
    assert.doesNotMatch(queuedRebuild, /No paid re-embedding was needed/);
    assert.match(queuedRebuild, /1 index rebuild queued, each of which calls the embedding provider/);

    // The Korean sentence has to keep the same two properties, or localization reintroduces the exact lie
    // the English assertion above exists to prevent.
    const korean = summarizeApplyResult(
      applied({
        appliedGroups: [{ group: 'term_rows', updates: 2 }],
        indexRebuildQueued: ['term-index-rebuild:chat:turn-1:abc123'],
      }),
      'kor',
    );
    assert.doesNotMatch(korean, /유료 재임베딩은 필요하지 않았습니다/);
    assert.match(korean, /검색 인덱스 재구축 1건을 큐에 올렸으며, 각각 임베딩 제공자를 호출합니다/);
  });

  it('reports several queued rebuilds with the right plural', () => {
    const result = applied({
      appliedGroups: [{ group: 'term_rows', updates: 2 }],
      indexRebuildQueued: ['a', 'b'],
    });
    assert.match(summarizeApplyResult(result, 'eng'), /2 index rebuilds queued/);
    // Korean has no plural suffix, so the two English forms must be asserted separately rather than
    // inferred: a copy that only ever had the plural would still read correctly here and be wrong nowhere
    // visible, which is exactly the kind of drift this pairing makes cheap to catch.
    assert.match(summarizeApplyResult(result, 'kor'), /검색 인덱스 재구축 2건을 큐에 올렸으며/);
  });

  it('counts both queues together, because one apply can spend on both', () => {
    const result = applied({
      appliedGroups: [{ group: 'recap_content', updates: 1 }],
      reembedQueued: ['recap-1'],
      indexRebuildQueued: ['term-index-rebuild:chat:turn-1:abc123'],
    });
    const text = summarizeApplyResult(result, 'eng');
    assert.match(text, /1 embedding regeneration queued; 1 index rebuild queued/);
    assert.doesNotMatch(text, /No paid re-embedding was needed/);
    const korean = summarizeApplyResult(result, 'kor');
    assert.match(korean, /임베딩 재생성 1건을 큐에 올렸습니다; 검색 인덱스 재구축 1건을 큐에 올렸으며/);
  });

  it('keeps an already-completed rebuild out of the queued count and says so', () => {
    // "Queued" is a claim that work will run. A job whose exact work already finished would make that a lie,
    // so it is named separately instead of being counted.
    const result = applied({
      appliedGroups: [{ group: 'term_rows', updates: 2 }],
      indexRebuildQueued: ['fresh'],
      indexRebuildAlreadyCompleted: ['done'],
    });
    const text = summarizeApplyResult(result, 'eng');
    assert.match(text, /1 index rebuild queued/);
    assert.match(text, /1 index rebuild had already completed and was not queued again/);
    assert.doesNotMatch(text, /2 index rebuilds queued/);
    assert.doesNotMatch(summarizeApplyResult(result, 'kor'), /재구축 2건을 큐에 올렸으며/);
  });
});
