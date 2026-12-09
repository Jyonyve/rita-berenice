// src/server/services/ragQueryService.ts

import { llmService } from './llmService.js';
import { termStore } from '../store/termStore.js';
import { buildChatCompletion } from '../util/llmUtils.js';
import { FilterCriteria, FilterCriteriaSchema } from '../util/schemaUtils.js';
import { flowLogger } from '../util/jsonlLogger.js';
import { buildFilterCriteriaPrompt } from '../util/templateUtils.js';
import { buildRetrievalQueryTexts } from '../util/ragKeywordUtils.js';
import { DEFAULT_EXTRACTION_MODEL, AiModelInfo } from '@rita-berenice/shared/domain';
import type { TtftTimer } from '../util/ttftTimingUtils.js';

const throwIfAborted = (signal?: AbortSignal): void => {
  if (!signal?.aborted) return;
  throw signal.reason ?? Object.assign(new Error('Query transformation was aborted.'), { name: 'AbortError' });
};

// The service output interface, returning query texts and structured filter criteria.
export interface TransformedQuery {
  queryTexts: string[];
  translatedQuery: string;
  filterCriteria?: FilterCriteria;
  criticalTerm?: string;
  termAliases: Array<{ koreanTerm: string; englishTerm: string }>;
}

export const ragQueryService = {
  /**
   * Transforms a raw user query into bilingual search terms and English-normalized structured
   * filter criteria for the RAG system. The source-language query stays in the semantic set so
   * Korean source documents do not depend only on cross-lingual embedding similarity.
   */
  async transformQuery(
    userInput: string,
    sessionId: string,
    userId: string,
    userName: string,
    charName: string,
    // Provider-affine utility model: the caller derives it from the turn's own model, so the
    // transform always runs on the same platform/provider as the response. No credential-key
    // inspection and no cross-provider fallback happen here.
    utilityModelInfo: AiModelInfo = DEFAULT_EXTRACTION_MODEL,
    timing?: TtftTimer,
    signal?: AbortSignal,
  ): Promise<TransformedQuery> {
    try {
      const termRes = await termStore.getTermsForSession(sessionId);
      timing?.mark('queryTransform.start', { termCount: termRes.terms.length });
      const termGuidanceMap = new Map<string, string>();
      termRes.terms.forEach((t) => termGuidanceMap.set(t.koreanTerm, t.englishTerm));
      flowLogger.info('ragQueryService', 'transformQuery.start', {
        sessionId,
        userId,
        inputLength: userInput.length,
        termCount: termGuidanceMap.size,
      });

      throwIfAborted(signal);
      const translateCall = (): Promise<string> =>
        ragQueryService._translateToEnglish(userInput, termGuidanceMap, userId, utilityModelInfo, signal);
      const extractCall = (): Promise<FilterCriteria> =>
        ragQueryService._extractAndTranslateData(
          userInput, // Raw Korean for better term mapping
          termGuidanceMap,
          utilityModelInfo,
          userId,
          userName,
          charName,
          signal,
        );
      let translatedUserInput: PromiseSettledResult<string>;
      let extractedData: PromiseSettledResult<FilterCriteria>;
      if (signal) {
        throwIfAborted(signal);
        try {
          translatedUserInput = { status: 'fulfilled', value: await translateCall() };
        } catch (reason) {
          if (signal.aborted || (reason instanceof Error && reason.name === 'AbortError')) throw reason;
          translatedUserInput = { status: 'rejected', reason };
        }
        throwIfAborted(signal);
        try {
          extractedData = { status: 'fulfilled', value: await extractCall() };
        } catch (reason) {
          if (signal.aborted || (reason instanceof Error && reason.name === 'AbortError')) throw reason;
          extractedData = { status: 'rejected', reason };
        }
      } else {
        [translatedUserInput, extractedData] = await Promise.allSettled([translateCall(), extractCall()]);
      }

      // Handle translation result
      const finalTranslation = translatedUserInput.status === 'fulfilled' ? translatedUserInput.value : userInput; // Fallback to original

      // Handle extraction result
      const finalExtraction = extractedData.status === 'fulfilled' ? extractedData.value : ({} as FilterCriteria); // Fallback to empty

      const expandedQueries = ragQueryService._expandQuery(finalExtraction);
      const result = {
        queryTexts: buildRetrievalQueryTexts(userInput, finalTranslation, expandedQueries),
        translatedQuery: finalTranslation,
        filterCriteria: finalExtraction,
        criticalTerm: finalExtraction.criticalTerm,
        termAliases: termRes.terms.map(({ koreanTerm, englishTerm }) => ({ koreanTerm, englishTerm })),
      };

      flowLogger.info('ragQueryService', 'transformQuery.complete', {
        sessionId,
        userId,
        inputLength: userInput.length,
        queryCount: result.queryTexts.length,
        expandedQueryCount: expandedQueries.length,
        hasCriticalTerm: Boolean(result.criticalTerm),
        translationFallback: translatedUserInput.status !== 'fulfilled',
        extractionFallback: extractedData.status !== 'fulfilled',
      });
      return result;
    } catch (error) {
      flowLogger.error('ragQueryService', 'transformQuery.failed', {
        sessionId,
        userId,
        inputLength: userInput.length,
        error: error instanceof Error ? error.message : String(error),
      });
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      return { queryTexts: [userInput], translatedQuery: userInput, termAliases: [] };
    }
  },

  /**
   * @private
   * Uses an LLM guided by termStore to extract and translate query information.
   */
  async _extractAndTranslateData(
    userInput: string,
    termGuidanceMap: Map<string, string>,
    modelInfo: AiModelInfo,
    userId: string,
    userName: string,
    charName: string,
    signal?: AbortSignal,
  ): Promise<FilterCriteria> {
    throwIfAborted(signal);
    const prompt = buildFilterCriteriaPrompt(userInput, termGuidanceMap, userName, charName);
    const messages = [buildChatCompletion('user', prompt)];

    // Both transform calls opt into the same centrally-owned low utility reasoning policy; the
    // adapter omits the override on providers that cannot transmit effort.
    return llmService.invokeStructuredLlm(messages, modelInfo, userId, FilterCriteriaSchema, {
      utilityReasoning: true,
      ...(signal ? { signal } : {}),
    });
  },

  /**
   * @private
   * Generates expanded English queries from the extracted data. No LLM call is needed.
   */
  _expandQuery(data: FilterCriteria): string[] {
    const expanded = new Set<string>();
    (data.topics || []).forEach((topic) => expanded.add(topic));
    (data.keywords || []).forEach((keyword) => expanded.add(keyword));
    (data.entities?.characters || []).forEach((c) => expanded.add(c));
    if (data.criticalTerm) {
      expanded.add(data.criticalTerm);
    }
    return Array.from(expanded);
  },

  // **NEW: Add translation method**
  async _translateToEnglish(
    koreanText: string,
    termGuidanceMap: Map<string, string>,
    userId: string,
    utilityModelInfo: AiModelInfo = DEFAULT_EXTRACTION_MODEL,
    signal?: AbortSignal,
  ): Promise<string> {
    throwIfAborted(signal);
    // First, apply known term mappings
    let processedText = koreanText;
    const replacements = [...termGuidanceMap.entries()]
      .filter(([korean]) => korean.length > 0)
      .sort(([left], [right]) => right.length - left.length);
    if (replacements.length) {
      const escapedTerms = replacements.map(([korean]) => korean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const literalTermPattern = new RegExp(escapedTerms.join('|'), 'gu');
      const replacementsByTerm = new Map(replacements);
      // A function replacement keeps `$` sequences literal and this single pass prevents translated
      // output from being rewritten by a later, shorter Korean alias.
      processedText = processedText.replace(literalTermPattern, (matchedTerm) => replacementsByTerm.get(matchedTerm)!);
    }

    // Use LLM for comprehensive translation
    const translationPrompt = `Translate the following Korean text to English, focusing on preserving semantic meaning and emotional nuance. Pay special attention to relationship terms, emotions, and cultural concepts:

Korean text with canonical term substitutions: ${processedText}

Provide only the English translation:`;

    const messages = [buildChatCompletion('user', translationPrompt)];

    try {
      throwIfAborted(signal);
      const translatedText = await llmService.invokeLlm(messages, utilityModelInfo, userId, {
        utilityReasoning: true,
        ...(signal ? { signal } : {}),
      });

      // **FIXED: Return plain text, not JSON.parse**
      return translatedText.trim() || processedText;
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
      flowLogger.warn('ragQueryService', 'translateToEnglish.failed', {
        userId,
        inputLength: koreanText.length,
        termCount: termGuidanceMap.size,
        error: error instanceof Error ? error.message : String(error),
      });
      return processedText;
    }
  },
};
