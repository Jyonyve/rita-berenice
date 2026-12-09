// src/styles/theme.ts

import { alpha, createTheme, Theme, type Components } from '@mui/material/styles';
import { typography } from './typography.js';
import { darkPalette, lightPalette } from './colors.js';
import { chatStyles } from './chatStyles.ts';

// --- THEME CREATION ---

// Portalled overlay surfaces (dialogs, menus, selects) derive their paper background from
// `theme.palette.background.paper`, which this app keeps semi-transparent for its in-flow
// backdrop-blurred glass surfaces. A portalled paper has no matching blur behind it, so the
// page beneath it bleeds through. Keep the palette's own paper RGB and glass translucency,
// but raise the opacity and add a modest shared blur so the surface stays readable in both
// color modes without turning solid.
//
// The frost lives on the viewport-sized dialog backdrop instead of the dialog paper. The
// paper's size changes dramatically between the near-full-screen mobile layout and the
// max-width desktop layout, so a paper blur made the perceived surface weight depend on the
// breakpoint. A single backdrop blur is breakpoint-independent, so mobile and desktop share
// one blur behavior. Menus and popovers have no backdrop, so their papers keep the frost.
export const overlaySurfaceBlur = 'blur(6px)';
export const overlaySurfaceOpacity = (mode: 'light' | 'dark') => (mode === 'dark' ? 0.72 : 0.82);

/** Translucent palette-tinted fill shared by every portalled overlay paper. */
export const getOverlaySurfaceFill = (theme: Theme, mode: 'light' | 'dark') => ({
  backgroundColor: alpha(theme.palette.background.paper, overlaySurfaceOpacity(mode)),
  backgroundImage: 'none',
});

/** Frosted veil for the viewport-sized dialog backdrop. */
export const getOverlayBackdrop = () => ({
  backdropFilter: overlaySurfaceBlur,
  WebkitBackdropFilter: overlaySurfaceBlur,
});

/** Menu and popover papers have no backdrop, so they carry the frost themselves. */
export const getOverlaySurfacePaper = (theme: Theme, mode: 'light' | 'dark') => ({
  ...getOverlaySurfaceFill(theme, mode),
  ...getOverlayBackdrop(),
});

/** Dialog paper keeps the shared fill only; the backdrop carries the frost. */
export const getDialogPaperSurface = (theme: Theme, mode: 'light' | 'dark') => getOverlaySurfaceFill(theme, mode);

export const getGlobalScrollbarStyles = (theme: Theme) => ({
  '*': {
    scrollbarWidth: 'thin',
    scrollbarColor: `${alpha(theme.palette.text.primary, 0.28)} transparent`,
    '&::-webkit-scrollbar': { width: 6, height: 6 },
    '&::-webkit-scrollbar-track': { backgroundColor: 'transparent' },
    '&::-webkit-scrollbar-thumb': {
      backgroundColor: alpha(theme.palette.text.primary, 0.22),
      borderRadius: 999,
      border: '1px solid transparent',
      backgroundClip: 'padding-box',
    },
    '&:hover::-webkit-scrollbar-thumb': { backgroundColor: alpha(theme.palette.text.primary, 0.38) },
    '&::-webkit-scrollbar-thumb:active': { backgroundColor: alpha(theme.palette.text.primary, 0.52) },
    '&::-webkit-scrollbar-corner': { backgroundColor: 'transparent' },
  },
});

const mobileEditingInputStyle = {
  '@media (pointer: coarse)': { fontSize: 'max(16px, 1em, 1rem)' },
};

export const getTheme = (mode: 'light' | 'dark') => {
  const theme = createTheme({
    palette: { mode, ...(mode === 'dark' ? darkPalette : lightPalette) },
    typography,
    transitions: {
      duration: {
        shortest: 150,
        shorter: 200,
        short: 250,
        standard: 300,
        complex: 375,
        enteringScreen: 225,
        leavingScreen: 195,
      },
    },
  });

  return createTheme(theme, {
    components: {
      MuiTextField: {
        defaultProps: { size: 'small', variant: 'outlined' },
        styleOverrides: {
          root: {
            '& .MuiInputBase-input': {
              fontSize: theme.typography.body2.fontSize,
              ...mobileEditingInputStyle,
            },
            '& .MuiInputBase-input::placeholder': {
              fontSize: theme.typography.body2.fontSize,
              opacity: 0.7,
            },

            // MUI 충돌로 TextField 크기조정 제외
            // '& .MuiInputBase-root.MuiInputBase-multiline textarea': {
            // 	resize: 'vertical',
            // 	// Use !important to override inline styles

            // 	// On mobile, disable resizing
            // 	[theme.breakpoints.down('md')]: { resize: 'none' },
            // },
          },
        },
      },
      MuiInputBase: { styleOverrides: { input: mobileEditingInputStyle } },
      MuiFormControl: { defaultProps: { size: 'small' } },
      MuiSelect: { styleOverrides: { select: { fontSize: theme.typography.body2.fontSize } } },
      MuiMenuItem: { styleOverrides: { root: { fontSize: theme.typography.body2.fontSize } } },
      MuiAutocomplete: {
        styleOverrides: {
          input: { fontSize: theme.typography.body2.fontSize, ...mobileEditingInputStyle },
          option: { fontSize: theme.typography.body2.fontSize },
        },
      },
      MuiInputLabel: {
        styleOverrides: {
          root: { fontSize: theme.typography.body2.fontSize },
          shrink: { fontSize: theme.typography.body2.fontSize },
        },
      },
      MuiDialog: {
        styleOverrides: {
          paper: getDialogPaperSurface(theme, mode),
          backdrop: getOverlayBackdrop(),
        } as unknown as Components['MuiDialog'] extends { styleOverrides?: infer T } ? T : never,
      },
      MuiMenu: {
        styleOverrides: {
          paper: getOverlaySurfacePaper(theme, mode),
        },
      },
      MuiPopover: {
        styleOverrides: {
          paper: getOverlaySurfacePaper(theme, mode),
        },
      },
      MuiCssBaseline: {
        styleOverrides: {
          ...getGlobalScrollbarStyles(theme),
          // --- BASE & BOX-SIZING ---
          '*, *::before, *::after': {
            boxSizing: 'border-box',
            // Add smooth transitions to all elements
            transition: 'background-color 0.3s ease, color 0.3s ease, border-color 0.3s ease',
          },
          '@media (prefers-reduced-motion: reduce)': {
            '*, *::before, *::after': {
              animationDuration: '0.01ms !important',
              animationIterationCount: '1 !important',
              transitionDuration: '0.01ms !important',
              scrollBehavior: 'auto !important',
            },
          },
          '@media (pointer: coarse)': {
            ':where(input:not([type]):not(:disabled):not([readonly]), input:is([type="text"], [type="search"], [type="tel"], [type="url"], [type="email"], [type="number"], [type="password"]):not(:disabled):not([readonly]), textarea:not(:disabled):not([readonly]), select:not(:disabled), [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"])':
              {
                fontSize: 'max(16px, 1em, 1rem)',
              },
          },
          html: { height: '100%', margin: 0, padding: 0 },
          body: {
            height: '100%',
            margin: 0,
            padding: 0,
            backgroundColor: theme.palette.mode === 'dark' ? '#1a1a1a' : theme.palette.background.default,
            // Chat entries sit directly on the character portrait in book mode, so they
            // carry a drop shadow instead of a backdrop blur. Dark mode needs a much
            // heavier shadow: light text over a photo has far less inherent contrast.
            '--chat-text-shadow':
              theme.palette.mode === 'dark'
                ? '0 1px 3px rgba(0, 0, 0, 0.85), 0 0 10px rgba(0, 0, 0, 0.55)'
                : '0 1px 2px rgba(255, 255, 255, 0.75), 0 1px 3px rgba(0, 0, 0, 0.22)',
            // Smooth background transition
            transition: 'background-color 0.3s ease',
          },
          '#root': { height: '100%' },
          "[role='button']": { cursor: 'pointer' },

          // --- MAIN CONTENT AREA STYLE ---
          main: {
            // Apply padding here. This creates the permanent 16px gap that
            // will always be visible around the scrolling .paper.
            padding: theme.spacing(2),
            [theme.breakpoints.down('md')]: { padding: 0 },
            '@media (orientation: landscape) and (min-width: 900px)': { padding: theme.spacing(1) },

            // Hide the scrollbar visuals on the main element itself
            '&::-webkit-scrollbar': { display: 'none' },
            msOverflowStyle: 'none', // IE and Edge
            scrollbarWidth: 'none', // Firefox
          },

          // --- REVISED GLOBAL PAGE CONTAINER STYLE ---
          '.paper': {
            width: '100%',
            minHeight: '100%',
            padding: theme.spacing(2),
            '@media (orientation: landscape)': { padding: theme.spacing(1) },
            overflow: 'visible',
            display: 'flex',
            flexDirection: 'column',
            position: 'relative',
          },

          '.hide-scrollbar::-webkit-scrollbar': { display: 'none' },
          '.hide-scrollbar': {
            msOverflowStyle: 'none', // Correct: camelCase for -ms-overflow-style
            scrollbarWidth: 'none', // Correct: camelCase for scrollbar-width
          },

          // --- CHAT COMPONENT STYLES ---
          ...chatStyles,
        },
      },
    },
  });
};
