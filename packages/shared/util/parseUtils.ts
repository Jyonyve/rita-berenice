import { ChatMessageType, ChatTurn, ChatTurnMetadata } from '../domain/chat/chat.type.js';
import { DEFAULT_EMOTION, NA } from '../config/index.js';
import { buildCharacterId } from './buildIdUtils.js';

export const convertStringToArray = (input: string): string[] => {
  if (!input || typeof input !== 'string') {
    return [];
  }
  return input.split(',').map((item) => item.trim());
};

export const convertArrayToString = (arr: string[]): string => {
  return arr && arr.length > 0 ? arr.join(',') : '';
};

export const parseChatTurnToMetadata = (turn: ChatTurn): ChatTurnMetadata => {
  const jsonStringifyOrEmpty = (obj: any): string => {
    try {
      return obj && Array.isArray(obj) ? JSON.stringify(obj) : '[]';
    } catch {
      return '[]';
    }
  };

  return {
    // Core metadata
    sessionId: turn.sessionId,
    sequence: turn.sequence,
    chatTurnId: turn.chatTurnId,
    createdAt: turn.createdAt,
    updatedAt: turn.updatedAt,
    type: turn.type,
    characterId: turn.characterId,
    userId: turn.userId,
    profileId: turn.profileId,
    requestJson: JSON.stringify(turn.request),
    responseJson: JSON.stringify(turn.response),

    // Enriched metadata (flattened for the vector store)
    summary: turn.summary || NA,

    // Flattened emotion objects
    userEmotionPrimary: turn.userEmotion?.primary || DEFAULT_EMOTION,
    userEmotionIntensity: turn.userEmotion?.intensity || 0.5,

    characterEmotionPrimary: turn.characterEmotion?.primary || DEFAULT_EMOTION,
    characterEmotionIntensity: turn.characterEmotion?.intensity || 0.5,

    // Other fields
    dialogueAct: turn.dialogueAct || NA,
    memoryChunk: turn.memoryChunk || NA,

    // Complex objects as JSON strings
    loreReferenceList: jsonStringifyOrEmpty(turn.loreReferenceList),
    historyReferenceList: jsonStringifyOrEmpty(turn.historyReferenceList),
  };
};

/**
 * Parses the canonical session grammar `characterName_variant_uuid` into its components.
 *
 * Syntax only: this never checks that the session, character, or owner exists. The database record
 * remains authoritative for existence and ownership. `characterName` and `variant` are single
 * tokens; `uuid` absorbs every remaining token so a legacy underscore-containing uuid tail is not
 * truncated. See the shared ID builder contracts.
 */
export const parseSessionId = (
  sessionId: string,
): { charName: string; variant: string; uuid: string; characterId: string } => {
  const parts = sessionId.split('_');
  // New generated character IDs use an eight-character nanoid variant. Read the session nanoid
  // and that known variant from the right so underscore-containing names remain intact.
  if (parts.length >= 4 && /^[0-9A-Za-z]{8}$/.test(parts.at(-1) ?? '') && /^[0-9A-Za-z]{8}$/.test(parts.at(-2) ?? '')) {
    const characterId = parts.slice(0, -1).join('_');
    const charName = parts.slice(0, -2).join('_');
    const variant = parts.at(-2)!;
    return { charName, variant, uuid: parts.at(-1)!, characterId };
  }

  // Legacy sessions keep the historical three-token prefix; do not reinterpret stored IDs.
  if (parts.length < 3) {
    throw new Error(`Invalid session ID format: ${sessionId}`);
  }
  const [charName, variant] = parts;
  const uuid = parts.slice(2).join('_');
  if (!charName || !variant || !uuid) {
    throw new Error(`Invalid session ID format: ${sessionId}`);
  }
  return { charName, variant, uuid, characterId: buildCharacterId(charName, variant) };
};

/**
 * Parses the canonical message grammar `sessionId_sequence_messageType`.
 *
 * The session prefix itself contains `_`, so the fixed suffix and sequence are read from the right;
 * this also keeps legacy single-token session prefixes working. `sequence` must be a nonnegative
 * safe integer and `type` must be exactly `request` or `response`. Syntax only: no ownership or
 * existence check is performed. See the shared ID builder contracts.
 */
export const parseMessageId = (
  messageId: string,
): { sessionId: string; sequence: number; type: ChatMessageType; index?: number } => {
  const parts = messageId.split('_');
  if (parts.length < 3) {
    throw new Error(`Invalid message ID format: ${messageId}`);
  }

  const type = parts[parts.length - 1] as ChatMessageType;
  const sequenceToken = parts[parts.length - 2] ?? '';
  const sessionId = parts.slice(0, -2).join('_');

  if ((type !== 'request' && type !== 'response') || !/^\d+$/.test(sequenceToken) || sessionId.length === 0) {
    throw new Error(`Invalid message ID format: ${messageId}`);
  }

  const sequence = Number(sequenceToken);
  if (!Number.isSafeInteger(sequence)) {
    throw new Error(`Invalid message ID format: ${messageId}`);
  }

  return { sessionId, sequence, type };
};

/**
 * Parses the canonical profile grammar `sessionId_userId`.
 *
 * The session prefix is exactly three tokens; every remaining token belongs to the user id, so an
 * underscore-containing user id is preserved instead of truncated. Syntax only: no ownership or
 * existence check is performed. See the shared ID builder contracts.
 */
export const parseProfileId = (profileId: string): { sessionId: string; userId: string } => {
  const parts = profileId.split('_');
  for (let boundary = 4; boundary < parts.length - 1; boundary += 1) {
    if (!/^[0-9A-Za-z]{8}$/.test(parts[boundary - 2] ?? '') || !/^[0-9A-Za-z]{8}$/.test(parts[boundary - 1] ?? '')) {
      continue;
    }
    const sessionId = parts.slice(0, boundary).join('_');
    try {
      parseSessionId(sessionId);
      const userId = parts.slice(boundary).join('_');
      if (userId) return { sessionId, userId };
    } catch {
      // Continue until a complete session prefix is found; legacy IDs use the fixed prefix below.
    }
  }
  if (parts.length < 4) {
    throw new Error(
      `Invalid profile ID format: Expected at least 4 parts, but got ${parts.length} for ID "${profileId}"`,
    );
  }

  const sessionId = parts.slice(0, 3).join('_');
  const userId = parts.slice(3).join('_');
  if (!sessionId || !userId) {
    throw new Error(`Invalid profile ID format: Expected a session prefix and user id for ID "${profileId}"`);
  }

  return { sessionId, userId };
};
