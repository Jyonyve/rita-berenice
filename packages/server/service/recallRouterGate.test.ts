import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChatTurn } from '@rita-berenice/shared/domain';

import { resolveChatRecallRoute, selectPresentTermEntries, type RecallRouterGateDeps } from './recallRouterGate.js';
import { JEV_RECALL_ROUTER_QUESTION_ID } from './jevRecallRouterQuestions.js';
import type { JevHttpFetch } from './jevRerankService.js';
import type { TtftTimer } from '../util/ttftTimingUtils.js';

const noulBody = (noul: number) => ({
  model: 'jev-1.13.0',
  answers: { [JEV_RECALL_ROUTER_QUESTION_ID]: { type: 'noul', noul } },
  usage: { input_tokens: 100, output_tokens: 5 },
});
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

const turn = (sequence: number, request: string, response: string): ChatTurn =>
  ({
    chatTurnId: `t${sequence}`,
    sequence,
    request: { entries: [{ type: 'dialogue', prompt: request }] },
    response: { entries: [{ type: 'dialogue', prompt: response }] },
  }) as unknown as ChatTurn;

const makeDeps = (overrides: Partial<RecallRouterGateDeps> = {}): RecallRouterGateDeps => ({
  isEnabled: () => true,
  getApiKey: () => 'test-key',
  fetch: (async () => ok(noulBody(0.2))) as unknown as JevHttpFetch,
  lookupTerms: async () => new Map(),
  ...overrides,
});

const input = (overrides: Record<string, unknown> = {}) => ({
  sessionId: 'demo_char_1',
  userConversation: '안녕, 지금 뭐 해?',
  recentChatTurns: [turn(1, 'a', 'b')],
  userName: '가상인물',
  characterName: '샘플캐릭터',
  ...overrides,
});

test('disabled and no-key cases route hybrid without calling the provider', async () => {
  let calls = 0;
  const fetch = (async () => {
    calls += 1;
    return ok(noulBody(0));
  }) as unknown as JevHttpFetch;

  const disabled = await resolveChatRecallRoute(input(), makeDeps({ isEnabled: () => false, fetch }));
  assert.equal(disabled.outcome, 'hybrid');
  assert.equal(disabled.reason, 'disabled');
  assert.equal(calls, 0);

  const noKey = await resolveChatRecallRoute(input(), makeDeps({ getApiKey: () => undefined, fetch }));
  assert.equal(noKey.outcome, 'hybrid');
  assert.equal(noKey.reason, 'no_key');
  assert.equal(calls, 0);
});

test('term lookup failure routes hybrid instead of failing the turn', async () => {
  const result = await resolveChatRecallRoute(
    input(),
    makeDeps({
      lookupTerms: async () => {
        throw new Error('term store down');
      },
    }),
  );
  assert.equal(result.outcome, 'hybrid');
  assert.equal(result.reason, 'term_lookup_failed');
});

test('probability at or below the ceiling routes fast; above routes hybrid', async () => {
  const low = await resolveChatRecallRoute(
    input(),
    makeDeps({ fetch: (async () => ok(noulBody(0.5))) as unknown as JevHttpFetch }),
  );
  assert.equal(low.outcome, 'fast');
  assert.equal(low.reason, 'probability_below_ceiling');
  assert.equal(low.probability, 0.5);

  const high = await resolveChatRecallRoute(
    input(),
    makeDeps({ fetch: (async () => ok(noulBody(0.5001))) as unknown as JevHttpFetch }),
  );
  assert.equal(high.outcome, 'hybrid');
  assert.equal(high.reason, 'probability_at_or_above_ceiling');
});

test('state assembly uses the last three turns, trusted names, and present term definitions', async () => {
  let body: { state: Record<string, unknown> } | undefined;
  const fetch = (async (_url: string, init: { body: string }) => {
    body = JSON.parse(init.body);
    return ok(noulBody(0.1));
  }) as unknown as JevHttpFetch;

  const result = await resolveChatRecallRoute(
    input({
      userConversation: '샘플 마법가 뭐였지?',
      recentChatTurns: [turn(1, 'q1', 'r1'), turn(2, 'q2', 'r2'), turn(3, 'q3', 'r3'), turn(4, 'q4', 'r4')],
    }),
    makeDeps({
      fetch,
      lookupTerms: async () =>
        new Map([
          ['샘플 마법', 'Sample Lore'],
          ['없는용어', 'absent'],
        ]),
    }),
  );

  assert.equal(result.outcome, 'fast');
  const state = body!.state;
  const recentTurns = state.recentTurns as string[];
  assert.equal(recentTurns.length, 3);
  assert.ok(recentTurns[0].includes('q2') && recentTurns[2].includes('q4'));
  assert.equal(recentTurns.join('').includes('q1'), false, 'older turns are dropped');
  assert.deepEqual(state.participantNames, ['가상인물', '샘플캐릭터']);
  assert.deepEqual(state.termEntries, [{ term: '샘플 마법', definition: 'Sample Lore' }]);
  assert.equal(state.currentTurn, '샘플 마법가 뭐였지?');
});

test('present term selection ignores absent terms and bounds the list', () => {
  const terms = new Map([
    ['샘플 마법', 'Sample Lore'],
    ['프리패스', 'free pass'],
    ['없는용어', 'absent'],
  ]);
  assert.deepEqual(selectPresentTermEntries(terms, '샘플 마법와 프리패스'), [
    { term: '샘플 마법', definition: 'Sample Lore' },
    { term: '프리패스', definition: 'free pass' },
  ]);
});

test('no lexical override: a locally resolvable word or term is decided only by probability', async () => {
  const recallWord = input({ userConversation: '아까 그거 다시 말해 줘.' });
  const term = input({
    userConversation: '샘플 마법 때문이야.',
    recentChatTurns: [turn(1, '샘플 마법 설명', '알겠어')],
  });
  const depsWithTerm = { lookupTerms: async () => new Map([['샘플 마법', 'Sample Lore']]) };

  const high = await resolveChatRecallRoute(
    recallWord,
    makeDeps({ ...depsWithTerm, fetch: (async () => ok(noulBody(0.9))) as unknown as JevHttpFetch }),
  );
  assert.equal(high.outcome, 'hybrid');
  assert.equal(high.reason, 'probability_at_or_above_ceiling');

  const low = await resolveChatRecallRoute(
    term,
    makeDeps({ ...depsWithTerm, fetch: (async () => ok(noulBody(0.01))) as unknown as JevHttpFetch }),
  );
  assert.equal(low.outcome, 'fast');
});

test('operational fallbacks keep hybrid and never throw', async () => {
  const apiError = await resolveChatRecallRoute(
    input(),
    makeDeps({ fetch: (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as JevHttpFetch }),
  );
  assert.equal(apiError.outcome, 'hybrid');
  assert.equal(apiError.fallbackReason, 'api_error');

  const malformed = await resolveChatRecallRoute(
    input(),
    makeDeps({ fetch: (async () => ok({ model: 'jev-1.13.0', answers: {} })) as unknown as JevHttpFetch }),
  );
  assert.equal(malformed.fallbackReason, 'malformed_response');

  const network = await resolveChatRecallRoute(
    input(),
    makeDeps({
      fetch: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as JevHttpFetch,
    }),
  );
  assert.equal(network.fallbackReason, 'network_error');

  const timeout = await resolveChatRecallRoute(
    input(),
    makeDeps({
      fetch: (async () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }) as unknown as JevHttpFetch,
    }),
  );
  assert.equal(timeout.fallbackReason, 'timeout');
  assert.equal(timeout.outcome, 'hybrid');
});

test('timing diagnostics mark start/complete with mode without private text', async () => {
  const marks: Array<{ phase: string; counts?: Record<string, number | boolean> }> = [];
  const timing = { mark: (phase: string, counts?: Record<string, number | boolean>) => marks.push({ phase, counts }) };

  await resolveChatRecallRoute(
    input({ timing: timing as unknown as TtftTimer }),
    makeDeps({ fetch: (async () => ok(noulBody(0.1))) as unknown as JevHttpFetch }),
  );

  assert.deepEqual(
    marks.map((mark) => mark.phase),
    ['recallRouter.start', 'recallRouter.complete'],
  );
  assert.equal(marks[1].counts?.fast, true);
  assert.equal(marks[1].counts?.probability, 0.1);
});
