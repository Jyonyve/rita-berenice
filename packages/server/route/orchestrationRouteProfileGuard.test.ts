import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * A session can legitimately exist without a profile, and the API must refuse to generate for one.
 *
 * Session creation deliberately does not pick a profile. The client must create a profile and call
 * `init-session-profile-id` before requesting a bot response.
 *
 * So there is no product fix here, and this file exists to pin that the guard stays where it is and
 * stays before the profile is read, rather than to change behaviour. The source is read as text because
 * the guard lives in a route handler and exercising it needs an authenticated session.
 */
const here = dirname(fileURLToPath(import.meta.url));
const routes = readFileSync(join(here, '..', 'route', 'orchestration.routes.ts'), 'utf8');
const sessionRoutes = readFileSync(join(here, '..', 'route', 'session.routes.ts'), 'utf8');

test('a session without a profile is refused before anything is generated', () => {
  assert.match(
    routes,
    /if \(!sessionInfo\.profileId\) \{\s*\n\s*throw new ApiError\(409, 'Session profile is not initialized\./,
    'the guard must reject an un-initialised session with 409',
  );
  // The guard has to precede the profile read, otherwise a 404/500 would be returned instead of the
  // actionable 409, and the client would be told "context not found" for a session that simply has
  // no profile chosen yet.
  const guardAt = routes.indexOf('if (!sessionInfo.profileId)');
  const fetchAt = routes.indexOf('profileStore.getProfile(sessionInfo.profileId)');
  assert.ok(guardAt > 0 && fetchAt > 0);
  assert.ok(guardAt < fetchAt, 'the 409 guard must run before the profile is read');
});

test('the guard is a 409 with actionable guidance, not a generic failure', () => {
  // The message has to tell the client what to do, because the correct response is a follow-up
  // request rather than a retry of the same one.
  assert.match(routes, /'Select a profile before sending a message\.'/);
});

test('the same guard exists on the continuation route', () => {
  // Continuing a temporary response is a second entry point into generation and must not be a way
  // around the profile requirement.
  const occurrences = [...routes.matchAll(/Session profile is not initialized\./g)];
  assert.equal(occurrences.length, 2, 'both the send and the continue paths must guard on profileId');
  assert.match(routes, /'Select a profile before continuing\.'/);
});

test('initialising the profile is a first-class, owner-checked operation', () => {
  // The legitimate path out of the 409 has to exist and has to verify ownership, otherwise the only
  // way past the guard would be a write that bypasses it.
  assert.match(sessionRoutes, /genRoutePattern\('initSessionProfileId'\)/);
  const block = sessionRoutes.slice(sessionRoutes.indexOf("genRoutePattern('initSessionProfileId')"));
  assert.match(block.slice(0, 700), /assertOwnedSession\(req, sessionId\)/);
  assert.match(block.slice(0, 700), /assertOwnedProfile\(req, profileId\)/);
  assert.match(block.slice(0, 700), /profile\.sessionId !== sessionId/, 'the profile must belong to the session');
});

test('create-session does not silently pick a profile for the client', () => {
  // If it did, the 409 would be unreachable and the client would lose the choice. Pinning that it
  // does not is what makes the guard's existence intentional rather than an oversight.
  const create = sessionRoutes.slice(sessionRoutes.indexOf("genRoutePattern('createSession')"));
  const handler = create.slice(0, create.indexOf("genRoutePattern('updateSession')"));
  assert.doesNotMatch(handler, /profileId/);
});
