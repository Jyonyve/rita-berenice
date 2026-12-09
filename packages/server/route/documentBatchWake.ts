import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';

/** Mount this handler only on a POST route, before request logging middleware. */
export const createDocumentBatchWakeHandler = (
  drain: () => Promise<void>,
  getSecret: () => string | undefined,
  timeoutMs = 25_000,
): RequestHandler => {
  let running: Promise<void> | undefined;
  const hash = (value: string) => createHash('sha256').update(value).digest();
  return async (req, res) => {
    const secret = getSecret();
    const authorization = req.get('authorization') ?? '';
    if (!secret || !timingSafeEqual(hash(authorization), hash(`Bearer ${secret}`))) {
      res.status(401).json({ status: 'unauthorized' });
      return;
    }

    if (!running) {
      const invocation = Promise.resolve().then(drain);
      running = invocation;
      void invocation.then(
        () => {
          if (running === invocation) running = undefined;
        },
        () => {
          if (running === invocation) running = undefined;
        },
      );
    }
    const invocation = running;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      invocation.then(
        () => 'completed' as const,
        () => 'failed' as const,
      ),
      new Promise<'timeout'>((resolve) => {
        timeout = setTimeout(() => resolve('timeout'), timeoutMs);
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    if (outcome === 'completed') res.status(200).json({ status: outcome });
    else if (outcome === 'timeout') res.status(504).json({ status: outcome });
    else res.status(503).json({ status: outcome });
  };
};
