import type { ChatTurn } from '@rita-berenice/shared/domain';

import { getServerEnv } from '../config/env.js';
import { termStore } from '../store/termStore.js';
import { parseEntriesToConversation } from '../util/chatParseUtils.js';
import { normalizeKoreanTermKey } from '../util/termAdmissionUtils.js';
import { flowLogger } from '../util/jsonlLogger.js';
import type { TtftTimer } from '../util/ttftTimingUtils.js';
import {
  JEV_RECALL_ROUTER_ACCEPTED_CEILING,
  JEV_RECALL_ROUTER_STATE_LIMITS,
  type JevRecallRouterTermEntry,
} from './jevRecallRouterQuestions.js';
import { createJevRecallRouterService, resolveTypesafeApiKey } from './jevRecallRouterService.js';
import type { JevHttpFetch } from './jevRerankService.js';
import { createDocumentProviderAttemptFetch } from './providerEvidence.js';

const MAX_RECENT_TURNS = JEV_RECALL_ROUTER_STATE_LIMITS.recentTurns;
const MAX_TERM_ENTRIES = JEV_RECALL_ROUTER_STATE_LIMITS.termEntries;

export interface RecallRouterGateResult {
  outcome: 'fast' | 'hybrid';
  /** Router decision reason, or a gate-level reason (disabled/no_key/term_lookup_failed/router_error). */
  reason: string;
  probability: number | null;
  latencyMs: number;
  fallbackReason?: string;
  recentTurnCount: number;
  termEntryCount: number;
  source: 'jev' | 'fallback' | 'gate';
}

export interface RecallRouterGateInput {
  sessionId: string;
  userConversation: string;
  recentChatTurns: ChatTurn[];
  userName: string;
  characterName: string;
  timing?: TtftTimer;
  signal?: AbortSignal;
}

export type RecallRouterGateRunner = (input: RecallRouterGateInput) => Promise<RecallRouterGateResult>;

export interface RecallRouterGateDeps {
  isEnabled(): boolean;
  getApiKey(): string | undefined;
  fetch: JevHttpFetch;
  lookupTerms(sessionId: string): Promise<Map<string, string>>;
  timeoutMs?: number;
}

/** Bounded plain request/response text for one finalized turn (no private metadata). */
export const toPlainTurnText = (turn: ChatTurn): string =>
  [parseEntriesToConversation(turn.request.entries), parseEntriesToConversation(turn.response.entries)]
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n');

export const buildRouterRecentTurns = (turns: readonly ChatTurn[]): string[] =>
  turns.slice(-MAX_RECENT_TURNS).map(toPlainTurnText).filter(Boolean);

/** Server-owned canonical term entries whose term actually appears in the current or recent context. */
export const selectPresentTermEntries = (
  terms: Map<string, string>,
  contextText: string,
  limit = MAX_TERM_ENTRIES,
): JevRecallRouterTermEntry[] => {
  const haystack = normalizeKoreanTermKey(contextText.toLowerCase());
  const entries: JevRecallRouterTermEntry[] = [];
  for (const [koreanTerm, englishTerm] of terms) {
    const term = koreanTerm.trim();
    if (!term || !haystack.includes(normalizeKoreanTermKey(term.toLowerCase()))) continue;
    const definition = englishTerm?.trim();
    entries.push(definition ? { term, definition } : { term });
    if (entries.length >= limit) break;
  }
  return entries;
};

const defaultDeps = (): RecallRouterGateDeps => ({
  isEnabled: () => {
    try {
      return getServerEnv().RAG_RECALL_ROUTER;
    } catch {
      return false;
    }
  },
  getApiKey: () => resolveTypesafeApiKey(),
  fetch: globalThis.fetch,
  lookupTerms: (sessionId) => termStore.getExistingTermsForPrompt(sessionId),
});

/**
 * Operational gate for the Jev-only router. Never throws: every non-fast condition returns
 * `hybrid` so the caller keeps the existing recall path. No lexical/semantic override is applied
 * here; the only decision is the router's calibrated probability ceiling.
 */
export const resolveChatRecallRoute = async (
  input: RecallRouterGateInput,
  deps: RecallRouterGateDeps = defaultDeps(),
  ceiling: number = JEV_RECALL_ROUTER_ACCEPTED_CEILING,
): Promise<RecallRouterGateResult> => {
  const startedAt = Date.now();
  const recentTurns = buildRouterRecentTurns(input.recentChatTurns);
  input.timing?.mark('recallRouter.start', { recentTurnCount: recentTurns.length });

  const finish = (result: RecallRouterGateResult): RecallRouterGateResult => {
    input.timing?.mark('recallRouter.complete', {
      fast: result.outcome === 'fast',
      probability: result.probability ?? -1,
      latencyMs: result.latencyMs,
      fallback: Boolean(result.fallbackReason),
    });
    flowLogger.info('memoryEngine', 'recallRouter.complete', {
      sessionId: input.sessionId,
      mode: result.outcome,
      reason: result.reason,
      probability: result.probability,
      latencyMs: result.latencyMs,
      fallbackReason: result.fallbackReason,
      recentTurnCount: result.recentTurnCount,
      termEntryCount: result.termEntryCount,
    });
    return result;
  };

  const hybrid = (reason: string, extra: Partial<RecallRouterGateResult> = {}): RecallRouterGateResult =>
    finish({
      outcome: 'hybrid',
      reason,
      probability: extra.probability ?? null,
      latencyMs: extra.latencyMs ?? Date.now() - startedAt,
      fallbackReason: extra.fallbackReason,
      recentTurnCount: recentTurns.length,
      termEntryCount: extra.termEntryCount ?? 0,
      source: extra.source ?? 'gate',
    });

  if (!deps.isEnabled()) return hybrid('disabled');
  if (input.signal?.aborted)
    throw input.signal.reason ?? Object.assign(new Error('Recall was aborted.'), { name: 'AbortError' });
  const apiKey = deps.getApiKey();
  if (!apiKey) return hybrid('no_key');

  let termEntries: JevRecallRouterTermEntry[] = [];
  try {
    const terms = await deps.lookupTerms(input.sessionId);
    if (input.signal?.aborted)
      throw input.signal.reason ?? Object.assign(new Error('Recall was aborted.'), { name: 'AbortError' });
    termEntries = selectPresentTermEntries(terms, [input.userConversation, ...recentTurns].join('\n'));
  } catch (error) {
    flowLogger.warn('memoryEngine', 'recallRouter.termLookupFailed', {
      sessionId: input.sessionId,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return hybrid('term_lookup_failed');
  }

  try {
    const service = createJevRecallRouterService(
      { apiKey, timeoutMs: deps.timeoutMs },
      createDocumentProviderAttemptFetch(
        deps.fetch as unknown as typeof fetch,
        'typesafe-jev-recall',
      ) as unknown as JevHttpFetch,
    );
    const decision = await service.routeRecall(
      {
        currentTurn: input.userConversation,
        recentTurns,
        participantNames: [input.userName, input.characterName],
        termEntries,
      },
      ceiling,
      input.signal,
    );
    return finish({
      outcome: decision.mode,
      reason: decision.reason,
      probability: decision.probability,
      latencyMs: decision.latencyMs,
      fallbackReason: decision.fallbackReason,
      recentTurnCount: recentTurns.length,
      termEntryCount: termEntries.length,
      source: decision.source,
    });
  } catch (error) {
    if (input.signal?.aborted) throw error;
    flowLogger.warn('memoryEngine', 'recallRouter.failed', {
      sessionId: input.sessionId,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return hybrid('router_error');
  }
};

/** Production runner: default deps and the accepted ceiling. */
export const runChatRecallRoute: RecallRouterGateRunner = (input) => resolveChatRecallRoute(input);
