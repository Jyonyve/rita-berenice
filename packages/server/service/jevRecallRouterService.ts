import type { JevHttpFetch } from './jevRerankService.js';
import { buildTypesafeSystemOneRequest, resolveTypesafeApiKey } from './typesafeSystemOneClient.js';
import {
  buildJevRecallRouterState,
  JEV_RECALL_ROUTER_MODEL_PIN,
  JEV_RECALL_ROUTER_QUESTION,
  JEV_RECALL_ROUTER_QUESTION_ID,
  type JevRecallRouteMode,
  type JevRecallRouterStateInput,
} from './jevRecallRouterQuestions.js';

export type JevRecallFallbackReason =
  | 'no_key'
  | 'empty_state'
  | 'invalid_state'
  | 'timeout'
  | 'network_error'
  | 'api_error'
  | 'malformed_response';

export type JevRecallRouteReason = 'probability_below_ceiling' | 'probability_at_or_above_ceiling' | 'fallback_hybrid';

export interface JevRecallRouterDecision {
  mode: JevRecallRouteMode;
  reason: JevRecallRouteReason;
  /** The calibrated probability ceiling applied to this decision. */
  ceiling: number;
  /** Raw Noul value; null when the request fell back. */
  probability: number | null;
  source: 'jev' | 'fallback';
  fallbackReason?: JevRecallFallbackReason;
  model: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}

export interface JevRecallRouterServiceConfig {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
}

export const JEV_RECALL_ROUTER_DEFAULT_TIMEOUT_MS = 3_000;
export { resolveTypesafeApiKey } from './typesafeSystemOneClient.js';

const isValidProbability = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/**
 * The entire decision policy: there is NO lexical, marker, term, name, number, or exact-term
 * override. A valid Jev probability at or below the calibrated ceiling routes fast; every other
 * probability routes hybrid. Fallbacks are operational only (handled by the service).
 */
export const decideJevRecallRoute = (
  probability: number,
  ceiling: number,
): { mode: JevRecallRouteMode; reason: JevRecallRouteReason } =>
  probability <= ceiling
    ? { mode: 'fast', reason: 'probability_below_ceiling' }
    : { mode: 'hybrid', reason: 'probability_at_or_above_ceiling' };

interface ParsedJevRecallResponse {
  model: string;
  probability: number;
  inputTokens: number;
  outputTokens: number;
}

const parseJevRecallResponse = (raw: unknown): ParsedJevRecallResponse | null => {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.model !== 'string' || !record.answers || typeof record.answers !== 'object') return null;
  const answer = (record.answers as Record<string, unknown>)[JEV_RECALL_ROUTER_QUESTION_ID];
  if (!answer || typeof answer !== 'object') return null;
  const probability = (answer as Record<string, unknown>).noul;
  if (!isValidProbability(probability)) return null;
  const usage = (record.usage ?? {}) as Record<string, unknown>;
  return {
    model: record.model,
    probability,
    inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
    outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
  };
};

export const createJevRecallRouterService = (config: JevRecallRouterServiceConfig, fetch: JevHttpFetch) => {
  const model = config.model ?? JEV_RECALL_ROUTER_MODEL_PIN;
  const timeoutMs = config.timeoutMs ?? JEV_RECALL_ROUTER_DEFAULT_TIMEOUT_MS;

  /** One System One request with the single Noul. Any failure falls back to hybrid. */
  const routeRecall = async (
    input: JevRecallRouterStateInput,
    ceiling: number,
    signal?: AbortSignal,
  ): Promise<JevRecallRouterDecision> => {
    const fallback = (reason: JevRecallFallbackReason, latencyMs = 0): JevRecallRouterDecision => ({
      mode: 'hybrid',
      reason: 'fallback_hybrid',
      ceiling,
      probability: null,
      source: 'fallback',
      fallbackReason: reason,
      model,
      latencyMs,
      inputTokens: 0,
      outputTokens: 0,
    });

    if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Recall was aborted.'), { name: 'AbortError' });
    if (!config.apiKey) return fallback('no_key');
    const state = buildJevRecallRouterState(input);
    if (!state.currentTurn) return fallback('empty_state');
    if (!state.recentTurns.length && !state.participantNames.length && !state.termEntries.length) {
      return fallback('invalid_state');
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const request = buildTypesafeSystemOneRequest(
        config.apiKey,
        { state, questions: JEV_RECALL_ROUTER_QUESTION, model },
        requestSignal,
      );
      const response = await fetch(request.url, request.init);
      if (!response.ok) {
        const latencyMs = Date.now() - startedAt;
        clearTimeout(timeoutId);
        timeoutId = undefined;
        return fallback('api_error', latencyMs);
      }
      const parsed = parseJevRecallResponse(await response.json());
      if (signal?.aborted)
        throw signal.reason ?? Object.assign(new Error('Recall was aborted.'), { name: 'AbortError' });
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      timeoutId = undefined;
      const latencyMs = Date.now() - startedAt;
      if (!parsed) return fallback('malformed_response', latencyMs);
      const decision = decideJevRecallRoute(parsed.probability, ceiling);
      return {
        mode: decision.mode,
        reason: decision.reason,
        ceiling,
        probability: parsed.probability,
        source: 'jev',
        model: parsed.model,
        latencyMs,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
      };
    } catch (error) {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (signal?.aborted) throw error;
      controller.abort();
      const reason: JevRecallFallbackReason =
        error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'network_error';
      return fallback(reason, Date.now() - startedAt);
    }
  };

  return { routeRecall, config: { model } };
};

export type JevRecallRouterService = ReturnType<typeof createJevRecallRouterService>;
