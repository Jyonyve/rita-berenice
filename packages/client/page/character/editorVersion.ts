import { ApiError, type CharacterInfo, type ProfileCdo, type ProfileInfo } from '@rita-berenice/shared/domain';

// A background refetch must not silently replace the version the draft was based on.
export const profileEditPayload = (base: ProfileInfo, draft: ProfileCdo): ProfileInfo => ({
  ...base,
  ...draft,
  profileId: base.profileId,
  updatedAt: base.updatedAt,
});
export const characterEditPayload = (
  draft: CharacterInfo,
  version: string | undefined,
  create: boolean,
  latest?: CharacterInfo,
) => ({
  ...draft,
  ...(latest
    ? {
        ...latest,
        title: draft.title,
        contact: draft.contact,
        description: draft.description,
        worldIntroduction: draft.worldIntroduction,
        instruction: draft.instruction,
        gender: draft.gender,
        name: draft.name,
        showName: draft.showName,
        firstMessage: draft.firstMessage,
      }
    : {}),
  updatedAt: version ?? draft.updatedAt,
  createOnly: create && !version,
});
export const isEditorConflict = (error: unknown): boolean => error instanceof ApiError && error.status === 409;

const characterFields = [
  'title',
  'contact',
  'description',
  'worldIntroduction',
  'instruction',
  'gender',
  'name',
  'showName',
  'firstMessage',
] as const;
const profileFields = ['name', 'gender', 'title', 'showName', 'description'] as const;

/** Preserve local changes and adopt remote changes to fields the user did not edit. */
export function reconcileCharacter(base: CharacterInfo, draft: CharacterInfo, latest: CharacterInfo): CharacterInfo {
  const merged = { ...latest };
  for (const field of characterFields) {
    if (draft[field] !== base[field]) Object.assign(merged, { [field]: draft[field] });
  }
  return merged;
}

export function reconcileProfile(base: ProfileInfo, draft: ProfileCdo, latest: ProfileInfo): ProfileCdo {
  const merged: ProfileCdo = { ...latest };
  for (const field of profileFields) {
    if (draft[field] !== base[field]) Object.assign(merged, { [field]: draft[field] });
  }
  return merged;
}
