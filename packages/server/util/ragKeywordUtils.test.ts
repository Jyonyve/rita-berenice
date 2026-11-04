import assert from 'node:assert/strict';
import test from 'node:test';
import {
  boostByQueryTerms,
  buildRetrievalQueryTexts,
  extractQueryBoostTerms,
  extractRetrievalBoostTerms,
  hasEarliestEventIntent,
  selectEarliestRelevantMatches,
  selectHighConfidenceQueryMatches,
} from './ragKeywordUtils.js';

test('retrieval query texts preserve Korean source text alongside English translation and expansions', () => {
  assert.deepEqual(
    buildRetrievalQueryTexts('가상구역 주소', 'the the neighborhood address', ['address', 'the neighborhood']),
    ['가상구역 주소', 'the the neighborhood address', 'address', 'the neighborhood'],
  );
});

test('retrieval query texts trim and deduplicate translation fallbacks', () => {
  assert.deepEqual(buildRetrievalQueryTexts(' 샘플 마법 ', '샘플 마법', ['', ' Sample Lore ', 'Sample Lore']), [
    '샘플 마법',
    'Sample Lore',
  ]);
});

test('extractQueryBoostTerms keeps meaningful Korean and numeric tokens', () => {
  const terms = extractQueryBoostTerms('가상구역 105동 1504호 주소를 듣고 동요했던 장면');

  assert.ok(terms.includes('가상구역'));
  assert.ok(terms.includes('105동'));
  assert.ok(terms.includes('1504호'));
  assert.ok(terms.includes('주소'));
  assert.equal(terms.includes('듣고'), false);
});

test('extractQueryBoostTerms expands session term aliases bidirectionally', () => {
  const aliases = [{ koreanTerm: '가상설정', englishTerm: 'Sample Lore' }];
  const koreanTerms = extractQueryBoostTerms('가상설정', aliases);
  const englishTerms = extractQueryBoostTerms('Sample Lore first meeting', aliases);

  assert.ok(koreanTerms.includes('가상설정'));
  assert.ok(koreanTerms.includes('sample_lore'));
  assert.ok(englishTerms.includes('sample_lore'));
  assert.ok(englishTerms.includes('가상설정'));
});

test('extractQueryBoostTerms does not invent aliases without term data', () => {
  const terms = extractQueryBoostTerms('가상설정');

  assert.ok(terms.includes('가상설정'));
  assert.equal(terms.includes('sample_lore'), false);
});

test('extractQueryBoostTerms never treats known character names as stopwords', () => {
  // Guards against re-introducing character-specific hardcoding into the generic stopword
  // lists (see the '샘플캐릭터' bug removed from queryKeywordStopWords). Add any new character's
  // display name here so a future accidental hardcode is caught automatically.
  const knownCharacterNames = ['샘플캐릭터', '가상인물', 'sample_character', 'sample_user'];

  for (const name of knownCharacterNames) {
    const terms = extractQueryBoostTerms(name);
    assert.ok(terms.includes(name.toLowerCase()), `expected "${name}" to survive stopword filtering`);
  }
});

test('extractRetrievalBoostTerms never treats known character names as stopwords', () => {
  const knownCharacterNames = ['샘플캐릭터', '가상인물', 'sample_character', 'sample_user'];

  for (const name of knownCharacterNames) {
    const terms = extractRetrievalBoostTerms(name, undefined, ['다른참가자']);
    assert.ok(terms.includes(name.toLowerCase()), `expected "${name}" to survive retrieval stopword filtering`);
  }
});

test('retrieval boost terms preserve event terms and exclude participant names', () => {
  const terms = extractRetrievalBoostTerms(
    '외부 지원이 전부 거부되고 네 신호만 내게 닿았던 때를 너는 어떻게 기억해?',
    'external support',
    ['가상인물', '샘플캐릭터'],
    [{ koreanTerm: '외부 지원', englishTerm: 'external support' }],
  );

  assert.equal(terms.includes('가상인물'), false);
  assert.equal(terms.includes('샘플캐릭터'), false);
  assert.equal(terms.includes('외부'), true);
  assert.equal(terms.includes('지원'), true);
  assert.equal(terms.includes('외부 지원'), true);
  assert.equal(terms.includes('거부'), true);
  assert.equal(terms.includes('신호'), true);
  assert.equal(terms.includes('external'), true);
  assert.equal(terms.includes('support'), true);
  assert.equal(terms.includes('내게'), false);
  assert.equal(terms.includes('너는'), false);
  assert.equal(terms.includes('어떻게'), false);
  assert.equal(terms.includes('기억해'), false);
});

test('raw retrieval terms rank a support rejection above participant-only noise', () => {
  const terms = extractRetrievalBoostTerms('가상인물가 외부 지원을 거부해서 샘플캐릭터의 신호만 닿은 사건', undefined, [
    '가상인물',
    '샘플캐릭터',
  ]);
  const ranked = boostByQueryTerms(
    [
      { id: 'noise', text: '가상인물와 샘플캐릭터가 다른 사건에서 대화했다.' },
      { id: 'target', text: '외부 지원을 거부했고 샘플캐릭터의 신호만 닿았다.' },
    ],
    terms,
    (item) => item.text,
  );

  assert.equal(ranked[0]?.id, 'target');
});

test('extractQueryBoostTerms strips grammatical particles without truncating Korean nouns', () => {
  const terms = extractQueryBoostTerms('숯불구이 식당에서 냉면 먹는 법을 젓가락질을 걱정한 저녁');

  assert.ok(terms.includes('숯불구이'));
  assert.equal(terms.includes('숯불구'), false);
  assert.ok(terms.includes('식당'));
  assert.ok(terms.includes('젓가락질'));
  assert.ok(terms.includes('젓가락질을'));
});

test('boostByQueryTerms preserves original order for equal hit counts', () => {
  const ranked = boostByQueryTerms(
    [
      { id: 'a', text: 'unrelated' },
      { id: 'b', text: '가상구역 105동' },
      { id: 'c', text: '가상구역 only' },
      { id: 'd', text: 'also unrelated' },
    ],
    ['가상구역', '105동'],
    (item) => item.text,
  );

  assert.deepEqual(
    ranked.map((item) => item.id),
    ['b', 'c', 'a', 'd'],
  );
});

test('boostByQueryTerms weights terms rare in the candidate pool above terms common in it', () => {
  const items = [
    { id: 'commonOnly', text: '공통 단어만 있음' },
    { id: 'rareOnly', text: '희귀 단어만 있음' },
    { id: 'both', text: '공통 단어와 희귀 단어 둘 다' },
    { id: 'commonElsewhere', text: '공통 단어 여기도' },
    { id: 'commonAgain', text: '공통 단어 또' },
  ];
  const ranked = boostByQueryTerms(items, ['공통', '희귀'], (item) => item.text);

  // '공통' appears in 4/5 items (low signal), '희귀' appears in 2/5 items (higher signal),
  // so an item matching only the rare term should outrank an item matching only the common
  // term - without either word ever being declared a stopword up front.
  const rareOnlyIndex = ranked.findIndex((item) => item.id === 'rareOnly');
  const commonOnlyIndex = ranked.findIndex((item) => item.id === 'commonOnly');
  assert.ok(rareOnlyIndex < commonOnlyIndex);
});

test('high-confidence query matches exclude lower-overlap event noise', () => {
  const terms = ['외부', '지원', '외부 지원', '거부', '신호'];
  const selected = selectHighConfidenceQueryMatches(
    [
      { id: 'target', text: '외부 지원 거부 뒤 샘플캐릭터의 신호이 닿았다.' },
      { id: 'noise', text: '다른 날 가상인물의 지원 신호을 받았다.' },
      { id: 'unrelated', text: '두 사람이 대화했다.' },
    ],
    terms,
    (item) => item.text,
    5,
  );

  assert.deepEqual(
    selected.map((item) => item.id),
    ['target'],
  );
});

test('weak lexical evidence preserves the normal result limit', () => {
  const items = [
    { id: 'a', text: '신호' },
    { id: 'b', text: '지원' },
    { id: 'c', text: '다른 사건' },
  ];
  const selected = selectHighConfidenceQueryMatches(items, ['신호', '지원'], (item) => item.text, 2);

  assert.deepEqual(
    selected.map((item) => item.id),
    ['a', 'b'],
  );
});

test('earliest-event intent recognizes Korean and English first-event queries', () => {
  assert.equal(hasEarliestEventIntent('처음 만났을 때를 기억해?'), true);
  assert.equal(hasEarliestEventIntent('첫 면담은 어땠어?'), true);
  assert.equal(hasEarliestEventIntent('our first meeting'), true);
  assert.equal(hasEarliestEventIntent('최근 만남은 어땠어?'), false);
});

test('earliest relevant matches prefer the oldest sufficiently matching event', () => {
  const terms = ['화이트아웃', '지원실', '샘플 마법', 'sample_lore'];
  const selected = selectEarliestRelevantMatches(
    [
      { id: 'later', sequence: 223, text: '화이트아웃 지원실 샘플 마법 sample_lore' },
      { id: 'first', sequence: 0, text: '화이트아웃 지원실 샘플 마법' },
      { id: 'noise', sequence: 1, text: '화이트아웃' },
    ],
    terms,
    (item) => item.text,
    (item) => item.sequence,
    2,
  );

  assert.deepEqual(
    selected.map((item) => item.id),
    ['first', 'later'],
  );
});
