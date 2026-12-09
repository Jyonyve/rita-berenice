import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { Metadata } from '@rita-berenice/shared/api';
import { METADATA_TYPES } from '@rita-berenice/shared/config';
import {
  ApiError,
  ChatTurn,
  RecapInfo,
  RELATIONSHIP_RECAP_ASSESSMENT_VERSION,
  type RelationshipObservation,
  relationshipAssessmentSchema,
} from '@rita-berenice/shared/domain';
import { recapToMetadata } from '@rita-berenice/shared/util';
import { getDatabase } from '../db/postgresClient.js';
import {
  canonicalHash,
  hashRecapAssessmentNarrativeSourceTurns,
  hashRecapAssessmentSourceTurns,
  hashRecapPredecessor,
} from '../util/canonicalHash.js';
import {
  memoryEmbeddings,
  recaps,
  chatTurns,
  relationshipRecapAssessments,
  relationshipRecapPendingWindows,
  relationshipRecapStates,
  recapEditIntents,
  sessions,
  backgroundJobs,
} from '../db/schema.js';
import { validFactualRecap } from './factualRecapInvalidation.js';
import type { RelationshipSemanticGateProvenance } from '../service/relationshipSemanticGate.js';
import { classifyReviewedFactualRecapReplacement } from './reviewedFactualRecapReplacement.js';
import {
  QueryEmbeddingCache,
  searchMemoryEmbeddingCandidates,
  searchMemoryEmbeddingsByKeywords,
} from '../service/embeddingService.js';
import { embeddingJobService } from '../service/embeddingJobService.js';
import { recapToDocument } from '../util/documentUtils.js';
import { RagTraceContext } from '../util/ragTraceUtils.js';
import { FilterCriteria } from '../util/schemaUtils.js';

type RecapType = typeof METADATA_TYPES.RECAP | typeof METADATA_TYPES.RELATIONSHIP;
export const INVALIDATED_RELATIONSHIP_RECAP_FLAG = 'relationship_source_invalidated';

export interface RelationshipRecapPendingWindow {
  sessionId: string;
  userId: string;
  windowStart: number;
  windowEnd: number;
  generation?: number;
}

export interface RelationshipRecapAssessment extends RelationshipRecapPendingWindow {
  /** The actual source range examined; it may be wider than the four-turn evaluation window. */
  sourceTurnStart: number;
  sourceTurnEnd: number;
  sourceHash: string;
  assessmentVersion: number;
  revision: number;
  outcome: 'changed' | 'unchanged' | 'uncertain' | 'no_signal';
  previousObservationHash?: string;
  observation?: import('@rita-berenice/shared/domain').RelationshipObservation | null;
  recapId?: string;
  completedAt: string;
  generation?: number;
  previousRecapId?: string;
  previousRecapUpdatedAt?: string;
  previousRecapHash?: string;
  invalidatedAt?: string;
  semanticGateProvenance?: RelationshipSemanticGateProvenance;
}

const relationshipAssessmentDatabaseValues = (
  assessment: RelationshipRecapAssessment,
): Omit<RelationshipRecapAssessment, 'semanticGateProvenance'> => {
  const columns = { ...assessment } as RelationshipRecapAssessment;
  delete columns.semanticGateProvenance;
  return columns;
};

export interface RelationshipRecapStoreGuard {
  generation: number;
  previous?: RecapInfo;
  /** When present, publish the recap and complete this chronological assessment atomically. */
  assessment?: RelationshipRecapAssessment;
}

export interface RelationshipAssessmentPublication {
  assessment: RelationshipRecapAssessment;
  sourceTurns: ChatTurn[];
  /** Trusted online queue identity; migration and reviewed pending callers omit this and retain exact full hashes. */
  expectedNarrativeSourceHash?: string;
  previous?: RecapInfo;
  recap?: RecapInfo;
  expectedRevision: number;
  localEdit?: boolean;
  editRevision?: number;
  /** Migration callers with a durable evidence-wrapped synchronous embed can suppress the outbox job. */
  enqueueEmbeddingJob?: boolean;
  /** Only migrations use the raw RelationshipObservation fingerprint stored in reviewed pending rows. */
  previousObservationHashMode?: 'migration-raw-observation';
}

const hashMigrationRelationshipObservation = (observation: RelationshipObservation | null | undefined): string => {
  const value = observation
    ? {
        version: observation.version,
        text: observation.text,
        evidenceSequences: observation.evidenceSequences,
      }
    : null;
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
};

export interface RelationshipRecapState {
  sessionId: string;
  userId: string;
  generation: number;
  pendingFrom?: number;
  pendingThrough?: number;
  completedThrough: number;
}

export const recapCandidateIdProjection = { recapId: recaps.recapId } as const;
export const latestRecapOrderBy = [desc(recaps.turnEnd), desc(recaps.updatedAt), desc(recaps.recapId)] as const;
export const buildRecapScopeWhere = (sessionId: string, userId: string, type: RecapType, sourceIds?: string[]) =>
  and(
    eq(recaps.sessionId, sessionId),
    eq(recaps.userId, userId),
    eq(recaps.recapType, type),
    sql`${recaps.recapType} in ('recap','relationship') and not (coalesce(${recaps.data}->'flagList','[]'::jsonb) ? 'rofan_episode')`,
    type === METADATA_TYPES.RECAP ? validFactualRecap : undefined,
    type === METADATA_TYPES.RELATIONSHIP
      ? sql`not (coalesce(${recaps.data}->'flagList', '[]'::jsonb) ? ${INVALIDATED_RELATIONSHIP_RECAP_FLAG})`
      : undefined,
    ...(sourceIds?.length ? [inArray(recaps.recapId, sourceIds)] : []),
  )!;

const enqueueRecapEmbedding = async (recapInfo: RecapInfo): Promise<void> => {
  await embeddingJobService.enqueue({
    sourceType: 'recap',
    sourceId: recapInfo.recapId,
    expectedSourceUpdatedAt: recapInfo.updatedAt,
    userId: recapInfo.userId,
    characterId: recapInfo.characterId,
    sessionId: recapInfo.sessionId,
    content: recapToDocument(recapInfo),
    metadata: recapToMetadata(recapInfo) as unknown as Metadata,
  });
};

export const recapStore = {
  /** Ordinary recovery may consume a local result, but only at the locked chronological barrier. */
  async consumeCompletedRelationshipBarrier(expected: RelationshipRecapAssessment): Promise<boolean> {
    return getDatabase().transaction(async (tx) => {
      await tx
        .select({ id: sessions.sessionId })
        .from(sessions)
        .where(and(eq(sessions.sessionId, expected.sessionId), eq(sessions.userId, expected.userId)))
        .for('update');
      const [state] = await tx
        .select()
        .from(relationshipRecapStates)
        .where(eq(relationshipRecapStates.sessionId, expected.sessionId))
        .for('update');
      const [assessment] = await tx
        .select()
        .from(relationshipRecapAssessments)
        .where(
          and(
            eq(relationshipRecapAssessments.sessionId, expected.sessionId),
            eq(relationshipRecapAssessments.windowStart, expected.windowStart),
          ),
        )
        .for('update');
      if (
        !assessment ||
        assessment.invalidatedAt ||
        assessment.userId !== expected.userId ||
        assessment.revision !== expected.revision ||
        assessment.sourceHash !== expected.sourceHash ||
        assessment.assessmentVersion !== expected.assessmentVersion ||
        // Earlier contracts cannot advance the narrative-v4 chronological barrier.
        assessment.assessmentVersion !== RELATIONSHIP_RECAP_ASSESSMENT_VERSION ||
        assessment.generation !== (expected.generation ?? 0) ||
        (state && state.generation !== assessment.generation)
      )
        return false;
      const atBarrier = Boolean(
        state &&
          (state.pendingFrom === assessment.windowStart ||
            (state.pendingFrom === null && state.completedThrough === assessment.windowStart - 1)),
      );
      // Never jump over another unfinished window. Historical local completion does not move the cursor.
      if (state && !atBarrier && state.completedThrough < assessment.windowEnd) {
        // A completed later result is retained, not consumed or re-enqueued across an earlier barrier.
        return state.pendingFrom !== null && state.pendingFrom < assessment.windowStart;
      }
      if (atBarrier && state) {
        const [earlier] = await tx
          .select()
          .from(relationshipRecapPendingWindows)
          .where(
            and(
              eq(relationshipRecapPendingWindows.sessionId, expected.sessionId),
              eq(relationshipRecapPendingWindows.generation, assessment.generation),
              lt(relationshipRecapPendingWindows.windowStart, assessment.windowStart),
            ),
          )
          .limit(1);
        if (earlier) return false;
        const sources = await tx
          .select({ data: chatTurns.data })
          .from(chatTurns)
          .where(
            and(
              eq(chatTurns.sessionId, expected.sessionId),
              eq(chatTurns.userId, expected.userId),
              sql`${chatTurns.sequence} between ${assessment.sourceTurnStart} and ${assessment.sourceTurnEnd}`,
            ),
          )
          .for('share');
        if (
          sources.length !== assessment.sourceTurnEnd - assessment.sourceTurnStart + 1 ||
          hashRecapAssessmentSourceTurns(sources.map((row) => row.data)) !== assessment.sourceHash
        )
          return false;
        const [previous] = await tx
          .select({ data: recaps.data })
          .from(recaps)
          .where(
            and(
              buildRecapScopeWhere(expected.sessionId, expected.userId, METADATA_TYPES.RELATIONSHIP),
              lt(recaps.turnEnd, assessment.windowStart),
            ),
          )
          .orderBy(...latestRecapOrderBy)
          .limit(1)
          .for('update');
        if (
          (hashRecapPredecessor(previous?.data) ?? null) !== assessment.previousRecapHash ||
          (previous?.data.recapId ?? null) !== assessment.previousRecapId
        )
          return false;
        if (previous) {
          const storedTime = assessment.previousRecapUpdatedAt;
          if (
            !storedTime ||
            !Number.isFinite(Date.parse(previous.data.updatedAt)) ||
            !Number.isFinite(Date.parse(storedTime))
          )
            return false;
          // JSON uses ISO while timestamptz is read back with PostgreSQL's spelling.
          // Compare instants in PostgreSQL to retain microsecond precision, not JS millisecond rounding.
          const instant = await tx.execute(
            sql`select ${previous.data.updatedAt}::timestamptz = ${storedTime}::timestamptz as same`,
          );
          if (instant.rows[0]?.same !== true) return false;
        } else if (assessment.previousRecapUpdatedAt !== null) return false;
        const snapshots = await tx
          .select({ data: recaps.data })
          .from(recaps)
          .where(
            and(
              buildRecapScopeWhere(expected.sessionId, expected.userId, METADATA_TYPES.RELATIONSHIP),
              eq(recaps.turnStart, assessment.windowStart),
              eq(recaps.turnEnd, assessment.windowEnd),
            ),
          )
          .for('update');
        if (
          assessment.outcome === 'changed'
            ? snapshots.length !== 1 || snapshots[0]!.data.recapId !== assessment.recapId
            : snapshots.length !== 0
        )
          return false;
        const complete = state.pendingThrough === null || assessment.windowEnd >= state.pendingThrough;
        await tx
          .update(relationshipRecapStates)
          .set({
            completedThrough: Math.max(state.completedThrough, assessment.windowEnd),
            pendingFrom: complete ? null : assessment.windowEnd + 1,
            pendingThrough: complete ? null : state.pendingThrough,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(relationshipRecapStates.sessionId, expected.sessionId));
      }
      await tx
        .delete(relationshipRecapPendingWindows)
        .where(
          and(
            eq(relationshipRecapPendingWindows.sessionId, expected.sessionId),
            eq(relationshipRecapPendingWindows.windowStart, expected.windowStart),
            eq(relationshipRecapPendingWindows.generation, assessment.generation),
          ),
        );
      return true;
    });
  },
  /** Shared online/backfill commit boundary. No model or embedding requests run in this transaction. */
  async publishRelationshipAssessment(input: RelationshipAssessmentPublication): Promise<void> {
    const {
      assessment,
      sourceTurns,
      previous,
      recap,
      expectedRevision,
      localEdit,
      editRevision,
      expectedNarrativeSourceHash,
    } = input;
    const enqueueEmbeddingJob = input.enqueueEmbeddingJob ?? true;
    relationshipAssessmentSchema.parse(assessment);
    if (
      assessment.previousRecapId !== previous?.recapId ||
      assessment.previousRecapUpdatedAt !== previous?.updatedAt ||
      assessment.previousRecapHash !== hashRecapPredecessor(previous)
    )
      throw new ApiError(409, 'Relationship predecessor metadata does not match its snapshot.');
    const orderedSources = [...sourceTurns].sort((a, b) => a.sequence - b.sequence);
    if (
      orderedSources[0]?.sequence !== assessment.sourceTurnStart ||
      orderedSources.at(-1)?.sequence !== assessment.sourceTurnEnd ||
      orderedSources.some(
        (turn, index) =>
          turn.sequence !== assessment.sourceTurnStart + index ||
          turn.sessionId !== assessment.sessionId ||
          turn.userId !== assessment.userId,
      ) ||
      hashRecapAssessmentSourceTurns(orderedSources) !== assessment.sourceHash ||
      (expectedNarrativeSourceHash !== undefined &&
        hashRecapAssessmentNarrativeSourceTurns(orderedSources) !== expectedNarrativeSourceHash)
    ) {
      throw new ApiError(409, 'Relationship assessment actual input range/hash does not match its contract.');
    }
    if (
      assessment.windowStart < 0 ||
      assessment.windowStart % 4 !== 0 ||
      assessment.windowEnd !== assessment.windowStart + 3 ||
      (assessment.outcome === 'changed') !== Boolean(recap) ||
      assessment.recapId !== recap?.recapId ||
      (recap && (recap.turnStart !== assessment.windowStart || recap.turnEnd !== assessment.windowEnd))
    ) {
      throw new ApiError(409, 'Invalid relationship assessment publication contract.');
    }
    const now = new Date().toISOString();
    await getDatabase().transaction(async (tx) => {
      await tx
        .select({ id: sessions.sessionId })
        .from(sessions)
        .where(and(eq(sessions.sessionId, assessment.sessionId), eq(sessions.userId, assessment.userId)))
        .for('update');
      const rows = await tx
        .select({ data: chatTurns.data })
        .from(chatTurns)
        .where(
          and(
            eq(chatTurns.sessionId, assessment.sessionId),
            eq(chatTurns.userId, assessment.userId),
            inArray(
              chatTurns.sequence,
              sourceTurns.map((turn) => turn.sequence),
            ),
          ),
        )
        .for('share');
      if (
        rows.length !== sourceTurns.length ||
        sourceTurns.some((source) => {
          const locked = rows.find((row) => row.data.chatTurnId === source.chatTurnId)?.data;
          return expectedNarrativeSourceHash !== undefined
            ? !locked ||
                hashRecapAssessmentNarrativeSourceTurns([locked]) !== hashRecapAssessmentNarrativeSourceTurns([source])
            : canonicalHash(locked) !== canonicalHash(source);
        }) ||
        (expectedNarrativeSourceHash !== undefined &&
          hashRecapAssessmentNarrativeSourceTurns(rows.map((row) => row.data)) !== expectedNarrativeSourceHash)
      ) {
        throw new ApiError(409, 'Relationship assessment source changed before commit.');
      }
      const effectiveSourceHash =
        expectedNarrativeSourceHash === undefined
          ? assessment.sourceHash
          : hashRecapAssessmentSourceTurns(rows.map((row) => row.data));
      if (editRevision !== undefined) {
        const [intent] = await tx
          .select()
          .from(recapEditIntents)
          .where(
            and(
              eq(recapEditIntents.sessionId, assessment.sessionId),
              eq(recapEditIntents.windowStart, assessment.windowStart),
            ),
          )
          .for('update');
        if (!intent || intent.revision !== editRevision)
          throw new ApiError(409, 'Local edit revision changed before commit.');
      }
      const [existing] = await tx
        .select()
        .from(relationshipRecapAssessments)
        .where(
          and(
            eq(relationshipRecapAssessments.sessionId, assessment.sessionId),
            eq(relationshipRecapAssessments.windowStart, assessment.windowStart),
          ),
        )
        .for('update');
      // Recovery after domain commit but before queue completion must not publish twice.
      if (
        existing &&
        !existing.invalidatedAt &&
        existing.sourceHash === effectiveSourceHash &&
        existing.assessmentVersion === assessment.assessmentVersion &&
        existing.revision === expectedRevision + 1 &&
        existing.outcome === assessment.outcome &&
        existing.recapId === (assessment.recapId ?? null) &&
        existing.previousRecapHash === (assessment.previousRecapHash ?? null) &&
        existing.previousObservationHash === (assessment.previousObservationHash ?? null) &&
        canonicalHash(existing.observation ?? null) === canonicalHash(assessment.observation ?? null)
      )
        return;
      if ((existing?.revision ?? 0) !== expectedRevision)
        throw new ApiError(409, 'Relationship assessment revision changed before commit.');
      const [predecessor] = await tx
        .select({ data: recaps.data })
        .from(recaps)
        .where(
          and(
            buildRecapScopeWhere(assessment.sessionId, assessment.userId, METADATA_TYPES.RELATIONSHIP),
            lt(recaps.turnEnd, assessment.windowStart),
          ),
        )
        .orderBy(...latestRecapOrderBy)
        .for('update')
        .limit(1);
      if (canonicalHash(predecessor?.data ?? null) !== canonicalHash(previous ?? null)) {
        throw new ApiError(409, 'Relationship predecessor changed before commit.');
      }
      if (assessment.previousObservationHash) {
        const [priorAssessment] =
          assessment.windowStart >= 4
            ? await tx
                .select({
                  observation: relationshipRecapAssessments.observation,
                  windowStart: relationshipRecapAssessments.windowStart,
                  windowEnd: relationshipRecapAssessments.windowEnd,
                  sourceHash: relationshipRecapAssessments.sourceHash,
                })
                .from(relationshipRecapAssessments)
                .where(
                  and(
                    eq(relationshipRecapAssessments.sessionId, assessment.sessionId),
                    eq(relationshipRecapAssessments.userId, assessment.userId),
                    eq(relationshipRecapAssessments.windowStart, assessment.windowStart - 4),
                    sql`${relationshipRecapAssessments.invalidatedAt} is null`,
                  ),
                )
                .limit(1)
            : [];
        const priorObservation = priorAssessment?.observation
          ? {
              windowStart: priorAssessment.windowStart,
              windowEnd: priorAssessment.windowEnd,
              sourceHash: priorAssessment.sourceHash,
              text: priorAssessment.observation.text,
            }
          : null;
        const previousObservationHash =
          input.previousObservationHashMode === 'migration-raw-observation'
            ? hashMigrationRelationshipObservation(priorAssessment?.observation)
            : canonicalHash(priorObservation);
        if (previousObservationHash !== assessment.previousObservationHash)
          throw new ApiError(409, 'Immediately previous relationship observation changed before commit.');
      }
      const [state] = await tx
        .select()
        .from(relationshipRecapStates)
        .where(eq(relationshipRecapStates.sessionId, assessment.sessionId))
        .for('update');
      if (
        !localEdit &&
        state &&
        (state.generation !== (assessment.generation ?? 0) || state.pendingFrom !== assessment.windowStart)
      ) {
        throw new ApiError(409, 'Relationship assessment is not the current chronological barrier.');
      }
      const target = and(
        eq(recaps.sessionId, assessment.sessionId),
        eq(recaps.userId, assessment.userId),
        eq(recaps.recapType, METADATA_TYPES.RELATIONSHIP),
        eq(recaps.turnStart, assessment.windowStart),
        eq(recaps.turnEnd, assessment.windowEnd),
      );
      const targets = await tx.select({ id: recaps.recapId }).from(recaps).where(target);
      if (targets.length) {
        await tx
          .update(memoryEmbeddings)
          .set({ active: false, updatedAt: now })
          .where(
            and(
              eq(memoryEmbeddings.sourceType, 'recap'),
              inArray(
                memoryEmbeddings.sourceId,
                targets.map((row) => row.id),
              ),
            ),
          );
      }
      if (recap) {
        await tx
          .insert(recaps)
          .values({
            recapId: recap.recapId,
            sessionId: recap.sessionId,
            userId: recap.userId,
            characterId: recap.characterId,
            recapType: recap.type,
            turnStart: recap.turnStart,
            turnEnd: recap.turnEnd,
            data: recap,
            createdAt: recap.createdAt,
            updatedAt: recap.updatedAt,
          })
          .onConflictDoUpdate({ target: recaps.recapId, set: { data: recap, updatedAt: recap.updatedAt } });
        if (enqueueEmbeddingJob)
          await tx
            .insert(backgroundJobs)
            .values({
              jobId: `relationship-embedding:${recap.recapId}:${recap.updatedAt}`,
              kind: 'embedding',
              input: {
                sourceType: 'recap',
                sourceId: recap.recapId,
                expectedSourceUpdatedAt: recap.updatedAt,
                userId: recap.userId,
                characterId: recap.characterId,
                sessionId: recap.sessionId,
                content: recapToDocument(recap),
                metadata: recapToMetadata(recap),
              },
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing();
      } else {
        // Retire a snapshot for this exact window when its source has been re-assessed without a
        // durable delta. Earlier confirmed snapshots remain the cumulative predecessor.
        await tx
          .update(recaps)
          .set({
            data: sql`jsonb_set(${recaps.data}, '{flagList}', coalesce(${recaps.data}->'flagList', '[]'::jsonb) || ${JSON.stringify([INVALIDATED_RELATIONSHIP_RECAP_FLAG])}::jsonb)`,
            updatedAt: now,
          })
          .where(target);
      }
      const { semanticGateProvenance, ...assessmentColumns } = assessment;
      const values = {
        ...assessmentColumns,
        sourceHash: effectiveSourceHash,
        legacyContract: semanticGateProvenance ?? null,
        revision: expectedRevision + 1,
        recapId: assessment.recapId ?? null,
        previousRecapId: assessment.previousRecapId ?? null,
        previousRecapUpdatedAt: assessment.previousRecapUpdatedAt ?? null,
        previousRecapHash: assessment.previousRecapHash ?? null,
        invalidatedAt: null,
        updatedAt: now,
      };
      await tx
        .insert(relationshipRecapAssessments)
        .values({ ...values, createdAt: now })
        .onConflictDoUpdate({
          target: [relationshipRecapAssessments.sessionId, relationshipRecapAssessments.windowStart],
          set: values,
        });
      if (!localEdit) {
        if (state) {
          const complete = state.pendingThrough === null || assessment.windowEnd >= state.pendingThrough;
          await tx
            .update(relationshipRecapStates)
            .set({
              completedThrough: Math.max(state.completedThrough, assessment.windowEnd),
              pendingFrom: complete ? null : assessment.windowEnd + 1,
              pendingThrough: complete ? null : state.pendingThrough,
              updatedAt: now,
            })
            .where(eq(relationshipRecapStates.sessionId, assessment.sessionId));
        }
        await tx
          .delete(relationshipRecapPendingWindows)
          .where(
            and(
              eq(relationshipRecapPendingWindows.sessionId, assessment.sessionId),
              eq(relationshipRecapPendingWindows.windowStart, assessment.windowStart),
              eq(relationshipRecapPendingWindows.generation, assessment.generation ?? 0),
            ),
          );
      }
    });
  },
  async getLatestRelationshipRecapBefore(
    sessionId: string,
    userId: string,
    beforeWindowStart: number,
  ): Promise<RecapInfo | undefined> {
    const [row] = await getDatabase()
      .select({ data: recaps.data })
      .from(recaps)
      .where(
        and(
          buildRecapScopeWhere(sessionId, userId, METADATA_TYPES.RELATIONSHIP),
          lt(recaps.turnEnd, beforeWindowStart),
        ),
      )
      .orderBy(...latestRecapOrderBy)
      .limit(1);
    return row?.data;
  },
  async advanceRelationshipRecapState(
    sessionId: string,
    userId: string,
    generation: number,
    windowStart: number,
    windowEnd: number,
  ): Promise<void> {
    const now = new Date().toISOString();
    const updated = await getDatabase()
      .update(relationshipRecapStates)
      .set({
        completedThrough: sql`greatest(${relationshipRecapStates.completedThrough}, ${windowEnd})`,
        pendingFrom: sql`case when ${relationshipRecapStates.pendingThrough} <= ${windowEnd} then null::integer else ${windowEnd + 1} end`,
        pendingThrough: sql`case when ${relationshipRecapStates.pendingThrough} <= ${windowEnd} then null::integer else ${relationshipRecapStates.pendingThrough} end`,
        updatedAt: now,
      })
      .where(
        and(
          eq(relationshipRecapStates.sessionId, sessionId),
          eq(relationshipRecapStates.userId, userId),
          eq(relationshipRecapStates.generation, generation),
          eq(relationshipRecapStates.pendingFrom, windowStart),
        ),
      )
      .returning({ sessionId: relationshipRecapStates.sessionId });
    if (!updated.length)
      throw new ApiError(409, 'Relationship recap window is no longer the current sequence barrier.');
  },

  async getRelationshipRecapState(sessionId: string, userId: string): Promise<RelationshipRecapState | undefined> {
    const [row] = await getDatabase()
      .select({
        sessionId: relationshipRecapStates.sessionId,
        userId: relationshipRecapStates.userId,
        generation: relationshipRecapStates.generation,
        pendingFrom: relationshipRecapStates.pendingFrom,
        pendingThrough: relationshipRecapStates.pendingThrough,
        completedThrough: relationshipRecapStates.completedThrough,
      })
      .from(relationshipRecapStates)
      .where(and(eq(relationshipRecapStates.sessionId, sessionId), eq(relationshipRecapStates.userId, userId)))
      .limit(1);
    return row
      ? { ...row, pendingFrom: row.pendingFrom ?? undefined, pendingThrough: row.pendingThrough ?? undefined }
      : undefined;
  },

  async listRelationshipRecapStatesNeedingResume(limit = 100): Promise<RelationshipRecapState[]> {
    const rows = await getDatabase()
      .select({
        sessionId: relationshipRecapStates.sessionId,
        userId: relationshipRecapStates.userId,
        generation: relationshipRecapStates.generation,
        pendingFrom: relationshipRecapStates.pendingFrom,
        pendingThrough: relationshipRecapStates.pendingThrough,
        completedThrough: relationshipRecapStates.completedThrough,
      })
      .from(relationshipRecapStates)
      .where(sql`${relationshipRecapStates.pendingFrom} is not null`)
      .orderBy(asc(relationshipRecapStates.updatedAt))
      .limit(limit);
    return rows.map((row) => ({
      ...row,
      pendingFrom: row.pendingFrom ?? undefined,
      pendingThrough: row.pendingThrough ?? undefined,
    }));
  },

  async getRelationshipAssessment(
    sessionId: string,
    userId: string,
    windowStart: number,
    includeInvalidated = false,
  ): Promise<RelationshipRecapAssessment | undefined> {
    const [row] = await getDatabase()
      .select({
        sessionId: relationshipRecapAssessments.sessionId,
        userId: relationshipRecapAssessments.userId,
        windowStart: relationshipRecapAssessments.windowStart,
        windowEnd: relationshipRecapAssessments.windowEnd,
        sourceTurnStart: relationshipRecapAssessments.sourceTurnStart,
        sourceTurnEnd: relationshipRecapAssessments.sourceTurnEnd,
        sourceHash: relationshipRecapAssessments.sourceHash,
        assessmentVersion: relationshipRecapAssessments.assessmentVersion,
        revision: relationshipRecapAssessments.revision,
        outcome: relationshipRecapAssessments.outcome,
        recapId: relationshipRecapAssessments.recapId,
        completedAt: relationshipRecapAssessments.completedAt,
        generation: relationshipRecapAssessments.generation,
        previousRecapId: relationshipRecapAssessments.previousRecapId,
        previousRecapUpdatedAt: relationshipRecapAssessments.previousRecapUpdatedAt,
        previousRecapHash: relationshipRecapAssessments.previousRecapHash,
        previousObservationHash: relationshipRecapAssessments.previousObservationHash,
        observation: relationshipRecapAssessments.observation,
        legacyContract: relationshipRecapAssessments.legacyContract,
        invalidatedAt: relationshipRecapAssessments.invalidatedAt,
      })
      .from(relationshipRecapAssessments)
      .where(
        and(
          eq(relationshipRecapAssessments.sessionId, sessionId),
          eq(relationshipRecapAssessments.userId, userId),
          eq(relationshipRecapAssessments.windowStart, windowStart),
          includeInvalidated ? undefined : sql`${relationshipRecapAssessments.invalidatedAt} is null`,
        ),
      )
      .limit(1);
    return row
      ? {
          ...row,
          outcome: row.outcome as RelationshipRecapAssessment['outcome'],
          recapId: row.recapId ?? undefined,
          previousRecapId: row.previousRecapId ?? undefined,
          previousRecapUpdatedAt: row.previousRecapUpdatedAt ?? undefined,
          previousRecapHash: row.previousRecapHash ?? undefined,
          previousObservationHash: row.previousObservationHash ?? canonicalHash(null),
          observation: row.observation ?? null,
          semanticGateProvenance:
            row.legacyContract && typeof row.legacyContract === 'object'
              ? (row.legacyContract as RelationshipSemanticGateProvenance)
              : undefined,
          invalidatedAt: row.invalidatedAt ?? undefined,
        }
      : undefined;
  },

  async recordRelationshipAssessment(
    assessment: RelationshipRecapAssessment,
    options: { localEdit?: boolean } = {},
  ): Promise<void> {
    const now = new Date().toISOString();
    const storedRows = await getDatabase().transaction(async (tx) => {
      const [state] = await tx
        .select({
          generation: relationshipRecapStates.generation,
          pendingFrom: relationshipRecapStates.pendingFrom,
          pendingThrough: relationshipRecapStates.pendingThrough,
        })
        .from(relationshipRecapStates)
        .where(
          and(
            eq(relationshipRecapStates.sessionId, assessment.sessionId),
            eq(relationshipRecapStates.userId, assessment.userId),
          ),
        )
        .for('update')
        .limit(1);
      if (!options.localEdit && state && state.generation !== (assessment.generation ?? 0)) {
        throw new ApiError(409, 'Relationship recap assessment belongs to an invalidated generation.');
      }
      const rows = await tx
        .insert(relationshipRecapAssessments)
        .values({
          ...relationshipAssessmentDatabaseValues(assessment),
          legacyContract: assessment.semanticGateProvenance ?? null,
          recapId: assessment.recapId,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [relationshipRecapAssessments.sessionId, relationshipRecapAssessments.windowStart],
          setWhere: and(
            eq(relationshipRecapAssessments.userId, assessment.userId),
            eq(relationshipRecapAssessments.windowEnd, assessment.windowEnd),
          ),
          set: {
            sourceHash: assessment.sourceHash,
            sourceTurnStart: assessment.sourceTurnStart,
            sourceTurnEnd: assessment.sourceTurnEnd,
            assessmentVersion: assessment.assessmentVersion,
            revision: sql`${relationshipRecapAssessments.revision} + 1`,
            generation: assessment.generation ?? 0,
            previousRecapId: assessment.previousRecapId,
            previousRecapUpdatedAt: assessment.previousRecapUpdatedAt,
            previousRecapHash: assessment.previousRecapHash,
            previousObservationHash: assessment.previousObservationHash,
            observation: assessment.observation,
            legacyContract: assessment.semanticGateProvenance ?? null,
            outcome: assessment.outcome,
            recapId: assessment.recapId,
            completedAt: assessment.completedAt,
            invalidatedAt: null,
            updatedAt: now,
          },
        })
        .returning({ sessionId: relationshipRecapAssessments.sessionId });
      if (state && !options.localEdit) {
        if (state.pendingFrom !== assessment.windowStart) {
          throw new ApiError(409, 'Relationship recap assessment is not the current sequence barrier.');
        }
        const complete = state.pendingThrough !== null && assessment.windowEnd >= state.pendingThrough;
        await tx
          .update(relationshipRecapStates)
          .set({
            completedThrough: sql`greatest(${relationshipRecapStates.completedThrough}, ${assessment.windowEnd})`,
            pendingFrom: complete ? null : assessment.windowEnd + 1,
            pendingThrough: complete ? null : relationshipRecapStates.pendingThrough,
            updatedAt: now,
          })
          .where(
            and(
              eq(relationshipRecapStates.sessionId, assessment.sessionId),
              eq(relationshipRecapStates.userId, assessment.userId),
              eq(relationshipRecapStates.generation, assessment.generation ?? 0),
            ),
          );
      }
      return rows;
    });
    if (!storedRows.length) {
      throw new ApiError(409, 'Relationship recap assessment conflicts with another session or user.');
    }
  },

  async getEarliestPendingRelationshipWindow(
    sessionId: string,
    userId: string,
  ): Promise<RelationshipRecapPendingWindow | undefined> {
    const [row] = await getDatabase()
      .select({
        sessionId: relationshipRecapPendingWindows.sessionId,
        userId: relationshipRecapPendingWindows.userId,
        windowStart: relationshipRecapPendingWindows.windowStart,
        windowEnd: relationshipRecapPendingWindows.windowEnd,
        generation: relationshipRecapPendingWindows.generation,
      })
      .from(relationshipRecapPendingWindows)
      .where(
        and(
          eq(relationshipRecapPendingWindows.sessionId, sessionId),
          eq(relationshipRecapPendingWindows.userId, userId),
        ),
      )
      .orderBy(asc(relationshipRecapPendingWindows.windowStart))
      .limit(1);
    return row;
  },

  async listPendingRelationshipWindows(limit = 100): Promise<RelationshipRecapPendingWindow[]> {
    return getDatabase()
      .select({
        sessionId: relationshipRecapPendingWindows.sessionId,
        userId: relationshipRecapPendingWindows.userId,
        windowStart: relationshipRecapPendingWindows.windowStart,
        windowEnd: relationshipRecapPendingWindows.windowEnd,
        generation: relationshipRecapPendingWindows.generation,
      })
      .from(relationshipRecapPendingWindows)
      .orderBy(asc(relationshipRecapPendingWindows.updatedAt), asc(relationshipRecapPendingWindows.windowStart))
      .limit(limit);
  },

  async markRelationshipWindowPending(window: RelationshipRecapPendingWindow): Promise<void> {
    const now = new Date().toISOString();
    const inserted = await getDatabase().transaction(async (tx) => {
      await tx
        .select({ id: sessions.sessionId })
        .from(sessions)
        .where(eq(sessions.sessionId, window.sessionId))
        .for('update');
      // An enqueuer may have read before another worker committed. Never let its
      // late registration rewind a now-completed chronological barrier.
      const [completed] = await tx
        .select({ sessionId: relationshipRecapAssessments.sessionId })
        .from(relationshipRecapAssessments)
        .where(
          and(
            eq(relationshipRecapAssessments.sessionId, window.sessionId),
            eq(relationshipRecapAssessments.userId, window.userId),
            eq(relationshipRecapAssessments.windowStart, window.windowStart),
            eq(relationshipRecapAssessments.windowEnd, window.windowEnd),
            eq(relationshipRecapAssessments.generation, window.generation ?? 0),
            sql`${relationshipRecapAssessments.invalidatedAt} is null`,
          ),
        )
        .limit(1);
      if (completed) return [completed];
      await tx
        .insert(relationshipRecapStates)
        .values({
          sessionId: window.sessionId,
          userId: window.userId,
          generation: window.generation ?? 0,
          pendingFrom: window.windowStart,
          pendingThrough: window.windowEnd,
          completedThrough: window.windowStart - 1,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: relationshipRecapStates.sessionId,
          setWhere: and(
            eq(relationshipRecapStates.userId, window.userId),
            eq(relationshipRecapStates.generation, window.generation ?? 0),
          ),
          set: {
            pendingFrom: sql`least(coalesce(${relationshipRecapStates.pendingFrom}, ${window.windowStart}), ${window.windowStart})`,
            pendingThrough: sql`greatest(coalesce(${relationshipRecapStates.pendingThrough}, ${window.windowEnd}), ${window.windowEnd})`,
            updatedAt: now,
          },
        });
      return tx
        .insert(relationshipRecapPendingWindows)
        .values({ ...window, generation: window.generation ?? 0, createdAt: now, updatedAt: now })
        .onConflictDoNothing({
          target: [relationshipRecapPendingWindows.sessionId, relationshipRecapPendingWindows.windowStart],
        })
        .returning({ sessionId: relationshipRecapPendingWindows.sessionId });
    });
    if (inserted.length) return;

    const [existing] = await getDatabase()
      .select({
        userId: relationshipRecapPendingWindows.userId,
        windowEnd: relationshipRecapPendingWindows.windowEnd,
        generation: relationshipRecapPendingWindows.generation,
      })
      .from(relationshipRecapPendingWindows)
      .where(
        and(
          eq(relationshipRecapPendingWindows.sessionId, window.sessionId),
          eq(relationshipRecapPendingWindows.windowStart, window.windowStart),
        ),
      )
      .limit(1);
    if (
      !existing ||
      existing.userId !== window.userId ||
      existing.windowEnd !== window.windowEnd ||
      existing.generation !== (window.generation ?? 0)
    ) {
      throw new ApiError(409, 'Relationship recap pending window conflicts with another assessment scope.');
    }
  },

  async clearRelationshipWindowPending(window: RelationshipRecapPendingWindow): Promise<void> {
    await getDatabase()
      .delete(relationshipRecapPendingWindows)
      .where(
        and(
          eq(relationshipRecapPendingWindows.sessionId, window.sessionId),
          eq(relationshipRecapPendingWindows.userId, window.userId),
          eq(relationshipRecapPendingWindows.windowStart, window.windowStart),
          eq(relationshipRecapPendingWindows.windowEnd, window.windowEnd),
          eq(relationshipRecapPendingWindows.generation, window.generation ?? 0),
        ),
      );
  },

  /**
   * An edit revises only its aligned assessment window.  Relationship text is cumulative, but
   * an edit is not a command to rewrite subsequent narrative: later snapshots, assessments and
   * embeddings deliberately remain visible and unchanged.
   */
  async invalidateRelationshipRecaps(
    tx: Parameters<Parameters<ReturnType<typeof getDatabase>['transaction']>[0]>[0],
    sessionId: string,
    userId: string,
    fromSequence: number,
  ): Promise<void> {
    const now = new Date().toISOString();
    const cursorStart = Math.floor(fromSequence / 4) * 4;
    await tx
      .update(relationshipRecapAssessments)
      .set({ invalidatedAt: now, updatedAt: now })
      .where(
        and(
          eq(relationshipRecapAssessments.sessionId, sessionId),
          eq(relationshipRecapAssessments.userId, userId),
          eq(relationshipRecapAssessments.windowStart, cursorStart),
        ),
      );
    const affected = await tx
      .select({ recapId: recaps.recapId, turnEnd: recaps.turnEnd, data: recaps.data })
      .from(recaps)
      .where(
        and(
          eq(recaps.sessionId, sessionId),
          eq(recaps.recapType, METADATA_TYPES.RELATIONSHIP),
          eq(recaps.turnStart, cursorStart),
          eq(recaps.turnEnd, cursorStart + 3),
        ),
      )
      .for('update');
    for (const recap of affected) {
      const flagList = [...new Set([...(recap.data.flagList ?? []), INVALIDATED_RELATIONSHIP_RECAP_FLAG])];
      await tx
        .update(recaps)
        .set({ data: { ...recap.data, flagList, updatedAt: now }, updatedAt: now })
        .where(eq(recaps.recapId, recap.recapId));
    }
    if (affected.length) {
      await tx
        .update(memoryEmbeddings)
        .set({ active: false, updatedAt: now })
        .where(
          and(
            eq(memoryEmbeddings.sourceType, 'recap'),
            inArray(
              memoryEmbeddings.sourceId,
              affected.map((r) => r.recapId),
            ),
          ),
        );
    }
    // Keep the old assessment as the edit decision history.  Its row is replaced with a higher
    // revision only after the new source has been finalized; unrelated pending jobs are not
    // deleted or promoted here.
  },

  async invalidateRelationshipRecapsForDeletion(
    tx: Parameters<Parameters<ReturnType<typeof getDatabase>['transaction']>[0]>[0],
    sessionId: string,
    userId: string,
    fromSequence: number,
  ): Promise<void> {
    const now = new Date().toISOString();
    const [earliestPending] = await tx
      .select({ windowStart: relationshipRecapPendingWindows.windowStart })
      .from(relationshipRecapPendingWindows)
      .where(
        and(
          eq(relationshipRecapPendingWindows.sessionId, sessionId),
          eq(relationshipRecapPendingWindows.userId, userId),
        ),
      )
      .orderBy(asc(relationshipRecapPendingWindows.windowStart))
      .for('update')
      .limit(1);
    const cursorStart = Math.floor(fromSequence / 4) * 4;
    const pendingFrom = Math.min(cursorStart, earliestPending?.windowStart ?? cursorStart);
    const [state] = await tx
      .insert(relationshipRecapStates)
      .values({
        sessionId,
        userId,
        generation: 1,
        pendingFrom,
        pendingThrough: cursorStart,
        completedThrough: cursorStart - 1,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: relationshipRecapStates.sessionId,
        setWhere: eq(relationshipRecapStates.userId, userId),
        set: {
          generation: sql`${relationshipRecapStates.generation} + 1`,
          pendingFrom: sql`least(coalesce(${relationshipRecapStates.pendingFrom}, ${pendingFrom}), ${pendingFrom})`,
          pendingThrough: sql`greatest(coalesce(${relationshipRecapStates.pendingThrough}, ${cursorStart}), ${cursorStart})`,
          completedThrough: sql`least(${relationshipRecapStates.completedThrough}, ${cursorStart} - 1)`,
          updatedAt: now,
        },
      })
      .returning({ generation: relationshipRecapStates.generation });
    if (!state) throw new ApiError(409, 'Relationship recap state belongs to another user.');
    // A generation fences a whole cumulative chain. Keep an earlier pending window runnable by
    // promoting it instead of leaving it as an unclaimable generation-zero barrier.
    await tx
      .update(relationshipRecapPendingWindows)
      .set({ generation: state.generation, updatedAt: now })
      .where(
        and(
          eq(relationshipRecapPendingWindows.sessionId, sessionId),
          eq(relationshipRecapPendingWindows.userId, userId),
        ),
      );
    const affected = await tx
      .select({ recapId: recaps.recapId, turnEnd: recaps.turnEnd, data: recaps.data })
      .from(recaps)
      .where(
        and(
          eq(recaps.sessionId, sessionId),
          eq(recaps.recapType, METADATA_TYPES.RELATIONSHIP),
          sql`${recaps.turnEnd} >= ${fromSequence}`,
        ),
      )
      .for('update');
    for (const recap of affected) {
      const flagList = [...new Set([...(recap.data.flagList ?? []), INVALIDATED_RELATIONSHIP_RECAP_FLAG])];
      await tx
        .update(recaps)
        .set({ data: { ...recap.data, flagList, updatedAt: now }, updatedAt: now })
        .where(eq(recaps.recapId, recap.recapId));
    }
    if (affected.length) {
      await tx
        .update(memoryEmbeddings)
        .set({ active: false, updatedAt: now })
        .where(
          and(
            eq(memoryEmbeddings.sourceType, 'recap'),
            inArray(
              memoryEmbeddings.sourceId,
              affected.map((r) => r.recapId),
            ),
          ),
        );
    }
    const invalidatedAssessments = await tx
      .select({
        userId: relationshipRecapAssessments.userId,
        windowStart: relationshipRecapAssessments.windowStart,
        windowEnd: relationshipRecapAssessments.windowEnd,
      })
      .from(relationshipRecapAssessments)
      .where(
        and(
          eq(relationshipRecapAssessments.sessionId, sessionId),
          sql`${relationshipRecapAssessments.windowEnd} >= ${fromSequence}`,
        ),
      )
      .for('update');
    const pendingThrough = Math.max(
      cursorStart,
      ...affected.map((recap) => recap.turnEnd),
      ...invalidatedAssessments.map((assessment) => assessment.windowEnd),
    );
    await tx
      .update(relationshipRecapStates)
      .set({ pendingThrough, updatedAt: now })
      .where(and(eq(relationshipRecapStates.sessionId, sessionId), eq(relationshipRecapStates.userId, userId)));
    await tx
      .update(relationshipRecapAssessments)
      .set({ invalidatedAt: now, updatedAt: now })
      .where(
        and(
          eq(relationshipRecapAssessments.sessionId, sessionId),
          sql`${relationshipRecapAssessments.windowEnd} >= ${fromSequence}`,
        ),
      );
    await tx
      .delete(relationshipRecapPendingWindows)
      .where(
        and(
          eq(relationshipRecapPendingWindows.sessionId, sessionId),
          sql`${relationshipRecapPendingWindows.windowEnd} >= ${fromSequence}`,
        ),
      );
  },

  async storeRecap(recapInfo: RecapInfo): Promise<{ recapId: string }> {
    if (recapInfo.type === 'summary') throw new ApiError(400, 'Imported summaries are read-only.');
    if (!recapInfo.content?.trim()) return { recapId: '' };
    const now = new Date().toISOString();
    const storedRows = await getDatabase().transaction(async (tx) => {
      await tx
        .select({ id: sessions.sessionId })
        .from(sessions)
        .where(eq(sessions.sessionId, recapInfo.sessionId))
        .for('update');
      return tx
        .insert(recaps)
        .values({
          recapId: recapInfo.recapId,
          sessionId: recapInfo.sessionId,
          characterId: recapInfo.characterId,
          userId: recapInfo.userId,
          recapType: recapInfo.type,
          turnStart: recapInfo.turnStart,
          turnEnd: recapInfo.turnEnd,
          data: recapInfo,
          createdAt: recapInfo.createdAt || now,
          updatedAt: recapInfo.updatedAt || now,
        })
        .onConflictDoUpdate({
          target: recaps.recapId,
          setWhere: and(eq(recaps.userId, recapInfo.userId), eq(recaps.sessionId, recapInfo.sessionId)),
          set: {
            recapType: recapInfo.type,
            turnStart: recapInfo.turnStart,
            turnEnd: recapInfo.turnEnd,
            data: recapInfo,
            updatedAt: recapInfo.updatedAt || now,
          },
        })
        .returning({ recapId: recaps.recapId });
    });
    if (!storedRows.length) {
      throw new ApiError(403, `Recap '${recapInfo.recapId}' belongs to another session or user.`);
    }
    await enqueueRecapEmbedding(recapInfo);
    return { recapId: recapInfo.recapId };
  },

  async storeRecapIfAbsent(
    recapInfo: RecapInfo,
    sourceTurns?: ChatTurn[],
    relationshipGuard?: RelationshipRecapStoreGuard,
    editRevision?: number,
    reviewedOnly = false,
    enqueueEmbeddingJob = true,
    replaceInvalidatedFactual = false,
  ): Promise<{ recapId: string; created: boolean; assessmentCommitted?: boolean }> {
    if (recapInfo.type === 'summary') throw new ApiError(400, 'Imported summaries are read-only.');
    if (!recapInfo.content?.trim()) return { recapId: '', created: false };
    const now = new Date().toISOString();
    const storedRows = await getDatabase().transaction(async (tx) => {
      await tx
        .select({ id: sessions.sessionId })
        .from(sessions)
        .where(eq(sessions.sessionId, recapInfo.sessionId))
        .for('update');
      if (editRevision !== undefined) {
        const [intent] = await tx
          .select()
          .from(recapEditIntents)
          .where(
            and(
              eq(recapEditIntents.sessionId, recapInfo.sessionId),
              eq(recapEditIntents.windowStart, recapInfo.turnStart),
            ),
          )
          .for('update');
        if (!intent || intent.revision !== editRevision)
          throw new ApiError(409, 'Factual edit revision changed before commit.');
      }
      if (sourceTurns) {
        const rows = await tx
          .select({ data: chatTurns.data })
          .from(chatTurns)
          .where(
            and(
              eq(chatTurns.sessionId, recapInfo.sessionId),
              eq(chatTurns.userId, recapInfo.userId),
              inArray(
                chatTurns.chatTurnId,
                sourceTurns.map((turn) => turn.chatTurnId),
              ),
            ),
          )
          .for('share');
        if (
          rows.length !== sourceTurns.length ||
          sourceTurns.some((source) => {
            const current = rows.find((row) => row.data.chatTurnId === source.chatTurnId)?.data;
            return (
              !current || current.updatedAt !== source.updatedAt || canonicalHash(current) !== canonicalHash(source)
            );
          })
        )
          throw new ApiError(409, 'Factual recap source changed during generation.');
      }
      // Backfills may replace only a factual row explicitly invalidated by an upstream source edit.
      // Check and replace under the same session lock as source edits and publication.
      if (reviewedOnly) {
        const [existing] = await tx.select().from(recaps).where(eq(recaps.recapId, recapInfo.recapId)).for('update');
        if (existing) {
          let replacement: ReturnType<typeof classifyReviewedFactualRecapReplacement>;
          try {
            replacement = classifyReviewedFactualRecapReplacement(existing, recapInfo, replaceInvalidatedFactual);
          } catch (error) {
            throw new ApiError(
              409,
              error instanceof Error ? error.message : 'Existing recap conflicts with reviewed factual pending.',
            );
          }
          if (replacement === 'replace_invalidated') {
            const [replacement] = await tx
              .update(recaps)
              .set({ data: recapInfo, updatedAt: recapInfo.updatedAt || now })
              .where(
                and(
                  eq(recaps.recapId, recapInfo.recapId),
                  eq(recaps.sessionId, recapInfo.sessionId),
                  eq(recaps.userId, recapInfo.userId),
                  sql`coalesce(${recaps.data}->'flagList', '[]'::jsonb) ? 'source_turns_invalidated'`,
                ),
              )
              .returning({ recapId: recaps.recapId });
            if (!replacement) throw new ApiError(409, 'Invalidated factual recap changed before replacement.');
            return [replacement];
          }
          return [];
        }
      }
      let relationshipState:
        | { generation: number; pendingFrom: number | null; pendingThrough: number | null }
        | undefined;
      if (relationshipGuard) {
        const [state] = await tx
          .select({
            generation: relationshipRecapStates.generation,
            pendingFrom: relationshipRecapStates.pendingFrom,
            pendingThrough: relationshipRecapStates.pendingThrough,
          })
          .from(relationshipRecapStates)
          .where(
            and(
              eq(relationshipRecapStates.sessionId, recapInfo.sessionId),
              eq(relationshipRecapStates.userId, recapInfo.userId),
            ),
          )
          .for('update')
          .limit(1);
        relationshipState = state;
        if (state && state.generation !== relationshipGuard.generation) {
          throw new ApiError(409, 'Relationship recap generation changed during generation.');
        }
        // RecapInfo carries its version in the JSON payload.  Compare that exact serialized
        // version rather than the database timestamp object: PostgreSQL returns the latter as
        // a Date while the job captured the former as an ISO string, which would reject every
        // valid successor after the first relationship snapshot.
        const [currentPrevious] = await tx
          .select({ recapId: recaps.recapId, data: recaps.data })
          .from(recaps)
          .where(buildRecapScopeWhere(recapInfo.sessionId, recapInfo.userId, METADATA_TYPES.RELATIONSHIP))
          .orderBy(...latestRecapOrderBy)
          .for('update')
          .limit(1);
        if (
          currentPrevious?.recapId !== relationshipGuard.previous?.recapId ||
          currentPrevious?.data.updatedAt !== relationshipGuard.previous?.updatedAt
        ) {
          throw new ApiError(409, 'Relationship recap previous state changed during generation.');
        }
      }
      const stored = await tx
        .insert(recaps)
        .values({
          recapId: recapInfo.recapId,
          sessionId: recapInfo.sessionId,
          characterId: recapInfo.characterId,
          userId: recapInfo.userId,
          recapType: recapInfo.type,
          turnStart: recapInfo.turnStart,
          turnEnd: recapInfo.turnEnd,
          data: recapInfo,
          createdAt: recapInfo.createdAt || now,
          updatedAt: recapInfo.updatedAt || now,
        })
        .onConflictDoUpdate({
          target: recaps.recapId,
          set: { data: recapInfo, updatedAt: recapInfo.updatedAt || now },
          setWhere: and(
            eq(recaps.userId, recapInfo.userId),
            eq(recaps.sessionId, recapInfo.sessionId),
            sql`(
              (${recaps.recapType} = ${METADATA_TYPES.RECAP}
                and ${recapInfo.type} = ${METADATA_TYPES.RECAP}
                and not (${validFactualRecap}))
              or
              (${recaps.recapType} = ${METADATA_TYPES.RELATIONSHIP}
                and ${recapInfo.type} = ${METADATA_TYPES.RELATIONSHIP}
                and coalesce(${recaps.data}->'flagList', '[]'::jsonb) ? ${INVALIDATED_RELATIONSHIP_RECAP_FLAG})
            )`,
          ),
        })
        .returning({ recapId: recaps.recapId });
      if (relationshipGuard?.assessment) {
        const assessment = relationshipGuard.assessment;
        if (
          !relationshipState ||
          relationshipState.generation !== relationshipGuard.generation ||
          relationshipState.pendingFrom !== assessment.windowStart
        ) {
          throw new ApiError(409, 'Relationship recap is no longer the current sequence barrier.');
        }
        await tx
          .insert(relationshipRecapAssessments)
          .values({
            ...relationshipAssessmentDatabaseValues(assessment),
            legacyContract: assessment.semanticGateProvenance ?? null,
            recapId: assessment.recapId,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [relationshipRecapAssessments.sessionId, relationshipRecapAssessments.windowStart],
            setWhere: and(
              eq(relationshipRecapAssessments.userId, assessment.userId),
              eq(relationshipRecapAssessments.windowEnd, assessment.windowEnd),
            ),
            set: {
              sourceHash: assessment.sourceHash,
              sourceTurnStart: assessment.sourceTurnStart,
              sourceTurnEnd: assessment.sourceTurnEnd,
              assessmentVersion: assessment.assessmentVersion,
              revision: sql`${relationshipRecapAssessments.revision} + 1`,
              generation: assessment.generation ?? 0,
              previousRecapId: assessment.previousRecapId,
              previousRecapUpdatedAt: assessment.previousRecapUpdatedAt,
              previousRecapHash: assessment.previousRecapHash,
              previousObservationHash: assessment.previousObservationHash,
              observation: assessment.observation,
              legacyContract: assessment.semanticGateProvenance ?? null,
              outcome: assessment.outcome,
              recapId: assessment.recapId,
              completedAt: assessment.completedAt,
              invalidatedAt: null,
              updatedAt: now,
            },
          });
        const complete =
          relationshipState.pendingThrough !== null && assessment.windowEnd >= relationshipState.pendingThrough;
        await tx
          .update(relationshipRecapStates)
          .set({
            completedThrough: sql`greatest(${relationshipRecapStates.completedThrough}, ${assessment.windowEnd})`,
            pendingFrom: complete ? null : assessment.windowEnd + 1,
            pendingThrough: complete ? null : relationshipRecapStates.pendingThrough,
            updatedAt: now,
          })
          .where(
            and(
              eq(relationshipRecapStates.sessionId, assessment.sessionId),
              eq(relationshipRecapStates.userId, assessment.userId),
              eq(relationshipRecapStates.generation, assessment.generation ?? 0),
              eq(relationshipRecapStates.pendingFrom, assessment.windowStart),
            ),
          );
        await tx
          .delete(relationshipRecapPendingWindows)
          .where(
            and(
              eq(relationshipRecapPendingWindows.sessionId, assessment.sessionId),
              eq(relationshipRecapPendingWindows.userId, assessment.userId),
              eq(relationshipRecapPendingWindows.windowStart, assessment.windowStart),
              eq(relationshipRecapPendingWindows.windowEnd, assessment.windowEnd),
              eq(relationshipRecapPendingWindows.generation, assessment.generation ?? 0),
            ),
          );
      }
      if (stored.length && enqueueEmbeddingJob) {
        await tx
          .insert(backgroundJobs)
          .values({
            jobId: `recap-embedding:${recapInfo.recapId}:${recapInfo.updatedAt}`,
            kind: 'embedding',
            input: {
              sourceType: 'recap',
              sourceId: recapInfo.recapId,
              expectedSourceUpdatedAt: recapInfo.updatedAt,
              userId: recapInfo.userId,
              characterId: recapInfo.characterId,
              sessionId: recapInfo.sessionId,
              content: recapToDocument(recapInfo),
              metadata: recapToMetadata(recapInfo),
            },
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing();
      }
      return stored;
    });
    if (!storedRows.length)
      return {
        recapId: recapInfo.recapId,
        created: false,
        assessmentCommitted: Boolean(relationshipGuard?.assessment),
      };
    return { recapId: recapInfo.recapId, created: true, assessmentCommitted: Boolean(relationshipGuard?.assessment) };
  },

  async hasRecap(recapId: string, sessionId: string, userId: string): Promise<boolean> {
    const row = await getDatabase()
      .select({ recapId: recaps.recapId })
      .from(recaps)
      .where(
        and(
          eq(recaps.recapId, recapId),
          sql`${recaps.recapType} in ('recap','relationship')`,
          eq(recaps.sessionId, sessionId),
          eq(recaps.userId, userId),
          sql`(${recaps.recapType} <> ${METADATA_TYPES.RECAP} or ${validFactualRecap})`,
        ),
      )
      .limit(1);
    return row.length > 0;
  },

  async getRecapsBySessionId(sessionId: string, userId: string, type: RecapType): Promise<RecapInfo[]> {
    const rows = await getDatabase()
      .select({ data: recaps.data })
      .from(recaps)
      .where(buildRecapScopeWhere(sessionId, userId, type))
      .orderBy(desc(recaps.turnStart), desc(recaps.turnEnd), desc(recaps.recapId));
    return rows.map((row) => row.data);
  },

  /** Relationship recaps describe cumulative state, so only the latest finalized range is used. */
  async getLatestRecap(sessionId: string, userId: string, type: RecapType): Promise<RecapInfo | undefined> {
    const [candidate] = await getDatabase()
      .select(recapCandidateIdProjection)
      .from(recaps)
      .where(buildRecapScopeWhere(sessionId, userId, type))
      .orderBy(...latestRecapOrderBy)
      .limit(1);
    if (!candidate) return undefined;

    const [row] = await getDatabase()
      .select({ data: recaps.data })
      .from(recaps)
      .where(buildRecapScopeWhere(sessionId, userId, type, [candidate.recapId]))
      .limit(1);
    return row?.data;
  },

  async queryRecaps(
    sessionId: string,
    userId: string,
    queryTexts: string[],
    type: RecapType,
    filterCriteria?: FilterCriteria,
    _whereDocument?: unknown,
    limit = 10,
    queryEmbeddingCache?: QueryEmbeddingCache,
    ragTraceContext?: RagTraceContext,
  ): Promise<RecapInfo[]> {
    void filterCriteria;
    const candidateRows = await getDatabase()
      .select(recapCandidateIdProjection)
      .from(recaps)
      .where(buildRecapScopeWhere(sessionId, userId, type));
    const candidateIds = candidateRows.map((row) => row.recapId);
    if (!candidateIds.length) return [];

    const results = await searchMemoryEmbeddingCandidates(
      queryTexts,
      { sourceType: 'recap', sessionId, userId, sourceIds: candidateIds },
      limit,
      queryEmbeddingCache,
      ragTraceContext,
    );
    const sourceIds = results.map((result) => result.sourceId);
    if (!sourceIds.length) return [];

    const rows = await getDatabase()
      .select({ data: recaps.data })
      .from(recaps)
      .where(buildRecapScopeWhere(sessionId, userId, type, sourceIds))
      .limit(sourceIds.length);
    const byId = new Map(rows.map((row) => [row.data.recapId, row.data]));
    return sourceIds.map((sourceId) => byId.get(sourceId)).filter(Boolean) as RecapInfo[];
  },

  async queryRecapsByKeywords(
    sessionId: string,
    userId: string,
    keywords: string[],
    type: RecapType,
    excludeIds: string[] = [],
    limit = 100,
  ): Promise<RecapInfo[]> {
    const embeddingRows = await searchMemoryEmbeddingsByKeywords(
      keywords,
      { sourceType: 'recap', sessionId, userId },
      { excludeSourceIds: excludeIds, limit },
    );
    const sourceIds = embeddingRows.map((row) => row.sourceId);
    if (!sourceIds.length) return [];

    const rows = await getDatabase()
      .select({ data: recaps.data })
      .from(recaps)
      .where(buildRecapScopeWhere(sessionId, userId, type, sourceIds))
      .limit(sourceIds.length);
    const byId = new Map(rows.map((row) => [row.data.recapId, row.data]));
    return sourceIds.map((sourceId) => byId.get(sourceId)).filter(Boolean) as RecapInfo[];
  },
};
