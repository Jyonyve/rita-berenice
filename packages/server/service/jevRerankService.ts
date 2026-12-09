import {
  formatCandidateState,
  hasPopulatedEnglishFields,
  JEV_MODEL_PIN,
  type CandidateEnglishFields,
  type JevResult,
} from './jevRerankQuestions.js';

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

const isValidNoul = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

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

  /** Batched scoring: one System One request carrying all candidates and 3N questions for production RAG. */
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
    let controller: AbortController | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      controller = new AbortController();
      timeoutId = setTimeout(() => controller!.abort(), timeoutMs);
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
      if (!response.ok) {
        clearTimeout(timeoutId!);
        timeoutId = undefined;
        const latency = Date.now() - startTime;
        stats.totalLatencyMs = latency;
        stats.perRequestLatencyMs = [latency];
        stats.apiFailureCount = 1;
        return { results: candidates.map((c) => fallback(c, `api_error_${response.status}`)), stats };
      }
      const raw = (await response.json()) as Record<string, unknown>;
      clearTimeout(timeoutId!);
      timeoutId = undefined;
      const latency = Date.now() - startTime;
      stats.totalLatencyMs = latency;
      stats.perRequestLatencyMs = [latency];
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
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      controller?.abort();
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

  return { scoreCandidatesBatched, config: { model } };
};

export type JevRerankService = ReturnType<typeof createJevRerankService>;
