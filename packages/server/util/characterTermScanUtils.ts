import type { CharacterInfo } from '@rita-berenice/shared/domain';

export type CharacterTermScanSource = Pick<
  CharacterInfo,
  'name' | 'showName' | 'title' | 'worldIntroduction' | 'description' | 'instruction'
>;

export const buildCharacterTermScanSource = (character: CharacterTermScanSource): string =>
  [
    character.name,
    character.showName,
    character.title,
    character.worldIntroduction,
    character.description,
    character.instruction,
  ]
    .map((value) => value?.trim())
    .filter(Boolean)
    .join('\n\n');

/** PostgreSQL may return timestamptz as `YYYY-MM-DD HH:mm:ss+00`; compare in canonical ISO form. */
export const normalizeCharacterTermScanTimestamp = (value: string | Date): string | undefined => {
  const timestamp = value instanceof Date ? value : new Date(value);
  return Number.isNaN(timestamp.getTime()) ? undefined : timestamp.toISOString();
};

export const characterTermScanTimestampsMatch = (left: string | Date, right: string | Date): boolean => {
  const normalizedLeft = normalizeCharacterTermScanTimestamp(left);
  const normalizedRight = normalizeCharacterTermScanTimestamp(right);
  return Boolean(normalizedLeft && normalizedRight && normalizedLeft === normalizedRight);
};
