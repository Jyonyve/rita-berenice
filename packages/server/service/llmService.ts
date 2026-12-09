import { isAutomaticSessionTermCandidate, normalizeKoreanTermKey } from '../util/termAdmissionUtils.js';
// src/server/services/aiService.ts

import { StructuredOutputParser } from '@langchain/core/output_parsers';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { ChatCompletionMessageParam } from 'openai/resources/index.mjs';
import { BaseMessage, SystemMessage, HumanMessage, AIMessage } from '@langchain/core/messages';

import { credentialStore } from '../store/credentialStore.js';
import { hasRecapModelBudget, reserveRecapModelRequest } from './recapModelBudget.js';
import {
  createProviderEvidenceFetch,
  getProviderAttemptRecorder,
  requireCapturedAttempt,
  recordProviderAttemptFailure,
  recordProviderAttemptMetadata,
  recordProviderAttemptRequest,
  recordProviderAttemptResponse,
  recordProviderAttemptStart,
  findReusableProviderResponse,
  getProviderEvidence,
  providerTransportOutput,
  recordProviderRequest,
  recordProviderResponse,
  recordResolvedProviderRoute,
  sanitizeProviderFailure,
  withProviderTransportCapture,
  type ProviderTransportCapture,
  type ProviderRouteEvidence,
} from './providerEvidence.js';
import { canonicalHash } from '../util/canonicalHash.js';
import { JSON_REPAIR_MODEL_TIER, resolveUtilityReasoningEffort } from '@rita-berenice/shared/config';
import {
  ModelRouteUnavailableError,
  resolveModelRouteInfo,
  resolveUtilityModelInfo,
  resolveUtilityModelInfoForKeyTypes,
} from '@rita-berenice/shared/util';

import {
  buildTermExtractionPrompt,
  buildJsonCorrectionPrompt,
  buildNerPrompt,
  buildTermTranslationPrompt,
} from '../util/templateUtils.js';
import { flowLogger } from '../util/jsonlLogger.js';

import { ChatAnthropic } from '@langchain/anthropic';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { ChatOpenAI } from '@langchain/openai';
import {
  createDocumentBatchProvider,
  ProviderHttpError,
  UnsupportedBatchModelError,
  type ProviderBatchClient,
} from './documentBatchProvider.js';
import { requireDocumentBatchWireAttempt } from './documentBatchEvidence.js';
import { buildChatCompletion, convertMessageContentToString } from '../util/llmUtils.js';
import {
  AiModelInfo,
  ApiError,
  ApiKeyError,
  API_KEY_TYPE_LABELS,
  ApiKeyType,
  DEFAULT_EXTRACTION_MODEL,
  getRequiredApiKeyType,
} from '@rita-berenice/shared/domain';
import { ZodObject, ZodType } from 'zod';
import { buildTokenBudget, TokenBudget } from '../util/tokenBudgetUtils.js';
import { estimateTokensUpperBound } from '../util/tokenEstimateUtils.js';
import { parseStructuredLlmOutput, StructuredOutputValidationError } from '../util/structuredOutputUtils.js';
import { createTermExtractionSchema, createNerSchema } from '../util/schemaUtils.js';
import type { TtftTimer } from '../util/ttftTimingUtils.js';

interface StructuredOutputRepairOptions {
  requiredSchema: string;
  /** The model that produced the malformed output. Repair is routed from it. */
  sourceModelInfo?: AiModelInfo;
  /** Explicit override, still honoured; it wins over the tier setting. */
  repairModelInfo?: AiModelInfo;
  signal?: AbortSignal;
  reasoningEffort?: 'low' | 'medium' | 'high';
  requiredRoute?: { platform: string; provider: string; model: string };
}
export interface StructuredInvocationOptions {
  signal?: AbortSignal;
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Narrow migration-only OpenRouter output budget override; ordinary callers leave this unset. */
  openRouterMaxTokens?: number;
  /**
   * Opt into the centralized utility query-transform reasoning policy (see shared
   * `resolveUtilityReasoningEffort`). This accepts no effort value on purpose: it can only ever
   * apply the single centrally-owned level, so it cannot be used to override a response model's
   * reasoning. When the provider/model cannot transmit effort, the override is omitted and the
   * provider default is retained.
   */
  utilityReasoning?: boolean;
  /** Optional TTFT timer: records pre-provider substage boundaries (timing only, never content). */
  timing?: TtftTimer;
  /** Caller-owned recovery for a complete subset of JSON when the provider truncates its output. */
  recoverStructuredOutput?: (rawOutput: string) => unknown;
  /** Migration-only route fence; normal callers leave routing fallback unchanged. */
  requiredRoute?: { platform: string; provider: string; model: string };
  /** Disables automatic transport retries for this invocation. */
  singleAttempt?: boolean;
  /** Revalidate access after provider preparation and before dispatch. */
  beforeProviderDispatch?: () => Promise<void>;
  /** Opt-in raw HTTP response capture; provider evidence contexts enable it automatically. */
  captureRawProviderResponse?: boolean;
  /** Internal per-invocation sink populated by the provider fetch wrapper. */
  providerTransportCapture?: ProviderTransportCapture;
  /** Durable per-request sink; when set, use raw text output and persist it before schema parsing. */
  persistRawModelOutput?: (rawOutput: string, metadata?: unknown) => Promise<string>;
  /** Persist the actual LLM boundary request before dispatching to the provider. */
  persistProviderRequest?: (request: unknown) => Promise<void>;
}

const attachDocumentAttemptCapture = (
  options: StructuredInvocationOptions,
  aiModelInfo: AiModelInfo,
  providerPurpose: 'document_generation_final' | 'rag_preparation',
): StructuredInvocationOptions => {
  if (!getProviderAttemptRecorder()) return options;
  const capture = options.providerTransportCapture ?? {};
  const originalPersistRequest = capture.persistRequest;
  const originalPersistResponse = capture.persistResponse;
  let effectiveOptions: StructuredInvocationOptions;
  capture.persistRequest = async (request) => {
    await originalPersistRequest?.({ attemptCount: request.attemptCount });
    const route = resolvedRouteByInvocation.get(effectiveOptions);
    const requestUrl = request.requestUrl ?? '';
    const wireFormat = requestUrl.includes('/messages')
      ? 'anthropic-messages'
      : requestUrl.includes('generateContent')
        ? 'google-generate-content'
        : 'openai-chat-completions';
    const attemptId = await recordProviderAttemptStart({
      providerPurpose,
      provider: aiModelInfo.provider,
      model: aiModelInfo.model,
      ...(route ? { routeMetadata: route } : {}),
      wireFormat,
      url: request.requestUrl,
      method: request.requestMethod,
      contentType: request.requestContentType,
    });
    request.attemptId = attemptId;
    await recordProviderAttemptRequest(attemptId, request);
  };
  capture.persistResponse = async (response) => {
    if (!response.attemptId) throw new Error('Captured provider response has no durable request attempt id.');
    await originalPersistResponse?.({ status: response.status, complete: response.complete });
    await recordProviderAttemptResponse(response.attemptId, response);
  };
  effectiveOptions = { ...options, captureRawProviderResponse: true, providerTransportCapture: capture };
  return effectiveOptions;
};

const resolvedRouteByInvocation = new WeakMap<object, ProviderRouteEvidence>();

const OPENROUTER_API_BASE_URL = 'https://openrouter.ai/api/v1';
const appendEndpointPath = (baseUrl: string, path: string): string =>
  new URL(path, `${baseUrl.replace(/\/+$/u, '')}/`).toString();

const resolveProviderEndpoint = (modelInfo: AiModelInfo): string => {
  if (modelInfo.platform === 'openrouter') return appendEndpointPath(OPENROUTER_API_BASE_URL, 'chat/completions');
  if (modelInfo.platform !== 'direct')
    throw new Error(`Cannot capture provider endpoint for ${modelInfo.platform}/${modelInfo.provider}.`);

  switch (modelInfo.provider) {
    case 'openai':
      return appendEndpointPath(process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1', 'chat/completions');
    case 'anthropic':
      return appendEndpointPath(process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com', 'v1/messages');
    case 'google':
      return appendEndpointPath(
        'https://generativelanguage.googleapis.com/v1beta',
        `models/${encodeURIComponent(modelInfo.model)}:generateContent`,
      );
    default:
      throw new Error(`Cannot capture provider endpoint for direct/${modelInfo.provider}.`);
  }
};

const MAX_OUTPUT_CONTINUATIONS = 2;
const CONTINUATION_PROMPT =
  'Continue exactly where the previous output stopped. Return only the missing suffix of the same JSON object. Do not repeat any existing text and do not add markdown fences.';

export class OutputLengthLimitError extends StructuredOutputValidationError {
  constructor(rawOutput: string, options?: ErrorOptions) {
    super('The model still reached its output limit after continuation attempts.', rawOutput, options);
    this.name = 'OutputLengthLimitError';
  }
}

export const readLlmTerminationReason = (chunk: unknown): string | undefined => {
  const candidate = chunk as
    | {
        response_metadata?: Record<string, unknown>;
        responseMetadata?: Record<string, unknown>;
      }
    | undefined;
  const metadata = candidate?.response_metadata ?? candidate?.responseMetadata;
  if (!metadata) return undefined;
  const reason = metadata.finish_reason ?? metadata.finishReason ?? metadata.stop_reason ?? metadata.stopReason;
  return typeof reason === 'string' ? reason : undefined;
};

export const isOutputLengthTermination = (reason: string | undefined): boolean => {
  const normalized = reason?.toLowerCase().replace(/[\s-]+/g, '_');
  return normalized === 'length' || normalized === 'max_tokens' || normalized === 'max_output_tokens';
};

/**
 * Chooses the model that repairs malformed structured output.
 *
 * An explicit `repairModelInfo` always wins, and both recap paths set it to the exact `AiModelInfo`
 * that produced the malformed output, so a recap repair reuses the identical model *and* resolves
 * through the identical route as the call it is correcting.
 *
 * Otherwise `JSON_REPAIR_MODEL_TIER` decides between the source model and the utility tier. It
 * defaults to `'turn'`: the repair inherits the source model, and route resolution inside
 * `createLlmInstance` then places it on a route this user can actually pay for. That is the
 * correction-route inheritance the routing policy requires - a repair must never quietly become a
 * different model than the one being repaired.
 *
 * `DEFAULT_EXTRACTION_MODEL` remains the answer only when there is no source model to inherit,
 * which is the one case where there is nothing to be faithful to.
 */
const resolveRepairModelInfo = (repairOptions: StructuredOutputRepairOptions): AiModelInfo => {
  if (repairOptions.repairModelInfo) return repairOptions.repairModelInfo;
  if (!repairOptions.sourceModelInfo) return DEFAULT_EXTRACTION_MODEL;
  return JSON_REPAIR_MODEL_TIER === 'turn'
    ? repairOptions.sourceModelInfo
    : resolveUtilityModelInfo(repairOptions.sourceModelInfo.model);
};

const buildModelLogContext = (aiModelInfo: AiModelInfo, userId?: string): Record<string, unknown> => ({
  platform: aiModelInfo.platform,
  provider: aiModelInfo.provider,
  model: aiModelInfo.model,
  ...(userId ? { userId } : {}),
});

const normalizeMessageContent = (content: unknown): string => {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
  return '';
};

const convertToLangChainMessages = (messages: ChatCompletionMessageParam[]): BaseMessage[] => {
  return messages.map((msg) => {
    switch (msg.role) {
      case 'system':
        return new SystemMessage({ content: msg.content as string });
      case 'user':
        return new HumanMessage({ content: msg.content as string });
      case 'assistant':
        return new AIMessage({ content: msg.content as string });
      default:
        flowLogger.warn('llmService', 'messageRole.unknown', { role: msg.role });
        return new HumanMessage({ content: msg.content as string });
    }
  });
};

/**
 * Direct-Google (Gemini API via LangChain) message adaptation.
 *
 * The Google converter accepts at most one leading system message and throws
 * `System message should be the first one` for any system at a later index, so the
 * consecutive leading SystemMessages are collapsed into exactly one system message that
 * preserves every segment's order and content with paragraph-break separators. The first
 * converted element is then lifted to the Google-native `systemInstruction` as usual.
 * Everything after the leading prefix (history order, final user turn) is untouched, and
 * a system message occurring after a non-system message is deliberately left in place so
 * the provider still rejects that unsupported shape explicitly instead of silently
 * reordering it. Non-Google models return the input unchanged (same reference).
 */
export const collapseLeadingSystemMessages = (messages: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] => {
  let prefixEnd = 0;
  while (prefixEnd < messages.length && messages[prefixEnd]?.role === 'system') prefixEnd += 1;
  if (prefixEnd <= 1) return messages;
  const first = messages[0] as ChatCompletionMessageParam;
  const combined = messages
    .slice(0, prefixEnd)
    .map((message) => normalizeMessageContent(message.content))
    .join('\n\n');
  return [{ ...first, content: combined }, ...messages.slice(prefixEnd)];
};

const isDirectGoogleModel = (aiModelInfo: AiModelInfo): boolean =>
  aiModelInfo.platform === 'direct' && (aiModelInfo.provider as string | undefined) === 'google';

/**
 * Single choke point for provider message shapes. Today only direct Google needs
 * adaptation; every other provider receives the input unchanged (same reference).
 */
export const prepareProviderMessages = (
  messages: ChatCompletionMessageParam[],
  aiModelInfo: AiModelInfo,
): ChatCompletionMessageParam[] =>
  isDirectGoogleModel(aiModelInfo) ? collapseLeadingSystemMessages(messages) : messages;

/**
 * Conservative request-size pre-check. Input is measured as a UTF-8 byte upper bound rather than
 * an exact cl100k count, because Anthropic and Google do not share OpenAI's vocabulary and no
 * exact tokenizer is shipped. The estimate intentionally over-counts, so `validateTokenCount`
 * may reject a request that would actually have fit; it must never under-count and let an
 * overflowing request through. The context-window and reserved-output math itself is unchanged.
 */
const calculateTokenBudget = (messages: ChatCompletionMessageParam[], aiInfo: AiModelInfo): TokenBudget | null => {
  const textToEncode = messages
    .map((message) => `role: ${message.role}\ncontent: ${normalizeMessageContent(message.content)}`)
    .join('\n');
  return buildTokenBudget(estimateTokensUpperBound(textToEncode), aiInfo);
};

const nativeStructuredOutputProviders = new Set(['openai', 'anthropic', 'google']);

/**
 * The largest `enum` a provider will accept in a JSON-schema response format.
 *
 * Google's structured-output implementation rejects an oversized `enum` outright, with
 * `400 INVALID_ARGUMENT` and the unhelpfully generic "Request contains an invalid argument". Measured
 * against `gemini-3.8-flash` with the production persona schema: 92 values are accepted, 96 are
 * rejected, and the persona `emotion` enum has 105. The limit is a provider implementation detail
 * rather than a documented contract, so this is set below the measured boundary with headroom, and
 * the failure it prevents is a total one: every chat turn on that model failed.
 */
export const PROVIDER_MAX_ENUM_VALUES = 64;

/**
 * Rewrites oversized `enum` keywords into prose so the provider accepts the schema.
 *
 * The values are moved VERBATIM into the field's `description` and the `enum` keyword is dropped. The
 * model therefore still sees every legal value, and nothing becomes unreachable: the alternative,
 * truncating the enum, would silently remove the tail of the emotion vocabulary from what the model
 * can ever return. `additionalProperties` and every other keyword are left alone, and the Zod schema
 * remains the sole validation authority, so the existing structured-output repair path is unchanged.
 *
 * This only ever runs on the converted plain JSON schema, and only for enums above the cap, so a
 * schema Gemini can already take passes through byte-for-byte.
 */
export const fitEnumsForProvider = (schema: unknown, maxEnumValues = PROVIDER_MAX_ENUM_VALUES): unknown => {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const record = node as Record<string, unknown>;
    const walked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) walked[key] = walk(value);
    const values = walked.enum;
    if (!Array.isArray(values) || values.length <= maxEnumValues) return walked;
    const rendered = values.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))).join(', ');
    const { enum: _removed, ...rest } = walked;
    return {
      ...rest,
      description: `${typeof rest.description === 'string' ? `${rest.description} ` : ''}Must be exactly one of: ${rendered}.`,
    };
  };
  return walk(schema);
};

/**
 * OpenRouter is reached through the same `ChatOpenAI` transport as direct OpenAI, pointed at
 * OpenRouter's OpenAI-compatible base URL, so `withStructuredOutput` puts the identical
 * `response_format: { type: 'json_schema', ... }` on the wire either way. OpenRouter documents
 * that parameter as supported and lists `structured_outputs` in each model's supported
 * parameters, so restricting the native path to `direct` was a stale conservative gate rather
 * than a provider limitation, and it forced every OpenRouter call onto free-text parsing that can
 * and did return malformed JSON. `require_parameters` on the request (see createLlmInstance) keeps
 * OpenRouter from routing to an endpoint that cannot honour the schema.
 */
const shouldUseNativeStructuredOutput = (aiModelInfo: AiModelInfo, expectsJson: boolean): boolean =>
  expectsJson && nativeStructuredOutputProviders.has(aiModelInfo.provider);

const addFormatInstructions = (
  messages: ChatCompletionMessageParam[],
  zodSchema: ZodType,
): ChatCompletionMessageParam[] => {
  const parser = StructuredOutputParser.fromZodSchema(zodSchema as any);
  return [buildChatCompletion('system', parser.getFormatInstructions()), ...messages];
};

/**
 * Direct OpenAI models whose LangChain default structured-output method is strict `jsonSchema`.
 *
 * Two provider constraints meet here. First, strict JSON Schema requires every property to appear
 * in `required`, which an all-optional schema such as the query filter criteria can never satisfy,
 * so the provider rejects the request before any output exists and the caller sees only its
 * `extractionFallback`. Second, these are reasoning models: `/v1/chat/completions` rejects function
 * tools unless `reasoning_effort` is `'none'`, so tool calling is not an option either. Sending the
 * same schema as a non-strict `json_schema` response format carries the optional properties, keeps
 * the schema visible to the model, and still returns a structured object. Every other provider
 * keeps its current method.
 */
const nonStrictJsonSchemaModels = new Set(['gpt-5.6-luna']);

/** Maps the shared reasoning effort onto the direct-Google SDK's thinking-level enum. */
const GOOGLE_THINKING_LEVEL: Record<'low' | 'medium' | 'high', 'LOW' | 'MEDIUM' | 'HIGH'> = {
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
};

export const resolveStructuredOutputConfig = (
  aiModelInfo: AiModelInfo,
  nativeComparison: boolean,
): { method?: 'jsonSchema' | 'functionCalling'; strict?: boolean } => {
  if (nativeComparison) return { method: 'jsonSchema', strict: true };
  if (aiModelInfo.platform === 'openrouter' && nativeStructuredOutputProviders.has(aiModelInfo.provider)) {
    // OpenRouter accepts a non-strict `json_schema` response format and routes it to whichever
    // underlying provider serves the model. Strict is deliberately off for the same reason it is
    // off for gpt-5.6-luna: strict JSON Schema requires every property in `required`, which an
    // all-optional schema can never satisfy, and the provider would reject the request outright.
    return { method: 'jsonSchema', strict: false };
  }
  if (aiModelInfo.platform === 'direct' && nonStrictJsonSchemaModels.has(aiModelInfo.model))
    return { method: 'jsonSchema', strict: false };
  return {};
};

const parseStructuredOutputWithLogging = <T>(
  rawOutput: string,
  zodSchema: ZodType<T>,
  context: Record<string, unknown>,
): T => {
  try {
    return parseStructuredLlmOutput(rawOutput, zodSchema);
  } catch (error) {
    if (error instanceof StructuredOutputValidationError) {
      flowLogger.warn('llmService', 'structuredOutput.parseFailed', {
        ...context,
        reason: error.message,
        rawOutputLength: error.rawOutput.length,
      });
    }
    throw error;
  }
};

const providerFailureEvidence = (error: unknown): Record<string, unknown> => {
  if (!error || typeof error !== 'object') return {};
  const candidate = error as {
    requestID?: unknown;
    request_id?: unknown;
    error?: { metadata?: Record<string, unknown>; provider_name?: unknown; provider_error_code?: unknown };
    metadata?: Record<string, unknown>;
  };
  const metadata = candidate.error?.metadata ?? candidate.metadata;
  const raw = metadata?.raw;
  return {
    ...(typeof raw === 'string' ? { rawOutput: raw } : {}),
    ...((candidate.requestID ?? candidate.request_id)
      ? { requestId: candidate.requestID ?? candidate.request_id }
      : {}),
    ...(typeof candidate.error?.provider_name === 'string' ? { resolvedProvider: candidate.error.provider_name } : {}),
    ...(typeof candidate.error?.provider_error_code === 'string'
      ? { providerErrorCode: candidate.error.provider_error_code }
      : {}),
  };
};

const invokeStructuredLlmCore = async <T>(
  messages: ChatCompletionMessageParam[],
  aiModelInfo: AiModelInfo,
  userId: string,
  zodSchema: ZodType<T>,
  options?: StructuredInvocationOptions,
): Promise<T> => {
  const useStructuredOutput = shouldUseNativeStructuredOutput(aiModelInfo, true) && !options?.persistRawModelOutput;
  const unpreparedMessages = useStructuredOutput ? messages : addFormatInstructions(messages, zodSchema);
  const logContext = buildModelLogContext(aiModelInfo, userId);
  const schemaFingerprint = canonicalHash(toJsonSchema(zodSchema as any) as unknown);

  const attemptRecorder = getProviderAttemptRecorder();
  const captureRawProviderResponse =
    Boolean(getProviderEvidence()) || Boolean(attemptRecorder) || options?.captureRawProviderResponse === true;
  const baseEffectiveOptions: StructuredInvocationOptions = {
    ...options,
    ...(captureRawProviderResponse
      ? { captureRawProviderResponse: true, providerTransportCapture: options?.providerTransportCapture ?? {} }
      : {}),
  };
  const effectiveOptions = attachDocumentAttemptCapture(
    baseEffectiveOptions,
    aiModelInfo,
    options?.persistProviderRequest ? 'document_generation_final' : 'rag_preparation',
  );
  const llmClient = await llmService.createLlmInstance(aiModelInfo, userId, effectiveOptions);
  const resolvedRoute = resolvedRouteByInvocation.get(effectiveOptions);
  const requestMessages = prepareProviderMessages(unpreparedMessages, {
    ...aiModelInfo,
    platform: resolvedRoute?.effectivePlatform ?? aiModelInfo.platform,
    provider: resolvedRoute?.effectiveProvider ?? aiModelInfo.provider,
  } as AiModelInfo);
  await llmService.validateTokenCount(
    requestMessages,
    options?.reasoningEffort
      ? { ...aiModelInfo, maxTokens: options.reasoningEffort === 'high' ? 32768 : 8192 }
      : aiModelInfo,
  );
  const langChainMessages = convertToLangChainMessages(requestMessages);

  // Backfill generation enters this context before dispatch. Persisting the full substantive
  // request first is the fail-closed gate: if the append/sync fails, no provider call occurs.
  const routeMetadata = resolvedRouteByInvocation.get(effectiveOptions);
  const providerRequest = {
    model: aiModelInfo.model,
    provider: aiModelInfo.provider,
    userId,
    messages: requestMessages,
    schemaFingerprint,
    ...(routeMetadata ? { routeMetadata } : {}),
  };
  let evidenceCallId: string | undefined;
  if (getProviderEvidence()) {
    const saved = await findReusableProviderResponse(providerRequest);
    if (saved) {
      await effectiveOptions.beforeProviderDispatch?.();
      if (saved.rejected === true)
        throw new Error(
          `Saved structured provider request was rejected for ${aiModelInfo.model}; inspect evidence before retrying.`,
        );
      if (saved.rejected !== false || typeof saved.rawOutput !== 'string' || !saved.rawOutput.trim())
        throw new Error(
          `Saved structured provider response is malformed for ${aiModelInfo.model}; refusing another paid call.`,
        );
      return parseStructuredOutputWithLogging(saved.rawOutput, zodSchema, logContext);
    }
    evidenceCallId = await recordProviderRequest(providerRequest, {
      requireRouteMetadata: true,
      routeMetadata,
    });
    if (effectiveOptions.providerTransportCapture) effectiveOptions.providerTransportCapture.callId = evidenceCallId;
  }

  await effectiveOptions.persistProviderRequest?.(providerRequest);

  const verifyCapturedProviderCall = async (metadata: unknown) => {
    const attemptId = requireCapturedAttempt(effectiveOptions.providerTransportCapture);
    if (attemptId) await recordProviderAttemptMetadata(attemptId, metadata);
  };

  if (useStructuredOutput) {
    flowLogger.info('llmService', 'structuredOutput.native', {
      ...buildModelLogContext(aiModelInfo, userId),
      messageCount: requestMessages.length,
    });
    const structuredOutputConfig = resolveStructuredOutputConfig(aiModelInfo, false);
    // A non-strict JSON schema cannot be produced by the Zod v4 converter path, which hardcodes
    // `strict: true` whenever it receives an interop Zod schema. Passing the already-converted
    // plain JSON schema keeps `strict: false` intact while the caller still validates the parsed
    // object against the same Zod schema afterwards.
    const structuredOutputSchema =
      structuredOutputConfig.method === 'jsonSchema' && structuredOutputConfig.strict === false
        ? fitEnumsForProvider(toJsonSchema(zodSchema as any) as unknown)
        : zodSchema;
    const structuredLlm = llmClient.withStructuredOutput(structuredOutputSchema as any, {
      name: 'json_output_tool',
      includeRaw: true,
      ...structuredOutputConfig,
    });
    await reserveRecapModelRequest();
    await effectiveOptions.beforeProviderDispatch?.();
    let result: any;
    try {
      const invoke = () => structuredLlm.invoke(langChainMessages, { signal: options?.signal });
      result =
        attemptRecorder && effectiveOptions.providerTransportCapture
          ? await withProviderTransportCapture(effectiveOptions.providerTransportCapture, invoke)
          : await invoke();
      await verifyCapturedProviderCall({
        requestId: result.raw?.response_metadata?.id ?? result.raw?.id,
        usage: result.raw?.usage_metadata ?? result.raw?.response_metadata?.tokenUsage,
      });
    } catch (error) {
      if (attemptRecorder) {
        const attemptId = effectiveOptions.providerTransportCapture?.attemptId;
        if (attemptId) await recordProviderAttemptFailure(attemptId, error);
      }
      await recordProviderResponse(
        {
          model: aiModelInfo.model,
          provider: aiModelInfo.provider,
          rejected: true,
          rawFailure: sanitizeProviderFailure(error),
          rawOutput: error instanceof StructuredOutputValidationError ? error.rawOutput : undefined,
          ...providerFailureEvidence(error),
          error: error instanceof Error ? error.message : String(error),
          actualCostUsd: null,
          costAvailabilityReason: 'provider billing data is unavailable in this SDK response',
          ...providerTransportOutput(effectiveOptions.providerTransportCapture ?? {}),
        },
        evidenceCallId,
        { requireRouteMetadata: Boolean(getProviderEvidence()), routeMetadata },
      );
      throw error;
    }
    await recordProviderResponse(
      {
        model: aiModelInfo.model,
        provider: aiModelInfo.provider,
        rejected: false,
        rawResponse: result.raw,
        rawOutput: result.parsed
          ? JSON.stringify(result.parsed)
          : convertMessageContentToString(result.raw?.content ?? ''),
        usage: result.raw?.usage_metadata ?? result.raw?.response_metadata?.tokenUsage,
        requestId: result.raw?.response_metadata?.id ?? result.raw?.id,
        actualCostUsd: null,
        costAvailabilityReason: 'provider billing data is unavailable in this SDK response',
        ...providerTransportOutput(effectiveOptions.providerTransportCapture ?? {}),
      },
      evidenceCallId,
      { requireRouteMetadata: Boolean(getProviderEvidence()), routeMetadata },
    );

    if (result.parsed) {
      return parseStructuredOutputWithLogging(JSON.stringify(result.parsed), zodSchema, logContext);
    }

    // LangChain v1 widens `result.raw` to BaseMessage; only `.content` is read, which
    // every message carries, so the narrower AIMessage annotation is dropped.
    const raw = result.raw;
    flowLogger.warn('llmService', 'structuredOutput.nativeParseFallback', {
      ...buildModelLogContext(aiModelInfo, userId),
    });
    return parseStructuredOutputWithLogging(convertMessageContentToString(raw.content), zodSchema, logContext);
  }

  flowLogger.info('llmService', 'structuredOutput.manual', {
    ...buildModelLogContext(aiModelInfo, userId),
    messageCount: requestMessages.length,
  });
  await reserveRecapModelRequest();
  await effectiveOptions.beforeProviderDispatch?.();
  try {
    const invoke = () => llmClient.invoke(langChainMessages, { signal: options?.signal });
    const responseMessage = effectiveOptions.providerTransportCapture
      ? await withProviderTransportCapture(effectiveOptions.providerTransportCapture, invoke)
      : await invoke();
    await verifyCapturedProviderCall({
      requestId: (responseMessage as any).response_metadata?.id ?? (responseMessage as any).id,
      usage: (responseMessage as any).usage_metadata ?? (responseMessage as any).response_metadata?.tokenUsage,
    });
    let rawOutput = convertMessageContentToString(responseMessage.content);
    if (options?.persistRawModelOutput)
      rawOutput = await options.persistRawModelOutput(rawOutput, {
        rawResponse: responseMessage,
        usage: (responseMessage as any).usage_metadata ?? (responseMessage as any).response_metadata?.tokenUsage,
        requestId: (responseMessage as any).response_metadata?.id ?? (responseMessage as any).id,
      });
    await recordProviderResponse(
      {
        model: aiModelInfo.model,
        provider: aiModelInfo.provider,
        rejected: false,
        rawResponse: responseMessage,
        rawOutput,
        usage: (responseMessage as any).usage_metadata ?? (responseMessage as any).response_metadata?.tokenUsage,
        requestId: (responseMessage as any).response_metadata?.id ?? (responseMessage as any).id,
        actualCostUsd: null,
        costAvailabilityReason: 'provider billing data is unavailable in this SDK response',
        ...providerTransportOutput(effectiveOptions.providerTransportCapture ?? {}),
      },
      evidenceCallId,
      { requireRouteMetadata: Boolean(getProviderEvidence()), routeMetadata },
    );
    return parseStructuredOutputWithLogging(rawOutput, zodSchema, logContext);
  } catch (error) {
    await recordProviderResponse(
      {
        model: aiModelInfo.model,
        provider: aiModelInfo.provider,
        rejected: true,
        rawFailure: sanitizeProviderFailure(error),
        rawOutput:
          error instanceof StructuredOutputValidationError
            ? error.rawOutput
            : (error as { rawOutput?: unknown })?.rawOutput,
        ...providerFailureEvidence(error),
        error: error instanceof Error ? error.message : String(error),
        actualCostUsd: null,
        costAvailabilityReason: 'provider billing data is unavailable in this SDK response',
        ...providerTransportOutput(effectiveOptions.providerTransportCapture ?? {}),
      },
      evidenceCallId,
      { requireRouteMetadata: Boolean(getProviderEvidence()), routeMetadata },
    );
    throw error;
  }
};

const streamStructuredLlmCore = async <T>(
  messages: ChatCompletionMessageParam[],
  aiModelInfo: AiModelInfo,
  userId: string,
  onRawDelta: (delta: string) => void,
  zodSchema: ZodType<T>,
  options?: StructuredInvocationOptions,
): Promise<T> => {
  const timing = options?.timing;
  timing?.mark('llm.request.start');
  const unpreparedMessages = addFormatInstructions(messages, zodSchema);
  const logContext = buildModelLogContext(aiModelInfo, userId);
  const effectiveOptions: StructuredInvocationOptions = { ...options };
  const llmClient = await llmService.createLlmInstance(aiModelInfo, userId, effectiveOptions);
  const resolvedRoute = resolvedRouteByInvocation.get(effectiveOptions);
  const requestMessages = prepareProviderMessages(unpreparedMessages, {
    ...aiModelInfo,
    platform: resolvedRoute?.effectivePlatform ?? aiModelInfo.platform,
    provider: resolvedRoute?.effectiveProvider ?? aiModelInfo.provider,
  } as AiModelInfo);
  timing?.mark('llm.messages.prepared', { messageCount: requestMessages.length });
  await llmService.validateTokenCount(requestMessages, aiModelInfo);
  timing?.mark('llm.tokenBudget.validated');
  timing?.mark('llm.client.ready');
  const langChainMessages = convertToLangChainMessages(requestMessages);
  let rawOutput = '';
  let continuationCount = 0;
  let streamMessages = langChainMessages;
  let markedProviderRequest = false;
  let markedProviderResponse = false;
  let markedFirstRawChunk = false;

  while (true) {
    let responseStream;
    try {
      if (!markedProviderRequest) {
        markedProviderRequest = true;
        timing?.mark('llm.providerRequest.issued');
      }
      responseStream = await llmClient.stream(streamMessages, { signal: options?.signal });
      if (!markedProviderResponse) {
        markedProviderResponse = true;
        timing?.mark('llm.providerResponse.ready');
      }
    } catch (error) {
      if (continuationCount > 0 && rawOutput) throw new OutputLengthLimitError(rawOutput, { cause: error });
      throw error;
    }
    let terminationReason: string | undefined;
    let streamedOutput = '';
    for await (const chunk of responseStream) {
      terminationReason = readLlmTerminationReason(chunk) ?? terminationReason;
      const delta = convertMessageContentToString(chunk.content);
      if (!delta) continue;
      if (!markedFirstRawChunk) {
        markedFirstRawChunk = true;
        timing?.mark('llm.firstRawChunk', { deltaLength: delta.length });
      }
      streamedOutput += delta;
      rawOutput += delta;
      onRawDelta(delta);
    }

    if (!isOutputLengthTermination(terminationReason)) break;
    if (options?.recoverStructuredOutput) {
      const recovered = options.recoverStructuredOutput(rawOutput);
      if (recovered !== undefined) {
        const validated = zodSchema.safeParse(recovered);
        if (validated.success) {
          flowLogger.warn('llmService', 'structuredOutput.lengthLimitRecovered', {
            ...logContext,
            rawOutputLength: rawOutput.length,
          });
          return validated.data;
        }
      }
    }
    if (continuationCount >= MAX_OUTPUT_CONTINUATIONS) {
      try {
        return parseStructuredOutputWithLogging(rawOutput, zodSchema, logContext);
      } catch {
        throw new OutputLengthLimitError(rawOutput);
      }
    }

    continuationCount += 1;
    flowLogger.warn('llmService', 'structuredOutput.lengthContinuation', {
      ...logContext,
      continuationCount,
      rawOutputLength: rawOutput.length,
      terminationReason,
    });
    const continuationMessages: ChatCompletionMessageParam[] = [
      ...requestMessages,
      buildChatCompletion('assistant', rawOutput),
      buildChatCompletion('user', CONTINUATION_PROMPT),
    ];
    try {
      await llmService.validateTokenCount(continuationMessages, aiModelInfo);
    } catch (error) {
      throw new OutputLengthLimitError(rawOutput, { cause: error });
    }
    streamMessages = convertToLangChainMessages(continuationMessages);

    if (!streamedOutput) {
      throw new OutputLengthLimitError(rawOutput);
    }
  }

  timing?.mark('llm.stream.complete', { outputLength: rawOutput.length });
  return parseStructuredOutputWithLogging(rawOutput, zodSchema, logContext);
};

/**
 * 순수 LLM 호출 서비스.
 * 데이터의 내용을 가공하지 않으며, 오직 API 통신과 응답 반환 책임만 가집니다.
 */
/**
 * Recognises a provider refusing the user's key, so a wrong or expired key reads as such
 * instead of as a generic "LLM invocation failed".
 *
 * Each SDK reports this differently - OpenAI and Anthropic set `status`, Google only says
 * "API key not valid" in the message - so both the status and the text are inspected.
 * Returns undefined when the failure is anything else.
 */
const asProviderAuthError = (error: unknown, aiModelInfo: AiModelInfo): ApiKeyError | undefined => {
  const keyType = getRequiredApiKeyType(aiModelInfo.platform, aiModelInfo.provider as string | undefined);
  if (!keyType) return undefined;

  const candidate = error as
    | { status?: unknown; statusCode?: unknown; response?: { status?: unknown }; message?: unknown }
    | undefined;
  const status = [candidate?.status, candidate?.statusCode, candidate?.response?.status].find(
    (value) => typeof value === 'number',
  );
  const message = typeof candidate?.message === 'string' ? candidate.message : '';
  const looksUnauthorized =
    status === 401 ||
    status === 403 ||
    /(401|403)|unauthorized|invalid[_ ]api[_ ]key|api key not valid|incorrect api key|authentication[_ ]error/i.test(
      message,
    );

  return looksUnauthorized ? new ApiKeyError('rejected', keyType, API_KEY_TYPE_LABELS[keyType]) : undefined;
};

export const llmService = {
  /** Provider batch adapters use the same selected provider and user's exact saved credential. */
  createDocumentBatchClient: async (
    aiModelInfo: AiModelInfo,
    userId: string,
    validateModel = false,
  ): Promise<ProviderBatchClient> => {
    const userApiKeys = await credentialStore.getDecryptedUserApiKeys(userId);
    const keyType = getRequiredApiKeyType(aiModelInfo.platform, aiModelInfo.provider as string | undefined);
    const apiKey = keyType ? userApiKeys[keyType] : undefined;
    if (!keyType) {
      throw new ApiError(
        422,
        `Document batch is not supported for ${aiModelInfo.platform}/${aiModelInfo.provider}.`,
        'The selected model provider does not support asynchronous document generation. Choose a batch-capable model.',
      );
    }
    if (!apiKey) {
      throw new ApiKeyError('missing', keyType, API_KEY_TYPE_LABELS[keyType]);
    }
    // Provider wire details stay behind this adapter and the plaintext key never leaves this call.
    const client = createDocumentBatchProvider(aiModelInfo, apiKey, fetch, undefined, requireDocumentBatchWireAttempt);
    if (validateModel) {
      try {
        await client.preflight();
      } catch (error) {
        if (error instanceof ProviderHttpError && [401, 403].includes(error.status))
          throw new ApiKeyError('rejected', keyType, API_KEY_TYPE_LABELS[keyType]);
        if (
          !(error instanceof UnsupportedBatchModelError) &&
          !(error instanceof ProviderHttpError && error.status === 404)
        )
          throw error;
        throw new ApiError(
          422,
          `The selected model ${aiModelInfo.model} is unavailable for provider batch generation.`,
          'The selected provider or model is not available for asynchronous document generation. Choose a batch-capable model.',
        );
      }
    }
    return client;
  },

  /**
   * LLM 클라이언트 인스턴스를 생성합니다.
   */
  createLlmInstance: async (aiInfo: AiModelInfo, userId: string, options?: StructuredInvocationOptions) => {
    const effectiveReasoningEffort = options?.reasoningEffort;
    // Centralized utility transform policy: opt-in only, the level is fixed by shared config and
    // never supplied by the caller. Unsupported providers omit the override and keep their default
    // instead of failing the request.
    const utilityReasoningEffort = options?.utilityReasoning ? resolveUtilityReasoningEffort(aiInfo) : undefined;
    if (options?.utilityReasoning && !utilityReasoningEffort) {
      flowLogger.info('llmService', 'utilityReasoning.unsupported', {
        ...buildModelLogContext(aiInfo, userId),
        fallback: 'provider_default',
      });
    }
    // LangChain owns provider retries (OpenAI/Anthropic SDK retries are already
    // zero in these adapters). Recap repairs/retries must reserve separately.
    const recapRetryOptions =
      hasRecapModelBudget() || options?.singleAttempt || Boolean(getProviderEvidence()) ? { maxRetries: 0 } : {};
    const userApiKeys = await credentialStore.getDecryptedUserApiKeys(userId);
    options?.timing?.mark('llm.credentials.resolved', { keyCount: Object.keys(userApiKeys).length });

    // Model-first routing. The requested model is immutable; only the route is chosen, and it is
    // chosen by which of direct/OpenRouter has a credential for that same model. This is the single
    // choke point every LLM call passes through, so resolving here is what makes the invariant hold
    // for chat, recap, repair and offline generation alike instead of per call site.
    const configuredKeyTypes = (Object.keys(userApiKeys) as ApiKeyType[]).filter((keyType) =>
      Boolean(userApiKeys[keyType]),
    );
    let routedModelInfo: AiModelInfo;
    try {
      routedModelInfo = resolveModelRouteInfo(aiInfo, configuredKeyTypes);
    } catch (error) {
      if (!(error instanceof ModelRouteUnavailableError)) throw error;
      // No route to this model has a key. Fail here, once, before any provider call - rather than
      // per route, per retry, per queued window. Reported as `ApiKeyError` because that is the
      // contract the client uses to prompt for key registration; the richer reason is logged, and
      // it names key *types* only, never key material.
      flowLogger.error('llmService', 'modelRoute.unavailable', {
        ...buildModelLogContext(aiInfo, userId),
        requestedPlatform: aiInfo.platform,
        requestedProvider: aiInfo.provider,
        requiredKeyTypes: error.requiredKeyTypes,
      });
      const keyType =
        getRequiredApiKeyType(aiInfo.platform, aiInfo.provider as string | undefined) ?? error.requiredKeyTypes[0];
      if (!keyType) throw error;
      throw new ApiKeyError('missing', keyType, API_KEY_TYPE_LABELS[keyType]);
    }
    if (
      getProviderEvidence() &&
      !(
        routedModelInfo.platform === 'openrouter' ||
        (routedModelInfo.platform === 'direct' && routedModelInfo.provider === 'openai')
      )
    ) {
      throw new ApiError(
        400,
        `[llmService] Provider evidence capture is unsupported for ${routedModelInfo.platform}/${routedModelInfo.provider}; refusing dispatch.`,
      );
    }
    if (
      options?.requiredRoute &&
      (routedModelInfo.platform !== options.requiredRoute.platform ||
        routedModelInfo.provider !== options.requiredRoute.provider ||
        routedModelInfo.model !== options.requiredRoute.model)
    ) {
      throw new ApiError(
        400,
        `[llmService] Required route unavailable or mismatched: ${options.requiredRoute.platform}/${options.requiredRoute.provider}/${options.requiredRoute.model}.`,
      );
    }
    const routeMetadata = await recordResolvedProviderRoute({
      requestedPlatform: aiInfo.platform,
      requestedProvider: aiInfo.provider,
      requestedModel: aiInfo.model,
      requestedEndpoint: resolveProviderEndpoint(aiInfo),
      effectivePlatform: routedModelInfo.platform,
      effectiveProvider: routedModelInfo.provider,
      effectiveModel: routedModelInfo.model,
      effectiveEndpoint: resolveProviderEndpoint(routedModelInfo),
    });
    if (options) resolvedRouteByInvocation.set(options, routeMetadata);
    if (routedModelInfo.platform !== aiInfo.platform || routedModelInfo.model !== aiInfo.model) {
      flowLogger.info('llmService', 'modelRoute.resolved', {
        ...buildModelLogContext(aiInfo, userId),
        requestedPlatform: aiInfo.platform,
        requestedModel: aiInfo.model,
        resolvedPlatform: routedModelInfo.platform,
        resolvedModel: routedModelInfo.model,
      });
    }
    const { platform, provider, model, temperature, maxTokens } = routedModelInfo;
    // Every chat request runs on the user's own key. There is deliberately no server-side
    // fallback: the server's OPENAI_API_KEY funds embeddings only, and letting chat borrow
    // it silently billed the operator for a user whose key was simply never registered.
    const requireUserKey = (keyValue: string | undefined): string => {
      const keyType = getRequiredApiKeyType(platform, provider as string | undefined);
      if (!keyType) {
        throw new ApiError(400, `[llmService] Unsupported platform/provider: ${platform}/${provider}`);
      }
      if (!keyValue) {
        throw new ApiKeyError('missing', keyType, API_KEY_TYPE_LABELS[keyType]);
      }
      return keyValue;
    };

    if (platform === 'openrouter') {
      const openrouterApiKey = requireUserKey(userApiKeys.openrouterApiKey);
      // `require_parameters` makes OpenRouter honour the parameters the request actually sends
      // (notably `response_format`/json_schema). Without it OpenRouter may pick an endpoint that
      // cannot satisfy the schema and the request fails outright, which is a worse outcome than
      // the manual-parse fallback this path used to always take.
      const modelKwargs: Record<string, unknown> = {
        provider: { require_parameters: true },
        ...((effectiveReasoningEffort ?? utilityReasoningEffort)
          ? {
              reasoning: {
                effort: effectiveReasoningEffort ?? utilityReasoningEffort,
                exclude: true,
              },
            }
          : {}),
      };
      return new ChatOpenAI({
        ...recapRetryOptions,
        apiKey: openrouterApiKey,
        model,
        temperature,
        maxTokens: options?.openRouterMaxTokens ?? maxTokens,
        modelKwargs,
        configuration: {
          baseURL: OPENROUTER_API_BASE_URL,
          ...(options?.captureRawProviderResponse && options.providerTransportCapture
            ? { fetch: createProviderEvidenceFetch(options.providerTransportCapture) }
            : {}),
          defaultHeaders: {
            'HTTP-Referer': process.env.VITE_APP_DOMAIN || 'http://localhost:3000',
            'X-Title': 'Rita Berenice',
          },
        },
      });
    }
    // 2. Handle the 'direct' platform with its various providers
    if (platform === 'direct') {
      switch (provider) {
        case 'openai':
          return new ChatOpenAI({
            ...recapRetryOptions,
            apiKey: requireUserKey(userApiKeys.openaiApiKey),
            model,
            temperature,
            maxTokens,
            ...(options?.captureRawProviderResponse && options.providerTransportCapture
              ? { configuration: { fetch: createProviderEvidenceFetch(options.providerTransportCapture) } }
              : {}),
            // The installed @langchain/openai ignores its deprecated `reasoningEffort` constructor
            // field, so the supported `reasoning` object is used to actually transmit the effort.
            ...((effectiveReasoningEffort ?? utilityReasoningEffort)
              ? { reasoning: { effort: effectiveReasoningEffort ?? utilityReasoningEffort } }
              : {}),
            user: userId,
          });
        case 'anthropic':
          return new ChatAnthropic({
            ...recapRetryOptions,
            apiKey: requireUserKey(userApiKeys.anthropicApiKey),
            model,
            temperature,
            maxTokens,
            ...(options?.captureRawProviderResponse && options.providerTransportCapture
              ? { clientOptions: { fetch: createProviderEvidenceFetch(options.providerTransportCapture) } }
              : {}),
          });
        case 'google':
          return new ChatGoogleGenerativeAI({
            ...recapRetryOptions,
            apiKey: requireUserKey(userApiKeys.googleApiKey),
            model,
            temperature,
            maxOutputTokens: maxTokens,
            ...(utilityReasoningEffort
              ? { thinkingConfig: { thinkingLevel: GOOGLE_THINKING_LEVEL[utilityReasoningEffort] } }
              : {}),
          });
        default:
          throw new ApiError(400, `[llmService] Unsupported direct provider: ${provider}`);
      }
    }
    throw new ApiError(400, `[llmService] Unsupported platform: ${platform}`);
  },

  /**
   * Calculates and validates the token count for a request against the model's limit.
   * This version correctly throws an error on failure to halt execution.
   */
  validateTokenCount: async (messages: ChatCompletionMessageParam[], aiInfo: AiModelInfo): Promise<void> => {
    const budget = calculateTokenBudget(messages, aiInfo);
    if (!budget) {
      flowLogger.warn('llmService', 'tokenBudget.missingModelLimits', buildModelLogContext(aiInfo));
      return;
    }

    try {
      flowLogger.info('llmService', 'tokenBudget.validated', {
        ...buildModelLogContext(aiInfo),
        inputTokens: budget.inputTokens,
        reservedOutputTokens: budget.reservedOutputTokens,
        contextWindow: budget.contextWindow,
        availableInputTokens: budget.availableInputTokens,
      });

      if (budget.inputTokens > budget.availableInputTokens) {
        throw new Error(
          `Request exceeds context window. Input: ${budget.inputTokens}, ` +
            `reserved output: ${budget.reservedOutputTokens}, context: ${budget.contextWindow}.`,
        );
      }
    } catch (error: any) {
      flowLogger.error('llmService', 'tokenBudget.failed', {
        ...buildModelLogContext(aiInfo),
        error: error.message,
      });
      // **FIX**: Re-throw the error to stop the invokeLlm process immediately.
      throw new Error(`Token validation failed: ${error.message}`);
    }
  },

  /**
   * A hybrid LLM invocation function that uses the best strategy for each model type.
   */
  invokeStructuredLlm: async <T>(
    messages: ChatCompletionMessageParam[],
    aiModelInfo: AiModelInfo,
    userId: string,
    zodSchema: ZodType<T>,
    options?: StructuredInvocationOptions,
  ): Promise<T> => {
    try {
      return await invokeStructuredLlmCore(messages, aiModelInfo, userId, zodSchema, options);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw asProviderAuthError(error, aiModelInfo) ?? error;
    }
  },

  repairStructuredLlmOutput: async <T>(
    parsingError: StructuredOutputValidationError,
    userId: string,
    zodSchema: ZodType<T>,
    repairOptions: StructuredOutputRepairOptions,
  ): Promise<T> => {
    const repairModelInfo = resolveRepairModelInfo(repairOptions);
    const correctionPrompt = buildJsonCorrectionPrompt(
      parsingError.rawOutput,
      `The JSON was malformed. Reason: ${parsingError.message}.`,
      repairOptions.requiredSchema,
    );
    const correctionMessages: ChatCompletionMessageParam[] = [
      buildChatCompletion(
        'user',
        `You are an expert at fixing malformed JSON. Please correct the following text to match the required schema. Your output must be ONLY the raw JSON object, with no markdown fences or other text.\n\n${correctionPrompt}`,
      ),
    ];

    return llmService.invokeStructuredLlm(correctionMessages, repairModelInfo, userId, zodSchema, {
      signal: repairOptions.signal,
      reasoningEffort: repairOptions.reasoningEffort,
      requiredRoute: repairOptions.requiredRoute,
    });
  },

  invokeLlm: async (
    messages: ChatCompletionMessageParam[],
    aiModelInfo: AiModelInfo,
    userId: string,
    options?: StructuredInvocationOptions,
    zodSchema?: ZodObject,
  ): Promise<string> => {
    const attemptRecorder = getProviderAttemptRecorder();
    let capture: ProviderTransportCapture | undefined;
    try {
      if (zodSchema) {
        return JSON.stringify(await invokeStructuredLlmCore(messages, aiModelInfo, userId, zodSchema, options));
      }

      const effectiveOptions = attachDocumentAttemptCapture({ ...options }, aiModelInfo, 'rag_preparation');
      capture = effectiveOptions.providerTransportCapture;
      const llmClient = await llmService.createLlmInstance(aiModelInfo, userId, effectiveOptions);
      const resolvedRoute = resolvedRouteByInvocation.get(effectiveOptions);
      const requestMessages = prepareProviderMessages(messages, {
        ...aiModelInfo,
        platform: resolvedRoute?.effectivePlatform ?? aiModelInfo.platform,
        provider: resolvedRoute?.effectiveProvider ?? aiModelInfo.provider,
      } as AiModelInfo);
      await llmService.validateTokenCount(requestMessages, aiModelInfo);
      const langChainMessages = convertToLangChainMessages(requestMessages);
      await effectiveOptions.beforeProviderDispatch?.();
      const invoke = () => llmClient.invoke(langChainMessages, { signal: options?.signal });
      const responseMessage = effectiveOptions.providerTransportCapture
        ? await withProviderTransportCapture(effectiveOptions.providerTransportCapture, invoke)
        : await invoke();
      const attemptId = requireCapturedAttempt(capture);
      if (attemptRecorder && attemptId)
        await recordProviderAttemptMetadata(attemptId, {
          requestId: (responseMessage as any).response_metadata?.id ?? (responseMessage as any).id,
          usage: (responseMessage as any).usage_metadata ?? (responseMessage as any).response_metadata?.tokenUsage,
        });
      return convertMessageContentToString(responseMessage.content);
    } catch (error: any) {
      if (attemptRecorder && capture?.attemptId) await recordProviderAttemptFailure(capture.attemptId, error);
      if (error instanceof StructuredOutputValidationError) {
        throw error;
      }
      // An ApiError already carries a message meant for the user; re-wrapping it here
      // would bury it under the generic "invocation failed" text.
      if (error instanceof ApiError) {
        throw error;
      }
      const authError = asProviderAuthError(error, aiModelInfo);
      flowLogger.error('llmService', 'invoke.failed', {
        ...buildModelLogContext(aiModelInfo, userId),
        error: error.message,
        apiKeyRejected: authError !== undefined,
      });
      if (authError) {
        throw authError;
      }
      throw new Error(`[llmService] LLM invocation failed: ${error.message}`);
    }
  },

  /**
   * Streams raw model text while preserving the same final structured-output contract as invokeLlm.
   */
  streamStructuredLlm: async <T>(
    messages: ChatCompletionMessageParam[],
    aiModelInfo: AiModelInfo,
    userId: string,
    onRawDelta: (delta: string) => void,
    zodSchema: ZodType<T>,
    options?: StructuredInvocationOptions,
  ): Promise<T> => {
    try {
      return await streamStructuredLlmCore(messages, aiModelInfo, userId, onRawDelta, zodSchema, options);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw asProviderAuthError(error, aiModelInfo) ?? error;
    }
  },

  streamLlm: async (
    messages: ChatCompletionMessageParam[],
    aiModelInfo: AiModelInfo,
    userId: string,
    onRawDelta: (delta: string) => void,
    options?: StructuredInvocationOptions,
    zodSchema?: ZodObject,
  ): Promise<string> => {
    try {
      if (zodSchema) {
        return JSON.stringify(
          await streamStructuredLlmCore(messages, aiModelInfo, userId, onRawDelta, zodSchema, options),
        );
      }

      const effectiveOptions: StructuredInvocationOptions = { ...options };
      const llmClient = await llmService.createLlmInstance(aiModelInfo, userId, effectiveOptions);
      const resolvedRoute = resolvedRouteByInvocation.get(effectiveOptions);
      const requestMessages = prepareProviderMessages(messages, {
        ...aiModelInfo,
        platform: resolvedRoute?.effectivePlatform ?? aiModelInfo.platform,
        provider: resolvedRoute?.effectiveProvider ?? aiModelInfo.provider,
      } as AiModelInfo);
      await llmService.validateTokenCount(requestMessages, aiModelInfo);
      const langChainMessages = convertToLangChainMessages(requestMessages);
      const responseStream = await llmClient.stream(langChainMessages, { signal: options?.signal });

      let rawOutput = '';
      for await (const chunk of responseStream) {
        const delta = convertMessageContentToString(chunk.content);
        if (!delta) continue;
        rawOutput += delta;
        onRawDelta(delta);
      }

      return rawOutput;
    } catch (error: unknown) {
      if (error instanceof StructuredOutputValidationError) {
        throw error;
      }
      if (error instanceof ApiError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : 'Unknown streaming error';
      const authError = asProviderAuthError(error, aiModelInfo);
      flowLogger.error('llmService', 'stream.failed', {
        ...buildModelLogContext(aiModelInfo, userId),
        error: message,
        apiKeyRejected: authError !== undefined,
      });
      if (authError) {
        throw authError;
      }
      throw new Error(`[llmService] LLM streaming failed: ${message}`, { cause: error });
    }
  },

  /**
   * Picks the utility model for work with no chat turn behind it, from the providers this user
   * has registered a key for.
   *
   * Reads key *metadata* only - `getUserApiKeyMetadata` never decrypts anything - so choosing a
   * model does not put a secret in scope. This exists because pinning these paths to
   * `DEFAULT_EXTRACTION_MODEL` reproduced the finalization incident somewhere else: an account
   * with only a Google key could chat but could not create a character.
   */
  resolveUserUtilityModelInfo: async (userId: string): Promise<AiModelInfo> => {
    const { configuredKeyTypes } = await credentialStore.getUserApiKeyMetadata(userId);
    const utilityModelInfo = resolveUtilityModelInfoForKeyTypes(configuredKeyTypes);
    flowLogger.info('llmService', 'utilityModel.resolvedFromKeys', {
      userId,
      configuredKeyCount: configuredKeyTypes.length,
      platform: utilityModelInfo.platform,
      provider: utilityModelInfo.provider,
      model: utilityModelInfo.model,
    });
    return utilityModelInfo;
  },

  /**
   * Translates a proper noun using the default free chat model.
   */
  translateProperNoun: async (
    koreanTerm: string,
    userId: string,
    utilityModelInfo?: AiModelInfo,
    options?: StructuredInvocationOptions,
  ): Promise<string> => {
    const aiModelInfo = utilityModelInfo ?? DEFAULT_EXTRACTION_MODEL;
    const prompt = buildTermTranslationPrompt(koreanTerm);

    // MODIFIED: 'invokeLlm'에 맞게 messages 배열을 생성하여 전달합니다.
    const messages: ChatCompletionMessageParam[] = [{ role: 'user', content: prompt }];
    const translation = await llmService.invokeLlm(messages, aiModelInfo, userId, options);

    flowLogger.info('llmService', 'translateProperNoun.complete', {
      userId,
      termLength: koreanTerm.length,
      translationLength: translation.length,
    });

    // 번역 결과는 JSON이 아니므로, 일반 텍스트로 처리합니다.
    return translation.replace(/["'.]/g, '').trim();
  },

  /**
   * Extracts proper nouns from text using the default Google AI model.
   */
  extractProperNouns: async (
    textToAnalyze: string,
    userId: string,
    utilityModelInfo?: AiModelInfo,
    existingTermMap?: Map<string, string>,
    options?: StructuredInvocationOptions,
  ): Promise<string[]> => {
    const aiModelInfo = utilityModelInfo ?? DEFAULT_EXTRACTION_MODEL;
    const prompt = buildNerPrompt(textToAnalyze, existingTermMap);
    const nerSchema = createNerSchema();

    // MODIFIED: 'invokeLlm'에 맞게 messages 배열을 생성하여 전달합니다.
    const messages: ChatCompletionMessageParam[] = [{ role: 'user', content: prompt }];
    const nerResponse = await llmService.invokeStructuredLlm(messages, aiModelInfo, userId, nerSchema, options);

    const seen = new Set([...(existingTermMap?.keys() ?? [])].map(normalizeKoreanTermKey));
    const properNouns = nerResponse.properNouns.filter((term) => {
      if (!isAutomaticSessionTermCandidate(term, textToAnalyze, seen)) return false;
      seen.add(normalizeKoreanTermKey(term));
      return true;
    });
    flowLogger.info('llmService', 'extractProperNouns.complete', {
      userId,
      textLength: textToAnalyze.length,
      properNounCount: properNouns.length,
    });
    return properNouns;
  },

  extractCharacterTerms: async (
    textToAnalyze: string,
    userId: string,
    utilityModelInfo?: AiModelInfo,
  ): Promise<Array<{ koreanTerm: string; englishTerm: string }>> => {
    const prompt = buildTermExtractionPrompt(textToAnalyze);
    const response = await llmService.invokeStructuredLlm(
      [{ role: 'user', content: prompt }],
      utilityModelInfo ?? DEFAULT_EXTRACTION_MODEL,
      userId,
      createTermExtractionSchema(),
    );
    const uniqueTerms = new Map<string, string>();
    response.terms.forEach(({ koreanTerm, englishTerm }) => {
      const korean = koreanTerm.trim();
      const english = englishTerm.trim();
      if (korean && english && !uniqueTerms.has(korean)) uniqueTerms.set(korean, english);
    });
    flowLogger.info('llmService', 'extractCharacterTerms.complete', {
      userId,
      textLength: textToAnalyze.length,
      termCount: uniqueTerms.size,
    });
    return [...uniqueTerms].map(([koreanTerm, englishTerm]) => ({ koreanTerm, englishTerm }));
  },
};
