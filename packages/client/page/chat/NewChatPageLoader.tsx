// src/client/page/ChatPageLoader.tsx

import { Box, Button, Typography } from '@mui/material';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useCharacterApi, useSessionApi } from '../../hook/api/index.js';
import { useAuth } from '../../provider/AuthProvider.jsx';
import { useLanguage } from '../../provider/LanguageProvider.js';
import { useToast } from '../../provider/ToastProvider.js';
import { routeConstants } from '../../routeConstants.js';
import { GlassCircularProgress } from '../../layout/component/glass/index.js';
import { getLangText } from '../../util/translateUtils.js';
import { LANG_KEYS } from '@rita-berenice/shared/config';
import { ProfileCdo, SessionContentPolicy } from '@rita-berenice/shared/domain';
import { initializeNewChatAtomically } from './atomicNewChatInitialization.js';
import { PageQueryState } from '../../layout/component/PageQueryState.js';

export function NewChatPageLoader() {
  const navigate = useNavigate();
  const { state } = useLocation();
  const { isSessionLoading, userId } = useAuth();
  const { lang } = useLanguage();
  const { addToast } = useToast();
  const [error, setError] = useState<string>();
  const [retryCount, setRetryCount] = useState(0);
  const pendingSessionId = useRef<string | undefined>(undefined);
  const pendingAttempt = useRef<{ retryCount: number; result: Promise<{ sessionId: string }> }>(undefined);

  // Ensure state exists before destructuring
  const characterId: string = state?.characterId || '';
  const profileData: ProfileCdo | undefined = state?.profileData;
  const contentPolicy: SessionContentPolicy = state?.contentPolicy === 'adult' ? 'adult' : 'general';
  const sessionTitle: string = typeof state?.sessionTitle === 'string' ? state.sessionTitle : '';

  // --- API and State Hooks ---
  const {
    data: characterRes,
    isLoading: isLoadingCharacter,
    isError: isCharacterError,
    isFetching: isFetchingCharacter,
    refetch: refetchCharacter,
  } = useCharacterApi().getCharacter(characterId);
  const { initializeNewSession } = useSessionApi();

  useEffect(() => {
    if (isSessionLoading) return;

    if (!userId || !characterId || !profileData) {
      navigate(`/${routeConstants.CHARACTER}`, { replace: true });
      return;
    }

    let active = true;
    const initializeSession = async () => {
      if (isSessionLoading || isLoadingCharacter || isCharacterError || !characterRes?.characterInfo || !profileData) {
        return; // Wait for all required data
      }

      try {
        if (pendingAttempt.current?.retryCount !== retryCount) {
          pendingAttempt.current = {
            retryCount,
            result: initializeNewChatAtomically(
              pendingSessionId,
              {
                userId,
                characterId: characterRes.characterInfo.characterId,
                title: sessionTitle.trim(),
                contentPolicy,
                profileData: {
                  description: profileData.description,
                  gender: profileData.gender,
                  name: profileData.name,
                  showName: profileData.showName,
                  title: profileData.title,
                },
              },
              initializeNewSession,
            ),
          };
        }
        const { sessionId } = await pendingAttempt.current.result;
        if (active) {
          addToast(getLangText(LANG_KEYS.NEW_CONVERSATION_CREATED), 'success');
          navigate(`/${routeConstants.CHAT}/${sessionId}`, { replace: true });
        }
      } catch {
        if (active) setError(getLangText(LANG_KEYS.NEW_CONVERSATION_FAILED));
      }
    };

    void initializeSession();
    return () => {
      active = false;
    };
  }, [
    addToast,
    lang,
    isSessionLoading,
    isLoadingCharacter,
    isCharacterError,
    userId,
    characterRes,
    characterId,
    profileData,
    contentPolicy,
    sessionTitle,
    navigate,
    initializeNewSession,
    retryCount,
  ]);

  if (isSessionLoading || isLoadingCharacter) {
    return <PageQueryState mode="loading" message={getLangText(LANG_KEYS.CREATING_SESSION)} />;
  }

  if (isCharacterError || !characterRes?.characterInfo) {
    return (
      <PageQueryState
        mode="error"
        message={getLangText(LANG_KEYS.FAILED_LOAD_DATA)}
        onRetry={() => void refetchCharacter({ cancelRefetch: false })}
        isRetrying={isFetchingCharacter}
      />
    );
  }

  // **User Feedback**: Show a loading or error state
  return (
    <Box display="flex" flexDirection="column" alignItems="center" justifyContent="center" sx={{ height: '80vh' }}>
      {error ? (
        <>
          <Typography color="error">{error}</Typography>
          <Button
            type="button"
            onClick={() => {
              setError(undefined);
              setRetryCount((count) => count + 1);
            }}
          >
            {getLangText(LANG_KEYS.RETRY)}
          </Button>
        </>
      ) : (
        <Box
          sx={{
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            height: '80vh',
            flexDirection: 'column', // <-- Add this line
          }}
        >
          <GlassCircularProgress colorVariant="silver" />
          <Typography mt={2}>{getLangText(LANG_KEYS.CREATING_SESSION)}</Typography>
        </Box>
      )}
    </Box>
  );
}
