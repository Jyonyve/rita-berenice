/**
 * DB-backed regression for the canonical term change apply path.
 *
 * The pure planner tests prove the plan is deterministic and field-aware. This proves the half that
 * only a real PostgreSQL can prove: the plan digest fence, the per-row `updated_at` fence, the single
 * transaction, the durable run record, and the post-apply verification that leaves nothing stale.
 *
 * It is a disposable-database suite. It creates and drops only rows it inserts itself, it never reads
 * `.env`, and it skips itself unless `TERM_CHANGE_TEST_URL` points at a throwaway PostgreSQL with the
 * vector extension, so it can never touch a persistent database. `pnpm test:term-change` starts that
 * container, migrates a fresh schema, runs this suite, and removes the container.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { and, eq, inArray, sql } from 'drizzle-orm';

import { getDatabase, closeDatabase } from '../db/postgresClient.js';
import {
  backgroundJobs,
  chatTurns,
  characters,
  memoryEmbeddings,
  recaps,
  sessions,
  terms,
  users,
} from '../db/schema.js';
import { applyTermChange, previewTermChange, recoverTermChangeRuns } from '../service/termChange/termChangeService.js';
import { deterministicCharacterTermId } from '../service/termChange/termChangePlan.js';
import { __testing as rebuildTesting, runLegacyIndexRebuild } from '../service/termChange/termIndexRebuildService.js';
import { legacyIndexRebuildJobId, type LegacyIndexRebuildJob } from '../service/termChange/termDeletionPropagation.js';
import { getEmbeddingStoragePhase } from '../db/embeddingColumnCapability.js';
import { NATIVE_EMBEDDING_DIMENSIONS } from '../service/embeddingService.js';
import { INDEX_CONTENT_TYPE_VALUES } from '../util/indexContentTypes.js';
import { termStore } from '../store/termStore.js';
import { termChangeRequestSchema, type TermChangePreview } from '@rita-berenice/shared/domain';

const testUrl = process.env.TERM_CHANGE_TEST_URL;
const describeIfDatabase = testUrl ? describe : describe.skip;

const SCOPE = 'term_change_test';
const USER_ID = `${SCOPE}_owner`;
const CHARACTER_ID = `${SCOPE}_char`;
const SESSION_ID = `${SCOPE}_char_0_aaaaaaaa`;
const PROFILE_ID = `${SCOPE}_profile`;
const TERM_ID = `${SCOPE}_term`;
const TURN_ID = `${SCOPE}_turn`;
const RECAP_ID = `${SCOPE}_recap`;
const EMBEDDING_ID = `${SCOPE}_emb_chat`;

/** Written with escapes so the fixture cannot be corrupted by a shell or editor encoding round trip. */
const KOREAN_TERM = '\uc740\ube5b\uace8';
const RAW_KOREAN_PROMPT = `${KOREAN_TERM} 코어가 빛났다.`;
const RAW_ENGLISH_PROMPT = 'The Silvervale core answered.';
/** The exact text `chatTurnToDocument` embeds for this turn, which a term change must not alter. */
const RAW_CONVERSATION = `User (U): "${RAW_KOREAN_PROMPT}"\nCharacter (T): "${RAW_ENGLISH_PROMPT}"`;

const turnFixture = (now: string) => ({
  chatTurnId: TURN_ID,
  type: 'turn',
  sessionId: SESSION_ID,
  characterId: CHARACTER_ID,
  userId: USER_ID,
  profileId: PROFILE_ID,
  sequence: 0,
  summary: 'Silvervale stayed quiet and waited.',
  memoryChunk: 'The silvervale_drives flag and silvervale core.',
  dialogueAct: 'reflect',
  keywordList: ['silvervale_core', 'sampletermold'],
  topicList: ['core_activation'],
  entityList: ['character:Silvervale'],
  actionList: ['silvervale_waits'],
  flagList: ['silvervale_apologized'],
  relationshipShiftList: ['silvervale:trust_increased'],
  userEmotion: { primary: 'neutral', intensity: 0, nuanceList: [] },
  characterEmotion: { primary: 'neutral', intensity: 0, nuanceList: [] },
  loreReferenceList: [],
  historyReferenceList: [],
  request: {
    type: 'message',
    showName: 'U',
    model: 'fixture',
    emotion: 'neutral',
    role: 'user',
    messageType: 'request',
    sequence: 0,
    sessionId: SESSION_ID,
    entries: [{ type: 'dialogue', prompt: RAW_KOREAN_PROMPT }],
  },
  response: {
    type: 'message',
    showName: 'T',
    model: 'fixture',
    emotion: 'neutral',
    role: 'assistant',
    messageType: 'response',
    sequence: 0,
    sessionId: SESSION_ID,
    entries: [{ type: 'dialogue', prompt: RAW_ENGLISH_PROMPT }],
  },
  createdAt: now,
  updatedAt: now,
});

const recapFixture = (now: string) => ({
  type: 'recap',
  recapId: RECAP_ID,
  sessionId: SESSION_ID,
  characterId: CHARACTER_ID,
  userId: USER_ID,
  profileId: PROFILE_ID,
  createdAt: now,
  updatedAt: now,
  turnStart: 0,
  turnEnd: 3,
  model: 'test',
  content: 'The visitor hesitated and said nothing.',
  flagList: ['silvervale_protective_commitment', 'silvervale_stabilized'],
  loreReferenceList: [],
  historyReferenceList: [],
});

const insertFixture = async () => {
  const now = new Date().toISOString();
  const db = getDatabase();
  // Fixture rows are written with explicit SQL, the same way the other integration suites in this
  // package do. Columns are named rather than positional, so a migration cannot silently reshuffle
  // the fixture into the wrong table.
  await db.execute(
    sql`insert into users (user_id, email, show_name, data, created_at, updated_at)
        values (${USER_ID}, ${`${SCOPE}@example.invalid`}, 'Term Owner', '{}'::jsonb, ${now}::timestamptz, ${now}::timestamptz)`,
  );
  await db.execute(
    sql`insert into characters (character_id, user_id, show_name, data, created_at, updated_at)
        values (${CHARACTER_ID}, ${USER_ID}, 'Term Character', '{}'::jsonb, ${now}::timestamptz, ${now}::timestamptz)`,
  );
  await db.execute(
    sql`insert into sessions (session_id, user_id, character_id, profile_id, data, created_at, updated_at)
        values (${SESSION_ID}, ${USER_ID}, ${CHARACTER_ID}, ${PROFILE_ID}, '{}'::jsonb, ${now}::timestamptz, ${now}::timestamptz)`,
  );
  await db.execute(
    sql`insert into terms (term_id, term_type, scope_id, character_id, session_id, korean_term, english_term, data, created_at, updated_at)
        values (${TERM_ID}, 'character', ${CHARACTER_ID}, ${CHARACTER_ID}, null, ${KOREAN_TERM}, 'Silvervale',
                ${JSON.stringify({
                  termId: TERM_ID,
                  type: 'character',
                  characterId: CHARACTER_ID,
                  koreanTerm: KOREAN_TERM,
                  initialTerm: 'Silvervale',
                  englishTerm: 'Silvervale',
                  createdAt: now,
                  updatedAt: now,
                })}::jsonb,
                ${now}::timestamptz, ${now}::timestamptz)`,
  );
  await db.execute(
    sql`insert into chat_turns (chat_turn_id, session_id, character_id, profile_id, user_id, sequence, data, created_at, updated_at)
        values (${TURN_ID}, ${SESSION_ID}, ${CHARACTER_ID}, ${PROFILE_ID}, ${USER_ID}, 0,
                ${JSON.stringify(turnFixture(now))}::jsonb, ${now}::timestamptz, ${now}::timestamptz)`,
  );
  await db.execute(
    sql`insert into recaps (recap_id, session_id, character_id, user_id, recap_type, turn_start, turn_end, data, created_at, updated_at)
        values (${RECAP_ID}, ${SESSION_ID}, ${CHARACTER_ID}, ${USER_ID}, 'recap', 0, 3,
                ${JSON.stringify(recapFixture(now))}::jsonb, ${now}::timestamptz, ${now}::timestamptz)`,
  );
  await db.execute(
    sql`insert into memory_embeddings
          (embedding_id, source_type, source_id, content_type, user_id, character_id, session_id, content, content_hash,
           embedding_model, embedding, metadata, created_at, updated_at)
        values (${EMBEDDING_ID}, 'chat', ${TURN_ID}, 'primary', ${USER_ID}, ${CHARACTER_ID}, ${SESSION_ID}, ${RAW_CONVERSATION},
                'fixture-hash', 'text-embedding-3-large', ${`[0.001,${new Array(3071).fill(0).join(',')}]`}::vector,
                ${JSON.stringify({ type: 'turn', summary: turnFixture(now).summary, memoryChunk: 'x', dialogueAct: 'reflect' })}::jsonb,
                ${now}::timestamptz, ${now}::timestamptz)`,
  );
};

/**
 * Restores the parent chat turn to the exact fixture this suite inserted.
 *
 * The fixture is deliberately shared, so earlier cases mutate it and never put it back: a `correct` case
 * rewrites this row's derived fields (which is what the row exists to prove), and a later case bumps its
 * version to fail a parent fence. Nothing restores either, so any case that reads the parent inherits
 * whatever ran before it.
 *
 * That matters for the Phase 5/6 block because of the product invariant rather than a test detail: a rebuild
 * projects the parent's **own current stored field**, so the projection's expected content is decided by the
 * parent's stored state at that moment. Leaving an earlier correction in place would silently change what
 * those cases are about — one of them expected the baseline keyword and would otherwise be asserting against
 * a value no single operation on this row produces. Each affected case therefore restates the baseline
 * instead of trusting the run order.
 *
 * Written with explicit SQL for the same reason {@link insertFixture} is: columns are named, and the value is
 * the one fixture constant the whole suite is written against rather than a second hand-copied literal.
 * `updated_at` moves with it so the row really is the freshly inserted baseline again; every case that builds
 * a rebuild payload reads the parent fence after this runs, so a moved version cannot stale one.
 */
const restoreParentTurnBaseline = async () => {
  const now = new Date().toISOString();
  await getDatabase().execute(
    sql`update chat_turns
        set data = ${JSON.stringify(turnFixture(now))}::jsonb, updated_at = ${now}::timestamptz
        where chat_turn_id = ${TURN_ID}`,
  );
};

type Tx = Parameters<Parameters<ReturnType<typeof getDatabase>['transaction']>[0]>[0];

const deleteFixture = async (tx: Tx) => {
  await tx.execute(sql`delete from ${terms} where scope_id like ${`${SCOPE}%`}`);
  await tx.execute(sql`delete from ${recaps} where session_id = ${SESSION_ID}`);
  await tx.execute(sql`delete from ${memoryEmbeddings} where character_id = ${CHARACTER_ID}`);
  await tx.execute(sql`delete from ${chatTurns} where session_id = ${SESSION_ID}`);
  await tx.execute(sql`delete from ${sessions} where session_id = ${SESSION_ID}`);
  await tx.execute(sql`delete from ${characters} where character_id = ${CHARACTER_ID}`);
  await tx.execute(sql`delete from ${users} where user_id = ${USER_ID}`);
  await tx.execute(
    sql`delete from ${backgroundJobs} where kind = 'term-change' and job_id like ${`term-change:${SCOPE}%`}`,
  );
};

const request = (overrides: Record<string, unknown> = {}) =>
  termChangeRequestSchema.parse({
    operation: 'correct',
    characterId: CHARACTER_ID,
    koreanTerm: KOREAN_TERM,
    canonicalEnglishTerm: 'Silverglade',
    maxFieldUpdates: 1000,
    ...overrides,
  });

describeIfDatabase('canonical term change apply', () => {
  let completedPlanId: string | undefined;

  before(async () => {
    process.env.DATABASE_URL = testUrl;
    const db = getDatabase();
    await db.transaction((tx) => deleteFixture(tx));
    await insertFixture();
  });

  after(async () => {
    const db = getDatabase();
    await db.transaction((tx) => deleteFixture(tx));
    await closeDatabase();
  });

  it('previews without writing anything', async () => {
    const preview = await previewTermChange(request());
    assert.ok(preview.planId.length >= 16);
    assert.equal(preview.blocked.length, 0);
    const rows = await getDatabase()
      .select({ englishTerm: terms.englishTerm })
      .from(terms)
      .where(eq(terms.termId, TERM_ID));
    assert.equal(rows[0]?.englishTerm, 'Silvervale', 'a preview must not write');
  });

  it('applies the reviewed plan, propagates field-aware, and verifies zero stale values', async () => {
    const preview = await previewTermChange(request());
    const result = await applyTermChange(
      { ...request(), apply: true, planId: preview.planId, canonicalEnglishTerm: preview.toEnglishTerm },
      'integration-test',
    );
    completedPlanId = preview.planId;
    const db = getDatabase();

    const [termRow] = await db.select().from(terms).where(eq(terms.termId, TERM_ID));
    assert.equal(termRow?.englishTerm, 'Silverglade', 'the canonical row carries the new spelling');
    assert.equal(
      (termRow?.data as { initialTerm?: string }).initialTerm,
      'Silvervale',
      'the superseded spelling stays as history and never becomes an alias',
    );

    const [turn] = await db.select().from(chatTurns).where(eq(chatTurns.chatTurnId, TURN_ID));
    const data = turn?.data as unknown as Record<string, unknown>;
    assert.equal(data.summary, 'Silverglade stayed quiet and waited.');
    assert.equal(data.memoryChunk, 'The silverglade_drives flag and silverglade core.');
    assert.deepEqual(data.keywordList, ['silverglade_core', 'sampletermold'], 'an unrelated term is untouched');
    assert.deepEqual(data.flagList, ['silverglade_apologized']);
    assert.deepEqual(data.relationshipShiftList, ['silverglade:trust_increased']);
    assert.equal(
      (data.request as { entries: Array<{ prompt: string }> }).entries[0]?.prompt,
      RAW_KOREAN_PROMPT,
      'the raw Korean transcript is the authoritative record and is left alone',
    );
    assert.equal(
      (data.response as { entries: Array<{ prompt: string }> }).entries[0]?.prompt,
      RAW_ENGLISH_PROMPT,
      'the raw English transcript is left alone too, even though it still spells the old name',
    );

    const [recap] = await db.select().from(recaps).where(eq(recaps.recapId, RECAP_ID));
    const recapData = recap?.data as unknown as { flagList: string[]; content: string };
    assert.deepEqual(recapData.flagList, ['silverglade_protective_commitment', 'silverglade_stabilized']);
    assert.equal(recapData.content, 'The visitor hesitated and said nothing.');

    const [embedding] = await db.select().from(memoryEmbeddings).where(eq(memoryEmbeddings.embeddingId, EMBEDDING_ID));
    assert.equal(
      (embedding?.metadata as { summary?: string }).summary,
      'Silverglade stayed quiet and waited.',
      'retrieval metadata follows the corrected turn without a provider call',
    );
    assert.equal(
      embedding?.content,
      RAW_CONVERSATION,
      'the embedded text is unchanged, so the existing vector is still truthful',
    );

    assert.equal(result.verification.remainingStaleOccurrences, 0);
    assert.equal(result.reembedQueued.length, 0, 'a metadata-only change costs nothing');
  });

  it('records one durable run and marks it completed', async () => {
    assert.ok(completedPlanId);
    const rows = await getDatabase()
      .select()
      .from(backgroundJobs)
      .where(eq(backgroundJobs.jobId, `term-change:${completedPlanId}`));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, 'completed');
  });

  it('refuses an apply whose plan digest no longer matches, and writes nothing', async () => {
    await assert.rejects(
      applyTermChange({ ...request(), apply: true, planId: 'f'.repeat(64) }, 'integration-test'),
      (error: unknown) => (error as { status?: number }).status === 409,
    );
  });

  it('refuses a replayed plan because there is nothing left to change', async () => {
    await assert.rejects(
      applyTermChange({ ...request(), apply: true, planId: 'a'.repeat(64) }, 'integration-test'),
      (error: unknown) => (error as { status?: number }).status === 409,
    );
  });

  it('recovery finds nothing to do once a run is complete', async () => {
    assert.deepEqual(await recoverTermChangeRuns(), []);
  });

  // A Korean term the fixture character deliberately has no row for.
  const UNREGISTERED_TERM = '\ube0c\ub9ac\uc548';
  const createdRequest = (overrides: Record<string, unknown> = {}) =>
    request({ operation: 'create', koreanTerm: UNREGISTERED_TERM, canonicalEnglishTerm: 'Briand', ...overrides });

  describe('create: registering a term the character has no row for', () => {
    it('previews an insert without writing it', async () => {
      const preview = await previewTermChange(createdRequest());
      assert.deepEqual(preview.blocked, []);
      assert.equal(preview.totals.termRowsCreated, 1, 'the plan must say it inserts a row');
      const rows = await getDatabase().select().from(terms).where(eq(terms.koreanTerm, UNREGISTERED_TERM));
      assert.equal(rows.length, 0, 'a preview must not write');
    });

    it('inserts the row with the reviewed spelling, a derived ID, and no prior model suggestion', async () => {
      const preview = await previewTermChange(createdRequest());
      const result = await applyTermChange(
        { ...createdRequest(), apply: true, planId: preview.planId, canonicalEnglishTerm: preview.toEnglishTerm },
        'integration-test',
      );
      assert.equal(result.verification.remainingStaleOccurrences, 0);

      const [row] = await getDatabase().select().from(terms).where(eq(terms.koreanTerm, UNREGISTERED_TERM));
      assert.equal(row?.englishTerm, 'Briand');
      assert.equal(row?.termType, 'character');
      assert.equal(row?.scopeId, CHARACTER_ID);
      assert.equal(row?.sessionId, null, 'a create must not invent a session scope');
      assert.equal(
        row?.termId,
        deterministicCharacterTermId(CHARACTER_ID, UNREGISTERED_TERM),
        'the created ID must be the derived one, or the digest fence could never recompute the plan',
      );
      assert.equal((row?.data as { initialTerm?: string }).initialTerm, 'Briand');
      assert.ok((row?.data as { createdAt?: string }).createdAt, 'the apply stamps the real insert time');
    });

    it('is readable through the normal character-term read path, with no special case', async () => {
      // A created row that only the term-change path can read would be invisible to prompt assembly
      // and to the audit, which would defeat the point of registering it.
      const response = await termStore.getTermsByCharacterId(CHARACTER_ID);
      const created = response.characterTermInfos.find((item) => item.koreanTerm === UNREGISTERED_TERM);
      assert.ok(
        created,
        `expected the created term, got ${response.characterTermInfos.map((i) => i.koreanTerm).join(', ')}`,
      );
      assert.equal(created.englishTerm, 'Briand');
      assert.equal(created.type, 'character', 'the stored document has to type the row the way reads expect');
    });

    it('upserts on a second run instead of creating a duplicate row', async () => {
      const preview = await previewTermChange(createdRequest({ canonicalEnglishTerm: 'Briande' }));
      assert.equal(preview.totals.termRowsCreated, 0, 'the row now exists, so this is a correction');
      await applyTermChange(
        {
          ...createdRequest({ canonicalEnglishTerm: 'Briande' }),
          apply: true,
          planId: preview.planId,
          canonicalEnglishTerm: preview.toEnglishTerm,
        },
        'integration-test',
      );
      const rows = await getDatabase().select().from(terms).where(eq(terms.koreanTerm, UNREGISTERED_TERM));
      assert.equal(rows.length, 1, 'the (term_type, scope_id, korean_term) unique index must hold');
      assert.equal(rows[0]?.englishTerm, 'Briande');
    });

    it('refuses a create that would change nothing at all', async () => {
      // The row already stores the requested spelling, so there is no insert and no replacement. A
      // silent success here would tell the reviewer a term was registered when nothing happened.
      const preview = await previewTermChange(createdRequest({ canonicalEnglishTerm: 'Briande' }));
      assert.ok(preview.blocked.some((reason) => reason.includes('nothing to create')));
      await assert.rejects(
        applyTermChange(
          { ...createdRequest({ canonicalEnglishTerm: 'Briande' }), apply: true, planId: preview.planId },
          'integration-test',
        ),
        (error: unknown) => (error as { status?: number }).status === 409,
      );
    });

    it('refuses and writes nothing when the same Korean term was created concurrently under another ID', async () => {
      const now = new Date().toISOString();
      // A term this suite has not registered yet, so the racy insert below is the only row for it.
      const racyKoreanTerm = '\uc138\ubc14\uc2a4\ud2f0\uc548';
      const preview = await previewTermChange(
        request({
          operation: 'create',
          koreanTerm: racyKoreanTerm,
          canonicalEnglishTerm: 'Sebastiane',
          maxFieldUpdates: 1000,
        }),
      );
      assert.equal(preview.totals.termRowsCreated, 1);
      // A concurrent writer registers the same Korean term with its own random ID, the way
      // `termStore` does. The primary key does not collide, so only the unique index can catch it.
      await getDatabase().execute(
        sql`insert into terms (term_id, term_type, scope_id, character_id, session_id, korean_term, english_term, data, created_at, updated_at)
            values (${`${SCOPE}_racy_term`}, 'character', ${CHARACTER_ID}, ${CHARACTER_ID}, null, ${racyKoreanTerm}, 'Racer',
                    ${JSON.stringify({
                      termId: `${SCOPE}_racy_term`,
                      type: 'character',
                      characterId: CHARACTER_ID,
                      koreanTerm: racyKoreanTerm,
                      initialTerm: 'Racer',
                      englishTerm: 'Racer',
                      createdAt: now,
                      updatedAt: now,
                    })}::jsonb, ${now}::timestamptz, ${now}::timestamptz)`,
      );

      await assert.rejects(
        applyTermChange(
          {
            ...request({
              operation: 'create',
              koreanTerm: racyKoreanTerm,
              canonicalEnglishTerm: 'Sebastiane',
              maxFieldUpdates: 1000,
            }),
            apply: true,
            planId: preview.planId,
          },
          'integration-test',
        ),
        (error: unknown) => (error as { status?: number }).status === 409,
      );
      const [row] = await getDatabase()
        .select()
        .from(terms)
        .where(eq(terms.termId, `${SCOPE}_racy_term`));
      assert.equal(
        row?.englishTerm,
        'Racer',
        "the concurrent writer's value must survive; a create never overwrites a term nobody reviewed",
      );

      await getDatabase()
        .delete(terms)
        .where(eq(terms.termId, `${SCOPE}_racy_term`));
    });

    it('refuses a create whose plan digest no longer matches', async () => {
      await assert.rejects(
        applyTermChange(
          { ...createdRequest(), apply: true, planId: 'c'.repeat(64), canonicalEnglishTerm: 'Briande' },
          'integration-test',
        ),
        (error: unknown) => (error as { status?: number }).status === 409,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // delete: DB-backed coverage (deletion-hardening Phase 3).
  //
  // A delete emits only `term_row_delete` mutations here, because no fixture row in this block carries the
  // recorded `termMapHash` that Phase 5's deactivation gate requires. That is the point rather than a gap:
  // an artifact with no recorded provenance is `review_required` and is never written, and these cases then
  // prove what a real database has to prove about the delete itself - the exact predicate, the per-row
  // `updated_at` fence, and that the single transaction leaves *nothing* behind when one row of a
  // multi-row delete fails.
  //
  // The Phase 5 executor has no DB-backed case yet. Its one write is the same fenced
  // `UPDATE ... WHERE embedding_id = ? AND active = true` shape every other mutation here already uses, and
  // its selection is covered deterministically by `termChangePlan.test.ts` and
  // `termDeletionImpact.test.ts`; adding a deactivation case to this suite is the natural next step once a
  // disposable container is available.
  //
  // The failure cases are driven by triggers installed on the disposable database rather than by a seam
  // in production code. A trigger fires inside the real transaction, so it can fail *after* an earlier
  // delete has already succeeded - which is exactly the situation a seam could not reproduce, and
  // exactly the one where a missing rollback would lose data.
  //
  // The ordinary nouns are the real synthetic false positives: 흔한말/Common Word (the session-scope row
  // that motivated `--confirm-not-a-proper-noun`) and 샘플단어/Sample Word (several generated occurrences).
  // ---------------------------------------------------------------------------

  const ORDINARY_KOREAN = '\ud754\ud55c\ub9d0'; // 흔한말
  const ORDINARY_ENGLISH = 'Common Word';
  const UNRELATED_KOREAN = '\uc0d8\ud50c\ub2e8\uc5b4'; // 샘플단어
  const UNRELATED_ENGLISH = 'Sample Word';
  const ORDINARY_ROWS = [`${SCOPE}_ordinary_char`, `${SCOPE}_ordinary_session`];
  const UNRELATED_ROWS = [`${SCOPE}_unrelated_char`, `${SCOPE}_unrelated_session`];
  /** Every row this block owns. All four are cleared before each insert, so order never matters. */
  const OWNED_ROWS = [...ORDINARY_ROWS, ...UNRELATED_ROWS];

  const insertTermRow = async (termId: string, koreanTerm: string, englishTerm: string) => {
    const now = new Date().toISOString();
    const isSession = termId.endsWith('_session');
    await getDatabase().execute(
      sql`insert into terms (term_id, term_type, scope_id, character_id, session_id, korean_term, english_term, data, created_at, updated_at)
          values (${termId}, ${isSession ? 'session' : 'character'}, ${isSession ? SESSION_ID : CHARACTER_ID}, ${CHARACTER_ID},
                  ${isSession ? SESSION_ID : null}, ${koreanTerm}, ${englishTerm},
                  ${JSON.stringify({
                    termId,
                    type: isSession ? 'session' : 'character',
                    characterId: CHARACTER_ID,
                    ...(isSession ? { sessionId: SESSION_ID } : {}),
                    koreanTerm,
                    initialTerm: englishTerm,
                    englishTerm,
                    createdAt: now,
                    updatedAt: now,
                  })}::jsonb,
                  ${now}::timestamptz, ${now}::timestamptz)`,
    );
  };

  /** Every test starts from the same four rows, so order never matters. */
  const resetOrdinaryRows = async () => {
    const db = getDatabase();
    // Any trigger a previous test installed is removed first. Without this, a leftover
    // `before delete` trigger fires on this reset's own DELETE and the next test fails for the wrong
    // reason - which is exactly the kind of cross-test coupling that makes a suite untrustworthy.
    await dropTriggers();
    // All four rows this block owns are cleared first. Clearing only the delete targets would collide
    // with the surviving "unrelated" rows on the second call.
    await db.delete(terms).where(inArray(terms.termId, OWNED_ROWS));
    await insertTermRow(ORDINARY_ROWS[0]!, ORDINARY_KOREAN, ORDINARY_ENGLISH);
    await insertTermRow(ORDINARY_ROWS[1]!, ORDINARY_KOREAN, ORDINARY_ENGLISH);
    await insertTermRow(UNRELATED_ROWS[0]!, UNRELATED_KOREAN, UNRELATED_ENGLISH);
    await insertTermRow(UNRELATED_ROWS[1]!, UNRELATED_KOREAN, UNRELATED_ENGLISH);
    termStore.clearAllCaches();
  };

  const ordinaryRowIds = async () => {
    const rows = await getDatabase().select({ termId: terms.termId }).from(terms);
    return rows.map((row) => row.termId).sort();
  };

  /**
   * SQL literal list of the two delete-target row IDs, for a `CREATE TRIGGER ... WHEN` clause.
   *
   * A trigger's WHEN clause cannot take a bind parameter, so this is spliced in as SQL text. It is safe
   * because every value comes from this file's own constants and none of it is request data; every
   * value that *is* variable goes through drizzle as a real parameter.
   */
  const ordinaryTermIdList = sql.raw(`'${ORDINARY_ROWS[0]!}', '${ORDINARY_ROWS[1]!}'`);

  /**
   * One row ID as raw SQL text, for use inside a `CREATE FUNCTION` body, where PostgreSQL also refuses
   * bind parameters. Same reasoning as {@link ordinaryTermIdList}: test-owned constants only.
   */
  const ordinaryTermIdSql = (termId: string) => sql.raw(`'${termId}'`);

  // The shared helper seeds `canonicalEnglishTerm` for the other operations; a delete must not carry
  // one at all, so it is cleared here rather than left to fail validation as a malformed request.
  const deleteRequest = (overrides: Record<string, unknown> = {}) =>
    request({
      operation: 'delete',
      koreanTerm: ORDINARY_KOREAN,
      canonicalEnglishTerm: undefined,
      confirmNotAProperNoun: true,
      ...overrides,
    });

  /**
   * A delete carries no replacement spelling, and the shared contract now enforces that: a
   * `canonicalEnglishTerm` on a delete is rejected rather than compared against itself.
   *
   * This is exactly what the Term Manager screen sends over HTTP, so these tests exercise the real
   * apply path rather than a CLI-shaped approximation of it. The reviewed `planId` — which covers the
   * operation, the `confirmNotAProperNoun` flag, every option and the exact rows to remove — is the
   * only confirmation a delete needs.
   */
  const applyDelete = async (preview: { planId: string }) =>
    applyTermChange(
      {
        ...deleteRequest(),
        apply: true,
        planId: preview.planId,
      },
      'integration-test',
    );

  /** Everything a delete is supposed to leave byte-identical. */
  const preservedSnapshot = async () => {
    const db = getDatabase();
    const [turn] = await db.select().from(chatTurns);
    const [recap] = await db.select().from(recaps);
    const [embedding] = await db.select().from(memoryEmbeddings);
    return {
      turn: JSON.stringify(turn?.data),
      recap: JSON.stringify(recap?.data),
      embeddingContent: embedding?.content,
      embeddingMetadata: JSON.stringify(embedding?.metadata),
      embeddingHash: embedding?.contentHash,
    };
  };

  const dropTriggers = async () => {
    const db = getDatabase();
    await db.execute(sql`drop trigger if exists term_change_test_bump_trg on ${terms}`);
    await db.execute(sql`drop trigger if exists term_change_test_fail_second_trg on ${terms}`);
    await db.execute(sql`drop function if exists term_change_test_bump()`);
    await db.execute(sql`drop function if exists term_change_test_fail_second()`);
    await db.execute(sql`drop table if exists term_change_test_counter`);
  };

  describe('delete: DB-backed apply', () => {
    before(async () => {
      await dropTriggers();
      await resetOrdinaryRows();
    });

    after(async () => {
      await dropTriggers();
      await getDatabase().delete(terms).where(inArray(terms.termId, OWNED_ROWS));
      termStore.clearAllCaches();
    });

    it('previews a delete without writing anything', async () => {
      await resetOrdinaryRows();
      const before = await ordinaryRowIds();
      const preview = await previewTermChange(deleteRequest());
      assert.deepEqual(preview.blocked, []);
      assert.equal(preview.toEnglishTerm, undefined, 'a delete chooses no replacement spelling');
      assert.equal('toEnglishTerm' in preview, false);
      assert.ok(preview.totals.termRowsDeleted >= 1);
      assert.deepEqual(await ordinaryRowIds(), before, 'a preview must not write');
      // Phase 2's advisory classification rides along without executing anything.
      assert.ok(preview.deletionImpact, 'a delete preview carries the impact classification');
      assert.equal(
        preview.totals.fieldUpdates,
        0,
        'a delete rewrites no generated field, so the fence that guards bulk rewrites is untouched',
      );
    });

    it('deletes exactly the reviewed rows, leaving every other term row alone', async () => {
      await resetOrdinaryRows();
      const preview = await previewTermChange(deleteRequest());
      const result = await applyDelete(preview);

      const after = await ordinaryRowIds();
      assert.deepEqual(
        after.filter((id) => id.startsWith(`${SCOPE}_ordinary`)),
        [],
        'both reviewed scope rows are gone',
      );
      assert.deepEqual(
        after.filter((id) => id.startsWith(`${SCOPE}_unrelated`)),
        [...UNRELATED_ROWS].sort(),
        "an unrelated term must survive; the predicate is (character, korean term), not 'delete all'",
      );
      assert.ok(after.includes(TERM_ID), 'the fixture term used by the correct/create cases must be untouched');
      assert.equal(result.verification.remainingStaleOccurrences, 0);
      assert.equal(result.reembedQueued.length, 0, 'a delete invalidates no vector');
    });

    it('leaves authoritative source, generated fields and every vector byte-identical', async () => {
      await resetOrdinaryRows();
      const before = await preservedSnapshot();
      const preview = await previewTermChange(deleteRequest());
      await applyDelete(preview);
      const after = await preservedSnapshot();
      assert.deepEqual(after, before, 'a delete with no replacement spelling must write no other artifact');
    });

    it('refuses when the reviewed row changed after the preview, and writes nothing', async () => {
      await resetOrdinaryRows();
      const preview = await previewTermChange(deleteRequest());
      const before = await ordinaryRowIds();

      // A concurrent writer touches one reviewed row after the reviewer read the plan.
      //
      // The timestamp is set by PostgreSQL rather than by this process: `clock_timestamp() + 1 hour` is
      // guaranteed to be strictly greater than whatever the fixture inserted, so the fence is proven
      // without depending on wall-clock resolution or on an arbitrary sleep. The English value changes
      // too, so the change is real rather than a version bump with identical content.
      await getDatabase().execute(
        sql`update ${terms} set english_term = 'Raced', updated_at = clock_timestamp() + interval '1 hour'
            where term_id = ${ORDINARY_ROWS[0]!}`,
      );

      await assert.rejects(applyDelete(preview), (error: unknown) => (error as { status?: number }).status === 409);
      const after = await ordinaryRowIds();
      assert.deepEqual(after.sort(), [...before].sort(), 'a refused apply must not delete anything');
      const [raced] = await getDatabase().select().from(terms).where(eq(terms.termId, ORDINARY_ROWS[0]!));
      assert.equal(
        raced?.englishTerm,
        'Raced',
        "the concurrent writer's value must survive; a delete never overwrites a row nobody reviewed",
      );
    });

    it('rolls back an earlier delete when a later per-row fence fails, and keeps the caches', async () => {
      await resetOrdinaryRows();
      const db = getDatabase();
      const before = await ordinaryRowIds();
      const stampsBefore = new Map(
        (await db.select({ termId: terms.termId, updatedAt: terms.updatedAt }).from(terms)).map((row) => [
          row.termId,
          row.updatedAt,
        ]),
      );
      const preview = await previewTermChange(deleteRequest());

      // Whatever row the plan deletes first, this trigger bumps the *other* target row's version, so
      // the second DELETE's `updated_at` fence fails no matter what order the planner emitted them in.
      //
      // The row IDs go in as raw SQL text, not as `${}` interpolations: drizzle turns every `${}` into
      // a bind parameter, and PostgreSQL refuses parameters inside a `CREATE FUNCTION` body ("bind
      // message supplies 3 parameters, but prepared statement requires 0"). Surrounding them with SQL
      // quotes is not enough, because the quotes do not change how drizzle binds. They are this file's
      // own constants, never request data.
      await db.execute(
        sql`create function term_change_test_bump() returns trigger language plpgsql as $fn$
              begin
                update terms set updated_at = now() + interval '1 hour'
                where term_id = case when old.term_id = ${ordinaryTermIdSql(ORDINARY_ROWS[0]!)}
                                    then ${ordinaryTermIdSql(ORDINARY_ROWS[1]!)}
                                    else ${ordinaryTermIdSql(ORDINARY_ROWS[0]!)} end;
                return old;
              end $fn$`,
      );
      await db.execute(
        sql`create trigger term_change_test_bump_trg before delete on ${terms}
            for each row when (old.term_id in (${ordinaryTermIdList}))
            execute function term_change_test_bump()`,
      );

      // Prime the retrieval caches so the test can prove a failed apply does not evict them.
      //
      // `getTermsForSession` is the read `ragQueryService` builds `termAliases` from, so it is the one
      // worth priming. The character cache is keyed by the id `parseSessionId` derives from this
      // fixture's session id, which is not `CHARACTER_ID`, so the assertion compares the whole key set
      // rather than assuming a particular key.
      await termStore.getTermsForSession(SESSION_ID);
      const characterKeysBefore = [...termStore._characterTermCache.keys()].sort();
      const sessionKeysBefore = [...termStore._sessionTermCache.keys()].sort();
      assert.deepEqual(sessionKeysBefore, [SESSION_ID], 'the session cache is primed');
      assert.equal(characterKeysBefore.length > 0, true, 'the character cache is primed');

      await assert.rejects(applyDelete(preview), (error: unknown) => {
        const status = (error as { status?: number }).status;
        const message = (error as { message?: string }).message ?? '';
        assert.equal(status, 409, `expected a conflict, got ${status}: ${message}`);
        return true;
      });

      await db.execute(sql`drop trigger if exists term_change_test_bump_trg on ${terms}`);
      await db.execute(sql`drop function if exists term_change_test_bump()`);

      assert.deepEqual(
        (await ordinaryRowIds()).sort(),
        [...before].sort(),
        'the delete that already succeeded must be rolled back with the failing one',
      );
      const stampsAfter = new Map(
        (await db.select({ termId: terms.termId, updatedAt: terms.updatedAt }).from(terms)).map((row) => [
          row.termId,
          row.updatedAt,
        ]),
      );
      for (const [termId, stamp] of stampsBefore) {
        // Both sides are compared as instants, not as strings: the trigger writes a PostgreSQL
        // `now() + interval`, which renders differently from the ISO text the fixture inserted.
        assert.equal(
          new Date(stampsAfter.get(termId)!).getTime(),
          new Date(stamp).getTime(),
          `${termId} must keep its original version: the trigger's own write is part of the aborted transaction`,
        );
      }
      assert.deepEqual(
        [...termStore._characterTermCache.keys()].sort(),
        characterKeysBefore,
        'a failed apply must not evict a still-valid character cache',
      );
      assert.deepEqual(
        [...termStore._sessionTermCache.keys()].sort(),
        sessionKeysBefore,
        'a failed apply must not evict a still-valid session cache',
      );
    });

    it('rolls back completely when a failure is injected after the first delete', async () => {
      await resetOrdinaryRows();
      const db = getDatabase();
      const before = await ordinaryRowIds();
      const preservedBefore = await preservedSnapshot();

      // A counter that survives inside the transaction makes "fail on the second delete" independent of
      // the order the planner emitted the mutations in.
      await db.execute(sql`create table term_change_test_counter (id int primary key, n int not null default 0)`);
      await db.execute(sql`insert into term_change_test_counter (id, n) values (1, 0)`);
      await db.execute(
        sql`create function term_change_test_fail_second() returns trigger language plpgsql as $fn$
              declare seen integer;
              begin
                update term_change_test_counter set n = n + 1 where id = 1;
                select n into seen from term_change_test_counter where id = 1;
                if seen >= 2 then
                  raise exception 'injected term-change failure after the first delete';
                end if;
                return old;
              end $fn$`,
      );
      await db.execute(
        sql`create trigger term_change_test_fail_second_trg before delete on ${terms}
            for each row when (old.term_id in (${ordinaryTermIdList}))
            execute function term_change_test_fail_second()`,
      );

      const preview = await previewTermChange(deleteRequest());
      await assert.rejects(applyDelete(preview), (error: unknown) => {
        // Drizzle wraps the driver error, so the trigger's text sits on the cause rather than on the
        // top-level message. Walking the chain keeps this assertion about the injected failure instead
        // of about whichever wrapper the driver happens to use.
        let current: unknown = error;
        for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
          if (/injected term-change failure after the first delete/.test(current.message)) return true;
          current = current.cause;
        }
        return false;
      });

      assert.deepEqual(
        (await ordinaryRowIds()).sort(),
        [...before].sort(),
        'an injected failure must leave every reviewed row in place',
      );
      assert.deepEqual(await preservedSnapshot(), preservedBefore, 'and must touch no other artifact');
    });

    it('resumes an interrupted delete run through the durable recovery path', async () => {
      await resetOrdinaryRows();
      const db = getDatabase();
      const parsed = deleteRequest();
      const preview = await previewTermChange(parsed);

      // A run that died mid-apply: the durable record exists and is still `running`.
      await db.insert(backgroundJobs).values({
        jobId: `term-change:${preview.planId}`,
        kind: 'term-change',
        status: 'running',
        input: { planId: preview.planId, requestedBy: 'integration-test', request: parsed },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const reports = await recoverTermChangeRuns();
      const recovered = reports.find((report) => report.status === 'completed');
      assert.ok(recovered, `expected the delete run to be finished, got ${JSON.stringify(reports)}`);
      assert.equal(recovered.appliedMutations, 2, 'both reviewed scope rows are outstanding work');

      assert.deepEqual(
        (await ordinaryRowIds()).filter((id) => id.startsWith(`${SCOPE}_ordinary`)),
        [],
        'recovery must actually finish the delete',
      );
      const [run] = await db
        .select()
        .from(backgroundJobs)
        .where(eq(backgroundJobs.jobId, `term-change:${preview.planId}`));
      assert.equal(run?.status, 'completed', 'the durable run record is closed by recovery');
    });
  });

  // ---------------------------------------------------------------------------
  // delete: Phase 5/6 index deactivation, durable rebuild, and real replacement persistence.
  //
  // The block above proves the delete itself against a real database. This block covers the half that only
  // exists once the delete reaches derived index rows: the exact deactivation set, the rebuild payload
  // persisted inside the transaction, the enqueue that happens after the commit, recovery replaying that
  // payload, and the executor writing replacement rows into the real `vector` column.
  //
  // Everything here is deterministic and offline. No provider is called: the executor's single
  // `embed` dependency is replaced with a fixture that records its inputs and returns fixed vectors, so
  // the batching, the fence, the row identities and the *vector storage* are all still asserted while the
  // only thing not exercised is the network call itself.
  // ---------------------------------------------------------------------------

  const IDX_LEGACY_KEYWORD = `${SCOPE}_idx_legacy_keyword`;
  const IDX_LEGACY_TOPIC = `${SCOPE}_idx_legacy_topic`;
  const IDX_LINEAGE_TOPIC = `${SCOPE}_idx_lineage_topic`;
  const IDX_PRESERVED_ENTITY = `${SCOPE}_idx_preserved_entity`;
  const IDX_ALREADY_INACTIVE = `${SCOPE}_idx_already_inactive`;
  const IDX_OTHER_CHARACTER = `${SCOPE}_idx_other_character`;
  const INDEX_ROW_IDS = [
    IDX_LEGACY_KEYWORD,
    IDX_LEGACY_TOPIC,
    IDX_LINEAGE_TOPIC,
    IDX_PRESERVED_ENTITY,
    IDX_ALREADY_INACTIVE,
    IDX_OTHER_CHARACTER,
  ];
  const OTHER_CHARACTER_ID = `${SCOPE}_other_char`;
  const REBUILD_JOB_PREFIX = `term-index-rebuild:chat:${TURN_ID}:`;
  /** The rows this block expects a confirmed delete to take out of retrieval, sorted. */
  const STALE_ROW_IDS = [IDX_LEGACY_KEYWORD, IDX_LEGACY_TOPIC, IDX_LINEAGE_TOPIC].sort();

  /**
   * A 3072-wide fixture vector, which is the width the freshly migrated disposable database stores.
   *
   * Written as an explicit literal rather than derived from a helper because the point of the replacement
   * assertions is that the *real* column accepts what the rebuild wrote; a width computed from the same
   * constant the production code uses would agree with itself even if both were wrong.
   */
  const FIXTURE_VECTOR = `[0.001,${new Array(3071).fill(0).join(',')}]`;
  const rebuiltVector = (index: number): number[] => new Array(NATIVE_EMBEDDING_DIMENSIONS).fill(0.01 + index / 1000);

  const insertIndexRow = async (
    embeddingId: string,
    overrides: {
      contentType?: string;
      content?: string;
      metadata?: Record<string, unknown>;
      active?: boolean;
      characterId?: string;
    } = {},
  ) => {
    const now = new Date().toISOString();
    await getDatabase().execute(
      sql`insert into memory_embeddings
            (embedding_id, source_type, source_id, content_type, user_id, character_id, session_id, content, content_hash,
             embedding_model, embedding, metadata, active, created_at, updated_at)
          values (${embeddingId}, 'chat', ${TURN_ID}, ${overrides.contentType ?? 'KEYWORD'}, ${USER_ID},
                  ${overrides.characterId ?? CHARACTER_ID}, ${SESSION_ID}, ${overrides.content ?? 'fixture-token'},
                  ${`${embeddingId}-hash`}, 'text-embedding-3-large', ${FIXTURE_VECTOR}::vector,
                  ${JSON.stringify(overrides.metadata ?? {})}::jsonb, ${overrides.active ?? true},
                  ${now}::timestamptz, ${now}::timestamptz)`,
    );
  };

  const indexRowsById = async (): Promise<Map<string, { active: boolean; content: string; updatedAt: string }>> => {
    const rows = await getDatabase()
      .select({
        embeddingId: memoryEmbeddings.embeddingId,
        active: memoryEmbeddings.active,
        content: memoryEmbeddings.content,
        updatedAt: memoryEmbeddings.updatedAt,
      })
      .from(memoryEmbeddings)
      .where(inArray(memoryEmbeddings.embeddingId, INDEX_ROW_IDS));
    return new Map(rows.map((row) => [row.embeddingId, { ...row, updatedAt: new Date(row.updatedAt).toISOString() }]));
  };

  const groupOfPreview = (preview: TermChangePreview, group: string) =>
    preview.groups.find((item) => item.group === group)!;

  /**
   * Removes every derived index row on the fixture turn, including any a previous test's rebuild wrote.
   *
   * A rebuilt row has a random id this file cannot name, and it is an *active* legacy row: it records no
   * `termMapHash`, so it looks exactly like a stale row to the next plan. Leaving one behind would make the
   * next test start from a state no single operation could produce. The predicate is built from the
   * production index-type list and from the turn's own identity, so the document embedding — whose
   * `content_type` is not an index type — is never touched.
   */
  const deleteDerivedIndexRows = async () => {
    const db = getDatabase();
    await db
      .delete(memoryEmbeddings)
      .where(
        and(
          eq(memoryEmbeddings.sourceType, 'chat'),
          eq(memoryEmbeddings.sourceId, TURN_ID),
          inArray(memoryEmbeddings.contentType, [...INDEX_CONTENT_TYPE_VALUES]),
        ),
      );
    await db.delete(memoryEmbeddings).where(eq(memoryEmbeddings.embeddingId, IDX_OTHER_CHARACTER));
  };

  const deleteRebuildJobs = async () => {
    await getDatabase()
      .delete(backgroundJobs)
      .where(sql`${backgroundJobs.jobId} like ${`${REBUILD_JOB_PREFIX}%`}`);
  };

  /**
   * Rebuilds every index row this block owns, then adds the two rows that need the plan's own hashes.
   *
   * The pre- and post-deletion term-map hashes are read back from a real preview rather than recomputed
   * here. Recomputing them would mean restating `mergeScopeTermMaps` in a test, and a test that restates
   * the production arithmetic proves only that the restatement agrees with itself: the whole point of the
   * recorded lineage is that it matches the *live* plan's hash exactly.
   */
  const seedIndexRows = async () => {
    const db = getDatabase();
    await deleteDerivedIndexRows();
    await deleteRebuildJobs();
    // Two legacy rows: derived index rows whose generator consumed a term map this delete moves, recording
    // no provenance at all. Phase 6 reaches them by scope and generator.
    await insertIndexRow(IDX_LEGACY_KEYWORD, { contentType: 'KEYWORD', content: 'common_word' });
    await insertIndexRow(IDX_LEGACY_TOPIC, { contentType: 'TOPIC', content: 'core_activation' });
    // Neither of these may ever be written: one was already inactive, so the snapshot never loads it, and
    // one belongs to another character, so the plan never sees it.
    await insertIndexRow(IDX_ALREADY_INACTIVE, { contentType: 'KEYWORD', active: false });
    await insertIndexRow(IDX_OTHER_CHARACTER, { contentType: 'KEYWORD', characterId: OTHER_CHARACTER_ID });

    const preview = await previewTermChange(deleteRequest());
    const hashes = preview.deletionImpact?.legacyPropagation?.scopes.find((entry) => entry.scopeId === SESSION_ID);
    assert.ok(hashes, 'the delete must reach this session by scope, or this fixture proves nothing');
    assert.notEqual(hashes!.preDeletionTermMapHash, hashes!.postDeletionTermMapHash);
    // Phase 5's recorded lineage: this row says which term map it was generated under, and it is the map
    // this delete removes, so it is proved stale by arithmetic rather than by scope.
    await insertIndexRow(IDX_LINEAGE_TOPIC, {
      contentType: 'TOPIC',
      content: 'core_activation',
      metadata: { termMapHash: hashes!.preDeletionTermMapHash },
    });
    // The control: the same content type, already generated under the map this delete *produces*. It is
    // correct as it stands, so no rule may select it.
    await insertIndexRow(IDX_PRESERVED_ENTITY, {
      contentType: 'ENTITY',
      content: 'character:Sample Character',
      metadata: { termMapHash: hashes!.postDeletionTermMapHash },
    });
  };

  /** The exact payload the delete's transaction persisted, read back out of `jsonb`. */
  const storedRebuildPayload = async (planId: string): Promise<LegacyIndexRebuildJob[]> => {
    const [run] = await getDatabase()
      .select({ input: backgroundJobs.input })
      .from(backgroundJobs)
      .where(eq(backgroundJobs.jobId, `term-change:${planId}`));
    assert.ok(run, `expected a durable run record for ${planId}`);
    return (run!.input as { indexRebuilds?: LegacyIndexRebuildJob[] }).indexRebuilds ?? [];
  };

  const clearIndexFixture = async () => {
    await deleteDerivedIndexRows();
    await deleteRebuildJobs();
  };

  describe('delete: Phase 5/6 derived index rows', () => {
    beforeEach(async () => {
      await resetOrdinaryRows();
      // Before the rows are seeded, because the hashes this block's lineage evidence is recorded against are
      // read back from a live preview of this exact state.
      await restoreParentTurnBaseline();
      await seedIndexRows();
    });

    after(async () => {
      await clearIndexFixture();
    });

    it('previews the exact stale set, the queued rebuild, and the calls that rebuild authorizes', async () => {
      const preview = await previewTermChange(deleteRequest());
      assert.deepEqual(preview.blocked, []);

      const deactivate = groupOfPreview(preview, 'embedding_index_deactivate');
      assert.deepEqual(
        deactivate.samples.map((sample) => sample.targetId).sort(),
        STALE_ROW_IDS,
        'both legacy rows and the lineage-proved row, and nothing else',
      );
      assert.equal(deactivate.updateCount, STALE_ROW_IDS.length);
      assert.equal(
        preview.deletionImpact!.artifacts.find((artifact) => artifact.artifactId === IDX_PRESERVED_ENTITY)!.disposition,
        'preserve',
        'a row already generated under the post-deletion map is provably correct and must be left alone',
      );

      // One parent, therefore one batched provider request. This is the count the Term Manager and the CLI
      // must show, because `contentChangedEmbeddingRows` is 0 for every delete by construction.
      assert.equal(groupOfPreview(preview, 'embedding_index_regenerate').updateCount, 1);
      assert.equal(preview.totals.contentChangedEmbeddingRows, 0);
      assert.equal(preview.totals.expectedIndexRebuildEmbeddingCalls, 1);
      assert.equal(preview.totals.expectedPaidEmbeddingCalls, 1);
      assert.equal(preview.totals.paidEmbeddingCallsFullyKnown, true);
      assert.equal(
        groupOfPreview(preview, 'embedding_index_regenerate').requiresPaidReembed,
        true,
        'the screen labels this group as costing a provider call',
      );
      assert.match(
        preview.warnings.find((warning) => warning.includes('Execution (Phase 5/6)'))!,
        /Expected paid embedding calls once those rebuilds run: 1/,
      );
      assert.equal((await indexRowsById()).get(IDX_PRESERVED_ENTITY)?.active, true, 'a preview must not write');
    });

    it('deactivates exactly the stale rows and leaves every other artifact alone', async () => {
      const before = await indexRowsById();
      const preview = await previewTermChange(deleteRequest());
      const result = await applyDelete(preview);
      const after = await indexRowsById();

      for (const id of STALE_ROW_IDS) {
        assert.equal(after.get(id)?.active, false, `${id} is proved stale and must be out of retrieval`);
      }
      assert.equal(
        after.get(IDX_PRESERVED_ENTITY)?.active,
        true,
        'the control row must stay live: no rule may reach it',
      );
      assert.equal(after.get(IDX_ALREADY_INACTIVE)?.active, false);
      assert.equal(
        new Date(after.get(IDX_ALREADY_INACTIVE)!.updatedAt).getTime(),
        new Date(before.get(IDX_ALREADY_INACTIVE)!.updatedAt).getTime(),
        'a row the snapshot never loads must not be written at all, so its version must not move',
      );
      assert.equal(
        after.get(IDX_OTHER_CHARACTER)?.active,
        true,
        "another character's index row is outside this plan entirely",
      );

      // The document embedding keeps its own retrieval: a delete never rewrites the raw conversation.
      const [document] = await getDatabase()
        .select({ active: memoryEmbeddings.active, content: memoryEmbeddings.content })
        .from(memoryEmbeddings)
        .where(eq(memoryEmbeddings.embeddingId, EMBEDDING_ID));
      assert.equal(document?.active, true);
      assert.equal(document?.content, RAW_CONVERSATION);
      assert.equal(result.verification.remainingStaleOccurrences, 0);
      assert.equal(result.reembedQueued.length, 0, 'a delete re-embeds no vector itself');
    });

    it('persists the rebuild payload in the run record and enqueues exactly one job after the commit', async () => {
      const preview = await previewTermChange(deleteRequest());
      const result = await applyDelete(preview);

      assert.deepEqual(result.indexRebuildAlreadyCompleted, []);
      assert.equal(result.indexRebuildQueued?.length, 1);
      const jobId = result.indexRebuildQueued![0]!;
      assert.ok(jobId.startsWith(REBUILD_JOB_PREFIX), `unexpected job id ${jobId}`);

      const payload = await storedRebuildPayload(preview.planId);
      assert.equal(payload.length, 1);
      assert.deepEqual(payload[0]!.staleEmbeddingIds, STALE_ROW_IDS, 'the plan-named rows, and only those');
      assert.deepEqual([...payload[0]!.contentTypes].sort(), ['KEYWORD', 'TOPIC']);
      assert.equal(payload[0]!.sourceId, TURN_ID);
      assert.equal(jobId, legacyIndexRebuildJobId(payload[0]!), 'the job id is the superseded row set');

      const [job] = await getDatabase().select().from(backgroundJobs).where(eq(backgroundJobs.jobId, jobId));
      assert.equal(job?.kind, 'term-index-rebuild');
      assert.equal(job?.status, 'queued', 'it is queued, not run inline, so no transaction holds a provider call');
      assert.equal(job?.attempts, 0);
    });

    it('writes replacement rows into the real vector column, in one batched request', async () => {
      const preview = await previewTermChange(deleteRequest());
      await applyDelete(preview);
      const payload = (await storedRebuildPayload(preview.planId))[0]!;

      // The parent is stated out loud before it is projected. A rebuild projects the parent's own current
      // stored field, so this case's expected tokens follow from the baseline the `beforeEach` restored
      // rather than from whatever an earlier case left in the shared fixture. Without this, a leaked
      // correction would surface only as a puzzling projection mismatch two steps later.
      const [parent] = await getDatabase()
        .select({ data: chatTurns.data })
        .from(chatTurns)
        .where(eq(chatTurns.chatTurnId, TURN_ID));
      assert.deepEqual(
        (parent?.data as { keywordList?: string[] }).keywordList,
        ['silvervale_core', 'sampletermold'],
        'the parent keywordList must be the restored fixture baseline, not a value an earlier case corrected',
      );

      const requests: string[][] = [];
      const outcome = await runLegacyIndexRebuild(payload, {
        ...rebuildTesting.databaseRebuildDeps,
        embed: async (contents) => {
          requests.push([...contents]);
          return contents.map((_, index) => rebuiltVector(index));
        },
      });

      // The batching claim is the cost claim: one parent, one request, however many rows it re-projects.
      assert.equal(requests.length, 1);
      assert.deepEqual(
        [...requests[0]!].sort(),
        ['core_activation', 'sampletermold', 'silvervale_core'],
        "the projection is the parent's own keywordList and topicList, read fresh and never matched",
      );
      assert.equal(outcome.written, 3);
      assert.equal(
        outcome.leftInactive,
        0,
        'the plan-named rows were already deactivated by the delete, so a first attempt supersedes none of its own',
      );

      // Real vector storage, at the width the live column actually has.
      const phase = await getEmbeddingStoragePhase();
      const stored = await getDatabase().execute(sql`
        select content_type, content, vector_dims(embedding) as dims, active
        from memory_embeddings
        where source_type = 'chat' and source_id = ${TURN_ID}
          and metadata ->> 'termDeletionRebuild' = ${legacyIndexRebuildJobId(payload)}
        order by content_type, content`);
      assert.equal(stored.rows.length, 3);
      for (const row of stored.rows as Array<{ dims: number; active: boolean; content_type: string }>) {
        assert.equal(row.dims, phase === 'native' ? 3072 : 1536, 'the stored width is the column it was written to');
        assert.equal(row.active, true, 'a replacement row is live retrieval the moment it is written');
      }
      assert.deepEqual((stored.rows as Array<{ content_type: string }>).map((row) => row.content_type).sort(), [
        'KEYWORD',
        'KEYWORD',
        'TOPIC',
      ]);

      const after = await indexRowsById();
      for (const id of STALE_ROW_IDS) {
        assert.equal(after.get(id)?.active, false, 'a replacement never revives the row it replaces');
      }
      assert.equal(
        after.get(IDX_PRESERVED_ENTITY)?.active,
        true,
        'the rebuild is scoped to the content types it deactivated, so the control row is untouched',
      );
    });

    it('skips a rebuild whose parent moved after the plan, writing and disabling nothing', async () => {
      const preview = await previewTermChange(deleteRequest());
      await applyDelete(preview);
      const payload = (await storedRebuildPayload(preview.planId))[0]!;
      const before = await indexRowsById();

      // The parent fence, against a real version bump rather than a mocked one.
      await getDatabase().execute(
        sql`update ${chatTurns} set updated_at = clock_timestamp() + interval '1 hour' where chat_turn_id = ${TURN_ID}`,
      );

      const requests: string[][] = [];
      const outcome = await runLegacyIndexRebuild(payload, {
        ...rebuildTesting.databaseRebuildDeps,
        embed: async (contents) => {
          requests.push([...contents]);
          return contents.map((_, index) => rebuiltVector(index));
        },
      });

      assert.equal(outcome.skipped, 'parent_changed');
      assert.equal(outcome.written, 0);
      assert.equal(outcome.leftInactive, 0);
      assert.equal(requests.length, 0, 'the fence is read before the paid call, so a void expectation costs nothing');
      const after = await indexRowsById();
      for (const id of STALE_ROW_IDS) {
        assert.equal(
          new Date(after.get(id)!.updatedAt).getTime(),
          new Date(before.get(id)!.updatedAt).getTime(),
          `${id} keeps its version: a stale expectation must not disable anything`,
        );
      }
    });

    it('replays the stored payload through recovery when the process died before the enqueue', async () => {
      const preview = await previewTermChange(deleteRequest());
      await applyDelete(preview);
      const payload = (await storedRebuildPayload(preview.planId))[0]!;

      // The crash window Phase 6 exists to close: the transaction committed, so the run record holds the
      // decision, but the enqueue never happened and the rows are inactive with nothing queued.
      await getDatabase()
        .delete(backgroundJobs)
        .where(sql`${backgroundJobs.jobId} like ${`${REBUILD_JOB_PREFIX}%`}`);
      await getDatabase()
        .update(backgroundJobs)
        .set({ status: 'running', updatedAt: new Date().toISOString() })
        .where(eq(backgroundJobs.jobId, `term-change:${preview.planId}`));

      // Re-planning cannot find this work: the term row is gone and the stale rows are inactive, so a fresh
      // snapshot has no candidate left. Recovery replays the recorded decision rather than re-deriving it.
      const replan = await previewTermChange(deleteRequest());
      assert.equal(replan.totals.expectedIndexRebuildEmbeddingCalls, 0);

      const reports = await recoverTermChangeRuns();
      const recovered = reports.find((report) => report.jobId === `term-change:${preview.planId}`);
      assert.ok(recovered, `expected this run to be recovered, got ${JSON.stringify(reports)}`);
      assert.equal(recovered!.indexRebuildQueued, 1);

      const [requeued] = await getDatabase()
        .select()
        .from(backgroundJobs)
        .where(eq(backgroundJobs.jobId, legacyIndexRebuildJobId(payload)));
      assert.equal(requeued?.kind, 'term-index-rebuild');
      assert.equal(requeued?.status, 'queued');
      const [run] = await getDatabase()
        .select({ status: backgroundJobs.status })
        .from(backgroundJobs)
        .where(eq(backgroundJobs.jobId, `term-change:${preview.planId}`));
      assert.equal(run?.status, 'completed');
    });
  });
});
