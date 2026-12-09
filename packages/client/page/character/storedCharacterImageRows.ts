import { PortraitUrlMap } from '@rita-berenice/shared/config';

export type StoredCharacterImageRow = {
  emotion: string;
  emotionKey: number;
  preview: string;
  avatarPreview?: string;
};

/** Build editor rows from persisted keys only; display fallbacks belong to viewers, not asset editing. */
export const getStoredCharacterImageRows = (
  options: readonly { key: string; emotionKey: number }[],
  portraitUrls?: PortraitUrlMap,
  avatarUrls?: PortraitUrlMap,
): StoredCharacterImageRow[] => {
  const storedKeys = new Set([...Object.keys(portraitUrls ?? {}), ...Object.keys(avatarUrls ?? {})]);
  return options.flatMap((option) => {
    if (!storedKeys.has(String(option.emotionKey))) return [];
    const preview =
      portraitUrls?.[option.emotionKey as keyof PortraitUrlMap] ??
      avatarUrls?.[option.emotionKey as keyof PortraitUrlMap];
    if (!preview) return [];
    return [
      {
        emotion: option.key,
        emotionKey: option.emotionKey,
        preview,
        avatarPreview: avatarUrls?.[option.emotionKey as keyof PortraitUrlMap],
      },
    ];
  });
};
