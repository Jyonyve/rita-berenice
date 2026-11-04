// src/server/services/personaEngine.ts

import { ChatCompletionMessageParam } from 'openai/resources/index.mjs';

import {
  buildContradictedResponseRevisionPrompt,
  buildLongTermMemoryPrompt,
  buildPersonaResponseContract,
  buildPersonaContinuationPrompt,
  buildStaticSystemPrompt,
} from '../util/templateUtils.js';
import { buildChatCompletion } from '../util/llmUtils.js';
import { createPersonaContinuationSchema, createPersonaResponseSchema } from '../util/schemaUtils.js';
import { flowLogger } from '../util/jsonlLogger.js';
import { parseEntriesToConversation } from '../util/chatParseUtils.js';
import { parseStructuredLlmOutput, StructuredOutputValidationError } from '../util/structuredOutputUtils.js';
import { extractPartialJsonString, PartialJsonStringDecoder } from '../util/partialJsonUtils.js';
import { MemoryResponse, PersonaResponse } from '@rita-berenice/shared/api';
import { CharacterInfo, ProfileInfo, AiModelInfo, ChatTurn } from '@rita-berenice/shared/domain';
import type { TrackerDefinition } from '@rita-berenice/shared/domain';
import { llmService, OutputLengthLimitError } from './llmService.js';
import type { TtftTimer } from '../util/ttftTimingUtils.js';
import type { ZodType } from 'zod';

export type PersonaGroundingDecision = 'not_applicable' | 'supported' | 'contradicted' | 'uncertain';

type PersonaGenerationOptions = {
  signal?: AbortSignal;
  adultContentEnabled?: boolean;
  onDelta?: (delta: string) => void;
  onGroundingDecision?: (decision: PersonaGroundingDecision) => void;
  timing?: TtftTimer;
  serverInstruction?: string;
  trackerDefinition?: TrackerDefinition;
};

export const buildTrackerGenerationInstruction = (definition: TrackerDefinition): string =>
  [
    'Also return a tracker object with exactly the required field keys. The tracker is structured auxiliary state, not dialogue; do not include it in the narrative response. Do not append a copied or generated status/details/summary block to the narrative; put tracker state only in the tracker object and keep the narrative focused on the scene.',
    ...definition.fields.map(
      (field) =>
        `- ${field.key}${field.presentation === 'percent' ? ' (numeric percentage 0-100)' : ''}: ${field.instruction}`,
    ),
  ].join('\n');

export const combineTrackerInstruction = (
  serverInstruction: string | undefined,
  definition: TrackerDefinition | undefined,
) =>
  [serverInstruction, ...(definition ? [buildTrackerGenerationInstruction(definition)] : [])]
    .filter(Boolean)
    .join('\n\n');

export const recoverPersonaNarrativeAfterTrackerFailure = <T extends { response: string; emotion: string }>(
  rawOutput: string,
  baseSchema: ZodType<T>,
): { response: string; emotion: T['emotion']; trackerUnavailable: true } | undefined => {
  try {
    const narrative = parseStructuredLlmOutput(rawOutput, baseSchema);
    if (!narrative.response.trim()) return undefined;
    return { response: narrative.response, emotion: narrative.emotion, trackerUnavailable: true };
  } catch {
    return undefined;
  }
};

/** Recover only when the narrative fields were complete before a truncated tracker began. */
export const recoverPersonaOutputBeforeTracker = <T>(rawOutput: string, baseSchema: ZodType<T>): T | undefined => {
  const trackerMarker = /,\s*"tracker"\s*:\s*/.exec(rawOutput);
  if (!trackerMarker || trackerMarker.index === undefined) return undefined;
  try {
    return parseStructuredLlmOutput(`${rawOutput.slice(0, trackerMarker.index)}}`, baseSchema);
  } catch {
    return undefined;
  }
};

/**
 * Wraps the public delta callback so the first user-visible token is timestamped
 * exactly once without changing gating, ordering, or content.
 */
const createFirstDeltaTracker = (timing: TtftTimer | undefined, onDelta?: (delta: string) => void) => {
  let markedProviderFirstChunk = false;
  let markedFirstPublicDelta = false;
  return {
    markProviderFirstChunk: () => {
      if (!markedProviderFirstChunk) {
        markedProviderFirstChunk = true;
        timing?.mark('persona.providerFirstChunk');
      }
    },
    forwardPublicDelta: (delta: string) => {
      if (!markedFirstPublicDelta && delta) {
        markedFirstPublicDelta = true;
        timing?.mark('persona.firstPublicDelta', { deltaLength: delta.length });
      }
      onDelta?.(delta);
    },
  };
};

export const personaEngine = {
  /**
   * Generates a character's conversational response using a rich, recalled memory context.
   * This version is refactored to ensure all exceptions are thrown and propagated.
   *
   * @returns A promise that resolves to the character's response and emotion.
   * @throws {Error} Throws any error encountered during LLM invocation or parsing,
   *                 allowing the caller to handle the exception.
   */
  async generateResponse(
    recalledMemories: MemoryResponse,
    characterInfo: CharacterInfo,
    profileInfo: ProfileInfo,
    userConversation: string,
    aiModelInfo: AiModelInfo,
    options?: PersonaGenerationOptions,
  ): Promise<PersonaResponse> {
    const { langCode, shortTermHistory } = recalledMemories;
    const { showName: charName } = characterInfo;
    const { showName: userName } = profileInfo;
    const logContext = {
      userId: profileInfo.userId,
      characterId: characterInfo.characterId,
      sessionId: profileInfo.sessionId,
      model: aiModelInfo.model,
      langCode,
      adultContentEnabled: Boolean(options?.adultContentEnabled),
      streaming: Boolean(options?.onDelta),
    };

    const messages = buildPersonaMessages(
      recalledMemories,
      characterInfo,
      profileInfo,
      userConversation,
      options?.adultContentEnabled,
      combineTrackerInstruction(options?.serverInstruction, options?.trackerDefinition),
    );
    const timing = options?.timing;
    timing?.mark('persona.promptBuilt', { messageCount: messages.length });
    const firstDelta = createFirstDeltaTracker(timing, options?.onDelta);

    const basePersonaSchema = createPersonaResponseSchema(charName, userName, langCode);
    const personaSchema = createPersonaResponseSchema(charName, userName, langCode, options?.trackerDefinition);
    flowLogger.info('personaEngine', 'generateResponse.start', {
      ...logContext,
      messageCount: messages.length,
      shortTermCount: shortTermHistory.length,
      longTermCount: recalledMemories.longTermHistory.length,
      loreCount: recalledMemories.relevantLore.length,
      historyCount: recalledMemories.relevantHistory.length,
      hasFactualRecap: Boolean(recalledMemories.factualRecapSummary),
      hasRelationshipRecap: Boolean(recalledMemories.relationshipRecapSummary),
    });

    // --- 2. LLM Call and one structured-output repair attempt ---
    timing?.mark('persona.invoke.start');
    try {
      let response = options?.onDelta
        ? await (() => {
            const responseDecoder = new PartialJsonStringDecoder('response');
            const groundingDecoder = new PartialJsonStringDecoder('groundingDecision');
            let streamedDecision = '';
            let bufferedResponse = '';
            return llmService
              .streamStructuredLlm(
                messages,
                aiModelInfo,
                profileInfo.userId,
                (rawDelta) => {
                  if (rawDelta) firstDelta.markProviderFirstChunk();
                  streamedDecision += groundingDecoder.push(rawDelta);
                  bufferedResponse += responseDecoder.push(rawDelta);

                  if (!isPersonaGroundingDecision(streamedDecision)) return;
                  if (streamedDecision === 'contradicted') {
                    bufferedResponse = '';
                    return;
                  }
                  if (bufferedResponse) {
                    firstDelta.forwardPublicDelta(bufferedResponse);
                    bufferedResponse = '';
                  }
                },
                personaSchema,
                options?.trackerDefinition
                  ? {
                      ...options,
                      recoverStructuredOutput: (rawOutput: string) =>
                        recoverPersonaOutputBeforeTracker(rawOutput, basePersonaSchema),
                    }
                  : options,
              )
              .then((streamedResponse) => {
                if (streamedResponse.groundingDecision !== 'contradicted' && bufferedResponse) {
                  firstDelta.forwardPublicDelta(bufferedResponse);
                }
                return streamedResponse;
              });
          })()
        : await llmService.invokeStructuredLlm(messages, aiModelInfo, profileInfo.userId, personaSchema, options);

      if (response.groundingDecision === 'contradicted') {
        flowLogger.warn('personaEngine', 'groundingRevision.start', {
          ...logContext,
          rejectedResponseLength: response.response.length,
        });
        response = await reviseContradictedResponse(
          messages,
          response.response,
          charName,
          userName,
          langCode,
          aiModelInfo,
          profileInfo.userId,
          personaSchema,
          options?.onDelta ? { ...options, onDelta: (delta) => firstDelta.forwardPublicDelta(delta) } : options,
        );
        flowLogger.info('personaEngine', 'groundingRevision.complete', {
          ...logContext,
          groundingDecision: response.groundingDecision,
          responseLength: response.response.length,
        });
      }
      flowLogger.info('personaEngine', 'generateResponse.complete', {
        ...logContext,
        groundingDecision: response.groundingDecision,
        emotion: response.emotion,
        responseLength: response.response.length,
      });
      timing?.mark('persona.complete', { responseLength: response.response.length });
      options?.onGroundingDecision?.(response.groundingDecision);
      return {
        response: response.response,
        emotion: response.emotion,
        ...(options?.trackerDefinition
          ? {
              trackerValues: (response as typeof response & { tracker?: Record<string, string> }).tracker,
              ...(!('tracker' in response) ? { trackerUnavailable: true } : {}),
            }
          : {}),
      };
    } catch (parsingError: unknown) {
      if (parsingError instanceof OutputLengthLimitError) {
        const partialResponse = extractPartialJsonString(parsingError.rawOutput, 'response');
        if (partialResponse) {
          flowLogger.warn('personaEngine', 'outputLengthLimit.partialPreserved', {
            ...logContext,
            rawOutputLength: parsingError.rawOutput.length,
            responseLength: partialResponse.length,
          });
          return {
            response: partialResponse,
            emotion: 'neutral',
            generationStatus: 'length_limited',
            ...(options?.trackerDefinition ? { trackerUnavailable: true } : {}),
          };
        }
      }
      if (!(parsingError instanceof StructuredOutputValidationError)) {
        throw parsingError;
      }

      if (options?.trackerDefinition) {
        const narrativeOnly = recoverPersonaNarrativeAfterTrackerFailure(parsingError.rawOutput, basePersonaSchema);
        if (narrativeOnly) {
          flowLogger.warn('personaEngine', 'trackerOutput.unavailable', {
            ...logContext,
            reason: parsingError.message,
          });
          return narrativeOnly;
        }
        // The narrative itself failed validation; continue through the existing repair path.
      }

      flowLogger.warn('personaEngine', 'structuredOutput.repairStart', {
        ...logContext,
        reason: parsingError.message,
        rawOutputLength: parsingError.rawOutput.length,
      });

      try {
        const repairedResponse = await llmService.repairStructuredLlmOutput(
          parsingError,
          profileInfo.userId,
          options?.trackerDefinition ? basePersonaSchema : personaSchema,
          {
            requiredSchema:
              '{"groundingDecision": "not_applicable | supported | contradicted | uncertain", "response": "string", "emotion": "string"}',
            // Without this the repair ran on DEFAULT_EXTRACTION_MODEL, so a user chatting on
            // Google or OpenRouter had a repair attempt demand an OpenAI key they never had.
            sourceModelInfo: aiModelInfo,
            signal: options?.signal,
          },
        );
        flowLogger.info('personaEngine', 'structuredOutput.repairComplete', {
          ...logContext,
          groundingDecision: repairedResponse.groundingDecision,
          emotion: repairedResponse.emotion,
          responseLength: repairedResponse.response.length,
        });
        options?.onGroundingDecision?.(repairedResponse.groundingDecision);
        return {
          response: repairedResponse.response,
          emotion: repairedResponse.emotion,
          ...(options?.trackerDefinition ? { trackerUnavailable: true } : {}),
        };
      } catch (correctionError: unknown) {
        flowLogger.error('personaEngine', 'structuredOutput.repairFailed', {
          ...logContext,
          originalError: parsingError.message,
          correctionError: correctionError instanceof Error ? correctionError.message : 'Unknown correction error',
        });
        throw new Error('Persona structured-output repair failed.', { cause: correctionError });
      }
    }
  },

  async continueResponse(
    recalledMemories: MemoryResponse,
    characterInfo: CharacterInfo,
    profileInfo: ProfileInfo,
    userConversation: string,
    partialResponse: string,
    aiModelInfo: AiModelInfo,
    options?: PersonaGenerationOptions,
  ): Promise<PersonaResponse> {
    const messages: ChatCompletionMessageParam[] = [
      ...buildPersonaMessages(
        recalledMemories,
        characterInfo,
        profileInfo,
        userConversation,
        options?.adultContentEnabled,
        combineTrackerInstruction(options?.serverInstruction, options?.trackerDefinition),
      ),
      buildChatCompletion('assistant', partialResponse, characterInfo.showName),
      buildChatCompletion('user', buildPersonaContinuationPrompt(characterInfo.showName, recalledMemories.langCode)),
    ];
    const continuationBaseSchema = createPersonaContinuationSchema(characterInfo.showName, recalledMemories.langCode);
    const continuationSchema = createPersonaContinuationSchema(
      characterInfo.showName,
      recalledMemories.langCode,
      options?.trackerDefinition,
    );
    const logContext = {
      userId: profileInfo.userId,
      characterId: characterInfo.characterId,
      sessionId: profileInfo.sessionId,
      model: aiModelInfo.model,
      partialResponseLength: partialResponse.length,
    };

    try {
      const decoder = new PartialJsonStringDecoder('response');
      const timing = options?.timing;
      timing?.mark('persona.promptBuilt', { messageCount: messages.length });
      const firstDelta = createFirstDeltaTracker(timing, options?.onDelta);
      timing?.mark('persona.invoke.start');
      const result = options?.onDelta
        ? await llmService.streamStructuredLlm(
            messages,
            aiModelInfo,
            profileInfo.userId,
            (rawDelta) => {
              if (rawDelta) firstDelta.markProviderFirstChunk();
              const responseDelta = decoder.push(rawDelta);
              if (responseDelta) firstDelta.forwardPublicDelta(responseDelta);
            },
            continuationSchema,
            options,
          )
        : await llmService.invokeStructuredLlm(messages, aiModelInfo, profileInfo.userId, continuationSchema, options);
      flowLogger.info('personaEngine', 'continueResponse.complete', {
        ...logContext,
        suffixLength: result.response.length,
      });
      timing?.mark('persona.complete', { responseLength: result.response.length });
      return {
        response: result.response,
        emotion: result.emotion,
        generationStatus: 'complete',
        ...(options?.trackerDefinition
          ? { trackerValues: (result as typeof result & { tracker?: Record<string, string> }).tracker }
          : {}),
      };
    } catch (error: unknown) {
      if (error instanceof OutputLengthLimitError) {
        const partialSuffix = extractPartialJsonString(error.rawOutput, 'response');
        if (partialSuffix) {
          flowLogger.warn('personaEngine', 'continueResponse.partialPreserved', {
            ...logContext,
            suffixLength: partialSuffix.length,
          });
          return {
            response: partialSuffix,
            emotion: 'neutral',
            generationStatus: 'length_limited',
            ...(options?.trackerDefinition ? { trackerUnavailable: true } : {}),
          };
        }
      }
      if (options?.trackerDefinition && error instanceof StructuredOutputValidationError) {
        const narrativeOnly = recoverPersonaNarrativeAfterTrackerFailure(error.rawOutput, continuationBaseSchema);
        if (narrativeOnly) {
          return { ...narrativeOnly, generationStatus: 'complete' };
        }
        // Preserve the existing continuation failure when the narrative is invalid too.
      }
      throw error;
    }
  },
};

const isPersonaGroundingDecision = (value: string): value is PersonaGroundingDecision =>
  ['not_applicable', 'supported', 'contradicted', 'uncertain'].includes(value);

const reviseContradictedResponse = async (
  messages: ChatCompletionMessageParam[],
  rejectedResponse: string,
  characterName: string,
  userName: string,
  langCode: MemoryResponse['langCode'],
  aiModelInfo: AiModelInfo,
  userId: string,
  personaSchema: ReturnType<typeof createPersonaResponseSchema>,
  options?: PersonaGenerationOptions,
) => {
  const revisionMessages: ChatCompletionMessageParam[] = [
    ...messages,
    buildChatCompletion('system', buildContradictedResponseRevisionPrompt(characterName, userName, langCode)),
    buildChatCompletion('user', `Rejected draft:\n${rejectedResponse}`),
  ];

  if (!options?.onDelta) {
    return llmService.invokeStructuredLlm(revisionMessages, aiModelInfo, userId, personaSchema, options);
  }

  const decoder = new PartialJsonStringDecoder('response');
  return llmService.streamStructuredLlm(
    revisionMessages,
    aiModelInfo,
    userId,
    (rawDelta) => {
      const responseDelta = decoder.push(rawDelta);
      if (responseDelta) options.onDelta?.(responseDelta);
    },
    personaSchema,
    options,
  );
};

export const buildPersonaMessages = (
  recalledMemories: MemoryResponse,
  characterInfo: CharacterInfo,
  profileInfo: ProfileInfo,
  userConversation: string,
  adultContentEnabled?: boolean,
  serverInstruction?: string,
): ChatCompletionMessageParam[] => {
  const { langCode, shortTermHistory } = recalledMemories;
  const baseSystemPrompt = buildStaticSystemPrompt(characterInfo, profileInfo, langCode, adultContentEnabled);
  const staticSystemPrompt = serverInstruction ? `${baseSystemPrompt}\n\n${serverInstruction}` : baseSystemPrompt;
  const longTermMemoryContent = buildLongTermMemoryPrompt(recalledMemories, langCode);
  const responseContract = buildPersonaResponseContract(characterInfo.showName, profileInfo.showName, langCode);

  return [
    buildChatCompletion('system', staticSystemPrompt),
    ...(longTermMemoryContent ? [buildChatCompletion('system', longTermMemoryContent)] : []),
    buildChatCompletion('system', responseContract),
    ...buildShortTermHistoryMessages(shortTermHistory),
    ...(userConversation.trim() ? [buildChatCompletion('user', userConversation, profileInfo.showName)] : []),
  ];
};

const buildShortTermHistoryMessages = (shortTermHistory: ChatTurn[]): ChatCompletionMessageParam[] => {
  if (!shortTermHistory || shortTermHistory.length === 0) {
    return [];
  }

  // The flatMap function iterates over each turn and builds the corresponding
  // user and assistant messages, creating a flat array perfect for the API.
  return shortTermHistory.flatMap((turn) => {
    const turnMessages: ChatCompletionMessageParam[] = [];

    // Add the user's message part of the turn, if it exists
    if (turn.request?.entries && turn.request.actionKind !== 'continue') {
      turnMessages.push(
        buildChatCompletion('user', parseEntriesToConversation(turn.request.entries), turn.request.showName),
      );
    }

    // Add the assistant's (character's) response part of the turn, if it exists
    if (turn.response?.entries) {
      turnMessages.push(
        buildChatCompletion('assistant', parseEntriesToConversation(turn.response.entries), turn.response.showName),
      );
    }

    return turnMessages;
  });
};
