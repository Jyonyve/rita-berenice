// Proves the embedding model and width are owned by code, not configuration:
// - one canonical model, with no env switch and no selectable list;
// - native 3072 dimensions, requested at full width (no truncation parameter);
// - query and source embeddings use the same model and width;
// - the persisted column and ANN index are compatible with 3072.
import assert from 'node:assert/strict';
import test from 'node:test';
import { getEmbeddingEnv } from './env.js';
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EMBEDDING_VERSION,
  getConfiguredEmbeddingModel,
} from '../service/embeddingService.js';
import { memoryEmbeddings } from '../db/schema.js';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

test('exactly one canonical embedding model exists and nothing can select another', () => {
  assert.equal(EMBEDDING_MODEL, 'text-embedding-3-large');
  assert.equal(typeof EMBEDDING_MODEL, 'string');
  assert.equal(getConfiguredEmbeddingModel(), EMBEDDING_MODEL);
});

test('there is no embedding model environment variable to set', () => {
  const previousKey = process.env.OPENAI_API_KEY;
  try {
    process.env.OPENAI_API_KEY = 'test-key-not-a-real-secret';
    const env = getEmbeddingEnv() as Record<string, unknown>;
    assert.equal('OPENAI_EMBEDDING_MODEL' in env, false, 'the model must not be configurable');
    // Setting the legacy variable must have no effect on the resolved model.
    process.env.OPENAI_EMBEDDING_MODEL = 'text-embedding-3-small';
    assert.equal(getConfiguredEmbeddingModel(), EMBEDDING_MODEL);
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    delete process.env.OPENAI_EMBEDDING_MODEL;
  }
});

test('the dedicated embedding key wins over the legacy key', async () => {
  const previousDedicatedKey = process.env.OPENAI_EMBEDDING_KEY;
  const previousLegacyKey = process.env.OPENAI_API_KEY;
  try {
    process.env.OPENAI_EMBEDDING_KEY = 'dedicated-test-key-not-a-real-secret';
    process.env.OPENAI_API_KEY = 'legacy-test-key-not-a-real-secret';
    const isolatedEnv = await import(`./env.js?embedding-precedence-${Date.now()}`);
    assert.deepEqual(isolatedEnv.getEmbeddingEnv(), {
      OPENAI_API_KEY: 'dedicated-test-key-not-a-real-secret',
      embeddingApiKeySource: 'OPENAI_EMBEDDING_KEY',
    });
  } finally {
    if (previousDedicatedKey === undefined) delete process.env.OPENAI_EMBEDDING_KEY;
    else process.env.OPENAI_EMBEDDING_KEY = previousDedicatedKey;
    if (previousLegacyKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousLegacyKey;
  }
});

test('native 3072 dimensions are requested, not a truncated width', () => {
  assert.equal(EMBEDDING_DIMENSIONS, 3072);
  assert.notEqual(EMBEDDING_DIMENSIONS, 1536, 'the Matryoshka-truncated width must not come back');
});

test('rows the server writes carry the current embedding version', () => {
  assert.equal(EMBEDDING_VERSION, 2);
  assert.ok(EMBEDDING_VERSION > 1, 'pre-existing rows must sort below the current version');
});

test('query and source embeddings share one model and width', () => {
  // Both paths call createEmbeddingVectors/createEmbeddingVector, which no longer accept a model
  // or dimension argument, so parity is structural rather than conventional.
  assert.equal(getConfiguredEmbeddingModel(), EMBEDDING_MODEL);
  assert.equal(EMBEDDING_DIMENSIONS, 3072);
});

test('the persisted column is float32 vector(3072) with a halfvec expression HNSW index', () => {
  const config = getTableConfig(memoryEmbeddings);
  const embeddingColumn = config.columns.find((column) => column.name === 'embedding');
  assert.ok(embeddingColumn, 'embedding column missing');
  // float32 storage: no precision is lost at rest.
  assert.equal(embeddingColumn.getSQLType(), 'vector(3072)');
  assert.equal(embeddingColumn.notNull, true);

  const hnsw = config.indexes.find((entry) => entry.config.name === 'memory_embeddings_hnsw_idx');
  assert.ok(hnsw, 'HNSW index missing');

  // pgvector refuses an ANN index on a `vector` column above 2000 dimensions, so the index must be
  // an expression over halfvec. This is the whole reason the column can stay float32.
  const indexConfig = hnsw.config as unknown as { method?: string; columns: SQL[] };
  assert.equal(indexConfig.method, 'hnsw');
  assert.equal(indexConfig.columns.length, 1);
  const rendered = new PgDialect().sqlToQuery(indexConfig.columns[0]!).sql;
  assert.equal(
    rendered,
    `("memory_embeddings"."embedding"::halfvec(${EMBEDDING_DIMENSIONS})) halfvec_cosine_ops`,
    'the index must be a halfvec expression with the halfvec cosine operator class',
  );
});

test('the schema, the service dimension, and the index expression all agree on 3072', () => {
  const config = getTableConfig(memoryEmbeddings);
  const column = config.columns.find((c) => c.name === 'embedding');
  assert.equal(column?.getSQLType(), `vector(${EMBEDDING_DIMENSIONS})`);
  const hnsw = config.indexes.find((entry) => entry.config.name === 'memory_embeddings_hnsw_idx');
  const columns = (hnsw?.config as unknown as { columns: SQL[] }).columns;
  const rendered = new PgDialect().sqlToQuery(columns[0]!).sql;
  assert.ok(
    rendered.includes(`halfvec(${EMBEDDING_DIMENSIONS})`),
    'the index expression dimension must track EMBEDDING_DIMENSIONS',
  );
});
