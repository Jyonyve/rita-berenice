import express, { type Request, type Response, type Router } from 'express';
import { verifySession } from 'supertokens-node/recipe/session/framework/express';
import {
  documentDraftUpdateSchema,
  documentApprovalSchema,
  documentDraftRewriteSchema,
  documentRetrievalPreferenceSchema,
  generatedDocumentDraftCreateSchema,
  documentBatchFailureAckSchema,
  manualDocumentDraftCreateSchema,
  type DocumentDraftRewrite,
  type DocumentDraftUpdate,
  type DocumentInfo,
  type DocumentRecordedMetadataField,
  type GeneratedDocumentDraftCreate,
  type ManualDocumentDraftCreate,
} from '@rita-berenice/shared/domain';
import { ApiError } from '@rita-berenice/shared/domain';
import { documentStore, hasMeaningfulManualMetadataInput } from '../store/documentStore.js';
import { assertOwnedSession, getSessionUserId } from '../util/authUtils.js';
import { asyncHandler, genRoutePattern } from '../util/routeHelpers.js';
import { documentGenerationService } from '../service/documentGenerationService.js';
import { documentBatchService } from '../service/documentBatchService.js';
import { parseDocumentBatchFailureCursor } from '../util/documentBatchFailureCursor.js';

const router: Router = express.Router();

const parseBody = <T>(schema: { safeParse: (value: unknown) => any }, body: unknown): T => {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ApiError(400, 'Invalid document request.', undefined, result.error.flatten());
  }
  return result.data as T;
};

const getProposalMetadataValue = (proposal: Record<string, unknown>, field: DocumentRecordedMetadataField): unknown =>
  proposal[field];

const applyTrustedProposalMetadata = (
  input: DocumentDraftUpdate,
  current: DocumentInfo,
  proposal: Record<string, unknown>,
  proposalFields: DocumentRecordedMetadataField[],
): { update: DocumentDraftUpdate; trustedFields: DocumentRecordedMetadataField[] } => {
  const recorded = new Set(current.recordedMetadataFields ?? []);
  const trustedFields: DocumentRecordedMetadataField[] = [];
  const update = { ...input };
  for (const field of proposalFields) {
    if (recorded.has(field)) continue;
    const value = getProposalMetadataValue(proposal, field);
    const validValue =
      field === 'timelineOrder'
        ? typeof value === 'number' && Number.isInteger(value) && value >= 0
        : field === 'claimMode'
          ? typeof value === 'string'
          : typeof value === 'string' && Boolean(value.trim());
    if (!validValue) continue;
    if (field === 'timelineOrder' && input.clearTimelineOrder === true)
      throw new ApiError(409, 'An unrecorded timeline value cannot be cleared before a saved AI proposal is applied.');
    const submitted = input[field];
    if (submitted !== undefined && submitted !== value)
      throw new ApiError(409, 'The submitted metadata does not match the saved AI proposal.');
    if (submitted === undefined && !(field === 'timelineOrder' && input.clearTimelineOrder === true)) {
      (update as Record<string, unknown>)[field] = value;
    }
    trustedFields.push(field);
  }
  return { update, trustedFields };
};

router.post(
  genRoutePattern('createManualDraft'),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    if (hasMeaningfulManualMetadataInput(req.body))
      throw new ApiError(400, 'Initial document metadata must come from a saved AI proposal.');
    const input = parseBody<ManualDocumentDraftCreate>(manualDocumentDraftCreateSchema, req.body);
    const session = await assertOwnedSession(req, input.sessionId);
    const document = await documentStore.createDraft({
      ...input,
      userId: getSessionUserId(req),
      characterId: session.characterId,
      origin: 'manual',
      retrievalEnabled: false,
      groundingMode: 'invented',
      sourceRefs: { chatTurnIds: [], loreIds: [], historyIds: [], recapIds: [], documentIds: [] },
    });
    res.status(201).json({ documentInfo: document, documentInfos: [document] });
  }),
);

router.post(
  genRoutePattern('generateDraft'),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const input = parseBody<GeneratedDocumentDraftCreate>(generatedDocumentDraftCreateSchema, req.body);
    const session = await assertOwnedSession(req, input.sessionId);
    const document = await documentGenerationService.generateDraft(input, getSessionUserId(req), session);
    if ('documentGenerationStatus' in document || 'documentBatchPreparationStatus' in document)
      res.status(202).json(document);
    else if ('documentId' in document) res.status(201).json({ documentInfo: document, documentInfos: [document] });
    else res.status(202).json({ documentBatchInfo: document, documentBatchInfos: [document] });
  }),
);

router.get(
  genRoutePattern('getDocumentOperations', ['sessionId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    const session = await assertOwnedSession(req, req.params.sessionId);
    if (req.query.cursor !== undefined && typeof req.query.cursor !== 'string')
      throw new ApiError(400, 'Invalid operation history cursor.');
    res.json(
      await documentGenerationService.listOperationPage(
        getSessionUserId(req),
        session,
        req.query.cursor as string | undefined,
      ),
    );
  }),
);

router.get(
  genRoutePattern('getDocumentOperation', ['sessionId', 'clientRequestId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    const session = await assertOwnedSession(req, req.params.sessionId);
    res.json({
      operation: await documentGenerationService.getOperation(
        getSessionUserId(req),
        session,
        req.params.clientRequestId,
      ),
    });
  }),
);

router.post(
  genRoutePattern('resumeDocumentOperation', ['sessionId', 'clientRequestId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const session = await assertOwnedSession(req, req.params.sessionId);
    res.json({
      operation: await documentGenerationService.resumeOperation(
        getSessionUserId(req),
        session,
        req.params.clientRequestId,
        false,
      ),
    });
  }),
);

router.post(
  genRoutePattern('regenerateDocumentOperation', ['sessionId', 'clientRequestId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const session = await assertOwnedSession(req, req.params.sessionId);
    res.json({
      operation: await documentGenerationService.resumeOperation(
        getSessionUserId(req),
        session,
        req.params.clientRequestId,
        true,
      ),
    });
  }),
);

router.get(
  genRoutePattern('getDocumentGenerationBatches'),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    const sessionId = req.query.sessionId;
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId))
      throw new ApiError(400, 'Invalid document session.');
    if (typeof sessionId === 'string') await assertOwnedSession(req, sessionId);
    const items = await documentBatchService.list(
      getSessionUserId(req),
      typeof sessionId === 'string' ? sessionId : undefined,
    );
    res.status(200).json({ documentBatchInfo: items[0], documentBatchInfos: items });
  }),
);

router.get(
  genRoutePattern('getDocumentGenerationFailures'),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    const sessionId = req.query.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new ApiError(400, 'A document session is required.');
    await assertOwnedSession(req, sessionId);
    let cursor;
    try {
      cursor = parseDocumentBatchFailureCursor(req.query.cursor);
    } catch {
      throw new ApiError(400, 'Invalid document failure history cursor.');
    }
    res.status(200).json(await documentBatchService.listFailures(getSessionUserId(req), sessionId, cursor));
  }),
);

router.get(
  genRoutePattern('getRecoverableDocumentGenerationResult', ['batchId', 'itemId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const sessionId = req.query.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new ApiError(400, 'A document session is required.');
    await assertOwnedSession(req, sessionId);
    const result = await documentBatchService.getRecoverableResult(
      req.params.batchId,
      req.params.itemId,
      getSessionUserId(req),
      sessionId,
    );
    res.status(200).json({ result });
  }),
);

router.get(
  genRoutePattern('getDocumentGenerationProposal', ['batchId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const sessionId = req.query.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new ApiError(400, 'A document session is required.');
    await assertOwnedSession(req, sessionId);
    res
      .status(200)
      .json(
        await documentBatchService.getProposal(
          req.params.batchId,
          typeof req.query.itemId === 'string' ? req.query.itemId : undefined,
          getSessionUserId(req),
          sessionId,
        ),
      );
  }),
);

router.post(
  genRoutePattern('acknowledgeDocumentGenerationFailures'),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const input = parseBody<{ batchIds: string[]; sessionId: string }>(documentBatchFailureAckSchema, req.body);
    await assertOwnedSession(req, input.sessionId);
    await documentBatchService.acknowledgeFailures(input.batchIds, getSessionUserId(req), input.sessionId);
    res.status(204).end();
  }),
);

router.get(
  genRoutePattern('getDocumentGenerationBatch', ['batchId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    const item = await documentBatchService.get(req.params.batchId, getSessionUserId(req));
    res.status(200).json({ documentBatchInfo: item, documentBatchInfos: [item] });
  }),
);

router.post(
  genRoutePattern('retryDocumentGenerationBatch', ['batchId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const item = await documentBatchService.retry(req.params.batchId, getSessionUserId(req));
    res.status(202).json({ documentBatchInfo: item, documentBatchInfos: [item] });
  }),
);

router.post(
  genRoutePattern('reconcileDocumentGenerationBatch', ['batchId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const item = await documentBatchService.reconcile(req.params.batchId, getSessionUserId(req));
    res.status(202).json({ documentBatchInfo: item, documentBatchInfos: [item] });
  }),
);

router.get(
  genRoutePattern('getDocumentsBySession', ['sessionId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    await assertOwnedSession(req, req.params.sessionId);
    const items = await documentStore.getDocumentsBySession(req.params.sessionId, getSessionUserId(req));
    res.status(200).json({ documentInfo: items[0] ?? ({} as DocumentInfo), documentInfos: items });
  }),
);

router.get(
  genRoutePattern('getDocument', ['documentId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const document = await documentStore.getDocument(req.params.documentId, getSessionUserId(req));
    res.status(200).json({ documentInfo: document, documentInfos: [document] });
  }),
);

router.patch(
  genRoutePattern('updateDraft', ['documentId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const input = parseBody<DocumentDraftUpdate>(documentDraftUpdateSchema, req.body);
    const userId = getSessionUserId(req);
    const current = await documentStore.getDocument(req.params.documentId, userId);
    const session = await assertOwnedSession(req, current.sessionId);
    let updateInput = input;
    let trustedMetadataFields: DocumentRecordedMetadataField[] = [];
    const source = input.metadataSource;
    if (source) {
      if (source.kind === 'instant') {
        const saved = await documentGenerationService.getRewriteProposal(
          req.params.documentId,
          source.clientRequestId,
          userId,
          session,
          { resumePrepared: false },
        );
        if (
          saved.documentRewriteStatus !== 'proposal_ready' ||
          saved.targetDocumentId !== current.documentId ||
          saved.expectedRevision !== input.expectedRevision ||
          saved.currentRevision !== current.revision ||
          saved.originalBody !== current.body
        )
          throw new ApiError(409, 'The saved rewrite proposal is stale or unavailable.');
        const applied = applyTrustedProposalMetadata(
          input,
          current,
          saved.proposal as unknown as Record<string, unknown>,
          saved.proposal.recordedMetadataFields ?? [],
        );
        updateInput = applied.update;
        trustedMetadataFields = applied.trustedFields;
      } else {
        const saved = await documentBatchService.getProposal(source.batchId, source.itemId, userId, current.sessionId);
        if (
          saved.batchId !== source.batchId ||
          saved.proposalItemId !== source.itemId ||
          saved.targetDocumentId !== current.documentId ||
          !saved.applyAllowed ||
          saved.expectedRevision !== input.expectedRevision ||
          saved.currentRevision !== current.revision ||
          saved.originalBody !== current.body
        )
          throw new ApiError(409, 'The saved batch proposal is stale or unavailable.');
        const applied = applyTrustedProposalMetadata(
          input,
          current,
          saved.proposal as unknown as Record<string, unknown>,
          saved.proposal.recordedMetadataFields ?? [],
        );
        updateInput = applied.update;
        trustedMetadataFields = applied.trustedFields;
      }
    }
    const document = await documentStore.updateDraft(req.params.documentId, userId, updateInput, trustedMetadataFields);
    res.status(200).json({ documentInfo: document, documentInfos: [document] });
  }),
);

router.post(
  genRoutePattern('rewriteDraft', ['documentId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const input = parseBody<DocumentDraftRewrite>(documentDraftRewriteSchema, req.body);
    const current = await documentStore.getDocument(req.params.documentId, getSessionUserId(req));
    const session = await assertOwnedSession(req, current.sessionId);
    const document = await documentGenerationService.rewriteDraft(
      req.params.documentId,
      input,
      getSessionUserId(req),
      session,
    );
    if ('documentBatchPreparationStatus' in document) res.status(202).json(document);
    else if ('documentRewriteStatus' in document)
      res.status(document.documentRewriteStatus === 'proposal_ready' ? 200 : 202).json(document);
    else if ('proposal' in document) res.status(200).json(document);
    else if ('documentId' in document) res.status(200).json({ documentInfo: document, documentInfos: [document] });
    else res.status(202).json({ documentBatchInfo: document, documentBatchInfos: [document] });
  }),
);

router.get(
  genRoutePattern('getDocumentRewriteProposal', ['documentId', 'clientRequestId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    const current = await documentStore.getDocument(req.params.documentId, getSessionUserId(req));
    const session = await assertOwnedSession(req, current.sessionId);
    const result = await documentGenerationService.getRewriteProposal(
      req.params.documentId,
      req.params.clientRequestId,
      getSessionUserId(req),
      session,
    );
    res.status(result.documentRewriteStatus === 'proposal_ready' ? 200 : 202).json(result);
  }),
);

router.post(
  genRoutePattern('approve', ['documentId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const input = parseBody<{ expectedRevision: number }>(documentApprovalSchema, req.body);
    const document = await documentStore.approve(req.params.documentId, getSessionUserId(req), input.expectedRevision);
    res.status(200).json({ documentInfo: document, documentInfos: [document] });
  }),
);

router.post(
  genRoutePattern('archive', ['documentId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const document = await documentStore.archive(req.params.documentId, getSessionUserId(req));
    res.status(200).json({ documentInfo: document, documentInfos: [document] });
  }),
);

router.put(
  genRoutePattern('setRetrievalPreference', ['documentId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const input = parseBody<{ enabled: boolean }>(documentRetrievalPreferenceSchema, req.body);
    const document = await documentStore.setRetrievalPreference(
      req.params.documentId,
      getSessionUserId(req),
      input.enabled,
    );
    res.status(200).json({ documentInfo: document, documentInfos: [document] });
  }),
);

router.delete(
  genRoutePattern('deleteDraft', ['documentId']),
  verifySession(),
  asyncHandler(async (req: Request, res: Response): Promise<void> => {
    await documentStore.deleteDraft(req.params.documentId, getSessionUserId(req));
    res.status(204).end();
  }),
);

export default router;
