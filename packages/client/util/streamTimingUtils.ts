/**
 * Browser-side TTFT timing for chat streams, joined with server phase timing on the
 * shared correlation ID (see RITA_CORRELATION_HEADER).
 *
 * Records timestamps and durations only - never message text, deltas, or credentials.
 * All methods are idempotent (first call wins) and CSR-safe.
 *
 * What each summary field means (and does not mean):
 * - timeToFirstChunkMs: send -> first non-empty network bytes on the stream. Marked by
 *   the stream reader itself, not by NDJSON parsing, so an incomplete first chunk that
 *   yields no parsed event still counts.
 * - firstChunkToStateUpdateMs: first bytes -> first React state update fed by stream data.
 * - stateUpdateToPaintMs: best-effort "after paint" probe, measured after two nested
 *   requestAnimationFrame callbacks following the state update. A single rAF callback runs
 *   before its frame's paint, so one rAF cannot prove paint happened; two nested rAFs land
 *   after the next frame's paint under normal scheduling. This remains an approximation:
 *   background-tab throttling, long main-thread tasks, or a deferred React commit can shift
 *   it, and it never proves which pixels painted. Environments without rAF (tests)
 *   report the summary without this field.
 */
export interface ClientStreamTimingSummary {
  correlationId: string;
  /** Browser send -> first non-empty stream bytes. */
  timeToFirstChunkMs: number | undefined;
  /** First stream bytes -> first React state update from stream data. */
  firstChunkToStateUpdateMs: number | undefined;
  /** First state update -> after the next frame's paint (best-effort, see above). */
  stateUpdateToPaintMs: number | undefined;
}

export interface ClientStreamTiming {
  readonly correlationId: string;
  /**
   * Call when the first non-empty byte chunk arrives on the stream, before line parsing.
   * The sent correlation ID stays authoritative for the whole object: a differing
   * server-echoed value is reported by the stream consumer but never rewrites this ID,
   * so one browser trace cannot split across two IDs mid-flight.
   */
  markFirstChunk: () => void;
  /** Call when stream data first reaches React state (e.g. setStreamingText). */
  markFirstStateUpdate: () => void;
  summary: () => ClientStreamTimingSummary;
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const round = (value: number): number => Math.round(value * 100) / 100;

export const newCorrelationId = (): string => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    // Fall through to the non-crypto fallback below.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
};

const debugSummary = (summary: ClientStreamTimingSummary): void => {
  if (typeof console === 'undefined' || typeof console.debug !== 'function') return;
  console.debug(
    `[streamTiming] correlationId=${summary.correlationId} ` +
      `timeToFirstChunkMs=${summary.timeToFirstChunkMs ?? 'n/a'} ` +
      `firstChunkToStateUpdateMs=${summary.firstChunkToStateUpdateMs ?? 'n/a'} ` +
      `stateUpdateToPaintMs=${summary.stateUpdateToPaintMs ?? 'n/a'}`,
  );
};

type AnimationFrame = (callback: () => void) => number;
const getAnimationFrame = (): AnimationFrame | undefined =>
  typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame : undefined;

export const createClientStreamTiming = (correlationId: string = newCorrelationId()): ClientStreamTiming => {
  const start = now();
  let firstChunkAt: number | undefined;
  let firstStateUpdateAt: number | undefined;
  let paintAt: number | undefined;
  let paintReported = false;

  const summarize = (): ClientStreamTimingSummary => ({
    correlationId,
    timeToFirstChunkMs: firstChunkAt === undefined ? undefined : round(firstChunkAt - start),
    firstChunkToStateUpdateMs:
      firstChunkAt === undefined || firstStateUpdateAt === undefined
        ? undefined
        : round(firstStateUpdateAt - firstChunkAt),
    stateUpdateToPaintMs:
      firstStateUpdateAt === undefined || paintAt === undefined ? undefined : round(paintAt - firstStateUpdateAt),
  });

  return {
    correlationId,
    markFirstChunk: () => {
      if (firstChunkAt !== undefined) return;
      firstChunkAt = now();
    },
    markFirstStateUpdate: () => {
      if (firstStateUpdateAt !== undefined) return;
      firstStateUpdateAt = now();
      const reportPaint = (): void => {
        if (paintReported) return;
        paintReported = true;
        paintAt = now();
        debugSummary(summarize());
      };
      const frame = getAnimationFrame();
      if (frame) {
        // Nested: the outer callback runs before its frame's paint, the inner one after.
        frame(() => frame(reportPaint));
      } else {
        debugSummary(summarize());
      }
    },
    summary: summarize,
  };
};
