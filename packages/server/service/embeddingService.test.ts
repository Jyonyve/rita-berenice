import OpenAI from 'openai';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  buildKeywordSearchSql,
  createEmbeddingVectors,
  createQueryEmbeddingCache,
  EMBEDDING_CHUNK_MAX_BYTES,
  EMBEDDING_CHUNK_OVERLAP_BYTES,
  mapQueriesConcurrently,
  mergeRankedCandidates,
  resolveQueryEmbedding,
  splitEmbeddingContent,
} from './embeddingService.js';
import {
  findReusableProviderResponse,
  ProviderEvidencePersistenceError,
  recordProviderRequest,
  recordProviderResponse,
  withProviderEvidence,
} from './providerEvidence.js';

const REPLACEMENT_CHARACTER = '\uFFFD';
const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');
const assertBoundedWithoutReplacementCharacters = (chunks: string[], ceiling: number): void => {
  for (const chunk of chunks) {
    assert.ok(byteLength(chunk) <= ceiling, `chunk of ${byteLength(chunk)} bytes exceeds ${ceiling}`);
    assert.equal(chunk.includes(REPLACEMENT_CHARACTER), false, 'chunk introduced a replacement character');
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(chunk), false);
  }
};

test('embedding provider evidence captures the request and raw response, and gates dispatch', async (t) => {
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-only-not-a-real-key';
  const folder = await mkdtemp(join(tmpdir(), 'embedding-evidence-'));
  const evidencePath = join(folder, 'provider.jsonl');
  const rawResponse = {
    object: 'list',
    id: 'resp_fixture_123',
    data: [{ object: 'embedding', embedding: Array(3072).fill(0), index: 0 }],
    model: 'text-embedding-3-large',
    usage: { prompt_tokens: 3, total_tokens: 3 },
  };
  const provider = t.mock.method(OpenAI.Embeddings.prototype, 'create', async () => rawResponse as never);
  try {
    await withProviderEvidence(
      { path: evidencePath, runId: 'test-run', purpose: 'embedding-evidence-test' },
      async () => {
        const vectors = await createEmbeddingVectors(['authoritative source']);
        assert.equal(vectors[0]!.length, 3072);
      },
    );
    const records = (await readFile(evidencePath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 2);
    assert.deepEqual(records[0]!.input.input.input, ['authoritative source']);
    assert.deepEqual(records[1]!.output.rawOutput, rawResponse);
    assert.equal(records[1]!.output.requestId, 'resp_fixture_123');
    assert.equal(provider.mock.callCount(), 1);

    const resumed = await withProviderEvidence(
      { path: evidencePath, runId: 'test-run', purpose: 'embedding-evidence-test' },
      () => createEmbeddingVectors(['authoritative source']),
    );
    assert.deepEqual(resumed[0], Array(3072).fill(0));
    assert.equal(provider.mock.callCount(), 1, 'durable paid output is reused before a second provider call');

    await assert.rejects(
      withProviderEvidence({ path: folder, runId: 'blocked-run', purpose: 'blocked-embedding-evidence-test' }, () =>
        createEmbeddingVectors(['must not dispatch']),
      ),
      /Provider evidence persistence failed/u,
    );
    assert.equal(provider.mock.callCount(), 1);
  } finally {
    provider.mock.restore();
    await rm(folder, { recursive: true, force: true });
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
});

test('an evidence request without a durable response refuses a possibly paid retry', async (t) => {
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-only-not-a-real-key';
  const folder = await mkdtemp(join(tmpdir(), 'embedding-unresolved-evidence-'));
  const evidencePath = join(folder, 'provider.jsonl');
  const provider = t.mock.method(OpenAI.Embeddings.prototype, 'create', async () => ({ data: [] }) as never);
  try {
    await assert.rejects(
      withProviderEvidence({ path: evidencePath, runId: 'unresolved-run', purpose: 'unresolved-test' }, async () => {
        const model = 'text-embedding-3-large';
        const input = { model, input: ['same request'], encoding_format: 'float' as const };
        const endpoint = `${(process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/u, '')}/embeddings`;
        const routeMetadata = {
          requestedPlatform: 'direct',
          requestedProvider: 'openai',
          requestedModel: model,
          requestedEndpoint: endpoint,
          effectivePlatform: 'direct',
          effectiveProvider: 'openai',
          effectiveModel: model,
          effectiveEndpoint: endpoint,
        };
        await recordProviderRequest({ provider: 'openai', model, input, routeMetadata });
        await createEmbeddingVectors(['same request']);
      }),
      /no unique correlated durable response; review evidence before any retry/u,
    );
    assert.equal(provider.mock.callCount(), 0);
  } finally {
    provider.mock.restore();
    await rm(folder, { recursive: true, force: true });
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
});

test('provider evidence call IDs correlate interleaved identical-stage requests and responses', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'provider-evidence-correlation-'));
  const evidencePath = join(folder, 'provider.jsonl');
  const inputA = { provider: 'openai', model: 'fixture-model', prompt: 'A' };
  const inputB = { provider: 'openai', model: 'fixture-model', prompt: 'B' };
  try {
    await withProviderEvidence({ path: evidencePath, runId: 'interleaved', purpose: 'same-stage' }, async () => {
      const callA = await recordProviderRequest(inputA);
      const callB = await recordProviderRequest(inputB);
      await recordProviderResponse({ ...inputB, rejected: false, rawOutput: 'result B' }, callB);
      await recordProviderResponse({ ...inputA, rejected: false, rawOutput: 'result A' }, callA);
      assert.equal((await findReusableProviderResponse(inputA))?.rawOutput, 'result A');
      assert.equal((await findReusableProviderResponse(inputB))?.rawOutput, 'result B');
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('provider evidence refuses duplicate request IDs and duplicate responses without choosing an output', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'provider-evidence-duplicate-'));
  const input = { provider: 'openai', model: 'fixture-model', prompt: 'duplicate-call' };
  const success = { ...input, rejected: false, rawOutput: { answer: 'saved' } };
  const failure = { ...input, rejected: true, error: { message: 'provider error' } };
  try {
    const duplicateRequestPath = join(folder, 'duplicate-requests.jsonl');
    await withProviderEvidence(
      { path: duplicateRequestPath, runId: 'duplicate-request', purpose: 'same-stage' },
      async () => {
        const callId = await recordProviderRequest(input);
        await recordProviderRequest(input);
        await recordProviderResponse(success, callId);
        await assert.rejects(findReusableProviderResponse(input), /duplicate correlated request\/response records/u);
      },
    );

    const duplicateSuccessPath = join(folder, 'duplicate-success.jsonl');
    await withProviderEvidence(
      { path: duplicateSuccessPath, runId: 'duplicate-success', purpose: 'same-stage' },
      async () => {
        const callId = await recordProviderRequest(input);
        await recordProviderResponse(success, callId);
        await recordProviderResponse(success, callId);
        await assert.rejects(findReusableProviderResponse(input), /duplicate correlated request\/response records/u);
      },
    );

    const successThenFailurePath = join(folder, 'success-then-failure.jsonl');
    await withProviderEvidence(
      { path: successThenFailurePath, runId: 'success-then-failure', purpose: 'same-stage' },
      async () => {
        const callId = await recordProviderRequest(input);
        await recordProviderResponse(success, callId);
        await recordProviderResponse(failure, callId);
        await assert.rejects(findReusableProviderResponse(input), /duplicate correlated request\/response records/u);
      },
    );

    const failureThenSuccessPath = join(folder, 'failure-then-success.jsonl');
    await withProviderEvidence(
      { path: failureThenSuccessPath, runId: 'failure-then-success', purpose: 'same-stage' },
      async () => {
        const callId = await recordProviderRequest(input);
        await recordProviderResponse(failure, callId);
        await recordProviderResponse(success, callId);
        await assert.rejects(findReusableProviderResponse(input), /duplicate correlated request\/response records/u);
      },
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('legacy uncorrelated or malformed provider evidence fails with a finite recovery message', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'provider-evidence-invalid-'));
  const evidencePath = join(folder, 'provider.jsonl');
  const request = { provider: 'openai', model: 'fixture-model', prompt: 'legacy' };
  try {
    await writeFile(
      evidencePath,
      `${JSON.stringify({ runId: 'legacy-run', purpose: 'legacy-stage', type: 'request', input: request })}\n{truncated`,
    );
    await assert.rejects(
      withProviderEvidence({ path: evidencePath, runId: 'legacy-run', purpose: 'legacy-stage' }, () =>
        findReusableProviderResponse(request),
      ),
      /malformed\/truncated JSON at line 2/u,
    );
    await writeFile(
      evidencePath,
      `${JSON.stringify({ runId: 'legacy-run', purpose: 'legacy-stage', type: 'request', input: request })}\n`,
    );
    await assert.rejects(
      withProviderEvidence({ path: evidencePath, runId: 'legacy-run', purpose: 'legacy-stage' }, () =>
        findReusableProviderResponse(request),
      ),
      /no unique correlated durable response/u,
    );
    const mixedPath = join(folder, 'legacy-plus-correlated.jsonl');
    const legacyRequest = `${JSON.stringify({ runId: 'mixed-run', purpose: 'legacy-stage', type: 'request', input: request })}\n`;
    await writeFile(mixedPath, legacyRequest);
    await assert.rejects(
      withProviderEvidence({ path: mixedPath, runId: 'mixed-run', purpose: 'legacy-stage' }, () =>
        recordProviderRequest(request),
      ),
      (error: unknown) => {
        assert.ok(error instanceof ProviderEvidencePersistenceError);
        assert.match((error.cause as Error).message, /Invalid input/u);
        return true;
      },
    );
    assert.equal(await readFile(mixedPath, 'utf8'), legacyRequest, 'the rejected append leaves legacy evidence intact');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('embedding evidence preserves nested raw failures without headers or auth material', async (t) => {
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-only-not-a-real-key';
  const folder = await mkdtemp(join(tmpdir(), 'embedding-failure-evidence-'));
  const evidencePath = join(folder, 'provider.jsonl');
  const failure = new Error('provider rejected request');
  Object.defineProperties(failure, {
    status: { value: 429, enumerable: false },
    _request_id: { value: 'req_fixture_123', enumerable: false },
    error: {
      value: { code: 'rate_limit', message: 'slow down', headers: { authorization: 'Bearer secret' } },
      enumerable: false,
    },
    headers: { value: { authorization: 'Bearer secret' }, enumerable: false },
  });
  const provider = t.mock.method(OpenAI.Embeddings.prototype, 'create', async () => {
    throw failure;
  });
  try {
    await assert.rejects(
      withProviderEvidence({ path: evidencePath, runId: 'failure-run', purpose: 'failure-test' }, () =>
        createEmbeddingVectors(['failure input']),
      ),
      /provider rejected request/u,
    );
    const records = (await readFile(evidencePath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(records.length, 2);
    assert.equal(records[1]!.output.rawFailure.status, 429);
    assert.equal(records[1]!.output.rawFailure._request_id, 'req_fixture_123');
    assert.deepEqual(records[1]!.output.rawFailure.error, { code: 'rate_limit', message: 'slow down' });
    assert.equal(records[1]!.output.rawFailure.headers, undefined);
    assert.equal(provider.mock.callCount(), 1);
  } finally {
    provider.mock.restore();
    await rm(folder, { recursive: true, force: true });
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
});

test('response persistence failure prevents a subsequent provider request', async (t) => {
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-only-not-a-real-key';
  const folder = await mkdtemp(join(tmpdir(), 'embedding-persistence-evidence-'));
  const evidencePath = join(folder, 'provider.jsonl');
  const provider = t.mock.method(
    OpenAI.Embeddings.prototype,
    'create',
    async () =>
      ({
        object: 'list',
        data: [{ object: 'embedding', embedding: Array(3072).fill(0), index: 0 }],
        model: 'text-embedding-3-large',
        usage: { prompt_tokens: 3, total_tokens: 3 },
        unsafeFixtureValue: 1n,
      }) as never,
  );
  try {
    await assert.rejects(
      withProviderEvidence({ path: evidencePath, runId: 'persistence-run', purpose: 'persistence-test' }, async () => {
        for (const input of ['first', 'second']) await createEmbeddingVectors([input]);
      }),
      ProviderEvidencePersistenceError,
    );
    assert.equal(provider.mock.callCount(), 1);
  } finally {
    provider.mock.restore();
    await rm(folder, { recursive: true, force: true });
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
});

test('a caught post-write persistence failure latches the evidence context closed', async (t) => {
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-only-not-a-real-key';
  const folder = await mkdtemp(join(tmpdir(), 'embedding-latched-evidence-'));
  const evidencePath = join(folder, 'provider.jsonl');
  const provider = t.mock.method(
    OpenAI.Embeddings.prototype,
    'create',
    async () =>
      ({
        object: 'list',
        data: [{ object: 'embedding', embedding: Array(3072).fill(0), index: 0 }],
        model: 'text-embedding-3-large',
        usage: { prompt_tokens: 3, total_tokens: 3 },
        unsafeFixtureValue: 1n,
      }) as never,
  );
  try {
    await withProviderEvidence({ path: evidencePath, runId: 'latched-run', purpose: 'latched-test' }, async () => {
      await assert.rejects(createEmbeddingVectors(['first']), ProviderEvidencePersistenceError);
      await assert.rejects(createEmbeddingVectors(['second']), ProviderEvidencePersistenceError);
    });
    assert.equal(provider.mock.callCount(), 1);
  } finally {
    provider.mock.restore();
    await rm(folder, { recursive: true, force: true });
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
});

test('query embedding cache shares concurrent work for identical text', async () => {
  const cache = createQueryEmbeddingCache();
  let callCount = 0;
  const embedder = async (input: string): Promise<number[]> => {
    callCount += 1;
    await Promise.resolve();
    return [input.length];
  };

  const [first, second] = await Promise.all([
    resolveQueryEmbedding('same query', cache, embedder),
    resolveQueryEmbedding('same query', cache, embedder),
  ]);

  assert.equal(callCount, 1);
  assert.deepEqual(first, [10]);
  assert.strictEqual(first, second);
});

test('query embedding caches remain isolated between requests and texts', async () => {
  const firstRequest = createQueryEmbeddingCache();
  const secondRequest = createQueryEmbeddingCache();
  let callCount = 0;
  const embedder = async (input: string): Promise<number[]> => {
    callCount += 1;
    return [input.length];
  };

  await resolveQueryEmbedding('first', firstRequest, embedder);
  await resolveQueryEmbedding('second', firstRequest, embedder);
  await resolveQueryEmbedding('first', secondRequest, embedder);

  assert.equal(callCount, 3);
});

test('failed query embeddings are evicted so a request can retry', async () => {
  const cache = createQueryEmbeddingCache();
  let callCount = 0;
  const embedder = async (): Promise<number[]> => {
    callCount += 1;
    if (callCount === 1) throw new Error('temporary failure');
    return [1];
  };

  await assert.rejects(() => resolveQueryEmbedding('retry', cache, embedder));
  assert.deepEqual(await resolveQueryEmbedding('retry', cache, embedder), [1]);
  assert.equal(callCount, 2);
});

test('empty content yields no chunks and short content stays byte-for-byte unchanged', () => {
  assert.deepEqual(splitEmbeddingContent(''), []);
  const short = '짧은 원문은 그대로 임베딩한다.';
  assert.deepEqual(splitEmbeddingContent(short), [short]);
  const exactlyAtCeiling = 'a'.repeat(EMBEDDING_CHUNK_MAX_BYTES);
  assert.deepEqual(splitEmbeddingContent(exactlyAtCeiling), [exactlyAtCeiling]);
});

test('content just over the ceiling splits at the exact byte boundary', () => {
  assert.deepEqual(splitEmbeddingContent('a'.repeat(8), 8, 0), ['a'.repeat(8)]);
  assert.deepEqual(splitEmbeddingContent('a'.repeat(9), 8, 0), ['a'.repeat(8), 'a']);
  assert.deepEqual(splitEmbeddingContent('a'.repeat(EMBEDDING_CHUNK_MAX_BYTES + 1), EMBEDDING_CHUNK_MAX_BYTES, 0), [
    'a'.repeat(EMBEDDING_CHUNK_MAX_BYTES),
    'a',
  ]);
});

test('long ASCII English is bounded, ordered, and lossless without overlap', () => {
  const content = 'The quick brown fox jumps over the lazy dog. '.repeat(500);
  const chunks = splitEmbeddingContent(content, 200, 0);
  assert.ok(chunks.length > 1);
  assertBoundedWithoutReplacementCharacters(chunks, 200);
  assert.equal(chunks.join(''), content);
});

test('Korean content is bounded by UTF-8 bytes and reconstructs without loss', () => {
  const content = '긴 장면과 대화를 보존한다. '.repeat(4_000);
  const chunks = splitEmbeddingContent(content);
  assert.ok(chunks.length > 1);
  assertBoundedWithoutReplacementCharacters(chunks, EMBEDDING_CHUNK_MAX_BYTES);

  const lossless = splitEmbeddingContent(content, EMBEDDING_CHUNK_MAX_BYTES, 0);
  assert.equal(lossless.join(''), content);
  assert.ok(lossless.every((chunk) => byteLength(chunk) <= EMBEDDING_CHUNK_MAX_BYTES));
});

test('emoji, surrogate pairs, and combining marks are never split into broken code units', () => {
  const content = '😀🎉🚀가 e\u0301'.repeat(2_000);
  const chunks = splitEmbeddingContent(content, 64, 8);
  assert.ok(chunks.length > 1);
  assertBoundedWithoutReplacementCharacters(chunks, 64);
  assert.equal(splitEmbeddingContent(content, 64, 0).join(''), content);
});

test('a single very long word or unbroken multi-byte run still splits at the ceiling', () => {
  const word = 'x'.repeat(50_000);
  const wordChunks = splitEmbeddingContent(word, 1_000, 0);
  assert.equal(wordChunks.length, 50);
  assert.ok(wordChunks.every((chunk) => byteLength(chunk) === 1_000));
  assert.equal(wordChunks.join(''), word);

  const sentence = '가'.repeat(10_000);
  const sentenceChunks = splitEmbeddingContent(sentence, 1_000, 0);
  assert.ok(sentenceChunks.length > 1);
  assertBoundedWithoutReplacementCharacters(sentenceChunks, 1_000);
  assert.equal(sentenceChunks.join(''), sentence);
});

test('overlap is preserved without duplicate-only chunks or an infinite loop', () => {
  const content = '0123456789abcdef';
  const chunks = splitEmbeddingContent(content, 8, 4);
  assert.deepEqual(chunks, ['01234567', '456789ab', '89abcdef']);
  assert.equal(new Set(chunks).size, chunks.length);
  for (let index = 1; index < chunks.length; index += 1) {
    assert.equal(chunks[index]!.slice(0, 4), chunks[index - 1]!.slice(-4));
  }
  const reconstructed =
    chunks[0]! +
    chunks
      .slice(1)
      .map((chunk) => chunk.slice(4))
      .join('');
  assert.equal(reconstructed, content);
});

test('chunks prefer paragraph and sentence boundaries when they fit', () => {
  const content = 'first paragraph.\nsecond paragraph.\n';
  const chunks = splitEmbeddingContent(content, 20, 0);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => byteLength(chunk) <= 20));
  assert.equal(chunks.join(''), content);
  assert.ok(chunks[0]!.endsWith('\n'));
});

test('invalid byte limits are rejected', () => {
  assert.throws(() => splitEmbeddingContent('abcdef', 0), /invalid/);
  assert.throws(() => splitEmbeddingContent('abcdef', -1), /invalid/);
  assert.throws(() => splitEmbeddingContent('abcdef', 8, -1), /invalid/);
  assert.throws(() => splitEmbeddingContent('abcdef', 8, 8), /invalid/);
  assert.throws(() => splitEmbeddingContent('abcdef', 8, 9), /invalid/);
});

test('a code point larger than the byte ceiling cannot produce a bounded chunk', () => {
  assert.throws(() => splitEmbeddingContent('😀', 2, 0), /byte-bounded/);
});

test('default byte limits keep overlap strictly inside the ceiling', () => {
  assert.ok(EMBEDDING_CHUNK_MAX_BYTES > 0);
  assert.ok(EMBEDDING_CHUNK_OVERLAP_BYTES >= 0);
  assert.ok(EMBEDDING_CHUNK_OVERLAP_BYTES < EMBEDDING_CHUNK_MAX_BYTES);
});

type FixtureCandidate = { sourceType: 'chat'; sourceId: string; distance: number };
const candidate = (sourceId: string, distance: number): FixtureCandidate => ({
  sourceType: 'chat',
  sourceId,
  distance,
});

/** The previous sequential loop, kept as the equivalence oracle for the merge helper. */
const sequentialMerge = (perQueryRows: FixtureCandidate[][], limit: number): FixtureCandidate[] => {
  const bestBySource = new Map<string, FixtureCandidate>();
  for (const rows of perQueryRows) {
    for (const row of rows) {
      const key = `${row.sourceType}:${row.sourceId}`;
      const current = bestBySource.get(key);
      if (!current || row.distance < current.distance) bestBySource.set(key, row);
    }
  }
  return [...bestBySource.values()].sort((left, right) => left.distance - right.distance).slice(0, limit);
};

test('concurrent per-query merge keeps best distance per source in rank order', () => {
  const perQuery = [
    [candidate('a', 0.5), candidate('b', 0.2)],
    [candidate('a', 0.1), candidate('c', 0.3)],
  ];

  assert.deepEqual(
    mergeRankedCandidates(perQuery, 10).map((row) => row.sourceId),
    ['a', 'b', 'c'],
  );
  assert.equal(mergeRankedCandidates(perQuery, 10)[0]?.distance, 0.1);
});

test('merge ties keep the earliest query row and the limit slices the tail', () => {
  const first = candidate('a', 0.2);
  const perQuery = [
    [first, candidate('b', 0.4)],
    [candidate('a', 0.2), candidate('c', 0.1)],
  ];

  const merged = mergeRankedCandidates(perQuery, 2);
  assert.strictEqual(
    merged.find((row) => row.sourceId === 'a'),
    first,
  );
  assert.deepEqual(
    merged.map((row) => row.sourceId),
    ['c', 'a'],
  );
  assert.deepEqual(mergeRankedCandidates([[], []], 5), []);
});

test('merge matches the sequential oracle on randomized fixtures', () => {
  let seed = 0x9e3779b9;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  for (let round = 0; round < 50; round += 1) {
    const perQuery: FixtureCandidate[][] = Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
      Array.from({ length: Math.floor(random() * 6) }, () =>
        candidate(`id-${Math.floor(random() * 5)}`, Math.floor(random() * 1000) / 1000),
      ),
    );
    const limit = 1 + Math.floor(random() * 6);
    assert.deepEqual(mergeRankedCandidates(perQuery, limit), sequentialMerge(perQuery, limit));
  }
});

test('concurrent workers still share one embedder call for duplicate query texts', async () => {
  const cache = createQueryEmbeddingCache();
  let callCount = 0;
  const embedder = async (input: string): Promise<number[]> => {
    callCount += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return [input.length];
  };

  // Mirrors the worker startup in searchMemoryEmbeddingRows: every worker starts
  // synchronously in index order, so the duplicate shares the pending call.
  const workers = ['alpha', 'alpha', 'beta'].map((queryText) =>
    (async () => {
      const embeddingReused = cache.has(queryText);
      const embedding = await resolveQueryEmbedding(queryText, cache, embedder);
      return { queryText, embeddingReused, embedding };
    })(),
  );
  const settled = await Promise.all(workers);

  assert.equal(callCount, 2);
  assert.deepEqual(
    settled.map((row) => row.embeddingReused),
    [false, true, false],
  );
  assert.strictEqual(settled[0]?.embedding, settled[1]?.embedding);
});

test('per-query work overlaps while results resolve in query-index order', async () => {
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  const runOne = (text: string, index: number): Promise<string> =>
    new Promise((resolve) => {
      started.push(text);
      releases.set(text, () => resolve(`${index}:${text}`));
    });

  const pending = mapQueriesConcurrently(['a', 'b', 'c'], runOne);
  // Every unit started before any completed: the I/O overlaps instead of queueing.
  assert.deepEqual(started, ['a', 'b', 'c']);

  // Complete out of order; the batch still resolves in index order, which is what
  // keeps merged ranking and trace emission deterministic downstream.
  releases.get('c')!();
  releases.get('a')!();
  releases.get('b')!();
  assert.deepEqual(await pending, ['0:a', '1:b', '2:c']);
});

test('a per-query failure rejects the batch for the existing outer fallback', async () => {
  // What this proves is deliberately narrow: the batch rejects (it does not resolve
  // partial rows), so memoryEngine recall takes its existing catch path and the
  // orchestration layer falls back to recent-turns-only memory. See
  // 'RAG failure preserves the recent finalized turns used by stateless generation'
  // in orchestrationGuards.test.ts for the fallback-consequence half.
  await assert.rejects(
    mapQueriesConcurrently(['ok', 'bad'], async (text) => {
      if (text === 'bad') throw new Error('query failed');
      return text;
    }),
    /query failed/,
  );
});

const keywordScope = { sourceType: 'chat', sessionId: 'session-1', userId: 'user-1' } as const;

test('keyword search SQL expresses the keyword predicate as HAVING on the aggregate, not a WHERE probe', () => {
  const query = buildKeywordSearchSql(['alpha', 'bravo', 'charlie'], keywordScope, {
    excludeSourceIds: ['x'],
    limit: 80,
  });
  assert.ok(query, 'query should be built');
  const text = new PgDialect().sqlToQuery(query).sql;
  const lowerText = text.toLowerCase();
  const whereIndex = lowerText.indexOf(' where ');
  const groupByIndex = lowerText.indexOf('group by');
  assert.ok(whereIndex > 0 && groupByIndex > whereIndex, 'query must contain where and group by clauses');
  const whereClause = text.slice(whereIndex, groupByIndex);
  assert.equal(/position\(/i.test(whereClause), false, `keyword probes must not appear in WHERE: ${whereClause}`);
  assert.match(text, /having/i);
  assert.match(text, /group by/i);
  assert.match(text, /order by/i);
  assert.match(text, /limit/i);
  assert.match(text, /"sourceId"/);
  assert.match(text, /"hitScore"/);
});

test('keyword search SQL short-circuits when no usable keyword remains', () => {
  assert.equal(buildKeywordSearchSql([], keywordScope), null);
  assert.equal(buildKeywordSearchSql(['a', '', '  '], keywordScope), null);
});

test('HAVING aggregate filter is equivalent to the legacy WHERE filter grouping', () => {
  // Mirror both SQL shapes in JS over the same synthetic per-row hit scores.
  const rows = [
    { sourceId: 's1', hitScore: 0 },
    { sourceId: 's1', hitScore: 2 },
    { sourceId: 's2', hitScore: 0 },
    { sourceId: 's3', hitScore: 1 },
    { sourceId: 's3', hitScore: 3 },
  ];
  const legacy = (input: typeof rows) => {
    const best = new Map<string, number>();
    for (const row of input) {
      if (row.hitScore <= 0) continue;
      best.set(row.sourceId, Math.max(best.get(row.sourceId) ?? 0, row.hitScore));
    }
    return [...best.entries()].sort((a, b) => a[1] - b[1]);
  };
  const proposed = (input: typeof rows) => {
    const best = new Map<string, number>();
    for (const row of input) {
      best.set(row.sourceId, Math.max(best.get(row.sourceId) ?? 0, row.hitScore));
    }
    return [...best.entries()].filter(([, score]) => score > 0).sort((a, b) => a[1] - b[1]);
  };
  assert.deepEqual(proposed(rows), legacy(rows));
});
