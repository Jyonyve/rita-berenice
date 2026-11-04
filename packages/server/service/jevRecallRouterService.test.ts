import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createJevRecallRouterService,
  decideJevRecallRoute,
  type JevRecallRouterDecision,
} from './jevRecallRouterService.js';
import {
  buildJevRecallRouterState,
  JEV_RECALL_ROUTER_QUESTION,
  JEV_RECALL_ROUTER_QUESTION_ID,
} from './jevRecallRouterQuestions.js';
import type { JevHttpFetch } from './jevRerankService.js';

const okResponse = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const errorResponse = (status: number) => ({ ok: false, status, json: async () => ({}) });
const noulBody = (noul: number) => ({
  model: 'jev-1.13.0',
  answers: { [JEV_RECALL_ROUTER_QUESTION_ID]: { type: 'noul', noul } },
  usage: { input_tokens: 120, output_tokens: 8 },
});

const baseInput = {
  currentTurn: '지금 이 장면을 이어서 해 줘.',
  recentTurns: ['샘플캐릭터가 앉아 있다.', '가상인물가 다가온다.'],
  participantNames: ['가상인물', '샘플캐릭터'],
  termEntries: [] as Array<{ term: string; definition?: string }>,
};

const route = (
  fetch: JevHttpFetch,
  input: typeof baseInput = baseInput,
  ceiling = 0.1,
  apiKey = 'test-key',
): Promise<JevRecallRouterDecision> => createJevRecallRouterService({ apiKey }, fetch).routeRecall(input, ceiling);

test('threshold boundaries', () => {
  assert.deepEqual(decideJevRecallRoute(0, 0.1), { mode: 'fast', reason: 'probability_below_ceiling' });
  assert.deepEqual(decideJevRecallRoute(0.1, 0.1), { mode: 'fast', reason: 'probability_below_ceiling' });
  assert.deepEqual(decideJevRecallRoute(0.1001, 0.1), {
    mode: 'hybrid',
    reason: 'probability_at_or_above_ceiling',
  });
  assert.deepEqual(decideJevRecallRoute(0.5, 0.1), { mode: 'hybrid', reason: 'probability_at_or_above_ceiling' });
  assert.deepEqual(decideJevRecallRoute(1, 0.5), { mode: 'hybrid', reason: 'probability_at_or_above_ceiling' });
});

test('state builder trims, bounds, and dedupes', () => {
  const longTurn = '가'.repeat(700);
  const state = buildJevRecallRouterState({
    currentTurn: longTurn,
    recentTurns: ['a', ' ', 'b', 'c', 'd'],
    participantNames: ['가상인물', '가상인물', '', '샘플캐릭터', 'x', 'y', 'z', 'w', 'v'],
    termEntries: [
      { term: '샘플 마법', definition: 'Sample Lore' },
      { term: '샘플 마법', definition: 'duplicate' },
      { term: '프리패스' },
      ...Array.from({ length: 12 }, (_, index) => ({ term: `term${index}` })),
    ],
  });

  assert.equal(state.currentTurn.length, 600);
  assert.deepEqual(state.recentTurns, ['b', 'c', 'd']);
  assert.equal(state.participantNames.length, 6);
  assert.equal(state.termEntries.length, 10);
  assert.deepEqual(state.termEntries[0], { term: '샘플 마법', definition: 'Sample Lore' });
});

test('one request carries the single Noul and the bounded state', async () => {
  let calls = 0;
  let body: { state: Record<string, unknown>; questions: Record<string, unknown>; model: string } | undefined;
  const fetch: JevHttpFetch = async (_url, init) => {
    calls += 1;
    body = JSON.parse(init.body);
    return okResponse(noulBody(0.02));
  };
  const decision = await route(fetch, {
    ...baseInput,
    recentTurns: ['a', 'b', 'c', 'd'],
    termEntries: [{ term: '프리패스', definition: 'free pass privilege' }],
  });

  assert.equal(calls, 1);
  assert.deepEqual(Object.keys(body!.questions), [JEV_RECALL_ROUTER_QUESTION_ID]);
  assert.deepEqual(Object.keys(body!.state).sort(), ['currentTurn', 'participantNames', 'recentTurns', 'termEntries']);
  assert.equal((body!.state.recentTurns as string[]).length, 3);
  assert.equal(body!.model, 'jev-1.13.0');
  assert.equal(decision.mode, 'fast');
  assert.equal(decision.probability, 0.02);
  assert.equal(decision.source, 'jev');
});

test('question criteria contrast locally resolvable and retrieval cases', () => {
  const question = JEV_RECALL_ROUTER_QUESTION[JEV_RECALL_ROUTER_QUESTION_ID];
  assert.match(question.criteria.true, /Retrieval is needed/);
  assert.match(question.criteria.false, /No retrieval is needed/);
  assert.match(question.criteria.false, /아까/);
  assert.match(question.criteria.false, /already present in `recentTurns`/);
  assert.match(question.criteria.true, /relationship synthesis/);
  assert.match(question.criteria.true, /absent from `recentTurns`/);
});

// LLM-facing prompt snapshot. Any wording change here is a RAG behavior change and must be a
// deliberate, reviewed diff rather than an incidental rename.
test('single Noul prompt snapshot is pinned', () => {
  assert.deepEqual(JEV_RECALL_ROUTER_QUESTION, {
    needs_outside_context: {
      type: 'noul',
      instructions:
        'Does answering `currentTurn` naturally and accurately require information that is NOT present in `recentTurns` (earlier events, facts, or shared history), rather than something resolvable from the recent turns and the current scene?',
      criteria: {
        true: 'Retrieval is needed: earlier facts absent from `recentTurns`; implicit long-term recall with no recall word; relationship synthesis over the whole history; an unresolved reference whose referent is not in `recentTurns`; or an exact fact (name, number, or term definition) that is absent from `recentTurns`.',
        false:
          'No retrieval is needed: 아까/그때 whose referent is already in `recentTurns`; names, numbers, or term facts already present in `recentTurns`; generic mood or small talk; or a roleplay/action continuation of the immediate scene. These can be answered from the recent turns alone.',
      },
    },
  });
});

// The LLM-facing state contract is `termEntries`, not `glossaryEntries`. The state is built fresh per
// request, so there is no persisted or cross-version consumer to keep a legacy alias for.
test('state contract is the term-oriented surface only', () => {
  const state = buildJevRecallRouterState({
    currentTurn: '프리패스 뭐였지?',
    recentTurns: ['가상인물가 프리패스 특권을 설명한다.'],
    participantNames: ['가상인물', '샘플캐릭터'],
    termEntries: [{ term: '프리패스', definition: 'free pass privilege' }],
  });
  assert.deepEqual(Object.keys(state), ['currentTurn', 'recentTurns', 'participantNames', 'termEntries']);
  assert.equal('glossaryEntries' in state, false, 'the superseded glossaryEntries key must not be sent');
  assert.deepEqual(state.termEntries, [{ term: '프리패스', definition: 'free pass privilege' }]);
});

test('no lexical override: probability alone decides', async () => {
  const withRecallWord = { ...baseInput, currentTurn: '아까 그 과일, 더 있어?' };
  const withTerm = {
    ...baseInput,
    currentTurn: '샘플 마법 때문이라고 했잖아.',
    termEntries: [{ term: '샘플 마법', definition: 'Sample Lore' }],
  };
  const withNumber = { ...baseInput, currentTurn: '105동 1504호 맞지?' };

  // High probability routes hybrid even for locally resolvable words/terms/numbers.
  for (const input of [withRecallWord, withTerm, withNumber]) {
    const high = await route(async () => okResponse(noulBody(0.8)), input);
    assert.equal(high.mode, 'hybrid');
    assert.equal(high.reason, 'probability_at_or_above_ceiling');
  }

  // Low probability routes fast even when a term entry is present (no override to hybrid).
  const low = await route(async () => okResponse(noulBody(0.01)), withTerm);
  assert.equal(low.mode, 'fast');
  assert.equal(low.reason, 'probability_below_ceiling');
});

test('locally present exact/term facts can route fast at low probability', async () => {
  const exactPresent = {
    ...baseInput,
    currentTurn: '방금 네가 말한 주소, 다시 확인해 줘.',
    recentTurns: ['가상인물가 가상구역 105동 1504호를 말한다.'],
  };
  const termPresent = {
    ...baseInput,
    currentTurn: '프리패스가 뭐라고 했지?',
    recentTurns: ['가상인물가 프리패스 특권의 의미를 설명한다.'],
    termEntries: [{ term: '프리패스', definition: 'free pass privilege' }],
  };
  for (const input of [exactPresent, termPresent]) {
    const decision = await route(async () => okResponse(noulBody(0.03)), input);
    assert.equal(decision.mode, 'fast');
  }
});

test('operational fallbacks all route hybrid', async () => {
  const noKey = await route(async () => okResponse(noulBody(0)), baseInput, 0.1, '');
  assert.equal(noKey.mode, 'hybrid');
  assert.equal(noKey.fallbackReason, 'no_key');
  assert.equal(noKey.probability, null);

  const empty = await route(async () => okResponse(noulBody(0)), { ...baseInput, currentTurn: '   ' });
  assert.equal(empty.fallbackReason, 'empty_state');

  const invalid = await route(async () => okResponse(noulBody(0)), {
    currentTurn: '안녕',
    recentTurns: [],
    participantNames: [],
    termEntries: [],
  });
  assert.equal(invalid.fallbackReason, 'invalid_state');

  const apiError = await route(async () => errorResponse(500));
  assert.equal(apiError.fallbackReason, 'api_error');
  assert.equal(apiError.mode, 'hybrid');

  const malformed = await route(async () => okResponse({ model: 'jev-1.13.0', answers: {} }));
  assert.equal(malformed.fallbackReason, 'malformed_response');

  const outOfRange = await route(async () => okResponse(noulBody(1.5)));
  assert.equal(outOfRange.fallbackReason, 'malformed_response');

  const network = await route(async () => {
    throw new Error('ECONNREFUSED');
  });
  assert.equal(network.fallbackReason, 'network_error');

  const timeout = await route(async () => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  });
  assert.equal(timeout.fallbackReason, 'timeout');
  assert.equal(timeout.mode, 'hybrid');
});
