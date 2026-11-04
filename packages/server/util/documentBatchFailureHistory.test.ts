import assert from 'node:assert/strict';
import test from 'node:test';
import { toDocumentBatchFailure, toDocumentBatchFailures } from './documentBatchFailureHistory.js';

const parent = {
  batchId: 'batch-a',
  sessionId: 'session-a',
  operation: 'generate',
  status: 'partial',
  model: 'google/gemini-4-argon',
  createdAt: '2026-10-27T00:00:00.000Z',
  notificationAcknowledgedAt: null,
};

test('failure history projects only the original request and safe public metadata', () => {
  const result = toDocumentBatchFailure(parent, {
    itemId: 'item-a',
    status: 'failed',
    failureKind: 'invalid_output',
    inputSnapshot: {
      requestText: 'Write a short report.',
      systemPrompt: 'private system content',
      evidence: ['private RAG'],
    },
  });
  assert.deepEqual(result, {
    batchId: 'batch-a',
    itemId: 'item-a',
    sessionId: 'session-a',
    operation: 'generate',
    requestText: 'Write a short report.',
    model: 'google/gemini-4-argon',
    requestedAt: parent.createdAt,
    status: 'partial',
    failureKind: 'invalid_output',
  });
  assert.equal(JSON.stringify(result).includes('private system content'), false);
  assert.equal(JSON.stringify(result).includes('private RAG'), false);
});

test('history excludes successful items and nonterminal or successful batches', () => {
  assert.equal(
    toDocumentBatchFailure(parent, {
      itemId: 'item-ok',
      status: 'completed',
      failureKind: 'none',
      inputSnapshot: { requestText: 'A request' },
    }),
    undefined,
  );
  assert.equal(
    toDocumentBatchFailure(
      { ...parent, status: 'processing' },
      {
        itemId: 'item-pending',
        status: 'failed',
        failureKind: 'provider_terminal',
        inputSnapshot: { requestText: 'A request' },
      },
    ),
    undefined,
  );
});

test('a partial batch exposes every failed item together and omits successful items', () => {
  const failures = toDocumentBatchFailures(parent, [
    {
      itemId: 'failed-1',
      status: 'failed',
      failureKind: 'missing_result',
      inputSnapshot: { requestText: 'First request.' },
    },
    {
      itemId: 'success-1',
      status: 'completed',
      failureKind: 'none',
      inputSnapshot: { requestText: 'Completed request.' },
    },
    {
      itemId: 'failed-2',
      status: 'failed',
      failureKind: 'invalid_output',
      inputSnapshot: { requestText: 'Second request.' },
    },
  ]);
  assert.deepEqual(
    failures.map(({ itemId, requestText }) => [itemId, requestText]),
    [
      ['failed-1', 'First request.'],
      ['failed-2', 'Second request.'],
    ],
  );
});

test('history preserves durable acknowledgement without removing the failure record', () => {
  const acknowledgedAt = '2026-10-27T01:00:00.000Z';
  const result = toDocumentBatchFailure(
    { ...parent, status: 'failed', notificationAcknowledgedAt: acknowledgedAt },
    {
      itemId: 'item-a',
      status: 'failed',
      failureKind: 'provider_terminal',
      inputSnapshot: { requestText: 'Keep this entry.' },
    },
  );
  assert.equal(result?.notificationAcknowledgedAt, acknowledgedAt);
  assert.equal(result?.requestText, 'Keep this entry.');
});
