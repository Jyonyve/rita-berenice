// server/route/session.routes.ts

import { z } from 'zod';
import express, { type Request, type Response, type Router } from 'express';
import { verifySession } from 'supertokens-node/recipe/session/framework/express';
import { asyncHandler, genRoutePattern, validateRequestData } from '../util/routeHelpers.js';
import { assertOwnedProfile, assertOwnedSession, assertSessionUser } from '../util/authUtils.js';
import { sessionStore } from '../store/sessionStore.js';
import { characterStore } from '../store/characterStore.js';
import { ApiError, SessionContentPolicy } from '@rita-berenice/shared/domain';
import { getTrackerPreset, GENDER_OPTIONS } from '@rita-berenice/shared/config';
import { parseSessionId } from '@rita-berenice/shared/util';

const router: Router = express.Router();
router.use(verifySession());

router.post(
  genRoutePattern('initializeNewSession'),
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = z
      .object({
        sessionId: z.string().trim().min(1),
        characterId: z.string().trim().min(1),
        title: z.string().optional().default(''),
        contentPolicy: z.enum(['general', 'adult']).default('general'),
        profileData: z.object({
          description: z.string(),
          gender: z.enum(GENDER_OPTIONS),
          name: z.string(),
          showName: z.string(),
          title: z.string(),
        }),
      })
      .safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid new session initialization request.');
    const userId = assertSessionUser(req, req.body.userId);
    const { sessionId, characterId, contentPolicy, profileData } = parsed.data;
    if (parseSessionId(sessionId).characterId !== characterId)
      throw new ApiError(400, 'Session and character IDs do not match.');
    const character = await characterStore.getVisibleCharacter(characterId, userId);
    const result = await sessionStore.initializeNewSession({
      sessionId,
      userId,
      characterId,
      characterName: character.characterInfo.showName,
      firstCharMessage: character.characterInfo.firstMessage,
      title: parsed.data.title,
      contentPolicy,
      profileData,
    });
    res.status(201).json(result);
  }),
);

/**
 * POST /api/session/create-session
 * Creates a new session record.
 * @body {string} userId - ID of the user creating the session.
 * @body {string} characterId - ID of the character for the session.
 * @body {string} profileId - ID of the user profile for the session.
 * @body {string} firstCharMessage - The initial message from the character to start the session.
 * @returns {string} The newly created session information.
 * @throws {400} If required fields are missing in the request body.
 * @throws {500} Internal server error.
 */
router.post(
  genRoutePattern('createSession'),
  asyncHandler(async (req: Request, res: Response) => {
    validateRequestData(req.body, 'body', ['userId', 'characterId']);
    const { characterId, firstCharMessage = '', title = '' } = req.body;
    const userId = assertSessionUser(req, req.body.userId);
    const contentPolicy: SessionContentPolicy = req.body.contentPolicy ?? 'general';
    if (contentPolicy !== 'general' && contentPolicy !== 'adult') {
      throw new ApiError(400, 'Invalid session content policy.');
    }

    await characterStore.getVisibleCharacter(characterId, userId);
    const response = await sessionStore.createSession(userId, characterId, firstCharMessage, title, contentPolicy);

    res.status(201).json(response); // 201 for resource creation
  }),
);

/**
 * PUT /api/session/update-session
 * Updates a session's metadata but no last message
 * @body {string} sessionId - The ID of the session to update.
 * @body {string} latestCharMessage - The new last message from the character.
 * @returns {204} No content on success.
 * @throws {400} If required fields are missing.
 * @throws {500} Internal server error.
 */
router.put(
  genRoutePattern('updateSession'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const parsed = z
      .object({
        sessionId: z.string().trim().min(1),
        userId: z.string().min(1).optional(),
        title: z.string().optional(),
        userNote: z.string().optional(),
        status: z.enum(['active', 'archived']).optional(),
        contentPolicy: z.enum(['general', 'adult']).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Invalid session update.', undefined, parsed.error.flatten());
    const { sessionId, userId, ...fields } = parsed.data;
    await assertOwnedSession(req, sessionId);
    assertSessionUser(req, userId);
    await sessionStore.updateSession(sessionId, fields);

    res.status(204).send();
  }),
);

/**
 * GET /api/session/get-sessions-by-user-id/:userId
 * Retrieves all sessions associated with a specific user, sorted by last update time.
 * @param {string} userId - ID of the user whose sessions are to be retrieved.
 * @returns {SessionResponse} An array of matching session objects.
 * @throws {404} If no sessions are found for the user.
 * @throws {500} Internal server error.
 */
router.get(
  genRoutePattern('getSessionsByUserId', ['userId']),
  asyncHandler(async (req: Request, res: Response) => {
    validateRequestData(req.params, 'params', ['userId']);
    const userId = assertSessionUser(req, req.params.userId);

    const response = await sessionStore.getSessionsByUserId(userId);
    res.status(200).json(response);
  }),
);

/**
 * GET /api/session/get-sessions-by-user-id-and-character-id/:userId/:characterId
 * Retrieves all sessions associated with a specific user, sorted by last update time.
 * @param {string} userId - ID of the user whose sessions are to be retrieved.
 * @returns {SessionResponse} An array of matching session objects.
 * @throws {404} If no sessions are found for the user.
 * @throws {500} Internal server error.
 */
router.get(
  genRoutePattern('getSessionsByUserIdAndCharacterId', ['userId', 'characterId']),
  asyncHandler(async (req: Request, res: Response) => {
    validateRequestData(req.params, 'params', ['userId', 'characterId']);
    const { characterId } = req.params;
    const userId = assertSessionUser(req, req.params.userId);

    const response = await sessionStore.getSessionsByUserIdAndCharacterId(userId, characterId);
    res.status(200).json(response);
  }),
);

/**
 * GET /api/session/get-session/:sessionId
 * Retrieves a single session by its ID.
 * @param {string} sessionId - The unique ID of the session.
 * @returns {SessionResponse} The session object.
 * @throws {404} If the session is not found.
 * @throws {500} Internal server error.
 */
router.get(
  genRoutePattern('getSession', ['sessionId']),
  asyncHandler(async (req: Request, res: Response) => {
    validateRequestData(req.params, 'params', ['sessionId']);
    const { sessionId } = req.params;
    await assertOwnedSession(req, sessionId);

    const response = await sessionStore.getSession(sessionId);
    res.status(200).json(response);
  }),
);

/**
 * PUT /api/session/update-session-on-new-message
 * Acknowledges notifications from clients predating transactional response saves.
 * @body {string} sessionId - The ID of the session to update.
 * @body {string} latestCharMessage - The new last message from the character.
 * @returns {204} No content on success.
 * @throws {400} If required fields are missing.
 * @throws {500} Internal server error.
 */
router.put(
  genRoutePattern('updateSessionOnNewMessage'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    validateRequestData(req.body, 'body', ['sessionId', 'latestCharMessage']);
    await assertOwnedSession(req, req.body.sessionId);

    res.status(204).send(); // 204 No Content is appropriate for successful updates with no body
  }),
);

/**
 * PUT /api/session/init-session-profileid
 * Updates a session's metadata after a new message is added.
 * @body {string} sessionId - The ID of the session to update.
 * @body {string} profileId - The new last message from the character.
 * @returns {204} No content on success.
 * @throws {400} If required fields are missing.
 * @throws {500} Internal server error.
 */
router.put(
  genRoutePattern('initSessionProfileId'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    validateRequestData(req.body, 'body', ['sessionId', 'profileId']);
    const { sessionId, profileId } = req.body;
    await assertOwnedSession(req, sessionId);
    const profile = await assertOwnedProfile(req, profileId);
    if (profile.sessionId !== sessionId) {
      throw new Error(`Profile '${profileId}' does not belong to session '${sessionId}'.`);
    }

    await sessionStore.initSessionProfileId(sessionId, profileId);

    res.status(204).send(); // 204 No Content is appropriate for successful updates with no body
  }),
);

/**
 * PUT /api/session/update-session-title
 * Updates a session's metadata after a new message is added.
 * @body {string} sessionId - The ID of the session to update.
 * @body {string} title - The new last message from the character.
 * @returns {204} No content on success.
 * @throws {400} If required fields are missing.
 * @throws {500} Internal server error.
 */
router.put(
  genRoutePattern('updateSessionTitle'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    validateRequestData(req.body, 'body', ['sessionId', 'title']);
    const { sessionId, title } = req.body;
    await assertOwnedSession(req, sessionId);

    await sessionStore.updateSessionTitle(sessionId, title);

    res.status(204).send(); // 204 No Content is appropriate for successful updates with no body
  }),
);

/** Updates a private user note for an owned session. */
router.put(
  genRoutePattern('updateSessionUserNote'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    validateRequestData(req.body, 'body', ['sessionId']);
    if (typeof req.body.userNote !== 'string') throw new ApiError(400, 'The user note must be a string.');
    const { sessionId, userNote } = req.body;
    await assertOwnedSession(req, sessionId);

    await sessionStore.updateSessionUserNote(sessionId, userNote);
    res.status(204).send();
  }),
);

/** Updates the content policy used for future responses in an owned session. */
router.put(
  genRoutePattern('updateSessionContentPolicy'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    validateRequestData(req.body, 'body', ['sessionId', 'contentPolicy']);
    const { sessionId, contentPolicy } = req.body;
    await assertOwnedSession(req, sessionId);
    if (contentPolicy !== 'general' && contentPolicy !== 'adult') {
      throw new ApiError(400, 'Invalid session content policy.');
    }

    await sessionStore.updateSessionContentPolicy(sessionId, contentPolicy);
    res.status(204).send();
  }),
);

/** Stores an optional shared tracker preset id for future responses in an owned session. */
router.put(
  genRoutePattern('updateSessionTrackerPreset'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    validateRequestData(req.body, 'body', ['sessionId']);
    const { sessionId, trackerPresetId } = req.body as { sessionId?: unknown; trackerPresetId?: unknown };
    if (typeof sessionId !== 'string' || !sessionId) throw new ApiError(400, 'A session id is required.');
    await assertOwnedSession(req, sessionId);
    if (trackerPresetId && (typeof trackerPresetId !== 'string' || !getTrackerPreset(trackerPresetId))) {
      throw new ApiError(400, 'Invalid tracker preset.');
    }

    await sessionStore.updateSessionTrackerPreset(
      sessionId,
      typeof trackerPresetId === 'string' && trackerPresetId ? trackerPresetId : undefined,
    );
    res.status(204).send();
  }),
);

export default router;
