import type { Request } from 'express';
import { flowLogger } from './jsonlLogger.js';

/** Request URLs can contain credentials or other sensitive query values. */
export const requestPathForLog = (req: Pick<Request, 'originalUrl' | 'path'>): string =>
  req.originalUrl.split('?')[0] ?? req.path;

const SAFE_ERROR_NAMES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError']);

export const safeRequestErrorName = (error: unknown): string => {
  const name = error instanceof Error ? error.name : '';
  return SAFE_ERROR_NAMES.has(name) ? name : 'Error';
};

export const logSpaShellServed = (path: string): void => flowLogger.info('server', 'spa.shell.serve', { path });

export const logSpaShellServeFailed = (path: string, error: unknown): void =>
  flowLogger.error('server', 'spa.shell.serve.failed', { path, errorName: safeRequestErrorName(error) });

export const logUnhandledRequestError = (path: string, method: string, error: unknown): void =>
  flowLogger.error('server', 'request.unhandledError', { path, method, errorName: safeRequestErrorName(error) });
