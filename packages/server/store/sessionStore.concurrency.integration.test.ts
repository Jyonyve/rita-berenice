import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, it } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import type { Request, RequestHandler, Response } from 'express';
import {
  ApiError,
  type ChatMessage,
  type ChatTurn,
  type SessionContentPolicy,
  type SessionInfo,
  type TempChatTurn,
} from '@rita-berenice/shared/domain';
import { closeDatabase, getDatabase } from '../db/postgresClient.js';
import { characters, chatTurns, sessions, users } from '../db/schema.js';
import sessionRoutes from '../route/session.routes.js';
import { chatStore } from './chatStore.js';
import { sessionStore } from './sessionStore.js';
import { tempStore } from './tempStore.js';
import { assertDisposableReviewDatabase } from '../util/reviewTestDatabase.js';

const available = Boolean(process.env.DATABASE_URL && process.env.REVIEW_TEST_PORT);
if (available) assertDisposableReviewDatabase('session store concurrency integration suite');

const suite = available ? describe : describe.skip;
const now = () => new Date().toISOString();

suite('sessionStore concurrent partial updates (disposable PostgreSQL)', () => {
  const userId = `session-test-user-${randomUUID()}`;
  const characterId = `session-test-character-${randomUUID()}`;
  const sessionId = `session-test-${randomUUID()}`;

  after(async () => {
    if (available) {
      await getDatabase().delete(sessions).where(eq(sessions.sessionId, sessionId));
      await getDatabase().delete(characters).where(eq(characters.characterId, characterId));
      await getDatabase().delete(users).where(eq(users.userId, userId));
      await closeDatabase();
    }
  });

  it('keeps session fields consistent with durable responses and the active conversation branch', async () => {
    const stamp = now();
    await getDatabase()
      .insert(users)
      .values({
        userId,
        email: `${userId}@example.invalid`,
        showName: userId,
        data: {} as never,
        createdAt: stamp,
        updatedAt: stamp,
      });
    await getDatabase()
      .insert(characters)
      .values({
        characterId,
        userId,
        showName: characterId,
        data: {} as never,
        createdAt: stamp,
        updatedAt: stamp,
      });
    const session: SessionInfo = {
      sessionId,
      userId,
      characterId,
      profileId: '',
      title: 'old title',
      userNote: 'old note',
      createdAt: stamp,
      updatedAt: stamp,
      messageCount: 99,
      status: 'active',
      type: 'session',
      lastCharMessage: 'Legacy selected',
      contentPolicy: 'general' satisfies SessionContentPolicy,
      trackerPresetId: 'preset-to-remove',
    };
    await getDatabase().insert(sessions).values({
      sessionId,
      userId,
      characterId,
      profileId: '',
      status: 'active',
      data: session,
      createdAt: stamp,
      updatedAt: stamp,
    });

    await Promise.all([
      sessionStore.updateSessionTitle(sessionId, 'new title'),
      sessionStore.updateSessionUserNote(sessionId, 'new note'),
    ]);
    await sessionStore.updateSessionTrackerPreset(sessionId, undefined);

    const [stored] = await getDatabase().select().from(sessions).where(eq(sessions.sessionId, sessionId));
    assert.equal(stored.data.title, 'new title');
    assert.equal(stored.data.userNote, 'new note');
    assert.equal(stored.data.messageCount, 99);
    assert.equal('trackerPresetId' in stored.data, false);

    await assert.rejects(
      sessionStore.updateSessionTitle(`${sessionId}-missing`, 'no session'),
      (error: unknown) => error instanceof ApiError && error.status === 404,
    );

    const makeTurn = (sequence: number, texts: string[]): TempChatTurn => ({
      sessionId,
      userId,
      sequence,
      type: 'temp',
      tempTurnId: `${sessionId}-${sequence}`,
      createdAt: stamp,
      updatedAt: stamp,
      setCount: texts.length,
      fixedSetNo: -1,
      chatTurnSets: texts.map((prompt, setNo) => ({
        setNo,
        request: { entries: [] } as unknown as ChatMessage,
        response: { entries: [{ type: 'action', prompt }] } as ChatMessage,
      })),
    });
    const seedFixed = async (sequence: number, text: string) => {
      const { response } = makeTurn(sequence, [text]).chatTurnSets[0]!;
      const chatTurnId = `${sessionId}-${sequence}`;
      await getDatabase()
        .insert(chatTurns)
        .values({
          chatTurnId,
          sessionId,
          userId,
          sequence,
          characterId,
          profileId: '',
          createdAt: stamp,
          updatedAt: stamp,
          data: { response } as ChatTurn,
        });
    };
    const createTemp = async (sequence: number, texts: string[] = []) => {
      const turn = makeTurn(sequence, texts);
      turn.updatedAt = (await tempStore.saveTempChatTurn(turn, { createOnly: true })).updatedAt;
      return turn;
    };
    const saveResponse = async (turn: TempChatTurn, texts: string[], generatedSetNo: number) => {
      const next = { ...turn, chatTurnSets: makeTurn(turn.sequence, texts).chatTurnSets };
      const saved = await tempStore.saveTempChatTurn(next, { generatedSetNo });
      return { ...next, updatedAt: saved.updatedAt };
    };
    const assertSummary = async (messageCount: number, lastCharMessage: string) => {
      const { sessionInfo } = await sessionStore.getSession(sessionId);
      assert.equal(sessionInfo?.messageCount, messageCount);
      assert.equal(sessionInfo?.lastCharMessage, lastCharMessage);
    };

    await seedFixed(0, 'Greeting');
    await createTemp(0, ['Greeting']);
    await createTemp(1, ['Legacy selected', 'Unused legacy candidate']);
    await createTemp(8, ['Orphan from a prior truncation']);
    const earlier = await createTemp(2);
    const later = await createTemp(3);
    await assertSummary(99, 'Legacy selected');
    const initial = await saveResponse(later, ['Later first'], 0);
    await assertSummary(3, 'Later first');
    await Promise.all([
      saveResponse(earlier, ['Earlier finishes late'], 0),
      sessionStore.updateSession(sessionId, { title: 'Concurrent title' }),
    ]);
    await assertSummary(4, 'Later first');
    assert.equal((await sessionStore.getSession(sessionId)).sessionInfo?.title, 'Concurrent title');

    const duplicateRerolls = await Promise.allSettled([
      saveResponse(initial, ['Later first', 'Rerolled'], 1),
      saveResponse(initial, ['Later first', 'Rerolled'], 1),
    ]);
    const winner = duplicateRerolls.find((result) => result.status === 'fulfilled');
    const loser = duplicateRerolls.find((result) => result.status === 'rejected');
    assert.ok(winner);
    assert.ok(loser?.reason instanceof ApiError && loser.reason.status === 409);
    const rerolled = winner.value;
    await assertSummary(4, 'Rerolled');
    await assert.rejects(
      saveResponse(initial, ['Stale candidate'], 0),
      (error: unknown) => error instanceof ApiError && error.status === 409,
    );
    const continued = await saveResponse(rerolled, ['Continued first', 'Rerolled'], 0);
    await assertSummary(4, 'Continued first');

    const legacyHandler = (sessionRoutes.stack as { route?: { path: string; stack: { handle: RequestHandler }[] } }[])
      .find((layer) => layer.route?.path === '/update-session-on-new-message')
      ?.route?.stack.at(-1)?.handle;
    assert.ok(legacyHandler);
    const beforeLegacy = (await sessionStore.getSession(sessionId)).sessionInfo;
    await new Promise<void>((resolve, reject) => {
      const req = {
        body: { sessionId, latestCharMessage: JSON.stringify({ latestCharMessage: [] }) },
        session: { getAccessTokenPayload: () => ({ ritaUserId: userId }) },
      } as unknown as Request;
      const res = {
        status(code: number) {
          assert.equal(code, 204);
          return this;
        },
        send() {
          resolve();
        },
      } as unknown as Response;
      legacyHandler(req, res, (error?: unknown) => reject(error ?? new Error('Unexpected route fallthrough')));
    });
    assert.deepEqual((await sessionStore.getSession(sessionId)).sessionInfo, beforeLegacy);

    // Force a failure after the temp UPDATE to exercise the transaction rollback.
    await getDatabase().execute(sql`alter table sessions add constraint test_reject_preview
      check (data->>'lastCharMessage' <> 'Rejected preview')`);
    try {
      await assert.rejects(saveResponse(continued, ['Rejected preview'], 0));
      await assertSummary(4, 'Continued first');
      const { tempChatTurn } = await tempStore.getTempChatTurn(sessionId, 3);
      assert.equal(tempChatTurn?.updatedAt, continued.updatedAt);
      assert.deepEqual(tempChatTurn?.chatTurnSets, continued.chatTurnSets);
    } finally {
      await getDatabase().execute(sql`alter table sessions drop constraint test_reject_preview`);
    }
    const { response } = makeTurn(1, ['Legacy selected']).chatTurnSets[0]!;
    await chatStore.storeChatTurn(
      {
        chatTurnId: `${sessionId}-1`,
        sessionId,
        sequence: 1,
        userId,
        characterId,
        profileId: '',
        createdAt: stamp,
        updatedAt: stamp,
        response,
      } as ChatTurn,
      { insertOnly: true, enqueueEmbedding: false },
    );
    await assertSummary(4, 'Continued first');
    await chatStore.deleteChatTurnsFromSequence(sessionId, 1);
    await assertSummary(2, 'Unused legacy candidate');
    await assert.rejects(
      saveResponse(continued, ['Stale after truncation'], 0),
      (error: unknown) => error instanceof ApiError && error.status === 409,
    );
    const { tempChatTurn: reopened } = await tempStore.getTempChatTurn(sessionId, 1);
    assert.ok(reopened);
    await saveResponse(reopened, ['Legacy selected', 'Unused legacy candidate', 'Reopened reroll'], 2);
    await assertSummary(2, 'Reopened reroll');
    await tempStore.deleteTempChatTurn(sessionId, 1);
    await assertSummary(1, 'Greeting');
  });
});
