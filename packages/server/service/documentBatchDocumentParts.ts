import { createHash } from 'node:crypto';
import { documentInfoSchema, type DocumentInfo, type DocumentSourceRefs } from '@rita-berenice/shared/domain';

export type DocumentPartPlan = {
  documentId: string;
  partIndex: number;
  partCount: number;
  outputTokenBudget: number;
  targetCharacterBudget: number;
};

/** Conservative planning estimate only; provider token limits remain authoritative. */
export const planDocumentParts = (input: {
  documentId: string;
  targetCharacters: number;
  outputTokenBudget: number;
  minimumOutputTokenBudget?: number;
  charactersPerTokenEstimate?: number;
}): DocumentPartPlan[] => {
  const minTokens = input.minimumOutputTokenBudget ?? 1024;
  const charsPerToken = input.charactersPerTokenEstimate ?? 2;
  if (!input.documentId || input.targetCharacters <= 0 || input.outputTokenBudget < minTokens || charsPerToken <= 0)
    throw new Error('Document part planning requires a positive target and a usable output budget.');
  const partCharacterBudget = Math.max(1, Math.floor(input.outputTokenBudget * charsPerToken * 0.75));
  const partCount = Math.max(1, Math.ceil(input.targetCharacters / partCharacterBudget));
  return Array.from({ length: partCount }, (_, partIndex) => ({
    documentId: input.documentId,
    partIndex,
    partCount,
    outputTokenBudget: input.outputTokenBudget,
    targetCharacterBudget: Math.min(partCharacterBudget, input.targetCharacters - partIndex * partCharacterBudget),
  }));
};

export type PersistedDocumentPart = {
  documentId: string;
  partIndex: number;
  partCount: number;
  text?: string;
  rawOutput?: string;
  status: 'completed' | 'failed' | 'queued' | 'processing';
  sourceRefs?: DocumentSourceRefs;
  groundingMode?: DocumentInfo['groundingMode'];
  includesInventedDetails?: boolean;
  /** Only index zero carries document-wide identity and metadata. */
  metadata?: Omit<
    Pick<
      DocumentInfo,
      | 'userId'
      | 'sessionId'
      | 'characterId'
      | 'title'
      | 'documentKind'
      | 'issuer'
      | 'viewpoint'
      | 'claimMode'
      | 'eventKey'
      | 'timelineOrder'
      | 'inWorldTime'
      | 'requestText'
      | 'modelName'
      | 'promptVersion'
      | 'retrievalEnabled'
    >,
    'retrievalEnabled'
  > & { retrievalEnabled?: boolean };
};

export type AssembledDocumentParts =
  | { complete: true; documentId: string; text: string; partCount: number }
  | { complete: false; documentId: string; missingPartIndexes: number[]; completedPartIndexes: number[] };

/** Assembly requires every numbered part exactly once; partial successes remain available to retry. */
export const assembleDocumentParts = (parts: PersistedDocumentPart[]): AssembledDocumentParts => {
  if (!parts.length) throw new Error('At least one persisted document part is required.');
  const documentId = parts[0].documentId;
  const partCount = parts[0].partCount;
  if (
    !Number.isInteger(partCount) ||
    partCount < 1 ||
    parts.some((part) => part.documentId !== documentId || part.partCount !== partCount)
  )
    throw new Error('Persisted document parts do not share one document identity and plan.');
  const byIndex = new Map<number, PersistedDocumentPart>();
  for (const part of parts) {
    if (
      !Number.isInteger(part.partIndex) ||
      part.partIndex < 0 ||
      part.partIndex >= partCount ||
      byIndex.has(part.partIndex)
    )
      throw new Error('Persisted document part indexes must be unique and within the plan.');
    byIndex.set(part.partIndex, part);
  }
  const completedPartIndexes = [...byIndex.values()]
    .filter((part) => part.status === 'completed' && typeof part.text === 'string')
    .map((part) => part.partIndex)
    .sort((a, b) => a - b);
  const missingPartIndexes = Array.from({ length: partCount }, (_, index) => index).filter(
    (index) =>
      !byIndex.has(index) || byIndex.get(index)?.status !== 'completed' || typeof byIndex.get(index)?.text !== 'string',
  );
  if (missingPartIndexes.length) return { complete: false, documentId, missingPartIndexes, completedPartIndexes };
  return {
    complete: true,
    documentId,
    text: Array.from({ length: partCount }, (_, index) => byIndex.get(index)!.text!).join('\n\n'),
    partCount,
  };
};

export const getDocumentGenerationProgress = (parts: PersistedDocumentPart[]) => {
  const completed = parts.filter((part) => part.status === 'completed' && typeof part.text === 'string').length;
  const expected = parts[0]?.partCount ?? 0;
  return { completed, expected, complete: expected > 0 && completed === expected };
};
export type AssembledDocumentInfo =
  | { complete: true; documentInfo: DocumentInfo; completedPartIndexes: number[] }
  | { complete: false; documentId: string; missingPartIndexes: number[]; completedPartIndexes: number[] };

export const documentIdForPartGroup = (groupId: string): string =>
  `generated_${createHash('sha256').update(groupId).digest('hex').slice(0, 40)}_document`;

/** Build and validate the one public DocumentInfo only after every persisted part succeeds. */
export const assembleDocumentInfoFromParts = (parts: PersistedDocumentPart[], now: string): AssembledDocumentInfo => {
  const assembled = assembleDocumentParts(parts);
  if (!assembled.complete) return assembled;
  const first = parts.find((part) => part.partIndex === 0);
  if (!first?.metadata || !first.sourceRefs || !first.groundingMode)
    throw new Error('The first document part must carry document metadata, source references, and grounding.');
  const referenceFingerprint = JSON.stringify(first.sourceRefs);
  if (parts.some((part) => !part.sourceRefs || JSON.stringify(part.sourceRefs) !== referenceFingerprint))
    throw new Error('Document part source references do not match.');
  if (
    parts.some(
      (part) =>
        part.groundingMode !== first.groundingMode || part.includesInventedDetails !== first.includesInventedDetails,
    )
  )
    throw new Error('Document part grounding or attribution evidence does not match.');
  const documentId = documentIdForPartGroup(assembled.documentId);
  const documentInfo = documentInfoSchema.parse({
    ...first.metadata,
    documentId,
    origin: 'generated',
    status: 'draft',
    title: first.metadata.title,
    body: assembled.text,
    claimMode: first.metadata.claimMode,
    retrievalEnabled: first.metadata.retrievalEnabled ?? false,
    sourceRefs: first.sourceRefs,
    groundingMode: first.groundingMode,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  return {
    complete: true,
    documentInfo,
    completedPartIndexes: parts.map((part) => part.partIndex).sort((a, b) => a - b),
  };
};

export const publishCompletedDocumentParts = async (
  parts: PersistedDocumentPart[],
  now: string,
  saveIdempotently: (documentInfo: DocumentInfo) => Promise<void>,
): Promise<AssembledDocumentInfo> => {
  const assembled = assembleDocumentInfoFromParts(parts, now);
  if (assembled.complete) await saveIdempotently(assembled.documentInfo);
  return assembled;
};
