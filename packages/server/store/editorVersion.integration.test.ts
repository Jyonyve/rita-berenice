import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { createBasicCharacterInfo, createBasicProfileInfo } from '@rita-berenice/shared/util';
import { getDatabase, closeDatabase } from '../db/postgresClient.js';
import { characters, profiles, sessions, users } from '../db/schema.js';
import { assertDisposableReviewDatabase } from '../util/reviewTestDatabase.js';
import { characterStore } from './characterStore.js';
import { profileStore } from './profileStore.js';
import { userStore } from './userStore.js';
import type { Request, RequestHandler, Response } from 'express';
import profileRoutes from '../route/profile.routes.js';
import { sessionStore } from './sessionStore.js';
import { ApiError } from '@rita-berenice/shared/domain';
import type { SessionInfo } from '@rita-berenice/shared/domain';

const enabled = !!(process.env.DATABASE_URL && process.env.REVIEW_TEST_PORT);
if (enabled) assertDisposableReviewDatabase('editor version integration');
const originalFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = async () => {
    throw new Error('Unexpected provider access in synthetic test');
  };
});
after(async () => {
  globalThis.fetch = originalFetch;
  if (enabled) await closeDatabase();
});

test(
  'editor versions protect legacy rows, concurrent tabs, ownership and deleted records',
  { skip: !enabled },
  async () => {
    const db = getDatabase();
    const id = randomUUID().replaceAll('-', '');
    const userId = `version-${id}`;
    const character = {
      ...createBasicCharacterInfo({
        userId,
        name: 'version',
        showName: 'Version',
        gender: 'other',
        title: '',
        contact: '',
        description: '',
        worldIntroduction: '',
        instruction: '',
        worldLoreId: '',
        firstMessage: '',
      }),
      characterId: `version_${id}`,
    };
    const profile = {
      ...createBasicProfileInfo({
        userId,
        sessionId: `session_${id}`,
        name: 'version',
        showName: 'Version',
        gender: 'other',
        title: '',
        description: '',
      }),
      profileId: `profile_${id}`,
    };
    try {
      await userStore.storeUser({ userId, email: `${id}@review.invalid` });
      await characterStore.storeCharacter(character, 'create');
      await db.insert(sessions).values({
        sessionId: profile.sessionId,
        userId,
        characterId: character.characterId,
        profileId: profile.profileId,
        status: 'active',
        data: {
          sessionId: profile.sessionId,
          userId,
          characterId: character.characterId,
          profileId: profile.profileId,
        } as SessionInfo,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt,
      });
      await profileStore.storeProfile(profile, 'create');
      // A legacy DB timestamp can have microseconds and disagree with JSON.
      const old = '2099-01-01T00:00:00.123456Z';
      await db.update(characters).set({ updatedAt: old }).where(eq(characters.characterId, character.characterId));
      await db.update(profiles).set({ updatedAt: old }).where(eq(profiles.profileId, profile.profileId));
      for (const [table, idColumn, record, store, read] of [
        [
          profiles,
          profiles.profileId,
          profile,
          profileStore.storeProfile,
          () => profileStore.getProfile(profile.profileId),
        ],
        [
          characters,
          characters.characterId,
          character,
          characterStore.storeCharacter,
          () => characterStore.getCharacterText(character.characterId),
        ],
      ] as const) {
        const response = await read();
        const loaded = ('characterInfo' in response ? response.characterInfo : response.profileInfo)!;
        assert.equal(loaded.updatedAt, '2099-01-01T00:00:00.123Z');
        const tab = { ...record, updatedAt: loaded.updatedAt } as any;
        const attempts = await Promise.allSettled([
          store({ ...tab, title: 'first' }, 'update'),
          store({ ...tab, title: 'second' }, 'update'),
        ]);
        assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
        assert.equal(attempts.filter((result) => result.status === 'rejected').length, 1);
        const current = (
          await db
            .select()
            .from(table)
            .where(eq(idColumn, table === characters ? character.characterId : profile.profileId))
        )[0];
        assert.equal(current.data.updatedAt, '2099-01-01T00:00:00.124Z');
        assert.equal(current.data.updatedAt, new Date(current.updatedAt).toISOString());
        await store({ ...tab, title: 'trusted legacy' }, 'legacy');
        await assert.rejects(store({ ...tab, updatedAt: current.data.updatedAt }, 'update'));
        await assert.rejects(store({ ...tab, userId: 'other' }, 'update'));
        await assert.rejects(store({ ...tab, updatedAt: undefined }, 'update'));
        await assert.rejects(store(tab, 'create'));
        if (table === characters) await db.delete(sessions).where(eq(sessions.sessionId, profile.sessionId));
        await db.delete(table).where(eq(idColumn, table === characters ? character.characterId : profile.profileId));
        await assert.rejects(store(tab, 'update'));
        assert.equal(
          (
            await db
              .select({ count: sql<number>`count(*)::int` })
              .from(table)
              .where(eq(idColumn, table === characters ? character.characterId : profile.profileId))
          )[0].count,
          0,
        );
      }
    } finally {
      await db.delete(profiles).where(eq(profiles.profileId, profile.profileId));
      await db.delete(sessions).where(eq(sessions.sessionId, profile.sessionId));
      await db.delete(characters).where(eq(characters.characterId, character.characterId));
      await db.delete(users).where(eq(users.userId, userId));
    }
  },
);

test(
  'legacy profile route creates only for an owned unlinked session and never resurrects',
  { skip: !enabled },
  async () => {
    const db = getDatabase();
    const id = randomUUID().replaceAll('-', '');
    const userId = `legacy-${id}`;
    const characterId = `legacy_${id}`;
    let sessionId = '';
    const invoke = (body: Record<string, unknown>, requester = userId) => {
      const layers = profileRoutes.stack as { route?: { path: string; stack: { handle: RequestHandler }[] } }[];
      const handler = layers.find((layer) => layer.route?.path === '/store-profile')?.route?.stack.at(-1)?.handle;
      assert.ok(handler);
      return new Promise<{ profileId: string; updatedAt: string }>((resolve, reject) => {
        const req = {
          body: { ...body },
          params: {},
          session: { getAccessTokenPayload: () => ({ ritaUserId: requester }) },
        } as unknown as Request;
        const res = {
          status: () => res,
          json: (value: { profileId: string; updatedAt: string }) => {
            resolve(value);
            return res;
          },
        } as unknown as Response;
        handler(req, res, (error?: unknown) => reject(error ?? new Error('Unexpected fallthrough')));
      });
    };
    const isConflict = (error: unknown) => error instanceof ApiError && error.status === 409;
    try {
      await userStore.storeUser({ userId, email: `${id}@review.invalid` });
      const character = {
        ...createBasicCharacterInfo({
          userId,
          name: 'legacy',
          showName: 'Legacy',
          gender: 'other',
          title: '',
          contact: '',
          description: '',
          worldIntroduction: '',
          instruction: '',
          worldLoreId: '',
          firstMessage: '',
        }),
        characterId,
      };
      await characterStore.storeCharacter(character, 'create');
      sessionId = (await sessionStore.createSession(userId, characterId, '', '', 'general')).sessionId;
      const cdo = {
        userId,
        sessionId,
        name: 'Name',
        showName: 'Shown',
        gender: 'other',
        title: 'Original',
        description: 'Original',
      };
      await assert.rejects(
        invoke(cdo, 'other-user'),
        (error: unknown) => error instanceof ApiError && error.status === 403,
      );
      await assert.rejects(invoke({ ...cdo, profileId: 'missing', updatedAt: new Date().toISOString() }), isConflict);
      await assert.rejects(invoke({ ...cdo, type: 'profile' }), isConflict);
      const results = await Promise.allSettled([invoke(cdo), invoke(cdo)]);
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
      assert.equal(results.filter((result) => result.status === 'rejected' && isConflict(result.reason)).length, 1);
      const result = results.find((entry) => entry.status === 'fulfilled');
      assert.ok(result && result.status === 'fulfilled');
      const profileId = result.value.profileId;
      const [linked] = await db.select().from(sessions).where(eq(sessions.sessionId, sessionId));
      assert.equal(linked.profileId, profileId);
      assert.equal(linked.data.profileId, profileId);
      await assert.rejects(invoke({ ...cdo, description: 'stale overwrite' }), isConflict);
      const current = (await profileStore.getProfile(profileId)).profileInfo;
      assert.ok(current);
      assert.equal(current.description, 'Original');
      await db.update(sessions).set({ profileId: '' }).where(eq(sessions.sessionId, sessionId));
      await assert.rejects(invoke(cdo), isConflict);
      await db
        .update(sessions)
        .set({ data: sql`jsonb_set(${sessions.data}, '{profileId}', to_jsonb(''::text))` })
        .where(eq(sessions.sessionId, sessionId));
      await assert.rejects(invoke(cdo), isConflict);
      assert.equal((await db.select().from(sessions).where(eq(sessions.sessionId, sessionId)))[0].profileId, '');
      await db
        .update(sessions)
        .set({ profileId, data: sql`jsonb_set(${sessions.data}, '{profileId}', to_jsonb(${profileId}::text))` })
        .where(eq(sessions.sessionId, sessionId));
      const updated = await invoke({ ...current, description: 'versioned update' });
      assert.notEqual(updated.updatedAt, result.value.updatedAt);
      await db.delete(profiles).where(eq(profiles.profileId, profileId));
      await assert.rejects(invoke(cdo), isConflict);
      await assert.rejects(invoke({ ...current }), isConflict);
      assert.equal((await db.select().from(profiles).where(eq(profiles.profileId, profileId))).length, 0);
    } finally {
      if (sessionId) {
        await db.delete(profiles).where(eq(profiles.sessionId, sessionId));
        await db.delete(sessions).where(eq(sessions.sessionId, sessionId));
      }
      await db.delete(characters).where(eq(characters.characterId, characterId));
      await db.delete(users).where(eq(users.userId, userId));
    }
  },
);
