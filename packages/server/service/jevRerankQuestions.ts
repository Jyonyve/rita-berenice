export const JEV_MODEL_PIN = 'jev-1.13.0';

export const NEAR_EQUAL_EPSILON = 0.05;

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

export const compareJevResults = (
  left: BaselineCandidate,
  right: BaselineCandidate,
  jevResults: Map<string, JevResult>,
  baselineIndex: ReadonlyMap<string, number>,
): number => {
  const leftJ = jevResults.get(left.sourceId);
  const rightJ = jevResults.get(right.sourceId);
  const leftSame = leftJ?.same_specific_event ?? 0;
  const rightSame = rightJ?.same_specific_event ?? 0;
  // A total lexicographic order avoids pairwise epsilon equality, which is non-transitive.
  if (leftSame !== rightSame) return rightSame - leftSame;
  const leftEvidence = leftJ?.contains_answer_evidence ?? 0;
  const rightEvidence = rightJ?.contains_answer_evidence ?? 0;
  if (leftEvidence !== rightEvidence) return rightEvidence - leftEvidence;
  return (baselineIndex.get(left.sourceId) ?? 0) - (baselineIndex.get(right.sourceId) ?? 0);
};

export const sortByJevResults = (
  baselineOrder: BaselineCandidate[],
  jevResults: Map<string, JevResult>,
  _legacyEpsilon?: number,
): BaselineCandidate[] => {
  const baselineIndex = new Map(baselineOrder.map((c, i) => [c.sourceId, i]));
  return [...baselineOrder].sort((left, right) => compareJevResults(left, right, jevResults, baselineIndex));
};
