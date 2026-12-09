import type { DocumentBatchStatusInfo } from '@rita-berenice/shared/domain';

export type TerminalDocumentBatchNotice = Pick<DocumentBatchStatusInfo, 'batchId' | 'sessionId' | 'status'>;
type NoticeStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** Per-user status-transition dedupe for app-shell notices across routes and reloads. */
export const getUnseenDocumentBatchNotices = (
  userId: string,
  batches: DocumentBatchStatusInfo[],
  storage: NoticeStorage,
  now = Date.now(),
  suppress = false,
  memory?: Record<string, string>,
): TerminalDocumentBatchNotice[] => {
  if (!userId) return [];
  const key = `rita.document-batch-notices.${userId}`;
  let seen: Record<string, string> = {};
  try {
    seen = JSON.parse(storage.getItem(key) ?? '{}') as Record<string, string>;
  } catch {
    seen = {};
  }
  seen = { ...seen, ...memory };
  const notices: TerminalDocumentBatchNotice[] = [];
  const cutoff = now - 7 * 24 * 60 * 60 * 1000;
  for (const batch of batches) {
    if (batch.notificationAcknowledgedAt) continue;
    if (!['completed', 'partial', 'failed', 'submission_unknown'].includes(batch.status)) continue;
    if (Date.parse(batch.updatedAt) < cutoff || seen[batch.batchId] === batch.status) continue;
    delete seen[batch.batchId];
    seen[batch.batchId] = batch.status;
    notices.push({ batchId: batch.batchId, sessionId: batch.sessionId, status: batch.status });
  }
  const recent = Object.fromEntries(Object.entries(seen).slice(-500));
  if (memory) {
    for (const id of Object.keys(memory)) delete memory[id];
    Object.assign(memory, recent);
  }
  if (notices.length) {
    try {
      storage.setItem(key, JSON.stringify(recent));
    } catch {
      /* Notification remains best-effort when browser storage is unavailable. */
    }
  }
  return suppress ? [] : notices;
};

export const createDocumentBatchNoticeTracker = (storage: NoticeStorage) => {
  let connectionUser: string | undefined;
  let hasBaseline = false;
  let seen: Record<string, string> = {};
  return (
    userId: string | undefined,
    batches: DocumentBatchStatusInfo[] | undefined,
    fetchedAfterMount: boolean,
    now = Date.now(),
  ) => {
    if (connectionUser !== userId) {
      connectionUser = userId;
      hasBaseline = false;
      seen = {};
    }
    if (!userId || !batches || !fetchedAfterMount) return [];
    const notices = getUnseenDocumentBatchNotices(userId, batches, storage, now, !hasBaseline, seen);
    hasBaseline = true;
    return notices;
  };
};
