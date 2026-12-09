import { LANG_KEYS } from '@rita-berenice/shared/config';
import { getLangText } from '../../util/translateUtils.js';
import { useState, useCallback, useEffect, useRef } from 'react';
import {
  saveMessagesToCache,
  deleteCachedTail,
  loadAllCachedMessagesForSession,
  syncRecentCache,
} from '../../util/idbUtils.js';
import { useQueryClient } from '@tanstack/react-query';
import { fetchDisplayTurnsBefore } from '../api/useChatApi.js';
import { useAuth } from '../../provider/AuthProvider.js';
import { useChatApi } from '../api/index.js';
import { DisplayTurn, TempChatTurn } from '@rita-berenice/shared/domain';
import type { ChatResponse } from '@rita-berenice/shared/api';
import { DEFAULT_LOADING_BATCH_TURN_COUNT, RECENT_CHAT_TURN } from '@rita-berenice/shared/config';
import { getClientErrorMessage } from '../../util/clientApiHelpers.js';
import { applyServerConfirmedChange } from './chatCacheBoundary.js';
import { mergeRecentPage } from './chatHistoryMerge.js';
import { retryChatHistory } from './chatHistoryRetry.js';

export const useChatState = (sessionId: string) => {
  const { userId = '' } = useAuth();
  const queryClient = useQueryClient();
  const snapshotVersion = useRef(0);
  const serverSeen = useRef(false);
  const activeOwner = useRef(`${userId}:${sessionId}`);
  activeOwner.current = `${userId}:${sessionId}`;
  const loadingOlder = useRef(false);
  const [hasOlder, setHasOlder] = useState(false);
  const [historySyncFailed, setHistorySyncFailed] = useState(false);
  // --- STATE MANAGEMENT ---
  const [chatTurns, setChatTurns] = useState<DisplayTurn[]>([]);
  const [isCacheLoading, setIsCacheLoading] = useState(true);
  const [clientError, setClientError] = useState<string>();
  const [tempChatTurn, setTempChatTurn] = useState<TempChatTurn>();

  // --- API HOOK ---
  // This hook is called declaratively at the top level.
  // It automatically runs when `sessionId` is valid and fetches the latest data.
  const {
    data: apiResponse,
    isLoading: isApiLoading,
    isFetching: isApiFetching,
    isError: isApiError,
    error: apiError,
  } = useChatApi().getRecentDisplayTurns(sessionId, userId);

  // --- UTILITY FUNCTIONS ---
  // Copies before sorting: the API turns handed in here belong to react-query's cache, and
  // sorting them in place mutates cached data other consumers read.
  const _sortTurns = useCallback((turns: DisplayTurn[]) => [...turns].sort((a, b) => a.sequence - b.sequence), []);

  // Reuses the existing object for every turn that did not actually change. Replacing the whole
  // array wholesale gives each row new props, and new props make Virtuoso re-measure every row -
  // which is what shifts the scroll position when a revalidation lands.
  const _mergeTurns = useCallback((current: DisplayTurn[], incoming: DisplayTurn[]) => {
    const currentBySequence = new Map(current.map((turn) => [turn.sequence, turn]));
    let hasChanged = current.length !== incoming.length;

    const merged = incoming.map((nextTurn, index) => {
      const previousTurn = currentBySequence.get(nextTurn.sequence);
      if (previousTurn && JSON.stringify(previousTurn) === JSON.stringify(nextTurn)) {
        // Order counts as a change even when the turn itself is untouched.
        if (current[index] !== previousTurn) hasChanged = true;
        return previousTurn;
      }
      hasChanged = true;
      return nextTurn;
    });

    return hasChanged ? merged : current;
  }, []);

  const clearChatState = useCallback(() => {
    setChatTurns([]);
    setTempChatTurn(undefined);
    setIsCacheLoading(true);
    setClientError(undefined);
  }, []);

  // --- DATA FLOW & LIFECYCLE ---

  useEffect(() => {
    snapshotVersion.current += 1;
    const version = snapshotVersion.current;
    serverSeen.current = false;
    clearChatState();
    setHasOlder(false);
    setHistorySyncFailed(false);
    if (!sessionId || !userId) {
      setIsCacheLoading(false);
      return;
    }
    void loadAllCachedMessagesForSession(userId, sessionId)
      .then((turns) => {
        if (snapshotVersion.current === version) setChatTurns(_sortTurns(turns));
      })
      .catch(() => {})
      .finally(() => {
        if (snapshotVersion.current === version) setIsCacheLoading(false);
      });
    return () => {
      snapshotVersion.current += 1;
    };
  }, [sessionId, userId, _sortTurns, clearChatState]);

  useEffect(() => {
    if (isApiError) {
      snapshotVersion.current += 1;
      setClientError(getClientErrorMessage(apiError, getLangText(LANG_KEYS.CHAT_SYNC_FAILED)));
      setHistorySyncFailed(true);
      return;
    }
    if (apiResponse?.displayTurns) {
      snapshotVersion.current += 1;
      const sortedApiTurns = _sortTurns(
        apiResponse.displayTurns.filter((turn) => turn.sessionId === sessionId && turn.userId === userId),
      );
      setHasOlder(sortedApiTurns.length === DEFAULT_LOADING_BATCH_TURN_COUNT);
      const preserveOlder = serverSeen.current && sortedApiTurns.length === DEFAULT_LOADING_BATCH_TURN_COUNT;
      serverSeen.current = true;
      setChatTurns((currentTurns) =>
        _mergeTurns(
          currentTurns,
          preserveOlder
            ? mergeRecentPage(currentTurns, sortedApiTurns, DEFAULT_LOADING_BATCH_TURN_COUNT)
            : sortedApiTurns,
        ),
      );
      setClientError(undefined);
      setHistorySyncFailed(false);
      setIsCacheLoading(false);
      void syncRecentCache(userId, sessionId, sortedApiTurns).catch(() => {});
    }
  }, [apiResponse, isApiError, apiError, sessionId, userId, _sortTurns, _mergeTurns]);

  const loadOlder = useCallback(async () => {
    if (!hasOlder || loadingOlder.current || !chatTurns.length) return;
    const version = snapshotVersion.current;
    const owner = `${userId}:${sessionId}`;
    loadingOlder.current = true;
    try {
      const response = await fetchDisplayTurnsBefore(sessionId, chatTurns[0].sequence);
      if (version !== snapshotVersion.current) {
        if (owner === activeOwner.current) setClientError(getLangText(LANG_KEYS.CHAT_HISTORY_LOAD_FAILED));
        return;
      }
      const page = _sortTurns(
        response.displayTurns.filter((turn) => turn.sessionId === sessionId && turn.userId === userId),
      );
      setHasOlder(page.length === DEFAULT_LOADING_BATCH_TURN_COUNT);
      setClientError(undefined);
      setChatTurns((current) =>
        _sortTurns([...page.filter((turn) => !current.some((row) => row.sequence === turn.sequence)), ...current]),
      );
      void saveMessagesToCache(userId, page).catch(() => {});
    } catch (error) {
      setClientError(getClientErrorMessage(error, getLangText(LANG_KEYS.CHAT_HISTORY_LOAD_FAILED)));
    } finally {
      loadingOlder.current = false;
    }
  }, [hasOlder, chatTurns, sessionId, userId, _sortTurns]);

  // --- STATE UPDATERS & GETTERS ---

  const addChatTurn = useCallback(
    (turn: DisplayTurn) => {
      snapshotVersion.current += 1;
      void queryClient.cancelQueries({ queryKey: ['chat', 'list', 'getAllDisplayTurns', sessionId] });
      queryClient.setQueryData<ChatResponse>(['chat', 'list', 'getAllDisplayTurns', sessionId, userId], (previous) =>
        previous
          ? {
              ...previous,
              displayTurns: _sortTurns([
                ...previous.displayTurns.filter((item) => item.sequence !== turn.sequence),
                turn,
              ]).slice(-DEFAULT_LOADING_BATCH_TURN_COUNT),
            }
          : previous,
      );
      return applyServerConfirmedChange(
        () =>
          setChatTurns((previousTurns) =>
            _sortTurns([...previousTurns.filter((existingTurn) => existingTurn.sequence !== turn.sequence), turn]),
          ),
        () => saveMessagesToCache(userId, [turn]),
      );
    },
    [_sortTurns, userId, sessionId, queryClient],
  );

  const addChatTurns = useCallback(
    (newTurns: DisplayTurn[]) => {
      if (newTurns.length === 0) return Promise.resolve();
      return applyServerConfirmedChange(
        () =>
          setChatTurns((prevTurns) => {
            const existingSequences = new Set(prevTurns.map((t) => t.sequence));
            const uniqueNewTurns = newTurns.filter((nt) => !existingSequences.has(nt.sequence));
            return _sortTurns([...prevTurns, ...uniqueNewTurns]);
          }),
        () => saveMessagesToCache(userId, newTurns),
      );
    },
    [_sortTurns, userId],
  );

  const changeTempChatTurn = useCallback((temp?: TempChatTurn) => {
    setTempChatTurn(temp);
  }, []);

  // Refresh the recent page after truncation, including when every loaded row was removed.
  const removeChatTurnsFromSequence = useCallback(
    async (fromSequence: number) => {
      snapshotVersion.current += 1;
      const version = snapshotVersion.current;
      await queryClient.cancelQueries({ queryKey: ['chat', 'list', 'getAllDisplayTurns', sessionId] });
      setIsCacheLoading(true);
      await applyServerConfirmedChange(
        () => setChatTurns((previousTurns) => previousTurns.filter((turn) => turn.sequence < fromSequence)),
        () => deleteCachedTail(userId, sessionId, fromSequence),
      );
      try {
        const response = await fetchDisplayTurnsBefore(sessionId);
        if (version !== snapshotVersion.current) return;
        const page = _sortTurns(
          response.displayTurns.filter((turn) => turn.sessionId === sessionId && turn.userId === userId),
        );
        queryClient.setQueryData<ChatResponse>(['chat', 'list', 'getAllDisplayTurns', sessionId, userId], response);
        setChatTurns((current) =>
          _mergeTurns(current, [
            ...current.filter((turn) => page.length > 0 && turn.sequence < page[0].sequence),
            ...page,
          ]),
        );
        setHasOlder(page.length === DEFAULT_LOADING_BATCH_TURN_COUNT);
        void syncRecentCache(userId, sessionId, page).catch(() => {});
        setClientError(undefined);
        setIsCacheLoading(false);
      } catch (error) {
        if (version === snapshotVersion.current) {
          setClientError(getClientErrorMessage(error, getLangText(LANG_KEYS.CHAT_SYNC_FAILED)));
          setHistorySyncFailed(true);
          setIsCacheLoading(false);
        }
      }
    },
    [sessionId, userId, queryClient, _sortTurns, _mergeTurns],
  );

  const reloadRecent = useCallback(async () => {
    const version = ++snapshotVersion.current;
    setIsCacheLoading(true);
    try {
      const response = await fetchDisplayTurnsBefore(sessionId);
      if (version !== snapshotVersion.current) return;
      const page = _sortTurns(
        response.displayTurns.filter((turn) => turn.sessionId === sessionId && turn.userId === userId),
      );
      queryClient.setQueryData(['chat', 'list', 'getAllDisplayTurns', sessionId, userId], response);
      setChatTurns((current) => _mergeTurns(current, mergeRecentPage(current, page, DEFAULT_LOADING_BATCH_TURN_COUNT)));
      setHasOlder(page.length === DEFAULT_LOADING_BATCH_TURN_COUNT);
      setHistorySyncFailed(false);
      setClientError(undefined);
      void syncRecentCache(userId, sessionId, page).catch(() => {});
    } catch (error) {
      if (version === snapshotVersion.current)
        setClientError(getClientErrorMessage(error, getLangText(LANG_KEYS.CHAT_SYNC_FAILED)));
    } finally {
      if (version === snapshotVersion.current) setIsCacheLoading(false);
    }
  }, [sessionId, userId, _sortTurns, _mergeTurns, queryClient]);

  const retryHistory = useCallback(
    () => retryChatHistory(historySyncFailed, reloadRecent, loadOlder),
    [historySyncFailed, reloadRecent, loadOlder],
  );

  const getCurrentSequence = useCallback((): number => {
    if (chatTurns.length === 0) return -1;
    return chatTurns[chatTurns.length - 1].sequence; // Last item is newest
  }, [chatTurns]);

  const getNextSequence = useCallback((): number => {
    let seq = getCurrentSequence();
    return seq === -1 ? 0 : ++seq;
  }, [getCurrentSequence]);

  const getRecentTurnsForMemory = useCallback((): DisplayTurn[] => {
    return chatTurns.slice(-RECENT_CHAT_TURN);
  }, [chatTurns]);

  // --- RETURNED VALUES ---
  return {
    chatTurns,
    tempChatTurn,
    isLoadingHistory: isCacheLoading || isApiLoading || isApiFetching,
    clientError,
    addChatTurn,
    addChatTurns,
    changeTempChatTurn,
    removeChatTurnsFromSequence,
    clearChatState,
    getCurrentSequence,
    getNextSequence,
    getRecentTurnsForMemory,
    loadOlder,
    retryHistory,
    historySyncFailed,
  };
};
