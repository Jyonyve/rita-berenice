import type { QueryClient } from '@tanstack/react-query';

export const profileByIdQueryKey = (profileId: string) => ['profiles', 'detail', 'getProfile', profileId] as const;
export const profileBySessionQueryKey = (sessionId: string) =>
  ['profiles', 'detail', 'getProfileBySessionId', sessionId] as const;

export const invalidateStoredProfileQueries = async (
  queryClient: QueryClient,
  profileId: string,
  sessionId: string,
): Promise<void> => {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: profileByIdQueryKey(profileId) }),
    queryClient.invalidateQueries({ queryKey: profileBySessionQueryKey(sessionId) }),
    queryClient.invalidateQueries({ queryKey: ['profiles', 'list'] }),
  ]);
};
