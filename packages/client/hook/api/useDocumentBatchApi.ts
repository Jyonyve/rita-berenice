import { useQuery } from '@tanstack/react-query';
import type { DocumentBatchResponse, DocumentRewriteProposalInfo } from '@rita-berenice/shared/api';
import { MODULE_NAMES } from '@rita-berenice/shared/config';
import { apiClient, genApiUrl } from '../../util/clientApiHelpers.js';

export const documentBatchPollInterval = (batches: DocumentBatchResponse['documentBatchInfos'] | undefined) =>
  batches?.some(({ status }) => ['queued', 'submitting', 'submitted', 'processing', 'applying'].includes(status))
    ? 3_000
    : 60_000;

export const useDocumentBatchApi = (userId: string, freshOnMount = false, sessionId?: string) =>
  useQuery<DocumentBatchResponse, Error>({
    queryKey: sessionId ? ['document-batches', userId, sessionId] : ['document-batches', userId],
    queryFn: async () => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocumentGenerationBatches');
      return (await apiClient.get<DocumentBatchResponse>(url, { params: sessionId ? { sessionId } : {} })).data;
    },
    enabled: Boolean(userId),
    refetchOnMount: freshOnMount ? 'always' : undefined,
    refetchInterval: (query) =>
      freshOnMount || sessionId ? documentBatchPollInterval(query.state.data?.documentBatchInfos) : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: freshOnMount || sessionId ? 'always' : false,
  });

export const fetchDocumentProposal = async (batchId: string, sessionId: string) => {
  const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocumentGenerationProposal', [batchId]);
  return (
    await apiClient.get<{
      proposal: Pick<DocumentRewriteProposalInfo['proposal'], 'title' | 'body'> &
        Partial<DocumentRewriteProposalInfo['proposal']>;
      batchId?: string;
      proposalItemId?: string;
      targetDocumentId?: string;
      selection?: string;
      passages?: DocumentRewriteProposalInfo['passages'];
      applyAllowed: boolean;
      originalBody?: string;
      expectedRevision?: number;
      currentRevision?: number;
    }>(url, { params: { sessionId } })
  ).data;
};
