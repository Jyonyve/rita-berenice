import { createHash, randomUUID } from 'node:crypto';
import OpenAI from 'openai';
import { and, asc, cosineDistance, eq, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import { Metadata } from '@rita-berenice/shared/api';
import { getEmbeddingEnv } from '../config/env.js';
import { getDatabase } from '../db/postgresClient.js';
import { getEmbeddingStoragePhase } from '../db/embeddingColumnCapability.js';
import { memoryEmbeddings } from '../db/schema.js';
import { RagTraceContext, traceRagEvent } from '../util/ragTraceUtils.js';
import { utf8ByteLength } from '../util/tokenEstimateUtils.js';
import {
  createProviderEvidenceFetch,
  getProviderAttemptRecorder,
  recordProviderAttemptFailure,
  recordProviderAttemptMetadata,
  recordProviderAttemptRequest,
  recordProviderAttemptResponse,
  recordProviderAttemptStart,
  requireCapturedAttempt,
  getProviderEvidence,
  recordProviderRequest,
  recordProviderResponse,
  findReusableProviderResponse,
  providerTransportOutput,
  providerRouteEvidenceSchema,
  type ProviderTransportCapture,
  sanitizeProviderFailure,
} from './providerEvidence.js';

/**
 * The one canonical embedding model. There is no environment switch, no fallback and no
 * selectable list: retrieval filters on this exact string, so a second value could only ever
 * produce a server that silently matches no stored rows.
 */
export const EMBEDDING_MODEL = 'text-embedding-3-large' as const;
export type EmbeddingModel = typeof EMBEDDING_MODEL;

/**
 * Native output width of `text-embedding-3-large`, requested at full width (no `dimensions`
 * truncation parameter is sent). The pgvector column is declared at the same width.
 */
export const NATIVE_EMBEDDING_DIMENSIONS = 3072;

/**
 * Width of the pre-migration `embedding` column, and the width still authoritative during the
 * dual-write phase.
 *
 * `text-embedding-3-*` is a Matryoshka model whose `dimensions` parameter returns the leading N
 * values of the native vector, so this width is always a prefix of the native response and never
 * requires a second provider call.
 */
export const LEGACY_EMBEDDING_DIMENSIONS = 1536;

/** The width the provider is called at. One width, one paid call, for every storage phase. */
export const EMBEDDING_DIMENSIONS = NATIVE_EMBEDDING_DIMENSIONS;

/**
 * Written to every row the server produces. Rows carrying a lower version predate the native-width
 * switch and are the resumable work queue for the one-time re-embedding.
 */
export const EMBEDDING_VERSION = 2;

/**
 * Type modifiers for the two column casts, as SQL literals rather than bound parameters.
 *
 * PostgreSQL requires a type modifier to be a simple constant: `::halfvec($1)` is rejected with
 * "type modifiers must be simple constants or identifiers". These widths are compile-time constants,
 * so they are inlined instead of parameterised, which is also what the index DDL in migration 0016
 * does and what the search expression has to match to reach that index.
 *
 * Both the dual-phase write and the native-phase read were affected, and neither was caught by a unit
 * test: the unit test only matched the source text, and the pgvector integration test hand-wrote its
 * own EXPLAIN with literal `::halfvec(3072)` rather than executing the SQL this module builds. That
 * gap is closed by `embeddingUpgrade.integration.test.ts`, which now runs the built statements.
 */
export const LEGACY_VECTOR_TYPE = sql.raw(`vector(${LEGACY_EMBEDDING_DIMENSIONS})`);
export const NATIVE_VECTOR_TYPE = sql.raw(`vector(${NATIVE_EMBEDDING_DIMENSIONS})`);
export const NATIVE_HALFVEC_TYPE = sql.raw(`halfvec(${NATIVE_EMBEDDING_DIMENSIONS})`);

/**
 * UTF-8 byte ceiling for one derived embedding chunk. The configured embedding models publish an
 * 8,191-token input limit; a token can never span fewer than one UTF-8 byte, so bounding the
 * chunk in bytes at that same number can never exceed the provider's token limit. Overlap is a
 * byte budget for the same reason. Existing rows were chunked by token count and are left as
 * they are; only newly derived chunks use these byte limits.
 */
export const EMBEDDING_CHUNK_MAX_BYTES = 8_191;
export const EMBEDDING_CHUNK_OVERLAP_BYTES = 300;

export type MemorySourceType = 'chat' | 'lore' | 'history' | 'recap' | 'document';

export interface MemorySearchScope {
  sourceType: MemorySourceType | MemorySourceType[];
  userId?: string;
  characterId?: string;
  sessionId?: string;
  sourceIds?: string[];
  excludeSourceIds?: string[];
}

export interface MemorySearchResult {
  sourceType: MemorySourceType;
  sourceId: string;
  content: string;
  metadata: Metadata;
  distance: number;
}

export type MemorySearchCandidate = Pick<MemorySearchResult, 'sourceType' | 'sourceId' | 'distance'>;

export interface MemoryKeywordSearchResult {
  sourceId: string;
  hitScore: number;
}

export interface ReplaceMemoryEmbeddingInput {
  sourceType: MemorySourceType;
  sourceId: string;
  expectedSourceUpdatedAt?: string;
  contentType?: string;
  userId: string;
  characterId?: string;
  sessionId?: string;
  content: string;
  metadata?: Metadata;
}

/** Apply the shared provider-input contract to every searchable source, not only chat turns. */
export const splitMemoryEmbeddingSource = (_sourceType: MemorySourceType, content: string): string[] =>
  splitEmbeddingContent(content);

export type QueryEmbeddingCache = Map<string, Promise<number[]>>;
type QueryEmbedder = (input: string) => Promise<number[]>;

export const buildMemorySearchCandidateProjection = (distance: ReturnType<typeof cosineDistance>) => ({
  sourceType: memoryEmbeddings.sourceType,
  sourceId: memoryEmbeddings.sourceId,
  distance: sql<number>`${distance}`,
});

let openai: OpenAI | undefined;
let evidenceOpenai: OpenAI | undefined;

const getOpenAI = (capture?: ProviderTransportCapture) => {
  if (capture && getProviderAttemptRecorder())
    return new OpenAI({
      apiKey: getEmbeddingEnv().OPENAI_API_KEY,
      maxRetries: 0,
      fetch: createProviderEvidenceFetch(capture),
    });
  if (getProviderEvidence()) {
    if (capture)
      return new OpenAI({
        apiKey: getEmbeddingEnv().OPENAI_API_KEY,
        maxRetries: 0,
        fetch: createProviderEvidenceFetch(capture),
      });
    evidenceOpenai ??= new OpenAI({ apiKey: getEmbeddingEnv().OPENAI_API_KEY, maxRetries: 0 });
    return evidenceOpenai;
  }
  openai ??= new OpenAI({ apiKey: getEmbeddingEnv().OPENAI_API_KEY });
  return openai;
};

export const getConfiguredEmbeddingModel = (): EmbeddingModel => EMBEDDING_MODEL;

export interface EmbeddingUsage {
  promptTokens: number;
  totalTokens: number;
}

export const createEmbeddingVectors = async (
  inputs: string[],
  onUsage?: (usage: EmbeddingUsage) => void,
): Promise<number[][]> => {
  if (inputs.length === 0) return [];
  // No `dimensions` parameter: the model's native width is requested in full.
  const request = {
    model: EMBEDDING_MODEL,
    input: inputs,
    encoding_format: 'float' as const,
  };
  let response: Awaited<ReturnType<OpenAI['embeddings']['create']>>;
  const attemptRecorder = getProviderAttemptRecorder();
  const endpoint = `${(process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/u, '')}/embeddings`;
  const routeMetadata = providerRouteEvidenceSchema.parse({
    requestedPlatform: 'direct',
    requestedProvider: 'openai',
    requestedModel: EMBEDDING_MODEL,
    requestedEndpoint: endpoint,
    effectivePlatform: 'direct',
    effectiveProvider: 'openai',
    effectiveModel: EMBEDDING_MODEL,
    effectiveEndpoint: endpoint,
  });
  const requestEvidence = { provider: 'openai', model: EMBEDDING_MODEL, input: request, routeMetadata };
  const saved = getProviderEvidence() ? await findReusableProviderResponse(requestEvidence) : null;
  if (saved?.rejected === true)
    throw new Error(
      `Saved embedding provider request was rejected for ${EMBEDDING_MODEL}; review evidence before retrying.`,
    );
  if (saved && (saved.rejected !== false || !saved.rawOutput || typeof saved.rawOutput !== 'object'))
    throw new Error(
      `Saved embedding provider response is malformed for ${EMBEDDING_MODEL}; refusing another paid call.`,
    );
  if (saved?.rejected === false && saved.rawOutput && typeof saved.rawOutput === 'object') {
    response = saved.rawOutput as Awaited<ReturnType<OpenAI['embeddings']['create']>>;
  } else {
    const evidenceCallId = getProviderEvidence() ? await recordProviderRequest(requestEvidence) : undefined;
    if (getProviderEvidence() && !evidenceCallId)
      throw new Error('Embedding provider request was not durably recorded; refusing provider dispatch.');
    const transportCapture: ProviderTransportCapture | undefined =
      getProviderEvidence() || attemptRecorder ? { callId: evidenceCallId } : undefined;
    if (attemptRecorder && transportCapture) {
      transportCapture.persistRequest = async (capture) => {
        const attemptId = await recordProviderAttemptStart({
          provider: 'openai',
          model: EMBEDDING_MODEL,
          url: capture.requestUrl,
          method: capture.requestMethod,
          contentType: capture.requestContentType,
        });
        capture.attemptId = attemptId;
        await recordProviderAttemptRequest(attemptId, capture);
      };
      transportCapture.persistResponse = async (capture) => {
        if (!capture.attemptId) throw new Error('Embedding response has no durable provider attempt id.');
        await recordProviderAttemptResponse(capture.attemptId, capture);
      };
    }
    try {
      response = await getOpenAI(transportCapture).embeddings.create(request);
    } catch (error) {
      if (attemptRecorder && transportCapture?.attemptId)
        await recordProviderAttemptFailure(transportCapture.attemptId, error);
      if (getProviderEvidence())
        await recordProviderResponse(
          {
            provider: 'openai',
            model: EMBEDDING_MODEL,
            rejected: true,
            rawFailure: sanitizeProviderFailure(error),
            actualInputTokens: null,
            actualTotalTokens: null,
            actualCostUsd: null,
            costAvailabilityReason: 'provider did not return usage or billing data for this failed request',
            error: error instanceof Error ? error.message : String(error),
            ...providerTransportOutput(transportCapture ?? {}),
          },
          evidenceCallId,
        );
      throw error;
    }
    if (attemptRecorder) {
      const attemptId = requireCapturedAttempt(transportCapture);
      if (attemptId)
        await recordProviderAttemptMetadata(attemptId, { requestId: response._request_id, usage: response.usage });
    }
    if (getProviderEvidence())
      await recordProviderResponse(
        {
          provider: 'openai',
          model: EMBEDDING_MODEL,
          rejected: false,
          rawOutput: response,
          usage: response.usage,
          requestId:
            (response as { id?: string; request_id?: string; _request_id?: string }).id ??
            (response as { request_id?: string }).request_id ??
            (response as { _request_id?: string })._request_id,
          actualInputTokens: response.usage?.prompt_tokens ?? null,
          actualTotalTokens: response.usage?.total_tokens ?? null,
          actualCostUsd: null,
          costAvailabilityReason: 'provider billing data is unavailable in this SDK response',
          ...providerTransportOutput(transportCapture ?? {}),
        },
        evidenceCallId,
      );
  }
  if (response.data.length !== inputs.length) {
    throw new Error(
      `Embedding model '${EMBEDDING_MODEL}' returned ${response.data.length} vectors for ${inputs.length} inputs.`,
    );
  }
  onUsage?.({
    promptTokens: response.usage?.prompt_tokens ?? 0,
    totalTokens: response.usage?.total_tokens ?? 0,
  });
  return [...response.data]
    .sort((left, right) => left.index - right.index)
    .map(({ embedding }, index) => {
      if (embedding.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(
          `Embedding model '${EMBEDDING_MODEL}' returned ${embedding.length} dimensions for input ${index}; expected ${EMBEDDING_DIMENSIONS}.`,
        );
      }
      return embedding;
    });
};

export const createEmbeddingVector = async (input: string): Promise<number[]> =>
  (await createEmbeddingVectors([input]))[0];

/**
 * Per-code-point UTF-8 byte lengths plus their running totals, so the byte length of the
 * code-point range `[start, end)` is `prefixBytes[end] - prefixBytes[start]`. `Array.from`
 * iterates by Unicode code point, so astral-plane characters and surrogate pairs stay intact and
 * a boundary can never land inside a multi-byte character.
 */
const measureCodePointBytes = (content: string): { characters: string[]; prefixBytes: number[] } => {
  const characters = Array.from(content);
  const prefixBytes = new Array<number>(characters.length + 1);
  prefixBytes[0] = 0;
  for (let index = 0; index < characters.length; index += 1) {
    prefixBytes[index + 1] = prefixBytes[index] + utf8ByteLength(characters[index]);
  }
  return { characters, prefixBytes };
};

/**
 * Pulls a chunk end back to the nearest paragraph, sentence, or whitespace boundary between
 * `start` and `end` so chunks prefer natural breaks. It never searches closer than half the
 * candidate chunk, so a single very long word or sentence still splits at the byte ceiling.
 */
const findNaturalChunkEnd = (characters: string[], start: number, end: number): number => {
  const lowerBound = start + Math.max(1, Math.floor((end - start) / 2));
  for (let index = end; index > lowerBound; index -= 1) {
    const previous = characters[index - 1];
    if (
      previous === '\n' ||
      previous === ' ' ||
      previous === '\t' ||
      previous === '.' ||
      previous === '!' ||
      previous === '?'
    ) {
      return index;
    }
  }
  return end;
};

/**
 * Splits derived embedding input without changing the authoritative source record.
 *
 * Chunks are bounded by UTF-8 byte length, not an exact tokenizer, so the same conservative
 * policy holds for every provider. Boundaries follow code-point and preferred paragraph/sentence
 * breaks, so no chunk introduces a replacement character, and consecutive chunks overlap by at
 * most `overlapBytes`. This changes derived chunk boundaries and counts for newly embedded
 * content; it never touches or re-derives existing stored embedding rows by itself.
 */
export const splitEmbeddingContent = (
  content: string,
  maxBytes: number = EMBEDDING_CHUNK_MAX_BYTES,
  overlapBytes: number = EMBEDDING_CHUNK_OVERLAP_BYTES,
): string[] => {
  if (!content) return [];
  if (maxBytes <= 0 || overlapBytes < 0 || overlapBytes >= maxBytes) {
    throw new Error('Embedding chunk byte limits are invalid.');
  }

  if (utf8ByteLength(content) <= maxBytes) return [content];

  const { characters, prefixBytes } = measureCodePointBytes(content);
  const byteLengthOfRange = (start: number, end: number): number => prefixBytes[end] - prefixBytes[start];
  const chunks: string[] = [];
  let start = 0;
  let previousEnd = 0;
  while (start < characters.length) {
    // Largest code-point end whose UTF-8 byte length still fits the ceiling.
    let low = start + 1;
    let high = characters.length;
    let end = low;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (byteLengthOfRange(start, middle) <= maxBytes) {
        end = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }

    end = findNaturalChunkEnd(characters, start, end);
    if (byteLengthOfRange(start, end) > maxBytes) {
      throw new Error('Unable to create a byte-bounded embedding chunk.');
    }

    if (end <= previousEnd) {
      // Only reachable when the overlap is a large fraction of the ceiling and the next code
      // point is multi-byte: the boundary offers no new code points. Resume at the previous
      // boundary instead of emitting a duplicate suffix, which keeps the loop advancing.
      start = previousEnd;
      continue;
    }

    chunks.push(characters.slice(start, end).join(''));
    previousEnd = end;
    if (end === characters.length) break;

    // Largest overlap tail (bounded by overlapBytes) becomes the next chunk's start. The
    // Math.max guarantees forward progress even when the tail byte length rounds to zero.
    let overlapLow = start;
    let overlapHigh = end - 1;
    let nextStart = end;
    while (overlapLow <= overlapHigh) {
      const middle = Math.floor((overlapLow + overlapHigh) / 2);
      if (byteLengthOfRange(middle, end) <= overlapBytes) {
        nextStart = middle;
        overlapHigh = middle - 1;
      } else {
        overlapLow = middle + 1;
      }
    }
    start = Math.max(nextStart, start + 1);
  }
  return chunks;
};

export const createQueryEmbeddingCache = (): QueryEmbeddingCache => new Map();

export const resolveQueryEmbedding = (
  queryText: string,
  cache: QueryEmbeddingCache,
  embedder: QueryEmbedder = createEmbeddingVector,
): Promise<number[]> => {
  const cached = cache.get(queryText);
  if (cached) return cached;

  const pending = embedder(queryText).catch((error) => {
    if (cache.get(queryText) === pending) cache.delete(queryText);
    throw error;
  });
  cache.set(queryText, pending);
  return pending;
};

export type EmbeddingTransaction = Parameters<Parameters<ReturnType<typeof getDatabase>['transaction']>[0]>[0];
const sourceTables = {
  chat: ['chat_turns', 'chat_turn_id'],
  lore: ['lores', 'lore_id'],
  history: ['histories', 'history_id'],
  recap: ['recaps', 'recap_id'],
  document: ['documents', 'document_id'],
} as const;
export const lockCurrentEmbeddingSource = async (
  tx: EmbeddingTransaction,
  input: ReplaceMemoryEmbeddingInput,
): Promise<boolean> => {
  const [table, id] = sourceTables[input.sourceType];
  const eligibility =
    input.sourceType === 'lore'
      ? sql`retrieval_enabled = true`
      : input.sourceType === 'document'
        ? sql`retrieval_enabled = true and status = 'approved'`
        : input.sourceType === 'recap'
          ? sql`recap_type in ('recap','relationship') and data->>'type' in ('recap','relationship') and not (coalesce(data->'flagList', '[]'::jsonb) ? 'rofan_episode') and not (coalesce(data->'flagList', '[]'::jsonb) ? 'source_turns_invalidated')`
          : sql`true`;
  const version = input.expectedSourceUpdatedAt
    ? sql`updated_at = ${input.expectedSourceUpdatedAt}::timestamptz`
    : sql`true`;
  const source = await tx.execute(sql`select ${sql.identifier(id)} from ${sql.identifier(table)}
    where ${sql.identifier(id)} = ${input.sourceId} and user_id = ${input.userId} and ${version} and ${eligibility} for share`);
  return source.rows.length > 0;
};

export const replaceMemoryEmbedding = async (
  input: ReplaceMemoryEmbeddingInput,
  options?: { onEmbeddingUsage?: (usage: EmbeddingUsage) => void },
): Promise<void> => {
  const db = getDatabase();
  const contentHash = createHash('sha256').update(input.content).digest('hex');
  const embeddingModel = getConfiguredEmbeddingModel();
  // Every searchable source shares the same provider input ceiling. Keeping the source row
  // authoritative while deriving bounded chunks also preserves the common metadata/version path.
  const chunks = splitMemoryEmbeddingSource(input.sourceType, input.content);
  const reuseState = await db.transaction(async (tx) => {
    if (!(await lockCurrentEmbeddingSource(tx, input))) return 'skipped' as const;
    const existing = await tx.query.memoryEmbeddings.findMany({
      where: and(
        eq(memoryEmbeddings.sourceType, input.sourceType),
        eq(memoryEmbeddings.sourceId, input.sourceId),
        eq(memoryEmbeddings.active, true),
      ),
      columns: {
        embeddingId: true,
        metadata: true,
        content: true,
        contentHash: true,
        embeddingModel: true,
        embeddingVersion: true,
      },
    });
    const indexed = new Map<number, (typeof existing)[number]>();
    const valid =
      existing.length === chunks.length &&
      existing.every((row) => {
        const metadata = (row.metadata ?? {}) as Record<string, unknown>;
        const index = metadata?.embeddingChunkIndex;
        if (
          typeof index !== 'number' ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= chunks.length ||
          indexed.has(index) ||
          metadata.embeddingChunkCount !== chunks.length ||
          row.content !== chunks[index] ||
          row.contentHash !== contentHash ||
          row.embeddingModel !== embeddingModel ||
          row.embeddingVersion !== EMBEDDING_VERSION
        )
          return false;
        indexed.set(index, row);
        return true;
      });
    if (!valid) return 'regenerate' as const;
    const rowsByChunkIndex = [...indexed.entries()].sort(([a], [b]) => a - b).map(([, row]) => row);
    const now = new Date().toISOString();
    await Promise.all(
      rowsByChunkIndex.map((row, chunkIndex) =>
        tx
          .update(memoryEmbeddings)
          .set({
            contentType:
              chunks.length > 1 ? `${input.contentType ?? 'primary'}-chunk` : (input.contentType ?? 'primary'),
            userId: input.userId,
            characterId: input.characterId,
            sessionId: input.sessionId,
            metadata: {
              ...(input.metadata ?? {}),
              embeddingChunkIndex: chunkIndex,
              embeddingChunkCount: chunks.length,
              authoritativeContentLength: input.content.length,
            },
            updatedAt: now,
          })
          .where(eq(memoryEmbeddings.embeddingId, row.embeddingId)),
      ),
    );
    return 'reused' as const;
  });
  if (reuseState !== 'regenerate') return;

  const vectors = await createEmbeddingVectors(chunks, options?.onEmbeddingUsage);
  const now = new Date().toISOString();
  // One paid call, always at native width. `text-embedding-3-*` is a Matryoshka model: its
  // `dimensions` parameter returns the *leading* N dimensions of the native vector, so the legacy
  // 1536 embedding is exactly the first 1536 values of this response. Truncating locally is
  // therefore equivalent to asking the provider for 1536, and it means the dual-write phase costs
  // exactly one request per chunk - never two.
  const phase = await getEmbeddingStoragePhase();
  const stored = phase === 'native' ? vectors : vectors.map((vector) => vector.slice(0, LEGACY_EMBEDDING_DIMENSIONS));
  const native = phase === 'dual' ? vectors : undefined;
  await db.transaction(async (tx) => {
    if (!(await lockCurrentEmbeddingSource(tx, input))) return;
    await tx
      .update(memoryEmbeddings)
      .set({ active: false, updatedAt: now })
      .where(and(eq(memoryEmbeddings.sourceType, input.sourceType), eq(memoryEmbeddings.sourceId, input.sourceId)));
    const rows = chunks.map((chunk, chunkIndex) => ({
      embeddingId: randomUUID(),
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      contentType: chunks.length > 1 ? `${input.contentType ?? 'primary'}-chunk` : (input.contentType ?? 'primary'),
      userId: input.userId,
      characterId: input.characterId,
      sessionId: input.sessionId,
      content: chunk,
      contentHash,
      embeddingModel,
      embeddingVersion: EMBEDDING_VERSION,
      embedding: stored[chunkIndex],
      metadata: {
        ...(input.metadata ?? {}),
        embeddingChunkIndex: chunkIndex,
        embeddingChunkCount: chunks.length,
        authoritativeContentLength: input.content.length,
      },
      active: true,
      createdAt: now,
      updatedAt: now,
    }));
    if (phase === 'dual') {
      // The native column exists (0015 applied) but is not yet authoritative, so it is written
      // alongside the legacy one and the backfill treats any remaining NULL as pending work.
      // `embedding_native` is absent pre-0015 and gone post-0016, which is why this is raw SQL
      // behind a phase check rather than a Drizzle column on every write path.
      const dualRows = rows.map((row, index) => ({
        embedding_id: row.embeddingId,
        source_type: row.sourceType,
        source_id: row.sourceId,
        content_type: row.contentType,
        user_id: row.userId,
        character_id: row.characterId,
        session_id: row.sessionId ?? null,
        content: row.content,
        content_hash: row.contentHash,
        embedding_model: row.embeddingModel,
        embedding_version: row.embeddingVersion,
        embedding: `[${stored[index]!.join(',')}]`,
        native: `[${vectors[index]!.join(',')}]`,
        metadata: row.metadata ?? null,
        active: row.active,
        created_at: row.createdAt,
        updated_at: row.updatedAt,
      }));
      await tx.execute(sql`
        insert into memory_embeddings (
          embedding_id, source_type, source_id, content_type, user_id, character_id, session_id,
          content, content_hash, embedding_model, embedding_version, embedding, embedding_native,
          metadata, active, created_at, updated_at
        )
        select
          v.embedding_id, v.source_type, v.source_id, v.content_type, v.user_id, v.character_id,
          v.session_id, v.content, v.content_hash, v.embedding_model, v.embedding_version,
          v.embedding::${LEGACY_VECTOR_TYPE}, v.native::${NATIVE_VECTOR_TYPE},
          v.metadata, v.active, v.created_at, v.updated_at
        from jsonb_to_recordset(${JSON.stringify(dualRows)}::jsonb) as v(
          embedding_id text, source_type text, source_id text, content_type text, user_id text,
          character_id text, session_id text, content text, content_hash text, embedding_model text,
          embedding_version integer, embedding text, native text, metadata jsonb, active boolean,
          created_at timestamptz, updated_at timestamptz
        )
      `);
      return;
    }
    await tx.insert(memoryEmbeddings).values(rows);
  });
};

export const deleteMemoryEmbeddings = async (
  sourceType: MemorySourceType,
  sourceId: string,
  tx?: EmbeddingTransaction,
): Promise<void> => {
  const db = tx ?? getDatabase();
  await db
    .delete(memoryEmbeddings)
    .where(and(eq(memoryEmbeddings.sourceType, sourceType), eq(memoryEmbeddings.sourceId, sourceId)));
};

export const searchMemoryEmbeddings = async (
  queryTexts: string[],
  scope: MemorySearchScope,
  limit = 10,
  queryEmbeddingCache: QueryEmbeddingCache = createQueryEmbeddingCache(),
  ragTraceContext?: RagTraceContext,
): Promise<MemorySearchResult[]> => {
  return (await searchMemoryEmbeddingRows(
    queryTexts,
    scope,
    limit,
    queryEmbeddingCache,
    ragTraceContext,
    true,
  )) as MemorySearchResult[];
};

/**
 * Ranks authoritative source IDs without transferring embedding document text or metadata.
 * Callers must rehydrate only the selected IDs from their PostgreSQL source table.
 */
export const searchMemoryEmbeddingCandidates = async (
  queryTexts: string[],
  scope: MemorySearchScope,
  limit = 10,
  queryEmbeddingCache: QueryEmbeddingCache = createQueryEmbeddingCache(),
  ragTraceContext?: RagTraceContext,
): Promise<MemorySearchCandidate[]> => {
  return (await searchMemoryEmbeddingRows(
    queryTexts,
    scope,
    limit,
    queryEmbeddingCache,
    ragTraceContext,
    false,
  )) as MemorySearchCandidate[];
};

interface RankedCandidateLike {
  sourceType: MemorySourceType;
  sourceId: string;
  distance: number;
}

/**
 * Runs one independent unit of per-query work for every query text concurrently and
 * resolves the results in query-index order.
 *
 * The mapping callback runs synchronously in order for every text, so cache checks and
 * insertions inside (see resolveQueryEmbedding) keep their sequential sharing semantics
 * while the awaited embedding and vector-search I/O overlaps. Rejection propagates like
 * Promise.all: one failing query fails the batch, and the caller (memoryEngine recall)
 * then falls back to recent-turns-only memory exactly as before.
 */
export const mapQueriesConcurrently = async <T>(
  queryTexts: string[],
  runOne: (queryText: string, queryIndex: number) => Promise<T>,
): Promise<T[]> => Promise.all(queryTexts.map((queryText, queryIndex) => runOne(queryText, queryIndex)));

/**
 * Merges per-query ranked rows into one best-distance-per-source list.
 *
 * Extracted as a pure helper so concurrency changes stay provably equivalent: merging
 * in query-index order with a keep-the-minimum rule is order-deterministic, and ties
 * keep the earliest query's row exactly as the previous sequential loop did.
 */
export const mergeRankedCandidates = <T extends RankedCandidateLike>(perQueryRows: T[][], limit: number): T[] => {
  const bestBySource = new Map<string, T>();
  for (const rows of perQueryRows) {
    for (const row of rows) {
      const sourceKey = `${row.sourceType}:${row.sourceId}`;
      const current = bestBySource.get(sourceKey);
      if (!current || row.distance < current.distance) bestBySource.set(sourceKey, row);
    }
  }
  return [...bestBySource.values()].sort((a, b) => a.distance - b.distance).slice(0, limit);
};

const searchMemoryEmbeddingRows = async (
  queryTexts: string[],
  scope: MemorySearchScope,
  limit: number,
  queryEmbeddingCache: QueryEmbeddingCache,
  ragTraceContext: RagTraceContext | undefined,
  includePayload: boolean,
): Promise<Array<MemorySearchResult | MemorySearchCandidate>> => {
  if (queryTexts.length === 0) return [];
  const db = getDatabase();
  const embeddingModel = getConfiguredEmbeddingModel();

  // Each query's embedding resolution plus vector search is independent, so they run
  // concurrently via mapQueriesConcurrently. The cache check and cache insertion inside
  // resolveQueryEmbedding both happen synchronously, and every worker starts
  // synchronously in index order, so identical query texts still share one embedder
  // call exactly as before. Merging and trace emission stay sequential in index order
  // below, preserving deterministic result ordering and observable trace order.
  const perQuery = await mapQueriesConcurrently(
    queryTexts,
    async (
      queryText,
      queryIndex,
    ): Promise<{
      queryIndex: number;
      queryText: string;
      embeddingReused: boolean;
      rows: Array<MemorySearchResult | MemorySearchCandidate>;
    }> => {
      const embeddingReused = queryEmbeddingCache.has(queryText);
      const nativeQueryEmbedding = await resolveQueryEmbedding(queryText, queryEmbeddingCache);
      // Retrieval follows the column that is actually authoritative, which is the whole point of the
      // phased migration: in `legacy` and `dual` the 1536 column and its plain HNSW index still serve
      // every row, so a partly-backfilled table never degrades recall. Only after 0016 renames the
      // native column into place does the search switch to the 3072 expression index.
      const phase = await getEmbeddingStoragePhase();
      let distance: SQL;
      if (phase === 'native') {
        // Must mirror the HNSW index expression exactly. pgvector cannot index a `vector` column above
        // 2000 dimensions, so the index is built over `embedding::halfvec(3072)`; ordering by the
        // uncast column would silently fall back to a sequential scan (measured ~2.3 s versus ~3 ms at
        // production volume). float32 stays at rest and only the index is float16.
        distance = sql<number>`${memoryEmbeddings.embedding}::${NATIVE_HALFVEC_TYPE} <=> ${`[${nativeQueryEmbedding.join(',')}]`}::${NATIVE_HALFVEC_TYPE}`;
      } else {
        // The legacy column is `vector(1536)` and the index on it is a plain column index, so the
        // comparison must stay in 1536 to match. The query vector is the leading 1536 values of the
        // same single paid response - no additional provider call.
        const legacyQueryEmbedding = nativeQueryEmbedding.slice(0, LEGACY_EMBEDDING_DIMENSIONS);
        distance = cosineDistance(memoryEmbeddings.embedding, legacyQueryEmbedding);
      }
      const sourceTypes = Array.isArray(scope.sourceType) ? scope.sourceType : [scope.sourceType];
      const conditions = [
        eligibleRecapEmbedding,
        sourceTypes.length === 1
          ? eq(memoryEmbeddings.sourceType, sourceTypes[0])
          : inArray(memoryEmbeddings.sourceType, sourceTypes),
        eq(memoryEmbeddings.active, true),
        eq(memoryEmbeddings.embeddingModel, embeddingModel),
      ];
      if (scope.userId) conditions.push(eq(memoryEmbeddings.userId, scope.userId));
      if (scope.characterId) conditions.push(eq(memoryEmbeddings.characterId, scope.characterId));
      if (scope.sessionId) conditions.push(eq(memoryEmbeddings.sessionId, scope.sessionId));
      if (scope.sourceIds?.length) conditions.push(inArray(memoryEmbeddings.sourceId, scope.sourceIds));
      if (scope.excludeSourceIds?.length)
        conditions.push(notInArray(memoryEmbeddings.sourceId, scope.excludeSourceIds));

      const fetched = includePayload
        ? await db
            .select({
              sourceType: memoryEmbeddings.sourceType,
              sourceId: memoryEmbeddings.sourceId,
              content: memoryEmbeddings.content,
              metadata: memoryEmbeddings.metadata,
              distance: sql<number>`${distance}`,
            })
            .from(memoryEmbeddings)
            .where(and(...conditions))
            .orderBy(asc(distance))
            .limit(Math.min(limit * 3, 50))
        : await db
            .select(buildMemorySearchCandidateProjection(distance))
            .from(memoryEmbeddings)
            .where(and(...conditions))
            .orderBy(asc(distance))
            .limit(Math.min(limit * 3, 50));

      const rows: Array<MemorySearchResult | MemorySearchCandidate> = fetched.map((row) =>
        includePayload
          ? (() => {
              const payloadRow = row as {
                sourceType: string;
                sourceId: string;
                content: string;
                metadata: unknown;
                distance: number;
              };
              return {
                ...payloadRow,
                sourceType: payloadRow.sourceType as MemorySourceType,
                metadata: payloadRow.metadata as Metadata,
              };
            })()
          : {
              sourceType: row.sourceType as MemorySourceType,
              sourceId: row.sourceId,
              distance: row.distance,
            },
      );
      return { queryIndex, queryText, embeddingReused, rows };
    },
  );

  const perQueryRows: Array<Array<MemorySearchResult | MemorySearchCandidate>> = [];
  for (const { queryIndex, queryText, embeddingReused, rows } of perQuery) {
    if (ragTraceContext) {
      traceRagEvent(ragTraceContext, 'search.results', {
        queryIndex,
        queryText,
        embeddingReused,
        embeddingModel,
        sourceTypes: Array.isArray(scope.sourceType) ? scope.sourceType : [scope.sourceType],
        limit,
        scope: {
          hasUserScope: Boolean(scope.userId),
          hasCharacterScope: Boolean(scope.characterId),
          hasSessionScope: Boolean(scope.sessionId),
          sourceIdCount: scope.sourceIds?.length ?? 0,
          excludedSourceIdCount: scope.excludeSourceIds?.length ?? 0,
        },
        results: rows.map((row, rank) => ({
          rank: rank + 1,
          sourceType: row.sourceType,
          sourceId: row.sourceId,
          distance: row.distance,
        })),
      });
    }
    perQueryRows.push(rows);
  }

  const selected = mergeRankedCandidates(perQueryRows, limit);
  if (ragTraceContext) {
    traceRagEvent(ragTraceContext, 'search.complete', {
      sourceTypes: Array.isArray(scope.sourceType) ? scope.sourceType : [scope.sourceType],
      queryCount: queryTexts.length,
      selected: selected.map((result, rank) => ({
        rank: rank + 1,
        sourceType: result.sourceType,
        sourceId: result.sourceId,
        distance: result.distance,
      })),
    });
  }
  return selected;
};

/**
 * Builds the deterministic chat/lore/history/recap keyword search SQL.
 *
 * The keyword predicate is expressed as `having max(hit_score) > 0` instead of a WHERE
 * `or(position(...) > 0)`: for a source, `max(hit_score) > 0` is exactly "at least one keyword
 * matched", so the grouped rows, the best score, the order and the limit are identical while the
 * per-row keyword probes are evaluated once during the aggregate instead of twice (WHERE filter
 * plus aggregate). Pure and exported so the SQL shape and the equivalence are unit-testable.
 */
export const buildKeywordSearchSql = (
  keywords: string[],
  scope: Omit<MemorySearchScope, 'sourceType'> & { sourceType: MemorySourceType },
  // No model option: retrieval always matches the one canonical model.
  options: { excludeSourceIds?: string[]; limit?: number } = {},
): SQL | null => {
  const normalizedKeywords = [...new Set(keywords.map((keyword) => keyword.toLowerCase().trim()))]
    .filter((keyword) => keyword.length >= 2)
    .slice(0, 25);
  if (!normalizedKeywords.length) return null;

  const hitScore = sql<number>`${sql.join(
    normalizedKeywords.map(
      (keyword) => sql`case when position(${keyword} in lower(${memoryEmbeddings.content})) > 0 then 1 else 0 end`,
    ),
    sql` + `,
  )}`;

  const conditions = [
    eligibleRecapEmbedding,
    eq(memoryEmbeddings.sourceType, scope.sourceType),
    eq(memoryEmbeddings.active, true),
    eq(memoryEmbeddings.embeddingModel, EMBEDDING_MODEL),
  ];
  if (scope.userId) conditions.push(eq(memoryEmbeddings.userId, scope.userId));
  if (scope.characterId) conditions.push(eq(memoryEmbeddings.characterId, scope.characterId));
  if (scope.sessionId) conditions.push(eq(memoryEmbeddings.sessionId, scope.sessionId));
  if (scope.sourceIds?.length) conditions.push(inArray(memoryEmbeddings.sourceId, scope.sourceIds));
  if (options.excludeSourceIds?.length) {
    conditions.push(notInArray(memoryEmbeddings.sourceId, options.excludeSourceIds));
  }

  const bestHitScore = sql<number>`max(${hitScore})`;
  return sql`select ${memoryEmbeddings.sourceId} as "sourceId", ${bestHitScore} as "hitScore"
    from ${memoryEmbeddings}
    where ${and(...conditions)}
    group by ${memoryEmbeddings.sourceId}
    having ${bestHitScore} > 0
    order by ${bestHitScore} desc, length(${memoryEmbeddings.sourceId}) asc, ${memoryEmbeddings.sourceId} asc
    limit ${options.limit ?? 100}`;
};

export const searchMemoryEmbeddingsByKeywords = async (
  keywords: string[],
  scope: Omit<MemorySearchScope, 'sourceType'> & { sourceType: MemorySourceType },
  options: { excludeSourceIds?: string[]; limit?: number } = {},
): Promise<MemoryKeywordSearchResult[]> => {
  const query = buildKeywordSearchSql(keywords, scope, options);
  if (!query) return [];
  const result = (await getDatabase().execute(query)) as unknown as { rows?: MemoryKeywordSearchResult[] };
  return result.rows ?? (result as unknown as MemoryKeywordSearchResult[]) ?? [];
};

const eligibleRecapEmbedding = sql`(${memoryEmbeddings.sourceType} <> 'recap' or exists (select 1 from recaps r where r.recap_id=${memoryEmbeddings.sourceId} and r.recap_type in ('recap','relationship') and r.data->>'type' in ('recap','relationship') and not (coalesce(r.data->'flagList','[]'::jsonb) ? 'rofan_episode')))`;
