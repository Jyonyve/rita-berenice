import type { SessionContentPolicy } from '@rita-berenice/shared/domain';

export type NewChatSessionRequest = {
  userId: string;
  characterId: string;
  firstCharMessage: string;
  contentPolicy: SessionContentPolicy;
  title: string;
};

export const createNewChatSession = <T>(
  request: NewChatSessionRequest,
  createSession: (input: NewChatSessionRequest) => Promise<T>,
): Promise<T> => createSession({ ...request, title: request.title.trim() });
