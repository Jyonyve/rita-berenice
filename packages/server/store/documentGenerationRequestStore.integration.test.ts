import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { closeDatabase, getDatabase } from '../db/postgresClient.js';
import { users, characters, sessions } from '../db/schema.js';
import { documentGenerationRequestStore } from './documentGenerationRequestStore.js';

const url = process.env.DOCUMENT_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  assert.ok(['localhost', '127.0.0.1'].includes(parsed.hostname));
  assert.equal(parsed.port, '25432');
  assert.match(parsed.pathname, /^\/review_test_[a-f0-9]{32}$/u);
  process.env.DATABASE_URL = url;
}
const id = `synthetic-${randomUUID()}`;
after(async () => {
  if (!url) return;
  await getDatabase().delete(users).where(eq(users.userId, id));
  await closeDatabase();
});

test('concurrent retries share an operation and saved output survives a replay', { skip: !url }, async () => {
  const db = getDatabase();
  const now = new Date().toISOString();
  await db.insert(users).values({
    userId: id,
    email: `${id}@example.invalid`,
    showName: id,
    data: {} as never,
    createdAt: now,
    updatedAt: now,
  });
  await db
    .insert(characters)
    .values({ characterId: id, userId: id, showName: id, data: {} as never, createdAt: now, updatedAt: now });
  await db.insert(sessions).values({
    sessionId: id,
    userId: id,
    characterId: id,
    profileId: '',
    status: 'active',
    data: {} as never,
    createdAt: now,
    updatedAt: now,
  });
  const input = {
    requestKey: id,
    userId: id,
    sessionId: id,
    characterId: id,
    clientRequestId: id,
    inputFingerprint: 'fingerprint',
  };
  const results = await Promise.all([
    documentGenerationRequestStore.begin(input),
    documentGenerationRequestStore.begin(input),
  ]);
  assert.equal(results[0].requestKey, results[1].requestKey);
  await assert.rejects(documentGenerationRequestStore.begin({ ...input, inputFingerprint: 'different' }));
  await documentGenerationRequestStore.markProviderStarted(id, {});
  await documentGenerationRequestStore.saveModelOutput(id, '{"title":"synthetic"}');
  const replay = await documentGenerationRequestStore.begin(input);
  assert.equal(replay.status, 'response_saved');
  assert.equal(replay.rawModelOutput, '{"title":"synthetic"}');
});
