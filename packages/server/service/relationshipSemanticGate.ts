import type { ChatTurn, RecapInfo } from '@rita-berenice/shared/domain';
import { z } from 'zod';
import { JEV_RECALL_ROUTER_MODEL_PIN } from './jevRecallRouterQuestions.js';
import { JEV_RECALL_ROUTER_DEFAULT_TIMEOUT_MS } from './jevRecallRouterService.js';
import {
  buildTypesafeSystemOneRequest,
  resolveTypesafeApiKey,
  TYPESAFE_SYSTEM_ONE_ENDPOINT,
} from './typesafeSystemOneClient.js';
import { getProviderEvidence, recordProviderRequest, recordProviderResponse } from './providerEvidence.js';

export const RELATIONSHIP_SEMANTIC_GATE_MODEL = JEV_RECALL_ROUTER_MODEL_PIN;
export const RELATIONSHIP_SEMANTIC_GATE_ENDPOINT = TYPESAFE_SYSTEM_ONE_ENDPOINT;
export const RELATIONSHIP_SEMANTIC_GATE_VERSION = 6 as const;
export const RELATIONSHIP_CHANGE_CRITERION =
  'A meaningful relationship change is a source-supported shift in how either person understands or treats the other. It may be conveyed through explicit words or a well-supported contextual interpretation of emotion, motive, expectation, or understanding and its interpersonal effect; an event or repeated intimacy alone is not enough, though deepening trust, attachment, or expectation shown within it can qualify. A meaningful shift may be brief, and permanence is not required.';
export const RELATIONSHIP_INTERPRETATION_CRITERION =
  'Interpret the interpersonal meaning of narration, dialogue, behavior, and reactions when source cues support it. Consider motives, ambivalence, and psychological context that a person may not recognize; connect what one person says or does to how the other appears to understand or be affected by it and responds. Mark uncertain readings as interpretations. Do not invent unsupported private thoughts, causes, or reciprocity.';
export const RELATIONSHIP_SEMANTIC_GATE_POLICY = {
  version: 3,
  skipTerraChoice: 'no_durable_change',
  minimumProbability: 0.75,
  maximumSummaryWorthiness: 0.2,
} as const;

export const RELATIONSHIP_SEMANTIC_GATE_QUESTIONS = {
  relationship_delta: {
    type: 'choice',
    instructions: `Judge whether the current source meaningfully changes how either person understands or treats the other. ${RELATIONSHIP_INTERPRETATION_CRITERION}`,
    criteria: {
      durable_change: `${RELATIONSHIP_CHANGE_CRITERION} Examples include a changed stance, trust, closeness, distance, expectation, boundary, commitment, or interaction.`,
      no_durable_change:
        'The current source may add many facts or events but shows no meaningful shift in how either person understands or treats the other; repeated intimacy alone or an ordinary passing emotion is not enough. This outcome routes away from a redundant recap when supported; it is not an instruction to list every change the scene contains.',
      uncertain:
        'A meaningful relationship change is plausible from the source, but its psychological meaning or effect on how the people understand or treat each other remains unclear.',
    },
  },
  one_sided_stance: {
    type: 'noul',
    instructions:
      'Does the current source meaningfully change one speaker’s stance or way of treating the other, even if the other speaker does not reciprocate? A contextual interpretation of emotion, motive, or understanding may count when source cues support it.',
    criteria: {
      true: 'A source-grounded change in one speaker’s stance or treatment is meaningful in context; it can be short-lived and need not be reciprocated.',
      false:
        'There is no meaningful change in one speaker’s stance or treatment, or the source shows only an ordinary passing feeling or event.',
    },
  },
  mutual_consent_or_commitment: {
    type: 'noul',
    instructions: 'Does the current source establish mutual affirmative consent, acceptance, or commitment?',
    criteria: {
      true: 'Both speakers explicitly affirm or accept the same relationship state, consent, or commitment. The evidence may be limited to this scene; do not infer that it continues beyond its stated scope.',
      false: 'Mutual affirmation is absent, coerced, or not established by the supplied source.',
    },
  },
  source_grounded_delta: {
    type: 'noul',
    instructions:
      'Is the proposed meaningful relationship delta grounded in the supplied current source rather than only the previous snapshot? Source grounding includes well-supported interpretation of context, not only explicitly named feelings or intentions.',
    criteria: {
      true: 'The source itself contains sufficient evidence for the delta.',
      false:
        'The delta depends on unsupported speculation or stale previous state. Scene-local conduct can support a meaningful short-lived signal when contextual psychological interpretation is grounded in clear source cues, but it does not establish an ongoing state by itself.',
    },
  },
  summary_worthiness: {
    type: 'noul',
    instructions:
      'Would a concise, source-grounded note about this current four-turn window help a later reader understand a meaningful aspect of how these people relate, including the supported psychological effect of one person’s words or actions on the other, beyond the structured state? A short-lived signal may qualify.',
    criteria: {
      true: 'A distinct relational signal or reaction is useful context beyond the structured state, even if brief and even when stateChange is unchanged or uncertain.',
      false:
        'The note would add little beyond the structured state, or would merely track an ordinary passing emotion, event, or line without meaningful relational context.',
    },
  },
} as const;

const relationshipGateRequestSchema = z
  .object({
    model: z.literal(RELATIONSHIP_SEMANTIC_GATE_MODEL),
    state: z.object({
      contractVersion: z.literal(RELATIONSHIP_SEMANTIC_GATE_VERSION),
      userId: z.string().min(1),
      sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
      previousHash: z.string().regex(/^[a-f0-9]{64}$/u),
      participants: z.object({
        user: z.string().nullable(),
        character: z.string().nullable(),
        userId: z.string(),
        characterId: z.string().nullable(),
      }),
      currentWindow: z.array(z.unknown()).length(4),
      previousSnapshot: z.unknown().nullable(),
      previousObservation: z.unknown().nullable(),
    }),
    questions: z.object({
      relationship_delta: z.object({
        type: z.literal('choice'),
        instructions: z.string().min(1),
        criteria: z
          .record(z.string(), z.string())
          .refine((criteria) => Object.keys(criteria).join('|') === 'durable_change|no_durable_change|uncertain'),
      }),
      one_sided_stance: z.object({
        type: z.literal('noul'),
        instructions: z.string().min(1),
        criteria: z.object({ true: z.string().min(1), false: z.string().min(1) }),
      }),
      mutual_consent_or_commitment: z.object({
        type: z.literal('noul'),
        instructions: z.string().min(1),
        criteria: z.object({ true: z.string().min(1), false: z.string().min(1) }),
      }),
      source_grounded_delta: z.object({
        type: z.literal('noul'),
        instructions: z.string().min(1),
        criteria: z.object({ true: z.string().min(1), false: z.string().min(1) }),
      }),
      summary_worthiness: z.object({
        type: z.literal('noul'),
        instructions: z.string().min(1),
        criteria: z.object({ true: z.string().min(1), false: z.string().min(1) }),
      }),
    }),
  })
  .strict();

export const validateRelationshipSemanticGateRequest = (request: unknown): void => {
  relationshipGateRequestSchema.parse(request);
};

export type RelationshipSemanticGateDecision = 'candidate' | 'rejected' | 'uncertain' | 'error';
// Persisted route values are compatibility labels: `terra` means invoke the
// relationship generator (Gemini is its current default), not a model choice.
export type RelationshipSemanticGateRoute = 'terra' | 'skip_terra';
export type RelationshipSemanticGateErrorKind = 'evidence' | 'configuration' | 'provider' | 'malformed';
export type RelationshipSemanticGateChoice = 'durable_change' | 'no_durable_change' | 'uncertain';

export interface RelationshipSemanticGateProvenance {
  runId?: string;
  questionVersion: typeof RELATIONSHIP_SEMANTIC_GATE_VERSION;
  policyVersion: typeof RELATIONSHIP_SEMANTIC_GATE_POLICY.version;
  policyDecision: 'skip_terra' | 'generate_snapshot' | 'provider_error_fallback';
  selectedChoice?: RelationshipSemanticGateChoice;
  probabilities?: Record<RelationshipSemanticGateChoice, number>;
  noDurableChangeProbability?: number;
  requestedModel: string;
  effectiveModel?: string;
  effectiveProvider?: string;
  requestId?: string;
  generationId?: string;
  sourceHash: string;
  previousHash: string;
  summaryWorthiness?: number;
}

export interface RelationshipSemanticGateResult {
  version: typeof RELATIONSHIP_SEMANTIC_GATE_VERSION;
  decision: RelationshipSemanticGateDecision;
  route: RelationshipSemanticGateRoute;
  requestedModel: string;
  effectiveModel?: string;
  effectiveProvider?: string;
  requestId?: string;
  generationId?: string;
  inputTokens?: number;
  outputTokens?: number;
  rawResponse?: string;
  error?: string;
  errorKind?: RelationshipSemanticGateErrorKind;
  provenance?: RelationshipSemanticGateProvenance;
}

export interface RelationshipSemanticGateInput {
  currentTurns: ChatTurn[];
  previous?: RecapInfo;
  previousObservation?: { windowStart: number; windowEnd: number; sourceHash: string; text: string };
  sourceHash: string;
  previousHash: string;
  userId: string;
  fetchImpl?: typeof fetch;
  apiKey?: string;
  timeoutMs?: number;
}

/** Relationship and factual Jev calls share the same registered server credential. */
export const resolveRelationshipSemanticGateApiKey = resolveTypesafeApiKey;

const serializeTurn = (turn: ChatTurn) => ({
  sequence: turn.sequence,
  sessionId: turn.sessionId,
  userId: turn.userId,
  characterId: turn.characterId,
  user: turn.request,
  character: turn.response,
  relationshipMetadata: {
    flags: turn.flagList ?? [],
    shifts: turn.relationshipShiftList ?? [],
  },
});

export const buildRelationshipSemanticGateState = ({
  currentTurns,
  previous,
  sourceHash,
  previousHash,
  previousObservation,
  userId,
}: Pick<
  RelationshipSemanticGateInput,
  'currentTurns' | 'previous' | 'previousObservation' | 'sourceHash' | 'previousHash' | 'userId'
>) => ({
  contractVersion: RELATIONSHIP_SEMANTIC_GATE_VERSION,
  userId,
  sourceHash,
  previousHash,
  participants: {
    user: currentTurns[0]?.request.showName ?? null,
    character: currentTurns[0]?.response.showName ?? null,
    userId: currentTurns[0]?.userId ?? userId,
    characterId: currentTurns[0]?.characterId ?? null,
  },
  currentWindow: currentTurns.map(serializeTurn),
  previousSnapshot: previous
    ? {
        recapId: previous.recapId,
        turnStart: previous.turnStart,
        turnEnd: previous.turnEnd,
        content: previous.content,
        flags: previous.flagList,
      }
    : null,
  previousObservation: previousObservation
    ? {
        windowStart: previousObservation.windowStart,
        windowEnd: previousObservation.windowEnd,
        sourceHash: previousObservation.sourceHash,
        text: previousObservation.text,
      }
    : null,
});

const validChoice = (value: unknown): value is 'durable_change' | 'no_durable_change' | 'uncertain' =>
  value === 'durable_change' || value === 'no_durable_change' || value === 'uncertain';

export const shouldSkipRelationshipSnapshot = (input: {
  selectedChoice: RelationshipSemanticGateChoice;
  noDurableChangeProbability: number;
  summaryWorthiness: number;
}): boolean =>
  input.selectedChoice === RELATIONSHIP_SEMANTIC_GATE_POLICY.skipTerraChoice &&
  input.noDurableChangeProbability >= RELATIONSHIP_SEMANTIC_GATE_POLICY.minimumProbability &&
  input.summaryWorthiness <= RELATIONSHIP_SEMANTIC_GATE_POLICY.maximumSummaryWorthiness;

const relationshipGateResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().min(1),
  answers: z.object({
    relationship_delta: z.object({
      type: z.literal('choice'),
      choice: z.enum(['durable_change', 'no_durable_change', 'uncertain']),
      probabilities: z
        .object({
          durable_change: z.number().min(0).max(1),
          no_durable_change: z.number().min(0).max(1),
          uncertain: z.number().min(0).max(1),
        })
        .strict(),
    }),
    one_sided_stance: z.object({ type: z.literal('noul'), noul: z.number().min(0).max(1) }),
    mutual_consent_or_commitment: z.object({ type: z.literal('noul'), noul: z.number().min(0).max(1) }),
    source_grounded_delta: z.object({ type: z.literal('noul'), noul: z.number().min(0).max(1) }),
    summary_worthiness: z.object({ type: z.literal('noul'), noul: z.number().min(0).max(1) }),
  }),
  usage: z
    .object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() })
    .optional(),
});

interface ParsedRelationshipGateResponse {
  decision: RelationshipSemanticGateDecision;
  effectiveModel: string;
  effectiveProvider?: string;
  requestId?: string;
  generationId?: string;
  inputTokens?: number;
  outputTokens?: number;
  selectedChoice: RelationshipSemanticGateChoice;
  probabilities: Record<RelationshipSemanticGateChoice, number>;
  noDurableChangeProbability: number;
  summaryWorthiness?: number;
}

const parseResponse = (raw: unknown): ParsedRelationshipGateResponse | undefined => {
  const parsed = relationshipGateResponseSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const record = parsed.data;
  const choice = record.answers.relationship_delta.choice;
  if (!validChoice(choice)) return undefined;
  const inputTokens = record.usage?.input_tokens;
  const outputTokens = record.usage?.output_tokens;
  return {
    decision: choice === 'durable_change' ? 'candidate' : choice === 'no_durable_change' ? 'rejected' : 'uncertain',
    effectiveModel: record.model,
    effectiveProvider:
      typeof (raw as Record<string, unknown>).provider === 'string'
        ? (raw as Record<string, string>).provider
        : undefined,
    requestId: record.id,
    generationId:
      typeof (raw as Record<string, unknown>).generation_id === 'string'
        ? (raw as Record<string, string>).generation_id
        : undefined,
    inputTokens,
    outputTokens,
    selectedChoice: choice,
    probabilities: record.answers.relationship_delta.probabilities,
    noDurableChangeProbability: record.answers.relationship_delta.probabilities.no_durable_change,
    summaryWorthiness: record.answers.summary_worthiness.noul,
  };
};

/**
 * Skip relationship generation only when the selected `no_durable_change` Choice has probability
 * >= 0.75 and the summary-worthiness Noul is <= 0.20. Every other valid result proceeds to the
 * configured relationship generator (Gemini by default). The persisted `terra` route label is
 * historical. Production telemetry is structured and filesystem-independent; migration callers
 * supply an explicit provider-evidence context whose writes fail closed before dispatch.
 */
export const evaluateRelationshipSemanticGate = async (
  input: RelationshipSemanticGateInput,
): Promise<RelationshipSemanticGateResult> => {
  const base = {
    version: RELATIONSHIP_SEMANTIC_GATE_VERSION,
    requestedModel: RELATIONSHIP_SEMANTIC_GATE_MODEL,
    route: 'terra' as const,
  };
  const provenanceBase = {
    questionVersion: RELATIONSHIP_SEMANTIC_GATE_VERSION,
    policyVersion: RELATIONSHIP_SEMANTIC_GATE_POLICY.version,
    requestedModel: RELATIONSHIP_SEMANTIC_GATE_MODEL,
    sourceHash: input.sourceHash,
    previousHash: input.previousHash,
    runId: getProviderEvidence()?.runId,
  } as const;
  const fail = (
    error: string,
    errorKind: RelationshipSemanticGateErrorKind = 'provider',
  ): RelationshipSemanticGateResult => ({
    ...base,
    decision: 'error',
    error,
    errorKind,
    provenance: { ...provenanceBase, policyDecision: 'provider_error_fallback' },
  });
  const apiKey = resolveRelationshipSemanticGateApiKey(input.apiKey);
  if (!apiKey) return fail('TYPESAFE_API_KEY is not configured.', 'configuration');
  const state = buildRelationshipSemanticGateState(input);
  const body = { model: RELATIONSHIP_SEMANTIC_GATE_MODEL, state, questions: RELATIONSHIP_SEMANTIC_GATE_QUESTIONS };
  validateRelationshipSemanticGateRequest(body);
  const evidenceCallId = await recordProviderRequest({
    endpoint: RELATIONSHIP_SEMANTIC_GATE_ENDPOINT,
    model: RELATIONSHIP_SEMANTIC_GATE_MODEL,
    questionVersion: RELATIONSHIP_SEMANTIC_GATE_VERSION,
    routingPolicy: RELATIONSHIP_SEMANTIC_GATE_POLICY,
    body,
  });
  const started = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs ?? JEV_RECALL_ROUTER_DEFAULT_TIMEOUT_MS);
  let writingEvidence = false;
  try {
    const request = buildTypesafeSystemOneRequest(apiKey, body, controller.signal);
    const response = await (input.fetchImpl ?? fetch)(request.url, request.init);
    const raw = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const decision = response.ok ? parseResponse(parsed) : undefined;
    const validDecision = Boolean(response.ok && decision);
    const skipTerra = Boolean(
      validDecision &&
        shouldSkipRelationshipSnapshot({
          selectedChoice: decision!.selectedChoice!,
          noDurableChangeProbability: decision!.noDurableChangeProbability!,
          summaryWorthiness: decision!.summaryWorthiness ?? 1,
        }),
    );
    const policyDecision = !validDecision ? 'provider_error_fallback' : skipTerra ? 'skip_terra' : 'generate_snapshot';
    const provenance: RelationshipSemanticGateProvenance = {
      ...provenanceBase,
      policyDecision,
      selectedChoice: decision?.selectedChoice,
      probabilities: decision?.probabilities,
      noDurableChangeProbability: decision?.noDurableChangeProbability,
      summaryWorthiness: decision?.summaryWorthiness,
      effectiveModel: decision?.effectiveModel,
      effectiveProvider: decision?.effectiveProvider,
      requestId: decision?.requestId,
      generationId: decision?.generationId,
    };
    const evidence = {
      endpoint: RELATIONSHIP_SEMANTIC_GATE_ENDPOINT,
      requestedModel: RELATIONSHIP_SEMANTIC_GATE_MODEL,
      effectiveModel: decision?.effectiveModel,
      effectiveProvider: decision?.effectiveProvider,
      requestId: decision?.requestId,
      generationId: decision?.generationId,
      status: response.status,
      latencyMs: Date.now() - started,
      usage:
        decision?.inputTokens !== undefined && decision.outputTokens !== undefined
          ? { input_tokens: decision.inputTokens, output_tokens: decision.outputTokens }
          : null,
      cost: (() => {
        const value = parsed as { cost?: unknown; usage?: { cost?: unknown } } | undefined;
        if (typeof value?.cost === 'number') return value.cost;
        if (typeof value?.usage?.cost === 'number') return value.usage.cost;
        return null;
      })(),
      questionVersion: RELATIONSHIP_SEMANTIC_GATE_VERSION,
      routingPolicy: RELATIONSHIP_SEMANTIC_GATE_POLICY,
      gateDecision: policyDecision,
      selectedChoice: decision?.selectedChoice,
      choiceProbabilities: decision?.probabilities,
      noDurableChangeProbability: decision?.noDurableChangeProbability,
      summaryWorthiness: decision?.summaryWorthiness,
      summaryWorthinessMaximum: RELATIONSHIP_SEMANTIC_GATE_POLICY.maximumSummaryWorthiness,
      sourceHash: input.sourceHash,
      previousHash: input.previousHash,
      rawOutput: raw || undefined,
      error: response.ok ? undefined : `TypeSafe System One returned HTTP ${response.status}.`,
    };
    writingEvidence = true;
    await recordProviderResponse(evidence, evidenceCallId);
    writingEvidence = false;
    if (!response.ok) return fail(`TypeSafe System One returned HTTP ${response.status}.`);
    if (!decision) return fail('TypeSafe System One returned a malformed relationship decision.', 'malformed');
    return { ...base, ...decision, route: skipTerra ? 'skip_terra' : 'terra', provenance };
  } catch (error) {
    // Evidence sink failures are not provider failures: routing Terra without a durable
    // record would violate the fail-closed audit contract.
    if (writingEvidence) throw error;
    const message = error instanceof Error ? error.message : String(error);
    await recordProviderResponse(
      {
        endpoint: RELATIONSHIP_SEMANTIC_GATE_ENDPOINT,
        requestedModel: RELATIONSHIP_SEMANTIC_GATE_MODEL,
        latencyMs: Date.now() - started,
        usage: null,
        cost: null,
        rawError: message,
        error: message,
        questionVersion: RELATIONSHIP_SEMANTIC_GATE_VERSION,
        routingPolicy: RELATIONSHIP_SEMANTIC_GATE_POLICY,
        gateDecision: 'provider_error_fallback',
        sourceHash: input.sourceHash,
        previousHash: input.previousHash,
      },
      evidenceCallId,
    );
    return fail(message);
  } finally {
    clearTimeout(timeout);
  }
};
