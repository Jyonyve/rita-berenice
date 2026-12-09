import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildCanonicalTermIndex,
  createTermReplacer,
  findNoncanonicalVariants,
  replaceInStringList,
} from './termVariantUtils.js';

const index = (entries: Array<[string, string]>) => buildCanonicalTermIndex(entries);

describe('normalizeTermForComparison', () => {
  it('is exposed through the index and strips punctuation and case', () => {
    const built = index([['샘플 마법', 'Moon-Stone']]);
    assert.equal(built.entries[0]?.normalized, 'moonstone');
  });
});

describe('findNoncanonicalVariants', () => {
  it('reports nothing without a term map, because nothing can say a spelling is wrong', () => {
    assert.deepEqual(findNoncanonicalVariants('The SampleTern realm', index([])), []);
  });

  it('detects a one-edit misspelling of a canonical term', () => {
    const detected = findNoncanonicalVariants('The SampleTern realm', index([['샘플용어', 'SampleTerm']]));
    assert.deepEqual(detected, [{ variant: 'SampleTern', canonical: 'SampleTerm' }]);
  });

  it('is case-insensitive in both directions', () => {
    for (const text of ['SAMPLETERN burns', 'sampletern burns', 'SampleTern burns']) {
      assert.equal(findNoncanonicalVariants(text, index([['샘플용어', 'SampleTerm']])).length, 1, text);
    }
  });

  it('accepts the canonical spelling itself', () => {
    assert.deepEqual(findNoncanonicalVariants('The SampleTerm realm', index([['샘플용어', 'SampleTerm']])), []);
  });

  it('accepts English pluralization of the canonical term', () => {
    assert.deepEqual(findNoncanonicalVariants('Many SampleTerms align', index([['샘플용어', 'SampleTerm']])), []);
  });

  it('detects a name that was never hard-coded', () => {
    const detected = findNoncanonicalVariants('Zephyra waits', index([['제피라', 'Zephira']]));
    assert.deepEqual(detected, [{ variant: 'Zephyra', canonical: 'Zephira' }]);
  });

  it('finds a misspelling embedded in a snake_case flag', () => {
    const detected = findNoncanonicalVariants(
      'sample_character_cares_for_sampletern',
      index([['샘플용어', 'SampleTerm']]),
    );
    assert.deepEqual(detected, [{ variant: 'sampletern', canonical: 'SampleTerm' }]);
  });

  it('finds a misspelling embedded in a type:name entity', () => {
    const detected = findNoncanonicalVariants('character:SampleTern', index([['샘플용어', 'SampleTerm']]));
    assert.deepEqual(detected, [{ variant: 'SampleTern', canonical: 'SampleTerm' }]);
  });

  it('only judges terms whose Korean spelling occurs in the source when asked to', () => {
    const gated = buildCanonicalTermIndex([['샘플용어', 'SampleTerm']], { requireKoreanPresence: true });
    assert.deepEqual(findNoncanonicalVariants('SampleTern burns', gated), []);
    assert.deepEqual(findNoncanonicalVariants('샘플용어 burns and SampleTern answers', gated).length, 1);
  });

  it('does not fuzzy-match a short canonical name into a different name', () => {
    // Seoul is 5 normalized characters, so `Seol` and `Seolmari` must stay untouched.
    assert.deepEqual(findNoncanonicalVariants('Seol met Seolmari in Seoul', index([['서울', 'Seoul']])), []);
  });

  it('does not flag a token that is itself a canonical term', () => {
    const both = index([
      ['샘플용어', 'SampleTern'],
      ['샘플용어 표기', 'SampleTerm'],
    ]);
    assert.deepEqual(findNoncanonicalVariants('SampleTerm and SampleTern coexist', both), []);
  });
});

describe('createTermReplacer prose mode', () => {
  const replacer = createTermReplacer([{ from: 'SampleTern', to: 'SampleTerm' }], 'prose');

  it('replaces a whole word only', () => {
    assert.equal(replacer('The SampleTern realm').text, 'The SampleTerm realm');
  });

  it('preserves a possessive suffix', () => {
    assert.equal(replacer("SampleTern's realm").text, "SampleTerm's realm");
  });

  it('preserves a plural suffix', () => {
    assert.equal(replacer('the SampleTerns gather').text, 'the SampleTerms gather');
  });

  it('leaves a word that merely starts the same way alone', () => {
    assert.equal(replacer('SampleTernite stone').changed, false);
  });

  it('keeps the casing of the text it replaced', () => {
    assert.equal(replacer('the sampletern core').text, 'the sampleterm core');
    assert.equal(replacer('SAMPLETERN CORE').text, 'SAMPLETERM CORE');
  });

  it('reports which spelling it replaced', () => {
    assert.deepEqual(replacer('SampleTern and sampletern').matched, ['SampleTern', 'sampletern']);
  });

  it('replaces a multi-word canonical term', () => {
    const multi = createTermReplacer([{ from: 'Anti Magic', to: 'Sample Lore' }], 'prose');
    assert.equal(multi('The Anti Magic barrier').text, 'The Sample Lore barrier');
  });

  it('prefers the longest spelling so a shorter rule cannot half-rewrite a longer one', () => {
    const rules = [
      { from: 'Antimagic', to: 'WRONG' },
      { from: 'Antimagicia', to: 'Sample Lore' },
    ];
    assert.equal(createTermReplacer(rules, 'prose')('Antimagicia').text, 'Sample Lore');
  });

  it('is a no-op when the replacement equals the source in different casing', () => {
    assert.equal(createTermReplacer([{ from: 'SampleTerm', to: 'sampleterm' }], 'prose')('SampleTerm').changed, false);
  });

  it('is a no-op for an empty rule set', () => {
    assert.equal(createTermReplacer([], 'prose')('SampleTern').changed, false);
  });
});

describe('createTermReplacer token mode', () => {
  const replacer = createTermReplacer([{ from: 'SampleTern', to: 'SampleTerm' }], 'token');

  it('rewrites a name embedded in a snake_case flag', () => {
    assert.equal(replacer('sample_character_cares_for_sampletern').text, 'sample_character_cares_for_sampleterm');
  });

  it('rewrites a name embedded in a type:name entity', () => {
    assert.equal(replacer('character:SampleTern').text, 'character:SampleTerm');
  });

  it('treats an underscore as a separator, so every segment is replaceable', () => {
    assert.equal(replacer('princess_sampletern_s_word').text, 'princess_sampleterm_s_word');
  });

  it('still refuses to replace inside a longer alphanumeric segment', () => {
    assert.equal(replacer('princess_sampleternite').text, 'princess_sampleternite');
  });

  it('lowercases the canonical form inside a lowercase token', () => {
    assert.equal(replacer('princess_sampletern').text, 'princess_sampleterm');
  });
});

describe('replaceInStringList', () => {
  const replacer = createTermReplacer([{ from: 'SampleTern', to: 'SampleTerm' }], 'token');

  it('changes only the affected elements and reports their indexes', () => {
    const result = replaceInStringList(['sample_character_meets_princess_sampletern', 'unrelated'], replacer);
    assert.deepEqual(result.values, ['sample_character_meets_princess_sampleterm', 'unrelated']);
    assert.equal(result.changes.length, 1);
    assert.equal(result.changes[0]?.index, 0);
  });

  it('tolerates a missing list', () => {
    assert.deepEqual(replaceInStringList(undefined, replacer).values, []);
  });
});
