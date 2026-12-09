export type SessionQueryView = 'loading' | 'error' | 'ready';

export const resolveSessionQueryView = (input: {
  isLoading: boolean;
  isError: boolean;
  hasSession: boolean;
}): SessionQueryView => {
  if (input.isError) return 'error';
  if (input.isLoading || !input.hasSession) return 'loading';
  return 'ready';
};
