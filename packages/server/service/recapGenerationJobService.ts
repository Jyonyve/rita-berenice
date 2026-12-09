import { canonicalHash } from '../util/canonicalHash.js';
import { and, asc, eq, sql } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';
import { recapEditIntents } from '../db/schema.js';
import { getRecapEditIntent, getReadyRecapEditTurns } from '../store/recapEditIntentStore.js';
import { registerDurableRecovery } from '../util/durableBackgroundQueue.js';
import { DurableBackgroundQueue } from '../util/durableBackgroundQueue.js';
import { withDatabaseJobLock } from '../db/postgresClient.js';
import {
  RECAP_GENERATION_MODEL,
  RECAP_INNER_OPENROUTER_MODEL,
  RELATIONSHIP_RECAP_ASSESSMENT_VERSION,
  type AiModelInfo,
  type ChatTurn,
  type RecapInfo,
} from '@rita-berenice/shared/domain';
import { buildRecapId } from '@rita-berenice/shared/util';
import { chatStore } from '../store/chatStore.js';
import { recapStore } from '../store/recapStore.js';
import { termStore } from '../store/termStore.js';
import { BackgroundJobQueue, type BackgroundJobSnapshot } from '../util/backgroundJobQueue.js';
import { buildFactualClaimSource } from './factualRecapClaimService.js';
import { createOperationLogger, flowLogger, serializeError } from '../util/jsonlLogger.js';
import {
  FACTUAL_RECAP_WINDOW_SIZE,
  buildCanonicalFactualRecapInfo,
  buildFactualRecapWindow,
  generateCanonicalFactualRecap,
  validateFactualRecapSourceTurns,
  type GeneratedFactualRecap,
} from './factualRecapGenerationService.js';
import {
  hashRelationshipAssessmentSourceTurns,
  relationshipRecapJobService,
} from './relationshipRecapGenerationService.js';
import { userHasModelRoute } from './recapModelRoutePreflight.js';

export interface FactualRecapGenerationJobInput {
  editRevision?: number;
  recapId: string;
  turns: ChatTurn[];
}

export interface FactualRecapGenerationJobResult {
  recapId: string;
  created: boolean;
}

// Tracker corrections are auxiliary display state and do not invalidate factual narrative work.
// Keep this projection local: relationship recap source hashes retain their established contract.
const hashFactualNarrativeSourceTurns = (turns: ChatTurn[]): string =>
  canonicalHash(
    turns.map((turn) => ({
      ...turn,
      response: { ...turn.response, tracker: undefined },
    })),
  );

export type FactualRecapGenerationJobSnapshot = BackgroundJobSnapshot<FactualRecapGenerationJobResult>;

export interface RecapGenerationJobDeps {
  runExclusive?: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  getEditRevision?: (sessionId: string, windowStart: number) => Promise<number | undefined>;
  getTurnsBySequences: (sessionId: string, sequences: number[]) => Promise<ChatTurn[]>;
  hasRecap: (recapId: string, sessionId: string, userId: string) => Promise<boolean>;
  generateRecap: (turns: ChatTurn[], userId: string, modelInfo: AiModelInfo) => Promise<GeneratedFactualRecap>;
  /**
   * Pre-flight credential check for the recap model, consulted before any durable row is written.
   * Omitted in tests that inject their own deps and never reach a real credential store.
   */
  hasModelRoute?: (userId: string, modelInfo: AiModelInfo) => Promise<boolean>;
  storeRecapIfAbsent: (
    recap: RecapInfo,
    sourceTurns?: ChatTurn[],
    editRevision?: number,
  ) => Promise<{ recapId: string; created: boolean }>;
  storeTermCandidates?: (
    sessionId: string,
    candidates: Array<{ koreanTerm: string; englishTerm: string }>,
    sourceText?: string,
  ) => Promise<Map<string, string>>;
}

export interface RecapGenerationJobServiceOptions {
  schedule?: (id: string, input: FactualRecapGenerationJobInput) => Promise<FactualRecapGenerationJobSnapshot>;
  modelInfo?: AiModelInfo;
  retryDelayMs?: number;
}

export const databaseRecapGenerationJobDeps: RecapGenerationJobDeps = {
  runExclusive: (key, task) => withDatabaseJobLock(`factual-recap:${key}`, task),
  getEditRevision: async (sessionId, windowStart) => (await getRecapEditIntent(sessionId, windowStart))?.revision,
  getTurnsBySequences: async (sessionId, sequences) =>
    (await chatStore.getChatTurnsBySequences(sessionId, sequences)).chatTurns,
  hasRecap: (recapId, sessionId, userId) => recapStore.hasRecap(recapId, sessionId, userId),
  generateRecap: async (turns, userId, modelInfo) =>
    generateCanonicalFactualRecap(
      turns,
      userId,
      modelInfo,
      await termStore.getExistingTermsForPrompt(turns[0]!.sessionId),
    ),
  storeRecapIfAbsent: (recap, turns, editRevision) =>
    recapStore.storeRecapIfAbsent(recap, turns, undefined, editRevision),
  storeTermCandidates: (sessionId, candidates, sourceText) =>
    termStore.storeMissingSessionTermMappings(sessionId, candidates, sourceText),
  hasModelRoute: userHasModelRoute,
};

export const createRecapGenerationJobService = (
  deps: RecapGenerationJobDeps = databaseRecapGenerationJobDeps,
  options: RecapGenerationJobServiceOptions = {},
) => {
  const runExclusive: NonNullable<RecapGenerationJobDeps['runExclusive']> =
    deps.runExclusive ?? ((_key, task) => task());
  const worker = async ({ recapId, turns, editRevision }: FactualRecapGenerationJobInput) =>
    runExclusive(recapId, async () => {
      const ordered = validateFactualRecapSourceTurns(
        await deps.getTurnsBySequences(
          turns[0]!.sessionId,
          turns.map((turn) => turn.sequence),
        ),
      );
      const firstTurn = ordered[0]!;
      if (
        hashFactualNarrativeSourceTurns(ordered) !==
        hashFactualNarrativeSourceTurns(validateFactualRecapSourceTurns(turns))
      ) {
        throw new Error('Factual recap source changed while queued.');
      }
      if (
        editRevision !== undefined &&
        deps.getEditRevision &&
        (await deps.getEditRevision(firstTurn.sessionId, firstTurn.sequence)) !== editRevision
      ) {
        throw new Error('Factual recap edit revision changed while queued.');
      }
      // Pin the canonical recap model; a source turn's provider label must never steer model choice.
      const modelInfo = options.modelInfo ?? RECAP_INNER_OPENROUTER_MODEL;
      const logger = createOperationLogger('recapGenerationJobService', 'generateFactualRecap', {
        jobId: recapId,
        sessionId: firstTurn.sessionId,
        userId: firstTurn.userId,
        characterId: firstTurn.characterId,
        turnStart: firstTurn.sequence,
        turnEnd: ordered.at(-1)!.sequence,
        model: modelInfo.model,
      });
      logger.info('start');

      try {
        if (await deps.hasRecap(recapId, firstTurn.sessionId, firstTurn.userId)) {
          const result = { recapId, created: false };
          logger.complete(result);
          return result;
        }
        const generated = await deps.generateRecap(ordered, firstTurn.userId, modelInfo);
        // A second server process may have finished the same deterministic window while this
        // model call was running. The insert below is also conflict-safe, but this check avoids
        // replacing reviewed data and makes the expected race explicit.
        if (await deps.hasRecap(recapId, firstTurn.sessionId, firstTurn.userId)) {
          const result = { recapId, created: false };
          logger.complete(result);
          return result;
        }
        const recap = buildCanonicalFactualRecapInfo(ordered, generated, modelInfo.model);
        const current = await deps.getTurnsBySequences(
          firstTurn.sessionId,
          ordered.map((turn) => turn.sequence),
        );
        if (
          current.length !== ordered.length ||
          hashFactualNarrativeSourceTurns(current) !== hashFactualNarrativeSourceTurns(ordered)
        )
          throw new Error('Factual recap source changed during generation.');
        const result = await deps.storeRecapIfAbsent(recap, ordered, editRevision);
        if (result.created && generated.termCandidates?.length && deps.storeTermCandidates) {
          try {
            // These four turns are the only text these candidates can have come from. The grounding
            // source is built with the same projection `resolveFactualClaimExtraction` already used to
            // verify each candidate against its cited passage, so admission can never be stricter than
            // the verbatim check that already gates them.
            const sourceText = buildFactualClaimSource(ordered)
              .flatMap((turn) => turn.passages.map((passage) => passage.text))
              .join('\n');
            await deps.storeTermCandidates(firstTurn.sessionId, generated.termCandidates, sourceText);
          } catch (error) {
            // Term enrichment is useful but ancillary. A successfully stored factual recap must not be
            // regenerated or duplicated because a term write failed.
            flowLogger.warn('recapGenerationJobService', 'term.store.failed', {
              sessionId: firstTurn.sessionId,
              turnStart: firstTurn.sequence,
              candidateCount: generated.termCandidates.length,
              ...serializeError(error),
            });
          }
        }
        logger.complete(result);
        return result;
      } catch (error) {
        logger.error('failed', serializeError(error));
        throw error;
      }
    });
  const queue = new BackgroundJobQueue<FactualRecapGenerationJobInput, FactualRecapGenerationJobResult>({
    worker,
    maxAttempts: 3,
    retryDelayMs: options.retryDelayMs ?? 500,
    maxRetainedJobs: 1_000,
  });

  return {
    run: worker,
    async enqueueForFinalizedTurn(
      turn: ChatTurn,
      localEdit = false,
      editRevision?: number,
    ): Promise<FactualRecapGenerationJobSnapshot | undefined> {
      // Fail before anything durable is written. Enqueuing first and discovering an unreachable
      // model in the worker is what amplified one un-routable model into a job row and a provider
      // attempt per completed window. Nothing is lost by skipping: the window is still complete on
      // the next finalized turn, and a local-edit intent stays recoverable because it is only marked
      // `scheduled` after this returns successfully.
      if (deps.hasModelRoute && !(await deps.hasModelRoute(turn.userId, options.modelInfo ?? RECAP_GENERATION_MODEL))) {
        flowLogger.error('recapGenerationJobService', 'recap.modelRoute.unavailable', {
          recapKind: 'factual',
          sessionId: turn.sessionId,
          turn: turn.sequence,
          model: (options.modelInfo ?? RECAP_GENERATION_MODEL).model,
        });
        return undefined;
      }
      const currentWindow = buildFactualRecapWindow(turn.sequence);
      // The first turn of a new window gets one chance to recover the immediately preceding
      // window. This covers a process restart after its fourth turn without repeatedly retrying
      // an old provider failure on every later message.
      const candidateWindows = [
        ...(!localEdit &&
        turn.sequence === currentWindow.turnStart &&
        currentWindow.turnStart >= FACTUAL_RECAP_WINDOW_SIZE
          ? [
              {
                turnStart: currentWindow.turnStart - FACTUAL_RECAP_WINDOW_SIZE,
                turnEnd: currentWindow.turnStart - 1,
              },
            ]
          : []),
        currentWindow,
      ];
      let scheduled: FactualRecapGenerationJobSnapshot | undefined;

      for (const { turnStart, turnEnd } of candidateWindows) {
        const sequences = Array.from({ length: FACTUAL_RECAP_WINDOW_SIZE }, (_, index) => turnStart + index);
        const turns = await deps.getTurnsBySequences(turn.sessionId, sequences);
        if (turns.length !== FACTUAL_RECAP_WINDOW_SIZE) continue;

        const ordered = validateFactualRecapSourceTurns(turns);
        const firstTurn = ordered[0]!;
        if (firstTurn.userId !== turn.userId || firstTurn.sessionId !== turn.sessionId) {
          throw new Error('Recap source window does not belong to the finalized turn owner.');
        }
        const recapId = buildRecapId(turn.sessionId, turnStart, turnEnd);
        if (await deps.hasRecap(recapId, turn.sessionId, firstTurn.userId)) {
          const existing = queue.get(recapId);
          scheduled =
            existing && existing.status !== 'failed'
              ? existing
              : queue.recordCompleted(recapId, { recapId, turns: ordered }, { recapId, created: false });
          continue;
        }
        const previous = queue.get(recapId);
        if (previous?.status === 'completed') queue.forget(recapId);
        scheduled = options.schedule
          ? await options.schedule(recapId, { recapId, turns: ordered, editRevision })
          : queue.enqueue(recapId, { recapId, turns: ordered, editRevision });
      }
      return scheduled;
    },

    get(recapId: string): FactualRecapGenerationJobSnapshot | undefined {
      return queue.get(recapId);
    },
  };
};

const durableQueue = new DurableBackgroundQueue<FactualRecapGenerationJobInput, FactualRecapGenerationJobResult>(
  'factual-recap',
  (input) => recapGenerationJobService.run(input),
);
export const recapGenerationJobService = createRecapGenerationJobService(databaseRecapGenerationJobDeps, {
  schedule: (id, input) =>
    durableQueue.enqueue(`factual:${id}:${canonicalHash(input.turns)}`, input, {
      requiredSession: { sessionId: input.turns[0]!.sessionId, userId: input.turns[0]!.userId },
    }),
});

export const enqueueRecapGenerationAfterFinalization = async (turn: ChatTurn, replay = false): Promise<void> => {
  const intent = await getRecapEditIntent(turn.sessionId, buildFactualRecapWindow(turn.sequence).turnStart);
  if (intent) {
    if (intent.status === 'scheduled') return;
    const ready = await getReadyRecapEditTurns(intent);
    if (!ready) return;
    // Leave the intent recoverable unless both durable enqueues succeed.
    const factualJob = await recapGenerationJobService.enqueueForFinalizedTurn(ready.at(-1)!, true, intent.revision);
    if (!factualJob) return;

    const relationshipJob = await relationshipRecapJobService.enqueueForFinalizedTurn(ready.at(-1)!, true);
    if (!relationshipJob) {
      // A no-signal result is a completed domain decision and intentionally has no queue job.
      // Every other undefined result (notably an unavailable model route) must leave the edit
      // intent durable so recovery can retry it after credentials/configuration are restored.
      const assessment = await recapStore.getRelationshipAssessment(
        intent.sessionId,
        intent.userId,
        intent.windowStart,
      );
      const noSignalCompleted = Boolean(
        assessment &&
          assessment.outcome === 'no_signal' &&
          !assessment.invalidatedAt &&
          assessment.assessmentVersion === RELATIONSHIP_RECAP_ASSESSMENT_VERSION &&
          assessment.sourceHash === hashRelationshipAssessmentSourceTurns(ready) &&
          assessment.sourceTurnStart === intent.windowStart &&
          assessment.sourceTurnEnd === intent.windowEnd,
      );
      if (!noSignalCompleted) return;
    }
    await getDatabase()
      .update(recapEditIntents)
      .set({ status: 'scheduled', updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(recapEditIntents.sessionId, intent.sessionId),
          eq(recapEditIntents.windowStart, intent.windowStart),
          eq(recapEditIntents.revision, intent.revision),
          eq(recapEditIntents.status, 'awaiting_finalization'),
        ),
      );
    return;
  }
  const scheduled = await Promise.allSettled([
    recapGenerationJobService.enqueueForFinalizedTurn(turn),
    relationshipRecapJobService.enqueueForFinalizedTurn(turn, false, replay),
  ]);
  for (const [index, result] of scheduled.entries()) {
    if (result.status === 'fulfilled') continue;
    // Recap scheduling is ancillary to durable chat finalization. A failed eligibility read must
    // be visible, but must never turn a successfully stored user message into a failed chat job.
    flowLogger.error('recapGenerationJobService', 'enqueue.failed', {
      recapKind: index === 0 ? 'factual' : 'relationship',
      sessionId: turn.sessionId,
      turn: turn.sequence,
      recapWindow: buildFactualRecapWindow(turn.sequence),
      ...serializeError(result.reason),
    });
  }
};

let recoveringLocalEdits = false;
let recoveryCursor: { sessionId: string; windowStart: number } | undefined;
export const recoverLocalRecapEdits = async () => {
  if (recoveringLocalEdits) return;
  recoveringLocalEdits = true;
  try {
    const pending = await getDatabase()
      .select()
      .from(recapEditIntents)
      .where(
        and(
          eq(recapEditIntents.status, 'awaiting_finalization'),
          recoveryCursor
            ? sql`(${recapEditIntents.sessionId}, ${recapEditIntents.windowStart}) > (${recoveryCursor.sessionId}, ${recoveryCursor.windowStart})`
            : undefined,
        ),
      )
      .orderBy(asc(recapEditIntents.sessionId), asc(recapEditIntents.windowStart))
      .limit(100);
    for (const intent of pending) {
      // Move past blocked/error rows too. They remain durable and are revisited on the next sweep.
      recoveryCursor = { sessionId: intent.sessionId, windowStart: intent.windowStart };
      try {
        const turns = await getReadyRecapEditTurns(intent);
        if (turns) await enqueueRecapGenerationAfterFinalization(turns.at(-1)!);
      } catch (error) {
        flowLogger.error('recapGenerationJobService', 'localEdit.intent.resume.failed', {
          sessionId: intent.sessionId,
          windowStart: intent.windowStart,
          ...serializeError(error),
        });
      }
    }
    if (pending.length < 100) recoveryCursor = undefined;
  } catch (error) {
    flowLogger.error('recapGenerationJobService', 'localEdit.resume.failed', serializeError(error));
  } finally {
    recoveringLocalEdits = false;
  }
};
registerDurableRecovery(recoverLocalRecapEdits);
