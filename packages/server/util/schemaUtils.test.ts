import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatTurnCdo } from '@rita-berenice/shared/domain';
import {
  createBasicChatTurn,
  isDeletionOnlyEdit,
  isResponseEditAllowed,
  isResponseEditChangeAllowed,
} from '@rita-berenice/shared/util';
import { REQUEST_CHARACTER_LIMIT } from '@rita-berenice/shared/config';
import {
  ChatTurnCdoSchema,
  SaveTempChatTurnBodySchema,
  ContinueTempResponseBodySchema,
  createTermExtractionSchema,
  createPersonaResponseSchema,
  ReceiveBotResponseBodySchema,
} from './schemaUtils.js';

const sessionId = 'legacy_session_1234';

test('term extraction schema accepts canonical Korean and English mappings', () => {
  const result = createTermExtractionSchema().parse({
    terms: [
      { koreanTerm: '샘플 마법', englishTerm: 'Sample Lore' },
      { koreanTerm: '화이트아웃', englishTerm: 'Sample Setting' },
    ],
  });

  assert.equal(result.terms.length, 2);
  assert.equal(result.terms[0]?.englishTerm, 'Sample Lore');
});

test('term extraction schema rejects empty term mappings', () => {
  assert.throws(() => createTermExtractionSchema().parse({ terms: [{ koreanTerm: '', englishTerm: 'Sample Lore' }] }));
});

const buildMessage = (messageType: 'request' | 'response') => ({
  role: messageType === 'request' ? ('user' as const) : ('assistant' as const),
  type: 'message',
  model: messageType === 'request' ? '' : 'gpt-5.6-luna',
  emotion: 'neutral',
  entries: [{ type: 'dialogue' as const, prompt: 'Hello' }],
  sequence: 9,
  showName: messageType === 'request' ? 'User' : 'Sample Character',
  createdAt: '',
  messageId: '',
  sessionId,
  updatedAt: '',
  messageType,
});

test('ChatTurnCdoSchema accepts lifecycle placeholders from temporary turns', () => {
  const result = ChatTurnCdoSchema.safeParse({
    userId: 'user-1',
    sessionId,
    sequence: 9,
    request: buildMessage('request'),
    response: buildMessage('response'),
  });

  assert.equal(result.success, true);
  if (!result.success) return;

  const turn = createBasicChatTurn(result.data as ChatTurnCdo);
  assert.equal(turn.request.messageId, `${sessionId}_9_request`);
  assert.equal(turn.response.messageId, `${sessionId}_9_response`);
  assert.notEqual(turn.request.createdAt, '');
  assert.notEqual(turn.request.updatedAt, '');
  assert.notEqual(turn.response.createdAt, '');
  assert.notEqual(turn.response.updatedAt, '');
});

test('ChatTurnCdoSchema still rejects mismatched nested message identity', () => {
  const result = ChatTurnCdoSchema.safeParse({
    userId: 'user-1',
    sessionId,
    sequence: 9,
    request: { ...buildMessage('request'), sequence: 8 },
    response: buildMessage('response'),
  });

  assert.equal(result.success, false);
});

test('ReceiveBotResponseBodySchema accepts generation requests without a content-mode override', () => {
  const result = ReceiveBotResponseBodySchema.safeParse({
    sessionId,
    sequence: 10,
    entries: [{ type: 'dialogue', prompt: 'Continue.' }],
    modelName: 'gpt-5.6-luna',
  });

  assert.equal(result.success, true);
});

test('ReceiveBotResponseBodySchema rejects a client-supplied legacy scene override', () => {
  const result = ReceiveBotResponseBodySchema.safeParse({
    sessionId,
    sequence: 10,
    entries: [{ type: 'dialogue', prompt: 'Continue.' }],
    modelName: 'gpt-5.6-luna',
    isScene: true,
  });

  assert.equal(result.success, false);
});

test('ReceiveBotResponseBodySchema rejects requests over the shared character limit', () => {
  const result = ReceiveBotResponseBodySchema.safeParse({
    sessionId,
    sequence: 10,
    entries: [{ type: 'dialogue', prompt: 'x'.repeat(REQUEST_CHARACTER_LIMIT + 1) }],
    modelName: 'gpt-5.6-luna',
  });

  assert.equal(result.success, false);
});

test('persona and finalization schemas accept generated responses longer than the edit limit', () => {
  const generatedResponse = 'x'.repeat(6000);
  const personaResult = createPersonaResponseSchema('Sample Character', 'User', 'eng').safeParse({
    groundingDecision: 'not_applicable',
    response: generatedResponse,
    emotion: 'neutral',
  });
  const finalizationResult = ChatTurnCdoSchema.safeParse({
    userId: 'user-1',
    sessionId,
    sequence: 9,
    request: buildMessage('request'),
    response: {
      ...buildMessage('response'),
      entries: [{ type: 'dialogue', prompt: generatedResponse }],
    },
  });

  assert.equal(personaResult.success, true);
  assert.equal(finalizationResult.success, true);
});

test('over-limit responses can be saved after deletion without shrinking to 5000 characters', () => {
  const original = '가'.repeat(6_700);
  const candidate = original.slice(0, -1);

  assert.equal(isResponseEditAllowed(original, candidate), true);
  assert.equal(isResponseEditChangeAllowed(original, candidate), true);
});

test('over-limit responses reject insertion and replacement until they reach the limit', () => {
  const original = '가'.repeat(6_700);

  assert.equal(isResponseEditChangeAllowed(original, `${original}나`), false);
  assert.equal(isResponseEditChangeAllowed(original, `나${original.slice(1)}`), false);
  assert.equal(isDeletionOnlyEdit(original, original.slice(100)), true);
});

test('responses at or below the edit limit allow ordinary edits up to the limit', () => {
  assert.equal(isResponseEditChangeAllowed('가'.repeat(5_000), '나'.repeat(5_000)), true);
  assert.equal(isResponseEditChangeAllowed('가'.repeat(5_000), '나'.repeat(5_001)), false);
  assert.equal(isResponseEditAllowed('가'.repeat(6_700), '완전히 고친 짧은 답변'), true);
});

test('manual continuation accepts only a concrete temporary response identity', () => {
  const identity = {
    sessionId,
    sequence: 9,
    setNo: 2,
    continuationId: '00000000-0000-4000-8000-000000000001',
    expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
  };
  assert.equal(ContinueTempResponseBodySchema.safeParse(identity).success, true);
  assert.equal(ContinueTempResponseBodySchema.safeParse({ ...identity, continuationId: 'invalid' }).success, false);
  assert.equal(ContinueTempResponseBodySchema.safeParse({ ...identity, setNo: -1 }).success, false);
  assert.equal(ContinueTempResponseBodySchema.safeParse({ ...identity, modelName: 'client-model' }).success, false);
});

test('action turns serialize an empty request only with the explicit continue marker', () => {
  const base = {
    sessionId,
    sequence: 9,
    messageId: 'message',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    emotion: 'neutral',
    type: 'message',
    model: '',
  };
  const actionRequest = {
    ...base,
    messageType: 'request',
    role: 'system',
    showName: 'Server action',
    actionKind: 'continue',
    entries: [],
  };
  const actionResponse = {
    ...base,
    messageType: 'response',
    role: 'assistant',
    showName: 'Sample Character',
    entries: [{ type: 'dialogue', prompt: '계속 이어진다.' }],
  };
  assert.equal(
    ChatTurnCdoSchema.safeParse({
      userId: 'user-1',
      sessionId,
      sequence: 9,
      request: actionRequest,
      response: actionResponse,
    }).success,
    true,
  );
  assert.equal(
    ChatTurnCdoSchema.safeParse({
      userId: 'user-1',
      sessionId,
      sequence: 9,
      request: { ...actionRequest, actionKind: undefined },
      response: actionResponse,
    }).success,
    false,
  );
});

test('temporary candidates accept a typed system action with zero entries', () => {
  const message = {
    sessionId,
    sequence: 9,
    messageType: 'request',
    role: 'system',
    showName: 'Server action',
    messageId: 'action-request',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    emotion: 'neutral',
    type: 'message',
    model: '',
    actionKind: 'continue',
    entries: [],
  };
  const response = {
    ...message,
    messageType: 'response',
    role: 'assistant',
    showName: 'Sample Character',
    messageId: 'action-response',
    entries: [{ type: 'dialogue', prompt: 'The scene continues.' }],
    actionKind: undefined,
  };
  assert.equal(
    SaveTempChatTurnBodySchema.safeParse({
      sessionId,
      sequence: 9,
      updatedAt: '2026-01-01T00:00:00.000Z',
      chatTurnSets: [{ setNo: 0, request: message, response }],
    }).success,
    true,
  );
});

test('temporary candidate save schema allows a request mode switch in place', () => {
  const actionRequest = {
    sessionId,
    sequence: 9,
    messageType: 'request',
    role: 'system',
    showName: 'Server action',
    messageId: 'action-request',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    emotion: 'neutral',
    type: 'message',
    model: '',
    actionKind: 'continue',
    entries: [],
  };
  const textRequest = {
    ...actionRequest,
    messageType: 'request',
    role: 'user',
    showName: 'Reader',
    actionKind: undefined,
    entries: [{ type: 'dialogue', prompt: 'A direct request.' }],
  };
  const response = {
    ...actionRequest,
    messageType: 'response',
    role: 'assistant',
    showName: 'Sample Character',
    messageId: 'response',
    actionKind: undefined,
    entries: [{ type: 'dialogue', prompt: 'The original response.' }],
  };
  const result = SaveTempChatTurnBodySchema.safeParse({
    sessionId,
    sequence: 9,
    updatedAt: '2026-01-01T00:00:00.000Z',
    chatTurnSets: [{ setNo: 0, request: textRequest, response }],
  });
  assert.equal(result.success, true);
  if (result.success) assert.equal(result.data.chatTurnSets[0]?.request.actionKind, undefined);
});
