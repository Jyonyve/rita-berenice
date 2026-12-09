import assert from 'node:assert/strict';
import test from 'node:test';
import { ASPECT_RATIOS } from '@rita-berenice/shared/config';
import { IMAGE_PROCESSING_CONFIG } from '@rita-berenice/shared/config';
import { getCharacterCropAspect, getCharacterCropOutputSize } from './characterImageCrop.js';

test('avatar crop keeps its square aspect and fixed output dimensions', () => {
  assert.equal(getCharacterCropAspect(), ASPECT_RATIOS.USER);
  assert.deepEqual(getCharacterCropOutputSize(), IMAGE_PROCESSING_CONFIG.CHARACTER_AVATAR.dimensions);
});
