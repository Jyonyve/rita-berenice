import type { DisplayTurn } from '@rita-berenice/shared/domain';
import { openDB, type IDBPDatabase } from 'idb';

const STORE_NAME = 'messages';
const databases = new Map<string, Promise<IDBPDatabase>>();
const epochs = new Map<string, number>();

const epochFor = (userId: string) => epochs.get(userId) ?? 0;

export const initDB = (userId: string): Promise<IDBPDatabase> => {
  if (!userId) return Promise.reject(new Error('A cache owner is required.'));
  let pending = databases.get(userId);
  if (!pending) {
    // Legacy, unscoped ChatTurnDB is intentionally never read.
    pending = openDB(`ChatTurnDB:${encodeURIComponent(userId)}`, 1, {
      upgrade(db) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: ['sessionId', 'sequence'] });
        store.createIndex('by-session', 'sessionId');
      },
    });
    databases.set(userId, pending);
    void pending.catch(() => {
      if (databases.get(userId) === pending) databases.delete(userId);
    });
  }
  return pending;
};

export const loadAllCachedMessagesForSession = async (userId: string, sessionId: string): Promise<DisplayTurn[]> => {
  const epoch = epochFor(userId);
  const db = await initDB(userId);
  const rows = (await db.getAllFromIndex(STORE_NAME, 'by-session', sessionId)) as DisplayTurn[];
  return epoch === epochFor(userId)
    ? rows.filter((row) => row.userId === userId).sort((a, b) => b.sequence - a.sequence)
    : [];
};

export const getCachedMessages = async (
  userId: string,
  sessionId: string,
  beforeSequence: number,
  batchSize: number,
): Promise<DisplayTurn[]> =>
  (await loadAllCachedMessagesForSession(userId, sessionId))
    .filter((row) => row.sequence < beforeSequence)
    .slice(0, batchSize);

export const saveMessagesToCache = async (userId: string, messages: DisplayTurn[]): Promise<void> => {
  if (!messages.length) return;
  const epoch = epochFor(userId);
  const db = await initDB(userId);
  if (epoch !== epochFor(userId)) return;
  const tx = db.transaction(STORE_NAME, 'readwrite');
  await Promise.all([...messages.filter((row) => row.userId === userId).map((row) => tx.store.put(row)), tx.done]);
};

// A full server snapshot replaces the cached session in one transaction, including
// the empty snapshot. A deleted turn therefore cannot return on the next visit.
export const replaceSessionCache = async (
  userId: string,
  sessionId: string,
  messages: DisplayTurn[],
): Promise<void> => {
  const epoch = epochFor(userId);
  const db = await initDB(userId);
  if (epoch !== epochFor(userId)) return;
  const tx = db.transaction(STORE_NAME, 'readwrite');
  let cursor = await tx.store.index('by-session').openCursor(IDBKeyRange.only(sessionId));
  while (cursor) {
    await cursor.delete();
    cursor = await cursor.continue();
  }
  await Promise.all([
    ...messages.filter((row) => row.userId === userId && row.sessionId === sessionId).map((row) => tx.store.put(row)),
    tx.done,
  ]);
};

export const clearSessionCache = (userId: string, sessionId: string): Promise<void> =>
  replaceSessionCache(userId, sessionId, []);

export const clearUserChatCache = async (userId: string): Promise<void> => {
  epochs.set(userId, epochFor(userId) + 1);
  if (typeof indexedDB === 'undefined') return;
  const db = await initDB(userId);
  await db.clear(STORE_NAME);
};
