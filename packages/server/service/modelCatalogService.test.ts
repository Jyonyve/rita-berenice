import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOpenRouterCatalogEntries,
  modelCatalogEntryToAiModelInfo,
  modelCatalogService,
} from './modelCatalogService.js';

const model = (id: string, created: number, parameters = ['structured_outputs', 'max_tokens', 'temperature']) => ({
  id,
  name: id,
  created,
  context_length: 1_000_000,
  supported_parameters: parameters,
  top_provider: { max_completion_tokens: 64_000 },
});

test('catalog selects newest preferred model lanes and excludes incompatible variants', () => {
  const entries = buildOpenRouterCatalogEntries({
    data: [
      model('anthropic/claude-sonnet-5', 50, ['structured_outputs', 'max_tokens']),
      model('anthropic/claude-sonnet-4.6', 46),
      model('anthropic/claude-sonnet-4.5', 45),
      model('anthropic/claude-opus-4.8', 80),
      model('anthropic/claude-haiku-4.5', 48),
      model('google/gemini-3.1-pro-preview', 31),
      model('google/gemini-3.5-flash', 35),
      model('google/gemini-3.1-flash-image-preview', 36),
      model('openai/gpt-5.6-sol', 56, ['structured_outputs', 'max_tokens']),
      model('openai/gpt-5.6-terra', 55, ['structured_outputs', 'max_tokens']),
      model('openai/gpt-5.7-sol', 57, ['max_tokens']),
      model('openai/gpt-5.6-codex', 58),
    ],
  });

  // Opus and Haiku have their own lanes, so the flagship and the cheap tier both survive
  // instead of being dropped for not being a Sonnet. Sonnet still keeps two slots, which is
  // why 4.5 is the only Anthropic entry trimmed here.
  assert.deepEqual(
    entries.map((entry) => entry.id),
    [
      'anthropic/claude-opus-4.8',
      'openai/gpt-5.6-sol',
      'openai/gpt-5.6-terra',
      'anthropic/claude-sonnet-5',
      'anthropic/claude-haiku-4.5',
      'anthropic/claude-sonnet-4.6',
      'google/gemini-3.5-flash',
      'google/gemini-3.1-pro-preview',
    ],
  );
  assert.equal(entries.find((entry) => entry.id === 'anthropic/claude-sonnet-5')?.supportsTemperature, false);
});

test('catalog accepts current OpenRouter Fable, Gemini 4, GPT 6.1, and Claude 5.5 model IDs', () => {
  const entries = buildOpenRouterCatalogEntries({
    data: [
      model('anthropic/claude-fable-5.1', 101),
      model('anthropic/claude-opus-5.5', 102),
      model('anthropic/claude-sonnet-5.5', 103),
      model('anthropic/claude-haiku-5.5', 104),
      model('google/gemini-4-argon', 105),
      model('openai/gpt-6.1-sol', 106),
    ],
  });

  assert.deepEqual(
    new Set(entries.map((entry) => entry.id)),
    new Set([
      'anthropic/claude-fable-5.1',
      'anthropic/claude-opus-5.5',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-haiku-5.5',
      'google/gemini-4-argon',
      'openai/gpt-6.1-sol',
    ]),
  );
  assert.equal(entries.find((entry) => entry.id === 'google/gemini-4-argon')?.supportsTemperature, false);
});

test('live provider limits cannot exceed configured output or temperature constraints', () => {
  const ids = [
    'google/gemini-4-argon',
    'openai/gpt-6.1-sol',
    'anthropic/claude-fable-5.1',
    'anthropic/claude-opus-5.5',
    'anthropic/claude-sonnet-5.5',
    'anthropic/claude-haiku-5.5',
  ];
  const entries = buildOpenRouterCatalogEntries({
    data: ids.map((id, index) => ({
      ...model(id, index + 1),
      top_provider: { max_completion_tokens: 943_718 },
    })),
  });

  assert.deepEqual(
    Object.fromEntries(entries.map((entry) => [entry.id, entry.maxOutputTokens])),
    Object.fromEntries(ids.map((id) => [id, id === 'google/gemini-4-argon' ? 32_768 : 128_000])),
  );
  assert.ok(entries.every((entry) => !entry.supportsTemperature));
});

test('catalog entries resolve to bounded runtime model configuration', () => {
  const [entry] = buildOpenRouterCatalogEntries({ data: [model('google/gemini-3.5-flash', 35)] });
  assert.ok(entry);

  const aiInfo = modelCatalogEntryToAiModelInfo(entry);
  assert.equal(aiInfo.model, 'google/gemini-3.5-flash');
  assert.equal(aiInfo.maxTokens, 8_192);
  assert.equal(aiInfo.temperature, 0.85);
});

test('x-ai/grok-4.7 is classified and exposed through the live OpenRouter catalog entries', () => {
  const entries = buildOpenRouterCatalogEntries({
    data: [model('x-ai/grok-4.7', 70), model('openai/gpt-5.6-terra', 55, ['structured_outputs', 'max_tokens'])],
  });

  const grok = entries.find((entry) => entry.id === 'x-ai/grok-4.7');
  assert.ok(grok, 'grok 4.7 should appear in the live catalog entries');
  assert.equal(grok.provider, 'x-ai');
  assert.equal(grok.platform, 'openrouter');
  assert.equal(grok.source, 'live');

  const aiInfo = modelCatalogEntryToAiModelInfo(grok);
  assert.deepEqual(
    { platform: aiInfo.platform, provider: aiInfo.provider, model: aiInfo.model },
    { platform: 'openrouter', provider: 'x-ai', model: 'x-ai/grok-4.7' },
  );
});

test('x-ai/grok-4.7 resolves through the real modelCatalogService live path, not the fallback', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({ data: [model('x-ai/grok-4.7', 70)] }),
  })) as unknown as typeof fetch;
  try {
    const catalog = await modelCatalogService.getCatalog();
    assert.equal(catalog.source, 'live');
    const entry = catalog.models.find((candidate) => candidate.id === 'x-ai/grok-4.7');
    assert.ok(entry, 'grok 4.7 must be present from the live source');
    assert.equal(entry.source, 'live');
    assert.equal(entry.provider, 'x-ai');
    assert.equal(entry.platform, 'openrouter');

    const aiInfo = await modelCatalogService.resolveAiModelInfo('x-ai/grok-4.7');
    assert.deepEqual(
      { platform: aiInfo.platform, provider: aiInfo.provider, model: aiInfo.model },
      { platform: 'openrouter', provider: 'x-ai', model: 'x-ai/grok-4.7' },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('adding the x-ai lane leaves Google/OpenAI/Anthropic lane selection and ordering unchanged', () => {
  const entries = buildOpenRouterCatalogEntries({
    data: [
      model('anthropic/claude-sonnet-5', 50),
      model('google/gemini-3.5-flash', 35),
      model('openai/gpt-5.6-terra', 55, ['structured_outputs', 'max_tokens']),
      model('x-ai/grok-4.7', 70),
    ],
  });

  assert.deepEqual(
    entries.map((entry) => entry.id),
    ['x-ai/grok-4.7', 'openai/gpt-5.6-terra', 'anthropic/claude-sonnet-5', 'google/gemini-3.5-flash'],
  );
  assert.equal(entries.find((entry) => entry.id === 'google/gemini-3.5-flash')?.provider, 'google');
  assert.equal(entries.find((entry) => entry.id === 'openai/gpt-5.6-terra')?.provider, 'openai');
  assert.equal(entries.find((entry) => entry.id === 'anthropic/claude-sonnet-5')?.provider, 'anthropic');
});
