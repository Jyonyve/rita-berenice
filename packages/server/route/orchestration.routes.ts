// src/server/routes/orchestration.routes.ts

import express, { type Request, type Response, type Router } from 'express';
import { verifySession } from 'supertokens-node/recipe/session/framework/express';
import type { SessionRequest } from 'supertokens-node/framework/express';
import { RESOURCES } from '../db/resource.type.js';
import { asyncHandler, genRoutePattern, validateServiceId } from '../util/routeHelpers.js';
import {
  TempChatTurnCdo,
  TempChatTurn,
  ChatTurn,
  ChatTurnCdo,
  ApiError,
  ApiKeyError,
} from '@rita-berenice/shared/domain';
import {
  continueTempResponse,
  continueTempResponseIdempotently,
  createContinuationReceiptStore,
  receiveBotResponse,
  finalizeChatTurn,
} from '../service/orchestrationService.js';
import { createTtftTimer, resolveCorrelationId, type TtftTimer } from '../util/ttftTimingUtils.js';
import { RITA_CORRELATION_HEADER, getTrackerPreset } from '@rita-berenice/shared/config';
import {
  ChatTurnCdoSchema,
  ContinueTempResponseBodySchema,
  ReceiveBotResponseBodySchema,
} from '../util/schemaUtils.js';
import { sessionStore } from '../store/sessionStore.js';
import { characterStore } from '../store/characterStore.js';
import { profileStore } from '../store/profileStore.js';
import { chatStore } from '../store/chatStore.js';
import z from 'zod';
import {
  ContinueTempResponseRequest,
  ReceiveBotResponseIntent,
  ReceiveBotResponseStreamEvent,
} from '@rita-berenice/shared/api';
import { finalizationJobService } from '../service/finalizationJobService.js';
import { modelCatalogService } from '../service/modelCatalogService.js';
import { getSessionUserId } from '../util/authUtils.js';
import { tempStore } from '../store/tempStore.js';
import { withDatabaseJobLock } from '../db/postgresClient.js';
import { bindFinalizationToStoredTurn, bindFinalizationToTempCandidate } from '../util/trackerFinalizationUtils.js';

const withTurnGenerationLock = <T>(sessionId: string, sequence: number, operation: () => Promise<T>): Promise<T> =>
  withDatabaseJobLock(`chat-generation:${sessionId}:${sequence}`, operation);

const router: Router = express.Router();

const parseRequestBody = <T>(schema: z.ZodSchema<T>, body: unknown): T => {
  const result = schema.safeParse(body);
  if (result.success) {
    return result.data;
  }

  throw new ApiError(400, 'Invalid orchestration request body.', 'The chat request payload is malformed.', {
    issues: result.error.flatten(),
  });
};

// Define a type for the complex request body for clarity
interface ReceiveBotResponseBody {
  sessionId: string;
  sequence: number;
  entries?: { type: 'dialogue' | 'action'; prompt: string }[];
  modelName: string;
  intent?: ReceiveBotResponseIntent;
  actionKind?: 'continue';
  sourceSetNo?: number;
  expectedUpdatedAt?: string;
  editReroll?: {
    intent: 'reroll';
    sourceSetNo: number;
    expectedUpdatedAt: string;
    request: { actionKind: 'continue' } | { entries: { type: 'dialogue' | 'action'; prompt: string }[] };
    memo?: string;
  };
}

const getOwnedSession = async (sessionId: string, userId: string) => {
  const sessionInfo = (await sessionStore.getSession(sessionId)).sessionInfo;
  if (!sessionInfo || sessionInfo.userId !== userId) {
    throw new ApiError(403, 'Session access denied.', 'This chat session does not belong to you.');
  }
  return sessionInfo;
};

const bindFinalizationTracker = async (input: ChatTurnCdo, userId: string): Promise<ChatTurnCdo> => {
  const storedTurn = (await chatStore.getChatTurnBySequence(input.sessionId, input.sequence)).chatTurns[0];
  if (storedTurn) {
    const boundStored = bindFinalizationToStoredTurn(input, storedTurn);
    if (boundStored) return boundStored;
  }
  const tempTurn = await tempStore.getTempChatTurn(input.sessionId, input.sequence).then(
    (response) => response.tempChatTurn,
    (error: unknown) => {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    },
  );
  if (!tempTurn) {
    if (input.tempSetNo !== undefined || input.response.tracker)
      throw new ApiError(409, 'The selected temporary response is unavailable. Reload before finalizing.');
    const { tempSetNo: _tempSetNo, ...finalizationInput } = input;
    return finalizationInput;
  }
  if (tempTurn.userId !== userId) throw new ApiError(403, 'Temporary response belongs to another user.');
  return bindFinalizationToTempCandidate(input, tempTurn.chatTurnSets);
};

const resolveReceiveBotResponseContext = async (body: ReceiveBotResponseBody, userId: string) => {
  const { sessionId, sequence, modelName } = body;
  const entries =
    body.editReroll?.request && 'entries' in body.editReroll.request
      ? body.editReroll.request.entries
      : (body.entries ?? []);
  const actionKind = body.editReroll
    ? 'actionKind' in body.editReroll.request
      ? 'continue'
      : undefined
    : body.actionKind;
  validateServiceId(sessionId, RESOURCES.CHAT);
  const sessionInfo = await getOwnedSession(sessionId, userId);
  if (!sessionInfo.profileId) {
    throw new ApiError(409, 'Session profile is not initialized.', 'Select a profile before sending a message.');
  }

  const { characterInfo } = await characterStore.getVisibleCharacter(sessionInfo.characterId, userId);
  const [profileResponse, chatResponse] = await Promise.all([
    profileStore.getProfile(sessionInfo.profileId),
    chatStore.getRecentChatTurns(sessionId),
  ]);
  const profileInfo = profileResponse.profileInfo;
  if (!characterInfo || !profileInfo) {
    throw new ApiError(404, 'Chat context not found.', 'Character or profile data is missing.');
  }
  if (profileInfo.userId !== userId || profileInfo.sessionId !== sessionId) {
    throw new ApiError(403, 'Profile access denied.', 'The session profile is invalid.');
  }

  const tempChatTurnCdo: TempChatTurnCdo = {
    sessionId,
    sequence,
    userId,
    inputJsonString: JSON.stringify(entries),
  };
  const aiModelInfo = await modelCatalogService.resolveAiModelInfo(modelName);
  const recentChatTurns = chatResponse.chatTurns;

  return {
    sessionId,
    sequence,
    intent: body.editReroll?.intent ?? body.intent,
    actionKind,
    sourceSetNo: body.editReroll?.sourceSetNo ?? body.sourceSetNo,
    expectedUpdatedAt: body.editReroll?.expectedUpdatedAt ?? body.expectedUpdatedAt,
    generationMemo: body.editReroll?.memo,
    editReroll: Boolean(body.editReroll),
    adultContentEnabled: sessionInfo.contentPolicy === 'adult',
    trackerDefinition: sessionInfo.trackerPresetId ? getTrackerPreset(sessionInfo.trackerPresetId) : undefined,
    tempChatTurnCdo,
    characterInfo,
    profileInfo,
    aiModelInfo,
    recentChatTurns,
  };
};

const writeStreamEvent = (res: Response, event: ReceiveBotResponseStreamEvent): void => {
  res.write(`${JSON.stringify(event)}\n`);
  (res as Response & { flush?: () => void }).flush?.();
};

/**
 * Wraps NDJSON writes so the first server-side bytes and the first delta bytes are
 * timestamped on the shared TTFT timer without changing event order or content.
 */
const createTimedStreamWriter = (
  res: Response,
  timing: TtftTimer,
): ((event: ReceiveBotResponseStreamEvent) => void) => {
  let markedFirstWrite = false;
  let markedFirstDelta = false;
  return (event) => {
    if (!markedFirstWrite) {
      markedFirstWrite = true;
      timing.mark('stream.firstServerWrite');
    }
    if (!markedFirstDelta && event.type === 'delta') {
      markedFirstDelta = true;
      timing.mark('stream.firstDeltaWrite', { deltaLength: event.text.length });
    }
    writeStreamEvent(res, event);
  };
};

/**
 * POST /api/orchestration/handle-chat-request
 * The main endpoint for handling a new user chat message. This orchestrates fetching
 * context, generating a new response option, and saving it to the temporary chat turn.
 */
router.post(
  genRoutePattern('receiveBotResponse'),
  verifySession(),
  asyncHandler(
    async (
      req: SessionRequest & Request<object, TempChatTurn, ReceiveBotResponseBody>,
      res: Response,
    ): Promise<void> => {
      const parsedBody = parseRequestBody(ReceiveBotResponseBodySchema, req.body) as unknown as ReceiveBotResponseBody;
      // Echoed so non-stream clients can also join client/server observations on one key.
      res.setHeader(RITA_CORRELATION_HEADER, resolveCorrelationId(req.get(RITA_CORRELATION_HEADER)));
      const userId = getSessionUserId(req);
      const context = await resolveReceiveBotResponseContext(parsedBody, userId);

      // Call the main orchestration service function with the unpacked request body
      const response = await withTurnGenerationLock(context.sessionId, context.sequence, () =>
        receiveBotResponse(
          context.tempChatTurnCdo,
          context.characterInfo,
          context.profileInfo,
          context.aiModelInfo,
          context.recentChatTurns,
          {
            adultContentEnabled: context.adultContentEnabled,
            intent: context.intent,
            actionKind: context.actionKind,
            sourceSetNo: context.sourceSetNo,
            expectedUpdatedAt: context.expectedUpdatedAt,
            generationMemo: context.generationMemo,
            editReroll: context.editReroll,
            trackerDefinition: context.trackerDefinition,
          },
        ),
      );

      res.status(200).json(response);
    },
  ),
);

router.post(
  genRoutePattern('receiveBotResponseStream'),
  verifySession(),
  asyncHandler(
    async (req: SessionRequest & Request<object, void, ReceiveBotResponseBody>, res: Response): Promise<void> => {
      const parsedBody = parseRequestBody(ReceiveBotResponseBodySchema, req.body) as unknown as ReceiveBotResponseBody;
      const correlationId = resolveCorrelationId(req.get(RITA_CORRELATION_HEADER));
      const timing = createTtftTimer(correlationId);
      timing.mark('request.received', { sequence: parsedBody.sequence });
      const userId = getSessionUserId(req);
      const context = await resolveReceiveBotResponseContext(parsedBody, userId);
      timing.mark('auth.prelookup.complete', { recentTurnCount: context.recentChatTurns.length });

      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader(RITA_CORRELATION_HEADER, correlationId);
      res.flushHeaders();
      const timedWrite = createTimedStreamWriter(res, timing);

      const disconnectController = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          disconnectController.abort(new Error('The client disconnected.'));
        }
      });

      try {
        const tempChatTurn = await withTurnGenerationLock(parsedBody.sessionId, parsedBody.sequence, () =>
          receiveBotResponse(
            context.tempChatTurnCdo,
            context.characterInfo,
            context.profileInfo,
            context.aiModelInfo,
            context.recentChatTurns,
            {
              adultContentEnabled: context.adultContentEnabled,
              intent: context.intent,
              actionKind: context.actionKind,
              sourceSetNo: context.sourceSetNo,
              expectedUpdatedAt: context.expectedUpdatedAt,
              generationMemo: context.generationMemo,
              editReroll: context.editReroll,
              trackerDefinition: context.trackerDefinition,
              signal: disconnectController.signal,
              onStatus: (stage) => timedWrite({ type: 'status', stage }),
              onDelta: (text) => timedWrite({ type: 'delta', text }),
              correlationId,
              timing,
            },
          ),
        );
        timedWrite({ type: 'complete', data: tempChatTurn });
      } catch (error: unknown) {
        if (!disconnectController.signal.aborted) {
          const apiError =
            error instanceof ApiError
              ? error
              : new ApiError(
                  500,
                  error instanceof Error ? error.message : 'Unknown streaming error',
                  'The character response could not be generated.',
                );
          timedWrite({
            type: 'error',
            message: apiError.message,
            clientMessage: apiError.clientMessage,
            // Forwarded so the client can react to an actionable failure - a missing or
            // rejected API key - instead of only printing the text.
            ...(apiError instanceof ApiKeyError ? { code: apiError.code, keyType: apiError.keyType } : {}),
          });
        }
      } finally {
        timing.mark('stream.complete');
        timing.logSummary('orchestration.routes', 'receiveBotResponseStream');
        res.end();
      }
    },
  ),
);

router.post(
  genRoutePattern('continueTempResponseStream'),
  verifySession(),
  asyncHandler(
    async (req: SessionRequest & Request<object, void, ContinueTempResponseRequest>, res: Response): Promise<void> => {
      const body = parseRequestBody(ContinueTempResponseBodySchema, req.body);
      validateServiceId(body.sessionId, RESOURCES.CHAT);
      const correlationId = resolveCorrelationId(req.get(RITA_CORRELATION_HEADER));
      const timing = createTtftTimer(correlationId);
      timing.mark('request.received', { sequence: body.sequence, setNo: body.setNo });
      const userId = getSessionUserId(req);
      const sessionInfo = await getOwnedSession(body.sessionId, userId);
      if (!sessionInfo.profileId) {
        throw new ApiError(409, 'Session profile is not initialized.', 'Select a profile before continuing.');
      }

      const { characterInfo } = await characterStore.getVisibleCharacter(sessionInfo.characterId, userId);
      if (!characterInfo) throw new ApiError(404, 'Chat context not found.');

      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader(RITA_CORRELATION_HEADER, correlationId);
      res.flushHeaders();
      const timedWrite = createTimedStreamWriter(res, timing);

      const disconnectController = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) disconnectController.abort(new Error('The client disconnected.'));
      });

      try {
        timedWrite({ type: 'status', stage: 'preparing' });
        const continuedTurn = await continueTempResponseIdempotently(
          { ...body, userId },
          {
            runExclusive: withDatabaseJobLock,
            receipt: createContinuationReceiptStore({ ...body, userId }),
            load: async () => {
              const turn = (await tempStore.getTempChatTurn(body.sessionId, body.sequence)).tempChatTurn;
              if (!turn || turn.userId !== userId) throw new ApiError(404, 'Temporary chat turn not found.');
              return turn;
            },
            prepare: async (tempTurn) => {
              const selectedSet = tempTurn.chatTurnSets.find((candidate) => candidate.setNo === body.setNo);
              if (!selectedSet?.response.model) throw new ApiError(409, 'The original response model is unavailable.');
              const trackerRef = selectedSet.response.tracker?.preset;
              const continuationTracker = trackerRef ? getTrackerPreset(trackerRef.id, trackerRef.version) : undefined;
              const [profileResponse, chatResponse, aiModelInfo] = await Promise.all([
                profileStore.getProfile(sessionInfo.profileId),
                chatStore.getRecentChatTurns(body.sessionId),
                modelCatalogService.resolveAiModelInfo(selectedSet.response.model),
              ]);
              const profileInfo = profileResponse.profileInfo;
              if (!profileInfo) throw new ApiError(404, 'Chat context not found.');
              if (profileInfo.userId !== userId || profileInfo.sessionId !== body.sessionId) {
                throw new ApiError(403, 'Profile access denied.');
              }
              timing.mark('auth.prelookup.complete', { recentTurnCount: chatResponse.chatTurns.length });
              return {
                profileInfo,
                recentChatTurns: chatResponse.chatTurns,
                aiModelInfo,
                continuationTracker,
                trackerUnavailable: Boolean(trackerRef && !continuationTracker),
              };
            },
            execute: async (tempTurn, replayResult, persistResult, prepared) => {
              if (!prepared) throw new ApiError(500, 'Continuation preparation context is missing.');
              return continueTempResponse(
                tempTurn,
                body.setNo,
                characterInfo,
                prepared.profileInfo,
                prepared.aiModelInfo,
                prepared.recentChatTurns,
                {
                  adultContentEnabled: sessionInfo.contentPolicy === 'adult',
                  signal: disconnectController.signal,
                  onStatus: (stage) => timedWrite({ type: 'status', stage }),
                  onDelta: (text) => timedWrite({ type: 'delta', text }),
                  correlationId,
                  timing,
                  trackerDefinition: prepared.continuationTracker,
                  trackerUnavailable: prepared.trackerUnavailable,
                  continuationId: body.continuationId,
                  expectedUpdatedAt: body.expectedUpdatedAt,
                  ...(replayResult ? { replayResult } : {}),
                  ...(persistResult ? { persistGeneratedResult: persistResult } : {}),
                },
              );
            },
          },
        );
        timedWrite({ type: 'complete', data: continuedTurn });
      } catch (error: unknown) {
        if (!disconnectController.signal.aborted) {
          const apiError =
            error instanceof ApiError
              ? error
              : new ApiError(
                  500,
                  error instanceof Error ? error.message : 'Unknown continuation error',
                  'The character response could not be continued.',
                );
          timedWrite({
            type: 'error',
            message: apiError.message,
            clientMessage: apiError.clientMessage,
            ...(apiError instanceof ApiKeyError ? { code: apiError.code, keyType: apiError.keyType } : {}),
          });
        }
      } finally {
        timing.mark('stream.complete');
        timing.logSummary('orchestration.routes', 'continueTempResponseStream');
        res.end();
      }
    },
  ),
);

router.post(
  genRoutePattern('enqueueFinalization'),
  verifySession(),
  asyncHandler(async (req: SessionRequest & Request<object, void, ChatTurnCdo>, res: Response): Promise<void> => {
    const parsedCdo = parseRequestBody(ChatTurnCdoSchema, req.body) as ChatTurnCdo;
    validateServiceId(parsedCdo.sessionId, RESOURCES.CHAT);
    const userId = getSessionUserId(req);
    await getOwnedSession(parsedCdo.sessionId, userId);
    const chatTurnCdo = await bindFinalizationTracker(parsedCdo, userId);
    chatTurnCdo.userId = userId;

    const response = await finalizationJobService.enqueue(chatTurnCdo);
    res.status(202).json(response);
  }),
);

router.get(
  genRoutePattern('getFinalizationJob', ['sessionId', 'sequence']),
  verifySession(),
  asyncHandler(async (req: SessionRequest, res: Response): Promise<void> => {
    const { sessionId, sequence: sequenceParam } = req.params;
    validateServiceId(sessionId, RESOURCES.CHAT);
    const sequence = Number(sequenceParam);
    if (!Number.isInteger(sequence) || sequence < 0) {
      throw new ApiError(400, 'Invalid finalization job sequence.');
    }

    const userId = getSessionUserId(req);
    await getOwnedSession(sessionId, userId);
    const job = await finalizationJobService.get(sessionId, sequence);
    if (!job) {
      throw new ApiError(404, 'Finalization job not found.');
    }
    res.status(200).json(job);
  }),
);

/**
 * POST /api/orchestration/finalize-chat-turn
 * Finalizes a temporary chat turn by enriching its metadata via LLM and storing it
 * as a permanent ChatTurn in the main chat history.
 */
router.post(
  genRoutePattern('finalizeChatTurn'),
  verifySession(),
  asyncHandler(async (req: SessionRequest & Request<object, ChatTurn, ChatTurnCdo>, res: Response): Promise<void> => {
    const parsedCdo = parseRequestBody(ChatTurnCdoSchema, req.body) as ChatTurnCdo;
    validateServiceId(parsedCdo.sessionId, RESOURCES.CHAT);
    const userId = getSessionUserId(req);
    await getOwnedSession(parsedCdo.sessionId, userId);
    const chatTurnCdo = await bindFinalizationTracker(parsedCdo, userId);
    chatTurnCdo.userId = userId;

    // Call the finalization service function
    const enrichedChatTurn = await finalizeChatTurn(chatTurnCdo);

    res.status(200).json(enrichedChatTurn);
  }),
);
export default router;
