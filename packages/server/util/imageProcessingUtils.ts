import { createHash } from 'node:crypto';
// server/util/imageProcessor.ts
// sharp 0.35 ships dual ESM/CJS type definitions without the legacy `export =`
// namespace, so the processor type is imported as a named type instead of `sharp.Sharp`.
import sharp, { type Sharp } from 'sharp';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import {
  LIMIT_5MB,
  RUNTIME_CHARACTER_IMAGE_DIR,
  RUNTIME_PROFILE_IMAGE_DIR,
  RUNTIME_USER_IMAGE_DIR,
  SUPPORTED_IMAGE_EXTENSIONS,
  SUPPORTED_IMAGE_MIMETYPES,
  IMAGE_PROCESSING_CONFIG,
  ASPECT_RATIO_STRINGS,
  getDeletionFormats,
  getUnsupportedImageError,
  ImageFormat,
} from '@rita-berenice/shared/config';
import { withDatabaseJobLock } from '../db/postgresClient.js';
import { flowLogger } from './jsonlLogger.js';
import {
  appendImageAssetVersion,
  deleteImageAsset,
  listPortraitVersions,
  portraitManifestPath,
  readActivePortrait,
  getLoreImageStorageDir,
  getUserImageStorageDir,
  isObjectImageStorageConfigured,
  putImageAsset,
} from './imageStorageUtils.js';

// ==================== Types ====================
export interface CropConfig {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ImageProcessOptions {
  outputSize?: { width: number; height: number };
  format: ImageFormat;
  crop?: CropConfig;
  aspectRatio?: string;
}

// ==================== Multer Setup ====================
const storage = multer.memoryStorage();

const createImageUpload = (maxFileSize: number = LIMIT_5MB) => {
  return multer({
    storage,
    limits: { fileSize: maxFileSize },
    fileFilter: (req, file, cb) => {
      const mimetypeValid = SUPPORTED_IMAGE_MIMETYPES.includes(file.mimetype);
      const extensionValid = file.originalname
        ? SUPPORTED_IMAGE_EXTENSIONS.includes(path.extname(file.originalname).toLowerCase())
        : false;

      if (mimetypeValid || extensionValid) {
        cb(null, true);
      } else {
        cb(new Error(getUnsupportedImageError()));
      }
    },
  });
};

export const imageUpload = createImageUpload();
export const avatarUpload = createImageUpload(LIMIT_5MB);
export const characterUpload = createImageUpload(LIMIT_5MB);
export const profileUpload = createImageUpload(LIMIT_5MB);

// ==================== Helper Functions ====================
/**
 * Creates directory if it doesn't exist
 */
export const ensureDirectoryExists = (directoryPath: string): void => {
  if (!fs.existsSync(directoryPath)) {
    fs.mkdirSync(directoryPath, { recursive: true });
    flowLogger.info('imageProcessingUtils', 'directory.created', { directoryPath });
  }
};

/**
 * Applies lossless/maximum-quality format settings.
 * New runtime images use lossless WebP because it encodes much faster than lossless AVIF.
 */
const applyFormat = (processor: Sharp, format: ImageFormat): Sharp => {
  switch (format) {
    case 'webp':
      return processor.webp({ lossless: true });
    case 'avif':
      return processor.avif({ lossless: true });
    case 'jpeg':
      return processor.jpeg({ quality: 100 });
    case 'png':
      return processor.png({ compressionLevel: 0 });
    default:
      return processor.webp({ lossless: true });
  }
};

/**
 * Calculates dimensions based on aspect ratio string (e.g., "5/7")
 */
const calculateAspectRatioDimensions = (aspectRatio: string, baseSize: number): { width: number; height: number } => {
  const [widthRatio, heightRatio] = aspectRatio.split('/').map((num) => parseFloat(num.trim()));

  if (widthRatio >= heightRatio) {
    const width = baseSize;
    const height = Math.round(baseSize * (heightRatio / widthRatio));
    return { width, height };
  } else {
    const height = baseSize;
    const width = Math.round(baseSize * (widthRatio / heightRatio));
    return { width, height };
  }
};

// ==================== Image Processing Functions ====================
/**
 * Processes user avatar image
 * - Client sends already cropped WebP from canvas
 * - Server resizes to 512x512 and converts to lossless WebP
 */
export const processUserAvatar = async (
  buffer: Buffer,
  userId: string,
  options: Partial<ImageProcessOptions> = {},
): Promise<string> => {
  // Use shared config
  const config: ImageProcessOptions = {
    format: IMAGE_PROCESSING_CONFIG.USER_AVATAR.format,
    outputSize: IMAGE_PROCESSING_CONFIG.USER_AVATAR.dimensions,
    ...options,
  };

  const fileName = `image.${config.format}`;
  const runtimePath = `${RUNTIME_USER_IMAGE_DIR}/${userId}/${fileName}`;

  let processor = sharp(buffer);

  // Client already cropped the image, just resize to final dimensions
  processor = processor.resize(config.outputSize!.width, config.outputSize!.height, {
    fit: 'cover',
    position: 'center',
  });

  // Apply lossless WebP format
  processor = applyFormat(processor, config.format);

  const version = await putImageAsset(runtimePath, await processor.toBuffer());
  return appendImageAssetVersion(runtimePath, version);
};

const getPortraitExtension = async (buffer: Buffer): Promise<string> => {
  const image = sharp(buffer, { failOn: 'warning' });
  const metadata = await image.metadata();
  const format = metadata.format === 'heif' && metadata.compression === 'av1' ? 'avif' : metadata.format;
  const extension = `.${format}`;
  if (!SUPPORTED_IMAGE_EXTENSIONS.includes(extension)) throw new Error(getUnsupportedImageError());

  // Decode to validate the pixel data. Store the original bytes below.
  await image.stats();
  return extension;
};

const originalPortraitPaths = (assetBase: string) =>
  SUPPORTED_IMAGE_EXTENSIONS.map((extension) => `${assetBase}_original${extension}`);

// Generation files are invisible to discovery until the manifest is atomically replaced.
const replacePortraitAssets = async (
  assetBase: string,
  portrait: Buffer,
  extension: string,
  avatar?: Buffer,
): Promise<{ portraitPath: string; avatarPath?: string }> => {
  const digest = createHash('sha256').update(portrait).digest('hex');
  const avatarDigest = avatar && createHash('sha256').update(avatar).digest('hex');
  const version = createHash('sha256')
    .update(digest + (avatarDigest ?? ''))
    .digest('hex');
  const generation = `${assetBase}_version_${version}`;
  const portraitPath = `${generation}_original${extension}`;
  const previous = await readActivePortrait(assetBase);
  const avatarPath = avatar ? `${generation}_a.webp` : undefined;

  await putImageAsset(portraitPath, portrait);
  if (avatarPath && avatar) await putImageAsset(avatarPath, avatar);
  await putImageAsset(
    portraitManifestPath(assetBase),
    Buffer.from(
      JSON.stringify({
        portrait: path.posix.basename(portraitPath),
        avatar: avatarPath ? path.posix.basename(avatarPath) : previous?.avatar,
      }),
    ),
    'application/json',
  );

  return { portraitPath, avatarPath };
};

const portraitWrites = new Map<string, Promise<unknown>>();

const serializePortraitWrite = async <T>(key: string, write: () => Promise<T>): Promise<T> => {
  if (isObjectImageStorageConfigured()) return withDatabaseJobLock(`portrait:${key}`, write);

  const previous = portraitWrites.get(key);
  const current = previous ? previous.catch(() => undefined).then(write) : write();
  portraitWrites.set(key, current);
  try {
    return await current;
  } finally {
    if (portraitWrites.get(key) === current) portraitWrites.delete(key);
  }
};

export const processCharacterImage = async (buffer: Buffer, characterId: string, emotionKey: number): Promise<string> =>
  serializePortraitWrite(`character:${characterId}:${emotionKey}`, async () => {
    // Previous single-portrait transform:
    // const { width, height } = IMAGE_PROCESSING_CONFIG.CHARACTER_PORTRAIT.dimensions;
    // const processor = sharp(buffer).resize(width, height, { fit: 'cover', position: 'center' });
    // const output = await applyFormat(processor, IMAGE_PROCESSING_CONFIG.CHARACTER_PORTRAIT.format).toBuffer();
    const extension = await getPortraitExtension(buffer);
    const assetBase = `${RUNTIME_CHARACTER_IMAGE_DIR}/${characterId}/${characterId}_${emotionKey}`;
    return (await replacePortraitAssets(assetBase, buffer, extension)).portraitPath;
  });

/** Processes and replaces a full portrait and its required square avatar as one asset pair. */
const writeCharacterImagePair = async (
  portraitBuffer: Buffer,
  avatarBuffer: Buffer,
  characterId: string,
  emotionKey: number,
): Promise<{ portraitPath: string; avatarPath: string }> => {
  // Previous portrait transform:
  // const portraitConfig = IMAGE_PROCESSING_CONFIG.CHARACTER_PORTRAIT;
  // const { width, height } = portraitConfig.dimensions;
  // const portraitOutput = await applyFormat(
  //   sharp(portraitBuffer).resize(width, height, { fit: 'cover', position: 'center' }),
  //   portraitConfig.format,
  // ).toBuffer();
  const avatarConfig = IMAGE_PROCESSING_CONFIG.CHARACTER_AVATAR;

  const extension = await getPortraitExtension(portraitBuffer);
  const portraitAssetBase = `${RUNTIME_CHARACTER_IMAGE_DIR}/${characterId}/${characterId}_${emotionKey}`;

  const avatarOutput = await applyFormat(
    sharp(avatarBuffer).resize(avatarConfig.dimensions.width, avatarConfig.dimensions.height, {
      fit: 'cover',
      position: 'center',
    }),
    avatarConfig.format,
  ).toBuffer();

  const { portraitPath, avatarPath } = await replacePortraitAssets(
    portraitAssetBase,
    portraitBuffer,
    extension,
    avatarOutput,
  );
  return { portraitPath, avatarPath: avatarPath! };
};

export const processCharacterImagePair = async (
  portraitBuffer: Buffer,
  avatarBuffer: Buffer,
  characterId: string,
  emotionKey: number,
): Promise<{ portraitPath: string; avatarPath: string }> =>
  serializePortraitWrite(`character:${characterId}:${emotionKey}`, () =>
    writeCharacterImagePair(portraitBuffer, avatarBuffer, characterId, emotionKey),
  );

/** Processes and replaces a session profile portrait and avatar as one asset pair. */
const writeProfileImagePair = async (
  portraitBuffer: Buffer,
  avatarBuffer: Buffer,
  profileId: string,
): Promise<{ portraitPath: string; avatarPath: string }> => {
  // Previous portrait transform:
  // const portraitConfig = IMAGE_PROCESSING_CONFIG.PROFILE_PORTRAIT;
  // const { width, height } = portraitConfig.dimensions;
  // const portraitOutput = await applyFormat(
  //   sharp(portraitBuffer).resize(width, height, { fit: 'cover', position: 'center' }),
  //   portraitConfig.format,
  // ).toBuffer();
  const avatarConfig = IMAGE_PROCESSING_CONFIG.PROFILE_AVATAR;

  // Match character asset naming. The current single pair is Neutral (emotion key 0).
  const extension = await getPortraitExtension(portraitBuffer);
  const portraitAssetBase = `${RUNTIME_PROFILE_IMAGE_DIR}/${profileId}/${profileId}_0`;

  const avatarOutput = await applyFormat(
    sharp(avatarBuffer).resize(avatarConfig.dimensions.width, avatarConfig.dimensions.height, {
      fit: 'cover',
      position: 'center',
    }),
    avatarConfig.format,
  ).toBuffer();

  const { portraitPath, avatarPath } = await replacePortraitAssets(
    portraitAssetBase,
    portraitBuffer,
    extension,
    avatarOutput,
  );
  return { portraitPath, avatarPath: avatarPath! };
};

export const processProfileImagePair = async (
  portraitBuffer: Buffer,
  avatarBuffer: Buffer,
  profileId: string,
): Promise<{ portraitPath: string; avatarPath: string }> =>
  serializePortraitWrite(`profile:${profileId}`, () => writeProfileImagePair(portraitBuffer, avatarBuffer, profileId));

/**
 * Processes lore image
 * - Client sends already cropped WebP from canvas
 * - Server converts to the runtime format without resizing the selected crop
 */
export const processLoreImage = async (
  buffer: Buffer,
  loreId: string,
  options: Partial<ImageProcessOptions> = {},
): Promise<string> => {
  // Use shared config
  const config: ImageProcessOptions = {
    format: IMAGE_PROCESSING_CONFIG.LORE_IMAGE.format,
    aspectRatio: ASPECT_RATIO_STRINGS.LORE,
    ...options,
  };

  const uploadDir = getLoreImageStorageDir(loreId);
  ensureDirectoryExists(uploadDir);

  const fileName = `${loreId}_lore.${config.format}`;
  const filePath = path.join(uploadDir, fileName);

  let processor = sharp(buffer);

  if (config.aspectRatio) {
    const dimensions = calculateAspectRatioDimensions(config.aspectRatio, IMAGE_PROCESSING_CONFIG.LORE_IMAGE.baseSize);
    processor = processor.resize(dimensions.width, dimensions.height, {
      fit: 'cover',
      position: 'center',
    });
  }

  processor = applyFormat(processor, config.format);
  if (isObjectImageStorageConfigured()) {
    await putImageAsset(`${RUNTIME_CHARACTER_IMAGE_DIR}/lore/${loreId}/${fileName}`, await processor.toBuffer());
  } else {
    await processor.toFile(filePath);
  }

  return `${RUNTIME_CHARACTER_IMAGE_DIR}/lore/${loreId}/${fileName}`;
};

// ==================== Deletion Functions ====================
/**
 * Deletes user avatar files
 * Checks current format first, then legacy formats for backward compatibility
 */
export const deleteUserAvatar = async (userId: string): Promise<void> => {
  const currentFormat = IMAGE_PROCESSING_CONFIG.USER_AVATAR.format;
  const formats = getDeletionFormats(currentFormat);

  for (const format of formats) {
    await deleteImageAsset(`${RUNTIME_USER_IMAGE_DIR}/${userId}/image.${format}`);
  }
  flowLogger.info('imageProcessingUtils', 'avatar.deleted', { userId });
};

/**
 * Deletes character portrait files
 * Checks current format first, then legacy formats for backward compatibility
 */
export const deleteCharacterImage = async (characterId: string, emotionKey: number): Promise<void> =>
  serializePortraitWrite(`character:${characterId}:${emotionKey}`, async () => {
    const currentFormat = IMAGE_PROCESSING_CONFIG.CHARACTER_PORTRAIT.format;
    const formats = getDeletionFormats(currentFormat);

    const assetBase = `${RUNTIME_CHARACTER_IMAGE_DIR}/${characterId}/${characterId}_${emotionKey}`;
    for (const runtimePath of originalPortraitPaths(assetBase)) await deleteImageAsset(runtimePath);
    for (const suffix of ['', '_a']) {
      for (const format of formats) {
        await deleteImageAsset(
          `${RUNTIME_CHARACTER_IMAGE_DIR}/${characterId}/${characterId}_${emotionKey}${suffix}.${format}`,
        );
      }
    }
    await deleteImageAsset(portraitManifestPath(assetBase));
    for (const runtimePath of await listPortraitVersions(assetBase)) await deleteImageAsset(runtimePath);
    flowLogger.info('imageProcessingUtils', 'characterImage.deleted', { characterId, emotionKey });
  });

/**
 * Deletes lore image files
 * Checks current format first, then legacy formats for backward compatibility
 */
export const deleteLoreImage = async (loreId: string): Promise<void> => {
  const currentFormat = IMAGE_PROCESSING_CONFIG.LORE_IMAGE.format;
  const formats = getDeletionFormats(currentFormat);

  for (const format of formats) {
    await deleteImageAsset(`${RUNTIME_CHARACTER_IMAGE_DIR}/lore/${loreId}/${loreId}_lore.${format}`);
  }
  flowLogger.info('imageProcessingUtils', 'loreImage.deleted', { loreId });
};
