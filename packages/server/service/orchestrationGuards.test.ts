import assert from 'node:assert/strict';
import test from 'node:test';
import { METADATA_TYPES } from '@rita-berenice/shared/config';
import { MemoryResponse } from '@rita-berenice/shared/api';
import {
  AiModelInfo,
  ApiError,
  CharacterInfo,
  ChatTurn,
  ProfileInfo,
  TempChatTurn,
} from '@rita-berenice/shared/domain';
import { parseEntriesToConversation } from '../util/chatParseUtils.js';
import { chatTurnToDocument } from '../util/documentUtils.js';
import { loadRecentChatTurnsForPrompt, orderRecentChatTurnsForPrompt } from '../store/chatStore.js';
import { getDatabase } from '../db/postgresClient.js';
import {
  assertRerollCandidateCurrent,
  continueTempResponse,
  createGenerationFingerprint,
  findGenerationResponse,
  preserveGenerationRetryIdentity,
  persistVisibleTurn,
  getContinueGrounding,
  mergeResponseContinuation,
  recallMemoriesPreservingRecentTurns,
  reconcileTempTurnRequest,
} from './orchestrationService.js';

const SESSION_ID = 'sample_demo_session';

const buildTempTurn = (requestPrompts: string[]): TempChatTurn =>
  ({
    userId: 'user-1',
    tempTurnId: `${SESSION_ID}_6_temp`,
    sessionId: SESSION_ID,
    sequence: 6,
    type: METADATA_TYPES.TEMP,
    createdAt: '2026-08-24T00:00:00.000Z',
    updatedAt: '2026-08-24T00:00:00.000Z',
    setCount: requestPrompts.length,
    fixedSetNo: -1,
    chatTurnSets: requestPrompts.map((prompt, setNo) => ({
      setNo,
      request: { entries: [{ type: 'dialogue', prompt }] },
      response: { entries: [{ type: 'dialogue', prompt: 'answer' }] },
    })),
  }) as unknown as TempChatTurn;

/** The caller compares against the serialized conversation, so the test builds it the same way. */
const asConversation = (prompt: string): string => parseEntriesToConversation([{ type: 'dialogue', prompt }]);

const FIRST_QUESTION = '그 지도는 무엇을 대가로 요구하죠?';
const SECOND_QUESTION = '그 지도가 왜 동쪽 탑에 있었죠? 누가 거기 뒀나요?';

const makeLogger = () => {
  const messages: string[] = [];
  return {
    messages,
    debug: () => {},
    info: () => {},
    warn: (message: string) => messages.push(message),
    error: () => {},
    checkpoint: () => {},
    complete: () => {},
  };
};

test('a first response on an empty temp turn is allowed for either intent', () => {
  assert.doesNotThrow(() => reconcileTempTurnRequest(buildTempTurn([]), 'anything', 'new'));
  assert.doesNotThrow(() => reconcileTempTurnRequest(buildTempTurn([]), 'anything', 'reroll'));
});

test('a reroll reusing the same request is allowed', () => {
  const tempTurn = buildTempTurn([FIRST_QUESTION]);
  assert.doesNotThrow(() => reconcileTempTurnRequest(tempTurn, asConversation(FIRST_QUESTION), 'reroll'));
});

test('reroll selects a matching request from a mixed Continue and edited-text candidate set', () => {
  const tempTurn = buildTempTurn([FIRST_QUESTION]);
  tempTurn.chatTurnSets.push({
    setNo: 1,
    request: { role: 'system', actionKind: 'continue', entries: [] } as any,
    response: { entries: [{ type: 'dialogue', prompt: 'continued candidate' }] } as any,
  });
  assert.doesNotThrow(() => reconcileTempTurnRequest(tempTurn, '', 'reroll', undefined, 'continue'));
  assert.doesNotThrow(() => reconcileTempTurnRequest(tempTurn, asConversation(FIRST_QUESTION), 'reroll'));
  assert.throws(
    () => reconcileTempTurnRequest(tempTurn, asConversation(SECOND_QUESTION), 'reroll'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 409);
      return true;
    },
  );
});

test('reroll source, version, and candidate existence are fenced before generation', () => {
  const tempTurn = buildTempTurn([FIRST_QUESTION]);
  assert.equal(
    assertRerollCandidateCurrent(tempTurn, {
      intent: 'reroll',
      sourceSetNo: 0,
      expectedUpdatedAt: tempTurn.updatedAt,
    }),
    tempTurn.chatTurnSets[0],
  );
  for (const options of [
    { intent: 'reroll' as const, sourceSetNo: 0, expectedUpdatedAt: '2026-08-25T00:00:00.000Z' },
    { intent: 'reroll' as const, sourceSetNo: 5, expectedUpdatedAt: tempTurn.updatedAt },
    { intent: 'reroll' as const, sourceSetNo: 0 },
  ]) {
    assert.throws(
      () => assertRerollCandidateCurrent(tempTurn, options),
      (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 409);
        return true;
      },
    );
  }
  assert.throws(
    () =>
      assertRerollCandidateCurrent(buildTempTurn([]), {
        intent: 'reroll',
        sourceSetNo: 0,
        expectedUpdatedAt: '2026-08-24T00:00:00.000Z',
      }),
    (error: unknown) => error instanceof ApiError && error.status === 409,
  );
});

test('a repeated stream correlation ID reuses the already generated candidate', () => {
  const tempTurn = buildTempTurn([FIRST_QUESTION]);
  tempTurn.chatTurnSets[0]!.response.generationId = 'stream-retry-1';
  assert.equal(findGenerationResponse(tempTurn, 'stream-retry-1'), tempTurn.chatTurnSets[0]);
  assert.equal(findGenerationResponse(tempTurn, 'stream-retry-2'), undefined);
});

test('a deliberate candidate edit invalidates its old streamed retry identity', () => {
  const stored = buildTempTurn([FIRST_QUESTION]).chatTurnSets[0]!;
  stored.response.generationId = 'stream-retry-1';
  stored.response.generationFingerprint = 'opaque-fingerprint';
  const unchanged = preserveGenerationRetryIdentity(stored, structuredClone(stored));
  assert.equal(unchanged.generationId, 'stream-retry-1');
  const edited = structuredClone(stored);
  edited.request.entries[0]!.prompt = 'Edited request';
  const saved = preserveGenerationRetryIdentity(stored, edited);
  assert.equal(saved.generationId, undefined);
  assert.equal(saved.generationFingerprint, undefined);
});

test('stream retry identity covers operation, request kind, memo, source candidate and model', () => {
  const base = {
    model: { platform: 'openrouter', provider: 'openrouter', model: 'model-a', temperature: 0.7, maxTokens: 4096 },
    intent: 'reroll' as const,
    sourceSetNo: 3,
    editReroll: true,
    requestEntries: [{ type: 'dialogue' as const, prompt: FIRST_QUESTION }],
    memo: 'Keep the pacing brisk.',
  };
  const fingerprint = createGenerationFingerprint(base);
  assert.equal(createGenerationFingerprint({ ...base, memo: '  Keep the pacing brisk.  ' }), fingerprint);
  assert.notEqual(createGenerationFingerprint({ ...base, model: { ...base.model, model: 'model-b' } }), fingerprint);
  assert.notEqual(createGenerationFingerprint({ ...base, model: { ...base.model, provider: 'direct' } }), fingerprint);
  assert.notEqual(createGenerationFingerprint({ ...base, sourceSetNo: 2 }), fingerprint);
  assert.notEqual(createGenerationFingerprint({ ...base, intent: 'new' }), fingerprint);
  assert.notEqual(createGenerationFingerprint({ ...base, editReroll: false }), fingerprint);
  assert.notEqual(
    createGenerationFingerprint({ ...base, requestEntries: [{ type: 'action', prompt: FIRST_QUESTION }] }),
    fingerprint,
  );
  assert.notEqual(createGenerationFingerprint({ ...base, actionKind: 'continue' }), fingerprint);
  assert.notEqual(createGenerationFingerprint({ ...base, memo: 'Change the tone.' }), fingerprint);
  assert.notEqual(
    createGenerationFingerprint({ ...base, trackerPreset: { id: 'preset-a', version: '1' } }),
    fingerprint,
  );
  assert.notEqual(
    createGenerationFingerprint({ ...base, trackerPreset: { id: 'preset-a', version: '1' } }),
    createGenerationFingerprint({ ...base, trackerPreset: { id: 'preset-b', version: '1' } }),
  );
});

test('surrounding whitespace does not make a reroll look like a new message', () => {
  const tempTurn = buildTempTurn([FIRST_QUESTION]);
  assert.doesNotThrow(() => reconcileTempTurnRequest(tempTurn, `  ${asConversation(FIRST_QUESTION)}\n`, 'reroll'));
});

test('a reroll carrying a different request is refused before any generation is paid for', () => {
  // The shape of the public demo incident: two unrelated questions as candidate sets of one turn,
  // where finalizing keeps whichever set is picked and silently drops the other.
  const tempTurn = buildTempTurn([FIRST_QUESTION]);

  assert.throws(
    () => reconcileTempTurnRequest(tempTurn, asConversation(SECOND_QUESTION), 'reroll'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 409);
      return true;
    },
  );
});

test('a matching new request reuses the saved turn after a lost stream completion', () => {
  const tempTurn = buildTempTurn([FIRST_QUESTION, FIRST_QUESTION]);

  assert.equal(reconcileTempTurnRequest(tempTurn, asConversation(FIRST_QUESTION), 'new', makeLogger()), 'reuse');
  assert.equal(tempTurn.chatTurnSets.length, 2);
  assert.equal(tempTurn.setCount, 2);
});

test('an inputless continue retries the same saved candidate without becoming a dialogue', () => {
  const tempTurn = buildTempTurn([]);
  tempTurn.chatTurnSets.push({
    setNo: 0,
    request: { role: 'system', actionKind: 'continue', entries: [] } as any,
    response: { entries: [{ type: 'dialogue', prompt: '문이 열렸다.' }] } as any,
  });
  assert.equal(reconcileTempTurnRequest(tempTurn, '', 'new', undefined, 'continue'), 'reuse');
});

test('continue grounding uses the latest character response and configured first message as fallback', () => {
  const previousTurns = [
    { response: { entries: [{ type: 'dialogue', prompt: 'older scene' }] } },
    { response: { entries: [{ type: 'action', prompt: 'latest finalized scene' }] } },
  ] as unknown as ChatTurn[];
  assert.deepEqual(getContinueGrounding(previousTurns, 'first message'), {
    sceneQuery: 'latest finalized scene',
    languageSample: 'latest finalized scene',
  });
  assert.deepEqual(getContinueGrounding([], '첫 장면'), { sceneQuery: '첫 장면', languageSample: '첫 장면' });
  assert.deepEqual(getContinueGrounding([], ''), { sceneQuery: '', languageSample: '안녕하세요.' });
});

test('continue chat embedding text contains the generated scene without fabricated user text', () => {
  const turn = {
    request: { role: 'system', actionKind: 'continue', showName: 'Server action', entries: [] },
    response: { showName: 'Sample Character', entries: [{ type: 'action', prompt: '그녀가 문을 열었다.' }] },
  } as unknown as ChatTurn;
  const document = chatTurnToDocument(turn);
  assert.equal(document, 'Character (Sample Character): "그녀가 문을 열었다."');
  assert.doesNotMatch(document, /User|Server action/);
});

test('a new message on an occupied turn resets the turn instead of appending a second request', () => {
  // Appending created the one state this model cannot express: the demo registered the same
  // question twice because the streamed response landed as setNo 3 of a stale turn while
  // finalization fixed the stale set as the turn. A 'new' message arriving on an occupied
  // slot is the next conversation turn; it becomes the turn's only request.
  const tempTurn = buildTempTurn([FIRST_QUESTION, FIRST_QUESTION, FIRST_QUESTION]);
  const logger = makeLogger();

  assert.doesNotThrow(() => reconcileTempTurnRequest(tempTurn, asConversation(SECOND_QUESTION), 'new', logger));
  assert.equal(tempTurn.chatTurnSets.length, 0);
  assert.equal(tempTurn.setCount, 0);
  assert.equal(tempTurn.fixedSetNo, -1);
  assert.deepEqual(logger.messages, ['tempTurn.requestMismatch']);
});

test('manual continuation removes an exact repeated boundary without dropping new text', () => {
  assert.equal(mergeResponseContinuation('The door opened', 'opened into darkness.'), 'The door opened into darkness.');
  assert.equal(
    mergeResponseContinuation('The door opened.', 'Beyond it was dark.'),
    'The door opened.\nBeyond it was dark.',
  );
});

test('manual continuation refuses a completed temporary response before invoking any service', async () => {
  const tempTurn = buildTempTurn([FIRST_QUESTION]);
  tempTurn.chatTurnSets[0].response.generationStatus = 'complete';

  await assert.rejects(
    continueTempResponse(tempTurn, 0, {} as CharacterInfo, {} as ProfileInfo, {} as AiModelInfo, []),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 409);
      return true;
    },
  );
});

test('recent finalized turns are restored to chronological prompt order after the descending DB window', () => {
  const turns = [3, 2, 1].map((sequence) => ({ sequence }) as ChatTurn);
  assert.deepEqual(
    orderRecentChatTurnsForPrompt(turns).map((turn) => turn.sequence),
    [1, 2, 3],
  );
});

test('recent prompt history asks PostgreSQL for only three descending rows', async () => {
  const rows = [4, 3, 2, 1].map((sequence) => ({ data: { sequence } as ChatTurn }));
  let requestedLimit: number | undefined;
  const database = {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async (limit: number) => {
              requestedLimit = limit;
              return rows.slice(0, limit);
            },
          }),
        }),
      }),
    }),
  } as unknown as ReturnType<typeof getDatabase>;

  const turns = await loadRecentChatTurnsForPrompt('session-a', database);

  assert.equal(requestedLimit, 3);
  assert.deepEqual(
    turns.map((turn) => turn.sequence),
    [2, 3, 4],
  );
});

test('RAG failure preserves the recent finalized turns used by stateless generation', async () => {
  const recentTurns = [1, 2, 3].map((sequence) => ({ sequence }) as ChatTurn);
  const fallback: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: recentTurns,
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };
  let failure: unknown;

  const recalled = await recallMemoriesPreservingRecentTurns(
    fallback,
    async () => {
      throw new Error('vector store unavailable');
    },
    (error) => {
      failure = error;
    },
  );

  assert.equal(recalled, fallback);
  assert.deepEqual(recalled.shortTermHistory, recentTurns);
  assert.match(String(failure), /vector store unavailable/);
});

test('an empty first-turn history is a normal RAG input and still invokes recall', async () => {
  const fallback: MemoryResponse = {
    langCode: 'kor',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };
  let recallCount = 0;

  const recalled = await recallMemoriesPreservingRecentTurns(fallback, async () => {
    recallCount += 1;
    return {
      ...fallback,
      relevantLore: [{ loreId: 'first-turn-lore' } as MemoryResponse['relevantLore'][number]],
    };
  });

  assert.equal(recallCount, 1);
  assert.equal(recalled.shortTermHistory.length, 0);
  assert.equal(recalled.relevantLore[0]?.loreId, 'first-turn-lore');
});

test('visibility denial prevents finalization persistence', async () => {
  let writes = 0;
  const turn = {} as ChatTurn;
  await assert.rejects(
    persistVisibleTurn(
      turn,
      turn,
      async () => {
        throw new ApiError(403, 'Denied');
      },
      async () => {
        writes++;
      },
    ),
    ApiError,
  );
  assert.equal(writes, 0);
});
