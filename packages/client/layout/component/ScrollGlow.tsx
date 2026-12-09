// src/client/layout/ScrollGlow.tsx
import React, { FC } from 'react';
import { Box, useTheme, alpha } from '@mui/material';

interface ScrollGlowProps {
  showTop: boolean;
  showBottom: boolean;
  isScrolling: boolean;
  shouldUseMobileLayout: boolean;
}

/** Renders a narrow light beam over the chat edge while its content scrolls. */
export const ScrollGlow: FC<ScrollGlowProps> = ({ showTop, showBottom, isScrolling, shouldUseMobileLayout }) => {
  const theme = useTheme();
  const glowHeight = theme.spacing(12);
  const beam = (direction: 'to bottom' | 'to top') =>
    `linear-gradient(${direction}, ${alpha(theme.palette.common.white, 0.75)} 0%, ${alpha(theme.palette.common.white, 0.75)} 0.5%, ${alpha(theme.palette.primary.light, 0.37)} 8%, ${alpha(theme.palette.primary.main, 0.105)} 23%, ${alpha(theme.palette.primary.main, 0.035)} 44%, transparent 64%)`;

  return (
    <Box
      sx={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 2,
        pointerEvents: 'none',
        '--top-glow-opacity': showTop && isScrolling ? 1 : 0,
        '--bottom-glow-opacity': showBottom && isScrolling ? 1 : 0,

        '&::before, &::after': {
          content: '""',
          position: 'absolute',
          left: 0,
          right: 0,
          height: glowHeight,
          marginX: shouldUseMobileLayout ? 0 : theme.spacing(1),
          transition: 'opacity 0.3s ease-out',
          mixBlendMode: 'screen',
        },

        '&::before': {
          top: 0,
          background: beam('to bottom'),
          opacity: 'var(--top-glow-opacity)',
        },

        '&::after': {
          bottom: 0,
          background: beam('to top'),
          opacity: 'var(--bottom-glow-opacity)',
        },

        '@media (prefers-reduced-motion: reduce)': {
          '&::before, &::after': {
            transition: 'none',
          },
        },
      }}
    />
  );
};
