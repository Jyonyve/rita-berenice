import { ApiError, type SessionInfo, type TempChatTurn } from '@rita-berenice/shared/domain';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { getDatabase } from '../db/postgresClient.js';
import { chatTurns, sessions, tempChatTurns } from '../db/schema.js';
import { parseEntriesToConversation } from '../util/chatParseUtils.js';

type Transaction = Parameters<Parameters<ReturnType<typeof getDatabase>['transaction']>[0]>[0];
export type SummaryTempTurn = TempChatTurn & { sessionPreviewSetNo?: number };

export const lockSessionForMessageSummary = async (tx: Transaction, sessionId: string, userId?: string) => {
  const [row] = await tx
    .select({ data: sessions.data })
    .from(sessions)
    .where(and(eq(sessions.sessionId, sessionId), userId === undefined ? undefined : eq(sessions.userId, userId)))
    .for('update');
  if (!row) throw new ApiError(404, 'Session not found.');
  return row.data;
};

export const refreshSessionMessageSummary = async (tx: Transaction, session: SessionInfo) => {
  const { sessionId } = session;
  const [fixed] = await tx
    .select({
      sequence: chatTurns.sequence,
      data: chatTurns.data,
      count: sql<number>`count(*) over ()`.mapWith(Number),
    })
    .from(chatTurns)
    .where(eq(chatTurns.sessionId, sessionId))
    .orderBy(desc(chatTurns.sequence))
    .limit(1);
  const frontier = (fixed?.sequence ?? -1) + 1;
  // Older clients left candidates in storage after truncation. Only the frontier
  // can supply an unmarked legacy response. New successful saves mark their exact candidate.
  const candidates = await tx
    .select({ sequence: tempChatTurns.sequence, data: tempChatTurns.data })
    .from(tempChatTurns)
    .where(
      and(
        eq(tempChatTurns.sessionId, sessionId),
        sql`(${tempChatTurns.sequence} = ${frontier} or ${tempChatTurns.data} ? 'sessionPreviewSetNo')`,
        sql`not exists (
        select 1 from ${chatTurns} where ${chatTurns.sessionId} = ${tempChatTurns.sessionId}
          and ${chatTurns.sequence} = ${tempChatTurns.sequence}
      )`,
      ),
    )
    .orderBy(desc(tempChatTurns.sequence));
  const responses = candidates.flatMap(({ sequence, data }) => {
    const turn: SummaryTempTurn = data;
    const selected =
      turn.sessionPreviewSetNo === undefined
        ? (turn.chatTurnSets.find(
            (candidate) => parseEntriesToConversation(candidate.response.entries) === session.lastCharMessage,
          ) ?? turn.chatTurnSets.at(-1))
        : turn.chatTurnSets.find((candidate) => candidate.setNo === turn.sessionPreviewSetNo);
    return selected ? [{ sequence, response: selected.response }] : [];
  });
  const latestTemp = responses[0];
  const latest = latestTemp && latestTemp.sequence >= frontier ? latestTemp.response : fixed?.data.response;
  // Session initialization reserves one slot, including sessions without a greeting.
  const messageCount = Math.max(1, (fixed?.count ?? 0) + responses.length);
  const lastCharMessage = latest ? parseEntriesToConversation(latest.entries) : '';
  if (messageCount === session.messageCount && lastCharMessage === session.lastCharMessage) return;

  const updatedAt = new Date().toISOString();
  await tx
    .update(sessions)
    .set({
      updatedAt,
      data: { ...session, messageCount, lastCharMessage, updatedAt },
    })
    .where(eq(sessions.sessionId, sessionId));
};
