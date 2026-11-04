import {
  formatCandidateState,
  hasPopulatedEnglishFields,
  JEV_MODEL_PIN,
  JEV_RERANK_QUESTIONS,
  type CandidateEnglishFields,
  type JevResult,
} from './jevRerankQuestions.js';

export const MAX_CONCURRENCY = 20;
export const MIN_CONCURRENCY = 1;

export interface JevServiceConfig {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
}

export interface JevHttpFetch {
  (
    url: string,
    init: {
      method: string;
      headers: Record<string, string>;
      body: string;
      signal?: AbortSignal;
    },
  ): Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
  }>;
}

export interface JevRequestResult {
  sourceId: string;
  same_specific_event: number;
  contains_answer_evidence: number;
  misleading_near_match: number;
  fallback: boolean;
  fallbackReason?: string;
}

export interface JevServiceStats {
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
  successCount: number;
  totalLatencyMs: number;
  perRequestLatencyMs: number[];
  returnedModel: string;
  missingEnglishMetadataCount: number;
  apiFailureCount: number;
}

export interface JevBatchQuestionAnswer {
  type: 'noul';
  noul: number;
}

export interface JevRerankCandidate extends CandidateEnglishFields {
  sourceId: string;
}

interface TypeSafeNoulAnswer {
  type: 'noul';
  noul: number;
}

interface TypeSafeAnswerMap {
  same_specific_event: TypeSafeNoulAnswer;
  contains_answer_evidence: TypeSafeNoulAnswer;
  misleading_near_match: TypeSafeNoulAnswer;
}

interface TypeSafeResponse {
  model: string;
  answers: TypeSafeAnswerMap;
  usage: { input_tokens: number; output_tokens: number };
}

const validateConcurrency = (concurrency: number): void => {
  if (
    !Number.isFinite(concurrency) ||
    concurrency < MIN_CONCURRENCY ||
    concurrency > MAX_CONCURRENCY ||
    !Number.isInteger(concurrency)
  ) {
    throw new Error(
      `concurrency must be a finite positive integer in [${MIN_CONCURRENCY}, ${MAX_CONCURRENCY}]; got: ${concurrency}`,
    );
  }
};

const isValidNoul = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

const parseAndValidateResponse = (raw: unknown): TypeSafeResponse | null => {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.model !== 'string') return null;
  if (!r.answers || typeof r.answers !== 'object') return null;
  const answers = r.answers as Record<string, unknown>;
  const noulKeys = ['same_specific_event', 'contains_answer_evidence', 'misleading_near_match'] as const;
  for (const k of noulKeys) {
    const a = answers[k];
    if (!a || typeof a !== 'object') return null;
    const noul = (a as Record<string, unknown>).noul;
    if (!isValidNoul(noul)) return null;
  }
  if (!r.usage || typeof r.usage !== 'object') return null;
  const usage = r.usage as Record<string, unknown>;
  if (typeof usage.input_tokens !== 'number' || !Number.isFinite(usage.input_tokens)) return null;
  if (typeof usage.output_tokens !== 'number' || !Number.isFinite(usage.output_tokens)) return null;
  return r as unknown as TypeSafeResponse;
};

const batchQuestionIds = (index: number) => ({
  same: `candidate_${index}_same_specific_event`,
  evidence: `candidate_${index}_contains_answer_evidence`,
  near: `candidate_${index}_misleading_near_match`,
});

const buildBatchQuestions = (count: number) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => {
      const ids = batchQuestionIds(index);
      const candidatePath = `candidates[${index}]`;
      return [
        [
          ids.same,
          {
            type: 'noul',
            instructions: `Does ${candidatePath} describe the same specific past event or scene requested by query?`,
            criteria: {
              true: 'It describes the requested event with distinguishing actions, setting, sequence, cause, or consequence.',
              false: 'It is unrelated or only a near-match sharing people, theme, location, emotion, or vocabulary.',
            },
          },
        ],
        [
          ids.evidence,
          {
            type: 'noul',
            instructions: `Does ${candidatePath} contain concrete evidence needed to answer query accurately?`,
            criteria: {
              true: 'It supplies specific actions, dialogue meaning, circumstances, or outcomes.',
              false: 'It contains only generic background, mood, relationship state, or insufficient detail.',
            },
          },
        ],
        [
          ids.near,
          {
            type: 'noul',
            instructions: `Would treating ${candidatePath} as the memory for query likely mislead the answer?`,
            criteria: {
              true: 'It is a plausible semantic near-match but concerns a different event, stage, participant, cause, or outcome.',
              false: 'It is the requested event or clearly unrelated and unlikely to be confused with it.',
            },
          },
        ],
      ];
    }).flat(),
  );

const parseBatchAnswers = (raw: unknown, count: number): Map<number, JevResult> | null => {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.model !== 'string' || !r.answers || typeof r.answers !== 'object') return null;
  const answers = r.answers as Record<string, unknown>;
  const parsed = new Map<number, JevResult>();
  for (let i = 0; i < count; i++) {
    const ids = batchQuestionIds(i);
    const values = [answers[ids.same], answers[ids.evidence], answers[ids.near]];
    if (!values.every((v) => v && typeof v === 'object' && isValidNoul((v as Record<string, unknown>).noul)))
      return null;
    parsed.set(i, {
      sourceId: String(i),
      same_specific_event: (values[0] as JevBatchQuestionAnswer).noul,
      contains_answer_evidence: (values[1] as JevBatchQuestionAnswer).noul,
      misleading_near_match: (values[2] as JevBatchQuestionAnswer).noul,
    });
  }
  return parsed;
};

export const createJevRerankService = (config: JevServiceConfig, fetch: JevHttpFetch) => {
  const apiKey = config.apiKey;
  const model = config.model ?? JEV_MODEL_PIN;
  const timeoutMs = config.timeoutMs ?? 30_000;

  const scoreCandidates = async (
    englishQuery: string,
    candidates: JevRerankCandidate[],
    concurrency: number,
  ): Promise<{ results: JevRequestResult[]; stats: JevServiceStats }> => {
    validateConcurrency(concurrency);

    const stats: JevServiceStats = {
      inputTokens: 0,
      outputTokens: 0,
      requestCount: 0,
      successCount: 0,
      totalLatencyMs: 0,
      perRequestLatencyMs: [],
      returnedModel: model,
      missingEnglishMetadataCount: 0,
      apiFailureCount: 0,
    };

    const results: JevRequestResult[] = [];
    const chunks: JevRerankCandidate[][] = [];

    for (let i = 0; i < candidates.length; i += concurrency) {
      chunks.push(candidates.slice(i, i + concurrency));
    }

    for (const chunk of chunks) {
      const chunkResults = await Promise.all(
        chunk.map(async (candidate) => {
          const startTime = Date.now();

          if (!hasPopulatedEnglishFields(candidate)) {
            stats.missingEnglishMetadataCount++;
            return {
              sourceId: candidate.sourceId,
              same_specific_event: 0,
              contains_answer_evidence: 0,
              misleading_near_match: 0,
              fallback: true,
              fallbackReason: 'missing_english_metadata',
            } satisfies JevRequestResult;
          }

          const state = {
            query: englishQuery,
            candidate: formatCandidateState(candidate),
          };

          let latencyMs = 0;
          let controller: AbortController | undefined;
          let timeoutId: ReturnType<typeof setTimeout> | undefined;

          try {
            controller = new AbortController();
            timeoutId = setTimeout(() => controller!.abort(), timeoutMs);
            stats.requestCount++;

            const response = await fetch('https://api.typesafe.ai/v1/systemone', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ state, questions: JEV_RERANK_QUESTIONS, model }),
              signal: controller.signal,
            });

            clearTimeout(timeoutId!);
            timeoutId = undefined;
            latencyMs = Date.now() - startTime;

            if (!response.ok) {
              stats.apiFailureCount++;
              stats.totalLatencyMs += latencyMs;
              stats.perRequestLatencyMs.push(latencyMs);
              return {
                sourceId: candidate.sourceId,
                same_specific_event: 0,
                contains_answer_evidence: 0,
                misleading_near_match: 0,
                fallback: true,
                fallbackReason: `api_error_${response.status}`,
              };
            }

            const raw = await response.json();
            const data = parseAndValidateResponse(raw);
            if (!data) {
              stats.apiFailureCount++;
              stats.totalLatencyMs += latencyMs;
              stats.perRequestLatencyMs.push(latencyMs);
              return {
                sourceId: candidate.sourceId,
                same_specific_event: 0,
                contains_answer_evidence: 0,
                misleading_near_match: 0,
                fallback: true,
                fallbackReason: 'malformed_response',
              };
            }

            stats.successCount++;
            stats.inputTokens += data.usage.input_tokens ?? 0;
            stats.outputTokens += data.usage.output_tokens ?? 0;
            stats.totalLatencyMs += latencyMs;
            stats.perRequestLatencyMs.push(latencyMs);
            if (data.model) stats.returnedModel = data.model;

            return {
              sourceId: candidate.sourceId,
              same_specific_event: data.answers.same_specific_event.noul,
              contains_answer_evidence: data.answers.contains_answer_evidence.noul,
              misleading_near_match: data.answers.misleading_near_match.noul,
              fallback: false,
            } satisfies JevRequestResult;
          } catch (error) {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
            if (controller !== undefined) {
              controller.abort();
            }
            latencyMs = Date.now() - startTime;
            stats.apiFailureCount++;
            stats.totalLatencyMs += latencyMs;
            stats.perRequestLatencyMs.push(latencyMs);
            return {
              sourceId: candidate.sourceId,
              same_specific_event: 0,
              contains_answer_evidence: 0,
              misleading_near_match: 0,
              fallback: true,
              fallbackReason: error instanceof Error ? `network_error_${error.name}` : 'unknown_error',
            };
          }
        }),
      );
      results.push(...chunkResults);
    }

    return { results, stats };
  };

  /** Batched scoring: one System One request carrying all candidates and 3N questions. Used by production RAG (via jevRerankIntegration) and offline evals. */
  const scoreCandidatesBatched = async (
    englishQuery: string,
    candidates: JevRerankCandidate[],
  ): Promise<{ results: JevRequestResult[]; stats: JevServiceStats }> => {
    const startTime = Date.now();
    const eligible = candidates.filter(hasPopulatedEnglishFields);
    const stats: JevServiceStats = {
      inputTokens: 0,
      outputTokens: 0,
      requestCount: eligible.length ? 1 : 0,
      successCount: 0,
      totalLatencyMs: 0,
      perRequestLatencyMs: [],
      returnedModel: model,
      missingEnglishMetadataCount: candidates.length - eligible.length,
      apiFailureCount: 0,
    };
    const fallback = (candidate: JevRerankCandidate, reason: string): JevRequestResult => ({
      sourceId: candidate.sourceId,
      same_specific_event: 0,
      contains_answer_evidence: 0,
      misleading_near_match: 0,
      fallback: true,
      fallbackReason: reason,
    });
    if (!eligible.length) return { results: candidates.map((c) => fallback(c, 'missing_english_metadata')), stats };
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      const response = await fetch('https://api.typesafe.ai/v1/systemone', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          state: { query: englishQuery, candidates: eligible.map(formatCandidateState) },
          questions: buildBatchQuestions(eligible.length),
          model,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      const latency = Date.now() - startTime;
      stats.totalLatencyMs = latency;
      stats.perRequestLatencyMs = [latency];
      if (!response.ok) {
        stats.apiFailureCount = 1;
        return { results: candidates.map((c) => fallback(c, `api_error_${response.status}`)), stats };
      }
      const raw = (await response.json()) as Record<string, unknown>;
      const parsed = parseBatchAnswers(raw, eligible.length);
      const usage = raw.usage as Record<string, unknown> | undefined;
      stats.inputTokens = typeof usage?.input_tokens === 'number' ? usage.input_tokens : 0;
      stats.outputTokens = typeof usage?.output_tokens === 'number' ? usage.output_tokens : 0;
      if (!parsed) {
        stats.apiFailureCount = 1;
        return { results: candidates.map((c) => fallback(c, 'malformed_response')), stats };
      }
      stats.successCount = 1;
      if (typeof raw.model === 'string') stats.returnedModel = raw.model;
      const bySource = new Map(eligible.map((c, i) => [c.sourceId, parsed.get(i)!]));
      return {
        results: candidates.map((c) => {
          const r = bySource.get(c.sourceId);
          return r ? { ...r, sourceId: c.sourceId, fallback: false } : fallback(c, 'missing_english_metadata');
        }),
        stats,
      };
    } catch (error) {
      const latency = Date.now() - startTime;
      stats.totalLatencyMs = latency;
      stats.perRequestLatencyMs = [latency];
      stats.apiFailureCount = 1;
      return {
        results: candidates.map((c) =>
          fallback(c, error instanceof Error ? `network_error_${error.name}` : 'unknown_error'),
        ),
        stats,
      };
    }
  };

  return { scoreCandidates, scoreCandidatesBatched, config: { model } };
};

export type JevRerankService = ReturnType<typeof createJevRerankService>;
