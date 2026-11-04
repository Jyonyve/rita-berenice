import assert from 'node:assert/strict';
import test from 'node:test';
import type { AiModelInfo } from '@rita-berenice/shared/domain';
import {
  createDocumentBatchProvider,
  normalizeDocumentBatchResults,
  ProviderHttpError,
  type DocumentBatchRequest,
  type FetchLike,
} from './documentBatchProvider.js';

const request: DocumentBatchRequest = {
  itemId: 'item-1',
  messages: [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'full evidence' },
  ],
  schema: { type: 'object', properties: { title: { type: 'string' } } },
  temperature: 0.2,
  maxTokens: 8192,
};
const info = (platform: 'direct' | 'openrouter', provider: 'openai' | 'anthropic' | 'google', model: string) =>
  ({ platform, provider, model, temperature: 0.2, maxTokens: 8192 }) as AiModelInfo;
const response = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('OpenRouter submits selected model, user content, schema and stable custom item identity', async () => {
  let sent: any;
  const fetcher: FetchLike = async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return response({ id: 'batch-1' });
  };
  const client = createDocumentBatchProvider(info('openrouter', 'openai', 'openai/gpt-6-luna'), 'user-key', fetcher);
  assert.equal((await client.submit('parent-1', [request])).externalId, 'batch-1');
  assert.equal(sent.model, 'openai/gpt-6-luna');
  assert.equal(sent.requests[0].custom_id, 'item-1');
  assert.equal(sent.requests[0].body.messages[1].content, 'full evidence');
  assert.equal(sent.requests[0].body.response_format.json_schema.schema.type, 'object');
});

test('OpenRouter results use custom_id and Chat Completions response shape independent of upstream provider', () => {
  const errorMessage = 'Invalid response_json_schema: value at properties.viewpoint.anyOf.1.maxLength must be a number';
  const results = normalizeDocumentBatchResults(
    'google',
    [
      { custom_id: 'failed-item', response: null, error: { type: 'invalid_request_error', message: errorMessage } },
      {
        custom_id: 'succeeded-item',
        error: null,
        response: { status_code: 200, body: { choices: [{ message: { content: '{"title":"A"}' } }] } },
      },
    ],
    'openrouter',
  );

  assert.equal(results.get('failed-item')?.error, errorMessage);
  assert.equal(results.get('failed-item')?.failureKind, 'provider_terminal');
  assert.equal(results.get('succeeded-item')?.text, '{"title":"A"}');
});

test('OpenRouter serializes nullable document metadata as primitive/null type unions and preserves constraints', async () => {
  const schema = {
    type: 'object',
    required: ['issuer', 'viewpoint', 'timelineOrder'],
    properties: {
      issuer: {
        title: 'Issuer',
        description: 'Outer annotation',
        default: null,
        anyOf: [{ type: 'null' }, { type: 'string', maxLength: 200 }],
      },
      eventKey: { anyOf: [{ type: 'string', minLength: 1, maxLength: 200, pattern: '^event-' }, { type: 'null' }] },
      viewpoint: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
      inWorldTime: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
      documentKind: { anyOf: [{ type: 'string', maxLength: 200, format: 'date-time' }, { type: 'null' }] },
      timelineOrder: {
        anyOf: [
          { type: 'integer', minimum: 0, exclusiveMinimum: -1, maximum: 9007199254740991, multipleOf: 1 },
          { type: 'null' },
        ],
      },
      claimMode: { type: 'string', enum: ['record', 'report'] },
    },
    additionalProperties: false,
  };
  let sent: any;
  const fetcher: FetchLike = async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return response({ id: 'batch-schema' });
  };
  const client = createDocumentBatchProvider(
    info('openrouter', 'google', 'google/gemini-4-argon'),
    'user-key',
    fetcher,
  );

  await client.submit('parent-schema', [{ ...request, schema }]);

  const transmitted = sent.requests[0].body.response_format.json_schema.schema;
  assert.deepEqual(sent.requests[0].body.provider, { order: ['google-vertex'], allow_fallbacks: false });
  assert.deepEqual(transmitted.properties.issuer, {
    type: ['string', 'null'],
    maxLength: 200,
    title: 'Issuer',
    description: 'Outer annotation',
    default: null,
  });
  for (const field of ['eventKey', 'viewpoint', 'inWorldTime', 'documentKind']) {
    assert.deepEqual(
      transmitted.properties[field],
      field === 'eventKey'
        ? { type: ['string', 'null'], minLength: 1, maxLength: 200, pattern: '^event-' }
        : field === 'documentKind'
          ? { type: ['string', 'null'], maxLength: 200, format: 'date-time' }
          : { type: ['string', 'null'], maxLength: 200 },
    );
  }
  assert.deepEqual(transmitted.properties.timelineOrder, {
    type: ['integer', 'null'],
    minimum: 0,
    exclusiveMinimum: -1,
    maximum: 9007199254740991,
    multipleOf: 1,
  });
  assert.deepEqual(transmitted.properties.claimMode, schema.properties.claimMode);
  assert.deepEqual(transmitted.required, schema.required);
  assert.equal(transmitted.additionalProperties, false);
  assert.deepEqual(schema.properties.issuer.anyOf, [{ type: 'null' }, { type: 'string', maxLength: 200 }]);
  assert.deepEqual(schema.properties.timelineOrder.anyOf[0], {
    type: 'integer',
    minimum: 0,
    exclusiveMinimum: -1,
    maximum: 9007199254740991,
    multipleOf: 1,
  });
  assert.deepEqual(schema.properties.viewpoint, { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] });
});

test('OpenRouter nullable normalization leaves unsupported shapes and outer assertions unchanged', async () => {
  const properties = {
    issuer: { anyOf: [{ type: 'string', enum: ['A'] }, { type: 'null' }] },
    eventKey: { anyOf: [{ type: 'string', const: 'A' }, { type: 'null' }] },
    viewpoint: { enum: ['A', null], anyOf: [{ type: 'string' }, { type: 'null' }], minLength: 1 },
    inWorldTime: { const: null, anyOf: [{ type: 'string' }, { type: 'null' }] },
    documentKind: { anyOf: [{ type: ['string', 'null'], maxLength: 200 }, { type: 'null' }] },
    timelineOrder: { anyOf: [{ type: 'number', minimum: 0 }, { type: 'null' }] },
    claimMode: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
  };
  let sent: any;
  const client = createDocumentBatchProvider(
    info('openrouter', 'google', 'google/gemini-4-argon'),
    'user-key',
    async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return response({ id: 'batch-unsupported-shapes' });
    },
  );

  await client.submit('parent-unsupported-shapes', [{ ...request, schema: { type: 'object', properties } }]);

  const transmitted = sent.requests[0].body.response_format.json_schema.schema.properties;
  assert.deepEqual(transmitted, properties);
  assert.deepEqual(properties.issuer.anyOf[0], { type: 'string', enum: ['A'] });
});

test('OpenRouter non-Google upstream schemas retain their nullable anyOf representation', async () => {
  const schema = {
    type: 'object',
    properties: { viewpoint: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] } },
  };
  let sent: any;
  const client = createDocumentBatchProvider(
    info('openrouter', 'anthropic', 'anthropic/claude-sonnet-5'),
    'user-key',
    async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return response({ id: 'batch-anthropic' });
    },
  );

  await client.submit('parent-anthropic', [{ ...request, schema }]);

  assert.deepEqual(
    sent.requests[0].body.response_format.json_schema.schema.properties.viewpoint,
    schema.properties.viewpoint,
  );
  assert.equal('provider' in sent.requests[0].body, false);
});

test('OpenRouter Anthropic upstream results also use the OpenRouter Chat Completions envelope', () => {
  const errorMessage = 'upstream rejected schema';
  const results = normalizeDocumentBatchResults(
    'anthropic',
    [
      { custom_id: 'failed-item', error: { type: 'invalid_request_error', message: errorMessage }, response: null },
      {
        custom_id: 'succeeded-item',
        error: null,
        response: { body: { choices: [{ message: { content: '{"title":"A"}' } }] } },
      },
    ],
    'openrouter',
  );
  assert.equal(results.get('failed-item')?.error, errorMessage);
  assert.equal(results.get('succeeded-item')?.text, '{"title":"A"}');
});

test('OpenRouter reconciliation paginates exact documented query fields and attaches only a completed exact full ID set', async () => {
  const second = { ...request, itemId: 'item-2' };
  const calls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('/batches?')) {
      const query = new URL(target).searchParams;
      assert.equal(query.get('limit'), '100');
      assert.ok(query.get('created_after'));
      assert.ok(query.get('created_before'));
      assert.equal(query.getAll('status').length, 0);
      if (!query.has('after'))
        return response({
          object: 'list',
          data: [
            {
              id: 'unrelated',
              model: 'anthropic/other',
              endpoint: '/v1/chat/completions',
              status: 'completed',
              created_at: Math.floor(Date.now() / 1000),
              results: null,
            },
          ],
          last_id: 'cursor-1',
          has_more: true,
        });
      assert.equal(query.get('after'), 'cursor-1');
      return response({
        object: 'list',
        data: [
          {
            id: 'candidate',
            model: 'openai/gpt-6-luna',
            endpoint: '/v1/chat/completions',
            status: 'completed',
            created_at: Math.floor(Date.now() / 1000),
            results: null,
          },
        ],
        last_id: 'candidate',
        has_more: false,
      });
    }
    return response({
      id: 'candidate',
      model: 'openai/gpt-6-luna',
      endpoint: '/v1/chat/completions',
      status: 'completed',
      results: [{ custom_id: 'item-2' }, { custom_id: 'item-1' }],
    });
  };
  const client = createDocumentBatchProvider(info('openrouter', 'openai', 'openai/gpt-6-luna'), 'user-key', fetcher);
  const result = await client.reconcile!('parent', [request.itemId, second.itemId], new Date().toISOString());
  assert.ok(result);
  assert.equal(result.status, 'matched');
  assert.equal(result.externalId, 'candidate');
  assert.equal(result.results?.length, 2);
  assert.equal(calls.length, 3);
});

test('OpenRouter reconciliation keeps the search upper bound current for a delayed acceptance', async () => {
  const now = new Date('2026-10-16T00:10:00.000Z');
  let queryText = '';
  const fetcher: FetchLike = async (url) => {
    const target = String(url);
    if (target.includes('/batches?')) queryText = target;
    return target.includes('/batches?')
      ? response({
          object: 'list',
          data: [
            {
              id: 'late',
              model: 'openai/gpt-6-luna',
              endpoint: '/v1/chat/completions',
              status: 'completed',
              created_at: Date.parse('2026-10-16T00:08:00.000Z') / 1000,
              results: null,
            },
          ],
          has_more: false,
        })
      : response({
          id: 'late',
          model: 'openai/gpt-6-luna',
          endpoint: '/v1/chat/completions',
          status: 'completed',
          results: [{ custom_id: 'item-1' }],
        });
  };
  const client = createDocumentBatchProvider(
    info('openrouter', 'openai', 'openai/gpt-6-luna'),
    'user-key',
    fetcher,
    () => now,
  );
  const result = await client.reconcile!('parent', ['item-1'], '2026-10-16T00:00:00.000Z');
  assert.ok(result);
  assert.equal(result.status, 'matched');
  const query = new URL(queryText).searchParams;
  assert.equal(query.get('created_after'), String(Date.parse('2026-10-15T23:55:00.000Z') / 1000));
  assert.equal(query.get('created_before'), String(Date.parse('2026-10-16T00:11:00.000Z') / 1000));
});

test('OpenRouter reconciliation fails closed for duplicate, extra, missing, multiple, pending and malformed evidence', async (t) => {
  const base = {
    id: 'candidate',
    model: 'openai/gpt-6-luna',
    endpoint: '/v1/chat/completions',
    created_at: Math.floor(Date.now() / 1000),
  };
  const cases: Array<[string, (url: string) => unknown]> = [
    [
      'duplicate ids',
      () => ({ ...base, status: 'completed', results: [{ custom_id: 'item-1' }, { custom_id: 'item-1' }] }),
    ],
    [
      'extra id',
      () => ({
        ...base,
        status: 'completed',
        results: [{ custom_id: 'item-1' }, { custom_id: 'item-2' }, { custom_id: 'other' }],
      }),
    ],
    ['missing id', () => ({ ...base, status: 'completed', results: [{ custom_id: 'item-1' }] })],
    ['pending', () => ({ ...base, status: 'in_progress', results: null })],
    ['malformed results', () => ({ ...base, status: 'completed', results: null })],
  ];
  for (const [label, detail] of cases)
    await t.test(label, async () => {
      const fetcher: FetchLike = async (url) =>
        String(url).includes('/batches?')
          ? response({
              object: 'list',
              data: [{ ...base, status: label === 'pending' ? 'in_progress' : 'completed', results: null }],
              has_more: false,
            })
          : response(detail(String(url)));
      const client = createDocumentBatchProvider(
        info('openrouter', 'openai', 'openai/gpt-6-luna'),
        'user-key',
        fetcher,
      );
      const result = await client.reconcile!('parent', ['item-1', 'item-2'], new Date().toISOString());
      assert.ok(result);
      assert.notEqual(result.status, 'matched');
      if (label === 'pending') assert.equal(result.status, 'pending');
      if (label === 'malformed results') assert.equal(result.status, 'unresolved');
    });
  await t.test('multiple exact matches stay unresolved', async () => {
    let detailCount = 0;
    const fetcher: FetchLike = async (url) =>
      String(url).includes('/batches?')
        ? response({
            object: 'list',
            data: ['one', 'two'].map((id) => ({ ...base, id, status: 'completed', results: null })),
            has_more: false,
          })
        : response({
            ...base,
            id: ++detailCount === 1 ? 'one' : 'two',
            status: 'completed',
            results: [{ custom_id: 'item-1' }, { custom_id: 'item-2' }],
          });
    const client = createDocumentBatchProvider(info('openrouter', 'openai', 'openai/gpt-6-luna'), 'user-key', fetcher);
    const result = await client.reconcile!('parent', ['item-1', 'item-2'], new Date().toISOString());
    assert.ok(result);
    assert.equal(result.status, 'unresolved');
  });
  await t.test('a completed match stays pending while another plausible candidate is in progress', async () => {
    const fetcher: FetchLike = async (url) => {
      const target = String(url);
      if (target.includes('/batches?'))
        return response({
          object: 'list',
          data: [
            { ...base, id: 'done', status: 'completed', results: null },
            { ...base, id: 'still-running', status: 'in_progress', results: null },
          ],
          has_more: false,
        });
      const id = target.endsWith('/done') ? 'done' : 'still-running';
      return response({
        ...base,
        id,
        status: id === 'done' ? 'completed' : 'in_progress',
        results: id === 'done' ? [{ custom_id: 'item-1' }, { custom_id: 'item-2' }] : null,
      });
    };
    const client = createDocumentBatchProvider(info('openrouter', 'openai', 'openai/gpt-6-luna'), 'user-key', fetcher);
    const result = await client.reconcile!('parent', ['item-1', 'item-2'], new Date().toISOString());
    assert.ok(result);
    assert.equal(result.status, 'pending');
  });
  await t.test('repeated cursor and malformed pagination remain unresolved', async (t) => {
    for (const listing of [
      { object: 'list', data: [], has_more: true, last_id: 'same' },
      { object: 'list', data: [], has_more: true },
      { object: 'list', data: [], has_more: 'yes' },
    ])
      await t.test(JSON.stringify(listing), async () => {
        const fetcher: FetchLike = async () => response(listing);
        const client = createDocumentBatchProvider(
          info('openrouter', 'openai', 'openai/gpt-6-luna'),
          'user-key',
          fetcher,
        );
        const result = await client.reconcile!('parent', ['item-1'], new Date().toISOString());
        assert.ok(result);
        assert.equal(result.status, 'unresolved');
      });
  });
  await t.test('list HTTP errors are surfaced with provider response evidence', async () => {
    const client = createDocumentBatchProvider(
      info('openrouter', 'openai', 'openai/gpt-6-luna'),
      'user-key',
      async () => new Response('{"error":"retention"}', { status: 410 }),
    );
    await assert.rejects(
      client.reconcile!('parent', ['item-1'], new Date().toISOString()),
      (error: unknown) =>
        error instanceof ProviderHttpError && error.status === 410 && error.rawBody.includes('retention'),
    );
  });
  await t.test(
    'page bound exhaustion remains unresolved even when an early page contains an exact candidate',
    async () => {
      let pageCount = 0;
      const fetcher: FetchLike = async (url) => {
        const query = new URL(String(url)).searchParams;
        pageCount += 1;
        return response({
          object: 'list',
          data: pageCount === 1 ? [{ ...base, id: 'early', status: 'completed', results: null }] : [],
          last_id: `cursor-${pageCount}`,
          has_more: true,
        });
      };
      const client = createDocumentBatchProvider(
        info('openrouter', 'openai', 'openai/gpt-6-luna'),
        'user-key',
        fetcher,
      );
      const result = await client.reconcile!('parent', ['item-1'], new Date().toISOString());
      assert.ok(result);
      assert.equal(result.status, 'unresolved');
      assert.equal(pageCount, 20);
    },
  );
});

test('direct OpenAI uploads one JSONL item then creates a 24h batch without SDK retry semantics', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: FetchLike = async (url, init) => {
    calls.push({ url: String(url), init });
    return response(calls.length === 1 ? { id: 'file-1' } : { id: 'external-1' });
  };
  const client = createDocumentBatchProvider(info('direct', 'openai', 'gpt-6-luna'), 'user-key', fetcher);
  assert.equal((await client.submit('parent-1', [request])).externalId, 'external-1');
  const body = String(calls[1].init?.body);
  assert.match(body, /"completion_window":"24h"/u);
  assert.match(body, /"rita_document_batch_id":"parent-1"/u);
  assert.equal(calls[1].init?.method, 'POST');
  assert.match((calls[1].init?.headers as unknown as Record<string, string>).Authorization, /user-key/u);
});

test('Anthropic sends the immutable system/message/schema as a batch request and parses unordered JSONL results', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: FetchLike = async (url, init) => {
    calls.push({ url: String(url), init });
    if (init?.method === 'POST') return response({ id: 'msgbatch-1' });
    if (String(url).endsWith('/results'))
      return new Response(
        `${JSON.stringify({ custom_id: 'item-1', result: { type: 'succeeded', message: { content: [{ type: 'tool_use', name: 'json_output_tool', input: { title: 'A' } }] } } })}\n`,
      );
    return response({
      processing_status: 'ended',
      results_url: 'https://api.anthropic.com/v1/messages/batches/msgbatch-1/results',
    });
  };
  const client = createDocumentBatchProvider(info('direct', 'anthropic', 'claude-sonnet-5'), 'user-key', fetcher);
  assert.equal((await client.submit('parent-1', [request])).externalId, 'msgbatch-1');
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.requests[0].custom_id, 'item-1');
  assert.equal(sent.requests[0].params.system, 'system prompt');
  assert.equal(sent.requests[0].params.messages[0].content, 'full evidence');
  assert.equal(sent.requests[0].params.tool_choice.name, 'json_output_tool');
  const result = await client.retrieve('msgbatch-1');
  assert.equal(result.results?.length, 1);
  assert.equal(normalizeDocumentBatchResults('anthropic', result.results).get('item-1')?.text, '{"title":"A"}');
});

test('Google uses batchGenerateContent camel-case fields and maps results by metadata key', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const nativeNullableSchema = {
    type: 'object',
    properties: { viewpoint: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
  };
  const fetcher: FetchLike = async (url, init) => {
    calls.push({ url: String(url), init });
    return init?.method === 'POST'
      ? response({ name: 'batches/google-1' })
      : response({
          state: 'JOB_STATE_SUCCEEDED',
          output: {
            inlinedResponses: {
              inlinedResponses: [
                {
                  metadata: { key: 'item-1' },
                  response: { candidates: [{ content: { parts: [{ text: '{"title":"A"}' }] } }] },
                },
              ],
            },
          },
        });
  };
  const client = createDocumentBatchProvider(info('direct', 'google', 'gemini-3.8-flash'), 'user-key', fetcher);
  assert.equal(
    (await client.submit('parent-1', [{ ...request, schema: nativeNullableSchema }])).externalId,
    'batches/google-1',
  );
  assert.match(calls[0].url, /models\/gemini-3\.8-flash:batchGenerateContent/u);
  const sent = JSON.parse(String(calls[0].init?.body));
  assert.equal(sent.batch.displayName, 'rita-document-parent-1');
  assert.equal(sent.batch.inputConfig.requests.requests[0].metadata.key, 'item-1');
  assert.equal(
    sent.batch.inputConfig.requests.requests[0].request.generationConfig.responseMimeType,
    'application/json',
  );
  assert.deepEqual(
    sent.batch.inputConfig.requests.requests[0].request.generationConfig.responseSchema.properties.viewpoint,
    nativeNullableSchema.properties.viewpoint,
  );
  const result = await client.retrieve('batches/google-1', [request]);
  assert.equal(normalizeDocumentBatchResults('google', result.results).get('item-1')?.text, '{"title":"A"}');
});

test('Google terminal output files retain successes, attach documented request order identities, and preserve malformed lines', async () => {
  const second: DocumentBatchRequest = { ...request, itemId: 'item-2' };
  const fetcher: FetchLike = async (url) => {
    if (String(url).includes(':download?alt=media'))
      return new Response(
        `${JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"title":"kept"}' }] } }] })}\nnot-json\n`,
      );
    return response({ state: 'JOB_STATE_CANCELLED', output: { responsesFile: 'files/output-1' } });
  };
  const client = createDocumentBatchProvider(info('direct', 'google', 'gemini-3.8-flash'), 'user-key', fetcher);
  const result = await client.retrieve('batches/google-1', [request, second]);
  const normalized = normalizeDocumentBatchResults('google', result.results);
  assert.equal(normalized.get('item-1')?.text, '{"title":"kept"}');
  assert.equal(normalized.get('item-2')?.failureKind, 'invalid_output');
  assert.match(JSON.stringify(result.raw), /not-json/u);
});

test('model preflight only verifies the model route; batch support is decided by the provider batch endpoint', async () => {
  const calls: Array<{ url: string; method?: string }> = [];
  const fetcher: FetchLike = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    if (String(url).endsWith('/files')) return response({ id: 'file-1' });
    if (String(url).endsWith('/batches'))
      return new Response('{"error":"model does not support batches"}', { status: 400 });
    return response({ id: 'gpt-6-luna' });
  };
  const client = createDocumentBatchProvider(info('direct', 'openai', 'gpt-6-luna'), 'user-key', fetcher);
  await client.preflight();
  assert.equal(calls[0].method, undefined);
  assert.match(calls[0].url, /\/models\/gpt-6-luna$/u);
  await assert.rejects(
    client.submit('parent-1', [request]),
    (error: unknown) => error instanceof ProviderHttpError && error.definiteRejection && error.status === 400,
  );
  assert.equal(calls.at(-1)?.url, 'https://api.openai.com/v1/batches');
});

test('Anthropic uses provider reported per-model Batch capability when available', async () => {
  const supported = createDocumentBatchProvider(
    info('direct', 'anthropic', 'claude-sonnet-5'),
    'user-key',
    async (url) => {
      assert.match(String(url), /\/v1\/models\/claude-sonnet-5$/u);
      return response({ id: 'claude-sonnet-5', capabilities: { batch: { supported: true } } });
    },
  );
  await supported.preflight();
  const unsupported = createDocumentBatchProvider(info('direct', 'anthropic', 'claude-legacy'), 'user-key', async () =>
    response({ id: 'claude-legacy', capabilities: { batch: { supported: false } } }),
  );
  await assert.rejects(unsupported.preflight(), /does not support Batch/u);
});

test('OpenAI cancelled batch downloads both success and error files and preserves invalid JSONL evidence', async () => {
  const calls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.endsWith('/batches/external-1'))
      return response({ status: 'cancelled', output_file_id: 'out-1', error_file_id: 'err-1' });
    if (target.endsWith('/out-1/content')) {
      const success = {
        custom_id: 'item-1',
        response: { status_code: 200, body: { choices: [{ message: { content: '{"title":"kept"}' } }] } },
      };
      return new Response(`${JSON.stringify(success)}\nnot-json\n`);
    }
    if (target.endsWith('/err-1/content'))
      return new Response(
        `${JSON.stringify({ custom_id: 'item-2', error: { message: 'cancelled before processing' } })}\n`,
      );
    throw new Error(`Unexpected provider request ${target}`);
  };
  const client = createDocumentBatchProvider(info('direct', 'openai', 'gpt-6-luna'), 'user-key', fetcher);
  const result = await client.retrieve('external-1');
  assert.equal(result.status, 'cancelled');
  assert.equal(result.results?.length, 3);
  assert.equal(calls.length, 3);
  const normalized = normalizeDocumentBatchResults('openai', result.results);
  assert.equal(normalized.get('item-1')?.text, '{"title":"kept"}');
  assert.equal(normalized.get('item-2')?.failureKind, 'provider_terminal');
  assert.match(JSON.stringify(result.raw), /not-json/u);
});

test('Anthropic expired batch still retrieves successful and failed item results', async () => {
  const success = {
    custom_id: 'item-1',
    result: { type: 'succeeded', message: { content: [{ type: 'text', text: '{"title":"kept"}' }] } },
  };
  const failure = { custom_id: 'item-2', result: { type: 'errored', error: { message: 'expired' } } };
  const fetcher: FetchLike = async (url) =>
    String(url).endsWith('/results')
      ? new Response(`${JSON.stringify(success)}\n${JSON.stringify(failure)}\n`)
      : response({ processing_status: 'expired' });
  const client = createDocumentBatchProvider(info('direct', 'anthropic', 'claude-sonnet-5'), 'user-key', fetcher);
  const result = await client.retrieve('batch-1');
  assert.equal(result.status, 'expired');
  const normalized = normalizeDocumentBatchResults('anthropic', result.results);
  assert.equal(normalized.get('item-1')?.text, '{"title":"kept"}');
  assert.equal(normalized.get('item-2')?.failureKind, 'provider_terminal');
});

test('result normalization uses identities rather than line ordering and flags duplicates', () => {
  const results = normalizeDocumentBatchResults('openai', [
    { custom_id: 'item-2', response: { body: { choices: [{ message: { content: '{"title":"second"}' } }] } } },
    { custom_id: 'item-1', response: { body: { choices: [{ message: { content: '{"title":"first"}' } }] } } },
    { custom_id: 'item-1', response: { body: { choices: [{ message: { content: '{"title":"duplicate"}' } }] } } },
  ]);
  assert.equal(results.get('item-2')?.text, '{"title":"second"}');
  assert.equal(results.get('item-1')?.error, 'duplicate provider result identity');
});

test('unsupported provider is rejected before any provider request can be made', () => {
  assert.throws(
    () =>
      createDocumentBatchProvider(
        { platform: 'direct', provider: 'x-ai', model: 'x' } as unknown as AiModelInfo,
        'user-key',
      ),
    /not supported/u,
  );
});
