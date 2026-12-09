export const stickyPadding = { xs: 1, sm: 2, md: 3 };
export const mainPadding = { xs: 1, md: 2 };
export const containerPadding = 2;
export const innerPadding = 1;
export const containerSpacing = 3;
export const innerSpacing = 2;

export const landscapeLayout = {
  mediaQuery: '@media (orientation: landscape)',
  gridSpacing: containerSpacing / 2,
  chatColumnSpacing: 0.5,
  cardContentPadding: 1,
  cardContentBottomPadding: 1.5,
  portraitColumnPercent: 40,
  contentColumnPercent: 60,
} as const;

export const getLandscapeGridSpacingSx = (spacing: number) => ({
  [landscapeLayout.mediaQuery]: {
    '--Grid-rowSpacing': (theme: { spacing: (value: number) => string }) => theme.spacing(spacing),
    '--Grid-columnSpacing': (theme: { spacing: (value: number) => string }) => theme.spacing(spacing),
  },
});

export const getLandscapeColumnSx = (percent: number, sx: Record<string, unknown> = {}) => ({
  [landscapeLayout.mediaQuery]: { flexBasis: `${percent}%`, maxWidth: `${percent}%`, ...sx },
});
