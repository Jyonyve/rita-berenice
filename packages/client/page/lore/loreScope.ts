import { LoreInfo, RecapInfo } from '@rita-berenice/shared/domain';

export const formatSummaryTurnScope = (
  summary: Pick<RecapInfo, 'type' | 'turnStart' | 'turnEnd'>,
  labels: { stateAt: string; evaluation: string; turns: string },
): string =>
  summary.type === 'relationship'
    ? `${labels.stateAt} ${summary.turnEnd} · ${labels.evaluation} ${summary.turnStart}–${summary.turnEnd}`
    : `${labels.turns} ${summary.turnStart}–${summary.turnEnd}`;

export const filterLoreByScope = (lores: LoreInfo[], sessionId?: string): LoreInfo[] =>
  lores.filter((lore) => (sessionId ? lore.sessionId === sessionId : !lore.sessionId));

export const syncEditingLoreRetrievalPreference = (
  editingLore: LoreInfo | undefined,
  updatedLore: LoreInfo,
): LoreInfo | undefined =>
  editingLore?.loreId === updatedLore.loreId
    ? {
        ...editingLore,
        retrievalEnabled: updatedLore.retrievalEnabled,
        updatedAt: updatedLore.updatedAt,
      }
    : editingLore;
