import { MODEL_LIMITS_INFO, SEMANTIC_MODEL_ALIASES, SUPPORTED_MODEL_INFO } from '../../config/index.js';

// 2. Define types based on the new structure
export type AiPlatform = keyof typeof SUPPORTED_MODEL_INFO;
export type AiProvider<P extends AiPlatform> = keyof (typeof SUPPORTED_MODEL_INFO)[P];
export type AiModelName<
  P extends AiPlatform,
  Pr extends AiProvider<P>,
> = (typeof SUPPORTED_MODEL_INFO)[P][Pr] extends readonly (infer M)[] ? M : never;

// Utility type to extract all models for a given source
type ModelsForPlatform<S extends AiPlatform> = {
  [P in AiProvider<S>]: AiModelName<S, P>;
}[AiProvider<S>];

// Utility type to get all possible model names
export type AllModelNames = { [S in AiPlatform]: ModelsForPlatform<S> }[AiPlatform];

// 3. Update AiModelInfo structure with proper provider typing
export type AiModelInfo = {
  [P in AiPlatform]: {
    [Pr in AiProvider<P>]: {
      platform: P;
      provider: Pr;
      model: AiModelName<P, Pr>;
      temperature?: number;
      maxTokens: number;
    };
  }[AiProvider<P>]; // Gets the union of all provider objects for platform P
}[AiPlatform]; // Gets the union of all platform unions

// Get all sources
export const SupportAiPlatformList = Object.keys(SUPPORTED_MODEL_INFO) as AiPlatform[];

// Get all model names (flattened)
export const SupportAiModelList = Object.values(SUPPORTED_MODEL_INFO)
  .map((providers) => Object.values(providers).flat())
  .flat() as AllModelNames[]; // Fixed: Use proper type assertion

// 5. Define AiRole (remains unchanged)
export type DefaultAiRole = 'system' | 'user' | 'assistant';

export const BALANCED_EXTRACTION_MODEL: AiModelInfo = {
  platform: 'direct',
  provider: 'openai',
  model: 'gpt-5.6-luna',
  maxTokens: MODEL_LIMITS_INFO['gpt-5.6-luna']?.recommendedOutputTokens || 8192,
};

/**
 * Semantic identifier of the factual recap inner model: the unversioned Terra latest alias.
 *
 * This is the source of truth for *which* model factual recap calls run. It
 * intentionally carries no version component: the versioned provider
 * wire ids live in `SEMANTIC_MODEL_ALIASES` (shared config), so a tier move
 * retargets policy in exactly one table row. The *route* (direct vs
 * OpenRouter) is resolved per caller credential by `resolveModelRouteInfo`
 * and never changes this identifier.
 *
 * Policy tests assert this exact unversioned value; only adapter and catalog
 * fixtures may name versioned wire ids.
 */
export const RECAP_INNER_MODEL_ID = 'gpt-terra-latest' as const;

const RECAP_INNER_DIRECT_ROUTE = SEMANTIC_MODEL_ALIASES[RECAP_INNER_MODEL_ID].direct;
const RECAP_INNER_OPENROUTER_ROUTE = SEMANTIC_MODEL_ALIASES[RECAP_INNER_MODEL_ID].openrouter;

/**
 * Canonical factual recap generation model.
 *
 * Built from the alias table's direct route, so it tracks `RECAP_INNER_MODEL_ID`
 * automatically; inner generation defaults prefer the OpenRouter route instead
 * (see `RECAP_INNER_OPENROUTER_MODEL`). Used where a credential-agnostic
 * triple is needed, such as recap queue pre-flights.
 *
 * Factual recap generations use this shared default. Relationship recaps have a separate,
 * relationship-specific default below; explicit callers may still choose a comparison model.
 *
 * The *model* is fixed here. The *route* is not: `platform`/`provider` below express the preferred
 * route only, and `resolveModelRouteInfo` keeps this exact model while moving it onto whichever of
 * direct/OpenRouter actually has a configured credential. That is the whole point of model-first
 * routing - a missing credential must change how the model is reached, never which model runs. A
 * deployment with no OpenAI key therefore still gets Terra, via OpenRouter, as
 * `openai/gpt-5.6-terra`.
 *
 * A data-supplied source-turn label must never steer a model choice.
 */
export const RECAP_GENERATION_MODEL: AiModelInfo = {
  platform: RECAP_INNER_DIRECT_ROUTE.platform,
  provider: RECAP_INNER_DIRECT_ROUTE.provider,
  model: RECAP_INNER_DIRECT_ROUTE.model,
  maxTokens: MODEL_LIMITS_INFO[RECAP_INNER_DIRECT_ROUTE.model]?.recommendedOutputTokens || 8192,
};

/**
 * Recap inner-generation request preferring the OpenRouter route.
 *
 * Factual inner calls use this as their default model: when
 * a valid OpenRouter credential/route is configured the request resolves to
 * the alias table's verified OpenRouter wire id (`openai/gpt-5.6-terra`).
 * With only a direct credential the same request falls back to the direct
 * wire id for the identical model, and with neither credential it fails
 * before any provider client is built. Preference is route-only: the model
 * never changes, so no Claude/Gemini/Grok or other-provider fallback exists
 * on this path.
 */
export const RECAP_INNER_OPENROUTER_MODEL: AiModelInfo = {
  platform: RECAP_INNER_OPENROUTER_ROUTE.platform,
  provider: RECAP_INNER_OPENROUTER_ROUTE.provider,
  model: RECAP_INNER_OPENROUTER_ROUTE.model,
  maxTokens: MODEL_LIMITS_INFO[RECAP_INNER_OPENROUTER_ROUTE.model]?.recommendedOutputTokens || 8192,
};

/**
 * Default route for relationship recaps. Factual recaps continue to use
 * `RECAP_GENERATION_MODEL`; relationship prose has a separately reviewed
 * default and callers may still supply an explicit comparison model.
 */
export const RELATIONSHIP_RECAP_MODEL: AiModelInfo = {
  platform: 'openrouter',
  provider: 'google',
  model: 'google/gemini-3.8-flash',
  maxTokens: MODEL_LIMITS_INFO['google/gemini-3.8-flash']?.recommendedOutputTokens || 8192,
};

/**
 * The utility fallback: the balanced Luna tier, kept under its established name for callers.
 *
 * Several production helpers never have their model chosen by the caller, and resolve one
 * internally instead. Those are the real consumers of this default, in the order they are reached:
 *
 *  - RAG query transformation, which maps the chat model's platform/provider through
 *    `UTILITY_MODEL_INFO` and stays on the chat model's own credential.
 *  - Chat-turn emotion/keyword metadata enrichment, which does the same for the finalized turn's
 *    own model.
 *  - Character term generation, term translation, and the NER/translation endpoints. These have
 *    no turn in scope, so `resolveUserUtilityModelInfo` walks `UTILITY_MODEL_PREFERENCE` and takes
 *    the first provider the user has actually registered a key for.
 *
 * This constant is only the last resort in each of those. It is reached when a turn model is
 * missing or matches no registered model, or when a turn-less caller has registered no key at all.
 *
 * Three things deliberately do **not** come from here:
 *
 *  - Recap generation. Both factual and relationship recap are pinned to
 *    `RECAP_GENERATION_MODEL` and never consult the source turn, because a data-supplied
 *    `response.model` label is what previously pointed them at this Luna tier.
 *  - Structured-output repair. With `JSON_REPAIR_MODEL_TIER = 'turn'` a repair inherits the model
 *    that produced the malformed output. The `resolveUtilityModelInfo` branch in `llmService` that
 *    would use this default is unreachable while that constant is `'turn'`, and is therefore
 *    currently inert in production.
 *  - The `utilityModelInfo` default parameter on `ragQueryService`. Every production caller supplies
 *    a resolved model, so that default is also currently inert in production.
 *
 * Evaluation-only code resolves its own
 * explicit primary/fallback ladder (`gpt-5.6-luna`, then `gemini-3.8-flash`) through
 * `resolveUtilityModelInfo`, and is imported only by the `eval:jev` CLI entry point.
 *
 * Model-first routing decides the *route* these calls use, never this *model*. See
 * `docs/llm-model-routing-policy.md`.
 */
export const DEFAULT_EXTRACTION_MODEL: AiModelInfo = BALANCED_EXTRACTION_MODEL;
