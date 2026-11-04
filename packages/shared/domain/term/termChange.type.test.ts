/**
 * The canonical term-change request and confirmation contract.
 *
 * These tests exist because the HTTP boundary is the only thing standing between a browser and a write
 * to a character's generated data, and because the `delete` operation's shape is the one that regressed:
 * the confirmation schema required a non-empty `canonicalEnglishTerm` on every operation, while a delete
 * has no replacement spelling to echo, so a reviewed delete could never be applied over HTTP.
 *
 * Nothing here touches a database, a network, or a provider. It is the shape of the request only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  applyTermChangeRequestSchema,
  termChangeRequestSchema,
  TERM_CHANGE_OPERATIONS,
  type ApplyTermChangeRequest,
} from './termChange.type.js';

const PLAN_ID = 'b'.repeat(64);

const base = (overrides: Record<string, unknown> = {}) => ({
  characterId: 'sample_character_abc',
  koreanTerm: '샘플용어',
  ...overrides,
});

/** A reviewed, well-formed confirmation for a replacement-spelling operation. */
const applyBody = (overrides: Record<string, unknown> = {}) => ({
  ...base({ operation: 'correct', canonicalEnglishTerm: 'SampleTerm' }),
  apply: true,
  planId: PLAN_ID,
  ...overrides,
});

/** A reviewed, well-formed delete. It carries no replacement spelling, by design. */
const deleteBody = (overrides: Record<string, unknown> = {}) => ({
  ...base({ operation: 'delete', confirmNotAProperNoun: true }),
  apply: true,
  planId: PLAN_ID,
  ...overrides,
});

const issuesOf = (result: { success: boolean; error?: { issues: { message: string }[] } }): string[] =>
  result.success ? [] : (result.error?.issues ?? []).map((issue) => issue.message);

describe('termChangeRequestSchema: the replacement spelling is operation-aware', () => {
  it('requires a replacement spelling for correct, create and merge', () => {
    for (const operation of ['correct', 'create'] as const) {
      const parsed = termChangeRequestSchema.safeParse(base({ operation }));
      assert.equal(parsed.success, false, `${operation} must not be valid without a spelling`);
      assert.ok(
        issuesOf(parsed).some((message) => message.includes('canonicalEnglishTerm is required')),
        `${operation} must say which field is missing, got ${JSON.stringify(issuesOf(parsed))}`,
      );
    }
    const merge = termChangeRequestSchema.safeParse(base({ operation: 'merge', duplicateKoreanTerm: '다른용어' }));
    assert.equal(merge.success, false);
  });

  it('accepts a delete with no replacement spelling, because a delete chooses none', () => {
    const parsed = termChangeRequestSchema.safeParse(base({ operation: 'delete', confirmNotAProperNoun: true }));
    assert.equal(parsed.success, true, `a delete must be valid, got ${JSON.stringify(issuesOf(parsed))}`);
    assert.equal(parsed.success && parsed.data.canonicalEnglishTerm, undefined);
  });

  it('refuses a replacement spelling on a delete rather than ignoring it', () => {
    // Accepting one would be a silent contradiction: the planner uses that value as the snapshot
    // prefilter seed, so a preview and an apply could disagree about which rows a delete examines and
    // the digest would then trip over a plan nobody reviewed.
    const parsed = termChangeRequestSchema.safeParse(base({ operation: 'delete', canonicalEnglishTerm: 'SampleTerm' }));
    assert.equal(parsed.success, false);
    assert.ok(issuesOf(parsed).some((message) => message.includes('not used by a delete')));
  });

  it('refuses a blank replacement spelling, so a delete cannot smuggle one through as empty', () => {
    // A blank value is what the Term Manager used to send for a delete. It must be refused as the
    // malformed request it is, rather than being read as "no replacement" for some operations.
    const byOperation: Record<string, Record<string, unknown>> = {
      correct: { operation: 'correct', canonicalEnglishTerm: '   ' },
      create: { operation: 'create', canonicalEnglishTerm: '   ' },
      merge: { operation: 'merge', canonicalEnglishTerm: '   ', duplicateKoreanTerm: '다른용어' },
      delete: { operation: 'delete', canonicalEnglishTerm: '   ' },
    };
    for (const operation of TERM_CHANGE_OPERATIONS) {
      const parsed = termChangeRequestSchema.safeParse(base(byOperation[operation]!));
      assert.equal(parsed.success, false, `${operation} must reject a blank spelling`);
    }
  });

  it('keeps every operation reachable with the fields it alone uses', () => {
    const byOperation: Record<string, Record<string, unknown>> = {
      correct: { operation: 'correct', canonicalEnglishTerm: 'SampleTerm' },
      create: { operation: 'create', canonicalEnglishTerm: 'SampleTerm' },
      merge: { operation: 'merge', canonicalEnglishTerm: 'SampleTerm', duplicateKoreanTerm: '다른용어' },
      delete: { operation: 'delete', confirmNotAProperNoun: true },
    };
    for (const operation of TERM_CHANGE_OPERATIONS) {
      const parsed = termChangeRequestSchema.safeParse(base(byOperation[operation]!));
      assert.equal(parsed.success, true, `${operation} must stay valid: ${JSON.stringify(issuesOf(parsed))}`);
    }
  });
});

describe('applyTermChangeRequestSchema: a delete can be applied over HTTP', () => {
  it('accepts a reviewed delete that carries no replacement spelling', () => {
    // This is the exact body the Term Manager sends. It used to be rejected with 400 before the plan
    // was ever reached, which is what made deletion impossible from the product.
    const parsed = applyTermChangeRequestSchema.safeParse(deleteBody());
    assert.equal(parsed.success, true, `a reviewed delete must be appliable, got ${JSON.stringify(issuesOf(parsed))}`);
    const data = parsed.success ? (parsed.data as ApplyTermChangeRequest) : null;
    assert.equal(data?.operation, 'delete');
    assert.equal(data?.canonicalEnglishTerm, undefined);
    assert.equal(data?.confirmNotAProperNoun, true);
    assert.equal(data?.planId, PLAN_ID);
  });

  it('still requires a replacement spelling on every other operation at apply time', () => {
    for (const operation of ['correct', 'create', 'merge'] as const) {
      const parsed = applyTermChangeRequestSchema.safeParse(
        deleteBody({ operation, canonicalEnglishTerm: undefined, duplicateKoreanTerm: '다른용어' }),
      );
      assert.equal(parsed.success, false, `${operation} must not be appliable without a spelling`);
      assert.ok(issuesOf(parsed).some((message) => message.includes('canonicalEnglishTerm is required')));
    }
  });

  it('refuses a delete that carries a replacement spelling, at the boundary as well as in the fence', () => {
    const parsed = applyTermChangeRequestSchema.safeParse(deleteBody({ canonicalEnglishTerm: 'SampleTerm' }));
    assert.equal(parsed.success, false);
    assert.ok(issuesOf(parsed).some((message) => message.includes('not used by a delete')));
  });

  it('requires an explicit apply, so a preview body is never mistaken for an apply', () => {
    const { apply: _apply, ...withoutApply } = deleteBody();
    const parsed = applyTermChangeRequestSchema.safeParse(withoutApply);
    assert.equal(parsed.success, false);
  });

  it('requires a plan digest that looks like a digest', () => {
    // A digest is the only thing that proves the reviewed plan is still the current one, so a missing,
    // empty, uppercase or wrong-length value must all be refused before any planning happens.
    for (const planId of [undefined, '', 'not-a-digest', 'B'.repeat(64), 'b'.repeat(15)]) {
      const parsed = applyTermChangeRequestSchema.safeParse(deleteBody({ planId }));
      assert.equal(parsed.success, false, `planId ${JSON.stringify(planId)} must be refused`);
    }
  });

  it('requires the scope the reviewed plan was built for', () => {
    for (const body of [deleteBody({ characterId: '' }), deleteBody({ koreanTerm: '  ' })]) {
      assert.equal(applyTermChangeRequestSchema.safeParse(body).success, false);
    }
  });

  it('refuses the delete-only ordinary-noun flag on any other operation, at apply time too', () => {
    const parsed = applyTermChangeRequestSchema.safeParse(
      applyBody({ operation: 'correct', canonicalEnglishTerm: 'SampleTerm', confirmNotAProperNoun: true }),
    );
    assert.equal(parsed.success, false);
    assert.ok(issuesOf(parsed).some((message) => message.includes('confirmNotAProperNoun only applies to a delete')));
  });

  it('echoes a reviewed replacement spelling unchanged, so the fence still has something to compare', () => {
    const parsed = applyTermChangeRequestSchema.safeParse(applyBody());
    assert.equal(parsed.success, true);
    assert.equal((parsed.success ? parsed.data : null)?.canonicalEnglishTerm, 'SampleTerm');
  });

  it('refuses a replacement spelling that does not survive the canonical-spelling rules', () => {
    for (const canonicalEnglishTerm of ['Briand\nCity', String.fromCharCode(0) + 'Briand', 'x'.repeat(121)]) {
      const parsed = applyTermChangeRequestSchema.safeParse(applyBody({ canonicalEnglishTerm }));
      assert.equal(parsed.success, false, `expected ${JSON.stringify(canonicalEnglishTerm)} to be refused`);
    }
  });
});
