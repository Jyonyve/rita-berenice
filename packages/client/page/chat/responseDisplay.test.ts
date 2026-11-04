import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage } from '@rita-berenice/shared/domain';
import { parseChatEntries } from '@rita-berenice/shared/util';
import { getResponseDisplayEntries } from './responseDisplay.js';

const response = (text: string, generationStatus: ChatMessage['generationStatus']): ChatMessage =>
  ({
    entries: parseChatEntries(text, 'asterisk-actions'),
    generationStatus,
  }) as ChatMessage;

test('the shared response projection display-closes an open action only for a length-limited response', () => {
  const truncated = response('Before *closed* then *unfinished narrative', 'length_limited');
  const storedEntries = structuredClone(truncated.entries);

  assert.deepEqual(getResponseDisplayEntries(truncated), [
    { type: 'dialogue', prompt: 'Before' },
    { type: 'action', prompt: 'closed' },
    { type: 'dialogue', prompt: 'then' },
    { type: 'action', prompt: 'unfinished narrative' },
  ]);
  assert.deepEqual(truncated.entries, storedEntries);
});

test('complete and ordinary unmatched responses keep canonical entries unchanged', () => {
  const complete = response('Closed *action*', 'complete');
  const ordinaryUnmatched = response('Literal trailing *', undefined);

  assert.deepEqual(getResponseDisplayEntries(complete), complete.entries);
  assert.deepEqual(getResponseDisplayEntries(ordinaryUnmatched), ordinaryUnmatched.entries);
});
