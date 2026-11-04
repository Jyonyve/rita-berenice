import { and, eq, inArray } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';
import { chatTurns, recapEditIntents } from '../db/schema.js';

export const getRecapEditIntent = async (sessionId: string, windowStart: number) => {
  const [intent] = await getDatabase()
    .select()
    .from(recapEditIntents)
    .where(and(eq(recapEditIntents.sessionId, sessionId), eq(recapEditIntents.windowStart, windowStart)));
  return intent;
};

export const getReadyRecapEditTurns = async (intent: typeof recapEditIntents.$inferSelect) => {
  const rows = await getDatabase()
    .select({ data: chatTurns.data })
    .from(chatTurns)
    .where(
      and(
        eq(chatTurns.sessionId, intent.sessionId),
        eq(chatTurns.userId, intent.userId),
        inArray(chatTurns.sequence, [
          intent.windowStart,
          intent.windowStart + 1,
          intent.windowStart + 2,
          intent.windowEnd,
        ]),
      ),
    );
  const turns = rows.map((row) => row.data).sort((a, b) => a.sequence - b.sequence);
  if (turns.length !== 4) return undefined;
  const filled = (value?: string) => Boolean(value?.trim() && value.trim() !== 'N/A');
  // Unedited neighbours may still be raw because their own finalization is pending/failed.
  if (turns.some((turn) => !filled(turn.summary) && !filled(turn.memoryChunk))) return undefined;
  for (const [id, rawVersion] of Object.entries(intent.editedSources)) {
    const turn = turns.find((turn) => turn.chatTurnId === id);
    if (!turn || Date.parse(turn.updatedAt) <= Date.parse(rawVersion)) return undefined;
  }
  return turns;
};
