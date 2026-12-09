export type GenerationLockManager = Pick<LockManager, 'request'>;

export const withGenerationLock = async <T>(
  locks: GenerationLockManager | undefined,
  name: string,
  action: (waited: boolean) => T,
  onUnavailable: () => void,
): Promise<T | undefined> => {
  if (!locks) {
    onUnavailable();
    return undefined;
  }
  const immediate = await locks.request(name, { ifAvailable: true }, (lock) =>
    lock ? { acquired: true as const, value: action(false) } : { acquired: false as const },
  );
  if (immediate.acquired) return immediate.value;
  return locks.request(name, () => action(true));
};
