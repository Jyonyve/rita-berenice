import { getTrackerPreset } from '@rita-berenice/shared/config';
import { ApiError, ChatMessage, ChatTurn } from '@rita-berenice/shared/domain';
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
