import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { ApiError } from '@rita-berenice/shared/domain';
import { getDatabase } from '../db/postgresClient.js';
import { documentGenerationRequests } from '../db/schema.js';

export type DocumentGenerationRequestStatus =
  | 'prepared'
  | 'provider_started'
  | 'response_saved'
  | 'completed'
  | 'outcome_unknown'
  | 'provider_failed';

export const documentGenerationRequestStore = {
  getChild: async (previousRequestKey: string) =>
    getDatabase().query.documentGenerationRequests.findFirst({
      where: eq(documentGenerationRequests.previousRequestKey, previousRequestKey),
    }),
  get: async (requestKey: string) =>
    getDatabase().query.documentGenerationRequests.findFirst({
      where: eq(documentGenerationRequests.requestKey, requestKey),
    }),

  begin: async (input: {
    requestKey: string;
    userId: string;
    sessionId: string;
    characterId: string;
    clientRequestId: string;
    inputFingerprint: string;
    replayPayload?: unknown;
    documentId?: string;
    initialProviderRequest?: unknown;
    previousRequestKey?: string;
  }) => {
    const db = getDatabase();
    const { initialProviderRequest, replayPayload, ...requestValues } = input;
    return db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`document-input:${input.userId}:${input.sessionId}:${input.inputFingerprint}`}, 0))`,
      );
      const sameId = await tx.query.documentGenerationRequests.findFirst({
        where: and(
          eq(documentGenerationRequests.userId, input.userId),
          eq(documentGenerationRequests.sessionId, input.sessionId),
          sql`lower(${documentGenerationRequests.clientRequestId}) = ${input.clientRequestId.toLowerCase()}`,
        ),
      });
      if (
        sameId &&
        (sameId.requestKey !== input.requestKey ||
          sameId.characterId !== input.characterId ||
          sameId.inputFingerprint !== input.inputFingerprint ||
          (sameId.previousRequestKey ?? undefined) !== input.previousRequestKey)
      )
        throw new ApiError(409, 'This request ID is already associated with a different input or parent.');
      if (!sameId && !input.previousRequestKey) {
        const matching = await tx.query.documentGenerationRequests.findFirst({
          where: and(
            eq(documentGenerationRequests.userId, input.userId),
            eq(documentGenerationRequests.sessionId, input.sessionId),
            eq(documentGenerationRequests.characterId, input.characterId),
            eq(documentGenerationRequests.inputFingerprint, input.inputFingerprint),
            isNull(documentGenerationRequests.previousRequestKey),
          ),
          orderBy: [desc(documentGenerationRequests.createdAt)],
        });
        if (matching) return matching;
      }
      if (input.previousRequestKey) {
        if (input.previousRequestKey === input.requestKey)
          throw new ApiError(409, 'A generation request cannot be its own regeneration parent.');
        const parent = await tx.query.documentGenerationRequests.findFirst({
          where: eq(documentGenerationRequests.requestKey, input.previousRequestKey),
        });
        if (
          !parent ||
          parent.userId !== input.userId ||
          parent.sessionId !== input.sessionId ||
          parent.characterId !== input.characterId
        )
          throw new ApiError(409, 'The regeneration parent does not exist in this user and session scope.');
        if (parent.inputFingerprint !== input.inputFingerprint)
          throw new ApiError(409, 'A regeneration must use the parent request’s original input.');
        // A caller can restore a legacy generation's missing input only after the
        // original fingerprint and scope have been verified.
        if (!parent.replayPayload && replayPayload && typeof replayPayload === 'object') {
          const payload = replayPayload as { operation?: string; input?: Record<string, unknown> };
          if (payload.operation === 'generate' && payload.input && typeof payload.input === 'object') {
            const { previousRequestId: _parent, ...rest } = payload.input;
            await tx
              .update(documentGenerationRequests)
              .set({
                replayPayload: {
                  operation: 'generate',
                  input: { ...rest, clientRequestId: parent.clientRequestId },
                } as never,
                updatedAt: new Date().toISOString(),
              })
              .where(eq(documentGenerationRequests.requestKey, parent.requestKey));
          }
        }
        if (
          parent.status !== 'outcome_unknown' &&
          parent.status !== 'provider_failed' &&
          parent.status !== 'completed'
        ) {
          throw new ApiError(409, 'The regeneration parent is active or already has a recoverable result.');
        }
      }

      await tx
        .insert(documentGenerationRequests)
        .values({
          ...requestValues,
          ...(replayPayload !== undefined ? { replayPayload: replayPayload as never } : {}),
          ...(initialProviderRequest !== undefined ? { providerRequest: initialProviderRequest as never } : {}),

          status: 'prepared',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        .onConflictDoNothing();
      const row = await tx.query.documentGenerationRequests.findFirst({
        where: and(
          eq(documentGenerationRequests.userId, input.userId),
          eq(documentGenerationRequests.sessionId, input.sessionId),
          sql`lower(${documentGenerationRequests.clientRequestId}) = ${input.clientRequestId.toLowerCase()}`,
        ),
      });
      if (!row && input.previousRequestKey) {
        const competingChild = await tx.query.documentGenerationRequests.findFirst({
          where: eq(documentGenerationRequests.previousRequestKey, input.previousRequestKey),
        });
        if (competingChild) {
          if (
            competingChild.userId !== input.userId ||
            competingChild.sessionId !== input.sessionId ||
            competingChild.characterId !== input.characterId ||
            competingChild.inputFingerprint !== input.inputFingerprint
          )
            throw new ApiError(409, 'A different regeneration is already associated with this parent request.');
          return competingChild;
        }
      }
      if (!row) throw new ApiError(500, 'Could not persist the document generation request.');
      if (
        row.requestKey !== input.requestKey ||
        row.characterId !== input.characterId ||
        row.inputFingerprint !== input.inputFingerprint
      )
        throw new ApiError(409, 'This request ID is already associated with a different input.');
      if (input.previousRequestKey && row.previousRequestKey !== input.previousRequestKey)
        throw new ApiError(409, 'This request ID is already linked to a different regeneration parent.');
      return row;
    });
  },

  markProviderStarted: async (requestKey: string, providerRequest: unknown) => {
    await getDatabase()
      .update(documentGenerationRequests)
      .set({
        status: 'provider_started',
        providerRequest:
          sql`coalesce(${documentGenerationRequests.providerRequest}, '{}'::jsonb) || ${JSON.stringify(providerRequest)}::jsonb` as never,

        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(documentGenerationRequests.requestKey, requestKey),
          sql`${documentGenerationRequests.status} in ('prepared', 'provider_started')`,
        ),
      );
  },

  markOutcomeUnknown: async (requestKey: string, error: unknown) => {
    const failure = { name: error instanceof Error ? error.name : 'Error', message: 'Document operation failed.' };
    await getDatabase()
      .update(documentGenerationRequests)
      .set({ status: 'outcome_unknown', error: failure, updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(documentGenerationRequests.requestKey, requestKey),
          eq(documentGenerationRequests.status, 'provider_started'),
        ),
      );
  },

  saveModelOutput: async (requestKey: string, rawModelOutput: string): Promise<string> => {
    const [row] = await getDatabase()
      .update(documentGenerationRequests)
      .set({ status: 'response_saved', rawModelOutput, updatedAt: new Date().toISOString() })
      .where(eq(documentGenerationRequests.requestKey, requestKey))
      .returning({ rawModelOutput: documentGenerationRequests.rawModelOutput });
    if (!row?.rawModelOutput) throw new ApiError(500, 'Could not preserve the raw model output.');
    return row.rawModelOutput;
  },

  markInvalidSavedOutput: async (requestKey: string, error: unknown) => {
    const failure = { name: error instanceof Error ? error.name : 'Error', message: 'Document operation failed.' };
    const [row] = await getDatabase()
      .update(documentGenerationRequests)
      .set({
        status: 'provider_failed',
        error: { kind: 'invalid_saved_provider_output', ...failure },
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(documentGenerationRequests.requestKey, requestKey),
          sql`${documentGenerationRequests.status} in ('provider_started', 'response_saved')`,
        ),
      )
      .returning({ requestKey: documentGenerationRequests.requestKey });
    if (!row) throw new ApiError(500, 'Could not record the invalid saved provider output state.');
  },

  saveTransportModelOutput: async (requestKey: string, rawModelOutput: string, metadata: unknown): Promise<string> => {
    const [row] = await getDatabase()
      .update(documentGenerationRequests)
      .set({
        status: 'response_saved',
        rawModelOutput,
        providerMetadata:
          sql`coalesce(${documentGenerationRequests.providerMetadata}, '{}'::jsonb) || ${JSON.stringify(metadata)}::jsonb` as never,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(documentGenerationRequests.requestKey, requestKey))
      .returning({ rawModelOutput: documentGenerationRequests.rawModelOutput });
    if (!row?.rawModelOutput) throw new ApiError(500, 'Could not preserve the raw model output.');
    return row.rawModelOutput;
  },

  markProviderFailure: async (requestKey: string, error: unknown) => {
    const failure = { name: error instanceof Error ? error.name : 'Error', message: 'Document operation failed.' };
    const db = getDatabase();
    const row = await db.query.documentGenerationRequests.findFirst({
      where: eq(documentGenerationRequests.requestKey, requestKey),
    });
    if (!row || row.status === 'completed' || row.status === 'response_saved' || row.status === 'provider_failed')
      return;
    await db
      .update(documentGenerationRequests)
      .set({
        status: row.status === 'prepared' ? 'provider_failed' : 'outcome_unknown',
        error: failure,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(documentGenerationRequests.requestKey, requestKey));
  },
};
