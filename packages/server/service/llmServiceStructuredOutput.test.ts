import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveStructuredOutputConfig } from './llmService.js';
import type { AiModelInfo } from '@rita-berenice/shared/domain';

const info = (
  platform: 'openrouter' | 'direct',
  provider: 'openai' | 'anthropic' | 'google',
  model: string,
): AiModelInfo => ({ platform, provider, model, maxTokens: 8192 }) as AiModelInfo;

test('OpenRouter Gemini uses native json_schema structured output', () => {
  const config = resolveStructuredOutputConfig(info('openrouter', 'google', 'google/gemini-3.8-flash'), false);
  assert.equal(config.method, 'jsonSchema');
});

test('OpenRouter structured output is non-strict so all-optional schemas are accepted', () => {
  const config = resolveStructuredOutputConfig(info('openrouter', 'google', 'google/gemini-3.8-flash'), false);
  // Strict JSON Schema requires every property in `required`; an all-optional schema (query filter
  // criteria, for example) can never satisfy that and the provider would reject the request.
  assert.equal(config.strict, false);
});

test('every OpenRouter provider that advertises structured outputs gets the native shape', () => {
  for (const [provider, model] of [
    ['openai', 'openai/gpt-5.6-terra'],
    ['anthropic', 'anthropic/claude-sonnet-5'],
    ['google', 'google/gemini-3.8-flash'],
  ] as const) {
    const config = resolveStructuredOutputConfig(info('openrouter', provider, model), false);
    assert.equal(config.method, 'jsonSchema', `${provider} should use native json_schema`);
    assert.equal(config.strict, false, `${provider} must not be strict`);
  }
});

test('x-ai on OpenRouter keeps the manual path because it advertises no native support', () => {
  const config = resolveStructuredOutputConfig(
    { platform: 'openrouter', provider: 'x-ai', model: 'x-ai/grok-4.7', maxTokens: 8192 } as unknown as AiModelInfo,
    false,
  );
  assert.equal(config.method, undefined, 'a provider outside the native set must not claim json_schema');
});

test('direct behaviour is unchanged by the OpenRouter work', () => {
  assert.deepEqual(resolveStructuredOutputConfig(info('direct', 'openai', 'gpt-5.6-luna'), false), {
    method: 'jsonSchema',
    strict: false,
  });
  assert.deepEqual(resolveStructuredOutputConfig(info('direct', 'anthropic', 'claude-sonnet-5'), false), {});
});

test('native comparison requests stay strict on every platform', () => {
  assert.deepEqual(resolveStructuredOutputConfig(info('openrouter', 'google', 'google/gemini-3.8-flash'), true), {
    method: 'jsonSchema',
    strict: true,
  });
});
