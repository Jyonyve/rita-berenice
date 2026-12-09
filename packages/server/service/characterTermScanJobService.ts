import { DurableBackgroundQueue } from '../util/durableBackgroundQueue.js';
import { getDatabase, withDatabaseJobLock } from '../db/postgresClient.js';
import { characters } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { characterTermScanTimestampsMatch, type CharacterTermScanSource } from '../util/characterTermScanUtils.js';
import { termStore } from '../store/termStore.js';
import { BackgroundJobQueue, BackgroundJobSnapshot } from '../util/backgroundJobQueue.js';
import { createOperationLogger, serializeError } from '../util/jsonlLogger.js';
import { llmService } from './llmService.js';
import { buildCharacterTermScanSource } from '../util/characterTermScanUtils.js';

export { buildCharacterTermScanSource } from '../util/characterTermScanUtils.js';

export interface CharacterTermScanJobInput {
  characterId: string;
  userId: string;
  sourceText: string;
  sourceUpdatedAt: string;
}

export interface CharacterTermScanJobResult {
  characterId: string;
  extractedTermCount: number;
  resolvedTermCount: number;
}

export type CharacterTermScanJobSnapshot = BackgroundJobSnapshot<CharacterTermScanJobResult>;

type CharacterTermScanWorker = (input: CharacterTermScanJobInput) => Promise<CharacterTermScanJobResult>;

export interface CharacterTermScanCurrentSource {
  userId: string;
  updatedAt: string | Date;
  data: CharacterTermScanSource;
}

export const matchesCharacterTermScanSource = (
  input: CharacterTermScanJobInput,
  current: CharacterTermScanCurrentSource | undefined,
): boolean =>
  Boolean(
    current &&
      current.userId === input.userId &&
      characterTermScanTimestampsMatch(current.updatedAt, input.sourceUpdatedAt) &&
      buildCharacterTermScanSource(current.data) === input.sourceText,
  );

export interface CharacterTermScanWorkerDependencies {
  readCurrent: (characterId: string) => Promise<CharacterTermScanCurrentSource | undefined>;
  extract: (sourceText: string, userId: string) => Promise<Array<{ koreanTerm: string; englishTerm: string }>>;
  storeIfCurrent: (
    input: CharacterTermScanJobInput,
    mappings: Array<{ koreanTerm: string; englishTerm: string }>,
  ) => Promise<{ sourceCurrent: boolean; resolvedTerms: Map<string, string> }>;
}

export const createCharacterTermScanWorker =
  (dependencies: CharacterTermScanWorkerDependencies): CharacterTermScanWorker =>
  async (input) => {
    const current = await dependencies.readCurrent(input.characterId);
    if (!matchesCharacterTermScanSource(input, current))
      return { characterId: input.characterId, extractedTermCount: 0, resolvedTermCount: 0 };
    const extractedTerms = await dependencies.extract(input.sourceText, input.userId);
    const applied = await dependencies.storeIfCurrent(input, extractedTerms);
    return {
      characterId: input.characterId,
      extractedTermCount: extractedTerms.length,
      resolvedTermCount: applied.sourceCurrent ? applied.resolvedTerms.size : 0,
    };
  };

const scanCharacterTerms: CharacterTermScanWorker = async (input) => {
  // Character creation has no chat turn to inherit a provider from, so the model is chosen from
  // the keys this user has registered. Pinned to OpenAI, this call failed outright for anyone
  // who chats on Google or OpenRouter.
  return createCharacterTermScanWorker({
    readCurrent: async (characterId) => {
      const row = await getDatabase().query.characters.findFirst({ where: eq(characters.characterId, characterId) });
      return row ? { userId: row.userId, updatedAt: row.updatedAt, data: row.data } : undefined;
    },
    extract: async (sourceText, userId) => {
      const utilityModelInfo = await llmService.resolveUserUtilityModelInfo(userId);
      return llmService.extractCharacterTerms(sourceText, userId, utilityModelInfo);
    },
    storeIfCurrent: (jobInput, mappings) =>
      termStore.storeMissingCharacterTermMappingsIfCurrent(
        jobInput.characterId,
        jobInput.userId,
        jobInput.sourceUpdatedAt,
        jobInput.sourceText,
        mappings,
      ),
  })(input);
};

const buildJobId = (input: CharacterTermScanJobInput): string =>
  `character-term-scan:${input.characterId}:${input.sourceUpdatedAt}:${createHash('sha256').update(input.sourceText).digest('hex')}`;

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
  (input) => withDatabaseJobLock(`character-term-scan:${input.characterId}`, () => scanCharacterTerms(input)),
);
export const characterTermScanJobService = {
  enqueue: (input: CharacterTermScanJobInput) => durableQueue.enqueue(buildJobId(input), input),
};
