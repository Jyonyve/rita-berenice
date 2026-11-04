import assert from 'node:assert/strict';
import test from 'node:test';
import type { Term } from '@rita-berenice/shared/api';
import { type AiModelInfo } from '@rita-berenice/shared/domain';
import { resolveUtilityModelInfo } from '@rita-berenice/shared/util';
import { credentialStore } from '../store/credentialStore.js';
import { termStore } from '../store/termStore.js';
import { llmService } from './llmService.js';
import { ragQueryService } from './ragQueryService.js';

// Provider-affine contract: the query transform must run on the same platform/provider as the
// turn's own model. It must never inspect another provider's configured keys and must never fall
// back to a different provider. These tests pin that contract and the preserved fail-open behavior.

const googleModel: AiModelInfo = {
  platform: 'direct',
  provider: 'google',
  model: 'gemini-3.7-flash',
  maxTokens: 8192,
} as AiModelInfo;

const emptyTerms = () => ({
  terms: [] as Term[],
  term: undefined as unknown as Term,
  characterTermInfos: [],
  sessionTermInfos: [],
});

const stubCredentialMetadataToFail = () => {
  const original = credentialStore.getUserApiKeyMetadata;
  let called = false;
  credentialStore.getUserApiKeyMetadata = (async () => {
    called = true;
    throw new Error('credential metadata must not be read during the query transform');
  }) as typeof credentialStore.getUserApiKeyMetadata;
  return {
    wasCalled: () => called,
    restore: () => {
      credentialStore.getUserApiKeyMetadata = original;
    },
  };
};

test('utility routing is provider-affine for every supported platform/provider', () => {
  const cases: Array<[string, string, string, string]> = [
    ['gemini-3.7-flash', 'direct', 'google', 'gemini-3.7-flash'],
    ['gpt-5.6-terra', 'direct', 'openai', 'gpt-6-luna'],
    ['claude-sonnet-5', 'direct', 'anthropic', 'claude-haiku-4-5-20251001'],
    ['openai/gpt-5.6-terra', 'openrouter', 'openai', 'openai/gpt-5.6-terra'],
    ['google/gemini-3.5-flash', 'openrouter', 'google', 'google/gemini-3.5-flash'],
    ['anthropic/claude-sonnet-5', 'openrouter', 'anthropic', 'anthropic/claude-sonnet-4.6'],
    ['x-ai/grok-4.7', 'openrouter', 'x-ai', 'x-ai/grok-4.7'],
  ];
  for (const [turnModel, platform, provider, model] of cases) {
    const utility = resolveUtilityModelInfo(turnModel);
    assert.deepEqual(
      { platform: utility.platform, provider: utility.provider, model: utility.model },
      { platform, provider, model },
      `turn ${turnModel} must resolve to its own provider's utility model`,
    );
  }
});

test('llmService no longer exposes the credential-metadata transform resolver', () => {
  assert.equal((llmService as unknown as Record<string, unknown>).resolveChatUtilityModelInfo, undefined);
});

test('transformQuery runs both transform calls on the passed provider-affine model and never reads credential metadata', async () => {
  const guard = stubCredentialMetadataToFail();
  const originalTerms = termStore.getTermsForSession;
  const originalInvoke = llmService.invokeLlm;
  const originalStructured = llmService.invokeStructuredLlm;
  const seen: string[] = [];
  termStore.getTermsForSession = async () => emptyTerms();
  llmService.invokeLlm = (async (_messages: unknown, aiModelInfo: AiModelInfo) => {
    seen.push(`translate:${aiModelInfo.model}`);
    return 'translated';
  }) as typeof llmService.invokeLlm;
  llmService.invokeStructuredLlm = (async (_messages: unknown, aiModelInfo: AiModelInfo) => {
    seen.push(`extract:${aiModelInfo.model}`);
    return {};
  }) as typeof llmService.invokeStructuredLlm;
  try {
    const result = await ragQueryService.transformQuery('raw', 'session-1', 'user-1', 'user', 'char', googleModel);
    assert.deepEqual([...seen].sort(), ['extract:gemini-3.7-flash', 'translate:gemini-3.7-flash']);
    assert.equal(guard.wasCalled(), false, 'transform must not read credential metadata');
    assert.equal(result.translatedQuery, 'translated');
  } finally {
    guard.restore();
    termStore.getTermsForSession = originalTerms;
    llmService.invokeLlm = originalInvoke;
    llmService.invokeStructuredLlm = originalStructured;
  }
});

test('transform requests the centralized low utility reasoning on both parallel calls', async () => {
  const originalTerms = termStore.getTermsForSession;
  const originalInvoke = llmService.invokeLlm;
  const originalStructured = llmService.invokeStructuredLlm;
  let translateOptions: unknown;
  let extractOptions: unknown;
  termStore.getTermsForSession = async () => emptyTerms();
  llmService.invokeLlm = (async (_messages: unknown, _aiModelInfo: AiModelInfo, _userId: string, options?: unknown) => {
    translateOptions = options;
    return 'translated';
  }) as typeof llmService.invokeLlm;
  llmService.invokeStructuredLlm = (async (
    _messages: unknown,
    _aiModelInfo: AiModelInfo,
    _userId: string,
    _schema?: unknown,
    options?: unknown,
  ) => {
    extractOptions = options;
    return {};
  }) as typeof llmService.invokeStructuredLlm;
  try {
    await ragQueryService.transformQuery('raw', 'session-1', 'user-1', 'user', 'char', googleModel);
    assert.deepEqual(translateOptions, { utilityReasoning: true });
    assert.deepEqual(extractOptions, { utilityReasoning: true });
  } finally {
    termStore.getTermsForSession = originalTerms;
    llmService.invokeLlm = originalInvoke;
    llmService.invokeStructuredLlm = originalStructured;
  }
});

test('extraction success keeps criteria and expanded queries on the provider-affine model', async () => {
  const originalTerms = termStore.getTermsForSession;
  const originalInvoke = llmService.invokeLlm;
  const originalStructured = llmService.invokeStructuredLlm;
  const seenStructuredModels: string[] = [];
  termStore.getTermsForSession = async () => emptyTerms();
  llmService.invokeLlm = (async () => 'translated query') as typeof llmService.invokeLlm;
  llmService.invokeStructuredLlm = (async (_messages: unknown, aiModelInfo: AiModelInfo) => {
    seenStructuredModels.push(aiModelInfo.model);
    return { topics: ['address'], keywords: ['address'], criticalTerm: 'the neighborhood-dong' };
  }) as typeof llmService.invokeStructuredLlm;
  try {
    const result = await ragQueryService.transformQuery(
      'raw input',
      'session-1',
      'user-1',
      'user',
      'char',
      googleModel,
    );
    assert.deepEqual(seenStructuredModels, ['gemini-3.7-flash']);
    assert.equal(result.criticalTerm, 'the neighborhood-dong');
    assert.deepEqual(result.filterCriteria, {
      topics: ['address'],
      keywords: ['address'],
      criticalTerm: 'the neighborhood-dong',
    });
    assert.ok(result.queryTexts.length > 2, 'expanded queries should be present');
  } finally {
    termStore.getTermsForSession = originalTerms;
    llmService.invokeLlm = originalInvoke;
    llmService.invokeStructuredLlm = originalStructured;
  }
});

test('fail-open parsing is preserved within the provider when both calls fail', async () => {
  const originalTerms = termStore.getTermsForSession;
  const originalInvoke = llmService.invokeLlm;
  const originalStructured = llmService.invokeStructuredLlm;
  termStore.getTermsForSession = async () => emptyTerms();
  llmService.invokeLlm = async () => {
    throw new Error('translate down');
  };
  llmService.invokeStructuredLlm = async () => {
    throw new Error('extract down');
  };
  try {
    const result = await ragQueryService.transformQuery(
      'raw input',
      'session-1',
      'user-1',
      'user',
      'char',
      googleModel,
    );
    assert.deepEqual(result.queryTexts, ['raw input']);
    assert.equal(result.translatedQuery, 'raw input');
    assert.deepEqual(result.termAliases, []);
  } finally {
    termStore.getTermsForSession = originalTerms;
    llmService.invokeLlm = originalInvoke;
    llmService.invokeStructuredLlm = originalStructured;
  }
});
