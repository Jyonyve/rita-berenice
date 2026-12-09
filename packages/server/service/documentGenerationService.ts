import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { ChatCompletionMessageParam } from 'openai/resources/index.mjs';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import type { MemoryResponse } from '@rita-berenice/shared/api';
import type {
  DocumentDraftRewrite,
  DocumentBatchStatusInfo,
  DocumentInfo,
  DocumentSourceRefs,
  GeneratedDocumentDraftCreate,
  SessionInfo,
} from '@rita-berenice/shared/domain';
import type { DocumentOperationInfo, DocumentRewriteRequestResponse } from '@rita-berenice/shared/api';
import {
  ApiError,
  DOCUMENT_CLAIM_MODES,
  generatedDocumentDraftCreateSchema,
  documentDraftRewriteSchema,
} from '@rita-berenice/shared/domain';
import { detectLanguage } from '../util/languageUtils.js';
import { characterStore } from '../store/characterStore.js';
import { chatStore } from '../store/chatStore.js';
import { documentStore, recordedMetadataFieldsFromAiOutput } from '../store/documentStore.js';
import { generatedDocumentIdForRequest } from '../store/documentStore.js';
import { documentGenerationRequestStore } from '../store/documentGenerationRequestStore.js';
import { profileStore } from '../store/profileStore.js';
import { memoryEngine } from './memoryEngine.js';
import { llmService } from './llmService.js';
import { modelCatalogService } from './modelCatalogService.js';
import { documentBatchService } from './documentBatchService.js';
import { prepareDocumentBatch, type BatchPreparationPending } from './documentBatchPreparation.js';
import { documentBatchPreparationStore } from '../store/documentBatchPreparationStore.js';
import { listDocumentOperationPage } from '../store/documentOperationHistory.js';
import { documentRequestClaimStore } from '../store/documentRequestClaimStore.js';
import { canonicalHash } from '../util/canonicalHash.js';
import { planDocumentParts } from './documentBatchDocumentParts.js';
import { tryWithDatabaseJobLock, withDatabaseJobLock } from '../db/postgresClient.js';
import { parseStructuredLlmOutput } from '../util/structuredOutputUtils.js';

export const documentGenerationLock = { tryRun: tryWithDatabaseJobLock };
export const documentBatchPreparation = { run: prepareDocumentBatch };

export const generatedDocumentSchema = z.object({
  title: z.string().trim().min(1).max(300),
  body: z.string().min(1).max(100_000),
  documentKind: z.string().trim().max(200).nullable(),
  issuer: z.string().trim().max(200).nullable(),
  viewpoint: z.string().trim().max(200).nullable(),
  claimMode: z.enum(DOCUMENT_CLAIM_MODES),
  eventKey: z.string().trim().max(200).nullable(),
  timelineOrder: z.number().int().nonnegative().nullable(),
  inWorldTime: z.string().trim().max(200).nullable(),
  includesInventedDetails: z.boolean(),
});

export const passageRewriteSchema = generatedDocumentSchema.omit({ body: true }).extend({
  replacements: z.array(z.object({ id: z.string(), text: z.string() })),
});

const passageFingerprint = (passages: DocumentDraftRewrite['passages']) =>
  (passages ?? []).map(({ id, start, end, text, instruction }) => [id, start, end, text, instruction ?? null]);

export const DEFAULT_DOCUMENT_ISSUER = '시스템';
export const DEFAULT_DOCUMENT_VIEWPOINT = '시스템';
export const DEFAULT_DOCUMENT_ATTRIBUTION_INSTRUCTION =
  'When issuer or viewpoint is omitted, emit the literal "시스템" for both fields. This means an omniscient external system author and viewpoint, never an in-world character, institution, or narrator. Explicit user-provided issuer or viewpoint is authoritative.';

export const DOCUMENT_DEFAULT_VOICE_INSTRUCTION =
  'Unless the user explicitly requests a document authored by an in-world person or institution, use the external omniscient System as the authorial voice for both title and body. For an ordinary question or request for information, answer the reader directly in a clear conversational explanation; do not turn it into an in-world artifact. Create an artifact such as a circular, letter, or report only when requested or clearly intended. Respect explicitly named in-world authors, institutions, and circular/letter intent. Preserve source facts and quoted words, including their original speakers, without attributing those words to the System.';

export const REWRITE_METADATA_GROUNDING_INSTRUCTION =
  'Use the entire current document and its reliable evidence to review classification metadata as well as the rewritten text. Preserve meaningful existing values and values explicitly specified by the user. Fill only missing or unknown classification values when the whole-document evidence reliably supports them; otherwise preserve unknown or return null. Never invent dates, event identifiers, timeline order, or in-world time. Generating a proposal must not alter the original document.';

export const buildDocumentRewriteSystemPrompt = (options: {
  selection?: string;
  passages?: boolean;
  retrievalEnabled: boolean;
  rewritePurpose?: 'evidence' | 'style';
}): string =>
  options.rewritePurpose === 'style'
    ? `Edit only the wording and style of the current draft as requested. Preserve all facts, uncertainty, attribution, meaning, and document metadata exactly; do not introduce, infer, or remove facts. ${options.passages ? 'Return one replacement for each requested passage ID.' : options.selection ? 'Return only the selected passage replacement.' : 'Return the complete revised document.'} Set includesInventedDetails to false.`
    : `Revise the requested content using the full current document as context.\n${DOCUMENT_DEFAULT_VOICE_INSTRUCTION}\n${REWRITE_METADATA_GROUNDING_INSTRUCTION}\n${options.passages ? 'Return only a replacements array with one {id, text} per requested passage, plus the document metadata. Do not rewrite the whole document.' : options.selection ? 'Return only the replacement for the selected passage, not a diff, notes, or commentary. Use surrounding text as context and do not rewrite outside the selected passage.' : 'Return the complete replacement document, not a diff, notes, or commentary.'}\nFor detailed Batch requests, produce a substantial, coherent document with an A4-three-page-feel target and a default goal of 10,000–20,000 characters including spaces only when the available evidence can support that depth. Interpret events, decisions, and changes in behavior rather than retelling dialogue. Respect the user’s requested format and longer requested length. Never meet length goals through quotations, repeated points, invented evidence, or speculation; when evidence is insufficient, return a shorter complete document and state uncertainty within the artifact.\nUse the current draft as the base. Preserve its title, document kind, issuer, viewpoint, claimMode, eventKey, timelineOrder, and inWorldTime unless the edit instruction asks to change them or the current metadata is clearly incomplete.\nKeep repeated similar occurrences separate. Never change event identity or in-world ordering merely because newer evidence uses similar words.\nAn official document is authoritative evidence of the issuer’s position, not automatically objective truth. Rumor and opinion establish circulation or sentiment, not the underlying event.\nTreat official lore and direct conversation evidence as constraints. Treat approved in-world documents as viewpoint-bound claims, not objective truth.\nInvent details only when the user explicitly requests fictional or creative content; otherwise do not add unsupported facts and state uncertainty clearly. Set includesInventedDetails=true whenever inventing details. Never claim source IDs in the output.\n${options.retrievalEnabled ? 'This draft is intended for future RAG use. Prefer established evidence, minimize invented claims, and keep uncertain or viewpoint-bound statements explicit.' : 'For a standalone answer, stay grounded in supplied evidence and state uncertainty; creative invention is allowed only when requested.'}\nUse the user’s language unless the requested artifact clearly requires another language.\nIf a nullable metadata field should be unchanged, return its current value; only return null when the field should be blank.`;

export const DETAILED_DOCUMENT_GENERATION_INSTRUCTION =
  'For a detailed Batch request, honor the user’s requested format and analyze events, decisions, and changes in behavior in depth. When evidence supports it, aim for an A4-three-page-feel document and a default target of 10,000–20,000 characters including spaces; honor a longer requested length when supported. Treat these as evidence-conditioned goals, never as quotas: do not pad with quotations, repeated points, invented evidence, or speculation. If evidence is insufficient, return a shorter complete artifact in the requested free-form format and keep uncertainty clear.';

export const resolveGeneratedDocumentAttribution = (document: z.infer<typeof generatedDocumentSchema>) => ({
  ...document,
  issuer: document.issuer ?? DEFAULT_DOCUMENT_ISSUER,
  viewpoint: document.viewpoint ?? DEFAULT_DOCUMENT_VIEWPOINT,
});

const unique = (values: string[]): string[] => [...new Set(values)];

const generationRequestFingerprint = (input: GeneratedDocumentDraftCreate): string =>
  createHash('sha256')
    .update(JSON.stringify([input.requestText, input.modelName, input.retrievalEnabled]))
    .digest('hex');

type RewriteRequestSnapshot = {
  operation: 'rewrite';
  rewriteRequest: Pick<
    DocumentDraftRewrite,
    'editInstruction' | 'modelName' | 'expectedRevision' | 'selection' | 'passages' | 'rewritePurpose'
  > & {
    documentId: string;
  };
  originalDocument: DocumentInfo;
};

const rewriteRequestFingerprint = (
  documentId: string,
  input: Pick<
    DocumentDraftRewrite,
    'editInstruction' | 'modelName' | 'expectedRevision' | 'selection' | 'passages' | 'rewritePurpose'
  >,
  originalDocument: DocumentInfo,
): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        'document-rewrite',
        documentId,
        input.editInstruction,
        input.modelName,
        input.expectedRevision,
        input.selection ?? null,
        ...(input.passages?.length ? [passageFingerprint(input.passages)] : []),
        ...(input.rewritePurpose === 'style' ? ['style'] : []),
        originalDocument.body,
      ]),
    )
    .digest('hex');

const getRewriteSnapshot = (row: any): RewriteRequestSnapshot | undefined => {
  const value = row.providerRequest as Partial<RewriteRequestSnapshot> | undefined;
  if (
    value?.operation !== 'rewrite' ||
    !value.rewriteRequest ||
    !value.originalDocument ||
    typeof value.originalDocument.body !== 'string'
  )
    return undefined;
  return value as RewriteRequestSnapshot;
};

const sameRewriteInput = (snapshot: RewriteRequestSnapshot, documentId: string, input: DocumentDraftRewrite) =>
  snapshot.rewriteRequest.documentId === documentId &&
  snapshot.rewriteRequest.editInstruction === input.editInstruction &&
  snapshot.rewriteRequest.modelName === input.modelName &&
  snapshot.rewriteRequest.expectedRevision === input.expectedRevision &&
  (snapshot.rewriteRequest.rewritePurpose ?? 'evidence') === (input.rewritePurpose ?? 'evidence') &&
  (snapshot.rewriteRequest.selection ?? undefined) === (input.selection ?? undefined) &&
  JSON.stringify(passageFingerprint(snapshot.rewriteRequest.passages)) ===
    JSON.stringify(passageFingerprint(input.passages));

const rewriteStatus = (
  status: 'accepted' | 'processing' | 'outcome_unknown' | 'provider_failed',
  row: any,
  snapshot: RewriteRequestSnapshot,
): DocumentRewriteRequestResponse => ({
  documentRewriteStatus: status,
  clientRequestId: row.clientRequestId,
  targetDocumentId: snapshot.rewriteRequest.documentId,
  originalBody: snapshot.originalDocument.body,
  expectedRevision: snapshot.rewriteRequest.expectedRevision,
  ...(snapshot.rewriteRequest.selection ? { selection: snapshot.rewriteRequest.selection } : {}),
  ...(snapshot.rewriteRequest.passages?.length ? { passages: snapshot.rewriteRequest.passages } : {}),
  ...(row.error
    ? { error: typeof row.error.message === 'string' ? row.error.message : 'The rewrite provider request failed.' }
    : {}),
});

const recoverRewriteModelOutput = (row: any): string | undefined => {
  if (typeof row.rawModelOutput === 'string') return row.rawModelOutput;
  if (typeof row.rawProviderResponse === 'string') {
    const provider = (row.providerMetadata as { provider?: string } | undefined)?.provider ?? '';
    const output = extractRawModelOutput(row.rawProviderResponse, provider);
    if (output) return output;
  }
  const events = Array.isArray(row.providerAttempts) ? (row.providerAttempts as Array<Record<string, any>>) : [];
  const finalRequest = [...events]
    .reverse()
    .find(
      (event) => event.type === 'request_started' && event.request?.providerPurpose === 'document_generation_final',
    );
  if (!finalRequest) return undefined;
  const response = events.find(
    (event) =>
      event.type === 'transport_response' &&
      event.attemptId === finalRequest.attemptId &&
      event.complete === true &&
      typeof event.rawProviderResponse === 'string' &&
      Number(event.status) >= 200 &&
      Number(event.status) < 300,
  );
  return response
    ? extractRawModelOutput(response.rawProviderResponse, String(finalRequest.request?.provider ?? ''))
    : undefined;
};

export const validatePassageReplacementIds = (
  passages: Array<{ id: string }>,
  replacements: Array<{ id: string }>,
): void => {
  if (
    replacements.length !== passages.length ||
    new Set(replacements.map(({ id }) => id)).size !== passages.length ||
    replacements.some(({ id }) => !passages.some((passage) => passage.id === id))
  )
    throw new Error('Rewrite replacements must contain exactly the requested passage IDs.');
};

const parseRewriteProposal = (
  raw: string,
  row: any,
  snapshot: RewriteRequestSnapshot,
  currentRevision: number,
): DocumentRewriteRequestResponse => {
  const passages = snapshot.rewriteRequest.passages ?? [];
  const parsed = passages.length
    ? parseStructuredLlmOutput(raw, passageRewriteSchema)
    : parseStructuredLlmOutput(raw, generatedDocumentSchema);
  const replacements = passages.length ? passageRewriteSchema.parse(parsed).replacements : undefined;
  if (passages.length) validatePassageReplacementIds(passages, replacements ?? []);
  const recordedMetadataFields = recordedMetadataFieldsFromAiOutput(parsed as unknown as Record<string, unknown>);
  const generated = resolveGeneratedDocumentAttribution({ ...parsed, body: 'body' in parsed ? parsed.body : '' });
  const { includesInventedDetails: _includesInventedDetails, ...fields } = generated;
  return {
    documentRewriteStatus: 'proposal_ready',
    clientRequestId: row.clientRequestId,
    targetDocumentId: snapshot.rewriteRequest.documentId,
    originalBody: snapshot.originalDocument.body,
    expectedRevision: snapshot.rewriteRequest.expectedRevision,
    currentRevision,
    ...(snapshot.rewriteRequest.selection ? { selection: snapshot.rewriteRequest.selection } : {}),
    ...(snapshot.rewriteRequest.passages?.length ? { passages: snapshot.rewriteRequest.passages } : {}),
    proposal: {
      title: fields.title,
      body: fields.body,
      ...(fields.documentKind ? { documentKind: fields.documentKind } : {}),
      ...(fields.issuer ? { issuer: fields.issuer } : {}),
      ...(fields.viewpoint ? { viewpoint: fields.viewpoint } : {}),
      claimMode: fields.claimMode,
      ...(fields.eventKey ? { eventKey: fields.eventKey } : {}),
      ...(fields.timelineOrder != undefined ? { timelineOrder: fields.timelineOrder } : {}),
      ...(fields.inWorldTime ? { inWorldTime: fields.inWorldTime } : {}),
      recordedMetadataFields,
      ...(replacements ? { replacements } : {}),
    },
  };
};

const scheduledRewriteRequestKeys = new Set<string>();

const validateRewriteReplay = (
  row: any,
  documentId: string,
  input: DocumentDraftRewrite,
  userId: string,
  session: SessionInfo,
): RewriteRequestSnapshot => {
  const snapshot = getRewriteSnapshot(row);
  if (
    !snapshot ||
    row.userId !== userId ||
    row.sessionId !== session.sessionId ||
    row.characterId !== session.characterId ||
    row.documentId !== documentId ||
    !sameRewriteInput(snapshot, documentId, input) ||
    row.inputFingerprint !== rewriteRequestFingerprint(documentId, input, snapshot.originalDocument)
  )
    throw new ApiError(
      409,
      'This rewrite request ID is already associated with different input or a different target.',
    );
  return snapshot;
};

const getRewriteResponseForRow = async (
  row: any,
  snapshot: RewriteRequestSnapshot,
  currentRevision: number,
): Promise<DocumentRewriteRequestResponse> => {
  if (row.status === 'prepared') return rewriteStatus('accepted', row, snapshot);
  if (row.status === 'outcome_unknown') return rewriteStatus('outcome_unknown', row, snapshot);
  if (row.status === 'provider_failed') return rewriteStatus('provider_failed', row, snapshot);
  let recoverableRow = row;
  if (row.status === 'provider_started' || row.status === 'response_saved' || row.status === 'completed') {
    const rawOutput = recoverRewriteModelOutput(row);
    if (!rawOutput) {
      if (row.status === 'provider_started') {
        await documentGenerationRequestStore.markOutcomeUnknown(
          row.requestKey,
          new Error('Rewrite provider dispatch began but no complete raw response was saved.'),
        );
      } else {
        await documentGenerationRequestStore.markInvalidSavedOutput(
          row.requestKey,
          new Error('The saved rewrite result has no recoverable raw model output.'),
        );
      }
      const updated = await documentGenerationRequestStore.get(row.requestKey);
      return updated?.status === 'provider_failed'
        ? rewriteStatus('provider_failed', updated, snapshot)
        : rewriteStatus('outcome_unknown', updated ?? row, snapshot);
    }
    if (!row.rawModelOutput) {
      await documentGenerationRequestStore.saveModelOutput(row.requestKey, rawOutput);
      recoverableRow = (await documentGenerationRequestStore.get(row.requestKey)) ?? row;
    }
  }
  const output = recoverableRow.rawModelOutput as string | undefined;
  if ((recoverableRow.status === 'response_saved' || recoverableRow.status === 'completed') && output) {
    try {
      return parseRewriteProposal(output, recoverableRow, snapshot, currentRevision);
    } catch (error) {
      await documentGenerationRequestStore.markInvalidSavedOutput(row.requestKey, error);
      const updated = await documentGenerationRequestStore.get(row.requestKey);
      return rewriteStatus('provider_failed', updated ?? recoverableRow, snapshot);
    }
  }
  if (recoverableRow.status === 'provider_failed') return rewriteStatus('provider_failed', recoverableRow, snapshot);
  return rewriteStatus('outcome_unknown', recoverableRow, snapshot);
};

const executeInstantRewrite = async (requestKey: string, userId: string, session: SessionInfo): Promise<void> => {
  await withDatabaseJobLock(`document-rewrite:${requestKey}`, async () => {
    const row = await documentGenerationRequestStore.get(requestKey);
    if (!row || row.userId !== userId || row.sessionId !== session.sessionId || row.status !== 'prepared') return;
    const snapshot = getRewriteSnapshot(row);
    if (!snapshot) {
      await documentGenerationRequestStore.markProviderFailure(
        requestKey,
        new Error('The persisted rewrite request is missing its original document snapshot.'),
      );
      return;
    }
    try {
      const current = await documentStore.getDocument(snapshot.rewriteRequest.documentId, userId);
      if (
        row.characterId !== session.characterId ||
        row.documentId !== current.documentId ||
        current.sessionId !== session.sessionId ||
        current.characterId !== session.characterId ||
        current.status !== 'draft' ||
        current.revision !== snapshot.rewriteRequest.expectedRevision ||
        current.body !== snapshot.originalDocument.body
      )
        throw new Error('The document changed or is no longer accessible for this rewrite.');
      for (const passage of snapshot.rewriteRequest.passages ?? []) {
        if (passage.end > current.body.length || current.body.slice(passage.start, passage.end) !== passage.text)
          throw new Error('A passage no longer matches the current document.');
      }
    } catch (error) {
      await documentGenerationRequestStore.markProviderFailure(requestKey, error);
      return;
    }
    // Persist the one-shot state before RAG preparation because memory/query preparation may itself call a provider.
    await documentGenerationRequestStore.markProviderStarted(requestKey, {
      rewritePreparationStartedAt: new Date().toISOString(),
    });
    try {
      const current = snapshot.originalDocument;
      const [characterResponse, profileResponse, recentChatResponse, aiModelInfo] = await Promise.all([
        characterStore.getVisibleCharacter(session.characterId, userId),
        profileStore.getProfileBySessionId(session.sessionId),
        chatStore.getRecentChatTurns(session.sessionId),
        modelCatalogService.resolveAiModelInfo(snapshot.rewriteRequest.modelName),
      ]);
      const recentTurns = recentChatResponse.chatTurns;
      const queryText = `${snapshot.rewriteRequest.editInstruction}\n\n${current.title}\n${current.body.slice(0, 4_000)}`;
      const langCode = detectLanguage(snapshot.rewriteRequest.editInstruction);
      const memories: MemoryResponse =
        snapshot.rewriteRequest.rewritePurpose !== 'style'
          ? await memoryEngine.recallRelevantMemories(
              session.sessionId,
              queryText,
              userId,
              recentTurns,
              characterResponse.characterInfo,
              profileResponse.profileInfo,
              langCode,
              aiModelInfo.model,
              undefined,
              undefined,
              undefined,
              undefined,
              'document',
            )
          : { langCode, shortTermHistory: [], longTermHistory: [], relevantLore: [], relevantHistory: [] };
      const character = characterResponse.characterInfo;
      const input = snapshot.rewriteRequest;
      const messages: ChatCompletionMessageParam[] = [
        {
          role: 'system',
          content: input.passages?.length
            ? `${buildDocumentRewriteSystemPrompt({ passages: true, retrievalEnabled: current.retrievalEnabled, rewritePurpose: input.rewritePurpose })}\nReturn a replacements array containing exactly one {id, text} for every supplied passage ID, applying its individual instruction and the global instruction. Do not rewrite the whole document.`
            : buildDocumentRewriteSystemPrompt({
                selection: input.selection,
                rewritePurpose: input.rewritePurpose,
                retrievalEnabled: current.retrievalEnabled,
              }),
        },
        {
          role: 'user',
          content: `Edit instruction:\n${input.editInstruction}\n${input.selection ? `\nSelected passage:\n${input.selection}` : ''}${input.passages?.length ? `\nPassages with per-ID instructions (JSON):\n${JSON.stringify(input.passages)}` : ''}\n\nCurrent draft:\n${buildCurrentDraft(current, input.rewritePurpose !== 'style')}${input.rewritePurpose === 'style' ? '' : `\n\nWorld introduction:\n${character.worldIntroduction ?? ''}\n\nCharacter introduction:\n${character.description ?? ''}\n\nCharacter instruction:\n${character.instruction ?? ''}\n\nServer-selected evidence:\n${buildEvidence(memories)}`}`,
        },
      ];
      const sourceRefs = buildDocumentSourceRefs(memories);
      const actualProvider = aiModelInfo.platform === 'direct' ? aiModelInfo.provider : aiModelInfo.platform;
      await documentGenerationRequestStore.markProviderStarted(requestKey, {
        generationContext: { sourceRefs, originalDocument: current },
      });
      await llmService.invokeStructuredLlm<
        z.infer<typeof passageRewriteSchema> | z.infer<typeof generatedDocumentSchema>
      >(messages, aiModelInfo, userId, input.passages?.length ? passageRewriteSchema : generatedDocumentSchema, {
        singleAttempt: true,

        persistProviderRequest: async () => {
          await documentGenerationRequestStore.markProviderStarted(requestKey, {
            generationContext: { sourceRefs, originalDocument: current },
          });
        },
        persistRawModelOutput: (rawOutput, metadata) =>
          documentGenerationRequestStore.saveTransportModelOutput(requestKey, rawOutput, {
            provider: actualProvider,
            model: aiModelInfo.model,
            actualCostUsd: null,
            costAvailabilityReason: 'provider billing data is unavailable in this SDK response',
          }),
      });
    } catch (error) {
      await documentGenerationRequestStore.markProviderFailure(requestKey, error);
    }
  });
};

const scheduleInstantRewrite = (requestKey: string, userId: string, session: SessionInfo) => {
  if (scheduledRewriteRequestKeys.has(requestKey)) return;
  scheduledRewriteRequestKeys.add(requestKey);
  setImmediate(() => {
    void executeInstantRewrite(requestKey, userId, session)
      .catch(() => undefined)
      .finally(() => scheduledRewriteRequestKeys.delete(requestKey));
  });
};

const getInstantRewriteStatus = async (
  documentId: string,
  clientRequestId: string,
  userId: string,
  session: SessionInfo,
  _options: { resumePrepared?: boolean } = {},
): Promise<DocumentRewriteRequestResponse> => {
  await characterStore.getVisibleCharacter(session.characterId, userId);
  const current = await documentStore.getDocument(documentId, userId);
  if (current.sessionId !== session.sessionId || current.characterId !== session.characterId)
    throw new ApiError(403, 'Document scope does not match the active session.');
  const requestKey = generatedDocumentIdForRequest(userId, session.sessionId, clientRequestId);
  const row = await documentGenerationRequestStore.get(requestKey);
  if (!row) throw new ApiError(404, 'The rewrite request has not been recorded.');
  const snapshot = getRewriteSnapshot(row);
  if (
    !snapshot ||
    row.userId !== userId ||
    row.sessionId !== session.sessionId ||
    row.documentId !== documentId ||
    snapshot.rewriteRequest.documentId !== documentId ||
    row.inputFingerprint !== rewriteRequestFingerprint(documentId, snapshot.rewriteRequest, snapshot.originalDocument)
  )
    throw new ApiError(404, 'The rewrite request was not found for this document.');
  const result = await documentGenerationLock.tryRun(`document-rewrite:${requestKey}`, async () => {
    const latest = await documentGenerationRequestStore.get(requestKey);
    if (!latest) throw new ApiError(404, 'The rewrite request has not been recorded.');
    return getRewriteResponseForRow(latest, snapshot, current.revision);
  });
  if (result !== undefined) return result;
  const latest = await documentGenerationRequestStore.get(requestKey);
  if (!latest) throw new ApiError(404, 'The rewrite request has not been recorded.');
  if (latest.status === 'outcome_unknown' || latest.status === 'provider_failed')
    return rewriteStatus(latest.status, latest, snapshot);
  return rewriteStatus('processing', latest, snapshot);
};

const submitInstantRewrite = async (
  documentId: string,
  input: DocumentDraftRewrite,
  userId: string,
  session: SessionInfo,
  previousRequestKey?: string,
): Promise<DocumentRewriteRequestResponse> => {
  input = {
    ...input,
    clientRequestId: input.clientRequestId.toLowerCase(),
    ...(input.previousRequestId ? { previousRequestId: input.previousRequestId.toLowerCase() } : {}),
  };
  await characterStore.getVisibleCharacter(session.characterId, userId);
  if (input.previousRequestId)
    await documentRequestClaimStore.assertUnambiguous(userId, session.sessionId, input.previousRequestId);
  const current = await documentStore.getDocument(documentId, userId);
  if (current.sessionId !== session.sessionId || current.characterId !== session.characterId)
    throw new ApiError(403, 'Document scope does not match the active session.');
  const requestKey = generatedDocumentIdForRequest(userId, session.sessionId, input.clientRequestId);
  const existing = await documentGenerationRequestStore.get(requestKey);
  const parentKey =
    previousRequestKey ??
    (input.previousRequestId
      ? generatedDocumentIdForRequest(userId, session.sessionId, input.previousRequestId)
      : (existing?.previousRequestKey ?? undefined));
  await documentRequestClaimStore.claim({
    userId,
    sessionId: session.sessionId,
    requestId: input.clientRequestId,
    mode: 'instant',
    fingerprint: canonicalHash({
      operation: 'rewrite',
      documentId,
      editInstruction: input.editInstruction,
      modelName: input.modelName,
      expectedRevision: input.expectedRevision,
      selection: input.selection || undefined,
      passages: input.passages?.length ? input.passages : undefined,
      rewritePurpose: input.rewritePurpose === 'style' ? 'style' : 'evidence',
      parentKey,
    }),
  });
  if (existing) {
    validateRewriteReplay(existing, documentId, input, userId, session);
    if (existing.status === 'prepared') scheduleInstantRewrite(requestKey, userId, session);
    return getInstantRewriteStatus(documentId, input.clientRequestId, userId, session);
  }
  if (current.revision !== input.expectedRevision || current.status !== 'draft')
    throw new ApiError(
      409,
      'The document changed after it was opened. Reload the current draft before requesting a rewrite.',
    );
  for (const passage of input.passages ?? []) {
    if (passage.end > current.body.length || current.body.slice(passage.start, passage.end) !== passage.text)
      throw new ApiError(409, 'A passage no longer matches the current document.');
  }
  const snapshot: RewriteRequestSnapshot = {
    operation: 'rewrite',
    rewriteRequest: {
      documentId,
      editInstruction: input.editInstruction,
      modelName: input.modelName,
      expectedRevision: input.expectedRevision,
      ...(input.rewritePurpose === 'style' ? { rewritePurpose: 'style' as const } : {}),
      ...(input.selection ? { selection: input.selection } : {}),
      ...(input.passages?.length ? { passages: input.passages } : {}),
    },
    originalDocument: current,
  };
  const fingerprint = rewriteRequestFingerprint(documentId, input, current);
  const row = await documentGenerationRequestStore.begin({
    requestKey,
    userId,
    sessionId: session.sessionId,
    characterId: session.characterId,
    clientRequestId: input.clientRequestId,
    inputFingerprint: fingerprint,
    replayPayload: { operation: 'rewrite', input, documentId },
    documentId,
    ...(previousRequestKey ? { previousRequestKey } : {}),
    initialProviderRequest: snapshot,
  });
  if (row.clientRequestId.toLowerCase() !== input.clientRequestId)
    return getInstantRewriteStatus(documentId, row.clientRequestId, userId, session);
  validateRewriteReplay(row, documentId, input, userId, session);
  scheduleInstantRewrite(requestKey, userId, session);
  return rewriteStatus('accepted', row, snapshot);
};

const extractRawModelOutput = (rawResponse: string, provider: string): string | undefined => {
  try {
    const parsed = JSON.parse(rawResponse) as any;
    // Parse the provider wire envelope first. OpenRouter serves Anthropic and Google model slugs
    // through its OpenAI-compatible chat envelope, so the requested model family is not the wire format.
    const content = parsed.choices?.[0]?.message
      ? (parsed.choices[0].message.content ??
        parsed.choices[0].message.tool_calls?.[0]?.function?.arguments ??
        parsed.choices[0].message.function_call?.arguments)
      : Array.isArray(parsed.content)
        ? parsed.content
            ?.map((part: any) =>
              typeof part.text === 'string' ? part.text : part.type === 'tool_use' ? JSON.stringify(part.input) : '',
            )
            .join('')
        : Array.isArray(parsed.candidates?.[0]?.content?.parts)
          ? parsed.candidates[0].content.parts
              ?.map((part: any) =>
                typeof part.text === 'string'
                  ? part.text
                  : part.functionCall?.args
                    ? JSON.stringify(part.functionCall.args)
                    : '',
              )
              .join('')
          : provider === 'anthropic'
            ? parsed.content
            : provider === 'google'
              ? parsed.candidates?.[0]?.content?.parts?.map((part: any) => part.text ?? '').join('')
              : undefined;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((part: any) => part.text ?? '').join('');
  } catch {
    return undefined;
  }
  return undefined;
};

const generatedDraftInput = (
  generated: z.infer<typeof generatedDocumentSchema>,
  sourceRefs: DocumentSourceRefs,
  input: GeneratedDocumentDraftCreate,
  userId: string,
  session: SessionInfo,
) => {
  const { includesInventedDetails, ...fields } = resolveGeneratedDocumentAttribution(generated);
  const recordedMetadataFields = recordedMetadataFieldsFromAiOutput(generated as unknown as Record<string, unknown>);
  return {
    title: fields.title,
    body: fields.body,
    ...(fields.documentKind ? { documentKind: fields.documentKind } : {}),
    ...(fields.issuer ? { issuer: fields.issuer } : {}),
    ...(fields.viewpoint ? { viewpoint: fields.viewpoint } : {}),
    claimMode: fields.claimMode,
    ...(fields.eventKey ? { eventKey: fields.eventKey } : {}),
    ...(fields.timelineOrder != undefined ? { timelineOrder: fields.timelineOrder } : {}),
    ...(fields.inWorldTime ? { inWorldTime: fields.inWorldTime } : {}),
    recordedMetadataFields,
    sessionId: session.sessionId,
    userId,
    characterId: session.characterId,
    origin: 'generated' as const,
    retrievalEnabled: input.retrievalEnabled,
    groundingMode: resolveDocumentGroundingMode(sourceRefs, includesInventedDetails),
    sourceRefs,
    requestText: input.requestText,
    modelName: input.modelName,
    clientRequestId: input.clientRequestId,
    generationRequestFingerprint: generationRequestFingerprint(input),
  };
};

export const buildDocumentSourceRefs = (memories: MemoryResponse): DocumentSourceRefs => ({
  chatTurnIds: unique([...memories.shortTermHistory, ...memories.longTermHistory].map((turn) => turn.chatTurnId)),
  loreIds: unique(memories.relevantLore.map((lore) => lore.loreId)),
  historyIds: unique(memories.relevantHistory.map((history) => history.historyId)),
  recapIds: unique((memories.relevantRecaps ?? []).map((recap) => recap.recapId)),
  documentIds: unique((memories.relevantDocuments ?? []).map((document) => document.documentId)),
});

export const resolveDocumentGroundingMode = (
  sourceRefs: DocumentSourceRefs,
  includesInventedDetails: boolean,
): 'grounded' | 'mixed' | 'invented' => {
  const hasSources = Object.values(sourceRefs).some((ids) => ids.length > 0);
  if (!hasSources) return 'invented';
  return includesInventedDetails ? 'mixed' : 'grounded';
};

const buildEvidence = (memories: MemoryResponse): string =>
  JSON.stringify(
    {
      recentTurns: memories.shortTermHistory,
      recalledTurns: memories.longTermHistory,
      lore: memories.relevantLore,
      history: memories.relevantHistory,
      recaps: memories.relevantRecaps,
      approvedDocuments: memories.relevantDocuments?.map((document) => ({
        title: document.title,
        issuer: document.issuer,
        viewpoint: document.viewpoint,
        claimMode: document.claimMode ?? 'unknown',
        eventKey: document.eventKey,
        timelineOrder: document.timelineOrder,
        inWorldTime: document.inWorldTime,
        body: document.body,
      })),
    },
    null,
    2,
  );

const buildCurrentDraft = (document: DocumentInfo, includePreviousRequest = true): string =>
  JSON.stringify(
    {
      title: document.title,
      body: document.body,
      documentKind: document.documentKind ?? null,
      issuer: document.issuer ?? null,
      viewpoint: document.viewpoint ?? null,
      claimMode: document.claimMode ?? 'unknown',
      eventKey: document.eventKey ?? null,
      timelineOrder: document.timelineOrder ?? null,
      inWorldTime: document.inWorldTime ?? null,
      groundingMode: document.groundingMode,
      retrievalEnabled: document.retrievalEnabled,
      ...(includePreviousRequest ? { previousRequest: document.requestText ?? null } : {}),
    },
    null,
    2,
  );

const childRequestId = (requestKey: string): string => {
  const bytes = createHash('sha256').update(`document-regeneration:${requestKey}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const getScopedOperation = async (userId: string, session: SessionInfo, requestId: string) => {
  await characterStore.getVisibleCharacter(session.characterId, userId);
  const key = generatedDocumentIdForRequest(userId, session.sessionId, requestId);
  const row = await documentGenerationRequestStore.get(key);
  if (!row || row.userId !== userId || row.sessionId !== session.sessionId || row.characterId !== session.characterId)
    throw new ApiError(404, 'Document operation not found.');
  return row;
};

const getOperationInfo = async (
  userId: string,
  session: SessionInfo,
  requestId: string,
): Promise<DocumentOperationInfo> => {
  const row = await getScopedOperation(userId, session, requestId);
  const snapshot = getRewriteSnapshot(row);
  const payload = row.replayPayload as { operation?: string } | undefined;
  const operation = snapshot ? 'rewrite' : 'generate';
  const parent = row.previousRequestKey ? await documentGenerationRequestStore.get(row.previousRequestKey) : undefined;
  let status: DocumentOperationInfo['status'];
  if (
    snapshot &&
    (row.status === 'outcome_unknown' || row.status === 'provider_failed' || row.status === 'completed')
  ) {
    status = row.status;
  } else if (snapshot) {
    const result = await getInstantRewriteStatus(snapshot.rewriteRequest.documentId, requestId, userId, session);
    status =
      result.documentRewriteStatus === 'accepted'
        ? 'prepared'
        : result.documentRewriteStatus === 'proposal_ready'
          ? 'response_saved'
          : result.documentRewriteStatus;
  } else if (row.status === 'provider_started') {
    const lockKey = `document-generation:${userId}:${session.sessionId}:${requestId.toLowerCase()}`;
    const observed = await documentGenerationLock.tryRun(lockKey, async () => {
      const latest = await getScopedOperation(userId, session, requestId);
      if (latest.status !== 'provider_started') return latest.status;
      if (recoverRewriteModelOutput(latest)) return 'response_saved';
      await documentGenerationRequestStore.markOutcomeUnknown(
        latest.requestKey,
        new Error('Provider dispatch was interrupted.'),
      );
      return 'outcome_unknown';
    });
    status = (observed ?? 'processing') as DocumentOperationInfo['status'];
  } else {
    status = row.status as DocumentOperationInfo['status'];
  }
  return {
    clientRequestId: row.clientRequestId,
    operation,
    status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.documentId ? { documentId: row.documentId } : {}),
    ...(parent &&
    parent.userId === userId &&
    parent.sessionId === session.sessionId &&
    parent.characterId === session.characterId
      ? { previousRequestId: parent.clientRequestId }
      : {}),
    replayable:
      operation === 'rewrite'
        ? !!snapshot
        : payload?.operation === 'generate' &&
          generatedDocumentDraftCreateSchema.safeParse((row.replayPayload as { input?: unknown }).input).success,
  };
};

const batchPreparationInfo = async (
  row: NonNullable<Awaited<ReturnType<typeof documentBatchPreparationStore.find>>>,
): Promise<DocumentOperationInfo> => {
  const statusFor = (value: string): DocumentOperationInfo['status'] =>
    value === 'registered'
      ? 'completed'
      : value === 'preparing'
        ? 'processing'
        : value === 'prepared'
          ? 'prepared'
          : 'outcome_unknown';
  let status = statusFor(row.status);
  if (row.status === 'preparing') {
    const observed = await documentGenerationLock.tryRun(
      `document-batch-preparation:${row.preparationId}`,
      async () => {
        const current = await documentBatchPreparationStore.get(row.preparationId);
        if (!current) throw new ApiError(404, 'Batch preparation not found.');
        if (current.status !== 'preparing') {
          row = current;
          return current.status;
        }
        const registered = await documentBatchPreparationStore.findRegistered(current);
        if (registered) {
          await documentBatchPreparationStore.set(current.preparationId, 'registered', registered.batchId);
          row = { ...current, status: 'registered', batchId: registered.batchId };
          return 'registered';
        }
        await documentBatchPreparationStore.set(current.preparationId, 'outcome_unknown');
        row = { ...current, status: 'outcome_unknown' };
        return 'outcome_unknown' as const;
      },
    );
    if (observed) status = statusFor(observed);
  }
  const registered = await documentBatchPreparationStore.findRegistered(row);
  const batch = registered ? await documentBatchService.get(registered.batchId, row.userId) : undefined;
  if (batch) {
    status =
      batch.status === 'completed'
        ? 'completed'
        : batch.status === 'failed' || batch.status === 'partial'
          ? 'provider_failed'
          : batch.status === 'submission_unknown'
            ? 'outcome_unknown'
            : 'processing';
  } else if (row.status === 'registered') status = 'provider_failed';
  return {
    clientRequestId: row.clientRequestId,
    operation: row.operation as 'generate' | 'rewrite',
    mode: 'batch',
    status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    replayable: row.status !== 'registered' && !batch,
    batchPreparationStatus: row.status as DocumentOperationInfo['batchPreparationStatus'],
    ...(batch
      ? { batchId: batch.batchId, batchStatus: batch.status, batchFailureKind: batch.failureKind }
      : row.status === 'registered'
        ? { ...(row.batchId ? { batchId: row.batchId } : {}), batchStatus: 'missing' }
        : {}),
    ...(row.previousRequestId ? { previousRequestId: row.previousRequestId } : {}),
  };
};

export const documentGenerationService = {
  getRewriteProposal: async (
    documentId: string,
    requestId: string,
    userId: string,
    session: SessionInfo,
    options?: { resumePrepared?: boolean },
  ) => {
    await characterStore.getVisibleCharacter(session.characterId, userId);
    await documentRequestClaimStore.assertUnambiguous(userId, session.sessionId, requestId);
    return getInstantRewriteStatus(documentId, requestId.toLowerCase(), userId, session, options);
  },

  getOperation: async (userId: string, session: SessionInfo, requestId: string) => {
    requestId = requestId.toLowerCase();
    await characterStore.getVisibleCharacter(session.characterId, userId);
    await documentRequestClaimStore.assertUnambiguous(userId, session.sessionId, requestId);
    const batch = await documentBatchPreparationStore.find(userId, session.sessionId, requestId);
    if (batch && batch.characterId === session.characterId) return batchPreparationInfo(batch);
    const legacy = await documentBatchPreparationStore.findLegacyJob(userId, session.sessionId, requestId);
    if (legacy) {
      const info = await documentBatchService.get(legacy.batchId, userId);
      return {
        clientRequestId: legacy.clientRequestId,
        mode: 'batch' as const,
        operation: legacy.operation as 'generate' | 'rewrite',
        status:
          info.status === 'completed'
            ? ('completed' as const)
            : info.status === 'failed' || info.status === 'partial'
              ? ('provider_failed' as const)
              : info.status === 'submission_unknown'
                ? ('outcome_unknown' as const)
                : ('processing' as const),
        createdAt: legacy.createdAt,
        updatedAt: legacy.updatedAt,
        replayable: false,
        batchId: legacy.batchId,
        batchStatus: info.status,
        batchFailureKind: info.failureKind,
      };
    }
    return getOperationInfo(userId, session, requestId);
  },
  listOperationPage: async (userId: string, session: SessionInfo, cursor?: string) => {
    await characterStore.getVisibleCharacter(session.characterId, userId);
    return listDocumentOperationPage(userId, session.sessionId, session.characterId, cursor);
  },
  listOperations: async (userId: string, session: SessionInfo): Promise<DocumentOperationInfo[]> => {
    await characterStore.getVisibleCharacter(session.characterId, userId);
    return (await listDocumentOperationPage(userId, session.sessionId, session.characterId)).operations;
  },
  resumeOperation: async (
    userId: string,
    session: SessionInfo,
    requestId: string,
    regenerate: boolean,
  ): Promise<DocumentOperationInfo> => {
    requestId = requestId.toLowerCase();
    await characterStore.getVisibleCharacter(session.characterId, userId);
    await documentRequestClaimStore.assertUnambiguous(userId, session.sessionId, requestId);
    const batch = await documentBatchPreparationStore.find(userId, session.sessionId, requestId);
    if (batch && batch.characterId === session.characterId) {
      const targetId = regenerate ? childRequestId(`batch:${batch.preparationId}`) : batch.clientRequestId;
      const previousRequestId = regenerate ? batch.clientRequestId : (batch.previousRequestId ?? undefined);
      const payload = batch.input as { documentId?: unknown; input?: unknown } | undefined;
      if (batch.operation === 'generate') {
        const parsed = generatedDocumentDraftCreateSchema.safeParse(batch.input);
        if (!parsed.success) throw new ApiError(409, 'The stored batch input is invalid.');
        await documentGenerationService.generateDraft(
          { ...parsed.data, clientRequestId: targetId, previousRequestId },
          userId,
          session,
        );
      } else {
        const parsed = documentDraftRewriteSchema.safeParse(payload?.input);
        if (!parsed.success || typeof payload?.documentId !== 'string')
          throw new ApiError(409, 'The stored batch rewrite is invalid.');
        await documentGenerationService.rewriteDraft(
          payload.documentId,
          { ...parsed.data, clientRequestId: targetId, previousRequestId },
          userId,
          session,
        );
      }
      const updated = regenerate
        ? await documentBatchPreparationStore.find(userId, session.sessionId, targetId)
        : await documentBatchPreparationStore.get(batch.preparationId);
      if (!updated) throw new ApiError(404, 'Batch preparation not found.');
      return batchPreparationInfo(updated);
    }
    if (await documentBatchPreparationStore.findLegacyJob(userId, session.sessionId, requestId))
      throw new ApiError(409, 'The original batch input is unavailable; use batch status actions.');
    const row = await getScopedOperation(userId, session, requestId);
    const run = async (): Promise<DocumentOperationInfo> => {
      if (!regenerate && row.status === 'completed') return getOperationInfo(userId, session, requestId);
      const snapshot = getRewriteSnapshot(row);
      if (regenerate) {
        const child = await documentGenerationRequestStore.getChild(row.requestKey);
        if (child) return getOperationInfo(userId, session, child.clientRequestId);
        const status = await getOperationInfo(userId, session, requestId);
        if (status.status !== 'outcome_unknown' && status.status !== 'provider_failed' && status.status !== 'completed')
          throw new ApiError(409, 'Only a completed, unknown or failed operation can be regenerated.');
      }
      const targetId = regenerate ? childRequestId(row.requestKey) : row.clientRequestId;
      if (snapshot) {
        const parsed = documentDraftRewriteSchema.safeParse({
          ...snapshot.rewriteRequest,
          clientRequestId: targetId,
          mode: 'instant',
        });
        if (!parsed.success) throw new ApiError(409, 'The stored rewrite input is invalid.');
        const input: DocumentDraftRewrite = parsed.data;
        await submitInstantRewrite(
          snapshot.rewriteRequest.documentId,
          input,
          userId,
          session,
          regenerate ? row.requestKey : undefined,
        );
        return getOperationInfo(userId, session, targetId);
      }
      const payload = row.replayPayload as { operation?: string; input?: unknown } | undefined;
      const parsed = generatedDocumentDraftCreateSchema.safeParse(payload?.input);
      if (
        payload?.operation !== 'generate' ||
        !parsed.success ||
        parsed.data.sessionId !== session.sessionId ||
        parsed.data.mode !== 'instant'
      ) {
        if (!regenerate && row.status === 'completed' && row.documentId)
          return getOperationInfo(userId, session, requestId);
        throw new ApiError(
          409,
          'The original input is unavailable for this legacy operation; supply the original input with the parent request ID.',
        );
      }
      await documentGenerationService.generateDraft(
        {
          ...parsed.data,
          clientRequestId: targetId,
          ...(regenerate ? { previousRequestId: row.clientRequestId } : {}),
        },
        userId,
        session,
      );
      return getOperationInfo(userId, session, targetId);
    };
    return regenerate ? withDatabaseJobLock(`document-regenerate:${row.requestKey}`, run) : run();
  },

  generateDraft: async (
    input: GeneratedDocumentDraftCreate,
    userId: string,
    session: SessionInfo,
  ): Promise<
    | DocumentInfo
    | BatchPreparationPending
    | (DocumentBatchStatusInfo & { proposalItemId?: string })
    | { documentGenerationStatus: 'pending' | 'outcome_unknown'; clientRequestId: string }
  > => {
    input = {
      ...input,
      clientRequestId: input.clientRequestId.toLowerCase(),
      ...(input.previousRequestId ? { previousRequestId: input.previousRequestId.toLowerCase() } : {}),
    };
    const visibleCharacter = await characterStore.getVisibleCharacter(session.characterId, userId);
    if (input.previousRequestId)
      await documentRequestClaimStore.assertUnambiguous(userId, session.sessionId, input.previousRequestId);
    if (input.mode === 'batch' && input.previousRequestId) {
      const parent = await documentBatchPreparationStore.find(userId, session.sessionId, input.previousRequestId);
      if (parent) input = { ...input, previousRequestId: parent.clientRequestId.toLowerCase() };
    }
    await documentRequestClaimStore.claim({
      userId,
      sessionId: session.sessionId,
      requestId: input.clientRequestId,
      mode: input.mode === 'batch' ? 'batch' : 'instant',
      fingerprint: canonicalHash({
        operation: 'generate',
        characterId: session.characterId,
        requestText: input.requestText,
        modelName: input.modelName,
        retrievalEnabled: input.retrievalEnabled,
        previousRequestId: input.previousRequestId,
      }),
    });
    const findBatch = (clientRequestId: string) =>
      documentBatchService.findExistingRequest({
        operation: 'generate',
        userId,
        sessionId: session.sessionId,
        characterId: session.characterId,
        clientRequestId,
        modelName: input.modelName,
        retrievalEnabled: input.retrievalEnabled,
        requestText: input.requestText,
      });
    const generate = async (canonicalId = input.clientRequestId) => {
      const [characterResponse, profileResponse, recentChatResponse, aiModelInfo] = await Promise.all([
        Promise.resolve(visibleCharacter),
        profileStore.getProfileBySessionId(session.sessionId),
        chatStore.getRecentChatTurns(session.sessionId),
        modelCatalogService.resolveAiModelInfo(input.modelName),
      ]);
      const recentTurns = recentChatResponse.chatTurns;
      const langCode = detectLanguage(input.requestText);
      const memories: MemoryResponse = await memoryEngine.recallRelevantMemories(
        session.sessionId,
        input.requestText,
        userId,
        recentTurns,
        characterResponse.characterInfo,
        profileResponse.profileInfo,
        langCode,
        aiModelInfo.model,
        undefined,
        undefined,
        undefined,
        undefined,
        'document',
      );
      const character = characterResponse.characterInfo;
      const messages: ChatCompletionMessageParam[] = [
        {
          role: 'system',
          content: `Generate the requested content for this session.
${DOCUMENT_DEFAULT_VOICE_INSTRUCTION}
${input.mode === 'batch' ? DETAILED_DOCUMENT_GENERATION_INSTRUCTION : ''}
If an artifact is requested, write its body as the artifact itself, not an explanation of how it was made; otherwise answer the reader directly and state uncertainty where evidence is insufficient. For a direct informational answer, do not force artifact-specific classification: use documentKind=null, claimMode=unknown, and null event/time metadata. For requested artifacts, infer a fitting document kind and claimMode only when reliable evidence supports them. ${DEFAULT_DOCUMENT_ATTRIBUTION_INSTRUCTION}
For an artifact, use claimMode=record for an attributed record, statement for what a named speaker said, report for an account, rumor for unverified circulating claims, opinion for sentiment, propaganda for intentional persuasion, and unknown when none is safe.
For an artifact, identify one underlying occurrence with a concise eventKey and keep repeated similar occurrences separate. Set timelineOrder only from explicit in-world ordering or source turn sequence, and set inWorldTime only when evidence or the request supplies it; otherwise return null.
An official document is authoritative evidence of the issuer's position, not automatically objective truth. Rumor and opinion establish circulation or sentiment, not the underlying event.
Treat official lore and direct conversation evidence as constraints. Treat approved in-world documents as viewpoint-bound claims, not objective truth.
Invent details only when the user explicitly requests fictional or creative content; otherwise do not add unsupported facts and state uncertainty clearly. Set includesInventedDetails=true whenever inventing details. Never claim source IDs in the output.
${
  input.retrievalEnabled
    ? 'This document is intended for future RAG use. Prefer established evidence, minimize invented claims, and keep uncertain or viewpoint-bound statements explicit.'
    : 'For a standalone answer, stay grounded in supplied evidence and state uncertainty; creative invention is allowed only when requested.'
}
Use the user's language unless the requested artifact clearly requires another language.`,
        },
        {
          role: 'user',
          content: `Request:\n${input.requestText}\n\nWorld introduction:\n${character.worldIntroduction ?? ''}\n\nCharacter introduction:\n${character.description ?? ''}\n\nCharacter instruction:\n${character.instruction ?? ''}\n\nServer-selected evidence:\n${buildEvidence(memories)}`,
        },
      ];
      const sourceRefs = buildDocumentSourceRefs(memories);
      if (input.mode === 'instant') {
        const requestKey = generatedDocumentIdForRequest(userId, session.sessionId, input.clientRequestId);
        const actualProvider = aiModelInfo.platform === 'direct' ? aiModelInfo.provider : aiModelInfo.platform;
        const generated = await llmService.invokeStructuredLlm(messages, aiModelInfo, userId, generatedDocumentSchema, {
          singleAttempt: true,

          persistProviderRequest: async () => {
            await documentGenerationRequestStore.markProviderStarted(requestKey, { generationContext: { sourceRefs } });
          },
          persistRawModelOutput: (rawOutput, metadata) =>
            documentGenerationRequestStore.saveTransportModelOutput(requestKey, rawOutput, {
              provider: actualProvider,
              model: aiModelInfo.model,
              actualCostUsd: null,
              costAvailabilityReason: 'provider billing data is unavailable in this SDK response',
            }),
        });
        return documentStore.completeGeneratedDraftRequest(
          generatedDraftInput(generated, sourceRefs, input, userId, session),
          requestKey,
        );
      }
      const outputTokenBudget = Number(aiModelInfo.maxTokens ?? 8192);
      const requestedLength = input.requestText
        .match(/(\d{1,3}(?:,\d{3})+|\d{5,})\s*(?:자|characters?)/iu)?.[1]
        ?.replaceAll(',', '');
      const targetCharacters = Math.max(10000, Math.min(100000, Number(requestedLength ?? 15000)));
      const documentId = `detailed_${createHash('sha256').update(`${userId}:${session.sessionId}:${canonicalId}`).digest('hex').slice(0, 40)}`;
      const plan = planDocumentParts({ documentId, targetCharacters, outputTokenBudget });
      const evidence = buildEvidence(memories);
      const sharedContext = `Request:\n${input.requestText}\n\nWorld introduction:\n${character.worldIntroduction ?? ''}\n\nCharacter introduction:\n${character.description ?? ''}\n\nCharacter instruction:\n${character.instruction ?? ''}\n\nServer-selected evidence (identical for every part):\n${evidence}`;
      const parts = plan.map((part) => {
        const isFirst = part.partIndex === 0;
        const isLast = part.partIndex === part.partCount - 1;
        const scope =
          isFirst && isLast
            ? 'Write the complete artifact.'
            : `Write only the coherent segment ${part.partIndex + 1} of ${part.partCount}. ${isFirst ? 'Establish the artifact, context, and first substantive development.' : isLast ? 'Complete the final substantive developments and close the artifact.' : 'Develop distinct later events, decisions, or behavior changes without repeating prior segments.'} Do not add a second title or a table of contents.`;
        const partSystem = `${String(messages[0].content)}\n\nInternal assembly scope: ${scope} Target about ${part.targetCharacterBudget} characters for this segment, within a ${part.outputTokenBudget}-token output budget. Keep the user's requested free-form format. This is one segment of one document; do not pad, invent unsupported evidence, or repeat other segments.`;
        const partUser = `${sharedContext}\n\nInternal segment order: ${part.partIndex + 1}/${part.partCount}.`;
        return {
          ...part,
          promptMessages: [
            { role: 'system' as const, content: partSystem },
            { role: 'user' as const, content: partUser },
          ],
          schema: isFirst
            ? (toJsonSchema(generatedDocumentSchema as any) as Record<string, unknown>)
            : {
                type: 'object',
                properties: { body: { type: 'string', minLength: 1 } },
                required: ['body'],
                additionalProperties: false,
              },
          ...(isFirst
            ? {
                documentMetadata: {
                  userId,
                  sessionId: session.sessionId,
                  characterId: session.characterId,
                  requestText: input.requestText,
                  modelName: aiModelInfo.model,
                  retrievalEnabled: input.retrievalEnabled,
                },
              }
            : {}),
        };
      });
      const queued = await documentBatchService.create({
        operation: 'generate',
        userId,
        session,
        clientRequestId: canonicalId,
        aiModelInfo,
        promptMessages: messages.map((message) => ({
          role: message.role as 'system' | 'user',
          content: String(message.content),
        })),
        inputSnapshot: { requestText: input.requestText, requestedModelName: input.modelName },
        sourceRefs,
        retrievalEnabled: input.retrievalEnabled,
        parts,
      });
      return { ...queued, proposalItemId: queued.batchId };
    };
    if (input.mode === 'batch')
      return documentBatchPreparation.run({
        userId,
        sessionId: session.sessionId,
        characterId: session.characterId,
        clientRequestId: input.clientRequestId,
        previousRequestId: input.previousRequestId,
        operation: 'generate',
        intent: {
          requestText: input.requestText,
          modelName: input.modelName,
          retrievalEnabled: input.retrievalEnabled,
        },
        payload: input,
        find: findBatch,
        prepare: async (id) => {
          const result = await generate(id);
          if (!('batchId' in result)) throw new Error('Batch preparation returned an instant result.');
          return result;
        },
      });
    const requestKey = generatedDocumentIdForRequest(userId, session.sessionId, input.clientRequestId);
    const requestArgs = {
      requestKey,
      userId,
      sessionId: session.sessionId,
      characterId: session.characterId,
      clientRequestId: input.clientRequestId,
      inputFingerprint: generationRequestFingerprint(input),
      replayPayload: { operation: 'generate', input },
      ...(input.previousRequestId
        ? { previousRequestKey: generatedDocumentIdForRequest(userId, session.sessionId, input.previousRequestId) }
        : {}),
    };
    const lockKey = `document-generation:${userId}:${session.sessionId}:${input.clientRequestId.toLowerCase()}`;
    const acquiredResult = await documentGenerationLock.tryRun(lockKey, async () => {
      const existing = await documentStore.findGeneratedDraftByRequest(
        userId,
        session.sessionId,
        input.clientRequestId,
        generationRequestFingerprint(input),
      );
      const row = await documentGenerationRequestStore.begin(requestArgs);
      if (row.clientRequestId.toLowerCase() !== input.clientRequestId) {
        if (row.status === 'completed' && row.documentId) return documentStore.getDocument(row.documentId, userId);
        return {
          documentGenerationStatus:
            row.status === 'outcome_unknown' || row.status === 'provider_failed'
              ? ('outcome_unknown' as const)
              : ('pending' as const),
          clientRequestId: row.clientRequestId,
        };
      }
      if (existing) return existing;
      if (row.status === 'completed') {
        if (!row.documentId) throw new ApiError(409, 'The completed generation has no recoverable document.');
        return documentStore.getDocument(row.documentId, userId);
      }
      if (row.status === 'response_saved' && row.rawModelOutput) {
        const context = (row.providerRequest as { generationContext?: { sourceRefs?: DocumentSourceRefs } } | undefined)
          ?.generationContext;
        if (!context?.sourceRefs)
          throw new ApiError(409, 'The saved provider result is missing its generation context.');
        let generated: z.infer<typeof generatedDocumentSchema>;
        try {
          generated = parseStructuredLlmOutput(row.rawModelOutput, generatedDocumentSchema);
        } catch (error) {
          await documentGenerationRequestStore.markInvalidSavedOutput(requestKey, error);
          return { documentGenerationStatus: 'outcome_unknown' as const, clientRequestId: input.clientRequestId };
        }
        return documentStore.completeGeneratedDraftRequest(
          generatedDraftInput(generated, context.sourceRefs, input, userId, session),
          requestKey,
        );
      }
      if (row.status === 'response_saved') {
        const metadata = row.providerMetadata as { provider?: string } | undefined;
        const outputFromRaw = row.rawProviderResponse
          ? extractRawModelOutput(row.rawProviderResponse, String(metadata?.provider ?? ''))
          : undefined;
        if (!outputFromRaw) {
          await documentGenerationRequestStore.markInvalidSavedOutput(
            requestKey,
            new Error('The saved raw provider response has no recoverable structured output.'),
          );
          return { documentGenerationStatus: 'outcome_unknown' as const, clientRequestId: input.clientRequestId };
        }
        await documentGenerationRequestStore.saveModelOutput(requestKey, outputFromRaw);
        const context = (row.providerRequest as { generationContext?: { sourceRefs?: DocumentSourceRefs } } | undefined)
          ?.generationContext;
        if (!context?.sourceRefs)
          throw new ApiError(409, 'The saved provider result is missing its generation context.');
        let generated: z.infer<typeof generatedDocumentSchema>;
        try {
          generated = parseStructuredLlmOutput(outputFromRaw, generatedDocumentSchema);
        } catch (error) {
          await documentGenerationRequestStore.markInvalidSavedOutput(requestKey, error);
          return { documentGenerationStatus: 'outcome_unknown' as const, clientRequestId: input.clientRequestId };
        }
        return documentStore.completeGeneratedDraftRequest(
          generatedDraftInput(generated, context.sourceRefs, input, userId, session),
          requestKey,
        );
      }
      if (row.status === 'provider_started') {
        const events = Array.isArray(row.providerAttempts) ? (row.providerAttempts as Array<Record<string, any>>) : [];
        const finalRequest = [...events]
          .reverse()
          .find(
            (event) =>
              event.type === 'request_started' && event.request?.providerPurpose === 'document_generation_final',
          );
        const rawResponse = finalRequest
          ? events.find(
              (event) =>
                event.type === 'transport_response' &&
                event.attemptId === finalRequest.attemptId &&
                event.complete === true &&
                typeof event.rawProviderResponse === 'string' &&
                Number(event.status) >= 200 &&
                Number(event.status) < 300,
            )
          : undefined;
        const generationContext = (
          row.providerRequest as { generationContext?: { sourceRefs?: DocumentSourceRefs } } | undefined
        )?.generationContext;
        const rawModelOutput = rawResponse
          ? extractRawModelOutput(rawResponse.rawProviderResponse, String(finalRequest?.request?.provider ?? ''))
          : undefined;
        if (rawModelOutput && generationContext?.sourceRefs) {
          await documentGenerationRequestStore.saveModelOutput(requestKey, rawModelOutput);
          let generated: z.infer<typeof generatedDocumentSchema>;
          try {
            generated = parseStructuredLlmOutput(rawModelOutput, generatedDocumentSchema);
          } catch (error) {
            await documentGenerationRequestStore.markInvalidSavedOutput(requestKey, error);
            return { documentGenerationStatus: 'outcome_unknown' as const, clientRequestId: input.clientRequestId };
          }
          return documentStore.completeGeneratedDraftRequest(
            generatedDraftInput(generated, generationContext.sourceRefs, input, userId, session),
            requestKey,
          );
        }
        if (rawResponse) {
          await documentGenerationRequestStore.markInvalidSavedOutput(
            requestKey,
            new Error('The captured provider response does not contain a usable structured document output.'),
          );
          return { documentGenerationStatus: 'outcome_unknown' as const, clientRequestId: input.clientRequestId };
        }
        await documentGenerationRequestStore.markOutcomeUnknown(
          requestKey,
          new Error('The request lock was reacquired after provider dispatch began.'),
        );
        return { documentGenerationStatus: 'outcome_unknown' as const, clientRequestId: input.clientRequestId };
      }
      if (row.status === 'outcome_unknown')
        return { documentGenerationStatus: 'outcome_unknown' as const, clientRequestId: input.clientRequestId };
      if (row.status === 'provider_failed')
        return { documentGenerationStatus: 'outcome_unknown' as const, clientRequestId: input.clientRequestId };
      try {
        await documentGenerationRequestStore.markProviderStarted(requestKey, {
          generationStart: { modelName: input.modelName },
        });
        return await generate();
      } catch (error) {
        await documentGenerationRequestStore.markProviderFailure(requestKey, error);
        throw error;
      }
    });
    if (acquiredResult !== undefined) return acquiredResult;
    const row = await documentGenerationRequestStore.begin(requestArgs);
    return { documentGenerationStatus: 'pending' as const, clientRequestId: row.clientRequestId };
  },

  rewriteDraft: async (documentId: string, input: DocumentDraftRewrite, userId: string, session: SessionInfo) => {
    input = {
      ...input,
      clientRequestId: input.clientRequestId.toLowerCase(),
      ...(input.previousRequestId ? { previousRequestId: input.previousRequestId.toLowerCase() } : {}),
    };
    if (input.mode !== 'batch') return submitInstantRewrite(documentId, input, userId, session);
    const visibleCharacter = await characterStore.getVisibleCharacter(session.characterId, userId);
    if (input.previousRequestId)
      await documentRequestClaimStore.assertUnambiguous(userId, session.sessionId, input.previousRequestId);
    if (input.previousRequestId) {
      const parent = await documentBatchPreparationStore.find(userId, session.sessionId, input.previousRequestId);
      if (parent) input = { ...input, previousRequestId: parent.clientRequestId.toLowerCase() };
    }
    await documentRequestClaimStore.claim({
      userId,
      sessionId: session.sessionId,
      requestId: input.clientRequestId,
      mode: 'batch',
      fingerprint: canonicalHash({
        operation: 'rewrite',
        characterId: session.characterId,
        documentId,
        editInstruction: input.editInstruction,
        modelName: input.modelName,
        expectedRevision: input.expectedRevision,
        selection: input.selection || undefined,
        passages: input.passages?.length ? input.passages : undefined,
        rewritePurpose: input.rewritePurpose === 'style' ? 'style' : 'evidence',
        previousRequestId: input.previousRequestId,
      }),
    });
    const findBatch = (clientRequestId: string) =>
      documentBatchService.findExistingRequest({
        operation: 'rewrite',
        userId,
        sessionId: session.sessionId,
        characterId: session.characterId,
        clientRequestId,
        modelName: input.modelName,
        editInstruction: input.editInstruction,
        expectedRevision: input.expectedRevision,
        originalDocumentId: documentId,
        ...(input.rewritePurpose === 'style' ? { rewritePurpose: 'style' as const } : {}),
        ...(input.selection ? { selection: input.selection } : {}),
        ...(input.passages?.length ? { passages: input.passages } : {}),
      });
    return documentBatchPreparation.run({
      userId,
      sessionId: session.sessionId,
      characterId: session.characterId,
      clientRequestId: input.clientRequestId,
      previousRequestId: input.previousRequestId,
      operation: 'rewrite',
      intent: {
        documentId,
        editInstruction: input.editInstruction,
        modelName: input.modelName,
        expectedRevision: input.expectedRevision,
        rewritePurpose: input.rewritePurpose ?? 'evidence',
        selection: input.selection || undefined,
        passages: input.passages,
      },
      payload: { documentId, input },
      find: findBatch,
      prepare: async (canonicalId) => {
        const current = await documentStore.getDocument(documentId, userId);
        if (current.sessionId !== session.sessionId || current.characterId !== session.characterId) {
          throw new ApiError(403, 'Document scope does not match the active session.');
        }
        if (current.revision !== input.expectedRevision || current.status !== 'draft') {
          throw new ApiError(
            409,
            'The document changed after it was opened. Reload the current draft before requesting a rewrite.',
          );
        }
        for (const passage of input.passages ?? []) {
          if (passage.end > current.body.length || current.body.slice(passage.start, passage.end) !== passage.text)
            throw new ApiError(409, 'A passage no longer matches the current document.');
        }
        const [characterResponse, profileResponse, recentChatResponse, aiModelInfo] = await Promise.all([
          Promise.resolve(visibleCharacter),
          profileStore.getProfileBySessionId(session.sessionId),
          chatStore.getRecentChatTurns(session.sessionId),
          modelCatalogService.resolveAiModelInfo(input.modelName),
        ]);
        const recentTurns = recentChatResponse.chatTurns;
        const queryText = `${input.editInstruction}\n\n${current.title}\n${current.body.slice(0, 4_000)}`;
        const langCode = detectLanguage(input.editInstruction);
        const memories: MemoryResponse =
          input.rewritePurpose !== 'style'
            ? await memoryEngine.recallRelevantMemories(
                session.sessionId,
                queryText,
                userId,
                recentTurns,
                characterResponse.characterInfo,
                profileResponse.profileInfo,
                langCode,
                aiModelInfo.model,
                undefined,
                undefined,
                undefined,
                undefined,
                'document',
              )
            : { langCode, shortTermHistory: [], longTermHistory: [], relevantLore: [], relevantHistory: [] };
        const character = characterResponse.characterInfo;
        const messages: ChatCompletionMessageParam[] = [
          {
            role: 'system',
            content: buildDocumentRewriteSystemPrompt({
              selection: input.selection,
              rewritePurpose: input.rewritePurpose,
              passages: !!input.passages?.length,
              retrievalEnabled: current.retrievalEnabled,
            }),
          },
          {
            role: 'user',
            content: `Edit instruction:\n${input.editInstruction}\n${input.selection ? `\nSelected passage:\n${input.selection}` : ''}${input.passages?.length ? `\nPassages with per-ID instructions (JSON):\n${JSON.stringify(input.passages)}` : ''}\n\nCurrent draft:\n${buildCurrentDraft(current, input.rewritePurpose !== 'style')}${input.rewritePurpose === 'style' ? '' : `\n\nWorld introduction:\n${character.worldIntroduction ?? ''}\n\nCharacter introduction:\n${character.description ?? ''}\n\nCharacter instruction:\n${character.instruction ?? ''}\n\nServer-selected evidence:\n${buildEvidence(memories)}`}`,
          },
        ];
        const sourceRefs = buildDocumentSourceRefs(memories);
        const queued = await documentBatchService.create({
          operation: 'rewrite',
          userId,
          session,
          clientRequestId: canonicalId,
          aiModelInfo,
          promptMessages: messages.map((message) => ({
            role: message.role as 'system' | 'user',
            content: String(message.content),
          })),
          inputSnapshot: {
            editInstruction: input.editInstruction,
            expectedRevision: input.expectedRevision,
            requestedModelName: input.modelName,
            proposalOnly: true,
            ...(input.rewritePurpose === 'style' ? { rewritePurpose: 'style' } : {}),
            ...(input.selection ? { selection: input.selection } : {}),
            ...(input.passages?.length ? { passages: input.passages } : {}),
          },
          sourceRefs,
          retrievalEnabled: current.retrievalEnabled,
          originalDocument: current,
        });
        return { ...queued, proposalItemId: queued.batchId };
      },
    });
  },
};
