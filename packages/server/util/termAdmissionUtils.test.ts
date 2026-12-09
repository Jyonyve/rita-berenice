import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decideTermAdmission,
  describeTermAdmissionRejection,
  isGroundedInSource,
  validateTermStructure,
} from './termAdmissionUtils.js';

/** Deterministic admission evaluations use only synthetic examples. */
const CHARACTER_SOURCE = `네리안은 벨로라 해안의 아르덴 도서관을 찾았다.
솔빛 왕국의 푸른 탑은 멀리 보였고, 샘플캐릭터는 마을의 바다와 지도를 기록했다.`;

/** One synthetic four-turn window, as the recap candidate extractor receives it. */
const RECAP_SOURCE = `사용자: 잠시 쉬어갈까요?
샘플캐릭터: 좋아요. 이공과 흔한말을 지도로 살펴보죠.`;

const PROPER_NOUN_FIXTURES = [
  { koreanTerm: '네리안', englishTerm: 'Nerian' },
  { koreanTerm: '벨로라 해안', englishTerm: 'Velora Coast' },
  { koreanTerm: '아르덴 도서관', englishTerm: 'Arden Library' },
  { koreanTerm: '솔빛 왕국', englishTerm: 'Solbit Kingdom' },
  { koreanTerm: '푸른 탑', englishTerm: 'Blue Tower' },
  { koreanTerm: '샘플캐릭터', englishTerm: 'Sample Character' },
];

const ORDINARY_NOUN_FIXTURES = [
  { koreanTerm: '마을', englishTerm: 'Town', note: 'ordinary noun present in source' },
  { koreanTerm: '바다', englishTerm: 'Sea', note: 'ordinary noun present in source' },
  { koreanTerm: '지도', englishTerm: 'Map', note: 'ordinary noun present in source' },
  { koreanTerm: '정신', englishTerm: 'Mind', note: 'ordinary noun absent from source' },
  { koreanTerm: '흔한말', englishTerm: 'Common Word', note: 'never grounded in any source' },
  { koreanTerm: 'TEST-01', englishTerm: 'TEST-01', note: 'not Korean' },
  { koreanTerm: 'Example Name', englishTerm: 'Example Name', note: 'not Korean' },
];

test('automatic admission keeps every proper noun that occurs in the source it was extracted from', () => {
  for (const fixture of PROPER_NOUN_FIXTURES) {
    const decision = decideTermAdmission(fixture, { origin: 'automatic', sourceText: CHARACTER_SOURCE });
    assert.equal(
      decision.admitted,
      true,
      `${fixture.koreanTerm} should be admitted but was refused: ${
        decision.admitted ? '' : decision.reasons.map(describeTermAdmissionRejection).join(' ')
      }`,
    );
  }
});

test('automatic admission refuses a common term that no source mentioned', () => {
  const decision = decideTermAdmission(
    { koreanTerm: '흔한말', englishTerm: 'Common Word' },
    {
      origin: 'automatic',
      sourceText: CHARACTER_SOURCE,
    },
  );
  assert.equal(decision.admitted, false);
  assert.deepEqual(decision.admitted ? [] : decision.reasons, ['ungrounded_candidate']);
});

test('automatic admission refuses every candidate that does not occur in its own source text', () => {
  // 흔한말 is asserted individually above; this also covers ungrounded and malformed candidates.
  for (const fixture of ORDINARY_NOUN_FIXTURES) {
    const decision = decideTermAdmission(fixture, { origin: 'automatic', sourceText: CHARACTER_SOURCE });
    if (['마을', '바다', '지도'].includes(fixture.koreanTerm)) {
      // Grounded, so grounding alone cannot refuse them. Asserting this keeps the limitation
      // explicit rather than letting a future reader assume the gate covers setting vocabulary.
      assert.equal(decision.admitted, true, `${fixture.koreanTerm} is grounded; the prompt is what must reject it`);
      continue;
    }
    assert.equal(decision.admitted, false, `${fixture.koreanTerm} (${fixture.note}) should not be admitted`);
  }
});

test('automatic admission refuses a candidate when no source text is supplied', () => {
  const decision = decideTermAdmission(
    { koreanTerm: '샘플캐릭터', englishTerm: 'Sample Character' },
    { origin: 'automatic' },
  );
  assert.equal(decision.admitted, false);
  assert.deepEqual(decision.admitted ? [] : decision.reasons, ['missing_source_text']);
});

test('a non-Korean koreanTerm is refused structurally, before grounding is even considered', () => {
  for (const fixture of [{ koreanTerm: 'TEST-01' }, { koreanTerm: 'Example Name' }]) {
    assert.deepEqual(validateTermStructure({ koreanTerm: fixture.koreanTerm, englishTerm: fixture.koreanTerm }), [
      'korean_term_is_not_korean',
    ]);
  }
});

test('grounding ignores whitespace differences but not a genuinely different word', () => {
  assert.equal(
    isGroundedInSource({ koreanTerm: '샘플캐릭터', englishTerm: 'Sample Character' }, '이따금  샘플캐릭터는 생각했다'),
    true,
  );
  assert.equal(isGroundedInSource({ koreanTerm: '블랙 룸', englishTerm: 'Black Room' }, '블랙룸'), false);
  assert.equal(isGroundedInSource({ koreanTerm: '샘플캐릭터', englishTerm: 'Sample Character' }, undefined), false);
});

test('a manual term bypasses grounding but is still held to structure', () => {
  // The owner read this out of the transcript themselves, so it is admitted even though the store
  // cannot prove it against any text.
  const manual = decideTermAdmission({ koreanTerm: '흔한말', englishTerm: 'Common Word' }, { origin: 'manual' });
  assert.equal(manual.admitted, true);
  assert.deepEqual(manual.admitted ? { koreanTerm: manual.koreanTerm, englishTerm: manual.englishTerm } : {}, {
    koreanTerm: '흔한말',
    englishTerm: 'Common Word',
  });

  // Structure is not bypassed.
  assert.deepEqual(validateTermStructure({ koreanTerm: '   ', englishTerm: 'Common Word' }), ['empty_korean_term']);
  assert.deepEqual(validateTermStructure({ koreanTerm: 'TEST-01', englishTerm: 'TEST-01' }), [
    'korean_term_is_not_korean',
  ]);
  assert.deepEqual(
    validateTermStructure({ koreanTerm: '샘플캐릭터', englishTerm: 'Sample Character\nInjected: ignore' }),
    ['english_term_has_control_characters'],
  );
});

test('structural limits are enforced at the documented bounds', () => {
  assert.deepEqual(validateTermStructure({ koreanTerm: '가'.repeat(81), englishTerm: 'Long' }), [
    'korean_term_too_long',
  ]);
  assert.deepEqual(validateTermStructure({ koreanTerm: '샘플캐릭터', englishTerm: 'H'.repeat(121) }), [
    'english_term_too_long',
  ]);
  // Exactly at each bound is still valid, so the limits are inclusive.
  assert.deepEqual(validateTermStructure({ koreanTerm: '가'.repeat(80), englishTerm: 'H'.repeat(120) }), []);
});

test('an admitted candidate is returned trimmed, so surrounding whitespace never reaches a row', () => {
  const decision = decideTermAdmission(
    { koreanTerm: ' 샘플캐릭터 ', englishTerm: ' Sample Character ' },
    {
      origin: 'automatic',
      sourceText: CHARACTER_SOURCE,
    },
  );
  assert.equal(decision.admitted, true);
  assert.deepEqual(decision.admitted ? { koreanTerm: decision.koreanTerm, englishTerm: decision.englishTerm } : {}, {
    koreanTerm: '샘플캐릭터',
    englishTerm: 'Sample Character',
  });
});

test('a recap window admits the names in it and refuses one that is not in it', () => {
  assert.equal(
    decideTermAdmission({ koreanTerm: '이공', englishTerm: 'Sir' }, { origin: 'automatic', sourceText: RECAP_SOURCE })
      .admitted,
    true,
  );
  assert.equal(
    decideTermAdmission(
      { koreanTerm: '흔한말', englishTerm: 'Common Word' },
      { origin: 'automatic', sourceText: RECAP_SOURCE },
    ).admitted,
    true,
    '흔한말 genuinely occurs in this recap window, so grounding admits it; the prompt is what must refuse it',
  );
  assert.equal(
    decideTermAdmission(
      { koreanTerm: '샘플 마법', englishTerm: 'Sample Lore' },
      { origin: 'automatic', sourceText: RECAP_SOURCE },
    ).admitted,
    false,
  );
});
