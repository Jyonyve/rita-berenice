import { and, desc, eq } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';
import { recaps, sessions } from '../db/schema.js';
import { ApiError, rofanSummaryInfoSchema } from '@rita-berenice/shared/domain';
export const getRofanSummaries = async (sessionId: string, userId: string) => {
  const session = await getDatabase().query.sessions.findFirst({
    where: and(eq(sessions.sessionId, sessionId), eq(sessions.userId, userId)),
  });
  if (!session) throw new ApiError(403, 'Session is not owned by this user.');
  const rows = await getDatabase()
    .select()
    .from(recaps)
    .where(and(eq(recaps.sessionId, sessionId), eq(recaps.userId, userId), eq(recaps.recapType, 'summary')))
    .orderBy(desc(recaps.turnStart), desc(recaps.turnEnd), desc(recaps.recapId));
  return rows
    .map((row) => rofanSummaryInfoSchema.parse(row.data))
    .sort(
      (a, b) =>
        b.turnStart - a.turnStart ||
        b.turnEnd - a.turnEnd ||
        (BigInt(a.summarySource.episodeId) < BigInt(b.summarySource.episodeId) ? 1 : -1),
    );
};
