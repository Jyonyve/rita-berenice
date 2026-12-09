import { buildSessionId } from '@rita-berenice/shared/util';

export const initializeNewChatAtomically = <T, TRequest extends { characterId: string }>(
  pendingSessionId: { current: string | undefined },
  request: TRequest,
  initialize: (input: TRequest & { sessionId: string }) => Promise<T>,
): Promise<T> => {
  pendingSessionId.current ??= buildSessionId(request.characterId);
  return initialize({ ...request, sessionId: pendingSessionId.current });
};
