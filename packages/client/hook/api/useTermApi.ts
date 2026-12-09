// src/client/hook/api/useTermApi.ts

import { useQueryClient, useMutation, useQuery } from '@tanstack/react-query';
import { apiClient, genApiUrl } from '../../util/clientApiHelpers.js';
import { LANG_KEYS, MODULE_NAMES } from '@rita-berenice/shared/config';
import { TermResponse } from '@rita-berenice/shared/api';
import {
  SessionTermCdo,
  SessionTermInfo,
  CharacterTermCdo,
  CharacterTermInfo,
  TermType,
  type ApplyTermChangeRequest,
  type CharacterTermAudit,
  type TermChangeApplyResult,
  type TermChangePreview,
  type TermChangeRequest,
} from '@rita-berenice/shared/domain';
import { useToast } from '../../provider/ToastProvider.tsx';
import { getLangText } from '../../util/translateUtils.js';

/**
 * A client-side hook for interacting with the canonical term API endpoints.
 */
export const useTermApi = () => {
  const MODULE_NAME = MODULE_NAMES.TERM;
  const queryClient = useQueryClient();
  const { addToast } = useToast();

  // --- SESSION TERM MUTATIONS ---

  const storeSessionTerm = useMutation<{ termId: string }, Error, SessionTermCdo | SessionTermInfo>({
    mutationFn: async (termInfo) => {
      const url = genApiUrl(MODULE_NAME, 'storeSessionTerm');
      const response = await apiClient.post<{ termId: string }>(url, termInfo);
      return response.data;
    },
    onSuccess: (data, variables) => {
      addToast(`${variables.koreanTerm} · ${getLangText(LANG_KEYS.SAVE_SUCCESS)}`, 'success');
      // Invalidate the specific term lookup
      queryClient.invalidateQueries({
        queryKey: ['sessionTerms', 'detail', 'getTermByKorean', variables.sessionId, variables.koreanTerm],
      });

      // Invalidate all session terms for this session
      queryClient.invalidateQueries({
        queryKey: ['sessionTerms', 'list', 'getTermsBySessionId', variables.sessionId],
      });
    },
  });

  const storeSessionTerms = useMutation<{ termIds: string[] }, Error, { terms: (SessionTermCdo | SessionTermInfo)[] }>({
    mutationFn: async (variables) => {
      const url = genApiUrl(MODULE_NAME, 'storeSessionTerms');
      const response = await apiClient.post(url, variables);
      return response.data;
    },
    onSuccess: (_, variables) => {
      const sessionIds = [...new Set(variables.terms.map((t) => t.sessionId))];

      // Invalidate all affected session term lists
      sessionIds.forEach((sessionId) => {
        queryClient.invalidateQueries({
          queryKey: ['sessionTerms', 'list', 'getTermsBySessionId', sessionId],
        });
      });
    },
  });

  // --- CHARACTER TERM MUTATIONS ---

  const storeCharacterTerm = useMutation<{ termId: string }, Error, CharacterTermCdo | CharacterTermInfo>({
    mutationFn: async (termInfo) => {
      const url = genApiUrl(MODULE_NAME, 'storeCharacterTerm');
      const response = await apiClient.post<{ termId: string }>(url, termInfo);
      return response.data;
    },
    onSuccess: (data, variables) => {
      addToast(`${variables.koreanTerm} · ${getLangText(LANG_KEYS.SAVE_SUCCESS)}`, 'success');
      // Invalidate the specific character term lookup
      queryClient.invalidateQueries({
        queryKey: ['characterTerms', 'detail', 'getTermByKorean', variables.characterId, variables.koreanTerm],
      });

      // Invalidate all character terms for this character
      queryClient.invalidateQueries({
        queryKey: ['characterTerms', 'list', 'getTermsByCharacterId', variables.characterId],
      });
    },
  });

  const storeCharacterTerms = useMutation<
    { termIds: string[] },
    Error,
    { terms: (CharacterTermCdo | CharacterTermInfo)[] }
  >({
    mutationFn: async (variables) => {
      const url = genApiUrl(MODULE_NAME, 'storeCharacterTerms');
      const response = await apiClient.post(url, variables);
      return response.data;
    },
    onSuccess: (_, variables) => {
      const characterIds = [...new Set(variables.terms.map((t) => t.characterId))];

      // Invalidate all affected character term lists
      characterIds.forEach((characterId) => {
        queryClient.invalidateQueries({
          queryKey: ['characterTerms', 'list', 'getTermsByCharacterId', characterId],
        });
      });
    },
  });

  // --- UTILITY MUTATIONS ---

  const ensureAndGetTermsForPrompt = useMutation<
    Record<string, string>,
    Error,
    { sessionId: string; userId: string; koreanTermsToEnsure: string[] }
  >({
    mutationFn: async (variables) => {
      const url = genApiUrl(MODULE_NAME, 'ensureAndGetTermsForPrompt');
      const response = await apiClient.post<Record<string, string>>(url, variables);
      return response.data;
    },
    onSuccess: (_, variables) => {
      // This might create new session terms, so invalidate session term lists
      queryClient.invalidateQueries({
        queryKey: ['sessionTerms', 'list', 'getTermsBySessionId', variables.sessionId],
      });
    },
  });

  const clearSessionCache = useMutation<void, Error, string>({
    mutationFn: async (sessionId) => {
      const url = genApiUrl(MODULE_NAME, 'clearSessionCache', [sessionId]);
      await apiClient.delete(url);
    },
    onSuccess: (_, sessionId) => {
      // Clear all session term queries for this session
      queryClient.invalidateQueries({
        queryKey: ['sessionTerms', 'list', 'getTermsBySessionId', sessionId],
      });
    },
  });

  const clearCharacterCache = useMutation<void, Error, string>({
    mutationFn: async (characterId) => {
      const url = genApiUrl(MODULE_NAME, 'clearCharacterCache', [characterId]);
      await apiClient.delete(url);
    },
    onSuccess: (_, characterId) => {
      // Clear all character term queries for this character
      queryClient.invalidateQueries({
        queryKey: ['characterTerms', 'list', 'getTermsByCharacterId', characterId],
      });
    },
  });

  // --- QUERIES ---

  const getTermByKorean = (id: string, koreanTerm: string, type: TermType) =>
    useQuery<TermResponse, Error>({
      queryKey:
        type === 'session'
          ? ['sessionTerms', 'detail', 'getTermByKorean', id, koreanTerm]
          : ['characterTerms', 'detail', 'getTermByKorean', id, koreanTerm], // Separate hierarchies
      queryFn: async () => {
        const url = genApiUrl(MODULE_NAME, 'getTermByKorean', [id, koreanTerm, type]);
        const response = await apiClient.get<TermResponse>(url);
        return response.data;
      },
      enabled: !!id && !!koreanTerm && !!type,
      retry: (failureCount, error: any) => (error.response?.status === 404 ? false : failureCount < 3),
    });

  const getTermsBySessionId = (sessionId: string) =>
    useQuery<TermResponse, Error>({
      queryKey: ['sessionTerms', 'list', 'getTermsBySessionId', sessionId], // Session terms hierarchy
      queryFn: async () => {
        const url = genApiUrl(MODULE_NAME, 'getTermsBySessionId', [sessionId]);
        const response = await apiClient.get<TermResponse>(url);
        return response.data;
      },
      enabled: !!sessionId,
    });

  const getTermsByCharacterId = (characterId: string) =>
    useQuery<TermResponse, Error>({
      queryKey: ['characterTerms', 'list', 'getTermsByCharacterId', characterId], // Character terms hierarchy
      queryFn: async () => {
        const url = genApiUrl(MODULE_NAME, 'getTermsByCharacterId', [characterId]);
        const response = await apiClient.get<TermResponse>(url);
        return response.data;
      },
      enabled: !!characterId,
    });

  // --- CANONICAL TERM MANAGEMENT ---

  /**
   * The read-only inventory the term manager screen lists: the canonical spellings a character
   * stores per Korean term, plus any noncanonical spelling its generated data still contains.
   */
  const getTermInventory = (characterId: string) =>
    useQuery<CharacterTermAudit, Error>({
      queryKey: ['terms', 'inventory', characterId],
      queryFn: async () => {
        const url = genApiUrl(MODULE_NAME, 'getTermInventory', [characterId]);
        const response = await apiClient.get<CharacterTermAudit>(url);
        return response.data;
      },
      enabled: !!characterId,
    });

  /**
   * Plans a term change and returns the grouped preview. The server never writes here, so the screen
   * can show a plan, let it go stale, and re-plan as often as the reviewer likes.
   */
  const previewTermChange = useMutation<TermChangePreview, Error, TermChangeRequest>({
    mutationFn: async (request) => {
      const url = genApiUrl(MODULE_NAME, 'previewTermChange');
      const response = await apiClient.post<TermChangePreview>(url, request);
      return response.data;
    },
  });

  /**
   * Applies a reviewed plan. The request echoes the plan digest the reviewer saw, so a plan that
   * went stale in between is rejected by the server instead of being applied blindly.
   */
  const applyTermChange = useMutation<TermChangeApplyResult, Error, ApplyTermChangeRequest>({
    mutationFn: async (request) => {
      const url = genApiUrl(MODULE_NAME, 'applyTermChange');
      const response = await apiClient.post<TermChangeApplyResult>(url, request);
      return response.data;
    },
    onSuccess: async (_result, request) => {
      if (request.operation === 'delete') {
        addToast(getLangText(LANG_KEYS.TERM_DELETE_APPLIED), 'success');
      }
      // The canonical term changed, so every cached term read for this character is now stale.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['terms', 'inventory', request.characterId] }),
        queryClient.invalidateQueries({ queryKey: ['characterTerms'] }),
        queryClient.invalidateQueries({ queryKey: ['sessionTerms'] }),
      ]);
    },
  });

  return {
    storeSessionTerm: storeSessionTerm.mutateAsync,
    storeCharacterTerm: storeCharacterTerm.mutateAsync,
    storeSessionTerms: storeSessionTerms.mutateAsync,
    storeCharacterTerms: storeCharacterTerms.mutateAsync,
    getTermByKorean,
    getTermsBySessionId,
    getTermsByCharacterId,
    ensureAndGetTermsForPrompt: ensureAndGetTermsForPrompt.mutateAsync,
    clearSessionCache: clearSessionCache.mutateAsync,
    clearCharacterCache: clearCharacterCache.mutateAsync,
    getTermInventory,
    previewTermChange: previewTermChange.mutateAsync,
    isPreviewingTermChange: previewTermChange.isPending,
    applyTermChange: applyTermChange.mutateAsync,
    isApplyingTermChange: applyTermChange.isPending,
  };
};
