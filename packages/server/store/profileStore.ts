import { ProfileResponse } from '@rita-berenice/shared/api';
import { ApiError, ProfileCdo, ProfileInfo } from '@rita-berenice/shared/domain';
import { buildProfileId, createBasicProfileInfo, isProfileInfo } from '@rita-berenice/shared/util';
import { and, eq, ilike, sql } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';
import { profiles, sessions } from '../db/schema.js';
import { handleServiceError } from '../util/serviceHelpers.js';
import { getProfileImageUrls } from '../util/imageStorageUtils.js';

const profileDataWithVersion =
  sql<ProfileInfo>`jsonb_set(${profiles.data}, '{updatedAt}', to_jsonb(to_char(${profiles.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`.mapWith(
    (value) => (typeof value === 'string' ? JSON.parse(value) : value),
  );

export const buildProfileNameLookupWhere = (showName: string, userId: string) =>
  and(eq(profiles.userId, userId), ilike(profiles.showName, `%${showName}%`));

const toResponse = async (profileInfos: ProfileInfo[]): Promise<ProfileResponse> => {
  const imagePairs = await Promise.all(
    profileInfos.map(async ({ profileId }) => ({
      profileId,
      ...(await getProfileImageUrls(profileId)),
    })),
  );

  return {
    profileInfos,
    profileInfo: profileInfos[0] || null,
    profilePortraits: Object.fromEntries(
      imagePairs.flatMap(({ profileId, portraitUrl }) => (portraitUrl ? [[profileId, portraitUrl]] : [])),
    ),
    profileAvatars: Object.fromEntries(
      imagePairs.flatMap(({ profileId, avatarUrl }) => (avatarUrl ? [[profileId, avatarUrl]] : [])),
    ),
  };
};

export const profileStore = {
  getAllProfilesByUserId: async (userId: string): Promise<ProfileResponse> => {
    try {
      const rows = await getDatabase()
        .select({
          data: profileDataWithVersion,
        })
        .from(profiles)
        .where(eq(profiles.userId, userId));
      return await toResponse(rows.map((row) => row.data));
    } catch (error) {
      handleServiceError(error, `Failed to get profiles for user '${userId}'`);
    }
  },

  getProfile: async (profileId: string): Promise<ProfileResponse> => {
    try {
      const [row] = await getDatabase()
        .select({
          data: profileDataWithVersion,
        })
        .from(profiles)
        .where(eq(profiles.profileId, profileId))
        .limit(1);
      if (!row) throw new ApiError(404, `Profile '${profileId}' not found.`);
      return await toResponse([row.data]);
    } catch (error) {
      handleServiceError(error, `Failed to get profile with ID ${profileId}`);
    }
  },

  getProfileBySessionId: async (sessionId: string): Promise<ProfileResponse> => {
    try {
      const [row] = await getDatabase()
        .select({
          data: profileDataWithVersion,
        })
        .from(profiles)
        .where(eq(profiles.sessionId, sessionId))
        .limit(1);
      if (!row) throw new ApiError(404, `Profile for session '${sessionId}' not found.`);
      return await toResponse([row.data]);
    } catch (error) {
      handleServiceError(error, `Failed to get profile with sessionId ${sessionId}`);
    }
  },

  getProfilesByShowName: async (showName: string, userId: string): Promise<ProfileResponse> => {
    try {
      const rows = await getDatabase()
        .select({
          data: profileDataWithVersion,
        })
        .from(profiles)
        .where(buildProfileNameLookupWhere(showName, userId));
      return await toResponse(rows.map((row) => row.data));
    } catch (error) {
      handleServiceError(error, `Failed to get profiles by showName '${showName}'`);
    }
  },

  /** Initialize a legacy session once, atomically claiming its previously empty linkage. */
  createLegacySessionProfile: async (profile: ProfileCdo): Promise<{ profileId: string; updatedAt: string }> => {
    const created = createBasicProfileInfo(profile);
    const updatedAt = created.updatedAt;
    try {
      return await getDatabase().transaction(async (tx) => {
        const claimed = await tx
          .update(sessions)
          .set({
            profileId: created.profileId,
            updatedAt,
            data: sql`${sessions.data} || jsonb_build_object('profileId', ${created.profileId}::text, 'updatedAt', ${updatedAt}::text)`,
          })
          .where(
            and(
              eq(sessions.sessionId, profile.sessionId),
              eq(sessions.userId, profile.userId),
              eq(sessions.profileId, ''),
              sql`coalesce(${sessions.data}->>'profileId', '') = ''`,
            ),
          )
          .returning({ id: sessions.sessionId });
        if (!claimed.length) throw new ApiError(409, 'Session profile already initialized or unavailable.');
        const inserted = await tx
          .insert(profiles)
          .values({
            profileId: created.profileId,
            sessionId: created.sessionId,
            userId: created.userId,
            showName: created.showName,
            data: created,
            createdAt: created.createdAt,
            updatedAt,
          })
          .onConflictDoNothing()
          .returning({ id: profiles.profileId });
        if (!inserted.length) throw new ApiError(409, 'Session profile already exists.');
        return { profileId: created.profileId, updatedAt };
      });
    } catch (error) {
      handleServiceError(error, `Failed to initialize profile for session '${profile.sessionId}'`);
    }
  },

  storeProfile: async (
    profile: ProfileCdo | ProfileInfo,
    mode: 'create' | 'update' | 'legacy' = 'legacy',
  ): Promise<{ profileId: string; updatedAt: string }> => {
    const now = new Date().toISOString();
    const baseProfile = isProfileInfo(profile) ? profile : createBasicProfileInfo(profile);
    const updatedProfile: ProfileInfo = {
      ...baseProfile,
      profileId: baseProfile.profileId || buildProfileId(baseProfile.sessionId, baseProfile.userId),
      createdAt: baseProfile.createdAt || now,
      updatedAt: now,
    };

    try {
      const db = getDatabase();
      if (mode !== 'update') {
        const inserted = await db
          .insert(profiles)
          .values({
            profileId: updatedProfile.profileId,
            sessionId: updatedProfile.sessionId,
            userId: updatedProfile.userId,
            showName: updatedProfile.showName,
            data: updatedProfile,
            createdAt: updatedProfile.createdAt,
            updatedAt: updatedProfile.updatedAt,
          })
          .onConflictDoNothing()
          .returning({ id: profiles.profileId });
        if (inserted.length) return { profileId: updatedProfile.profileId, updatedAt: updatedProfile.updatedAt };
        if (mode === 'create') throw new ApiError(409, 'Resource already exists.');
      }

      // Reject clients without a valid version rather than silently overwriting another edit.
      const expected = isProfileInfo(profile) ? profile.updatedAt : undefined;
      if (mode === 'update' && (!expected || !Number.isFinite(Date.parse(expected))))
        throw new ApiError(409, 'Edit conflict: reload the latest version.');
      const next = sql`greatest(date_trunc('milliseconds', statement_timestamp()), date_trunc('milliseconds', ${profiles.updatedAt}) + interval '1 millisecond')`;
      const token = sql`to_char(${next} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
      const stored = await db
        .update(profiles)
        .set({
          sessionId: updatedProfile.sessionId,
          showName: updatedProfile.showName,
          data: sql`jsonb_set(${JSON.stringify(updatedProfile)}::jsonb, '{updatedAt}', to_jsonb(${token}))`,
          updatedAt: next,
        })
        .where(
          and(
            eq(profiles.profileId, updatedProfile.profileId),
            eq(profiles.userId, updatedProfile.userId),
            mode === 'update'
              ? sql`date_trunc('milliseconds', ${profiles.updatedAt}) = ${new Date(expected!).toISOString()}::timestamptz`
              : undefined,
          ),
        )
        .returning({ updatedAt: profiles.updatedAt });
      if (!stored.length) throw new ApiError(409, 'Edit conflict: reload the latest version.');
      return { profileId: updatedProfile.profileId, updatedAt: new Date(stored[0].updatedAt).toISOString() };
    } catch (error) {
      handleServiceError(error, `Failed to store profile '${updatedProfile.profileId}'`);
    }
  },

  clearCollectionCache: (): void => {},
};
