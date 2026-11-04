import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DocumentBatchResponse, DocumentResponse } from '@rita-berenice/shared/api';
import type {
  DocumentDraftRewrite,
  DocumentDraftUpdate,
  GeneratedDocumentDraftCreate,
  ManualDocumentDraftCreate,
} from '@rita-berenice/shared/domain';
import { ApiError } from '@rita-berenice/shared/domain';
import { LANG_KEYS, MODULE_NAMES } from '@rita-berenice/shared/config';
import { apiClient, genApiUrl, type ApiRequestConfig } from '../../util/clientApiHelpers.js';
import { useToast } from '../../provider/ToastProvider.jsx';
import { useLanguage } from '../../provider/LanguageProvider.jsx';
import { getLangText } from '../../util/translateUtils.js';

const documentListKey = (sessionId: string) => ['documents', 'list', sessionId] as const;

export const useDocumentApi = () => {
  const queryClient = useQueryClient();
  const { addToast } = useToast();
  const { lang } = useLanguage();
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
    queryClient.invalidateQueries({ queryKey: documentListKey(sessionId) });

  const getDocumentsBySession = (sessionId: string) =>
    useQuery<DocumentResponse, Error>({
      queryKey: documentListKey(sessionId),
      queryFn: async () => {
        const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'getDocumentsBySession', [sessionId]);
        return (await apiClient.get<DocumentResponse>(url)).data;
      },
      enabled: !!sessionId,
    });

  const createManualDraft = useMutation<DocumentResponse, Error, ManualDocumentDraftCreate>({
    mutationFn: async (input) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'createManualDraft');
      return (await apiClient.post<DocumentResponse>(url, input)).data;
    },
    onSuccess: (_, input) => invalidateSession(input.sessionId),
  });

  const generateDraft = useMutation<DocumentBatchResponse, Error, GeneratedDocumentDraftCreate>({
    mutationFn: async (input) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'generateDraft');
      const config: ApiRequestConfig = { _suppressToast: true };
      return (await apiClient.post<DocumentBatchResponse>(url, input, config)).data;
    },
    onSuccess: (_, input) => invalidateSession(input.sessionId),
    onError: notifyGenerationError,
  });

  const updateDraft = useMutation<
    DocumentResponse,
    Error,
    { documentId: string; sessionId: string; input: DocumentDraftUpdate }
  >({
    mutationFn: async ({ documentId, input }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'updateDraft', [documentId]);
      return (await apiClient.patch<DocumentResponse>(url, input)).data;
    },
    onSuccess: (_, variables) => invalidateSession(variables.sessionId),
  });

  const rewriteDraft = useMutation<
    DocumentBatchResponse,
    Error,
    { documentId: string; sessionId: string; input: DocumentDraftRewrite }
  >({
    mutationFn: async ({ documentId, input }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'rewriteDraft', [documentId]);
      const config: ApiRequestConfig = { _suppressToast: true };
      return (await apiClient.post<DocumentBatchResponse>(url, input, config)).data;
    },
    onSuccess: (_, variables) => invalidateSession(variables.sessionId),
    onError: notifyGenerationError,
  });

  const approve = useMutation<DocumentResponse, Error, { documentId: string; sessionId: string }>({
    mutationFn: async ({ documentId }) => {
      const url = genApiUrl(MODULE_NAMES.DOCUMENT, 'approve', [documentId]);
      return (await apiClient.post<DocumentResponse>(url)).data;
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
      await apiClient.delete(url);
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
  });

  return {
    getDocumentsBySession,
    createManualDraft: createManualDraft.mutateAsync,
    generateDraft: generateDraft.mutateAsync,
    updateDraft: updateDraft.mutateAsync,
    rewriteDraft: rewriteDraft.mutateAsync,
    approve: approve.mutateAsync,
    archive: archive.mutateAsync,
    setRetrievalPreference: setRetrievalPreference.mutateAsync,
    deleteDraft: deleteDraft.mutateAsync,
    retryGenerationBatch: retryGenerationBatch.mutateAsync,
    reconcileGenerationBatch: reconcileGenerationBatch.mutateAsync,
    isGenerating: generateDraft.isPending || rewriteDraft.isPending,
    isMutating:
      createManualDraft.isPending ||
      generateDraft.isPending ||
      updateDraft.isPending ||
      rewriteDraft.isPending ||
      approve.isPending ||
      archive.isPending ||
      setRetrievalPreference.isPending ||
      deleteDraft.isPending ||
      retryGenerationBatch.isPending ||
      reconcileGenerationBatch.isPending,
  };
};
