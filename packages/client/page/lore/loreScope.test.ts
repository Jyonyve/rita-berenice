import assert from 'node:assert/strict';
import test from 'node:test';
import { LoreInfo } from '@rita-berenice/shared/domain';
import { formatSummaryTurnScope, filterLoreByScope, syncEditingLoreRetrievalPreference } from './loreScope.js';

const lore = (loreId: string, sessionId?: string) => ({ loreId, sessionId }) as LoreInfo;

test('relationship summary labels distinguish state time from the evaluation window', () => {
  const labels = { stateAt: '상태 시점 (턴)', evaluation: '평가 범위', turns: '대화 범위' };
  assert.equal(
    formatSummaryTurnScope({ type: 'relationship', turnStart: 16, turnEnd: 19 }, labels),
    '상태 시점 (턴) 19 · 평가 범위 16–19',
  );
  assert.equal(formatSummaryTurnScope({ type: 'recap', turnStart: 16, turnEnd: 19 }, labels), '대화 범위 16–19');
});

test('character lore scope excludes every session-scoped entry', () => {
  assert.deepEqual(
    filterLoreByScope([lore('character'), lore('session-a', 'a'), lore('session-b', 'b')]).map((item) => item.loreId),
    ['character'],
  );
});

test('session lore scope includes only the exact session', () => {
  assert.deepEqual(
    filterLoreByScope([lore('character'), lore('session-a', 'a'), lore('session-b', 'b')], 'a').map(
      (item) => item.loreId,
    ),
    ['session-a'],
  );
});

test('retrieval toggles synchronize the active editor without replacing its draft fields', () => {
  const editingLore = {
    ...lore('memory-a', 'session-a'),
    retrievalEnabled: false,
    title: '편집 중 제목',
    updatedAt: '2026-08-30T00:00:00.000Z',
  } as LoreInfo;
  const updatedLore = {
    ...editingLore,
    retrievalEnabled: true,
    title: '서버의 기존 제목',
    updatedAt: '2026-08-30T01:00:00.000Z',
  } as LoreInfo;

  const synchronized = syncEditingLoreRetrievalPreference(editingLore, updatedLore);

  assert.equal(synchronized?.retrievalEnabled, true);
  assert.equal(synchronized?.updatedAt, updatedLore.updatedAt);
  assert.equal(synchronized?.title, editingLore.title);
  assert.strictEqual(syncEditingLoreRetrievalPreference(editingLore, lore('memory-b')), editingLore);
});
