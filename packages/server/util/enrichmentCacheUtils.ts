import { createHash } from 'node:crypto';

/** Derive the session scope from a source id ending in a sequence and kind suffix. */
export const deriveSessionId = (sourceId: string): string => {
  const parts = sourceId.split('_');
  return parts.length > 2 ? parts.slice(0, -2).join('_') : '';
};

/** Stable hash of a canonical term map, independent of insertion order. */
export const computeTermMapHash = (termMap: Map<string, string>): string => {
  if (!termMap || termMap.size === 0) return 'empty';
  const sortedEntries = Array.from(termMap.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([korean, english]) => `${korean}:${english}`)
    .join('|');
  return createHash('sha256').update(sortedEntries).digest('hex').slice(0, 16);
};
