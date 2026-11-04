import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTimingOnlyPhaseExtras, createTtftTimer, resolveCorrelationId } from './ttftTimingUtils.js';

test('phase marks record in order with non-decreasing elapsed times', () => {
  const timing = createTtftTimer('corr-1');

  timing.mark('request.received');
  timing.mark('auth.prelookup.complete', { recentTurnCount: 3 });
  timing.mark('persona.firstPublicDelta', { deltaLength: 12 });

  const summary = timing.summary();
  assert.equal(summary.correlationId, 'corr-1');
  assert.equal(summary.phaseCount, 3);
  assert.deepEqual(
    summary.phases.map((phase) => phase.phase),
    ['request.received', 'auth.prelookup.complete', 'persona.firstPublicDelta'],
  );
  const elapsed = summary.phases.map((phase) => phase.elapsedMs);
  assert.ok(elapsed.every((value, index) => index === 0 || value >= elapsed[index - 1]!));
  assert.ok(summary.phases.every((phase) => phase.deltaMs >= 0));
  assert.ok(summary.totalElapsedMs >= (elapsed.at(-1) ?? 0));
});

test('repeated marks of one phase are kept instead of overwritten', () => {
  const timing = createTtftTimer('corr-repeat');

  timing.mark('stream.firstServerWrite');
  timing.mark('stream.firstServerWrite');

  assert.equal(timing.summary().phases.length, 2);
});

test('summaries carry durations and counts but never content', () => {
  const timing = createTtftTimer('corr-counts');

  timing.mark('vectorSearch.complete', {
    longTermCount: 5,
    loreCount: 2,
    hasRelationshipRecap: true,
  });

  const serialized = JSON.stringify(timing.summary());
  assert.match(serialized, /corr-counts/);
  assert.match(serialized, /longTermCount/);
  for (const forbidden of ['prompt', 'response', 'conversation', 'delta:']) {
    assert.equal(serialized.includes(`"${forbidden}"`), false);
  }
  const counts = timing.summary().phases[0]?.counts;
  assert.deepEqual(Object.keys(counts ?? {}).sort(), ['hasRelationshipRecap', 'longTermCount', 'loreCount']);
});

test('a missing correlation ID mints a unique one', () => {
  const first = createTtftTimer().correlationId;
  const second = createTtftTimer().correlationId;

  assert.ok(first.length > 0);
  assert.notEqual(first, second);
});

test('client correlation IDs pass through while malformed values are replaced', () => {
  assert.equal(resolveCorrelationId('abc-123_XYZ'), 'abc-123_XYZ');

  const replaced = [undefined, '', 'has spaces', 'x'.repeat(129), 42, null].map((incoming) =>
    resolveCorrelationId(incoming),
  );
  assert.ok(replaced.every((value) => typeof value === 'string' && value.length > 0));
  assert.equal(new Set(replaced).size, replaced.length);
});

test('timing-only phase extras carry durations and counts but no content-bearing keys', () => {
  const timing = createTtftTimer('eval:fixture:1');
  timing.mark('queryTransform.complete', { queryCount: 8, hasCriticalTerm: true });
  timing.mark('vectorSearch.complete', { longTermCount: 5 });
  timing.mark('persona.firstPublicDelta', { deltaLength: 12 });

  const extras = buildTimingOnlyPhaseExtras(timing.summary());

  assert.equal(extras.phaseOrigin, 'recall-start');
  assert.deepEqual(
    extras.phases.map((phase) => phase.phase),
    ['queryTransform.complete', 'vectorSearch.complete', 'persona.firstPublicDelta'],
  );
  const serialized = JSON.stringify(extras);
  for (const forbidden of ['"prompt"', '"response"', '"conversation"', '"scenario"', '"answer"', '"apiKey"', '"key"']) {
    assert.equal(serialized.includes(forbidden), false);
  }
  // Copies, not aliases: later marks must not mutate already-emitted payloads.
  timing.mark('memoryRecall.complete', {});
  assert.equal(extras.phases.length, 3);
});
