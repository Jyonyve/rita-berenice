import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import { processCharacterImagePair, processProfileImagePair, processUserAvatar } from './imageProcessingUtils.js';
import {
  getCharacterImageStorageDir,
  getImageAsset,
  getProfileImageStorageDir,
  getProfileImageUrls,
  getCharacterImageUrls,
  readActivePortrait,
  getUserImageStorageDir,
} from './imageStorageUtils.js';

const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rita-image-crop-'));
process.env.LOCAL_IMAGE_STORAGE_DIR = storageRoot;

test.after(async () => {
  await fs.rm(storageRoot, { recursive: true, force: true });
});

const makeImage = async (
  width: number,
  height: number,
  background: { r: number; g: number; b: number; alpha: number } = {
    r: 80,
    g: 120,
    b: 160,
    alpha: 1,
  },
): Promise<Buffer> =>
  sharp({ create: { width, height, channels: 4, background } })
    .png()
    .toBuffer();

const readRuntimeImage = async (runtimePath: string): Promise<Buffer> => {
  const asset = await getImageAsset(runtimePath.split('?')[0]!);
  assert.ok(asset, `Missing runtime image ${runtimePath}`);
  return asset.body;
};

const assertPairDimensions = async (
  portraitBuffer: Buffer,
  avatarBuffer: Buffer,
  expectedPortrait: { width: number; height: number },
): Promise<void> => {
  const portrait = await sharp(portraitBuffer).metadata();
  const avatar = await sharp(avatarBuffer).metadata();

  assert.deepEqual({ width: portrait.width, height: portrait.height }, expectedPortrait);
  assert.deepEqual({ width: avatar.width, height: avatar.height }, { width: 512, height: 512 });
  assert.notEqual(avatarBuffer.indexOf('VP8L'), -1);
};

const readCharacterPair = async (characterId: string): Promise<[Buffer, Buffer]> => {
  const urls = await getCharacterImageUrls(characterId);
  const portraitUrl = urls.portraits['0'];
  const avatarUrl = urls.avatars['0'];
  assert.ok(portraitUrl && avatarUrl, `Missing active image pair for ${characterId}`);
  return [await readRuntimeImage(portraitUrl), await readRuntimeImage(avatarUrl)];
};

test('character image pair processing accepts common dimensions and very small images', async () => {
  const cases = [
    { name: 'portrait', width: 500, height: 700 },
    { name: 'landscape', width: 900, height: 500 },
    { name: 'square', width: 600, height: 600 },
    { name: 'very-small', width: 8, height: 8 },
  ];

  for (const imageCase of cases) {
    const input = await makeImage(imageCase.width, imageCase.height);
    const id = `crop-${imageCase.name}`;
    await processCharacterImagePair(input, input, id, 0);
    await assertPairDimensions(...(await readCharacterPair(id)), { width: imageCase.width, height: imageCase.height });
  }
});

test('character image pair processing preserves transparency', async () => {
  const input = await makeImage(320, 320, { r: 0, g: 0, b: 0, alpha: 0 });
  const characterId = 'crop-transparent';
  await processCharacterImagePair(input, input, characterId, 0);

  const [portraitBuffer, avatarBuffer] = await readCharacterPair(characterId);
  const portrait = await sharp(portraitBuffer).metadata();
  const avatar = await sharp(avatarBuffer).metadata();

  assert.equal(portrait.hasAlpha, true);
  assert.equal(avatar.hasAlpha, true);
});

test('user avatar processing returns a versioned URL while keeping a deterministic file path', async () => {
  const input = await makeImage(320, 320);
  const userId = 'avatar-cache-user';
  const avatarUrl = await processUserAvatar(input, userId);

  assert.match(avatarUrl, /^\/assets\/user\/avatar-cache-user\/image\.webp\?v=\d+(?:\.\d+)?$/);
  const metadata = await sharp(await readRuntimeImage(avatarUrl)).metadata();
  assert.deepEqual({ width: metadata.width, height: metadata.height }, { width: 512, height: 512 });
});

test('session profile processing stores a 5:7 portrait and independent square avatar', async () => {
  const profileId = 'session-profile-image';
  const input = await makeImage(900, 600);
  await processProfileImagePair(input, input, profileId);

  const urls = await getProfileImageUrls(profileId);
  const portraitBuffer = await readRuntimeImage(urls.portraitUrl!);
  const avatarBuffer = await readRuntimeImage(urls.avatarUrl!);
  const portrait = await sharp(portraitBuffer).metadata();
  const avatar = await sharp(avatarBuffer).metadata();
  assert.deepEqual({ width: portrait.width, height: portrait.height }, { width: 900, height: 600 });
  assert.deepEqual({ width: avatar.width, height: avatar.height }, { width: 512, height: 512 });

  assert.match(urls.portraitUrl ?? '', /session-profile-image_0_version_[0-9a-f]{64}_original\.png(?:\?v=.+)?$/);
  assert.match(urls.avatarUrl ?? '', /session-profile-image_0_version_[0-9a-f]{64}_a\.webp(?:\?v=.+)?$/);
});

test('profile image discovery remains compatible with the original fixed filenames', async () => {
  const profileId = 'legacy-profile-image';
  const directory = getProfileImageStorageDir(profileId);
  await fs.mkdir(directory, { recursive: true });
  const input = await makeImage(32, 32);
  await Promise.all([
    fs.writeFile(path.join(directory, 'portrait.webp'), input),
    fs.writeFile(path.join(directory, 'avatar.webp'), input),
  ]);

  const urls = await getProfileImageUrls(profileId);
  assert.match(urls.portraitUrl ?? '', /\/portrait\.webp\?v=/);
  assert.match(urls.avatarUrl ?? '', /\/avatar\.webp\?v=/);
});

test('character image processing accepts multiple, edge, and absent subject cues without detection', async () => {
  const subjectCases = [
    {
      name: 'multiple-subjects',
      svg: '<svg width="400" height="400"><rect width="400" height="400" fill="white"/><circle cx="100" cy="200" r="70" fill="red"/><circle cx="300" cy="200" r="70" fill="blue"/></svg>',
    },
    {
      name: 'edge-subject',
      svg: '<svg width="400" height="400"><rect width="400" height="400" fill="white"/><circle cx="35" cy="200" r="35" fill="red"/></svg>',
    },
    {
      name: 'no-subject',
      svg: '<svg width="400" height="400"><rect width="400" height="400" fill="#808080"/></svg>',
    },
  ];

  for (const subjectCase of subjectCases) {
    const input = await sharp(Buffer.from(subjectCase.svg)).png().toBuffer();
    const id = `crop-${subjectCase.name}`;
    await processCharacterImagePair(input, input, id, 0);
    await assertPairDimensions(...(await readCharacterPair(id)), { width: 400, height: 400 });
  }
});

test('character image processing stores only the cropped pair and preserves it after decode failure', async () => {
  const characterId = 'crop-failure';
  const input = await makeImage(500, 700);
  await processCharacterImagePair(input, input, characterId, 0);

  const activeBefore = await readActivePortrait(`/assets/character/${characterId}/${characterId}_0`);
  assert.ok(activeBefore?.portrait && activeBefore.avatar);
  const portraitBefore = await readRuntimeImage(`/assets/character/${characterId}/${activeBefore.portrait}`);
  const avatarBefore = await readRuntimeImage(`/assets/character/${characterId}/${activeBefore.avatar}`);
  const portraitHash = createHash('sha256').update(portraitBefore).digest('hex');
  const avatarHash = createHash('sha256').update(avatarBefore).digest('hex');
  await assert.rejects(() =>
    processCharacterImagePair(Buffer.from('invalid image'), Buffer.from('invalid image'), characterId, 0),
  );
  const activeAfter = await readActivePortrait(`/assets/character/${characterId}/${characterId}_0`);
  assert.deepEqual(activeAfter, activeBefore);
  assert.equal(
    createHash('sha256')
      .update(await readRuntimeImage(`/assets/character/${characterId}/${activeAfter!.portrait}`))
      .digest('hex'),
    portraitHash,
  );
  assert.equal(
    createHash('sha256')
      .update(await readRuntimeImage(`/assets/character/${characterId}/${activeAfter!.avatar!}`))
      .digest('hex'),
    avatarHash,
  );
});
