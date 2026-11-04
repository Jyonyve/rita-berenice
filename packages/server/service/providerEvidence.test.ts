import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  appendJsonlRecord,
  createProviderEvidenceFetch,
  findReusableProviderResponse,
  providerEvidenceRecordSchema,
  providerTransportOutput,
  recordProviderRequest,
  recordProviderResponse,
  recordResolvedProviderRoute,
  withProviderEvidence,
  type ProviderRouteEvidence,
  type ReviewedProviderRetryAudit,
} from './providerEvidence.js';
import { canonicalHash } from '../util/canonicalHash.js';
const route: ProviderRouteEvidence = {
  requestedPlatform: 'openrouter',
  requestedProvider: 'openai',
  requestedModel: 'gpt-terra-latest',
  requestedEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
  effectivePlatform: 'openrouter',
  effectiveProvider: 'openai',
  effectiveModel: 'openai/gpt-5.6-terra',
  effectiveEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
};

test('relationship validation failures remain valid append-only provider ledger records', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-evidence-validation-failure-'));
  const path = join(directory, 'evidence.jsonl');
  const failure = {
    schemaVersion: 1,
    type: 'post_generation_local_validation_failure',
    runId: 'run-validation-failure',
    purpose: 'relationship-recap-backfill',
    timestamp: '2026-10-24T03:04:31.694Z',
    timestampKst: '2026-10-24T12:04:31.698+09:00',
    sessionId: 'session-test',
    windowStart: 164,
    windowEnd: 167,
    sourceHash: '0'.repeat(64),
    requestedProvider: 'openrouter/google',
    requestedModel: 'google/gemini-3.8-flash',
    effectiveProvider: 'google',
    effectiveModel: 'google/gemini-3.8-flash',
    failure: 'Relationship snapshot cites a sequence outside its original source window.',
    stack: 'relationshipRecapGenerationService.ts:720; no pending append',
    pendingAppend: false,
    apply: false,
    embeddings: false,
    databaseWrites: 0,
    rawRequestPreserved: true,
    rawProviderResponsePreserved: true,
    requestIds: ['gen-test'],
    callIds: ['jev-call', 'gemini-call'],
    jeV: { requestedModel: 'jev-1.13.0', inputTokens: 10, outputTokens: 2, cost: 'unavailable' },
    gemini: {
      requestedModel: 'google/gemini-3.8-flash',
      inputTokens: 10,
      outputTokens: 2,
      requestId: 'gen-test',
      generationId: 'generation-test',
      cost: 'unavailable',
    },
    rawLedger: 'external-evidence.jsonl',
  };
  try {
    await appendJsonlRecord(path, failure);
    const parsed = providerEvidenceRecordSchema.parse(JSON.parse((await readFile(path, 'utf8')).trim()));
    assert.equal(parsed.type, 'post_generation_local_validation_failure');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('post-response sink validation failures remain valid append-only provider ledger records', async () => {
  const failure = {
    schemaVersion: 1,
    type: 'validation_failure',
    runId: 'run-sink-validation-failure',
    purpose: 'relationship-recap-backfill',
    timestamp: '2026-10-24T06:31:24.000Z',
    sessionId: 'session-test',
    windowStart: 348,
    windowEnd: 351,
    sourceHash: '0'.repeat(64),
    provider: 'google',
    requestedPlatform: 'openrouter',
    requestedProvider: 'google',
    requestedModel: 'google/gemini-3.8-flash',
    effectivePlatform: 'openrouter',
    effectiveProvider: 'google',
    effectiveModel: 'google/gemini-3.8-flash',
    requestId: 'request-test',
    generationId: 'generation-test',
    responseCallId: 'call-test',
    usage: { inputTokens: 1, outputTokens: 1 },
    reportedCost: null,
    costStatus: 'unavailable',
    error: 'Relationship snapshot cites a sequence outside its original source window.',
    errorLocation: 'relationshipRecapGenerationService.ts:720',
    fullRawModelOutput: '{"stateChange":"changed"}',
    rawResponseEvidenceRecordPresent: true,
    rawResponseCallId: 'call-test',
    inputEvidenceRecordPresent: true,
    inputEvidenceRequestCallId: 'request-call-test',
    pendingAppend: false,
    databaseWrites: 0,
    apply: false,
    embeddings: false,
  };

  const parsed = providerEvidenceRecordSchema.parse(failure);
  assert.equal(parsed.type, 'validation_failure');
});

test('provider request evidence fails closed without a resolved route before dispatch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-evidence-'));
  const path = join(directory, 'evidence.jsonl');
  try {
    await withProviderEvidence({ path, runId: 'run-missing-route', purpose: 'route-test' }, async () => {
      await assert.rejects(
        recordProviderRequest({ model: 'gpt-terra-latest', messages: [] }, { requireRouteMetadata: true }),
        /Provider route metadata is missing; refusing provider dispatch/u,
      );
    });
    await assert.rejects(stat(path), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('request and success/error response evidence preserve requested and effective endpoint metadata', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-evidence-'));
  const path = join(directory, 'evidence.jsonl');
  try {
    await withProviderEvidence({ path, runId: 'run-route', purpose: 'route-test' }, async () => {
      const requestRoute = await recordResolvedProviderRoute(route);
      const evidenceCallId = await recordProviderRequest(
        { model: route.requestedModel, messages: [{ role: 'user', content: 'fixture' }] },
        {
          requireRouteMetadata: true,
          routeMetadata: requestRoute,
        },
      );
      await recordProviderResponse({ rejected: false, rawOutput: 'fixture output' }, evidenceCallId, {
        requireRouteMetadata: true,
        routeMetadata: requestRoute,
      });
      await recordProviderResponse({ rejected: true, error: 'fixture transport error' }, evidenceCallId, {
        requireRouteMetadata: true,
        routeMetadata: requestRoute,
      });
    });

    const records = (await readFile(path, 'utf8'))
      .trimEnd()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { type: string; input?: Record<string, unknown>; output?: Record<string, unknown> },
      );
    assert.equal(records.length, 3);
    assert.deepEqual(records[0]?.input?.routeMetadata, route);
    assert.deepEqual(records[1]?.output?.routeMetadata, route);
    assert.equal(records[1]?.output?.rawOutput, 'fixture output');
    assert.deepEqual(records[2]?.output?.routeMetadata, route);
    assert.equal(records[2]?.output?.error, 'fixture transport error');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('overlapping provider requests and responses retain each immutable resolved route', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-evidence-'));
  const path = join(directory, 'evidence.jsonl');
  const routeB: ProviderRouteEvidence = {
    requestedPlatform: 'openrouter',
    requestedProvider: 'google',
    requestedModel: 'gemini-3.8-flash',
    requestedEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
    effectivePlatform: 'openrouter',
    effectiveProvider: 'google',
    effectiveModel: 'google/gemini-3.8-flash',
    effectiveEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
  };
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstResolved = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const secondRecorded = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });

  try {
    await withProviderEvidence({ path, runId: 'run-overlap', purpose: 'route-pairing-test' }, async () => {
      const first = (async () => {
        const routeA = await recordResolvedProviderRoute(route);
        releaseFirst();
        await secondRecorded;
        const evidenceCallId = await recordProviderRequest(
          { callId: 'terra' },
          { requireRouteMetadata: true, routeMetadata: routeA },
        );
        await recordProviderResponse({ callId: 'terra', rawOutput: 'terra output' }, evidenceCallId, {
          requireRouteMetadata: true,
          routeMetadata: routeA,
        });
      })();

      await firstResolved;
      const resolvedB = await recordResolvedProviderRoute(routeB);
      const evidenceCallId = await recordProviderRequest(
        { callId: 'gemini' },
        { requireRouteMetadata: true, routeMetadata: resolvedB },
      );
      await recordProviderResponse({ callId: 'gemini', rawOutput: 'gemini output' }, evidenceCallId, {
        requireRouteMetadata: true,
        routeMetadata: resolvedB,
      });
      releaseSecond();
      await first;
    });

    const records = (await readFile(path, 'utf8'))
      .trimEnd()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { type: string; input?: Record<string, unknown>; output?: Record<string, unknown> },
      );
    const byCall = new Map<string, { request?: Record<string, unknown>; response?: Record<string, unknown> }>();
    for (const record of records) {
      const source = record.type === 'request' ? record.input : record.output;
      const callId = String(source?.callId);
      const item = byCall.get(callId) ?? {};
      if (record.type === 'request') item.request = source;
      else item.response = source;
      byCall.set(callId, item);
    }
    assert.equal(
      byCall.get('terra')?.request?.routeMetadata &&
        (byCall.get('terra')?.request?.routeMetadata as ProviderRouteEvidence).effectiveModel,
      'openai/gpt-5.6-terra',
    );
    assert.equal(
      byCall.get('terra')?.response?.routeMetadata &&
        (byCall.get('terra')?.response?.routeMetadata as ProviderRouteEvidence).effectiveModel,
      'openai/gpt-5.6-terra',
    );
    assert.equal(
      byCall.get('gemini')?.request?.routeMetadata &&
        (byCall.get('gemini')?.request?.routeMetadata as ProviderRouteEvidence).effectiveModel,
      'google/gemini-3.8-flash',
    );
    assert.equal(
      byCall.get('gemini')?.response?.routeMetadata &&
        (byCall.get('gemini')?.response?.routeMetadata as ProviderRouteEvidence).effectiveModel,
      'google/gemini-3.8-flash',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('reviewed cancelled-generation retry preserves the orphan and permits one exact, uniquely correlated attempt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-evidence-reviewed-retry-'));
  const path = join(directory, 'evidence.jsonl');
  const runId = 'rofan-import:chat:run:emotion';
  const purpose = 'bounded Rofan emotion inference:fixture';
  const input = {
    provider: 'openai',
    model: 'gpt-5.6-luna',
    messages: [{ role: 'user', content: 'fixture only' }],
    routeMetadata: route,
  };
  const originalCallId = canonicalHash({ runId, purpose, input });
  const audit: ReviewedProviderRetryAudit = {
    attemptId: 'reviewed-attempt-20261030-001',
    originalCallId,
    generationId: 'gen-cancelled-fixture',
    requestId: 'req-cancelled-fixture',
    authorizationFile: '/evidence/review.jsonl',
    authorizationFileSha256: 'a'.repeat(64),
    metadataFile: '/evidence/generation.json',
    metadataFileSha256: 'b'.repeat(64),
    partialOutputSha256: 'c'.repeat(64),
    authorizedAt: '2026-10-30T00:00:00.000Z',
    effectivePlatform: route.effectivePlatform,
    effectiveModel: route.effectiveModel,
    effectiveEndpoint: route.effectiveEndpoint,
  };

  try {
    await withProviderEvidence({ path, runId, purpose }, async () => {
      assert.equal(await recordProviderRequest(input), originalCallId);
    });

    await withProviderEvidence({ path, runId, purpose, reviewedRetry: audit }, async () => {
      assert.equal(await findReusableProviderResponse(input), null);
      const retryCallId = await recordProviderRequest(input);
      assert.notEqual(retryCallId, originalCallId);
      await assert.rejects(findReusableProviderResponse(input), /no unique durable response/u);
      await recordProviderResponse(
        { provider: input.provider, model: input.model, rejected: false, rawOutput: 'fixture complete output' },
        retryCallId,
      );
      assert.equal((await findReusableProviderResponse(input))?.rawOutput, 'fixture complete output');
    });

    const records = (await readFile(path, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; callId: string; input?: Record<string, unknown> });
    assert.equal(records.filter((record) => record.type === 'request' && record.callId === originalCallId).length, 1);
    const retryRequest = records.find((record) => record.type === 'request' && record.callId !== originalCallId);
    assert.ok(retryRequest);
    assert.deepEqual(retryRequest.input?.messages, input.messages);
    assert.deepEqual(retryRequest.input?.reviewedRetryAudit, audit);
    assert.equal(records.filter((record) => record.type === 'response' && record.callId === originalCallId).length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('reviewed retry refuses a different payload before recording or dispatching it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-evidence-reviewed-retry-mismatch-'));
  const path = join(directory, 'evidence.jsonl');
  const runId = 'run-reviewed-mismatch';
  const purpose = 'reviewed retry only';
  const original = { provider: 'openai', model: 'model-a', input: 'approved payload', routeMetadata: route };
  const originalCallId = canonicalHash({ runId, purpose, input: original });
  const audit: ReviewedProviderRetryAudit = {
    attemptId: 'reviewed-attempt-20261030-002',
    originalCallId,
    generationId: 'gen-cancelled-fixture',
    requestId: 'req-cancelled-fixture',
    authorizationFile: '/evidence/review.jsonl',
    authorizationFileSha256: 'a'.repeat(64),
    metadataFile: '/evidence/generation.json',
    metadataFileSha256: 'b'.repeat(64),
    partialOutputSha256: 'c'.repeat(64),
    authorizedAt: '2026-10-30T00:00:00.000Z',
    effectivePlatform: route.effectivePlatform,
    effectiveModel: route.effectiveModel,
    effectiveEndpoint: route.effectiveEndpoint,
  };
  try {
    const differentInput = { ...original, input: 'unapproved payload' };
    await withProviderEvidence({ path, runId, purpose }, async () => {
      await recordProviderRequest(original);
      await recordProviderRequest(differentInput);
    });
    await withProviderEvidence({ path, runId, purpose, reviewedRetry: audit }, async () => {
      await assert.rejects(findReusableProviderResponse(differentInput), /no unique correlated durable response/u);
    });
    const records = (await readFile(path, 'utf8')).trimEnd().split('\n');
    assert.equal(records.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('reviewed retry applies to one cancelled chunk while other chunks and later passes keep strict evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-evidence-reviewed-retry-scope-'));
  const path = join(directory, 'evidence.jsonl');
  const runId = 'run-reviewed-retry-scope';
  const purpose = 'bounded emotion batch';
  const inputA = { provider: 'openai', model: 'gpt-5.6-luna', prompt: 'cancelled chunk', routeMetadata: route };
  const inputB = { provider: 'openai', model: 'gpt-5.6-luna', prompt: 'next chunk', routeMetadata: route };
  const originalCallId = canonicalHash({ runId, purpose, input: inputA });
  const audit: ReviewedProviderRetryAudit = {
    attemptId: 'reviewed-attempt-chunk-scope',
    originalCallId,
    generationId: 'gen-cancelled-chunk',
    requestId: 'req-cancelled-chunk',
    authorizationFile: '/evidence/review.jsonl',
    authorizationFileSha256: 'a'.repeat(64),
    metadataFile: '/evidence/generation.json',
    metadataFileSha256: 'b'.repeat(64),
    partialOutputSha256: 'c'.repeat(64),
    authorizedAt: '2026-10-30T00:00:00.000Z',
    effectivePlatform: route.effectivePlatform,
    effectiveModel: route.effectiveModel,
    effectiveEndpoint: route.effectiveEndpoint,
  };
  try {
    await withProviderEvidence({ path, runId, purpose }, async () => {
      assert.equal(await recordProviderRequest(inputA), originalCallId);
      await recordProviderRequest(inputB);
    });
    await withProviderEvidence({ path, runId, purpose, reviewedRetry: audit }, async () => {
      assert.equal(await findReusableProviderResponse(inputA), null);
      const retryCallId = await recordProviderRequest(inputA);
      assert.notEqual(retryCallId, originalCallId);
      await recordProviderResponse(
        { provider: inputA.provider, model: inputA.model, rejected: false, rawOutput: 'ok' },
        retryCallId,
      );
      await assert.rejects(findReusableProviderResponse(inputB), /no unique correlated durable response/u);
    });
    const laterPurpose = 'bounded emotion batch:next-pass';
    const laterInput = { provider: 'openai', model: 'gpt-5.6-luna', prompt: 'later pass', routeMetadata: route };
    await withProviderEvidence({ path, runId, purpose: laterPurpose }, async () => {
      assert.equal(await findReusableProviderResponse(laterInput), null);
      const laterCallId = await recordProviderRequest(laterInput);
      await recordProviderResponse(
        { provider: laterInput.provider, model: laterInput.model, rejected: false, rawOutput: 'next' },
        laterCallId,
      );
    });
    const records = (await readFile(path, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; callId: string; input?: Record<string, unknown> });
    const requests = records.filter((record) => record.type === 'request');
    assert.equal(requests.length, 4);
    const authorizedAttempt = requests.find((record) => record.input?.reviewedRetryAudit !== undefined);
    assert.ok(authorizedAttempt);
    assert.deepEqual(authorizedAttempt?.input?.prompt, inputA.prompt);
    const ordinaryLaterPass = requests.find((record) => record.input?.prompt === laterInput.prompt);
    assert.ok(ordinaryLaterPass);
    assert.equal(ordinaryLaterPass?.input?.reviewedRetryAudit, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('provider transport evidence durably captures exact request and raw response before reuse', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-evidence-transport-'));
  const path = join(directory, 'evidence.jsonl');
  const previousFetch = globalThis.fetch;
  const rawRequestBody = '{"model":"openai/gpt-5.6-luna","messages":[{"role":"user","content":"fixture"}]}';
  const rawResponseBody = '{"id":"req-fixture","choices":[{"finish_reason":"stop","message":{"content":"fixture"}}]}';
  try {
    globalThis.fetch = (async () =>
      new Response(rawResponseBody, { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    await withProviderEvidence({ path, runId: 'run-transport', purpose: 'transport test' }, async () => {
      const callId = await recordProviderRequest({ provider: 'openai', model: 'gpt-5.6-luna', fixture: true });
      const capture = { callId };
      const response = await createProviderEvidenceFetch(capture)('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-secret' },
        body: rawRequestBody,
      });
      assert.equal(await response.text(), rawResponseBody);
      await recordProviderResponse(
        {
          provider: 'openai',
          model: 'gpt-5.6-luna',
          rejected: false,
          rawOutput: 'fixture',
          ...providerTransportOutput(capture),
        },
        callId,
      );
    });
    const serialized = await readFile(path, 'utf8');
    const records = serialized
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const transport = records.find((record) => record.type === 'transport_request');
    assert.equal(transport?.rawRequestBody, rawRequestBody);
    assert.equal(transport?.requestUrl, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(serialized.includes('fixture-secret'), false);
    const responseRecord = records.find((record) => record.type === 'response');
    assert.equal((responseRecord?.output as Record<string, unknown>).rawProviderResponse, rawResponseBody);
    const rawResponseEvent = records.find((record) => record.type === 'transport_response');
    assert.equal(rawResponseEvent?.rawProviderResponse, rawResponseBody);
    assert.equal(rawResponseEvent?.rawProviderResponseBase64, Buffer.from(rawResponseBody).toString('base64'));
    assert.equal(rawResponseEvent?.attemptIndex, 1);
    assert.equal(rawResponseEvent?.complete, true);
    assert.ok(
      records.findIndex((record) => record.type === 'transport_response') <
        records.findIndex((record) => record.type === 'response'),
    );
  } finally {
    globalThis.fetch = previousFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test('provider evidence failure blocks transport dispatch and later calls after response capture', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-evidence-fail-closed-'));
  const previousFetch = globalThis.fetch;
  let fetchCalls = 0;
  try {
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('{"id":"raw-fixture"}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    await withProviderEvidence(
      { path: directory, runId: 'run-request-write-fails', purpose: 'transport' },
      async () => {
        await assert.rejects(
          createProviderEvidenceFetch({ callId: 'fixture-call' })('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }),
        );
      },
    );
    assert.equal(fetchCalls, 0);

    const evidencePath = join(directory, 'evidence.jsonl');
    await withProviderEvidence(
      {
        path: evidencePath,
        runId: 'run-response-write-fails',
        purpose: 'transport',
        onResponse: async () => {
          throw new Error('fixture durable response append failure');
        },
      },
      async () => {
        const callId = await recordProviderRequest({ provider: 'openai', model: 'fixture' });
        const capture = { callId };
        await createProviderEvidenceFetch(capture)('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        const rawEvidence = await readFile(evidencePath, 'utf8');
        assert.match(rawEvidence, /"type":"transport_response"/u);
        await assert.rejects(recordProviderResponse({ provider: 'openai', model: 'fixture' }, callId));
        await assert.rejects(recordProviderRequest({ provider: 'openai', model: 'fixture' }), /latched failed/u);
      },
    );
    assert.equal(fetchCalls, 1);

    const partialEvidencePath = join(directory, 'partial.jsonl');
    const partialProviderBody = '{"choices":[';
    let partialStreamPulls = 0;
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            partialStreamPulls += 1;
            if (partialStreamPulls === 1) controller.enqueue(new TextEncoder().encode(partialProviderBody));
            else controller.error(new Error('fixture stream interrupted'));
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    await withProviderEvidence({ path: partialEvidencePath, runId: 'run-partial', purpose: 'transport' }, async () => {
      const callId = await recordProviderRequest({ provider: 'openai', model: 'fixture' });
      await assert.rejects(
        createProviderEvidenceFetch({ callId })('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        /partial bytes were saved/u,
      );
      await assert.rejects(recordProviderRequest({ provider: 'openai', model: 'fixture' }), /latched failed/u);
    });
    const partialRecords = (await readFile(partialEvidencePath, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const partialResponse = partialRecords.find((record) => record.type === 'transport_response');
    assert.equal(partialResponse?.complete, false);
    assert.equal(partialResponse?.rawProviderResponse, partialProviderBody);
    assert.equal(partialResponse?.rawProviderResponseBase64, Buffer.from(partialProviderBody).toString('base64'));
    assert.equal(partialResponse?.captureError, 'response_body_read_failed');
  } finally {
    globalThis.fetch = previousFetch;
    await rm(directory, { recursive: true, force: true });
  }
});
