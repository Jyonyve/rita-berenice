// src/server/routes/chat.routes.ts

import express, { type Request, type Response, type Router } from 'express';
import { isDeepStrictEqual } from 'node:util';
import { verifySession } from 'supertokens-node/recipe/session/framework/express';
import { chatStore } from '../store/chatStore.js';
import { tempStore } from '../store/tempStore.js';
import { RESOURCES } from '../db/resource.type.js';
import {
  asyncHandler,
  genRoutePattern,
  validateRequestData,
  validateSequenceRule,
  validateServiceId,
} from '../util/routeHelpers.js';
import { ApiError, ChatTurn, ChatTurnCdo } from '@rita-berenice/shared/domain';
import { buildChatTurnId, createBasicChatTurn } from '@rita-berenice/shared/util';
import { assertOwnedSession, getSessionUserId } from '../util/authUtils.js';
import { ChatTurnCdoSchema, UpdateChatTurnBodySchema } from '../util/schemaUtils.js';
import {
  findHistoricalTrackerRepairReference,
  hasUnchangedNarrativeEntries,
  preserveTrackerAfterEdit,
} from '../util/trackerEditUtils.js';

const router: Router = express.Router();
router.use(verifySession());
const collectionType = RESOURCES.CHAT;

// --- Fixed Chat Turn Operations ---

/**
 * POST /api/chat/store-chat-turn
 * Stores a finalized ChatTurn, including its request and response messages, into the permanent CHAT collection.
 * This is typically called after a user has selected a response from a set of generated options.
 * @param {ChatTurn} req.body - The complete ChatTurn object to be stored.
 * @returns {string} A JSON string of the stored ChatTurn.
 */
router.post(
  genRoutePattern('storeChatTurn'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const parsed = ChatTurnCdoSchema.safeParse({ ...req.body, userId: getSessionUserId(req) });
    if (!parsed.success) throw new ApiError(400, 'Invalid chat turn.', undefined, parsed.error.flatten());
    const session = await assertOwnedSession(req, parsed.data.sessionId);
    const turn = createBasicChatTurn({
      ...parsed.data,
      characterId: session.characterId,
      profileId: session.profileId,
    } as unknown as ChatTurnCdo);
    const response = await chatStore.storeChatTurn(turn, { insertOnly: true });
    res.status(201).json(response);
  }),
);

router.get(
  genRoutePattern('getRecentDisplayTurns', ['sessionId']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const session = await assertOwnedSession(req, req.params.sessionId);
    res.set('Cache-Control', 'private, no-store');
    res
      .status(200)
      .json(
        await chatStore.getDisplayTurnsBeforeSequence(
          req.params.sessionId,
          undefined,
          undefined,
          session.trackerPresetId,
        ),
      );
  }),
);

router.get(
  genRoutePattern('getDisplayTurnsBeforeSequence', ['sessionId', 'beforeSequence']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { sessionId, beforeSequence } = req.params;
    const before = Number(beforeSequence);
    if (!Number.isSafeInteger(before) || before < 0 || before > 2147483647)
      throw new ApiError(400, 'Invalid history cursor.');
    const session = await assertOwnedSession(req, sessionId);
    res.set('Cache-Control', 'private, no-store');
    res
      .status(200)
      .json(await chatStore.getDisplayTurnsBeforeSequence(sessionId, before, undefined, session.trackerPresetId));
  }),
);

router.get(
  genRoutePattern('getAllChatTurns', ['sessionId']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { sessionId } = req.params;
    validateServiceId(sessionId, collectionType);
    validateRequestData(req.params, 'params', ['sessionId']);
    await assertOwnedSession(req, sessionId);

    const response = await chatStore.getAllChatTurns(sessionId);
    res.status(200).json(response);
  }),
);

/**
 * GET /api/chat/get-chat-turns/:sessionId
 * Retrieves previous chat turns for a session, used for loading history.
 * @param {string} sessionId - The session ID to fetch turns for.
 * @returns {ChatResponse} An object containing the list of chat turns.
 */
router.get(
  genRoutePattern('getAllDisplayTurns', ['sessionId']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { sessionId } = req.params;
    validateServiceId(sessionId, collectionType);
    const session = await assertOwnedSession(req, sessionId);

    const response = await chatStore.getAllDisplayTurns(sessionId, session.trackerPresetId);
    // These are private, mutable conversation records. Express otherwise emits an ETag and a
    // conditional browser request can return 304, which Axios/React Query does not treat as a
    // fresh successful JSON response. Never cache this authenticated API payload.
    res.set('Cache-Control', 'private, no-store');
    res.status(200).json(response);
  }),
);

/**
 * GET /api/chat/get-chat-turn-by-sequence/:sessionId/:sequence
 * Retrieves a single, specific chat turn by its sequence number.
 * @param {string} sessionId - The session ID of the turn.
 * @param {number} sequence - The sequence number of the turn.
 * @returns {ChatTurn} An object containing the single chat turn.
 */
router.get(
  genRoutePattern('getChatTurnBySequence', ['sessionId', 'sequence']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { sessionId, sequence: sequenceParam } = req.params;
    validateServiceId(sessionId, collectionType);
    validateRequestData(req.params, 'params', ['sequence'], [validateSequenceRule('sequence')]);
    await assertOwnedSession(req, sessionId);
    const sequence = parseInt(sequenceParam, 10);

    const response = await chatStore.getChatTurnBySequence(sessionId, sequence);
    res.status(200).json(response);
  }),
);

/**
 * PATCH /api/chat/update-chat-turn/:sessionId/:sequence
 * Edits an already-finalized turn's request and/or response content in place.
 * Always re-enqueues the turn's embedding, since editing the message text changes the
 * document the embedding's contentHash is derived from.
 * @param {string} sessionId - The session ID of the turn.
 * @param {number} sequence - The sequence number of the turn.
 * @param {object} req.body - { request?: ChatMessage, response?: ChatMessage }
 * @returns {object} The updated turn's chatTurnId.
 */
router.patch(
  genRoutePattern('updateChatTurn', ['sessionId', 'sequence']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { sessionId, sequence: sequenceParam } = req.params;
    validateServiceId(sessionId, collectionType);
    validateRequestData(req.params, 'params', ['sequence'], [validateSequenceRule('sequence')]);
    const session = await assertOwnedSession(req, sessionId);
    const sequence = parseInt(sequenceParam, 10);

    const parsedBody = UpdateChatTurnBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      throw new ApiError(400, 'Invalid chat turn update.', undefined, parsedBody.error.flatten());
    }
    for (const [key, message] of Object.entries({
      request: parsedBody.data.request,
      response: parsedBody.data.response,
    })) {
      if (!message) continue;
      if (message.sessionId !== sessionId || message.sequence !== sequence) {
        throw new ApiError(400, `${key} message session and sequence must match the route.`);
      }
    }

    const chatTurnId = buildChatTurnId(sessionId, sequence);
    const { expectedUpdatedAt, expectedTracker, ...updates } = parsedBody.data;
    const existing = (await chatStore.getChatTurnBySequence(sessionId, sequence)).chatTurns[0];
    if (!existing) throw new ApiError(404, `Chat turn at sequence ${sequence} not found.`);
    const submittedTracker = updates.response?.tracker as ChatTurn['response']['tracker'];
    if (!existing.response.tracker && expectedTracker && submittedTracker?.values !== undefined) {
      const temp = await tempStore.getTempChatTurn(sessionId, sequence).then(
        (result) => result.tempChatTurn ?? undefined,
        (error: unknown) => {
          if (error instanceof ApiError && error.status === 404) return undefined;
          throw error;
        },
      );
      const reference = findHistoricalTrackerRepairReference(existing, temp, session.trackerPresetId);
      if (reference) {
        if (!isDeepStrictEqual(expectedTracker, reference))
          throw new ApiError(409, 'Chat turn changed while it was being edited.');
        if (!hasUnchangedNarrativeEntries(existing, updates))
          throw new ApiError(400, 'Tracker repair cannot change conversation text.');
        if (existing.updatedAt !== expectedUpdatedAt)
          throw new ApiError(409, 'Chat turn changed while it was being edited.');
        const newTracker = preserveTrackerAfterEdit({ ...existing.response, tracker: reference }, updates.response!);
        await chatStore.updateChatTurnTracker(existing.chatTurnId, expectedUpdatedAt, undefined, newTracker);
        res.status(200).json({ chatTurnId: existing.chatTurnId, updatedAt: existing.updatedAt });
        return;
      }
    }
    const trackerIntent =
      !!submittedTracker &&
      (!isDeepStrictEqual(submittedTracker.values, (expectedTracker ?? existing.response.tracker)?.values) ||
        (submittedTracker.values !== undefined &&
          submittedTracker.status === 'complete' &&
          expectedTracker?.status === 'unavailable'));
    if (trackerIntent && !expectedTracker) {
      throw new ApiError(400, 'Tracker snapshot is required for tracker edits.');
    }
    const tracker = updates.response
      ? trackerIntent
        ? preserveTrackerAfterEdit(existing.response, updates.response)
        : existing.response.tracker
      : existing.response.tracker;
    if (hasUnchangedNarrativeEntries(existing, updates)) {
      if (trackerIntent) {
        if (existing.updatedAt !== expectedUpdatedAt)
          throw new ApiError(409, 'Chat turn changed while it was being edited.');
        if (
          existing.response.tracker?.status === 'complete' &&
          isDeepStrictEqual(existing.response.tracker.values, submittedTracker?.values)
        ) {
          res.status(200).json({ chatTurnId: existing.chatTurnId, updatedAt: existing.updatedAt });
          return;
        }
        await chatStore.updateChatTurnTracker(existing.chatTurnId, expectedUpdatedAt, expectedTracker, tracker);
      }
      res.status(200).json({ chatTurnId: existing.chatTurnId, updatedAt: existing.updatedAt });
      return;
    }
    if (updates.response) updates.response = { ...existing.response, entries: updates.response.entries, tracker };
    if (updates.request) updates.request = { ...existing.request, entries: updates.request.entries };
    const response = await chatStore.updateChatTurn(chatTurnId, updates, expectedUpdatedAt, {
      ...(trackerIntent ? { expectedTracker } : { preserveTracker: true }),
    });
    res.status(200).json(response);
  }),
);

/**
 * DELETE /api/chat/delete-chat-turns-from-sequence/:sessionId/:sequence
 * Deletes the turn at the given sequence and every turn after it in the session
 * (tail truncation, not renumbering), along with their embeddings. Temp candidates at
 * those sequences are left untouched (orphaned) rather than deleted - if the caller passes
 * (target turn - 1) here, that preceding turn's own temp candidates survive and resurface
 * as the next reselectable/rerollable turn.
 * @param {string} sessionId - The session ID of the turn.
 * @param {number} sequence - The first sequence number to delete; everything after it goes too.
 * @returns {object} The number of turns deleted.
 */
router.delete(
  genRoutePattern('deleteChatTurnsFromSequence', ['sessionId', 'sequence']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { sessionId, sequence: sequenceParam } = req.params;
    validateServiceId(sessionId, collectionType);
    validateRequestData(req.params, 'params', ['sequence'], [validateSequenceRule('sequence')]);
    await assertOwnedSession(req, sessionId);
    const sequence = parseInt(sequenceParam, 10);

    const response = await chatStore.deleteChatTurnsFromSequence(sessionId, sequence);
    res.status(200).json(response);
  }),
);

// --- Query Operations ---

// /**
//  * POST /api/chat/query-chat-turns
//  * Performs a semantic search over finalized chat turns within a session.
//  * @param {object} req.body - Contains sessionId, queryTexts, and optional filters.
//  * @returns {ChatResponse} Search results containing matching chat turns.
//  */
// router.post(
// 	genRoutePattern('queryChatTurns'),
// 	asyncHandler(
// 		async (
// 			req: Request<
// 				object,
// 				ChatResponse,
// 				{ sessionId: string; queryTexts: string[]; where?: Where; limit?: number }
// 			>,
// 			res: Response
// 		): Promise<void> => {
// 			const { sessionId, queryTexts, where, limit } = req.body;
// 			validateServiceId(sessionId, collectionType);
// 			validateRequestData(req.body, 'body', ['sessionId', 'queryTexts']);

// 			const response = await chatStore.queryChatTurns(sessionId, queryTexts, where, undefined, limit);
// 			res.status(200).json(response);
// 		}
// 	)
// );

// /**
//  * POST /api/chat/query-chat-messages
//  * Performs a semantic search over individual messages (request or response) within a session.
//  * @param {object} req.body - Contains sessionId, queryTexts, messageType, and optional filters.
//  * @returns {string[]} An array of JSON strings, each representing a matching ChatMessage.
//  */
// router.post(
// 	genRoutePattern('queryChatMessages'),
// 	asyncHandler(
// 		async (
// 			req: Request<
// 				object,
// 				string[],
// 				{
// 					sessionId: string;
// 					queryTexts: string[];
// 					messageType: ChatMessageType;
// 					where?: Where;
// 					whereDocument?: WhereDocument;
// 					limit?: number;
// 				}
// 			>,
// 			res: Response<string[]>
// 		): Promise<void> => {
// 			const { sessionId, queryTexts, messageType, where, whereDocument, limit } = req.body;
// 			validateServiceId(sessionId, collectionType);
// 			validateRequestData(req.body, 'body', ['sessionId', 'queryTexts', 'messageType']);

// 			const results = await chatStore.queryChatMessages(
// 				sessionId,
// 				queryTexts,
// 				messageType,
// 				where,
// 				whereDocument,
// 				limit
// 			);
// 			res.status(200).json(results);
// 		}
// 	)
// );

export default router;
