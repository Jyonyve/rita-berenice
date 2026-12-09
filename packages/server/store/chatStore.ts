import { invalidateFactualRecaps } from './factualRecapInvalidation.js';
import { recapStore } from './recapStore.js';
import { and, asc, desc, eq, gt, gte, inArray, lt, sql } from 'drizzle-orm';
import { lockSessionForMessageSummary, refreshSessionMessageSummary } from './sessionMessageSummary.js';
import { ChatResponse, Metadata } from '@rita-berenice/shared/api';
import {
  ApiError,
  ChatTurn,
  ChatTurnCdo,
  DisplayTurn,
  type ProfileInfo,
  type SessionInfo,
} from '@rita-berenice/shared/domain';
import {
  chatTurnToMetadata,
  createBasicChatTurn,
  isResponseEditAllowed,
  serializeChatEntries,
  buildProfileId,
} from '@rita-berenice/shared/util';
import { DEFAULT_LOADING_BATCH_TURN_COUNT, RECENT_CHAT_TURN } from '@rita-berenice/shared/config';
import { getDatabase } from '../db/postgresClient.js';
import {
  chatTurns as chatTurnTable,
  tempChatTurns,
  memoryEmbeddings,
  finalizationJobs,
  backgroundJobs,
  recapEditIntents,
  sessions,
  profiles,
} from '../db/schema.js';
import {
  deleteMemoryEmbeddings,
  QueryEmbeddingCache,
  searchMemoryEmbeddingsByKeywords,
  searchMemoryEmbeddingCandidates,
} from '../service/embeddingService.js';
import { embeddingJobService } from '../service/embeddingJobService.js';
import { chatTurnToDocument } from '../util/documentUtils.js';
import { RagTraceContext } from '../util/ragTraceUtils.js';
import { FilterCriteria } from '../util/schemaUtils.js';
import { findHistoricalTrackerRepairReference } from '../util/trackerEditUtils.js';

const emptyResponse = (): ChatResponse => ({ chatTurns: [], displayTurns: [] });

const resumeInvalidatedRelationshipRecaps = (): void => {
  // The source transaction already persisted the generation/range. Scheduling is deliberately
  // best-effort: a process exit or enqueue failure is recovered from that durable state at startup.
  void import('../service/relationshipRecapGenerationService.js')
    .then(({ relationshipRecapJobService }) => relationshipRecapJobService.resumePendingJobs())
    .catch(() => undefined);
};

export const orderRecentChatTurnsForPrompt = (turnsDescending: ChatTurn[]): ChatTurn[] =>
  [...turnsDescending].reverse();

export const loadRecentChatTurnsForPrompt = async (
  sessionId: string,
  database: ReturnType<typeof getDatabase> = getDatabase(),
): Promise<ChatTurn[]> => {
  const rows = await database
    .select({ data: chatTurnTable.data })
    .from(chatTurnTable)
    .where(eq(chatTurnTable.sessionId, sessionId))
    .orderBy(desc(chatTurnTable.sequence))
    .limit(RECENT_CHAT_TURN);
  return orderRecentChatTurnsForPrompt(rows.map((row) => row.data));
};

export const buildSelectedChatTurnsWhere = (sessionId: string, sourceIds: string[], userId?: string) =>
  and(
    eq(chatTurnTable.sessionId, sessionId),
    ...(userId ? [eq(chatTurnTable.userId, userId)] : []),
    inArray(chatTurnTable.chatTurnId, sourceIds),
  )!;

const toDisplayTurn = (turn: ChatTurn): DisplayTurn => ({
  chatTurnId: turn.chatTurnId,
  sessionId: turn.sessionId,
  characterId: turn.characterId,
  userId: turn.userId,
  profileId: turn.profileId,
  sequence: turn.sequence,
  createdAt: turn.createdAt,
  updatedAt: turn.updatedAt,
  request: turn.request,
  response: turn.response,
});

/**
 * `displayOnly` means "the caller only renders these turns", so the search-index fields are left
 * out. They carry the whole conversation a second and third time - `documents` as flattened plain
 * text and `metadatas` as `requestJson` / `responseJson` - which on a session with thousands of
 * turns is the bulk of the response body, plus two `JSON.stringify` calls per turn, for data the
 * screen never reads.
 */
const toResponse = (items: ChatTurn[], displayOnly = false): ChatResponse => ({
  chatTurns: displayOnly ? [] : items,
  displayTurns: items.map(toDisplayTurn),
});

const enqueueChatTurnEmbedding = async (
  turn: ChatTurn,
  db?: import('../util/durableBackgroundQueue.js').DurableQueueDatabase,
): Promise<void> => {
  await embeddingJobService.enqueue(
    {
      sourceType: 'chat',
      sourceId: turn.chatTurnId,
      expectedSourceUpdatedAt: turn.updatedAt,
      userId: turn.userId,
      characterId: turn.characterId,
      sessionId: turn.sessionId,
      content: chatTurnToDocument(turn),
      metadata: chatTurnToMetadata(turn) as unknown as Metadata,
    },
    db,
  );
};

const displayWithTrackerRepair = async (sessionId: string, turns: ChatTurn[], activePresetId?: string) => {
  const eligible = activePresetId ? turns.filter((turn) => !turn.response.tracker && turn.response.generationId) : [];
  const rows = eligible.length
    ? await getDatabase()
        .select({ data: tempChatTurns.data })
        .from(tempChatTurns)
        .where(
          and(
            eq(tempChatTurns.sessionId, sessionId),
            inArray(
              tempChatTurns.sequence,
              eligible.map((turn) => turn.sequence),
            ),
          ),
        )
    : [];
  const bySequence = new Map(rows.map((row) => [row.data.sequence, row.data]));
  return turns.map((turn) => {
    const tracker = findHistoricalTrackerRepairReference(turn, bySequence.get(turn.sequence), activePresetId);
    return tracker ? { ...turn, response: { ...turn.response, tracker } } : turn;
  });
};

export interface StoreChatTurnOptions {
  enqueueEmbedding?: boolean;
  insertOnly?: boolean;
  expectedUpdatedAt?: string;
  expectedTracker?: NonNullable<ChatTurn['response']['tracker']>;
  invalidateRecaps?: boolean;
  deactivateExistingEmbedding?: boolean;
  /** Preserve auxiliary response tracker edits that do not change the narrative source version. */
  preserveTracker?: boolean;
}

const upsertTurn = async (turn: ChatTurn, options: StoreChatTurnOptions = {}): Promise<void> => {
  const now = new Date().toISOString();
  const values = {
    chatTurnId: turn.chatTurnId,
    sessionId: turn.sessionId,
    characterId: turn.characterId,
    profileId: turn.profileId,
    userId: turn.userId,
    sequence: turn.sequence,
    data: turn,
    createdAt: turn.createdAt || now,
    updatedAt: turn.updatedAt || now,
  };
  if (options.expectedUpdatedAt) {
    await getDatabase().transaction(async (tx) => {
      // Common lock order with assessment publication: session, source, intent.
      // This also fences insertion/removal of a predecessor that did not exist at read time.
      await tx
        .select({ id: sessions.sessionId })
        .from(sessions)
        .where(eq(sessions.sessionId, turn.sessionId))
        .for('update');
      let turnToStore = turn;
      if (options.preserveTracker) {
        const [current] = await tx
          .select({ data: chatTurnTable.data })
          .from(chatTurnTable)
          .where(and(eq(chatTurnTable.chatTurnId, turn.chatTurnId), eq(chatTurnTable.userId, turn.userId)))
          .for('update');
        if (current?.data.response.tracker) {
          turnToStore = {
            ...turn,
            response: { ...turn.response, tracker: current.data.response.tracker },
          };
        }
      }
      const rows = await tx
        .update(chatTurnTable)
        .set({ data: turnToStore, updatedAt: values.updatedAt })
        .where(
          and(
            eq(chatTurnTable.chatTurnId, turn.chatTurnId),
            eq(chatTurnTable.userId, turn.userId),
            eq(chatTurnTable.updatedAt, options.expectedUpdatedAt!),
            ...(options.expectedTracker
              ? [
                  sql`${chatTurnTable.data}->'response'->'tracker' IS NOT DISTINCT FROM ${JSON.stringify(options.expectedTracker)}::jsonb`,
                ]
              : []),
          ),
        )
        .returning({ id: chatTurnTable.chatTurnId });
      if (!rows.length) throw new ApiError(409, 'Chat turn changed or was deleted while processing.');
      if (options.invalidateRecaps) {
        const windowStart = Math.floor(turn.sequence / 4) * 4;
        const editedSources = { [turn.chatTurnId]: values.updatedAt };
        await tx
          .insert(recapEditIntents)
          .values({
            sessionId: turn.sessionId,
            userId: turn.userId,
            windowStart,
            windowEnd: windowStart + 3,
            editedSources,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [recapEditIntents.sessionId, recapEditIntents.windowStart],
            set: {
              revision: sql`${recapEditIntents.revision} + 1`,
              editedSources: sql`${recapEditIntents.editedSources} || ${JSON.stringify(editedSources)}::jsonb`,
              status: 'awaiting_finalization',
              updatedAt: now,
            },
          });
        await invalidateFactualRecaps(tx, turn.sessionId, turn.sequence, turn.sequence);
        await recapStore.invalidateRelationshipRecaps(tx, turn.sessionId, turn.userId, turn.sequence);
        await tx.delete(finalizationJobs).where(eq(finalizationJobs.jobId, turn.chatTurnId));
        // Persist the refinalization handoff with the raw edit. A crash before the
        // route's enqueue must not leave the local intent permanently unready.
        await tx.insert(finalizationJobs).values({
          jobId: turn.chatTurnId,
          sessionId: turn.sessionId,
          sequence: turn.sequence,
          status: 'queued',
          input: {
            sessionId: turn.sessionId,
            userId: turn.userId,
            sequence: turn.sequence,
            request: turn.request,
            response: turn.response,
            sourceVersion: values.updatedAt,
          } satisfies ChatTurnCdo & { sourceVersion: string },
          createdAt: now,
          updatedAt: now,
        });
      }
      if (options.deactivateExistingEmbedding) {
        await tx
          .update(memoryEmbeddings)
          .set({ active: false, updatedAt: values.updatedAt })
          .where(and(eq(memoryEmbeddings.sourceType, 'chat'), eq(memoryEmbeddings.sourceId, turn.chatTurnId)));
      }
    });
    if (options.invalidateRecaps) resumeInvalidatedRelationshipRecaps();
  } else if (options.insertOnly) {
    await getDatabase().transaction(async (tx) => {
      const session = await lockSessionForMessageSummary(tx, turn.sessionId, turn.userId);
      const rows = await tx
        .insert(chatTurnTable)
        .values(values)
        .onConflictDoNothing()
        .returning({ id: chatTurnTable.chatTurnId });
      if (!rows.length) throw new ApiError(409, 'This turn already exists. Use the edit endpoint to update it.');
      await refreshSessionMessageSummary(tx, session);
      if (options.enqueueEmbedding !== false) await enqueueChatTurnEmbedding(turn, tx);
    });
    return;
  } else {
    const rows = await getDatabase()
      .insert(chatTurnTable)
      .values(values)
      .onConflictDoUpdate({
        target: chatTurnTable.chatTurnId,
        setWhere: and(eq(chatTurnTable.userId, turn.userId), eq(chatTurnTable.sessionId, turn.sessionId)),
        set: { ...values, createdAt: undefined },
      })
      .returning({ id: chatTurnTable.chatTurnId });
    if (!rows.length) throw new ApiError(403, 'Chat turn belongs to another session or user.');
  }
  if (options.enqueueEmbedding === false) return;
  await enqueueChatTurnEmbedding(turn);
};

export const chatStore = {
  storeChatTurn: async (turn: ChatTurn, options: StoreChatTurnOptions = {}): Promise<{ chatTurnId: string }> => {
    await upsertTurn(turn, options);
    return { chatTurnId: turn.chatTurnId };
  },

  storeChatTurns: async (turns: ChatTurn[]): Promise<void> => {
    for (const turn of turns) await upsertTurn(turn);
  },

  /** Inserts a copied session, its cloned profile, and turns atomically without overwriting a target. */
  duplicateSessionWithChatTurns: async (
    sourceSessionId: string,
    targetSessionInfo: SessionInfo,
    turns: ChatTurn[],
    options: { enqueueEmbeddings?: boolean } = {},
  ): Promise<{ profileId: string }> => {
    if (sourceSessionId === targetSessionInfo.sessionId)
      throw new ApiError(400, 'Source and target sessions must differ.');
    const targetProfileId = buildProfileId(targetSessionInfo.sessionId, targetSessionInfo.userId);
    const now = new Date().toISOString();
    const storedSession: SessionInfo = {
      ...targetSessionInfo,
      profileId: targetProfileId,
      createdAt: targetSessionInfo.createdAt || now,
      updatedAt: now,
    };

    await getDatabase().transaction(async (tx) => {
      const [source] = await tx
        .select({
          data: sessions.data,
          userId: sessions.userId,
          characterId: sessions.characterId,
          profileId: sessions.profileId,
        })
        .from(sessions)
        .where(eq(sessions.sessionId, sourceSessionId));
      if (!source) throw new ApiError(404, `Source session '${sourceSessionId}' not found.`);
      if (
        source.userId !== storedSession.userId ||
        source.characterId !== storedSession.characterId ||
        source.data.userId !== source.userId ||
        source.data.characterId !== source.characterId ||
        source.profileId !== source.data.profileId ||
        source.data.userId !== storedSession.userId ||
        source.data.characterId !== storedSession.characterId
      ) {
        throw new ApiError(403, 'Target session owner and character must match the source session.');
      }
      const [existingTarget] = await tx
        .select({ sessionId: sessions.sessionId })
        .from(sessions)
        .where(eq(sessions.sessionId, storedSession.sessionId));
      if (existingTarget) throw new ApiError(409, `Target session '${storedSession.sessionId}' already exists.`);
      const [sourceProfile] = await tx
        .select({ data: profiles.data, profileId: profiles.profileId, userId: profiles.userId })
        .from(profiles)
        .where(eq(profiles.sessionId, sourceSessionId));
      if (!sourceProfile) throw new ApiError(409, `Source session '${sourceSessionId}' has no profile to duplicate.`);
      if (
        sourceProfile.userId !== source.userId ||
        sourceProfile.data.userId !== source.userId ||
        sourceProfile.data.sessionId !== sourceSessionId ||
        sourceProfile.profileId !== source.data.profileId
      ) {
        throw new ApiError(409, `Source session '${sourceSessionId}' profile does not match its stored owner and ID.`);
      }

      const targetProfile: ProfileInfo = {
        ...sourceProfile.data,
        profileId: targetProfileId,
        sessionId: storedSession.sessionId,
        userId: storedSession.userId,
        createdAt: now,
        updatedAt: now,
      };
      await tx.insert(sessions).values({
        sessionId: storedSession.sessionId,
        userId: storedSession.userId,
        characterId: storedSession.characterId,
        profileId: targetProfileId,
        status: storedSession.status,
        data: storedSession,
        createdAt: storedSession.createdAt,
        updatedAt: storedSession.updatedAt,
      });
      await tx.insert(profiles).values({
        profileId: targetProfile.profileId,
        sessionId: targetProfile.sessionId,
        userId: targetProfile.userId,
        showName: targetProfile.showName,
        data: targetProfile,
        createdAt: targetProfile.createdAt,
        updatedAt: targetProfile.updatedAt,
      });
      for (const turn of turns) {
        if (
          turn.sessionId !== storedSession.sessionId ||
          turn.userId !== storedSession.userId ||
          turn.characterId !== storedSession.characterId ||
          turn.profileId !== targetProfileId
        ) {
          throw new ApiError(400, 'A copied chat turn does not match the target session identity.');
        }
      }
      if (turns.length > 0) {
        await tx.insert(chatTurnTable).values(
          turns.map((turn) => ({
            chatTurnId: turn.chatTurnId,
            sessionId: turn.sessionId,
            characterId: turn.characterId,
            profileId: turn.profileId,
            userId: turn.userId,
            sequence: turn.sequence,
            data: turn,
            createdAt: turn.createdAt || now,
            updatedAt: turn.updatedAt || now,
          })),
        );
      }
    });
    if (options.enqueueEmbeddings !== false) {
      for (const turn of turns) await enqueueChatTurnEmbedding(turn);
    }
    return { profileId: targetProfileId };
  },

  getChatTurn: async (chatTurnId: string): Promise<ChatResponse> => {
    const row = await getDatabase().query.chatTurns.findFirst({
      where: eq(chatTurnTable.chatTurnId, chatTurnId),
    });
    return row ? toResponse([row.data]) : emptyResponse();
  },

  hasChatTurn: async (chatTurnId: string): Promise<boolean> => {
    const row = await getDatabase()
      .select({ id: chatTurnTable.chatTurnId })
      .from(chatTurnTable)
      .where(eq(chatTurnTable.chatTurnId, chatTurnId))
      .limit(1);
    return row.length > 0;
  },

  getAllChatTurns: async (sessionId: string): Promise<ChatResponse> => {
    const rows = await getDatabase()
      .select({ data: chatTurnTable.data })
      .from(chatTurnTable)
      .where(eq(chatTurnTable.sessionId, sessionId))
      .orderBy(asc(chatTurnTable.sequence));
    return toResponse(rows.map((row) => row.data));
  },

  /** Fetch only finalized turns needed for stateless prompt continuity. */
  getRecentChatTurns: async (sessionId: string): Promise<ChatResponse> => {
    return toResponse(await loadRecentChatTurnsForPrompt(sessionId));
  },

  // Queries directly instead of narrowing `getAllChatTurns`: going through it would build the
  // documents/metadatas payload for every turn first, only to throw it away here.
  getAllDisplayTurns: async (sessionId: string, activePresetId?: string): Promise<ChatResponse> => {
    const rows = await getDatabase()
      .select({ data: chatTurnTable.data })
      .from(chatTurnTable)
      .where(eq(chatTurnTable.sessionId, sessionId))
      .orderBy(asc(chatTurnTable.sequence));
    const turns = rows.map((row) => row.data);
    const eligibleTurns = activePresetId
      ? turns.filter((turn) => !turn.response.tracker && turn.response.generationId)
      : [];
    const tempRows = eligibleTurns.length
      ? await getDatabase()
          .select({ data: tempChatTurns.data })
          .from(tempChatTurns)
          .where(
            and(
              eq(tempChatTurns.sessionId, sessionId),
              inArray(
                tempChatTurns.sequence,
                eligibleTurns.map((turn) => turn.sequence),
              ),
            ),
          )
      : [];
    const tempBySequence = new Map(tempRows.map((row) => [row.data.sequence, row.data]));
    const displayTurns = turns.map((turn) => {
      const tracker = findHistoricalTrackerRepairReference(turn, tempBySequence.get(turn.sequence), activePresetId);
      return tracker ? { ...turn, response: { ...turn.response, tracker } } : turn;
    });
    return toResponse(displayTurns, true);
  },

  /**
   * One page of history walking backwards from `beforeSequence` (exclusive), returned oldest
   * first so it can be prepended to the log as-is. The page is taken with `desc` + `limit` and
   * then reversed - ordering ascending first would return the oldest turns in the session
   * rather than the ones immediately preceding `beforeSequence`.
   */
  getDisplayTurnsBeforeSequence: async (
    sessionId: string,
    beforeSequence: number | undefined,
    limit: number = DEFAULT_LOADING_BATCH_TURN_COUNT,
    activePresetId?: string,
  ): Promise<ChatResponse> => {
    const rows = await getDatabase()
      .select({ data: chatTurnTable.data })
      .from(chatTurnTable)
      .where(
        and(
          eq(chatTurnTable.sessionId, sessionId),
          beforeSequence === undefined ? undefined : lt(chatTurnTable.sequence, beforeSequence),
        ),
      )
      .orderBy(desc(chatTurnTable.sequence))
      .limit(limit);
    return toResponse(
      await displayWithTrackerRepair(sessionId, rows.map((row) => row.data).reverse(), activePresetId),
      true,
    );
  },

  getChatTurnBySequence: async (sessionId: string, sequence: number): Promise<ChatResponse> => {
    const row = await getDatabase().query.chatTurns.findFirst({
      where: and(eq(chatTurnTable.sessionId, sessionId), eq(chatTurnTable.sequence, sequence)),
    });
    return row ? toResponse([row.data]) : emptyResponse();
  },

  getChatTurnsBySequences: async (sessionId: string, sequences: number[]): Promise<ChatResponse> => {
    const uniqueSequences = [...new Set(sequences)];
    if (!uniqueSequences.length) return emptyResponse();

    const rows = await getDatabase()
      .select({ data: chatTurnTable.data })
      .from(chatTurnTable)
      .where(and(eq(chatTurnTable.sessionId, sessionId), inArray(chatTurnTable.sequence, uniqueSequences)))
      .orderBy(asc(chatTurnTable.sequence));
    return toResponse(rows.map((row) => row.data));
  },

  queryChatTurns: async (
    sessionId: string,
    userId: string,
    queryTexts: string[],
    filterCriteria?: FilterCriteria,
    _whereDocument?: unknown,
    limit = 10,
    queryEmbeddingCache?: QueryEmbeddingCache,
    ragTraceContext?: RagTraceContext,
    excludeSourceIds: string[] = [],
  ): Promise<ChatResponse> => {
    // Structured criteria are folded into the embedding query. Filtering enriched arrays in
    // TypeScript would require loading every chat_turns.data value before ranking.
    const queryWithEmotion = filterCriteria?.emotion
      ? [...queryTexts, `conversation with ${filterCriteria.emotion} emotion`]
      : queryTexts;
    const results = await searchMemoryEmbeddingCandidates(
      queryWithEmotion,
      { sourceType: 'chat', sessionId, userId, excludeSourceIds },
      limit,
      queryEmbeddingCache,
      ragTraceContext,
    );
    const sourceIds = results.map((result) => result.sourceId);
    if (!sourceIds.length) return emptyResponse();

    const rows = await getDatabase()
      .select({ data: chatTurnTable.data })
      .from(chatTurnTable)
      .where(buildSelectedChatTurnsWhere(sessionId, sourceIds, userId))
      .limit(sourceIds.length);
    const byId = new Map(rows.map((row) => [row.data.chatTurnId, row.data]));
    return toResponse(sourceIds.map((sourceId) => byId.get(sourceId)).filter(Boolean) as ChatTurn[]);
  },

  queryChatTurnsByKeywords: async (
    sessionId: string,
    userId: string,
    keywords: string[],
    excludeIds: string[] = [],
    limit = 100,
  ): Promise<ChatResponse> => {
    const embeddingRows = await searchMemoryEmbeddingsByKeywords(
      keywords,
      { sourceType: 'chat', sessionId, userId },
      { excludeSourceIds: excludeIds, limit },
    );
    const sourceIds = embeddingRows.map((row) => row.sourceId);
    if (!sourceIds.length) return emptyResponse();

    const rows = await getDatabase()
      .select({ data: chatTurnTable.data })
      .from(chatTurnTable)
      .where(buildSelectedChatTurnsWhere(sessionId, sourceIds, userId))
      .limit(sourceIds.length);
    const byId = new Map(rows.map((row) => [row.data.chatTurnId, row.data]));

    return toResponse(sourceIds.map((sourceId) => byId.get(sourceId)).filter(Boolean) as ChatTurn[]);
  },

  _deleteChatTurn: async (chatTurnId: string): Promise<void> => {
    await getDatabase().delete(chatTurnTable).where(eq(chatTurnTable.chatTurnId, chatTurnId));
    await deleteMemoryEmbeddings('chat', chatTurnId);
  },

  /**
   * Edits an already-finalized turn's content in place (same chatTurnId/sequence) and
   * re-enqueues its embedding, since editing the request/response entries always changes
   * the document text that the embedding's contentHash is derived from.
   */
  updateChatTurn: async (
    chatTurnId: string,
    updates: Partial<Pick<ChatTurn, 'request' | 'response'>>,
    expectedUpdatedAt: string,
    options: {
      expectedTracker?: NonNullable<ChatTurn['response']['tracker']>;
      preserveTracker?: boolean;
    } = {},
  ): Promise<{ chatTurnId: string; updatedAt: string }> => {
    const existing = await getDatabase().query.chatTurns.findFirst({
      where: eq(chatTurnTable.chatTurnId, chatTurnId),
    });
    if (!existing) throw new ApiError(404, `Chat turn ${chatTurnId} not found.`);

    if (updates.response) {
      const originalText = serializeChatEntries(existing.data.response.entries, 'quoted-dialogue');
      const candidateText = serializeChatEntries(updates.response.entries, 'quoted-dialogue');
      if (!isResponseEditAllowed(originalText, candidateText)) {
        throw new ApiError(
          400,
          'Responses over the edit limit may only be shortened until they reach the ordinary edit limit.',
        );
      }
    }

    const updatedTurn = createBasicChatTurn({
      ...existing.data,
      request: updates.request ?? existing.data.request,
      response: updates.response ?? existing.data.response,
    } as ChatTurnCdo);
    updatedTurn.createdAt = existing.data.createdAt;
    updatedTurn.updatedAt = new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1)).toISOString();
    await upsertTurn(updatedTurn, {
      expectedUpdatedAt,
      ...options,
      invalidateRecaps: true,
      deactivateExistingEmbedding: true,
      enqueueEmbedding: false,
    });
    const { finalizationJobService } = await import('../service/finalizationJobService.js');
    finalizationJobService.invalidate(updatedTurn.sessionId, updatedTurn.sequence);
    await finalizationJobService.enqueue(updatedTurn);
    return { chatTurnId, updatedAt: updatedTurn.updatedAt };
  },

  /** Persist only auxiliary tracker corrections without changing source timestamps or embeddings. */
  updateChatTurnTracker: async (
    chatTurnId: string,
    expectedUpdatedAt: string,
    expectedTracker: ChatTurn['response']['tracker'],
    tracker: ChatTurn['response']['tracker'],
  ): Promise<{ chatTurnId: string }> => {
    if (!tracker) throw new ApiError(400, 'A tracker value is required.');
    const rows = await getDatabase()
      .update(chatTurnTable)
      // Update only the JSON leaf in SQL, so a correction waiting behind finalization
      // applies to the newly enriched row instead of writing a stale full-turn snapshot.
      .set({
        data: sql`jsonb_set(${chatTurnTable.data}, '{response,tracker}', ${JSON.stringify(tracker)}::jsonb, true)`,
      })
      .where(
        and(
          eq(chatTurnTable.chatTurnId, chatTurnId),
          eq(chatTurnTable.updatedAt, expectedUpdatedAt),
          sql`nullif(${chatTurnTable.data}->'response'->'tracker', 'null'::jsonb) IS NOT DISTINCT FROM ${expectedTracker === undefined ? null : JSON.stringify(expectedTracker)}::jsonb`,
        ),
      )
      .returning({ id: chatTurnTable.chatTurnId });
    if (!rows.length) {
      const exists = await getDatabase().query.chatTurns.findFirst({
        where: eq(chatTurnTable.chatTurnId, chatTurnId),
        columns: { chatTurnId: true },
      });
      if (!exists) throw new ApiError(404, `Chat turn ${chatTurnId} not found.`);
      throw new ApiError(409, 'The turn changed. Reload before editing.');
    }
    return { chatTurnId };
  },

  /**
   * Deletes a turn and every turn after it in the session (tail truncation, not
   * renumbering) along with their embeddings. Runs as a single transaction so a mid-run
   * failure leaves nothing partially deleted.
   *
   * Deliberately retains temporary candidates: any temp row at or after fromSequence
   * survives as an orphan. This is what lets reroll work with no extra machinery - the
   * caller deletes from (target turn - 1) onward, so the preceding turn's original temp
   * candidates survive and resurface as "the next temp turn after the latest fixed turn"
   * (see ChatPage.tsx's tempSequence), ready to be reselected or regenerated through the
   * existing temp-turn UI.
   */
  deleteChatTurnsFromSequence: async (sessionId: string, fromSequence: number): Promise<{ deletedCount: number }> => {
    const deletedChatTurnIds = await getDatabase().transaction(async (tx) => {
      const session = await lockSessionForMessageSummary(tx, sessionId);
      const targets = await tx
        .select({ chatTurnId: chatTurnTable.chatTurnId, userId: chatTurnTable.userId })
        .from(chatTurnTable)
        .where(and(eq(chatTurnTable.sessionId, sessionId), gte(chatTurnTable.sequence, fromSequence)))
        .for('update');
      const chatTurnIds = targets.map((target) => target.chatTurnId);

      if (chatTurnIds.length) {
        await invalidateFactualRecaps(tx, sessionId, fromSequence);
        await recapStore.invalidateRelationshipRecapsForDeletion(tx, sessionId, targets[0]!.userId, fromSequence);
        await tx
          .delete(recapEditIntents)
          .where(and(eq(recapEditIntents.sessionId, sessionId), gte(recapEditIntents.windowEnd, fromSequence)));
        await tx.delete(finalizationJobs).where(inArray(finalizationJobs.jobId, chatTurnIds));
        await tx.delete(backgroundJobs).where(sql`
          (${backgroundJobs.kind} = 'embedding' and ${backgroundJobs.input}->>'sourceType' = 'chat'
            and ${backgroundJobs.input}->>'sourceId' in ${chatTurnIds})
          or (${backgroundJobs.kind} in ('factual-recap', 'relationship-recap') and exists (
            select 1 from jsonb_array_elements(${backgroundJobs.input}->'turns') turn
            where turn->>'sessionId' = ${sessionId} and (turn->>'sequence')::integer >= ${fromSequence}
          ))`);
        await tx
          .delete(memoryEmbeddings)
          .where(and(eq(memoryEmbeddings.sourceType, 'chat'), inArray(memoryEmbeddings.sourceId, chatTurnIds)));
        await tx.delete(chatTurnTable).where(inArray(chatTurnTable.chatTurnId, chatTurnIds));
      }

      // Keep the reopened candidates, but fence pending writes and retire later previews.
      const tempVersion = sql`date_trunc('milliseconds', ${tempChatTurns.updatedAt}) + interval '1 millisecond'`;
      await tx
        .update(tempChatTurns)
        .set({
          updatedAt: tempVersion,
          data: sql`jsonb_set(
            case when ${gt(tempChatTurns.sequence, fromSequence)} then ${tempChatTurns.data} - 'sessionPreviewSetNo'
            else ${tempChatTurns.data} end, '{updatedAt}',
            to_jsonb(to_char((${tempVersion}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
          )`,
        })
        .where(and(eq(tempChatTurns.sessionId, sessionId), gte(tempChatTurns.sequence, fromSequence)));
      await refreshSessionMessageSummary(tx, session);
      return chatTurnIds;
    });

    for (const chatTurnId of deletedChatTurnIds) {
      embeddingJobService.invalidate({ sourceType: 'chat', sourceId: chatTurnId });
    }
    if (deletedChatTurnIds.length) resumeInvalidatedRelationshipRecaps();
    return { deletedCount: deletedChatTurnIds.length };
  },

  clearChatCollectionCache: (): void => {},
};
