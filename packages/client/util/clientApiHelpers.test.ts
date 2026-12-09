import { isBundledPublicAsset } from '../publicAssetPolicy.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios';
import Session from 'supertokens-web-js/recipe/session/index.js';
import { ApiError } from '@rita-berenice/shared/domain';
import { RITA_CORRELATION_HEADER } from '@rita-berenice/shared/config';
import { getCurrentLang, setCurrentLang } from './translateUtils.js';
import {
  getClientErrorMessage,
  installSessionInterceptors,
  consumeNdjsonStream,
  type ApiRequestConfig,
} from './clientApiHelpers.js';

const successResponse = (config: InternalAxiosRequestConfig) => ({
  data: { ok: true },
  status: 200,
  statusText: 'OK',
  headers: {},
  config,
});

test('session interceptors authenticate the first API request', async () => {
  const client = axios.create();
  let authorization: string | undefined;
  const removeInterceptors = installSessionInterceptors(
    client,
    {
      doesSessionExist: async () => true,
      getAccessToken: async () => 'initial-token',
      attemptRefreshingSession: async () => false,
    },
    () => undefined,
  );

  try {
    await client.get('/user/me', {
      adapter: async (config) => {
        authorization = config.headers.get('Authorization') as string | undefined;
        return successResponse(config);
      },
    });

    assert.equal(authorization, 'Bearer initial-token');
  } finally {
    removeInterceptors();
  }
});

test('a suppressed 404 keeps the Axios data field and uses null for its empty payload', async () => {
  const client = axios.create();
  const removeInterceptors = installSessionInterceptors(
    client,
    {
      doesSessionExist: async () => false,
      getAccessToken: async () => undefined,
      attemptRefreshingSession: async () => false,
    },
    () => undefined,
  );

  try {
    const response = await client.get('/user/me', {
      _suppress404Error: true,
      adapter: async (config) => {
        throw new AxiosError('Not found', AxiosError.ERR_BAD_REQUEST, config, undefined, {
          data: {},
          status: 404,
          statusText: 'Not Found',
          headers: {},
          config,
        });
      },
    } as ApiRequestConfig);
    assert.equal('data' in response, true);
    assert.equal(response.data, null);
  } finally {
    removeInterceptors();
  }
});

test('session interceptors refresh once and retry a rejected first request', async () => {
  const client = axios.create();
  let requestCount = 0;
  let refreshCount = 0;
  const removeInterceptors = installSessionInterceptors(
    client,
    {
      doesSessionExist: async () => true,
      getAccessToken: async () => (refreshCount === 0 ? 'expired-token' : 'refreshed-token'),
      attemptRefreshingSession: async () => {
        refreshCount += 1;
        return true;
      },
    },
    () => undefined,
  );

  try {
    const response = await client.get('/user/me', {
      adapter: async (config) => {
        requestCount += 1;
        if (requestCount === 1) {
          throw new AxiosError('Unauthorized', AxiosError.ERR_BAD_REQUEST, config, undefined, {
            data: {},
            status: 401,
            statusText: 'Unauthorized',
            headers: {},
            config,
          });
        }
        assert.equal(config.headers.get('Authorization'), 'Bearer refreshed-token');
        return successResponse(config);
      },
    });

    assert.deepEqual(response.data, { ok: true });
    assert.equal(requestCount, 2);
    assert.equal(refreshCount, 1);
  } finally {
    removeInterceptors();
  }
});

test('terminal session failures emit one toast without a general error duplicate', async (t) => {
  const previousLanguage = getCurrentLang();
  setCurrentLang('eng');
  t.mock.method(console, 'error', () => undefined);
  const client = axios.create();
  const toasts: string[] = [];
  const removeInterceptors = installSessionInterceptors(
    client,
    {
      doesSessionExist: async () => true,
      getAccessToken: async () => 'expired-token',
      attemptRefreshingSession: async () => false,
    },
    () => (message) => toasts.push(message),
  );
  const adapter = async (config: InternalAxiosRequestConfig) => {
    throw new AxiosError('Unauthorized', AxiosError.ERR_BAD_REQUEST, config, undefined, {
      data: {},
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      config,
    });
  };

  try {
    await assert.rejects(client.get('/user/me', { adapter }));
    await assert.rejects(client.get('/user/me', { adapter }));

    assert.deepEqual(toasts, ['Your session has expired. Please log in again.']);
  } finally {
    removeInterceptors();
    setCurrentLang(previousLanguage);
  }
});

test('client error messages never expose an internal API message', () => {
  const error = new ApiError(500, 'Database connection string was rejected.', 'Could not save the API key.');

  assert.equal(getClientErrorMessage(error, 'Save failed.'), 'Could not save the API key.');
});

test('client error messages use the supplied fallback for unexpected errors', () => {
  assert.equal(getClientErrorMessage(new Error('Sensitive implementation detail.'), 'Save failed.'), 'Save failed.');
});

test('stream requests send the correlation header and report the echoed value', async (t) => {
  t.mock.method(Session, 'doesSessionExist', async () => false);
  const seenHeaders: Record<string, string> = {};
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init: { headers: HeadersInit }) => {
    new Headers(init.headers).forEach((value, key) => {
      seenHeaders[key] = value;
    });
    return new Response('{"type":"status","stage":"retrieving"}\n{"type":"complete","data":null}\n', {
      status: 200,
      headers: { [RITA_CORRELATION_HEADER]: 'echo-123', 'Content-Type': 'application/x-ndjson' },
    });
  }) as typeof fetch;

  try {
    const events: unknown[] = [];
    const result = await consumeNdjsonStream(
      '/orchestration/receive-bot-response-stream',
      { hello: 1 },
      (event: unknown) => events.push(event),
      undefined,
      { correlationId: 'client-456' },
    );

    assert.equal(seenHeaders[RITA_CORRELATION_HEADER], 'client-456');
    assert.equal(result.correlationId, 'echo-123');
    assert.equal(events.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('first-chunk timing fires on first bytes before the first parsed event', async (t) => {
  t.mock.method(Session, 'doesSessionExist', async () => false);
  const encoder = new TextEncoder();
  const networkChunks: Uint8Array[] = [
    new Uint8Array(0),
    encoder.encode('{"type":"status","stage":"ret'),
    encoder.encode('rieving"}\n{"type":"delta","text":"hi"}\n'),
  ];
  let pullIndex = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pullIndex < networkChunks.length) controller.enqueue(networkChunks[pullIndex++]!);
      else controller.close();
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(stream, {
      status: 200,
      headers: { [RITA_CORRELATION_HEADER]: 'echo-1' },
    })) as typeof fetch;

  try {
    const order: string[] = [];
    const events: unknown[] = [];
    await consumeNdjsonStream(
      '/orchestration/receive-bot-response-stream',
      {},
      (event: unknown) => {
        order.push('event');
        events.push(event);
      },
      undefined,
      { correlationId: 'chunk-1', onFirstChunk: () => order.push('chunk') },
    );

    // The empty keep-alive read is ignored; the incomplete first chunk marks the
    // byte boundary before line parsing yields any event.
    assert.deepEqual(order, ['chunk', 'event', 'event']);
    assert.equal(events.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('static output excludes originals and runtime uploads while preserving default avatars', () => {
  for (const path of [
    'temp_image/source.jpg',
    'assets/character/private/private_0.webp',
    'assets/profile/profile/avatar.webp',
    'assets/user/owner/avatar.webp',
  ]) {
    assert.equal(isBundledPublicAsset(path), false);
  }
  for (const path of [
    'assets/character/new_character.webp',
    'assets/user/new_user.webp',
    'favicon.ico',
    'fonts/font.woff2',
  ]) {
    assert.equal(isBundledPublicAsset(path), true);
  }
});
