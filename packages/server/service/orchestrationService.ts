// src/server/services/orchestrationService.ts (Updated)

import { ChatGenerationStage, MemoryResponse, ReceiveBotResponseIntent } from '@rita-berenice/shared/api';
import { ABORT_TIMEOUT, METADATA_TYPES } from '@rita-berenice/shared/config';
import {
  TempChatTurnCdo,
  CharacterInfo,
  ProfileInfo,
  AiModelInfo,
  TempChatTurn,
  ChatEntry,
  ChatMessage,
  ChatTurnCdo,
  ChatTurn,
  ApiError,
  ChatMessageSet,
} from '@rita-berenice/shared/domain';
import type { TrackerDefinition } from '@rita-berenice/shared/domain';
import { createBasicChatTurn, buildTempChatTurnId, validateTrackerValues } from '@rita-berenice/shared/util';
import { chatStore } from '../store/chatStore.js';
import { tempStore } from '../store/tempStore.js';
import { parseEntriesToConversation, buildChatMessage } from '../util/chatParseUtils.js';
import { detectLanguage } from '../util/languageUtils.js';
import { sanitizeLlmResponse } from '../util/llmUtils.js';
import { createOperationLogger, flowLogger, OperationLogger, serializeError } from '../util/jsonlLogger.js';
import { createTtftTimer, type TtftTimer } from '../util/ttftTimingUtils.js';
import { handleServiceError } from '../util/serviceHelpers.js';
import { assertChatTurnVisibility, memoryEngine } from './memoryEngine.js';
import { personaEngine } from './personaEngine.js';
import { enqueueRecapGenerationAfterFinalization } from './recapGenerationJobService.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, sql } from 'drizzle-orm';
import { backgroundJobs } from '../db/schema.js';
import { getDatabase } from '../db/postgresClient.js';
import { isEnrichedChatTurn, matchesInput } from '../util/finalizationIdentity.js';

export interface ContinuationReceiptResult {
  response: ChatMessage;
}

export const buildGeneratedTracker = (
  definition: TrackerDefinition | undefined,
  characterName: string,
  userName: string,
  rawValues: unknown,
) => {
  if (!definition) return undefined;
  const values = validateTrackerValues(definition, rawValues) ? rawValues : undefined;
  return {
    preset: { id: definition.id, name: definition.name, version: definition.version },
    characterName,
    userName,
    status: values ? ('complete' as const) : ('unavailable' as const),
    ...(values ? { values } : {}),
  };
};

export const preserveUnavailableTrackerSeeds = (
  unavailableTracker: ReturnType<typeof buildGeneratedTracker>,
  previousTracker: ChatMessage['tracker'],
) => {
  if (!unavailableTracker || unavailableTracker.status !== 'unavailable' || !previousTracker || !previousTracker.values)
    return unavailableTracker;
  const samePreset =
    previousTracker.preset.id === unavailableTracker.preset.id &&
    previousTracker.preset.version === unavailableTracker.preset.version;
  return samePreset ? { ...unavailableTracker, values: previousTracker.values } : unavailableTracker;
};

interface ContinuationReceiptInput {
  userId: string;
  sessionId: string;
  sequence: number;
  setNo: number;
  expectedUpdatedAt: string;
  continuationId: string;
}

const CONTINUATION_RECEIPT_KIND = 'temp-continuation-receipt';

const continuationReceiptKey = (input: ContinuationReceiptInput): string =>
  `continuation-receipt:${createHash('sha256')
    .update(
      JSON.stringify([
        input.userId,
        input.sessionId,
        input.sequence,
        input.setNo,
        input.expectedUpdatedAt,
        input.continuationId,
      ]),
    )
    .digest('hex')}`;

export const createContinuationReceiptStore = (input: ContinuationReceiptInput) => {
  const jobId = continuationReceiptKey(input);
  return {
    load: async (): Promise<
      { state: 'in_flight' } | { state: 'completed'; result: ContinuationReceiptResult } | undefined
    > => {
      const rows = await getDatabase()
        .select({ input: backgroundJobs.input, result: backgroundJobs.result, status: backgroundJobs.status })
        .from(backgroundJobs)
        .where(
          and(
            eq(backgroundJobs.kind, CONTINUATION_RECEIPT_KIND),
            sql`${backgroundJobs.input}->>'userId' = ${input.userId}`,
            sql`${backgroundJobs.input}->>'sessionId' = ${input.sessionId}`,
            sql`${backgroundJobs.input}->>'sequence' = ${String(input.sequence)}`,
            sql`${backgroundJobs.input}->>'setNo' = ${String(input.setNo)}`,
            sql`${backgroundJobs.input}->>'expectedUpdatedAt' = ${input.expectedUpdatedAt}`,
          ),
        )
        .limit(2);
      if (!rows.length) return undefined;
      if (rows.length > 1)
        throw new ApiError(
          409,
          'Multiple continuation receipts exist for this source version; refusing to choose a result.',
        );
      const [row] = rows;
      if (
        !row ||
        !isRecord(row.input) ||
        row.input.userId !== input.userId ||
        row.input.sessionId !== input.sessionId ||
        row.input.sequence !== input.sequence ||
        row.input.setNo !== input.setNo ||
        row.input.expectedUpdatedAt !== input.expectedUpdatedAt ||
        typeof row.input.continuationId !== 'string'
      ) {
        throw new ApiError(409, 'Continuation receipt identity does not match this request.');
      }
      if (row.status !== 'completed') return { state: 'in_flight' };
      if (
        !isContinuationReceiptResult(row.result) ||
        row.result.response.sessionId !== input.sessionId ||
        row.result.response.sequence !== input.sequence ||
        row.result.response.messageType !== 'response' ||
        row.result.response.role !== 'assistant' ||
        row.result.response.continuedFromUpdatedAt !== input.expectedUpdatedAt
      ) {
        throw new ApiError(
          409,
          'Saved continuation result does not match this source scope; refusing to regenerate it.',
        );
      }
      return { state: 'completed', result: row.result };
    },
    begin: async (): Promise<boolean> => {
      const now = new Date().toISOString();
      const inserted = await getDatabase()
        .insert(backgroundJobs)
        .values({
          jobId,
          kind: CONTINUATION_RECEIPT_KIND,
          input,
          status: 'running',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: backgroundJobs.jobId })
        .returning({ jobId: backgroundJobs.jobId });
      return inserted.length > 0;
    },
    complete: async (result: ContinuationReceiptResult): Promise<void> => {
      const rows = await getDatabase()
        .update(backgroundJobs)
        .set({ result, status: 'completed', updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(backgroundJobs.jobId, jobId),
            eq(backgroundJobs.kind, CONTINUATION_RECEIPT_KIND),
            eq(backgroundJobs.status, 'running'),
          ),
        )
        .returning({ jobId: backgroundJobs.jobId });
      if (!rows.length)
        throw new ApiError(
          503,
          'Continuation result could not be durably recorded; refusing to save an unreceipted result.',
        );
    },
    clear: async (): Promise<void> => {
      await getDatabase()
        .delete(backgroundJobs)
        .where(
          and(
            eq(backgroundJobs.kind, CONTINUATION_RECEIPT_KIND),
            eq(backgroundJobs.status, 'completed'),
            sql`${backgroundJobs.input}->>'userId' = ${input.userId}`,
            sql`${backgroundJobs.input}->>'sessionId' = ${input.sessionId}`,
            sql`${backgroundJobs.input}->>'sequence' = ${String(input.sequence)}`,
            sql`${backgroundJobs.input}->>'setNo' = ${String(input.setNo)}`,
            sql`${backgroundJobs.input}->>'expectedUpdatedAt' = ${input.expectedUpdatedAt}`,
          ),
        );
    },
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isContinuationReceiptResult = (value: unknown): value is ContinuationReceiptResult => {
  if (!isRecord(value) || !isRecord(value.response)) return false;
  const response = value.response;
  return (
    typeof response.emotion === 'string' &&
    response.emotion.length > 0 &&
    typeof response.updatedAt === 'string' &&
    typeof response.continuationId === 'string' &&
    typeof response.continuedFromUpdatedAt === 'string' &&
    (response.generationStatus === 'complete' || response.generationStatus === 'length_limited') &&
    Array.isArray(response.entries) &&
    response.entries.every(
      (entry) =>
        isRecord(entry) &&
        (entry.type === 'dialogue' || entry.type === 'action') &&
        typeof entry.prompt === 'string' &&
        entry.prompt.length > 0,
    )
  );
};

export interface ReceiveBotResponseOptions {
  intent?: ReceiveBotResponseIntent;
  actionKind?: 'continue';
  adultContentEnabled?: boolean;
  signal?: AbortSignal;
  onStatus?: (stage: ChatGenerationStage) => void;
  onDelta?: (delta: string) => void;
  /** Client-supplied correlation ID; joined with browser stages. Falls back to requestId. */
  correlationId?: string;
  /** Stable for a streamed request retry; persisted with the response to prevent duplicate candidates. */
  generationId?: string;
  sourceSetNo?: number;
  expectedUpdatedAt?: string;
  generationMemo?: string;
  editReroll?: boolean;
  /** Phase timer created by the route; created here when absent. */
  timing?: TtftTimer;
  trackerDefinition?: TrackerDefinition;
}

export interface ContinueTempResponseOptions {
  adultContentEnabled?: boolean;
  signal?: AbortSignal;
  onStatus?: (stage: ChatGenerationStage) => void;
  onDelta?: (delta: string) => void;
  correlationId?: string;
  timing?: TtftTimer;
  trackerDefinition?: TrackerDefinition;
  trackerUnavailable?: boolean;
  continuationId?: string;
  expectedUpdatedAt?: string;
  replayResult?: ContinuationReceiptResult;
  persistGeneratedResult?: (result: ContinuationReceiptResult) => Promise<void>;
}

export const continueTempResponseIdempotently = async <Prepared = undefined>(
  input: ContinuationReceiptInput,
  deps: {
    runExclusive: <T>(key: string, operation: () => Promise<T>) => Promise<T>;
    load: () => Promise<TempChatTurn>;
    receipt: ReturnType<typeof createContinuationReceiptStore>;
    prepare?: (turn: TempChatTurn) => Promise<Prepared>;
    execute: (
      turn: TempChatTurn,
      replayResult?: ContinuationReceiptResult,
      persistResult?: (result: ContinuationReceiptResult) => Promise<void>,
      prepared?: Prepared,
    ) => Promise<TempChatTurn>;
  },
): Promise<TempChatTurn> =>
  deps.runExclusive(`continue:${input.userId}:${input.sessionId}:${input.sequence}:${input.setNo}`, async () => {
    const current = await deps.load();
    if (current.userId !== input.userId) throw new ApiError(404, 'Temporary chat turn not found.');
    const selected = current.chatTurnSets.find((candidate) => candidate.setNo === input.setNo);
    if (!selected) throw new ApiError(404, `Temporary response option ${input.setNo} not found.`);
    if (selected.response.continuationId === input.continuationId) {
      if (selected.response.continuedFromUpdatedAt === input.expectedUpdatedAt) return current;
      throw new ApiError(409, 'Continuation ID was already used for a different source version.');
    }
    if (selected.response.continuedFromUpdatedAt === input.expectedUpdatedAt) return current;
    if (current.updatedAt !== input.expectedUpdatedAt) {
      throw new ApiError(409, 'The temporary response changed before it could be continued. Reload and try again.');
    }
    if (selected.response.generationStatus !== 'length_limited') {
      throw new ApiError(409, 'Only a length-limited temporary response can be continued.');
    }
    const priorReceipt = await deps.receipt.load();
    if (priorReceipt?.state === 'in_flight') {
      throw new ApiError(
        409,
        'A prior continuation may have reached the provider but has no durable result; refusing an automatic paid retry.',
      );
    }
    const prepared = await deps.prepare?.(current);
    if (priorReceipt?.state === 'completed') {
      const replayed = await deps.execute(current, priorReceipt.result, undefined, prepared);
      await deps.receipt.clear().catch((error: unknown) =>
        flowLogger.warn('orchestrationService', 'continuationReceipt.clearFailed', {
          sessionId: input.sessionId,
          sequence: input.sequence,
          setNo: input.setNo,
          error: serializeError(error),
        }),
      );
      return replayed;
    }
    const began = await deps.receipt.begin();
    if (!began) {
      const racedReceipt = await deps.receipt.load();
      if (racedReceipt?.state === 'completed') {
        const replayed = await deps.execute(current, racedReceipt.result, undefined, prepared);
        await deps.receipt.clear().catch(() => undefined);
        return replayed;
      }
      throw new ApiError(
        409,
        'A prior continuation may have reached the provider but has no durable result; refusing an automatic paid retry.',
      );
    }
    const generated = await deps.execute(current, undefined, deps.receipt.complete, prepared);
    await deps.receipt.clear().catch((error: unknown) =>
      flowLogger.warn('orchestrationService', 'continuationReceipt.clearFailed', {
        sessionId: input.sessionId,
        sequence: input.sequence,
        setNo: input.setNo,
        error: serializeError(error),
      }),
    );
    return generated;
  });

export const recallMemoriesPreservingRecentTurns = async (
  fallback: MemoryResponse,
  recall: () => Promise<MemoryResponse>,
  onFailure?: (error: unknown) => void,
): Promise<MemoryResponse> => {
  try {
    return await recall();
  } catch (error) {
    onFailure?.(error);
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return fallback;
  }
};

export const getContinueGrounding = (
  recentTurns: ChatTurn[],
  firstMessage: string,
): { sceneQuery: string; languageSample: string } => {
  const latestResponse = recentTurns.at(-1)?.response.entries;
  const sceneQuery = latestResponse ? parseEntriesToConversation(latestResponse) : firstMessage;
  return { sceneQuery, languageSample: sceneQuery || '안녕하세요.' };
};

export const findGenerationResponse = (tempTurn: TempChatTurn, generationId: string): ChatMessageSet | undefined =>
  tempTurn.chatTurnSets.find((set) => set.response.generationId === generationId);

export const preserveGenerationRetryIdentity = (stored: ChatMessageSet, incoming: ChatMessageSet): ChatMessage => {
  const changed =
    !isDeepStrictEqual(stored.request, incoming.request) || !isDeepStrictEqual(stored.response, incoming.response);
  if (!changed) return incoming.response;
  const editedResponse = { ...incoming.response };
  delete editedResponse.generationId;
  delete editedResponse.generationFingerprint;
  return editedResponse;
};

export const assertRerollCandidateCurrent = (
  tempTurn: TempChatTurn,
  options: Pick<ReceiveBotResponseOptions, 'intent' | 'sourceSetNo' | 'expectedUpdatedAt'>,
): ChatMessageSet | undefined => {
  if (
    options.intent === 'reroll' &&
    tempTurn.chatTurnSets.length &&
    (options.sourceSetNo === undefined || !options.expectedUpdatedAt)
  ) {
    throw new ApiError(409, 'Reload the temporary turn before rerolling.');
  }
  if (options.intent !== 'reroll' || options.sourceSetNo === undefined) return undefined;
  if (options.expectedUpdatedAt !== tempTurn.updatedAt)
    throw new ApiError(409, 'Temporary candidates changed. Reload before rerolling.');
  const selected = tempTurn.chatTurnSets.find((set) => set.setNo === options.sourceSetNo);
  if (!selected) throw new ApiError(409, 'The selected candidate changed. Reload before rerolling.');
  return selected;
};

export const createGenerationFingerprint = (input: {
  model: Pick<AiModelInfo, 'platform' | 'provider' | 'model' | 'temperature' | 'maxTokens'>;
  intent?: ReceiveBotResponseIntent;
  sourceSetNo?: number;
  editReroll?: boolean;
  actionKind?: 'continue';
  requestEntries: ChatEntry[];
  memo?: string;
  trackerPreset?: Pick<TrackerDefinition, 'id' | 'version'>;
}): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        model: input.model,
        intent: input.intent ?? 'new',
        sourceSetNo: input.sourceSetNo ?? null,
        editReroll: input.editReroll ?? false,
        request: input.actionKind === 'continue' ? { actionKind: 'continue' } : { entries: input.requestEntries },
        memo: input.memo?.trim() ?? '',
        trackerPreset: input.trackerPreset ?? null,
      }),
    )
    .digest('hex');

/**
 * FINAL VERSION:
 * 클라이언트가 호출하는 메인 엔드포인트.
 * 타임아웃 및 성능 측정과 같은 전체적인 흐름을 관리하고,
 * 세부 로직은 내부 헬퍼 함수에 위임합니다.
 */
export const receiveBotResponse = async (
  tempChatTurnCdo: TempChatTurnCdo,
  characterInfo: CharacterInfo,
  profileInfo: ProfileInfo,
  aiModelInfo: AiModelInfo,
  recentChatTurns: ChatTurn[],
  options: ReceiveBotResponseOptions = {},
): Promise<TempChatTurn> => {
  const { sequence, sessionId, inputJsonString } = tempChatTurnCdo;
  const requestId = `chat:${sessionId}:${sequence}:${Date.now()}`;
  const timing = options.timing ?? createTtftTimer(options.correlationId ?? requestId);
  const logger = createOperationLogger('orchestrationService', 'receiveBotResponse', {
    requestId,
    sessionId,
    turn: sequence,
    userId: tempChatTurnCdo.userId,
    model: aiModelInfo.model,
  });

  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    abortFromCaller();
  } else {
    options.signal?.addEventListener('abort', abortFromCaller, { once: true });
  }
  const timeoutId = setTimeout(() => {
    logger.warn('timeout', { timeoutSeconds: ABORT_TIMEOUT });
    controller.abort();
  }, ABORT_TIMEOUT * 1000);

  logger.info('start');

  try {
    options.onStatus?.('preparing');
    // 1. 턴 가져오기 또는 생성
    let tempTurn = await _getOrCreateTempTurn(sessionId, sequence, tempChatTurnCdo.userId);
    const expectedUpdatedAt = tempTurn.updatedAt;
    // --- 2. LOG CHECKPOINT 1 ---
    logger.checkpoint('tempTurn.ready', { existingOptionCount: tempTurn.setCount });
    timing.mark('tempTurn.ready', { existingOptionCount: tempTurn.setCount });
    let userConverSation = parseEntriesToConversation(JSON.parse(inputJsonString));
    let actionKind = options.actionKind;
    const generationFingerprint = createGenerationFingerprint({
      model: {
        platform: aiModelInfo.platform,
        provider: aiModelInfo.provider,
        model: aiModelInfo.model,
        temperature: aiModelInfo.temperature,
        maxTokens: aiModelInfo.maxTokens,
      },
      intent: options.intent,
      sourceSetNo: options.sourceSetNo,
      editReroll: options.editReroll,
      actionKind,
      requestEntries: JSON.parse(inputJsonString) as ChatEntry[],
      memo: options.generationMemo,
      trackerPreset: options.trackerDefinition
        ? { id: options.trackerDefinition.id, version: options.trackerDefinition.version }
        : undefined,
    });
    // Reconcile before generating. A matching new request is the recovery path after the
    // response was saved but its final stream event was lost, so return that saved turn rather
    // than paying for and appending an indistinguishable duplicate response.
    const retryCandidate = options.correlationId ? findGenerationResponse(tempTurn, options.correlationId) : undefined;
    if (retryCandidate) {
      if (retryCandidate.response.generationFingerprint !== generationFingerprint)
        throw new ApiError(409, 'This generation ID was already used for a different request.');
      if (
        tempTurn.sessionId !== sessionId ||
        tempTurn.userId !== tempChatTurnCdo.userId ||
        tempTurn.sequence !== sequence
      )
        throw new ApiError(403, 'Temporary turn context mismatch.');
      const accessTurn = createBasicChatTurn({
        sessionId,
        sequence,
        userId: tempTurn.userId,
        request: retryCandidate.request,
        response: retryCandidate.response,
      });
      if (characterInfo.characterId !== accessTurn.characterId) throw new ApiError(403, 'Character context mismatch.');
      await assertChatTurnVisibility(accessTurn);
      logger.checkpoint('tempTurn.generationReused', { generationId: options.correlationId });
      return tempTurn;
    }
    const selected = assertRerollCandidateCurrent(tempTurn, options);
    if (selected) {
      if (!options.editReroll) {
        const suppliedAction = options.actionKind === 'continue';
        const storedAction = selected.request.actionKind === 'continue';
        if (
          suppliedAction !== storedAction ||
          (!storedAction && parseEntriesToConversation(selected.request.entries).trim() !== userConverSation.trim())
        ) {
          throw new ApiError(409, 'The reroll request does not match the selected candidate.');
        }
        actionKind = selected.request.actionKind;
        userConverSation = parseEntriesToConversation(selected.request.entries);
      }
    }
    const action = options.editReroll
      ? 'generate'
      : reconcileTempTurnRequest(tempTurn, userConverSation, options.intent ?? 'new', logger, actionKind);
    if (action === 'reuse') {
      logger.checkpoint('tempTurn.reused', { optionCount: tempTurn.setCount });
      return tempTurn;
    }

    // 2. 새로운 응답 생성 및 추가 (책임 위임)
    tempTurn = await _generateAndAppendResponse(
      tempTurn,
      actionKind === 'continue' ? '' : userConverSation,
      characterInfo,
      profileInfo,
      aiModelInfo,
      recentChatTurns,
      {
        signal: controller.signal,
        adultContentEnabled: options.adultContentEnabled,
        onStatus: options.onStatus,
        onDelta: options.onDelta,
        logger,
        timing,
        actionKind,
        generationId: options.correlationId,
        generationFingerprint,
        generationMemo: options.generationMemo,
        trackerDefinition: options.trackerDefinition,
      },
    );
    logger.checkpoint('llm.responseFinished', { optionCount: tempTurn.setCount });
    // 3. 최종 상태 저장
    options.onStatus?.('saving');
    const generatedSetNo = tempTurn.chatTurnSets.at(-1)!.setNo;
    tempTurn.updatedAt = (await tempStore.saveTempChatTurn(tempTurn, { expectedUpdatedAt, generatedSetNo })).updatedAt;
    logger.checkpoint('tempTurn.saved', { optionCount: tempTurn.setCount });

    logger.complete({ optionCount: tempTurn.setCount });
    return tempTurn;
  } catch (error: any) {
    logger.error('failed', { error: error instanceof Error ? error.message : String(error) });
    handleServiceError(
      error,
      `[Orchestrator] Failed to process chat request for session ${sessionId}, turn ${sequence}.`,
      'An unexpected error occurred while processing the request.',
    );
  } finally {
    clearTimeout(timeoutId);
    options.signal?.removeEventListener('abort', abortFromCaller);
  }
};

export const synchronousRecapHandoff = { enqueue: enqueueRecapGenerationAfterFinalization };

/**
 * Finalizes a temporary chat turn by enriching its metadata via LLM and storing it
 * as a permanent ChatTurn in the main chat history.
 *
 * This function completes the flow for a specific, chosen chat turn.
 *
 * @param chatTurnCdo - The basic information of the chat turn to be finalized (request, response, sequence, sessionId).
 * @returns The fully enriched ChatTurn object after being stored.
 */
export const finalizeChatTurn = async (chatTurnCdo: ChatTurnCdo): Promise<ChatTurn> => {
  const { sessionId, sequence } = chatTurnCdo;
  const logger = createOperationLogger('orchestrationService', 'finalizeChatTurn', {
    sessionId,
    turn: sequence,
    userId: chatTurnCdo.userId,
  });
  logger.info('start');

  try {
    const basic = createBasicChatTurn(chatTurnCdo);
    const resolveExisting = async (stored: ChatTurn): Promise<ChatTurn> => {
      if (!matchesInput(stored, chatTurnCdo))
        throw new ApiError(409, 'A different turn already occupies this sequence.');
      if (!isEnrichedChatTurn(stored)) throw new ApiError(409, 'This turn is still awaiting finalization.');
      await assertChatTurnVisibility(stored);
      await synchronousRecapHandoff.enqueue(stored, true);
      return stored;
    };
    const existing = (await chatStore.getChatTurn(basic.chatTurnId)).chatTurns[0];
    if (existing) return await resolveExisting(existing);
    const enrichedChatTurn = await enrichChatTurn(basic);
    await assertChatTurnVisibility(basic);
    try {
      await chatStore.storeChatTurn(enrichedChatTurn, { insertOnly: true });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      const winner = (await chatStore.getChatTurn(basic.chatTurnId)).chatTurns[0];
      if (!winner) throw error;
      return await resolveExisting(winner);
    }
    await synchronousRecapHandoff.enqueue(enrichedChatTurn);

    logger.complete();
    return enrichedChatTurn;
  } catch (error: any) {
    logger.error('failed', serializeError(error));
    handleServiceError(
      error,
      `[Orchestrator] Failed to finalize chat turn for session ${sessionId}, sequence ${sequence}.`,
      'An unexpected error occurred while finalizing the chat turn.',
    );
  }
};

export const persistVisibleTurn = async (
  source: ChatTurn,
  enriched: ChatTurn,
  assertVisible: (turn: ChatTurn) => Promise<unknown>,
  persist: (turn: ChatTurn) => Promise<unknown>,
): Promise<void> => {
  await assertVisible(source);
  await persist(enriched);
};

/**
 * Takes the already-built basic turn rather than the CDO so the caller can store that exact turn
 * first and enrich the same object. Building it twice would stamp two different `createdAt`
 * values for one turn.
 */
export const enrichChatTurn = async (basicChatTurn: ChatTurn): Promise<ChatTurn> =>
  memoryEngine.enrichChatTurnViaLlm(basicChatTurn);

export const mergeResponseContinuation = (existingResponse: string, suffix: string): string => {
  const boundedOverlap = Math.min(existingResponse.length, suffix.length, 1_000);
  for (let overlap = boundedOverlap; overlap > 0; overlap -= 1) {
    if (existingResponse.endsWith(suffix.slice(0, overlap))) {
      return existingResponse + suffix.slice(overlap);
    }
  }
  const separator = existingResponse.endsWith('\n') || suffix.startsWith('\n') ? '' : '\n';
  return `${existingResponse}${separator}${suffix}`;
};

export const continueTempResponse = async (
  tempTurn: TempChatTurn,
  setNo: number,
  characterInfo: CharacterInfo,
  profileInfo: ProfileInfo,
  aiModelInfo: AiModelInfo,
  recentChatTurns: ChatTurn[],
  options: ContinueTempResponseOptions = {},
): Promise<TempChatTurn> => {
  const expectedUpdatedAt = options.expectedUpdatedAt ?? tempTurn.updatedAt;
  if (tempTurn.updatedAt !== expectedUpdatedAt) {
    throw new ApiError(409, 'The temporary response changed before it could be continued. Reload and try again.');
  }
  const selectedSet = tempTurn.chatTurnSets.find((candidate) => candidate.setNo === setNo);
  if (!selectedSet) throw new ApiError(404, `Temporary response set ${setNo} not found.`);
  if (selectedSet.response.generationStatus !== 'length_limited') {
    throw new ApiError(409, 'Only a length-limited temporary response can be continued.');
  }
  const accessTurn = createBasicChatTurn({
    sessionId: tempTurn.sessionId,
    sequence: tempTurn.sequence,
    userId: tempTurn.userId,
    request: selectedSet.request,
    response: selectedSet.response,
  });
  if (characterInfo.characterId !== accessTurn.characterId) throw new ApiError(403, 'Character context mismatch.');
  await assertChatTurnVisibility(accessTurn);
  const timeoutSignal = AbortSignal.timeout(ABORT_TIMEOUT * 1_000);
  const operationSignal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  const timing = options.timing ?? createTtftTimer(options.correlationId);
  let generatedResponse: ChatMessage;
  if (options.replayResult) {
    generatedResponse = options.replayResult.response;
    if (generatedResponse.continuedFromUpdatedAt !== expectedUpdatedAt) {
      throw new ApiError(409, 'Saved continuation receipt does not match this source version.');
    }
  } else {
    const userConversation = parseEntriesToConversation(selectedSet.request.entries);
    const partialResponse = parseEntriesToConversation(selectedSet.response.entries);
    const langCode = detectLanguage(userConversation);
    let recalledMemories: MemoryResponse = {
      langCode,
      shortTermHistory: recentChatTurns,
      longTermHistory: [],
      relevantLore: [],
      relevantHistory: [],
      factualRecapSummary: '',
      relationshipRecapSummary: '',
    };

    options.onStatus?.('retrieving');
    recalledMemories = await recallMemoriesPreservingRecentTurns(recalledMemories, () =>
      memoryEngine.recallRelevantMemories(
        tempTurn.sessionId,
        userConversation,
        tempTurn.userId,
        recentChatTurns,
        characterInfo,
        profileInfo,
        langCode,
        aiModelInfo.model,
        undefined,
        timing,
        undefined,
        operationSignal,
      ),
    );

    await assertChatTurnVisibility(accessTurn);
    options.onStatus?.('generating');
    const continuation = await personaEngine.continueResponse(
      recalledMemories,
      characterInfo,
      profileInfo,
      userConversation,
      partialResponse,
      aiModelInfo,
      {
        signal: operationSignal,
        adultContentEnabled: options.adultContentEnabled,
        onDelta: options.onDelta,
        timing,
        trackerDefinition: options.trackerDefinition,
      },
    );
    const mergedResponse = mergeResponseContinuation(partialResponse, continuation.response);
    const entries = sanitizeLlmResponse(mergedResponse);
    if (!entries.length) throw new ApiError(502, 'The continued response was empty.');

    generatedResponse = {
      ...selectedSet.response,
      entries,
      emotion: continuation.emotion,
      generationStatus: continuation.generationStatus ?? 'complete',
      updatedAt: new Date().toISOString(),
      ...(options.continuationId ? { continuationId: options.continuationId } : {}),
      continuedFromUpdatedAt: expectedUpdatedAt,
    };
    if (options.trackerDefinition) {
      generatedResponse.tracker = preserveUnavailableTrackerSeeds(
        buildGeneratedTracker(
          options.trackerDefinition,
          characterInfo.showName,
          profileInfo.showName,
          continuation.trackerValues,
        ),
        selectedSet.response.tracker,
      );
    } else if (options.trackerUnavailable && generatedResponse.tracker) {
      generatedResponse.tracker = { ...generatedResponse.tracker, status: 'unavailable' };
    }
    await options.persistGeneratedResult?.({ response: generatedResponse });
  }
  selectedSet.response = generatedResponse;
  const now = new Date().toISOString();
  tempTurn.updatedAt = now;
  await assertChatTurnVisibility(accessTurn);
  options.onStatus?.('saving');
  tempTurn.updatedAt = (
    await tempStore.saveTempChatTurn(tempTurn, { expectedUpdatedAt, generatedSetNo: setNo })
  ).updatedAt;
  return tempTurn;
};

/**
 * [HELPER] Retrieves an existing TempChatTurn or creates a new one if it doesn't exist.
 * This function now uses error handling to manage the control flow.
 * @private
 */
const _getOrCreateTempTurn = async (sessionId: string, sequence: number, userId: string): Promise<TempChatTurn> => {
  try {
    // 1. Attempt to fetch the TempChatTurn.
    // getTempChatTurn will now throw an ApiError with status 404 if not found.
    const response = await tempStore.getTempChatTurn(sessionId, sequence);
    flowLogger.info('orchestrationService', 'tempTurn.found', { sessionId, turn: sequence });
    // Assuming the response object contains the turn, e.g., { tempChatTurn: ... }
    return response.tempChatTurn;
  } catch (error: any) {
    // 2. Check if the error is the specific "Not Found" error.
    if (error instanceof ApiError && error.status === 404) {
      // 3. If it is a 404, the turn doesn't exist. Create a new one.
      flowLogger.info('orchestrationService', 'tempTurn.create', { sessionId, turn: sequence });
      const now = new Date().toISOString();
      const newTurn: TempChatTurn = {
        userId,
        tempTurnId: buildTempChatTurnId(sessionId, sequence),
        sessionId,
        sequence,
        chatTurnSets: [],
        type: METADATA_TYPES.TEMP,
        createdAt: now,
        updatedAt: now,
        setCount: 0,
        fixedSetNo: -1,
      };
      newTurn.updatedAt = (await tempStore.saveTempChatTurn(newTurn, { createOnly: true })).updatedAt;
      return newTurn;
    } else {
      // 4. For any other error (e.g., 500), re-throw it to be handled by the caller.
      flowLogger.error('orchestrationService', 'tempTurn.lookup.failed', {
        sessionId,
        turn: sequence,
        ...serializeError(error),
      });
      throw error;
    }
  }
};
// In src/server/services/orchestrationService.ts

/**
 * [HELPER] Keeps one temp turn to one request.
 *
 * A temp turn models one request with several candidate responses; `fixedSetNo` later picks one
 * response for that one request. Two *different* requests sharing a turn is a state the model
 * cannot express - finalizing it keeps whichever set is picked and silently drops the other.
 *
 * - A reroll claiming to reuse a request it does not match is refused before any generation is
 *   paid for: the client sent something other than what the turn stores.
 * - A new message arriving on an occupied slot is the next conversation turn, not a candidate
 *   for the stored one - the client derives its sequence from finalized turns alone, so the
 *   shape occurs legitimately while a turn is still being finalized. Appending it as an extra
 *   set is what registered the same question twice in the demo: the streamed response landed
 *   as setNo 3 of a stale turn while finalization fixed the stale set as the turn. The turn is
 *   therefore reset, and the incoming message becomes its only request.
 *
 * Exported for tests; nothing outside this module calls it.
 */
export const reconcileTempTurnRequest = (
  tempTurn: TempChatTurn,
  userConversation: string,
  intent: ReceiveBotResponseIntent,
  logger?: OperationLogger,
  actionKind?: 'continue',
): 'generate' | 'reuse' => {
  if (tempTurn.chatTurnSets.length === 0) return 'generate';
  const matchingRequest = tempTurn.chatTurnSets
    .map((set) => set.request)
    .some((stored) => {
      if ((stored.actionKind === 'continue') !== (actionKind === 'continue')) return false;
      return actionKind === 'continue'
        ? true
        : parseEntriesToConversation(stored.entries).trim() === userConversation.trim();
    });
  if (matchingRequest) {
    // A reroll deliberately requests another candidate; a new request on the same sequence
    // can only be a retry after its streamed completion was lost.
    return intent === 'new' ? 'reuse' : 'generate';
  }

  if (intent === 'reroll') {
    throw new ApiError(
      409,
      `[Orchestrator] Reroll for turn ${tempTurn.sequence} of session ${tempTurn.sessionId} does not match the request already stored on that turn.`,
      'This message changed since it was sent. Reload the conversation and try again.',
    );
  }

  logger?.warn('tempTurn.requestMismatch', {
    existingSetCount: tempTurn.setCount,
    fixedSetNo: tempTurn.fixedSetNo,
    action: 'reset',
  });
  tempTurn.chatTurnSets = [];
  tempTurn.setCount = 0;
  tempTurn.fixedSetNo = -1;
  return 'generate';
};

/**
 * [HELPER] Generates a new AI response and adds it to the temp turn's options.
 * This is the core business logic for a single response generation.F
 * @private
 */
async function _generateAndAppendResponse(
  tempTurn: TempChatTurn,
  userConversation: string,
  characterInfo: CharacterInfo,
  profileInfo: ProfileInfo,
  aiModelInfo: AiModelInfo,
  recentChatTurns: ChatTurn[],
  options: {
    signal?: AbortSignal;
    adultContentEnabled?: boolean;
    onStatus?: (stage: ChatGenerationStage) => void;
    onDelta?: (delta: string) => void;
    logger?: OperationLogger;
    timing?: TtftTimer;
    actionKind?: 'continue';
    generationId?: string;
    generationMemo?: string;
    generationFingerprint?: string;
    trackerDefinition?: TrackerDefinition;
  },
): Promise<TempChatTurn> {
  // 1. Recall relevant memories for context.
  const continueGrounding = getContinueGrounding(recentChatTurns, characterInfo.firstMessage || '');
  const sceneQuery = options.actionKind === 'continue' ? continueGrounding.sceneQuery : userConversation;
  const langCode = detectLanguage(
    options.actionKind === 'continue' ? continueGrounding.languageSample : userConversation,
  );
  // 1. Initialize with a default, empty memory context.
  let recalledMemories: MemoryResponse = {
    langCode,
    shortTermHistory: recentChatTurns,
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
    factualRecapSummary: '',
    relationshipRecapSummary: '',
  };

  options.onStatus?.('retrieving');
  options.logger?.checkpoint('memoryRecall.start', { recentTurnCount: recentChatTurns.length });
  let recallFailed = false;
  if (options.actionKind !== 'continue' || sceneQuery.trim())
    recalledMemories = await recallMemoriesPreservingRecentTurns(
      recalledMemories,
      () =>
        memoryEngine.recallRelevantMemories(
          tempTurn.sessionId,
          sceneQuery,
          tempTurn.userId,
          recentChatTurns,
          characterInfo,
          profileInfo,
          langCode,
          aiModelInfo.model,
          undefined,
          options.timing,
          undefined,
          options.signal,
        ),
      (error) => {
        recallFailed = true;
        options.logger?.warn('memoryRecall.failed', serializeError(error));
      },
    );
  if (recallFailed) {
    options.logger?.checkpoint('memoryRecall.fallback', { recentTurnCount: recentChatTurns.length });
  } else {
    options.logger?.checkpoint('memoryRecall.complete', {
      shortTermCount: recalledMemories.shortTermHistory.length,
      longTermCount: recalledMemories.longTermHistory.length,
      loreCount: recalledMemories.relevantLore.length,
      historyCount: recalledMemories.relevantHistory.length,
      hasFactualRecap: Boolean(recalledMemories.factualRecapSummary),
      hasRelationshipRecap: Boolean(recalledMemories.relationshipRecapSummary),
    });
  }

  // 2. Generate the new persona response.
  options.onStatus?.('generating');
  options.logger?.checkpoint('personaGeneration.start');
  const personaResponse = await personaEngine.generateResponse(
    recalledMemories,
    characterInfo,
    profileInfo,
    userConversation,
    aiModelInfo,
    {
      signal: options.signal,
      adultContentEnabled: options.adultContentEnabled,
      onDelta: options.onDelta,
      timing: options.timing,
      trackerDefinition: options.trackerDefinition,
      ...(options.generationMemo || options.actionKind === 'continue'
        ? {
            serverInstruction: [
              ...(options.actionKind === 'continue'
                ? [
                    recalledMemories.langCode === 'kor'
                      ? '이전 확정 장면을 자연스럽게 이어서 서술하세요. 캐릭터의 기존 말투와 언어 패턴을 유지하고, 앞선 응답을 반복하거나 사용자의 새로운 행동·대사를 만들지 마세요.'
                      : 'Continue the latest finalized scene naturally. Preserve the character’s established voice and language pattern. Do not repeat the previous response or invent a new user action or dialogue.',
                  ]
                : []),
              ...(options.generationMemo
                ? [
                    `Generation-only instruction for this response; it is not dialogue, evidence, or story fact. Follow only when consistent with the request and character.\n${options.generationMemo}`,
                  ]
                : []),
            ].join('\n\n'),
          }
        : {}),
    },
  );
  options.logger?.checkpoint('personaGeneration.complete', { emotion: personaResponse.emotion });

  const botChatEntries = sanitizeLlmResponse(personaResponse.response);
  // 3. Create the new bot response message.
  const request = buildChatMessage(
    options.actionKind === 'continue' ? 'system' : 'user',
    tempTurn.sequence,
    options.actionKind === 'continue' ? 'Server action' : profileInfo.showName,
    options.actionKind === 'continue' ? '' : userConversation,
    tempTurn.sessionId,
    undefined,
    undefined,
    undefined,
    options.actionKind,
  );
  const response = buildChatMessage(
    'assistant',
    tempTurn.sequence,
    characterInfo.showName,
    parseEntriesToConversation(botChatEntries),
    tempTurn.sessionId,
    personaResponse.emotion,
    aiModelInfo.model,
    personaResponse.generationStatus,
  );
  if (options.trackerDefinition) {
    response.tracker = buildGeneratedTracker(
      options.trackerDefinition,
      characterInfo.showName,
      profileInfo.showName,
      personaResponse.trackerValues,
    );
  }
  const newChatTurnSet: ChatMessageSet = { request, response, setNo: tempTurn.chatTurnSets.length };
  if (options.generationId) response.generationId = options.generationId;
  if (options.generationFingerprint) response.generationFingerprint = options.generationFingerprint;

  // 4. Append the new response to the options array and update the timestamp.
  tempTurn.chatTurnSets.push(newChatTurnSet);
  tempTurn.setCount = tempTurn.chatTurnSets.length;
  tempTurn.updatedAt = new Date().toISOString();

  return tempTurn;
}
