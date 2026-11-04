import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Request, RequestHandler, Response, Router } from 'express';
import { ApiError } from '@rita-berenice/shared/domain';

import { sessionStore } from '../store/sessionStore.js';
import sessionRoutes from './session.routes.js';

const ROUTE_PATH = '/update-session-tracker-preset';
const SESSION_ID = 'sample_character_spinoff_11111111';

const invokeRoute = (router: Router, body: Record<string, unknown>): Promise<void> => {
  const layers = router.stack as { route?: { path: string; stack: { handle: RequestHandler }[] } }[];
  const handler = layers.find((layer) => layer.route?.path === ROUTE_PATH)?.route?.stack.at(-1)?.handle;
  assert.ok(handler, `Missing route ${ROUTE_PATH}`);

  return new Promise((resolve, reject) => {
    const req = Object.assign(
      {
        session: {
          getUserId: () => 'provider-user',
          getAccessTokenPayload: () => ({ ritaUserId: 'viewer' }),
        },
      },
      { body, params: {}, get: () => undefined },
    ) as unknown as Request;
    const res = {
      status: () => res,
      send: () => resolve(),
      setHeader: () => res,
    } as unknown as Response;
    handler(req, res, (error?: unknown) => reject(error ?? new Error('Unexpected route fallthrough')));
  });
};

const isBadRequest = (error: unknown): boolean => error instanceof ApiError && error.status === 400;
const isForbidden = (error: unknown): boolean => error instanceof ApiError && error.status === 403;

describe('update session tracker preset route', () => {
  it('accepts omitted, undefined, null, and empty values to disable the tracker on an owned session', async (context) => {
    const getSession = context.mock.method(
      sessionStore,
      'getSession',
      async () =>
        ({
          sessionInfo: { sessionId: SESSION_ID, userId: 'viewer' },
        }) as never,
    );
    const update = context.mock.method(
      sessionStore,
      'updateSessionTrackerPreset',
      async (sessionId: string, presetId?: string) => {
        assert.equal(sessionId, SESSION_ID);
        assert.equal(presetId, undefined);
      },
    );

    for (const trackerPresetId of [undefined, null, '', false, 0]) {
      await invokeRoute(sessionRoutes, { sessionId: SESSION_ID, trackerPresetId });
    }
    await invokeRoute(sessionRoutes, { sessionId: SESSION_ID });

    assert.equal(getSession.mock.callCount(), 6);
    assert.equal(update.mock.callCount(), 6);
  });

  it('requires a sessionId when clearing the tracker', async (context) => {
    const getSession = context.mock.method(sessionStore, 'getSession', async () => {
      throw new Error('Authorization must not run for malformed input');
    });
    const update = context.mock.method(sessionStore, 'updateSessionTrackerPreset', async () => {
      throw new Error('Malformed input must not write');
    });

    await assert.rejects(invokeRoute(sessionRoutes, { trackerPresetId: null }), isBadRequest);
    assert.equal(getSession.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);
  });

  it('preserves selection of a valid preset on an owned session', async (context) => {
    const getSession = context.mock.method(
      sessionStore,
      'getSession',
      async () =>
        ({
          sessionInfo: { sessionId: SESSION_ID, userId: 'viewer' },
        }) as never,
    );
    const update = context.mock.method(
      sessionStore,
      'updateSessionTrackerPreset',
      async (sessionId: string, presetId?: string) => {
        assert.equal(sessionId, SESSION_ID);
        assert.equal(presetId, 'starter-spinoff-legacy');
      },
    );

    await invokeRoute(sessionRoutes, { sessionId: SESSION_ID, trackerPresetId: 'starter-spinoff-legacy' });

    assert.equal(getSession.mock.callCount(), 1);
    assert.equal(update.mock.callCount(), 1);
  });

  it('rejects truthy invalid tracker IDs and types', async (context) => {
    const getSession = context.mock.method(
      sessionStore,
      'getSession',
      async () =>
        ({
          sessionInfo: { sessionId: SESSION_ID, userId: 'viewer' },
        }) as never,
    );
    const update = context.mock.method(sessionStore, 'updateSessionTrackerPreset', async () => {
      throw new Error('Invalid tracker must not write');
    });
    for (const trackerPresetId of ['not-a-preset', 1, true, {}]) {
      await assert.rejects(invokeRoute(sessionRoutes, { sessionId: SESSION_ID, trackerPresetId }), isBadRequest);
    }
    assert.equal(getSession.mock.callCount(), 4);
    assert.equal(update.mock.callCount(), 0);
  });

  it('still refuses to disable a tracker on a session owned by another user', async (context) => {
    const getSession = context.mock.method(
      sessionStore,
      'getSession',
      async () =>
        ({
          sessionInfo: { sessionId: SESSION_ID, userId: 'someone-else' },
        }) as never,
    );
    const update = context.mock.method(sessionStore, 'updateSessionTrackerPreset', async () => {
      throw new Error('Unauthorized session write');
    });

    await assert.rejects(invokeRoute(sessionRoutes, { sessionId: SESSION_ID }), isForbidden);
    assert.equal(getSession.mock.callCount(), 1);
    assert.equal(update.mock.callCount(), 0);
  });
});
