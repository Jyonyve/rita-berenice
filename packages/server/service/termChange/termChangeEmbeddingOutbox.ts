import type { Metadata } from '@rita-berenice/shared/api';
import type { ChatTurn } from '@rita-berenice/shared/domain';
import { chatTurnToMetadata } from '@rita-berenice/shared/util';
import { chatTurnToDocument } from '../../util/documentUtils.js';

export interface TermChangeEmbeddingOutboxEntry {
  sourceType: 'chat' | 'recap';
  sourceId: string;
  expectedSourceUpdatedAt: string;
  userId: string;
  characterId: string;
  sessionId: string;
  content: string;
  metadata: Metadata;
}

/** Build an intent from the row returned by the fenced chat-turn UPDATE, never from the stale index row. */
export const chatTurnOutboxEntry = (row: {
  chatTurnId: string;
  sessionId: string;
  userId: string;
  characterId: string;
  updatedAt: string;
  data: ChatTurn;
}): TermChangeEmbeddingOutboxEntry => ({
  sourceType: 'chat',
  sourceId: row.chatTurnId,
  expectedSourceUpdatedAt: row.updatedAt,
  userId: row.userId,
  characterId: row.characterId,
  sessionId: row.sessionId,
  content: chatTurnToDocument(row.data),
  metadata: chatTurnToMetadata(row.data) as unknown as Metadata,
});

/** This is the JSONB record written in the same transaction as the source corrections. */
export const createTermChangeRunInput = (input: {
  planId: string;
  requestedBy: string;
  request: unknown;
  groups: Record<string, number>;
  indexRebuilds: unknown[];
  reembeds: readonly TermChangeEmbeddingOutboxEntry[];
}) => ({
  planId: input.planId,
  requestedBy: input.requestedBy,
  request: input.request,
  groups: input.groups,
  indexRebuilds: input.indexRebuilds,
  reembeds: [...input.reembeds],
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Validate the JSONB outbox stored in the same transaction as the corrected source row. */
export const readTermChangeEmbeddingOutbox = (
  runInput: unknown,
): { entries: TermChangeEmbeddingOutboxEntry[]; problems: string[] } => {
  const raw = (runInput as { reembeds?: unknown } | null | undefined)?.reembeds;
  if (raw === undefined) return { entries: [], problems: [] };
  if (!Array.isArray(raw)) return { entries: [], problems: ['reembeds must be an array'] };

  const entries: TermChangeEmbeddingOutboxEntry[] = [];
  const problems: string[] = [];
  raw.forEach((value, index) => {
    if (!isRecord(value)) {
      problems.push(`reembeds[${index}] must be an object`);
      return;
    }
    const { sourceType, sourceId, expectedSourceUpdatedAt, userId, characterId, sessionId, content, metadata } = value;
    if (
      (sourceType !== 'chat' && sourceType !== 'recap') ||
      typeof sourceId !== 'string' ||
      !sourceId ||
      typeof expectedSourceUpdatedAt !== 'string' ||
      !expectedSourceUpdatedAt ||
      typeof userId !== 'string' ||
      !userId ||
      typeof characterId !== 'string' ||
      !characterId ||
      typeof sessionId !== 'string' ||
      typeof content !== 'string' ||
      !isRecord(metadata) ||
      !Object.values(metadata).every((item) => item === null || ['string', 'number', 'boolean'].includes(typeof item))
    ) {
      problems.push(`reembeds[${index}] does not satisfy the source/version/owner/content contract`);
      return;
    }
    entries.push({
      sourceType,
      sourceId,
      expectedSourceUpdatedAt,
      userId,
      characterId,
      sessionId,
      content,
      metadata: metadata as Metadata,
    });
  });
  return { entries, problems };
};

/** Sequential, at-least-once enqueue; enqueue implementations must use stable source/version/content IDs. */
export const enqueueTermChangeEmbeddingOutbox = async (
  entries: readonly TermChangeEmbeddingOutboxEntry[],
  enqueue: (entry: TermChangeEmbeddingOutboxEntry) => Promise<unknown>,
): Promise<string[]> => {
  const queued: string[] = [];
  for (const entry of entries) {
    const result = await enqueue(entry);
    // Some recap kinds are intentionally ineligible for embedding and the production enqueue
    // function returns undefined for them; do not report those as queued work.
    if (result !== undefined) queued.push(entry.sourceId);
  }
  return queued;
};
