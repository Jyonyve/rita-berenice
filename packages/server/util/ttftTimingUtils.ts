import { randomUUID } from 'node:crypto';
import { flowLogger } from './jsonlLogger.js';

/**
 * Correlation-based TTFT (time-to-first-token) phase timing for the chat stream path.
 *
 * The timer records phase names, elapsed durations, the correlation/request ID, and
 * non-sensitive counts only. It never records raw conversation text, prompts, model
 * responses, API keys, or secrets - callers must pass counts (lengths, result sizes)
 * rather than content. Summaries are emitted through the structured flowLogger.
 */
export type TtftPhaseName =
  | 'request.received'
  | 'auth.prelookup.complete'
  | 'tempTurn.ready'
  | 'recallRouter.start'
  | 'recallRouter.complete'
  | 'queryTransform.start'
  | 'queryTransform.complete'
  | 'vectorSearch.start'
  | 'vectorSearch.complete'
  | 'keywordFallback.complete'
  | 'candidateSelection.complete'
  | 'continuationFetch.start'
  | 'continuationFetch.complete'
  | 'jevRerank.start'
  | 'jevRerank.complete'
  | 'continuationExpansion.complete'
  | 'memoryRecall.complete'
  | 'persona.promptBuilt'
  // Pre-provider substages, in order: they pinpoint where time goes between prompt assembly and
  // the first provider token. Values are cumulative from the timer origin; `deltaMs` is the
  // interval since the previous mark (see TtftPhaseEvent).
  | 'persona.invoke.start'
  | 'llm.request.start'
  | 'llm.messages.prepared'
  | 'llm.tokenBudget.validated'
  | 'llm.credentials.resolved'
  | 'llm.client.ready'
  | 'llm.providerRequest.issued'
  | 'llm.providerResponse.ready'
  | 'llm.firstRawChunk'
  | 'llm.stream.complete'
  | 'persona.providerFirstChunk'
  | 'persona.firstPublicDelta'
  | 'persona.complete'
  | 'stream.firstServerWrite'
  | 'stream.firstDeltaWrite'
  | 'stream.complete';

export interface TtftPhaseEvent {
  phase: TtftPhaseName;
  /** Milliseconds since the timer started (monotonic). */
  elapsedMs: number;
  /** Milliseconds since the previous mark (monotonic). */
  deltaMs: number;
  /** Non-sensitive counts only - never raw text, prompts, responses, or secrets. */
  counts?: Record<string, number | boolean>;
}

export interface TtftSummary {
  correlationId: string;
  totalElapsedMs: number;
  phaseCount: number;
  phases: TtftPhaseEvent[];
}

export interface TtftTimer {
  readonly correlationId: string;
  /** Record a phase transition. Later marks of the same phase are kept in order. */
  mark: (phase: TtftPhaseName, counts?: Record<string, number | boolean>) => void;
  elapsed: () => number;
  summary: () => TtftSummary;
  /** Emit the summary through the structured flow logger (counts only). */
  logSummary: (module: string, operation: string, extra?: Record<string, unknown>) => void;
}

const now = (): number => performance.now();
const round = (value: number): number => Math.round(value * 100) / 100;

export const createTtftTimer = (correlationId?: string): TtftTimer => {
  const resolvedId = correlationId && correlationId.length > 0 ? correlationId : randomUUID();
  const startedAt = now();
  let lastAt = startedAt;
  const phases: TtftPhaseEvent[] = [];

  return {
    correlationId: resolvedId,
    mark: (phase, counts) => {
      const at = now();
      phases.push({
        phase,
        elapsedMs: round(at - startedAt),
        deltaMs: round(at - lastAt),
        ...(counts ? { counts } : {}),
      });
      lastAt = at;
    },
    elapsed: () => round(now() - startedAt),
    summary: () => ({
      correlationId: resolvedId,
      totalElapsedMs: round(now() - startedAt),
      phaseCount: phases.length,
      phases: [...phases],
    }),
    logSummary: (module, operation, extra) => {
      flowLogger.info(module, 'ttft.summary', {
        operation,
        correlationId: resolvedId,
        totalElapsedMs: round(now() - startedAt),
        phaseCount: phases.length,
        phases,
        ...(extra ?? {}),
      });
    },
  };
};

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Builds the timing-only harness payload from a timer summary.
 *
 * Pure and side-effect-free so the sanitization contract is unit-testable: phase events
 * carry names, durations, and counts (`Record<string, number | boolean>`) only, so the
 * result is JSON-serializable without prompts, responses, keys, or secrets by construction.
 */
export const buildTimingOnlyPhaseExtras = (
  summary: TtftSummary,
): {
  phaseOrigin: 'recall-start';
  phases: TtftPhaseEvent[];
} => ({
  phaseOrigin: 'recall-start',
  phases: summary.phases.map((phase) => ({ ...phase })),
});

/**
 * Prefer the client-supplied correlation ID so server and browser stages join on one
 * key; otherwise mint one. Rejects anything that is not a short token, so header
 * content can never become log content beyond the ID itself.
 */
export const resolveCorrelationId = (incoming: unknown): string => {
  if (typeof incoming === 'string' && CORRELATION_ID_PATTERN.test(incoming)) return incoming;
  return randomUUID();
};
