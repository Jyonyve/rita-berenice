import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FACTUAL_LENGTH_POLICY,
  countFactualCharacters,
  measureFactualRecap,
  validateFactualLength,
} from './factualRecapPolicy.js';

test('factual length counts unicode code points once per field', () => {
  assert.equal(countFactualCharacters('😀'), 1);
  assert.deepEqual(measureFactualRecap({ entries: [{ fact: 'ab' }], confirmedState: null }), {
    policy: FACTUAL_LENGTH_POLICY,
    unit: 'unicode_code_points',
    entries: [2],
    confirmedState: 0,
    total: 2,
  });
  assert.equal(measureFactualRecap({ entries: [{ fact: 'a' }, { fact: 'bc' }], confirmedState: 'd' }).total, 4);
});

test('factual length validates entry count and the 1200 hard maximum', () => {
  const valid = { entries: [{ fact: 'a'.repeat(100) }], confirmedState: null };
  assert.equal(validateFactualLength(valid).total, 100);
  assert.throws(() => validateFactualLength({ entries: [], confirmedState: null }), /1-4/);
  assert.throws(
    () => validateFactualLength({ entries: Array.from({ length: 5 }, () => ({ fact: 'a' })), confirmedState: null }),
    /1-4/,
  );
  assert.throws(
    () => validateFactualLength({ entries: [{ fact: 'a'.repeat(1201) }], confirmedState: null }),
    /maximum is 1200/,
  );
});
