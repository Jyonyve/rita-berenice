import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { ApiError } from '@rita-berenice/shared/domain';
import { getDatabase } from '../db/postgresClient.js';
import {
  documentBatchPreparationAliases as aliases,
  documentBatchPreparations as preparations,
  documentBatchJobs as jobs,
} from '../db/schema.js';

export const documentBatchPreparationStore = {
  claim: async (input: {
    userId: string;
    sessionId: string;
    characterId: string;
    clientRequestId: string;
    previousRequestId?: string;
    operation: 'generate' | 'rewrite';
    fingerprint: string;
    payload: unknown;
  }) => {
    const db = getDatabase();
    return db.transaction(async (tx) => {
      // All callers take these in the same order, including callers whose request IDs differ.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`batch-id:${input.userId}:${input.sessionId}:${input.clientRequestId}`}, 0))`,
      );
      let previousRequestId = input.previousRequestId;
      if (previousRequestId) {
        if (previousRequestId === input.clientRequestId) throw new ApiError(409, 'A request cannot be its own parent.');
        const [parent] = await tx
          .select({ preparation: preparations })
          .from(aliases)
          .innerJoin(preparations, eq(aliases.preparationId, preparations.preparationId))
          .where(
            and(
              eq(aliases.userId, input.userId),
              eq(aliases.sessionId, input.sessionId),
              sql`lower(${aliases.clientRequestId}) = ${previousRequestId.toLowerCase()}`,
            ),
          );
        if (parent) {
          if (parent.preparation.characterId !== input.characterId || parent.preparation.operation !== input.operation)
            throw new ApiError(409, 'The parent is outside this operation scope.');
          previousRequestId = parent.preparation.clientRequestId;
          const locked = await tx.execute<{ acquired: boolean }>(
            sql`select pg_try_advisory_xact_lock(hashtextextended(${`document-batch-preparation:${parent.preparation.preparationId}`}, 0)) as acquired`,
          );
          if (!locked.rows[0]?.acquired) throw new ApiError(409, 'The parent batch is still preparing.');
          const parentJob = await tx.query.documentBatchJobs.findFirst({
            where: and(
              eq(jobs.userId, input.userId),
              eq(jobs.sessionId, input.sessionId),
              sql`lower(${jobs.clientRequestId}) = ${previousRequestId.toLowerCase()}`,
            ),
            columns: { status: true, failureKind: true },
          });
          if (
            parentJob &&
            (!['completed', 'partial', 'failed'].includes(parentJob.status) ||
              parentJob.failureKind === 'submission_unknown')
          )
            throw new ApiError(409, 'The parent batch is active or its provider submission is ambiguous.');
          if (!parentJob && parent.preparation.status === 'prepared')
            throw new ApiError(409, 'The parent batch is still active.');
          if (!parentJob && parent.preparation.status === 'registered')
            throw new ApiError(409, 'The registered parent batch cannot be verified.');
        } else {
          const legacy = await tx.query.documentBatchJobs.findFirst({
            where: and(
              eq(jobs.userId, input.userId),
              eq(jobs.sessionId, input.sessionId),
              sql`lower(${jobs.clientRequestId}) = ${previousRequestId.toLowerCase()}`,
              eq(jobs.operation, input.operation),
            ),
          });
          if (!legacy) throw new ApiError(409, 'The parent batch was not found in this session.');
          if (
            !['completed', 'partial', 'failed'].includes(legacy.status) ||
            legacy.failureKind === 'submission_unknown'
          )
            throw new ApiError(409, 'The parent batch is active or its provider submission is ambiguous.');
        }
      }
      const intent = `${input.userId}:${input.sessionId}:${input.characterId}:${input.operation}:${input.fingerprint}:${previousRequestId ?? ''}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`batch-intent:${intent}`}, 0))`);
      const [same] = await tx
        .select({ preparation: preparations })
        .from(aliases)
        .innerJoin(preparations, eq(aliases.preparationId, preparations.preparationId))
        .where(
          and(
            eq(aliases.userId, input.userId),
            eq(aliases.sessionId, input.sessionId),
            sql`lower(${aliases.clientRequestId}) = ${input.clientRequestId.toLowerCase()}`,
          ),
        );
      if (same) {
        const row = same.preparation;
        if (
          row.characterId !== input.characterId ||
          row.operation !== input.operation ||
          row.fingerprint !== input.fingerprint ||
          (row.previousRequestId ?? undefined) !== previousRequestId
        )
          throw new ApiError(409, 'This request ID is already associated with different batch input or parent.');
        return row;
      }
      const existing = await tx.query.documentBatchPreparations.findFirst({
        where: and(
          eq(preparations.userId, input.userId),
          eq(preparations.sessionId, input.sessionId),
          eq(preparations.characterId, input.characterId),
          eq(preparations.operation, input.operation),
          eq(preparations.fingerprint, input.fingerprint),
          previousRequestId
            ? eq(preparations.previousRequestId, previousRequestId)
            : isNull(preparations.previousRequestId),
        ),
        orderBy: [desc(preparations.createdAt)],
      });
      const now = new Date().toISOString();
      const [row] = existing
        ? [existing]
        : await tx
            .insert(preparations)
            .values({
              preparationId: randomUUID(),
              userId: input.userId,
              sessionId: input.sessionId,
              characterId: input.characterId,
              clientRequestId: input.clientRequestId,
              operation: input.operation,
              fingerprint: input.fingerprint,
              ...(previousRequestId ? { previousRequestId } : {}),
              input: input.payload as never,
              status: 'prepared',
              createdAt: now,
              updatedAt: now,
            })
            .returning();
      if (!row) throw new ApiError(500, 'Unable to record batch intent.');
      await tx.insert(aliases).values({
        userId: input.userId,
        sessionId: input.sessionId,
        clientRequestId: input.clientRequestId,
        preparationId: row.preparationId,
      });
      return row;
    });
  },
  findRegistered: async (row: { userId: string; sessionId: string; operation: string; clientRequestId: string }) =>
    getDatabase().query.documentBatchJobs.findFirst({
      where: and(
        eq(jobs.userId, row.userId),
        eq(jobs.sessionId, row.sessionId),
        eq(jobs.operation, row.operation),
        sql`lower(${jobs.clientRequestId}) = ${row.clientRequestId.toLowerCase()}`,
      ),
      columns: { batchId: true },
    }),
  findLegacyJob: async (userId: string, sessionId: string, requestId: string) =>
    getDatabase().query.documentBatchJobs.findFirst({
      where: and(
        eq(jobs.userId, userId),
        eq(jobs.sessionId, sessionId),
        sql`lower(${jobs.clientRequestId}) = ${requestId.toLowerCase()}`,
      ),
      columns: { batchId: true, clientRequestId: true, operation: true, createdAt: true, updatedAt: true },
    }),
  get: async (id: string) =>
    getDatabase().query.documentBatchPreparations.findFirst({ where: eq(preparations.preparationId, id) }),
  find: async (userId: string, sessionId: string, requestId: string) => {
    const [row] = await getDatabase()
      .select({ preparation: preparations })
      .from(aliases)
      .innerJoin(preparations, eq(aliases.preparationId, preparations.preparationId))
      .where(
        and(
          eq(aliases.userId, userId),
          eq(aliases.sessionId, sessionId),
          sql`lower(${aliases.clientRequestId}) = ${requestId.toLowerCase()}`,
        ),
      );
    return row?.preparation;
  },
  set: async (id: string, status: 'preparing' | 'registered' | 'outcome_unknown', batchId?: string) => {
    await getDatabase()
      .update(preparations)
      .set({ status, ...(batchId ? { batchId } : {}), updatedAt: new Date().toISOString() })
      .where(eq(preparations.preparationId, id));
  },
};
