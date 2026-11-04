import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDocumentBatchFailureCursor } from './documentBatchFailureCursor.js';

test('failure cursor preserves database timestamp precision and UUID tie-breaker', () => {
  const cursor = parseDocumentBatchFailureCursor('2026-10-27 00:00:00.123456+00~123e4567-e89b-12d3-a456-426614174000');
  assert.deepEqual(cursor, {
    createdAt: '2026-10-27 00:00:00.123456+00',
    batchId: '123e4567-e89b-12d3-a456-426614174000',
  });
});

test('failure cursor rejects repeated values, malformed timestamps, and malformed ids', () => {
  for (const value of [
    ['2026-10-27T00:00:00.000Z~id', '2026-10-27T00:00:00.000Z~id'],
    '2026-10-27T00:00:00.1234567Z~123e4567-e89b-12d3-a456-426614174000',
    '2026-10-27T00:00:00.000Z~not-a-uuid',
    ['2026-10-27T00:00:00.000Z~123e4567-e89b-12d3-a456-426614174000'],
  ]) {
    assert.throws(() => parseDocumentBatchFailureCursor(value));
  }
  assert.equal(parseDocumentBatchFailureCursor(undefined), undefined);
});
