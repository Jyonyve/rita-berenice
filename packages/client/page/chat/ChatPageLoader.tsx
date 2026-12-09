// src/client/page/ChatPageLoader.tsx
import React, { useEffect, useLayoutEffect, useMemo, useState, useCallback, createContext, useContext } from 'react';
import { useNavigate, useOutletContext, useParams } from 'react-router';
import { Box, Dialog, DialogContent, IconButton } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import { useChatApi, useCharacterApi, useProfileApi, useTempChatApi, useSessionApi } from '../../hook/api/index.js';
import { ChatPage } from './ChatPage.jsx';
import { useAuth } from '../../provider/AuthProvider.jsx';
import { HeaderContextType } from '../../layout/RootLayout.jsx';
import { getImageForEmotion } from '../../util/portraitUtils.js';
import { PageQueryState } from '../../layout/component/PageQueryState.js';
import { formatLang, getLangText } from '../../util/translateUtils.js';
import { useResponsive } from '../../hook/useResponsive.js';
import { DEFAULT_EMOTION, LANG_KEYS } from '@rita-berenice/shared/config';
import { parseSessionId } from '@rita-berenice/shared/util';
import { getConversationAvatar } from './conversationAvatarUtils.js';
import { isOwnedChatContext, shouldBlockHistoryQuery } from './chatViewerBoundary.js';
import { ApiError } from '@rita-berenice/shared/domain';

// Create Emotion Context for ChatPage communication
interface EmotionContextType {
  currentEmotion: string;
  setCurrentEmotion: (emotion: string) => void;
  imageUrl: string;
  showMobileImage: boolean;
  setShowMobileImage: (show: boolean) => void;
}

const EmotionContext = createContext<EmotionContextType | undefined>(undefined);

export const useEmotionContext = () => {
  const context = useContext(EmotionContext);
  if (!context) {
    throw new Error('useEmotionContext must be used within EmotionContext.Provider');
  }
  return context;
};

export function ChatPageLoader() {
  const navigate = useNavigate();
  const { sessionId } = useParams();
  const { isSessionLoading, userId, userProfile } = useAuth();
  const { setHeaderInfo, setSessionHeaderHidden } = useOutletContext<HeaderContextType>();

  // --- RESPONSIVE DETECTION (moved from ChatPage) ---
  const { shouldUseMobileLayout } = useResponsive();

  // --- EMOTION STATE  ---
  const [currentEmotion, setCurrentEmotion] = useState<string>(DEFAULT_EMOTION);
  const [showMobileImage, setShowMobileImage] = useState(false);

  useEffect(() => {
    setCurrentEmotion(DEFAULT_EMOTION);
    setShowMobileImage(false);
  }, [sessionId]);

  // ------------ Redirect Logic ------------
  useEffect(() => {
    if (!sessionId) {
      navigate('/not-found-sessionId', { replace: true });
    }
  }, [sessionId, navigate]);

  // Every hook below has to run on each render, so the "no session yet" bail-out cannot happen
  // here - it lives with the other early returns further down, after the last hook. Until the
  // route params resolve, the queries receive an empty id and stay disabled by their own
  // `enabled: !!id` guards, so nothing is fetched.
  const safeSessionId = sessionId ?? '';

  // ------------ Fetching Data ------------
  const characterId = useMemo(() => parseSessionId(safeSessionId)?.characterId || '', [safeSessionId]);

  const characterQuery = useCharacterApi().getCharacter(characterId, userId ?? '');
  const { data: characterRes } = characterQuery;

  const { getProfileBySessionId } = useProfileApi();
  const profileQuery = getProfileBySessionId(safeSessionId, userId ?? '');
  const { data: profileRes } = profileQuery;

  // Subscribed here only for the error gate below; useChatState owns the data for this query.
  const turnsQuery = useChatApi().getRecentDisplayTurns(safeSessionId, userId ?? '');

  const sessionQuery = useSessionApi().getSession(safeSessionId, userId ?? '');
  const { data: sessionRes } = sessionQuery;
  const canShowPrivateChat =
    !isSessionLoading &&
    !sessionQuery.isError &&
    !profileQuery.isError &&
    !characterQuery.isError &&
    isOwnedChatContext(userId, safeSessionId, sessionRes?.sessionInfo, profileRes?.profileInfo) &&
    sessionRes?.sessionInfo.characterId === characterRes?.characterInfo.characterId;

  // The shared header outlives this component, so clear the prior owner's title before paint.
  useLayoutEffect(() => {
    setHeaderInfo(undefined);
  }, [userId, safeSessionId, setHeaderInfo]);

  // Generate image URL based on current emotion
  const imageUrl = useMemo(() => {
    if (characterRes?.characterInfo) {
      return (
        getImageForEmotion(characterRes.characterPortraits[characterRes.characterInfo.characterId], currentEmotion) ||
        ''
      );
    }
    return '';
  }, [characterRes, currentEmotion]);

  // Emotion context value. Memoized: an unmemoized object re-renders every consumer on every
  // render of this loader, and the loader re-renders whenever RootLayout's header state moves.
  // It has to be declared here, above the early returns below, to stay an unconditional hook.
  const emotionContextValue: EmotionContextType = useMemo(
    () => ({ currentEmotion, setCurrentEmotion, imageUrl, showMobileImage, setShowMobileImage }),
    [currentEmotion, imageUrl, showMobileImage],
  );

  // --- HEADER INFO MANAGEMENT (enhanced) ---
  useEffect(() => {
    if (canShowPrivateChat && characterRes?.characterInfo && profileRes?.profileInfo && sessionRes?.sessionInfo) {
      const info = characterRes.characterInfo;
      const profile = profileRes.profileInfo;
      const sessionTitle = sessionRes.sessionInfo.title;

      // This part remains the same. You are correctly creating a new object.
      setHeaderInfo({
        characterId: info.characterId,
        profileShowName: profile.showName,
        sessionId: safeSessionId,
        sessionTitle,
        avatarUrl: getConversationAvatar(
          characterRes.characterAvatars[info.characterId],
          characterRes.characterPortraits[info.characterId],
          DEFAULT_EMOTION,
        ),
        profileAvatarUrl: profileRes.profileAvatars[profile.profileId] ?? userProfile?.avatarUrl,
        mobileImageUrl: imageUrl,
      });
    } else {
      setHeaderInfo(undefined);
    }
  }, [
    canShowPrivateChat,
    characterRes,
    profileRes,
    sessionRes,
    setHeaderInfo,
    shouldUseMobileLayout,
    imageUrl,
    safeSessionId,
    userProfile?.avatarUrl,
  ]);

  // Clearing the header belongs to unmount only. While it lived in the effect above it ran on
  // every dependency change too - and `imageUrl` is a dependency, so each scroll-driven emotion
  // change blanked the header for a frame (RootLayout falls back to an empty session header)
  // before refilling it. That blank frame is the header flicker.
  useEffect(() => {
    return () => {
      setHeaderInfo(undefined);
    };
  }, [setHeaderInfo]);

  // The IndexedDB priming effect that used to live here was removed: useChatState already writes
  // the same query result to the same store, so every session load wrote the full turn list
  // twice.

  // Nothing to render without a session or a signed-in user. The redirect effect above already
  // sends a missing sessionId to the not-found route; this only keeps the render empty until it
  // does. It sits below every hook so the hook order never changes between renders.
  if (!sessionId) return null;
  if (isSessionLoading) {
    return <PageQueryState mode="loading" message={getLangText(LANG_KEYS.LOADING_CHAT)} />;
  }
  if (!userId) return null;

  // Handle error states
  const historyStatus = turnsQuery.error instanceof ApiError ? turnsQuery.error.status : undefined;
  const failedQueries = [characterQuery, profileQuery, sessionQuery, turnsQuery].filter(
    (query) => query.isError && (query !== turnsQuery || shouldBlockHistoryQuery(!!turnsQuery.data, historyStatus)),
  );
  if (failedQueries.length) {
    return (
      <PageQueryState
        mode="error"
        message={getLangText(LANG_KEYS.FAILED_LOAD_CHAT)}
        isRetrying={failedQueries.some((query) => query.isFetching)}
        onRetry={() => void Promise.all(failedQueries.map((query) => query.refetch({ cancelRefetch: false })))}
      />
    );
  }

  // Show loading spinner
  if (!characterRes || !profileRes || !sessionRes) {
    return <PageQueryState mode="loading" message={getLangText(LANG_KEYS.LOADING_CHAT)} />;
  }
  if (!canShowPrivateChat) {
    return (
      <PageQueryState
        mode="error"
        message={getLangText(LANG_KEYS.FAILED_LOAD_CHAT)}
        onRetry={() => void Promise.all([sessionQuery.refetch(), profileQuery.refetch(), characterQuery.refetch()])}
      />
    );
  }

  const characterInfo = characterRes.characterInfo;
  const profileInfo = profileRes.profileInfo;
  const sessionInfo = sessionRes.sessionInfo;

  return (
    <EmotionContext.Provider value={emotionContextValue}>
      <ChatPage
        key={`${userId}:${safeSessionId}`}
        characterInfo={characterInfo}
        profileInfo={profileInfo}
        sessionInfo={sessionInfo}
        userId={userId}
        characterPortraitUrls={characterRes.characterPortraits[characterInfo.characterId]}
        characterAvatarUrls={characterRes.characterAvatars[characterInfo.characterId]}
        profileAvatarUrl={profileRes.profileAvatars[profileInfo.profileId] ?? userProfile?.avatarUrl}
        onMobileInputFocusChange={setSessionHeaderHidden}
      />

      {/* Mobile Image Modal */}
      <Dialog
        open={showMobileImage}
        onClose={() => setShowMobileImage(false)}
        maxWidth="sm"
        fullWidth
        slotProps={{
          paper: {
            sx: { backgroundColor: 'transparent', boxShadow: 'none', maxHeight: '80vh', margin: 2 },
          },
        }}
      >
        <DialogContent sx={{ p: 1 }}>
          <Box sx={{ position: 'relative', display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
            {imageUrl && (
              <img
                src={imageUrl}
                alt={formatLang(LANG_KEYS.CHARACTER_PORTRAIT_ALT, { characterId: characterInfo.characterId })}
                style={{
                  width: '100%',
                  height: 'auto',
                  borderRadius: 16,
                  boxShadow: '0 8px 32px rgba(0, 0, 0, 0.3)',
                }}
              />
            )}
            <IconButton
              onClick={() => setShowMobileImage(false)}
              aria-label={getLangText(LANG_KEYS.I18N_CLOSE_CHARACTER_IMAGE)}
              sx={{
                position: 'absolute',
                top: 8,
                right: 8,
                backgroundColor: 'rgba(0, 0, 0, 0.6)',
                color: 'white',
                '&:hover': { backgroundColor: 'rgba(0, 0, 0, 0.8)' },
              }}
            >
              <CloseIcon />
            </IconButton>
          </Box>
        </DialogContent>
      </Dialog>
    </EmotionContext.Provider>
  );
}
