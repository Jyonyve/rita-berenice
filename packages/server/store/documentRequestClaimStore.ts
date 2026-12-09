import { sql } from 'drizzle-orm';
import { ApiError } from '@rita-berenice/shared/domain';
import { getDatabase } from '../db/postgresClient.js';
import { documentRequestClaims } from '../db/schema.js';
import { generatedDocumentIdForRequest } from './documentStore.js';

const conflict = () =>
  new ApiError(
    409,
    'This request ID is associated with both document modes or a different input. Use a new request ID.',
  );

const lanes = (userId: string, sessionId: string, id: string) => {
  const documentId = generatedDocumentIdForRequest(userId, sessionId, id);
  return sql`select
    (exists(select 1 from document_generation_requests r where r.user_id = ${userId} and r.session_id = ${sessionId} and lower(r.client_request_id) = ${id})
      or exists(select 1 from documents d where d.user_id = ${userId} and d.session_id = ${sessionId} and d.document_id = ${documentId} and d.origin = 'generated')
      or exists(select 1 from document_request_claims c where c.user_id = ${userId} and c.session_id = ${sessionId} and c.client_request_id = ${id} and c.mode = 'instant')) as instant,
    (exists(select 1 from document_batch_preparation_aliases a where a.user_id = ${userId} and a.session_id = ${sessionId} and lower(a.client_request_id) = ${id})
      or exists(select 1 from document_batch_jobs j where j.user_id = ${userId} and j.session_id = ${sessionId} and lower(j.client_request_id) = ${id})
      or exists(select 1 from document_request_claims c where c.user_id = ${userId} and c.session_id = ${sessionId} and c.client_request_id = ${id} and c.mode = 'batch')) as batch,
    (exists(select 1 from document_generation_requests r where r.user_id = ${userId} and r.session_id = ${sessionId} and lower(r.client_request_id) = ${id}) or exists(select 1 from documents d where d.user_id = ${userId} and d.session_id = ${sessionId} and d.document_id = ${documentId} and d.origin = 'generated')) as instant_record,
    (exists(select 1 from document_batch_preparation_aliases a where a.user_id = ${userId} and a.session_id = ${sessionId} and lower(a.client_request_id) = ${id}) or exists(select 1 from document_batch_jobs j where j.user_id = ${userId} and j.session_id = ${sessionId} and lower(j.client_request_id) = ${id})) as batch_record,
    ((select count(distinct r.request_key) from document_generation_requests r where r.user_id = ${userId} and r.session_id = ${sessionId} and lower(r.client_request_id) = ${id}) > 1
      or (select count(distinct a.preparation_id) from document_batch_preparation_aliases a where a.user_id = ${userId} and a.session_id = ${sessionId} and lower(a.client_request_id) = ${id}) > 1
      or (select count(distinct j.batch_id) from document_batch_jobs j where j.user_id = ${userId} and j.session_id = ${sessionId} and lower(j.client_request_id) = ${id}) > 1) as duplicate`;
};

export const documentRequestClaimStore = {
  assertUnambiguous: async (userId: string, sessionId: string, requestId: string) => {
    const result = await getDatabase().execute<{ instant: boolean; batch: boolean; duplicate: boolean }>(
      lanes(userId, sessionId, requestId.toLowerCase()),
    );
    if (result.rows[0]?.duplicate || (result.rows[0]?.instant && result.rows[0]?.batch)) throw conflict();
  },
  claim: async (args: {
    userId: string;
    sessionId: string;
    requestId: string;
    mode: 'instant' | 'batch';
    fingerprint: string;
  }) => {
    const id = args.requestId.toLowerCase();
    await getDatabase().transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`document-mode:${args.userId}:${args.sessionId}:${id}`}, 0))`,
      );
      const existing = await tx.execute<{ mode: string; fingerprint: string }>(
        sql`select mode, fingerprint from document_request_claims where user_id = ${args.userId} and session_id = ${args.sessionId} and client_request_id = ${id}`,
      );
      const prior = existing.rows[0];
      const found = (
        await tx.execute<{
          instant: boolean;
          batch: boolean;
          instant_record: boolean;
          batch_record: boolean;
          duplicate: boolean;
        }>(lanes(args.userId, args.sessionId, id))
      ).rows[0];
      if (
        found?.duplicate ||
        (found?.instant && found.batch) ||
        (args.mode === 'instant' ? found?.batch : found?.instant)
      )
        throw conflict();
      if (prior) {
        if (prior.fingerprint === 'legacy' && !(args.mode === 'instant' ? found?.instant_record : found?.batch_record))
          throw conflict();
        if (prior.mode !== args.mode || (prior.fingerprint !== 'legacy' && prior.fingerprint !== args.fingerprint))
          throw conflict();
        return;
      }
      const now = new Date().toISOString();
      await tx.insert(documentRequestClaims).values({
        userId: args.userId,
        sessionId: args.sessionId,
        clientRequestId: id,
        mode: args.mode,
        fingerprint: found?.[args.mode] ? 'legacy' : args.fingerprint,
        createdAt: now,
        updatedAt: now,
      });
    });
  },
};
