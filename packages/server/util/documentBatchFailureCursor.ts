export type DocumentBatchFailureCursor = { createdAt: string; batchId: string };

export const parseDocumentBatchFailureCursor = (value: unknown): DocumentBatchFailureCursor | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.indexOf('~') !== value.lastIndexOf('~'))
    throw new Error('Invalid document failure history cursor.');
  const separator = value.indexOf('~');
  const createdAt = value.slice(0, separator);
  const batchId = value.slice(separator + 1);
  const validTimestamp = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/u.test(
    createdAt,
  );
  const validUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(batchId);
  if (separator < 1 || !validTimestamp || !Number.isFinite(Date.parse(createdAt)) || !validUuid)
    throw new Error('Invalid document failure history cursor.');
  return { createdAt, batchId };
};
