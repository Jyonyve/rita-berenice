import { useEffect } from 'react';
import { useNavigate, useParams, useOutletContext } from 'react-router';
import { useAuth } from '../../provider/index.js';
import { useCharacterApi, useProfileApi, useSessionApi, useTermApi } from '../../hook/index.js';
import { HeaderContextType } from '../../layout/RootLayout.jsx';
import { getConversationAvatar } from '../chat/conversationAvatarUtils.js';
import { DEFAULT_EMOTION } from '@rita-berenice/shared/config';
import { PageQueryState } from '../../layout/component/PageQueryState.js';
import { SessionTermPage } from './SessionTermPage.jsx';

export function TermManagerPageLoader() {
  const navigate = useNavigate();
  const { userId } = useAuth();
  const { setHeaderInfo } = useOutletContext<HeaderContextType>();
  const { characterId: sessionId } = useParams();
  const sessionQuery = useSessionApi().getSession(sessionId ?? '');
  const session = sessionQuery.data?.sessionInfo;
  const characterQuery = useCharacterApi().getCharacter(session?.characterId ?? '');
  const profileApi = useProfileApi();
  const profileQuery = profileApi.getProfileBySessionId(sessionId ?? '');
  const termApi = useTermApi();
  const characterTermsQuery = termApi.getTermsByCharacterId(session?.characterId ?? '');
  const sessionTermsQuery = termApi.getTermsBySessionId(sessionId ?? '');

  useEffect(() => {
    const character = characterQuery.data;
    const profile = profileQuery.data;
    if (!session || !character || !profile) return;
    setHeaderInfo({
      characterId: character.characterInfo.characterId,
      profileShowName: profile.profileInfo.showName,
      sessionId,
      sessionTitle: session.title,
      avatarUrl: getConversationAvatar(
        character.characterAvatars[character.characterInfo.characterId],
        character.characterPortraits[character.characterInfo.characterId],
        DEFAULT_EMOTION,
      ),
      profileAvatarUrl: profile.profileAvatars[profile.profileInfo.profileId],
    });
    return () => setHeaderInfo(undefined);
  }, [characterQuery.data, profileQuery.data, session, sessionId, setHeaderInfo]);
  useEffect(() => {
    if (!sessionId) navigate('/not-found-sessionId', { replace: true });
  }, [navigate, sessionId]);
  if (!sessionId) return null;
  if (
    sessionQuery.isLoading ||
    !session ||
    characterQuery.isLoading ||
    profileQuery.isLoading ||
    characterTermsQuery.isLoading ||
    sessionTermsQuery.isLoading
  ) {
    return <PageQueryState mode="loading" message="고유명사를 불러오는 중입니다." />;
  }
  if (sessionQuery.isError || characterQuery.isError || !characterQuery.data) {
    return (
      <PageQueryState
        mode="error"
        message="세션 또는 캐릭터를 불러오지 못했습니다."
        onRetry={() => void sessionQuery.refetch()}
        isRetrying={sessionQuery.isFetching}
      />
    );
  }
  if (profileQuery.isError || !profileQuery.data) {
    return (
      <PageQueryState
        mode="error"
        message="프로필을 불러오지 못했습니다."
        onRetry={() => void profileQuery.refetch()}
        isRetrying={profileQuery.isFetching}
      />
    );
  }
  const characterId = session.characterId;
  const characterTerms = characterTermsQuery.data?.characterTermInfos ?? [];
  const sessionTerms = sessionTermsQuery.data?.sessionTermInfos ?? [];
  const saveSession = async (term: any) => {
    await termApi.storeSessionTerm(term);
    await sessionTermsQuery.refetch();
  };
  const saveCharacter = async (term: any) => {
    await termApi.storeCharacterTerm(term);
    await characterTermsQuery.refetch();
  };
  // Both lists, because a delete is character-scoped and removes the session rows for the same Korean
  // term too. Refetching only the character list would leave a deleted session mapping on screen.
  const refreshAfterDelete = async () => {
    await Promise.all([characterTermsQuery.refetch(), sessionTermsQuery.refetch()]);
  };
  return (
    <SessionTermPage
      characterTerms={characterTerms}
      sessionTerms={sessionTerms}
      canEditCharacterTerms={userId === characterQuery.data.characterInfo.userId}
      onSaveSessionTerm={saveSession}
      onSaveCharacterTerm={saveCharacter}
      sessionId={sessionId}
      characterId={characterId}
      onPreviewTermChange={termApi.previewTermChange}
      onApplyTermChange={termApi.applyTermChange}
      onCharacterTermsChanged={() => void refreshAfterDelete()}
    />
  );
}
