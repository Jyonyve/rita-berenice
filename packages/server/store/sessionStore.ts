import { SessionResponse } from '@rita-berenice/shared/api';
import { ApiError, ProfileCdo, SessionContentPolicy, SessionInfo, TempChatTurn } from '@rita-berenice/shared/domain';
import { METADATA_TYPES } from '@rita-berenice/shared/config';
import {
  buildMessageId,
  buildProfileId,
  buildSessionId,
  buildTempChatTurnId,
  createBasicProfileInfo,
} from '@rita-berenice/shared/util';
import { DEFAULT_EMOTION } from '@rita-berenice/shared/config';
import { and, desc, eq, sql } from 'drizzle-orm';
import { getDatabase } from '../db/postgresClient.js';
import { profiles, sessions, tempChatTurns } from '../db/schema.js';
import { parseConversationToEntries } from '../util/chatParseUtils.js';
import { handleServiceError } from '../util/serviceHelpers.js';

const toResponse = (sessionInfos: SessionInfo[]): SessionResponse => ({
  sessionInfos,
  sessionInfo: sessionInfos[0] || null,
});

const persistSession = async (sessionInfo: SessionInfo): Promise<void> => {
  const stored = await getDatabase()
    .insert(sessions)
    .values({
      sessionId: sessionInfo.sessionId,
      userId: sessionInfo.userId,
      characterId: sessionInfo.characterId,
      profileId: sessionInfo.profileId,
      status: sessionInfo.status,
      data: sessionInfo,
      createdAt: sessionInfo.createdAt,
      updatedAt: sessionInfo.updatedAt,
    })
    .onConflictDoUpdate({
      target: sessions.sessionId,
      setWhere: and(eq(sessions.userId, sessionInfo.userId), eq(sessions.characterId, sessionInfo.characterId)),
      set: {
        profileId: sessionInfo.profileId,
        status: sessionInfo.status,
        data: sessionInfo,
        updatedAt: sessionInfo.updatedAt,
      },
    })
    .returning({ id: sessions.sessionId });
  if (!stored.length) throw new ApiError(403, 'Session identity cannot be changed.');
};

const requireSession = async (sessionId: string): Promise<SessionInfo> => {
  const [row] = await getDatabase()
    .select({ data: sessions.data })
    .from(sessions)
    .where(eq(sessions.sessionId, sessionId))
    .limit(1);
  if (!row) throw new ApiError(404, `Session '${sessionId}' not found.`);
  return row.data;
};

const updateSessionFields = async (sessionId: string, fields: Partial<SessionInfo>): Promise<void> => {
  const updatedAt = new Date().toISOString();
  const values = { ...fields, updatedAt };
  const serialized = JSON.stringify(values);
  const updated = await getDatabase()
    .update(sessions)
    .set({
      ...(fields.profileId !== undefined ? { profileId: fields.profileId } : {}),
      ...(fields.status !== undefined ? { status: fields.status } : {}),
      updatedAt,
      data: sql`(${sessions.data} || ${serialized}::jsonb)${fields.trackerPresetId === undefined && 'trackerPresetId' in fields ? sql` - 'trackerPresetId'` : sql``}`,
    })
    .where(eq(sessions.sessionId, sessionId))
    .returning({ id: sessions.sessionId });
  if (!updated.length) throw new ApiError(404, `Session '${sessionId}' not found.`);
};

export const sessionStore = {
  async initializeNewSession(
    input: {
      sessionId: string;
      userId: string;
      characterId: string;
      characterName: string;
      firstCharMessage: string;
      title: string;
      contentPolicy: SessionContentPolicy;
      profileData: Omit<ProfileCdo, 'sessionId' | 'userId'>;
    },
    hooks: { afterStage?: (stage: 'session' | 'profile' | 'first-turn') => Promise<void> } = {},
  ): Promise<{ sessionId: string; profileId: string }> {
    const now = new Date().toISOString();
    const profileId = buildProfileId(input.sessionId, input.userId);
    const profileInfo = createBasicProfileInfo({
      ...input.profileData,
      userId: input.userId,
      sessionId: input.sessionId,
    });
    const sessionInfo: SessionInfo = {
      sessionId: input.sessionId,
      userId: input.userId,
      characterId: input.characterId,
      profileId,
      title: input.title || 'New Conversation',
      createdAt: now,
      updatedAt: now,
      messageCount: 1,
      status: 'active',
      type: METADATA_TYPES.SESSION,
      lastCharMessage: input.firstCharMessage,
      userNote: '',
      contentPolicy: input.contentPolicy,
    };

    try {
      await getDatabase().transaction(async (tx) => {
        const insertedSession = await tx
          .insert(sessions)
          .values({
            sessionId: input.sessionId,
            userId: input.userId,
            characterId: input.characterId,
            profileId,
            status: sessionInfo.status,
            data: sessionInfo,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: sessions.sessionId });
        if (!insertedSession.length) {
          const [existing] = await tx
            .select({ data: sessions.data })
            .from(sessions)
            .where(eq(sessions.sessionId, input.sessionId))
            .limit(1);
          const [existingProfile] = await tx
            .select({ data: profiles.data })
            .from(profiles)
            .where(eq(profiles.profileId, profileId))
            .limit(1);
          const [existingFirstTurn] = input.firstCharMessage
            ? await tx
                .select({ sessionId: tempChatTurns.sessionId })
                .from(tempChatTurns)
                .where(and(eq(tempChatTurns.sessionId, input.sessionId), eq(tempChatTurns.sequence, 0)))
                .limit(1)
            : [true];
          if (
            existing?.data.userId === input.userId &&
            existing.data.characterId === input.characterId &&
            existing.data.profileId === profileId &&
            existing.data.title === sessionInfo.title &&
            existing.data.contentPolicy === input.contentPolicy &&
            existingProfile?.data.sessionId === input.sessionId &&
            existingProfile.data.showName === profileInfo.showName &&
            existingProfile.data.name === profileInfo.name &&
            existingFirstTurn
          )
            return;
          throw new ApiError(409, 'This session ID already exists.');
        }
        await hooks.afterStage?.('session');

        await tx.insert(profiles).values({
          profileId,
          sessionId: input.sessionId,
          userId: input.userId,
          showName: profileInfo.showName,
          data: profileInfo,
          createdAt: profileInfo.createdAt,
          updatedAt: profileInfo.updatedAt,
        });
        await hooks.afterStage?.('profile');

        if (input.firstCharMessage) {
          const request = {
            entries: [],
            sessionId: input.sessionId,
            sequence: 0,
            messageType: 'request' as const,
            role: 'user' as const,
            showName: profileInfo.showName,
            messageId: buildMessageId(input.sessionId, 0, 'request'),
            createdAt: now,
            updatedAt: now,
            emotion: DEFAULT_EMOTION,
            type: 'message' as const,
            model: 'none',
          };
          const response = {
            entries: parseConversationToEntries(input.firstCharMessage),
            sessionId: input.sessionId,
            sequence: 0,
            messageType: 'response' as const,
            role: 'assistant' as const,
            showName: input.characterName,
            messageId: buildMessageId(input.sessionId, 0, 'response'),
            createdAt: now,
            updatedAt: now,
            emotion: DEFAULT_EMOTION,
            type: 'message' as const,
            model: 'none',
          };
          const tempTurn: TempChatTurn = {
            userId: input.userId,
            sessionId: input.sessionId,
            sequence: 0,
            chatTurnSets: [{ request, response, setNo: 0 }],
            type: 'temp',
            tempTurnId: buildTempChatTurnId(input.sessionId, 0),
            createdAt: now,
            updatedAt: now,
            setCount: 1,
            fixedSetNo: 0,
          };
          await tx.insert(tempChatTurns).values({
            sessionId: input.sessionId,
            sequence: 0,
            userId: input.userId,
            data: tempTurn,
            createdAt: now,
            updatedAt: now,
          });
          await hooks.afterStage?.('first-turn');
        }
      });
      return { sessionId: input.sessionId, profileId };
    } catch (error) {
      handleServiceError(error, `Failed to initialize session '${input.sessionId}'`);
    }
  },

  async storeSession(sessionInfo: SessionInfo): Promise<{ sessionId: string }> {
    try {
      await persistSession(sessionInfo);
      return { sessionId: sessionInfo.sessionId };
    } catch (error) {
      handleServiceError(error, `Failed to store session '${sessionInfo.sessionId}'`);
    }
  },

  async createSession(
    userId: string,
    characterId: string,
    firstCharMessage: string,
    title: string,
    contentPolicy: SessionContentPolicy,
  ): Promise<{ sessionId: string }> {
    const now = new Date().toISOString();
    const sessionInfo: SessionInfo = {
      sessionId: buildSessionId(characterId),
      userId,
      characterId,
      profileId: '',
      title: title || 'New Conversation',
      createdAt: now,
      updatedAt: now,
      messageCount: 1,
      status: 'active',
      type: METADATA_TYPES.SESSION,
      lastCharMessage: firstCharMessage,
      userNote: '',
      contentPolicy,
    };
    try {
      await persistSession(sessionInfo);
      return { sessionId: sessionInfo.sessionId };
    } catch (error) {
      handleServiceError(error, `Failed to create session for user ${userId}`);
    }
  },

  async updateSession(
    sessionId: string,
    fields: Partial<Pick<SessionInfo, 'title' | 'userNote' | 'status' | 'contentPolicy'>>,
  ): Promise<void> {
    try {
      await updateSessionFields(sessionId, fields);
    } catch (error) {
      handleServiceError(error, `Failed to update session '${sessionId}'`);
    }
  },

  async getSessionsByUserId(userId: string): Promise<SessionResponse> {
    try {
      const rows = await getDatabase()
        .select({ data: sessions.data })
        .from(sessions)
        .where(eq(sessions.userId, userId))
        .orderBy(desc(sessions.updatedAt));
      return toResponse(rows.map((row) => row.data));
    } catch (error) {
      handleServiceError(error, `Failed to get sessions for user ${userId}`);
    }
  },

  async getSessionsByUserIdAndCharacterId(userId: string, characterId: string): Promise<SessionResponse> {
    try {
      const rows = await getDatabase()
        .select({ data: sessions.data })
        .from(sessions)
        .where(and(eq(sessions.userId, userId), eq(sessions.characterId, characterId)))
        .orderBy(desc(sessions.updatedAt));
      return toResponse(rows.map((row) => row.data));
    } catch (error) {
      handleServiceError(error, `Failed to get sessions for user ${userId}`);
    }
  },

  async getSession(sessionId: string): Promise<SessionResponse> {
    try {
      return toResponse([await requireSession(sessionId)]);
    } catch (error) {
      handleServiceError(error, `Failed to get session '${sessionId}'`);
    }
  },

  async updateSessionTitle(sessionId: string, title: string): Promise<void> {
    try {
      await updateSessionFields(sessionId, { title });
    } catch (error) {
      handleServiceError(error, `Failed to update session title '${sessionId}'`);
    }
  },

  async updateSessionUserNote(sessionId: string, userNote: string): Promise<void> {
    try {
      await updateSessionFields(sessionId, { userNote });
    } catch (error) {
      handleServiceError(error, `Failed to update session note '${sessionId}'`);
    }
  },

  async updateSessionContentPolicy(sessionId: string, contentPolicy: SessionContentPolicy): Promise<void> {
    try {
      await updateSessionFields(sessionId, { contentPolicy });
    } catch (error) {
      handleServiceError(error, `Failed to update session content policy '${sessionId}'`);
    }
  },

  async updateSessionTrackerPreset(sessionId: string, trackerPresetId?: string): Promise<void> {
    try {
      await updateSessionFields(sessionId, { trackerPresetId });
    } catch (error) {
      handleServiceError(error, `Failed to update session tracker preset '${sessionId}'`);
    }
  },

  async initSessionProfileId(sessionId: string, profileId: string): Promise<void> {
    try {
      await updateSessionFields(sessionId, { profileId });
    } catch (error) {
      handleServiceError(error, `Failed to initialize session profile '${sessionId}'`);
    }
  },
};
