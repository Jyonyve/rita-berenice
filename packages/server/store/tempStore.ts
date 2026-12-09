import { TempChatResponse } from '@rita-berenice/shared/api';
import { ApiError, TempChatTurn } from '@rita-berenice/shared/domain';
import { buildTempChatTurnId } from '@rita-berenice/shared/util';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';
import { tempChatTurns } from '../db/schema.js';
import { handleServiceError } from '../util/serviceHelpers.js';
import {
  lockSessionForMessageSummary,
  refreshSessionMessageSummary,
  type SummaryTempTurn,
} from './sessionMessageSummary.js';

const toResponse = (turns: TempChatTurn[]): TempChatResponse => ({
  tempChatTurns: turns,
  tempChatTurn: turns[0] ?? null,
});

export const tempStore = {
  saveTempChatTurn: async (
    tempTurn: TempChatTurn,
    options: { createOnly?: boolean; expectedUpdatedAt?: string; generatedSetNo?: number } = {},
  ): Promise<{ tempTurnId: string; updatedAt: string }> => {
    const expectedUpdatedAt = options.expectedUpdatedAt ?? tempTurn.updatedAt;
    if (!options.createOnly && !Number.isFinite(Date.parse(expectedUpdatedAt))) {
      throw new ApiError(400, 'The temporary turn version is required.');
    }
    const now = new Date(Math.max(Date.now(), (Date.parse(expectedUpdatedAt) || 0) + 1)).toISOString();
    const updatedTurn: SummaryTempTurn = {
      ...tempTurn,
      tempTurnId: tempTurn.tempTurnId || buildTempChatTurnId(tempTurn.sessionId, tempTurn.sequence),
      createdAt: tempTurn.createdAt || now,
      updatedAt: now,
      setCount: tempTurn.chatTurnSets.length,
      ...(options.generatedSetNo === undefined ? {} : { sessionPreviewSetNo: options.generatedSetNo }),
    };
    try {
      const values = {
        sessionId: updatedTurn.sessionId,
        sequence: updatedTurn.sequence,
        userId: updatedTurn.userId,
        data: updatedTurn,
        createdAt: updatedTurn.createdAt,
        updatedAt: updatedTurn.updatedAt,
      };
      const writeTurn = async (db: Pick<ReturnType<typeof getDatabase>, 'insert' | 'update'>) => {
        const rows = options.createOnly
          ? await db
              .insert(tempChatTurns)
              .values(values)
              .onConflictDoNothing()
              .returning({ updatedAt: tempChatTurns.updatedAt })
          : await db
              .update(tempChatTurns)
              .set({ data: updatedTurn, updatedAt: now })
              .where(
                and(
                  eq(tempChatTurns.sessionId, tempTurn.sessionId),
                  eq(tempChatTurns.sequence, tempTurn.sequence),
                  eq(tempChatTurns.userId, tempTurn.userId),
                  eq(tempChatTurns.updatedAt, expectedUpdatedAt),
                ),
              )
              .returning({ updatedAt: tempChatTurns.updatedAt });
        if (!rows.length)
          throw new ApiError(409, 'This temporary response changed or was deleted. Reload it before saving.');
      };
      const db = getDatabase();
      if (options.generatedSetNo === undefined) {
        await writeTurn(db);
      } else {
        if (!updatedTurn.chatTurnSets.some((candidate) => candidate.setNo === options.generatedSetNo)) {
          throw new Error('The generated candidate is missing from the temporary turn.');
        }
        await db.transaction(async (tx) => {
          const session = await lockSessionForMessageSummary(tx, tempTurn.sessionId, tempTurn.userId);
          await writeTurn(tx);
          await refreshSessionMessageSummary(tx, session);
        });
      }
      return { tempTurnId: updatedTurn.tempTurnId, updatedAt: now };
    } catch (error) {
      handleServiceError(error, `Failed to store temp turn ${tempTurn.sessionId}`);
    }
  },

  getTempChatTurn: async (sessionId: string, sequence: number): Promise<TempChatResponse> => {
    try {
      const [row] = await getDatabase()
        .select({ data: tempChatTurns.data })
        .from(tempChatTurns)
        .where(and(eq(tempChatTurns.sessionId, sessionId), eq(tempChatTurns.sequence, sequence)))
        .limit(1);
      if (!row) throw new ApiError(404, 'Temporary chat turn not found.');
      return toResponse([row.data]);
    } catch (error) {
      handleServiceError(
        error,
        'Failed to get temporary chat turn.',
        `Error fetching temp turn for session ${sessionId}`,
        { suppress404: true },
      );
    }
  },

  getLastTempTurnsForSessions: async (sessionIds: string[]): Promise<TempChatResponse> => {
    if (sessionIds.length === 0) return toResponse([]);
    try {
      const rows = await getDatabase()
        .select({ data: tempChatTurns.data })
        .from(tempChatTurns)
        .where(inArray(tempChatTurns.sessionId, sessionIds))
        .orderBy(desc(tempChatTurns.updatedAt));

      const latestBySession = new Map<string, TempChatTurn>();
      for (const row of rows) {
        if (!latestBySession.has(row.data.sessionId)) {
          latestBySession.set(row.data.sessionId, row.data);
        }
      }
      return toResponse([...latestBySession.values()]);
    } catch (error) {
      handleServiceError(error, 'Failed to fetch recent temporary chat turns.');
    }
  },

  deleteTempChatTurn: async (sessionId: string, sequence: number): Promise<void> => {
    try {
      await getDatabase().transaction(async (tx) => {
        const session = await lockSessionForMessageSummary(tx, sessionId);
        const deleted = await tx
          .delete(tempChatTurns)
          .where(and(eq(tempChatTurns.sessionId, sessionId), eq(tempChatTurns.sequence, sequence)))
          .returning({ sequence: tempChatTurns.sequence });
        if (deleted.length) await refreshSessionMessageSummary(tx, session);
      });
    } catch (error) {
      handleServiceError(error, `Failed to delete temp turn ${sessionId}/${sequence}.`);
    }
  },

  clearTempChatCollectionCache: (): void => {},
};
