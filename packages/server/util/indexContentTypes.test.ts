import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { and, eq, inArray } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import { memoryEmbeddings } from '../db/schema.js';
import { INDEX_CONTENT_TYPE_VALUES, INDEX_CONTENT_TYPES, isIndexContentType } from './indexContentTypes.js';

/**
 * Phase 4: what counts as a derived index row.
 *
 * `memory_embeddings` holds two different kinds of row in one table. A row whose `contentType` is not an
 * index type is the embedded document itself; a row whose `contentType` is one is a single indexed token
 * projected out of a generated field, and `shared/util/dbConvertUtils.ts` reconstructs
 * `keywordList`/`entityList`/`flagList` and the rest from exactly those rows.
 *
 * Getting this wrong is not cosmetic. `buildKeywordSearchSql` has **no `contentType` filter** and groups by
 * `source_id`, so an index row holding a deleted term's English form keeps scoring keyword hits for its
 * parent turn indefinitely — and Phase 4 exists to make that visible. A list that missed a type, or
 * included a document type, would report a clean inventory for an artifact that is still live.
 */
const dialect = new PgDialect();

/**
 * The exact predicate the snapshot loader uses, so this test cannot drift from the query it guards.
 *
 * `and(...)` is typed as possibly-`undefined`, but three unconditional `AND` clauses can never collapse to
 * nothing, so the non-null assertion states that here rather than letting a silent `undefined` turn this
 * guard into a test of nothing at all.
 */
const indexRecordScope = (characterId: string) =>
  and(
    eq(memoryEmbeddings.characterId, characterId),
    eq(memoryEmbeddings.active, true),
    inArray(memoryEmbeddings.contentType, [...INDEX_CONTENT_TYPE_VALUES]),
  )!;

describe('derived index content types', () => {
  it('classifies every index token type as an index row', () => {
    for (const contentType of [
      'KEYWORD',
      'TOPIC',
      'ENTITY',
      'ACTION',
      'FLAG',
      'RELATIONSHIP_SHIFT',
      'USER_EMOTION_NUANCE',
      'CHARACTER_EMOTION_NUANCE',
      'AFFECTED_CHARACTER',
      'RELATED_EVENT',
      'RECAP_FLAG',
    ] as const) {
      assert.equal(isIndexContentType(contentType), true, `${contentType} is an index row`);
    }
  });

  it('does not classify an embedded document type as an index row', () => {
    // These are the content types a real document is stored under. Treating one as an index row would
    // enumerate the whole corpus as "index records" and drown the counts this phase exists to make precise.
    for (const contentType of ['conversation', 'recap', 'relationship', 'lore', 'history', 'primary']) {
      assert.equal(isIndexContentType(contentType), false, `${contentType} is a document, not an index row`);
    }
  });

  it('does not treat an inherited property name as a member', () => {
    // `hasOwnProperty` rather than a truthiness check: an inherited key such as `constructor` must not
    // read as a content type, or a malformed row could enter the inventory as if it were legitimate.
    assert.equal(isIndexContentType('constructor'), false);
    assert.equal(isIndexContentType('toString'), false);
    assert.equal(isIndexContentType('__proto__'), false);
  });

  it('is case-sensitive, matching the stored column exactly', () => {
    assert.equal(isIndexContentType('keyword'), false);
    assert.equal(isIndexContentType('Keyword'), false);
  });

  it('pins the predicate to active rows of this character with an index content type', () => {
    const sql = dialect.sqlToQuery(indexRecordScope('sample_character_abc'));
    assert.match(sql.sql, /"character_id" = \$/);
    assert.match(sql.sql, /"active" = \$/);
    assert.match(sql.sql, /"content_type" in \(/);
    // Every index type is bound as a parameter rather than interpolated, so a value can never reach the
    // query as SQL text.
    for (const contentType of INDEX_CONTENT_TYPE_VALUES) {
      assert.ok(sql.params.includes(contentType), `${contentType} must be a bound parameter`);
    }
  });

  it('enumerates the same members it filters on', () => {
    // The list is exhaustive by construction (`satisfies Record<IndexContentType, true>` in the module
    // fails to compile when a new index type is added), so this asserts the runtime side of that guarantee.
    assert.deepEqual([...INDEX_CONTENT_TYPE_VALUES].sort(), Object.keys(INDEX_CONTENT_TYPES).sort());
    assert.equal(INDEX_CONTENT_TYPE_VALUES.length, 11);
  });
});
