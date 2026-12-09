import type { ProfileInfo, SessionInfo, TempChatTurn } from '@rita-berenice/shared/domain';

export const isOwnedChatContext = (
  viewerId: string | undefined,
  sessionId: string,
  session?: SessionInfo,
  profile?: ProfileInfo,
): boolean =>
  !!viewerId &&
  session?.userId === viewerId &&
  session.sessionId === sessionId &&
  profile?.userId === viewerId &&
  profile.sessionId === sessionId &&
  (!session.profileId || profile.profileId === session.profileId);

export const isOwnedTempTurn = (turn: TempChatTurn | undefined, userId: string, sessionId: string, sequence: number) =>
  !!turn && !!userId && turn.userId === userId && turn.sessionId === sessionId && turn.sequence === sequence;

/** Keep the mounted chat on transient refresh failures, but hide it when access may have changed. */
export const shouldBlockHistoryQuery = (hasData: boolean, status?: number): boolean =>
  !hasData || status === 401 || status === 403 || status === 404;
