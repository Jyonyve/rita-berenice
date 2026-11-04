import type { SxProps, Theme } from '@mui/material';

/**
 * Image-viewer paper overrides for the portrait lightbox.
 *
 * The viewer shows only the portrait over the shared blurred dialog backdrop, so the
 * image-viewer-specific Dialog paper drops its surface entirely: no fill, no background
 * image, no shadow, and no inset padding. That removes the visible paper rectangle and its
 * side gutters in both color modes. The common Dialog/Menu/Popover surfaces and the shared
 * backdrop blur are untouched. Centering, image sizing, overflow, and the close control stay
 * as they were.
 */
export const getImageViewerPaperSx = (_theme: Theme): SxProps<Theme> => ({
  backgroundColor: 'transparent',
  backgroundImage: 'none',
  boxShadow: 'none',
  maxWidth: 'unset',
  maxHeight: '90vh',
  overflow: 'visible',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  p: 0,
});
