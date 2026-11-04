import assert from 'node:assert/strict';
import test from 'node:test';
import { TRACKER_PRESETS, getTrackerPreset } from './trackerPresets.js';
import { validateTrackerDefinition } from '../util/trackerUtils.js';

test('the built-in tracker catalog contains two generic starter formats', () => {
  assert.equal(TRACKER_PRESETS.length, 2);
  assert.deepEqual(
    TRACKER_PRESETS.slice(0, 2).map(({ id }) => id),
    ['starter-original-legacy', 'starter-spinoff-legacy'],
  );
});

test('each preset has valid bounded fields and every template token resolves', () => {
  for (const preset of TRACKER_PRESETS) {
    assert.deepEqual(validateTrackerDefinition(preset), [], `${preset.id} should satisfy the shared tracker contract`);
    const fieldKeys = new Set(preset.fields.map(({ key }) => key));
    const tokens = [
      ...preset.htmlTemplate.matchAll(
        /\{\{(field|percent):([A-Za-z][A-Za-z0-9_]*)\}\}|\{\{(characterName|userName)\}\}/g,
      ),
    ];
    const unparsed = preset.htmlTemplate.replace(
      /\{\{(field|percent):([A-Za-z][A-Za-z0-9_]*)\}\}|\{\{(characterName|userName)\}\}/g,
      '',
    );
    assert.doesNotMatch(unparsed, /\{\{[^}]+\}\}/, `${preset.id} should not retain a source placeholder`);
    for (const [, kind, key] of tokens) {
      if (kind === 'field') assert.ok(fieldKeys.has(key), `${preset.id} template field ${key} should be declared`);
      if (kind === 'percent') {
        const field = preset.fields.find(({ key: fieldKey }) => fieldKey === key);
        assert.equal(field?.presentation, 'percent', `${preset.id} percent token ${key} should use a percent field`);
      }
    }
  }
});

test('legacy starters use separate field contracts and no example conversation values', () => {
  const original = getTrackerPreset('starter-original-legacy');
  const spinoff = getTrackerPreset('starter-spinoff-legacy');
  assert.deepEqual(
    original?.fields.map(({ key }) => key),
    ['relationship', 'storyDate', 'storyTime', 'location', 'summary'],
  );
  assert.deepEqual(
    spinoff?.fields.map(({ key }) => key),
    [
      'stability',
      'storyDate',
      'storyTime',
      'location',
      'characterOutfit',
      'characterState',
      'userOutfit',
      'userState',
      'summary',
    ],
  );
  assert.equal(spinoff?.fields.find(({ key }) => key === 'stability')?.presentation, 'percent');
  assert.doesNotMatch(
    `${original?.htmlTemplate}${spinoff?.htmlTemplate}`,
    /Sample Character|Sample User|2025-07-02|726/,
  );
});

test('preset lookup can pin an exact version and refuses unknown versions', () => {
  assert.equal(getTrackerPreset('starter-original-legacy', '1')?.id, 'starter-original-legacy');
  assert.equal(getTrackerPreset('starter-original-legacy', '2'), undefined);
  assert.equal(getTrackerPreset('missing-preset', '1'), undefined);
});
