import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  DocumentBatchResponse,
  DocumentGenerationResponse,
  DocumentRewriteResponse,
  DocumentResponse,
} from '@rita-berenice/shared/api';
import type {
  DocumentDraftRewrite,
  DocumentDraftUpdate,
  GeneratedDocumentDraftCreate,
  ManualDocumentDraftCreate,
} from '@rita-berenice/shared/domain';
import { ApiError } from '@rita-berenice/shared/domain';
import { LANG_KEYS, MODULE_NAMES } from '@rita-berenice/shared/config';
import { apiClient, genApiUrl, getClientErrorMessage, type ApiRequestConfig } from '../../util/clientApiHelpers.js';
import { useToast } from '../../provider/ToastProvider.jsx';
import { useLanguage } from '../../provider/LanguageProvider.jsx';
import { useAuth } from '../../provider/AuthProvider.jsx';
import { getLangText } from '../../util/translateUtils.js';
import type { RewriteReply } from '../../page/document/documentRewriteRecovery.js';

const documentActionConfig: ApiRequestConfig = { _suppressToast: true };

const documentListKey = (sessionId: string, userId?: string) => ['documents', 'list', userId, sessionId] as const;

export const useDocumentApi = () => {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const { lang } = useLanguage();
  const { userId } = useAuth();
  const notifyGenerationError = (error: Error) => {
    if (error instanceof ApiError && error.status === 422) {
      addToast(getLangText(LANG_KEYS.DOCUMENT_BATCH_UNSUPPORTED_PROVIDER, lang), 'warning', 6000);
      return;
    }
    addToast(
      error instanceof ApiError && error.clientMessage
        ? error.clientMessage
        : getLangText(LANG_KEYS.ERROR_OCCURRED, lang),
      'error',
    );
  };
  const invalidateSession = (sessionId: string) =>
    queryClient.invalidateQueries({ queryKey: documentListKey(sessionId, userId) });

  const getDocumentsBySession = (sessionId: string) =>
    useQuery<DocumentResponse, Error>({
      queryKey: documentListKey(sessionId, userId),
      queryFn: async () => {
        const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocumentsBySession', [sessionId]);
        return (await apiClient.get<DocumentResponse>(url)).data;
      },
      enabled: !!sessionId && !!userId,
    });

  const fetchDocument = async (documentId: string) => {
    const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocument', [documentId]);
    return (await apiClient.get<DocumentResponse>(url)).data.documentInfo;
  };

  const createManualDraft = useMutation<DocumentResponse, Error, ManualDocumentDraftCreate>({
    mutationFn: async (input) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'createManualDraft');
      return (await apiClient.post<DocumentResponse>(url, input, documentActionConfig)).data;
    },
    onSuccess: async ({ documentInfo }, { sessionId }) => {
      await invalidateSession(sessionId);
      queryClient.setQueryData<DocumentResponse>(documentListKey(sessionId, userId), (current) => {
        const documents = current?.documentInfos ?? [];
        return documents.some((document) => document.documentId === documentInfo.documentId)
          ? current
          : { ...current, documentInfo, documentInfos: [documentInfo, ...documents] };
      });
    },
  });

  const generateDraft = useMutation<DocumentGenerationResponse, Error, GeneratedDocumentDraftCreate>({
    mutationFn: async (input) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'generateDraft');
      const config: ApiRequestConfig = { _suppressToast: true };
      return (await apiClient.post<DocumentGenerationResponse>(url, input, config)).data;
    },
    onSuccess: (result, input) => {
      void invalidateSession(input.sessionId);
      void queryClient.invalidateQueries({ queryKey: ['document-batches'] });
      if ('documentInfo' in result) {
        queryClient.setQueryData<DocumentResponse>(documentListKey(input.sessionId, userId), (current) => {
          const docs = current?.documentInfos ?? [];
          return {
            ...current,
            documentInfo: result.documentInfo,
            documentInfos: [
              result.documentInfo,
              ...docs.filter((d) => d.documentId !== result.documentInfo.documentId),
            ],
          };
        });
      }
    },
    onError: notifyGenerationError,
    onSettled: (_, __, input) => {
      void queryClient.invalidateQueries({ queryKey: ['document-operations', userId, input.sessionId] });
      void queryClient.invalidateQueries({ queryKey: ['document-batches'] });
    },
  });

  const updateDraft = useMutation<
    DocumentResponse,
    Error,
    { documentId: string; sessionId: string; input: DocumentDraftUpdate; reportErrorInEditor?: boolean }
  >({
    mutationFn: async ({ documentId, input, reportErrorInEditor }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'updateDraft', [documentId]);
      return (
        await apiClient.patch<DocumentResponse>(url, input, reportErrorInEditor ? documentActionConfig : undefined)
      ).data;
    },
    onSuccess: (_, variables) => invalidateSession(variables.sessionId),
  });

  const rewriteDraft = useMutation<
    DocumentRewriteResponse,
    Error,
    { documentId: string; sessionId: string; input: DocumentDraftRewrite }
  >({
    mutationFn: async ({ documentId, input }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'rewriteDraft', [documentId]);
      const config: ApiRequestConfig = { _suppressToast: true };
      return (await apiClient.post<DocumentRewriteResponse>(url, input, config)).data;
    },
    onSuccess: (_, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['document-batches'] });
      return invalidateSession(variables.sessionId);
    },
    onError: notifyGenerationError,
    onSettled: (_, __, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['document-operations', userId, variables.sessionId] });
      void queryClient.invalidateQueries({ queryKey: ['document-batches'] });
    },
  });

  const fetchRewriteProposal = async (documentId: string, clientRequestId: string): Promise<RewriteReply> => {
    const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocumentRewriteProposal', [documentId, clientRequestId]);
    return (await apiClient.get<RewriteReply>(url, documentActionConfig)).data;
  };

  const approve = useMutation<
    DocumentResponse,
    Error,
    { documentId: string; sessionId: string; expectedRevision: number }
  >({
    mutationFn: async ({ documentId, expectedRevision }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'approve', [documentId]);
      return (await apiClient.post<DocumentResponse>(url, { expectedRevision })).data;
    },
    onSuccess: (_, variables) => invalidateSession(variables.sessionId),
  });

  const archive = useMutation<DocumentResponse, Error, { documentId: string; sessionId: string }>({
    mutationFn: async ({ documentId }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'archive', [documentId]);
      return (await apiClient.post<DocumentResponse>(url)).data;
    },
    onSuccess: (_, variables) => invalidateSession(variables.sessionId),
  });

  const setRetrievalPreference = useMutation<
    DocumentResponse,
    Error,
    { documentId: string; sessionId: string; enabled: boolean }
  >({
    mutationFn: async ({ documentId, enabled }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'setRetrievalPreference', [documentId]);
      return (await apiClient.put<DocumentResponse>(url, { enabled })).data;
    },
    onSuccess: (_, variables) => invalidateSession(variables.sessionId),
  });

  const deleteDraft = useMutation<void, Error, { documentId: string; sessionId: string }>({
    mutationFn: async ({ documentId }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'deleteDraft', [documentId]);
      await apiClient.delete(url, documentActionConfig);
    },
    onSuccess: (_, variables) => invalidateSession(variables.sessionId),
  });

  const retryGenerationBatch = useMutation<DocumentBatchResponse, Error, { batchId: string; sessionId: string }>({
    mutationFn: async ({ batchId }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'retryDocumentGenerationBatch', [batchId]);
      const config: ApiRequestConfig = { _suppressToast: true };
      return (await apiClient.post<DocumentBatchResponse>(url, {}, config)).data;
    },
    onSuccess: (_, variables) => {
      invalidateSession(variables.sessionId);
      void queryClient.invalidateQueries({ queryKey: ['document-batches'] });
      addToast(getLangText(LANG_KEYS.DOCUMENT_BATCH_ACCEPTED, lang), 'info', 5000);
    },
    onError: notifyGenerationError,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['document-batches'] });
    },
  });

  const reconcileGenerationBatch = useMutation<DocumentBatchResponse, Error, { batchId: string; sessionId: string }>({
    mutationFn: async ({ batchId }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'reconcileDocumentGenerationBatch', [batchId]);
      const config: ApiRequestConfig = { _suppressToast: true };
      return (await apiClient.post<DocumentBatchResponse>(url, {}, config)).data;
    },
    onSuccess: (_, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['document-batches'] });
      addToast(getLangText(LANG_KEYS.DOCUMENT_BATCH_SUBMISSION_UNKNOWN, lang), 'warning', 6000);
      invalidateSession(variables.sessionId);
    },
    onError: notifyGenerationError,
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['document-batches'] });
    },
  });

  return {
    getDocumentsBySession,
    fetchDocument,
    createManualDraft: createManualDraft.mutateAsync,
    generateDraft: generateDraft.mutateAsync,
    updateDraft: updateDraft.mutateAsync,
    rewriteDraft: rewriteDraft.mutateAsync,
    fetchRewriteProposal,
    approve: approve.mutateAsync,
    archive: archive.mutateAsync,
    setRetrievalPreference: setRetrievalPreference.mutateAsync,
    deleteDraft: deleteDraft.mutateAsync,
    retryGenerationBatch: retryGenerationBatch.mutateAsync,
    reconcileGenerationBatch: reconcileGenerationBatch.mutateAsync,
  };
};
