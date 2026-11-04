import assert from 'node:assert/strict';
import test from 'node:test';
import { chatStore } from '../store/chatStore.js';
import { documentStore } from '../store/documentStore.js';
import { historyStore } from '../store/historyStore.js';
import { loreStore } from '../store/loreStore.js';
import { recapStore } from '../store/recapStore.js';
import { ragQueryService } from './ragQueryService.js';
import {
  KEYWORD_CANDIDATE_POOL,
  KEYWORD_FALLBACK_LIMIT,
  KEYWORD_PREFETCH_LIMITS,
  RECALL_SEMANTIC_LIMITS,
  filterKeywordPoolByExcludedIds,
  memoryEngine,
  rankKeywordCandidates,
} from './memoryEngine.js';

// Deterministic proof that the concurrent keyword overfetch + post-semantic filtering is
// equivalent to the previous "keyword SQL NOT IN semantic IDs" query, plus a check that a
// keyword prefetch failure still fails recall.

type Item = { id: string; text: string };
const getId = (item: Item): string => item.id;

const makePool = (size: number): Item[] =>
  Array.from({ length: size }, (_, index) => ({
    id: `id-${String(index).padStart(4, '0')}`,
    text: ['', 'alpha', 'alpha beta'][index % 3] ?? '',
  }));

// The previous sequential behavior: one SQL call excluding every semantic id, limit 50.
const legacyPool = (ordered: readonly Item[], excluded: ReadonlySet<string>): Item[] =>
  ordered.filter((item) => !excluded.has(item.id)).slice(0, KEYWORD_CANDIDATE_POOL);

// The new behavior: prefetch excluding only the pre-known ids (overfetched by the semantic
// bound), then remove the semantic ids and truncate back to the original 50-candidate pool.
const proposedPool = (
  ordered: readonly Item[],
  preExcluded: ReadonlySet<string>,
  semantic: ReadonlySet<string>,
  overfetch: number,
): Item[] =>
  filterKeywordPoolByExcludedIds(
    ordered.filter((item) => !preExcluded.has(item.id)).slice(0, KEYWORD_CANDIDATE_POOL + overfetch),
    semantic,
    getId,
    KEYWORD_CANDIDATE_POOL,
  );

const semanticSet = (ordered: readonly Item[], positions: number[], extraAbsent: string[] = []): Set<string> =>
  new Set([...positions.map((position) => ordered[position]!.id), ...extraAbsent]);

const assertEquivalent = (ordered: Item[], semantic: Set<string>, overfetch: number, label: string): void => {
  const legacy = rankKeywordCandidates(legacyPool(ordered, semantic), ['alpha', 'beta']);
  const proposed = rankKeywordCandidates(proposedPool(ordered, new Set(), semantic, overfetch), ['alpha', 'beta']);
  assert.deepEqual(
    proposedPool(ordered, new Set(), semantic, overfetch),
    legacyPool(ordered, semantic),
    `${label}: pool`,
  );
  assert.deepEqual(proposed, legacy, `${label}: ranked`);
};

test('prefetch constants match the store limits and the 50/10 pool', () => {
  assert.deepEqual(RECALL_SEMANTIC_LIMITS, { chat: 30, lore: 10, history: 10, recap: 20 });
  assert.equal(KEYWORD_CANDIDATE_POOL, 50);
  assert.equal(KEYWORD_FALLBACK_LIMIT, 10);
  assert.deepEqual(KEYWORD_PREFETCH_LIMITS, { chat: 80, lore: 60, history: 60, recap: 70 });
});

test('excluded ids before the first 50 are absorbed by the overfetch', () => {
  const ordered = makePool(120);
  assertEquivalent(ordered, semanticSet(ordered, [0, 1, 2, 3, 4]), RECALL_SEMANTIC_LIMITS.chat, 'before');
});

test('excluded ids inside the first 50 are absorbed by the overfetch', () => {
  const ordered = makePool(120);
  assertEquivalent(ordered, semanticSet(ordered, [0, 10, 20, 30, 40, 49]), RECALL_SEMANTIC_LIMITS.chat, 'inside');
});

test('excluded ids after the first 50 but within the overfetch keep the window stable', () => {
  const ordered = makePool(140);
  assertEquivalent(ordered, semanticSet(ordered, [55, 60, 70, 79]), RECALL_SEMANTIC_LIMITS.chat, 'after');
});

test('excluded ids beyond the overfetch cannot change the first 50 survivors', () => {
  const ordered = makePool(200);
  assertEquivalent(ordered, semanticSet(ordered, [120, 150, 199]), RECALL_SEMANTIC_LIMITS.chat, 'far');
});

test('maximum-size semantic exclusion (equal to the bound) stays equivalent', () => {
  const ordered = makePool(200);
  const positions = Array.from({ length: RECALL_SEMANTIC_LIMITS.chat }, (_, index) => index * 2);
  assertEquivalent(ordered, semanticSet(ordered, positions), RECALL_SEMANTIC_LIMITS.chat, 'max');
});

test('absent semantic ids and duplicate pool ids stay equivalent', () => {
  const ordered = makePool(120);
  ordered[30] = { ...ordered[30]!, id: ordered[10]!.id }; // duplicate id in the ordered pool
  assertEquivalent(
    ordered,
    semanticSet(ordered, [10], ['absent-does-not-exist', 'also-absent']),
    RECALL_SEMANTIC_LIMITS.chat,
    'duplicate/absent',
  );
});

test('tie order preserves the SQL pool order and the final 10 selection', () => {
  const tied: Item[] = Array.from({ length: 20 }, (_, index) => ({ id: `tie-${index}`, text: 'alpha' }));
  const ranked = rankKeywordCandidates(tied, ['alpha']);
  assert.equal(ranked.length, KEYWORD_FALLBACK_LIMIT);
  assert.deepEqual(
    ranked.map((item) => item.id),
    tied.slice(0, KEYWORD_FALLBACK_LIMIT).map((item) => item.id),
  );
});

test('higher hit counts rank first with a stable index tiebreak', () => {
  const items: Item[] = [
    { id: 'zero', text: '' },
    { id: 'one', text: 'alpha' },
    { id: 'two', text: 'alpha beta' },
    { id: 'one-b', text: 'beta' },
  ];
  const ranked = rankKeywordCandidates(items, ['alpha', 'beta']);
  assert.deepEqual(
    ranked.map((item) => item.id),
    ['two', 'one', 'one-b'],
  );
});

test('an id excluded before/inside/after the first 50 yields the same final 10', () => {
  const ordered = makePool(200);
  for (const positions of [[0], [25], [75], [0, 25, 75, 100]]) {
    assertEquivalent(ordered, semanticSet(ordered, positions), RECALL_SEMANTIC_LIMITS.chat, `positions ${positions}`);
  }
});

test('empty boost terms prefetch nothing and rank nothing', () => {
  assert.deepEqual(rankKeywordCandidates(makePool(60), []), []);
  assert.deepEqual(filterKeywordPoolByExcludedIds(makePool(60), new Set(), getId, KEYWORD_CANDIDATE_POOL).length, 50);
});

test('randomized pools with bounded exclusions stay byte-identical', () => {
  let seed = 0x9e3779b9;
  const random = (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let round = 0; round < 300; round += 1) {
    const size = 60 + Math.floor(random() * 140);
    const ordered = makePool(size);
    const excludedCount = Math.floor(random() * (RECALL_SEMANTIC_LIMITS.chat + 1));
    const excluded = new Set<string>();
    while (excluded.size < excludedCount) {
      excluded.add(ordered[Math.floor(random() * size)]!.id);
    }
    assertEquivalent(ordered, excluded, RECALL_SEMANTIC_LIMITS.chat, `round ${round}`);
  }
});

const stubRecallDependencies = (): (() => void) => {
  const originals = {
    transform: ragQueryService.transformQuery,
    chatSemantic: chatStore.queryChatTurns,
    loreSemantic: loreStore.queryLores,
    historySemantic: historyStore.queryHistories,
    recapSemantic: recapStore.queryRecaps,
    recapLatest: recapStore.getLatestRecap,
    docs: documentStore.queryApproved,
    chatKeywords: chatStore.queryChatTurnsByKeywords,
    loreKeywords: loreStore.queryLoresByKeywords,
    historyKeywords: historyStore.queryHistoriesByKeywords,
    recapKeywords: recapStore.queryRecapsByKeywords,
  };
  const asStub = <T>(value: T): T => value;
  ragQueryService.transformQuery = asStub(async () => ({
    queryTexts: ['alpha'],
    translatedQuery: 'alpha',
    filterCriteria: {},
    criticalTerm: 'alpha',
    termAliases: [],
  })) as unknown as typeof ragQueryService.transformQuery;
  chatStore.queryChatTurns = asStub(async () => ({ chatTurns: [] })) as unknown as typeof chatStore.queryChatTurns;
  loreStore.queryLores = asStub(async () => ({ loreInfos: [] })) as unknown as typeof loreStore.queryLores;
  historyStore.queryHistories = asStub(async () => ({
    historyInfos: [],
  })) as unknown as typeof historyStore.queryHistories;
  recapStore.queryRecaps = asStub(async () => []) as unknown as typeof recapStore.queryRecaps;
  recapStore.getLatestRecap = asStub(async () => null) as unknown as typeof recapStore.getLatestRecap;
  documentStore.queryApproved = asStub(async () => []) as unknown as typeof documentStore.queryApproved;
  chatStore.queryChatTurnsByKeywords = asStub(async () => ({
    chatTurns: [],
  })) as unknown as typeof chatStore.queryChatTurnsByKeywords;
  loreStore.queryLoresByKeywords = asStub(async () => ({
    loreInfos: [],
  })) as unknown as typeof loreStore.queryLoresByKeywords;
  historyStore.queryHistoriesByKeywords = asStub(async () => ({
    historyInfos: [],
  })) as unknown as typeof historyStore.queryHistoriesByKeywords;
  recapStore.queryRecapsByKeywords = asStub(async () => []) as unknown as typeof recapStore.queryRecapsByKeywords;
  return () => {
    ragQueryService.transformQuery = originals.transform;
    chatStore.queryChatTurns = originals.chatSemantic;
    loreStore.queryLores = originals.loreSemantic;
    historyStore.queryHistories = originals.historySemantic;
    recapStore.queryRecaps = originals.recapSemantic;
    recapStore.getLatestRecap = originals.recapLatest;
    documentStore.queryApproved = originals.docs;
    chatStore.queryChatTurnsByKeywords = originals.chatKeywords;
    loreStore.queryLoresByKeywords = originals.loreKeywords;
    historyStore.queryHistoriesByKeywords = originals.historyKeywords;
    recapStore.queryRecapsByKeywords = originals.recapKeywords;
  };
};

const recallForFailureTest = () =>
  memoryEngine.recallRelevantMemories(
    'demo_char_1',
    'alpha question',
    'user-1',
    [],
    { characterId: 'demo_char' } as never,
    { sessionId: 'demo_char_1', userId: 'user-1' } as never,
    'eng',
    'gpt-5.6-terra',
  );

test('a keyword prefetch failure still fails recall', async () => {
  const restore = stubRecallDependencies();
  chatStore.queryChatTurnsByKeywords = (async () => {
    throw new Error('keyword store down');
  }) as unknown as typeof chatStore.queryChatTurnsByKeywords;
  try {
    await assert.rejects(() => recallForFailureTest());
  } finally {
    restore();
  }
});

test('a semantic search failure still fails recall', async () => {
  const restore = stubRecallDependencies();
  chatStore.queryChatTurns = (async () => {
    throw new Error('semantic store down');
  }) as unknown as typeof chatStore.queryChatTurns;
  try {
    await assert.rejects(() => recallForFailureTest());
  } finally {
    restore();
  }
});
