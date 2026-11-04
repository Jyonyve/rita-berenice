import { sql } from 'drizzle-orm';
import { getDatabase } from './postgresClient.js';

/**
 * Which physical shape `memory_embeddings` is currently in.
 *
 * The native-width migration spans three schema states, and the application has to behave
 * correctly in all of them because the schema and the deployed code do not change in the same
 * instant. Reading or writing the wrong column width is a hard PostgreSQL error, not a degradation,
 * so this is derived from the live database rather than from a constant.
 *
 *  - `legacy` - pre-0015. `embedding` is `vector(1536)`, no `embedding_native`. Search and write
 *    the 1536 column only.
 *  - `dual` - post-0015, pre-0016. `embedding` is still `vector(1536)` and `embedding_native`
 *    exists as nullable `vector(3072)`. Search still reads the 1536 column, so retrieval is
 *    unchanged and never hits a partly-filled column; writes populate both.
 *  - `native` - post-0016. `embedding` has been renamed from `embedding_native` and is
 *    `vector(3072)`, with the HNSW index built over a `halfvec(3072)` expression. Search and write
 *    the 3072 column only.
 */
export type EmbeddingStoragePhase = 'legacy' | 'dual' | 'native';

/** The width of the `embedding` column, and whether `embedding_native` exists alongside it. */
export interface EmbeddingColumnShape {
  /** Declared vector width of `embedding`. 1536 before the cutover, 3072 after it. */
  legacyWidth: number;
  hasNativeColumn: boolean;
}

/**
 * Derive the phase from the live column shape. Pure, so the whole matrix is unit-testable without a
 * database.
 *
 * The `native` case is keyed on the *width* rather than on `embedding_native` being absent,
 * because 0016 removes that column in the same transaction that widens `embedding`; keying on width
 * is therefore correct both immediately after 0016 and at any later point.
 */
export const resolveEmbeddingStoragePhase = (shape: EmbeddingColumnShape): EmbeddingStoragePhase => {
  if (shape.legacyWidth >= 3072) return 'native';
  if (shape.hasNativeColumn) return 'dual';
  return 'legacy';
};

/**
 * The vector width the application must use against the authoritative column for a phase.
 *
 * `legacy` and `dual` are both 1536: the dual phase keeps serving retrieval from the old, complete
 * column, and only writes the native column alongside it. Only `native` is 3072. This is the value
 * search must use; the provider is always called at `NATIVE_EMBEDDING_DIMENSIONS` regardless, and the
 * narrower value is a local prefix of that response.
 */
export const phaseEmbeddingDimensions = (phase: EmbeddingStoragePhase): number => (phase === 'native' ? 3072 : 1536);

const VECTOR_WIDTH_CACHE = new Map<string, EmbeddingColumnShape>();

const readColumnShape = async (): Promise<EmbeddingColumnShape> => {
  const result = await getDatabase().execute(sql`
    select
      (
        select atttypmod
        from pg_attribute
        where attrelid = 'memory_embeddings'::regclass
          and attname = 'embedding'
          and not attisdropped
          and atttypid = 'vector'::regtype
      ) as legacy_width,
      (
        select count(*)::int
        from information_schema.columns
        where table_schema = 'public'
          and table_name = 'memory_embeddings'
          and column_name = 'embedding_native'
      ) > 0 as has_native
  `);
  const row = (result.rows ?? [])[0] as { legacy_width: number | null; has_native: boolean | null } | undefined;
  if (!row || row.legacy_width == null) {
    throw new Error('[embedding] Could not determine the vector width of memory_embeddings.embedding.');
  }
  // pgvector stores the declared width in `atttypmod`.
  return { legacyWidth: Number(row.legacy_width), hasNativeColumn: Boolean(row.has_native) };
};

/**
 * The current phase, cached per database URL.
 *
 * Cached because it is consulted on the read and write hot path but can only change when a
 * migration runs, and a migration is a deployment event that restarts the process. The cache is
 * keyed by connection so tests against different databases do not share an answer.
 */
export const getEmbeddingStoragePhase = async (): Promise<EmbeddingStoragePhase> => {
  const key = process.env.DATABASE_URL ?? 'default';
  const cached = VECTOR_WIDTH_CACHE.get(key);
  if (cached) return resolveEmbeddingStoragePhase(cached);

  const shape = await readColumnShape();
  VECTOR_WIDTH_CACHE.set(key, shape);
  return resolveEmbeddingStoragePhase(shape);
};

/** Test seam: drop the cached shape so the next call re-probes. */
export const resetEmbeddingStoragePhaseCache = (): void => {
  VECTOR_WIDTH_CACHE.clear();
};
