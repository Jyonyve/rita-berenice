import type { AiModelInfo } from '../domain/aimodel/aiInfo.type.js';

/**
 * Reasoning effort understood by the providers this repo supports.
 *
 * This is the single, centrally-owned policy used by the utility query-transform calls
 * (translation + structured filter extraction). It deliberately does not accept a caller-supplied
 * value: callers opt in with a boolean and this module fixes the level, so a response model's
 * reasoning cannot be escalated through this path.
 */
export type ReasoningEffort = 'low' | 'medium' | 'high';

/**
 * The one reasoning effort applied to both utility query-transform calls.
 *
 * Kept as a single constant so the two parallel transform calls can never drift apart.
 */
export const UTILITY_TRANSFORM_REASONING_EFFORT: ReasoningEffort = 'low';

/** Model shape needed to decide capability; keeps this module free of the full domain type. */
type ModelIdentity = Pick<AiModelInfo, 'platform' | 'provider' | 'model'>;

const DIRECT_GOOGLE_GEMINI_3_OR_4 = /^gemini-(?:3|4)(\D|$)/;
// GPT-6.1 Sol and Astra start at `low`; GPT-6 Luna and Sol also accept `none`. All listed IDs can
// transmit the centrally chosen `low` effort, so the utility path omits no supported override.
const DIRECT_OPENAI_REASONING_MODELS = new Set([
  'gpt-5.6',
  'gpt-5.6-terra',
  'gpt-5.6-sol',
  'gpt-5.6-luna',
  'gpt-6-luna',
  'gpt-6-sol',
  'gpt-6.1-sol',
  'gpt-6-astra',
]);
// OpenRouter reasoning-capable namespaces/models this repo exposes. Grok 4.7 is the xAI entry;
// the OpenAI GPT-5.6 and GPT-6 families and Google Gemini 3 and 4 are the other reasoning-capable routes.
const OPENROUTER_REASONING_PREFIXES = [
  'x-ai/grok-',
  'openai/gpt-5.6',
  'openai/gpt-6',
  'google/gemini-3',
  'google/gemini-4',
];

/**
 * Whether the given provider/model can actually transmit a reasoning-effort control.
 *
 * Unsupported combinations return false so callers omit the override and keep the provider default
 * instead of failing the request.
 */
export const supportsUtilityReasoningEffort = (aiModelInfo: ModelIdentity): boolean => {
  if (aiModelInfo.platform === 'openrouter') {
    return OPENROUTER_REASONING_PREFIXES.some((prefix) => aiModelInfo.model.startsWith(prefix));
  }
  if (aiModelInfo.platform !== 'direct') return false;
  if (aiModelInfo.provider === 'google') return DIRECT_GOOGLE_GEMINI_3_OR_4.test(aiModelInfo.model);
  if (aiModelInfo.provider === 'openai') return DIRECT_OPENAI_REASONING_MODELS.has(aiModelInfo.model);
  return false;
};

/**
 * Resolves the effective utility reasoning effort, or `undefined` when the provider/model cannot
 * accept one (the override must then be omitted and the provider default retained).
 */
export const resolveUtilityReasoningEffort = (aiModelInfo: ModelIdentity): ReasoningEffort | undefined =>
  supportsUtilityReasoningEffort(aiModelInfo) ? UTILITY_TRANSFORM_REASONING_EFFORT : undefined;
