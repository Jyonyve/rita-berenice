import Session from 'supertokens-web-js/recipe/session/index.js';
import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import { ApiError, API_KEY_TYPE_LABELS, type ApiKeyType } from '@rita-berenice/shared/domain';
import { LANG_KEYS, RITA_CORRELATION_HEADER } from '@rita-berenice/shared/config';
import { getLangAlertText, getLangText } from './translateUtils.js';
import { toKebabCase } from '@rita-berenice/shared/util';
import { newCorrelationId } from './streamTimingUtils.js';

export type ApiRequestConfig = AxiosRequestConfig & {
  _suppressToast?: boolean;
  _suppress404Error?: boolean;
  _retry?: boolean;
  _sessionAccessToken?: string;
};

type ToastHandler = (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;

interface SessionClient {
  doesSessionExist: () => Promise<boolean>;
  getAccessToken: () => Promise<string | undefined>;
  attemptRefreshingSession: () => Promise<boolean>;
}

// API 클라이언트 인스턴스 생성
export const apiClient = axios.create({
  baseURL: '/api',
  headers: { 'Content-Type': 'application/json' },
});

let apiClientInitialized = false;
let toastHandler: ToastHandler | undefined;

export const installSessionInterceptors = (
  client: AxiosInstance,
  sessionClient: SessionClient,
  getToastHandler: () => ToastHandler | undefined,
) => {
  let hasNotifiedSessionExpiry = false;
  let notifiedExpiredToken: string | undefined;

  const requestInterceptor = client.interceptors.request.use(async (config) => {
    if (await sessionClient.doesSessionExist()) {
      const token = await sessionClient.getAccessToken();
      config.headers = config.headers || {};
      config.headers.Authorization = `Bearer ${token}`;
      (config as ApiRequestConfig)._sessionAccessToken = token;
    }

    return config;
  });

  const responseInterceptor = client.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalRequest = (error.config ?? {}) as ApiRequestConfig;
      if (error?.response?.status === 404 && originalRequest._suppress404Error) {
        console.log(
          '%cINTERCEPTOR: Suppressing expected 404 as requested. Please ignore the 404 error console.',
          'color: green; font-weight: bold;',
        );
        // AxiosResponse requires a data field; null is the established empty `/user/me` payload.
        return Promise.resolve({ data: null });
      }

      if (
        error?.response?.status === 401 &&
        error.response.data?.details?.code !== 'API_KEY_REJECTED' &&
        !originalRequest._retry
      ) {
        originalRequest._retry = true;
        if (await sessionClient.attemptRefreshingSession()) {
          return client(originalRequest);
        }

        const failedToken = originalRequest._sessionAccessToken;
        if (!hasNotifiedSessionExpiry || notifiedExpiredToken !== failedToken) {
          getToastHandler()?.(getLangText(LANG_KEYS.SESSION_EXPIRED), 'error');
          hasNotifiedSessionExpiry = true;
          notifiedExpiredToken = failedToken;
        }

        return Promise.reject(processApiError(error));
      }

      const processedError = processApiError(error);
      if (!originalRequest._suppressToast) {
        getToastHandler()?.(getClientErrorMessage(processedError, getLangText(LANG_KEYS.ERROR_OCCURRED)), 'error');
      }
      return Promise.reject(processedError);
    },
  );

  return () => {
    client.interceptors.request.eject(requestInterceptor);
    client.interceptors.response.eject(responseInterceptor);
  };
};

export function initializeApiClient() {
  if (apiClientInitialized) return;
  installSessionInterceptors(apiClient, Session, () => toastHandler);
  apiClientInitialized = true;
}

// Hook-safe 방식으로 toast handler 주입
export function setupApiClient(addToast: ToastHandler) {
  toastHandler = addToast;
  initializeApiClient();
}

// The standard server envelope historically used `message` for both public and
// internal text. Only exact, reviewed public messages may be read from it.
const knownPublicMessageKeys = [
  LANG_KEYS.ERROR_DOCUMENT_NOT_AVAILABLE,
  LANG_KEYS.ERROR_REQUIRED_FIELDS,
  LANG_KEYS.ERROR_CHAT_CONTEXT,
  LANG_KEYS.ERROR_PROFILE_ACCESS,
  LANG_KEYS.ERROR_HISTORY_MALFORMED,
  LANG_KEYS.ERROR_MEMORY_LENGTH,
  LANG_KEYS.ERROR_CHAT_MALFORMED,
  LANG_KEYS.ERROR_RECAP_MALFORMED,
  LANG_KEYS.ERROR_RECAP_PROFILE,
  LANG_KEYS.ERROR_BATCH_PROVIDER,
  LANG_KEYS.ERROR_BATCH_MODEL,
  LANG_KEYS.ERROR_MODEL_UNAVAILABLE,
  LANG_KEYS.ERROR_MESSAGE_CHANGED,
  LANG_KEYS.ERROR_TERM_REQUEST,
  LANG_KEYS.ERROR_TERM_APPLY,
  LANG_KEYS.ERROR_PLAN_CHANGED,
  LANG_KEYS.ERROR_CHAT_ACCESS,
  LANG_KEYS.ERROR_SELECT_PROFILE,
  LANG_KEYS.ERROR_SELECT_PROFILE_CONTINUE,
  LANG_KEYS.ERROR_CHAT_GENERATION,
  LANG_KEYS.ERROR_CHAT_CONTINUATION,
] as const;

export const getClientErrorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof ApiError)) return fallback;
  if (error.details?.code === 'API_KEY_MISSING' || error.details?.code === 'API_KEY_REJECTED') {
    const keyType = error.details.keyType;
    const provider =
      typeof keyType === 'string' && Object.hasOwn(API_KEY_TYPE_LABELS, keyType)
        ? API_KEY_TYPE_LABELS[keyType as ApiKeyType]
        : undefined;
    const message = getLangAlertText(
      error.details.code === 'API_KEY_MISSING' ? LANG_KEYS.API_KEY_MISSING : LANG_KEYS.API_KEY_REJECTED,
    );
    return provider ? `${provider} ${message}` : message;
  }
  if (error.status === 503 && error.message === 'Network Error') return getLangText(LANG_KEYS.SERVER_UNAVAILABLE);
  if (error.status === 413) return getLangText(LANG_KEYS.ERROR_REQUEST_TOO_LARGE);
  const publicText = error.clientMessage ?? error.message;
  const known = knownPublicMessageKeys.find((key) => getLangText(key, 'eng') === publicText);
  if (known) return getLangText(known);
  // An explicit clientMessage is the server's public-display contract. Never
  // promote an arbitrary standard-envelope message or Error.message to it.
  return error.clientMessage?.trim() ? error.clientMessage : fallback;
};

export const processApiError = (err: unknown): ApiError => {
  if (err instanceof ApiError) return err;

  // This is the key part that handles the translation
  if (axios.isAxiosError(err) && err.response) {
    const serverError = err.response.data && typeof err.response.data === 'object' ? err.response.data : {};

    // Correctly read the "code" from the server's JSON payload
    // and map it to the "status" of the client-side ApiError.
    const statusCode = err.response.status || (typeof serverError.code === 'number' ? serverError.code : 500);

    return new ApiError(
      statusCode,
      serverError.message || 'An error occurred on the server.',
      typeof serverError.clientMessage === 'string' && serverError.clientMessage.trim()
        ? serverError.clientMessage
        : undefined,
      serverError.details,
    );
  }

  // Fallback cases for network errors or unexpected client errors
  if (axios.isAxiosError(err) && !err.response) {
    return new ApiError(503, 'Network Error', 'The server is currently unavailable.');
  }
  if (err instanceof Error) {
    return new ApiError(500, err.message);
  }

  return new ApiError(500, 'An unknown error occurred.');
};

const buildAuthenticatedHeaders = async (): Promise<Headers> => {
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept: 'application/x-ndjson',
  });
  if (await Session.doesSessionExist()) {
    const token = await Session.getAccessToken();
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
};

export interface NdjsonStreamOptions {
  /** Joins browser timing with server phase timing; generated when absent. */
  correlationId?: string;
  /**
   * Fires once when the first non-empty byte chunk arrives on the stream, before line
   * parsing - so an incomplete first chunk that yields no parsed event still counts.
   * Empty keep-alive reads never fire it.
   */
  onFirstChunk?: () => void;
}

export interface NdjsonStreamResult {
  /** Server-echoed correlation ID when present, otherwise the sent one. */
  correlationId: string;
}

const openAuthenticatedStream = async (
  url: string,
  body: unknown,
  signal?: AbortSignal,
  canRetry: boolean = true,
  correlationId: string = newCorrelationId(),
): Promise<{ response: Response; correlationId: string }> => {
  const headers = await buildAuthenticatedHeaders();
  headers.set(RITA_CORRELATION_HEADER, correlationId);
  const response = await fetch(`/api${url}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    credentials: 'include',
    signal,
  });

  if (response.status === 401 && canRetry) {
    const payload = await response
      .clone()
      .json()
      .catch(() => ({}));
    if (payload?.details?.code !== 'API_KEY_REJECTED' && (await Session.attemptRefreshingSession())) {
      return openAuthenticatedStream(url, body, signal, false, correlationId);
    }
  }

  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({}));
    throw new ApiError(
      response.status,
      errorBody.message || `Streaming request failed with status ${response.status}.`,
      errorBody.clientMessage,
      errorBody.details,
    );
  }
  return { response, correlationId };
};

export const consumeNdjsonStream = async <T>(
  url: string,
  body: unknown,
  onEvent: (event: T) => void,
  signal?: AbortSignal,
  options: NdjsonStreamOptions = {},
): Promise<NdjsonStreamResult> => {
  const sentCorrelationId = options.correlationId ?? newCorrelationId();
  const { response } = await openAuthenticatedStream(url, body, signal, true, sentCorrelationId);
  const correlationId = response.headers.get(RITA_CORRELATION_HEADER) || sentCorrelationId;
  if (!response.body) {
    throw new ApiError(502, 'Streaming response body is missing.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let firstChunkReported = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (!firstChunkReported && !done && value && value.byteLength > 0) {
        firstChunkReported = true;
        options.onFirstChunk?.();
      }
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.trim()) {
          onEvent(JSON.parse(line) as T);
        }
      }
      if (done) break;
    }

    if (buffer.trim()) {
      onEvent(JSON.parse(buffer) as T);
    }
  } finally {
    reader.releaseLock();
  }
  return { correlationId };
};

/**
 * Generates a concrete API URL path suitable for client-side API calls.
 * Inserts actual parameter values into the path.
 *
 * @param moduleName - The resource name (e.g., 'chroma', 'character', 'chat'). Should be singular.
 * @param methodName - The operation being performed (e.g., 'storeChatTurn', 'getSummary').
 * @param paramValues - Optional array of parameter values to insert into the path (e.g., ['session123', 5]). Values are URI encoded.
 * @returns The concrete API URL path string (e.g., '/api/chroma/store-chat-turn/session123'). Note: Base URL (domain) is added by apiClient.
 */
export function genApiUrl(moduleName: string, methodName: string, paramValues: (string | number)[] = []): string {
  const kebabMethod = toKebabCase(methodName);
  let path = `/${moduleName}/${kebabMethod}`; // Base path

  // Append encoded parameter values if any are provided
  if (paramValues.length > 0) {
    const encodedValues = paramValues.map((val) => encodeURIComponent(String(val))).join('/');
    path += `/${encodedValues}`;
  }

  return path;
}
