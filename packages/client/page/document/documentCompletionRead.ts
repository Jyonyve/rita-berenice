import type { DocumentBatchStatusInfo } from '@rita-berenice/shared/domain';

type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;
export const availableStorage = (read: () => Storage = () => window.localStorage): Storage | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};
const key = (userId: string) => `rita.document-confirmed.${userId}`;
export const readConfirmedDocuments = (storage: StorageAccess | undefined, userId: string): string[] => {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key(userId)) ?? '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
};
export const confirmDocument = (storage: StorageAccess | undefined, userId: string, documentId: string): string[] => {
  const confirmed = [...new Set([...readConfirmedDocuments(storage, userId), documentId])];
  try {
    storage?.setItem(key(userId), JSON.stringify(confirmed));
  } catch {
    /* best effort */
  }
  return confirmed;
};

export const selectVisibleDocumentBatches = (
  batches: DocumentBatchStatusInfo[],
  sessionId: string,
  confirmed: string[],
) =>
  batches
    .filter((batch) => batch.sessionId === sessionId)
    .filter((batch) => batch.status !== 'completed' || batch.operation === 'rewrite' || !!batch.resultDocumentId)
    .filter(
      (batch) =>
        !(
          batch.status === 'completed' &&
          batch.operation === 'generate' &&
          batch.resultDocumentId &&
          confirmed.includes(batch.resultDocumentId)
        ),
    )
    .filter((batch) => !(['failed', 'partial'].includes(batch.status) && batch.notificationAcknowledgedAt))
    .slice(0, 5);
