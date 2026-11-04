// src/shared/domain/recap/RecapInterfaces.ts (or your equivalent file)

import { METADATA_TYPES } from '../../config/index.js';
import { Reference } from '../BaseTypes.js';
import { z } from 'zod';
import { relationshipRecapMetadataV4Schema, type RelationshipRecapMetadataV4 } from './relationshipAssessment.js';

export type RecapIndexContentType = 'RECAP_FLAG';

// --- 1. The Primary Document Metadata ---
/**
 * Metadata for a primary RECAP or RELATIONSHIP document stored in the vector store.
 * This document contains the main content for semantic search.
 * All array-like fields intended for filtering have been removed.
 */
export interface RecapMetadata {
  type: typeof METADATA_TYPES.RECAP | typeof METADATA_TYPES.RELATIONSHIP | typeof METADATA_TYPES.SUMMARY;
  recapId: string;
  sessionId: string;
  characterId: string;
  userId: string;
  profileId: string;
  createdAt: string;
  updatedAt: string;
  turnStart: number;
  turnEnd: number;
  model: string;
  loreReferenceList: string;
  historyReferenceList: string;
}

// --- 2. The Search Index Metadata ---
/**
 * A dedicated metadata structure for Recap-related search index entries.
 * A new record of this type is created for every single flag associated with a Recap.
 */
export interface RecapIndexMetadata {
  // The type of the parent document
  type: typeof METADATA_TYPES.INDEX;

  // What kind of attribute this index entry represents
  contentType: RecapIndexContentType;

  // Foreign key to the parent Recap document
  recapId: string;

  // The indexed value (e.g., "major_plot_point")
  value: string;

  // Core identifiers for broad filtering
  sessionId: string;
  characterId: string;
}

// --- 3. The Application-Level Rich Object ---
/**
 * The rich object your application works with for Recaps.
 * The service layer is responsible for fetching the main RecapMetadata
 * and then querying the index for all RECAP_FLAG records matching the recapId
 * to reconstruct the flagsArray.
 */
export interface RecapInfo extends Omit<RecapMetadata, 'loreReferenceList' | 'historyReferenceList'> {
  summarySource?: RofanSummarySource;
  content: string;
  flagList: string[];
  loreReferenceList: Reference[];
  historyReferenceList: Reference[];
  /** Versioned structured metadata; relationship v4 narrative remains only in `content`. */
  relationshipMetadata?: import('./relationshipAssessment.js').RelationshipRecapMetadataV4;
}

const referenceSchema = z.object({ id: z.string().min(1), relevance: z.number().finite() });

/** Browser-written and imported recaps share one deliberately untrusted data contract. */
const recapInfoBaseSchema = z.object({
  type: z.enum([METADATA_TYPES.RECAP, METADATA_TYPES.RELATIONSHIP]),
  recapId: z.string().min(1),
  sessionId: z.string().min(1),
  characterId: z.string().min(1),
  userId: z.string().min(1),
  profileId: z.string().min(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  turnStart: z.number().int().nonnegative(),
  turnEnd: z.number().int().nonnegative(),
  model: z.string().min(1).max(200),
  content: z.string().trim().min(1).max(100_000),
  flagList: z.array(z.string().max(200)).max(500),
  loreReferenceList: z.array(referenceSchema).max(500),
  historyReferenceList: z.array(referenceSchema).max(500),
  relationshipMetadata: relationshipRecapMetadataV4Schema.optional(),
});

const validTurnRange = (recap: { turnStart: number; turnEnd: number }) => recap.turnEnd >= recap.turnStart;
const turnRangeIssue = {
  message: 'turnEnd must be greater than or equal to turnStart.',
  path: ['turnEnd'],
};

const validateRelationshipMetadata = (
  recap: { type: string; flagList: string[]; relationshipMetadata?: RelationshipRecapMetadataV4 },
  ctx: z.RefinementCtx,
) => {
  if (recap.relationshipMetadata && recap.type !== METADATA_TYPES.RELATIONSHIP)
    ctx.addIssue({
      code: 'custom',
      path: ['relationshipMetadata'],
      message: 'Relationship metadata requires a relationship recap.',
    });
  if (
    recap.type === METADATA_TYPES.RELATIONSHIP &&
    recap.flagList.includes('relationship_snapshot:v2') &&
    !recap.relationshipMetadata
  )
    ctx.addIssue({
      code: 'custom',
      path: ['relationshipMetadata'],
      message: 'Relationship snapshot v2 requires structured metadata.',
    });
};

export const recapInfoSchema = recapInfoBaseSchema
  .refine(validTurnRange, turnRangeIssue)
  .superRefine(validateRelationshipMetadata);

export const recapWriteSchema = recapInfoBaseSchema
  .extend({
    characterId: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
    profileId: z.string().min(1).optional(),
  })
  .refine(validTurnRange, turnRangeIssue)
  .superRefine(validateRelationshipMetadata);

export const rofanSummarySourceSchema = z.object({
  system: z.literal('rofan'),
  chatId: z.string().min(1),
  episodeId: z.string().min(1),
  mappingVersion: z.literal(1),
  sourceCreatedAt: z.string().datetime().nullable(),
  title: z.string(),
  summary: z.string(),
  raw: z.record(z.string(), z.unknown()),
});
export type RofanSummarySource = z.infer<typeof rofanSummarySourceSchema>;
export const rofanSummaryInfoSchema = recapInfoBaseSchema
  .extend({
    type: z.literal(METADATA_TYPES.SUMMARY),
    content: z.string().min(1).max(100_000),
    summarySource: rofanSummarySourceSchema,
  })
  .refine((row) => row.turnEnd === row.turnStart + 9, turnRangeIssue);
export type RofanSummaryInfo = z.infer<typeof rofanSummaryInfoSchema>;
export const storedRecapInfoSchema = z.union([recapInfoSchema, rofanSummaryInfoSchema]);
