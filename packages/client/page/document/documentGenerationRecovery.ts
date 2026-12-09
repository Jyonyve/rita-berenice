export type PendingDocumentGeneration = {
  requestText: string;
  modelName: string;
  mode: 'instant' | 'batch';
  clientRequestId: string;
  previousRequestId?: string;
  status: 'pending' | 'outcome_unknown';
};

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);

export const parsePendingDocumentGeneration = (
  raw: string | null,
): PendingDocumentGeneration | 'invalid' | undefined => {
  if (raw == null) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      (value.version !== undefined && value.version !== 1) ||
      typeof value.requestText !== 'string' ||
      !value.requestText.trim() ||
      value.requestText.length > 5000 ||
      typeof value.modelName !== 'string' ||
      !value.modelName.trim() ||
      (value.mode !== 'instant' && value.mode !== 'batch') ||
      !isUuid(value.clientRequestId) ||
      (value.previousRequestId !== undefined && !isUuid(value.previousRequestId))
    )
      return 'invalid';
    return {
      requestText: value.requestText,
      modelName: value.modelName,
      mode: value.mode,
      clientRequestId: value.clientRequestId,
      ...(value.previousRequestId ? { previousRequestId: value.previousRequestId } : {}),
      status: value.status === 'outcome_unknown' ? 'outcome_unknown' : 'pending',
    };
  } catch {
    return 'invalid';
  }
};

export const serializePendingDocumentGeneration = (value: PendingDocumentGeneration): string =>
  JSON.stringify({ version: 1, ...value });

export const canRegenerateDocument = (
  value: PendingDocumentGeneration | 'invalid' | undefined,
): value is PendingDocumentGeneration =>
  !!value && value !== 'invalid' && value.mode === 'instant' && value.status === 'outcome_unknown';

export const blocksNewDocumentSubmission = (
  value: PendingDocumentGeneration | 'invalid' | undefined,
  action: 'generate' | 'rewrite',
): boolean =>
  action === 'rewrite' && !!value && value !== 'invalid' && value.mode === 'instant' && value.status === 'pending';

export const selectGenerationReservation = (
  observed: PendingDocumentGeneration | 'invalid' | undefined,
  stored: PendingDocumentGeneration | 'invalid' | undefined,
  candidate: PendingDocumentGeneration,
  waited: boolean,
  regenerate = false,
): PendingDocumentGeneration | undefined => {
  if (stored === 'invalid') return undefined;
  if (regenerate) {
    return canRegenerateDocument(observed) &&
      canRegenerateDocument(stored) &&
      stored.clientRequestId === observed.clientRequestId
      ? candidate
      : undefined;
  }
  if (!stored) return observed || waited ? undefined : candidate;
  if (observed && (observed === 'invalid' || observed.clientRequestId !== stored.clientRequestId)) return undefined;
  return stored.requestText === candidate.requestText &&
    stored.modelName === candidate.modelName &&
    stored.mode === candidate.mode
    ? stored
    : undefined;
};

export const isCurrentGeneration = (
  stored: PendingDocumentGeneration | 'invalid' | undefined,
  requestId: string,
): stored is PendingDocumentGeneration => !!stored && stored !== 'invalid' && stored.clientRequestId === requestId;
