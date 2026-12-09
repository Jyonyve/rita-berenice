/** Route a retry to the operation that failed, even when the list is already at its start. */
export const retryChatHistory = (
  syncFailed: boolean,
  reloadRecent: () => Promise<void>,
  loadOlder: () => Promise<void>,
) => (syncFailed ? reloadRecent() : loadOlder());
