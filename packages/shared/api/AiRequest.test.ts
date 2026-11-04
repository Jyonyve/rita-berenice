import assert from 'node:assert/strict';
import test from 'node:test';
import { ReceiveBotResponseRequestSchema } from './AiRequest.js';

test('inputless continue is a typed action and carries no dialogue entries', () => {
  assert.equal(
    ReceiveBotResponseRequestSchema.safeParse({
      actionKind: 'continue',
      sessionId: 'session-1',
      sequence: 3,
      modelName: 'gpt-5.6-luna',
    }).success,
    true,
  );
  assert.equal(
    ReceiveBotResponseRequestSchema.safeParse({
      actionKind: 'continue',
      sessionId: 'session-1',
      sequence: 3,
      modelName: 'gpt-5.6-luna',
      entries: [],
    }).success,
    false,
  );
});

test('ordinary messages still require nonempty user-authored entries', () => {
  assert.equal(
    ReceiveBotResponseRequestSchema.safeParse({
      sessionId: 'session-1',
      sequence: 3,
      modelName: 'gpt-5.6-luna',
      entries: [],
    }).success,
    false,
  );
});

test('a typed Continue action can reroll while retaining its action identity', () => {
  assert.equal(
    ReceiveBotResponseRequestSchema.safeParse({
      actionKind: 'continue',
      sessionId: 'session-1',
      sequence: 3,
      modelName: 'gpt-5.6-luna',
      intent: 'reroll',
    }).success,
    true,
  );
});

test('edited rerolls require a source/version fence and bound generation-only memo', () => {
  const base = { sessionId: 'session-1', sequence: 3, modelName: 'gpt-5.6-luna' };
  const valid = {
    ...base,
    editReroll: {
      intent: 'reroll',
      sourceSetNo: 2,
      expectedUpdatedAt: '2026-10-15T03:00:00.000Z',
      request: { entries: [{ type: 'dialogue', prompt: 'Changed request' }] },
      memo: 'Keep the pace brisk.',
    },
  };
  assert.equal(ReceiveBotResponseRequestSchema.safeParse(valid).success, true);
  assert.equal(
    ReceiveBotResponseRequestSchema.safeParse({ ...base, editReroll: { ...valid.editReroll, memo: 'x'.repeat(501) } })
      .success,
    false,
  );
  assert.equal(
    ReceiveBotResponseRequestSchema.safeParse({
      ...base,
      editReroll: { ...valid.editReroll, expectedUpdatedAt: undefined },
    }).success,
    false,
  );
});
