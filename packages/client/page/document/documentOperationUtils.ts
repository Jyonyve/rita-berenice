import type { DocumentOperationInfo, DocumentRewriteProposalInfo } from '@rita-berenice/shared/api';
import { parsePendingDocumentGeneration } from './documentGenerationRecovery.js';

export const operationActions = (operation: DocumentOperationInfo, hasLegacyInput = false) =>
  operation.identityConflict
    ? { resume: false, regenerate: false, open: false, mayChargeOnResume: false }
    : {
        resume:
          operation.mode === 'batch'
            ? operation.replayable && ['prepared', 'processing', 'outcome_unknown'].includes(operation.status)
            : (operation.replayable || hasLegacyInput) &&
              (operation.status === 'prepared' ||
                (operation.operation === 'generate' && operation.status === 'response_saved')),
        regenerate:
          operation.mode === 'batch'
            ? (operation.status === 'outcome_unknown' && !operation.batchId) ||
              (!!operation.batchId &&
                !!operation.batchPreparationStatus &&
                operation.batchFailureKind !== 'submission_unknown' &&
                ['completed', 'partial', 'failed'].includes(operation.batchStatus ?? ''))
            : (operation.replayable || hasLegacyInput) &&
              (['outcome_unknown', 'provider_failed'].includes(operation.status) ||
                (operation.operation === 'generate' && operation.status === 'completed')),
        open:
          !!operation.documentId &&
          (operation.status === 'completed' ||
            (operation.operation === 'rewrite' && operation.status === 'response_saved')),
        mayChargeOnResume: operation.status === 'prepared',
      };
export const operationRequiresConfirmation = (operation: DocumentOperationInfo, regenerate: boolean) =>
  regenerate || operation.status === 'prepared';

/** GET-only discovery: individual processing rows are refreshed to detect abandoned dispatches. */
export const loadDocumentOperations = async (
  list: () => Promise<DocumentOperationInfo[]>,
  detail: (requestId: string) => Promise<DocumentOperationInfo>,
  isAborted: () => boolean,
): Promise<DocumentOperationInfo[]> => {
  const operations = await list();
  const results = [...operations];
  const candidates = operations
    .map((operation, index) => ({ operation, index }))
    .filter(({ operation }) => operation.status === 'processing' && !operation.identityConflict)
    .slice(0, 4);
  await Promise.all(
    candidates.map(async ({ operation, index }) => {
      try {
        results[index] = await detail(operation.clientRequestId);
      } catch (error) {
        if (isAborted()) throw error;
      }
    }),
  );
  return results;
};

export const readLegacyGeneration = (
  storage: Pick<Storage, 'getItem'> | undefined,
  profileId: string | undefined,
  sessionId: string,
) => {
  if (!storage || !profileId) return undefined;
  try {
    const value = parsePendingDocumentGeneration(storage.getItem(`document-generation:${profileId}:${sessionId}`));
    return value && value !== 'invalid' && value.mode === 'instant' ? value : undefined;
  } catch {
    return undefined;
  }
};

export const mapInstantProposal = (reply: DocumentRewriteProposalInfo) => ({
  documentId: reply.targetDocumentId,
  requestId: reply.clientRequestId,
  metadataSource: { kind: 'instant' as const, clientRequestId: reply.clientRequestId },
  before: reply.selection || reply.originalBody,
  after: reply.proposal.body,
  originalBody: reply.originalBody,
  metadata: reply.proposal,
  passages: reply.passages,
  replacements: reply.proposal.replacements,
  ...(reply.selection ? { selection: reply.selection } : {}),
  expectedRevision: reply.expectedRevision,
  currentRevision: reply.currentRevision,
  applyAllowed: reply.currentRevision === reply.expectedRevision,
});
