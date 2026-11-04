import assert from 'node:assert/strict';
import test from 'node:test';
import { createClientStreamTiming, newCorrelationId } from './streamTimingUtils.js';

test('generated correlation IDs are unique non-empty tokens', () => {
  const first = newCorrelationId();
  const second = newCorrelationId();

  assert.ok(first.length > 0);
  assert.ok(second.length > 0);
  assert.notEqual(first, second);
});

test('summaries stay empty until the first chunk and state update arrive', () => {
  const timing = createClientStreamTiming('client-corr-1');

  assert.deepEqual(timing.summary(), {
    correlationId: 'client-corr-1',
    timeToFirstChunkMs: undefined,
    firstChunkToStateUpdateMs: undefined,
    stateUpdateToPaintMs: undefined,
  });
});

test('first marks win and later calls are ignored', () => {
  const timing = createClientStreamTiming('client-corr-2');

  timing.markFirstChunk();
  const afterChunk = timing.summary();
  assert.ok(typeof afterChunk.timeToFirstChunkMs === 'number');
  assert.ok((afterChunk.timeToFirstChunkMs ?? -1) >= 0);

  timing.markFirstChunk();
  assert.deepEqual(timing.summary().timeToFirstChunkMs, afterChunk.timeToFirstChunkMs);

  timing.markFirstStateUpdate();
  const afterUpdate = timing.summary();
  assert.ok(typeof afterUpdate.firstChunkToStateUpdateMs === 'number');
  assert.ok((afterUpdate.firstChunkToStateUpdateMs ?? -1) >= 0);

  timing.markFirstStateUpdate();
  assert.deepEqual(timing.summary().firstChunkToStateUpdateMs, afterUpdate.firstChunkToStateUpdateMs);
});

test('summaries carry durations and IDs but never message content', () => {
  const timing = createClientStreamTiming('client-corr-3');
  timing.markFirstChunk();
  timing.markFirstStateUpdate();

  const serialized = JSON.stringify(timing.summary());
  assert.match(serialized, /client-corr-3/);
  for (const forbidden of ['delta', 'prompt', 'response', 'text']) {
    assert.equal(serialized.includes(`"${forbidden}"`), false);
  }
});

test('first paint is probed with nested animation frames exactly once', (t) => {
  const frameQueue: Array<() => void> = [];
  const holder = globalThis as unknown as Record<string, unknown>;
  const originalFrame = holder.requestAnimationFrame;
  holder.requestAnimationFrame = (callback: () => void) => {
    frameQueue.push(callback);
    return frameQueue.length;
  };
  const debugCalls: unknown[][] = [];
  t.mock.method(console, 'debug', (...args: unknown[]) => {
    debugCalls.push(args);
  });

  try {
    const timing = createClientStreamTiming('paint-1');
    timing.markFirstChunk();
    timing.markFirstStateUpdate();

    // Only the outer frame is scheduled; no paint is claimed yet.
    assert.equal(frameQueue.length, 1);
    assert.equal(timing.summary().stateUpdateToPaintMs, undefined);

    frameQueue.shift()!();
    // The outer callback only schedules the inner frame; still no paint claim.
    assert.equal(frameQueue.length, 1);
    assert.equal(timing.summary().stateUpdateToPaintMs, undefined);

    frameQueue.shift()!();
    const paintMs = timing.summary().stateUpdateToPaintMs;
    assert.ok(typeof paintMs === 'number' && paintMs >= 0);

    // Idempotent: repeat marks schedule nothing further and log exactly once.
    timing.markFirstStateUpdate();
    timing.markFirstChunk();
    assert.equal(frameQueue.length, 0);
    assert.equal(debugCalls.length, 1);
    assert.match(String(debugCalls[0]?.[0]), /correlationId=paint-1/);
  } finally {
    if (originalFrame === undefined) delete holder.requestAnimationFrame;
    else holder.requestAnimationFrame = originalFrame;
  }
});
