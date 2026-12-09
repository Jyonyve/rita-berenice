export const SELECTABLE_MODEL_INFO: Record<string, Record<string, string[]>> = {
  openrouter: {
    anthropic: [
      'anthropic/claude-fable-5.1',
      'anthropic/claude-opus-5.5',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-haiku-5.5',
      'anthropic/claude-sonnet-5',
      'anthropic/claude-sonnet-4.6',
    ],
    google: [
      'google/gemini-4-carbon',
      'google/gemini-4-hydrogen',
      'google/gemini-4-argon',
      'google/gemini-3.1-pro-preview',
      'google/gemini-3.5-flash',
      'google/gemini-3.8-flash',
    ],
    // GPT-5.6 Luna is deliberately absent. It is retained only as a parse target below because turns
    // already recorded in chat history still carry it; nothing new may select it. `gpt-6-luna` is the
    // current Luna-tier model and is verified on both direct OpenAI and OpenRouter.
    openai: [
      'openai/gpt-5.6-sol',
      'openai/gpt-5.6-terra',
      'openai/gpt-6.1-sol',
      'openai/gpt-6-luna',
      'openai/gpt-6-sol',
      'openai/gpt-6-astra',
    ],
    'x-ai': ['x-ai/grok-4.7'],
  },
  direct: {
    openai: ['gpt-5.6', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6-astra'],
    anthropic: [
      'claude-fable-5-1',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-haiku-4-5-20251001',
    ],
    google: [
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-4-argon',
      'gemini-2.5-pro',
      'gemini-3.1-pro-preview',
      'gemini-3.6-flash',
      'gemini-3.7-flash',
      'gemini-3.8-flash',
    ],
  },
} as const;

export const DEFAULT_CHAT_MODEL = SELECTABLE_MODEL_INFO.openrouter!.google![0]!;

/**
 * Stable unversioned semantic aliases for the four GPT tiers, and the versioned
 * provider wire id each alias currently resolves to, per route.
 *
 * Policy code must reference the alias, never the wire id: when a tier moves
 * (for example Terra 5.6 to its successor), exactly one table row changes and
 * every default assertion built on the alias tracks it. The wire ids stay
 * versioned because providers only serve versioned ids - the OpenRouter target
 * for Terra is the verified `openai/gpt-5.6-terra` model page, and there is no
 * newer Terra alias on OpenRouter. Targets are the highest catalog version of
 * their family on each route; every wire id below must already exist in
 * `SUPPORTED_MODEL_INFO` and `MODEL_LIMITS_INFO`.
 *
 * The generic router (`aiModelUtils`) deliberately knows only wire ids. Alias
 * resolution happens here, at the policy layer, so an alias can never leak
 * onto a provider wire.
 */
export const SEMANTIC_MODEL_ALIASES = {
  'gpt-astra-latest': {
    direct: { platform: 'direct', provider: 'openai', model: 'gpt-6-astra' },
    openrouter: { platform: 'openrouter', provider: 'openai', model: 'openai/gpt-6-astra' },
  },
  'gpt-sol-latest': {
    direct: { platform: 'direct', provider: 'openai', model: 'gpt-6-sol' },
    openrouter: { platform: 'openrouter', provider: 'openai', model: 'openai/gpt-6-sol' },
  },
  'gpt-luna-latest': {
    direct: { platform: 'direct', provider: 'openai', model: 'gpt-6-luna' },
    openrouter: { platform: 'openrouter', provider: 'openai', model: 'openai/gpt-6-luna' },
  },
  'gpt-terra-latest': {
    direct: { platform: 'direct', provider: 'openai', model: 'gpt-5.6-terra' },
    openrouter: { platform: 'openrouter', provider: 'openai', model: 'openai/gpt-5.6-terra' },
  },
} as const;

export type SemanticModelAlias = keyof typeof SEMANTIC_MODEL_ALIASES;

export const SUPPORTED_MODEL_INFO: Record<string, Record<string, string[]>> = {
  ...SELECTABLE_MODEL_INFO,
  direct: {
    ...SELECTABLE_MODEL_INFO.direct,
    // `gpt-4o-mini` predates the current lineup. `gpt-5.6-luna` is retired from selection but kept
    // so chat history written before its retirement still parses and its limits still resolve. Neither
    // is a valid selection target: the UI reads `SELECTABLE_MODEL_INFO`.
    openai: [...SELECTABLE_MODEL_INFO.direct.openai, 'gpt-4o-mini', 'gpt-5.6-luna'],
  },
  openrouter: {
    ...SELECTABLE_MODEL_INFO.openrouter,
    openai: [...SELECTABLE_MODEL_INFO.openrouter.openai, 'openai/gpt-5.6-luna'],
  },
} as const;

const GPT_5_6_LIMITS = {
  contextWindow: 1_050_000,
  maxOutputTokens: 128_000,
  recommendedOutputTokens: 8_192,
  supportsTemperature: false,
} as const;

/**
 * GPT-6 Sol and Luna, per the official OpenAI model catalog and confirmed against the live
 * `GET /v1/models` and OpenRouter catalog: 1.05M context, 128K max output, and both accept a
 * `none` reasoning effort, which Astra does not.
 */
const GPT_6_LIMITS = {
  contextWindow: 1_050_000,
  maxOutputTokens: 128_000,
  recommendedOutputTokens: 8_192,
  supportsTemperature: false,
} as const;

/**
 * GPT-6 Astra: same context and output ceiling, but its reasoning effort starts at `low` rather than
 * `none`, so it must not inherit a policy that can send `none`.
 */
const GPT_6_ASTRA_LIMITS = {
  contextWindow: 1_050_000,
  maxOutputTokens: 128_000,
  recommendedOutputTokens: 8_192,
  supportsTemperature: false,
} as const;

const CLAUDE_SONNET_LIMITS = {
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  recommendedOutputTokens: 8_192,
} as const;

const CLAUDE_SONNET_5_LIMITS = { ...CLAUDE_SONNET_LIMITS, supportsTemperature: false } as const;

const CLAUDE_OPUS_5_LIMITS = { ...CLAUDE_SONNET_LIMITS, supportsTemperature: false } as const;

// The only Claude tier that is not 1M/128k. Unlike the 5-family it has no adaptive
// thinking, so temperature stays supported (the default).
const CLAUDE_HAIKU_4_5_LIMITS = {
  contextWindow: 200_000,
  maxOutputTokens: 64_000,
  recommendedOutputTokens: 8_192,
} as const;

// Every Gemini tier currently offered - 2.5-pro through 3.8-flash - publishes the same
// 1,048,576 input / 65,536 output limits, so one constant covers them all.
const GEMINI_3_LIMITS = {
  contextWindow: 1_048_576,
  maxOutputTokens: 65_536,
  recommendedOutputTokens: 8_192,
} as const;

// Gemini 4 Argon has a unified 1,048,576-token context budget. Use a conservative
// 32,768-token synchronous output ceiling for selectable requests.
const GEMINI_4_ARGON_LIMITS = {
  contextWindow: 1_048_576,
  maxOutputTokens: 32_768,
  recommendedOutputTokens: 8_192,
  supportsTemperature: false,
} as const;

// Google documents 32,768 tokens per non-streaming Carbon hop and 65,536 per Hydrogen hop.
// This app uses a single generateContent request (no long-decode continuation), so keep the
// configured ceiling within the one-hop limit even though OpenRouter advertises continuation.
const GEMINI_4_CARBON_LIMITS = {
  contextWindow: 1_048_576,
  maxOutputTokens: 32_768,
  recommendedOutputTokens: 8_192,
  supportsTemperature: false,
} as const;

const GEMINI_4_HYDROGEN_LIMITS = {
  contextWindow: 1_048_576,
  maxOutputTokens: 65_536,
  recommendedOutputTokens: 8_192,
  supportsTemperature: false,
} as const;

// xAI Grok 4.7 as served by OpenRouter: 256k context, 64k output, temperature accepted.
const GROK_4_LIMITS = {
  contextWindow: 256_000,
  maxOutputTokens: 64_000,
  recommendedOutputTokens: 8_192,
  supportsTemperature: true,
} as const;

export const MODEL_LIMITS_INFO: Record<
  string,
  {
    contextWindow: number;
    maxOutputTokens: number;
    recommendedOutputTokens: number;
    supportsTemperature?: boolean;
  }
> = {
  'anthropic/claude-sonnet-5': CLAUDE_SONNET_5_LIMITS,
  'anthropic/claude-sonnet-4.6': CLAUDE_SONNET_LIMITS,
  'anthropic/claude-fable-5.1': CLAUDE_OPUS_5_LIMITS,
  'anthropic/claude-opus-5.5': CLAUDE_OPUS_5_LIMITS,
  'anthropic/claude-sonnet-5.5': CLAUDE_SONNET_5_LIMITS,
  'anthropic/claude-haiku-5.5': CLAUDE_OPUS_5_LIMITS,
  'claude-opus-5': CLAUDE_OPUS_5_LIMITS,
  'claude-fable-5-1': CLAUDE_OPUS_5_LIMITS,
  'claude-opus-5-5': CLAUDE_OPUS_5_LIMITS,
  'claude-sonnet-5-5': CLAUDE_SONNET_5_LIMITS,
  'claude-haiku-5-5': CLAUDE_OPUS_5_LIMITS,
  'claude-sonnet-5': CLAUDE_SONNET_5_LIMITS,
  'claude-haiku-4-5-20251001': CLAUDE_HAIKU_4_5_LIMITS,
  // Kept although no longer selectable: sessions and logs still reference it, and a known
  // good limit set is cheaper to keep than to re-derive if it is ever offered again.
  'claude-sonnet-4-6': CLAUDE_SONNET_LIMITS,
  'google/gemini-3.1-pro-preview': GEMINI_3_LIMITS,
  'google/gemini-3.5-flash': GEMINI_3_LIMITS,
  'google/gemini-3.8-flash': GEMINI_3_LIMITS,
  'google/gemini-4-argon': GEMINI_4_ARGON_LIMITS,
  'google/gemini-4-carbon': GEMINI_4_CARBON_LIMITS,
  'google/gemini-4-hydrogen': GEMINI_4_HYDROGEN_LIMITS,
  'gemini-3.1-pro-preview': GEMINI_3_LIMITS,
  'gemini-2.5-pro': GEMINI_3_LIMITS,
  // Kept although dropped from the direct list, same reasoning as claude-sonnet-4-6.
  'gemini-3.5-flash': GEMINI_3_LIMITS,
  'gemini-3.6-flash': GEMINI_3_LIMITS,
  'gemini-3.7-flash': GEMINI_3_LIMITS,
  'gemini-3.8-flash': GEMINI_3_LIMITS,
  'gemini-4-argon': GEMINI_4_ARGON_LIMITS,
  'gemini-4-carbon': GEMINI_4_CARBON_LIMITS,
  'gemini-4-hydrogen': GEMINI_4_HYDROGEN_LIMITS,
  'openai/gpt-5.6-sol': GPT_5_6_LIMITS,
  'openai/gpt-5.6-terra': GPT_5_6_LIMITS,
  'openai/gpt-5.6-luna': GPT_5_6_LIMITS,
  'openai/gpt-6-luna': GPT_6_LIMITS,
  'openai/gpt-6-sol': GPT_6_LIMITS,
  'openai/gpt-6.1-sol': GPT_6_ASTRA_LIMITS,
  'openai/gpt-6-astra': GPT_6_ASTRA_LIMITS,
  'x-ai/grok-4.7': GROK_4_LIMITS,
  'gpt-5.6': GPT_5_6_LIMITS,
  'gpt-5.6-terra': GPT_5_6_LIMITS,
  'gpt-5.6-sol': GPT_5_6_LIMITS,
  'gpt-5.6-luna': GPT_5_6_LIMITS,
  'gpt-6-luna': GPT_6_LIMITS,
  'gpt-6-sol': GPT_6_LIMITS,
  'gpt-6.1-sol': GPT_6_ASTRA_LIMITS,
  'gpt-6-astra': GPT_6_ASTRA_LIMITS,
  'gpt-4o-mini': { contextWindow: 128_000, maxOutputTokens: 16_384, recommendedOutputTokens: 2_048 },
};

/**
 * The model used for the utility calls that support a chat turn - metadata enrichment, NER,
 * term extraction, query translation - keyed by the platform and provider of the model that
 * produced the turn itself.
 *
 * These calls used to run unconditionally on `DEFAULT_EXTRACTION_MODEL` (direct/openai). That is
 * a bug, not a cost choice: an account that chats on Google or OpenRouter
 * has no OpenAI key, so every utility call threw `ApiKeyError('missing', 'openaiApiKey')` and the
 * finalization job failed three times while the chat response itself had succeeded. Staying on the
 * turn's own platform keeps the whole request on the one key the user actually registered.
 *
 * Every entry must already exist in `SUPPORTED_MODEL_INFO` and `MODEL_LIMITS_INFO`; this map only
 * points at models, it never introduces one. Direct OpenAI deliberately uses the balanced Luna
 * tier. Other providers use a compatible utility tier because key compatibility remains mandatory.
 */
export const UTILITY_MODEL_INFO: Record<string, Record<string, string>> = {
  openrouter: {
    anthropic: 'anthropic/claude-sonnet-4.6',
    google: 'google/gemini-3.5-flash',
    openai: 'openai/gpt-5.6-terra',
    'x-ai': 'x-ai/grok-4.7',
  },
  direct: {
    openai: 'gpt-6-luna',
    anthropic: 'claude-haiku-4-5-20251001',
    google: 'gemini-3.7-flash',
  },
} as const;

/**
 * The order utility work falls back through when there is no turn to take a provider from.
 *
 * Character term scanning and the standalone NER/translation endpoints have no chat turn in
 * scope, so `UTILITY_MODEL_INFO` has nothing to key on. Leaving them pinned to
 * `DEFAULT_EXTRACTION_MODEL` reproduced the original incident at a different entry point: an
 * account with no OpenAI key could chat fine but could not create a character. The caller instead
 * walks this list and takes the first provider the user has actually registered a key for.
 *
 * `direct/openai` is first so accounts with an OpenAI key use the balanced Luna tier. The rest run
 * direct before OpenRouter (no routing markup) and lower-cost tiers before expensive ones.
 */
export const UTILITY_MODEL_PREFERENCE: ReadonlyArray<{ platform: string; provider: string }> = [
  { platform: 'direct', provider: 'openai' },
  { platform: 'direct', provider: 'google' },
  { platform: 'direct', provider: 'anthropic' },
  { platform: 'openrouter', provider: 'google' },
  { platform: 'openrouter', provider: 'openai' },
  { platform: 'openrouter', provider: 'anthropic' },
] as const;

/**
 * Which tier repairs a model's malformed JSON.
 *
 * `'turn'` repairs on the same model - and therefore the same resolved route - that produced the
 * output. A repair is a correction of that model's own mistake, so re-running it on a different tier
 * measures a different model's competence rather than the correction's worth, and it is the change
 * the model-first routing policy exists to prevent: repair must not silently land on a different
 * model than the one being repaired.
 *
 * This constant used to default to `'utility'`, which picked a cheaper tier and kept the request on
 * the source model's key. Model-first routing now supplies that guarantee on its own and for free:
 * a repair inherits the source *model*, and `resolveModelRouteInfo` moves it onto whichever of
 * direct/OpenRouter actually has a credential, so a user with only a Google key can still repair
 * Gemini output without the tier being swapped out from under it. The key-compatibility reason for
 * `'utility'` no longer applies, while its cost benefit still does - so flipping this to `'utility'`
 * remains the lever if repair cost ever needs to come down, at the price of repair no longer
 * measuring the source model. It is deliberately the only switch needed to revert this path.
 */
export const JSON_REPAIR_MODEL_TIER: 'utility' | 'turn' = 'turn';

export const correctAiModelInfo: Record<string, Record<string, string[]>> = {
  openrouter: {
    anthropic: ['anthropic/claude-sonnet-4.6'],
    google: ['google/gemini-3.5-flash'],
    openai: ['openai/gpt-5.6-terra'],
  },
} as const;
