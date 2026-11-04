/** Shared transport contract for server-side Jev System One calls. */
export const TYPESAFE_SYSTEM_ONE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone' as const;

export const resolveTypesafeApiKey = (explicitKey?: string, env: NodeJS.ProcessEnv = process.env): string | undefined =>
  explicitKey || env.TYPESAFE_API_KEY || undefined;

export const buildTypesafeSystemOneRequest = (apiKey: string, body: unknown, signal?: AbortSignal) => ({
  url: TYPESAFE_SYSTEM_ONE_ENDPOINT,
  init: {
    method: 'POST' as const,
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  },
});
