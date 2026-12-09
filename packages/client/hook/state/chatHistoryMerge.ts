/** A complete short page or a disjoint refresh cannot safely retain an older loaded prefix. */
export const mergeRecentPage = <T extends { sequence: number }>(current: T[], recent: T[], pageSize: number): T[] => {
  const overlaps = recent.some((turn) => current.some((row) => row.sequence === turn.sequence));
  const older =
    recent.length === pageSize && overlaps ? current.filter((turn) => turn.sequence < recent[0].sequence) : [];
  return [...older, ...recent];
};
