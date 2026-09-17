import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalHash } from './canonicalHash.js';

test('canonical identity ignores nested object key order but preserves roles, text and array order', () => {
  const first = {
    entries: [
      { role: 'user', text: 'a' },
      { role: 'assistant', text: 'b' },
    ],
  };
  assert.equal(
    canonicalHash(first),
    canonicalHash({
      entries: [
        { text: 'a', role: 'user' },
        { text: 'b', role: 'assistant' },
      ],
    }),
  );
  assert.notEqual(canonicalHash(first), canonicalHash({ entries: [...first.entries].reverse() }));
  assert.notEqual(
    canonicalHash(first),
    canonicalHash({ entries: [{ role: 'assistant', text: 'a' }, first.entries[1]] }),
  );
  assert.notEqual(
    canonicalHash(first),
    canonicalHash({ entries: [{ role: 'user', text: 'edited' }, first.entries[1]] }),
  );
});
