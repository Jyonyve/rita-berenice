import assert from 'node:assert/strict';
import test from 'node:test';
import { rerankChatTurnsWithJev } from './jevRerankIntegration.js';
import { expandWithFollowingItems } from '../util/ragContinuityUtils.js';

const turn = (id: string, summary: string, enriched = true) =>
  ({
    chatTurnId: id,
    sequence: Number(id.replace('t', '')),
    summary,
    memoryChunk: summary,
    keywordList: enriched ? ['event'] : [],
    topicList: [],
    entityList: [],
    actionList: [],
    relationshipShiftList: [],
    request: { entries: [] },
    response: { entries: [] },
  }) as never;

const responseFor = (count: number) => ({
  ok: true,
  status: 200,
  json: async () => ({
    model: 'jev-1.13.0',
    usage: { input_tokens: 10, output_tokens: 0 },
    answers: Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `candidate_${index}_same_specific_event`,
        { type: 'noul', noul: index === 0 ? 0.1 : 0.9 },
      ]).concat(
        Array.from({ length: count }, (_, index) => [
          `candidate_${index}_contains_answer_evidence`,
          { type: 'noul', noul: 0.8 },
        ]),
        Array.from({ length: count }, (_, index) => [
          `candidate_${index}_misleading_near_match`,
          { type: 'noul', noul: 0.1 },
        ]),
      ),
    ),
  }),
});

test('continuations remain attached to their own reranked anchor', () => {
  const anchors = [turn('a1', 'one'), turn('a2', 'two')].map((item, index) => ({
    ...(item as any),
    sequence: index * 2,
  }));
  const continuations = [turn('a1-next', 'one continuation'), turn('a2-next', 'two continuation')].map(
    (item, index) => ({
      ...(item as any),
      sequence: index * 2 + 1,
    }),
  );
  const expanded = expandWithFollowingItems([anchors[1], anchors[0]], continuations, {
    getId: (item) => item.chatTurnId,
    getSequence: (item) => item.sequence,
    maxContinuations: 4,
  });
  assert.deepEqual(
    expanded.items.map((item) => item.chatTurnId),
    ['a2', 'a2-next', 'a1', 'a1-next'],
  );
});

test('applies a single batch result and preserves baseline on API failure', async () => {
  const previous = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = 'test-key';
  try {
    let calls = 0;
    const ranked = await rerankChatTurnsWithJev('query', [turn('t1', 'one'), turn('t2', 'two')], (async () => {
      calls++;
      return responseFor(2);
    }) as never);
    assert.equal(calls, 1);
    assert.deepEqual(
      ranked.map((item) => item.chatTurnId),
      ['t2', 't1'],
    );

    const fallback = await rerankChatTurnsWithJev('query', [turn('t1', 'one'), turn('t2', 'two')], (async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    })) as never);
    assert.deepEqual(
      fallback.map((item) => item.chatTurnId),
      ['t1', 't2'],
    );

    delete process.env.TYPESAFE_API_KEY;
    const noKey = await rerankChatTurnsWithJev('query', [turn('t1', 'one'), turn('t2', 'two')], (async () => {
      throw new Error('must not call');
    }) as never);
    assert.deepEqual(
      noKey.map((item) => item.chatTurnId),
      ['t1', 't2'],
    );
  } finally {
    if (previous === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = previous;
  }
});

test('keeps baseline when English enrichment is missing or response is partial', async () => {
  const previous = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = 'test-key';
  try {
    let calls = 0;
    const missing = await rerankChatTurnsWithJev(
      'english query',
      [turn('t1', '', false), turn('t2', '', false)],
      (async () => {
        calls++;
        throw new Error('must not call when all metadata is empty');
      }) as never,
    );
    assert.deepEqual(
      missing.map((item) => item.chatTurnId),
      ['t1', 't2'],
    );
    assert.equal(calls, 0);

    const partial = await rerankChatTurnsWithJev(
      'english query',
      [turn('t1', 'one'), turn('t2', 'two')],
      (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ model: 'jev-1.13.0', answers: {} }),
      })) as never,
    );
    assert.deepEqual(
      partial.map((item) => item.chatTurnId),
      ['t1', 't2'],
    );
  } finally {
    if (previous === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = previous;
  }
});

test('bypasses Jev when only the untranslated Korean query is available', async () => {
  const previous = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = 'test-key';
  try {
    const result = await rerankChatTurnsWithJev(
      '샘플캐릭터의 사건',
      [turn('t1', 'one'), turn('t2', 'two')],
      (async () => {
        throw new Error('must not call with Korean-only query');
      }) as never,
    );
    assert.deepEqual(
      result.map((item) => item.chatTurnId),
      ['t1', 't2'],
    );
  } finally {
    if (previous === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = previous;
  }
});
