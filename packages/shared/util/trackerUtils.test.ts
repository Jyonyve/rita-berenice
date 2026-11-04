import assert from 'node:assert/strict';
import test from 'node:test';
import type { TrackerDefinition } from '../domain/session/session.type.js';
import { renderTrackerTemplate, validateTrackerDefinition, validateTrackerValues } from './trackerUtils.js';

const definition: TrackerDefinition = {
  id: 'sample',
  name: 'Sample',
  version: '1',
  fields: [
    { key: 'summary', label: 'Summary', instruction: 'Summarize the scene.' },
    { key: 'stability', label: 'Stability', instruction: 'Return a percentage.', presentation: 'percent' },
  ],
  htmlTemplate:
    '<details><summary>{{characterName}} · {{field:summary}}</summary><div style="width:{{percent:stability}}%"></div></details>',
};

test('tracker values are exact-key schema data and percentages are bounded numeric strings', () => {
  assert.equal(validateTrackerValues(definition, { summary: 'A scene', stability: '80' }), true);
  assert.equal(validateTrackerValues(definition, { summary: 'A scene', stability: '100.1' }), false);
  assert.equal(validateTrackerValues(definition, { summary: 'A scene', stability: '80px' }), false);
  assert.equal(validateTrackerValues(definition, { summary: 'A scene', stability: '80', extra: 'x' }), false);
});

test('tracker template escapes text and identity placeholders but emits validated gauge numbers', () => {
  const rendered = renderTrackerTemplate(
    definition,
    { summary: '<script>alert(1)</script>', stability: '73.5' },
    { characterName: 'A&B', userName: 'User' },
  );
  assert.match(rendered, /A&amp;B/);
  assert.match(rendered, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(rendered, /width:73\.5%/);
  assert.doesNotMatch(rendered, /<script>/);
});

test('invalid template placeholders and percent presentation mismatches are rejected', () => {
  assert.deepEqual(validateTrackerDefinition({ ...definition, htmlTemplate: '{{field:missing}}' }).length > 0, true);
  assert.deepEqual(
    validateTrackerDefinition({
      ...definition,
      htmlTemplate: '{{field:stability}}',
    }).length > 0,
    true,
  );
  assert.ok(validateTrackerDefinition({ ...definition, htmlTemplate: '{{field:stability}}' }).length > 0);
});
