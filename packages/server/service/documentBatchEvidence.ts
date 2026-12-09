import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { documentBatchWireEvents, getDatabase } from '../db/index.js';
import type { BatchHttpAttempt } from './documentBatchProvider.js';
import { ProviderEvidencePersistenceError } from './providerEvidence.js';

export interface BatchEvidenceContext {
  batchId: string;
  provider: string;
  platform: string;
  model: string;
  purpose: string;
}

export type BatchEvidenceEvent = BatchEvidenceContext & {
  attemptId: string;
  timestamp: string;
  type: 'request' | 'response' | 'transport_error';
  status?: number;
};
export type BatchEvidenceSink = (event: BatchEvidenceEvent) => Promise<void>;

export const createDocumentBatchEvidence = (
  context: BatchEvidenceContext,
  sinks: BatchEvidenceSink[],
  signal?: AbortSignal,
): BatchHttpAttempt => {
  if (!sinks.length) throw new Error('At least one batch evidence sink is required.');
  const persist = async (event: BatchEvidenceEvent) => {
    try {
      for (const sink of sinks) await sink(event);
    } catch (error) {
      throw new ProviderEvidencePersistenceError('Batch provider evidence persistence failed.', error);
    }
  };
  return async (_request, send) => {
    const attemptId = randomUUID();
    const event = (type: BatchEvidenceEvent['type']): BatchEvidenceEvent => ({
      ...context,
      attemptId,
      timestamp: new Date().toISOString(),
      type,
    });
    await persist(event('request'));
    let response: Response;
    try {
      signal?.throwIfAborted();
      response = await send(signal);
    } catch (error) {
      await persist(event('transport_error'));
      throw error;
    }
    await persist({ ...event('response'), status: response.status });
    return response;
  };
};

const activeWireEvidence = new AsyncLocalStorage<BatchHttpAttempt>();
export const hasIncompleteDocumentBatchWireEvidence = async (batchId: string): Promise<boolean> => {
  const result = await getDatabase().execute<{ incomplete: boolean }>(sql`
    select exists (select 1 from document_batch_wire_events request
      where request.batch_id = ${batchId} and request.phase = 'request'
      and not exists (select 1 from document_batch_wire_events outcome
        where outcome.batch_id = request.batch_id and outcome.attempt_id = request.attempt_id
        and outcome.phase = 'outcome')) as incomplete`);
  if (typeof result.rows[0]?.incomplete !== 'boolean')
    throw new ProviderEvidencePersistenceError('Could not determine whether batch evidence is complete.');
  return result.rows[0].incomplete;
};
export const requireDocumentBatchWireAttempt: BatchHttpAttempt = (request, send) => {
  const attempt = activeWireEvidence.getStore();
  if (!attempt) throw new ProviderEvidencePersistenceError('Batch evidence context is required.');
  return attempt(request, send);
};
export const withDocumentBatchWireEvidence = async <T>(
  context: BatchEvidenceContext,
  operation: () => Promise<T>,
  options: { directory?: string; sinks?: BatchEvidenceSink[]; timeoutMs?: number } = {},
): Promise<T> => {
  const sinks = options.sinks ?? [
    async (event: BatchEvidenceEvent) => {
      await getDatabase()
        .insert(documentBatchWireEvents)
        .values({
          batchId: event.batchId,
          attemptId: event.attemptId,
          phase: event.type === 'request' ? 'request' : 'outcome',
          event,
        });
    },
  ];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
  try {
    return await activeWireEvidence.run(createDocumentBatchEvidence(context, sinks, controller.signal), operation);
  } finally {
    clearTimeout(timeout);
  }
};
