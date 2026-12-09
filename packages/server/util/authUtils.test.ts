import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request, RequestHandler, Response, Router } from 'express';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createBasicProfileInfo } from '@rita-berenice/shared/util';
import type { CharacterResponse, ProfileResponse, SessionResponse, UserResponse } from '@rita-berenice/shared/api';
import { characterStore } from '../store/characterStore.js';
import { profileStore, buildProfileNameLookupWhere } from '../store/profileStore.js';
import { userStore, buildUserNameLookupWhere } from '../store/userStore.js';
import { sessionStore } from '../store/sessionStore.js';
import { chatStore } from '../store/chatStore.js';
import { tempStore } from '../store/tempStore.js';
import { modelCatalogService } from '../service/modelCatalogService.js';
import profileRoutes from '../route/profile.routes.js';
import userRoutes from '../route/user.routes.js';
import sessionRoutes from '../route/session.routes.js';
import orchestrationRoutes from '../route/orchestration.routes.js';
import { ApiError } from '@rita-berenice/shared/domain';
import { assertSessionUser, getSessionUserId } from './authUtils.js';

const requestWithUser = (providerUserId?: string, ritaUserId?: string) =>
  ({
    session: providerUserId
      ? {
          getUserId: () => providerUserId,
          getAccessTokenPayload: () => (ritaUserId ? { ritaUserId } : {}),
        }
      : undefined,
  }) as unknown as Request;

test('getSessionUserId returns the stable Rita user instead of the provider user', () => {
  assert.equal(getSessionUserId(requestWithUser('provider-user', 'rita-user')), 'rita-user');
});

test('getSessionUserId rejects requests without a verified session', () => {
  assert.throws(
    () => getSessionUserId(requestWithUser()),
    (error) => error instanceof ApiError && error.status === 401,
  );
});

test('getSessionUserId rejects an authenticated session without a Rita identity claim', () => {
  assert.throws(
    () => getSessionUserId(requestWithUser('provider-user')),
    (error) => error instanceof ApiError && error.status === 403,
  );
});

test('assertSessionUser rejects a client-supplied different user ID', () => {
  assert.throws(
    () => assertSessionUser(requestWithUser('provider-user', 'rita-user'), 'other-user'),
    (error) => error instanceof ApiError && error.status === 403,
  );
});

test('assertSessionUser accepts the matching user ID', () => {
  assert.equal(assertSessionUser(requestWithUser('provider-user', 'rita-user'), 'rita-user'), 'rita-user');
});

type RouteResult = { status: number; body: unknown };

// Exercise the real registered business handler with an already-verified session.
// SuperTokens verification is outside these authorization regressions; no HTTP, DB,
// object storage, or model provider is contacted by this harness.
const invokeAuthenticatedRoute = (
  router: Router,
  path: string,
  body: Record<string, unknown> = {},
  params: Record<string, string> = {},
  userId = 'viewer',
): Promise<RouteResult> => {
  const layers = router.stack as { route?: { path: string; stack: { handle: RequestHandler }[] } }[];
  const handler = layers.find((layer) => layer.route?.path === path)?.route?.stack.at(-1)?.handle;
  assert.ok(handler, `Missing route ${path}`);
  return new Promise((resolve, reject) => {
    const req = Object.assign(requestWithUser('provider-user', userId), {
      body,
      params,
      // Routes may read standard Express request headers (e.g. the TTFT correlation
      // header); the harness sends none.
      get: (_name: string) => undefined,
    });
    let status = 200;
    const res = {
      status: (value: number) => {
        status = value;
        return res;
      },
      setHeader: (_name: string, _value: string) => res,
      json: (value: unknown) => {
        resolve({ status, body: value });
        return res;
      },
    } as unknown as Response;
    handler(req, res, (error?: unknown) => reject(error ?? new Error('Unexpected route fallthrough')));
  });
};

const characterResponse = (visibility: 'public' | 'private', userId = 'creator'): CharacterResponse =>
  ({
    characterInfo: { characterId: 'character', userId, visibility },
    characterInfos: [],
    characterPortraits: {},
    characterAvatars: {},
  }) as unknown as CharacterResponse;

const ownedSession = {
  sessionInfo: { sessionId: 'session', userId: 'viewer', characterId: 'character', profileId: 'profile' },
  sessionInfos: [],
} as unknown as SessionResponse;

const isNotFound = (error: unknown): boolean => error instanceof ApiError && error.status === 404;

test('profile name SQL keeps wildcard searches inside the authenticated owner scope', () => {
  const query = new PgDialect().sqlToQuery(buildProfileNameLookupWhere('%', 'viewer')!);
  assert.match(query.sql, /"profiles"\."user_id" = \$/);
  assert.match(query.sql, / and /);
  assert.match(query.sql, /"profiles"\."show_name" ilike \$/);
  assert.deepEqual(query.params, ['viewer', '%%%']);
});

test('account name SQL requires both the authenticated user and the requested name', () => {
  const query = new PgDialect().sqlToQuery(buildUserNameLookupWhere('Same name', 'viewer')!);
  assert.match(query.sql, /"users"\."user_id" = \$/);
  assert.match(query.sql, / and /);
  assert.deepEqual(query.params, ['viewer', 'Same name']);
});

test('profile name route passes the verified identity instead of a supplied owner', async (context) => {
  const profile = createBasicProfileInfo({
    sessionId: 'session',
    userId: 'viewer',
    name: 'Viewer',
    showName: 'Viewer',
    gender: 'other',
    title: '',
    description: '',
  });
  const expected: ProfileResponse = {
    profileInfos: [profile],
    profileInfo: profile,
    profilePortraits: {},
    profileAvatars: {},
  };
  const lookup = context.mock.method(profileStore, 'getProfilesByShowName', async (name: string, userId: string) => {
    assert.equal(name, '%');
    assert.equal(userId, 'viewer');
    return expected;
  });
  const result = await invokeAuthenticatedRoute(
    profileRoutes,
    '/get-profiles-by-show-name/:showName',
    { userId: 'other-user' },
    { showName: '%' },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body, expected);
  assert.equal(lookup.mock.callCount(), 1);
});

test('account name route scopes the lookup to the verified identity', async (context) => {
  const expected = { userInfos: [{ userId: 'viewer' }], userInfo: { userId: 'viewer' } } as UserResponse;
  const lookup = context.mock.method(userStore, 'getUserByShowName', async (name: string, userId: string) => {
    assert.equal(name, 'My name');
    assert.equal(userId, 'viewer');
    return expected;
  });
  const result = await invokeAuthenticatedRoute(
    userRoutes,
    '/get-user-by-show-name/:showName',
    { userId: 'other-user' },
    { showName: 'My name' },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body, expected);
  assert.equal(lookup.mock.callCount(), 1);
});

test('visible-character lookup rechecks visibility after a public character becomes private', async (context) => {
  let visibility: 'public' | 'private' = 'public';
  context.mock.method(characterStore, 'getCharacterText', async () => characterResponse(visibility));
  await characterStore.getVisibleCharacter('character', 'viewer');
  visibility = 'private';
  await assert.rejects(characterStore.getVisibleCharacter('character', 'viewer'), isNotFound);
  await characterStore.getVisibleCharacter('character', 'creator');
});

test('session creation rejects another user private character before any write', async (context) => {
  context.mock.method(characterStore, 'getCharacterText', async () => characterResponse('private'));
  const create = context.mock.method(sessionStore, 'createSession', async () => {
    throw new Error('Unauthorized session write');
  });
  await assert.rejects(
    invokeAuthenticatedRoute(sessionRoutes, '/create-session', { userId: 'viewer', characterId: 'character' }),
    isNotFound,
  );
  assert.equal(create.mock.callCount(), 0);
});

for (const [visibility, owner] of [
  ['public', 'creator'],
  ['private', 'viewer'],
] as const) {
  test(`session creation allows ${visibility} character owned by ${owner}`, async (context) => {
    context.mock.method(characterStore, 'getCharacterText', async () => characterResponse(visibility, owner));
    const create = context.mock.method(sessionStore, 'createSession', async (userId: string, characterId: string) => {
      assert.equal(userId, 'viewer');
      assert.equal(characterId, 'character');
      return { sessionId: 'created-session' };
    });
    const result = await invokeAuthenticatedRoute(sessionRoutes, '/create-session', {
      userId: 'viewer',
      characterId: 'character',
    });
    assert.equal(result.status, 201);
    assert.deepEqual(result.body, { sessionId: 'created-session' });
    assert.equal(create.mock.callCount(), 1);
  });
}

for (const path of ['/receive-bot-response', '/receive-bot-response-stream', '/continue-temp-response-stream']) {
  test(`${path} rejects a private character before loading generation context`, async (context) => {
    context.mock.method(sessionStore, 'getSession', async () => ownedSession);
    context.mock.method(characterStore, 'getCharacterText', async () => characterResponse('private'));
    const unexpected = async (): Promise<never> => {
      throw new Error('Private character context must not be loaded');
    };
    const reads = [
      context.mock.method(profileStore, 'getProfile', unexpected),
      context.mock.method(chatStore, 'getRecentChatTurns', unexpected),
      context.mock.method(tempStore, 'getTempChatTurn', unexpected),
      context.mock.method(modelCatalogService, 'resolveAiModelInfo', unexpected),
    ];
    const body =
      path === '/continue-temp-response-stream'
        ? {
            sessionId: 'session',
            sequence: 0,
            setNo: 0,
            continuationId: '00000000-0000-4000-8000-000000000001',
            expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
          }
        : { sessionId: 'session', sequence: 0, entries: [{ type: 'dialogue', prompt: 'Hello' }], modelName: 'test' };
    await assert.rejects(invokeAuthenticatedRoute(orchestrationRoutes, path, body), isNotFound);
    for (const read of reads) assert.equal(read.mock.callCount(), 0);
  });
}
