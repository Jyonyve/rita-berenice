import { ApiError } from '@rita-berenice/shared/domain';
import type { DocumentBatchStatusInfo } from '@rita-berenice/shared/domain';
import { documentBatchPreparationStore } from '../store/documentBatchPreparationStore.js';
import { tryWithDatabaseJobLock } from '../db/postgresClient.js';
import { canonicalHash } from '../util/canonicalHash.js';

export type BatchPreparationPending = {
  documentBatchPreparationStatus: 'preparing' | 'outcome_unknown';
  clientRequestId: string;
};

/** A durable claim precedes all model and retrieval work.  Once work begins, an
 * interruption is ambiguous until a registered batch is found by canonical ID. */
export const prepareDocumentBatch = async (args: {
  userId: string;
  sessionId: string;
  characterId: string;
  clientRequestId: string;
  previousRequestId?: string;
  operation: 'generate' | 'rewrite';
  intent: unknown;
  payload: unknown;
  find: (canonicalId: string) => Promise<DocumentBatchStatusInfo | undefined>;
  prepare: (canonicalId: string) => Promise<DocumentBatchStatusInfo>;
}): Promise<DocumentBatchStatusInfo | BatchPreparationPending> => {
  // Preserve old batches that predate durable preparation, without redoing retrieval.
  const alias = await documentBatchPreparationStore.find(args.userId, args.sessionId, args.clientRequestId);
  if (!alias) {
    const legacy = await args.find(args.clientRequestId);
    if (legacy) {
      if (args.previousRequestId)
        throw new ApiError(409, 'A request ID already used by a batch cannot specify a new parent.');
      return legacy;
    }
  }
  const row = await documentBatchPreparationStore.claim({ ...args, fingerprint: canonicalHash(args.intent) });
  const pending = (status: BatchPreparationPending['documentBatchPreparationStatus']): BatchPreparationPending => ({
    documentBatchPreparationStatus: status,
    clientRequestId: row.clientRequestId,
  });
  const result = await tryWithDatabaseJobLock(`document-batch-preparation:${row.preparationId}`, async () => {
    const current = await documentBatchPreparationStore.get(row.preparationId);
    if (!current) throw new Error('Batch preparation disappeared.');
    const batch = await args.find(current.clientRequestId);
    if (batch) {
      if (current.status !== 'registered' || current.batchId !== batch.batchId)
        await documentBatchPreparationStore.set(current.preparationId, 'registered', batch.batchId);
      return batch;
    }
    if (current.status !== 'prepared') {
      if (current.status === 'registered')
        throw new ApiError(409, 'The registered batch is unavailable; it cannot be submitted again.');
      if (current.status !== 'outcome_unknown')
        await documentBatchPreparationStore.set(current.preparationId, 'outcome_unknown');
      return pending('outcome_unknown');
    }
    await documentBatchPreparationStore.set(current.preparationId, 'preparing');
    try {
      const created = await args.prepare(current.clientRequestId);
      await documentBatchPreparationStore.set(current.preparationId, 'registered', created.batchId);
      return created;
    } catch (error) {
      // A registration may have committed before its response failed.  Reconcile it
      // by the stable ID on a later request; never rerun paid preparation here.
      throw error;
    }
  });
  return result ?? pending('preparing');
};
