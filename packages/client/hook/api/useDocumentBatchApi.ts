import { useQuery } from '@tanstack/react-query';
import type { DocumentBatchResponse } from '@rita-berenice/shared/api';
import { MODULE_NAMES } from '@rita-berenice/shared/config';
import { apiClient, genApiUrl } from '../../util/clientApiHelpers.js';

export const useDocumentBatchApi = (userId: string) =>
  useQuery<DocumentBatchResponse, Error>({
    queryKey: ['document-batches', userId],
    queryFn: async () => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocumentGenerationBatches');
      return (await apiClient.get<DocumentBatchResponse>(url)).data;
    },
    enabled: Boolean(userId),
    refetchInterval: 15_000,
    refetchIntervalInBackground: true,
  });
