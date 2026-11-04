// src/server/routes/term.routes.ts
import express, { type Request, type Response, type Router } from 'express';
import { verifySession } from 'supertokens-node/recipe/session/framework/express';

import { termStore } from '../store/termStore.js';
import { llmService } from '../service/llmService.js';
import { applyTermChange, auditCharacterTerms, previewTermChange } from '../service/termChange/termChangeService.js';
import { asyncHandler, genRoutePattern, validateRequestData } from '../util/routeHelpers.js';
import { SessionTermInfo, CharacterTermInfo } from '@rita-berenice/shared/domain';
import { assertOwnedCharacter, assertOwnedSession, assertSessionUser, getSessionUserId } from '../util/authUtils.js';

const router: Router = express.Router();
router.use(verifySession());

/**
 * A term submitted through a `store-*` route was typed by the owner, so it is admitted as a manual
 * term: the automatic grounding rule does not apply to it, because the owner read the name out of
 * the transcript themselves. Structural validation still does apply, so a manual term cannot be
 * blank, oversized, or contain control characters. See `util/termAdmissionUtils.ts`.
 */
const MANUAL_ADMISSION = { origin: 'manual' } as const;

/**
 * POST /api/term/store-session-term
 * Creates or updates a canonical session term for a specific session.
 * Also updates the in-memory cache for that session.
 * @param {SessionTermCdo | SessionTermInfo} req.body - The session term data to be stored.
 * @returns {object} A success confirmation message.
 */
router.post(
  genRoutePattern('storeSessionTerm'),
  asyncHandler(async (req: Request, res: Response<{ termId: string }>): Promise<void> => {
    const requiredFields: (keyof SessionTermInfo)[] = ['koreanTerm', 'sessionId'];
    validateRequestData(req.body, 'body', requiredFields);
    await assertOwnedSession(req, req.body.sessionId);

    const response = await termStore.storeSessionTerm(req.body, MANUAL_ADMISSION);
    res.status(201).json(response);
  }),
);

/**
 * POST /api/term/store-character-term
 * Creates or updates a canonical character term for a specific character.
 * Also updates the in-memory cache for that character.
 * @param {CharacterTermCdo | CharacterTermInfo} req.body - The character term data to be stored.
 * @returns {object} A success confirmation message.
 */
router.post(
  genRoutePattern('storeCharacterTerm'),
  asyncHandler(async (req: Request, res: Response<{ termId: string }>): Promise<void> => {
    const requiredFields: (keyof CharacterTermInfo)[] = ['koreanTerm', 'characterId'];
    validateRequestData(req.body, 'body', requiredFields);
    await assertOwnedCharacter(req, req.body.characterId);

    const response = await termStore.storeCharacterTerm(req.body, MANUAL_ADMISSION);
    res.status(201).json(response);
  }),
);

/**
 * POST /api/term/store-session-terms
 * Bulk stores multiple session terms for efficiency.
 * @param {(SessionTermCdo | SessionTermInfo)[]} req.body.terms - Array of session terms to store.
 * @returns {object} A success confirmation message.
 */
router.post(
  genRoutePattern('storeSessionTerms'),
  asyncHandler(async (req: Request, res: Response<{ termIds: string[] }>): Promise<void> => {
    validateRequestData(req.body, 'body', ['terms']);
    await Promise.all(req.body.terms.map((term: SessionTermInfo) => assertOwnedSession(req, term.sessionId)));

    const response = await termStore.storeSessionTerms(req.body.terms, MANUAL_ADMISSION);
    res.status(201).json(response);
  }),
);

/**
 * POST /api/term/store-character-terms
 * Bulk stores multiple character terms for efficiency.
 * @param {(CharacterTermCdo | CharacterTermInfo)[]} req.body.terms - Array of character terms to store.
 * @returns {object} A success confirmation message.
 */
router.post(
  genRoutePattern('storeCharacterTerms'),
  asyncHandler(async (req: Request, res: Response<{ termIds: string[] }>): Promise<void> => {
    validateRequestData(req.body, 'body', ['terms']);
    await Promise.all(req.body.terms.map((term: CharacterTermInfo) => assertOwnedCharacter(req, term.characterId)));

    const response = await termStore.storeCharacterTerms(req.body.terms, MANUAL_ADMISSION);
    res.status(201).json(response);
  }),
);

/**
 * GET /api/term/get-term-by-korean/:id/:koreanTerm/:type
 * Retrieves a specific term by its Korean name for a given session or character.
 * @param {string} id - The ID of the session or character.
 * @param {string} koreanTerm - The Korean term to look up.
 * @param {string} type - The type of term ('session' or 'character').
 * @returns {TermResponse} An object containing the found term information.
 */
router.get(
  genRoutePattern('getTermByKorean', ['id', 'koreanTerm', 'type']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { id, koreanTerm, type } = req.params;

    validateRequestData(req.params, 'params', ['koreanTerm', 'type']);
    if (type === 'session') {
      await assertOwnedSession(req, id);
    } else {
      await assertOwnedCharacter(req, id);
    }

    const response = await termStore.getTermByKorean(id, koreanTerm, type as 'session' | 'character');
    res.status(200).json(response);
  }),
);

/**
 * GET /api/term/get-terms-by-session-id/:sessionId
 * Retrieves all canonical terms associated with a specific session.
 * @param {string} sessionId - The ID of the session.
 * @returns {TermResponse} An object containing a list of all terms for the session.
 */
router.get(
  genRoutePattern('getTermsBySessionId', ['sessionId']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { sessionId } = req.params;
    await assertOwnedSession(req, sessionId);

    const response = await termStore.getTermsBySessionId(sessionId);
    res.status(200).json(response);
  }),
);

/**
 * GET /api/term/get-terms-by-character-id/:characterId
 * Retrieves all canonical terms associated with a specific character.
 * @param {string} characterId - The ID of the character.
 * @returns {TermResponse} An object containing a list of all terms for the character.
 */
router.get(
  genRoutePattern('getTermsByCharacterId', ['characterId']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { characterId } = req.params;
    await assertOwnedCharacter(req, characterId);

    const response = await termStore.getTermsByCharacterId(characterId);
    res.status(200).json(response);
  }),
);

/**
 * POST /api/term/ensure-terms
 * Takes an array of Korean terms, translates any that are not already known for the session,
 * stores them, and returns a map of all requested terms to their canonical English equivalents.
 * @param {object} req.body - Contains sessionId, userId, and an array of koreanTermsToEnsure.
 * @returns {object} A key-value map of Korean terms to their English translations.
 */
router.post(
  genRoutePattern('ensureAndGetTermsForPrompt'),
  asyncHandler(async (req: Request, res: Response<object>): Promise<void> => {
    const { sessionId, koreanTermsToEnsure, userId, sourceText } = req.body;
    validateRequestData(req.body, 'body', ['sessionId', 'koreanTermsToEnsure', 'userId']);
    await assertOwnedSession(req, sessionId);
    const authenticatedUserId = assertSessionUser(req, userId);

    // `sourceText` is optional here, and that has a deliberate consequence: automatic admission
    // refuses to store a candidate it cannot verify as grounded, so a caller that omits the text it
    // extracted from gets existing terms resolved but no new rows created. That is the correct
    // default, because this endpoint accepts a bare list of Korean strings from the browser and
    // nothing else about them can be checked.
    const termMap = await termStore.ensureAndGetTermsForPrompt(
      sessionId,
      authenticatedUserId,
      koreanTermsToEnsure,
      await llmService.resolveUserUtilityModelInfo(authenticatedUserId),
      typeof sourceText === 'string' ? sourceText : undefined,
    );
    // Convert Map to a plain object for JSON serialization
    const response = Object.fromEntries(termMap);
    res.status(200).json(response);
  }),
);

/**
 * DELETE /api/term/session-cache/:sessionId
 * Clears the in-memory cache for the cached terms for a specific session.
 * @param {string} sessionId - The ID of the session whose cache should be cleared.
 * @returns {object} A success confirmation message.
 */
router.delete(
  genRoutePattern('clearSessionCache', ['sessionId']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { sessionId } = req.params;
    await assertOwnedSession(req, sessionId);

    termStore.clearSessionCache(sessionId);
    res.status(200).json({ message: `Cache cleared for session ${sessionId}.` });
  }),
);

/**
 * DELETE /api/term/character-cache/:characterId
 * Clears the in-memory cache for the cached terms for a specific character.
 * @param {string} characterId - The ID of the character whose cache should be cleared.
 * @returns {object} A success confirmation message.
 */
router.delete(
  genRoutePattern('clearCharacterCache', ['characterId']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { characterId } = req.params;
    await assertOwnedCharacter(req, characterId);

    termStore.clearCharacterCache(characterId);
    res.status(200).json({ message: `Cache cleared for character ${characterId}.` });
  }),
);

/**
 * GET /api/term/get-term-inventory/:characterId
 * Read-only inventory of the canonical terms a character stores and of any noncanonical spelling its
 * generated data still contains. This is what the term manager screen lists, and it never writes.
 * @param {string} characterId - The character to inventory.
 * @returns {CharacterTermAudit} Stored spellings plus detected noncanonical variants per term.
 */
router.get(
  genRoutePattern('getTermInventory', ['characterId']),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { characterId } = req.params;
    await assertOwnedCharacter(req, characterId);
    res.status(200).json(await auditCharacterTerms(characterId));
  }),
);

/**
 * POST /api/term/preview-term-change
 * Plans a canonical term change and returns a grouped, field-aware preview. Never writes.
 *
 * Ownership is asserted before planning, so a preview can never disclose another owner's data, and
 * the plan digest it returns is the only thing an apply will accept.
 * @param {object} req.body - `TermChangeRequest`, validated by the shared Zod contract.
 * @returns {TermChangePreview} Grouped plan with a `planId` digest and any blocking reasons.
 */
router.post(
  genRoutePattern('previewTermChange'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    validateRequestData(req.body, 'body', ['characterId', 'koreanTerm']);
    await assertOwnedCharacter(req, req.body.characterId);
    res.status(200).json(await previewTermChange(req.body));
  }),
);

/**
 * POST /api/term/apply-term-change
 * Applies a previously reviewed plan.
 *
 * Three fences must all hold: the caller owns the character, the echoed confirmation matches the
 * plan the caller reviewed, and the plan recomputed from live data still hashes to the same
 * `planId`. A mismatch is a 409 with nothing written.
 * @param {object} req.body - `ApplyTermChangeRequest`: the request plus `planId` and `apply: true`.
 * @returns {TermChangeApplyResult} Applied group counts, queued regenerations and verification.
 */
router.post(
  genRoutePattern('applyTermChange'),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    validateRequestData(req.body, 'body', ['characterId', 'koreanTerm', 'planId']);
    await assertOwnedCharacter(req, req.body.characterId);
    const result = await applyTermChange(req.body, getSessionUserId(req));
    res.status(200).json(result);
  }),
);

export default router;
