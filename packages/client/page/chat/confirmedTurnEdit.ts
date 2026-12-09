import type { DisplayTurn } from '@rita-berenice/shared/domain';

/** Applies a server-confirmed edit and its authoritative CAS revision to the local turn. */
export const applyConfirmedTurnEdit = (
  turn: DisplayTurn,
  request: DisplayTurn['request'],
  response: DisplayTurn['response'],
  updatedAt: string,
): DisplayTurn => ({ ...turn, request, response, updatedAt });
