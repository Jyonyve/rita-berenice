import type { VirtuosoHandle } from 'react-virtuoso';

/** Virtuoso scrollToIndex expects a local index, even when firstItemIndex is nonzero. */
export const jumpToLatest = (list: Pick<VirtuosoHandle, 'scrollToIndex'> | undefined, reducedMotion: boolean) => {
  list?.scrollToIndex({ index: 'LAST', align: 'end', behavior: reducedMotion ? 'auto' : 'smooth' });
};
