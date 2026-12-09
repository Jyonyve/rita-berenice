import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  DocumentOperationInfo,
  DocumentOperationListResponse,
  DocumentOperationStatusResponse,
} from '@rita-berenice/shared/api';
import { MODULE_NAMES } from '@rita-berenice/shared/config';
import { apiClient, genApiUrl, type ApiRequestConfig } from '../../util/clientApiHelpers.js';
import { loadDocumentOperations } from '../../page/document/documentOperationUtils.js';

export const documentOperationKey = (userId: string, sessionId: string) =>
  ['document-operations', userId, sessionId] as const;
export const documentOperationInterval = (operations: DocumentOperationInfo[] | undefined) =>
  operations?.some(({ status, identityConflict }) => status === 'processing' && !identityConflict) ? 3_000 : 60_000;

export const useDocumentOperations = (userId: string, sessionId: string) => {
  const queryClient = useQueryClient();
  const scope = `${userId}:${sessionId}`;
  const [history, setHistory] = useState<{ scope: string; cursors: string[] }>({ scope, cursors: [] });
  const cursors = history.scope === scope ? history.cursors : [];
  const cursor = cursors.at(-1);
  const queryKey = [...documentOperationKey(userId, sessionId), cursor] as const;
  const query = useQuery({
    queryKey,
    enabled: !!userId && !!sessionId,
    queryFn: async ({ signal }): Promise<DocumentOperationListResponse> => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocumentOperations', [sessionId]);
      let data: DocumentOperationListResponse | undefined;
      const operations = await loadDocumentOperations(
        async () => {
          data = (
            await apiClient.get<DocumentOperationListResponse>(
              cursor ? `${url}?cursor=${encodeURIComponent(cursor)}` : url,
              { signal },
            )
          ).data;
          return data.operations;
        },
        async (requestId) => {
          const detail = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocumentOperation', [sessionId, requestId]);
          return (
            await apiClient.get<DocumentOperationStatusResponse>(detail, {
              signal,
              _suppressToast: true,
            } as ApiRequestConfig)
          ).data.operation;
        },
        () => signal.aborted,
      );
      return { operations, ...(data?.nextCursor ? { nextCursor: data.nextCursor } : {}) };
    },
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchInterval: (state) => documentOperationInterval(state.state.data?.operations),
    refetchIntervalInBackground: false,
  });
  const action = useMutation({
    mutationFn: async ({ requestId, regenerate }: { requestId: string; regenerate: boolean }) => {
      const url = genApiUrl(
        MODULE_NAMES.DOCUMENT,
        regenerate ? 'regenerateDocumentOperation' : 'resumeDocumentOperation',
        [sessionId, requestId],
      );
      const config: ApiRequestConfig = { _suppressToast: true };
      return (await apiClient.post<DocumentOperationStatusResponse>(url, {}, config)).data.operation;
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
  return {
    ...query,
    data: query.data?.operations,
    action,
    hasNextPage: !!query.data?.nextCursor,
    hasPreviousPage: cursors.length > 0,
    nextPage: () => {
      if (query.data?.nextCursor) setHistory({ scope, cursors: [...cursors, query.data.nextCursor] });
    },
    previousPage: () => setHistory({ scope, cursors: cursors.slice(0, -1) }),
  };
};
