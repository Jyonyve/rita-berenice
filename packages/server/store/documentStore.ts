import { createHash } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  ApiError,
  DOCUMENT_RECORDED_METADATA_FIELDS,
  documentInfoSchema,
  type DocumentDraftRewrite,
  type DocumentDraftUpdate,
  type DocumentInfo,
  type DocumentRecordedMetadataField,
} from '@rita-berenice/shared/domain';
import { DOCUMENT_STATUSES } from '@rita-berenice/shared/domain';
import { buildDocumentId } from '@rita-berenice/shared/util';
import { getDatabase } from '../db/postgresClient.js';
import { documentGenerationRequests, documents } from '../db/schema.js';
import {
  deleteMemoryEmbeddings,
  type QueryEmbeddingCache,
  searchMemoryEmbeddings,
} from '../service/embeddingService.js';
import type { RagTraceContext } from '../util/ragTraceUtils.js';
import { embeddingJobService } from '../service/embeddingJobService.js';

export type CreateDocumentDraftInput = Pick<
  DocumentInfo,
  | 'userId'
  | 'sessionId'
  | 'characterId'
  | 'origin'
  | 'title'
  | 'body'
  | 'documentKind'
  | 'issuer'
  | 'viewpoint'
  | 'claimMode'
  | 'eventKey'
  | 'timelineOrder'
  | 'inWorldTime'
  | 'groundingMode'
  | 'requestText'
  | 'sourceRefs'
  | 'modelName'
  | 'promptVersion'
  | 'retrievalEnabled'
> & { recordedMetadataFields?: DocumentRecordedMetadataField[] };

const normalizeDocumentInfo = (document: DocumentInfo): DocumentInfo => documentInfoSchema.parse(document);

const isNonEmptyMetadataValue = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim());

export const inferLegacyRecordedMetadataFields = (data: unknown): DocumentRecordedMetadataField[] => {
  if (!data || typeof data !== 'object') return [];
  const value = data as Record<string, unknown>;
  const fields: DocumentRecordedMetadataField[] = [];
  for (const key of ['documentKind', 'eventKey', 'inWorldTime'] as const)
    if (isNonEmptyMetadataValue(value[key])) fields.push(key);
  const manualLegacyPlaceholder = value.origin === 'manual';
  for (const key of ['issuer', 'viewpoint'] as const) {
    if (!isNonEmptyMetadataValue(value[key])) continue;
    const isSystemFallback = ['system', '시스템'].includes(value[key].trim().toLowerCase());
    if (!manualLegacyPlaceholder || !isSystemFallback) fields.push(key);
  }
  if (value.claimMode !== undefined && (!manualLegacyPlaceholder || value.claimMode !== 'unknown'))
    fields.push('claimMode');
  if (typeof value.timelineOrder === 'number' && Number.isInteger(value.timelineOrder) && value.timelineOrder >= 0)
    fields.push('timelineOrder');
  return fields;
};

export const recordedMetadataFieldsFromAiOutput = (value: Record<string, unknown>): DocumentRecordedMetadataField[] => {
  const fields: DocumentRecordedMetadataField[] = [];
  for (const key of ['documentKind', 'issuer', 'viewpoint', 'eventKey', 'inWorldTime'] as const)
    if (isNonEmptyMetadataValue(value[key])) fields.push(key);
  if (typeof value.claimMode === 'string') fields.push('claimMode');
  if (typeof value.timelineOrder === 'number' && Number.isInteger(value.timelineOrder) && value.timelineOrder >= 0)
    fields.push('timelineOrder');
  return fields;
};

export const hasMeaningfulManualMetadataInput = (input: unknown): boolean => {
  if (!input || typeof input !== 'object') return false;
  const value = input as Record<string, unknown>;
  for (const field of DOCUMENT_RECORDED_METADATA_FIELDS) {
    const candidate = value[field];
    if (candidate === undefined || candidate === null) continue;
    if (field === 'claimMode') {
      if (candidate !== 'unknown') return true;
    } else if (field === 'issuer' || field === 'viewpoint') {
      if (isNonEmptyMetadataValue(candidate) && !['system', '시스템'].includes(candidate.trim().toLowerCase()))
        return true;
    } else if (field === 'timelineOrder') return true;
    else if (isNonEmptyMetadataValue(candidate)) return true;
  }
  return false;
};

export const generatedDocumentIdForRequest = (userId: string, sessionId: string, clientRequestId: string): string =>
  `manual_${createHash('sha256')
    .update(JSON.stringify([userId, sessionId, clientRequestId.toLowerCase()]))
    .digest('hex')}_document`;

const documentJsonbPreservingGenerationFingerprint = (document: DocumentInfo) =>
  sql`case when ${documents.data} ? '_generationRequestFingerprint' then jsonb_set(${JSON.stringify(document)}::jsonb, '{_generationRequestFingerprint}', ${documents.data}->'_generationRequestFingerprint', true) else ${JSON.stringify(document)}::jsonb end`;

/**
 * The fields that exist BOTH as a real column and as a key inside the `data` JSONB, where the column is
 * authoritative.
 *
 * Retrieval eligibility, `lockCurrentEmbeddingSource`, `queryApproved`, and the embedding predicate all
 * read `retrieval_enabled` and `status` from the columns. A read path that returns the JSONB copy
 * instead can therefore report a value that contradicts the one retrieval actually uses. That is not
 * theoretical: a production draft row had `retrieval_enabled = false` in the column and
 * `data.retrievalEnabled = true`, so the documents API told a client the draft was retrievable when no
 * query could ever return it. Every read overlays these from the row.
 */
/**
 * Parses the JSONB payload and then overlays the authoritative column values, so the returned shape is
 * what the rest of the system actually acts on rather than a possibly-stale copy of it.
 */
export const toAuthoritativeDocumentInfo = (row: {
  data: DocumentInfo;
  // The `status` column is plain text with no enum type, so it is validated rather than asserted. An
  // unrecognised value must not silently become a retrievable document.
  status: string;
  retrievalEnabled: boolean;
}): DocumentInfo => {
  const source = row.data as unknown as Record<string, unknown>;
  const parsed = normalizeDocumentInfo(row.data);
  // The column is plain text, so an unrecognised value is a hard error rather than a document that
  // silently fails the eligibility check with no explanation.
  if (!(DOCUMENT_STATUSES as readonly string[]).includes(row.status)) {
    throw new ApiError(500, `Document status '${row.status}' is not a recognised document status.`);
  }
  return {
    ...parsed,
    recordedMetadataFields: Array.isArray(source.recordedMetadataFields)
      ? (source.recordedMetadataFields as DocumentRecordedMetadataField[])
      : inferLegacyRecordedMetadataFields(source),
    status: row.status as DocumentInfo['status'],
    retrievalEnabled: row.retrievalEnabled,
  };
};

const getOwnedDocument = async (documentId: string, userId: string): Promise<DocumentInfo> => {
  const row = await getDatabase().query.documents.findFirst({
    where: and(eq(documents.documentId, documentId), eq(documents.userId, userId)),
  });
  if (!row) throw new ApiError(404, `Document '${documentId}' was not found.`);
  return toAuthoritativeDocumentInfo(row);
};

export const documentToEmbeddingContent = (document: DocumentInfo): string =>
  [
    `In-world document: ${document.title}`,
    document.documentKind ? `Document type: ${document.documentKind}` : undefined,
    document.issuer ? `Issuer: ${document.issuer}` : undefined,
    document.viewpoint ? `Viewpoint: ${document.viewpoint}` : undefined,
    `Claim mode: ${document.claimMode ?? 'unknown'}`,
    document.eventKey ? `Event identity: ${document.eventKey}` : undefined,
    document.timelineOrder !== undefined ? `In-world timeline order: ${document.timelineOrder}` : undefined,
    document.inWorldTime ? `In-world time: ${document.inWorldTime}` : undefined,
    `Grounding: ${document.groundingMode}`,
    '',
    document.body,
  ]
    .filter((line): line is string => line !== undefined)
    .join('\n');

export const buildDocumentDraft = (
  input: CreateDocumentDraftInput,
  documentId = buildDocumentId(input.sessionId),
  now = new Date().toISOString(),
): DocumentInfo => ({
  ...input,
  recordedMetadataFields: input.recordedMetadataFields ?? [],
  documentId,
  status: 'draft',
  retrievalEnabled: input.retrievalEnabled,
  revision: 1,
  createdAt: now,
  updatedAt: now,
});

export const applyDocumentDraftUpdate = (
  document: DocumentInfo,
  input: DocumentDraftUpdate,
  updatedAt: string,
): DocumentInfo => {
  if (document.status !== 'draft') {
    throw new ApiError(409, 'Only draft documents can be edited.');
  }
  if (document.revision !== input.expectedRevision) {
    throw new ApiError(409, 'This document changed after it was opened. Reload it before editing.');
  }

  return {
    ...document,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(input.documentKind !== undefined ? { documentKind: input.documentKind || undefined } : {}),
    ...(input.issuer !== undefined ? { issuer: input.issuer || undefined } : {}),
    ...(input.viewpoint !== undefined ? { viewpoint: input.viewpoint || undefined } : {}),
    ...(input.claimMode !== undefined ? { claimMode: input.claimMode } : {}),
    ...(input.eventKey !== undefined ? { eventKey: input.eventKey || undefined } : {}),
    ...(input.clearTimelineOrder
      ? { timelineOrder: undefined }
      : input.timelineOrder !== undefined
        ? { timelineOrder: input.timelineOrder }
        : {}),
    ...(input.inWorldTime !== undefined ? { inWorldTime: input.inWorldTime || undefined } : {}),
    ...(input.retrievalEnabled !== undefined ? { retrievalEnabled: input.retrievalEnabled } : {}),
    revision: document.revision + 1,
    updatedAt,
  };
};

export type ApplyDocumentDraftRewriteInput = Pick<
  DocumentInfo,
  | 'title'
  | 'body'
  | 'documentKind'
  | 'issuer'
  | 'viewpoint'
  | 'claimMode'
  | 'eventKey'
  | 'timelineOrder'
  | 'inWorldTime'
  | 'groundingMode'
  | 'requestText'
  | 'sourceRefs'
  | 'modelName'
  | 'promptVersion'
> & { recordedMetadataFields?: DocumentRecordedMetadataField[] };

export const applyDocumentDraftRewrite = (
  document: DocumentInfo,
  input: DocumentDraftRewrite,
  rewrite: ApplyDocumentDraftRewriteInput & { recordedMetadataFields?: DocumentRecordedMetadataField[] },
  updatedAt: string,
): DocumentInfo => {
  if (document.status !== 'draft') {
    throw new ApiError(409, 'Only draft documents can be edited.');
  }
  if (document.revision !== input.expectedRevision) {
    throw new ApiError(409, 'This document changed after it was opened. Reload it before editing.');
  }

  return {
    ...document,
    ...rewrite,
    recordedMetadataFields: [
      ...new Set([...(document.recordedMetadataFields ?? []), ...(rewrite.recordedMetadataFields ?? [])]),
    ],
    origin: 'generated',
    status: 'draft',
    revision: document.revision + 1,
    updatedAt,
  };
};

export const applyDocumentApproval = (document: DocumentInfo, updatedAt: string): DocumentInfo => {
  if (document.status !== 'draft') throw new ApiError(409, 'Only draft documents can be approved.');
  if (!document.body.trim()) throw new ApiError(400, 'A document must have content before approval.');
  return {
    ...document,
    status: 'approved',
    revision: document.revision + 1,
    updatedAt,
  };
};

export const applyDocumentRetrievalPreference = (
  document: DocumentInfo,
  enabled: boolean,
  updatedAt: string,
): DocumentInfo => {
  if (document.status !== 'approved') {
    throw new ApiError(409, 'Only approved documents can change retrieval eligibility.');
  }
  if (document.retrievalEnabled === enabled) return document;
  return {
    ...document,
    retrievalEnabled: enabled,
    revision: document.revision + 1,
    updatedAt,
  };
};

export const applyDocumentArchive = (document: DocumentInfo, updatedAt: string): DocumentInfo =>
  document.status === 'archived'
    ? document
    : {
        ...document,
        status: 'archived',
        retrievalEnabled: false,
        revision: document.revision + 1,
        updatedAt,
      };

export interface DocumentRetrievalScope {
  userId: string;
  sessionId: string;
  characterId: string;
}

export interface DocumentRetrievalRow extends DocumentRetrievalScope {
  documentId: string;
  origin: string;
  status: string;
  retrievalEnabled: boolean;
  data: DocumentInfo;
}

export const hydrateEligibleDocuments = (
  rows: DocumentRetrievalRow[],
  results: { sourceId: string }[],
  scope: DocumentRetrievalScope,
): DocumentInfo[] => {
  const eligibleById = new Map<string, DocumentInfo>();
  for (const row of rows) {
    if (
      row.userId !== scope.userId ||
      row.sessionId !== scope.sessionId ||
      row.characterId !== scope.characterId ||
      row.status !== 'approved' ||
      !row.retrievalEnabled
    ) {
      continue;
    }
    eligibleById.set(
      row.documentId,
      toAuthoritativeDocumentInfo({
        data: {
          ...row.data,
          documentId: row.documentId,
          userId: row.userId,
          sessionId: row.sessionId,
          characterId: row.characterId,
          origin: row.origin as DocumentInfo['origin'],
        },
        status: row.status,
        retrievalEnabled: row.retrievalEnabled,
      }),
    );
  }
  return results
    .map((result) => eligibleById.get(result.sourceId))
    .filter((document): document is DocumentInfo => Boolean(document));
};

export const documentStore = {
  completeGeneratedDraftRequest: async (
    input: CreateDocumentDraftInput & { clientRequestId: string; generationRequestFingerprint: string },
    requestKey: string,
  ): Promise<DocumentInfo> => {
    const now = new Date().toISOString();
    const { clientRequestId, generationRequestFingerprint, ...storedDraftInput } = input;
    const draftInput = {
      ...storedDraftInput,
      recordedMetadataFields: input.origin === 'manual' ? [] : storedDraftInput.recordedMetadataFields,
    };
    const documentId = generatedDocumentIdForRequest(input.userId, input.sessionId, clientRequestId);
    const document = buildDocumentDraft(draftInput, documentId, now);
    return getDatabase().transaction(async (tx) => {
      const [inserted] = await tx
        .insert(documents)
        .values({
          documentId,
          userId: input.userId,
          sessionId: input.sessionId,
          characterId: input.characterId,
          origin: 'generated',
          status: 'draft',
          retrievalEnabled: false,
          data: { ...document, _generationRequestFingerprint: generationRequestFingerprint } as never,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: documents.documentId })
        .returning({ documentId: documents.documentId });
      const existing = inserted
        ? undefined
        : await tx.query.documents.findFirst({
            where: and(
              eq(documents.documentId, documentId),
              eq(documents.userId, input.userId),
              eq(documents.sessionId, input.sessionId),
            ),
          });
      if (existing) {
        const stored = existing.data as DocumentInfo & { _generationRequestFingerprint?: string };
        if (
          existing.origin !== 'generated' ||
          stored._generationRequestFingerprint !== input.generationRequestFingerprint
        )
          throw new ApiError(409, 'This request ID is already associated with a different document.');
      }
      const completed = await tx
        .update(documentGenerationRequests)
        .set({ status: 'completed', documentId, updatedAt: now })
        .where(
          and(
            eq(documentGenerationRequests.requestKey, requestKey),
            eq(documentGenerationRequests.status, 'response_saved'),
          ),
        )
        .returning({ requestKey: documentGenerationRequests.requestKey });
      if (!completed.length) throw new ApiError(409, 'The generation result is no longer awaiting completion.');
      if (inserted) return document;
      if (!existing) throw new ApiError(409, 'The generated document could not be recovered.');
      return toAuthoritativeDocumentInfo(existing);
    });
  },

  findGeneratedDraftByRequest: async (
    userId: string,
    sessionId: string,
    clientRequestId: string,
    requestFingerprint: string,
  ): Promise<DocumentInfo | undefined> => {
    const documentId = generatedDocumentIdForRequest(userId, sessionId, clientRequestId);
    const row = await getDatabase().query.documents.findFirst({
      where: and(
        eq(documents.documentId, documentId),
        eq(documents.userId, userId),
        eq(documents.sessionId, sessionId),
      ),
    });
    if (!row) return undefined;
    const stored = row.data as DocumentInfo & { _generationRequestFingerprint?: string };
    if (
      stored.origin !== 'generated' ||
      !stored._generationRequestFingerprint ||
      stored._generationRequestFingerprint !== requestFingerprint
    ) {
      throw new ApiError(409, 'This request ID is already associated with a different or unverifiable document.');
    }
    return toAuthoritativeDocumentInfo(row);
  },

  createDraft: async (
    input: CreateDocumentDraftInput & { clientRequestId?: string; generationRequestFingerprint?: string },
  ): Promise<DocumentInfo> => {
    const now = new Date().toISOString();
    const { clientRequestId, generationRequestFingerprint, ...draftInput } = input;
    const documentId = clientRequestId
      ? generatedDocumentIdForRequest(input.userId, input.sessionId, clientRequestId)
      : buildDocumentId(input.sessionId);
    const document = buildDocumentDraft(draftInput, documentId, now);
    const db = getDatabase();
    const insert = db.insert(documents).values({
      documentId: document.documentId,
      userId: document.userId,
      sessionId: document.sessionId,
      characterId: document.characterId,
      origin: document.origin,
      status: document.status,
      retrievalEnabled: false,
      data: (generationRequestFingerprint
        ? { ...document, _generationRequestFingerprint: generationRequestFingerprint }
        : document) as never,
      createdAt: now,
      updatedAt: now,
    });
    if (!clientRequestId) {
      await insert;
      return document;
    }

    const [inserted] = await insert.onConflictDoNothing({ target: documents.documentId }).returning();
    if (inserted) return document;
    const existing = await db.query.documents.findFirst({
      where: and(
        eq(documents.documentId, documentId),
        eq(documents.userId, input.userId),
        eq(documents.sessionId, input.sessionId),
        eq(documents.status, 'draft'),
      ),
    });
    if (!existing) throw new ApiError(409, 'The document for this creation request is unavailable.');
    const stored = existing.data as DocumentInfo & { _generationRequestFingerprint?: string };
    if (input.origin !== 'generated' && existing.origin === 'generated') {
      throw new ApiError(409, 'This request ID is already associated with a generated document.');
    }
    if (
      generationRequestFingerprint &&
      (existing.origin !== 'generated' || stored._generationRequestFingerprint !== generationRequestFingerprint)
    ) {
      throw new ApiError(409, 'This request ID is already associated with a different or unverifiable document.');
    }
    return toAuthoritativeDocumentInfo(existing);
  },

  getDocument: getOwnedDocument,

  getDocumentsBySession: async (sessionId: string, userId: string): Promise<DocumentInfo[]> => {
    const rows = await getDatabase()
      .select({
        data: documents.data,
        status: documents.status,
        retrievalEnabled: documents.retrievalEnabled,
      })
      .from(documents)
      .where(and(eq(documents.sessionId, sessionId), eq(documents.userId, userId)))
      .orderBy(desc(documents.updatedAt));
    return rows.map(toAuthoritativeDocumentInfo);
  },

  queryApproved: async (
    sessionId: string,
    userId: string,
    characterId: string,
    queryTexts: string[],
    limit = 5,
    queryEmbeddingCache?: QueryEmbeddingCache,
    ragTraceContext?: RagTraceContext,
  ): Promise<DocumentInfo[]> => {
    const rows = await getDatabase()
      .select({
        documentId: documents.documentId,
        userId: documents.userId,
        sessionId: documents.sessionId,
        characterId: documents.characterId,
        origin: documents.origin,
        status: documents.status,
        retrievalEnabled: documents.retrievalEnabled,
        data: documents.data,
      })
      .from(documents)
      .where(
        and(
          eq(documents.sessionId, sessionId),
          eq(documents.userId, userId),
          eq(documents.characterId, characterId),
          eq(documents.status, 'approved'),
          eq(documents.retrievalEnabled, true),
        ),
      );
    if (!rows.length) return [];
    const scope = { sessionId, userId, characterId };
    const candidates = hydrateEligibleDocuments(
      rows,
      rows.map((row) => ({ sourceId: row.documentId })),
      scope,
    );
    const results = await searchMemoryEmbeddings(
      queryTexts,
      {
        sourceType: 'document',
        userId,
        sessionId,
        characterId,
        sourceIds: candidates.map((item) => item.documentId),
      },
      limit,
      queryEmbeddingCache,
      ragTraceContext,
    );
    return hydrateEligibleDocuments(rows, results, scope);
  },

  updateDraft: async (
    documentId: string,
    userId: string,
    input: DocumentDraftUpdate,
    trustedRecordedMetadataFields: DocumentRecordedMetadataField[] = [],
  ): Promise<DocumentInfo> => {
    const current = await getOwnedDocument(documentId, userId);
    const alreadyRecorded = new Set(current.recordedMetadataFields ?? []);
    const requestedMetadataFields = DOCUMENT_RECORDED_METADATA_FIELDS.filter((field) =>
      field === 'timelineOrder'
        ? input.timelineOrder !== undefined || input.clearTimelineOrder === true
        : input[field] !== undefined,
    );
    const trusted = new Set(trustedRecordedMetadataFields);
    if (requestedMetadataFields.some((field) => !alreadyRecorded.has(field) && !trusted.has(field)))
      throw new ApiError(
        409,
        'This metadata field has no trusted recorded value yet. Apply a saved AI proposal first.',
      );
    const next = applyDocumentDraftUpdate(current, input, new Date().toISOString());
    next.recordedMetadataFields = [
      ...new Set([...(current.recordedMetadataFields ?? []), ...trustedRecordedMetadataFields]),
    ];
    const rows = await getDatabase()
      .update(documents)
      .set({ data: documentJsonbPreservingGenerationFingerprint(next), updatedAt: next.updatedAt })
      .where(
        and(
          eq(documents.documentId, documentId),
          eq(documents.userId, userId),
          eq(documents.status, 'draft'),
          sql`(${documents.data}->>'revision')::integer = ${input.expectedRevision}`,
        ),
      )
      .returning({ data: documents.data });
    if (!rows[0]) throw new ApiError(409, 'The document is no longer editable.');
    return normalizeDocumentInfo(rows[0].data);
  },

  rewriteDraft: async (
    documentId: string,
    userId: string,
    input: DocumentDraftRewrite,
    rewrite: ApplyDocumentDraftRewriteInput,
  ): Promise<DocumentInfo> => {
    const current = await getOwnedDocument(documentId, userId);
    const next = applyDocumentDraftRewrite(current, input, rewrite, new Date().toISOString());
    const rows = await getDatabase()
      .update(documents)
      .set({ data: documentJsonbPreservingGenerationFingerprint(next), updatedAt: next.updatedAt })
      .where(
        and(
          eq(documents.documentId, documentId),
          eq(documents.userId, userId),
          eq(documents.status, 'draft'),
          sql`(${documents.data}->>'revision')::integer = ${input.expectedRevision}`,
        ),
      )
      .returning({ data: documents.data });
    if (!rows[0]) throw new ApiError(409, 'The document is no longer editable.');
    return normalizeDocumentInfo(rows[0].data);
  },

  approve: async (documentId: string, userId: string, expectedRevision: number): Promise<DocumentInfo> => {
    const current = await getOwnedDocument(documentId, userId);
    if (current.revision !== expectedRevision) {
      throw new ApiError(409, 'The document changed before approval. Reload it before approving.');
    }
    const now = new Date().toISOString();
    const approved = applyDocumentApproval(current, now);
    return getDatabase().transaction(async (tx) => {
      const rows = await tx
        .update(documents)
        .set({
          status: 'approved',
          retrievalEnabled: approved.retrievalEnabled,
          data: documentJsonbPreservingGenerationFingerprint(approved),
          updatedAt: now,
        })
        .where(
          and(
            eq(documents.documentId, documentId),
            eq(documents.userId, userId),
            eq(documents.status, 'draft'),
            sql`(${documents.data}->>'revision')::integer = ${expectedRevision}`,
          ),
        )
        .returning({ data: documents.data });
      if (!rows[0]) throw new ApiError(409, 'The document is no longer awaiting approval.');
      if (approved.retrievalEnabled)
        await embeddingJobService.enqueue(
          {
            sourceType: 'document',
            sourceId: documentId,
            expectedSourceUpdatedAt: now,
            contentType: 'in-world-document',
            userId,
            characterId: approved.characterId,
            sessionId: approved.sessionId,
            content: documentToEmbeddingContent(approved),
            metadata: {
              title: approved.title,
              origin: approved.origin,
              groundingMode: approved.groundingMode,
              issuer: approved.issuer ?? null,
              viewpoint: approved.viewpoint ?? null,
              claimMode: approved.claimMode ?? 'unknown',
              eventKey: approved.eventKey ?? null,
              ...(approved.timelineOrder !== undefined ? { timelineOrder: approved.timelineOrder } : {}),
              inWorldTime: approved.inWorldTime ?? null,
            },
          },
          tx,
        );
      return normalizeDocumentInfo(rows[0].data);
    });
  },

  setRetrievalPreference: async (documentId: string, userId: string, enabled: boolean): Promise<DocumentInfo> => {
    let invalidated = false;
    const result = await getDatabase().transaction(async (tx) => {
      const [row] = await tx
        .select({ data: documents.data, status: documents.status, retrievalEnabled: documents.retrievalEnabled })
        .from(documents)
        .where(and(eq(documents.documentId, documentId), eq(documents.userId, userId)))
        .for('update');
      if (!row) throw new ApiError(404, `Document '${documentId}' was not found.`);
      const current = toAuthoritativeDocumentInfo(row);
      const now = new Date().toISOString();
      const updated = applyDocumentRetrievalPreference(current, enabled, now);
      if (updated === current) return current;
      const rows = await tx
        .update(documents)
        .set({ retrievalEnabled: enabled, data: documentJsonbPreservingGenerationFingerprint(updated), updatedAt: now })
        .where(
          and(
            eq(documents.documentId, documentId),
            eq(documents.userId, userId),
            eq(documents.status, 'approved'),
            sql`(${documents.data}->>'revision')::integer = ${current.revision}`,
          ),
        )
        .returning({ data: documents.data });
      if (!rows[0]) throw new ApiError(409, 'The document retrieval setting changed concurrently.');
      if (enabled) {
        await embeddingJobService.enqueue(
          {
            sourceType: 'document',
            sourceId: documentId,
            expectedSourceUpdatedAt: now,
            contentType: 'in-world-document',
            userId,
            characterId: updated.characterId,
            sessionId: updated.sessionId,
            content: documentToEmbeddingContent(updated),
            metadata: {
              title: updated.title,
              origin: updated.origin,
              groundingMode: updated.groundingMode,
              issuer: updated.issuer ?? null,
              viewpoint: updated.viewpoint ?? null,
              claimMode: updated.claimMode ?? 'unknown',
              eventKey: updated.eventKey ?? null,
              ...(updated.timelineOrder !== undefined ? { timelineOrder: updated.timelineOrder } : {}),
              inWorldTime: updated.inWorldTime ?? null,
            },
          },
          tx,
        );
      } else {
        await deleteMemoryEmbeddings('document', documentId, tx);
        invalidated = true;
      }
      return normalizeDocumentInfo(rows[0].data);
    });
    if (invalidated) embeddingJobService.invalidate({ sourceType: 'document', sourceId: documentId });
    return result;
  },

  archive: async (documentId: string, userId: string): Promise<DocumentInfo> => {
    const current = await getOwnedDocument(documentId, userId);
    const now = new Date().toISOString();
    const archived = applyDocumentArchive(current, now);
    if (archived === current) return current;
    const rows = await getDatabase()
      .update(documents)
      .set({
        status: 'archived',
        retrievalEnabled: false,
        data: documentJsonbPreservingGenerationFingerprint(archived),
        updatedAt: now,
      })
      .where(
        and(
          eq(documents.documentId, documentId),
          eq(documents.userId, userId),
          eq(documents.status, current.status),
          sql`(${documents.data}->>'revision')::integer = ${current.revision}`,
        ),
      )
      .returning({ documentId: documents.documentId });
    if (!rows.length) throw new ApiError(409, 'The document changed concurrently. Reload it before archiving.');
    embeddingJobService.invalidate({ sourceType: 'document', sourceId: documentId });
    await deleteMemoryEmbeddings('document', documentId);
    return archived;
  },

  deleteDraft: async (documentId: string, userId: string): Promise<void> => {
    const rows = await getDatabase()
      .delete(documents)
      .where(and(eq(documents.documentId, documentId), eq(documents.userId, userId), eq(documents.status, 'draft')))
      .returning({ documentId: documents.documentId });
    if (!rows[0]) throw new ApiError(409, 'Only draft documents can be deleted.');
    embeddingJobService.invalidate({ sourceType: 'document', sourceId: documentId });
    await deleteMemoryEmbeddings('document', documentId);
  },
};
