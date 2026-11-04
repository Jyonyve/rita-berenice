import type { DocumentBatchFailure } from '@rita-berenice/shared/domain';

type FailureHistoryParent = {
  batchId: string;
  sessionId: string;
  operation: string;
  status: string;
  model: string;
  createdAt: string;
  notificationAcknowledgedAt: string | null;
};

type FailureHistoryItem = {
  itemId: string;
  status: string;
  failureKind: string;
  inputSnapshot: unknown;
};

export const toDocumentBatchFailure = (
  parent: FailureHistoryParent,
  item: FailureHistoryItem,
): DocumentBatchFailure | undefined => {
  if (!['failed', 'partial'].includes(parent.status) || item.status !== 'failed') return undefined;
  const input =
    item.inputSnapshot && typeof item.inputSnapshot === 'object' ? (item.inputSnapshot as Record<string, unknown>) : {};
  const requestText = parent.operation === 'generate' ? input.requestText : input.editInstruction;
  return {
    batchId: parent.batchId,
    itemId: item.itemId,
    sessionId: parent.sessionId,
    operation: parent.operation as DocumentBatchFailure['operation'],
    requestText: typeof requestText === 'string' ? requestText : '',
    model: parent.model,
    requestedAt: parent.createdAt,
    status: parent.status as 'failed' | 'partial',
    failureKind: item.failureKind as DocumentBatchFailure['failureKind'],
    ...(parent.notificationAcknowledgedAt ? { notificationAcknowledgedAt: parent.notificationAcknowledgedAt } : {}),
  };
};

export const toDocumentBatchFailures = (
  parent: FailureHistoryParent,
  items: FailureHistoryItem[],
): DocumentBatchFailure[] =>
  items.flatMap((item) => {
    const failure = toDocumentBatchFailure(parent, item);
    return failure ? [failure] : [];
  });
