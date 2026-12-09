import { getTrackerPreset } from '@rita-berenice/shared/config';
import { ApiError, ChatMessage, ChatTurn, ConversationTracker, TempChatTurn } from '@rita-berenice/shared/domain';
import { serializeChatEntries, validateTrackerValues } from '@rita-berenice/shared/util';

export const hasUnchangedNarrativeEntries = (
  stored: Pick<ChatTurn, 'request' | 'response'>,
  updates: Partial<Pick<ChatTurn, 'request' | 'response'>>,
): boolean =>
  (!updates.request ||
    serializeChatEntries(stored.request.entries, 'quoted-dialogue') ===
      serializeChatEntries(updates.request.entries, 'quoted-dialogue')) &&
  (!updates.response ||
    serializeChatEntries(stored.response.entries, 'quoted-dialogue') ===
      serializeChatEntries(updates.response.entries, 'quoted-dialogue'));

/** Keep the server-authored preset reference and identities; accept only a valid value correction. */
export const preserveTrackerAfterEdit = (stored: ChatMessage, incoming: ChatMessage): ChatMessage['tracker'] => {
  const tracker = stored.tracker;
  if (!tracker) {
    if (incoming.tracker) throw new ApiError(400, 'A tracker cannot be added through response editing.');
    return undefined;
  }
  if (!incoming.tracker || incoming.tracker.values === undefined) return tracker;

  const definition = getTrackerPreset(tracker.preset.id, tracker.preset.version);
  if (!definition || definition.version !== tracker.preset.version)
    throw new ApiError(409, 'This tracker preset version is unavailable. Reload the conversation.');
  if (!validateTrackerValues(definition, incoming.tracker.values))
    throw new ApiError(400, 'Tracker values do not match the selected preset.');

  return {
    ...tracker,
    status: 'complete',
    values: incoming.tracker.values,
  };
};

/** Reconstruct only the unavailable reference from the uniquely matching historical candidate. */
export const findHistoricalTrackerRepairReference = (
  stored: ChatTurn,
  temp: TempChatTurn | undefined,
  activePresetId: string | undefined,
): ConversationTracker | undefined => {
  const generationId = stored.response.generationId;
  if (
    stored.response.tracker ||
    !activePresetId ||
    !generationId ||
    !temp ||
    temp.sessionId !== stored.sessionId ||
    temp.userId !== stored.userId ||
    temp.sequence !== stored.sequence
  )
    return undefined;

  const matches = temp.chatTurnSets.filter(
    (set) =>
      set.response.generationId === generationId && set.response.continuationId === stored.response.continuationId,
  );
  if (matches.length !== 1) return undefined;

  const candidate = matches[0]!.response.tracker;
  const presetId = candidate?.preset?.id;
  const presetVersion = candidate?.preset?.version;
  if (
    typeof presetId !== 'string' ||
    !presetId ||
    presetId !== activePresetId ||
    typeof presetVersion !== 'string' ||
    !presetVersion
  )
    return undefined;
  const definition = getTrackerPreset(presetId, presetVersion);
  if (!definition || definition.version !== presetVersion) return undefined;

  return {
    preset: { id: definition.id, name: definition.name, version: definition.version },
    characterName: candidate.characterName,
    userName: candidate.userName,
    status: 'unavailable',
    ...((candidate.status === 'complete' || candidate.status === 'unavailable') &&
    validateTrackerValues(definition, candidate.values)
      ? { values: candidate.values }
      : {}),
  };
};
