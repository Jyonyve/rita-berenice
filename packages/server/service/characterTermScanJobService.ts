import { DurableBackgroundQueue } from '../util/durableBackgroundQueue.js';
import { getDatabase, withDatabaseJobLock } from '../db/postgresClient.js';
import { characters } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { CharacterInfo } from '@rita-berenice/shared/domain';
import { termStore } from '../store/termStore.js';
import { BackgroundJobQueue, BackgroundJobSnapshot } from '../util/backgroundJobQueue.js';
import { createOperationLogger, serializeError } from '../util/jsonlLogger.js';
import { llmService } from './llmService.js';

export interface CharacterTermScanJobInput {
  characterId: string;
  userId: string;
  sourceText: string;
}

export interface CharacterTermScanJobResult {
  characterId: string;
  extractedTermCount: number;
  resolvedTermCount: number;
}

export type CharacterTermScanJobSnapshot = BackgroundJobSnapshot<CharacterTermScanJobResult>;

type CharacterTermScanWorker = (input: CharacterTermScanJobInput) => Promise<CharacterTermScanJobResult>;

export const buildCharacterTermScanSource = (
  character: Pick<CharacterInfo, 'name' | 'showName' | 'title' | 'worldIntroduction' | 'description' | 'instruction'>,
): string =>
  [
    character.name,
    character.showName,
    character.title,
    character.worldIntroduction,
    character.description,
    character.instruction,
  ]
    .map((value) => value?.trim())
    .filter(Boolean)
    .join('\n\n');

const scanCharacterTerms: CharacterTermScanWorker = async (input) => {
  // Character creation has no chat turn to inherit a provider from, so the model is chosen from
  // the keys this user has registered. Pinned to OpenAI, this call failed outright for anyone
  // who chats on Google or OpenRouter.
  const utilityModelInfo = await llmService.resolveUserUtilityModelInfo(input.userId);
  const extractedTerms = await llmService.extractCharacterTerms(input.sourceText, input.userId, utilityModelInfo);
  // The source text is handed to the store so admission can require every stored candidate to occur
  // in the character text it was extracted from.
  const resolvedTerms = await termStore.storeMissingCharacterTermMappings(
    input.characterId,
    extractedTerms,
    input.sourceText,
  );
  return {
    characterId: input.characterId,
    extractedTermCount: extractedTerms.length,
    resolvedTermCount: resolvedTerms.size,
  };
};

const buildJobId = (input: CharacterTermScanJobInput): string =>
  `character-term-scan:${input.characterId}:${createHash('sha256').update(input.sourceText).digest('hex')}`;

export const createCharacterTermScanJobService = (worker: CharacterTermScanWorker = scanCharacterTerms) => {
  const latestJobIdsByCharacter = new Map<string, string>();
  const queue = new BackgroundJobQueue<CharacterTermScanJobInput, CharacterTermScanJobResult>({
    worker: async (input) => {
      const jobId = buildJobId(input);
      const logger = createOperationLogger('characterTermScanJobService', 'scanCharacter', {
        jobId,
        characterId: input.characterId,
        userId: input.userId,
        sourceLength: input.sourceText.length,
      });
      logger.info('start');
      try {
        const result = await worker(input);
        logger.complete({
          characterId: result.characterId,
          extractedTermCount: result.extractedTermCount,
          resolvedTermCount: result.resolvedTermCount,
        });
        return result;
      } catch (error) {
        logger.error('failed', serializeError(error));
        throw error;
      }
    },
    maxAttempts: 3,
    retryDelayMs: 500,
    maxRetainedJobs: 500,
  });

  return {
    enqueue(input: CharacterTermScanJobInput): CharacterTermScanJobSnapshot {
      const jobId = buildJobId(input);
      latestJobIdsByCharacter.set(input.characterId, jobId);
      return queue.enqueue(jobId, input);
    },

    get(characterId: string): CharacterTermScanJobSnapshot | undefined {
      const jobId = latestJobIdsByCharacter.get(characterId);
      return jobId ? queue.get(jobId) : undefined;
    },
  };
};

const durableQueue = new DurableBackgroundQueue<CharacterTermScanJobInput, CharacterTermScanJobResult>(
  'character-term-scan',
  (input) =>
    withDatabaseJobLock(`character-term-scan:${input.characterId}`, async () => {
      const current = await getDatabase().query.characters.findFirst({
        where: eq(characters.characterId, input.characterId),
      });
      if (
        !current ||
        current.userId !== input.userId ||
        buildCharacterTermScanSource(current.data) !== input.sourceText
      ) {
        return { characterId: input.characterId, extractedTermCount: 0, resolvedTermCount: 0 };
      }
      return scanCharacterTerms(input);
    }),
);
export const characterTermScanJobService = {
  enqueue: (input: CharacterTermScanJobInput) => durableQueue.enqueue(buildJobId(input), input),
};
