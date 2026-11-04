import assert from 'node:assert/strict';
import test from 'node:test';
import { getTrackerPreset } from '@rita-berenice/shared/config';
import { ApiError, ChatMessage, ChatTurn } from '@rita-berenice/shared/domain';
import { hasUnchangedNarrativeEntries, preserveTrackerAfterEdit } from './trackerEditUtils.js';

const definition = getTrackerPreset('starter-original-legacy')!;
const values = {
  relationship: 'Close friends',
  storyDate: '2026-10-16 Thursday',
  storyTime: 'Evening',
  location: 'Cafe',
  summary: 'They talked.',
};
const storedMessage = {
  tracker: {
    preset: { id: definition.id, name: definition.name, version: definition.version },
    characterName: 'Sample Character',
    userName: 'Sample User',
    status: 'complete',
    values,
  },
} as unknown as ChatMessage;

test('response edits preserve a server-owned tracker when the client omits it', () => {
  assert.deepEqual(preserveTrackerAfterEdit(storedMessage, {} as unknown as ChatMessage), storedMessage.tracker);
});

test('tracker correction accepts only values and preserves preset identity from the stored turn', () => {
  const edited = preserveTrackerAfterEdit(storedMessage, {
    tracker: {
      preset: { id: 'attacker-choice', name: 'Injected', version: '999' },
      characterName: 'Injected character',
      userName: 'Injected user',
      status: 'unavailable',
      values: { ...values, summary: 'Corrected summary.' },
    },
  } as unknown as ChatMessage);
  assert.deepEqual(edited, {
    ...storedMessage.tracker,
    values: { ...values, summary: 'Corrected summary.' },
  });
});

test('tracker edits reject invalid values and cannot add a tracker to an untracked response', () => {
  assert.throws(
    () =>
      preserveTrackerAfterEdit(storedMessage, {
        tracker: { ...storedMessage.tracker!, values: { ...values, unexpected: 'value' } },
      } as unknown as ChatMessage),
    (error: unknown) => error instanceof ApiError && error.status === 400,
  );
  assert.throws(
    () =>
      preserveTrackerAfterEdit(
        {} as unknown as ChatMessage,
        { tracker: storedMessage.tracker } as unknown as ChatMessage,
      ),
    (error: unknown) => error instanceof ApiError && error.status === 400,
  );
});

test('tracker-only edits are recognized even when the client resubmits unchanged request and response entries', () => {
  const request = { entries: [{ type: 'dialogue' as const, prompt: 'Original request.' }] } as unknown as ChatMessage;
  const response = { entries: [{ type: 'action' as const, prompt: 'Original response.' }] } as unknown as ChatMessage;
  const stored = { request, response } as unknown as ChatTurn;
  assert.equal(
    hasUnchangedNarrativeEntries(stored, {
      request: { ...request, entries: [{ ...request.entries[0]! }] },
      response: { ...response, tracker: { ...storedMessage.tracker!, values: { ...values, summary: 'Updated.' } } },
    }),
    true,
  );
  assert.equal(
    hasUnchangedNarrativeEntries(stored, {
      request: { ...request, entries: [{ type: 'dialogue', prompt: 'Changed request.' }] },
      response,
    }),
    false,
  );
});
