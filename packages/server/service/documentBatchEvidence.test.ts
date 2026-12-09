import assert from 'node:assert/strict';
import test from 'node:test';
import { createDocumentBatchEvidence, type BatchEvidenceEvent } from './documentBatchEvidence.js';

test('batch evidence keeps transport content out of durable events', async () => {
  const events: BatchEvidenceEvent[] = [];
  const attempt = createDocumentBatchEvidence(
    { batchId: 'batch', provider: 'provider', platform: 'direct', model: 'model', purpose: 'submit' },
    [
      async (event) => {
        events.push(event);
      },
    ],
  );
  const result = await attempt(
    {
      url: 'https://example.test/?secret=private',
      path: '/',
      method: 'POST',
      headers: { authorization: 'secret' },
      body: new TextEncoder().encode('private prompt'),
    },
    async () => new Response('private response', { status: 202 }),
  );
  assert.equal(await result.text(), 'private response');
  assert.deepEqual(
    events.map((event) => event.type),
    ['request', 'response'],
  );
  assert.equal(events[1].status, 202);
  assert.doesNotMatch(JSON.stringify(events), /secret|private|authorization|example/);
});

test('a failed reservation prevents provider dispatch', async () => {
  let called = false;
  const attempt = createDocumentBatchEvidence(
    { batchId: 'batch', provider: 'provider', platform: 'direct', model: 'model', purpose: 'submit' },
    [
      async () => {
        throw new Error('database unavailable');
      },
    ],
  );
  await assert.rejects(
    attempt(
      { url: 'https://example.test', path: '/', method: 'POST', headers: {}, body: new Uint8Array() },
      async () => {
        called = true;
        return new Response();
      },
    ),
  );
  assert.equal(called, false);
});
