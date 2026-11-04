import { mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalHash } from '../util/canonicalHash.js';

const common = {
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  purpose: z.string().min(1),
  timestamp: z.string().datetime({ offset: true }),
};
const generation = z
  .object({
    ...common,
    type: z.literal('relationship_generation'),
    sessionId: z.string().min(1),
    windowStart: z.number().int().nonnegative(),
    windowEnd: z.number().int().nonnegative(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    previousFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    beforeFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    afterFingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .nullable(),
    provider: z.string().min(1),
    model: z.string().min(1),
    requestedPlatform: z.string().min(1),
    requestedProvider: z.string().min(1),
    requestedModel: z.string().min(1),
    effectivePlatform: z.string().min(1),
    effectiveProvider: z.string().min(1),
    effectiveModel: z.string().min(1),
    generatedAt: z.string().datetime({ offset: true }),
    orchestrationId: z.string().min(1),
    requestId: z.string().min(1),
    generationId: z.string().min(1),
    input: z.string().min(1),
    usage: z
      .object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative() })
      .nullable(),
    cost: z.number().finite().nonnegative().nullable(),
    rawOutput: z.string().min(1).optional(),
    rawError: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.rawOutput && !value.rawError)
      ctx.addIssue({ code: 'custom', message: 'Evidence must preserve substantive raw output or raw error.' });
  });
const relationshipGenerationValidationFailure = z
  .object({
    ...common,
    type: z.literal('post_generation_local_validation_failure'),
    sessionId: z.string().min(1),
    windowStart: z.number().int().nonnegative(),
    windowEnd: z.number().int().nonnegative(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    requestedProvider: z.string().min(1),
    requestedModel: z.string().min(1),
    effectiveProvider: z.string().min(1),
    effectiveModel: z.string().min(1),
    runId: z.string().min(1),
    purpose: z.string().min(1),
    failure: z.string().min(1),
    stack: z.string().min(1),
    timestampKst: z.string().datetime({ offset: true }),
    pendingAppend: z.boolean(),
    apply: z.boolean(),
    embeddings: z.boolean(),
    databaseWrites: z.number().int().nonnegative(),
    rawRequestPreserved: z.boolean(),
    rawProviderResponsePreserved: z.boolean(),
    requestIds: z.array(z.string().min(1)),
    callIds: z.array(z.string().min(1)),
    jeV: z.object({
      requestedModel: z.string().min(1),
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      cost: z.union([z.number().finite().nonnegative(), z.literal('unavailable')]),
    }),
    gemini: z.object({
      requestedModel: z.string().min(1),
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      requestId: z.string().min(1),
      generationId: z.string().min(1),
      cost: z.union([z.number().finite().nonnegative(), z.literal('unavailable')]),
    }),
    rawLedger: z.string().min(1),
  })
  .strict();
const relationshipGenerationSinkValidationFailure = z
  .object({
    ...common,
    type: z.literal('validation_failure'),
    sessionId: z.string().min(1),
    windowStart: z.number().int().nonnegative(),
    windowEnd: z.number().int().nonnegative(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    provider: z.string().min(1),
    requestedPlatform: z.string().min(1),
    requestedProvider: z.string().min(1),
    requestedModel: z.string().min(1),
    effectivePlatform: z.string().min(1),
    effectiveProvider: z.string().min(1),
    effectiveModel: z.string().min(1),
    requestId: z.string().min(1),
    generationId: z.string().min(1),
    responseCallId: z.string().min(1),
    usage: z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative() }),
    reportedCost: z.number().finite().nonnegative().nullable(),
    costStatus: z.string().min(1),
    error: z.string().min(1),
    errorLocation: z.string().min(1),
    fullRawModelOutput: z.string().min(1),
    rawResponseEvidenceRecordPresent: z.boolean(),
    rawResponseCallId: z.string().min(1),
    inputEvidenceRecordPresent: z.boolean(),
    inputEvidenceRequestCallId: z.string().min(1),
    pendingAppend: z.boolean(),
    databaseWrites: z.number().int().nonnegative(),
    apply: z.boolean(),
    embeddings: z.boolean(),
  })
  .strict();
export const providerEvidenceRecordSchema = z.discriminatedUnion('type', [
  z
    .object({
      ...common,
      type: z.literal('request'),
      callId: z.string().min(1).optional(),
      input: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z
    .object({
      ...common,
      type: z.literal('response'),
      callId: z.string().min(1).optional(),
      output: z.record(z.string(), z.unknown()),
    })
    .strict(),
  z
    .object({
      ...common,
      type: z.literal('transport_request'),
      callId: z.string().min(1),
      attemptId: z.string().min(1),
      attemptIndex: z.number().int().positive(),
      requestUrl: z.string().url(),
      requestMethod: z.string().min(1),
      requestContentType: z.string().optional(),
      rawRequestBody: z.string(),
    })
    .strict(),
  z
    .object({
      ...common,
      type: z.literal('transport_response'),
      callId: z.string().min(1),
      attemptId: z.string().min(1),
      attemptIndex: z.number().int().positive(),
      httpStatus: z.number().int().min(100).max(599),
      responseContentType: z.string().optional(),
      rawProviderResponse: z.string(),
      rawProviderResponseBase64: z.string(),
      complete: z.boolean(),
      captureError: z.string().optional(),
    })
    .strict(),
  generation,
  relationshipGenerationValidationFailure,
  relationshipGenerationSinkValidationFailure,
]);
export type ProviderEvidenceRecord = z.infer<typeof providerEvidenceRecordSchema>;
export type JsonlRecordValidator = (value: unknown) => void;

export interface ProviderTransportCapture {
  callId?: string;
  attemptCount?: number;
  attemptId?: string;
  attemptIndex?: number;
  requestUrl?: string;
  requestMethod?: string;
  requestContentType?: string;
  rawRequestBody?: string;
  status?: number;
  contentType?: string;
  rawBody?: string;
  rawBodyBase64?: string;
  complete?: boolean;
}

export interface ReviewedProviderRetryAudit {
  attemptId: string;
  originalCallId: string;
  generationId: string;
  requestId: string;
  authorizationFile: string;
  authorizationFileSha256: string;
  metadataFile: string;
  metadataFileSha256: string;
  partialOutputSha256: string;
  authorizedAt: string;
  effectivePlatform: string;
  effectiveModel: string;
  effectiveEndpoint: string;
}

export const providerRouteEvidenceSchema = z.object({
  requestedPlatform: z.string().min(1),
  requestedProvider: z.string().min(1),
  requestedModel: z.string().min(1),
  requestedEndpoint: z.string().url(),
  effectivePlatform: z.string().min(1),
  effectiveProvider: z.string().min(1),
  effectiveModel: z.string().min(1),
  effectiveEndpoint: z.string().url(),
});
export type ProviderRouteEvidence = z.infer<typeof providerRouteEvidenceSchema>;

type LockOwner = { pid: number; token: string };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

const acquireLock = async (path: string): Promise<{ lockPath: string; owner: LockOwner }> => {
  const lockPath = `${path}.lock`;
  const owner = { pid: process.pid, token: randomUUID() };
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await mkdir(lockPath);
      await writeFile(`${lockPath}/owner.json`, JSON.stringify(owner), { flag: 'wx' });
      return { lockPath, owner };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const recorded = JSON.parse(await readFile(`${lockPath}/owner.json`, 'utf8')) as LockOwner;
        if (!isAlive(recorded.pid)) await rm(lockPath, { recursive: true, force: true });
      } catch (ownerError) {
        if ((ownerError as NodeJS.ErrnoException).code !== 'ENOENT') throw ownerError;
      }
      await sleep(10);
    }
  }
  throw new Error(`JSONL append lock remained held: ${lockPath}`);
};
const releaseLock = async (lockPath: string, owner: LockOwner): Promise<void> => {
  try {
    const recorded = JSON.parse(await readFile(`${lockPath}/owner.json`, 'utf8')) as LockOwner;
    if (recorded.pid === owner.pid && recorded.token === owner.token)
      await rm(lockPath, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
};

/** Sole serialized JSONL append path for provider and migration evidence records. */
export const appendJsonlRecord = async (
  path: string,
  value: unknown,
  validate: JsonlRecordValidator = (candidate) => providerEvidenceRecordSchema.parse(candidate),
): Promise<void> => {
  validate(value);
  const line = `${JSON.stringify(value)}\n`;
  if (line.includes('\r') || line.includes('\n\n')) throw new Error('JSONL record contains an invalid line delimiter.');
  await mkdir(dirname(path), { recursive: true });
  const { lockPath, owner } = await acquireLock(path);
  try {
    for (const entry of await readdir(dirname(path)))
      if (entry.startsWith(`${basename(path)}.`) && entry.endsWith('.tmp'))
        await rm(`${dirname(path)}/${entry}`, { force: true });
    let existing = '';
    try {
      existing = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (existing && !existing.endsWith('\n')) throw new Error('JSONL sink is not newline terminated.');
    for (const existingLine of existing.split(/\r?\n/u).filter(Boolean)) validate(JSON.parse(existingLine));
    const handle = await open(path, 'a');
    try {
      await handle.writeFile(line, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  } finally {
    await releaseLock(lockPath, owner);
  }
};

export interface ProviderEvidenceContext {
  path: string;
  runId: string;
  purpose: string;
  /** Invoked immediately before each recorded provider dispatch. Throws fail closed. */
  beforeProviderAttempt?: () => Promise<Record<string, unknown> | void>;
  onRequest?: (record: Record<string, unknown>) => Promise<void>;
  onResponse?: (record: Record<string, unknown>) => Promise<void>;
  onRouteResolved?: (record: Record<string, unknown>) => Promise<void>;
  /** One exact provider retry, only for a persisted request whose cancellation is externally reviewed. */
  reviewedRetry?: ReviewedProviderRetryAudit;
  /** Latched after any append/fsync failure; no later provider request may proceed. */
  failed?: boolean;
}

export class ProviderEvidencePersistenceError extends Error {
  public override readonly cause?: unknown;
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'ProviderEvidencePersistenceError';
    this.cause = cause;
  }
}
const SENSITIVE_KEY = /(?:authorization|api[-_]?key|secret|password|cookie|set-cookie|headers?)/iu;
const safeFailure = (value: unknown, seen = new WeakSet<object>()): unknown => {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (value instanceof Error) {
    const result: Record<string, unknown> = { name: value.name, message: value.message, stack: value.stack };
    for (const key of [
      'status',
      'statusCode',
      'request_id',
      '_request_id',
      'requestId',
      'code',
      'type',
      'param',
      'error',
      'response',
      'body',
      'data',
    ]) {
      const candidate = (value as unknown as Record<string, unknown>)[key];
      if (candidate !== undefined) result[key] = safeFailure(candidate, seen);
    }
    const cause = (value as Error & { cause?: unknown }).cause;
    if (cause !== undefined) result.cause = safeFailure(cause, seen);
    return result;
  }
  if (Array.isArray(value)) return value.map((entry) => safeFailure(entry, seen));
  const result: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || SENSITIVE_KEY.test(key)) continue;
    result[key] = safeFailure((value as Record<string, unknown>)[key], seen);
  }
  return result;
};

/** Remove credentials and other sensitive fields from provider failures before evidence is persisted. */
export const sanitizeProviderFailure = safeFailure;

const context = new AsyncLocalStorage<ProviderEvidenceContext>();
export const withProviderEvidence = <T>(value: ProviderEvidenceContext, task: () => Promise<T>): Promise<T> =>
  context.run(value, task);
export const getProviderEvidence = (): ProviderEvidenceContext | undefined => context.getStore();

/** Reuse only an exact, durably recorded request/response pair in the same logical stage. */
export const findReusableProviderResponse = async (
  input: Record<string, unknown>,
): Promise<Record<string, unknown> | null> => {
  const evidence = context.getStore();
  if (!evidence) return null;
  if (evidence.failed)
    throw new ProviderEvidencePersistenceError('Provider evidence context is latched failed for ' + evidence.runId);
  const baseCallId = canonicalHash({ runId: evidence.runId, purpose: evidence.purpose, input });
  // A reviewed exception is bound to one call ID only. Other calls in the same evidence context
  // continue through the ordinary strict request/response guard below.
  const reviewedRetry = evidence.reviewedRetry?.originalCallId === baseCallId ? evidence.reviewedRetry : undefined;
  if (reviewedRetry) {
    const route = input.routeMetadata as Partial<ProviderRouteEvidence> | undefined;
    if (
      route?.effectivePlatform !== reviewedRetry.effectivePlatform ||
      route.effectiveModel !== reviewedRetry.effectiveModel ||
      route.effectiveEndpoint !== reviewedRetry.effectiveEndpoint
    ) {
      throw new Error(
        'Reviewed provider retry route/model does not match the current resolved request; refusing dispatch.',
      );
    }
  }
  const callId = reviewedRetry
    ? canonicalHash({ runId: evidence.runId, purpose: evidence.purpose, input, reviewedRetryAudit: reviewedRetry })
    : baseCallId;
  let lines: string[];
  try {
    lines = (await readFile(evidence.path, 'utf8')).split(/\r?\n/u).filter(Boolean);
  } catch (error) {
    if (['ENOENT', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
  let correlatedRequestCount = 0,
    correlatedResponseCount = 0,
    hasLegacyRequest = false;
  let originalRequestCount = 0,
    originalResponseCount = 0;
  let matchedResponse: Record<string, unknown> | undefined;
  for (const [index, line] of lines.entries()) {
    let record: {
      runId?: string;
      purpose?: string;
      type?: string;
      callId?: string;
      input?: Record<string, unknown>;
      output?: Record<string, unknown>;
    };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      throw new Error(
        'Provider evidence contains malformed/truncated JSON at line ' +
          (index + 1) +
          '; review the file before retrying.',
      );
    }
    if (record.runId !== evidence.runId || record.purpose !== evidence.purpose) continue;
    if (reviewedRetry && record.type === 'request' && record.callId === baseCallId) originalRequestCount += 1;
    if (reviewedRetry && record.type === 'response' && record.callId === baseCallId) originalResponseCount += 1;
    if (record.type === 'request' && record.callId === callId) correlatedRequestCount += 1;
    if (record.type === 'request' && !record.callId && JSON.stringify(record.input) === JSON.stringify(input))
      hasLegacyRequest = true;
    if (record.type === 'response' && record.callId === callId) {
      correlatedResponseCount += 1;
      matchedResponse = record.output;
    }
  }
  if (reviewedRetry) {
    if (originalRequestCount !== 1 || originalResponseCount !== 0)
      throw new Error('Reviewed provider retry requires exactly one unmatched original request; refusing dispatch.');
    if (hasLegacyRequest)
      throw new Error('Reviewed provider retry cannot override an uncorrelated legacy request; refusing dispatch.');
    if (correlatedRequestCount > 1 || correlatedResponseCount > 1)
      throw new Error('Reviewed provider retry has duplicate attempt records; refusing dispatch.');
    if (correlatedRequestCount === 1 || correlatedResponseCount === 1) {
      if (!matchedResponse || correlatedRequestCount !== 1 || correlatedResponseCount !== 1)
        throw new Error('Reviewed provider retry attempt has no unique durable response; refusing another paid call.');
      if (matchedResponse.provider !== input.provider || matchedResponse.model !== input.model)
        throw new Error('Reviewed provider retry response does not match the recorded provider/model.');
      return matchedResponse;
    }
    return null;
  }
  if (correlatedRequestCount > 1 || correlatedResponseCount > 1)
    throw new Error(
      'Provider evidence has duplicate correlated request/response records for ' +
        evidence.purpose +
        '; inspect before retrying.',
    );
  if (hasLegacyRequest)
    throw new Error(
      'Provider evidence request for ' +
        evidence.purpose +
        ' has no unique correlated durable response; review evidence before any retry.',
    );
  if (correlatedRequestCount === 1 || correlatedResponseCount === 1) {
    if (!matchedResponse || correlatedRequestCount !== 1 || correlatedResponseCount !== 1)
      throw new Error(
        'Provider evidence request for ' +
          evidence.purpose +
          ' has no unique correlated durable response; review evidence before any retry.',
      );
    if (matchedResponse.provider !== input.provider || matchedResponse.model !== input.model)
      throw new Error(
        'Provider evidence response does not match the recorded provider/model for ' + evidence.purpose + '.',
      );
    return matchedResponse;
  }
  return null;
};
export const recordResolvedProviderRoute = async (route: ProviderRouteEvidence): Promise<ProviderRouteEvidence> => {
  const evidence = context.getStore();
  const parsedRoute = Object.freeze(providerRouteEvidenceSchema.parse(route));
  await evidence?.onRouteResolved?.(parsedRoute);
  return parsedRoute;
};
const write = async (record: ProviderEvidenceRecord): Promise<void> => {
  const evidence = context.getStore();
  if (!evidence) return;
  if (evidence.failed)
    throw new ProviderEvidencePersistenceError('Provider evidence context is latched failed for ' + evidence.runId);
  try {
    await appendJsonlRecord(evidence.path, record);
  } catch (error) {
    evidence.failed = true;
    throw new ProviderEvidencePersistenceError('Provider evidence persistence failed for ' + evidence.runId, error);
  }
};
export const recordProviderRequest = async (
  input: Record<string, unknown>,
  options: { requireRouteMetadata?: boolean; routeMetadata?: ProviderRouteEvidence } = {},
): Promise<string | undefined> => {
  const evidence = context.getStore();
  if (!evidence) return undefined;
  if (evidence.failed)
    throw new ProviderEvidencePersistenceError('Provider evidence context is latched failed for ' + evidence.runId);
  const routeMetadata = options.routeMetadata ? providerRouteEvidenceSchema.parse(options.routeMetadata) : undefined;
  if (options.requireRouteMetadata && !routeMetadata)
    throw new Error('Provider route metadata is missing; refusing provider dispatch.');
  const callInput = { ...input, ...(routeMetadata ? { routeMetadata } : {}) };
  const baseCallId = canonicalHash({ runId: evidence.runId, purpose: evidence.purpose, input: callInput });
  const reviewedRetry = evidence.reviewedRetry?.originalCallId === baseCallId ? evidence.reviewedRetry : undefined;
  if (reviewedRetry) {
    const currentRoute = callInput.routeMetadata as Partial<ProviderRouteEvidence> | undefined;
    if (
      currentRoute?.effectivePlatform !== reviewedRetry.effectivePlatform ||
      currentRoute.effectiveModel !== reviewedRetry.effectiveModel ||
      currentRoute.effectiveEndpoint !== reviewedRetry.effectiveEndpoint
    ) {
      throw new Error(
        'Reviewed provider retry route/model does not match the current resolved request; refusing dispatch.',
      );
    }
  }
  const callId = reviewedRetry
    ? canonicalHash({
        runId: evidence.runId,
        purpose: evidence.purpose,
        input: callInput,
        reviewedRetryAudit: reviewedRetry,
      })
    : baseCallId;
  const reviewedAttemptAudit = await evidence.beforeProviderAttempt?.();
  const recordedInput = {
    ...callInput,
    ...(reviewedAttemptAudit ? { reviewedAttemptAudit } : {}),
    ...(reviewedRetry ? { reviewedRetryAudit: reviewedRetry } : {}),
  };
  try {
    await evidence.onRequest?.(recordedInput);
    await write({
      schemaVersion: 1,
      type: 'request',
      callId,
      input: recordedInput,
      runId: evidence.runId,
      purpose: evidence.purpose,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    evidence.failed = true;
    throw error;
  }
  return callId;
};

export const recordProviderTransportRequest = async (record: {
  callId: string;
  attemptId: string;
  attemptIndex: number;
  requestUrl: string;
  requestMethod: string;
  requestContentType?: string;
  rawRequestBody: string;
}): Promise<void> => {
  const evidence = context.getStore();
  if (!evidence) return;
  await write({
    schemaVersion: 1,
    type: 'transport_request',
    ...record,
    runId: evidence.runId,
    purpose: evidence.purpose,
    timestamp: new Date().toISOString(),
  });
};

export const recordProviderTransportResponse = async (record: {
  callId: string;
  attemptId: string;
  attemptIndex: number;
  httpStatus: number;
  responseContentType?: string;
  rawProviderResponse: string;
  rawProviderResponseBase64: string;
  complete: boolean;
  captureError?: string;
}): Promise<void> => {
  const evidence = context.getStore();
  if (!evidence) return;
  await write({
    schemaVersion: 1,
    type: 'transport_response',
    ...record,
    runId: evidence.runId,
    purpose: evidence.purpose,
    timestamp: new Date().toISOString(),
  });
};
export const recordProviderResponse = async (
  output: Record<string, unknown>,
  callId?: string,
  options: { requireRouteMetadata?: boolean; routeMetadata?: ProviderRouteEvidence } = {},
): Promise<void> => {
  const evidence = context.getStore();
  if (!evidence) return;
  if (!callId) throw new Error('Provider evidence response requires the callId returned by its persisted request.');
  const routeMetadata = options.routeMetadata ? providerRouteEvidenceSchema.parse(options.routeMetadata) : undefined;
  if (options.requireRouteMetadata && !routeMetadata)
    throw new Error('Provider route metadata is missing; refusing incomplete response evidence.');
  const recordedOutput = { ...output, ...(routeMetadata ? { routeMetadata } : {}) };
  try {
    await evidence.onResponse?.(recordedOutput);
  } catch (error) {
    evidence.failed = true;
    throw error;
  }
  await write({
    schemaVersion: 1,
    type: 'response',
    callId,
    output: recordedOutput,
    runId: evidence.runId,
    purpose: evidence.purpose,
    timestamp: new Date().toISOString(),
  });
};

type ProviderRequestInput = string | URL | Request;

const providerRequestUrl = (input: ProviderRequestInput): string => {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(raw);
  url.username = '';
  url.password = '';
  url.hash = '';
  for (const key of url.searchParams.keys()) if (SENSITIVE_KEY.test(key)) url.searchParams.set(key, '[redacted]');
  return url.toString();
};

const providerRequestBody = async (input: ProviderRequestInput, init?: RequestInit): Promise<string> => {
  const body = init?.body;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Blob) return body.text();
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
  if (body !== undefined && body !== null)
    throw new Error('Provider request body cannot be captured losslessly; refusing provider dispatch.');
  return input instanceof Request ? input.clone().text() : '';
};

/** Capture and durably append the exact HTTP request before sending it to the provider. */
export const createProviderEvidenceFetch =
  (capture: ProviderTransportCapture): typeof fetch =>
  async (input, init) => {
    const evidence = context.getStore();
    try {
      const requestUrl = providerRequestUrl(input);
      const requestMethod = init?.method ?? (input instanceof Request ? input.method : 'GET');
      const requestHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
      const requestContentType = requestHeaders
        ? (new Headers(requestHeaders).get('content-type') ?? undefined)
        : undefined;
      const rawRequestBody = await providerRequestBody(input, init);
      capture.requestUrl = requestUrl;
      capture.requestMethod = requestMethod;
      capture.requestContentType = requestContentType;
      capture.rawRequestBody = rawRequestBody;
      capture.status = undefined;
      capture.contentType = undefined;
      capture.rawBody = undefined;
      capture.rawBodyBase64 = undefined;
      capture.complete = undefined;
      const attemptIndex = (capture.attemptCount ?? 0) + 1;
      const attemptId = `${capture.callId ?? 'unmatched'}:${attemptIndex}`;
      capture.attemptCount = attemptIndex;
      capture.attemptIndex = attemptIndex;
      capture.attemptId = attemptId;
      if (evidence) {
        if (!capture.callId)
          throw new ProviderEvidencePersistenceError(
            'Provider evidence lacks a correlated callId; refusing provider dispatch.',
          );
        await recordProviderTransportRequest({
          callId: capture.callId,
          attemptId,
          attemptIndex,
          requestUrl,
          requestMethod,
          ...(requestContentType ? { requestContentType } : {}),
          rawRequestBody,
        });
      }
      const response = await globalThis.fetch(input, init);
      capture.status = response.status;
      capture.contentType = response.headers.get('content-type') ?? undefined;
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let complete = true;
      let readError: unknown;
      if (reader) {
        try {
          while (true) {
            const result = await reader.read();
            if (result.done) break;
            chunks.push(result.value);
          }
        } catch (error) {
          complete = false;
          readError = error;
        } finally {
          reader.releaseLock();
        }
      }
      const byteLength = chunks.reduce((length, chunk) => length + chunk.byteLength, 0);
      const rawBytes = new Uint8Array(byteLength);
      let offset = 0;
      for (const chunk of chunks) {
        rawBytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      capture.rawBody = new TextDecoder().decode(rawBytes);
      capture.rawBodyBase64 = Buffer.from(rawBytes).toString('base64');
      capture.complete = complete;
      if (evidence && capture.callId) {
        await recordProviderTransportResponse({
          callId: capture.callId,
          attemptId,
          attemptIndex,
          httpStatus: capture.status,
          ...(capture.contentType ? { responseContentType: capture.contentType } : {}),
          rawProviderResponse: capture.rawBody,
          rawProviderResponseBase64: capture.rawBodyBase64,
          complete,
          ...(!complete ? { captureError: 'response_body_read_failed' } : {}),
        });
      }
      if (!complete)
        throw new ProviderEvidencePersistenceError(
          'Provider response capture was incomplete; partial bytes were saved and further provider calls are blocked.',
          readError,
        );
      const responseBody = [204, 205, 304].includes(response.status) || rawBytes.byteLength === 0 ? null : rawBytes;
      return new Response(responseBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      if (evidence) evidence.failed = true;
      throw error;
    }
  };

/** Metadata attached to the response record after the transport wrapper has captured it. */
export const providerTransportOutput = (capture: ProviderTransportCapture) =>
  capture.requestUrl !== undefined || capture.rawBody !== undefined
    ? {
        transportUrl: capture.requestUrl,
        ...(capture.rawBody !== undefined ? { rawProviderResponse: capture.rawBody } : {}),
        ...(capture.rawBodyBase64 !== undefined ? { rawProviderResponseBase64: capture.rawBodyBase64 } : {}),
        httpStatus: capture.status,
        responseContentType: capture.contentType,
        providerAttemptCount: capture.attemptCount,
        providerAttemptId: capture.attemptId,
        providerAttemptComplete: capture.complete,
      }
    : {};
