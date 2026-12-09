import type { ChatTurn } from '@rita-berenice/shared/domain';
import { createJevRerankService } from './jevRerankService.js';
import { sortByJevResults, type BaselineCandidate } from './jevRerankQuestions.js';
import { flowLogger } from '../util/jsonlLogger.js';
import { createDocumentProviderAttemptFetch } from './providerEvidence.js';

const JEV_TIMEOUT_MS = 3_000;
const hasKorean = (value: string): boolean => /[\uAC00-\uD7A3]/u.test(value);
export type JevSkipReason =
  | 'no_key'
  | 'too_few'
  | 'empty_query'
  | 'korean_query'
  | 'missing_english'
  | 'api_failed'
  | 'success';
export interface JevDiagnostic {
  reason: JevSkipReason;
  requestCount: number;
  successCount: number;
  fallbackCount: number;
  latencyMs: number;
}

/**
 * Reranks already-retrieved chat turns. This is deliberately fail-open: Jev is
 * a ranking aid, never a reason to make a chat request fail or to discard
 * baseline evidence. Missing enrichment also keeps the exact baseline order.
 */
export const rerankChatTurnsWithJev = async (
  query: string,
  turns: ChatTurn[],
  fetchFn: typeof fetch = fetch,
  onDiagnostic?: (diagnostic: JevDiagnostic) => void,
): Promise<ChatTurn[]> => {
  const apiKey = process.env.TYPESAFE_API_KEY;
  const skip = (reason: JevSkipReason) =>
    onDiagnostic?.({ reason, requestCount: 0, successCount: 0, fallbackCount: 0, latencyMs: 0 });
  if (!apiKey) {
    skip('no_key');
    return turns;
  }
  if (turns.length < 2) {
    skip('too_few');
    return turns;
  }
  if (!query.trim()) {
    skip('empty_query');
    return turns;
  }
  if (hasKorean(query)) {
    skip('korean_query');
    return turns;
  }

  const candidates = turns.map(
    (turn): BaselineCandidate => ({
      sourceId: turn.chatTurnId,
      sequence: turn.sequence,
      distance: 0,
      summary: turn.summary,
      memoryChunk: turn.memoryChunk,
      keywordList: turn.keywordList,
      topicList: turn.topicList,
      entityList: turn.entityList,
      actionList: turn.actionList,
      relationshipShiftList: turn.relationshipShiftList,
      requestEntries: turn.request.entries,
      responseEntries: turn.response.entries,
    }),
  );

  try {
    const service = createJevRerankService(
      { apiKey, timeoutMs: JEV_TIMEOUT_MS },
      createDocumentProviderAttemptFetch(fetchFn, 'typesafe-jev-rerank') as Parameters<
        typeof createJevRerankService
      >[1],
    );
    const { results, stats } = await service.scoreCandidatesBatched(query, candidates);
    const fallbackCount = results.filter((result) => result.fallback).length;
    // A partial result is unsafe: zero fallback scores would demote valid
    // baseline evidence. Apply Jev only when every candidate was evaluated.
    if (stats.apiFailureCount > 0 || results.length !== candidates.length || results.some((r) => r.fallback)) {
      flowLogger.warn('memoryEngine', 'jevRerank.fallback', {
        candidateCount: candidates.length,
        resultCount: results.length,
        apiFailureCount: stats.apiFailureCount,
        fallbackCount: results.filter((result) => result.fallback).length,
      });
      onDiagnostic?.({
        reason: stats.missingEnglishMetadataCount > 0 ? 'missing_english' : 'api_failed',
        requestCount: stats.requestCount,
        successCount: stats.successCount,
        fallbackCount,
        latencyMs: stats.totalLatencyMs,
      });
      return turns;
    }
    const byId = new Map(turns.map((turn) => [turn.chatTurnId, turn]));
    const reranked = sortByJevResults(candidates, new Map(results.map((r) => [r.sourceId, r])), 0.05);
    onDiagnostic?.({
      reason: 'success',
      requestCount: stats.requestCount,
      successCount: stats.successCount,
      fallbackCount,
      latencyMs: stats.totalLatencyMs,
    });
    return reranked.map((candidate) => byId.get(candidate.sourceId)!).filter(Boolean);
  } catch (error) {
    flowLogger.warn('memoryEngine', 'jevRerank.failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    onDiagnostic?.({ reason: 'api_failed', requestCount: 0, successCount: 0, fallbackCount: 0, latencyMs: 0 });
    return turns;
  }
};
