import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getModelRoutes,
  hasModelRoute,
  ModelRouteUnavailableError,
  resolveModelRouteInfo,
  toOpenRouterModelId,
  toSemanticModelId,
} from './aiModelUtils.js';
import {
  MODEL_LIMITS_INFO,
  SELECTABLE_MODEL_INFO,
  SUPPORTED_MODEL_INFO,
  UTILITY_MODEL_INFO,
} from '../config/supportAiModelInfo.js';
import { supportsUtilityReasoningEffort } from '../config/reasoningPolicy.js';
import type { AiModelInfo, ApiKeyType } from '../domain/index.js';

// The generic router resolves concrete provider wire ids only; the unversioned
// policy alias (`RECAP_INNER_MODEL_ID`) is mapped to these ids by the alias
// table before routing, so this suite keeps exact wire fixtures deliberately.
const terra = (platform: 'direct' | 'openrouter'): AiModelInfo =>
  ({
    platform,
    provider: 'openai',
    model: platform === 'openrouter' ? 'openai/gpt-5.6-terra' : 'gpt-5.6-terra',
    maxTokens: 8_192,
  }) as AiModelInfo;

const DIRECT_ONLY: ApiKeyType[] = ['openaiApiKey'];
const OPENROUTER_ONLY: ApiKeyType[] = ['openrouterApiKey'];
const BOTH: ApiKeyType[] = ['openaiApiKey', 'openrouterApiKey'];
const NEITHER: ApiKeyType[] = [];

test('direct-only credential keeps the requested direct route', () => {
  const resolved = resolveModelRouteInfo(terra('direct'), DIRECT_ONLY);
  assert.equal(resolved.platform, 'direct');
  assert.equal(resolved.provider, 'openai');
  assert.equal(resolved.model, 'gpt-5.6-terra');
});

test('OpenRouter-only credential reaches the same model on OpenRouter', () => {
  // The deployment case: no OpenAI key registered, but the model must still be Terra.
  const resolved = resolveModelRouteInfo(terra('direct'), OPENROUTER_ONLY);
  assert.equal(resolved.platform, 'openrouter');
  assert.equal(resolved.provider, 'openai');
  assert.equal(resolved.model, 'openai/gpt-5.6-terra');
  assert.equal(toSemanticModelId(resolved.model), 'gpt-5.6-terra', 'the semantic model must not change');
});

test('both credentials present honours the explicitly requested platform', () => {
  assert.equal(resolveModelRouteInfo(terra('direct'), BOTH).platform, 'direct');
  assert.equal(resolveModelRouteInfo(terra('openrouter'), BOTH).platform, 'openrouter');
});

test('both credentials present prefers direct when the caller expressed no preference', () => {
  // Preference is optional; without one, direct wins because it carries no routing markup.
  const requested = { model: 'gpt-5.6-terra', maxTokens: 8_192 } as unknown as AiModelInfo;
  const resolved = resolveModelRouteInfo(requested, BOTH);
  assert.equal(resolved.platform, 'direct');
  assert.equal(resolved.model, 'gpt-5.6-terra');
});

test('neither credential fails once, naming the model and the key types - never key material', () => {
  for (const requested of [terra('direct'), terra('openrouter')]) {
    assert.throws(
      () => resolveModelRouteInfo(requested, NEITHER),
      (error: unknown) => {
        assert.ok(error instanceof ModelRouteUnavailableError);
        assert.equal(error.model, 'gpt-5.6-terra');
        assert.deepEqual([...error.requiredKeyTypes].sort(), ['openaiApiKey', 'openrouterApiKey']);
        assert.match(error.message, /gpt-5\.6-terra/);
        assert.match(error.message, /OpenAI/);
        assert.match(error.message, /OpenRouter/);
        // Nothing that could be a credential may appear in the message.
        assert.equal(/sk-[A-Za-z0-9]/.test(error.message), false);
        return true;
      },
    );
  }
});

test('the OpenRouter id is composed exactly once, never doubled', () => {
  assert.equal(toOpenRouterModelId('openai', 'gpt-5.6-terra'), 'openai/gpt-5.6-terra');
  // Idempotent: an already-composed id is returned untouched.
  assert.equal(toOpenRouterModelId('openai', 'openai/gpt-5.6-terra'), 'openai/gpt-5.6-terra');
  assert.equal(toOpenRouterModelId('google', 'google/gemini-3.8-flash'), 'google/gemini-3.8-flash');
  // The historical bug shape - provider prefix applied to an already-qualified model.
  for (const id of getModelRoutes('gpt-5.6-terra').filter((route) => route.platform === 'direct')) {
    assert.equal(id.modelId.split('/').length, 1, 'direct ids stay bare');
  }
  for (const id of getModelRoutes('gpt-5.6-terra').filter((route) => route.platform === 'openrouter')) {
    assert.equal(id.modelId.split('/').length, 2, 'OpenRouter ids carry exactly one prefix');
    assert.equal(id.modelId, toOpenRouterModelId(id.provider, id.modelId));
  }
  // Every composed OpenRouter id must exist verbatim in the catalog, exactly once prefixed, under
  // its own provider. Direct ids are bare by design, so they are exempt from the prefix rules.
  const openRouterProviders = (SUPPORTED_MODEL_INFO as Record<string, Record<string, readonly string[]>>).openrouter!;
  for (const [provider, models] of Object.entries(openRouterProviders)) {
    for (const model of models) {
      assert.equal(model.split('/').length, 2, `OpenRouter id ${model} must carry exactly one prefix`);
      assert.equal(model.split('/')[0], provider, `OpenRouter id ${model} must sit under its own provider`);
      assert.equal(toOpenRouterModelId(provider, model), model, `${model} must be stable under recomposition`);
    }
  }
});

test('routing never substitutes a different model, for any credential combination', () => {
  const combinations: ApiKeyType[][] = [
    [],
    ['openaiApiKey'],
    ['openrouterApiKey'],
    ['openaiApiKey', 'openrouterApiKey'],
    ['googleApiKey'],
    ['googleApiKey', 'openrouterApiKey'],
    ['anthropicApiKey', 'openrouterApiKey'],
  ];
  for (const keys of combinations) {
    for (const requested of [terra('direct'), terra('openrouter')]) {
      const expected = toSemanticModelId(requested.model);
      try {
        const resolved = resolveModelRouteInfo(requested, keys);
        assert.equal(
          toSemanticModelId(resolved.model),
          expected,
          `keys=${keys.join(',')} must not change the semantic model`,
        );
        // And the route must actually be usable with those keys.
        const catalog = (SUPPORTED_MODEL_INFO as Record<string, Record<string, readonly string[]>>)[resolved.platform]![
          resolved.provider
        ]!;
        assert.ok(catalog.includes(resolved.model), 'resolved id must exist in the catalog');
      } catch (error) {
        assert.ok(error instanceof ModelRouteUnavailableError, 'only the route error may be thrown');
        assert.equal(
          keys.some((key) => key === 'openaiApiKey' || key === 'openrouterApiKey'),
          false,
        );
      }
    }
  }
});

test('a model with no second route fails rather than being substituted', () => {
  // `gpt-4o-mini` is direct/OpenAI only, so an OpenRouter-only key cannot reach it and there is
  // nothing to fall back to. The correct outcome is the clear error, not a different model.
  const requested = {
    platform: 'direct',
    provider: 'openai',
    model: 'gpt-4o-mini',
    maxTokens: 2_048,
  } as AiModelInfo;
  assert.equal(resolveModelRouteInfo(requested, DIRECT_ONLY).model, 'gpt-4o-mini');
  assert.throws(() => resolveModelRouteInfo(requested, OPENROUTER_ONLY), ModelRouteUnavailableError);
  assert.throws(() => resolveModelRouteInfo(requested, NEITHER), ModelRouteUnavailableError);
});

test('a Gemini model is routed on its own identity, not mistaken for an OpenAI one', () => {
  const requested = {
    platform: 'direct',
    provider: 'google',
    model: 'gemini-3.8-flash',
    maxTokens: 8_192,
  } as AiModelInfo;
  const viaDirect = resolveModelRouteInfo(requested, ['googleApiKey']);
  assert.equal(viaDirect.model, 'gemini-3.8-flash');
  const viaOpenRouter = resolveModelRouteInfo(requested, OPENROUTER_ONLY);
  assert.equal(viaOpenRouter.platform, 'openrouter');
  assert.equal(viaOpenRouter.model, 'google/gemini-3.8-flash');
  // An OpenAI key must never satisfy a Google model, and vice versa.
  assert.throws(() => resolveModelRouteInfo(requested, DIRECT_ONLY), ModelRouteUnavailableError);
});

test('maxTokens survive routing and stay within the resolved route limits', () => {
  const requested = { ...terra('direct'), maxTokens: 200_000 } as AiModelInfo;
  for (const keys of [DIRECT_ONLY, OPENROUTER_ONLY, BOTH]) {
    const resolved = resolveModelRouteInfo(requested, keys);
    const limits = MODEL_LIMITS_INFO[resolved.model]!;
    assert.ok(resolved.maxTokens <= limits.maxOutputTokens, 'maxTokens must be clamped, never raised');
    assert.equal(resolved.maxTokens, limits.maxOutputTokens);
  }
});

test('temperature is preserved when the caller set one and omitted when it did not', () => {
  const withTemperature = { ...terra('direct'), temperature: 0.3 } as AiModelInfo;
  assert.equal(resolveModelRouteInfo(withTemperature, OPENROUTER_ONLY).temperature, 0.3);
  assert.equal(resolveModelRouteInfo(terra('direct'), OPENROUTER_ONLY).temperature, undefined);
});

test('hasModelRoute agrees with resolveModelRouteInfo and costs no resolution', () => {
  for (const keys of [[], DIRECT_ONLY, OPENROUTER_ONLY, BOTH] as ApiKeyType[][]) {
    const expected = keys.includes('openaiApiKey') || keys.includes('openrouterApiKey');
    assert.equal(hasModelRoute(terra('direct'), keys), expected);
    assert.equal(hasModelRoute(terra('openrouter'), keys), expected);
  }
  // The pre-flight used by the recap queues must not be fooled by an unrelated provider's key.
  assert.equal(hasModelRoute(terra('direct'), ['anthropicApiKey']), false);
});

// --- Luna on OpenRouter, and GPT-6 ---------------------------------------------------------------
//
// These tests pin that the utility model can use OpenRouter when it has the configured credential,
// without silently substituting a different model tier.

const lunaDirect = (): AiModelInfo =>
  ({ platform: 'direct', provider: 'openai', model: 'gpt-6-luna', maxTokens: 8_192 }) as AiModelInfo;

test('Luna is routable over OpenRouter, so an OpenRouter-only account needs no OpenAI key', () => {
  assert.ok(
    SELECTABLE_MODEL_INFO.openrouter.openai.includes('openai/gpt-6-luna'),
    'openai/gpt-6-luna must be a selectable OpenRouter model',
  );
  const routed = resolveModelRouteInfo(lunaDirect(), ['openrouterApiKey']);
  assert.equal(routed.platform, 'openrouter');
  assert.equal(routed.model, 'openai/gpt-6-luna');
});

test('the OpenRouter route for Luna still prefers a real direct key when one exists', () => {
  const routed = resolveModelRouteInfo(lunaDirect(), ['openrouterApiKey', 'openaiApiKey']);
  assert.equal(routed.platform, 'direct', 'a registered direct key must win over the OpenRouter route');
  assert.equal(routed.model, 'gpt-6-luna');
});

test('routing Luna to OpenRouter never substitutes a different tier', () => {
  // The policy is model-immutable: only the route may change. A resolver that answered this with
  // Terra or Sol would be silently changing which model the user asked for.
  const routed = resolveModelRouteInfo(lunaDirect(), ['openrouterApiKey']);
  assert.equal(routed.model, toOpenRouterModelId('openai', 'gpt-6-luna'));
  assert.ok(routed.model.includes('luna'), 'the routed id must still be the Luna tier');
});

test('retired GPT-5.6 Luna can no longer be selected but still parses for existing history', () => {
  // Retirement is a selection decision, not a deletion. Chat history written before the retirement
  // still records the model on every turn, so it must keep parsing and keep resolving limits; only
  // the selectable list may no longer offer it, otherwise old turns render as unknown models.
  for (const platform of ['direct', 'openrouter'] as const) {
    const selectable = SELECTABLE_MODEL_INFO[platform].openai;
    const supported = SUPPORTED_MODEL_INFO[platform].openai;
    const retired = platform === 'direct' ? 'gpt-5.6-luna' : 'openai/gpt-5.6-luna';
    assert.ok(!selectable.includes(retired), `${retired} must not be selectable on ${platform}`);
    assert.ok(supported.includes(retired), `${retired} must still parse on ${platform}`);
  }

  const limits = MODEL_LIMITS_INFO['gpt-5.6-luna'];
  assert.equal(limits?.contextWindow, 1_050_000, 'retired models keep their limits for token budgeting');
});

test('no active internal helper policy points at a retired model', () => {
  // The utility model drives enrichment and extraction, so a retired entry here would reintroduce
  // the production failure with no selectable list entry to catch it.
  for (const platform of ['direct', 'openrouter'] as const) {
    for (const model of Object.values(UTILITY_MODEL_INFO[platform])) {
      assert.ok(
        !String(model).includes('gpt-5.6-luna'),
        `${platform} utility policy must not use retired GPT-5.6 Luna, got ${String(model)}`,
      );
    }
  }
});

test('a user with neither an OpenAI nor an OpenRouter key still gets a clear key error', () => {
  assert.throws(
    () => resolveModelRouteInfo(lunaDirect(), ['googleApiKey']),
    (error: unknown) => error instanceof ModelRouteUnavailableError && error.requiredKeyTypes.includes('openaiApiKey'),
    'a genuinely unreachable model must still name the key it needs',
  );
});

test('every selectable model exists in the supported lists and has limits', () => {
  for (const [platform, providers] of Object.entries(SELECTABLE_MODEL_INFO)) {
    for (const [provider, models] of Object.entries(providers)) {
      for (const model of models) {
        const supported = (SUPPORTED_MODEL_INFO as Record<string, Record<string, string[]>>)[platform]?.[provider];
        assert.ok(supported?.includes(model), `${model} must be listed in SUPPORTED_MODEL_INFO`);
        const limits = (MODEL_LIMITS_INFO as Record<string, unknown>)[model];
        assert.ok(limits, `${model} must have limits, or token budgeting cannot run`);
      }
    }
  }
});

test('the GPT-6 models are selectable and carry the documented limits', () => {
  // Verified against the official OpenAI model catalog and the live GET /v1/models response.
  for (const id of [
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6-luna',
    'openai/gpt-6-astra',
    'openai/gpt-6-sol',
    'openai/gpt-6-luna',
  ]) {
    const platform = id.startsWith('openai/') ? 'openrouter' : 'direct';
    assert.ok(SELECTABLE_MODEL_INFO[platform].openai.includes(id), `${id} must be selectable on ${platform}`);
    const limits = (MODEL_LIMITS_INFO as Record<string, { contextWindow: number; maxOutputTokens: number }>)[id];
    assert.equal(limits?.contextWindow, 1_050_000, `${id} context window`);
    assert.equal(limits?.maxOutputTokens, 128_000, `${id} max output tokens`);
  }
});

test('current provider model IDs are selectable and carry bounded limits', () => {
  const ids = [
    'gpt-6.1-sol',
    'openai/gpt-6.1-sol',
    'gemini-4-argon',
    'google/gemini-4-argon',
    'claude-fable-5-1',
    'anthropic/claude-fable-5.1',
    'claude-opus-5-5',
    'anthropic/claude-opus-5.5',
    'claude-sonnet-5-5',
    'anthropic/claude-sonnet-5.5',
    'claude-haiku-5-5',
    'anthropic/claude-haiku-5.5',
  ];
  for (const id of ids) {
    const platform = id.includes('/') ? 'openrouter' : 'direct';
    const provider = id.includes('gemini') ? 'google' : id.includes('claude') ? 'anthropic' : 'openai';
    assert.ok(SELECTABLE_MODEL_INFO[platform][provider].includes(id), `${id} should be selectable`);
    assert.ok(MODEL_LIMITS_INFO[id], `${id} should have token limits`);
  }
  assert.equal(MODEL_LIMITS_INFO['gemini-4-argon']?.contextWindow, 1_048_576);
  assert.equal(MODEL_LIMITS_INFO['gemini-4-argon']?.maxOutputTokens, 32_768);
  assert.equal(MODEL_LIMITS_INFO['claude-fable-5-1']?.contextWindow, 1_000_000);
  assert.equal(MODEL_LIMITS_INFO['claude-fable-5-1']?.maxOutputTokens, 128_000);
});

test('GPT-6 and GPT-5.6 OpenAI models all transmit a reasoning effort', () => {
  for (const id of [
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    'gpt-6-astra',
    'gpt-6.1-sol',
    'gpt-6-sol',
    'gpt-6-luna',
    'openai/gpt-6-astra',
    'openai/gpt-6.1-sol',
    'openai/gpt-6-luna',
  ]) {
    const platform = id.startsWith('openai/') ? 'openrouter' : 'direct';
    assert.ok(
      supportsUtilityReasoningEffort({ platform, provider: 'openai', model: id }),
      `${id} must be able to transmit a reasoning effort`,
    );
  }
});

test('Gemini 4 Argon can receive its documented low/medium/high thinking effort', () => {
  assert.equal(
    supportsUtilityReasoningEffort({ platform: 'direct', provider: 'google', model: 'gemini-4-argon' }),
    true,
  );
  assert.equal(
    supportsUtilityReasoningEffort({ platform: 'openrouter', provider: 'google', model: 'google/gemini-4-argon' }),
    true,
  );
});
