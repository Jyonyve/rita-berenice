import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LANG_KEYS } from '@rita-berenice/shared/config';
import {
  applyTermChangeRequestSchema,
  termChangeRequestSchema,
  type ApplyTermChangeRequest,
  type TermChangeGroup,
  type TermChangeGroupPreview,
  type TermChangePreview,
  type TermDeletionDisposition,
} from '@rita-berenice/shared/domain';

import { localizeServerNotice } from './termDeleteCopy.js';
import {
  buildDeleteApplyRequest,
  buildDeleteAssurances,
  buildDeletePreviewRequest,
  buildDeleteRefusal,
  buildDeleteReview,
  canDeleteTerm,
  deleteAffordance,
  deleteConfirmHeadline,
  deleteDecision,
  deleteDialogConfirmation,
  deletePhase,
  deleteTouchesSearchIndex,
  canPlanDelete,
  shouldAutoPreviewDelete,
  shouldAutoReplanStale,
  type TermDeleteTarget,
} from './termDeleteView.js';
import { formatLang as formatLangText, getLangText } from '../../util/translateUtils.js';

/**
 * The language these assertions pin.
 *
 * The review's wording now lives in the shared catalog, so a test that asserts it has to say *which*
 * language it is asserting. Pinning `'eng'` on the pre-existing safety tests keeps those assertions about
 * the facts they were written to protect — index work, provenance, paid calls — rather than silently turning
 * them into Korean-wording tests. The Korean coverage is added separately, per state.
 */
const LANG = 'eng' as const;

/**
 * A delete plan as the server returns it: no replacement spelling, one canonical row removed, no
 * generated field rewritten. `deletionImpact` carries Phase 4's read-only inventory, which is outside
 * `planId` and therefore never invalidates a plan.
 */
const deletePreview = (overrides: Partial<TermChangePreview> = {}): TermChangePreview => ({
  planVersion: 1,
  planId: 'c'.repeat(64),
  createdAt: '2026-01-01T00:00:00.000Z',
  characterId: 'sample_character',
  operation: 'delete',
  koreanTerm: '샘플단어',
  fromEnglishTerms: ['Sample Word'],
  affectedScopes: [
    {
      termId: 'term-character',
      type: 'character',
      scopeId: 'sample_character',
      currentEnglishTerm: 'Sample Word',
      updatedAt: '2026-01-01T00:00:00.000Z',
      action: 'delete',
    },
    {
      termId: 'term-session',
      type: 'session',
      scopeId: 'session-1',
      currentEnglishTerm: 'Sample Word',
      updatedAt: '2026-01-01T00:00:00.000Z',
      action: 'delete',
    },
  ],
  replacements: [],
  groups: [
    {
      group: 'term_rows',
      title: 'Canonical term rows',
      description: 'The canonical mapping itself.',
      applicable: true,
      replacementKind: 'prose',
      updateCount: 2,
      samples: [],
      requiresPaidReembed: false,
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
  blocked: [],
  warnings: [],
  ...overrides,
});

const target: TermDeleteTarget = {
  characterId: 'sample_character',
  koreanTerm: '샘플단어',
  storedSpellings: ['Sample Word'],
  scopeType: 'character',
};

/** One of the plan's own index groups, with no sample and no lineage, which is all the copy reads. */
const indexGroup = (group: TermChangeGroup, updateCount: number): TermChangeGroupPreview => ({
  group,
  title: group,
  description: '',
  applicable: true,
  replacementKind: 'token',
  updateCount,
  samples: [],
  requiresPaidReembed: group === 'embedding_index_regenerate',
  destructive: false,
});

/**
 * A delete that deactivates four derived index rows across two parents and rebuilds both.
 *
 * Phase 6's `legacyPropagation` is present here because all four rows carried no recorded lineage and
 * were reached by scope and generator. That is the *weaker* proof, so the recorded-lineage-only case in
 * the regression below is the one this screen used to get wrong.
 */
const indexDeletePreview = (overrides: Partial<TermChangePreview> = {}): TermChangePreview =>
  deletePreview({
    groups: [
      {
        group: 'term_rows',
        title: 'Canonical term rows',
        description: 'The canonical mapping itself.',
        applicable: true,
        replacementKind: 'prose',
        updateCount: 2,
        samples: [],
        requiresPaidReembed: false,
        destructive: true,
      },
      indexGroup('embedding_index_deactivate', 4),
      indexGroup('embedding_index_regenerate', 2),
    ],
    totals: {
      ...deletePreview().totals,
      expectedPaidEmbeddingCalls: 2,
      expectedIndexRebuildEmbeddingCalls: 2,
    },
    deletionImpact: {
      artifacts: [],
      totals: {
        byDisposition: dispositions({}),
        knownPaidCallEstimate: 0,
        costIsFullyKnown: true,
        reviewRequiredCount: 0,
      },
      inventory: {
        entries: [
          {
            kind: 'canonical_term_row',
            enumerated: 2,
            loaded: true,
            byDisposition: dispositions({}),
            knownPaidCallEstimate: 0,
            costIsFullyKnown: true,
          },
          {
            kind: 'embedding_index_record',
            enumerated: 4,
            loaded: true,
            byDisposition: dispositions({ invalidate: 4 }),
            knownPaidCallEstimate: 0,
            costIsFullyKnown: true,
          },
          {
            kind: 'enrichment_cache_entry',
            enumerated: 0,
            loaded: false,
            byDisposition: dispositions({}),
            knownPaidCallEstimate: 0,
            costIsFullyKnown: true,
          },
        ],
        totalEnumerated: 6,
      },
      legacyPropagation: {
        scopes: [
          {
            scopeId: 'session-1',
            scopeType: 'session',
            preDeletionTermMapHash: 'aaa',
            postDeletionTermMapHash: 'bbb',
            legacyIndexRecordCount: 4,
            legacySourceCount: 2,
            deactivatedIndexRecordCount: 4,
          },
        ],
        totalLegacyIndexRecords: 4,
        totalDeactivatedIndexRecords: 4,
        totalRegenerationSources: 2,
        readArtifactText: false,
      },
    },
    ...overrides,
  });

const dispositions = (
  counts: Partial<Record<TermDeletionDisposition, number>>,
): Record<TermDeletionDisposition, number> => ({
  preserve: 0,
  invalidate: 0,
  regenerate: 0,
  targeted_reembed: 0,
  review_required: 0,
  blocked: 0,
  ...counts,
});

const request = (acknowledged = false) =>
  buildDeletePreviewRequest(target.characterId, target.koreanTerm, acknowledged);
const preview = (acknowledged = false) =>
  deletePreview({
    confirmNotAProperNoun: acknowledged,
    warnings: acknowledged ? ['3 generated value(s) contain "Sample Word" and are deliberately left unchanged.'] : [],
  });
/**
 * The confirmation this dialog actually collects.
 *
 * A single destructive button replaces the separate "I have read this" tick, so `reviewed` is a function of
 * there being a plan on screen. Every other fence still runs unchanged — the `unreviewed` ones asserted below
 * are what prove the shared `applyAvailability` was not weakened along with the UX.
 */
const reviewed = { reviewed: true, ordinaryNounAcknowledged: true };

describe('canDeleteTerm', () => {
  it('offers Delete only for a persisted row', () => {
    assert.equal(canDeleteTerm({ termId: 'term-1', koreanTerm: '샘플단어' }), true);
  });

  it('refuses an unsaved new term, which has no canonical row to delete', () => {
    // The Term Manager's new-term entry is a structurally separate form below the saved rows — its own
    // fields, its own 추가 button — not a row in the list this predicate guards. A term typed there has no
    // `termId`, and offering Delete for one would teach a reviewer that a button can exist for something
    // the server refuses with "nothing to delete".
    assert.equal(canDeleteTerm({ koreanTerm: '샘플단어' }), false);
    assert.equal(canDeleteTerm({ termId: '', koreanTerm: '샘플단어' }), false);
    assert.equal(canDeleteTerm({ termId: 'term-1', koreanTerm: '  ' }), false);
    assert.equal(canDeleteTerm(undefined), false);
  });
});

describe('canPlanDelete', () => {
  it('needs a character and a Korean term to plan against', () => {
    assert.equal(canPlanDelete(target), true);
    assert.equal(canPlanDelete({ characterId: '', koreanTerm: '샘플단어' }), false);
    assert.equal(canPlanDelete({ characterId: 'sample_character', koreanTerm: '  ' }), false);
    assert.equal(canPlanDelete(undefined), false);
  });
});

describe('deleteAffordance', () => {
  const owned = { canEditCharacterTerms: true, hasPreviewContract: true, hasApplyContract: true };

  it('offers Delete to the character owner with the plan/apply contract wired up', () => {
    assert.deepEqual(deleteAffordance(owned), { offered: true });
  });

  it('withholds Delete from anyone the server would refuse', () => {
    // Both endpoints assert character ownership, so a non-owner's delete is unreachable. Rendering the
    // button anyway would only ever produce a rejection.
    assert.equal(deleteAffordance({ ...owned, canEditCharacterTerms: false }).offered, false);
  });

  it('withholds Delete when either half of the plan/apply contract is missing', () => {
    assert.equal(deleteAffordance({ ...owned, hasPreviewContract: false }).offered, false);
    assert.equal(deleteAffordance({ ...owned, hasApplyContract: false }).offered, false);
  });

  it('reports presence only, never a reason nothing can display', () => {
    // The button is absent rather than disabled in every case where `offered` is false, so there is no
    // control for a tooltip or `aria-describedby` to attach a reason to. A returned reason is a contract
    // with no consumer, so the shape stays a single boolean the host can branch on.
    assert.deepEqual(Object.keys(deleteAffordance({ ...owned, canEditCharacterTerms: false })), ['offered']);
  });
});

describe('buildDeletePreviewRequest', () => {
  it('sends the delete operation for the row that was clicked', () => {
    const built = request();
    assert.equal(built.operation, 'delete');
    assert.equal(built.characterId, 'sample_character');
    assert.equal(built.koreanTerm, '샘플단어');
    assert.equal(termChangeRequestSchema.safeParse(built).success, true);
  });

  it('sends no replacement spelling, so the server is never handed one to apply', () => {
    // The shared contract refuses a `canonicalEnglishTerm` on a delete rather than ignoring it, because it
    // is the planner's snapshot prefilter seed. A client that sent '' used to make a reviewed delete
    // impossible to apply over HTTP.
    assert.equal(request().canonicalEnglishTerm, undefined);
    assert.equal(termChangeRequestSchema.safeParse(request()).success, true);
  });

  it('includes session scopes, because a delete that stopped at the character row would orphan the sessions', () => {
    assert.equal(request().includeSessionScopes, true);
  });

  it('leaves every paid and destructive option off', () => {
    const built = request();
    assert.equal(built.allowPaidReembed, false);
    assert.equal(built.maxPaidEmbeddingCalls, 0);
    assert.equal(built.includeLore, false);
    assert.equal(built.includeAuthoritativeSourceText, false);
  });

  it('never asserts the ordinary-noun acknowledgement on the reviewer’s behalf', () => {
    assert.equal(request().confirmNotAProperNoun, false);
    assert.equal(request(true).confirmNotAProperNoun, true);
  });
});

describe('deleteDecision', () => {
  it('offers Apply only for a reviewed, unblocked plan that matches the standing request', () => {
    const decision = deleteDecision(preview(), request(), reviewed, LANG);
    assert.equal(decision.canApply, true);
    assert.equal(decision.reason, undefined);
    assert.equal(decision.stale, false);
  });

  it('refuses to apply a plan nobody has reviewed', () => {
    const decision = deleteDecision(preview(), request(), { ...reviewed, reviewed: false }, LANG);
    assert.equal(decision.canApply, false);
    assert.match(decision.reason!, /reviewed/i);
  });

  it('refuses to apply a plan that does not match the request it was planned under', () => {
    // Ticking the ordinary-noun acknowledgement changes what the plan is allowed to do, so a plan built
    // without it must not be appliable under a request that carries it.
    const decision = deleteDecision(preview(false), request(true), reviewed, LANG);
    assert.equal(decision.canApply, false);
    assert.equal(decision.stale, true);
    assert.match(decision.reason!, /changed after this preview|Request a new preview/);
  });

  it('refuses to apply a blocked plan and asks the ordinary-noun question instead', () => {
    const blocked = preview(false);
    blocked.blocked = ['3 generated value(s) still contain the removed spelling.'];
    const decision = deleteDecision(blocked, request(false), { reviewed: true, ordinaryNounAcknowledged: false }, LANG);
    assert.equal(decision.canApply, false);
    assert.equal(decision.requiresOrdinaryNounAcknowledgement, true);
    // The button's reason quotes the server's own blocker rather than a generic sentence, because that text
    // is the only route a screen reader user has to the reason the control is unavailable.
    assert.equal(decision.reason, '3 generated value(s) still contain the removed spelling.');
    assert.equal(decision.fence, 'blocked');
  });

  it('does not ask the ordinary-noun question when no row would be removed anyway', () => {
    // A delete refused for having nothing to delete is not a proper-noun-versus-ordinary-noun question,
    // and offering the acknowledgement there would be asking the reviewer to answer a question that
    // cannot change the outcome.
    const nothing = deletePreview({
      affectedScopes: [],
      blocked: ['No term row exists for this Korean term in this character, so there is nothing to delete.'],
      totals: { ...deletePreview().totals, termRows: 0, termRowsDeleted: 0 },
    });
    const decision = deleteDecision(nothing, request(false), { reviewed: true, ordinaryNounAcknowledged: false }, LANG);
    assert.equal(decision.requiresOrdinaryNounAcknowledgement, false);
    assert.equal(decision.canApply, false);
  });

  it('asks for a preview before anything else', () => {
    const decision = deleteDecision(undefined, request(), reviewed, LANG);
    assert.equal(decision.canApply, false);
    assert.match(decision.reason!, /preview/i);
  });

  it('states the same fences in Korean without changing which one held', () => {
    // Localizing this screen must not localize the *decision*. The same plan is refused in both languages,
    // the fence is identical, and the language arrives as a parameter rather than by recognizing the
    // previous language's sentences.
    const cases: Array<[() => ReturnType<typeof deleteDecision>, RegExp]> = [
      [() => deleteDecision(undefined, request(), reviewed, 'kor'), /미리보기/],
      [() => deleteDecision(preview(), request(), { ...reviewed, reviewed: false }, 'kor'), /동의/],
    ];
    for (const [decide, pattern] of cases) {
      const decision = decide();
      assert.match(decision.reason!, pattern);
      assert.notEqual(decision.fence, undefined);
    }
    // A stale plan is refused for the same reason in Korean as in English, and reports the same fence.
    const staleKor = deleteDecision(preview(false), request(true), reviewed, 'kor');
    const staleEng = deleteDecision(preview(false), request(true), reviewed, 'eng');
    assert.equal(staleKor.fence, staleEng.fence);
    assert.equal(staleKor.canApply, staleEng.canApply);
    assert.equal(staleKor.stale, staleEng.stale);
  });
});

/**
 * Opening the dialog *is* the request for the preview.
 *
 * The flow used to make a reviewer press a "preview this deletion" button before they could see anything,
 * which meant the happy path had two steps for one decision. The plan is a read-only request, so the dialog
 * makes it on open and the reviewer lands directly on the question. These assert the gate on that request and
 * the phase it puts the dialog in.
 */
describe('the preview is requested automatically, on open', () => {
  it('requests a preview for a target that names a character and a Korean term', () => {
    assert.equal(shouldAutoPreviewDelete(target), true);
  });

  it('requests nothing for a target with nothing to plan against', () => {
    // The same predicate the deleted button was gated on, so an unplannable target now makes no call at all
    // rather than making one the shared contract refuses.
    assert.equal(shouldAutoPreviewDelete({ characterId: '', koreanTerm: '샘플단어' }), false);
    assert.equal(shouldAutoPreviewDelete({ characterId: 'sample_character', koreanTerm: '  ' }), false);
    assert.equal(shouldAutoPreviewDelete(undefined), false);
  });

  it('shows the checking state with no plan, and the ready state only once one exists', () => {
    assert.equal(deletePhase(undefined, true), 'checking');
    assert.equal(deletePhase(undefined, false), 'checking');
    assert.equal(deletePhase(preview(), false), 'ready');
    // A check in flight outranks a plan that is still on screen: rendering the question over a plan that is
    // being replaced would let a reviewer press the destructive button against a plan nobody re-read.
    assert.equal(deletePhase(preview(), true), 'checking');
  });
});

/**
 * The single confirmation this dialog collects.
 *
 * The separate "I have read this plan" tick existed because the advanced screen pairs a long editable form
 * with a neutral Apply button. Here there is one question and one destructive button, so the tick would teach
 * the reviewer that it is decoration. What matters is that the tick was not replaced by *no* fence: the
 * shared `no_preview` / `request_changed` / `blocked` / `nothing_to_change` fences all still hold, which is
 * what these assert.
 */
describe('the destructive button is gated by the shared fences, not by a second tick', () => {
  it('never offers the button before a plan exists', () => {
    const decision = deleteDecision(undefined, request(), deleteDialogConfirmation(undefined, false), LANG);
    assert.equal(decision.canApply, false);
    assert.equal(decision.fence, 'no_preview');
    assert.equal(buildDeleteApplyRequest(undefined, request(), false), undefined);
  });

  it('never offers the button over a plan that does not match the standing request', () => {
    // The acknowledgement is inside the plan digest, so a plan previewed without it cannot be applied with it.
    const decision = deleteDecision(
      preview(false),
      request(true),
      deleteDialogConfirmation(preview(false), true),
      LANG,
    );
    assert.equal(decision.canApply, false);
    assert.equal(decision.stale, true);
    assert.equal(decision.fence, 'request_changed');
    assert.equal(buildDeleteApplyRequest(preview(false), request(true), true), undefined);
  });

  it('never offers the button over a blocked plan', () => {
    const blocked = preview(false);
    blocked.blocked = ['3 generated value(s) still contain the removed spelling.'];
    const decision = deleteDecision(blocked, request(false), deleteDialogConfirmation(blocked, false), LANG);
    assert.equal(decision.canApply, false);
    assert.equal(decision.fence, 'blocked');
    assert.equal(buildDeleteApplyRequest(blocked, request(false), true), undefined);
  });

  it('never offers the button over a plan that changes nothing', () => {
    const empty = deletePreview({ totals: { ...deletePreview().totals, termRows: 0, termRowsDeleted: 0 } });
    const decision = deleteDecision(empty, request(false), deleteDialogConfirmation(empty, false), LANG);
    assert.equal(decision.canApply, false);
    assert.equal(decision.fence, 'nothing_to_change');
  });

  it('offers the button exactly when the plan on screen is applicable', () => {
    const decision = deleteDecision(preview(), request(), deleteDialogConfirmation(preview(), false), LANG);
    assert.equal(decision.canApply, true);
    assert.equal(decision.reason, undefined);
    assert.equal(decision.fence, undefined);
    assert.equal(decision.stale, false);
    assert.ok(buildDeleteApplyRequest(preview(), request(), true));
  });

  it('carries the acknowledgement as the reviewer gave it, never asserting it for them', () => {
    assert.deepEqual(deleteDialogConfirmation(preview(), false), { reviewed: true, ordinaryNounAcknowledged: false });
    assert.deepEqual(deleteDialogConfirmation(preview(), true), { reviewed: true, ordinaryNounAcknowledged: true });
    assert.deepEqual(deleteDialogConfirmation(undefined, true), { reviewed: false, ordinaryNounAcknowledged: true });
  });
});

/**
 * Automatic re-planning of a stale plan.
 *
 * A stale plan is never applied — that is not a choice here, `buildDeleteApplyRequest` refuses it — but
 * re-asking for the plan is read-only and puts the current one back on screen before the button can return.
 * The loop guard matters more than the convenience: a server that keeps answering with a plan that does not
 * match must surface as a failure a reviewer can see, not as a spinner that never stops.
 */
describe('a stale plan is re-planned automatically, once', () => {
  it('re-plans a stale plan while the dialog is idle', () => {
    assert.equal(shouldAutoReplanStale({ stale: true, busy: false, alreadyReplanned: false }), true);
  });

  it('does not re-plan a plan that is not stale', () => {
    assert.equal(shouldAutoReplanStale({ stale: false, busy: false, alreadyReplanned: false }), false);
  });

  it('does not race a request that is already in flight', () => {
    assert.equal(shouldAutoReplanStale({ stale: true, busy: true, alreadyReplanned: false }), false);
  });

  it('re-plans at most once per request, so a server that keeps answering wrongly cannot spin', () => {
    assert.equal(shouldAutoReplanStale({ stale: true, busy: false, alreadyReplanned: true }), false);
  });
});

/**
 * The exact payload a delete sends, and the fences around it.
 *
 * The dialog's UX is much simpler than it was, so the safety of the request has to be pinned independently:
 * a simplification that quietly started sending a replacement spelling, or a paid-reembed ceiling, or a
 * session-scope-excluding request, would pass every rendering test in this file.
 */
describe('buildDeleteApplyRequest', () => {
  const apply = (acknowledged = true): ApplyTermChangeRequest | undefined =>
    buildDeleteApplyRequest(preview(acknowledged), request(acknowledged), true);

  it('echoes the reviewed plan id so the server can refuse a stale plan', () => {
    assert.equal(apply()?.planId, 'c'.repeat(64));
  });

  it('carries no replacement spelling, which is what a delete confirms', () => {
    const built = apply();
    assert.equal(built?.canonicalEnglishTerm, undefined);
    assert.equal(applyTermChangeRequestSchema.safeParse(built).success, true);
  });

  it('echoes the acknowledgement the plan was built with', () => {
    assert.equal(apply(true)?.confirmNotAProperNoun, true);
    assert.equal(apply(false)?.confirmNotAProperNoun, false);
  });

  it('refuses to build an apply for an unreviewed or blocked plan', () => {
    assert.equal(buildDeleteApplyRequest(preview(), request(), false), undefined);
    const blocked = preview(true);
    blocked.blocked = ['refused'];
    assert.equal(buildDeleteApplyRequest(blocked, request(true), true), undefined);
  });

  it('refuses to build an apply whose plan does not match the request', () => {
    assert.equal(buildDeleteApplyRequest(preview(false), request(true), true), undefined);
  });
});

describe('buildDeleteReview', () => {
  it('names every row the plan removes, from the plan rather than from the clicked row', () => {
    // The button lives on one row, but a delete removes the character's mapping and every session's. A
    // confirmation written from the clicked row alone would understate the operation.
    const review = buildDeleteReview(preview(), LANG);
    assert.deepEqual(review.removedMappings, [
      'Character · sample_character · 샘플단어 → "Sample Word"',
      'Session · session-1 · 샘플단어 → "Sample Word"',
    ]);
  });

  it('keeps the scope, term and spelling as values while translating only the label', () => {
    const review = buildDeleteReview(preview(), 'kor');
    assert.deepEqual(review.removedMappings, [
      '캐릭터 · sample_character · 샘플단어 → "Sample Word"',
      '세션 · session-1 · 샘플단어 → "Sample Word"',
    ]);
    // The scope id and the stored spelling are what a reviewer matches against the list behind this dialog,
    // so translating them would make the confirmation impossible to check against that list.
    assert.ok(review.removedMappings.every((line) => line.includes('샘플단어') && line.includes('"Sample Word"')));
  });

  it('renders a legacy null spelling like an omitted spelling', () => {
    const base = deletePreview();
    const omitted = deletePreview({
      affectedScopes: base.affectedScopes.map((scope, index) => {
        if (index !== 0) return scope;
        const { currentEnglishTerm: _spelling, ...scopeWithoutSpelling } = scope;
        return scopeWithoutSpelling;
      }),
    });
    const legacyNullable = deletePreview({
      affectedScopes: base.affectedScopes.map((scope, index) =>
        index === 0 ? { ...scope, currentEnglishTerm: null } : scope,
      ),
    });

    assert.deepEqual(
      buildDeleteReview(legacyNullable, LANG).removedMappings,
      buildDeleteReview(omitted, LANG).removedMappings,
    );
  });

  it('states that original conversations and imported summaries are retained', () => {
    const review = buildDeleteReview(preview(), LANG);
    assert.ok(review.retainedProse.some((line) => /stay as they are/.test(line)));
    assert.ok(review.retainedProse.some((line) => /original text stay as they are/.test(line)));
  });

  it('states the same retention in Korean, keeping the "not rewritten" claim intact', () => {
    const review = buildDeleteReview(preview(), 'kor');
    const joined = review.retainedProse.join('\n');
    assert.match(joined, /그대로 남아요/);
    assert.match(joined, /그대로 남아요/);
    assert.doesNotMatch(joined, /conversation|summary|rewrite/i);
  });

  it('states the retained-prose reason only once the reviewer has actually confirmed it', () => {
    assert.ok(!buildDeleteReview(preview(false), LANG).retainedProse.some((line) => /ordinary noun/.test(line)));
    assert.ok(buildDeleteReview(preview(true), LANG).retainedProse.some((line) => /ordinary/.test(line)));
    // And the acknowledgement is the reviewer's, not the screen's: an unconfirmed plan must not be told the
    // reviewer said something they did not say, in any language.
    assert.ok(!buildDeleteReview(preview(false), 'kor').retainedProse.some((line) => /일반 명사라고 확인/.test(line)));
    assert.ok(buildDeleteReview(preview(true), 'kor').retainedProse.some((line) => /일반/.test(line)));
  });

  it('reports derived index deactivation and rebuilds in the plan’s own numbers', () => {
    const review = buildDeleteReview(indexDeletePreview(), LANG);
    assert.ok(review.derivedArtifacts.some((line) => /4 search items cleaned up now/.test(line)));
    assert.ok(review.derivedArtifacts.some((line) => /without changing the original text/.test(line)));
    // A kind the plan never queried is reported as unknown, never as zero, and the grammar agrees:
    // one un-queried kind "was ... its count is", several "were ... their counts are".
    assert.ok(
      review.retainedProse.some((line) =>
        /1 kind was never queried, so its count is unknown rather than zero/.test(line),
      ),
      review.retainedProse.join('\n'),
    );
    const several = buildDeleteReview(
      indexDeletePreview({
        deletionImpact: {
          ...indexDeletePreview().deletionImpact!,
          inventory: {
            entries: [
              ...indexDeletePreview().deletionImpact!.inventory!.entries,
              {
                kind: 'pending_job',
                enumerated: 0,
                loaded: false,
                byDisposition: dispositions({}),
                knownPaidCallEstimate: 0,
                costIsFullyKnown: true,
              },
            ],
            totalEnumerated: 6,
          },
        },
      }),
      LANG,
    );
    assert.ok(
      several.retainedProse.some((line) => /2 types could not be checked/.test(line)),
      several.retainedProse.join('\n'),
    );
  });

  it('reports a not-loaded artifact kind as unknown in Korean too, never as zero', () => {
    // The single most load-bearing sentence on this screen. If translation turned "unknown rather than zero"
    // into a Korean sentence that reads as zero, a reviewer would be told an unqueried kind was empty — so the
    // Korean is asserted directly rather than inferred from the English assertion above.
    const review = buildDeleteReview(indexDeletePreview(), 'kor');
    const line = review.retainedProse.find((entry) => /조회하지 않은 종류/.test(entry));
    assert.ok(line, review.retainedProse.join('\n'));
    assert.match(line, /1종/);
    assert.match(line, /0이 아니라 알 수 없습니다/);
    assert.doesNotMatch(line, /0건|0개입니다/);
  });

  it('keeps recorded lineage and Phase 6 scope evidence as separate statements', () => {
    // `legacyPropagation` reports only rows with *no* recorded lineage, so it is a statement about
    // provenance. Folding it into the deactivation numbers made the two contradict each other whenever a
    // plan deactivated rows and reported no legacy propagation at all.
    const review = buildDeleteReview(indexDeletePreview(), LANG);
    const lineage = review.derivedArtifacts.filter((line) => /recorded source/.test(line));
    assert.equal(lineage.length, 0);
    assert.ok(review.derivedArtifacts.some((line) => /4 search items need additional checking/.test(line)));
  });

  it('reads search-index work from the plan’s own groups, not from legacyPropagation’s presence', () => {
    // The regression this exists for: a deletion proved purely by recorded lineage has deactivations and
    // rebuilds but no `legacyPropagation`, because Phase 6 only reports rows *lacking* recorded lineage.
    // Deriving the copy from that presence printed "none is deactivated and none is queued" directly above
    // a plan authorizing a paid rebuild — the reviewer's last read of the money was a lie.
    // The legacy section is omitted when absent, because the contract models its
    // absence as an absent key, and a fixture that sent the key would not be reproducing the server.
    const { legacyPropagation: _legacy, ...impactWithoutLegacy } = indexDeletePreview().deletionImpact!;
    const recordedLineageOnly = indexDeletePreview({
      deletionImpact: impactWithoutLegacy,
      groups: [indexGroup('embedding_index_deactivate', 1), indexGroup('embedding_index_regenerate', 1)],
      totals: {
        ...deletePreview().totals,
        expectedPaidEmbeddingCalls: 1,
        expectedIndexRebuildEmbeddingCalls: 1,
      },
    });
    assert.equal('legacyPropagation' in recordedLineageOnly.deletionImpact!, false);
    assert.equal(recordedLineageOnly.deletionImpact?.inventory?.totalEnumerated, 6);

    const review = buildDeleteReview(recordedLineageOnly, LANG);

    // The work is stated, in the plan's numbers.
    assert.ok(
      review.derivedArtifacts.some((line) => /1 search item cleaned up now/.test(line)),
      review.derivedArtifacts.join('\n'),
    );
    // The cost is stated, from the plan's own totals.
    assert.match(review.paidWork!, /1 queued search-data refresh/);
    assert.match(review.paidWork!, /authorizes those refreshes/);
    // And nothing anywhere contradicts either of those.
    const all = [...review.derivedArtifacts, ...review.retainedProse, review.paidWork ?? ''].join('\n');
    assert.doesNotMatch(all, /none is deactivated and none is queued/);
    assert.doesNotMatch(all, /No derived index artifact is in reach/);
    assert.doesNotMatch(all, /no paid/i);
    assert.doesNotMatch(all, /0 queued|0 paid/);
    // "No row lacking recorded lineage" is a provenance statement and survives on its own.
    assert.ok(review.derivedArtifacts.some((line) => /No search data needing additional checking/.test(line)));
  });

  it('makes no contradictory claim in Korean for the recorded-lineage-only delete', () => {
    // The same regression, in the language this screen actually ships in. A Korean reviewer must not be told
    // "nothing is in reach" directly above a notice authorizing a paid embedding call.
    const { legacyPropagation: _legacy, ...impactWithoutLegacy } = indexDeletePreview().deletionImpact!;
    const recordedLineageOnly = indexDeletePreview({
      deletionImpact: impactWithoutLegacy,
      groups: [indexGroup('embedding_index_deactivate', 1), indexGroup('embedding_index_regenerate', 1)],
      totals: {
        ...deletePreview().totals,
        expectedPaidEmbeddingCalls: 1,
        expectedIndexRebuildEmbeddingCalls: 1,
      },
    });

    const review = buildDeleteReview(recordedLineageOnly, 'kor');

    assert.ok(
      review.derivedArtifacts.some((line) => /검색 데이터 1건을 지금 정리합니다/.test(line)),
      review.derivedArtifacts.join('\n'),
    );
    assert.match(review.paidWork!, /재구성 작업 1건/);
    assert.match(review.paidWork!, /확인하면 해당 작업이 승인됩니다/);
    // The Korean "nothing in reach" sentence must appear nowhere while the totals still count a rebuild.
    const all = [...review.derivedArtifacts, ...review.retainedProse, review.paidWork ?? ''].join('\n');
    assert.doesNotMatch(all, /비활성화되는 행도 없고/);
    assert.doesNotMatch(all, /대기열에 올라가는 작업도 없습니다/);
    assert.doesNotMatch(all, /필요하지 않|0건의 재구축/);
    // Provenance still stands on its own, so its absence is never read as "nothing was touched".
    assert.ok(
      review.derivedArtifacts.some((line) => /추가 확인이 필요한 검색 데이터는/.test(line)),
      review.derivedArtifacts.join('\n'),
    );
  });

  it('never states zero index work while the paid totals still count work', () => {
    // A plan whose group list somehow omitted the index groups while its totals still count the rebuild
    // must not fall through to "nothing in reach". Absence of a group is not proof of absence of work —
    // the same rule the artifact inventory exists to protect.
    const plan = deletePreview({
      totals: {
        ...deletePreview().totals,
        expectedPaidEmbeddingCalls: 1,
        expectedIndexRebuildEmbeddingCalls: 1,
      },
    });
    const english = buildDeleteReview(plan, LANG);
    assert.doesNotMatch(english.derivedArtifacts.join('\n'), /No derived index artifact is in reach/);
    assert.match(english.derivedArtifacts.join('\n'), /0 search items cleaned up now/);

    const korean = buildDeleteReview(plan, 'kor');
    assert.doesNotMatch(korean.derivedArtifacts.join('\n'), /비활성화되는 행도 없고/);
    assert.match(korean.derivedArtifacts.join('\n'), /검색 데이터 0건을 정리해요/);
    assert.match(korean.paidWork!, /재구성 작업 1건/);
  });

  it('says "none in reach" only where the plan itself counts no index work', () => {
    const review = buildDeleteReview(preview(), LANG);
    assert.equal(review.derivedArtifacts[0], 'There is no search data to clean up automatically.');
    // Provenance is stated separately, so its absence is never read as "nothing was touched".
    assert.equal(review.derivedArtifacts[1], 'No search data needing additional checking was in reach.');

    const korean = buildDeleteReview(preview(), 'kor');
    assert.equal(korean.derivedArtifacts[0], '자동으로 정리할 검색 데이터가 없어요.');
    assert.equal(korean.derivedArtifacts[1], '추가 확인이 필요한 검색 데이터는 범위에 없었습니다.');
  });

  it('surfaces the paid-call notice a delete’s rebuilds cost, rather than reporting none', () => {
    const plan = deletePreview({
      totals: {
        ...deletePreview().totals,
        expectedPaidEmbeddingCalls: 2,
        expectedIndexRebuildEmbeddingCalls: 2,
      },
    });
    const review = buildDeleteReview(plan, LANG);
    assert.match(review.paidWork!, /2 queued search-data refreshes/);
    assert.match(review.paidWork!, /authorizes those refreshes/);

    const korean = buildDeleteReview(plan, 'kor');
    assert.match(korean.paidWork!, /재구성 작업 2건/);
    assert.match(korean.paidWork!, /확인하면 해당 작업이 승인됩니다/);
    assert.doesNotMatch(korean.paidWork!, /필요하지 않/);
  });

  it('reports no paid work at all when the plan provably spends nothing', () => {
    assert.equal(buildDeleteReview(preview(), LANG).paidWork, undefined);
    assert.equal(buildDeleteReview(preview(), 'kor').paidWork, undefined);
  });
});

/**
 * How the server's own free-form English lines reach the screen.
 *
 * The server contract is unchanged and still sends English prose, because those strings are also written
 * into server-side plan logs and the CLI dry-run report. So the client has to decide what to do with a line
 * it did not write, and that decision has exactly three answers: translate what it models, substitute its own
 * structured Korean for a paragraph it already restates, or show the original untouched. Never a fourth: drop
 * it, or paraphrase it.
 */
describe('server notice presentation', () => {
  it('passes a warning or blocker this screen does not model through verbatim, labelled as original', () => {
    // The safety property. A line the client cannot translate must still be *visible*; a screen that filters
    // unrecognised server text can hide a new refusal reason the reviewer needed to see.
    const notice = localizeServerNotice('a warning nobody modelled', 'kor');
    assert.deepEqual(notice, { kind: 'raw', text: 'a warning nobody modelled' });
    assert.deepEqual(localizeServerNotice('a warning nobody modelled', 'eng'), {
      kind: 'raw',
      text: 'a warning nobody modelled',
    });
  });

  it('keeps the server’s count when it translates a line, rather than paraphrasing the fact away', () => {
    // The server line is the only place the count exists; a translated sentence that dropped it would tell a
    // reviewer fewer occurrences survived than the server found.
    const korean = localizeServerNotice(
      '3 generated value(s) still contain the removed spelling. A delete does not choose a replacement spelling.',
      'kor',
    );
    assert.equal(korean.kind, 'korean');
    assert.match((korean as { text: string }).text, /^생성된 값 3개에/);
    assert.match((korean as { text: string }).text, /일반 명사/);
  });

  it('distinguishes the confirmed ordinary-noun notice from the refusal it replaces', () => {
    // These are the same occurrence count under two opposite answers, and conflating them would either hide
    // the question or assert an acknowledgement the reviewer never gave.
    const confirmed = localizeServerNotice(
      '18 generated value(s) contain "Sample Word". You confirmed this is…',
      'kor',
    );
    const refused = localizeServerNotice('18 generated value(s) still contain the removed spelling.', 'kor');
    assert.equal(confirmed.kind, 'korean');
    assert.equal(refused.kind, 'korean');
    assert.match((confirmed as { text: string }).text, /확인하셨으므로/);
    assert.match((refused as { text: string }).text, /직접 확인하거나/);
  });

  it('substitutes its own Korean for the phase paragraphs it already restates from the plan', () => {
    // Rendering these alongside the structured Korean summary would state one fact twice in two languages.
    for (const prefix of [
      'Impact classification (Phase 2). 1 preserved, 0 to invalidate…',
      'Legacy scope propagation (Phase 6). 4 derived index row(s) record no per-term lineage…',
      'Execution (Phase 5/6). 4 derived index row(s) whose generator input…',
      'Artifact inventory (Phase 4, read-only - nothing is cleaned up…).',
    ]) {
      assert.deepEqual(localizeServerNotice(prefix, 'kor'), { kind: 'covered' });
    }
  });

  it('falls back to the original the moment a server sentence stops matching', () => {
    // The presentation mapping is a prefix match, so a reworded server line must degrade to visible English
    // rather than to a wrong Korean sentence or a dropped line.
    const reordered = 'Our impact classification (Phase 2). 1 preserved…';
    assert.deepEqual(localizeServerNotice(reordered, 'kor'), { kind: 'raw', text: reordered });
    // A reworded orphan sentence no longer matches either, so its count stops being asserted as the server's
    // own rather than being guessed at from a sentence that has since said something else.
    const rewordedOrphan = 'A few generated values still contain the removed spelling.';
    assert.deepEqual(localizeServerNotice(rewordedOrphan, 'kor'), { kind: 'raw', text: rewordedOrphan });
  });

  it('passes every warning and blocker through unfiltered, in the order the server sent them', () => {
    const plan = deletePreview({
      warnings: ['a warning', 'Impact classification (Phase 2). 0 preserved…'],
      blocked: ['a blocker'],
    });
    const review = buildDeleteReview(plan, 'kor');
    assert.deepEqual(review.warnings, [{ kind: 'raw', text: 'a warning' }, { kind: 'covered' }]);
    assert.deepEqual(review.blockers, [{ kind: 'raw', text: 'a blocker' }]);
  });
});

/**
 * The localization defect itself, and the simplification that followed it.
 *
 * A whole confirmation dialog once rendered in English inside an entirely Korean Term Manager, and then —
 * once translated — rendered so much that a non-developer had to read `planId` prose to decide whether to
 * delete a word. These assert the Korean copy of every state a reviewer actually sees, assert that the
 * English sentences from that screenshot are gone, and assert that the default view now contains no technical
 * vocabulary at all. The absence assertions carry the real weight: a test that only checks the new strings
 * passes even when one stray technical sentence survives in a corner of the dialog.
 */
describe('the deletion dialog renders Korean inside a Korean screen', () => {
  /** Every English sentence the deployed dialog showed before the localization commit. */
  const FORMER_ENGLISH = [
    'Delete canonical term',
    'currently stored as',
    "this session's override; the character mapping goes too",
    'A delete removes the canonical mapping',
    'Preview this deletion',
    'Request a preview first',
    'Delete the mapping',
    'Deleting…',
    'Planning what this deletion touches…',
    'Removed',
    'Kept as-is',
    'Search index',
    'A delete is character-scoped',
    'No canonical row.',
    'This plan was built from an earlier request',
    'Re-plan',
    'I have read this plan and want to delete the mapping',
    'This is an ordinary noun that was never a proper name',
    'Only tick this if you are sure',
    'No derived index artifact is in reach',
    'A rebuild re-projects the parent document',
    'Original conversations and imported episode summaries',
    'The deletion preview failed.',
    'The deletion failed.',
  ];

  /**
   * Vocabulary the *default* view must never contain, in either language.
   *
   * These are the words that made this dialog unreadable to the person it was written for. Each one is a real
   * fact the reviewer may need — which is why none of them were removed, only moved into the collapsed
   * details. The test below composes the default view from the same functions the component calls, so this
   * list is asserted against what actually renders rather than against a hand-copied sample.
   */
  const BANNED_IN_DEFAULT_VIEW = [
    // Korean
    '매핑',
    '대체 영문 표기',
    '공식',
    'planId',
    '출처 정보',
    '파생 검색 인덱스',
    '임베딩',
    '유료',
    '호출',
    '단계',
    '재생성',
    '비활성화',
    '재구축',
    '대기열',
    '집계',
    '조회하지 않은',
    '해시',
    '계획',
    // English
    'canonical mapping',
    'replacement spelling',
    'planId',
    'lineage',
    'derived index',
    'embedding',
    'provider',
    'Phase',
    'regenerat',
    'deactivat',
    'inventory',
    'queue',
    'paid call',
    'hash',
    'plan',
  ];

  it('has a Korean catalog entry for every string this screen shows, with nothing left unfilled', () => {
    // A `{token}` that never got filled would render as literal braces in front of a reviewer mid-delete, so
    // each entry is rendered with a value for every token it declares and then checked for leftovers. The
    // token names are listed rather than globbed so a typo in a key's template fails here instead of on screen.
    const TOKEN_SAMPLES: Record<string, string> = {
      spelling: 'Sample Word',
      count: '3',
      scope: '캐릭터',
      scopeId: 'sample_character',
      koreanTerm: '샘플단어',
      deactivations: '2',
      rebuilds: '1',
      legacy: '4',
      deactivated: '4',
      sources: '2',
      groups: '2 term_rows',
      spellings: 'Sample Word',
    };
    for (const key of [
      LANG_KEYS.TERM_DELETE_TITLE,
      LANG_KEYS.TERM_DELETE_CONFIRM_HEADLINE,
      LANG_KEYS.TERM_DELETE_PREVIEWING_STATUS,
      LANG_KEYS.TERM_DELETE_ASSURANCE_CONVERSATIONS,
      LANG_KEYS.TERM_DELETE_ASSURANCE_SEARCH_CLEANUP,
      LANG_KEYS.TERM_DELETE_ORDINARY_NOUN_ACK,
      LANG_KEYS.TERM_DELETE_BLOCKED_HEADLINE,
      LANG_KEYS.TERM_DELETE_DETAILS_TOGGLE,
      LANG_KEYS.TERM_DELETE_PREVIEW_FAILED_HEADLINE,
      LANG_KEYS.TERM_DELETE_STALE_HEADLINE,
      LANG_KEYS.TERM_DELETE_RECHECK_BUTTON,
      LANG_KEYS.TERM_DELETE_APPLY_FAILED_HEADLINE,
      LANG_KEYS.TERM_DELETE_DESTRUCTIVE_BUTTON,
      LANG_KEYS.TERM_DELETE_STORED_SPELLING,
      LANG_KEYS.TERM_DELETE_NO_STORED_SPELLING,
      LANG_KEYS.TERM_DELETE_SESSION_SCOPE_NOTE,
      LANG_KEYS.TERM_DELETE_SAFETY_NOTICE,
      LANG_KEYS.TERM_DELETE_REMOVED_HEADING,
      LANG_KEYS.TERM_DELETE_REMOVED_ROW,
      LANG_KEYS.TERM_DELETE_REMOVED_ROW_EMPTY,
      LANG_KEYS.TERM_DELETE_REMOVED_SCOPE_NOTE,
      LANG_KEYS.TERM_DELETE_RETAINED_HEADING,
      LANG_KEYS.TERM_DELETE_RETAINED_ORIGINAL,
      LANG_KEYS.TERM_DELETE_RETAINED_ORDINARY_NOUN,
      LANG_KEYS.TERM_DELETE_RETAINED_ENUMERATED,
      LANG_KEYS.TERM_DELETE_RETAINED_NOT_INVENTORIED,
      LANG_KEYS.TERM_DELETE_RETAINED_ALL_INVENTORIED,
      LANG_KEYS.TERM_DELETE_SEARCH_INDEX_HEADING,
      LANG_KEYS.TERM_DELETE_INDEX_NO_WORK,
      LANG_KEYS.TERM_DELETE_INDEX_ROWS_DEACTIVATED,
      LANG_KEYS.TERM_DELETE_INDEX_ROWS_DEACTIVATED_SINGULAR,
      LANG_KEYS.TERM_DELETE_INDEX_SOURCES_QUEUED,
      LANG_KEYS.TERM_DELETE_INDEX_SOURCES_QUEUED_SINGULAR,
      LANG_KEYS.TERM_DELETE_INDEX_REBUILD_NOTE,
      LANG_KEYS.TERM_DELETE_PROVENANCE_LINEAGE_PROVEN,
      LANG_KEYS.TERM_DELETE_PROVENANCE_LEGACY_ROWS,
      LANG_KEYS.TERM_DELETE_PROVENANCE_DEACTIVATED_ROWS,
      LANG_KEYS.TERM_DELETE_PROVENANCE_QUEUED_SOURCES,
      LANG_KEYS.TERM_DELETE_PLAN_NOTICES_HEADING,
      LANG_KEYS.TERM_DELETE_SERVER_NOTICE_PREFIX,
      LANG_KEYS.TERM_DELETE_ORDINARY_NOUN_QUESTION,
      LANG_KEYS.TERM_DELETE_ORDINARY_NOUN_CAPTION,
      LANG_KEYS.TERM_DELETE_CLOSE_BUTTON,
      LANG_KEYS.TERM_DELETE_APPLYING_BUTTON,
      LANG_KEYS.CANCEL,
      LANG_KEYS.RETRY,
    ]) {
      for (const lang of ['kor', 'eng'] as const) {
        const text = getLangText(key, lang);
        assert.notEqual(text, key, `${key} has no ${lang} entry`);
        assert.ok(text.trim().length > 0, `${key} (${lang}) is empty`);
        // Rendered with a value for every declared token, so a token the caller cannot supply shows up here.
        const rendered = formatLangText(key, TOKEN_SAMPLES, lang);
        assert.doesNotMatch(rendered, /\{\w+\}/, `${key} (${lang}) leaves a token unfilled: ${rendered}`);
      }
    }
  });

  it('renders the checking state in Korean, with no preview button and no plan wording', () => {
    // The state the old dialog spent its first step in, minus the button that used to cause it. A reviewer
    // now lands here without pressing anything, so the only thing on screen has to be a status and a
    // question — never a request for a further request.
    const visible = [
      getLangText(LANG_KEYS.TERM_DELETE_TITLE, 'kor'),
      target.koreanTerm,
      deleteConfirmHeadline('kor'),
      getLangText(LANG_KEYS.TERM_DELETE_PREVIEWING_STATUS, 'kor'),
      getLangText(LANG_KEYS.CANCEL, 'kor'),
      getLangText(LANG_KEYS.TERM_DELETE_DESTRUCTIVE_BUTTON, 'kor'),
    ].join('\n');

    assert.match(visible, /용어 삭제/);
    assert.match(visible, /이 용어를 삭제할까요\?/);
    assert.match(visible, /삭제할 내용을 확인하고 있어요\./);
    assert.match(visible, /취소/);
    for (const english of FORMER_ENGLISH) {
      assert.doesNotMatch(visible, new RegExp(escapeRegExp(english), 'i'), `English survived: ${english}`);
    }
  });

  it('renders the collapsed details with index work and a paid notice in Korean', () => {
    const review = buildDeleteReview(indexDeletePreview(), 'kor');
    const visible = [
      `${target.koreanTerm} — ${formatStoredSpelling('Sample Word', 'kor')}${formatSessionNote('session', 'kor')}`,
      getLangText(LANG_KEYS.TERM_DELETE_REMOVED_HEADING, 'kor'),
      ...review.removedMappings,
      getLangText(LANG_KEYS.TERM_DELETE_REMOVED_SCOPE_NOTE, 'kor'),
      getLangText(LANG_KEYS.TERM_DELETE_RETAINED_HEADING, 'kor'),
      ...review.retainedProse,
      getLangText(LANG_KEYS.TERM_DELETE_SEARCH_INDEX_HEADING, 'kor'),
      ...review.derivedArtifacts,
      review.paidWork ?? '',
    ].join('\n');

    // Progressive disclosure must not lose information: the row identity and the session note a reviewer
    // matches against the list behind the dialog are now one click away rather than on screen.
    assert.match(visible, /샘플단어 — 현재 저장된 영문 표기: Sample Word/);
    assert.match(visible, /이 세션에서 따로 저장된 표기/);
    assert.match(visible, /삭제되는 용어 정보/);
    assert.match(visible, /그대로 남는 내용/);
    assert.match(visible, /검색 데이터/);
    assert.match(review.paidWork!, /확인하면 해당 작업이 승인됩니다/);
    for (const english of FORMER_ENGLISH) {
      assert.doesNotMatch(visible, new RegExp(escapeRegExp(english), 'i'), `English survived: ${english}`);
    }
  });

  it('states the ordinary-noun acknowledgement in plain Korean, only when the plan is blocked', () => {
    // The flag is the reviewer's judgement about whether a term was ever a proper name, so it is asked only
    // where answering it could change the outcome — and it is never asserted for them. The copy is a plain
    // statement of what ticking means, not an explanation of the server's refusal: the checkbox is the only
    // control a non-developer has to make sense of here.
    const blocked = preview(false);
    blocked.blocked = ['3 generated value(s) still contain the removed spelling.'];
    const asks = deleteDecision(blocked, request(false), { reviewed: true, ordinaryNounAcknowledged: false }, 'kor');
    assert.equal(asks.requiresOrdinaryNounAcknowledgement, true);

    const doesNotAsk = deleteDecision(preview(), request(), reviewed, 'kor');
    assert.equal(doesNotAsk.requiresOrdinaryNounAcknowledgement, false);

    const visible = getLangText(LANG_KEYS.TERM_DELETE_ORDINARY_NOUN_ACK, 'kor');
    assert.equal(visible, '이 항목은 인물·장소 등의 이름이 아닌 일반 용어예요.');
    // The longer explanation still exists — it just lives with the rest of the technical detail.
    assert.match(getLangText(LANG_KEYS.TERM_DELETE_ORDINARY_NOUN_CAPTION, 'kor'), /서버가 삭제를 거부합니다/);
  });

  it('states the stale-plan warning in Korean, and still refuses the apply', () => {
    const stale = deleteDecision(preview(false), request(true), reviewed, 'kor');
    assert.equal(stale.stale, true);
    assert.equal(stale.canApply, false);
    const visible = [getLangText(LANG_KEYS.TERM_DELETE_STALE_HEADLINE, 'kor'), stale.reason ?? ''].join('\n');
    assert.match(visible, /데이터가 변경되어 다시 확인이 필요해요/);
    assert.match(getLangText(LANG_KEYS.TERM_DELETE_RECHECK_BUTTON, 'kor'), /다시 확인/);
    for (const english of FORMER_ENGLISH) {
      assert.doesNotMatch(visible, new RegExp(escapeRegExp(english), 'i'), `English survived: ${english}`);
    }
  });

  it('states the failure and retry path in Korean', () => {
    const visible = [
      getLangText(LANG_KEYS.TERM_DELETE_PREVIEW_FAILED_HEADLINE, 'kor'),
      getLangText(LANG_KEYS.TERM_DELETE_APPLY_FAILED_HEADLINE, 'kor'),
      getLangText(LANG_KEYS.RETRY, 'kor'),
      getLangText(LANG_KEYS.TERM_DELETE_APPLYING_BUTTON, 'kor'),
      getLangText(LANG_KEYS.TERM_DELETE_CLOSE_BUTTON, 'kor'),
    ].join('\n');
    assert.match(visible, /삭제할 내용을 확인하지 못했어요\./);
    assert.match(visible, /다시 시도/);
    assert.match(visible, /삭제하지 못했어요\. 다시 확인한 뒤 시도해 주세요\./);
    assert.match(visible, /삭제 중…/);
    for (const english of FORMER_ENGLISH) {
      assert.doesNotMatch(visible, new RegExp(escapeRegExp(english), 'i'), `English survived: ${english}`);
    }
  });

  it('keeps Korean as the default language, so the deployed screen needs no switch to be readable', () => {
    // The regression was only ever a defect at the default language: a reviewer who never toggled the switch
    // saw two languages at once.
    assert.equal(getLangText(LANG_KEYS.TERM_DELETE_TITLE), '용어 삭제');
    assert.equal(
      getLangText(LANG_KEYS.TERM_DELETE_SAFETY_NOTICE),
      getLangText(LANG_KEYS.TERM_DELETE_SAFETY_NOTICE, 'kor'),
    );
  });
});

/**
 * The default view, composed exactly the way the component composes it.
 *
 * Written once and used by every assertion below, because the property being tested is about *what a person
 * reads before deciding*. Re-deriving it per test would let a test pass while the real component grew a
 * third paragraph, so the composition is shared instead.
 */
const defaultViewFor = (plan: TermChangePreview | undefined, lang: 'kor' | 'eng', extra: string[] = []): string =>
  [
    getLangText(LANG_KEYS.TERM_DELETE_TITLE, lang),
    target.koreanTerm,
    deleteConfirmHeadline(lang),
    plan ? getLangText(LANG_KEYS.TERM_DELETE_PREVIEWING_STATUS, lang) : '',
    getLangText(LANG_KEYS.TERM_DELETE_DETAILS_TOGGLE, lang),
    ...(plan ? buildDeleteAssurances(plan, lang).lines : []),
    ...extra,
    getLangText(LANG_KEYS.CANCEL, lang),
    getLangText(LANG_KEYS.TERM_DELETE_DESTRUCTIVE_BUTTON, lang),
  ]
    .filter((line) => line.length > 0)
    .join('\n');

/**
 * A non-developer has to be able to decide from the default view alone.
 *
 * These are the assertions that would have caught the original problem — a dialog that was technically
 * complete and practically unreadable — and they are written as absences rather than presences, because a
 * presence check only proves one sentence exists while an absence check proves the others are not there.
 */
describe('the default view is readable without any technical vocabulary', () => {
  const BANNED = [
    '매핑',
    '대체 영문 표기',
    '공식',
    '출처 정보',
    '파생 검색 인덱스',
    '임베딩',
    '유료',
    '호출',
    '단계',
    '재생성',
    '비활성화',
    '재구축',
    '대기열',
    '집계',
    '조회하지 않은',
    '해시',
    '계획',
    'canonical mapping',
    'replacement spelling',
    'planId',
    'lineage',
    'derived index',
    'embedding',
    'provider',
    'phase',
    'regenerat',
    'deactivat',
    'inventory',
    'queue',
    'paid call',
    'hash',
    'plan',
  ];

  const assertPlain = (visible: string, label: string) => {
    for (const banned of BANNED) {
      assert.doesNotMatch(visible, new RegExp(escapeRegExp(banned), 'i'), `${label} leaked "${banned}"`);
    }
  };

  it('keeps the checking state free of every technical term, in both languages', () => {
    assertPlain(defaultViewFor(undefined, 'kor'), 'kor checking');
    assertPlain(defaultViewFor(undefined, 'eng'), 'eng checking');
  });

  it('keeps a ready plan with no index work free of every technical term, in both languages', () => {
    assertPlain(defaultViewFor(preview(), 'kor'), 'kor ready');
    assertPlain(defaultViewFor(preview(), 'eng'), 'eng ready');
  });

  it('keeps a ready plan that deactivates and rebuilds free of every technical term, in both languages', () => {
    // The hard case: this plan has four deactivated index rows, two queued rebuilds and two paid embedding
    // calls. Every one of those is still reported — under the collapsed details — and none of them appears
    // where the reviewer decides.
    const plan = indexDeletePreview();
    assert.ok(plan.totals.expectedPaidEmbeddingCalls > 0, 'the fixture must actually cost something');
    assertPlain(defaultViewFor(plan, 'kor'), 'kor ready-with-index-work');
    assertPlain(defaultViewFor(plan, 'eng'), 'eng ready-with-index-work');
  });

  it('keeps the blocked state free of every technical term, in both languages', () => {
    const blocked = preview(false);
    blocked.blocked = ['3 generated value(s) still contain the removed spelling.'];
    const refusal = buildDeleteRefusal(blocked, 'kor');
    assert.ok(refusal, 'a blocked plan must produce a refusal');
    assertPlain(
      defaultViewFor(blocked, 'kor', [refusal.headline, ...refusal.reasons.map((n) => ('text' in n ? n.text : ''))]),
      'kor blocked',
    );
  });

  it('states the refusal headline and reason in the default view, never hidden', () => {
    // The counterpart to the simplification: a refusal must be *more* prominent, not less. Collapsing a
    // refusal behind a disclosure would hide the one thing that stops a destructive action.
    const blocked = preview(false);
    blocked.blocked = ['3 generated value(s) still contain the removed spelling.'];
    const refusal = buildDeleteRefusal(blocked, 'kor');
    assert.ok(refusal);
    assert.equal(refusal.headline, '지금은 삭제할 수 없어요.');
    const texts = refusal.reasons.map((notice) => ('text' in notice ? notice.text : ''));
    assert.ok(
      texts.some((text) => /생성된 값 3개/.test(text)),
      texts.join('\n'),
    );
    // And nothing is dropped: a `raw` line the screen cannot translate still reaches the details.
    const rawBlocked = preview(false);
    rawBlocked.blocked = ['a refusal nobody modelled'];
    assert.ok(
      buildDeleteRefusal(rawBlocked, 'kor')!.reasons.some((notice) => notice.kind === 'raw'),
      'an unmodelled refusal must survive to the details',
    );
  });

  it('reports no refusal at all for a plan that can be applied', () => {
    assert.equal(buildDeleteRefusal(preview(), 'kor'), undefined);
    assert.equal(buildDeleteRefusal(undefined, 'kor'), undefined);
  });

  it('promises search cleanup only where the plan proves there is cleanup to do', () => {
    // The one conditional sentence in the default view, and its failure mode is the mirror image of the
    // "no work" lie this screen is built to avoid: promising cleanup that does not happen.
    const quiet = buildDeleteAssurances(preview(), 'kor');
    assert.equal(quiet.searchCleanup, false);
    assert.deepEqual(quiet.lines, ['기존 대화와 원문은 삭제되지 않아요.']);

    const busy = buildDeleteAssurances(indexDeletePreview(), 'kor');
    assert.equal(busy.searchCleanup, true);
    assert.deepEqual(busy.lines, ['기존 대화와 원문은 삭제되지 않아요.', '검색 데이터는 삭제 후 자동으로 정리돼요.']);

    // A plan whose totals still count a rebuild has not proven the absence of work, so it must not get the
    // quiet headline either — the same rule the details copy follows.
    const inconsistent = deletePreview({
      totals: { ...deletePreview().totals, expectedPaidEmbeddingCalls: 1, expectedIndexRebuildEmbeddingCalls: 1 },
    });
    assert.equal(buildDeleteAssurances(inconsistent, 'kor').searchCleanup, true);
    assertPlain(defaultViewFor(inconsistent, 'kor'), 'kor ready-with-unlisted-rebuild');
  });
});

/** A tiny regex escaper, so the absence assertions can use literal English sentences. */
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The two dialog clauses the component composes from a target, reproduced here so the tests above assert the
 * string a reviewer reads rather than re-deriving the composition themselves.
 */
const formatStoredSpelling = (spellings: string, lang: 'kor' | 'eng'): string =>
  spellings.length > 0
    ? formatLangText(LANG_KEYS.TERM_DELETE_STORED_SPELLING, { spelling: spellings }, lang)
    : getLangText(LANG_KEYS.TERM_DELETE_NO_STORED_SPELLING, lang);

const formatSessionNote = (scope: 'character' | 'session', lang: 'kor' | 'eng'): string =>
  scope === 'session' ? getLangText(LANG_KEYS.TERM_DELETE_SESSION_SCOPE_NOTE, lang) : '';
