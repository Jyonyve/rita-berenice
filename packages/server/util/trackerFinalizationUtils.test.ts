import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, ChatMessageSet, ChatTurn, ChatTurnCdo } from '@rita-berenice/shared/domain';
import { bindFinalizationToStoredTurn, bindFinalizationToTempCandidate } from './trackerFinalizationUtils.js';

const candidate = (setNo: number, summary: string): ChatMessageSet =>
  ({
    setNo,
    request: {
      sessionId: 'session',
      sequence: 0,
      messageType: 'request',
      role: 'user',
      actionKind: undefined,
      entries: [{ type: 'dialogue', prompt: 'Describe this scene.' }],
    },
    response: {
      sessionId: 'session',
      sequence: 0,
      messageType: 'response',
      role: 'assistant',
      entries: [{ type: 'action', prompt: 'A scene.' }],
      tracker: {
        preset: { id: 'preset', name: 'Preset', version: '1' },
        characterName: 'Character',
        userName: 'User',
        status: 'complete',
        values: { summary },
      },
    },
  }) as unknown as ChatMessageSet;

const input = (tempSetNo?: number): ChatTurnCdo =>
  ({
    userId: 'user',
    sessionId: 'session',
    sequence: 0,
    tempSetNo,
    request: candidate(0, 'stored').request,
    response: {
      ...candidate(0, 'stored').response,
      tracker: {
        preset: { id: 'forged', name: 'Forged', version: '99' },
        characterName: 'Forged',
        userName: 'Forged',
        status: 'complete',
        values: { summary: 'forged' },
      },
    },
  }) as unknown as ChatTurnCdo;

test('finalization copies the selected candidate tracker and ignores browser values', () => {
  const result = bindFinalizationToTempCandidate(input(1), [candidate(0, 'first'), candidate(1, 'second')]);
  assert.equal(result.tempSetNo, undefined);
  assert.deepEqual(result.response.tracker?.values, { summary: 'second' });
  assert.equal(result.response.tracker?.preset.id, 'preset');
});

test('ambiguous or stale tracker candidate identities are rejected', () => {
  assert.throws(
    () => bindFinalizationToTempCandidate(input(), [candidate(0, 'first'), candidate(1, 'second')]),
    (error: unknown) => error instanceof ApiError && error.status === 409,
  );
  assert.throws(
    () => bindFinalizationToTempCandidate({ ...input(4) }, [candidate(0, 'first')]),
    (error: unknown) => error instanceof ApiError && error.status === 409,
  );
});

test('tracker-disabled duplicate narrative candidates remain finalizable without a set number', () => {
  const untracked = (setNo: number): ChatMessageSet => {
    const value = candidate(setNo, 'ignored');
    delete value.response.tracker;
    return value;
  };
  const result = bindFinalizationToTempCandidate(input(), [untracked(0), untracked(1)]);
  assert.equal(result.response.tracker, undefined);
});

test('finalization retries bind to the already stored source after temp rows are no longer available', () => {
  const selected = candidate(1, 'already stored');
  const storedTurn = {
    userId: 'user',
    sessionId: 'session',
    sequence: 0,
    request: selected.request,
    response: selected.response,
  } as unknown as ChatTurn;
  const result = bindFinalizationToStoredTurn(input(), storedTurn);
  assert.deepEqual(result?.response.tracker?.values, { summary: 'already stored' });
  assert.equal(result?.response.tracker?.preset.id, 'preset');
});
