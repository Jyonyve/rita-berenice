// src/components/ui/GlassCard.tsx

import React, { useState, Children, cloneElement, isValidElement, FC } from 'react';
import { Card, styled, PaperProps, CardContent, CardContentProps } from '@mui/material';
import { getGlassEffect } from '../../../style/glassEffect.js';
import { HoverContext } from '../index.js';
import { landscapeLayout } from '../../../style/padding.js';

interface StyledGlassContainerProps {
  noGlow?: boolean;
}

const StyledGlassContainer = styled(Card, {
  shouldForwardProp: (prop) => prop !== 'noGlow',
})<StyledGlassContainerProps>(({ theme, noGlow = false }) => ({
  ...getGlassEffect(theme.palette.mode, { noGlow }),
  backgroundColor: 'transparent',
  borderRadius: Number(theme.shape.borderRadius) * 2,
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
}));

interface GlassCardProps extends PaperProps {
  contentProps?: CardContentProps;
  noGlow?: boolean;
  compactLandscapeContent?: boolean;
}

export const GlassCard: FC<GlassCardProps> = ({
  children,
  sx,
  contentProps,
  noGlow,
  compactLandscapeContent,
  ...rest
}) => {
  // This internal state management is perfectly correct.
  const [isHovering, setIsHovering] = useState(false);
  const contentSx = contentProps?.sx;
  const cardContentSx = [
    ...(compactLandscapeContent
      ? [
          {
            [landscapeLayout.mediaQuery]: {
              px: landscapeLayout.cardContentPadding,
              py: landscapeLayout.cardContentPadding,
              '&:last-child': { pb: landscapeLayout.cardContentBottomPadding },
            },
          },
        ]
      : []),
    ...(Array.isArray(contentSx) ? contentSx : contentSx ? [contentSx] : []),
  ];

  return (
    <StyledGlassContainer
      noGlow={noGlow}
      elevation={4}
      {...rest}
      onMouseEnter={() => setIsHovering(true)}
      onMouseLeave={() => setIsHovering(false)}
      sx={sx}
    >
      <HoverContext.Provider value={isHovering}>
        <CardContent {...contentProps} sx={cardContentSx}>
          {children}
        </CardContent>
      </HoverContext.Provider>
    </StyledGlassContainer>
  );
};
