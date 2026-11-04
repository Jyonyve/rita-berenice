import { and, eq, gte, lte, sql } from 'drizzle-orm';
import { METADATA_TYPES } from '@rita-berenice/shared/config';
import { getDatabase } from '../db/postgresClient.js';
import { recaps, memoryEmbeddings } from '../db/schema.js';

export const INVALIDATED_FACTUAL_RECAP_FLAG = 'source_turns_invalidated';
export const validFactualRecap = sql`not (coalesce(${recaps.data}->'flagList', '[]'::jsonb) ? ${INVALIDATED_FACTUAL_RECAP_FLAG})`;
type Transaction = Parameters<Parameters<ReturnType<typeof getDatabase>['transaction']>[0]>[0];

/** Preserve archival recap text, but immediately remove stale factual claims from retrieval. */
export const invalidateFactualRecaps = async (tx: Transaction, sessionId: string, start: number, end?: number) => {
  const rows = await tx
    .update(recaps)
    .set({
      data: sql`jsonb_set(${recaps.data}, '{flagList}', coalesce(${recaps.data}->'flagList', '[]'::jsonb) || jsonb_build_array(${INVALIDATED_FACTUAL_RECAP_FLAG}::text))`,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(recaps.sessionId, sessionId),
        eq(recaps.recapType, METADATA_TYPES.RECAP),
        sql`not (coalesce(${recaps.data}->'flagList', '[]'::jsonb) ? 'rofan_episode')`,
        gte(recaps.turnEnd, start),
        end === undefined ? undefined : lte(recaps.turnStart, end),
        validFactualRecap,
      ),
    )
    .returning({ recapId: recaps.recapId });
  for (const row of rows)
    await tx
      .update(memoryEmbeddings)
      .set({ active: false })
      .where(and(eq(memoryEmbeddings.sourceType, 'recap'), eq(memoryEmbeddings.sourceId, row.recapId)));
};
