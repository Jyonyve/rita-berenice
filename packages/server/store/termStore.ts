import { and, eq } from 'drizzle-orm';
import { Term, TermResponse } from '@rita-berenice/shared/api';
import { METADATA_TYPES } from '@rita-berenice/shared/config';
import {
  ApiError,
  AiModelInfo,
  CharacterTermCdo,
  CharacterTermInfo,
  SessionTermCdo,
  SessionTermInfo,
  TermType,
} from '@rita-berenice/shared/domain';
import {
  buildCharacterTermId,
  buildSessionTermId,
  isCharacterTermInfo,
  isSessionTermInfo,
  parseSessionId,
} from '@rita-berenice/shared/util';
import { getDatabase } from '../db/postgresClient.js';
import { characters, terms } from '../db/schema.js';
import { llmService } from '../service/llmService.js';
import {
  buildCanonicalPromptTermMap,
  indexCanonicalPromptTerms,
  decideTermAdmission,
  describeTermAdmissionRejection,
  normalizeKoreanTermKey,
  isAutomaticSessionTermCandidate,
  canTranslateAutomaticTerm,
  type TermAdmissionOrigin,
} from '../util/termAdmissionUtils.js';
import { flowLogger } from '../util/jsonlLogger.js';
import { buildCharacterTermScanSource, characterTermScanTimestampsMatch } from '../util/characterTermScanUtils.js';

/**
 * The admission gate.
 *
 * Every canonical term in this system is written through this store, so admission is enforced here
 * rather than in each producer. That is deliberate: the defect this fixes was produced by three
 * different call sites (`ensureAndGetTermsForPrompt` from the per-turn extractor,
 * `storeMissingCharacterTermMappings` from the character scan, and `storeMissingSessionTermMappings`
 * from recap candidates), and a gate that only some callers remember to apply is not a gate.
 *
 * `origin` decides how strict the automatic rules are. See `util/termAdmissionUtils.ts` for why a
 * manual term is deliberately held to structure only.
 *
 * Both origins throw. An automatic candidate is dropped by its caller rather than propagated to the
 * caller above, so a refused proposal never becomes a stored row; a manual candidate is a typed
 * request that failed validation, so it is reported to the person who typed it.
 */
const admitOrThrow = (
  candidate: { koreanTerm: string; englishTerm: string },
  options: { origin: TermAdmissionOrigin; sourceText?: string },
): void => {
  const decision = decideTermAdmission(candidate, options);
  if (decision.admitted) return;
  const detail = decision.reasons.map(describeTermAdmissionRejection).join(' ');
  flowLogger.info('termStore', 'admission.rejected', {
    origin: options.origin,
    koreanTerm: candidate.koreanTerm,
    reasons: decision.reasons,
  });
  throw new ApiError(
    400,
    options.origin === 'manual'
      ? `This term cannot be stored. ${detail}`
      : `This candidate cannot become a canonical term. ${detail}`,
  );
};

const toResponse = (items: (CharacterTermInfo | SessionTermInfo)[]): TermResponse => {
  const promptTerms: Term[] = items.map((item) => ({
    termId: item.termId,
    type: item.type,
    koreanTerm: item.koreanTerm,
    englishTerm: item.englishTerm,
  }));
  return {
    terms: promptTerms,
    term: promptTerms[0],
    characterTermInfos: items.filter((item): item is CharacterTermInfo => item.type === METADATA_TYPES.CHARACTER),
    sessionTermInfos: items.filter((item): item is SessionTermInfo => item.type === METADATA_TYPES.SESSION),
  };
};

/** Drizzle's declared timestamp type is a string, while the pg driver may hydrate it as a Date. */
const serializeStoredTimestamp = (timestamp: string | Date): string =>
  typeof timestamp === 'string' ? timestamp : timestamp.toISOString();

/**
 * The relational term columns are the identity/scope authority.  `data` is a
 * denormalized payload and may predate a reviewed re-key, so returning its IDs
 * verbatim can make an otherwise correctly selected row send a stale ID back
 * to an ownership-protected route.
 *
 * This deliberately does not normalize or reconstruct anything: opaque values
 * are copied exactly from their authoritative stored columns.
 */
export const hydrateTermRow = (row: typeof terms.$inferSelect): CharacterTermInfo | SessionTermInfo => {
  const base = {
    ...row.data,
    termId: row.termId,
    type: row.termType as TermType,
    characterId: row.characterId,
    koreanTerm: row.koreanTerm,
    englishTerm: row.englishTerm,
    createdAt: serializeStoredTimestamp(row.createdAt),
    updatedAt: serializeStoredTimestamp(row.updatedAt),
  };
  if (row.termType === METADATA_TYPES.SESSION) {
    if (!row.sessionId) throw new ApiError(500, `Session term '${row.termId}' has no session scope.`);
    return { ...base, type: METADATA_TYPES.SESSION, sessionId: row.sessionId } as SessionTermInfo;
  }
  return { ...base, type: METADATA_TYPES.CHARACTER } as CharacterTermInfo;
};

export const mergeTermScopes = (
  characterTerms: CharacterTermInfo[],
  sessionTerms: SessionTermInfo[],
): (CharacterTermInfo | SessionTermInfo)[] => {
  const merged = new Map<string, CharacterTermInfo | SessionTermInfo>();
  characterTerms.forEach((term) => merged.set(term.koreanTerm, term));
  sessionTerms.forEach((term) => merged.set(term.koreanTerm, term));
  return [...merged.values()];
};

const upsert = async (item: CharacterTermInfo | SessionTermInfo): Promise<void> => {
  const now = new Date().toISOString();
  const scopeId = item.type === METADATA_TYPES.SESSION ? (item as SessionTermInfo).sessionId : item.characterId;
  const rows = await getDatabase()
    .insert(terms)
    .values({
      termId: item.termId,
      termType: item.type,
      scopeId: item.type === METADATA_TYPES.SESSION ? (item as SessionTermInfo).sessionId : item.characterId,
      characterId: item.characterId,
      sessionId: item.type === METADATA_TYPES.SESSION ? (item as SessionTermInfo).sessionId : null,
      koreanTerm: item.koreanTerm,
      englishTerm: item.englishTerm,
      data: item,
      createdAt: item.createdAt || now,
      updatedAt: item.updatedAt || now,
    })
    .onConflictDoUpdate({
      target: terms.termId,
      setWhere: and(eq(terms.termType, item.type), eq(terms.scopeId, scopeId), eq(terms.characterId, item.characterId)),
      set: {
        koreanTerm: item.koreanTerm,
        englishTerm: item.englishTerm,
        data: item,
        updatedAt: item.updatedAt || now,
      },
    })
    .returning({ termId: terms.termId });
  if (!rows.length) throw new ApiError(403, 'The term does not belong to the requested scope.');
};

const nextScopeVersion = (versions: Map<string, number>, scopeId: string): void => {
  versions.set(scopeId, (versions.get(scopeId) ?? 0) + 1);
};

export const termStore = {
  _persistTerm: upsert,
  _characterTermCache: new Map<string, Map<string, CharacterTermInfo>>(),
  _sessionTermCache: new Map<string, Map<string, SessionTermInfo>>(),
  _characterTermCacheVersion: new Map<string, number>(),
  _sessionTermCacheVersion: new Map<string, number>(),
  _termCacheEpoch: 0,

  _getOrBuildCharacterTermMap: async (characterId: string): Promise<Map<string, CharacterTermInfo>> => {
    let cache = termStore._characterTermCache.get(characterId);
    if (!cache) {
      const epoch = termStore._termCacheEpoch;
      const version = termStore._characterTermCacheVersion.get(characterId) ?? 0;
      const response = await termStore.getTermsByCharacterId(characterId);
      if (
        epoch !== termStore._termCacheEpoch ||
        version !== (termStore._characterTermCacheVersion.get(characterId) ?? 0)
      )
        return termStore._getOrBuildCharacterTermMap(characterId);
      cache = termStore._characterTermCache.get(characterId);
      if (cache) return cache;
      cache = new Map(response.characterTermInfos.map((item) => [item.koreanTerm, item]));
      termStore._characterTermCache.set(characterId, cache);
    }
    return cache;
  },

  _getOrBuildSessionTermMap: async (sessionId: string): Promise<Map<string, SessionTermInfo>> => {
    let cache = termStore._sessionTermCache.get(sessionId);
    if (!cache) {
      const epoch = termStore._termCacheEpoch;
      const version = termStore._sessionTermCacheVersion.get(sessionId) ?? 0;
      const response = await termStore.getTermsBySessionId(sessionId);
      if (epoch !== termStore._termCacheEpoch || version !== (termStore._sessionTermCacheVersion.get(sessionId) ?? 0))
        return termStore._getOrBuildSessionTermMap(sessionId);
      cache = termStore._sessionTermCache.get(sessionId);
      if (cache) return cache;
      cache = new Map(response.sessionTermInfos.map((item) => [item.koreanTerm, item]));
      termStore._sessionTermCache.set(sessionId, cache);
    }
    return cache;
  },

  storeCharacterTerm: async (
    input: CharacterTermCdo | CharacterTermInfo,
    admission: { origin: TermAdmissionOrigin; sourceText?: string },
  ): Promise<{ termId: string }> => {
    const englishTerm = isCharacterTermInfo(input) ? input.englishTerm : input.initialTerm;
    await admitOrThrow({ koreanTerm: input.koreanTerm, englishTerm }, admission);
    const now = new Date().toISOString();
    const existing = isCharacterTermInfo(input);
    const item: CharacterTermInfo = {
      ...input,
      termId: existing ? input.termId : buildCharacterTermId(input.characterId),
      type: METADATA_TYPES.CHARACTER,
      englishTerm: existing ? input.englishTerm : input.initialTerm,
      createdAt: existing ? input.createdAt : now,
      updatedAt: now,
    };
    await termStore._persistTerm(item);
    termStore.invalidateTermScopes([{ type: METADATA_TYPES.CHARACTER, scopeId: item.characterId }]);
    return { termId: item.termId };
  },

  storeCharacterTerms: async (
    items: (CharacterTermCdo | CharacterTermInfo)[],
    admission: { origin: TermAdmissionOrigin; sourceText?: string },
  ): Promise<{ termIds: string[] }> => {
    const results = [];
    for (const item of items) results.push(await termStore.storeCharacterTerm(item, admission));
    return { termIds: results.map((result) => result.termId) };
  },

  storeSessionTerm: async (
    input: SessionTermCdo | SessionTermInfo,
    admission: { origin: TermAdmissionOrigin; sourceText?: string },
  ): Promise<{ termId: string }> => {
    const { characterId } = parseSessionId(input.sessionId);
    const englishTerm = isSessionTermInfo(input) ? input.englishTerm : input.initialTerm;
    await admitOrThrow({ koreanTerm: input.koreanTerm, englishTerm }, admission);
    if (admission.origin === 'automatic') {
      const registered = await termStore.getExistingTermsForPrompt(input.sessionId);
      const registeredKeys = new Set([...registered.keys()].map(normalizeKoreanTermKey));
      if (!isAutomaticSessionTermCandidate(input.koreanTerm, admission.sourceText, registeredKeys))
        throw new ApiError(400, 'This term is already registered or lacks evidence of use as a proper name.');
    }
    const now = new Date().toISOString();
    const existing = isSessionTermInfo(input);
    const item: SessionTermInfo = {
      ...input,
      characterId,
      termId: existing ? input.termId : buildSessionTermId(input.sessionId),
      type: METADATA_TYPES.SESSION,
      englishTerm: existing ? input.englishTerm : input.initialTerm,
      createdAt: existing ? input.createdAt : now,
      updatedAt: now,
    };
    await termStore._persistTerm(item);
    termStore.invalidateTermScopes([{ type: METADATA_TYPES.SESSION, scopeId: item.sessionId }]);
    return { termId: item.termId };
  },

  storeSessionTerms: async (
    items: (SessionTermCdo | SessionTermInfo)[],
    admission: { origin: TermAdmissionOrigin; sourceText?: string },
  ): Promise<{ termIds: string[] }> => {
    const results = [];
    for (const item of items) results.push(await termStore.storeSessionTerm(item, admission));
    return { termIds: results.map((result) => result.termId) };
  },

  getTermByKorean: async (id: string, koreanTerm: string, type: TermType): Promise<TermResponse> => {
    const scope = type === 'character' ? eq(terms.characterId, id) : eq(terms.sessionId, id);
    const rows = await getDatabase()
      .select()
      .from(terms)
      .where(and(eq(terms.termType, type), eq(terms.koreanTerm, koreanTerm), scope))
      .limit(1);
    return toResponse(rows.map(hydrateTermRow));
  },

  getTermsByCharacterId: async (characterId: string): Promise<TermResponse> => {
    const rows = await getDatabase()
      .select()
      .from(terms)
      .where(and(eq(terms.termType, METADATA_TYPES.CHARACTER), eq(terms.characterId, characterId)));
    return toResponse(rows.map(hydrateTermRow));
  },

  getTermsBySessionId: async (sessionId: string): Promise<TermResponse> => {
    const rows = await getDatabase()
      .select()
      .from(terms)
      .where(and(eq(terms.termType, METADATA_TYPES.SESSION), eq(terms.sessionId, sessionId)));
    return toResponse(rows.map(hydrateTermRow));
  },

  getTermsForSession: async (sessionId: string): Promise<TermResponse> => {
    const { characterId } = parseSessionId(sessionId);
    const [characterTerms, sessionTerms] = await Promise.all([
      termStore._getOrBuildCharacterTermMap(characterId),
      termStore._getOrBuildSessionTermMap(sessionId),
    ]);
    return toResponse(mergeTermScopes([...characterTerms.values()], [...sessionTerms.values()]));
  },

  getExistingTermsForPrompt: async (sessionId: string): Promise<Map<string, string>> => {
    const { characterId } = parseSessionId(sessionId);
    const [character, session] = await Promise.all([
      termStore.getTermsByCharacterId(characterId),
      termStore.getTermsBySessionId(sessionId),
    ]);
    return buildCanonicalPromptTermMap(character.terms, session.terms);
  },

  ensureAndGetTermsForPrompt: async (
    sessionId: string,
    userId: string,
    koreanTermsToEnsure: string[],
    utilityModelInfo?: AiModelInfo,
    /**
     * The text the candidates were extracted from. The per-turn extractor passes the turn it just
     * read; without it no candidate can be proven grounded and nothing new is stored.
     */
    sourceText?: string,
    invocationOptions?: Parameters<typeof llmService.translateProperNoun>[3],
  ): Promise<Map<string, string>> => {
    const { characterId } = parseSessionId(sessionId);
    const [characterTerms, sessionTerms] = await Promise.all([
      termStore._getOrBuildCharacterTermMap(characterId),
      termStore._getOrBuildSessionTermMap(sessionId),
    ]);
    const result = new Map<string, string>();
    const existingByNormalizedKorean = indexCanonicalPromptTerms<Term>(characterTerms.values(), sessionTerms.values());
    const sourceKey = sourceText ? normalizeKoreanTermKey(sourceText) : '';
    for (const [key, term] of existingByNormalizedKorean) {
      if (sourceKey.includes(key)) result.set(term.koreanTerm, term.englishTerm);
    }
    const seen = new Set<string>();
    for (const koreanTerm of koreanTermsToEnsure) {
      if (!isAutomaticSessionTermCandidate(koreanTerm, sourceText, seen)) continue;
      const key = normalizeKoreanTermKey(koreanTerm);
      seen.add(key);
      const existing = existingByNormalizedKorean.get(key);
      if (existing) {
        result.set(existing.koreanTerm, existing.englishTerm);
        continue;
      }
      if (!canTranslateAutomaticTerm(koreanTerm, sourceText)) continue;
      const initialTerm = await llmService.translateProperNoun(koreanTerm, userId, utilityModelInfo, invocationOptions);
      if (!initialTerm?.trim()) continue;
      const admitted = await termStore
        .storeSessionTerm({ sessionId, koreanTerm, initialTerm }, { origin: 'automatic', sourceText })
        .catch((error: unknown) => {
          // A rejected candidate is dropped, not thrown: one unusable extraction must not fail the
          // enrichment of a turn that is otherwise fine. A genuine write failure still propagates.
          if (error instanceof ApiError && error.status === 400) {
            flowLogger.info('termStore', 'admission.dropped', { sessionId, koreanTerm });
            return null;
          }
          throw error;
        });
      if (admitted) result.set(koreanTerm, initialTerm);
    }
    return result;
  },

  ensureAndGetCharacterTerms: async (
    characterId: string,
    userId: string,
    koreanTermsToEnsure: string[],
    utilityModelInfo?: AiModelInfo,
    sourceText?: string,
  ): Promise<Map<string, string>> => {
    const characterTerms = await termStore._getOrBuildCharacterTermMap(characterId);
    const result = new Map<string, string>();
    for (const koreanTerm of new Set(koreanTermsToEnsure.map((term) => term.trim()).filter(Boolean))) {
      const existing = characterTerms.get(koreanTerm);
      if (existing) {
        result.set(koreanTerm, existing.englishTerm);
        continue;
      }
      const initialTerm = await llmService.translateProperNoun(koreanTerm, userId, utilityModelInfo);
      if (!initialTerm?.trim()) continue;
      const admitted = await termStore
        .storeCharacterTerm({ characterId, koreanTerm, initialTerm }, { origin: 'automatic', sourceText })
        .catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 400) {
            flowLogger.info('termStore', 'admission.dropped', { characterId, koreanTerm });
            return null;
          }
          throw error;
        });
      if (admitted) result.set(koreanTerm, initialTerm);
    }
    return result;
  },

  storeMissingCharacterTermMappings: async (
    characterId: string,
    mappings: Array<{ koreanTerm: string; englishTerm: string }>,
    /** The character text the scan extracted from. See `buildCharacterTermScanSource`. */
    sourceText?: string,
  ): Promise<Map<string, string>> => {
    const characterTerms = await termStore._getOrBuildCharacterTermMap(characterId);
    const result = new Map<string, string>();
    for (const mapping of mappings) {
      const koreanTerm = mapping.koreanTerm.trim();
      const englishTerm = mapping.englishTerm.trim();
      if (!koreanTerm || !englishTerm || result.has(koreanTerm)) continue;
      const existing = characterTerms.get(koreanTerm);
      if (existing) {
        result.set(koreanTerm, existing.englishTerm);
        continue;
      }
      try {
        await termStore.storeCharacterTerm(
          { characterId, koreanTerm, initialTerm: englishTerm },
          { origin: 'automatic', sourceText },
        );
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 400)) throw error;
        continue;
      }
      result.set(koreanTerm, englishTerm);
    }
    return result;
  },

  storeMissingCharacterTermMappingsIfCurrent: async (
    characterId: string,
    userId: string,
    expectedUpdatedAt: string,
    expectedSourceText: string,
    mappings: Array<{ koreanTerm: string; englishTerm: string }>,
  ): Promise<{ sourceCurrent: boolean; resolvedTerms: Map<string, string> }> => {
    let changed = false;
    const outcome = await getDatabase().transaction(async (tx) => {
      const [character] = await tx
        .select({ userId: characters.userId, data: characters.data, updatedAt: characters.updatedAt })
        .from(characters)
        .where(eq(characters.characterId, characterId))
        .for('update');
      if (
        !character ||
        character.userId !== userId ||
        !characterTermScanTimestampsMatch(character.updatedAt, expectedUpdatedAt) ||
        buildCharacterTermScanSource(character.data) !== expectedSourceText
      )
        return { sourceCurrent: false, resolvedTerms: new Map<string, string>() };

      const existingRows = await tx
        .select()
        .from(terms)
        .where(and(eq(terms.characterId, characterId), eq(terms.termType, METADATA_TYPES.CHARACTER)))
        .for('update');
      const existingByKorean = new Map(existingRows.map((row) => [row.koreanTerm, row.englishTerm]));
      const resolvedTerms = new Map<string, string>();
      for (const mapping of mappings) {
        const koreanTerm = mapping.koreanTerm.trim();
        const englishTerm = mapping.englishTerm.trim();
        if (!koreanTerm || !englishTerm || resolvedTerms.has(koreanTerm)) continue;
        const existing = existingByKorean.get(koreanTerm);
        if (existing) {
          resolvedTerms.set(koreanTerm, existing);
          continue;
        }
        try {
          admitOrThrow({ koreanTerm, englishTerm }, { origin: 'automatic', sourceText: expectedSourceText });
        } catch (error) {
          if (error instanceof ApiError && error.status === 400) continue;
          throw error;
        }
        const now = new Date().toISOString();
        const item: CharacterTermInfo = {
          characterId,
          koreanTerm,
          englishTerm,
          initialTerm: englishTerm,
          termId: buildCharacterTermId(characterId),
          type: METADATA_TYPES.CHARACTER,
          createdAt: now,
          updatedAt: now,
        };
        const inserted = await tx
          .insert(terms)
          .values({
            termId: item.termId,
            termType: item.type,
            scopeId: characterId,
            characterId,
            sessionId: null,
            koreanTerm,
            englishTerm,
            data: item,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .returning({ termId: terms.termId });
        if (inserted.length) {
          existingByKorean.set(koreanTerm, englishTerm);
          resolvedTerms.set(koreanTerm, englishTerm);
          changed = true;
          continue;
        }
        const [raced] = await tx
          .select({ englishTerm: terms.englishTerm })
          .from(terms)
          .where(
            and(
              eq(terms.characterId, characterId),
              eq(terms.termType, METADATA_TYPES.CHARACTER),
              eq(terms.koreanTerm, koreanTerm),
            ),
          );
        if (raced) resolvedTerms.set(koreanTerm, raced.englishTerm);
      }
      return { sourceCurrent: true, resolvedTerms };
    });
    if (outcome.sourceCurrent && changed)
      termStore.invalidateTermScopes([{ type: METADATA_TYPES.CHARACTER, scopeId: characterId }]);
    return outcome;
  },

  storeMissingSessionTermMappings: async (
    sessionId: string,
    mappings: Array<{ koreanTerm: string; englishTerm: string }>,
    /** The text the candidates were extracted from. Recap candidates carry their own evidence passage. */
    sourceText?: string,
  ): Promise<Map<string, string>> => {
    const { characterId } = parseSessionId(sessionId);
    const [characterTerms, sessionTerms] = await Promise.all([
      termStore._getOrBuildCharacterTermMap(characterId),
      termStore._getOrBuildSessionTermMap(sessionId),
    ]);
    const result = new Map<string, string>();
    const existingByNormalizedKorean = indexCanonicalPromptTerms<Term>(characterTerms.values(), sessionTerms.values());
    const seen = new Set<string>();
    for (const mapping of mappings) {
      const koreanTerm = mapping.koreanTerm.trim();
      const englishTerm = mapping.englishTerm.trim();
      if (!englishTerm || !isAutomaticSessionTermCandidate(koreanTerm, sourceText, seen)) continue;
      seen.add(normalizeKoreanTermKey(koreanTerm));
      const key = normalizeKoreanTermKey(koreanTerm);
      const existing = existingByNormalizedKorean.get(key);
      if (existing) {
        result.set(koreanTerm, existing.englishTerm);
        continue;
      }
      try {
        await termStore.storeSessionTerm(
          { sessionId, koreanTerm, initialTerm: englishTerm },
          { origin: 'automatic', sourceText },
        );
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 400)) throw error;
        continue;
      }
      result.set(koreanTerm, englishTerm);
    }
    return result;
  },

  admitSessionTermCandidates: async (
    sessionId: string,
    mappings: Array<{ koreanTerm: string; englishTerm: string }>,
    sourceText?: string,
  ): Promise<Array<{ koreanTerm: string; englishTerm: string; disposition: 'existing' | 'accepted' | 'rejected' }>> => {
    const { characterId } = parseSessionId(sessionId);
    const [characterTerms, sessionTerms] = await Promise.all([
      termStore._getOrBuildCharacterTermMap(characterId),
      termStore._getOrBuildSessionTermMap(sessionId),
    ]);
    const outcomes: Array<{
      koreanTerm: string;
      englishTerm: string;
      disposition: 'existing' | 'accepted' | 'rejected';
    }> = [];
    const existingByNormalizedKorean = indexCanonicalPromptTerms<Term>(characterTerms.values(), sessionTerms.values());
    const seen = new Set<string>();
    for (const mapping of mappings) {
      const koreanTerm = mapping.koreanTerm.trim();
      const englishTerm = mapping.englishTerm.trim();
      const key = normalizeKoreanTermKey(koreanTerm);
      if (!key || !englishTerm || seen.has(key)) continue;
      seen.add(key);
      const existing = existingByNormalizedKorean.get(key);
      if (existing) {
        outcomes.push({ koreanTerm, englishTerm: existing.englishTerm, disposition: 'existing' });
        continue;
      }
      try {
        await termStore.storeSessionTerm(
          { sessionId, koreanTerm, initialTerm: englishTerm },
          { origin: 'automatic', sourceText },
        );
        outcomes.push({ koreanTerm, englishTerm, disposition: 'accepted' });
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 400)) throw error;
        outcomes.push({ koreanTerm, englishTerm, disposition: 'rejected' });
      }
    }
    return outcomes;
  },

  clearCharacterCache: (characterId: string): void => {
    termStore._characterTermCache.delete(characterId);
    nextScopeVersion(termStore._characterTermCacheVersion, characterId);
  },
  clearSessionCache: (sessionId: string): void => {
    termStore._sessionTermCache.delete(sessionId);
    nextScopeVersion(termStore._sessionTermCacheVersion, sessionId);
  },
  /**
   * Drops exactly the caches that hold the given scopes, and nothing else.
   *
   * A term change has to invalidate the session-scoped caches as well as the character one. The
   * character cache was the only thing being cleared before, so a deleted **session** term stayed in
   * `_sessionTermCache` and `getTermsForSession` kept serving it: that is the read `ragQueryService`
   * builds `termAliases` from, so the removed Korean-to-English pair went on doing query substitution
   * and bilingual retrieval boosting until the process restarted. Session-scoped rows therefore
   * need the same targeted invalidation as character-scoped rows.
   *
   * The scopes come from the plan's own `affectedScopes`, so the blast radius is the rows the applied
   * plan actually touched. Nothing here is a global flush: an unrelated session keeps its cache.
   */
  invalidateTermScopes: (scopes: readonly { type: string; scopeId: string }[]): void => {
    for (const scope of scopes) {
      if (scope.type === METADATA_TYPES.SESSION) termStore.clearSessionCache(scope.scopeId);
      else termStore.clearCharacterCache(scope.scopeId);
    }
  },
  clearAllCaches: (): void => {
    termStore._termCacheEpoch += 1;
    termStore._characterTermCache.clear();
    termStore._sessionTermCache.clear();
  },
  clearCollectionCache: (): void => {},
};
