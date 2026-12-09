import { ApiError, type DocumentSourceRefs } from '@rita-berenice/shared/domain';

type OwnerScopedRow = { id: string; userId: string };
type SessionScopedRow = OwnerScopedRow & { sessionId: string };
type CharacterScopedRow = OwnerScopedRow & { characterId: string };

export interface DocumentBatchCurrentReferenceRows {
  character: { characterId: string; userId: string; data: { visibility?: string } } | undefined;
  profile: { profileId: string; userId: string; sessionId: string } | undefined;
  chat: Array<SessionScopedRow & CharacterScopedRow & { profileId: string }>;
  lore: Array<OwnerScopedRow & { sessionId: string | null; retrievalEnabled: boolean }>;
  history: Array<CharacterScopedRow & { userId: string }>;
  recap: Array<SessionScopedRow & CharacterScopedRow>;
  document: Array<SessionScopedRow & CharacterScopedRow & { status: string; retrievalEnabled: boolean }>;
}

export interface DocumentBatchReferenceValidationInput {
  parent: { userId: string; sessionId: string; characterId?: string };
  sourceRefs: DocumentSourceRefs;
  currentRows: DocumentBatchCurrentReferenceRows;
}

const conflict = (): never => {
  throw new ApiError(409, 'A source used by this document was deleted, moved, or is no longer accessible.');
};

const uniqueIds = (ids: string[]): Set<string> => new Set(ids);

const exactRows = <T extends { id: string }>(ids: string[], rows: T[]): T[] => {
  const expected = uniqueIds(ids);
  if (rows.length !== expected.size || rows.some((row) => !expected.delete(row.id)) || expected.size !== 0) conflict();
  return rows;
};

/** Validates only current existence and access. Legacy snapshots cannot prove historical content identity. */
export const assertDocumentBatchReferencesCurrent = ({
  parent,
  sourceRefs,
  currentRows,
}: DocumentBatchReferenceValidationInput): void => {
  const character = currentRows.character;
  const profile = currentRows.profile;
  if (character === undefined || profile === undefined) return conflict();
  if (character.userId !== parent.userId && character.data.visibility !== 'public') conflict();
  if (profile.userId !== parent.userId || profile.sessionId !== parent.sessionId) conflict();

  for (const row of exactRows(sourceRefs.chatTurnIds, currentRows.chat)) {
    if (
      row.userId !== parent.userId ||
      row.sessionId !== parent.sessionId ||
      row.characterId !== character.characterId ||
      row.profileId !== profile.profileId
    )
      conflict();
  }
  for (const row of exactRows(sourceRefs.loreIds, currentRows.lore)) {
    const sessionLore = row.sessionId !== null;
    if (
      !row.retrievalEnabled ||
      (sessionLore
        ? row.userId !== parent.userId || row.sessionId !== parent.sessionId
        : row.userId !== character.userId)
    )
      conflict();
  }
  for (const row of exactRows(sourceRefs.historyIds, currentRows.history)) {
    if (row.characterId !== character.characterId || row.userId !== character.userId) conflict();
  }
  for (const row of exactRows(sourceRefs.recapIds, currentRows.recap)) {
    if (row.sessionId !== parent.sessionId || row.characterId !== character.characterId || row.userId !== parent.userId)
      conflict();
  }
  for (const row of exactRows(sourceRefs.documentIds, currentRows.document)) {
    if (
      row.sessionId !== parent.sessionId ||
      row.characterId !== character.characterId ||
      row.userId !== parent.userId ||
      row.status !== 'approved' ||
      !row.retrievalEnabled
    )
      conflict();
  }
};
