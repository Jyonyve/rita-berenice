import { ASPECT_RATIOS, IMAGE_PROCESSING_CONFIG } from '@rita-berenice/shared/config';

// Previous portrait canvas settings:
// aspect = ASPECT_RATIOS.CHARACTER;
// outputSize = IMAGE_PROCESSING_CONFIG.CHARACTER_PORTRAIT.dimensions;

export const getCharacterCropAspect = (): number => ASPECT_RATIOS.USER;

export const getCharacterCropOutputSize = (): { width: number; height: number } =>
  IMAGE_PROCESSING_CONFIG.CHARACTER_AVATAR.dimensions;
