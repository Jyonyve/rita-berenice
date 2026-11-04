import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { memoryEmbeddings } from '../../db/schema.js';

/**
 * The embedding lookup for a term-change snapshot has two branches: chat rows whose metadata might
 * contain the term, and recap rows for the recaps that were actually loaded. A character can have no
 * candidate recaps at all, and that branch then has no IDs to match.
 *
 * Splicing a conditional `sql` fragment into a template is the trap: an empty fragment still
 * contributes its parameters, so the statement reaches PostgreSQL with a placeholder that has no
 * binding and fails at execution. Pin the empty-recap shape here to prevent that regression.
 */
const dialect = new PgDialect();

const embeddingScope = (characterId: string, pattern: string, recapIds: string[]) =>
  and(
    eq(memoryEmbeddings.characterId, characterId),
    eq(memoryEmbeddings.active, true),
    or(
      and(eq(memoryEmbeddings.sourceType, 'chat'), sql`${memoryEmbeddings.metadata}::text ~* ${pattern}`),
      recapIds.length > 0
        ? and(eq(memoryEmbeddings.sourceType, 'recap'), inArray(memoryEmbeddings.sourceId, recapIds))
        : undefined,
    ),
  );

const render = (recapIds: string[]) => {
  const scope = embeddingScope('sample_character', '(?<![a-z0-9_])(lir[a-z0-9-]{2,32})(?![a-z0-9_])', recapIds);
  assert.ok(scope, 'the scope is always defined because the character and active predicates are unconditional');
  const query = dialect.sqlToQuery(scope);
  return { sql: query.sql, params: query.params };
};

describe('term change embedding scope', () => {
  it('omits the recap branch entirely when there are no candidate recaps', () => {
    const query = render([]);
    assert.doesNotMatch(query.sql, /source_id/);
    assert.doesNotMatch(query.sql, /\(\s*\)/, 'no empty parenthesised fragment is left behind');
    // Drizzle binds the literals, so the branch is identified by its bound value, not by SQL text.
    assert.deepEqual(
      [...new Set(query.params as string[])].filter((value) => value === 'recap'),
      [],
    );
    assert.equal(query.params.length, (query.sql.match(/\$\d+/g) ?? []).length, 'every placeholder has a binding');
  });

  it('includes the recap branch when candidate recaps exist', () => {
    const query = render(['recap-1', 'recap-2']);
    assert.match(query.sql, /"memory_embeddings"\."source_id" in \(\$\d+, \$\d+\)/);
    assert.ok((query.params as string[]).includes('recap'));
    assert.equal(query.params.length, (query.sql.match(/\$\d+/g) ?? []).length);
    assert.deepEqual(query.params.slice(-2), ['recap-1', 'recap-2']);
  });

  it('keeps the same placeholder-to-binding invariant in both shapes', () => {
    for (const recapIds of [[], ['recap-1']]) {
      const query = render(recapIds);
      const placeholders = (query.sql.match(/\$\d+/g) ?? []).length;
      assert.equal(query.params.length, placeholders, `recapIds=${recapIds.length}`);
    }
  });
});
