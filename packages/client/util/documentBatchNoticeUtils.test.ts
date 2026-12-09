import assert from 'node:assert/strict';
import test from 'node:test';
import type { DocumentBatchStatusInfo } from '@rita-berenice/shared/domain';
import { createDocumentBatchNoticeTracker, getUnseenDocumentBatchNotices } from './documentBatchNoticeUtils.js';

const batch = (status: DocumentBatchStatusInfo['status'], updatedAt = new Date(1_800_000_000_000).toISOString()) =>
  ({
    batchId: 'batch-1',
    sessionId: 'session-1',
    operation: 'generate',
    status,
    createdAt: updatedAt,
    updatedAt,
    itemCount: 1,
    completedCount: status === 'completed' ? 1 : 0,
    failedCount: status === 'failed' ? 1 : 0,
    retryEligible: false,
    failureKind: 'none',
  }) as DocumentBatchStatusInfo;

const storage = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    values,
  };
};

test('root notice dedupe survives route renders and isolates logged-in users', () => {
  const local = storage();
  const pending = [batch('completed')];
  assert.equal(getUnseenDocumentBatchNotices('user-a', pending, local).length, 1);
  assert.equal(getUnseenDocumentBatchNotices('user-a', pending, local).length, 0);
  assert.equal(getUnseenDocumentBatchNotices('user-b', pending, local).length, 1);
  assert.deepEqual(getUnseenDocumentBatchNotices('', pending, local), []);
});

test('notice tracker waits for fresh data, baselines on sign-in and deduplicates without storage', () => {
  const tracker = createDocumentBatchNoticeTracker({
    getItem: () => {
      throw new Error();
    },
    setItem: () => {
      throw new Error();
    },
  });
  const now = 1_800_000_000_000;
  assert.deepEqual(tracker('user-a', [batch('completed')], false, now), []);
  assert.deepEqual(tracker('user-a', [batch('submission_unknown')], true, now), []);
  assert.equal(tracker('user-a', [batch('completed')], true, now).length, 1);
  assert.deepEqual(tracker('user-a', [batch('completed')], true, now), []);
  assert.deepEqual(tracker('user-b', [batch('completed')], true, now), []);
});

test('a newly observed terminal transition notifies after an earlier unknown status', () => {
  const local = storage();
  assert.equal(getUnseenDocumentBatchNotices('user-a', [batch('submission_unknown')], local).length, 1);
  assert.equal(getUnseenDocumentBatchNotices('user-a', [batch('completed')], local).length, 1);
  assert.equal(getUnseenDocumentBatchNotices('user-a', [batch('completed')], local).length, 0);
});

test('old terminal results are retained as durable status but do not surprise on later login', () => {
  const local = storage();
  const old = batch('failed', new Date(1_000).toISOString());
  assert.deepEqual(getUnseenDocumentBatchNotices('user-a', [old], local, 1_800_000_000_000), []);
});

test('acknowledged failures stay quiet across reloads while a later failure still notifies once', () => {
  const local = storage();
  const acknowledged = { ...batch('failed'), notificationAcknowledgedAt: '2026-10-27T00:00:00.000Z' };
  assert.deepEqual(getUnseenDocumentBatchNotices('user-a', [acknowledged], local), []);
  const newFailure = { ...batch('failed'), batchId: 'batch-2' };
  assert.deepEqual(getUnseenDocumentBatchNotices('user-a', [acknowledged, newFailure], local), [
    { batchId: 'batch-2', sessionId: 'session-1', status: 'failed' },
  ]);
  const reloadedStorage = { ...local };
  assert.deepEqual(getUnseenDocumentBatchNotices('user-a', [acknowledged, newFailure], reloadedStorage), []);
});
