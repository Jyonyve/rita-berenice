// src/client/App.tsx
import { Routes, Route } from 'react-router';
import React, { Component, type ReactNode, lazy, Suspense } from 'react';
import { RootLayout, RouteLoadError } from './layout/RootLayout.jsx';
import { routeConstants } from './routeConstants.js';
import { getSuperTokensRoutesForReactRouterDom } from 'supertokens-auth-react/ui/index.js';
import { EmailPasswordPreBuiltUI } from 'supertokens-auth-react/recipe/emailpassword/prebuiltui.js';
import * as reactRouter from 'react-router';
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from './provider/ToastProvider.jsx';
import { setupApiClient } from './util/clientApiHelpers.js';
import { SessionAuth } from 'supertokens-auth-react/recipe/session/index.js';
import { MainLandingPage } from './page/MainLandingPage.jsx';
import { GlassButton } from './layout/component/glass/GlassButton.js';
import { Box, Typography } from '@mui/material';

function loadRoute<T>(promise: Promise<T>): Promise<T> {
  return promise.catch((cause: unknown) => {
    throw new RouteLoadError(cause);
  });
}

class RouteLoadBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(error: unknown) {
    if (!(error instanceof RouteLoadError)) throw error;
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Box role="alert" sx={{ minHeight: '100vh', display: 'grid', placeContent: 'center', gap: 2 }}>
        <Typography>Could not load this page.</Typography>
        <GlassButton onClick={() => window.location.reload()}>Retry</GlassButton>
      </Box>
    );
  }
}

const CharacterListPageLoader = lazy(() =>
  loadRoute(import('./page/character/CharacterListPageLoader.jsx')).then((m) => ({
    default: m.CharacterListPageLoader,
  })),
);
const CharacterPageLoader = lazy(() =>
  loadRoute(import('./page/character/CharacterPageLoader.jsx')).then((m) => ({ default: m.CharacterPageLoader })),
);
const ChatPageLoader = lazy(() =>
  loadRoute(import('./page/chat/ChatPageLoader.jsx')).then((m) => ({ default: m.ChatPageLoader })),
);
const EditCharacterPageLoader = lazy(() =>
  loadRoute(import('./page/character/EditCharacterPageLoader.jsx')).then((m) => ({
    default: m.EditCharacterPageLoader,
  })),
);
const NewCharacterPageLoader = lazy(() =>
  loadRoute(import('./page/character/NewCharacterPageLoader.jsx')).then((m) => ({ default: m.NewCharacterPageLoader })),
);
const NewChatPageLoader = lazy(() =>
  loadRoute(import('./page/chat/NewChatPageLoader.jsx')).then((m) => ({ default: m.NewChatPageLoader })),
);
const NotFoundPage = lazy(() =>
  loadRoute(import('./page/error/NotFoundPage.jsx')).then((m) => ({ default: m.NotFoundPage })),
);
const HistoryPageLoader = lazy(() =>
  loadRoute(import('./page/history/HistoryPageLoader.jsx')).then((m) => ({ default: m.HistoryPageLoader })),
);
const UserPageLoader = lazy(() =>
  loadRoute(import('./page/user/UserPageLoader.jsx')).then((m) => ({ default: m.UserPageLoader })),
);
const DocumentPage = lazy(() =>
  loadRoute(import('./page/document/DocumentPage.js')).then((m) => ({ default: m.DocumentPage })),
);
const TermManagerPageLoader = lazy(() =>
  loadRoute(import('./page/term/TermManagerPageLoader.jsx')).then((m) => ({ default: m.TermManagerPageLoader })),
);
import { useLanguage } from './provider/LanguageProvider.jsx';
import { useAuth } from './provider/AuthProvider.jsx';
import { useDocumentBatchApi } from './hook/api/useDocumentBatchApi.js';
import { LANG_KEYS } from '@rita-berenice/shared/config';
import { getLangText } from './util/translateUtils.js';
import { createDocumentBatchNoticeTracker } from './util/documentBatchNoticeUtils.js';

export function App() {
  const { CHARACTER, CHAT, USER, HISTORY, DOCUMENT, TERM } = routeConstants;
  const { addToast } = useToast();
  const { lang } = useLanguage();
  const { userId } = useAuth();
  const queryClient = useQueryClient();
  const batchesQuery = useDocumentBatchApi(userId ?? '', true);
  const [trackBatchNotices] = useState(() =>
    createDocumentBatchNoticeTracker({
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value),
    }),
  );
  const [hasMounted, setHasMounted] = useState(false);

  useEffect(() => {
    setHasMounted(true);
    setupApiClient(addToast); // 안전하게 주입
  }, [addToast]);

  useEffect(() => {
    const notices = trackBatchNotices(
      userId,
      batchesQuery.isSuccess ? batchesQuery.data.documentBatchInfos : undefined,
      batchesQuery.isFetchedAfterMount,
    );
    for (const notice of notices) {
      if (notice.status === 'completed') {
        addToast(getLangText(LANG_KEYS.DOCUMENT_BATCH_COMPLETED, lang), 'success', 5000);
        void queryClient.invalidateQueries({ queryKey: ['documents', 'list', userId, notice.sessionId] });
      } else if (notice.status === 'submission_unknown') {
        addToast(getLangText(LANG_KEYS.DOCUMENT_BATCH_SUBMISSION_UNKNOWN, lang), 'warning', 7000);
      } else if (notice.status === 'partial') {
        addToast(getLangText(LANG_KEYS.DOCUMENT_BATCH_PARTIAL, lang), 'warning', 6000);
        void queryClient.invalidateQueries({ queryKey: ['documents', 'list', userId, notice.sessionId] });
      } else {
        addToast(getLangText(LANG_KEYS.DOCUMENT_BATCH_FAILED, lang), 'error', 6000);
      }
    }
  }, [
    addToast,
    batchesQuery.data,
    batchesQuery.isSuccess,
    batchesQuery.isFetchedAfterMount,
    lang,
    queryClient,
    trackBatchNotices,
    userId,
  ]);

  return (
    <RouteLoadBoundary>
      <Suspense
        fallback={
          <Box role="status" sx={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }}>
            <Typography>Loading…</Typography>
          </Box>
        }
      >
        <Routes>
          <Route element={<RootLayout headerMode="site" />}>
            <Route index element={<MainLandingPage />} />
            {hasMounted && getSuperTokensRoutesForReactRouterDom(reactRouter, [EmailPasswordPreBuiltUI])}
            {/* User */}
            <Route
              path={`${USER}`}
              element={
                <SessionAuth>
                  <UserPageLoader />
                </SessionAuth>
              }
            />
            {/* character  */}
            <Route
              path={`${CHARACTER}`}
              element={
                <SessionAuth>
                  <CharacterListPageLoader />
                </SessionAuth>
              }
            />
            <Route
              path={`${CHARACTER}/new`}
              element={
                <SessionAuth>
                  <NewCharacterPageLoader />
                </SessionAuth>
              }
            />
            <Route
              path={`${CHARACTER}/:characterId`}
              element={
                <SessionAuth>
                  <CharacterPageLoader />
                </SessionAuth>
              }
            />
            <Route
              path={`${CHARACTER}/new`}
              element={
                <SessionAuth>
                  <NewCharacterPageLoader />
                </SessionAuth>
              }
            />
            <Route
              path={`${CHARACTER}/edit/:characterId`}
              element={
                <SessionAuth>
                  <EditCharacterPageLoader />
                </SessionAuth>
              }
            />
            {/* character history */}
            <Route
              path={`${HISTORY}/:historyId`}
              element={
                <SessionAuth>
                  <HistoryPageLoader />
                </SessionAuth>
              }
            />
            {/* chat */}
            <Route
              path={`${CHAT}`}
              element={
                <SessionAuth>
                  <NewChatPageLoader />
                </SessionAuth>
              }
            />
            {/* Fallback route for any path that doesn't match */}
            <Route path="*" element={<NotFoundPage />} />
          </Route>
          <Route element={<RootLayout headerMode="session" />}>
            <Route
              path={`${CHAT}/:sessionId`}
              element={
                <SessionAuth>
                  <ChatPageLoader />
                </SessionAuth>
              }
            />
            <Route
              path={`${TERM}/:characterId`}
              element={
                <SessionAuth>
                  <TermManagerPageLoader />
                </SessionAuth>
              }
            />
            <Route
              path={`${DOCUMENT}/:sessionId`}
              element={
                <SessionAuth>
                  <DocumentPage />
                </SessionAuth>
              }
            />
          </Route>
        </Routes>
      </Suspense>
    </RouteLoadBoundary>
  );
}
