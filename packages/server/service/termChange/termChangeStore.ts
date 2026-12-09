/**
 * Read-only snapshot loader for term-change planning.
 *
 * Every query is field-scoped and read-only. The SQL prefilter is a deliberate superset: it selects
 * rows whose stored document *could* contain a spelling of the target term, and the exact decision is
 * then made in JavaScript by the shared spelling rules. The prefilter can therefore never decide
 * anything; it only avoids reading a character-sized table when nothing matches.
 */
import { and, eq, inArray, or, sql, type SQLWrapper } from 'drizzle-orm';

import { INDEX_CONTENT_TYPE_VALUES } from '../../util/indexContentTypes.js';

import { getDatabase } from '../../db/postgresClient.js';
import {
  backgroundJobs,
  chatTurns,
  finalizationJobs,
  histories,
  loreCharacterLinks,
  lores,
  memoryEmbeddings,
  recaps,
  terms,
} from '../../db/schema.js';
import { normalizeTermForComparison } from '../../util/termVariantUtils.js';
import type {
  TermChangeEmbeddingRow,
  TermChangeHistoryRow,
  TermChangeIndexRecordRow,
  TermChangeLoreRow,
  TermChangePendingJobRow,
  TermChangeRecapRow,
  TermChangeSnapshot,
  TermChangeTermRow,
  TermChangeTurnRow,
} from './termChangePlan.js';

const OPEN_JOB_STATUSES = ['queued', 'running', 'pending'] as const;
const MIN_SHARED_PREFIX = 3;

// Planning uses the stored content, lineage and version fields without reading the vectors.
const embeddingSnapshotColumns = {
  embeddingId: memoryEmbeddings.embeddingId,
  sourceType: memoryEmbeddings.sourceType,
  sourceId: memoryEmbeddings.sourceId,
  contentType: memoryEmbeddings.contentType,
  content: memoryEmbeddings.content,
  contentHash: memoryEmbeddings.contentHash,
  metadata: memoryEmbeddings.metadata,
  active: memoryEmbeddings.active,
  userId: memoryEmbeddings.userId,
  characterId: memoryEmbeddings.characterId,
  sessionId: memoryEmbeddings.sessionId,
  updatedAt: memoryEmbeddings.updatedAt,
};

/**
 * A word-boundary regex around the first three alphanumerics of each spelling.
 *
 * Three characters is the same prefix the spelling rules require, so this is a strict superset of
 * anything `findNoncanonicalVariants` can flag: a row that could produce a violation is always
 * fetched, and a row that is fetched may still turn out to be clean.
 */
export const buildTermCandidatePattern = (spellings: string[]): string | undefined => {
  const prefixes = new Set<string>();
  for (const spelling of spellings) {
    const alphanumerics = normalizeTermForComparison(spelling);
    if (alphanumerics.length >= MIN_SHARED_PREFIX) prefixes.add(alphanumerics.slice(0, MIN_SHARED_PREFIX));
  }
  if (prefixes.size === 0) return undefined;
  const alternation = Array.from(prefixes)
    .sort()
    // The exact tokenizer treats hyphen, underscore, colon, digits, and Unicode punctuation as
    // separators. Permit optional internal hyphens in the shared prefix and make the remaining
    // token unbounded so long names and digit-adjacent tokens cannot be filtered out early.
    .map((prefix) => `${prefix.split('').join('-*')}-*[a-z-]*`)
    .join('|');
  // PostgreSQL ARE regexes do not support JavaScript-style lookbehind. Explicit delimiter
  // groups are portable to the SQL `~*` operator and still include every token emitted by the
  // exact ASCII/hyphen tokenizer.
  return `(^|[^A-Za-z-])(${alternation})([^A-Za-z-]|$)`;
};

const termRowMapper = (row: typeof terms.$inferSelect): TermChangeTermRow => ({
  termId: row.termId,
  termType: row.termType,
  scopeId: row.scopeId,
  characterId: row.characterId,
  sessionId: row.sessionId,
  koreanTerm: row.koreanTerm,
  englishTerm: row.englishTerm,
  data: (row.data ?? {}) as unknown as Record<string, unknown>,
  updatedAt: new Date(row.updatedAt).toISOString(),
});

/**
 * Reads every derived index row belonging to a character.
 *
 * `contentType IN (...)` rather than a text prefilter, deliberately. An index row's token matching the
 * deleted spelling is exactly the ordinary-prose case this feature refuses to act on, so the row is
 * enumerated and handed to the classifier **without its text** rather than selected by whether its text
 * matches. Filtering on content here would reproduce the blind-substitution rule in the one place designed
 * to avoid it, and would additionally hide every row whose value is a legitimate use of the word.
 */
const loadIndexRecords = async (characterId: string): Promise<TermChangeIndexRecordRow[]> => {
  const rows = await getDatabase()
    .select(embeddingSnapshotColumns)
    .from(memoryEmbeddings)
    .where(
      and(
        eq(memoryEmbeddings.characterId, characterId),
        eq(memoryEmbeddings.active, true),
        inArray(memoryEmbeddings.contentType, [...INDEX_CONTENT_TYPE_VALUES]),
      ),
    );
  return rows.map((row) => ({
    embeddingId: row.embeddingId,
    contentType: row.contentType,
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    content: row.content,
    contentHash: row.contentHash,
    metadata: (row.metadata ?? {}) as unknown as Record<string, unknown>,
    active: row.active,
    sessionId: row.sessionId,
    characterId: row.characterId,
    // Phase 6: the rebuild writes a replacement row, and a row without an owner is invisible to every
    // owner-scoped query. Loaded here rather than left to the rebuild so ownership is never invented.
    userId: row.userId,
    updatedAt: new Date(row.updatedAt).toISOString(),
  }));
};

/**
 * Loads every row a term change for `characterId` could touch.
 *
 * `extraSpellings` widens the prefilter with the spelling the caller intends to set, so a canonical
 * value that is not stored anywhere yet still finds its own misspellings.
 */
export const loadTermChangeSnapshot = async (
  characterId: string,
  extraSpellings: string[] = [],
): Promise<TermChangeSnapshot> => {
  const db = getDatabase();
  const termRows = (await db.select().from(terms).where(eq(terms.characterId, characterId))).map(termRowMapper);

  // The stored spellings for this character are known before anything else is read, so the prefilter
  // is derived from real data rather than from a hard-coded list.
  const seedSpellings = Array.from(
    new Set([...termRows.map((row) => row.englishTerm), ...extraSpellings.map((value) => value.trim())]),
  );
  const pattern = buildTermCandidatePattern(seedSpellings);
  if (!pattern) {
    // Even with nothing to correct, index rows are still enumerated: they are a live retrieval input, and
    // "no spelling matched" says nothing about whether any exist. Omitting them here would report a kind
    // as never loaded when it simply had no candidate spelling.
    return {
      characterId,
      termRows,
      chatTurns: [],
      recaps: [],
      embeddings: [],
      lores: [],
      histories: [],
      pendingJobs: [],
      indexRecords: await loadIndexRecords(characterId),
    };
  }
  const regex = sql`${pattern}`;
  const documentMatch = (column: SQLWrapper) => sql`${column}::text ~* ${regex}`;

  const [turnRows, recapRows] = await Promise.all([
    db
      .select()
      .from(chatTurns)
      .where(and(eq(chatTurns.characterId, characterId), documentMatch(chatTurns.data))),
    db
      .select()
      .from(recaps)
      .where(and(eq(recaps.characterId, characterId), documentMatch(recaps.data))),
  ]);

  const chatTurnsSnapshot: TermChangeTurnRow[] = turnRows.map((row) => ({
    chatTurnId: row.chatTurnId,
    sessionId: row.sessionId,
    characterId: row.characterId,
    sequence: row.sequence,
    data: (row.data ?? {}) as unknown as Record<string, unknown>,
    updatedAt: new Date(row.updatedAt).toISOString(),
  }));

  const recapsSnapshot: TermChangeRecapRow[] = recapRows.map((row) => ({
    recapId: row.recapId,
    sessionId: row.sessionId,
    characterId: row.characterId,
    userId: row.userId,
    recapType: row.recapType,
    data: (row.data ?? {}) as unknown as Record<string, unknown>,
    updatedAt: new Date(row.updatedAt).toISOString(),
  }));

  const recapIds = recapsSnapshot.map((row) => row.recapId);
  // A recap row only needs its embedding rows when its own content might change, and a character with
  // no candidate recap has no IDs to match. The clause is therefore omitted entirely rather than
  // spliced in conditionally: an empty `sql` fragment inside the template still contributes its
  // parameters, which produces SQL with a dangling placeholder and fails at execution.
  const embeddingScope = and(
    eq(memoryEmbeddings.characterId, characterId),
    eq(memoryEmbeddings.active, true),
    or(
      and(eq(memoryEmbeddings.sourceType, 'chat'), sql`${memoryEmbeddings.metadata}::text ~* ${regex}`),
      recapIds.length > 0
        ? and(eq(memoryEmbeddings.sourceType, 'recap'), inArray(memoryEmbeddings.sourceId, recapIds))
        : undefined,
    ),
  );
  const embeddingRows = await db.select(embeddingSnapshotColumns).from(memoryEmbeddings).where(embeddingScope);
  const embeddingsSnapshot: TermChangeEmbeddingRow[] = embeddingRows.map((row) => ({
    embeddingId: row.embeddingId,
    sourceType: row.sourceType,
    sourceId: row.sourceId,
    contentType: row.contentType,
    content: row.content,
    contentHash: row.contentHash,
    metadata: (row.metadata ?? {}) as unknown as Record<string, unknown>,
    active: row.active,
    userId: row.userId,
    characterId: row.characterId,
    sessionId: row.sessionId,
    updatedAt: new Date(row.updatedAt).toISOString(),
  }));

  // Phase 4: derived index rows. The document query above cannot see them, because an index row's own
  // `metadata` does not carry the generated text its `content` was projected from — the projection is the
  // point. A delete therefore used to be invisible to these rows while they kept scoring keyword hits for
  // their parent turn, so they get their own explicit read.
  const indexRecordsSnapshot = await loadIndexRecords(characterId);

  const [loreIds, historyRows, backgroundRows, finalizationRows] = await Promise.all([
    db
      .select({ loreId: loreCharacterLinks.loreId })
      .from(loreCharacterLinks)
      .where(eq(loreCharacterLinks.characterId, characterId)),
    db.select().from(histories).where(eq(histories.characterId, characterId)),
    db
      .select()
      .from(backgroundJobs)
      .where(
        and(sql`${backgroundJobs.status} in ${OPEN_JOB_STATUSES}`, sql`${backgroundJobs.input}::text ~* ${regex}`),
      ),
    db
      .select()
      .from(finalizationJobs)
      .where(
        and(sql`${finalizationJobs.status} in ${OPEN_JOB_STATUSES}`, sql`${finalizationJobs.input}::text ~* ${regex}`),
      ),
  ]);

  const loreRows = loreIds.length
    ? await db
        .select()
        .from(lores)
        .where(
          inArray(
            lores.loreId,
            loreIds.map((row) => row.loreId),
          ),
        )
    : [];
  const loresSnapshot: TermChangeLoreRow[] = loreRows.map((row) => ({
    loreId: row.loreId,
    title: row.title,
    content: row.content,
    keywordList: row.keywordList,
    topicList: row.topicList,
    entityList: row.entityList,
    updatedAt: new Date(row.updatedAt).toISOString(),
  }));
  const historiesSnapshot: TermChangeHistoryRow[] = historyRows.map((row) => {
    const data = (row.data ?? {}) as unknown as Record<string, unknown>;
    return {
      historyId: row.historyId,
      title: typeof data.title === 'string' ? data.title : '',
      summary: typeof data.summary === 'string' ? data.summary : '',
      content: typeof data.content === 'string' ? data.content : '',
      updatedAt: new Date(row.updatedAt).toISOString(),
    };
  });

  const pendingJobs: TermChangePendingJobRow[] = [
    ...backgroundRows.map((row) => ({
      jobId: row.jobId,
      source: 'background_jobs' as const,
      kind: row.kind,
      status: row.status,
      input: (row.input ?? {}) as unknown as Record<string, unknown>,
      updatedAt: new Date(row.updatedAt).toISOString(),
    })),
    ...finalizationRows.map((row) => ({
      jobId: row.jobId,
      source: 'finalization_jobs' as const,
      kind: 'finalization',
      status: row.status,
      input: (row.input ?? {}) as unknown as Record<string, unknown>,
      updatedAt: new Date(row.updatedAt).toISOString(),
    })),
  ].sort((left, right) => left.jobId.localeCompare(right.jobId));

  return {
    characterId,
    termRows,
    chatTurns: chatTurnsSnapshot,
    recaps: recapsSnapshot,
    embeddings: embeddingsSnapshot,
    lores: loresSnapshot,
    histories: historiesSnapshot,
    pendingJobs,
    indexRecords: indexRecordsSnapshot,
    // Deliberately **not** set. The enrichment cache is a local append-only JSONL file, not a database
    // table, so the server has no business reading one during an HTTP request. Leaving this undefined is
    // what makes the preview report the kind as `loaded: false` rather than claiming an empty inventory it
    // never computed. A caller that does hold the file injects it explicitly.
  };
};
