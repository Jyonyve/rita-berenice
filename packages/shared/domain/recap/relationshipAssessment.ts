import { z } from 'zod';

export const RELATIONSHIP_RECAP_ASSESSMENT_VERSION = 4 as const;

export const relationshipObservationSchema = z
  .object({
    version: z.literal(1),
    text: z.string().trim().min(1).max(700),
    evidenceSequences: z.array(z.number().int().nonnegative()).min(1).max(4),
  })
  .strict();

export type RelationshipObservation = z.infer<typeof relationshipObservationSchema>;

/** Structured, non-prose relationship metadata stored separately from the v4 human narrative. */
export const relationshipRecapMetadataV4Schema = z
  .object({
    contractVersion: z.literal(4),
    relationshipStatus: z.string().trim().max(300).nullable(),
    characterStance: z.string().trim().max(500).nullable(),
    userStance: z.string().trim().max(500).nullable(),
    establishedBoundaries: z.array(z.string().trim().min(1).max(500)).max(6),
    activeCommitments: z.array(z.string().trim().min(1).max(500)).max(6),
    unresolvedTensions: z.array(z.string().trim().min(1).max(500)).max(6),
    interactionNorms: z.array(z.string().trim().min(1).max(500)).max(6),
    stablePatterns: z.array(z.string().trim().min(1).max(500)).max(6),
    relationshipTrajectory: z.string().trim().max(500).nullable(),
    recentChanges: z.array(z.string().trim().min(1).max(500)).max(6),
    evidenceSequences: z.array(z.number().int().nonnegative()).max(8),
    flags: z
      .array(
        z
          .string()
          .trim()
          .regex(/^[a-z0-9]+(?:_[a-z0-9]+)*$/u)
          .max(200),
      )
      .max(20),
  })
  .strict();

export type RelationshipRecapMetadataV4 = z.infer<typeof relationshipRecapMetadataV4Schema>;

/** Active assessment contract; job pending/failed is deliberately not an outcome. */
export const relationshipAssessmentSchema = z
  .object({
    sessionId: z.string().min(1),
    userId: z.string().min(1),
    windowStart: z.number().int().nonnegative().multipleOf(4),
    windowEnd: z.number().int().nonnegative(),
    sourceTurnStart: z.number().int().nonnegative(),
    sourceTurnEnd: z.number().int().nonnegative(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    previousRecapId: z.string().optional(),
    previousRecapUpdatedAt: z.string().datetime().optional(),
    previousRecapHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    previousObservationHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    outcome: z.enum(['changed', 'unchanged', 'uncertain', 'no_signal']),
    observation: relationshipObservationSchema.nullable().optional(),
    recapId: z.string().optional(),
    revision: z.number().int().positive(),
    assessmentVersion: z.number().int().positive(),
    generation: z.number().int().nonnegative().optional(),
    completedAt: z.string().datetime(),
    invalidatedAt: z.string().datetime().optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.windowEnd !== value.windowStart + 3 ||
      value.sourceTurnStart > value.windowStart ||
      value.sourceTurnEnd !== value.windowEnd
    )
      ctx.addIssue({ code: 'custom', message: 'Assessment window and actual source range disagree.' });
    if ((value.outcome === 'changed') !== Boolean(value.recapId))
      ctx.addIssue({ code: 'custom', message: 'Only changed assessments reference a snapshot.' });
    if (
      value.observation?.evidenceSequences.some(
        (sequence) => sequence < value.windowStart || sequence > value.windowEnd,
      )
    )
      ctx.addIssue({ code: 'custom', message: 'Observation evidence must cite the current four-turn window.' });
    if (
      Boolean(value.previousRecapId) !== Boolean(value.previousRecapUpdatedAt) ||
      Boolean(value.previousRecapId) !== Boolean(value.previousRecapHash)
    )
      ctx.addIssue({ code: 'custom', message: 'Predecessor identity, version and hash must be supplied together.' });
  });

export type RelationshipAssessment = z.infer<typeof relationshipAssessmentSchema>;
