import type { RecapInfo } from '@rita-berenice/shared/domain';
import { canonicalHash } from '../util/canonicalHash.js';

export interface ExistingReviewedFactualRecap {
  recapId: string;
  sessionId: string;
  userId: string;
  characterId: string;
  recapType: string;
  turnStart: number;
  turnEnd: number;
  data: RecapInfo;
}

export type ReviewedFactualReplacement = 'replace_invalidated' | 'already_current';

/** Only the exact source-invalidated factual window can be replaced by reviewed versioned pending. */
export const classifyReviewedFactualRecapReplacement = (
  existing: ExistingReviewedFactualRecap,
  replacement: RecapInfo,
  allowInvalidatedReplacement: boolean,
): ReviewedFactualReplacement => {
  if (
    existing.recapId !== replacement.recapId ||
    existing.sessionId !== replacement.sessionId ||
    existing.userId !== replacement.userId ||
    existing.characterId !== replacement.characterId ||
    existing.recapType !== replacement.type ||
    existing.turnStart !== replacement.turnStart ||
    existing.turnEnd !== replacement.turnEnd
  )
    throw new Error('Existing recap conflicts with reviewed factual pending.');
  if (existing.data.flagList.includes('source_turns_invalidated')) {
    if (!allowInvalidatedReplacement) throw new Error('Existing recap conflicts with reviewed factual pending.');
    return 'replace_invalidated';
  }
  if (canonicalHash(existing.data) !== canonicalHash(replacement))
    throw new Error('Existing recap conflicts with reviewed factual pending.');
  return 'already_current';
};
