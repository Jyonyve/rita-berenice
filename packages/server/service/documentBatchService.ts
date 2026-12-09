import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { ZodError } from 'zod';
import type { DocumentBatchProposalInfo } from '@rita-berenice/shared/api';
import type {
  AiModelInfo,
  DocumentBatchStatusInfo,
  DocumentBatchFailure,
  DocumentBatchRecoveredResult,
  DocumentBatchRecoveryResponse,
  DocumentInfo,
  DocumentSourceRefs,
  SessionInfo,
} from '@rita-berenice/shared/domain';
import { ApiError, ApiKeyError, DOCUMENT_BATCH_FAILURE_KINDS } from '@rita-berenice/shared/domain';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { getDatabase, tryWithDatabaseJobLock, withDatabaseJobLock } from '../db/postgresClient.js';
import {
  backgroundJobs,
  characters,
  chatTurns,
  documentBatchItems,
  documentBatchJobs,
  documents,
  histories,
  lores,
  profiles,
  recaps,
  sessions,
} from '../db/schema.js';
import {
  buildDocumentDraft,
  applyDocumentDraftRewrite,
  recordedMetadataFieldsFromAiOutput,
  toAuthoritativeDocumentInfo,
} from '../store/documentStore.js';
import { DurableBackgroundQueue, registerDurableRecovery } from '../util/durableBackgroundQueue.js';
import {
  withProviderEvidence,
  ProviderEvidencePersistenceError,
  recordProviderRequest,
  recordProviderResponse,
  sanitizeProviderFailure,
} from '../service/providerEvidence.js';
import { llmService } from './llmService.js';
import {
  generatedDocumentSchema,
  passageRewriteSchema,
  validatePassageReplacementIds,
  resolveDocumentGroundingMode,
  resolveGeneratedDocumentAttribution,
} from './documentGenerationService.js';
import {
  normalizeDocumentBatchResults,
  ProviderHttpError,
  UnsupportedBatchModelError,
  type DocumentBatchRequest,
} from './documentBatchProvider.js';
import { assertDocumentBatchReferencesCurrent } from './documentBatchReferenceValidation.js';
import { flowLogger } from '../util/jsonlLogger.js';
import { canonicalJson } from '../util/canonicalHash.js';
import { toDocumentBatchFailure } from '../util/documentBatchFailureHistory.js';
import {
  assembleDocumentInfoFromParts,
  documentIdForPartGroup,
  type PersistedDocumentPart,
} from './documentBatchDocumentParts.js';
import { resolveDocumentBatchProgressStage } from './documentBatchProgress.js';
import { withDocumentBatchWireEvidence, hasIncompleteDocumentBatchWireEvidence } from './documentBatchEvidence.js';
import { createDocumentBatchRecovery } from './documentBatchRecovery.js';

const JOB_KIND = 'document-generation-batch';
const evidencePath = join(process.cwd(), '.local', 'evidence', 'document-batch-provider.jsonl');
const POLL_DELAY_MS = 15_000;
const RECOVERY_WINDOW_MS = 25 * 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 15 * 60 * 1000;

// Internal operational classifications are not part of the client failure-kind contract.
const publicFailureKind = (kind: string): DocumentBatchStatusInfo['failureKind'] =>
  DOCUMENT_BATCH_FAILURE_KINDS.includes(kind as DocumentBatchStatusInfo['failureKind'])
    ? (kind as DocumentBatchStatusInfo['failureKind'])
    : kind === 'provider_auth'
      ? 'provider_rejected'
      : kind === 'provider_poll_terminal'
        ? 'provider_terminal'
        : ['evidence_persistence', 'storage_retryable'].includes(kind)
          ? 'recovery_failed'
          : 'none';
const SOURCE_EDIT_CONFLICT = 'The source document content changed after this request.';
// Exact persisted error from applyDocumentDraftRewrite before content-based conflict detection.
const LEGACY_REWRITE_REVISION_CONFLICT = 'This document changed after it was opened. Reload it before editing.';

const sameDocumentEditableContent = (left: DocumentInfo, right: DocumentInfo): boolean =>
  canonicalJson({
    title: left.title,
    body: left.body,
    documentKind: left.documentKind,
    issuer: left.issuer,
    viewpoint: left.viewpoint,
    claimMode: left.claimMode,
    eventKey: left.eventKey,
    timelineOrder: left.timelineOrder,
    inWorldTime: left.inWorldTime,
  }) ===
  canonicalJson({
    title: right.title,
    body: right.body,
    documentKind: right.documentKind,
    issuer: right.issuer,
    viewpoint: right.viewpoint,
    claimMode: right.claimMode,
    eventKey: right.eventKey,
    timelineOrder: right.timelineOrder,
    inWorldTime: right.inWorldTime,
  });

export const documentSessionInputFingerprint = (session: SessionInfo): string =>
  canonicalJson({
    sessionId: session.sessionId,
    userId: session.userId,
    characterId: session.characterId,
    profileId: session.profileId,
    status: session.status,
    type: session.type,
    contentPolicy: session.contentPolicy,
    userNote: session.userNote,
  });

class InvalidDocumentOutputError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'InvalidDocumentOutputError';
  }
}

export class RetryableDocumentPersistenceError extends Error {
  constructor(cause: unknown) {
    super('The document result could not be persisted yet.', { cause });
    this.name = 'RetryableDocumentPersistenceError';
  }
}

const parseGeneratedDocumentOutput = (text: string) => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new InvalidDocumentOutputError('Provider output was not valid JSON.', { cause: error });
  }
  try {
    return generatedDocumentSchema.parse(value);
  } catch (error) {
    throw new InvalidDocumentOutputError('Provider output did not match the document schema.', { cause: error });
  }
};

type Passage = { id: string; start: number; end: number; text: string; instruction?: string };
const passageTuples = (passages?: Passage[]) =>
  (passages ?? []).map(({ id, start, end, text, instruction }) => [id, start, end, text, instruction ?? null]);
const parsePassageOutput = (text: string, passages: Passage[]) => {
  try {
    const parsed = passageRewriteSchema.parse(JSON.parse(text));
    validatePassageReplacementIds(passages, parsed.replacements);
    return parsed;
  } catch (error) {
    throw new InvalidDocumentOutputError('Provider output did not match the passage schema.', { cause: error });
  }
};

export interface EnqueueDocumentBatchInput {
  operation: 'generate' | 'rewrite';
  userId: string;
  session: SessionInfo;
  clientRequestId: string;
  aiModelInfo: AiModelInfo;
  promptMessages: Array<{ role: 'system' | 'user'; content: string }>;
  inputSnapshot: Record<string, unknown>;
  sourceRefs: DocumentSourceRefs;
  retrievalEnabled: boolean;
  originalDocument?: DocumentInfo;
  parts?: Array<{
    partIndex: number;
    partCount: number;
    documentId: string;
    targetCharacterBudget: number;
    outputTokenBudget: number;
    promptMessages: Array<{ role: 'system' | 'user'; content: string }>;
    documentMetadata?: Record<string, unknown>;
    schema?: Record<string, unknown>;
  }>;
}

export interface ExistingDocumentBatchRequestInput {
  operation: 'generate' | 'rewrite';
  userId: string;
  sessionId: string;
  characterId: string;
  clientRequestId: string;
  modelName: string;
  retrievalEnabled?: boolean;
  requestText?: string;
  editInstruction?: string;
  rewritePurpose?: 'evidence' | 'style';
  selection?: string;
  expectedRevision?: number;
  originalDocumentId?: string;
  passages?: Passage[];
}

const captureDocumentSourceFence = async (
  db: ReturnType<typeof getDatabase>,
  session: Pick<SessionInfo, 'sessionId' | 'characterId'>,
  refs: DocumentSourceRefs,
) => {
  const [character] = await db
    .select({ characterId: characters.characterId, userId: characters.userId, data: characters.data })
    .from(characters)
    .where(eq(characters.characterId, session.characterId));
  const [profile] = await db
    .select({ profileId: profiles.profileId, userId: profiles.userId, data: profiles.data })
    .from(profiles)
    .where(eq(profiles.sessionId, session.sessionId));
  const [chat, lore, history, recap, document] = await Promise.all([
    refs.chatTurnIds.length
      ? db
          .select({
            id: chatTurns.chatTurnId,
            userId: chatTurns.userId,
            sessionId: chatTurns.sessionId,
            characterId: chatTurns.characterId,
            profileId: chatTurns.profileId,
            data: chatTurns.data,
          })
          .from(chatTurns)
          .where(inArray(chatTurns.chatTurnId, refs.chatTurnIds))
      : [],
    refs.loreIds.length
      ? db
          .select({
            id: lores.loreId,
            userId: lores.userId,
            sessionId: lores.sessionId,
            retrievalEnabled: lores.retrievalEnabled,
            title: lores.title,
            content: lores.content,
            updatedAt: lores.updatedAt,
          })
          .from(lores)
          .where(inArray(lores.loreId, refs.loreIds))
      : [],
    refs.historyIds.length
      ? db
          .select({
            id: histories.historyId,
            userId: histories.userId,
            characterId: histories.characterId,
            data: histories.data,
            updatedAt: histories.updatedAt,
          })
          .from(histories)
          .where(inArray(histories.historyId, refs.historyIds))
      : [],
    refs.recapIds.length
      ? db
          .select({
            id: recaps.recapId,
            userId: recaps.userId,
            sessionId: recaps.sessionId,
            characterId: recaps.characterId,
            data: recaps.data,
            updatedAt: recaps.updatedAt,
          })
          .from(recaps)
          .where(inArray(recaps.recapId, refs.recapIds))
      : [],
    refs.documentIds.length
      ? db
          .select({
            id: documents.documentId,
            userId: documents.userId,
            sessionId: documents.sessionId,
            characterId: documents.characterId,
            status: documents.status,
            retrievalEnabled: documents.retrievalEnabled,
            data: documents.data,
          })
          .from(documents)
          .where(inArray(documents.documentId, refs.documentIds))
      : [],
  ]);
  return { character: character ?? null, profile: profile ?? null, sources: { chat, lore, history, recap, document } };
};

const getRecoverableRewrite = async (
  db: ReturnType<typeof getDatabase>,
  parent: typeof documentBatchJobs.$inferSelect,
  item: typeof documentBatchItems.$inferSelect,
) => {
  const originalId = item.originalDocumentId;
  if (
    parent.operation !== 'rewrite' ||
    item.status !== 'failed' ||
    item.failureKind !== 'source_stale' ||
    item.appliedDocumentId ||
    !originalId ||
    item.originalRevision === null ||
    !item.rawOutput ||
    (item.errorSummary !== SOURCE_EDIT_CONFLICT && item.errorSummary !== LEGACY_REWRITE_REVISION_CONFLICT)
  )
    return undefined;

  const snapshot = item.inputSnapshot as Record<string, unknown>;
  if (snapshot.sourceFence == undefined) return undefined;
  if (item.errorSummary === LEGACY_REWRITE_REVISION_CONFLICT && snapshot.expectedRevision !== item.originalRevision)
    return undefined;

  let parsed;
  try {
    parsed = parseGeneratedDocumentOutput(item.rawOutput);
  } catch (error) {
    if (error instanceof InvalidDocumentOutputError) return undefined;
    throw error;
  }

  const { userId, sessionId } = parent;
  const [currentSession] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.sessionId, sessionId), eq(sessions.userId, userId)));
  if (!currentSession || currentSession.status !== 'active' || currentSession.characterId !== snapshot.characterId)
    return undefined;
  const session = currentSession.data as SessionInfo;
  if (typeof snapshot.sessionInputFingerprint === 'string') {
    if (documentSessionInputFingerprint(session) !== snapshot.sessionInputFingerprint) return undefined;
  } else if (typeof snapshot.sessionUpdatedAt !== 'string' || session.updatedAt !== snapshot.sessionUpdatedAt) {
    return undefined;
  }

  const sourceRefs = item.sourceRefsSnapshot as DocumentSourceRefs;
  const fence = await captureDocumentSourceFence(db, currentSession, sourceRefs);
  if (canonicalJson(fence) !== canonicalJson(snapshot.sourceFence)) return undefined;
  try {
    assertDocumentBatchReferencesCurrent({
      parent: { userId, sessionId, characterId: currentSession.characterId },
      sourceRefs,
      currentRows: {
        ...fence.sources,
        character: fence.character ?? undefined,
        profile: fence.profile ? { ...fence.profile, sessionId } : undefined,
      },
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) return undefined;
    throw error;
  }

  const [source] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.documentId, originalId),
        eq(documents.userId, userId),
        eq(documents.sessionId, sessionId),
        eq(documents.characterId, currentSession.characterId),
        eq(documents.status, 'draft'),
      ),
    );
  if (!source) return undefined;

  const current = toAuthoritativeDocumentInfo(source);
  return { parsed, currentSource: { title: current.title, body: current.body } };
};

const publicInfo = (
  row: typeof documentBatchJobs.$inferSelect,
  itemCount: number,
  completedCount: number,
  failedCount: number,
  items: {
    documentPartId?: string | null;
    documentPartExists?: boolean;
    inputSnapshot?: unknown;
    appliedDocumentId: string | null;
  }[] = [],
): DocumentBatchStatusInfo => {
  const partInfo = (item: (typeof items)[number]) => {
    const snapshot = item.inputSnapshot as { documentPart?: { documentId?: unknown } } | undefined;
    return {
      exists: item.documentPartExists ?? Boolean(snapshot?.documentPart),
      id: item.documentPartId ?? snapshot?.documentPart?.documentId,
    };
  };
  const hasDocumentParts = items.some((item) => partInfo(item).exists);
  // Applying is an internal recovery phase; existing clients see it as processing.
  const legacyUnknown = row.status === 'submission_unknown' && !!row.terminalAt;
  const publicStatus = legacyUnknown
    ? 'failed'
    : row.status === 'applying'
      ? 'processing'
      : (row.status as DocumentBatchStatusInfo['status']);
  const progressStage = resolveDocumentBatchProgressStage({
    status: publicStatus,
    itemCount,
    completedCount,
    failedCount: legacyUnknown ? itemCount - completedCount : failedCount,
    hasDocumentParts,
  });
  const resultDocumentId =
    row.operation === 'generate' && ['assembling', 'completed'].includes(progressStage)
      ? (items.find((item) => item.appliedDocumentId)?.appliedDocumentId ??
        (() => {
          const groupId = partInfo(items[0]).id;
          return typeof groupId === 'string' ? documentIdForPartGroup(groupId) : undefined;
        })())
      : undefined;
  return {
    batchId: row.batchId,
    sessionId: row.sessionId,
    operation: row.operation as DocumentBatchStatusInfo['operation'],
    status: publicStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    itemCount,
    completedCount,
    failedCount: legacyUnknown ? itemCount - completedCount : failedCount,
    progressStage,
    ...(resultDocumentId ? { resultDocumentId } : {}),
    retryEligible:
      row.status === 'failed' && row.retryDisposition === 'provider_terminal' && Boolean(row.externalBatchId),
    failureKind:
      row.status === 'submission_unknown'
        ? 'submission_unknown'
        : row.failureKind === 'storage_retryable' && !row.terminalAt
          ? 'none'
          : publicFailureKind(row.failureKind),
    ...(row.notificationAcknowledgedAt ? { notificationAcknowledgedAt: row.notificationAcknowledgedAt } : {}),
  };
};

const safeSummary = (value: unknown): string => {
  if (
    value instanceof ApiError &&
    value.status === 409 &&
    [SOURCE_EDIT_CONFLICT, LEGACY_REWRITE_REVISION_CONFLICT].includes(value.message)
  )
    return value.message;
  if (value instanceof ProviderEvidencePersistenceError) return 'Provider evidence could not be persisted.';
  if (value instanceof ApiKeyError || (value instanceof ProviderHttpError && [401, 403].includes(value.status)))
    return 'Provider authentication failed.';
  if (value instanceof ProviderHttpError) return 'Provider request failed.';
  return 'Document batch operation failed.';
};

const evidenceFailure = (value: unknown): unknown => {
  const scrub = (input: unknown): unknown => {
    if (typeof input === 'string')
      return input
        .replace(/Bearer\s+\S+/giu, 'Bearer [credential redacted]')
        .replace(/\b(?:sk-(?:proj-|ant-|or-)?|AIza)[A-Za-z0-9_-]{10,}/gu, '[credential redacted]');
    if (Array.isArray(input)) return input.map(scrub);
    if (input && typeof input === 'object')
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>).map(([key, entry]) => [key, scrub(entry)]),
      );
    return input;
  };
  return scrub(sanitizeProviderFailure(value));
};

const terminalStatus = (status: string): 'completed' | 'failed' | 'expired' | 'cancelled' | undefined => {
  const value = status.toLowerCase().replace(/^job_state_/u, '');
  if (['completed', 'succeeded', 'partially_succeeded', 'ended'].includes(value)) return 'completed';
  if (['failed', 'expired', 'cancelled', 'canceled'].includes(value))
    return value === 'canceled' ? 'cancelled' : (value as 'failed' | 'expired' | 'cancelled');
  return undefined;
};

export const parseDocumentPartOutput = (text: string): { body: string } => {
  try {
    const value = JSON.parse(text) as { body?: unknown };
    if (!value || typeof value.body !== 'string' || !value.body.trim()) throw new Error('body is required');
    return { body: value.body };
  } catch (error) {
    throw new InvalidDocumentOutputError('Provider output did not contain a valid document part body.', {
      cause: error,
    });
  }
};

const applyResult = async (batchId: string, itemId: string, text: string, raw?: unknown): Promise<void> => {
  const now = new Date().toISOString();
  const db = getDatabase();
  try {
    await db.transaction(async (tx) => {
      const [parent] = await tx
        .select()
        .from(documentBatchJobs)
        .where(eq(documentBatchJobs.batchId, batchId))
        .for('update');
      const [item] = await tx
        .select()
        .from(documentBatchItems)
        .where(eq(documentBatchItems.itemId, itemId))
        .for('update');
      if (!parent || !item || item.appliedDocumentId || ['completed', 'failed'].includes(item.status)) return;
      const itemSnapshot = item.inputSnapshot as Record<string, unknown>;
      const sourceRefs = item.sourceRefsSnapshot as DocumentSourceRefs;
      const [sourceSession] = await tx
        .select()
        .from(sessions)
        .where(and(eq(sessions.sessionId, parent.sessionId), eq(sessions.userId, parent.userId)))
        .for('update');
      if (!sourceSession)
        throw new ApiError(409, 'The source session was deleted before document generation completed.');
      const inputSnapshot = item.inputSnapshot as Record<string, unknown>;
      const sessionSnapshotFingerprint = inputSnapshot.sessionInputFingerprint;
      const sessionData = sourceSession.data as SessionInfo;
      const legacySessionTimestampChanged =
        typeof sessionSnapshotFingerprint !== 'string' &&
        typeof inputSnapshot.sessionUpdatedAt === 'string' &&
        sessionData.updatedAt !== inputSnapshot.sessionUpdatedAt;
      if (
        sourceSession.status !== 'active' ||
        sourceSession.characterId !== inputSnapshot.characterId ||
        legacySessionTimestampChanged ||
        (typeof sessionSnapshotFingerprint === 'string' &&
          documentSessionInputFingerprint(sessionData) !== sessionSnapshotFingerprint)
      )
        throw new ApiError(409, 'The source session changed after this document generation request.');
      const [characterRow] = await tx
        .select({ characterId: characters.characterId, userId: characters.userId, data: characters.data })
        .from(characters)
        .where(eq(characters.characterId, sourceSession.characterId));
      const [profileRow] = await tx
        .select({ profileId: profiles.profileId, userId: profiles.userId, data: profiles.data })
        .from(profiles)
        .where(eq(profiles.sessionId, parent.sessionId));
      const refs = sourceRefs;
      const [chat, lore, history, recap, document] = await Promise.all([
        refs.chatTurnIds.length
          ? tx
              .select({
                id: chatTurns.chatTurnId,
                userId: chatTurns.userId,
                sessionId: chatTurns.sessionId,
                characterId: chatTurns.characterId,
                profileId: chatTurns.profileId,
                data: chatTurns.data,
              })
              .from(chatTurns)
              .where(inArray(chatTurns.chatTurnId, refs.chatTurnIds))
          : [],
        refs.loreIds.length
          ? tx
              .select({
                id: lores.loreId,
                userId: lores.userId,
                sessionId: lores.sessionId,
                retrievalEnabled: lores.retrievalEnabled,
                title: lores.title,
                content: lores.content,
                updatedAt: lores.updatedAt,
              })
              .from(lores)
              .where(inArray(lores.loreId, refs.loreIds))
          : [],
        refs.historyIds.length
          ? tx
              .select({
                id: histories.historyId,
                userId: histories.userId,
                characterId: histories.characterId,
                data: histories.data,
                updatedAt: histories.updatedAt,
              })
              .from(histories)
              .where(inArray(histories.historyId, refs.historyIds))
          : [],
        refs.recapIds.length
          ? tx
              .select({
                id: recaps.recapId,
                userId: recaps.userId,
                sessionId: recaps.sessionId,
                characterId: recaps.characterId,
                data: recaps.data,
                updatedAt: recaps.updatedAt,
              })
              .from(recaps)
              .where(inArray(recaps.recapId, refs.recapIds))
          : [],
        refs.documentIds.length
          ? tx
              .select({
                id: documents.documentId,
                userId: documents.userId,
                sessionId: documents.sessionId,
                characterId: documents.characterId,
                status: documents.status,
                retrievalEnabled: documents.retrievalEnabled,
                data: documents.data,
              })
              .from(documents)
              .where(inArray(documents.documentId, refs.documentIds))
          : [],
      ]);
      const currentFence = {
        character: characterRow ?? null,
        profile: profileRow ?? null,
        sources: { chat, lore, history, recap, document },
      };
      assertDocumentBatchReferencesCurrent({
        parent: { userId: parent.userId, sessionId: parent.sessionId, characterId: sourceSession.characterId },
        sourceRefs,
        currentRows: {
          character: characterRow,
          profile: profileRow ? { ...profileRow, sessionId: parent.sessionId } : undefined,
          chat,
          lore,
          history,
          recap,
          document,
        },
      });
      if (
        (inputSnapshot.sourceFence !== undefined &&
          canonicalJson(currentFence) !== canonicalJson(inputSnapshot.sourceFence)) ||
        (characterRow && characterRow.userId !== parent.userId && characterRow.data.visibility !== 'public')
      )
        throw new ApiError(409, 'A character, profile, permission, or source used by this document changed.');
      if (itemSnapshot.documentPart && typeof itemSnapshot.documentPart === 'object') {
        const currentPart = itemSnapshot.documentPart as { documentId: string; partIndex: number; partCount: number };
        const parsedPart = parseDocumentPartOutput(text);
        await tx
          .update(documentBatchItems)
          .set({
            status: 'completed',
            providerResult: (raw ?? item.providerResult) as any,
            rawOutput: text,
            errorSummary: null,
            failureKind: 'none',
            updatedAt: now,
          })
          .where(eq(documentBatchItems.itemId, itemId));
        const siblings = await tx
          .select()
          .from(documentBatchItems)
          .where(eq(documentBatchItems.batchId, batchId))
          .for('update');
        const grouped = siblings.filter((sibling) => {
          const snapshot = sibling.inputSnapshot as Record<string, unknown>;
          const part = snapshot.documentPart as typeof currentPart | undefined;
          return part?.documentId === currentPart.documentId;
        });
        const firstSibling = grouped.find(
          (sibling) => ((sibling.inputSnapshot as Record<string, any>).documentPart?.partIndex ?? -1) === 0,
        );
        const firstOutput =
          firstSibling?.itemId === itemId
            ? text
            : firstSibling?.status === 'completed'
              ? firstSibling.rawOutput
              : undefined;
        const firstGenerated = firstOutput ? parseGeneratedDocumentOutput(firstOutput) : undefined;
        const groupGrounding = resolveDocumentGroundingMode(
          grouped[0]?.sourceRefsSnapshot as DocumentSourceRefs,
          firstGenerated?.includesInventedDetails ?? false,
        );
        const persistedParts: PersistedDocumentPart[] = grouped.map((sibling) => {
          const snapshot = sibling.inputSnapshot as Record<string, unknown>;
          const part = snapshot.documentPart as typeof currentPart;
          const output =
            sibling.itemId === itemId
              ? text
              : sibling.status === 'completed'
                ? (sibling.rawOutput ?? undefined)
                : undefined;
          const parsed = output ? parseDocumentPartOutput(output) : undefined;
          return {
            ...part,
            text: parsed?.body,
            rawOutput: output,
            status: sibling.itemId === itemId ? 'completed' : (sibling.status as PersistedDocumentPart['status']),
            sourceRefs: sibling.sourceRefsSnapshot as DocumentSourceRefs,
            groundingMode: groupGrounding,
            includesInventedDetails: firstGenerated?.includesInventedDetails ?? false,
            ...(part.partIndex === 0
              ? {
                  metadata: (() => {
                    const generated = output ? parseGeneratedDocumentOutput(output) : undefined;
                    return {
                      ...(snapshot.documentMetadata as Record<string, unknown>),
                      ...(generated
                        ? {
                            title: generated.title,
                            documentKind: generated.documentKind ?? undefined,
                            issuer: generated.issuer ?? undefined,
                            viewpoint: generated.viewpoint ?? undefined,
                            claimMode: generated.claimMode,
                            eventKey: generated.eventKey ?? undefined,
                            timelineOrder: generated.timelineOrder ?? undefined,
                            inWorldTime: generated.inWorldTime ?? undefined,
                            recordedMetadataFields: recordedMetadataFieldsFromAiOutput(
                              generated as unknown as Record<string, unknown>,
                            ),
                          }
                        : {}),
                    } as PersistedDocumentPart['metadata'];
                  })(),
                  ...(output
                    ? { includesInventedDetails: parseGeneratedDocumentOutput(output).includesInventedDetails }
                    : {}),
                }
              : {}),
          };
        });
        let assembled;
        try {
          assembled = assembleDocumentInfoFromParts(persistedParts, now);
        } catch (error) {
          if (error instanceof ZodError)
            throw new InvalidDocumentOutputError('Assembled document did not match the document schema.', {
              cause: error,
            });
          throw error;
        }
        if (assembled.complete) {
          const { documentInfo } = assembled;
          await tx
            .insert(documents)
            .values({
              documentId: documentInfo.documentId,
              userId: documentInfo.userId,
              sessionId: documentInfo.sessionId,
              characterId: documentInfo.characterId,
              origin: 'generated',
              status: 'draft',
              retrievalEnabled: false,
              data: documentInfo,
              createdAt: documentInfo.createdAt,
              updatedAt: documentInfo.updatedAt,
            })
            .onConflictDoNothing({ target: documents.documentId });
        }
        return;
      }
      const passages = inputSnapshot.passages as Passage[] | undefined;
      if (inputSnapshot.proposalOnly && passages?.length) {
        const target = await tx.query.documents.findFirst({
          where: and(
            eq(documents.documentId, item.originalDocumentId!),
            eq(documents.userId, parent.userId),
            eq(documents.sessionId, parent.sessionId),
            eq(documents.characterId, sourceSession.characterId),
            eq(documents.status, 'draft'),
          ),
        });
        if (!target) throw new ApiError(409, 'The original draft was deleted or is no longer a draft.');
        parsePassageOutput(text, passages);
        await tx
          .update(documentBatchItems)
          .set({
            status: 'completed',
            appliedDocumentId: null,
            providerResult: (raw ?? item.providerResult) as any,
            rawOutput: text,
            updatedAt: now,
          })
          .where(eq(documentBatchItems.itemId, itemId));
        return;
      }
      const parsed = parseGeneratedDocumentOutput(text);

      const generated = resolveGeneratedDocumentAttribution(parsed);
      const recordedMetadataFields = recordedMetadataFieldsFromAiOutput(parsed as unknown as Record<string, unknown>);
      const common = {
        userId: parent.userId,
        sessionId: parent.sessionId,
        characterId: inputSnapshot.characterId as string,
        origin: 'generated' as const,
        retrievalEnabled: Boolean(inputSnapshot.retrievalEnabled),
        title: generated.title,
        body: generated.body,
        documentKind: generated.documentKind ?? undefined,
        issuer: generated.issuer ?? undefined,
        viewpoint: generated.viewpoint ?? undefined,
        claimMode: generated.claimMode,
        eventKey: generated.eventKey ?? undefined,
        timelineOrder: generated.timelineOrder ?? undefined,
        inWorldTime: generated.inWorldTime ?? undefined,
        recordedMetadataFields,
        groundingMode: resolveDocumentGroundingMode(sourceRefs, generated.includesInventedDetails),
        requestText:
          parent.operation === 'generate'
            ? String((item.inputSnapshot as any).requestText)
            : String((item.inputSnapshot as any).editInstruction),
        sourceRefs,
        modelName: parent.model,
        promptVersion: parent.operation === 'generate' ? 'in-world-document-v2' : 'in-world-document-rewrite-v2',
      };
      let saved: DocumentInfo;
      if (parent.operation === 'generate') {
        const stableId = `${parent.sessionId}_${itemId.replace(/[^a-zA-Z0-9]/gu, '').slice(0, 8)}_document`;
        saved = buildDocumentDraft(common, stableId, now);
        await tx.insert(documents).values({
          documentId: stableId,
          userId: saved.userId,
          sessionId: saved.sessionId,
          characterId: saved.characterId,
          origin: 'generated',
          status: 'draft',
          retrievalEnabled: false,
          data: saved,
          createdAt: now,
          updatedAt: now,
        });
      } else {
        const originalId = item.originalDocumentId;
        if (!originalId || item.originalRevision === null)
          throw new ApiError(409, 'Rewrite snapshot is missing its source document revision.');
        const [currentRow] = await tx
          .select()
          .from(documents)
          .where(and(eq(documents.documentId, originalId), eq(documents.userId, parent.userId)))
          .for('update');
        if (!currentRow || currentRow.status !== 'draft')
          throw new ApiError(409, 'The original draft was deleted or is no longer a draft.');
        const current = toAuthoritativeDocumentInfo(currentRow);
        const originalSnapshot = item.inputSnapshot as { originalDocument?: DocumentInfo };
        const original = originalSnapshot.originalDocument;
        const proposalOnly = Boolean((item.inputSnapshot as { proposalOnly?: boolean }).proposalOnly);
        if (proposalOnly) {
          await tx
            .update(documentBatchItems)
            .set({
              status: 'completed',
              appliedDocumentId: null,
              providerResult: (raw ?? item.providerResult) as any,
              rawOutput: text,
              updatedAt: now,
            })
            .where(eq(documentBatchItems.itemId, itemId));
          return;
        }
        const sameContent = original
          ? sameDocumentEditableContent(current, original)
          : current.revision === item.originalRevision;
        if (!sameContent) throw new ApiError(409, SOURCE_EDIT_CONFLICT);
        const input = item.inputSnapshot as { editInstruction: string; expectedRevision: number };
        const rewriteInput = {
          editInstruction: input.editInstruction,
          expectedRevision: current.revision,
        } as any;
        saved = applyDocumentDraftRewrite(
          current,
          rewriteInput,
          {
            title: generated.title,
            body: generated.body,
            documentKind: generated.documentKind ?? undefined,
            issuer: generated.issuer ?? undefined,
            viewpoint: generated.viewpoint ?? undefined,
            claimMode: generated.claimMode,
            eventKey: generated.eventKey ?? undefined,
            timelineOrder: generated.timelineOrder ?? undefined,
            inWorldTime: generated.inWorldTime ?? undefined,
            groundingMode: common.groundingMode,
            requestText: common.requestText,
            sourceRefs,
            modelName: parent.model,
            promptVersion: common.promptVersion,
            recordedMetadataFields,
          },
          now,
        );
        const updated = await tx
          .update(documents)
          .set({ data: saved, updatedAt: now })
          .where(
            and(
              eq(documents.documentId, originalId),
              eq(documents.userId, parent.userId),
              eq(documents.status, 'draft'),
            ),
          )
          .returning({ documentId: documents.documentId });
        if (!updated[0])
          throw new ApiError(409, 'The original draft changed while the batch result was being applied.');
      }
      await tx
        .update(documentBatchItems)
        .set({ status: 'completed', appliedDocumentId: saved.documentId, updatedAt: now })
        .where(eq(documentBatchItems.itemId, itemId));
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) throw error;
    if (error instanceof InvalidDocumentOutputError) throw error;
    throw new RetryableDocumentPersistenceError(error);
  }
};

export const applyDocumentBatchResult = applyResult;

type DocumentBatchTick = { batchId: string; sequence: number };
const tickJobId = ({ batchId, sequence }: DocumentBatchTick) => `document-batch:${batchId}:${sequence}`;

export interface DocumentBatchWorkerDependencies {
  providerFactory?: (model: AiModelInfo, userId: string) => ReturnType<typeof llmService.createDocumentBatchClient>;
  now?: () => Date;
  withEvidence?: typeof withProviderEvidence;
  withWireEvidence?: typeof withDocumentBatchWireEvidence;
  hasIncompleteWireEvidence?: typeof hasIncompleteDocumentBatchWireEvidence;
  recordRequest?: typeof recordProviderRequest;
  recordResponse?: typeof recordProviderResponse;
  /** Persistence fault seam; production always uses the transactional store method. */
  applyResult?: typeof applyResult;
  afterStaging?: () => Promise<void>;
  afterItemApplied?: () => Promise<void>;
  /** Fault seam around the post-submit durable external ID transition. */
  persistSubmission?: (batchId: string, externalId: string) => Promise<void>;
}

const enqueueNextTick = async (
  batchId: string,
  status: string,
  delayMs = POLL_DELAY_MS,
  now = new Date(),
  expectedSequence?: number,
): Promise<void> => {
  const db = getDatabase();
  await db.transaction(async (tx) => {
    const [parent] = await tx
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, batchId))
      .for('update');
    if (
      !parent ||
      parent.terminalAt ||
      (expectedSequence !== undefined && parent.workerSequence !== expectedSequence) ||
      ['completed', 'partial', 'failed'].includes(parent.status)
    )
      return;
    const sequence = parent.workerSequence + 1;
    const dueAt = new Date(
      Math.min(now.getTime() + delayMs, parent.recoveryDeadlineAt ? Date.parse(parent.recoveryDeadlineAt) : Infinity),
    ).toISOString();
    await tx
      .update(documentBatchJobs)
      .set({ status, workerSequence: sequence, nextPollAt: dueAt, updatedAt: now.toISOString() })
      .where(eq(documentBatchJobs.batchId, batchId));
    await tx
      .insert(backgroundJobs)
      .values({
        jobId: tickJobId({ batchId, sequence }),
        kind: JOB_KIND,
        input: { batchId, sequence },
        status: 'queued',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      })
      .onConflictDoNothing();
  });
};

// Serialize the sequence check with the state transition so stale ticks cannot schedule or fail a job.
const recordRecoveryFailure = async (
  batchId: string,
  sequence: number,
  kind: string,
  error: unknown,
  now: Date,
  terminal = false,
  recoveryStatus?: 'queued' | 'submission_unknown',
): Promise<void> => {
  const db = getDatabase();
  await db.transaction(async (tx) => {
    const [parent] = await tx
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, batchId))
      .for('update');
    if (
      !parent ||
      parent.terminalAt ||
      parent.workerSequence !== sequence ||
      ['completed', 'partial', 'failed'].includes(parent.status)
    )
      return;
    const deadline = parent.recoveryDeadlineAt ?? new Date(now.getTime() + RECOVERY_WINDOW_MS).toISOString();
    const count = parent.consecutiveFailureCount + 1;
    const exhausted = terminal || now.getTime() >= Date.parse(deadline);
    const stamp = now.toISOString();
    if (exhausted) {
      const terminalKind =
        recoveryStatus === 'submission_unknown'
          ? 'submission_unknown'
          : ['provider_transient', 'provider_poll_transient', 'none'].includes(kind)
            ? 'missing_result'
            : kind;
      await tx
        .update(documentBatchItems)
        .set({ status: 'failed', failureKind: terminalKind, errorSummary: safeSummary(error), updatedAt: stamp })
        .where(
          and(
            eq(documentBatchItems.batchId, batchId),
            inArray(documentBatchItems.status, [
              'queued',
              'submitting',
              'submitted',
              'processing',
              'apply_pending',
              'submission_unknown',
            ]),
          ),
        );
      const items = await tx.select().from(documentBatchItems).where(eq(documentBatchItems.batchId, batchId));
      const status = items.some((item) => item.status === 'completed') ? 'partial' : 'failed';
      await tx
        .update(documentBatchJobs)
        .set({
          status,
          failureKind: terminalKind,
          retryDisposition: 'none',
          errorSummary: safeSummary(error),
          consecutiveFailureCount: count,
          recoveryDeadlineAt: deadline,
          nextPollAt: null,
          terminalAt: stamp,
          updatedAt: stamp,
        })
        .where(eq(documentBatchJobs.batchId, batchId));
      return;
    }
    const delay = Math.min(MAX_RETRY_DELAY_MS, POLL_DELAY_MS * 2 ** Math.min(count - 1, 16));
    const next = Math.min(now.getTime() + delay, Date.parse(deadline));
    const nextSequence = sequence + 1;
    await tx
      .update(documentBatchJobs)
      .set({
        status: recoveryStatus ?? (kind === 'storage_retryable' ? 'applying' : 'processing'),
        failureKind: kind,
        errorSummary: safeSummary(error),
        consecutiveFailureCount: count,
        recoveryDeadlineAt: deadline,
        workerSequence: nextSequence,
        nextPollAt: new Date(next).toISOString(),
        updatedAt: stamp,
      })
      .where(eq(documentBatchJobs.batchId, batchId));
    await tx
      .insert(backgroundJobs)
      .values({
        jobId: tickJobId({ batchId, sequence: nextSequence }),
        kind: JOB_KIND,
        input: { batchId, sequence: nextSequence },
        status: 'queued',
        createdAt: stamp,
        updatedAt: stamp,
      })
      .onConflictDoNothing();
  });
};

const currentSequence = async (batchId: string, sequence: number): Promise<boolean> => {
  const row = await getDatabase().query.documentBatchJobs.findFirst({ where: eq(documentBatchJobs.batchId, batchId) });
  return (
    !!row &&
    !row.terminalAt &&
    row.workerSequence === sequence &&
    !['completed', 'partial', 'failed'].includes(row.status)
  );
};

const pollFailureKind = (error: unknown): string => {
  if (error instanceof ProviderEvidencePersistenceError) return 'evidence_persistence';
  if (error instanceof ApiKeyError || (error instanceof ProviderHttpError && [401, 403].includes(error.status)))
    return 'provider_auth';
  if (error instanceof UnsupportedBatchModelError) return 'provider_poll_terminal';
  if (
    error instanceof ProviderHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![408, 429].includes(error.status)
  )
    return 'provider_poll_terminal';
  return 'provider_poll_transient';
};

const failItem = async (
  itemId: string,
  raw: unknown,
  output: string | null,
  reason: string,
  failureKind: string,
): Promise<void> => {
  const now = new Date().toISOString();
  await getDatabase()
    .update(documentBatchItems)
    .set({
      status: 'failed',
      providerResult: raw as any,
      rawOutput: output,
      errorSummary: reason,
      failureKind,
      updatedAt: now,
    })
    .where(eq(documentBatchItems.itemId, itemId));
};

const retryPendingResultApplications = async (
  batchId: string,
  items: (typeof documentBatchItems.$inferSelect)[],
  persistResult: typeof applyResult,
  sequence: number,
  afterItemApplied?: () => Promise<void>,
): Promise<boolean> => {
  let stillPending = false;
  for (const item of items.filter((candidate) => candidate.status === 'apply_pending')) {
    if (!(await currentSequence(batchId, sequence))) return true;
    if (!item.rawOutput) {
      await failItem(
        item.itemId,
        item.providerResult,
        item.rawOutput,
        'Stored provider output is missing.',
        'missing_result',
      );
      continue;
    }
    try {
      await persistResult(batchId, item.itemId, item.rawOutput, item.providerResult);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        await failItem(item.itemId, item.providerResult, item.rawOutput, safeSummary(error), 'source_stale');
      } else if (error instanceof InvalidDocumentOutputError) {
        await failItem(item.itemId, item.providerResult, item.rawOutput, safeSummary(error), 'invalid_output');
      } else if (error instanceof RetryableDocumentPersistenceError) {
        await getDatabase()
          .update(documentBatchItems)
          .set({
            errorSummary: safeSummary(error),
            failureKind: 'storage_retryable',
            updatedAt: new Date().toISOString(),
          })
          .where(eq(documentBatchItems.itemId, item.itemId));
        stillPending = true;
      } else {
        await failItem(item.itemId, item.providerResult, item.rawOutput, safeSummary(error), 'invalid_output');
      }
    }
    if (afterItemApplied) await afterItemApplied();
  }
  return stillPending;
};

const finishBatch = async (batchId: string, sequence: number): Promise<void> => {
  const db = getDatabase();
  await db.transaction(async (tx) => {
    const [parent] = await tx
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, batchId))
      .for('update');
    if (
      !parent ||
      parent.terminalAt ||
      parent.workerSequence !== sequence ||
      ['completed', 'partial', 'failed'].includes(parent.status)
    )
      return;
    const items = await tx.select().from(documentBatchItems).where(eq(documentBatchItems.batchId, batchId));
    const successes = items.filter((item) => item.status === 'completed').length;
    const failures = items.filter((item) => item.status === 'failed').length;
    if (successes + failures < items.length) return;
    const status = failures === 0 ? 'completed' : successes > 0 ? 'partial' : 'failed';
    const retryDisposition =
      status === 'failed' && items.every((item) => item.failureKind === 'provider_terminal')
        ? 'provider_terminal'
        : 'none';
    const failureKind =
      failures === 0 ? 'none' : (items.find((item) => item.status === 'failed')?.failureKind ?? 'invalid_output');
    const now = new Date().toISOString();
    await tx
      .update(documentBatchJobs)
      .set({ status, retryDisposition, failureKind, nextPollAt: null, terminalAt: now, updatedAt: now })
      .where(eq(documentBatchJobs.batchId, batchId));
  });
};

const applyTerminalResults = async (
  batchId: string,
  parent: typeof documentBatchJobs.$inferSelect,
  items: (typeof documentBatchItems.$inferSelect)[],
  polled: { status: string; results?: unknown[]; error?: unknown; raw?: unknown },
  persistResult: typeof applyResult,
  sequence: number,
  now: () => Date,
  afterStaging?: () => Promise<void>,
  afterItemApplied?: () => Promise<void>,
): Promise<void> => {
  const terminal = terminalStatus(polled.status);
  if (!terminal) return;
  const results = normalizeDocumentBatchResults(parent.provider, polled.results, parent.platform);
  const staged = await getDatabase().transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, batchId))
      .for('update');
    if (
      !current ||
      current.terminalAt ||
      current.workerSequence !== sequence ||
      ['completed', 'partial', 'failed'].includes(current.status)
    )
      return false;
    const storedItems = await tx
      .select()
      .from(documentBatchItems)
      .where(eq(documentBatchItems.batchId, batchId))
      .for('update');
    const stamp = now().toISOString();
    for (const item of storedItems) {
      if (['completed', 'failed', 'apply_pending'].includes(item.status)) continue;
      const result = results.get(item.itemId);
      if (!result || !result.text || result.error) {
        const reason = result?.error ? 'Provider item failed.' : 'Provider result did not include this document item.';
        const failureKind =
          result?.failureKind === 'provider_terminal'
            ? 'provider_terminal'
            : result?.failureKind === 'invalid_output'
              ? 'invalid_output'
              : terminal !== 'completed'
                ? 'provider_terminal'
                : 'missing_result';
        await tx
          .update(documentBatchItems)
          .set({
            status: 'failed',
            providerResult: (result?.raw ?? polled.raw ?? null) as any,
            rawOutput: result?.text ?? null,
            errorSummary: reason,
            failureKind,
            updatedAt: stamp,
          })
          .where(eq(documentBatchItems.itemId, item.itemId));
      } else {
        await tx
          .update(documentBatchItems)
          .set({
            status: 'apply_pending',
            providerResult: result.raw as any,
            rawOutput: result.text,
            errorSummary: null,
            failureKind: 'none',
            updatedAt: stamp,
          })
          .where(eq(documentBatchItems.itemId, item.itemId));
      }
    }
    await tx
      .update(documentBatchJobs)
      .set({ status: 'applying', updatedAt: stamp })
      .where(eq(documentBatchJobs.batchId, batchId));
    return true;
  });
  if (!staged) return;
  if (afterStaging) await afterStaging();
  const stagedItems = await getDatabase()
    .select()
    .from(documentBatchItems)
    .where(eq(documentBatchItems.batchId, batchId));
  stagedItems.sort((a, b) => a.itemId.localeCompare(b.itemId));
  const pending = await retryPendingResultApplications(batchId, stagedItems, persistResult, sequence, afterItemApplied);
  if (pending)
    await recordRecoveryFailure(
      batchId,
      sequence,
      'storage_retryable',
      new Error('Document result persistence failed.'),
      now(),
    );
  else await finishBatch(batchId, sequence);
};

const transitionSubmission = async (
  batchId: string,
  sequence: number | undefined,
  expectedStatus: 'queued' | 'submitting' | 'submission_unknown',
  parentValues: Partial<typeof documentBatchJobs.$inferInsert>,
  itemValues: Partial<typeof documentBatchItems.$inferInsert>,
  cutoff?: Date,
): Promise<boolean> =>
  getDatabase().transaction(async (tx) => {
    const [parent] = await tx
      .update(documentBatchJobs)
      .set(parentValues)
      .where(
        and(
          eq(documentBatchJobs.batchId, batchId),
          eq(documentBatchJobs.status, expectedStatus),
          sequence === undefined ? undefined : eq(documentBatchJobs.workerSequence, sequence),
          isNull(documentBatchJobs.terminalAt),
          isNull(documentBatchJobs.externalBatchId),
          cutoff
            ? sql`coalesce(${documentBatchJobs.submitIntentAt}, ${documentBatchJobs.createdAt}) <= ${cutoff.toISOString()}::timestamptz`
            : undefined,
        ),
      )
      .returning({ batchId: documentBatchJobs.batchId });
    if (!parent) return false;
    await tx
      .update(documentBatchItems)
      .set(itemValues)
      .where(
        and(
          eq(documentBatchItems.batchId, batchId),
          inArray(documentBatchItems.status, [
            'queued',
            'submitting',
            'submitted',
            'processing',
            'apply_pending',
            'submission_unknown',
          ]),
        ),
      );
    return true;
  });

const reconcileSubmission = async (
  batchId: string,
  itemIds: string[],
  createdAt: string,
  provider: Awaited<ReturnType<typeof llmService.createDocumentBatchClient>>,
  parentInfo: typeof documentBatchJobs.$inferSelect,
  sequence: number,
  deps: Required<
    Pick<
      DocumentBatchWorkerDependencies,
      'withEvidence' | 'withWireEvidence' | 'recordRequest' | 'recordResponse' | 'now'
    >
  >,
): Promise<{
  outcome: 'matched' | 'pending' | 'unresolved';
  completed?: { status: 'completed'; results?: unknown[]; error?: unknown; raw?: unknown };
}> => {
  if (!provider.reconcile) return { outcome: 'unresolved' };
  const reconciled = await deps.withEvidence(
    { path: evidencePath, runId: batchId, purpose: 'document-generation-batch-reconcile' },
    async () => {
      const evidenceCallId = await deps.recordRequest({
        operation: 'reconcile-submission',
        batchId,
        expectedItemIds: itemIds,
        createdAt,
      });
      try {
        const result = await deps.withWireEvidence(
          {
            batchId,
            provider: parentInfo.provider,
            platform: parentInfo.platform,
            model: parentInfo.model,
            purpose: 'reconcile',
          },
          () => provider.reconcile!(batchId, itemIds, createdAt),
        );
        await deps.recordResponse(
          {
            operation: 'reconcile-submission',
            outcome: result?.status ?? (result?.externalId ? 'matched' : 'unresolved'),
            rawResponse: result?.raw ?? null,
          },
          evidenceCallId,
        );
        return result;
      } catch (error) {
        if (error instanceof ProviderEvidencePersistenceError) throw error;
        await deps.recordResponse(
          {
            operation: 'reconcile-submission',
            rejected: true,
            rawFailure: evidenceFailure(error),
            reconciliationEvidence: evidenceFailure(
              error && typeof error === 'object'
                ? (error as Record<string, unknown>).reconciliationEvidence
                : undefined,
            ),
          },
          evidenceCallId,
        );
        throw error;
      }
    },
  );
  if (!reconciled || !reconciled.externalId || reconciled.status === 'pending' || reconciled.status === 'unresolved')
    return { outcome: reconciled?.status ?? 'unresolved' };
  if (!(await currentSequence(batchId, sequence))) return { outcome: 'unresolved' };
  const now = deps.now().toISOString();
  const matched = await transitionSubmission(
    batchId,
    sequence,
    'submission_unknown',
    {
      externalBatchId: reconciled.externalId,
      consecutiveFailureCount: 0,
      status: 'submitted',
      errorSummary: null,
      failureKind: 'none',
      retryDisposition: 'none',
      nextPollAt: null,
      updatedAt: now,
    },
    { status: 'submitted', failureKind: 'none', errorSummary: null, updatedAt: now },
  );
  if (!matched) return { outcome: 'unresolved' };
  return {
    outcome: 'matched',
    completed: Array.isArray(reconciled.results)
      ? { status: 'completed', results: reconciled.results, raw: reconciled.raw }
      : undefined,
  };
};

const markAbandonedDocumentBatchSubmissionUnknownUnlocked = async (
  batchId: string,
  sequence?: number,
  cutoff?: Date,
): Promise<boolean> => {
  const timestamp = new Date().toISOString();
  return transitionSubmission(
    batchId,
    sequence,
    'submitting',
    {
      status: 'submission_unknown',
      retryDisposition: 'none',
      failureKind: 'submission_unknown',
      nextPollAt: timestamp,
      errorSummary: 'Provider submission outcome is unknown; automatic resubmission is disabled.',
      updatedAt: timestamp,
    },
    {
      status: 'submission_unknown',
      failureKind: 'submission_unknown',
      errorSummary: 'Provider submission outcome is unknown; automatic resubmission is disabled.',
      updatedAt: timestamp,
    },
    cutoff,
  );
};

export const markAbandonedDocumentBatchSubmissionUnknown = async (
  batchId: string,
  sequence?: number,
  cutoff?: Date,
): Promise<void> => {
  await tryWithDatabaseJobLock(`document-batch-submit:${batchId}`, () =>
    markAbandonedDocumentBatchSubmissionUnknownUnlocked(batchId, sequence, cutoff),
  );
};

export const runDocumentBatchWorkerTick = async (
  { batchId, sequence }: DocumentBatchTick,
  overrides: DocumentBatchWorkerDependencies = {},
): Promise<void> => {
  const deps = {
    providerFactory:
      overrides.providerFactory ??
      ((model: AiModelInfo, userId: string) => llmService.createDocumentBatchClient(model, userId)),
    now: overrides.now ?? (() => new Date()),
    withEvidence: overrides.withEvidence ?? (async (_context, task) => task()),
    withWireEvidence: overrides.withWireEvidence ?? withDocumentBatchWireEvidence,
    hasIncompleteWireEvidence: overrides.hasIncompleteWireEvidence ?? hasIncompleteDocumentBatchWireEvidence,
    recordRequest: overrides.recordRequest ?? (async () => undefined),
    recordResponse: overrides.recordResponse ?? (async () => undefined),
    applyResult: overrides.applyResult ?? applyResult,
    afterStaging: overrides.afterStaging,
    afterItemApplied: overrides.afterItemApplied,
    persistSubmission:
      overrides.persistSubmission ??
      (async (targetBatchId: string, externalId: string) => {
        await transitionSubmission(
          targetBatchId,
          sequence,
          'submitting',
          {
            externalBatchId: externalId,
            status: 'submitted',
            retryDisposition: 'none',
            failureKind: 'none',
            errorSummary: null,
            updatedAt: deps.now().toISOString(),
          },
          { status: 'submitted', failureKind: 'none', errorSummary: null, updatedAt: deps.now().toISOString() },
        );
      }),
  };
  const db = getDatabase();
  let parent = await db.query.documentBatchJobs.findFirst({ where: eq(documentBatchJobs.batchId, batchId) });
  if (!parent || parent.workerSequence !== sequence || ['completed', 'partial', 'failed'].includes(parent.status))
    return;
  if (!parent.recoveryDeadlineAt) {
    const [initialized] = await db
      .update(documentBatchJobs)
      .set({ recoveryDeadlineAt: new Date(deps.now().getTime() + RECOVERY_WINDOW_MS).toISOString() })
      .where(
        and(
          eq(documentBatchJobs.batchId, batchId),
          eq(documentBatchJobs.workerSequence, sequence),
          isNull(documentBatchJobs.recoveryDeadlineAt),
        ),
      )
      .returning();
    parent =
      initialized ?? (await db.query.documentBatchJobs.findFirst({ where: eq(documentBatchJobs.batchId, batchId) }));
    if (!parent || parent.workerSequence !== sequence) return;
  }
  const items = await db.select().from(documentBatchItems).where(eq(documentBatchItems.batchId, batchId));
  items.sort((left, right) => left.itemId.localeCompare(right.itemId));
  if (items.length === 0) return;
  const allSettled = items.every((item) => ['completed', 'failed'].includes(item.status));
  if (parent.status === 'applying' && allSettled) {
    await finishBatch(batchId, sequence);
    return;
  }
  const hasUnstaged = items.some((item) => !['completed', 'failed', 'apply_pending'].includes(item.status));
  if ((parent.status === 'applying' || items.some((item) => item.status === 'apply_pending')) && !hasUnstaged) {
    if (parent.recoveryDeadlineAt && deps.now().getTime() >= Date.parse(parent.recoveryDeadlineAt)) {
      await recordRecoveryFailure(
        batchId,
        sequence,
        'storage_retryable',
        new Error('Document result recovery deadline exceeded.'),
        deps.now(),
        true,
      );
      return;
    }
    if (!(await currentSequence(batchId, sequence))) return;
    const stillPending = await retryPendingResultApplications(
      batchId,
      items,
      deps.applyResult,
      sequence,
      deps.afterItemApplied,
    );
    if (stillPending)
      await recordRecoveryFailure(
        batchId,
        sequence,
        'storage_retryable',
        new Error('Document result persistence failed.'),
        deps.now(),
      );
    else await finishBatch(batchId, sequence);
    return;
  }
  if (parent.recoveryDeadlineAt && deps.now().getTime() >= Date.parse(parent.recoveryDeadlineAt)) {
    await recordRecoveryFailure(
      batchId,
      sequence,
      parent.failureKind,
      new Error('Provider recovery deadline exceeded.'),
      deps.now(),
      true,
      ['submitting', 'submission_unknown'].includes(parent.status) ? 'submission_unknown' : undefined,
    );
    return;
  }
  if (!(await currentSequence(batchId, sequence))) return;
  try {
    if (await deps.hasIncompleteWireEvidence(batchId))
      throw new ProviderEvidencePersistenceError('Incomplete batch wire evidence requires review.');
  } catch (error) {
    await recordRecoveryFailure(
      batchId,
      sequence,
      'evidence_persistence',
      error,
      deps.now(),
      true,
      ['submitting', 'submission_unknown'].includes(parent.status) ? 'submission_unknown' : undefined,
    );
    return;
  }
  const wireContext = (purpose: string) => ({
    batchId,
    provider: parent!.provider,
    platform: parent!.platform,
    model: parent!.model,
    purpose,
  });
  const modelInfo = parent.modelSnapshot as AiModelInfo;
  let provider: Awaited<ReturnType<typeof deps.providerFactory>>;
  try {
    provider = await deps.providerFactory(modelInfo, parent.userId);
  } catch (error) {
    const kind = pollFailureKind(error);
    await recordRecoveryFailure(
      batchId,
      sequence,
      kind,
      error,
      deps.now(),
      kind === 'evidence_persistence' || kind === 'provider_poll_terminal',
      parent.status === 'queued'
        ? 'queued'
        : ['submitting', 'submission_unknown'].includes(parent.status)
          ? 'submission_unknown'
          : undefined,
    );
    return;
  }
  const requests = items.map(
    (item): DocumentBatchRequest => ({
      itemId: item.itemId,
      messages: item.promptSnapshot as DocumentBatchRequest['messages'],
      schema: item.schemaSnapshot as Record<string, unknown>,
      temperature:
        modelInfo.temperature === undefined
          ? undefined
          : ((item.inputSnapshot as any).temperature ?? modelInfo.temperature),
      maxTokens: Number((item.inputSnapshot as any).documentPart?.outputTokenBudget ?? modelInfo.maxTokens ?? 8192),
    }),
  );
  let externalId = parent.externalBatchId ?? undefined;

  if (!externalId && parent.status === 'queued') {
    return withDatabaseJobLock(`document-batch-submit:${batchId}`, async () => {
      const current = await db.query.documentBatchJobs.findFirst({ where: eq(documentBatchJobs.batchId, batchId) });
      if (!current || current.status !== 'queued' || current.workerSequence !== sequence) return;
      for (const item of items) {
        const snapshot = item.inputSnapshot as {
          passages?: Passage[];
          originalDocument?: DocumentInfo;
          expectedRevision?: number;
          characterId?: string;
        };
        if (!snapshot.passages?.length) continue;
        const session = await db.query.sessions.findFirst({
          where: and(
            eq(sessions.sessionId, parent.sessionId),
            eq(sessions.userId, parent.userId),
            eq(sessions.status, 'active'),
          ),
        });
        const target = item.originalDocumentId
          ? await db.query.documents.findFirst({
              where: and(
                eq(documents.documentId, item.originalDocumentId),
                eq(documents.userId, parent.userId),
                eq(documents.sessionId, parent.sessionId),
                eq(documents.characterId, snapshot.characterId!),
                eq(documents.status, 'draft'),
              ),
            })
          : undefined;
        const document = target && toAuthoritativeDocumentInfo(target);
        if (
          !session ||
          session.characterId !== snapshot.characterId ||
          !document ||
          !snapshot.originalDocument ||
          document.revision !== item.originalRevision ||
          document.revision !== snapshot.expectedRevision ||
          document.body !== snapshot.originalDocument.body ||
          snapshot.passages.some(
            (p) =>
              p.start < 0 ||
              p.end <= p.start ||
              p.end > document.body.length ||
              document.body.slice(p.start, p.end) !== p.text,
          )
        ) {
          const now = deps.now().toISOString();
          await transitionSubmission(
            batchId,
            sequence,
            'queued',
            {
              status: 'failed',
              failureKind: 'source_stale',
              retryDisposition: 'none',
              errorSummary: SOURCE_EDIT_CONFLICT,
              terminalAt: now,
              nextPollAt: null,
              updatedAt: now,
            },
            { status: 'failed', failureKind: 'source_stale', errorSummary: SOURCE_EDIT_CONFLICT, updatedAt: now },
          );
          return;
        }
      }
      try {
        await deps.withEvidence(
          { path: evidencePath, runId: batchId, purpose: 'document-generation-batch-preflight' },
          async () => {
            const call = await deps.recordRequest({
              operation: 'preflight',
              provider: parent!.provider,
              model: parent!.model,
            });
            try {
              await deps.withWireEvidence(wireContext('preflight'), () => provider.preflight());
              await deps.recordResponse({ operation: 'preflight', status: 'completed' }, call);
            } catch (error) {
              if (error instanceof ProviderEvidencePersistenceError) throw error;
              await deps.recordResponse(
                { operation: 'preflight', rejected: true, rawFailure: evidenceFailure(error) },
                call,
              );
              throw error;
            }
          },
        );
      } catch (error) {
        const kind = pollFailureKind(error);
        await recordRecoveryFailure(
          batchId,
          sequence,
          kind,
          error,
          deps.now(),
          kind === 'evidence_persistence' || kind === 'provider_poll_terminal',
          'queued',
        );
        return;
      }
      if (!(await currentSequence(batchId, sequence))) return;
      const now = deps.now().toISOString();
      const claimed = await db
        .update(documentBatchJobs)
        .set({
          status: 'submitting',
          submitIntentAt: now,
          consecutiveFailureCount: 0,
          failureKind: 'none',
          errorSummary: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(documentBatchJobs.batchId, batchId),
            eq(documentBatchJobs.status, 'queued'),
            eq(documentBatchJobs.workerSequence, sequence),
            isNull(documentBatchJobs.terminalAt),
            isNull(documentBatchJobs.externalBatchId),
          ),
        )
        .returning({ batchId: documentBatchJobs.batchId });
      if (!claimed.length) return;
      try {
        const submitted = await deps.withEvidence(
          { path: evidencePath, runId: batchId, purpose: 'document-generation-batch-submit' },
          async () => {
            const evidenceCallId = await deps.recordRequest({
              userId: parent.userId,
              provider: parent.provider,
              model: parent.model,
              requests,
            });
            try {
              const result = await deps.withWireEvidence(wireContext('submit'), () =>
                provider.submit(batchId, requests),
              );
              await deps.recordResponse(
                {
                  userId: parent.userId,
                  provider: parent.provider,
                  model: parent.model,
                  rawResponse: result.raw,
                  externalBatchId: result.externalId,
                },
                evidenceCallId,
              );
              return result;
            } catch (error) {
              if (error instanceof ProviderEvidencePersistenceError) throw error;
              await deps.recordResponse(
                {
                  userId: parent.userId,
                  provider: parent.provider,
                  model: parent.model,
                  rejected: true,
                  rawFailure: evidenceFailure(error),
                },
                evidenceCallId,
              );
              throw error;
            }
          },
        );
        externalId = submitted.externalId;
        await deps.persistSubmission(batchId, externalId);
      } catch (error) {
        const evidenceFailureKind = error instanceof ProviderEvidencePersistenceError;
        const authFailure =
          error instanceof ApiKeyError || (error instanceof ProviderHttpError && [401, 403].includes(error.status));
        const knownReject = error instanceof ProviderHttpError && error.definiteRejection && error.status !== 408;
        const terminalFailure = knownReject || authFailure || evidenceFailureKind;
        const classification = evidenceFailureKind
          ? 'submission_unknown'
          : authFailure
            ? 'provider_auth'
            : knownReject
              ? 'provider_rejected'
              : 'submission_unknown';
        const timestamp = deps.now().toISOString();
        const status = terminalFailure ? 'failed' : 'submission_unknown';
        const transitioned = await transitionSubmission(
          batchId,
          sequence,
          'submitting',
          {
            status,
            retryDisposition: 'none',
            errorSummary: safeSummary(error),
            failureKind: classification,
            terminalAt: terminalFailure ? timestamp : null,
            nextPollAt: null,
            updatedAt: timestamp,
          },
          { status, errorSummary: safeSummary(error), failureKind: classification, updatedAt: timestamp },
        );
        if (!transitioned) return;
        if (!terminalFailure)
          await recordRecoveryFailure(
            batchId,
            sequence,
            'submission_unknown',
            error,
            deps.now(),
            false,
            'submission_unknown',
          );
        return;
      }
      const attached = await db.query.documentBatchJobs.findFirst({ where: eq(documentBatchJobs.batchId, batchId) });
      if (
        attached?.status === 'submitted' &&
        attached.workerSequence === sequence &&
        !attached.terminalAt &&
        attached.externalBatchId === externalId
      )
        await enqueueNextTick(batchId, 'submitted', POLL_DELAY_MS, deps.now(), sequence);
      return;
    });
  }

  if (!externalId && ['submitting', 'submission_unknown'].includes(parent.status)) {
    if (parent.status === 'submitting') {
      const transitioned = await tryWithDatabaseJobLock(`document-batch-submit:${batchId}`, async () => {
        const current = await db.query.documentBatchJobs.findFirst({
          where: eq(documentBatchJobs.batchId, batchId),
        });
        if (!current || current.terminalAt || current.workerSequence !== sequence) return false;
        if (
          current.externalBatchId ||
          ['submitted', 'processing', 'completed', 'partial', 'failed'].includes(current.status)
        )
          return false;
        if (current.status === 'submission_unknown') return true;
        if (current.status !== 'submitting') return false;
        return markAbandonedDocumentBatchSubmissionUnknownUnlocked(batchId, sequence);
      });
      if (!transitioned) return;
    }
    const reconciliation = await reconcileSubmission(
      batchId,
      items.map((item) => item.itemId),
      parent.submitIntentAt ?? parent.createdAt,
      provider,
      parent,
      sequence,
      deps,
    ).catch(async (error) => {
      flowLogger.warn('documentBatchService', 'batch.reconcile.failed', { batchId, error: safeSummary(error) });
      const kind = pollFailureKind(error);
      await recordRecoveryFailure(
        batchId,
        sequence,
        kind,
        error,
        deps.now(),
        kind === 'evidence_persistence' || kind === 'provider_poll_terminal',
        'submission_unknown',
      );
      return undefined;
    });
    if (!reconciliation) return;
    if (reconciliation.outcome === 'matched' && reconciliation.completed) {
      await applyTerminalResults(
        batchId,
        parent,
        items,
        reconciliation.completed,
        deps.applyResult,
        sequence,
        deps.now,
        deps.afterStaging,
        deps.afterItemApplied,
      );
    } else if (reconciliation.outcome === 'matched')
      await enqueueNextTick(batchId, 'submitted', 0, deps.now(), sequence);
    else
      await recordRecoveryFailure(
        batchId,
        sequence,
        'submission_unknown',
        new Error(`Reconciliation ${reconciliation.outcome}.`),
        deps.now(),
        false,
        'submission_unknown',
      );
    return;
  }

  if (!externalId) return;
  if (parent.recoveryDeadlineAt && deps.now().getTime() >= Date.parse(parent.recoveryDeadlineAt)) {
    await recordRecoveryFailure(
      batchId,
      sequence,
      parent.failureKind,
      new Error('Provider recovery deadline exceeded.'),
      deps.now(),
      true,
    );
    return;
  }
  if (!(await currentSequence(batchId, sequence))) return;
  let polled: Awaited<ReturnType<typeof provider.retrieve>>;
  try {
    polled = await deps.withEvidence(
      { path: evidencePath, runId: batchId, purpose: 'document-generation-batch-poll' },
      async () => {
        const evidenceCallId = await deps.recordRequest({
          operation: 'retrieve-batch',
          provider: parent.provider,
          externalBatchId: externalId,
        });
        try {
          const result = await deps.withWireEvidence(wireContext('poll'), () =>
            provider.retrieve(externalId!, requests),
          );
          await deps.recordResponse(
            {
              provider: parent.provider,
              model: parent.model,
              rawResponse: result.raw,
              status: result.status,
              results: result.results,
              error: result.error,
            },
            evidenceCallId,
          );
          return result;
        } catch (error) {
          if (error instanceof ProviderEvidencePersistenceError) throw error;
          await deps.recordResponse(
            { provider: parent.provider, model: parent.model, rejected: true, rawFailure: evidenceFailure(error) },
            evidenceCallId,
          );
          throw error;
        }
      },
    );
  } catch (error) {
    flowLogger.warn('documentBatchService', 'batch.poll.failed', { batchId, error: safeSummary(error) });
    const kind = pollFailureKind(error);
    await recordRecoveryFailure(
      batchId,
      sequence,
      kind,
      error,
      deps.now(),
      kind === 'evidence_persistence' || kind === 'provider_poll_terminal',
    );
    return;
  }
  if (!(await currentSequence(batchId, sequence))) return;
  await db
    .update(documentBatchJobs)
    .set({ consecutiveFailureCount: 0, failureKind: 'none', errorSummary: null })
    .where(and(eq(documentBatchJobs.batchId, batchId), eq(documentBatchJobs.workerSequence, sequence)));
  if (!terminalStatus(polled.status)) {
    await enqueueNextTick(batchId, 'processing', POLL_DELAY_MS, deps.now(), sequence);
    return;
  }
  await applyTerminalResults(
    batchId,
    parent,
    items,
    polled,
    deps.applyResult,
    sequence,
    deps.now,
    deps.afterStaging,
    deps.afterItemApplied,
  );
};

const queue = new DurableBackgroundQueue<DocumentBatchTick, void>(
  JOB_KIND,
  (tick) => runDocumentBatchWorkerTick(tick),
  async (tick, run) => {
    const parent = await getDatabase().query.documentBatchJobs.findFirst({
      where: eq(documentBatchJobs.batchId, tick.batchId),
    });
    if (
      !parent ||
      parent.terminalAt ||
      parent.workerSequence !== tick.sequence ||
      !['queued', 'submitted', 'processing', 'applying', 'submission_unknown'].includes(parent.status)
    )
      return;
    if (parent.nextPollAt && Date.parse(parent.nextPollAt) > Date.now()) return;
    await run();
  },
  {
    safeErrors: true,
    maxClaims: 1,
    maxCandidates: 20,
    candidatePredicate: sql`exists (
    select 1 from document_batch_jobs d
    where d.batch_id = background_jobs.input->>'batchId'
      and d.worker_sequence::text = background_jobs.input->>'sequence'
      and d.terminal_at is null
      and d.status in ('queued', 'submitted', 'processing', 'applying', 'submission_unknown')
      and (d.next_poll_at is null or d.next_poll_at <= now())
  )`,
  },
);

const documentRecovery = createDocumentBatchRecovery({
  queue: {
    get: (id) => queue.get(id),
    enqueue: (id, tick) => queue.enqueue(id, tick, { deferWake: true }),
    drain: async () => {
      await queue.drain();
    },
  },
  jobKind: JOB_KIND,
  tickId: tickJobId,
  tickIdSql: (batchId, sequence) => sql`concat('document-batch:', ${batchId}, ':', ${sequence})`,
  markAbandoned: ({ batchId, sequence }) =>
    markAbandonedDocumentBatchSubmissionUnknown(batchId, sequence, new Date(Date.now() - 120_000)),
  handleExhausted: async ({ batchId, sequence }) => {
    const parent = await getDatabase().query.documentBatchJobs.findFirst({
      where: eq(documentBatchJobs.batchId, batchId),
    });
    if (!parent || parent.terminalAt || parent.workerSequence !== sequence) return;
    const status =
      parent.status === 'queued' ? 'queued' : parent.status === 'submission_unknown' ? 'submission_unknown' : undefined;
    const kind =
      parent.status === 'applying'
        ? 'storage_retryable'
        : parent.failureKind === 'none'
          ? 'provider_transient'
          : parent.failureKind;
    await recordRecoveryFailure(
      batchId,
      sequence,
      kind,
      new Error('Current background tick exhausted or completed without advancing.'),
      new Date(),
      false,
      status,
    );
  },
});
const scanDocumentBatchRecovery = registerDurableRecovery(() => documentRecovery.scan(), { safeErrors: true });
export const runDocumentBatchRecoveryWake = async (): Promise<void> => {
  const scanned = await scanDocumentBatchRecovery();
  const drained = await queue.drain();
  if (!scanned || !drained) throw new Error('Document batch recovery infrastructure failed.');
};

export const documentBatchService = {
  findExistingRequest: async (
    input: ExistingDocumentBatchRequestInput,
  ): Promise<DocumentBatchStatusInfo | undefined> => {
    const db = getDatabase();
    const [session] = await db
      .select({ sessionId: sessions.sessionId, characterId: sessions.characterId, status: sessions.status })
      .from(sessions)
      .where(and(eq(sessions.sessionId, input.sessionId), eq(sessions.userId, input.userId)));
    if (!session || session.status !== 'active' || session.characterId !== input.characterId)
      throw new ApiError(404, 'Document session was not found.');
    const [character] = await db
      .select({ userId: characters.userId, data: characters.data })
      .from(characters)
      .where(eq(characters.characterId, input.characterId));
    if (!character || (character.userId !== input.userId && character.data.visibility !== 'public'))
      throw new ApiError(404, 'Character was not found.');

    const existing = await db.query.documentBatchJobs.findFirst({
      where: and(
        eq(documentBatchJobs.userId, input.userId),
        sql`lower(${documentBatchJobs.clientRequestId}) = ${input.clientRequestId.toLowerCase()}`,
      ),
    });
    if (!existing) return undefined;
    const item = await db.query.documentBatchItems.findFirst({
      where: eq(documentBatchItems.batchId, existing.batchId),
    });
    const snapshot = item?.inputSnapshot as Record<string, unknown> | undefined;
    const requestedModelName = snapshot?.requestedModelName;
    if (
      !item ||
      existing.sessionId !== input.sessionId ||
      existing.operation !== input.operation ||
      (typeof requestedModelName === 'string' ? requestedModelName : existing.model) !== input.modelName ||
      snapshot?.requestText !== input.requestText ||
      snapshot?.editInstruction !== input.editInstruction ||
      (input.operation === 'rewrite' &&
        (snapshot?.rewritePurpose ?? 'evidence') !== (input.rewritePurpose ?? 'evidence')) ||
      (snapshot?.selection || undefined) !== (input.selection || undefined) ||
      snapshot?.expectedRevision !== input.expectedRevision ||
      canonicalJson(passageTuples(snapshot?.passages as Passage[] | undefined)) !==
        canonicalJson(passageTuples(input.passages)) ||
      (input.retrievalEnabled !== undefined && snapshot?.retrievalEnabled !== input.retrievalEnabled) ||
      item.originalDocumentId !== (input.originalDocumentId ?? null)
    )
      throw new ApiError(409, 'The request ID was already used for different document generation input.');
    const items = await db.select().from(documentBatchItems).where(eq(documentBatchItems.batchId, existing.batchId));
    return publicInfo(
      existing,
      items.length,
      items.filter((row) => row.status === 'completed').length,
      items.filter((row) => row.status === 'failed').length,
      items,
    );
  },

  create: async (input: EnqueueDocumentBatchInput, expectedSourceFence?: unknown): Promise<DocumentBatchStatusInfo> => {
    const db = getDatabase();
    const parts = input.parts?.length ? [...input.parts].sort((a, b) => a.partIndex - b.partIndex) : undefined;
    if (
      parts &&
      (input.operation !== 'generate' ||
        parts.some(
          (part, index) =>
            part.partIndex !== index ||
            part.partCount !== parts.length ||
            part.documentId !== parts[0].documentId ||
            !Number.isInteger(part.outputTokenBudget) ||
            part.outputTokenBudget < 1 ||
            !Number.isInteger(part.targetCharacterBudget) ||
            part.targetCharacterBudget < 1,
        ))
    )
      throw new ApiError(400, 'The detailed document part plan is invalid.');
    const partPlanFingerprint = parts
      ? canonicalJson(
          parts.map(
            ({
              partIndex,
              partCount,
              documentId,
              targetCharacterBudget,
              outputTokenBudget,
              promptMessages,
              documentMetadata,
              schema,
            }) => ({
              partIndex,
              partCount,
              documentId,
              targetCharacterBudget,
              outputTokenBudget,
              promptMessages,
              documentMetadata,
              schema,
            }),
          ),
        )
      : undefined;
    const existing = await db.query.documentBatchJobs.findFirst({
      where: and(
        eq(documentBatchJobs.userId, input.userId),
        eq(documentBatchJobs.clientRequestId, input.clientRequestId),
      ),
    });
    const expectedInput = {
      ...input.inputSnapshot,
      ...(input.operation === 'rewrite' ? { rewritePurpose: input.inputSnapshot.rewritePurpose ?? 'evidence' } : {}),
      ...(input.originalDocument ? { originalDocument: input.originalDocument } : {}),
      characterId: input.session.characterId,
      retrievalEnabled: input.retrievalEnabled,
      ...(input.aiModelInfo.temperature === undefined ? {} : { temperature: input.aiModelInfo.temperature }),
      sessionInputFingerprint: documentSessionInputFingerprint(input.session),
      ...(partPlanFingerprint ? { partPlanFingerprint } : {}),
    };
    const passages = input.inputSnapshot.passages as Passage[] | undefined;
    const expectedSchema = toJsonSchema(
      (input.inputSnapshot.proposalOnly && passages?.length ? passageRewriteSchema : generatedDocumentSchema) as any,
    ) as Record<string, unknown>;
    const assertReplayMatches = (
      parent: typeof documentBatchJobs.$inferSelect,
      items: (typeof documentBatchItems.$inferSelect)[],
    ) => {
      const ordered = [...items].sort((a, b) => {
        const left = (a.inputSnapshot as Record<string, any>).documentPart?.partIndex ?? 0;
        const right = (b.inputSnapshot as Record<string, any>).documentPart?.partIndex ?? 0;
        return left - right;
      });
      const base = ordered[0];
      const {
        sourceFence: _sourceFence,
        documentPart: _documentPart,
        documentMetadata: _documentMetadata,
        groundingMode: _groundingMode,
        includesInventedDetails: _includesInventedDetails,
        ...replaySnapshot
      } = (base?.inputSnapshot ?? {}) as Record<string, unknown>;
      if (input.operation === 'rewrite' && replaySnapshot.rewritePurpose === undefined)
        replaySnapshot.rewritePurpose = 'evidence';
      const replayExpectedInput = { ...expectedInput };
      if (replaySnapshot.originalDocument === undefined) delete replayExpectedInput.originalDocument;
      if ((parent.modelSnapshot as AiModelInfo).temperature === undefined && replaySnapshot.temperature === 0.85)
        delete replaySnapshot.temperature;
      if (
        !base ||
        ordered.length !== (parts?.length ?? 1) ||
        parent.sessionId !== input.session.sessionId ||
        parent.operation !== input.operation ||
        canonicalJson(parent.modelSnapshot) !== canonicalJson(input.aiModelInfo) ||
        parent.platform !== input.aiModelInfo.platform ||
        parent.provider !== input.aiModelInfo.provider ||
        parent.model !== input.aiModelInfo.model ||
        canonicalJson(replaySnapshot) !== canonicalJson(replayExpectedInput) ||
        canonicalJson(base.sourceRefsSnapshot) !== canonicalJson(input.sourceRefs) ||
        ordered.some((item, index) => {
          if (!parts)
            return (
              canonicalJson(item.promptSnapshot) !== canonicalJson(input.promptMessages) ||
              canonicalJson(item.schemaSnapshot) !== canonicalJson(expectedSchema)
            );
          const part = parts[index];
          const snapshot = item.inputSnapshot as Record<string, any>;
          const { sourceFence: _fence, ...withoutFence } = snapshot;
          if (input.operation === 'rewrite' && withoutFence.rewritePurpose === undefined)
            withoutFence.rewritePurpose = 'evidence';
          if ((parent.modelSnapshot as AiModelInfo).temperature === undefined && withoutFence.temperature === 0.85)
            delete withoutFence.temperature;
          return (
            canonicalJson(item.promptSnapshot) !== canonicalJson(part.promptMessages) ||
            canonicalJson(item.schemaSnapshot) !== canonicalJson(part.schema ?? expectedSchema) ||
            canonicalJson(item.sourceRefsSnapshot) !== canonicalJson(input.sourceRefs) ||
            snapshot.documentPart?.documentId !== part.documentId ||
            snapshot.documentPart?.partIndex !== part.partIndex ||
            snapshot.documentPart?.partCount !== part.partCount ||
            snapshot.documentPart?.targetCharacterBudget !== part.targetCharacterBudget ||
            snapshot.documentPart?.outputTokenBudget !== part.outputTokenBudget ||
            canonicalJson(withoutFence) !==
              canonicalJson({
                ...expectedInput,
                documentPart: snapshot.documentPart,
                ...(part.partIndex === 0
                  ? {
                      documentMetadata: part.documentMetadata,
                      groundingMode: 'grounded',
                      includesInventedDetails: false,
                    }
                  : {}),
              })
          );
        }) ||
        ordered.some(
          (item) =>
            item.originalDocumentId !== (input.originalDocument?.documentId ?? null) ||
            item.originalRevision !== (input.originalDocument?.revision ?? null),
        )
      )
        throw new ApiError(409, 'The request ID was already used for different document generation input.');
    };
    if (existing) {
      const items = await db.select().from(documentBatchItems).where(eq(documentBatchItems.batchId, existing.batchId));
      assertReplayMatches(existing, items);
      return publicInfo(
        existing,
        items.length,
        items.filter((item) => item.status === 'completed').length,
        items.filter((item) => item.status === 'failed').length,
        items,
      );
    }
    const sourceFence = await captureDocumentSourceFence(db, input.session, input.sourceRefs);
    if (expectedSourceFence !== undefined && canonicalJson(sourceFence) !== canonicalJson(expectedSourceFence))
      throw new ApiError(409, 'The source changed after the failed batch; reload it before retrying.');
    await llmService.createDocumentBatchClient(input.aiModelInfo, input.userId);
    const batchId = randomUUID();
    const now = new Date().toISOString();
    const modelSnapshot = { ...input.aiModelInfo };
    const schema = expectedSchema;
    const commonItemInput = {
      ...input.inputSnapshot,
      ...(input.operation === 'rewrite' ? { rewritePurpose: input.inputSnapshot.rewritePurpose ?? 'evidence' } : {}),
      characterId: input.session.characterId,
      retrievalEnabled: input.retrievalEnabled,
      temperature: input.aiModelInfo.temperature,
      sessionInputFingerprint: documentSessionInputFingerprint(input.session),
      sourceFence,
      ...(partPlanFingerprint ? { partPlanFingerprint } : {}),
      ...(input.originalDocument ? { originalDocument: input.originalDocument } : {}),
    };
    const itemDefinitions = parts ?? [
      {
        partIndex: 0,
        partCount: 1,
        documentId: '',
        targetCharacterBudget: 0,
        outputTokenBudget: Number(input.aiModelInfo.maxTokens ?? 8192),
        promptMessages: input.promptMessages,
        schema,
      },
    ];
    const rows = itemDefinitions.map((part) => {
      const itemId = randomUUID();
      const isPart = !!parts;
      const partInput = isPart
        ? {
            documentPart: {
              documentId: part.documentId,
              partIndex: part.partIndex,
              partCount: part.partCount,
              targetCharacterBudget: part.targetCharacterBudget,
              outputTokenBudget: part.outputTokenBudget,
            },
            ...(part.partIndex === 0
              ? {
                  documentMetadata: part.documentMetadata,
                  groundingMode: 'grounded',
                  includesInventedDetails: false,
                }
              : {}),
          }
        : {};
      return {
        itemId,
        promptMessages: part.promptMessages,
        schema: part.schema ?? schema,
        maxTokens: isPart ? part.outputTokenBudget : Number(input.aiModelInfo.maxTokens ?? 8192),
        inputSnapshot: {
          ...commonItemInput,
          ...partInput,
          ...(input.aiModelInfo.temperature === undefined ? {} : { temperature: input.aiModelInfo.temperature }),
        },
      };
    });
    const requests: DocumentBatchRequest[] = rows.map(({ itemId, promptMessages, schema: itemSchema, maxTokens }) => ({
      itemId,
      messages: promptMessages,
      schema: itemSchema,
      ...(input.aiModelInfo.temperature === undefined ? {} : { temperature: input.aiModelInfo.temperature }),
      maxTokens,
    }));
    const inserted = await db.transaction(async (tx) => {
      const parents = await tx
        .insert(documentBatchJobs)
        .values({
          batchId,
          userId: input.userId,
          sessionId: input.session.sessionId,
          operation: input.operation,
          platform: input.aiModelInfo.platform,
          provider: input.aiModelInfo.provider,
          model: input.aiModelInfo.model,
          status: 'queued',
          clientRequestId: input.clientRequestId,
          modelSnapshot,
          workerSequence: 0,
          nextPollAt: now,
          retryDisposition: 'none',
          failureKind: 'none',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (!parents.length) return false;
      await tx.insert(documentBatchItems).values(
        rows.map((row) => ({
          itemId: row.itemId,
          batchId,
          status: 'queued' as const,
          promptSnapshot: row.promptMessages,
          schemaSnapshot: row.schema,
          inputSnapshot: row.inputSnapshot,
          sourceRefsSnapshot: input.sourceRefs,
          originalDocumentId: input.originalDocument?.documentId ?? null,
          originalRevision: input.originalDocument?.revision ?? null,
          createdAt: now,
          updatedAt: now,
        })),
      );
      await tx
        .insert(backgroundJobs)
        .values({
          jobId: tickJobId({ batchId, sequence: 0 }),
          kind: JOB_KIND,
          input: { batchId, sequence: 0 },
          status: 'queued',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
      return true;
    });
    if (!inserted) {
      const retry = await db.query.documentBatchJobs.findFirst({
        where: and(
          eq(documentBatchJobs.userId, input.userId),
          eq(documentBatchJobs.clientRequestId, input.clientRequestId),
        ),
      });
      if (!retry) throw new ApiError(409, 'This document generation request has already been accepted.');
      const retryItems = await db
        .select()
        .from(documentBatchItems)
        .where(eq(documentBatchItems.batchId, retry.batchId));
      assertReplayMatches(retry, retryItems);
      return publicInfo(
        retry,
        retryItems.length,
        retryItems.filter((item) => item.status === 'completed').length,
        retryItems.filter((item) => item.status === 'failed').length,
        retryItems,
      );
    }
    void queue.drain();
    const parent = (await db.query.documentBatchJobs.findFirst({ where: eq(documentBatchJobs.batchId, batchId) }))!;
    return publicInfo(parent, requests.length, 0, 0);
  },

  get: async (batchId: string, userId: string): Promise<DocumentBatchStatusInfo> => {
    const parent = await getDatabase().query.documentBatchJobs.findFirst({
      where: and(eq(documentBatchJobs.batchId, batchId), eq(documentBatchJobs.userId, userId)),
    });
    if (!parent) throw new ApiError(404, 'Document batch was not found.');
    const items = await getDatabase().select().from(documentBatchItems).where(eq(documentBatchItems.batchId, batchId));
    return publicInfo(
      parent,
      items.length,
      items.filter((item) => item.status === 'completed').length,
      items.filter((item) => item.status === 'failed').length,
      items,
    );
  },

  reconcile: async (batchId: string, userId: string): Promise<DocumentBatchStatusInfo> => {
    const db = getDatabase();
    const parent = await db.query.documentBatchJobs.findFirst({
      where: and(eq(documentBatchJobs.batchId, batchId), eq(documentBatchJobs.userId, userId)),
    });
    if (!parent) throw new ApiError(404, 'Document batch was not found.');
    if (parent.status !== 'submission_unknown' || parent.terminalAt)
      throw new ApiError(409, 'Only an uncertain provider submission can be reconciled.');
    if (parent.nextPollAt && Date.parse(parent.nextPollAt) > Date.now())
      return documentBatchService.get(batchId, userId);
    await enqueueNextTick(batchId, 'submission_unknown', 0, new Date(), parent.workerSequence);
    void queue.drain();
    return documentBatchService.get(batchId, userId);
  },

  list: async (userId: string, sessionId?: string): Promise<DocumentBatchStatusInfo[]> => {
    const rows = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(
        and(eq(documentBatchJobs.userId, userId), sessionId ? eq(documentBatchJobs.sessionId, sessionId) : undefined),
      )
      .orderBy(desc(documentBatchJobs.updatedAt))
      .limit(100);
    const batchIds = rows.map((row) => row.batchId);
    const itemRows = batchIds.length
      ? await getDatabase()
          .select({
            batchId: documentBatchItems.batchId,
            status: documentBatchItems.status,
            documentPartExists: sql<boolean>`${documentBatchItems.inputSnapshot}->'documentPart' IS NOT NULL`,
            documentPartId: sql<string | null>`${documentBatchItems.inputSnapshot}->'documentPart'->>'documentId'`,
            appliedDocumentId: documentBatchItems.appliedDocumentId,
          })
          .from(documentBatchItems)
          .where(inArray(documentBatchItems.batchId, batchIds))
      : [];
    const itemsByBatch = new Map<string, typeof itemRows>();
    for (const item of itemRows) {
      const grouped = itemsByBatch.get(item.batchId) ?? [];
      grouped.push(item);
      itemsByBatch.set(item.batchId, grouped);
    }
    const result = rows.map((row) => {
      const items = itemsByBatch.get(row.batchId) ?? [];
      return publicInfo(
        row,
        items.length,
        items.filter((item) => item.status === 'completed').length,
        items.filter((item) => item.status === 'failed').length,
        items,
      );
    });
    return result;
  },

  listFailures: async (
    userId: string,
    sessionId: string,
    cursor?: { createdAt: string; batchId: string },
  ): Promise<{ failures: DocumentBatchFailure[]; nextCursor?: string }> => {
    const db = getDatabase();
    const conditions = [
      eq(documentBatchJobs.userId, userId),
      eq(documentBatchJobs.sessionId, sessionId),
      or(
        inArray(documentBatchJobs.status, ['failed', 'partial']),
        and(eq(documentBatchJobs.status, 'submission_unknown'), sql`${documentBatchJobs.terminalAt} is not null`),
      )!,
    ];
    if (cursor) {
      conditions.push(
        or(
          lt(documentBatchJobs.createdAt, cursor.createdAt),
          and(eq(documentBatchJobs.createdAt, cursor.createdAt), lt(documentBatchJobs.batchId, cursor.batchId)),
        )!,
      );
    }
    const parents = await db
      .select()
      .from(documentBatchJobs)
      .where(and(...conditions))
      .orderBy(desc(documentBatchJobs.createdAt), desc(documentBatchJobs.batchId))
      .limit(51);
    const page = parents.slice(0, 50);
    const failures: DocumentBatchFailure[] = [];
    const failedItems = page.length
      ? await db
          .select()
          .from(documentBatchItems)
          .where(
            and(
              inArray(
                documentBatchItems.batchId,
                page.map((parent) => parent.batchId),
              ),
              inArray(documentBatchItems.status, [
                'failed',
                'queued',
                'submitting',
                'submitted',
                'processing',
                'apply_pending',
                'submission_unknown',
              ]),
            ),
          )
      : [];
    const itemsByBatch = new Map<string, (typeof failedItems)[number][]>();
    for (const item of failedItems) itemsByBatch.set(item.batchId, [...(itemsByBatch.get(item.batchId) ?? []), item]);
    for (const parent of page) {
      for (const item of itemsByBatch.get(parent.batchId) ?? []) {
        const legacyUnknown = parent.status === 'submission_unknown' && !!parent.terminalAt;
        if (!legacyUnknown && item.status !== 'failed') continue;
        const summary = toDocumentBatchFailure(
          legacyUnknown ? { ...parent, status: 'failed' } : parent,
          legacyUnknown ? { ...item, status: 'failed' } : item,
        );
        if (!summary) continue;
        summary.failureKind = legacyUnknown ? 'submission_unknown' : publicFailureKind(item.failureKind);
        if (await getRecoverableRewrite(db, parent, item)) summary.canRecover = true;
        failures.push(summary);
      }
    }
    const hasMore = parents.length > 50;
    const last = page.at(-1);
    return {
      failures,
      ...(hasMore && last ? { nextCursor: `${last.createdAt}~${last.batchId}` } : {}),
    };
  },

  getRecoverableResult: async (
    batchId: string,
    itemId: string,
    userId: string,
    sessionId: string,
  ): Promise<DocumentBatchRecoveryResponse> => {
    const db = getDatabase();
    const [row] = await db
      .select({ parent: documentBatchJobs, item: documentBatchItems })
      .from(documentBatchJobs)
      .innerJoin(documentBatchItems, eq(documentBatchItems.batchId, documentBatchJobs.batchId))
      .where(
        and(
          eq(documentBatchJobs.batchId, batchId),
          eq(documentBatchJobs.userId, userId),
          eq(documentBatchJobs.sessionId, sessionId),
          eq(documentBatchItems.itemId, itemId),
          eq(documentBatchItems.status, 'failed'),
          eq(documentBatchItems.failureKind, 'source_stale'),
        ),
      );
    const result = row && (await getRecoverableRewrite(db, row.parent, row.item));
    if (!result) throw new ApiError(404, 'Recoverable document result was not found.');
    const generated = resolveGeneratedDocumentAttribution(result.parsed);
    return {
      generated: {
        title: generated.title,
        body: generated.body,
        documentKind: generated.documentKind ?? undefined,
        issuer: generated.issuer ?? undefined,
        viewpoint: generated.viewpoint ?? undefined,
        claimMode: generated.claimMode,
        eventKey: generated.eventKey ?? undefined,
        timelineOrder: generated.timelineOrder ?? undefined,
        inWorldTime: generated.inWorldTime ?? undefined,
      },
      currentSource: result.currentSource,
    };
  },

  getProposal: async (
    batchId: string,
    itemId: string | undefined,
    userId: string,
    sessionId: string,
  ): Promise<DocumentBatchProposalInfo> => {
    const [row] = await getDatabase()
      .select({ item: documentBatchItems, parent: documentBatchJobs })
      .from(documentBatchJobs)
      .innerJoin(documentBatchItems, eq(documentBatchItems.batchId, documentBatchJobs.batchId))
      .where(
        and(
          eq(documentBatchJobs.batchId, batchId),
          eq(documentBatchJobs.userId, userId),
          eq(documentBatchJobs.sessionId, sessionId),
          ...(itemId ? [eq(documentBatchItems.itemId, itemId)] : []),
          eq(documentBatchItems.status, 'completed'),
        ),
      );
    if (!row || !(row.item.inputSnapshot as { proposalOnly?: boolean }).proposalOnly || !row.item.rawOutput)
      throw new ApiError(404, 'Document proposal was not found.');
    const snapshot = row.item.inputSnapshot as {
      originalDocument?: DocumentInfo;
      selection?: string;
      expectedRevision?: number;
      passages?: Passage[];
    };
    const targetId = row.item.originalDocumentId;
    const expectedRevision = snapshot.expectedRevision;
    const proposal = snapshot.passages?.length
      ? parsePassageOutput(row.item.rawOutput, snapshot.passages)
      : parseGeneratedDocumentOutput(row.item.rawOutput);
    const recordedMetadataFields = recordedMetadataFieldsFromAiOutput(proposal as unknown as Record<string, unknown>);
    const generated = resolveGeneratedDocumentAttribution({
      ...proposal,
      body: 'body' in proposal ? proposal.body : '',
    });
    const { includesInventedDetails: _includesInventedDetails, ...fields } = generated;
    const currentTarget = targetId
      ? await getDatabase().query.documents.findFirst({
          where: and(
            eq(documents.documentId, targetId),
            eq(documents.userId, userId),
            eq(documents.sessionId, sessionId),
          ),
        })
      : undefined;
    return {
      batchId: row.parent.batchId,
      proposalItemId: row.item.itemId,
      proposal: {
        ...fields,
        documentKind: fields.documentKind ?? undefined,
        issuer: fields.issuer ?? undefined,
        eventKey: fields.eventKey ?? undefined,
        timelineOrder: fields.timelineOrder ?? undefined,
        inWorldTime: fields.inWorldTime ?? undefined,
        ...('replacements' in proposal ? { replacements: proposal.replacements } : {}),
        recordedMetadataFields,
      },
      targetDocumentId: targetId ?? undefined,
      selection: snapshot.selection,
      ...(snapshot.passages?.length ? { passages: snapshot.passages } : {}),
      applyAllowed: Boolean(
        currentTarget &&
          currentTarget.status === 'draft' &&
          typeof expectedRevision === 'number' &&
          row.item.originalRevision === expectedRevision &&
          (currentTarget.data as DocumentInfo).revision === expectedRevision,
      ),
      originalBody: snapshot.originalDocument?.body,
      expectedRevision,
      currentRevision: currentTarget ? (currentTarget.data as DocumentInfo).revision : undefined,
    };
  },

  acknowledgeFailures: async (batchIds: string[], userId: string, sessionId: string): Promise<void> => {
    if (!batchIds.length) return;
    const db = getDatabase();
    const eligible = await db
      .select({ batchId: documentBatchJobs.batchId })
      .from(documentBatchJobs)
      .innerJoin(documentBatchItems, eq(documentBatchItems.batchId, documentBatchJobs.batchId))
      .where(
        and(
          eq(documentBatchJobs.userId, userId),
          eq(documentBatchJobs.sessionId, sessionId),
          inArray(documentBatchJobs.batchId, batchIds),
          or(
            inArray(documentBatchJobs.status, ['failed', 'partial']),
            and(eq(documentBatchJobs.status, 'submission_unknown'), sql`${documentBatchJobs.terminalAt} is not null`),
          )!,
          or(
            eq(documentBatchItems.status, 'failed'),
            and(
              eq(documentBatchJobs.status, 'submission_unknown'),
              sql`${documentBatchJobs.terminalAt} is not null`,
              inArray(documentBatchItems.status, [
                'queued',
                'submitting',
                'submitted',
                'processing',
                'apply_pending',
                'submission_unknown',
              ]),
            ),
          )!,
        ),
      )
      .groupBy(documentBatchJobs.batchId);
    const eligibleIds = eligible.map(({ batchId }) => batchId);
    if (!eligibleIds.length) return;
    await db
      .update(documentBatchJobs)
      .set({ notificationAcknowledgedAt: new Date().toISOString() })
      .where(
        and(
          eq(documentBatchJobs.userId, userId),
          eq(documentBatchJobs.sessionId, sessionId),
          inArray(documentBatchJobs.batchId, eligibleIds),
          or(
            inArray(documentBatchJobs.status, ['failed', 'partial']),
            and(eq(documentBatchJobs.status, 'submission_unknown'), sql`${documentBatchJobs.terminalAt} is not null`),
          )!,
          isNull(documentBatchJobs.notificationAcknowledgedAt),
        ),
      );
  },

  retry: async (batchId: string, userId: string): Promise<DocumentBatchStatusInfo> => {
    const previous = await getDatabase().query.documentBatchJobs.findFirst({
      where: and(eq(documentBatchJobs.batchId, batchId), eq(documentBatchJobs.userId, userId)),
    });
    if (!previous) throw new ApiError(404, 'Document batch was not found.');
    const retryRequestId = `retry:${batchId}`;
    const child = await getDatabase().query.documentBatchJobs.findFirst({
      where: and(eq(documentBatchJobs.userId, userId), eq(documentBatchJobs.clientRequestId, retryRequestId)),
    });
    if (child) return documentBatchService.get(child.batchId, userId);
    const items = await getDatabase().query.documentBatchItems.findMany({
      where: eq(documentBatchItems.batchId, batchId),
    });
    items.sort((left, right) => {
      const leftPart = (left.inputSnapshot as Record<string, any>).documentPart;
      const rightPart = (right.inputSnapshot as Record<string, any>).documentPart;
      return (leftPart?.partIndex ?? 0) - (rightPart?.partIndex ?? 0);
    });
    const item = items[0];
    const parts = items.every((row) => Boolean((row.inputSnapshot as Record<string, any>).documentPart))
      ? items.map((row) => {
          const snapshot = row.inputSnapshot as Record<string, any>;
          const part = snapshot.documentPart;
          return {
            partIndex: part.partIndex,
            partCount: part.partCount,
            documentId: part.documentId,
            targetCharacterBudget: part.targetCharacterBudget,
            outputTokenBudget: part.outputTokenBudget,
            promptMessages: row.promptSnapshot as EnqueueDocumentBatchInput['promptMessages'],
            documentMetadata: snapshot.documentMetadata as Record<string, unknown> | undefined,
            schema: row.schemaSnapshot as Record<string, unknown>,
          };
        })
      : undefined;
    const current = publicInfo(
      previous,
      items.length,
      items.filter((row) => row.status === 'completed').length,
      items.filter((row) => row.status === 'failed').length,
      items,
    );
    if (!current.retryEligible || !item) throw new ApiError(409, 'This document batch cannot be retried safely.');
    if (previous.operation === 'rewrite') {
      if (!item.originalDocumentId || item.originalRevision === null)
        throw new ApiError(409, 'The original draft is no longer available for retry.');
      const source = await getDatabase().query.documents.findFirst({
        where: and(eq(documents.documentId, item.originalDocumentId), eq(documents.userId, userId)),
      });
      if (!source || source.status !== 'draft')
        throw new ApiError(409, 'The original draft is no longer available for retry.');
      const authoritative = toAuthoritativeDocumentInfo(source);
      const inputSnapshot = item.inputSnapshot as { originalDocument?: DocumentInfo };
      const original = inputSnapshot.originalDocument;
      const sameContent = original
        ? sameDocumentEditableContent(authoritative, original)
        : authoritative.revision === item.originalRevision;
      if (!sameContent || authoritative.sessionId !== previous.sessionId)
        throw new ApiError(409, 'The original draft changed after the failed batch; reload it before retrying.');
    }
    const inputSnapshot = { ...(item.inputSnapshot as Record<string, unknown>) };
    delete inputSnapshot.documentPart;
    delete inputSnapshot.documentMetadata;
    if (parts) {
      delete inputSnapshot.groundingMode;
      delete inputSnapshot.includesInventedDetails;
    }
    const sourceSession = await getDatabase().query.sessions.findFirst({
      where: and(eq(sessions.sessionId, previous.sessionId), eq(sessions.userId, userId)),
    });
    const session = sourceSession?.data as SessionInfo | undefined;
    const sessionChanged =
      typeof inputSnapshot.sessionInputFingerprint === 'string'
        ? !session || documentSessionInputFingerprint(session) !== inputSnapshot.sessionInputFingerprint
        : !session ||
          typeof inputSnapshot.sessionUpdatedAt !== 'string' ||
          session.updatedAt !== inputSnapshot.sessionUpdatedAt;
    if (!sourceSession || sourceSession.status !== 'active' || sessionChanged)
      throw new ApiError(409, 'The source session changed after this document generation request.');
    const retrySource = item.originalDocumentId
      ? await getDatabase().query.documents.findFirst({
          where: and(
            eq(documents.documentId, item.originalDocumentId),
            eq(documents.userId, userId),
            eq(documents.sessionId, previous.sessionId),
            eq(documents.status, 'draft'),
          ),
        })
      : undefined;
    // Retry reuses the original prompt, so it must only do so against the
    // exact source state that prompt was built from. Legacy snapshots without
    // a fence cannot prove that relationship and are therefore not retryable.
    const originalFence = inputSnapshot.sourceFence;
    if (originalFence == undefined)
      throw new ApiError(409, 'This legacy document batch has no source fence and cannot be retried safely.');
    delete inputSnapshot.sourceFence;
    const characterId = inputSnapshot.characterId;
    const retrievalEnabled = inputSnapshot.retrievalEnabled;
    delete inputSnapshot.characterId;
    delete inputSnapshot.retrievalEnabled;
    delete inputSnapshot.temperature;
    try {
      return await documentBatchService.create(
        {
          operation: previous.operation as 'generate' | 'rewrite',
          userId,
          session: sourceSession.data as SessionInfo,
          clientRequestId: retryRequestId,
          aiModelInfo: previous.modelSnapshot as AiModelInfo,
          promptMessages: item.promptSnapshot as EnqueueDocumentBatchInput['promptMessages'],
          inputSnapshot,
          ...(parts ? { parts } : {}),
          sourceRefs: item.sourceRefsSnapshot as DocumentSourceRefs,
          retrievalEnabled: Boolean(retrievalEnabled),
          originalDocument: retrySource ? toAuthoritativeDocumentInfo(retrySource) : undefined,
        },
        originalFence,
      );
    } catch (error) {
      const concurrent = await getDatabase().query.documentBatchJobs.findFirst({
        where: and(eq(documentBatchJobs.userId, userId), eq(documentBatchJobs.clientRequestId, retryRequestId)),
      });
      if (concurrent) return documentBatchService.get(concurrent.batchId, userId);
      throw error;
    }
  },
};
