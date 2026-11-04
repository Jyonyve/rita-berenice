import { eq } from 'drizzle-orm';
import { CHARACTER_VISIBILITY, DEFAULT_CHARACTER_VISIBILITY } from '@rita-berenice/shared/config';
import { ApiError } from '@rita-berenice/shared/domain';
import { getDatabase } from '../db/postgresClient.js';
import { characters, lores, profiles } from '../db/schema.js';

type ImageTarget = { kind: 'character' | 'profile' | 'user' | 'lore'; id: string; path: string };
type ImageOwner = { userId: string; visibility?: string };
export interface ImageAccessReader {
  character: (id: string) => Promise<ImageOwner | undefined>;
  profile: (id: string) => Promise<ImageOwner | undefined>;
  lore: (id: string) => Promise<ImageOwner | undefined>;
}

const notFound = () => new ApiError(404, 'Image not found.');

export const parseImageTarget = (rawPath: string): ImageTarget => {
  let parts: string[];
  try {
    parts = rawPath.split('/').slice(1).map(decodeURIComponent);
  } catch {
    throw notFound();
  }
  if (
    !rawPath.startsWith('/') ||
    parts.some((part) => !part || part === '.' || part === '..' || /[\\/\u0000]/.test(part)) ||
    parts[0] !== 'assets'
  )
    throw notFound();

  const [, category, id] = parts;
  let kind: ImageTarget['kind'];
  let targetId = id;
  if (category === 'character' && id === 'lore' && parts.length === 5) {
    kind = 'lore';
    targetId = parts[3];
  } else if (category === 'character' && (parts.length === 4 || (parts.length === 5 && parts[3] === 'lore'))) {
    kind = 'character';
  } else if ((category === 'profile' || category === 'user') && parts.length === 4) {
    kind = category;
  } else {
    throw notFound();
  }
  return { kind, id: targetId, path: '/' + parts.join('/') };
};

const reader: ImageAccessReader = {
  character: async (id) => {
    const [row] = await getDatabase()
      .select({ data: characters.data })
      .from(characters)
      .where(eq(characters.characterId, id))
      .limit(1);
    return row?.data;
  },
  profile: async (id) => {
    const [row] = await getDatabase()
      .select({ userId: profiles.userId })
      .from(profiles)
      .where(eq(profiles.profileId, id))
      .limit(1);
    return row;
  },
  lore: async (id) => {
    const [row] = await getDatabase().select({ userId: lores.userId }).from(lores).where(eq(lores.loreId, id)).limit(1);
    return row;
  },
};

// Check metadata before reading image bytes or honoring an ETag. No image-directory
// enumeration is needed to authorize an individual asset.
export const assertImageAccess = async (
  rawPath: string,
  userId: string,
  accessReader: ImageAccessReader = reader,
): Promise<string> => {
  const target = parseImageTarget(rawPath);
  if (target.kind === 'user') {
    if (target.id !== userId) throw notFound();
  } else {
    const owner = await accessReader[target.kind](target.id);
    if (!owner) throw notFound();
    const isPublicCharacter =
      target.kind === 'character' && (owner.visibility ?? DEFAULT_CHARACTER_VISIBILITY) === CHARACTER_VISIBILITY.PUBLIC;
    if (owner.userId !== userId && !isPublicCharacter) throw notFound();
  }
  return target.path;
};
