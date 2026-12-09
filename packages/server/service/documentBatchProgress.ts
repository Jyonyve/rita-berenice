import type { DocumentBatchStatus } from '@rita-berenice/shared/domain';

export type DocumentBatchProgressStage =
  | 'accepted'
  | 'submission_unknown'
  | 'processing'
  | 'assembling'
  | 'completed'
  | 'partial'
  | 'failed';

/** The assembling stage is emitted only after every persisted part has succeeded. */
export const resolveDocumentBatchProgressStage = (input: {
  status: DocumentBatchStatus;
  itemCount: number;
  completedCount: number;
  failedCount: number;
  hasDocumentParts: boolean;
}): DocumentBatchProgressStage => {
  if (input.status === 'completed') return 'completed';
  if (input.status === 'partial') return 'partial';
  if (input.status === 'failed') return 'failed';
  if (input.status === 'submission_unknown') return 'submission_unknown';
  if (input.status === 'queued' || input.status === 'submitting') return 'accepted';
  if (
    input.hasDocumentParts &&
    input.itemCount > 0 &&
    input.completedCount === input.itemCount &&
    input.failedCount === 0
  )
    return 'assembling';
  return 'processing';
};
