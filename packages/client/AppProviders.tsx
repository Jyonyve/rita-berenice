// src/client/context/AppProviders.tsx

import React, { FC, ReactNode, useMemo, useEffect } from 'react';
import { SuperTokensWrapper } from 'supertokens-auth-react';
import { useSessionContext } from 'supertokens-auth-react/recipe/session/index.js';
import { Box, CssBaseline, ThemeProvider } from '@mui/material';
import { CacheProvider, EmotionCache } from '@emotion/react';
import { ToastProvider } from './provider/ToastProvider.jsx';
import { ColorModeProvider, useColorMode } from './provider/ColorModeProvider.jsx';
import { AuthProvider } from './provider/AuthProvider.jsx';
import { LanguageProvider } from './provider/LanguageProvider.jsx';
import { getTheme } from './style/globalStyle.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Define the props for our provider component
interface AppProvidersProps {
  children: ReactNode;
  emotionCache: EmotionCache; // This prop makes the component reusable
}

// Helper component to bridge ColorModeContext to ThemeProvider
const ThemedAppContent: FC<{ children: ReactNode }> = ({ children }) => {
  const { mode } = useColorMode();
  const theme = useMemo(() => getTheme(mode), [mode]);

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      {children}
    </ThemeProvider>
  );
};

const initQueryClient = () => {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60 * 1000, // 1분
        refetchOnWindowFocus: false,
      },
      mutations: {},
    },
  });
};

// A new authenticated identity gets a fresh query client and component tree. The
// old client's late requests and mutation callbacks cannot populate the new account.
const SessionQueryProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const session = useSessionContext();
  const identity = session.loading
    ? 'loading'
    : session.doesSessionExist
      ? `${session.userId}:${session.accessTokenPayload?.ritaUserId ?? ''}`
      : 'anonymous';
  const queryClient = useMemo(initQueryClient, [identity]);
  useEffect(
    () => () => {
      void queryClient.cancelQueries();
      queryClient.clear();
    },
    [queryClient],
  );
  return (
    <QueryClientProvider key={identity} client={queryClient}>
      {children}
    </QueryClientProvider>
  );
};

// This is the main provider component you will export and use.
export const AppProviders: FC<AppProvidersProps> = ({ children, emotionCache }) => {
  return (
    <React.StrictMode>
      <SuperTokensWrapper>
        <SessionQueryProvider>
          <AuthProvider>
            <CacheProvider value={emotionCache}>
              <LanguageProvider>
                <ColorModeProvider>
                  <ToastProvider>
                    <ThemedAppContent>{children}</ThemedAppContent>
                  </ToastProvider>
                </ColorModeProvider>
              </LanguageProvider>
            </CacheProvider>
          </AuthProvider>
        </SessionQueryProvider>
      </SuperTokensWrapper>
    </React.StrictMode>
  );
};
