export const JEV_MODEL_PIN = 'jev-1.13.0';

export const NEAR_EQUAL_EPSILON = 0.05;

export const JEV_RERANK_QUESTIONS = {
  same_specific_event: {
    type: 'noul' as const,
    instructions:
      'Do the English fields in `candidate` describe the same specific past event or scene requested by `query`?',
    criteria: {
      true: 'The candidate describes the requested event itself, including enough distinguishing actions, setting, sequence, cause, or consequence to identify it.',
      false:
        'The candidate is unrelated, or merely shares characters, relationship themes, locations, emotions, or vocabulary, or describes a different occurrence.',
    },
  },
  contains_answer_evidence: {
    type: 'noul' as const,
    instructions:
      'Does `candidate` contain concrete information that would help accurately recall and answer the event requested by `query`?',
    criteria: {
      true: 'The candidate supplies specific actions, dialogue meaning, circumstances, or outcomes needed for an accurate recollection.',
      false: 'The candidate contains only generic background, mood, relationship state, or insufficient detail.',
    },
  },
  misleading_near_match: {
    type: 'noul' as const,
    instructions:
      'Would treating `candidate` as a memory of the event requested by `query` likely mislead the answering model?',
    criteria: {
      true: 'The candidate is a plausible semantic near-match but concerns a different event, stage, participant, cause, or outcome.',
      false: 'The candidate is either the requested event or clearly unrelated and unlikely to be confused with it.',
    },
  },
} as const;

export type JevRerankQuestionId = keyof typeof JEV_RERANK_QUESTIONS;

export interface JevNoulAnswer {
  type: 'noul';
  noul: number;
}

export interface JevAnswerMap {
  same_specific_event: JevNoulAnswer;
  contains_answer_evidence: JevNoulAnswer;
  misleading_near_match: JevNoulAnswer;
}

export interface JevRerankResult {
  sourceId: string;
  same_specific_event: number;
  contains_answer_evidence: number;
  misleading_near_match: number;
}

export const formatCandidateState = (candidate: {
  summary: string;
  memoryChunk: string;
  keywordList: string[];
  topicList: string[];
  entityList: string[];
  actionList: string[];
  relationshipShiftList: string[];
}): string => {
  const parts: string[] = [];
  if (candidate.summary.trim()) parts.push(`Summary: ${candidate.summary}`);
  if (candidate.memoryChunk.trim()) parts.push(`Memory: ${candidate.memoryChunk}`);
  if (candidate.keywordList.length) parts.push(`Keywords: ${candidate.keywordList.join(', ')}`);
  if (candidate.topicList.length) parts.push(`Topics: ${candidate.topicList.join(', ')}`);
  if (candidate.entityList.length) parts.push(`Entities: ${candidate.entityList.join(', ')}`);
  if (candidate.actionList.length) parts.push(`Actions: ${candidate.actionList.join(', ')}`);
  if (candidate.relationshipShiftList.length)
    parts.push(`Relationship shifts: ${candidate.relationshipShiftList.join(', ')}`);
  return parts.join('\n');
};

export interface CandidateEnglishFields {
  summary: string;
  memoryChunk: string;
  keywordList: string[];
  topicList: string[];
  entityList: string[];
  actionList: string[];
  relationshipShiftList: string[];
}

const isPopulatedField = (value: string): boolean => value.trim().length > 0;
const isNonEmptyList = <T>(arr: T[]): boolean => arr.length > 0;

export const hasPopulatedEnglishFields = (candidate: CandidateEnglishFields): boolean =>
  isPopulatedField(candidate.summary) ||
  isPopulatedField(candidate.memoryChunk) ||
  isNonEmptyList(candidate.keywordList) ||
  isNonEmptyList(candidate.topicList) ||
  isNonEmptyList(candidate.entityList) ||
  isNonEmptyList(candidate.actionList) ||
  isNonEmptyList(candidate.relationshipShiftList);

export interface BaselineCandidate {
  sourceId: string;
  sequence?: number;
  distance: number;
  summary: string;
  memoryChunk: string;
  keywordList: string[];
  topicList: string[];
  entityList: string[];
  actionList: string[];
  relationshipShiftList: string[];
  requestEntries?: { type: 'dialogue' | 'action'; prompt: string }[];
  responseEntries?: { type: 'dialogue' | 'action'; prompt: string }[];
}

export interface JevResult {
  sourceId: string;
  same_specific_event: number;
  contains_answer_evidence: number;
  misleading_near_match: number;
}

export const sortByJevResults = (
  baselineOrder: BaselineCandidate[],
  jevResults: Map<string, JevResult>,
  epsilon: number,
): BaselineCandidate[] => {
  const baselineIndex = new Map(baselineOrder.map((c, i) => [c.sourceId, i]));
  return [...baselineOrder].sort((left, right) => {
    const leftJ = jevResults.get(left.sourceId);
    const rightJ = jevResults.get(right.sourceId);

    const leftSame = leftJ?.same_specific_event ?? 0;
    const rightSame = rightJ?.same_specific_event ?? 0;

    if (Math.abs(rightSame - leftSame) > epsilon) {
      return rightSame - leftSame;
    }

    const leftEvidence = leftJ?.contains_answer_evidence ?? 0;
    const rightEvidence = rightJ?.contains_answer_evidence ?? 0;

    if (Math.abs(rightEvidence - leftEvidence) > epsilon) {
      return rightEvidence - leftEvidence;
    }

    return (baselineIndex.get(left.sourceId) ?? 0) - (baselineIndex.get(right.sourceId) ?? 0);
  });
};

export const calculateMetrics = (
  retrieved: BaselineCandidate[],
  expectedSourceIds: string[],
  k: number,
): { hitRateAtK: number; reciprocalRank: number } => {
  if (k <= 0) return { hitRateAtK: 0, reciprocalRank: 0 };
  const expectedSet = new Set(expectedSourceIds);
  const topKIds = retrieved.slice(0, k).map((c) => c.sourceId);
  const uniqueHits = topKIds.filter((id) => expectedSet.has(id)).length;
  const firstIdx = retrieved.findIndex((c) => expectedSet.has(c.sourceId));
  return {
    hitRateAtK: uniqueHits > 0 ? 1 : 0,
    reciprocalRank: firstIdx >= 0 ? 1 / (firstIdx + 1) : 0,
  };
};
