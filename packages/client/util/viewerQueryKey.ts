/** Append the viewer so legacy unscoped and other accounts' entries never satisfy a query. */
export const viewerQueryKey = <T extends readonly unknown[]>(prefix: T, viewerId: string) =>
  [...prefix, viewerId] as const;
