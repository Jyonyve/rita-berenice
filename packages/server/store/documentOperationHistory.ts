import { sql } from 'drizzle-orm';
import { ApiError } from '@rita-berenice/shared/domain';
import type { DocumentOperationInfo } from '@rita-berenice/shared/api';
import { getDatabase } from '../db/postgresClient.js';

type Cursor = { createdAt: string; clientRequestId: string; mode: 'instant' | 'batch'; pinned: string[] };
type HistoryRow = DocumentOperationInfo & { active: boolean };
const decodeCursor = (raw?: string): Cursor | undefined => {
  if (!raw) return undefined;
  if (raw.length > 8192) throw new ApiError(400, 'Invalid operation history cursor.');
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
    if (
      !value.createdAt ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value.createdAt) ||
      !Number.isFinite(Date.parse(value.createdAt)) ||
      typeof value.clientRequestId !== 'string' ||
      value.clientRequestId.length > 200 ||
      !['instant', 'batch'].includes(value.mode) ||
      !Array.isArray(value.pinned) ||
      value.pinned.length > 25 ||
      value.pinned.some((key) => typeof key !== 'string' || key.length > 210)
    )
      throw new Error();
    return value;
  } catch {
    throw new ApiError(400, 'Invalid operation history cursor.');
  }
};
const encodeCursor = (row: HistoryRow, pinned: string[]) =>
  Buffer.from(
    JSON.stringify({ createdAt: row.createdAt, clientRequestId: row.clientRequestId, mode: row.mode, pinned }),
  ).toString('base64url');

/** Selects bounded metadata only; no provider evidence or preparation payload is hydrated. */
export const listDocumentOperationPage = async (
  userId: string,
  sessionId: string,
  characterId: string,
  rawCursor?: string,
) => {
  const cursor = decodeCursor(rawCursor);
  const source = sql`with ops as (
    select r.client_request_id, 'instant'::text as mode,
      r.operation_kind as operation,
      case when r.status = 'provider_started' then 'processing' else r.status end as status,
      r.created_at, r.updated_at, r.document_id, null::text as batch_id, null::text as batch_status, null::text as batch_failure_kind, null::text as batch_preparation_status,
      (r.replay_payload is not null or (r.operation_kind = 'rewrite' and r.provider_request is not null)) as replayable,
      (exists(select 1 from document_batch_preparation_aliases a where a.user_id = r.user_id and a.session_id = r.session_id and lower(a.client_request_id) = lower(r.client_request_id)) or exists(select 1 from document_batch_jobs q where q.user_id = r.user_id and q.session_id = r.session_id and lower(q.client_request_id) = lower(r.client_request_id)) or (select count(*) from document_generation_requests x where x.user_id = r.user_id and x.session_id = r.session_id and lower(x.client_request_id) = lower(r.client_request_id)) > 1) as identity_conflict,
      (select p.client_request_id from document_generation_requests p where p.request_key = r.previous_request_key and p.user_id = r.user_id and p.session_id = r.session_id and p.character_id = r.character_id) as previous_request_id,
      (r.status <> 'completed') as active
    from document_generation_requests r where r.user_id = ${userId} and r.session_id = ${sessionId} and r.character_id = ${characterId}
    union all
    select b.client_request_id, 'batch', b.operation,
      case when j.batch_id is not null then case when j.status = 'completed' then 'completed' when j.status in ('failed','partial') or (j.status = 'submission_unknown' and j.terminal_at is not null) then 'provider_failed' when j.status = 'submission_unknown' then 'outcome_unknown' else 'processing' end when b.status = 'registered' then 'provider_failed' when b.status = 'preparing' then 'processing' else b.status end,
      b.created_at, b.updated_at, null::text, coalesce(j.batch_id, b.batch_id),
      case when j.status = 'applying' then 'processing' when j.status = 'submission_unknown' and j.terminal_at is not null then 'failed' when j.batch_id is null and b.status = 'registered' then 'missing' else j.status end,
      case when j.status = 'submission_unknown' then 'submission_unknown' when j.failure_kind = 'storage_retryable' and j.terminal_at is null then 'none' when j.failure_kind = 'provider_auth' then 'provider_rejected' when j.failure_kind = 'provider_poll_terminal' then 'provider_terminal' when j.failure_kind in ('evidence_persistence','storage_retryable') then 'recovery_failed' when j.failure_kind in ('none','submission_unknown','provider_rejected','provider_terminal','missing_result','recovery_failed','invalid_output','source_stale') then j.failure_kind when j.batch_id is not null then 'none' end, b.status,
      (b.status <> 'registered' and j.batch_id is null),
      (exists(select 1 from document_batch_preparation_aliases a join document_generation_requests r on r.user_id = a.user_id and r.session_id = a.session_id and lower(r.client_request_id) = lower(a.client_request_id) where a.preparation_id = b.preparation_id) or exists(select 1 from document_batch_preparation_aliases a join document_batch_preparation_aliases x on x.user_id = a.user_id and x.session_id = a.session_id and lower(x.client_request_id) = lower(a.client_request_id) and x.preparation_id <> a.preparation_id where a.preparation_id = b.preparation_id) or (select count(*) from document_batch_jobs x where x.user_id = b.user_id and x.session_id = b.session_id and lower(x.client_request_id) = lower(b.client_request_id)) > 1), b.previous_request_id,
      ((j.batch_id is null and b.status <> 'registered') or (j.terminal_at is null and j.status in ('queued','submitting','submission_unknown','submitted','processing','applying')))
    from document_batch_preparations b left join lateral (select * from document_batch_jobs x where x.user_id = b.user_id and x.session_id = b.session_id and x.operation = b.operation and lower(x.client_request_id) = lower(b.client_request_id) order by x.batch_id limit 1) j on true
    where b.user_id = ${userId} and b.session_id = ${sessionId} and b.character_id = ${characterId}
    union all
    select j.client_request_id, 'batch', j.operation,
      case when j.status = 'completed' then 'completed' when j.status in ('failed','partial') or (j.status = 'submission_unknown' and j.terminal_at is not null) then 'provider_failed' when j.status = 'submission_unknown' then 'outcome_unknown' else 'processing' end,
      j.created_at, j.updated_at, null::text, j.batch_id,
      case when j.status = 'applying' then 'processing' when j.status = 'submission_unknown' and j.terminal_at is not null then 'failed' else j.status end,
      case when j.status = 'submission_unknown' then 'submission_unknown' when j.failure_kind = 'storage_retryable' and j.terminal_at is null then 'none' when j.failure_kind = 'provider_auth' then 'provider_rejected' when j.failure_kind = 'provider_poll_terminal' then 'provider_terminal' when j.failure_kind in ('evidence_persistence','storage_retryable') then 'recovery_failed' when j.failure_kind in ('none','submission_unknown','provider_rejected','provider_terminal','missing_result','recovery_failed','invalid_output','source_stale') then j.failure_kind else 'none' end,
      null::text, false,
      (exists(select 1 from document_generation_requests r where r.user_id = j.user_id and r.session_id = j.session_id and lower(r.client_request_id) = lower(j.client_request_id)) or (select count(*) from document_batch_jobs x where x.user_id = j.user_id and x.session_id = j.session_id and lower(x.client_request_id) = lower(j.client_request_id)) > 1),
      null::text, (j.terminal_at is null and j.status in ('queued','submitting','submission_unknown','submitted','processing','applying'))
    from document_batch_jobs j
    where j.user_id = ${userId} and j.session_id = ${sessionId}
      and exists(select 1 from sessions s where s.session_id = j.session_id and s.user_id = j.user_id and s.character_id = ${characterId})
      and not exists(select 1 from document_batch_preparations b where b.user_id = j.user_id and b.session_id = j.session_id and b.operation = j.operation and lower(b.client_request_id) = lower(j.client_request_id))
  )`;
  const projection = sql`client_request_id as "clientRequestId", mode, operation, status,
    to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAt",
    to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "updatedAt",
    document_id as "documentId", batch_id as "batchId", batch_status as "batchStatus", batch_failure_kind as "batchFailureKind", batch_preparation_status as "batchPreparationStatus", replayable, identity_conflict as "identityConflict", previous_request_id as "previousRequestId", active`;
  const db = getDatabase();
  const pageResult = await db.execute(
    sql`${source} select ${projection} from ops ${cursor ? sql`where (created_at, client_request_id, mode) < (${cursor.createdAt}::timestamptz, ${cursor.clientRequestId}, ${cursor.mode})` : sql``} order by created_at desc, client_request_id desc, mode desc limit 21`,
  );
  const page = pageResult.rows as unknown as HistoryRow[];
  const visible = page.slice(0, 20);
  let active: HistoryRow[] = [];
  if (!cursor) {
    const activeResult = await db.execute(
      sql`${source} select ${projection} from ops where active order by case when status in ('prepared','processing') then 0 else 1 end, created_at desc, client_request_id desc, mode desc limit 25`,
    );
    active = activeResult.rows as unknown as HistoryRow[];
  }
  const dedup = new Map<string, HistoryRow>();
  const pinned = cursor?.pinned ?? active.map((row) => `${row.mode}:${row.clientRequestId}`);
  const pinnedSet = new Set(cursor?.pinned ?? []);
  for (const row of [...active, ...visible])
    if (!pinnedSet.has(`${row.mode}:${row.clientRequestId}`)) dedup.set(`${row.mode}:${row.clientRequestId}`, row);
  const operations = [...dedup.values()]
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) ||
        b.clientRequestId.localeCompare(a.clientRequestId) ||
        String(b.mode).localeCompare(String(a.mode)),
    )
    .map(({ active: _active, ...row }) => ({
      ...row,
      documentId: row.documentId ?? undefined,
      batchId: row.batchId ?? undefined,
      batchStatus: row.batchStatus ?? undefined,
      batchFailureKind: row.batchFailureKind ?? undefined,
      batchPreparationStatus: row.batchPreparationStatus ?? undefined,
      previousRequestId: row.previousRequestId ?? undefined,
    }));
  return {
    operations,
    ...(page.length > 20 && visible.length ? { nextCursor: encodeCursor(visible[visible.length - 1]!, pinned) } : {}),
  };
};
