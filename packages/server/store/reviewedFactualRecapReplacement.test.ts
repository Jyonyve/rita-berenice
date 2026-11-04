import assert from 'node:assert/strict';
import test from 'node:test';
import type { RecapInfo } from '@rita-berenice/shared/domain';
import { classifyReviewedFactualRecapReplacement } from './reviewedFactualRecapReplacement.js';

const recap = (flagList: string[], content = 'same factual result'): RecapInfo =>
  ({
    type: 'recap',
    recapId: 'session_0_3_recap',
    sessionId: 'session',
    userId: 'user',
    characterId: 'character',
    profileId: 'profile',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    turnStart: 0,
    turnEnd: 3,
    model: 'fixture-model',
    content,
    flagList,
    loreReferenceList: [],
    historyReferenceList: [],
  }) as RecapInfo;

const existing = (data = recap([])) => ({
  recapId: data.recapId,
  sessionId: data.sessionId,
  userId: data.userId,
  characterId: data.characterId,
  recapType: data.type,
  turnStart: data.turnStart,
  turnEnd: data.turnEnd,
  data,
});

test('only an exact invalidated factual row can be replaced by reviewed source-matched output', () => {
  assert.equal(
    classifyReviewedFactualRecapReplacement(
      existing(recap(['source_turns_invalidated'], 'old source output')),
      recap([], 'new source output'),
      true,
    ),
    'replace_invalidated',
  );
  assert.throws(
    () => classifyReviewedFactualRecapReplacement(existing(recap([])), recap([], 'different content'), true),
    /conflicts with reviewed factual pending/,
  );
  assert.throws(
    () => classifyReviewedFactualRecapReplacement(existing(recap(['source_turns_invalidated'])), recap([]), false),
    /conflicts with reviewed factual pending/,
  );
});

test('replacement refuses another owner, session, character, identity, type, or window', () => {
  const source = recap(['source_turns_invalidated']);
  const base = existing(source);
  const changedScopes = [
    { ...source, recapId: 'other_recap' },
    { ...source, sessionId: 'other-session' },
    { ...source, userId: 'other-user' },
    { ...source, characterId: 'other-character' },
    { ...source, type: 'relationship' as const },
    { ...source, turnStart: 4, turnEnd: 7 },
  ];
  for (const replacement of changedScopes)
    assert.throws(
      () => classifyReviewedFactualRecapReplacement(base, replacement as RecapInfo, true),
      /conflicts with reviewed factual pending/,
    );
});

test('an identical non-invalidated row is idempotent and not classified as replacement', () => {
  const current = recap([]);
  assert.equal(classifyReviewedFactualRecapReplacement(existing(current), current, true), 'already_current');
});
