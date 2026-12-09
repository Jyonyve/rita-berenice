import type { DisplayTurn } from '@rita-berenice/shared/domain';
import { openDB, type IDBPDatabase } from 'idb';

const STORE_NAME = 'messages';
const databases = new Map<string, Promise<IDBPDatabase>>();
const epochs = new Map<string, number>();

const epochFor = (userId: string) => epochs.get(userId) ?? 0;
export const chatCacheDatabaseName = (userId: string) => `ChatTurnDB:${encodeURIComponent(userId)}`;

export const initDB = (userId: string): Promise<IDBPDatabase> => {
  if (!userId) return Promise.reject(new Error('A cache owner is required.'));
  let pending = databases.get(userId);
  if (!pending) {
    // Legacy, unscoped ChatTurnDB is intentionally never read.
    pending = openDB(chatCacheDatabaseName(userId), 1, {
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
  const rows: DisplayTurn[] = [];
  let cursor = await db
    .transaction(STORE_NAME)
    .store.openCursor(IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]), 'prev');
  while (cursor && rows.length < 20) {
    if (cursor.value.userId === userId) rows.push(cursor.value as DisplayTurn);
    cursor = await cursor.continue();
  }
  return epoch === epochFor(userId)
    ? rows.filter((row) => row.userId === userId).sort((a, b) => b.sequence - a.sequence)
    : [];
};

export const syncRecentCache = async (userId: string, sessionId: string, messages: DisplayTurn[]): Promise<void> => {
  const epoch = epochFor(userId);
  const db = await initDB(userId);
  if (epoch !== epochFor(userId)) return;
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const valid = messages.filter((row) => row.userId === userId && row.sessionId === sessionId);
  const bySequence = new Map(valid.map((row) => [row.sequence, row]));
  const floor = valid.length < 20 ? 0 : (valid[0]?.sequence ?? 0);
  let cursor = await tx.store.openCursor(
    IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]),
    'prev',
  );
  let count = 0;
  while (cursor) {
    const row = cursor.value as DisplayTurn;
    const next = bySequence.get(row.sequence);
    if (++count > 100 || row.userId !== userId || (row.sequence >= floor && !next)) await cursor.delete();
    else if (next && JSON.stringify(row) !== JSON.stringify(next)) await cursor.update(next);
    if (next) bySequence.delete(row.sequence);
    cursor = await cursor.continue();
  }
  for (const row of bySequence.values()) await tx.store.put(row);
  cursor = await tx.store.openCursor(IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]), 'prev');
  count = 0;
  while (cursor) {
    if (++count > 100) await cursor.delete();
    cursor = await cursor.continue();
  }
  await tx.done;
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
  for (const row of messages.filter((row) => row.userId === userId)) await tx.store.put(row);
  for (const sessionId of new Set(messages.filter((row) => row.userId === userId).map((row) => row.sessionId))) {
    let cursor = await tx.store.openCursor(
      IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]),
      'prev',
    );
    let count = 0;
    while (cursor) {
      if (++count > 100) await cursor.delete();
      cursor = await cursor.continue();
    }
  }
  await tx.done;
};

export const deleteCachedTail = async (userId: string, sessionId: string, fromSequence: number): Promise<void> => {
  const epoch = epochFor(userId);
  const db = await initDB(userId);
  if (epoch !== epochFor(userId)) return;
  const tx = db.transaction(STORE_NAME, 'readwrite');
  let cursor = await tx.store.openCursor(
    IDBKeyRange.bound([sessionId, fromSequence], [sessionId, Number.MAX_SAFE_INTEGER]),
  );
  while (cursor) {
    await cursor.delete();
    cursor = await cursor.continue();
  }
  await tx.done;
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
