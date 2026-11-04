// Shared guard for the server-side integration suites, so every one of them accepts exactly the same
// set of disposable fixture databases.
//
// The guard exists to make it impossible for these suites to run against production. It is
// deliberately narrow: the host must be loopback, the port must be one of the disposable PostgreSQL
// review containers, and the database name must be a per-run `review_test_*` fixture. A production
// Neon or RDS host fails on hostname, so the suites refuse to start rather than writing there.
//
// The port comes from REVIEW_TEST_PORT when an operator supplies a disposable fixture. Hard-coding
// a port in each suite could let the documented default and the fixture disagree, failing the gate
// for a reason unrelated to the code under test.
import assert from 'node:assert/strict';

/** Loopback hosts these suites may use. */
const REVIEW_HOSTS = ['localhost', '127.0.0.1'];

/** Host ports bound by the disposable review containers. */
const REVIEW_PORTS = ['25432', '55432'];

const parseReviewUrl = (raw: string | undefined): URL => {
  assert.ok(raw, 'These integration suites require DATABASE_URL pointing at a disposable fixture.');
  return new URL(raw);
};

/**
 * Asserts the current DATABASE_URL is a disposable fixture and returns it.
 *
 * @param label Suite name, included in the failure message so a refusal says which suite stopped.
 */
export const assertDisposableReviewDatabase = (label: string): URL => {
  const url = parseReviewUrl(process.env.DATABASE_URL);
  // When no port was specified, use the documented fixture default rather than trusting the URL.
  const expectedPort = process.env.REVIEW_TEST_PORT ?? '55432';
  assert.ok(
    REVIEW_HOSTS.includes(url.hostname) && url.port === expectedPort && REVIEW_PORTS.includes(url.port),
    `${label} requires a disposable fixture on localhost:${expectedPort}/review_test_*, ` +
      `but got ${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}${url.pathname}.`,
  );
  assert.match(url.pathname, /^\/review_test(?:_[a-f0-9]{32})?$/, `${label} requires a review_test_* database.`);
  return url;
};
