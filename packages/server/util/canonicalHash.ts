import { createHash } from 'node:crypto';
import type { ChatTurn, RecapInfo } from '@rita-berenice/shared/domain';

/** JSON object key order is transport detail; array order and values are evidence. */
export const canonicalJson = (value: unknown): string => {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input !== null && typeof input === 'object') {
      return Object.fromEntries(
        Object.entries(input)
          .filter(([, item]) => item !== undefined)
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .map(([key, item]) => [key, normalize(item)]),
      );
    }
    return input;
  };
  return JSON.stringify(normalize(value) ?? null);
};

export const canonicalHash = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');

export const hashRecapPredecessor = (recap: RecapInfo | undefined): string | undefined =>
  recap ? canonicalHash(recap) : undefined;

export const hashRecapAssessmentSourceTurns = (turns: ChatTurn[]): string =>
  canonicalHash(recapAssessmentSourceProjection(turns));

export const recapAssessmentSourceProjection = (turns: ChatTurn[]): unknown[] =>
  [...turns]
    .sort((left, right) => left.sequence - right.sequence)
    .map((turn) => ({
      chatTurnId: turn.chatTurnId,
      sessionId: turn.sessionId,
      userId: turn.userId,
      characterId: turn.characterId,
      profileId: turn.profileId,
      sequence: turn.sequence,
      updatedAt: turn.updatedAt,
      request: turn.request,
      response: turn.response,
      relationshipShiftList: turn.relationshipShiftList,
      flagList: turn.flagList,
    }));

export const hashRecapAssessmentNarrativeSourceTurns = (turns: ChatTurn[]): string =>
  canonicalHash(
    recapAssessmentSourceProjection(turns).map((turn) => {
      const value = turn as Record<string, unknown>;
      const response = value.response as Record<string, unknown>;
      const { tracker: _tracker, ...narrativeResponse } = response;
      return { ...value, response: narrativeResponse };
    }),
  );
