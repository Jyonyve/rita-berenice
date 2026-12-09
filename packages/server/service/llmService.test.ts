import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getAiModelInfo, resolveUtilityModelInfo } from '@rita-berenice/shared/util';
import { MODEL_LIMITS_INFO, SUPPORTED_MODEL_INFO, resolveUtilityReasoningEffort } from '@rita-berenice/shared/config';
import {
  ApiKeyError,
  getRequiredApiKeyType,
  RECAP_INNER_OPENROUTER_MODEL,
  RECAP_GENERATION_MODEL,
  SupportAiModelList,
  type AiModelInfo,
} from '@rita-berenice/shared/domain';
import { credentialStore } from '../store/credentialStore.js';
import { buildTokenBudget } from '../util/tokenBudgetUtils.js';
import { z } from 'zod';
import {
  llmService,
  OutputLengthLimitError,
  collapseLeadingSystemMessages,
  prepareProviderMessages,
  resolveStructuredOutputConfig,
} from './llmService.js';
import { StructuredOutputValidationError } from '../util/structuredOutputUtils.js';
import { FilterCriteriaSchema } from '../util/schemaUtils.js';
import { flowLogger } from '../util/jsonlLogger.js';
import { withProviderEvidence, type ProviderRouteEvidence, type ProviderTransportCapture } from './providerEvidence.js';

test('buildTokenBudget reserves output tokens inside the context window', () => {
  const aiModelInfo = getAiModelInfo('openai/gpt-5.6-terra');
  const budget = buildTokenBudget(20_000, aiModelInfo);

  assert.deepEqual(budget, {
    inputTokens: 20_000,
    reservedOutputTokens: 8_192,
    contextWindow: 1_050_000,
    availableInputTokens: 1_041_808,
  });
});

test('Gemini 3.8 Flash is registered on direct Google and OpenRouter without changing defaults', () => {
  const direct = getAiModelInfo('gemini-3.8-flash');
  const openrouter = getAiModelInfo('google/gemini-3.8-flash');
  assert.deepEqual(
    { platform: direct.platform, provider: direct.provider, model: direct.model },
    { platform: 'direct', provider: 'google', model: 'gemini-3.8-flash' },
  );
  assert.deepEqual(
    { platform: openrouter.platform, provider: openrouter.provider, model: openrouter.model },
    { platform: 'openrouter', provider: 'google', model: 'google/gemini-3.8-flash' },
  );
});

test('buildTokenBudget respects a smaller configured output reservation', () => {
  const aiModelInfo = { ...getAiModelInfo('openai/gpt-5.6-terra'), maxTokens: 4_096 };
  const budget = buildTokenBudget(20_000, aiModelInfo);

  assert.equal(budget?.reservedOutputTokens, 4_096);
  assert.equal(budget?.availableInputTokens, 1_045_904);
});

test('buildTokenBudget returns null when model limits are unavailable', () => {
  const aiModelInfo = {
    platform: 'openrouter',
    provider: 'openai',
    model: 'openai/not-configured',
    maxTokens: 1_500,
  } as unknown as AiModelInfo;

  assert.equal(buildTokenBudget(20_000, aiModelInfo), null);
});

test('validateTokenCount passes at the conservative byte bound and rejects one byte over it for every provider', async () => {
  const wrapperBytes = Buffer.byteLength('role: user\ncontent: ', 'utf8');

  for (const modelKey of ['gpt-4o-mini', 'claude-haiku-4-5-20251001', 'google/gemini-3.8-flash'] as const) {
    const aiModelInfo = getAiModelInfo(modelKey);
    const limits = MODEL_LIMITS_INFO[aiModelInfo.model];
    assert.ok(limits, `missing limits for ${modelKey}`);
    const availableInputTokens = limits.contextWindow - Math.min(aiModelInfo.maxTokens, limits.maxOutputTokens);

    await assert.doesNotReject(
      () =>
        llmService.validateTokenCount(
          [{ role: 'user', content: 'a'.repeat(availableInputTokens - wrapperBytes) }],
          aiModelInfo,
        ),
      `${modelKey} rejected a request inside the bound`,
    );
    await assert.rejects(
      () =>
        llmService.validateTokenCount(
          [{ role: 'user', content: 'a'.repeat(availableInputTokens - wrapperBytes + 1) }],
          aiModelInfo,
        ),
      /exceeds context window/,
      `${modelKey} accepted a request over the bound`,
    );
  }
});

test('model defaults omit unsupported temperature parameters', () => {
  assert.equal(getAiModelInfo('openai/gpt-5.6-terra').temperature, undefined);
  assert.equal(getAiModelInfo('anthropic/claude-sonnet-5').temperature, undefined);
  assert.equal(getAiModelInfo('google/gemini-3.5-flash').temperature, 0.85);
});

test('selectable model registry contains current metadata and excludes retired models', () => {
  for (const model of SupportAiModelList) {
    assert.ok(MODEL_LIMITS_INFO[model], `Missing model limits for ${model}`);
  }
  assert.equal(SupportAiModelList.includes('anthropic/claude-3.7-sonnet'), false);
  assert.equal(SupportAiModelList.includes('google/gemini-2.0-flash-001'), false);
});

test('invokeStructuredLlm returns a typed object from validated model output', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    // OpenRouter models now take the native structured-output path, so the mock answers that shape.
    withStructuredOutput: () => ({
      invoke: async () => ({ parsed: { properNouns: ['Sample Lore'] }, raw: { content: '' } }),
    }),
    invoke: async () => ({ content: '{"properNouns":["Sample Lore"]}' }),
  })) as unknown as typeof llmService.createLlmInstance;

  try {
    const result = await llmService.invokeStructuredLlm(
      [],
      getAiModelInfo('openai/gpt-5.6-terra'),
      'test-user',
      z.object({ properNouns: z.array(z.string()) }),
    );

    assert.deepEqual(result, { properNouns: ['Sample Lore'] });
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
  }
});

test('durable structured provider output is reparsed after a crash before pending JSONL append', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  const originalGetDecryptedUserApiKeys = credentialStore.getDecryptedUserApiKeys;
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  credentialStore.getDecryptedUserApiKeys = (async () => ({
    openrouterApiKey: 'fixture-key',
  })) as typeof credentialStore.getDecryptedUserApiKeys;
  let providerCalls = 0;
  llmService.createLlmInstance = (async (aiInfo, userId, options) => {
    const client = await originalCreateLlmInstance(aiInfo, userId, options);
    (client as any).withStructuredOutput = () => ({
      invoke: async () => {
        providerCalls += 1;
        return {
          parsed: { properNouns: ['Sample Lore'] },
          raw: { content: '{"properNouns":["Sample Lore"]}' },
        };
      },
    });
    return client;
  }) as typeof llmService.createLlmInstance;
  const directory = await mkdtemp(join(tmpdir(), 'llm-evidence-replay-'));
  try {
    const invoke = () =>
      llmService.invokeStructuredLlm(
        [],
        getAiModelInfo('openai/gpt-5.6-terra'),
        'test-user',
        z.object({ properNouns: z.array(z.string()) }),
      );
    const result = await withProviderEvidence(
      { path: join(directory, 'evidence.jsonl'), runId: 'replay-run', purpose: 'pre-pending-test' },
      async () => {
        const first = await invoke();
        // Simulate termination after evidence fsync and before the caller appends its pending JSONL.
        const resumed = await invoke();
        return { first, resumed };
      },
    );
    assert.deepEqual(result.first, { properNouns: ['Sample Lore'] });
    assert.deepEqual(result.resumed, result.first);
    assert.equal(providerCalls, 1);
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
    credentialStore.getDecryptedUserApiKeys = originalGetDecryptedUserApiKeys;
    await rm(directory, { recursive: true, force: true });
  }
});

test('invokeStructuredLlm uses native structured output for every direct provider', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  const directModels = [
    { platform: 'direct', provider: 'openai', model: 'gpt-5.6-luna' },
    { platform: 'direct', provider: 'anthropic', model: 'claude-sonnet-5' },
    { platform: 'direct', provider: 'google', model: 'gemini-3.5-flash' },
  ] as const;
  let nativeInvocationCount = 0;

  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    withStructuredOutput: () => ({
      invoke: async () => {
        nativeInvocationCount += 1;
        return { parsed: { properNouns: ['Sample Lore'] }, raw: { content: '' } };
      },
    }),
    invoke: async () => {
      throw new Error('manual invocation should not run');
    },
  })) as unknown as typeof llmService.createLlmInstance;

  try {
    for (const model of directModels) {
      const result = await llmService.invokeStructuredLlm(
        [],
        { ...model, maxTokens: 2_000 } as AiModelInfo,
        'test-user',
        z.object({ properNouns: z.array(z.string()) }),
      );
      assert.deepEqual(result, { properNouns: ['Sample Lore'] });
    }
    assert.equal(nativeInvocationCount, directModels.length);
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
  }
});

test('Luna structured output uses a non-strict JSON schema instead of the all-optional strict JSON schema', () => {
  const luna = { platform: 'direct', provider: 'openai', model: 'gpt-5.6-luna' } as AiModelInfo;

  assert.deepEqual(resolveStructuredOutputConfig(luna, false), { method: 'jsonSchema', strict: false });
  // Direct Terra keeps its existing method, but OpenRouter Terra now takes the native non-strict
  // json_schema path because OpenRouter documents and advertises structured output support.
  assert.deepEqual(
    resolveStructuredOutputConfig(
      { platform: 'direct', provider: 'openai', model: 'gpt-5.6-terra' } as AiModelInfo,
      false,
    ),
    {},
  );
  assert.deepEqual(
    resolveStructuredOutputConfig(
      { platform: 'openrouter', provider: 'openai', model: 'openai/gpt-5.6-terra' } as AiModelInfo,
      false,
    ),
    { method: 'jsonSchema', strict: false },
  );
  assert.deepEqual(
    resolveStructuredOutputConfig(
      { platform: 'direct', provider: 'google', model: 'gemini-3.7-flash' } as AiModelInfo,
      false,
    ),
    {},
  );
  assert.deepEqual(
    resolveStructuredOutputConfig(
      { platform: 'openrouter', provider: 'openai', model: 'openai/gpt-5.6-terra' } as AiModelInfo,
      true,
    ),
    { method: 'jsonSchema', strict: true },
  );
});

test('invokeStructuredLlm sends Luna a non-strict JSON schema and returns the validated filter criteria', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  let capturedSchema: Record<string, unknown> | undefined;
  let capturedConfig: Record<string, unknown> | undefined;
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    withStructuredOutput: (schema: Record<string, unknown>, config: Record<string, unknown>) => {
      capturedSchema = schema;
      capturedConfig = config;
      return {
        invoke: async () => ({
          parsed: { topics: ['address'], criticalTerm: 'the neighborhood-dong' },
          raw: { content: '' },
        }),
      };
    },
  })) as unknown as typeof llmService.createLlmInstance;

  try {
    const result = await llmService.invokeStructuredLlm(
      [{ role: 'user', content: 'fixture' }],
      { platform: 'direct', provider: 'openai', model: 'gpt-5.6-luna', maxTokens: 2_000 } as AiModelInfo,
      'test-user',
      FilterCriteriaSchema,
    );

    // No tools: Luna rejects function tools under reasoning on /v1/chat/completions.
    assert.deepEqual(capturedConfig, {
      name: 'json_output_tool',
      includeRaw: true,
      method: 'jsonSchema',
      strict: false,
    });
    // A plain JSON schema, not the Zod object, so the converter cannot force `strict: true`.
    assert.equal(typeof (capturedSchema as any)?.parse, 'undefined');
    assert.equal((capturedSchema as any)?.type, 'object');
    assert.equal((capturedSchema as any)?.additionalProperties, false);
    assert.deepEqual(result, { topics: ['address'], criticalTerm: 'the neighborhood-dong' });
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
  }
});

test('Luna structured provider failure is rethrown so callers keep their fallback behavior', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    withStructuredOutput: () => ({
      invoke: async () => {
        throw new Error('provider rejected structured output');
      },
    }),
  })) as unknown as typeof llmService.createLlmInstance;

  try {
    await assert.rejects(
      llmService.invokeStructuredLlm(
        [{ role: 'user', content: 'fixture' }],
        { platform: 'direct', provider: 'openai', model: 'gpt-5.6-luna', maxTokens: 2_000 } as AiModelInfo,
        'test-user',
        FilterCriteriaSchema,
      ),
      /provider rejected structured output/,
    );
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
  }
});

test('invokeStructuredLlm validates native raw output when provider parsing is unavailable', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    withStructuredOutput: () => ({
      invoke: async () => ({ parsed: null, raw: { content: '{"properNouns":["Sample Lore"]}' } }),
    }),
  })) as unknown as typeof llmService.createLlmInstance;

  try {
    const result = await llmService.invokeStructuredLlm(
      [],
      { platform: 'direct', provider: 'openai', model: 'gpt-5.6-luna', maxTokens: 2_000 },
      'test-user',
      z.object({ properNouns: z.array(z.string()) }),
    );

    assert.deepEqual(result, { properNouns: ['Sample Lore'] });
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
  }
});

test('streamStructuredLlm returns a typed object while preserving raw delta callbacks', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  const deltas: string[] = [];
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    stream: async function* () {
      yield { content: '{"response":"Hel' };
      yield { content: 'lo","emotion":"happy"}' };
    },
  })) as unknown as typeof llmService.createLlmInstance;

  try {
    const result = await llmService.streamStructuredLlm(
      [],
      getAiModelInfo('openai/gpt-5.6-terra'),
      'test-user',
      (delta) => deltas.push(delta),
      z.object({ response: z.string(), emotion: z.string() }),
    );

    assert.deepEqual(result, { response: 'Hello', emotion: 'happy' });
    assert.deepEqual(deltas, ['{"response":"Hel', 'lo","emotion":"happy"}']);
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
  }
});

test('streamStructuredLlm continues a structured response that reaches the model output limit', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  const deltas: string[] = [];
  let streamCount = 0;
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    stream: async function* () {
      streamCount += 1;
      if (streamCount === 1) {
        yield { content: '{"response":"Hello' };
        yield { content: '', response_metadata: { finish_reason: 'length' } };
        return;
      }
      yield { content: ' world","emotion":"happy"}' };
      yield { content: '', response_metadata: { finish_reason: 'stop' } };
    },
  })) as unknown as typeof llmService.createLlmInstance;

  try {
    const result = await llmService.streamStructuredLlm(
      [],
      getAiModelInfo('openai/gpt-5.6-terra'),
      'test-user',
      (delta) => deltas.push(delta),
      z.object({ response: z.string(), emotion: z.string() }),
    );

    assert.deepEqual(result, { response: 'Hello world', emotion: 'happy' });
    assert.equal(streamCount, 2);
    assert.deepEqual(deltas, ['{"response":"Hello', ' world","emotion":"happy"}']);
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
  }
});

test('streamStructuredLlm recovers a complete caller subset before requesting a tracker continuation', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  let streamCount = 0;
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    stream: async function* () {
      streamCount += 1;
      yield { content: '{"response":"The scene is complete.","emotion":"happy","tracker":{"state":"cut' };
      yield { content: '', response_metadata: { finish_reason: 'length' } };
    },
  })) as unknown as typeof llmService.createLlmInstance;

  try {
    const result = await llmService.streamStructuredLlm(
      [],
      getAiModelInfo('openai/gpt-5.6-terra'),
      'test-user',
      () => undefined,
      z.object({ response: z.string(), emotion: z.string() }),
      {
        recoverStructuredOutput: (rawOutput) => {
          const trackerStart = rawOutput.indexOf(',"tracker"');
          return trackerStart < 0 ? undefined : JSON.parse(`${rawOutput.slice(0, trackerStart)}}`);
        },
      },
    );

    assert.deepEqual(result, { response: 'The scene is complete.', emotion: 'happy' });
    assert.equal(streamCount, 1);
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
  }
});

test('streamStructuredLlm preserves partial output after bounded continuation attempts', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  let streamCount = 0;
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    stream: async function* () {
      streamCount += 1;
      yield { content: streamCount === 1 ? '{"response":"kept' : ' and kept' };
      yield { content: '', response_metadata: { finish_reason: 'max_tokens' } };
    },
  })) as unknown as typeof llmService.createLlmInstance;

  try {
    await assert.rejects(
      llmService.streamStructuredLlm(
        [],
        getAiModelInfo('openai/gpt-5.6-terra'),
        'test-user',
        () => undefined,
        z.object({ response: z.string(), emotion: z.string() }),
      ),
      (error: unknown) => {
        assert.ok(error instanceof OutputLengthLimitError);
        assert.equal(error.rawOutput, '{"response":"kept and kept and kept');
        return true;
      },
    );
    assert.equal(streamCount, 3);
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
  }
});

test('repairStructuredLlmOutput delegates malformed output repair through structured invocation', async () => {
  const originalInvokeStructuredLlm = llmService.invokeStructuredLlm;
  let capturedPrompt = '';
  llmService.invokeStructuredLlm = (async (messages) => {
    capturedPrompt = String(messages[0]?.content ?? '');
    return { response: 'Hello', emotion: 'happy' };
  }) as typeof llmService.invokeStructuredLlm;

  try {
    const result = await llmService.repairStructuredLlmOutput(
      new StructuredOutputValidationError('The model returned malformed JSON.', '{"response":'),
      'test-user',
      z.object({ response: z.string(), emotion: z.string() }),
      { requiredSchema: '{"response": "string", "emotion": "string"}' },
    );

    assert.deepEqual(result, { response: 'Hello', emotion: 'happy' });
    assert.match(capturedPrompt, /PREVIOUS FAILED OUTPUT/);
    assert.match(capturedPrompt, /\{"response":/);
    assert.match(capturedPrompt, /"emotion": "string"/);
  } finally {
    llmService.invokeStructuredLlm = originalInvokeStructuredLlm;
  }
});

test('invokeStructuredLlm logs structured parse failures without raw output content', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  const originalWarn = flowLogger.warn;
  const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    // The native path returns no parsed object, so parsing falls back to the raw content, which is
    // where a malformed payload surfaces.
    withStructuredOutput: () => ({
      invoke: async () => ({ parsed: undefined, raw: { content: '{"properNouns":' } }),
    }),
    invoke: async () => ({ content: '{"properNouns":' }),
  })) as unknown as typeof llmService.createLlmInstance;
  flowLogger.warn = ((_module, message, data) => {
    warnings.push({ message, data });
  }) as typeof flowLogger.warn;

  try {
    await assert.rejects(
      () =>
        llmService.invokeStructuredLlm(
          [],
          getAiModelInfo('openai/gpt-5.6-terra'),
          'test-user',
          z.object({ properNouns: z.array(z.string()) }),
        ),
      StructuredOutputValidationError,
    );

    // OpenRouter models take the native json_schema path first, so the sequence is: the native
    // attempt produced no parsed object, then the raw-content fallback failed to parse.
    assert.equal(warnings.length, 2);
    assert.equal(warnings[0].message, 'structuredOutput.nativeParseFallback');
    assert.equal(warnings[1].message, 'structuredOutput.parseFailed');
    assert.equal(warnings[1].data?.reason, 'The model returned malformed JSON.');
    assert.equal(warnings[1].data?.rawOutputLength, 15);
    assert.equal(Object.hasOwn(warnings[1].data ?? {}, 'rawOutput'), false);
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
    flowLogger.warn = originalWarn;
  }
});

test('getRequiredApiKeyType maps every supported platform and provider', () => {
  assert.equal(getRequiredApiKeyType('openrouter', 'anthropic'), 'openrouterApiKey');
  assert.equal(getRequiredApiKeyType('direct', 'openai'), 'openaiApiKey');
  assert.equal(getRequiredApiKeyType('direct', 'anthropic'), 'anthropicApiKey');
  assert.equal(getRequiredApiKeyType('direct', 'google'), 'googleApiKey');
  assert.equal(getRequiredApiKeyType('direct', 'unknown'), undefined);
  assert.equal(getRequiredApiKeyType('unknown', 'openai'), undefined);
});

test('createLlmInstance refuses to fall back to the server key when the user has none', async () => {
  const originalGetKeys = credentialStore.getDecryptedUserApiKeys;
  credentialStore.getDecryptedUserApiKeys = (async () => ({})) as typeof originalGetKeys;

  try {
    // direct/openai is the case that used to silently borrow the server's embedding key.
    await assert.rejects(llmService.createLlmInstance(getAiModelInfo('gpt-5.6-terra'), 'user-1'), (error: unknown) => {
      assert.ok(error instanceof ApiKeyError);
      assert.equal(error.reason, 'missing');
      assert.equal(error.keyType, 'openaiApiKey');
      assert.equal(error.status, 400);
      return true;
    });

    await assert.rejects(
      llmService.createLlmInstance(getAiModelInfo('openai/gpt-5.6-terra'), 'user-1'),
      (error: unknown) => {
        assert.ok(error instanceof ApiKeyError);
        assert.equal(error.keyType, 'openrouterApiKey');
        return true;
      },
    );
  } finally {
    credentialStore.getDecryptedUserApiKeys = originalGetKeys;
  }
});

test('migration route fence selects OpenRouter with both keys and fails closed before dispatch', async () => {
  const originalGetKeys = credentialStore.getDecryptedUserApiKeys;
  credentialStore.getDecryptedUserApiKeys = (async () => ({
    openaiApiKey: 'direct-test-key',
    openrouterApiKey: 'router-test-key',
  })) as typeof originalGetKeys;
  const requiredRoute = RECAP_INNER_OPENROUTER_MODEL;
  try {
    const routed = await llmService.createLlmInstance(RECAP_INNER_OPENROUTER_MODEL, 'user-1', { requiredRoute });
    assert.equal((routed as any).lc_kwargs?.configuration?.baseURL, 'https://openrouter.ai/api/v1');
    await assert.rejects(
      llmService.createLlmInstance(RECAP_GENERATION_MODEL, 'user-1', { requiredRoute }),
      /Required route unavailable or mismatched/,
    );
    credentialStore.getDecryptedUserApiKeys = (async () => ({
      openaiApiKey: 'direct-test-key',
    })) as typeof originalGetKeys;
    await assert.rejects(
      llmService.createLlmInstance(RECAP_INNER_OPENROUTER_MODEL, 'user-1', { requiredRoute }),
      /Required route unavailable or mismatched/,
    );
  } finally {
    credentialStore.getDecryptedUserApiKeys = originalGetKeys;
  }
});

test('createLlmInstance captures requested and resolved endpoints for the actual provider route', async () => {
  const originalGetKeys = credentialStore.getDecryptedUserApiKeys;
  credentialStore.getDecryptedUserApiKeys = (async () => ({
    openrouterApiKey: 'router-test-key',
  })) as typeof originalGetKeys;
  const routes: ProviderRouteEvidence[] = [];
  try {
    await withProviderEvidence(
      {
        path: 'unused-test-evidence.jsonl',
        runId: 'run-route-evidence-test',
        purpose: 'route-test',
        onRouteResolved: async (route) => {
          routes.push(route as unknown as ProviderRouteEvidence);
        },
      },
      async () => {
        await llmService.createLlmInstance(RECAP_GENERATION_MODEL, 'user-1');
      },
    );
    assert.deepEqual(routes, [
      {
        requestedPlatform: 'direct',
        requestedProvider: 'openai',
        requestedModel: RECAP_GENERATION_MODEL.model,
        requestedEndpoint: 'https://api.openai.com/v1/chat/completions',
        effectivePlatform: 'openrouter',
        effectiveProvider: 'openai',
        effectiveModel: 'openai/gpt-5.6-terra',
        effectiveEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
      },
    ]);
  } finally {
    credentialStore.getDecryptedUserApiKeys = originalGetKeys;
  }
});

test('single-attempt invocation sets SDK maxRetries to zero without changing the default', async () => {
  const originalGetKeys = credentialStore.getDecryptedUserApiKeys;
  credentialStore.getDecryptedUserApiKeys = (async () => ({
    openrouterApiKey: 'router-test-key',
  })) as typeof originalGetKeys;
  try {
    const ordinary = await llmService.createLlmInstance(RECAP_INNER_OPENROUTER_MODEL, 'user-1');
    const reviewed = await llmService.createLlmInstance(RECAP_INNER_OPENROUTER_MODEL, 'user-1', {
      singleAttempt: true,
    });
    assert.notEqual((ordinary as any).lc_kwargs?.maxRetries, 0);
    assert.equal((reviewed as any).lc_kwargs?.maxRetries, 0);
  } finally {
    credentialStore.getDecryptedUserApiKeys = originalGetKeys;
  }
});

test('relationship OpenRouter transport capture preserves the complete response body and metadata', async () => {
  const originalGetKeys = credentialStore.getDecryptedUserApiKeys;
  const originalFetch = globalThis.fetch;
  const capture: ProviderTransportCapture = {};
  const rawBody = JSON.stringify({ id: 'req-fixture', model: 'openai/gpt-5.6-terra', usage: { cost: 0 } });
  credentialStore.getDecryptedUserApiKeys = (async () => ({
    openrouterApiKey: 'fixture-key',
  })) as typeof originalGetKeys;
  globalThis.fetch = (async () =>
    new Response(rawBody, { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    const client = await llmService.createLlmInstance(RECAP_INNER_OPENROUTER_MODEL, 'user-1', {
      captureRawProviderResponse: true,
      providerTransportCapture: capture,
    });
    const configuredFetch = (client as any).lc_kwargs?.configuration?.fetch as typeof fetch;
    assert.equal(typeof configuredFetch, 'function');
    const requestUrl = 'https://openrouter.ai/api/v1/chat/completions';
    const response = await configuredFetch(requestUrl);
    assert.equal(response.status, 200);
    assert.equal(capture.requestUrl, requestUrl);
    assert.equal(capture.requestMethod, 'GET');
    assert.equal(capture.rawRequestBody, '');
    assert.equal(capture.status, 200);
    assert.equal(capture.contentType, 'application/json');
    assert.equal(capture.rawBody, rawBody);
    assert.equal(capture.rawBodyBase64, Buffer.from(rawBody).toString('base64'));
    assert.equal(capture.complete, true);
    assert.equal(capture.attemptCount, 1);
  } finally {
    credentialStore.getDecryptedUserApiKeys = originalGetKeys;
    globalThis.fetch = originalFetch;
  }
});

test('captured LLM evidence pairs the actual fetch URL with its own request route', async () => {
  const originalGetKeys = credentialStore.getDecryptedUserApiKeys;
  const originalValidateTokenCount = llmService.validateTokenCount;
  const originalFetch = globalThis.fetch;
  const directory = await mkdtemp(join(tmpdir(), 'llm-route-pairing-'));
  const evidencePath = join(directory, 'evidence.jsonl');
  const fetchUrls: string[] = [];
  const rawBody = JSON.stringify({
    id: 'resp_fixture',
    object: 'response',
    created_at: 1792043000,
    model: 'openai/gpt-5.6-terra',
    status: 'completed',
    output: [
      {
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: '{"text":"ok"}', annotations: [] }],
      },
    ],
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
  });
  credentialStore.getDecryptedUserApiKeys = (async () => ({
    openrouterApiKey: 'fixture-only-key',
  })) as typeof originalGetKeys;
  llmService.validateTokenCount = (async () => undefined) as typeof originalValidateTokenCount;
  globalThis.fetch = (async (input) => {
    fetchUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return new Response(rawBody, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  try {
    const result = await withProviderEvidence(
      { path: evidencePath, runId: 'run-llm-route-pairing', purpose: 'llm-route-pairing-test' },
      () =>
        llmService.invokeStructuredLlm(
          [{ role: 'user', content: 'fixture prompt' }],
          RECAP_INNER_OPENROUTER_MODEL,
          'user-1',
          z.object({ text: z.string() }),
          { captureRawProviderResponse: true, singleAttempt: true },
        ),
    );
    assert.deepEqual(result, { text: 'ok' });
    assert.deepEqual(fetchUrls, ['https://openrouter.ai/api/v1/responses']);
    const records = (await readFile(evidencePath, 'utf8'))
      .trimEnd()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { type: string; input?: Record<string, unknown>; output?: Record<string, unknown> },
      );
    const providerRecords = records.filter((record) => record.type === 'request' || record.type === 'response');
    assert.equal(providerRecords.length, 2);
    const requestRecord = providerRecords.find((record) => record.type === 'request');
    const responseRecord = providerRecords.find((record) => record.type === 'response');
    const requestRoute = requestRecord?.input?.routeMetadata as ProviderRouteEvidence | undefined;
    const responseRoute = responseRecord?.output?.routeMetadata as ProviderRouteEvidence | undefined;
    assert.equal(requestRoute?.effectiveModel, 'openai/gpt-5.6-terra');
    assert.deepEqual(responseRoute, requestRoute);
    assert.equal(responseRecord?.output?.transportUrl, fetchUrls[0]);
  } finally {
    credentialStore.getDecryptedUserApiKeys = originalGetKeys;
    llmService.validateTokenCount = originalValidateTokenCount;
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test('LLM evidence append failure prevents the real adapter from reaching HTTP', async () => {
  const originalGetKeys = credentialStore.getDecryptedUserApiKeys;
  const originalValidateTokenCount = llmService.validateTokenCount;
  const originalFetch = globalThis.fetch;
  const directory = await mkdtemp(join(tmpdir(), 'llm-evidence-fail-closed-'));
  const sinkPath = join(directory, 'evidence.jsonl');
  await mkdir(sinkPath);
  let fetchCalls = 0;
  credentialStore.getDecryptedUserApiKeys = (async () => ({
    openrouterApiKey: 'fixture-only-key',
  })) as typeof originalGetKeys;
  llmService.validateTokenCount = (async () => undefined) as typeof originalValidateTokenCount;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('fetch must not run after evidence failure');
  }) as typeof fetch;

  try {
    await withProviderEvidence({ path: sinkPath, runId: 'run-sink-failure', purpose: 'fail-closed-test' }, async () => {
      await assert.rejects(
        llmService.invokeStructuredLlm(
          [{ role: 'user', content: 'fixture prompt' }],
          RECAP_INNER_OPENROUTER_MODEL,
          'user-1',
          z.object({ text: z.string() }),
          { captureRawProviderResponse: true, singleAttempt: true },
        ),
      );
    });
    assert.equal(fetchCalls, 0);
  } finally {
    credentialStore.getDecryptedUserApiKeys = originalGetKeys;
    llmService.validateTokenCount = originalValidateTokenCount;
    globalThis.fetch = originalFetch;
    await rm(directory, { recursive: true, force: true });
  }
});

test('invokeLlm reports a provider-refused key as a rejected-key error', async () => {
  const originalCreateLlmInstance = llmService.createLlmInstance;
  const originalValidateTokenCount = llmService.validateTokenCount;
  llmService.validateTokenCount = (async () => undefined) as typeof llmService.validateTokenCount;
  llmService.createLlmInstance = (async () => ({
    invoke: async () => {
      throw Object.assign(new Error('Incorrect API key provided'), { status: 401 });
    },
  })) as unknown as typeof llmService.createLlmInstance;

  const originalErrorLogger = flowLogger.error;
  flowLogger.error = (() => undefined) as typeof flowLogger.error;

  try {
    await assert.rejects(
      llmService.invokeLlm([{ role: 'user', content: 'hi' }], getAiModelInfo('gpt-5.6-terra'), 'user-1'),
      (error: unknown) => {
        assert.ok(error instanceof ApiKeyError);
        assert.equal(error.reason, 'rejected');
        assert.equal(error.keyType, 'openaiApiKey');
        assert.equal(error.status, 401);
        return true;
      },
    );
  } finally {
    llmService.createLlmInstance = originalCreateLlmInstance;
    llmService.validateTokenCount = originalValidateTokenCount;
    flowLogger.error = originalErrorLogger;
  }
});

for (const mode of ['invokeStructuredLlm', 'streamStructuredLlm'] as const) {
  test(`${mode} normalizes rejected provider credentials`, async () => {
    const create = llmService.createLlmInstance;
    const validate = llmService.validateTokenCount;
    llmService.validateTokenCount = (async () => undefined) as typeof validate;
    llmService.createLlmInstance = (async () => ({
      withStructuredOutput: () => ({
        invoke: async () => {
          throw Object.assign(new Error('invalid key'), { status: 401 });
        },
      }),
      invoke: async () => {
        throw Object.assign(new Error('invalid key'), { status: 401 });
      },
      stream: async () => {
        throw Object.assign(new Error('invalid key'), { status: 401 });
      },
    })) as unknown as typeof create;
    try {
      await assert.rejects(
        mode === 'invokeStructuredLlm'
          ? llmService.invokeStructuredLlm(
              [],
              getAiModelInfo('openai/gpt-5.6-terra'),
              'user',
              z.object({ text: z.string() }),
            )
          : llmService.streamStructuredLlm(
              [],
              getAiModelInfo('openai/gpt-5.6-terra'),
              'user',
              () => {},
              z.object({ text: z.string() }),
            ),
        (error: unknown) =>
          error instanceof ApiKeyError && error.keyType === 'openrouterApiKey' && error.reason === 'rejected',
      );
    } finally {
      llmService.createLlmInstance = create;
      llmService.validateTokenCount = validate;
    }
  });
}

const googleFlash = getAiModelInfo('gemini-3.7-flash');
const openaiMini = getAiModelInfo('gpt-4o-mini');

const systemMessage = (content: string) => ({ role: 'system' as const, content });
const userMessage = (content: string) => ({ role: 'user' as const, content });

test('direct-Google collapses consecutive leading systems preserving order and content', () => {
  const messages = [
    systemMessage('PLACEHOLDER_FORMAT'),
    systemMessage('PLACEHOLDER_STATIC'),
    systemMessage('PLACEHOLDER_MEMORY'),
    systemMessage('PLACEHOLDER_CONTRACT'),
    userMessage('PLACEHOLDER_HISTORY_USER'),
    { role: 'assistant' as const, content: 'PLACEHOLDER_HISTORY_ASSISTANT' },
    userMessage('PLACEHOLDER_CURRENT_TURN'),
  ];

  const prepared = prepareProviderMessages(messages, googleFlash);

  assert.equal(prepared.length, 4);
  assert.equal(prepared[0]?.role, 'system');
  assert.equal(
    prepared[0]?.content,
    'PLACEHOLDER_FORMAT\n\nPLACEHOLDER_STATIC\n\nPLACEHOLDER_MEMORY\n\nPLACEHOLDER_CONTRACT',
  );
  // Everything after the leading prefix keeps order and identity.
  assert.deepEqual(
    prepared.slice(1).map((message) => message.role),
    ['user', 'assistant', 'user'],
  );
  for (let index = 1; index < prepared.length; index += 1) {
    assert.strictEqual(prepared[index], messages[index + 3]);
  }
});

test('non-Google messages pass through byte- and identity-equivalent', () => {
  const messages = [systemMessage('A'), systemMessage('B'), userMessage('C')];

  assert.strictEqual(prepareProviderMessages(messages, openaiMini), messages);
  assert.strictEqual(
    prepareProviderMessages(messages, { ...googleFlash, platform: 'openrouter', provider: 'google' } as AiModelInfo),
    messages,
  );
});

test('single-system, system-free, empty, and late-system shapes are left untouched', () => {
  const single = [systemMessage('A'), userMessage('B')];
  assert.strictEqual(collapseLeadingSystemMessages(single), single);

  const userFirst = [userMessage('A')];
  assert.strictEqual(collapseLeadingSystemMessages(userFirst), userFirst);
  assert.deepEqual(collapseLeadingSystemMessages([]), []);

  // A system after a non-system message is not reordered or hidden: it stays in place
  // so the provider still rejects that unsupported shape explicitly.
  const lateSystem = [systemMessage('A'), userMessage('B'), systemMessage('LATE')];
  const prepared = prepareProviderMessages(lateSystem, googleFlash);
  assert.strictEqual(prepared, lateSystem);
  assert.deepEqual(
    prepared.map((message) => message.role),
    ['system', 'user', 'system'],
  );
});

test('normalized Google messages satisfy the converter shape: one lead system, alternating roles', () => {
  // Mirrors the installed converter's two documented branches (non-first system throws;
  // consecutive equal roles throw) without importing its internals or snapshotting prompts.
  const messages = [
    systemMessage('PLACEHOLDER_FORMAT'),
    systemMessage('PLACEHOLDER_STATIC'),
    systemMessage('PLACEHOLDER_CONTRACT'),
    userMessage('PLACEHOLDER_HISTORY_USER'),
    { role: 'assistant' as const, content: 'PLACEHOLDER_HISTORY_ASSISTANT' },
    userMessage('PLACEHOLDER_CURRENT_TURN'),
  ];

  const prepared = prepareProviderMessages(messages, googleFlash);
  const roles = prepared.map((message) => message.role);

  assert.equal(
    roles.findIndex((role, index) => role === 'system' && index !== 0),
    -1,
  );
  for (let index = 1; index < roles.length; index += 1) {
    assert.notEqual(roles[index], roles[index - 1]);
  }
  assert.strictEqual(prepared.at(-1), messages.at(-1));
});

for (const mode of ['invokeStructuredLlm', 'streamStructuredLlm'] as const) {
  test(`${mode} sends one combined leading system message for direct Google`, async () => {
    const create = llmService.createLlmInstance;
    const validate = llmService.validateTokenCount;
    llmService.validateTokenCount = (async () => undefined) as typeof validate;
    let captured: { getType: () => string; content: unknown }[] = [];
    const capture = async (messages: { getType: () => string; content: unknown }[]): Promise<never> => {
      captured = messages;
      throw new Error('STOP_AFTER_CAPTURE');
    };
    llmService.createLlmInstance = (async () => ({
      withStructuredOutput: () => ({ invoke: capture }),
      invoke: capture,
      stream: capture,
    })) as unknown as typeof create;

    const input = [systemMessage('PLACEHOLDER_A'), systemMessage('PLACEHOLDER_B'), userMessage('PLACEHOLDER_Q')];
    try {
      await assert.rejects(
        mode === 'invokeStructuredLlm'
          ? llmService.invokeStructuredLlm(input, googleFlash, 'user-1', z.object({ text: z.string() }))
          : llmService.streamStructuredLlm(input, googleFlash, 'user-1', () => {}, z.object({ text: z.string() })),
        /STOP_AFTER_CAPTURE/,
      );

      const leading = captured.filter((message) => message.getType() === 'system');
      assert.equal(leading.length, 1);
      const combined = String(leading[0]?.content);
      const first = combined.indexOf('PLACEHOLDER_A');
      const second = combined.indexOf('PLACEHOLDER_B');
      assert.ok(first >= 0 && second > first);
      assert.deepEqual(
        captured.map((message) => message.getType()),
        ['system', 'human'],
      );
    } finally {
      llmService.createLlmInstance = create;
      llmService.validateTokenCount = validate;
    }
  });
}

test('utility reasoning policy is low for capable providers and omitted for unsupported ones', () => {
  const capable = [
    { platform: 'direct', provider: 'google', model: 'gemini-3.7-flash' },
    { platform: 'direct', provider: 'google', model: 'gemini-3.1-pro-preview' },
    { platform: 'direct', provider: 'openai', model: 'gpt-5.6-luna' },
    { platform: 'direct', provider: 'openai', model: 'gpt-5.6-terra' },
    { platform: 'openrouter', provider: 'x-ai', model: 'x-ai/grok-4.7' },
    { platform: 'openrouter', provider: 'openai', model: 'openai/gpt-5.6-terra' },
    { platform: 'openrouter', provider: 'google', model: 'google/gemini-3.8-flash' },
  ] as const;
  for (const model of capable) assert.equal(resolveUtilityReasoningEffort(model as AiModelInfo), 'low', model.model);

  const unsupported = [
    { platform: 'direct', provider: 'anthropic', model: 'claude-sonnet-5' },
    { platform: 'direct', provider: 'openai', model: 'gpt-4o-mini' },
    { platform: 'direct', provider: 'google', model: 'gemini-2.5-pro' },
    { platform: 'openrouter', provider: 'anthropic', model: 'anthropic/claude-sonnet-5' },
    { platform: 'openrouter', provider: 'x-ai', model: 'x-ai/unknown-model' },
  ] as const;
  for (const model of unsupported)
    assert.equal(resolveUtilityReasoningEffort(model as AiModelInfo), undefined, model.model);
});

test('Grok 4.7 is registered on OpenRouter only with limits and xAI utility affinity', () => {
  const grok = getAiModelInfo('x-ai/grok-4.7');
  assert.deepEqual(
    { platform: grok.platform, provider: grok.provider, model: grok.model },
    { platform: 'openrouter', provider: 'x-ai', model: 'x-ai/grok-4.7' },
  );
  const limits = MODEL_LIMITS_INFO['x-ai/grok-4.7'];
  assert.ok(limits, 'missing Grok 4.7 limits');
  assert.ok(limits!.contextWindow > 0 && limits!.maxOutputTokens > 0);
  assert.equal(getRequiredApiKeyType('openrouter', 'x-ai'), 'openrouterApiKey');
  // No direct xAI provider was added.
  assert.equal('xai' in (SUPPORTED_MODEL_INFO.direct as Record<string, unknown>), false);
  assert.equal('x-ai' in (SUPPORTED_MODEL_INFO.direct as Record<string, unknown>), false);

  // Utility resolution stays on OpenRouter/xAI and therefore on the same OpenRouter credential.
  const utility = resolveUtilityModelInfo('x-ai/grok-4.7');
  assert.deepEqual(
    { platform: utility.platform, provider: utility.provider, model: utility.model },
    { platform: 'openrouter', provider: 'x-ai', model: 'x-ai/grok-4.7' },
  );
});

test('createLlmInstance transmits the low utility effort on capable providers and omits it elsewhere', async () => {
  const originalGetKeys = credentialStore.getDecryptedUserApiKeys;
  credentialStore.getDecryptedUserApiKeys = (async () => ({
    openaiApiKey: 'fixture-openai',
    googleApiKey: 'fixture-google',
    anthropicApiKey: 'fixture-anthropic',
    openrouterApiKey: 'fixture-openrouter',
  })) as typeof originalGetKeys;
  const utility = { utilityReasoning: true } as const;

  try {
    const openai = await llmService.createLlmInstance(getAiModelInfo('gpt-5.6-luna'), 'user-1', utility);
    assert.deepEqual((openai as unknown as { reasoning?: unknown }).reasoning, { effort: 'low' });

    const google = await llmService.createLlmInstance(getAiModelInfo('gemini-3.7-flash'), 'user-1', utility);
    assert.deepEqual((google as unknown as { thinkingConfig?: unknown }).thinkingConfig, { thinkingLevel: 'LOW' });

    const grok = await llmService.createLlmInstance(getAiModelInfo('x-ai/grok-4.7'), 'user-1', utility);
    assert.deepEqual((grok as unknown as { modelKwargs?: unknown }).modelKwargs, {
      // OpenRouter is told to honour the parameters actually sent, so a json_schema request is
      // never routed to an endpoint that cannot serve it.
      provider: { require_parameters: true },
      reasoning: { effort: 'low', exclude: true },
    });

    // Unsupported provider: override omitted, no failure.
    const anthropic = await llmService.createLlmInstance(
      getAiModelInfo('claude-haiku-4-5-20251001'),
      'user-1',
      utility,
    );
    assert.equal((anthropic as unknown as { reasoning?: unknown }).reasoning, undefined);
    assert.equal((anthropic as unknown as { thinkingConfig?: unknown }).thinkingConfig, undefined);

    // Response/persona default path: no explicit reasoning/thinking override anywhere.
    const defaultOpenai = await llmService.createLlmInstance(getAiModelInfo('gpt-5.6-luna'), 'user-1');
    assert.equal((defaultOpenai as unknown as { reasoning?: unknown }).reasoning, undefined);
    const defaultGoogle = await llmService.createLlmInstance(getAiModelInfo('gemini-3.7-flash'), 'user-1');
    assert.equal((defaultGoogle as unknown as { thinkingConfig?: unknown }).thinkingConfig, undefined);
    const defaultGrok = await llmService.createLlmInstance(getAiModelInfo('x-ai/grok-4.7'), 'user-1');
    assert.equal(
      (defaultGrok as unknown as { modelKwargs?: { reasoning?: unknown } }).modelKwargs?.reasoning,
      undefined,
    );
  } finally {
    credentialStore.getDecryptedUserApiKeys = originalGetKeys;
  }
});

test('response streaming and invocation retain provider-default reasoning', async () => {
  const originalCreate = llmService.createLlmInstance;
  const originalValidate = llmService.validateTokenCount;
  const capturedOptions: Array<{ utilityReasoning?: boolean; reasoningEffort?: string } | undefined> = [];
  llmService.validateTokenCount = (async () => undefined) as typeof originalValidate;
  llmService.createLlmInstance = (async (
    _ai: unknown,
    _userId: string,
    options?: { utilityReasoning?: boolean; reasoningEffort?: string },
  ) => {
    capturedOptions.push(options);
    return {
      stream: async function* () {
        yield { content: '{"text":"ok"}' };
        yield { content: '', response_metadata: { finish_reason: 'stop' } };
      },
      invoke: async () => ({ content: 'ok' }),
    };
  }) as unknown as typeof originalCreate;

  try {
    await llmService.streamLlm([{ role: 'user', content: 'x' }], getAiModelInfo('gpt-5.6-terra'), 'user-1', () => {});
    await llmService.streamStructuredLlm(
      [{ role: 'user', content: 'x' }],
      getAiModelInfo('gpt-5.6-terra'),
      'user-1',
      () => {},
      z.object({ text: z.string() }),
    );
    assert.equal(capturedOptions.length, 2);
    for (const options of capturedOptions) {
      assert.equal(options?.utilityReasoning, undefined);
      assert.equal(options?.reasoningEffort, undefined);
    }
  } finally {
    llmService.createLlmInstance = originalCreate;
    llmService.validateTokenCount = originalValidate;
  }
});
