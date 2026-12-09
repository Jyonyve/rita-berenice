import type { AiModelInfo } from '@rita-berenice/shared/domain';

/** Secret-free snapshot for one item; values match the synchronous structured document prompt. */
export interface DocumentBatchRequest {
  itemId: string;
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  schema: Record<string, unknown>;
  temperature?: number;
  maxTokens: number;
}

export interface ProviderBatchClient {
  preflight: () => Promise<void>;
  submit: (batchId: string, requests: DocumentBatchRequest[]) => Promise<{ externalId: string; raw: unknown }>;
  retrieve: (
    externalId: string,
    requests?: DocumentBatchRequest[],
  ) => Promise<{ status: string; results?: unknown[]; error?: unknown; raw?: unknown }>;
  reconcile?: (
    batchId: string,
    itemIds: string[],
    createdAt: string,
  ) => Promise<
    | {
        externalId?: string;
        status?: 'matched' | 'pending' | 'unresolved';
        results?: unknown[];
        raw: unknown;
      }
    | undefined
  >;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The hook must persist the request before calling send, and persist the response or error before returning. */
export type BatchHttpAttempt = (
  request: { method: string; path: string; url: string; headers: Record<string, string>; body: Uint8Array },
  send: (signal?: AbortSignal) => Promise<Response>,
) => Promise<Response>;

const jsonHeaders = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' });
export class UnsupportedBatchModelError extends Error {
  constructor(provider: string, model: string) {
    super(`${provider} reports that ${model} does not support Batch.`);
    this.name = 'UnsupportedBatchModelError';
  }
}
export class ProviderHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly rawBody: string,
    action = 'Provider batch request',
  ) {
    super(`${action} failed (${status}): ${rawBody}`);
    this.name = 'ProviderHttpError';
  }
  get definiteRejection(): boolean {
    return this.status >= 400 && this.status < 500;
  }
}

const readText = async (response: Response, action = 'Provider batch request'): Promise<string> => {
  const text = await response.text();
  if (!response.ok) throw new ProviderHttpError(response.status, text, action);
  return text;
};
const readBody = async (
  response: Response,
  action = 'Provider batch request',
): Promise<{ value: any; text: string }> => {
  const text = await readText(response, action);
  try {
    return { value: JSON.parse(text), text };
  } catch {
    throw new Error(`${action} returned invalid JSON: ${text}`);
  }
};
const json = async (response: Response): Promise<any> => (await readBody(response)).value;
const parseJsonl = (text: string): unknown[] =>
  text
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { parse_error: 'Provider returned invalid JSONL.', raw_line: line };
      }
    });
const messagesToArray = (request: DocumentBatchRequest) =>
  request.messages.map(({ role, content }) => ({ role, content }));
// OpenRouter's Google Vertex schema translation accepts these equivalent type unions where the saved anyOf form fails.
// Keep the immutable snapshot and server-side generatedDocumentSchema validation unchanged.
const openRouterNullableFields = {
  issuer: { type: 'string', constraints: ['minLength', 'maxLength', 'pattern', 'format'] },
  eventKey: { type: 'string', constraints: ['minLength', 'maxLength', 'pattern', 'format'] },
  viewpoint: { type: 'string', constraints: ['minLength', 'maxLength', 'pattern', 'format'] },
  inWorldTime: { type: 'string', constraints: ['minLength', 'maxLength', 'pattern', 'format'] },
  documentKind: { type: 'string', constraints: ['minLength', 'maxLength', 'pattern', 'format'] },
  timelineOrder: {
    type: 'integer',
    constraints: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
  },
} as const;
const openRouterSchemaAnnotations = new Set([
  'title',
  'description',
  '$comment',
  'default',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
]);
const normalizeOpenRouterNullablePrimitiveSchema = (schema: unknown): unknown => {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const root = schema as Record<string, unknown>;
  if (!root.properties || typeof root.properties !== 'object' || Array.isArray(root.properties)) return schema;

  const properties = root.properties as Record<string, unknown>;
  const normalizedProperties = { ...properties };
  let changed = false;
  for (const [name, { type, constraints: allowedConstraints }] of Object.entries(openRouterNullableFields)) {
    const candidate = properties[name];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const nullable = candidate as Record<string, unknown>;
    if (!Array.isArray(nullable.anyOf) || nullable.anyOf.length !== 2) continue;
    if (Object.keys(nullable).some((key) => key !== 'anyOf' && !openRouterSchemaAnnotations.has(key))) continue;

    const [first, second] = nullable.anyOf as unknown[];
    const isNullBranch = (branch: unknown): branch is Record<string, unknown> =>
      !!branch &&
      typeof branch === 'object' &&
      !Array.isArray(branch) &&
      Object.keys(branch).length === 1 &&
      (branch as Record<string, unknown>).type === 'null';
    const primitive = isNullBranch(first) ? second : isNullBranch(second) ? first : undefined;
    if (!primitive || typeof primitive !== 'object' || Array.isArray(primitive)) continue;
    const branch = primitive as Record<string, unknown>;
    if (
      branch.type !== type ||
      Object.keys(branch).some((key) => key !== 'type' && !(allowedConstraints as readonly string[]).includes(key))
    )
      continue;

    const typeConstraints = Object.fromEntries(Object.entries(branch).filter(([key]) => key !== 'type'));
    const annotations = Object.fromEntries(Object.entries(nullable).filter(([key]) => key !== 'anyOf'));
    normalizedProperties[name] = { type: [type, 'null'], ...typeConstraints, ...annotations };
    changed = true;
  }

  return changed ? { ...root, properties: normalizedProperties } : schema;
};
const checkModel = async (
  fetcher: FetchLike,
  url: string,
  headers: Record<string, string>,
  name: string,
): Promise<any> => {
  const response = await fetcher(url, { headers });
  if (!response.ok) throw new ProviderHttpError(response.status, await response.text(), `${name} model preflight`);
  return response.json();
};

/** Provider-specific HTTP contracts. fetch has no automatic POST retry, which is deliberate. */
export const createDocumentBatchProvider = (
  modelInfo: AiModelInfo,
  apiKey: string,
  transport: FetchLike = fetch,
  now: () => Date = () => new Date(),
  attempt: BatchHttpAttempt = (_request, send) => send(),
): ProviderBatchClient => {
  const fetcher: FetchLike = async (input, init) => {
    const request = new Request(input, init);
    const bytes = new Uint8Array(await request.clone().arrayBuffer());
    const url = new URL(request.url);
    const allowedQuery = new Set([
      'limit',
      'created_after',
      'created_before',
      'after',
      'before_id',
      'pageSize',
      'pageToken',
      'alt',
    ]);
    if (url.username || url.password || [...url.searchParams.keys()].some((key) => !allowedQuery.has(key)))
      throw new Error('Unsafe batch provider URL; refusing dispatch.');
    const safeHeaders: Record<string, string> = {};
    for (const name of ['content-type', 'anthropic-version']) {
      const value = request.headers.get(name);
      if (value) safeHeaders[name] = value;
    }
    let sent = false;
    return attempt(
      { method: request.method, path: url.pathname, url: request.url, headers: safeHeaders, body: bytes.slice() },
      (signal) => {
        if (sent) throw new Error('A batch HTTP attempt can only be sent once.');
        sent = true;
        return transport(request.url, {
          ...init,
          headers: init?.body instanceof FormData ? Object.fromEntries(request.headers) : init?.headers,
          body: init?.body instanceof FormData ? bytes : init?.body,
          redirect: 'manual',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
        });
      },
    );
  };
  const { platform, provider, model } = modelInfo;
  if (platform === 'openrouter') {
    const base = 'https://openrouter.ai/api/v1';
    return {
      preflight: async () => {
        const [author, ...slug] = model.split('/');
        if (!author || !slug.length) throw new Error('OpenRouter model id is invalid.');
        await checkModel(
          fetcher,
          `${base}/model/${encodeURIComponent(author)}/${encodeURIComponent(slug.join('/'))}`,
          jsonHeaders(apiKey),
          'OpenRouter',
        );
      },
      submit: async (batchId, requests) => {
        const body = {
          endpoint: '/v1/chat/completions',
          model,
          requests: requests.map((request) => ({
            custom_id: request.itemId,
            body: {
              model,
              messages: messagesToArray(request),
              ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
              max_tokens: request.maxTokens,
              ...(provider === 'google' && model === 'google/gemini-4-argon'
                ? { provider: { order: ['google-vertex'], allow_fallbacks: false } }
                : {}),
              response_format: {
                type: 'json_schema',
                json_schema: {
                  name: 'json_output_tool',
                  strict: false,
                  schema:
                    provider === 'google' ? normalizeOpenRouterNullablePrimitiveSchema(request.schema) : request.schema,
                },
              },
            },
          })),
        };
        const result = await json(
          await fetcher(`${base}/batches`, {
            method: 'POST',
            headers: jsonHeaders(apiKey),
            body: JSON.stringify(body),
          }),
        );
        return { externalId: requiredString(result.id, 'OpenRouter batch id'), raw: result };
      },
      retrieve: async (externalId) => {
        const result = await json(
          await fetcher(`${base}/batches/${encodeURIComponent(externalId)}`, { headers: jsonHeaders(apiKey) }),
        );
        return {
          status: result.status,
          results: Array.isArray(result.results) ? result.results : undefined,
          error: result.error,
          raw: result,
        };
      },
      reconcile: async (_batchId, itemIds, createdAt) => {
        // Lists are workspace-wide and contain metadata only. Time/model/endpoint
        // narrow which detail records we inspect; only the complete custom_id set
        // can establish identity. A page cap is uncertainty, never proof of absence.
        const start = Math.floor((Date.parse(createdAt) - 5 * 60_000) / 1000);
        const end = Math.floor((now().getTime() + 60_000) / 1000);
        const expected = new Set(itemIds);
        if (expected.size !== itemIds.length || expected.size === 0)
          return { status: 'unresolved', raw: { reason: 'invalid_expected_item_ids', expectedItemIds: itemIds } };
        const pages: unknown[] = [];
        const details: unknown[] = [];
        const requestUrls: string[] = [];
        const candidates: Array<{ id: string; status: string }> = [];
        let after: string | undefined;
        const seenCursors = new Set<string>();
        for (let page = 0; page < 20; page += 1) {
          const query = new URLSearchParams({
            limit: '100',
            created_after: String(start),
            created_before: String(end),
          });
          // Omit status filters so transient `finalizing` and `cancelling` objects
          // remain visible; OpenRouter does not accept those as filter values.
          if (after) query.set('after', after);
          const url = `${base}/batches?${query}`;
          requestUrls.push(url);
          let listing: any;
          let rawText: string;
          try {
            const response = await fetcher(url, { headers: jsonHeaders(apiKey) });
            ({ value: listing, text: rawText } = await readBody(response, 'OpenRouter batch list'));
          } catch (error) {
            const evidenceError = error instanceof Error ? error : new Error(String(error));
            Object.assign(evidenceError, { reconciliationEvidence: { requestUrls, pages, details } });
            throw evidenceError;
          }
          pages.push({ url: `${base}/batches?${query}`, body: listing, rawText });
          if (
            !listing ||
            listing.object !== 'list' ||
            !Array.isArray(listing.data) ||
            typeof listing.has_more !== 'boolean'
          )
            return { status: 'unresolved', raw: { pages, reason: 'malformed_list_response' } };
          for (const batch of listing.data) {
            if (batch?.model !== model || batch?.endpoint !== '/v1/chat/completions' || typeof batch?.id !== 'string')
              continue;
            if (typeof batch.created_at !== 'number' || batch.created_at < start || batch.created_at > end) continue;
            candidates.push({ id: batch.id, status: typeof batch.status === 'string' ? batch.status : 'unknown' });
          }
          if (listing.has_more !== true) break;
          const cursor = listing.last_id;
          if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor) || cursor === after)
            return { status: 'unresolved', raw: { pages, candidates, reason: 'invalid_or_repeated_cursor' } };
          seenCursors.add(cursor);
          after = cursor;
          if (page === 19) return { status: 'unresolved', raw: { pages, candidates, reason: 'page_bound_exhausted' } };
        }
        if (candidates.length > 50)
          return { status: 'unresolved', raw: { pages, candidates, reason: 'candidate_bound_exhausted' } };
        const matches: Array<{ id: string; results: unknown[] }> = [];
        let detailPending = false;
        for (const candidate of candidates) {
          const url = `${base}/batches/${encodeURIComponent(candidate.id)}`;
          requestUrls.push(url);
          let detail: any;
          let rawText: string;
          try {
            const response = await fetcher(url, { headers: jsonHeaders(apiKey) });
            ({ value: detail, text: rawText } = await readBody(response, 'OpenRouter batch detail'));
          } catch (error) {
            const evidenceError = error instanceof Error ? error : new Error(String(error));
            Object.assign(evidenceError, { reconciliationEvidence: { requestUrls, pages, details, candidates } });
            throw evidenceError;
          }
          details.push({ id: candidate.id, body: detail, rawText });
          if (
            !detail ||
            detail.id !== candidate.id ||
            detail.model !== model ||
            detail.endpoint !== '/v1/chat/completions'
          )
            return {
              status: 'unresolved',
              raw: { pages, candidates, details, reason: 'malformed_or_incompatible_detail' },
            };
          if (['validating', 'in_progress', 'finalizing', 'cancelling'].includes(detail.status)) {
            detailPending = true;
            continue;
          }
          if (!['completed', 'failed', 'expired', 'cancelled'].includes(detail.status))
            return { status: 'unresolved', raw: { pages, candidates, details, reason: 'unknown_detail_status' } };
          if (detail.status !== 'completed') continue;
          if (!Array.isArray(detail.results))
            return { status: 'unresolved', raw: { pages, candidates, details, reason: 'completed_without_results' } };
          const ids = detail.results.map((entry: any) => entry?.custom_id);
          const actual = new Set(ids);
          if (ids.some((id: unknown) => typeof id !== 'string') || actual.size !== ids.length) continue;
          if (actual.size === expected.size && [...expected].every((id) => actual.has(id)))
            matches.push({ id: candidate.id, results: detail.results });
        }
        if (matches.length > 1)
          return { status: 'unresolved', raw: { pages, candidates, details, reason: 'multiple_exact_matches' } };
        if (detailPending)
          return {
            status: 'pending',
            raw: {
              pages,
              candidates,
              details,
              reason: matches.length ? 'other_candidates_still_pending' : 'candidate_not_completed',
            },
          };
        if (matches.length === 1)
          return {
            externalId: matches[0]!.id,
            status: 'matched',
            results: matches[0]!.results,
            raw: { pages, candidates, details, matchedId: matches[0]!.id },
          };
        return { status: 'unresolved', raw: { pages, candidates, details, reason: 'no_exact_match' } };
      },
    };
  }

  if (platform === 'direct' && provider === 'openai') {
    return {
      preflight: async () => {
        await checkModel(
          fetcher,
          `https://api.openai.com/v1/models/${encodeURIComponent(model)}`,
          { Authorization: `Bearer ${apiKey}` },
          'OpenAI',
        );
      },
      submit: async (batchId, requests) => {
        const jsonl = `${requests
          .map((request) =>
            JSON.stringify({
              custom_id: request.itemId,
              method: 'POST',
              url: '/v1/chat/completions',
              body: {
                model,
                messages: messagesToArray(request),
                ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
                max_tokens: request.maxTokens,
                response_format: {
                  type: 'json_schema',
                  json_schema: { name: 'json_output_tool', strict: false, schema: request.schema },
                },
              },
            }),
          )
          .join('\n')}\n`;
        const upload = new FormData();
        upload.append('purpose', 'batch');
        upload.append('file', new Blob([jsonl], { type: 'application/jsonl' }), `${batchId}.jsonl`);
        const file = await json(
          await fetcher('https://api.openai.com/v1/files', {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}` },
            body: upload,
          }),
        );
        const created = await json(
          await fetcher('https://api.openai.com/v1/batches', {
            method: 'POST',
            headers: jsonHeaders(apiKey),
            body: JSON.stringify({
              input_file_id: requiredString(file.id, 'OpenAI input file id'),
              endpoint: '/v1/chat/completions',
              completion_window: '24h',
              metadata: { rita_document_batch_id: batchId },
            }),
          }),
        );
        return { externalId: requiredString(created.id, 'OpenAI batch id'), raw: { inputFile: file, batch: created } };
      },
      retrieve: async (externalId) => {
        const result = await json(
          await fetcher(`https://api.openai.com/v1/batches/${encodeURIComponent(externalId)}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
          }),
        );
        if (!['completed', 'failed', 'expired', 'cancelled'].includes(result.status))
          return { status: result.status, raw: result };
        const ids = [result.output_file_id, result.error_file_id].filter((id): id is string => typeof id === 'string');
        const lines = await Promise.all(
          ids.map(async (id) => {
            const response = await fetcher(`https://api.openai.com/v1/files/${encodeURIComponent(id)}/content`, {
              headers: { Authorization: `Bearer ${apiKey}` },
            });
            const text = await readText(response, 'OpenAI batch result download');
            return { results: parseJsonl(text), text };
          }),
        );
        return {
          status: result.status,
          results: lines.flatMap((line) => line.results),
          error: result.errors,
          raw: { batch: result, outputJsonl: lines.map((line) => line.text) },
        };
      },
      reconcile: async (batchId) => {
        let after: string | undefined;
        for (let page = 0; page < 100; page += 1) {
          const query = new URLSearchParams({ limit: '100' });
          if (after) query.set('after', after);
          const listing = await json(
            await fetcher(`https://api.openai.com/v1/batches?${query}`, {
              headers: { Authorization: `Bearer ${apiKey}` },
            }),
          );
          const rows = Array.isArray(listing.data) ? listing.data : [];
          const match = rows.find((row: any) => row?.metadata?.rita_document_batch_id === batchId);
          if (match && typeof match.id === 'string') return { externalId: match.id, raw: match };
          if (!listing.has_more || rows.length === 0) break;
          after = rows.at(-1)?.id;
          if (!after) break;
        }
        return undefined;
      },
    };
  }

  if (platform === 'direct' && provider === 'anthropic') {
    const base = 'https://api.anthropic.com/v1/messages/batches';
    const headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
    return {
      preflight: async () => {
        const modelInfo = await checkModel(
          fetcher,
          `https://api.anthropic.com/v1/models/${encodeURIComponent(model)}`,
          headers,
          'Anthropic',
        );
        if (modelInfo.capabilities?.batch?.supported === false)
          throw new UnsupportedBatchModelError('Anthropic', model);
      },
      submit: async (_batchId, requests) => {
        const result = await json(
          await fetcher(base, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              requests: requests.map((request) => {
                const [system, ...messages] = request.messages;
                return {
                  custom_id: request.itemId,
                  params: {
                    model,
                    max_tokens: request.maxTokens,
                    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
                    system: system?.content ?? '',
                    messages: messages.map(({ role, content }) => ({ role, content })),
                    tools: [
                      {
                        name: 'json_output_tool',
                        description: 'Return the document in the required schema.',
                        input_schema: request.schema,
                      },
                    ],
                    tool_choice: { type: 'tool', name: 'json_output_tool' },
                  },
                };
              }),
            }),
          }),
        );
        return { externalId: requiredString(result.id, 'Anthropic batch id'), raw: result };
      },
      retrieve: async (externalId) => {
        const result = await json(await fetcher(`${base}/${encodeURIComponent(externalId)}`, { headers }));
        if (
          result.processing_status !== 'ended' &&
          result.processing_status !== 'canceled' &&
          result.processing_status !== 'expired'
        )
          return { status: result.processing_status, raw: result };
        const response = await fetcher(`${base}/${encodeURIComponent(externalId)}/results`, { headers });
        const text = await readText(response, 'Anthropic result download');
        const lines = parseJsonl(text);
        return {
          status: result.processing_status,
          results: lines,
          error: result.error,
          raw: { batch: result, resultsJsonl: text },
        };
      },
      reconcile: async (_batchId, itemIds) => {
        const expected = new Set(itemIds);
        let beforeId: string | undefined;
        for (let page = 0; page < 100; page += 1) {
          const query = new URLSearchParams({ limit: '100' });
          if (beforeId) query.set('before_id', beforeId);
          const listing = await json(await fetcher(`${base}?${query}`, { headers }));
          const rows = Array.isArray(listing.data) ? listing.data : [];
          for (const batch of rows) {
            if (!['ended', 'canceled', 'expired'].includes(batch.processing_status) || typeof batch.id !== 'string')
              continue;
            const response = await fetcher(`${base}/${encodeURIComponent(batch.id)}/results`, { headers });
            const text = await readText(response, 'Anthropic batch reconciliation results');
            const results = parseJsonl(text);
            const ids = results.map((entry: any) => entry?.custom_id);
            const actual = new Set(ids);
            if (
              ids.every((id) => typeof id === 'string') &&
              actual.size === ids.length &&
              actual.size === expected.size &&
              [...expected].every((id) => actual.has(id))
            )
              return { externalId: batch.id, status: 'matched' as const, results, raw: { batch, resultsJsonl: text } };
          }
          if (!listing.has_more || rows.length === 0) break;
          beforeId = rows.at(-1)?.id;
          if (!beforeId) break;
        }
        return undefined;
      },
    };
  }

  if (platform === 'direct' && provider === 'google') {
    const base = 'https://generativelanguage.googleapis.com/v1beta';
    const headers = { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' };
    return {
      preflight: async () => {
        const name = model.startsWith('models/') ? model : `models/${model}`;
        const value = await checkModel(fetcher, `${base}/${name}`, headers, 'Google');
        const methods = value.supportedGenerationMethods;
        if (!Array.isArray(methods) || !methods.includes('generateContent'))
          throw new Error('Google model does not support batch generateContent.');
      },
      submit: async (batchId, requests) => {
        const modelName = model.startsWith('models/') ? model : `models/${model}`;
        const result = await json(
          await fetcher(`${base}/${modelName}:batchGenerateContent`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              batch: {
                displayName: `rita-document-${batchId}`,
                inputConfig: {
                  requests: {
                    requests: requests.map((request) => {
                      const [system, ...messages] = request.messages;
                      return {
                        request: {
                          contents: messages.map(({ content }) => ({ role: 'user', parts: [{ text: content }] })),
                          systemInstruction: { parts: [{ text: system?.content ?? '' }] },
                          generationConfig: {
                            ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
                            maxOutputTokens: request.maxTokens,
                            responseMimeType: 'application/json',
                            responseSchema: request.schema,
                          },
                        },
                        metadata: { key: request.itemId },
                      };
                    }),
                  },
                },
              },
            }),
          }),
        );
        return { externalId: requiredString(result.name, 'Google batch name'), raw: result };
      },
      retrieve: async (externalId, requests) => {
        const result = await json(await fetcher(`${base}/${externalId.replace(/^models\//u, 'models/')}`, { headers }));
        const state = String(result.metadata?.state ?? result.state ?? '')
          .replace(/^JOB_STATE_/u, '')
          .toLowerCase();
        const terminal = ['succeeded', 'partially_succeeded', 'failed', 'cancelled', 'expired'].includes(state);
        if (!terminal) return { status: state || 'processing', raw: result };
        const output = result.output?.inlinedResponses?.inlinedResponses ?? result.dest?.inlinedResponses;
        let results: unknown[] | undefined;
        if (Array.isArray(output)) {
          results = output.map((value: any) => ({
            key: value?.metadata?.key,
            response: value?.response ?? value?.output?.response,
            error: value?.error ?? value?.output?.error,
          }));
        } else if (result.output?.responsesFile) {
          const fileName = encodeURIComponent(result.output.responsesFile);
          const downloaded = await fetcher(
            `https://generativelanguage.googleapis.com/download/v1beta/${fileName}:download?alt=media`,
            { headers },
          );
          const text = await readText(downloaded, 'Google batch result download');
          // Google documents file output in the same order as the input request
          // array; restore the persisted item identity from that stable order.
          results = parseJsonl(text).map((entry: any, index) => ({
            key: entry?.metadata?.key ?? requests?.[index]?.itemId,
            response: entry?.response ?? entry,
            error: entry?.error,
            parse_error: entry?.parse_error,
            raw: entry,
          }));
          result.output.responsesFileJsonl = text;
        }
        return { status: state, results, error: result.error, raw: result };
      },
      reconcile: async (batchId) => {
        let pageToken: string | undefined;
        const expectedDisplayName = `rita-document-${batchId}`;
        for (let page = 0; page < 100; page += 1) {
          const query = new URLSearchParams({ pageSize: '100' });
          if (pageToken) query.set('pageToken', pageToken);
          const listing = await json(await fetcher(`${base}/batches?${query}`, { headers }));
          const operations = Array.isArray(listing.operations) ? listing.operations : [];
          const match = operations.find(
            (operation: any) =>
              operation?.metadata?.batch?.displayName === expectedDisplayName ||
              operation?.response?.displayName === expectedDisplayName ||
              operation?.displayName === expectedDisplayName,
          );
          const name = match?.name ?? match?.response?.name;
          if (typeof name === 'string') return { externalId: name, raw: match };
          pageToken = listing.nextPageToken;
          if (!pageToken) break;
        }
        return undefined;
      },
    };
  }

  throw new Error(`Document batch is not supported for selected model route ${platform}/${provider}.`);
};

const requiredString = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value) throw new Error(`Provider response did not include ${label}.`);
  return value;
};

/** Normalize results by explicit item identity; never infer mapping from response order. */
export const normalizeDocumentBatchResults = (
  provider: string,
  results: unknown[] | undefined,
  platform = 'direct',
): Map<
  string,
  { raw: unknown; text?: string; error?: string; failureKind?: 'provider_terminal' | 'invalid_output' }
> => {
  const output = new Map<
    string,
    { raw: unknown; text?: string; error?: string; failureKind?: 'provider_terminal' | 'invalid_output' }
  >();
  for (const value of results ?? []) {
    if (!value || typeof value !== 'object') continue;
    const entry = value as Record<string, any>;
    const id =
      platform === 'openrouter'
        ? (entry.custom_id ?? entry.customId)
        : provider === 'google'
          ? (entry.key ?? entry.metadata?.key)
          : (entry.custom_id ?? entry.customId);
    if (typeof id !== 'string' || !id) continue;
    let text: string | undefined;
    let error: string | undefined;
    let failureKind: 'provider_terminal' | 'invalid_output' | undefined;
    if (platform === 'openrouter') {
      const response = entry.response;
      error =
        entry.error?.message ??
        (entry.error ? JSON.stringify(entry.error) : undefined) ??
        (response && response.status_code >= 400 ? JSON.stringify(response.body) : undefined);
      text = response?.body?.choices?.[0]?.message?.content;
      if (response?.body?.choices?.[0]?.finish_reason === 'length') {
        error = 'Provider output was truncated at the output token limit (finish_reason=length).';
        failureKind = 'provider_terminal';
      }
    } else if (provider === 'openai') {
      const response = entry.response;
      error =
        entry.error?.message ?? (response && response.status_code >= 400 ? JSON.stringify(response.body) : undefined);
      text = response?.body?.choices?.[0]?.message?.content;
      if (response?.body?.choices?.[0]?.finish_reason === 'length') {
        error = 'Provider output was truncated at the output token limit (finish_reason=length).';
        failureKind = 'provider_terminal';
      }
    } else if (provider === 'anthropic') {
      const result = entry.result ?? {};
      error = result.type === 'succeeded' ? undefined : JSON.stringify(result.error ?? result);
      const message = result.message;
      const block = message?.content?.find((part: any) => part.type === 'tool_use' && part.name === 'json_output_tool');
      text = block
        ? JSON.stringify(block.input)
        : message?.content
            ?.filter((part: any) => part.type === 'text')
            .map((part: any) => part.text)
            .join('');
    } else if (provider === 'google') {
      const response = entry.response;
      error = entry.parse_error ?? entry.error?.message ?? response?.error?.message;
      if (entry.parse_error) failureKind = 'invalid_output';
      else text = response?.candidates?.[0]?.content?.parts?.map((part: any) => part.text ?? '').join('');
      if (response?.candidates?.[0]?.finishReason === 'MAX_TOKENS') {
        error = 'Provider output was truncated at the output token limit (finishReason=MAX_TOKENS).';
        failureKind = 'provider_terminal';
      }
    } else {
      const result = entry.result ?? entry.response;
      error = entry.error?.message ?? result?.error?.message;
      text = result?.choices?.[0]?.message?.content;
    }
    if (output.has(id))
      output.set(id, { raw: value, error: 'duplicate provider result identity', failureKind: 'invalid_output' });
    else
      output.set(id, {
        raw: value,
        text,
        error,
        ...(failureKind ? { failureKind } : error ? { failureKind: 'provider_terminal' as const } : {}),
      });
  }
  return output;
};
