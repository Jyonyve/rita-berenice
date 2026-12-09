import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { buildSessionId } from '@rita-berenice/shared/util';
import { closeDatabase, getDatabase } from '../db/postgresClient.js';
import { characters, profiles, sessions, tempChatTurns, users } from '../db/schema.js';
import { characterStore } from './characterStore.js';
import { sessionStore } from './sessionStore.js';
import { userStore } from './userStore.js';
import { assertDisposableReviewDatabase } from '../util/reviewTestDatabase.js';

const hasReviewDatabase = Boolean(process.env.DATABASE_URL && process.env.REVIEW_TEST_PORT);
if (hasReviewDatabase) assertDisposableReviewDatabase('session initialization integration suite');
const db = hasReviewDatabase ? getDatabase() : undefined;

after(async () => {
  if (hasReviewDatabase) await closeDatabase();
});

test(
  'new session initialization rolls back every stage and same-ID retry creates one complete session',
  {
    skip: !hasReviewDatabase,
  },
  async () => {
    assert.ok(db);
    const fixtureId = randomUUID().replaceAll('-', '');
    const userId = `review-init-${fixtureId}`;
    const characterId = `review_init_${fixtureId}`;
    const sessionIds: string[] = [];
    try {
      await userStore.storeUser({ userId, email: `${fixtureId}@review.invalid` });
      await characterStore.storeCharacter({
        userId,
        name: 'Underscore_Character',
        showName: 'Underscore Character',
        gender: 'other',
        title: '',
        contact: '',
        description: '',
        worldIntroduction: '',
        instruction: '',
        worldLoreId: '',
        firstMessage: 'A fixture greeting.',
      });
      const storedCharacter = (
        await db.select({ id: characters.characterId }).from(characters).where(eq(characters.userId, userId))
      )[0];
      assert.ok(storedCharacter);
      const actualCharacterId = storedCharacter.id;

      for (const failAt of ['session', 'profile', 'first-turn'] as const) {
        const sessionId = buildSessionId(actualCharacterId);
        sessionIds.push(sessionId);
        const input = {
          sessionId,
          userId,
          characterId: actualCharacterId,
          characterName: 'Underscore Character',
          firstCharMessage: 'A fixture greeting.',
          title: 'Atomic fixture',
          contentPolicy: 'general' as const,
          profileData: { description: '', gender: 'other' as const, name: 'Fixture', showName: 'Fixture', title: '' },
        };

        await assert.rejects(
          sessionStore.initializeNewSession(input, {
            afterStage: async (stage) => {
              if (stage === failAt) throw new Error(`injected ${stage} failure`);
            },
          }),
          new RegExp(`injected ${failAt} failure`),
        );
        assert.equal((await db.select().from(sessions).where(eq(sessions.sessionId, sessionId))).length, 0);
        assert.equal((await db.select().from(profiles).where(eq(profiles.sessionId, sessionId))).length, 0);
        assert.equal((await db.select().from(tempChatTurns).where(eq(tempChatTurns.sessionId, sessionId))).length, 0);

        const created = await sessionStore.initializeNewSession(input);
        const retried = await sessionStore.initializeNewSession(input);
        assert.deepEqual(retried, created);
        assert.equal((await db.select().from(sessions).where(eq(sessions.sessionId, sessionId))).length, 1);
        assert.equal((await db.select().from(profiles).where(eq(profiles.sessionId, sessionId))).length, 1);
        assert.equal((await db.select().from(tempChatTurns).where(eq(tempChatTurns.sessionId, sessionId))).length, 1);
      }
    } finally {
      if (sessionIds.length) {
        await db.delete(tempChatTurns).where(eq(tempChatTurns.userId, userId));
        await db.delete(profiles).where(eq(profiles.userId, userId));
        await db.delete(sessions).where(eq(sessions.userId, userId));
      }
      await db.delete(characters).where(eq(characters.userId, userId));
      await db.delete(users).where(eq(users.userId, userId));
    }
  },
);
