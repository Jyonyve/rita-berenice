import { isDeepStrictEqual } from 'node:util';
import type { ChatTurn, ChatTurnCdo } from '@rita-berenice/shared/domain';

/**
 * A stored turn is not proof that finalization finished.
 *
 * The worker now writes the unenriched turn before enrichment runs, so the presence of a row in
 * `chat_turns` says only "the message survived". Treating that as completion would silently mark
 * every turn whose enrichment failed as done, and the user would never get the metadata back.
 * The sentinel is the shape `createBasicChatTurn` produces: empty summary and memory chunk.
 * `parseUtils` renders those as 'N/A' when building prompts, so both forms count as unenriched.
 */
export const isEnrichedChatTurn = (turn: ChatTurn): boolean => {
  const isFilled = (value?: string): boolean => {
    const trimmed = value?.trim();
    return Boolean(trimmed) && trimmed !== 'N/A';
  };
  return isFilled(turn.summary) || isFilled(turn.memoryChunk);
};

/** The server assigns message IDs and write timestamps, so those fields are not request identity. */
const matchesInputMessage = (
  stored: ChatTurn['request'],
  input: ChatTurnCdo['request'],
  ignoreTracker = false,
): boolean => {
  const storedBody: Partial<ChatTurn['request']> = { ...stored };
  const inputBody: Partial<ChatTurnCdo['request']> = { ...input };
  delete storedBody.messageId;
  delete storedBody.createdAt;
  delete storedBody.updatedAt;
  delete inputBody.messageId;
  delete inputBody.createdAt;
  delete inputBody.updatedAt;
  if (ignoreTracker) {
    delete storedBody.tracker;
    delete inputBody.tracker;
  }
  // JSONB normalizes object-key order when PostgreSQL stores the turn. Request identity is
  // structural, not serialization identity; arrays remain order-sensitive under this comparison.
  return isDeepStrictEqual(storedBody, inputBody);
};

export const matchesInput = (turn: ChatTurn, input: ChatTurnCdo): boolean =>
  turn.userId === input.userId &&
  turn.sessionId === input.sessionId &&
  matchesInputMessage(turn.request, input.request) &&
  // Tracker corrections are auxiliary output state and intentionally do not bump
  // the narrative source version used to decide whether enrichment remains valid.
  matchesInputMessage(turn.response, input.response, true);
