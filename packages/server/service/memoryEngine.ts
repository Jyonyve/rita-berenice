// src/server/services/memoryEngine.ts

import { MemoryResponse } from '@rita-berenice/shared/api';
import { LangCode, DEFAULT_EMOTION, NA } from '@rita-berenice/shared/config';
import {
  ApiError,
  CharacterInfo,
  ChatTurn,
  HistoryInfo,
  LoreInfo,
  ProfileInfo,
  RecapInfo,
} from '@rita-berenice/shared/domain';
import { parseSessionId, convertArrayToString, resolveUtilityModelInfo } from '@rita-berenice/shared/util';
import { ChatCompletionMessageParam } from 'openai/resources/index.mjs';
import { characterStore } from '../store/characterStore.js';
import { sessionStore } from '../store/sessionStore.js';
import { chatStore } from '../store/chatStore.js';
import { historyStore } from '../store/historyStore.js';
import { loreStore } from '../store/loreStore.js';
import { documentStore, documentToEmbeddingContent } from '../store/documentStore.js';
import { profileStore } from '../store/profileStore.js';
import { recapStore } from '../store/recapStore.js';
import { termStore } from '../store/termStore.js';
import { parseEntriesToConversation } from '../util/chatParseUtils.js';
import { flowLogger } from '../util/jsonlLogger.js';
import { boostByCriticalTerm, mapLoreContexts, mapHistoryContexts } from '../util/llmUtils.js';
import { expandWithFollowingItems } from '../util/ragContinuityUtils.js';
import {
  boostByQueryTerms,
  countQueryTermHits,
  extractRetrievalBoostTerms,
  hasEarliestEventIntent,
  selectEarliestRelevantMatches,
  selectHighConfidenceQueryMatches,
} from '../util/ragKeywordUtils.js';
import { createRagTraceContext, traceRagEvent } from '../util/ragTraceUtils.js';
import { createChatTurnMetadataSchema } from '../util/schemaUtils.js';
import { handleServiceError } from '../util/serviceHelpers.js';
import { buildChatTurnMetadataPrompt } from '../util/templateUtils.js';
import { createQueryEmbeddingCache } from './embeddingService.js';
import { llmService } from './llmService.js';
import { ragQueryService } from './ragQueryService.js';
import { rerankChatTurnsWithJev } from './jevRerankIntegration.js';
import type { JevDiagnostic } from './jevRerankIntegration.js';
import { resolveChatRecallRoute, type RecallRouterGateRunner } from './recallRouterGate.js';
import type { TtftTimer } from '../util/ttftTimingUtils.js';

export const resolveTrustedRecallIdentity = (
  sessionId: string,
  userId: string,
  characterInfo: CharacterInfo,
  profileInfo: ProfileInfo,
) => {
  const { characterId } = parseSessionId(sessionId);
  if (
    characterInfo.characterId !== characterId ||
    profileInfo.sessionId !== sessionId ||
    profileInfo.userId !== userId
  ) {
    throw new ApiError(403, 'Memory recall context does not match the server-owned session.');
  }
  return {
    characterId,
    characterOwnerUserId: characterInfo.userId,
    characterName: characterInfo.showName,
    userName: profileInfo.showName,
  };
};

/**
 * Semantic recall limits passed to each store below. They pin the strict maximum number of
 * semantic IDs the concurrent keyword overfetch must be able to absorb, so the prefetch window
 * reproduces the previous "SQL NOT IN semantic ids" result exactly.
 */
export const RECALL_SEMANTIC_LIMITS = {
  chat: 30,
  lore: 10,
  history: 10,
  recap: 20,
} as const;

/** Keyword fallback final slice and pool (the old helpers' `Math.max(limit * 5, 50)`). */
export const KEYWORD_FALLBACK_LIMIT = 10;
export const KEYWORD_CANDIDATE_POOL = Math.max(KEYWORD_FALLBACK_LIMIT * 5, 50);

/** Overfetch per type = the original 50-candidate pool + that type's semantic result bound. */
export const KEYWORD_PREFETCH_LIMITS = {
  chat: KEYWORD_CANDIDATE_POOL + RECALL_SEMANTIC_LIMITS.chat,
  lore: KEYWORD_CANDIDATE_POOL + RECALL_SEMANTIC_LIMITS.lore,
  history: KEYWORD_CANDIDATE_POOL + RECALL_SEMANTIC_LIMITS.history,
  recap: KEYWORD_CANDIDATE_POOL + RECALL_SEMANTIC_LIMITS.recap,
} as const;

const throwIfRecallAborted = (signal?: AbortSignal): void => {
  if (!signal?.aborted) return;
  const error = new Error('Memory recall was aborted.');
  error.name = 'AbortError';
  throw error;
};

/**
 * Removes the semantic IDs from an ordered keyword pool and truncates back to the original pool
 * size.
 *
 * This is equivalent to running the keyword SQL with `NOT IN` semantic IDs: every excluded ID can
 * push the Nth survivor at most K positions later, so a pool overfetched by K = the semantic
 * limit still contains all of the original 50 survivors in the same total order. Pure and
 * exported so the equivalence is unit-testable.
 */
export const filterKeywordPoolByExcludedIds = <T>(
  pool: readonly T[],
  excludedIds: ReadonlySet<string>,
  getId: (item: T) => string,
  poolSize: number,
): T[] => pool.filter((item) => !excludedIds.has(getId(item))).slice(0, poolSize);

/**
 * The unchanged keyword ranking: query-term hit count descending, then the SQL pool's stable
 * index order, then the 10-item slice. Pure and exported so order/selection is unit-testable.
 */
export const rankKeywordCandidates = <T>(
  candidates: readonly T[],
  boostTerms: string[],
  limit: number = KEYWORD_FALLBACK_LIMIT,
): T[] =>
  candidates
    .map((item, index) => ({ item, index, hitCount: countQueryTermHits(JSON.stringify(item), boostTerms) }))
    .filter((entry) => entry.hitCount > 0)
    .sort((left, right) => right.hitCount - left.hitCount || left.index - right.index)
    .slice(0, limit)
    .map((entry) => entry.item);

/** The recent-turns-only memory context used by the recall fallback and the fast router path. */
export const buildRecentTurnsOnlyMemoryResponse = (
  langCode: LangCode,
  recentChatTurns: ChatTurn[],
): MemoryResponse => ({
  langCode,
  shortTermHistory: recentChatTurns,
  longTermHistory: [],
  relevantLore: [],
  relevantHistory: [],
  factualRecapSummary: '',
  relationshipRecapSummary: '',
});

export const assertChatTurnVisibility = async (turn: ChatTurn) => {
  const { characterId } = parseSessionId(turn.sessionId);
  const storedSession = (await sessionStore.getSession(turn.sessionId)).sessionInfo;
  if (
    !storedSession ||
    storedSession.userId !== turn.userId ||
    storedSession.characterId !== characterId ||
    turn.characterId !== characterId
  ) {
    throw new ApiError(403, `Chat turn '${turn.chatTurnId}' does not match its stored session.`);
  }
  return characterStore.getVisibleCharacter(storedSession.characterId, storedSession.userId);
};

export const memoryEngine = {
  /**
   * Gathers all relevant context (memories) needed to generate a coherent, in-character response.
   */
  async recallRelevantMemories(
    sessionId: string,
    userConversation: string,
    userId: string,
    recentChatTurns: ChatTurn[],
    characterInfo: CharacterInfo,
    profileInfo: ProfileInfo,
    langCode: LangCode,
    // The model the caller is about to generate with. Query transformation is an LLM call like
    // any other, so it has to run on a provider this user holds a key for. Required: every
    // caller already has a model in hand, and defaulting it would silently send the RAG calls
    // back to OpenAI for a user who never registered an OpenAI key.
    chatModelName: string,
    onJevDiagnostic?: (diagnostic: JevDiagnostic) => void,
    timing?: TtftTimer,
    // Test seam: production uses the default Jev-only router gate (`resolveChatRecallRoute`).
    recallRouter?: RecallRouterGateRunner,
    signal?: AbortSignal,
    purpose: 'chat' | 'document' = 'chat',
  ): Promise<MemoryResponse> {
    const { characterId, characterOwnerUserId, characterName, userName } = resolveTrustedRecallIdentity(
      sessionId,
      userId,
      characterInfo,
      profileInfo,
    );
    const INITIAL_QUERY_LIMIT = RECALL_SEMANTIC_LIMITS.chat;
    const INITIAL_LORE_QUERY_LIMIT = RECALL_SEMANTIC_LIMITS.lore;
    const INITIAL_HISTORY_QUERY_LIMIT = RECALL_SEMANTIC_LIMITS.history;
    const INITIAL_RECAP_QUERY_LIMIT = RECALL_SEMANTIC_LIMITS.recap;
    const FINAL_MEMORY_LIMIT = 5;
    const MAX_CONTINUATION_TURNS = 4;
    const latestRecentTurn = recentChatTurns.at(-1);
    const ragTraceContext = createRagTraceContext({
      sessionId,
      userId,
      characterId,
      turnId: latestRecentTurn?.request.messageId,
      sequence: latestRecentTurn?.sequence,
    });

    try {
      throwIfRecallAborted(signal);
      // Jev-only recall router gate. Fast skips query transform, semantic/keyword search,
      // critical-term fallback, and Jev rerank, returning the recent-turns-only context. Any
      // operational failure (disabled, no key, term lookup error, timeout/API/malformed) or a
      // hybrid decision continues with the existing recall path unchanged.
      const routeRecall = recallRouter ?? resolveChatRecallRoute;
      const route =
        purpose === 'document'
          ? undefined
          : await routeRecall({
              sessionId,
              userConversation,
              recentChatTurns,
              userName,
              characterName,
              timing,
              signal,
            });
      throwIfRecallAborted(signal);
      if (route?.outcome === 'fast') {
        flowLogger.info('memoryEngine', 'recallRouter.fast', {
          sessionId,
          userId,
          characterId,
          reason: route.reason,
          probability: route.probability,
          latencyMs: route.latencyMs,
          recentTurnCount: route.recentTurnCount,
          termEntryCount: route.termEntryCount,
        });
        traceRagEvent(ragTraceContext, 'retrieval.fastRoute', {
          reason: route.reason,
          probability: route.probability,
          latencyMs: route.latencyMs,
          recentTurnCount: route.recentTurnCount,
          termEntryCount: route.termEntryCount,
        });
        timing?.mark('memoryRecall.complete', {
          routeFast: true,
          shortTermCount: recentChatTurns.length,
          longTermCount: 0,
          loreCount: 0,
          historyCount: 0,
          recapCount: 0,
          hasRelationshipRecap: false,
          documentCount: 0,
        });
        return buildRecentTurnsOnlyMemoryResponse(langCode, recentChatTurns);
      }
      const transformedQuery = await ragQueryService.transformQuery(
        userConversation,
        sessionId,
        userId,
        userName,
        characterName,
        // Provider-affine routing: the transform runs on the same platform/provider as the
        // turn's own model, so the whole turn stays on the one credential the user registered.
        // The transform never inspects another provider's configured keys and never falls back
        // to a different provider.
        resolveUtilityModelInfo(chatModelName),
        timing,
        signal,
      );
      throwIfRecallAborted(signal);
      timing?.mark('queryTransform.complete', {
        queryCount: transformedQuery.queryTexts.length,
        hasCriticalTerm: Boolean(transformedQuery.criticalTerm),
      });
      flowLogger.info('memoryEngine', 'queryTransformed', {
        sessionId,
        userId,
        characterId,
        queryCount: transformedQuery.queryTexts.length,
        hasCriticalTerm: Boolean(transformedQuery.criticalTerm),
      });
      traceRagEvent(ragTraceContext, 'query.transformed', {
        queryTexts: transformedQuery.queryTexts,
        criticalTerm: transformedQuery.criticalTerm,
        filterCriteria: transformedQuery.filterCriteria,
      });
      const queryEmbeddingCache = createQueryEmbeddingCache();
      throwIfRecallAborted(signal);

      // Keyword ranking depends only on the query transform, not on semantic recall, so the
      // boost terms and the pre-semantic exclusion IDs can be computed now.
      const criticalTerm = transformedQuery.criticalTerm;
      const boostTerms = extractRetrievalBoostTerms(
        userConversation,
        criticalTerm,
        [userName, characterName],
        transformedQuery.termAliases,
      );
      const recentChatTurnIds = recentChatTurns.map((turn) => turn.chatTurnId);

      // Start the keyword overfetch concurrently with the semantic vector search. Chat can only
      // pre-exclude the recent turns; every semantic ID is removed after the semantic results
      // arrive, and each pool is overfetched by that type's semantic bound so that removing the
      // semantic IDs still leaves the original 50-candidate window intact.
      const keywordPrefetchPromise = Promise.all([
        prefetchKeywordChatTurns(sessionId, userId, boostTerms, recentChatTurnIds, KEYWORD_PREFETCH_LIMITS.chat),
        prefetchKeywordLores(
          characterId,
          userId,
          sessionId,
          boostTerms,
          KEYWORD_PREFETCH_LIMITS.lore,
          characterOwnerUserId,
        ),
        prefetchKeywordRecaps(sessionId, userId, boostTerms, KEYWORD_PREFETCH_LIMITS.recap),
        prefetchKeywordHistories(characterId, characterOwnerUserId, boostTerms, KEYWORD_PREFETCH_LIMITS.history),
      ]);
      // The semantic branch rejects recall on its own; keep this concurrently running prefetch
      // from surfacing an unhandled rejection before it is awaited below.
      keywordPrefetchPromise.catch(() => {});

      timing?.mark('vectorSearch.start', { queryCount: transformedQuery.queryTexts.length });
      const [
        longTermChatRes,
        relevantLoreRes,
        relevantHistoryRes,
        relevantRecaps,
        latestRelationshipRecap,
        relevantDocuments,
      ] = await Promise.all([
        chatStore.queryChatTurns(
          sessionId,
          userId,
          transformedQuery.queryTexts,
          transformedQuery.filterCriteria,
          undefined,
          INITIAL_QUERY_LIMIT,
          queryEmbeddingCache,
          ragTraceContext,
          recentChatTurns.map((turn) => turn.chatTurnId),
        ),
        loreStore.queryLores(
          characterId,
          userId,
          sessionId,
          transformedQuery.queryTexts,
          transformedQuery.filterCriteria,
          undefined,
          INITIAL_LORE_QUERY_LIMIT,
          queryEmbeddingCache,
          ragTraceContext,
          characterOwnerUserId,
        ),
        historyStore.queryHistories(
          characterId,
          characterOwnerUserId,
          transformedQuery.queryTexts,
          transformedQuery.filterCriteria,
          undefined,
          INITIAL_HISTORY_QUERY_LIMIT,
          queryEmbeddingCache,
          ragTraceContext,
        ),
        recapStore.queryRecaps(
          sessionId,
          userId,
          transformedQuery.queryTexts,
          'recap',
          transformedQuery.filterCriteria,
          undefined,
          INITIAL_RECAP_QUERY_LIMIT,
          queryEmbeddingCache,
          ragTraceContext,
        ),
        recapStore.getLatestRecap(sessionId, userId, 'relationship'),
        documentStore.queryApproved(
          sessionId,
          userId,
          characterId,
          transformedQuery.queryTexts,
          5,
          queryEmbeddingCache,
          ragTraceContext,
        ),
      ]);
      timing?.mark('vectorSearch.complete', {
        longTermCount: longTermChatRes.chatTurns?.length ?? 0,
        loreCount: relevantLoreRes.loreInfos?.length ?? 0,
        historyCount: relevantHistoryRes.historyInfos?.length ?? 0,
        recapCount: relevantRecaps?.length ?? 0,
        hasRelationshipRecap: Boolean(latestRelationshipRecap),
        documentCount: relevantDocuments?.length ?? 0,
      });

      // Step 1: Apply critical-term and query-keyword boosting to all result types.
      const semanticChatTurns = longTermChatRes.chatTurns || [];
      // Keyword fallback: drop the semantic IDs that could not be excluded up front, truncate to
      // the original 50-candidate pool, then apply the unchanged hit-count stable sort and slice.
      const [keywordChatPool, keywordLorePool, keywordRecapPool, keywordHistoryPool] = await keywordPrefetchPromise;
      const keywordFallbackChatTurns = rankKeywordCandidates(
        filterKeywordPoolByExcludedIds(
          keywordChatPool,
          new Set(semanticChatTurns.map((turn) => turn.chatTurnId)),
          (turn) => turn.chatTurnId,
          KEYWORD_CANDIDATE_POOL,
        ),
        boostTerms,
      );
      const keywordFallbackLore = rankKeywordCandidates(
        filterKeywordPoolByExcludedIds(
          keywordLorePool,
          new Set((relevantLoreRes.loreInfos || []).map((lore) => lore.loreId)),
          (lore) => lore.loreId,
          KEYWORD_CANDIDATE_POOL,
        ),
        boostTerms,
      );
      const keywordFallbackRecaps = rankKeywordCandidates(
        filterKeywordPoolByExcludedIds(
          keywordRecapPool,
          new Set((relevantRecaps || []).map((recap) => recap.recapId)),
          (recap) => recap.recapId,
          KEYWORD_CANDIDATE_POOL,
        ),
        boostTerms,
      );
      const keywordFallbackHistories = rankKeywordCandidates(
        filterKeywordPoolByExcludedIds(
          keywordHistoryPool,
          new Set((relevantHistoryRes.historyInfos || []).map((history) => history.historyId)),
          (history) => history.historyId,
          KEYWORD_CANDIDATE_POOL,
        ),
        boostTerms,
      );
      timing?.mark('keywordFallback.complete', {
        boostTermCount: boostTerms.length,
        chatCount: keywordFallbackChatTurns.length,
        loreCount: keywordFallbackLore.length,
        recapCount: keywordFallbackRecaps.length,
        historyCount: keywordFallbackHistories.length,
      });
      const boostedChatTurns = boostByQueryTerms(
        boostByCriticalTerm([...semanticChatTurns, ...keywordFallbackChatTurns], criticalTerm),
        boostTerms,
        (turn) => JSON.stringify(turn),
      );
      const boostedLore = boostByQueryTerms(
        boostByCriticalTerm([...(relevantLoreRes.loreInfos || []), ...keywordFallbackLore], criticalTerm),
        boostTerms,
        (lore) => JSON.stringify(lore),
      );
      const selectedLore = boostedLore.slice(0, FINAL_MEMORY_LIMIT);
      const boostedHistory = boostByQueryTerms(
        boostByCriticalTerm([...(relevantHistoryRes.historyInfos || []), ...keywordFallbackHistories], criticalTerm),
        boostTerms,
        (history) => JSON.stringify(history),
      );
      const boostedRecaps = boostByQueryTerms(
        [...(relevantRecaps || []), ...keywordFallbackRecaps],
        boostTerms,
        (recap) => JSON.stringify(recap),
      );

      // Step 3: Check for low retrieval and apply fallback if needed
      const totalResults =
        boostedChatTurns.length +
        boostedLore.length +
        boostedHistory.length +
        boostedRecaps.length +
        (latestRelationshipRecap ? 1 : 0) +
        relevantDocuments.length;
      const selectedDocuments = boostByQueryTerms(relevantDocuments, boostTerms, (document) =>
        documentToEmbeddingContent(document),
      ).slice(0, FINAL_MEMORY_LIMIT);
      const selectedHistory = boostedHistory.slice(0, FINAL_MEMORY_LIMIT);

      if (totalResults < 3 && criticalTerm) {
        flowLogger.warn('memoryEngine', 'criticalTermFallback.start', {
          sessionId,
          userId,
          characterId,
          totalResults,
          hasCriticalTerm: true,
        });

        const fallbackChatRes = await chatStore.queryChatTurns(
          sessionId,
          userId,
          [criticalTerm], // Just the critical term
          undefined, // No metadata filtering
          undefined,
          FINAL_MEMORY_LIMIT, // Lower limit for fallback
          queryEmbeddingCache,
          ragTraceContext,
          recentChatTurns.map((turn) => turn.chatTurnId),
        );

        if (fallbackChatRes.chatTurns?.length > 0) {
          // Merge fallback results with existing ones, avoiding duplicates
          const existingIds = new Set(boostedChatTurns.map((turn) => turn.chatTurnId));
          const newFallbackTurns = fallbackChatRes.chatTurns.filter((turn) => !existingIds.has(turn.chatTurnId));
          boostedChatTurns.push(...newFallbackTurns);
          flowLogger.info('memoryEngine', 'criticalTermFallback.complete', {
            sessionId,
            userId,
            characterId,
            additionalResults: newFallbackTurns.length,
          });
        }
      }

      const selectedChatTurns = hasEarliestEventIntent(userConversation)
        ? selectEarliestRelevantMatches(
            boostedChatTurns,
            boostTerms,
            (turn) => JSON.stringify(turn),
            (turn) => turn.sequence,
            FINAL_MEMORY_LIMIT,
          )
        : selectHighConfidenceQueryMatches(
            boostedChatTurns,
            boostTerms,
            (turn) => JSON.stringify(turn),
            FINAL_MEMORY_LIMIT,
          );
      const selectedRecaps = selectHighConfidenceQueryMatches(
        boostedRecaps,
        boostTerms,
        (recap) => JSON.stringify(recap),
        FINAL_MEMORY_LIMIT,
      );
      timing?.mark('candidateSelection.complete', {
        chatAnchorCount: selectedChatTurns.length,
        recapCount: selectedRecaps.length,
        loreCount: selectedLore.length,
        historyCount: selectedHistory.length,
        documentCount: selectedDocuments.length,
      });
      const continuationSequences = selectedChatTurns.map((turn) => turn.sequence + 1);
      timing?.mark('continuationFetch.start', {
        anchorCount: selectedChatTurns.length,
        sequenceCount: continuationSequences.length,
      });
      const continuationCandidates = (await chatStore.getChatTurnsBySequences(sessionId, continuationSequences))
        .chatTurns;
      throwIfRecallAborted(signal);
      timing?.mark('continuationFetch.complete', { candidateCount: continuationCandidates.length });
      let jevRequestCount = 0;
      let jevSuccessCount = 0;
      let jevFallbackCount = 0;
      let jevLatencyMs = 0;
      // Timing only: Jev questions, thresholds, timeout, candidate limit, batch
      // semantics, and fail-open behavior are untouched.
      timing?.mark('jevRerank.start', { candidateCount: selectedChatTurns.length });
      const jevRankedChatTurns = await rerankChatTurnsWithJev(
        // queryTexts is ordered as original-language query, translated query,
        // then optional expansions. Jev's candidate fields are English; use
        // the explicit translation only and avoid mixing expansions here.
        transformedQuery.translatedQuery,
        selectedChatTurns,
        fetch,
        (diagnostic) => {
          jevRequestCount = diagnostic.requestCount;
          jevSuccessCount = diagnostic.successCount;
          jevFallbackCount = diagnostic.fallbackCount;
          jevLatencyMs = diagnostic.latencyMs;
          onJevDiagnostic?.(diagnostic);
        },
      );
      timing?.mark('jevRerank.complete', {
        candidateCount: selectedChatTurns.length,
        requestCount: jevRequestCount,
        successCount: jevSuccessCount,
        fallbackCount: jevFallbackCount,
        latencyMs: jevLatencyMs,
      });
      // Synchronous in-memory join of the already-fetched continuation rows; no I/O here.
      const expandedChatTurns = expandWithFollowingItems(jevRankedChatTurns, continuationCandidates, {
        getId: (turn) => turn.chatTurnId,
        getSequence: (turn) => turn.sequence,
        excludedIds: recentChatTurns.map((turn) => turn.chatTurnId),
        maxContinuations: MAX_CONTINUATION_TURNS,
      });
      timing?.mark('continuationExpansion.complete', {
        anchorCount: jevRankedChatTurns.length,
        continuationCount: expandedChatTurns.continuations.length,
      });

      // Step 4: Log analysis for debugging and optimization
      flowLogger.info('memoryEngine', 'retrievalAnalysis', {
        sessionId,
        userId,
        characterId,
        inputLength: userConversation.length,
        hasCriticalTerm: Boolean(criticalTerm),
        boostTermCount: boostTerms.length,
        results: {
          longTermChat: boostedChatTurns.length,
          keywordFallbackChat: keywordFallbackChatTurns.length,
          lore: boostedLore.length,
          keywordFallbackLore: keywordFallbackLore.length,
          history: boostedHistory.length,
          keywordFallbackHistory: keywordFallbackHistories.length,
          recap: boostedRecaps.length,
          relationshipRecap: latestRelationshipRecap ? 1 : 0,
          document: selectedDocuments.length,
          keywordFallbackRecap: keywordFallbackRecaps.length,
        },
        finalSelections: {
          longTermSelected: selectedChatTurns.length,
          longTermContinuations: expandedChatTurns.continuations.length,
          loreSelected: selectedLore.length,
          historySelected: selectedHistory.length,
          recapSelected: selectedRecaps.length,
          relationshipRecapSelected: latestRelationshipRecap ? 1 : 0,
          documentSelected: selectedDocuments.length,
        },
        selectedIds: {
          longTermChatAnchors: selectedChatTurns.map((turn) => turn.chatTurnId),
          longTermChatContinuations: expandedChatTurns.continuations.map((turn) => turn.chatTurnId),
          lore: selectedLore.map((lore) => lore.loreId),
          history: selectedHistory.map((history) => history.historyId),
          recap: selectedRecaps.map((recap) => recap.recapId),
          relationshipRecap: latestRelationshipRecap?.recapId,
          document: selectedDocuments.map((document) => document.documentId),
        },
      });
      traceRagEvent(ragTraceContext, 'retrieval.selected', {
        criticalTermFallbackUsed: totalResults < 3 && Boolean(criticalTerm),
        boostTerms,
        keywordFallbackIds: {
          chat: keywordFallbackChatTurns.map((turn) => turn.chatTurnId),
          lore: keywordFallbackLore.map((lore) => lore.loreId),
          history: keywordFallbackHistories.map((history) => history.historyId),
          recap: keywordFallbackRecaps.map((recap) => recap.recapId),
        },
        selectedIds: {
          chatAnchors: selectedChatTurns.map((turn) => turn.chatTurnId),
          chatContinuations: expandedChatTurns.continuations.map((turn) => turn.chatTurnId),
          lore: selectedLore.map((lore) => lore.loreId),
          history: selectedHistory.map((history) => history.historyId),
          recap: selectedRecaps.map((recap) => recap.recapId),
          relationshipRecap: latestRelationshipRecap?.recapId,
          document: selectedDocuments.map((document) => document.documentId),
        },
      });

      // Step 5: Return final curated memory response
      timing?.mark('memoryRecall.complete', {
        longTermCount: expandedChatTurns.items.length,
        loreCount: selectedLore.length,
        historyCount: selectedHistory.length,
        recapCount: selectedRecaps.length,
        hasRelationshipRecap: Boolean(latestRelationshipRecap),
        documentCount: selectedDocuments.length,
      });
      return {
        langCode,
        shortTermHistory: recentChatTurns,
        longTermHistory: expandedChatTurns.items,
        relevantLore: selectedLore,
        relevantHistory: selectedHistory,
        relevantDocuments: selectedDocuments,
        relevantRecaps: selectedRecaps,
        factualRecapSummary: selectedRecaps
          .map((recap) => `[Factual recap turns ${recap.turnStart}-${recap.turnEnd}]\n${recap.content}`)
          .join('\n\n'),
        relationshipRecapSummary: latestRelationshipRecap
          ? `[Current relationship state through turn ${latestRelationshipRecap.turnEnd}]\n${latestRelationshipRecap.content}`
          : '',
      };
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      traceRagEvent(ragTraceContext, 'retrieval.failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      handleServiceError(
        error,
        'An internal error occurred while do [recallRelevantMemories].',
        `Failed to recall relevant memories ${userConversation.substring(0, 30)}...`,
      );
    }
  },

  /**
   * Takes a chat turn, enriches it with LLM-generated metadata, and populates the `enrichedMetadata` field.
   * This process includes term standardization using the session term map.
   */
  async enrichChatTurnViaLlm(turn: ChatTurn, options: { skipTermNormalization?: boolean } = {}): Promise<ChatTurn> {
    const { sessionId, userId } = turn;
    const { characterId } = parseSessionId(sessionId);
    // Enrichment must run on the same provider that generated the turn. Pinning it to
    // DEFAULT_EXTRACTION_MODEL made every finalization fail for accounts with no OpenAI key.
    const utilityModelInfo = resolveUtilityModelInfo(turn.response.model);
    const beforeProviderDispatch = async () => {
      await assertChatTurnVisibility(turn);
    };
    // Let the job retry the whole operation so every new attempt must pass the access check.
    const invocationOptions = { beforeProviderDispatch, singleAttempt: true };

    try {
      const visibleCharacter = await assertChatTurnVisibility(turn);

      // 1. Extract named entities to ensure they have a canonical term.
      const textForNer = `${parseEntriesToConversation(
        turn.request.entries,
      )}\n${parseEntriesToConversation(turn.response.entries)}`;
      const existingTermMap = options.skipTermNormalization
        ? undefined
        : await termStore.getExistingTermsForPrompt(sessionId);
      const extractedKpns = options.skipTermNormalization
        ? []
        : await llmService.extractProperNouns(textForNer, userId, utilityModelInfo, existingTermMap, invocationOptions);

      // 2. Fetch all necessary context for the enrichment prompt.
      const { characterInfo } = options.skipTermNormalization ? visibleCharacter : await assertChatTurnVisibility(turn);
      const [profileInfo, loreRes, historyRes, termGuidanceMap] = await Promise.all([
        profileStore.getProfileBySessionId(sessionId),
        loreStore.getActiveLoresForSession(sessionId, characterId, userId, characterInfo.userId),
        historyStore.getHistoriesText(characterId, characterInfo.userId),
        options.skipTermNormalization
          ? Promise.resolve(new Map<string, string>())
          : termStore.ensureAndGetTermsForPrompt(
              sessionId,
              userId,
              extractedKpns,
              utilityModelInfo,
              textForNer,
              invocationOptions,
            ),
      ]);

      const loreContexts = mapLoreContexts(loreRes.loreInfos);
      const historyContexts = mapHistoryContexts(historyRes.historyInfos);

      const zodSchema = createChatTurnMetadataSchema(profileInfo.profileInfo.name, characterInfo.name);

      // 3. Build the prompt and invoke the LLM with a defined schema.
      const prompt = buildChatTurnMetadataPrompt(
        profileInfo.profileInfo,
        turn.request,
        characterInfo,
        turn.response,
        loreContexts,
        historyContexts,
        termGuidanceMap,
        undefined,
        false,
      );

      const messages: ChatCompletionMessageParam[] = [
        {
          role: 'system',
          content:
            'You are a helpful assistant that analyzes conversation turns and provides structured metadata in JSON format.',
        },
        { role: 'user', content: prompt },
      ];

      flowLogger.info('memoryEngine', 'enrichChatTurn.start', {
        sessionId,
        userId,
        characterId,
        chatTurnId: turn.chatTurnId,
        sequence: turn.sequence,
        turnModel: turn.response.model,
        utilityModel: utilityModelInfo.model,
        extractedProperNounCount: extractedKpns.length,
        loreContextCount: loreContexts.length,
        historyContextCount: historyContexts.length,
        termCount: termGuidanceMap.size,
      });

      await assertChatTurnVisibility(turn);
      const enrichment = await llmService.invokeStructuredLlm(
        messages,
        utilityModelInfo,
        userId,
        zodSchema,
        invocationOptions,
      );

      flowLogger.info('memoryEngine', 'enrichChatTurn.complete', {
        sessionId,
        userId,
        characterId,
        chatTurnId: turn.chatTurnId,
        keywordCount: enrichment.keywordList?.length ?? 0,
        topicCount: enrichment.topicList?.length ?? 0,
        entityCount: enrichment.entityList?.length ?? 0,
        loreReferenceCount: enrichment.loreReferenceList?.length ?? 0,
        historyReferenceCount: enrichment.historyReferenceList?.length ?? 0,
      });

      // 4. Create the final rich ChatTurn object.
      return _extractChatTurnMetadataInfoFromLlm(turn, enrichment);
    } catch (error) {
      handleServiceError(error, `Failed to enrich metadata for chatTurn ${turn.chatTurnId}`);
    }
  },
};

// Keyword overfetch. Each helper returns the store's ordered candidate window (SQL order:
// hit score desc, source-id length asc, source-id asc) and does no ranking or exclusion of
// semantic IDs; those happen after semantic recall resolves, so the query can overlap.
const prefetchKeywordChatTurns = async (
  sessionId: string,
  userId: string,
  boostTerms: string[],
  preExcludeIds: string[],
  limit: number,
): Promise<ChatTurn[]> => {
  if (!boostTerms.length) return [];
  return (
    (await chatStore.queryChatTurnsByKeywords(sessionId, userId, boostTerms, preExcludeIds, limit)).chatTurns || []
  );
};

const prefetchKeywordLores = async (
  characterId: string,
  userId: string,
  sessionId: string,
  boostTerms: string[],
  limit: number,
  creatorUserId: string,
): Promise<LoreInfo[]> => {
  if (!boostTerms.length) return [];
  return (
    (await loreStore.queryLoresByKeywords(characterId, userId, sessionId, boostTerms, [], limit, creatorUserId))
      .loreInfos || []
  );
};

const prefetchKeywordHistories = async (
  characterId: string,
  creatorUserId: string,
  boostTerms: string[],
  limit: number,
): Promise<HistoryInfo[]> => {
  if (!boostTerms.length) return [];
  return (
    (await historyStore.queryHistoriesByKeywords(characterId, creatorUserId, boostTerms, [], limit)).historyInfos || []
  );
};

const prefetchKeywordRecaps = async (
  sessionId: string,
  userId: string,
  boostTerms: string[],
  limit: number,
): Promise<RecapInfo[]> => {
  if (!boostTerms.length) return [];
  return recapStore.queryRecapsByKeywords(sessionId, userId, boostTerms, 'recap', [], limit);
};

/**
 * @private
 * Safely merges a ChatTurn with LLM-generated enrichment data.
 * This function now populates the consistent `...List` properties.
 */
function _extractChatTurnMetadataInfoFromLlm(turn: ChatTurn, enrichment: Record<string, any>): ChatTurn {
  return {
    ...turn,
    summary: enrichment.summary || '',
    keywordList: Array.isArray(enrichment.keywordList) ? enrichment.keywordList : [],
    topicList: Array.isArray(enrichment.topicList) ? enrichment.topicList : [],
    entityList: Array.isArray(enrichment.entityList) ? enrichment.entityList : [],
    actionList: Array.isArray(enrichment.actionList) ? enrichment.actionList : [],
    flagList: Array.isArray(enrichment.flagList) ? enrichment.flagList : [],
    relationshipShiftList: Array.isArray(enrichment.relationshipShiftList) ? enrichment.relationshipShiftList : [],
    userEmotion: {
      primary: enrichment.userEmotion?.primary || DEFAULT_EMOTION,
      intensity: enrichment.userEmotion?.intensity ?? 0.5,
      nuanceList: Array.isArray(enrichment.userEmotion?.nuanceList) ? enrichment.userEmotion.nuanceList : [],
    },
    characterEmotion: {
      primary: enrichment.characterEmotion?.primary || 'neutral',
      intensity: enrichment.characterEmotion?.intensity ?? 0.5,
      nuanceList: Array.isArray(enrichment.characterEmotion?.nuanceList) ? enrichment.characterEmotion.nuanceList : [],
    },
    dialogueAct: enrichment.dialogueAct || NA,
    memoryChunk: enrichment.memoryChunk || '',
    loreReferenceList: Array.isArray(enrichment.loreReferenceList) ? enrichment.loreReferenceList : [],
    historyReferenceList: Array.isArray(enrichment.historyReferenceList) ? enrichment.historyReferenceList : [],
  };
}

/**
 * @private
 * Formats a recap into a concise string for inclusion in a prompt.
 */
function _formatRecapForPrompt(recap: RecapInfo): string {
  const flags = recap.flagList.length > 0 ? ` [FLAGS: ${convertArrayToString(recap.flagList)}]` : '';
  return `[Recap from turns ${recap.turnStart}-${recap.turnEnd}]${flags} Summary: ${recap.content}...`;
}
