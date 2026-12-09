import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { DocumentBatchFailureHistoryResponse, DocumentBatchRecoveryResponse } from '@rita-berenice/shared/domain';
import { MODULE_NAMES } from '@rita-berenice/shared/config';
import { apiClient, genApiUrl, type ApiRequestConfig } from '../../util/clientApiHelpers.js';

export const useDocumentFailureHistory = (userId: string, sessionId: string, isOpen: boolean) => {
  const queryClient = useQueryClient();
  const history = useInfiniteQuery({
    queryKey: ['document-batch-failures', userId, sessionId],
    queryFn: async ({ pageParam }): Promise<DocumentBatchFailureHistoryResponse> => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocumentGenerationFailures');
      return (
        await apiClient.get<DocumentBatchFailureHistoryResponse>(url, {
          params: { sessionId, ...(pageParam ? { cursor: pageParam } : {}) },
        })
      ).data;
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: Boolean(userId && sessionId && isOpen),
    refetchInterval: 15_000,
  });
  const acknowledge = useMutation({
    mutationFn: async (batchId: string) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'acknowledgeDocumentGenerationFailures');
      await apiClient.post(url, { sessionId, batchIds: [batchId] });
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['document-batches', userId] }),
        queryClient.invalidateQueries({ queryKey: ['document-batch-failures', userId, sessionId] }),
      ]);
    },
  });
  const recover = useMutation({
    mutationFn: async ({
      batchId,
      itemId,
      signal,
    }: {
      batchId: string;
      itemId: string;
      signal: AbortSignal;
    }): Promise<DocumentBatchRecoveryResponse> => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getRecoverableDocumentGenerationResult', [batchId, itemId]);
      const config: ApiRequestConfig = { params: { sessionId }, signal, _suppressToast: true };
      return (await apiClient.get<DocumentBatchRecoveryResponse>(url, config)).data;
    },
  });
  return {
    ...history,
    failures: history.data?.pages.flatMap((page) => page.failures) ?? [],
    acknowledge,
    recover,
  };
};
