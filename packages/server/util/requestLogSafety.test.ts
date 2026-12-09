import assert from 'node:assert/strict';
import test from 'node:test';
import {
  logSpaShellServeFailed,
  logSpaShellServed,
  logUnhandledRequestError,
  requestPathForLog,
  safeRequestErrorName,
} from './requestLogSafety.js';
import { flowLogger } from './jsonlLogger.js';

test('request logs omit query strings and raw errors', () => {
  const secret = 'token=private-value';
  const path = requestPathForLog({ originalUrl: `/auth/callback?${secret}`, path: '/auth/callback' } as never);
  assert.equal(path, '/auth/callback');
  const entries: unknown[] = [];
  const info = flowLogger.info;
  const error = flowLogger.error;
  flowLogger.info = ((...args: unknown[]) => entries.push(args)) as typeof flowLogger.info;
  flowLogger.error = ((...args: unknown[]) => entries.push(args)) as typeof flowLogger.error;
  try {
    const sensitiveError = new Error(`failure ${secret}`);
    sensitiveError.stack = `stack ${secret}`;
    logSpaShellServed(path);
    logSpaShellServeFailed(path, sensitiveError);
    logUnhandledRequestError(path, 'GET', sensitiveError);
    const serialized = JSON.stringify(entries);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(sensitiveError.message), false);
    assert.equal(serialized.includes(sensitiveError.stack!), false);
    assert.equal(safeRequestErrorName({ name: secret }), 'Error');
  } finally {
    flowLogger.info = info;
    flowLogger.error = error;
  }
});
