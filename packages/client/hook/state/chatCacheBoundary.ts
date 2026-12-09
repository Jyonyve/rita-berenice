/** Server-acknowledged state is authoritative; a local cache failure must not reject that operation. */
export const applyServerConfirmedChange = async (
  applyState: () => void,
  persistCache: () => Promise<unknown>,
): Promise<void> => {
  applyState();
  try {
    await persistCache();
  } catch {
    // The next server snapshot rebuilds this best-effort cache.
  }
};
