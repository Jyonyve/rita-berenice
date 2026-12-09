import assert from 'node:assert/strict';
import test from 'node:test';
import { METADATA_TYPES } from '@rita-berenice/shared/config';
import { CharacterTermInfo, SessionTermCdo, SessionTermInfo } from '@rita-berenice/shared/domain';
import { hydrateTermRow, mergeTermScopes, termStore } from './termStore.js';

const storedTermRow = (overrides: Record<string, unknown> = {}) =>
  ({
    termId: 'sample_character_abcd5678_term-a_character_term',
    termType: METADATA_TYPES.CHARACTER,
    scopeId: 'sample_character_abcd5678',
    characterId: 'sample_character_abcd5678',
    sessionId: null,
    koreanTerm: '브리앙',
    englishTerm: 'Briand',
    data: {
      termId: 'Sample Character_original_term-a_character_term',
      type: METADATA_TYPES.CHARACTER,
      characterId: 'Sample Character_original',
      koreanTerm: '브리앙',
      englishTerm: 'Briand',
      initialTerm: 'Briand',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    ...overrides,
  }) as { data: Record<string, unknown> } & Record<string, unknown>;

test('term reads carry authoritative relational IDs into every character-term edit path', () => {
  // This is the reported Sample Character Original path: the row was selected by the
  // canonical column, but its historical JSON copy still said `Sample Character_original`.
  // Returning that payload made Save post the stale ID and fail authorization.
  const term = hydrateTermRow(storedTermRow() as never);
  assert.equal(term.characterId, 'sample_character_abcd5678');
  assert.equal(term.termId, 'sample_character_abcd5678_term-a_character_term');
  assert.equal(term.updatedAt, '2026-01-02T00:00:00.000Z');
});

test('term reads preserve a mixed-case opaque ID when that exact value is authoritative', () => {
  const term = hydrateTermRow(
    storedTermRow({
      termId: 'MiXeD_Opaque_term-a_character_term',
      scopeId: 'MiXeD_Opaque',
      characterId: 'MiXeD_Opaque',
      data: { ...storedTermRow().data, characterId: 'incorrect_lowercase' },
    }) as never,
  );
  assert.equal(term.characterId, 'MiXeD_Opaque');
  assert.equal(term.characterId, term.characterId, 'the mapper must not normalize opaque IDs');
});

test('session term reads preserve the authoritative session and character scopes', () => {
  const term = hydrateTermRow(
    storedTermRow({
      termId: 'Sample Character_original_ABC_session_term',
      termType: METADATA_TYPES.SESSION,
      scopeId: 'Sample Character_original_ABC',
      characterId: 'sample_character_abcd5678',
      sessionId: 'Sample Character_original_ABC',
      data: {
        ...storedTermRow().data,
        type: METADATA_TYPES.SESSION,
        characterId: 'Sample Character_original',
        sessionId: 'wrong_session',
      },
    }) as never,
  );
  assert.equal(term.type, METADATA_TYPES.SESSION);
  assert.equal(term.characterId, 'sample_character_abcd5678');
  assert.equal((term as SessionTermInfo).sessionId, 'Sample Character_original_ABC');
});

const characterTerm = (koreanTerm: string, englishTerm: string): CharacterTermInfo => ({
  termId: `character_${koreanTerm}`,
  type: METADATA_TYPES.CHARACTER,
  characterId: 'sample_character_abcd1234',
  koreanTerm,
  englishTerm,
  initialTerm: englishTerm,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const sessionTerm = (koreanTerm: string, englishTerm: string): SessionTermInfo => ({
  termId: `session_${koreanTerm}`,
  type: METADATA_TYPES.SESSION,
  characterId: 'sample_character_abcd1234',
  sessionId: 'sample_character_abcd1234_session',
  koreanTerm,
  englishTerm,
  initialTerm: englishTerm,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

test('mergeTermScopes includes reusable character terms and session-only terms', () => {
  const merged = mergeTermScopes(
    [characterTerm('화이트아웃', 'Sample Setting')],
    [sessionTerm('프로메테우스', 'Prometheus')],
  );

  assert.deepEqual(
    merged.map(({ koreanTerm, englishTerm }) => [koreanTerm, englishTerm]),
    [
      ['화이트아웃', 'Sample Setting'],
      ['프로메테우스', 'Prometheus'],
    ],
  );
});

test('mergeTermScopes gives session terms precedence over character defaults', () => {
  const merged = mergeTermScopes(
    [characterTerm('샘플 마법', 'Sample Lore')],
    [sessionTerm('샘플 마법', 'Session Sample Lore')],
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.englishTerm, 'Session Sample Lore');
  assert.equal(merged[0]?.type, METADATA_TYPES.SESSION);
});

test('bundled recap term candidates reuse known mappings and store only missing session terms', async (t) => {
  const stored: Array<{ sessionId: string; koreanTerm: string; initialTerm: string }> = [];
  t.mock.method(
    termStore,
    '_getOrBuildCharacterTermMap',
    async () => new Map([['기존 캐릭터 용어', characterTerm('기존 캐릭터 용어', 'Known Character')]]),
  );
  t.mock.method(
    termStore,
    '_getOrBuildSessionTermMap',
    async () => new Map([['기존 세션 용어', sessionTerm('기존 세션 용어', 'Known Session')]]),
  );
  t.mock.method(termStore, 'storeSessionTerm', async (input: SessionTermCdo | SessionTermInfo) => {
    stored.push(input as (typeof stored)[number]);
    return { termId: 'stored-term' };
  });
  const result = await termStore.storeMissingSessionTermMappings(
    'sample_character_abcd1234_session',
    [
      { koreanTerm: '기존 캐릭터 용어', englishTerm: 'Wrong Override' },
      { koreanTerm: '기존 세션 용어', englishTerm: 'Wrong Override' },
      { koreanTerm: '새 용어', englishTerm: 'New Term' },
      { koreanTerm: '새 용어', englishTerm: 'Duplicate' },
    ],
    '새 용어가 이 대화에 등장했다.',
  );
  assert.deepEqual(
    [...result],
    [
      ['기존 캐릭터 용어', 'Known Character'],
      ['기존 세션 용어', 'Known Session'],
      ['새 용어', 'New Term'],
    ],
  );
  assert.deepEqual(stored, [
    { sessionId: 'sample_character_abcd1234_session', koreanTerm: '새 용어', initialTerm: 'New Term' },
  ]);
});
/**
 * Admission is enforced at the store, so a producer cannot bypass it by calling the store directly.
 *
 * The real `storeSessionTerm` runs here, admission included. `흔한말` is a synthetic false positive:
 * a term that appeared in no character source and no chat turn.
 */
test('the store refuses an ungrounded automatic candidate', async () => {
  // The source text does not contain 흔한말, so admission refuses it. The refusal happens before any
  // database access, which is why this needs no stub.
  await assert.rejects(
    () =>
      termStore.storeSessionTerm(
        { sessionId: 'sample_character_abcd1234_session', koreanTerm: '흔한말', initialTerm: 'Common Word' },
        { origin: 'automatic', sourceText: '샘플캐릭터가 생각을 정리했다.' },
      ),
    /does not occur in the text it was extracted from/,
  );

  // Refusal is grounding and not some other rule: with 흔한말 actually present in the source, admission
  // passes and the call fails on the database connection instead, which this test does not stub. The
  // admission decision itself is covered exhaustively, without a database, in
  // `util/termAdmissionUtils.test.ts`.
  await assert.rejects(
    () =>
      termStore.storeSessionTerm(
        { sessionId: 'sample_character_abcd1234_session', koreanTerm: '흔한말', initialTerm: 'Common Word' },
        { origin: 'automatic', sourceText: '흔한말이 다 되어 가는군.' },
      ),
    (error: unknown) => !/does not occur|contains no Hangul|cannot be stored/.test(String(error)),
    'a grounded automatic candidate should fail on the database write, not on admission',
  );
});

test('a manual term is exempt from grounding but not from structural validation', async () => {
  // `TEST-01` and `Example Name` are malformed examples with no Hangul in `korean_term`.
  // That is structural, so it is refused for a manual term as well as an automatic one.
  for (const origin of ['automatic', 'manual'] as const) {
    await assert.rejects(
      () =>
        termStore.storeSessionTerm(
          { sessionId: 'sample_character_abcd1234_session', koreanTerm: 'TEST-01', initialTerm: 'TEST-01' },
          { origin, sourceText: 'TEST-01이 대기했다.' },
        ),
      /contains no Hangul/,
    );
  }
});

/**
 * Retrieval-alias cache invalidation after a term delete.
 *
 * The bug this covers: `ragQueryService.transformQuery` builds its `termAliases` from the **cached**
 * `getTermsForSession`, and only the character cache was being cleared on apply. A deleted
 * *session-scope* term therefore stayed in `_sessionTermCache` and went on doing query substitution
 * and bilingual retrieval boosting until the process restarted. `흔한말`/`Common Word` is
 * exactly a session-scope row, so the flagship deletion target was the affected one.
 *
 * These tests drive the real caching logic and stub only the database boundary
 * (`getTermsByCharacterId` / `getTermsBySessionId`), so the cache is populated and consulted exactly
 * as it is in production, with no database and no process restart.
 */
const CHARACTER_ID = 'sample_character_abcd1234';
const TARGET_SESSION = 'sample_character_abcd1234_11111111';
const UNRELATED_SESSION = 'sample_character_abcd5678_22222222';

/** Builds the `TermResponse` shape the read methods return. */
const termResponse = (
  items: (CharacterTermInfo | SessionTermInfo)[],
  type: typeof METADATA_TYPES.CHARACTER | typeof METADATA_TYPES.SESSION,
) => {
  const promptTerms = items.map((item) => ({
    termId: item.termId,
    type: item.type,
    koreanTerm: item.koreanTerm,
    englishTerm: item.englishTerm,
  }));
  return {
    terms: promptTerms,
    term: promptTerms[0],
    characterTermInfos: type === METADATA_TYPES.CHARACTER ? items : [],
    sessionTermInfos: type === METADATA_TYPES.SESSION ? items : [],
  } as never;
};

const scopedSessionTerm = (sessionId: string, koreanTerm: string, englishTerm: string): SessionTermInfo => ({
  ...sessionTerm(koreanTerm, englishTerm),
  termId: `term_${sessionId}_${koreanTerm}`,
  sessionId,
});

const scopedCharacterTerm = (koreanTerm: string, englishTerm: string): CharacterTermInfo => ({
  ...characterTerm(koreanTerm, englishTerm),
  termId: `term_${CHARACTER_ID}_${koreanTerm}`,
});

/** The plan's own affected scopes for a delete that removed one session row. */
const deleteAffectedScopes = (sessionId: string) => [
  { type: METADATA_TYPES.SESSION, scopeId: sessionId } as { type: string; scopeId: string },
];

test('a deleted session term stops being a retrieval alias immediately, with no process restart', async (t) => {
  // 흔한말/Common Word is a session-scope row with no grounded source.
  let sessionRows: SessionTermInfo[] = [scopedSessionTerm(TARGET_SESSION, '흔한말', 'Common Word')];
  let sessionReads = 0;
  t.mock.method(termStore, 'getTermsByCharacterId', async () => termResponse([], METADATA_TYPES.CHARACTER));
  t.mock.method(termStore, 'getTermsBySessionId', async (sessionId: string) => {
    sessionReads += 1;
    return termResponse(
      sessionId === TARGET_SESSION
        ? sessionRows
        : [scopedSessionTerm(UNRELATED_SESSION, '샘플캐릭터', 'Sample Character')],
      METADATA_TYPES.SESSION,
    );
  });
  termStore.clearAllCaches();

  // Before deletion: the alias is present, and the second read is served from cache.
  const before = await termStore.getTermsForSession(TARGET_SESSION);
  assert.deepEqual(
    [...before.terms.map(({ koreanTerm, englishTerm }) => [koreanTerm, englishTerm])],
    [['흔한말', 'Common Word']],
  );
  await termStore.getTermsForSession(TARGET_SESSION);
  assert.equal(sessionReads, 1, 'the second read should have come from cache');

  // The row is deleted, and the plan's affected scopes are invalidated.
  sessionRows = [];
  termStore.invalidateTermScopes(deleteAffectedScopes(TARGET_SESSION));

  // After deletion: the alias is gone, and proving it required a fresh database read.
  const after = await termStore.getTermsForSession(TARGET_SESSION);
  assert.deepEqual(after.terms, []);
  assert.equal(after.term, undefined);
  assert.equal(sessionReads, 2, 'invalidation must force a re-read instead of serving the stale alias');
});

test('without the scope invalidation the deleted alias is still served, which is the regression this pins', async (t) => {
  // Guards against the fix being "removed" because the happy path still looks fine: with no
  // invalidation at all, the cached alias survives and the query transform keeps boosting on it.
  let sessionRows: SessionTermInfo[] = [scopedSessionTerm(TARGET_SESSION, '흔한말', 'Common Word')];
  let sessionReads = 0;
  t.mock.method(termStore, 'getTermsByCharacterId', async () => termResponse([], METADATA_TYPES.CHARACTER));
  t.mock.method(termStore, 'getTermsBySessionId', async (sessionId: string) => {
    sessionReads += 1;
    return termResponse(sessionId === TARGET_SESSION ? sessionRows : [], METADATA_TYPES.SESSION);
  });
  termStore.clearAllCaches();

  await termStore.getTermsForSession(TARGET_SESSION);
  sessionRows = [];
  // Deliberately no invalidation: the character cache is all that used to be cleared.
  termStore.clearCharacterCache(CHARACTER_ID);

  const stale = await termStore.getTermsForSession(TARGET_SESSION);
  assert.deepEqual(
    stale.terms.map(({ koreanTerm }) => koreanTerm),
    ['흔한말'],
  );
  assert.equal(sessionReads, 1, 'the stale answer came from cache without touching the database again');
});

test('scope invalidation is narrow: an unrelated session keeps its cache', async (t) => {
  let sessionReads = 0;
  t.mock.method(termStore, 'getTermsByCharacterId', async () => termResponse([], METADATA_TYPES.CHARACTER));
  t.mock.method(termStore, 'getTermsBySessionId', async (sessionId: string) => {
    sessionReads += 1;
    return termResponse(
      [scopedSessionTerm(sessionId, sessionId === TARGET_SESSION ? '흔한말' : '샘플캐릭터', 'X')],
      METADATA_TYPES.SESSION,
    );
  });
  termStore.clearAllCaches();

  await termStore.getTermsForSession(TARGET_SESSION);
  await termStore.getTermsForSession(UNRELATED_SESSION);
  const readsBefore = sessionReads;

  termStore.invalidateTermScopes(deleteAffectedScopes(TARGET_SESSION));

  assert.equal(termStore._sessionTermCache.has(TARGET_SESSION), false, 'the deleted scope must be dropped');
  assert.equal(termStore._sessionTermCache.has(UNRELATED_SESSION), true, 'an unrelated session must survive');
  await termStore.getTermsForSession(UNRELATED_SESSION);
  assert.equal(sessionReads, readsBefore, 'the surviving session was still served from its cache');
  termStore.clearAllCaches();
});

test('a character-scope delete invalidates the character cache that getTermsForSession derives its ids from', async (t) => {
  let characterRows: CharacterTermInfo[] = [scopedCharacterTerm('샘플단어', 'Sample Word')];
  let characterReads = 0;
  t.mock.method(termStore, 'getTermsByCharacterId', async () => {
    characterReads += 1;
    return termResponse(characterRows, METADATA_TYPES.CHARACTER);
  });
  t.mock.method(termStore, 'getTermsBySessionId', async () => termResponse([], METADATA_TYPES.SESSION));
  termStore.clearAllCaches();

  const before = await termStore.getTermsForSession(TARGET_SESSION);
  assert.deepEqual(
    before.terms.map(({ koreanTerm }) => koreanTerm),
    ['샘플단어'],
  );
  await termStore.getTermsForSession(TARGET_SESSION);
  assert.equal(characterReads, 1, 'the second read should have come from cache');

  characterRows = [];
  // The exact scopes a character-scope delete produces.
  termStore.invalidateTermScopes([
    { type: METADATA_TYPES.CHARACTER, scopeId: CHARACTER_ID } as { type: string; scopeId: string },
  ]);

  const after = await termStore.getTermsForSession(TARGET_SESSION);
  assert.deepEqual(after.terms, []);
  assert.equal(characterReads, 2, 'the character cache must have been dropped, forcing a re-read');
});

test('the prompt consumer path is already coherent with a deletion, because it never reads the cache', async (t) => {
  // `enrichmentService` and `recallRouterGate` read `getExistingTermsForPrompt`, which queries the
  // database directly. So the moment a row is deleted they observe it, with or without cache
  // invalidation — which is why only retrieval needed fixing, and why invalidating caches cannot leave a
  // prompt disagreeing with the database.
  let sessionRows: SessionTermInfo[] = [scopedSessionTerm(TARGET_SESSION, '흔한말', 'Common Word')];
  let characterRows: CharacterTermInfo[] = [];
  t.mock.method(termStore, 'getTermsByCharacterId', async () => termResponse(characterRows, METADATA_TYPES.CHARACTER));
  t.mock.method(termStore, 'getTermsBySessionId', async () => termResponse(sessionRows, METADATA_TYPES.SESSION));
  termStore.clearAllCaches();

  // Prime the retrieval cache, then delete the row without invalidating anything.
  await termStore.getTermsForSession(TARGET_SESSION);
  sessionRows = [];

  const promptMap = await termStore.getExistingTermsForPrompt(TARGET_SESSION);
  assert.equal(promptMap.has('흔한말'), false, 'the prompt path must reflect the deletion immediately');
  assert.deepEqual([...promptMap], []);
  termStore.clearAllCaches();
});
