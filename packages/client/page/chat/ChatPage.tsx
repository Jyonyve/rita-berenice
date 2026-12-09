import { ChangeEvent, FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';

// Import the new components
import { ChatLog } from './ChatLog.jsx';
import { UserInput } from './UserInput.jsx';

import {
  Box,
  Grid,
  useTheme,
  Dialog,
  DialogTitle,
  DialogContent,
  TextField,
  DialogActions,
  Typography,
} from '@mui/material';
import { useChatApi, useLlmApi, useOrchestrationApi, useTempChatApi, useSessionApi } from '../../hook/api/index.js';
import { useChatState } from '../../hook/state/useChatState.js';
import { isOwnedTempTurn } from './chatViewerBoundary.js';
import { GlassButton, GlassPaper, GlassPortrait } from '../../layout/component/glass/index.js';
import { containerSpacing, getLandscapeColumnSx, landscapeLayout } from '../../style/index.js';
import { chatSurfaceStyles } from '../../style/chatStyles.js';
import { mobileVisualViewportDialogSx } from '../../style/mobileDialogStyles.js';
import { useEmotionContext } from './ChatPageLoader.jsx';
import { useChatTurnEditorViewport } from './useChatTurnEditorViewport.js';
import { applyConfirmedTurnEdit } from './confirmedTurnEdit.js';
import { getLangAlertText, getLangText, parseEntriesToText, parseTextToEntries } from '../../util/index.js';
import { getCharacterImageArray } from '../../util/portraitUtils.js';
import { getClientErrorMessage } from '../../util/clientApiHelpers.js';
import { createClientStreamTiming } from '../../util/streamTimingUtils.js';
import { canDispatchReroll, type RerollDisplayPhase, type TempTurnEditState } from './rerollDisplay.js';
import { useResponsive } from '../../hook/useResponsive.js';
import { useToast } from '../../provider/ToastProvider.js';
import { useLanguage } from '../../provider/LanguageProvider.js';
import { preloadImage, usePreloadImages } from '../../hook/useImagePreload.js';
import { DEFAULT_CHAT_MODEL, DEFAULT_EMOTION, LANG_KEYS } from '@rita-berenice/shared/config';
import {
  CharacterInfo,
  ProfileInfo,
  SessionInfo,
  ChatTurnCdo,
  TempChatTurn,
  ChatMessage,
  SessionContentPolicy,
  API_KEY_ERROR_CODES,
  API_KEY_TYPE_LABELS,
  isApiKeyErrorCode,
  type ApiKeyType,
} from '@rita-berenice/shared/domain';
import type { PortraitUrlMap } from '@rita-berenice/shared/config';
import {
  createBasicChatTurn,
  StreamingChatEntryParser,
  type StreamingChatEntrySegment,
} from '@rita-berenice/shared/util';
import { ChatGenerationStage } from '@rita-berenice/shared/api';
import {
  buildCandidateFinalizationCdo,
  buildEditRerollInput,
  getGeneratedCandidateIndex,
  getRefreshedCandidateIndex,
  getRerollRequestContext,
  getSavedCandidateRequest,
} from './actionTurnDisplay.js';
import {
  DEFAULT_CHAT_DISPLAY_MODE,
  getChatDisplayModeStorageKey,
  readChatDisplayMode,
  type ChatDisplayMode,
  writeChatDisplayMode,
} from './chatDisplayMode.js';
import {
  DEFAULT_CHAT_FONT_SIZE,
  DEFAULT_CHAT_FONT_WEIGHT,
  getChatFontSizeStorageKey,
  getChatFontWeightStorageKey,
  readChatFontSize,
  readChatFontWeight,
  type ChatFontSize,
  type ChatFontWeight,
  writeChatFontSize,
  writeChatFontWeight,
} from './chatFontSize.js';

const tabletLandscapeChatColumnsMediaQuery =
  '@media (orientation: landscape) and (pointer: coarse) and (min-width: 900px) and (max-width: 1440px) and (min-height: 600px)';

/**
 * Recognises the actionable API key failures the server marks, and renders them in the
 * viewer's language. Anything else stays on the generic error path.
 */
const readApiKeyFailure = (error: unknown): { message: string; keyType?: ApiKeyType } | undefined => {
  const details = (error as { details?: { code?: unknown; keyType?: unknown } } | undefined)?.details;
  if (!isApiKeyErrorCode(details?.code)) return undefined;

  const keyType = details?.keyType as ApiKeyType | undefined;
  const providerLabel = keyType ? API_KEY_TYPE_LABELS[keyType] : '';
  const text = getLangAlertText(
    details.code === API_KEY_ERROR_CODES.missing ? LANG_KEYS.API_KEY_MISSING : LANG_KEYS.API_KEY_REJECTED,
  );

  return { message: providerLabel ? `${providerLabel} ${text}` : text, keyType };
};

export const ChatPage: FC<{
  characterInfo: CharacterInfo;
  profileInfo: ProfileInfo;
  sessionInfo: SessionInfo;
  userId: string;
  characterPortraitUrls?: PortraitUrlMap;
  characterAvatarUrls?: PortraitUrlMap;
  profileAvatarUrl?: string;
  onMobileInputFocusChange: (focused: boolean) => void;
}> = ({
  characterInfo,
  profileInfo,
  sessionInfo,
  userId,
  characterPortraitUrls,
  characterAvatarUrls,
  profileAvatarUrl,
  onMobileInputFocusChange,
}) => {
  useChatTurnEditorViewport();
  const { addToast } = useToast();
  const { lang } = useLanguage();
  const { receiveBotResponse, continueTempResponse, enqueueFinalization, waitForFinalizationJob } =
    useOrchestrationApi();
  const { saveTempChatTurn, getTempChatTurn, deleteTempChatTurn } = useTempChatApi();
  const { updateChatTurn, deleteChatTurnsFromSequence } = useChatApi();
  const { updateSessionUserNote, updateSessionContentPolicy, updateSessionTrackerPreset } = useSessionApi();
  const { getModelCatalog } = useLlmApi();
  const { data: modelCatalog } = getModelCatalog();
  const sessionId = sessionInfo.sessionId;
  const displayModeStorageKey = useMemo(() => getChatDisplayModeStorageKey(userId), [userId]);
  const chatFontSizeStorageKey = useMemo(() => getChatFontSizeStorageKey(userId), [userId]);
  const chatFontWeightStorageKey = useMemo(() => getChatFontWeightStorageKey(userId), [userId]);

  // Get emotion context from Loader
  const { setCurrentEmotion, imageUrl } = useEmotionContext();
  const { shouldUseMobileLayout } = useResponsive();

  // A character caps out at 15 portraits, so warming the whole set up front is cheap and
  // means an emotion swap never waits on the network.
  const portraitUrls = useMemo(() => getCharacterImageArray(characterPortraitUrls), [characterPortraitUrls]);
  usePreloadImages(portraitUrls);

  // --- MOBILE BACKGROUND CROSSFADE ---
  // backgroundImage swaps are not animatable in CSS - they snap instantly, which reads as
  // choppy on mobile. Two alternating layers crossfade via opacity instead.
  const [bgSlots, setBgSlots] = useState<[string, string]>([imageUrl, '']);
  const [activeBgSlot, setActiveBgSlot] = useState<0 | 1>(0);

  useEffect(() => {
    if (!imageUrl || imageUrl === bgSlots[activeBgSlot]) return;
    let cancelled = false;
    let frame = 0;
    const nextSlot = activeBgSlot === 0 ? 1 : 0;

    // Wait for the image to be paintable before starting the fade. Without this the
    // crossfade can run against an undecoded layer and land on a blank frame, which
    // looks worse than the instant swap it replaced.
    void preloadImage(imageUrl).then(() => {
      if (cancelled) return;
      setBgSlots((prev) => {
        const next: [string, string] = [...prev];
        next[nextSlot] = imageUrl;
        return next;
      });
      // Let the new layer paint at opacity 0 first, otherwise there is no start value
      // for the transition to run from.
      frame = requestAnimationFrame(() => {
        if (!cancelled) setActiveBgSlot(nextSlot);
      });
    });

    return () => {
      cancelled = true;
      if (frame) cancelAnimationFrame(frame);
    };
  }, [imageUrl]);

  // --- HOOKS ---
  const {
    chatTurns,
    tempChatTurn,
    isLoadingHistory,
    clientError,
    addChatTurn,
    changeTempChatTurn,
    removeChatTurnsFromSequence,
    loadOlder,
    retryHistory,
    historySyncFailed,
    getNextSequence,
  } = useChatState(sessionId);
  const [currentTempSetNo, setCurrentTempSetNo] = useState(0);
  const selectedTempCandidateSnapshot = useRef({ turn: tempChatTurn, index: currentTempSetNo });
  selectedTempCandidateSnapshot.current = { turn: tempChatTurn, index: currentTempSetNo };

  const tempSequence = useMemo(() => {
    if (isLoadingHistory) {
      return -1; // Return an invalid sequence while loading to prevent firing
    }
    return chatTurns.length > 0 ? getNextSequence() : 0;
  }, [isLoadingHistory, chatTurns, getNextSequence]);

  const { data: tempTurnRes } = getTempChatTurn(sessionId, tempSequence, userId);

  useEffect(() => {
    const incomingTurn = tempTurnRes?.tempChatTurn;
    if (isOwnedTempTurn(incomingTurn, userId, sessionId, tempSequence) && incomingTurn) {
      changeTempChatTurn(incomingTurn);
      const previousSelection = selectedTempCandidateSnapshot.current;
      setCurrentTempSetNo(getRefreshedCandidateIndex(previousSelection.turn, previousSelection.index, incomingTurn));
    }
  }, [tempTurnRes, sessionId, userId, tempSequence, changeTempChatTurn]);

  // --- STATE (simplified - no image state) ---
  const [userInput, setUserInput] = useState('');
  const [userNote, setUserNote] = useState(sessionInfo.userNote);
  const [isProcessing, setIsProcessing] = useState(false);
  const [streamingEntries, setStreamingEntries] = useState<StreamingChatEntrySegment[]>([]);
  const [streamingStage, setStreamingStage] = useState<ChatGenerationStage>();
  const [rerollPhase, setRerollPhase] = useState<RerollDisplayPhase>('idle');
  const streamEntryParserRef = useRef(new StreamingChatEntryParser());
  const pendingContinuationRef = useRef<{ scope: string; continuationId: string } | undefined>(undefined);
  const continuationInFlightRef = useRef(false);
  const tempTurnEditStateRef = useRef<TempTurnEditState>({ isEditing: false, isSaving: false });
  const streamAbortControllerRef = useRef<AbortController>(undefined);
  const finalizationControllersRef = useRef(new Set<AbortController>());
  const [pageError, setPageError] = useState<string>();
  // Set when a send fails because the user's API key is missing or was refused, so the
  // input area can open the key dialog on the right provider instead of just showing text.
  const [apiKeyPrompt, setApiKeyPrompt] = useState<ApiKeyType>();
  const modelStorageKey = `rita:chat-model:${userId}:${sessionId}`;
  const [modelSelection, setModelSelection] = useState<{ key: string; id?: string }>();
  const explicitModel = modelSelection?.key === modelStorageKey ? modelSelection.id : undefined;
  const catalogModels = modelCatalog?.models;
  const validExplicitModel =
    explicitModel && (!catalogModels?.length || catalogModels.some(({ id }) => id === explicitModel));
  const modelName =
    (validExplicitModel ? explicitModel : undefined) ??
    catalogModels?.find(({ platform, provider }) => platform === 'openrouter' && provider === 'google')?.id ??
    DEFAULT_CHAT_MODEL;

  useEffect(() => {
    try {
      setModelSelection({ key: modelStorageKey, id: window.localStorage.getItem(modelStorageKey) || undefined });
    } catch {
      setModelSelection({ key: modelStorageKey });
    }
  }, [modelStorageKey]);
  const [displayMode, setDisplayMode] = useState<ChatDisplayMode>(DEFAULT_CHAT_DISPLAY_MODE);
  const [chatFontSize, setChatFontSize] = useState<ChatFontSize>(DEFAULT_CHAT_FONT_SIZE);
  const [chatFontWeight, setChatFontWeight] = useState<ChatFontWeight>(DEFAULT_CHAT_FONT_WEIGHT);
  // Preserve choices stored when the control was labeled text glow.
  const glowStorageKey = `rita:chat-text-glow:${userId}`;
  const [scrollGlowPreference, setScrollGlowPreference] = useState<{ key: string; enabled: boolean }>();
  const scrollGlowEnabled = scrollGlowPreference?.key === glowStorageKey ? scrollGlowPreference.enabled : true;

  useEffect(() => {
    try {
      setScrollGlowPreference({ key: glowStorageKey, enabled: window.localStorage.getItem(glowStorageKey) !== 'off' });
    } catch {
      setScrollGlowPreference({ key: glowStorageKey, enabled: true });
    }
  }, [glowStorageKey]);

  const handleScrollGlowEnabled = (enabled: boolean) => {
    setScrollGlowPreference({ key: glowStorageKey, enabled });
    try {
      window.localStorage.setItem(glowStorageKey, enabled ? 'on' : 'off');
    } catch {
      // The in-memory preference still works when storage is unavailable.
    }
  };
  const [contentPolicy, setContentPolicy] = useState<SessionContentPolicy>(sessionInfo.contentPolicy ?? 'general');
  const [isContentPolicyUpdating, setIsContentPolicyUpdating] = useState(false);
  const [trackerPresetId, setTrackerPresetId] = useState(sessionInfo.trackerPresetId ?? '');
  const [isTrackerPresetUpdating, setIsTrackerPresetUpdating] = useState(false);
  const [focusedTurnIndex, setFocusedTurnIndex] = useState(-1);

  const resetStreamingEntries = useCallback(() => {
    streamEntryParserRef.current.reset();
    setStreamingEntries([]);
  }, []);
  const appendStreamingDelta = useCallback((text: string) => {
    setStreamingEntries(streamEntryParserRef.current.append(text));
  }, []);
  const handleTempTurnEditStateChange = useCallback((state: TempTurnEditState) => {
    tempTurnEditStateRef.current = state;
  }, []);

  // Modal state
  const [isUserNoteModalOpen, setIsUserNoteModalOpen] = useState(false);
  const [editingUserNote, setEditingUserNote] = useState(sessionInfo.userNote);
  const [isUserNoteSaving, setIsUserNoteSaving] = useState(false);
  const userNoteSaveInFlight = useRef(false);

  useEffect(
    () => () => {
      streamAbortControllerRef.current?.abort();
      finalizationControllersRef.current.forEach((controller) => controller.abort());
      finalizationControllersRef.current.clear();
    },
    [],
  );

  useEffect(() => {
    setDisplayMode(
      readChatDisplayMode(typeof window === 'undefined' ? undefined : window.localStorage, displayModeStorageKey),
    );
  }, [displayModeStorageKey]);

  useEffect(() => {
    setChatFontSize(
      readChatFontSize(typeof window === 'undefined' ? undefined : window.localStorage, chatFontSizeStorageKey),
    );
  }, [chatFontSizeStorageKey]);

  useEffect(() => {
    setChatFontWeight(
      readChatFontWeight(typeof window === 'undefined' ? undefined : window.localStorage, chatFontWeightStorageKey),
    );
  }, [chatFontWeightStorageKey]);

  useEffect(() => {
    setContentPolicy(sessionInfo.contentPolicy ?? 'general');
  }, [sessionInfo.contentPolicy]);

  const allTurns = useMemo(() => (tempChatTurn ? [...chatTurns, tempChatTurn] : chatTurns), [chatTurns, tempChatTurn]);

  // --- HANDLERS ---

  // Add modal handlers
  const handleOpenUserNoteModal = useCallback(() => {
    setEditingUserNote(userNote || '');
    setIsUserNoteModalOpen(true);
  }, [userNote]);

  const handleCloseUserNoteModal = useCallback(() => {
    if (!isUserNoteSaving) setIsUserNoteModalOpen(false);
  }, [isUserNoteSaving]);

  const handleSaveUserNote = useCallback(async () => {
    if (userNoteSaveInFlight.current) return;
    userNoteSaveInFlight.current = true;
    setIsUserNoteSaving(true);
    try {
      await updateSessionUserNote({ sessionId, userNote: editingUserNote });
      setUserNote(editingUserNote);
      setIsUserNoteModalOpen(false);
      addToast(`${getLangText(LANG_KEYS.USER_NOTE)} · ${getLangText(LANG_KEYS.SAVE_SUCCESS)}`, 'success');
    } catch (error) {
      setPageError(getClientErrorMessage(error, getLangText(LANG_KEYS.USER_NOTE_SAVE_FAILED)));
    } finally {
      userNoteSaveInFlight.current = false;
      setIsUserNoteSaving(false);
    }
  }, [addToast, editingUserNote, sessionId, updateSessionUserNote]);

  const handleContentPolicy = useCallback(
    async (nextPolicy: SessionContentPolicy) => {
      const previousPolicy = contentPolicy;
      setContentPolicy(nextPolicy);
      setIsContentPolicyUpdating(true);
      try {
        await updateSessionContentPolicy({ sessionId, contentPolicy: nextPolicy });
      } catch (error) {
        setContentPolicy(previousPolicy);
        const message = getClientErrorMessage(error, getLangText(LANG_KEYS.I18N_POLICY_FAILED));
        setPageError(message);
      } finally {
        setIsContentPolicyUpdating(false);
      }
    },
    [contentPolicy, sessionId, updateSessionContentPolicy],
  );

  const handleTrackerPreset = useCallback(
    async (nextId?: string) => {
      const previousId = trackerPresetId;
      setTrackerPresetId(nextId ?? '');
      setIsTrackerPresetUpdating(true);
      try {
        await updateSessionTrackerPreset({ sessionId, ...(nextId ? { trackerPresetId: nextId } : {}) });
      } catch (error) {
        setTrackerPresetId(previousId);
        setPageError(getClientErrorMessage(error, getLangText(LANG_KEYS.I18N_TRACKER_FAILED)));
      } finally {
        setIsTrackerPresetUpdating(false);
      }
    },
    [sessionId, trackerPresetId, updateSessionTrackerPreset],
  );

  // Simplified: just update emotion in Loader context
  const handleCharacterImage = useCallback(
    (emotion: string) => {
      setCurrentEmotion(emotion);
    },
    [setCurrentEmotion],
  );

  useEffect(() => {
    if (allTurns.length === 0) {
      handleCharacterImage(DEFAULT_EMOTION);
      return;
    }

    const targetTurnIndex =
      focusedTurnIndex >= 0 && focusedTurnIndex < allTurns.length ? focusedTurnIndex : allTurns.length - 1;
    const focusedTurn = allTurns[targetTurnIndex];
    if (!focusedTurn) {
      handleCharacterImage(DEFAULT_EMOTION);
    } else if (focusedTurn) {
      if ('setCount' in focusedTurn) {
        // It's a TempChatTurn
        const emotion = focusedTurn.chatTurnSets[currentTempSetNo]?.response?.emotion || DEFAULT_EMOTION;
        handleCharacterImage(emotion);
      } else {
        // It's a finalized ChatTurn
        const emotion = focusedTurn.response?.emotion || DEFAULT_EMOTION;
        handleCharacterImage(emotion);
      }
    }
  }, [focusedTurnIndex, currentTempSetNo, allTurns, handleCharacterImage]);

  const clearApiKeyPrompt = useCallback(() => setApiKeyPrompt(undefined), []);

  const handleAiModel = useCallback(
    (selectedModelName: string) => {
      setModelSelection({ key: modelStorageKey, id: selectedModelName });
      setApiKeyPrompt(undefined);
      try {
        window.localStorage.setItem(modelStorageKey, selectedModelName);
      } catch {
        /* Keep the choice in memory if storage is unavailable. */
      }
    },
    [modelStorageKey],
  );

  const handleDisplayMode = useCallback(
    (mode: ChatDisplayMode) => {
      setDisplayMode(mode);
      writeChatDisplayMode(
        typeof window === 'undefined' ? undefined : window.localStorage,
        displayModeStorageKey,
        mode,
      );
    },
    [displayModeStorageKey],
  );

  const handleChatFontSize = useCallback(
    (fontSize: ChatFontSize) => {
      setChatFontSize(fontSize);
      writeChatFontSize(
        typeof window === 'undefined' ? undefined : window.localStorage,
        chatFontSizeStorageKey,
        fontSize,
      );
    },
    [chatFontSizeStorageKey],
  );

  const handleChatFontWeight = useCallback(
    (fontWeight: ChatFontWeight) => {
      setChatFontWeight(fontWeight);
      writeChatFontWeight(
        typeof window === 'undefined' ? undefined : window.localStorage,
        chatFontWeightStorageKey,
        fontWeight,
      );
    },
    [chatFontWeightStorageKey],
  );

  const finalizeTurnInBackground = useCallback(
    async (chatTurnCdo: ChatTurnCdo): Promise<void> => {
      const controller = new AbortController();
      finalizationControllersRef.current.add(controller);
      // Only the durable enqueue acknowledgement blocks the next generation. Enrichment
      // continues in the background after the server has stored the selected original text.
      try {
        const { job, displayTurn } = await enqueueFinalization.mutateAsync({
          cdo: chatTurnCdo,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        await addChatTurn(displayTurn);
        if (job.status === 'completed') {
          finalizationControllersRef.current.delete(controller);
          return;
        }
        void waitForFinalizationJob(chatTurnCdo.sessionId, chatTurnCdo.sequence, controller.signal)
          .then(async (turn) => {
            if (!controller.signal.aborted) await addChatTurn(turn);
          })
          .catch((error) => {
            if (controller.signal.aborted) return;
            const apiKeyFailure = readApiKeyFailure(error);
            if (apiKeyFailure) {
              setPageError(apiKeyFailure.message);
              setApiKeyPrompt(apiKeyFailure.keyType);
            } else setPageError(getLangAlertText(LANG_KEYS.TURN_ENRICHMENT_FAILED));
          })
          .finally(() => finalizationControllersRef.current.delete(controller));
      } catch (error) {
        finalizationControllersRef.current.delete(controller);
        throw error;
      }
    },
    [addChatTurn, enqueueFinalization, waitForFinalizationJob, setApiKeyPrompt],
  );

  const handleSendMessage = useCallback(async () => {
    setPageError(undefined);
    setIsProcessing(true);
    resetStreamingEntries();
    setStreamingStage('preparing');
    streamAbortControllerRef.current?.abort();
    const streamController = new AbortController();
    streamAbortControllerRef.current = streamController;
    let newTempTurnResult: Awaited<ReturnType<typeof receiveBotResponse.mutateAsync>> | undefined;

    try {
      if (userInput.trim()) {
        // 1. FIRST: Fix the displayed temp turn. Its picked set becomes turn N, which frees
        // the new message from landing on the same sequence - the server would otherwise
        // merge it into the still-unfixed turn as a second, unrelated candidate set, and
        // the streamed response would be lost when the picked set is what gets finalized.
        let heldTurnFixed = false;
        if (tempChatTurn && tempChatTurn.chatTurnSets.length > 0) {
          const pickedTurnSet = tempChatTurn.chatTurnSets[currentTempSetNo];
          if (pickedTurnSet) {
            await finalizeTurnInBackground(
              buildCandidateFinalizationCdo(
                {
                  userId,
                  sessionId: tempChatTurn.sessionId,
                  sequence: tempChatTurn.sequence,
                },
                pickedTurnSet,
              ),
            );
            heldTurnFixed = true;
          }
        }
        // The held turn is fixed (optimistically in chatTurns); drop it from the temp slot so
        // a failed generation leaves the conversation showing fixed turns only. Fixing first
        // also keeps the picked exchange instead of holding it hostage to a retry.
        changeTempChatTurn(undefined);
        setCurrentTempSetNo(0);

        // 2. THEN: Generate the new temp turn on a fresh sequence. getNextSequence() still
        // reads the pre-finalization chatTurns closure here, so take the max with the slot
        // the held turn just vacated.
        const newTempSequence = Math.max(getNextSequence(), tempChatTurn ? tempChatTurn.sequence + 1 : 0);
        const streamTiming = createClientStreamTiming();
        newTempTurnResult = await receiveBotResponse.mutateAsync({
          request: {
            sessionId,
            sequence: newTempSequence,
            entries: parseTextToEntries(userInput),
            modelName,
            intent: 'new',
          },
          onDelta: (text) => {
            streamTiming.markFirstStateUpdate();
            appendStreamingDelta(text);
          },
          onStatus: setStreamingStage,
          signal: streamController.signal,
          timing: streamTiming,
        });

        // 3. Update UI state with the new temp turn
        changeTempChatTurn(newTempTurnResult);
        const candidateIndex = getGeneratedCandidateIndex(
          newTempTurnResult.chatTurnSets,
          streamTiming.correlationId,
          0,
        );
        setCurrentTempSetNo(candidateIndex);
        handleCharacterImage(newTempTurnResult.chatTurnSets[candidateIndex]?.response.emotion);
        setFocusedTurnIndex(chatTurns.length + (heldTurnFixed ? 1 : 0));
        setUserInput('');
      }
    } catch (err: any) {
      if (!streamController.signal.aborted) {
        console.error('Send Message Error:', err);
        const apiKeyFailure = readApiKeyFailure(err);
        if (apiKeyFailure) {
          setPageError(apiKeyFailure.message);
          setApiKeyPrompt(apiKeyFailure.keyType);
        } else {
          const message = getClientErrorMessage(err, getLangText(LANG_KEYS.I18N_SEND_FAILED));
          setPageError(message);
        }
      }
    } finally {
      setIsProcessing(false);
      resetStreamingEntries();
      setStreamingStage(undefined);
      if (streamAbortControllerRef.current === streamController) {
        streamAbortControllerRef.current = undefined;
      }
    }
  }, [
    // Ensure all dependencies are correct
    userInput,
    userId,
    sessionId,
    modelName,
    tempChatTurn,
    currentTempSetNo,
    finalizeTurnInBackground,
    handleCharacterImage,
    receiveBotResponse,
    addChatTurn,
    changeTempChatTurn,
    getNextSequence,
    chatTurns.length, // Keep this dependency
  ]);

  const handleContinueStory = useCallback(async () => {
    if (isProcessing || !modelName) return;
    setPageError(undefined);
    setIsProcessing(true);
    resetStreamingEntries();
    setStreamingStage('preparing');
    streamAbortControllerRef.current?.abort();
    const streamController = new AbortController();
    streamAbortControllerRef.current = streamController;
    try {
      if (tempChatTurn?.chatTurnSets.length) {
        const pickedSet = tempChatTurn.chatTurnSets[currentTempSetNo];
        if (pickedSet) {
          await finalizeTurnInBackground(
            buildCandidateFinalizationCdo(
              {
                userId,
                sessionId: tempChatTurn.sessionId,
                sequence: tempChatTurn.sequence,
              },
              pickedSet,
            ),
          );
        }
      }
      changeTempChatTurn(undefined);
      setCurrentTempSetNo(0);
      const sequence = Math.max(getNextSequence(), tempChatTurn ? tempChatTurn.sequence + 1 : 0);
      const timing = createClientStreamTiming();
      const result = await receiveBotResponse.mutateAsync({
        request: { actionKind: 'continue', sessionId, sequence, modelName },
        onDelta: (text) => {
          timing.markFirstStateUpdate();
          appendStreamingDelta(text);
        },
        onStatus: setStreamingStage,
        signal: streamController.signal,
        timing,
      });
      changeTempChatTurn(result);
      const candidateIndex = getGeneratedCandidateIndex(result.chatTurnSets, timing.correlationId, 0);
      setCurrentTempSetNo(candidateIndex);
      handleCharacterImage(result.chatTurnSets[candidateIndex]?.response.emotion);
      setFocusedTurnIndex(chatTurns.length);
    } catch (error: unknown) {
      if (!streamController.signal.aborted) {
        const apiKeyFailure = readApiKeyFailure(error);
        if (apiKeyFailure) {
          setPageError(apiKeyFailure.message);
          setApiKeyPrompt(apiKeyFailure.keyType);
        } else setPageError(getClientErrorMessage(error, getLangText(LANG_KEYS.CONTINUE_GENERATION_FAILED)));
      }
    } finally {
      setIsProcessing(false);
      resetStreamingEntries();
      setStreamingStage(undefined);
      if (streamAbortControllerRef.current === streamController) streamAbortControllerRef.current = undefined;
    }
  }, [
    isProcessing,
    modelName,
    tempChatTurn,
    currentTempSetNo,
    finalizeTurnInBackground,
    userId,
    sessionId,
    getNextSequence,
    receiveBotResponse,
    changeTempChatTurn,
    handleCharacterImage,
    chatTurns.length,
    setApiKeyPrompt,
  ]);

  const handleCancelGeneration = useCallback(() => {
    streamAbortControllerRef.current?.abort();
  }, []);

  const handleRegenerateResponse = useCallback(
    async (editedRequest?: ChatMessage, memo = ''): Promise<boolean> => {
      if (
        !canDispatchReroll({
          editState: tempTurnEditStateRef.current,
          isProcessing,
          hasEditedRequest: editedRequest !== undefined,
        })
      ) {
        return false;
      }
      if (!modelName) {
        setPageError(getLangText(LANG_KEYS.REROLL_MISSING_CONTEXT));
        return false;
      }
      if (!tempChatTurn || !tempChatTurn.chatTurnSets[currentTempSetNo]?.request) {
        setPageError(getLangText(LANG_KEYS.REROLL_MISSING_CONTEXT));
        return false;
      }
      setIsProcessing(true);
      setPageError(undefined);
      resetStreamingEntries();
      setStreamingStage('preparing');
      setRerollPhase('pending');
      streamAbortControllerRef.current?.abort();
      const streamController = new AbortController();
      streamAbortControllerRef.current = streamController;

      try {
        const sequence = tempChatTurn.sequence;
        const streamTiming = createClientStreamTiming();
        const selectedSet = tempChatTurn.chatTurnSets[currentTempSetNo];
        if (!selectedSet) return false;
        const selectedRequest = getSavedCandidateRequest(selectedSet);
        const rerollRequestContext = getRerollRequestContext(editedRequest, selectedRequest, memo);
        const request = rerollRequestContext
          ? {
              sessionId,
              sequence,
              modelName,
              editReroll: {
                intent: 'reroll' as const,
                sourceSetNo: selectedSet.setNo,
                expectedUpdatedAt: tempChatTurn.updatedAt,
                ...buildEditRerollInput(rerollRequestContext, memo),
              },
            }
          : selectedRequest.actionKind === 'continue'
            ? {
                sessionId,
                sequence,
                modelName,
                actionKind: 'continue' as const,
                intent: 'reroll' as const,
                sourceSetNo: selectedSet.setNo,
                expectedUpdatedAt: tempChatTurn.updatedAt,
              }
            : {
                sessionId,
                sequence,
                entries: selectedRequest.entries,
                modelName,
                intent: 'reroll' as const,
                sourceSetNo: selectedSet.setNo,
                expectedUpdatedAt: tempChatTurn.updatedAt,
              };
        const result: TempChatTurn = await receiveBotResponse.mutateAsync({
          request,
          onDelta: (text) => {
            streamTiming.markFirstStateUpdate();
            setRerollPhase('streaming');
            appendStreamingDelta(text);
          },
          onStatus: setStreamingStage,
          signal: streamController.signal,
          timing: streamTiming,
        });

        if (result) {
          const newSetIndex = getGeneratedCandidateIndex(result.chatTurnSets, streamTiming.correlationId);
          if (newSetIndex < 0) return false;
          changeTempChatTurn(result);
          handleCharacterImage(result.chatTurnSets[newSetIndex].response.emotion);
          setCurrentTempSetNo(newSetIndex);
          setFocusedTurnIndex(chatTurns.length);
          return true;
        }
        return false;
      } catch (err: any) {
        if (!streamController.signal.aborted) {
          console.error('Regenerate Error:', err);
          const message = getClientErrorMessage(err, getLangText(LANG_KEYS.REROLL_FAILED));
          setPageError(message);
        }
        return false;
      } finally {
        setIsProcessing(false);
        setRerollPhase('idle');
        resetStreamingEntries();
        setStreamingStage(undefined);
        if (streamAbortControllerRef.current === streamController) {
          streamAbortControllerRef.current = undefined;
        }
      }
    },
    [
      tempChatTurn,
      modelName,
      sessionId,
      receiveBotResponse,
      changeTempChatTurn,
      handleCharacterImage,
      currentTempSetNo,
      chatTurns.length,
      isProcessing,
      appendStreamingDelta,
      resetStreamingEntries,
    ],
  );

  const handleContinueResponse = useCallback(async () => {
    const selectedSet = tempChatTurn?.chatTurnSets[currentTempSetNo];
    if (continuationInFlightRef.current || !tempChatTurn || selectedSet?.response.generationStatus !== 'length_limited')
      return;
    continuationInFlightRef.current = true;

    setIsProcessing(true);
    setPageError(undefined);
    resetStreamingEntries();
    setStreamingStage('preparing');
    streamAbortControllerRef.current?.abort();
    const streamController = new AbortController();
    streamAbortControllerRef.current = streamController;
    const continuationScope = `${sessionId}:${tempChatTurn.sequence}:${selectedSet.setNo}`;
    const pendingContinuation = pendingContinuationRef.current;
    const continuationId =
      pendingContinuation?.scope === continuationScope ? pendingContinuation.continuationId : crypto.randomUUID();
    pendingContinuationRef.current = { scope: continuationScope, continuationId };

    try {
      const streamTiming = createClientStreamTiming();
      const result = await continueTempResponse.mutateAsync({
        request: {
          sessionId,
          sequence: tempChatTurn.sequence,
          setNo: selectedSet.setNo,
          continuationId,
          expectedUpdatedAt: tempChatTurn.updatedAt,
        },
        onDelta: (text) => {
          streamTiming.markFirstStateUpdate();
          appendStreamingDelta(text);
        },
        onStatus: setStreamingStage,
        signal: streamController.signal,
        timing: streamTiming,
      });
      if (pendingContinuationRef.current?.continuationId === continuationId) pendingContinuationRef.current = undefined;
      changeTempChatTurn(result);
      const continuedSet = result.chatTurnSets.find((candidate) => candidate.setNo === selectedSet.setNo);
      if (continuedSet) {
        handleCharacterImage(continuedSet.response.emotion);
      }
    } catch (error: unknown) {
      if (!streamController.signal.aborted) {
        const apiKeyFailure = readApiKeyFailure(error);
        if (apiKeyFailure) {
          setPageError(apiKeyFailure.message);
          setApiKeyPrompt(apiKeyFailure.keyType);
        } else {
          setPageError(getClientErrorMessage(error, getLangText(LANG_KEYS.I18N_CONTINUE_FAILED)));
        }
      }
    } finally {
      continuationInFlightRef.current = false;
      setIsProcessing(false);
      resetStreamingEntries();
      setStreamingStage(undefined);
      if (streamAbortControllerRef.current === streamController) {
        streamAbortControllerRef.current = undefined;
      }
    }
  }, [
    tempChatTurn,
    currentTempSetNo,
    continueTempResponse,
    sessionId,
    changeTempChatTurn,
    handleCharacterImage,
    setApiKeyPrompt,
    appendStreamingDelta,
    resetStreamingEntries,
  ]);

  // Both handlers below are memoized because they are part of ChatLog's props: a new function
  // identity on every render defeats ChatLog's memo, so the whole list would re-render (and
  // re-measure) whenever this page re-renders - which it does on every emotion change.
  const handleSaveTempTurnText = useCallback(
    async (
      request: import('@rita-berenice/shared/domain').ChatMessage,
      responseText: string,
      trackerValues?: Record<string, string>,
      editSnapshot?: { updatedAt: string; setNo: number },
    ): Promise<boolean> => {
      if (!tempChatTurn) return false;

      const currentTurnSet = tempChatTurn.chatTurnSets[currentTempSetNo];
      if (!currentTurnSet) return false;
      if (
        editSnapshot &&
        (currentTurnSet.setNo !== editSnapshot.setNo || tempChatTurn.updatedAt !== editSnapshot.updatedAt)
      ) {
        setPageError(getLangText(LANG_KEYS.I18N_TEMP_CHANGED));
        return false;
      }
      const response = {
        ...currentTurnSet.response,
        entries:
          parseEntriesToText(currentTurnSet.response.entries) === responseText
            ? currentTurnSet.response.entries
            : parseTextToEntries(responseText),
        ...(trackerValues && currentTurnSet.response.tracker
          ? { tracker: { ...currentTurnSet.response.tracker, status: 'complete' as const, values: trackerValues } }
          : {}),
      };
      const updatedSet = {
        ...currentTurnSet,
        request,
        response,
      };
      const updateTempTurn = {
        ...tempChatTurn,
        chatTurnSets: tempChatTurn.chatTurnSets.map((set) => (set.setNo === currentTurnSet.setNo ? updatedSet : set)),
      };

      try {
        const savedTurn = await saveTempChatTurn({
          ...updateTempTurn,
          updatedAt: editSnapshot?.updatedAt ?? tempChatTurn.updatedAt,
          chatTurnSets: updateTempTurn.chatTurnSets.map((set) =>
            set.setNo === currentTurnSet.setNo && trackerValues !== undefined
              ? set
              : { ...set, response: { ...set.response, tracker: undefined } },
          ),
        });
        updateTempTurn.updatedAt = savedTurn.updatedAt;
        changeTempChatTurn(updateTempTurn);
        setPageError(undefined);
        addToast(getLangText(LANG_KEYS.I18N_TEMP_SAVED), 'success');
        return true;
      } catch (error) {
        setPageError(getClientErrorMessage(error, getLangText(LANG_KEYS.TEMP_TURN_SAVE_FAILED)));
        return false;
      }
    },
    [tempChatTurn, currentTempSetNo, saveTempChatTurn, changeTempChatTurn, addToast, lang],
  );

  const handleUpdateFixedTurn = useCallback(
    async (
      sequence: number,
      expectedUpdatedAt: string,
      expectedTracker: import('@rita-berenice/shared/domain').DisplayTurn['response']['tracker'],
      userText: string,
      botText: string,
      trackerValues?: Record<string, string>,
    ) => {
      const existingTurn = chatTurns.find((turn) => turn.sequence === sequence);
      if (!existingTurn) return;
      const request = {
        ...existingTurn.request,
        entries:
          parseEntriesToText(existingTurn.request.entries) === userText
            ? existingTurn.request.entries
            : parseTextToEntries(userText),
      };
      const response = {
        ...existingTurn.response,
        entries:
          parseEntriesToText(existingTurn.response.entries) === botText
            ? existingTurn.response.entries
            : parseTextToEntries(botText),
        ...(trackerValues && existingTurn.response.tracker
          ? { tracker: { ...existingTurn.response.tracker, status: 'complete' as const, values: trackerValues } }
          : {}),
      };
      const savedTurn = await updateChatTurn({
        sessionId,
        sequence,
        expectedUpdatedAt,
        expectedTracker,
        request,
        response: trackerValues === undefined ? { ...response, tracker: undefined } : response,
      });
      await addChatTurn(applyConfirmedTurnEdit(existingTurn, request, response, savedTurn.updatedAt));
      addToast(getLangText(LANG_KEYS.I18N_TURN_SAVED), 'success');
    },
    [chatTurns, sessionId, updateChatTurn, addChatTurn, addToast, lang],
  );

  const handleDeleteTempTurn = useCallback(async () => {
    if (!tempChatTurn) return;
    await deleteTempChatTurn({ sessionId, sequence: tempChatTurn.sequence });
    changeTempChatTurn(undefined);
    setCurrentTempSetNo(0);
    setFocusedTurnIndex(-1);
    addToast(getLangText(LANG_KEYS.I18N_TEMP_DELETED), 'success');
  }, [sessionId, tempChatTurn, deleteTempChatTurn, changeTempChatTurn, addToast, lang]);

  const handleDeleteTurnsFromSequence = useCallback(
    async (sequence: number) => {
      // Deleting turn N also un-fixes turn N-1: N's own request was authored in
      // reaction to N-1's already-picked response, so keeping N-1 fixed while N is gone
      // makes little sense. This also means N-1's original temp candidates (never
      // deleted) resurface as the next temp turn after the new latest fixed turn, ready
      // to reroll/reselect through the existing temp-turn UI.
      const targetSequence = Math.max(sequence - 1, 0);
      await deleteChatTurnsFromSequence({ sessionId, sequence: targetSequence });
      await removeChatTurnsFromSequence(targetSequence);
      if (tempChatTurn && tempChatTurn.sequence >= targetSequence) {
        changeTempChatTurn(undefined);
      }
      setFocusedTurnIndex(-1);
      addToast(getLangText(LANG_KEYS.I18N_TURNS_DELETED), 'success');
    },
    [
      sessionId,
      deleteChatTurnsFromSequence,
      removeChatTurnsFromSequence,
      tempChatTurn,
      changeTempChatTurn,
      addToast,
      lang,
    ],
  );

  const handleUserInput = (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    setUserInput(e.target.value);
  };

  // --- RENDER ---
  const isInputDisabled =
    isLoadingHistory ||
    historySyncFailed ||
    isProcessing ||
    (!!tempChatTurn && !tempChatTurn.chatTurnSets[0]?.response);

  // --- SHARED CHAT LOG PROPS ---
  const chatLogProps = {
    scrollGlowEnabled,
    allTurns,
    onLoadOlder: loadOlder,
    onRetryHistory: retryHistory,
    isLoadingChat: isLoadingHistory,
    isProcessing,
    rerollPhase,
    clientError: clientError || pageError,
    onSaveTempTurnText: handleSaveTempTurnText,
    onRegenerateResponse: handleRegenerateResponse,
    onTempTurnEditStateChange: handleTempTurnEditStateChange,
    onContinueResponse: handleContinueResponse,
    onDeleteTempTurn: handleDeleteTempTurn,
    onUpdateFixedTurn: handleUpdateFixedTurn,
    onDeleteTurnsFromSequence: handleDeleteTurnsFromSequence,
    shouldUseMobileLayout,
    // focusedTurnIndex intentionally stays here and is not passed down - see ChatLogProps.
    onFocusTurn: setFocusedTurnIndex, // Pass down the setter
    currentTempSetNo,
    changeTempSetNo: setCurrentTempSetNo,
    streamingEntries,
    streamingStage,
    displayMode,
    chatFontSize,
    chatFontWeight,
    characterPortraitUrls,
    characterAvatarUrls,
    profileAvatarUrl,
    userShowName: profileInfo.showName,
    localizeDirections: characterInfo.localizeDirections,
  };

  const userInputProps = {
    sessionId,
    userId,
    value: userInput,
    isProcessing,
    isDisabled: isInputDisabled,
    onChange: handleUserInput,
    onSend: handleSendMessage,
    onContinueStory: handleContinueStory,
    onCancel: handleCancelGeneration,
    modelName,
    models: modelCatalog?.models,
    onAiModel: handleAiModel,
    displayMode,
    onDisplayMode: handleDisplayMode,
    chatFontSize,
    onChatFontSize: handleChatFontSize,
    chatFontWeight,
    onChatFontWeight: handleChatFontWeight,
    scrollGlowEnabled,
    onScrollGlowEnabled: handleScrollGlowEnabled,
    contentPolicy,
    isContentPolicyUpdating,
    onContentPolicy: handleContentPolicy,
    trackerPresetId,
    isTrackerPresetUpdating,
    onTrackerPreset: handleTrackerPreset,
    onOpenUserNoteModal: handleOpenUserNoteModal,
    isMobileLayout: shouldUseMobileLayout,
    onFocusChange: onMobileInputFocusChange,
    apiKeyPrompt,
    onApiKeyPromptHandled: clearApiKeyPrompt,
  };

  // --- RENDER ---
  return (
    <>
      {displayMode === 'conversation' ? (
        <Box
          sx={(theme) => ({
            position: 'relative',
            zIndex: 3,
            height: '100%',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            backgroundColor:
              theme.palette.mode === 'light'
                ? chatSurfaceStyles.light.conversationCanvas
                : theme.palette.background.default,
            overflow: 'hidden',
          })}
        >
          <Box sx={{ flexGrow: 1, minHeight: 0, overflow: 'hidden' }}>
            <ChatLog {...chatLogProps} />
          </Box>
          <Box sx={{ flexShrink: 0, minWidth: 0 }}>
            <UserInput {...userInputProps} />
          </Box>
        </Box>
      ) : shouldUseMobileLayout ? (
        <>
          {/* Mobile Background (two layers crossfade via opacity) */}
          <Box sx={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 1 }}>
            {([0, 1] as const).map((slot) =>
              bgSlots[slot] ? (
                <Box
                  key={slot}
                  sx={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: 0,
                    backgroundImage: `url(${bgSlots[slot]})`,
                    backgroundSize: 'cover',
                    backgroundPosition: 'center',
                    backgroundRepeat: 'no-repeat',
                    backgroundAttachment: 'fixed',
                    opacity: activeBgSlot === slot ? 1 : 0,
                    transition: 'opacity 0.4s ease-in-out',
                  }}
                />
              ) : null,
            )}
          </Box>

          {/* Mobile Overlay */}
          <Box
            sx={(theme) => {
              const bookSurface = chatSurfaceStyles[theme.palette.mode];

              return {
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundColor: bookSurface.bookOverlay,
                backdropFilter: bookSurface.bookBackdropFilter,
                WebkitBackdropFilter: bookSurface.bookBackdropFilter,
                zIndex: 2,
              };
            }}
          />

          {/* Mobile Content */}
          <Box
            sx={{
              display: 'flex',
              flexDirection: 'column',
              height: '100%',
              minHeight: 0,
              position: 'relative',
              zIndex: 10,
            }}
          >
            {/* Mobile Chat */}
            <Box
              sx={{
                flexGrow: 1,
                minHeight: 0,
                overflow: 'hidden',
                WebkitOverflowScrolling: 'touch',
                overscrollBehavior: 'contain',
              }}
            >
              <ChatLog {...chatLogProps} />
            </Box>

            {/* Mobile Input */}
            <Box
              sx={(theme) => ({
                flexShrink: 0,
                backgroundColor: chatSurfaceStyles[theme.palette.mode].bookInputVeil,
                '& input, & textarea': { fontSize: '16px' }, // avoid iOS focus zoom
              })}
            >
              <UserInput {...userInputProps} />
            </Box>
          </Box>
        </>
      ) : (
        // Desktop Layout - Only when there's enough space
        <GlassPaper
          key="chat-page"
          className="paper"
          sx={{
            position: 'relative',
            zIndex: 3,
            display: 'flex',
            flexDirection: 'column',
            height: '100%',
            minHeight: 0,
            overflow: 'hidden',
          }}
        >
          <Grid
            container
            columnSpacing={1}
            rowSpacing={0}
            sx={{
              height: '100%',
              flex: 1,
              width: '100%',
              maxWidth: 1600,
              minHeight: 0,
              margin: 0,
              mx: 'auto',
              flexWrap: 'nowrap',
              [landscapeLayout.mediaQuery]: {
                '--Grid-columnSpacing': (theme) => theme.spacing(landscapeLayout.chatColumnSpacing),
              },
            }}
          >
            {/* Portrait Section - Properly contained */}
            <Grid
              size={{ md: 5.4, lg: 5.4, xl: 5.4 }}
              sx={(theme) => ({
                position: 'sticky',
                top: theme.spacing(2),
                alignSelf: 'flex-start',
                height: '100%',
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'center',
                minWidth: 0,
                ...getLandscapeColumnSx(landscapeLayout.portraitColumnPercent),
                [tabletLandscapeChatColumnsMediaQuery]: {
                  flexBasis: '45%',
                  maxWidth: '45%',
                },
              })}
            >
              <Box
                sx={{
                  height: '100%',
                  width: '100%',
                  minHeight: 0,
                  minWidth: 0,
                  display: 'flex',
                  justifyContent: 'center',
                  alignItems: 'flex-start',
                }}
              >
                <GlassPortrait
                  imageUrl={imageUrl}
                  fit="cover"
                  sx={{ width: '100%', height: '100%', aspectRatio: 'auto', minWidth: 0, minHeight: 0 }}
                />
              </Box>
            </Grid>

            {/* Chat Area Section - Takes remaining space */}
            <Grid
              size={{ md: 6.6, lg: 6.6, xl: 6.6 }}
              sx={{
                display: 'flex',
                flexDirection: 'column',
                flex: 1,
                minHeight: 0,
                minWidth: 0,
                ...getLandscapeColumnSx(landscapeLayout.contentColumnPercent),
                [tabletLandscapeChatColumnsMediaQuery]: {
                  flexBasis: '55%',
                  maxWidth: '55%',
                },
              }}
            >
              <Box
                sx={{
                  flexGrow: 1,
                  overflow: 'hidden',
                  position: 'relative',
                  width: '100%',
                  minHeight: 0,
                  minWidth: 0,
                }}
              >
                <ChatLog {...chatLogProps} />
              </Box>
              <Box
                sx={{
                  flexShrink: 0,
                  width: '100%',
                  minWidth: 0,
                }}
              >
                <UserInput {...userInputProps} alignLandscapeBottom />
              </Box>
            </Grid>
          </Grid>
        </GlassPaper>
      )}
      {/* User Note Edit Modal */}
      <Dialog
        open={isUserNoteModalOpen}
        onClose={handleCloseUserNoteModal}
        disableEscapeKeyDown={isUserNoteSaving}
        maxWidth="md"
        fullWidth
        sx={mobileVisualViewportDialogSx}
      >
        <DialogTitle>{`${getLangText(LANG_KEYS.USER_NOTE)}`}</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            margin="dense"
            fullWidth
            multiline
            rows={6}
            value={editingUserNote}
            disabled={isUserNoteSaving}
            aria-busy={isUserNoteSaving}
            sx={{ '& .MuiInputBase-input': { fontSize: { xs: '16px', md: 'inherit' } } }}
            onChange={(e) => setEditingUserNote(e.target.value)}
            placeholder={getLangText(LANG_KEYS.USER_NOTE_PLACEHOLDER)}
          />
        </DialogContent>
        <DialogActions>
          <GlassButton onClick={handleCloseUserNoteModal} colorVariant="silver" disabled={isUserNoteSaving}>
            {getLangText(LANG_KEYS.CANCEL)}
          </GlassButton>
          <GlassButton
            onClick={handleSaveUserNote}
            colorVariant="secondary"
            disabled={isUserNoteSaving}
            aria-busy={isUserNoteSaving}
            loading={isUserNoteSaving}
          >
            {getLangText(LANG_KEYS.SAVE)}
          </GlassButton>
        </DialogActions>
      </Dialog>
    </>
  );
};
