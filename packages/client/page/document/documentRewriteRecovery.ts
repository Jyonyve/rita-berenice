import { withGenerationLock, type GenerationLockManager } from './generationLock.js';
import type { DocumentDraftRewrite } from '@rita-berenice/shared/domain';

export type RewriteReservation = {
  owner: string;
  sessionId: string;
  documentId: string;
  input: DocumentDraftRewrite;
  originalBody: string;
};
export type RewriteReply = import('@rita-berenice/shared/api').DocumentRewriteRequestResponse;
type StorageAccess = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export const rewriteStorageKey = (owner: string, sessionId: string, documentId: string) =>
  `rita.rewrite.${encodeURIComponent(owner)}.${encodeURIComponent(sessionId)}.${encodeURIComponent(documentId)}`;
export const loadRewrite = (
  storage: StorageAccess,
  owner: string,
  sessionId: string,
  documentId: string,
): RewriteReservation | undefined => {
  try {
    const value = JSON.parse(storage.getItem(rewriteStorageKey(owner, sessionId, documentId)) ?? 'null') as
      | RewriteReservation
      | undefined;
    if (
      value &&
      value.owner === owner &&
      value.sessionId === sessionId &&
      value.documentId === documentId &&
      value.input?.clientRequestId &&
      value.input.mode === 'instant' &&
      typeof value.originalBody === 'string'
    )
      return value;
  } catch {
    /* invalid reservation */
  }
  return undefined;
};
export const reserveRewrite = (storage: StorageAccess, value: RewriteReservation) => {
  storage.setItem(rewriteStorageKey(value.owner, value.sessionId, value.documentId), JSON.stringify(value));
};
export const isCurrentRewrite = (storage: StorageAccess, value: RewriteReservation) =>
  loadRewrite(storage, value.owner, value.sessionId, value.documentId)?.input.clientRequestId ===
  value.input.clientRequestId;
export const matchesRewrite = (value: RewriteReservation, reply: RewriteReply) =>
  reply.clientRequestId === value.input.clientRequestId &&
  reply.targetDocumentId === value.documentId &&
  reply.originalBody === value.originalBody &&
  reply.expectedRevision === value.input.expectedRevision &&
  (reply.selection ?? '') === (value.input.selection ?? '') &&
  (() => {
    const expected = value.input.passages;
    const actual = reply.passages;
    if (expected === undefined) return actual === undefined;
    return (
      actual !== undefined &&
      expected.length === actual.length &&
      expected.every(
        (passage, index) =>
          passage.id === actual[index]?.id &&
          passage.start === actual[index]?.start &&
          passage.end === actual[index]?.end &&
          passage.text === actual[index]?.text &&
          passage.instruction === actual[index]?.instruction,
      )
    );
  })();

export const recoverRewrite = async (
  storage: StorageAccess,
  value: RewriteReservation,
  get: (documentId: string, requestId: string) => Promise<RewriteReply>,
): Promise<RewriteReply | undefined> => {
  const result = await get(value.documentId, value.input.clientRequestId!);
  return isCurrentRewrite(storage, value) && matchesRewrite(value, result) ? result : undefined;
};

export const buildRewriteInput = (
  editInstruction: string,
  modelName: string,
  expectedRevision: number,
  clientRequestId: string,
  mode: 'instant' | 'batch',
  selection: string,
  rewritePurpose: 'evidence' | 'style' = 'evidence',
): DocumentDraftRewrite => ({
  editInstruction,
  modelName,
  expectedRevision,
  clientRequestId,
  mode,
  rewritePurpose,
  ...(selection ? { selection } : {}),
});

export const reserveRewriteLocked = (
  storage: StorageAccess,
  locks: GenerationLockManager | undefined,
  candidate: RewriteReservation,
  expectedId: string | undefined,
) =>
  withGenerationLock(
    locks,
    rewriteStorageKey(candidate.owner, candidate.sessionId, candidate.documentId),
    () => {
      const current = loadRewrite(storage, candidate.owner, candidate.sessionId, candidate.documentId);
      if (current?.input.clientRequestId !== expectedId) return false;
      reserveRewrite(storage, candidate);
      return true;
    },
    () => {},
  );

export const clearRewriteLocked = (
  storage: StorageAccess,
  locks: GenerationLockManager | undefined,
  value: RewriteReservation,
) =>
  withGenerationLock(
    locks,
    rewriteStorageKey(value.owner, value.sessionId, value.documentId),
    () => {
      if (!isCurrentRewrite(storage, value)) return false;
      storage.removeItem(rewriteStorageKey(value.owner, value.sessionId, value.documentId));
      return true;
    },
    () => {},
  );

// The pointer contains no document contents; the reservation remains the source of truth.
export const activeRewriteKey = (owner: string, sessionId: string) =>
  `rita.rewrite.active.${encodeURIComponent(owner)}.${encodeURIComponent(sessionId)}`;
export const saveActiveRewrite = (storage: StorageAccess, value: RewriteReservation) => {
  storage.setItem(
    activeRewriteKey(value.owner, value.sessionId),
    JSON.stringify({
      documentId: value.documentId,
      requestId: value.input.clientRequestId,
    }),
  );
};
export const loadActiveRewrite = (storage: StorageAccess, owner: string, sessionId: string) => {
  try {
    const pointer = JSON.parse(storage.getItem(activeRewriteKey(owner, sessionId)) ?? 'null') as
      | { documentId?: string; requestId?: string }
      | undefined;
    if (!pointer?.documentId || !pointer.requestId) return undefined;
    const reservation = loadRewrite(storage, owner, sessionId, pointer.documentId);
    return reservation?.input.clientRequestId === pointer.requestId ? reservation : undefined;
  } catch {
    return undefined;
  }
};
export const clearActiveRewrite = (storage: StorageAccess, value: RewriteReservation) => {
  const current = loadActiveRewrite(storage, value.owner, value.sessionId);
  if (current?.documentId !== value.documentId || current.input.clientRequestId !== value.input.clientRequestId)
    return false;
  storage.removeItem(activeRewriteKey(value.owner, value.sessionId));
  return true;
};
export const isTerminalRewrite = (status: string | undefined) =>
  status === 'proposal_ready' || status === 'provider_failed' || status === 'outcome_unknown';

export const mayRetryRewrite = (active: RewriteReservation | undefined, retry: RewriteReservation | undefined) =>
  !!retry &&
  (!active ||
    (active.owner === retry.owner &&
      active.sessionId === retry.sessionId &&
      active.documentId === retry.documentId &&
      active.input.clientRequestId === retry.input.clientRequestId));
