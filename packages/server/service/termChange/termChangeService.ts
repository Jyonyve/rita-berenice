/**
 * Canonical term management.
 *
 * Two entry points, and the order matters:
 *
 * - `previewTermChange` reads a snapshot and returns a grouped, field-aware plan. It never writes.
 * - `applyTermChange` recomputes that same plan from a fresh snapshot and refuses to write anything
 *   unless the plan it recomputes is exactly the plan the reviewer approved. That digest comparison
 *   is the concurrency fence: if a term row, a turn, a recap or an embedding changed since the
 *   preview, the plan digest changes and the apply is rejected instead of overwriting newer work.
 *
 * Every row write additionally carries its own `expectedUpdatedAt`, so a row that changes between the
 * digest check and the write is caught by PostgreSQL rather than by timing luck. All writes for one
 * run share a single transaction, so a failure half-way leaves nothing behind.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';

import {
  ApiError,
  applyTermChangeRequestSchema,
  termChangeRequestSchema,
  termIndexRebuildJobSchema,
  type ApplyTermChangeRequest,
  type CharacterTermAudit,
  type RecapInfo,
  type TermChangeApplyResult,
  type TermChangeAffectedScope,
  type TermChangeGroup,
  type TermChangePreview,
  type TermChangeRequest,
} from '@rita-berenice/shared/domain';
import { METADATA_TYPES } from '@rita-berenice/shared/config';
import { recapToMetadata } from '@rita-berenice/shared/util';
import type { Metadata } from '@rita-berenice/shared/api';

import { getDatabase } from '../../db/postgresClient.js';
import {
  backgroundJobs,
  chatTurns,
  finalizationJobs,
  histories,
  lores,
  memoryEmbeddings,
  recaps,
  terms,
} from '../../db/schema.js';
import { flowLogger } from '../../util/jsonlLogger.js';
import { buildCanonicalTermIndex, findNoncanonicalVariants } from '../../util/termVariantUtils.js';
import { termStore } from '../../store/termStore.js';
import { registerDurableRecovery } from '../../util/durableBackgroundQueue.js';
import { embeddingJobService } from '../embeddingJobService.js';
import { enqueueLegacyIndexRebuild, type LegacyIndexRebuildEnqueueReport } from './termIndexRebuildService.js';
import type { LegacyIndexRebuildJob } from './termDeletionPropagation.js';
import { loadTermChangeSnapshot } from './termChangeStore.js';
import {
  confirmTermChangePlan,
  planTermChange,
  termChangeMutationGroups,
  type TermChangeMutation,
  type TermChangeSnapshot,
} from './termChangePlan.js';
import {
  chatTurnOutboxEntry,
  createTermChangeRunInput,
  enqueueTermChangeEmbeddingOutbox,
  readTermChangeEmbeddingOutbox,
  type TermChangeEmbeddingOutboxEntry,
} from './termChangeEmbeddingOutbox.js';

export const TERM_CHANGE_JOB_KIND = 'term-change';
const RECAP_REEMBED_CAP = 500;

/**
 * The durable job id for a term-change plan. Every writer and reader of that row builds it here, so a
 * run's record cannot be written under one spelling of the id and looked up under another.
 */
const termChangeJobId = (planId: string): string => `term-change:${planId}`;

const parseRequest = (input: unknown): TermChangeRequest => {
  const parsed = termChangeRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new ApiError(
      400,
      `Invalid term change request: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      'The term change request is not valid.',
    );
  }
  return parsed.data;
};

const parseApplyRequest = (input: unknown): ApplyTermChangeRequest => {
  const parsed = applyTermChangeRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new ApiError(
      400,
      `Invalid term change apply request: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      'The term change apply request is not valid.',
    );
  }
  return parsed.data;
};

const mutationGroupCounts = (mutations: TermChangeMutation[]): Map<TermChangeGroup, number> => {
  const counts = new Map<TermChangeGroup, number>();
  for (const mutation of mutations) {
    for (const group of termChangeMutationGroups(mutation)) counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  return counts;
};

const planFor = async (request: TermChangeRequest) => {
  // The extra spelling widens the prefilter so a canonical value that is not stored anywhere yet still
  // finds its own misspellings. A `delete` has no such value — it is forbidden from carrying one — so it
  // is not seeded here, which keeps a delete's snapshot a function of stored data alone and therefore
  // identical between its preview and its apply.
  const extraSpellings = request.operation === 'delete' ? [] : [request.canonicalEnglishTerm ?? ''];
  const snapshot: TermChangeSnapshot = await loadTermChangeSnapshot(request.characterId, extraSpellings);
  return planTermChange(snapshot, request);
};

export const previewTermChange = async (input: unknown): Promise<TermChangePreview> => {
  const request = parseRequest(input);
  const { preview } = await planFor(request);
  flowLogger.info('termChange', 'plan.previewed', {
    characterId: request.characterId,
    operation: request.operation,
    koreanTerm: request.koreanTerm,
    ...(preview.toEnglishTerm !== undefined ? { toEnglishTerm: preview.toEnglishTerm } : {}),
    planId: preview.planId,
    totals: preview.totals,
    blocked: preview.blocked.length,
  });
  return preview;
};

/**
 * A read-only inventory of the spellings a character stores and the noncanonical variants its
 * generated data still contains. Nothing here is hard-coded to a particular proper noun: a variant is
 * anything the shared spelling rules derive from that character's own canonical terms.
 */
export const auditCharacterTerms = async (characterId: string): Promise<CharacterTermAudit> => {
  const snapshot = await loadTermChangeSnapshot(characterId);
  const byKoreanTerm = new Map<string, { koreanTerm: string; stored: Set<string>; variants: Map<string, string> }>();
  const ensure = (koreanTerm: string) => {
    let entry = byKoreanTerm.get(koreanTerm);
    if (!entry) {
      entry = { koreanTerm, stored: new Set<string>(), variants: new Map<string, string>() };
      byKoreanTerm.set(koreanTerm, entry);
    }
    return entry;
  };
  for (const row of snapshot.termRows) ensure(row.koreanTerm).stored.add(row.englishTerm);

  const generatedText = snapshot.chatTurns
    .map((turn) => JSON.stringify(turn.data))
    .concat(snapshot.recaps.map((recap) => JSON.stringify(recap.data)))
    .join('\n');

  for (const entry of byKoreanTerm.values()) {
    for (const spelling of entry.stored) {
      const index = buildCanonicalTermIndex([[entry.koreanTerm, spelling]]);
      for (const detected of findNoncanonicalVariants(generatedText, index)) {
        entry.variants.set(detected.variant.toLowerCase(), spelling);
      }
    }
  }

  return {
    characterId,
    generatedAt: new Date().toISOString(),
    scannedChatTurns: snapshot.chatTurns.length,
    scannedRecaps: snapshot.recaps.length,
    terms: Array.from(byKoreanTerm.values())
      .map((entry) => ({
        koreanTerm: entry.koreanTerm,
        storedSpellings: Array.from(entry.stored).sort(),
        noncanonicalVariants: Array.from(entry.variants, ([variant, canonical]) => ({ variant, canonical })).sort(
          (left, right) => left.variant.localeCompare(right.variant),
        ),
      }))
      .sort((left, right) => left.koreanTerm.localeCompare(right.koreanTerm)),
  };
};

type ReembedTarget = TermChangeEmbeddingOutboxEntry;

/**
 * The rebuild payloads one run has to enqueue, in the exact shape the durable worker consumes.
 *
 * Derived from the mutations rather than from the plan's preview, so the stored payload cannot drift from
 * what the run actually wrote. The `kind`/`group` discriminators are dropped, because the payload is read
 * back by the worker and by recovery, neither of which is planning anything.
 */
const indexRebuildPayload = (mutations: readonly TermChangeMutation[]): LegacyIndexRebuildJob[] =>
  mutations
    .filter(
      (mutation): mutation is Extract<TermChangeMutation, { kind: 'embedding_index_regenerate' }> =>
        mutation.kind === 'embedding_index_regenerate',
    )
    .map(({ kind: _kind, group: _group, ...job }) => job);

export const writeTermChangeMutations = async (
  mutations: TermChangeMutation[],
  planId: string,
  appliedBy: string,
  request: TermChangeRequest,
): Promise<ReembedTarget[]> => {
  const db = getDatabase();
  const now = new Date().toISOString();
  const reembed: ReembedTarget[] = [];

  await db.transaction(async (tx) => {
    // 1. Term rows. `updated_at` is the per-row version fence for the whole run.
    for (const mutation of mutations) {
      if (mutation.kind === 'term_row_update') {
        const rows = await tx
          .update(terms)
          .set({
            englishTerm: mutation.englishTerm,
            data: sql`${JSON.stringify({ ...mutation.data, updatedAt: now })}::jsonb`,
            updatedAt: now,
          })
          .where(
            and(
              eq(terms.termId, mutation.termId),
              sql`${terms.updatedAt} = ${mutation.expectedUpdatedAt}::timestamptz`,
            ),
          )
          .returning({ termId: terms.termId });
        if (rows.length !== 1) throw new ApiError(409, `Term ${mutation.termId} changed since the plan was previewed.`);
        continue;
      }
      if (mutation.kind === 'term_row_create') {
        // The version fence for a create is the *absence* of the row, so it cannot be expressed as a
        // timestamp comparison. `ON CONFLICT DO NOTHING` with no target covers both unique indexes
        // the table carries — the primary key and (term_type, scope_id, korean_term) — and
        // `RETURNING` then reports whether this transaction actually inserted. A concurrent writer
        // that created the same row, or the same Korean term under a different random ID, produces
        // zero rows and aborts the run instead of silently overwriting a term the reviewer never saw.
        const rows = await tx
          .insert(terms)
          .values({
            termId: mutation.termId,
            termType: METADATA_TYPES.CHARACTER,
            scopeId: mutation.scopeId,
            characterId: mutation.scopeId,
            sessionId: null,
            koreanTerm: mutation.koreanTerm,
            englishTerm: mutation.englishTerm,
            data: { ...mutation.data, createdAt: now, updatedAt: now } as never,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .returning({ termId: terms.termId });
        if (rows.length !== 1) {
          throw new ApiError(
            409,
            `A canonical term row for ${mutation.koreanTerm} already exists or was created concurrently. Request a new preview.`,
          );
        }
        continue;
      }
      if (mutation.kind === 'term_row_delete') {
        const rows = await tx
          .delete(terms)
          .where(
            and(
              eq(terms.termId, mutation.termId),
              sql`${terms.updatedAt} = ${mutation.expectedUpdatedAt}::timestamptz`,
            ),
          )
          .returning({ termId: terms.termId });
        if (rows.length !== 1) throw new ApiError(409, `Term ${mutation.termId} changed since the plan was previewed.`);
      }
    }

    // 2. Chat turn documents.
    for (const mutation of mutations) {
      if (mutation.kind !== 'chat_turn_update') continue;
      const rows = await tx
        .update(chatTurns)
        .set({ data: sql`${JSON.stringify({ ...mutation.data, updatedAt: now })}::jsonb`, updatedAt: now })
        .where(
          and(
            eq(chatTurns.chatTurnId, mutation.chatTurnId),
            sql`${chatTurns.updatedAt} = ${mutation.expectedUpdatedAt}::timestamptz`,
          ),
        )
        .returning({
          chatTurnId: chatTurns.chatTurnId,
          sessionId: chatTurns.sessionId,
          userId: chatTurns.userId,
          characterId: chatTurns.characterId,
          updatedAt: chatTurns.updatedAt,
          data: chatTurns.data,
        });
      if (rows.length !== 1) {
        throw new ApiError(409, `Chat turn ${mutation.chatTurnId} changed since the plan was previewed.`);
      }
      if (
        termChangeMutationGroups(mutation).includes('chat_turn_authoritative_text') &&
        mutations.some(
          (item) =>
            item.kind === 'embedding_reembed' && item.sourceType === 'chat' && item.sourceId === mutation.chatTurnId,
        )
      ) {
        const row = rows[0]!;
        reembed.push(
          chatTurnOutboxEntry({ ...row, data: row.data as unknown as import('@rita-berenice/shared/domain').ChatTurn }),
        );
      }
    }

    // 3. Recap documents.
    for (const mutation of mutations) {
      if (mutation.kind !== 'recap_update') continue;
      const rows = await tx
        .update(recaps)
        .set({ data: sql`${JSON.stringify({ ...mutation.data, updatedAt: now })}::jsonb`, updatedAt: now })
        .where(
          and(
            eq(recaps.recapId, mutation.recapId),
            sql`${recaps.updatedAt} = ${mutation.expectedUpdatedAt}::timestamptz`,
          ),
        )
        .returning({
          recapId: recaps.recapId,
          sessionId: recaps.sessionId,
          userId: recaps.userId,
          characterId: recaps.characterId,
          data: recaps.data,
        });
      if (rows.length !== 1) throw new ApiError(409, `Recap ${mutation.recapId} changed since the plan was previewed.`);
      if (!termChangeMutationGroups(mutation).includes('recap_content')) continue;
      // This recap's vector was built from the text that was just replaced. Record the new text and
      // the new source version so the regeneration can be fenced against any later edit.
      const row = rows[0]!;
      reembed.push({
        sourceType: 'recap',
        sourceId: row.recapId,
        sessionId: row.sessionId,
        userId: row.userId,
        characterId: row.characterId,
        content: (row.data as { content?: unknown }).content as string,
        expectedSourceUpdatedAt: now,
        metadata: recapToMetadata(row.data as unknown as RecapInfo) as unknown as Metadata,
      });
    }

    // 4. Embedding metadata. Deliberately no provider call: the embedded text of a chat row is the
    //    raw conversation, which this plan never rewrites, so the vector is still truthful.
    for (const mutation of mutations) {
      if (mutation.kind !== 'embedding_metadata_update') continue;
      const rows = await tx
        .update(memoryEmbeddings)
        .set({ metadata: mutation.metadata, updatedAt: now })
        .where(
          and(
            eq(memoryEmbeddings.embeddingId, mutation.embeddingId),
            sql`${memoryEmbeddings.updatedAt} = ${mutation.expectedUpdatedAt}::timestamptz`,
          ),
        )
        .returning({ embeddingId: memoryEmbeddings.embeddingId });
      if (rows.length !== 1) {
        throw new ApiError(409, `Embedding ${mutation.embeddingId} changed since the plan was previewed.`);
      }
    }

    // 5. Derived index rows the delete proved stale (Phase 5). Deactivation, not deletion and not a
    //    rebuild: `active = false` is the flag every retrieval query already filters on, so the row stops
    //    contributing the moment this commits, the row itself is preserved, and flipping the flag back
    //    restores it. No provider call is made here or anywhere downstream of this function.
    //
    //    `active = true` is part of the predicate, not a nicety: the snapshot only ever loads active rows,
    //    so a row someone else deactivated between the preview and this write was already handled, and
    //    reporting zero rows here means the plan and the database disagree. Failing the whole transaction
    //    is the honest response — the delete and its deactivations are one atomic unit, so half of it must
    //    not survive.
    for (const mutation of mutations) {
      if (mutation.kind !== 'embedding_index_deactivate') continue;
      const rows = await tx
        .update(memoryEmbeddings)
        .set({ active: false, updatedAt: now })
        .where(
          and(
            eq(memoryEmbeddings.embeddingId, mutation.embeddingId),
            eq(memoryEmbeddings.active, true),
            sql`${memoryEmbeddings.updatedAt} = ${mutation.expectedUpdatedAt}::timestamptz`,
          ),
        )
        .returning({ embeddingId: memoryEmbeddings.embeddingId });
      if (rows.length !== 1) {
        throw new ApiError(409, `Index record ${mutation.embeddingId} changed since the plan was previewed.`);
      }
    }

    // 6. Stale queued jobs. A queued job still holding the old spelling would write it back after
    //    this change, so it is marked superseded instead of being allowed to run.
    for (const mutation of mutations) {
      if (mutation.kind !== 'pending_job_supersede') continue;
      const table = mutation.source === 'finalization_jobs' ? finalizationJobs : backgroundJobs;
      const rows = await tx
        .update(table)
        .set({
          status: 'superseded',
          result: sql`coalesce(${table.result}, '{}'::jsonb) || ${JSON.stringify({ supersededBy: `term-change:${planId}` })}::jsonb`,
          updatedAt: now,
        })
        .where(
          and(eq(table.jobId, mutation.jobId), sql`${table.updatedAt} = ${mutation.expectedUpdatedAt}::timestamptz`),
        )
        .returning({ jobId: table.jobId });
      if (rows.length !== 1) throw new ApiError(409, `Job ${mutation.jobId} changed since the plan was previewed.`);
    }

    // 7. Lore and history, only on explicit request.
    for (const mutation of mutations) {
      if (mutation.kind === 'lore_update') {
        const next = mutation.next as {
          title: string;
          content: string;
          keywordList: string[];
          topicList: string[];
          entityList: string[];
        };
        const rows = await tx
          .update(lores)
          .set({ ...next, updatedAt: now })
          .where(
            and(
              eq(lores.loreId, mutation.loreId),
              sql`${lores.updatedAt} = ${mutation.expectedUpdatedAt}::timestamptz`,
            ),
          )
          .returning({ loreId: lores.loreId });
        if (rows.length !== 1) throw new ApiError(409, `Lore ${mutation.loreId} changed since the plan was previewed.`);
        continue;
      }
      if (mutation.kind === 'history_update') {
        // The plan only carries the three text fields it changed, so the rest of the document is
        // read under the same version fence and preserved.
        const current = await tx
          .select({ data: histories.data })
          .from(histories)
          .where(
            and(
              eq(histories.historyId, mutation.historyId),
              sql`${histories.updatedAt} = ${mutation.expectedUpdatedAt}::timestamptz`,
            ),
          )
          .for('update');
        if (current.length !== 1) {
          throw new ApiError(409, `History ${mutation.historyId} changed since the plan was previewed.`);
        }
        const merged = { ...(current[0]!.data as unknown as Record<string, unknown>), ...mutation.next };
        const rows = await tx
          .update(histories)
          .set({ data: sql`${JSON.stringify(merged)}::jsonb`, updatedAt: now })
          .where(eq(histories.historyId, mutation.historyId))
          .returning({ historyId: histories.historyId });
        if (rows.length !== 1) throw new ApiError(409, `History ${mutation.historyId} could not be updated.`);
      }
    }

    // 8. A durable record of the run. An interrupted apply leaves a `running` row, and
    //    `recoverTermChangeRuns` can finish the remaining work from it.
    //
    //    The rebuild payload is written **here, inside the delete's own transaction**, and that is the whole
    //    point of it. Enqueueing happens after the commit, so a process that dies in between would otherwise
    //    leave rows inactive with nothing queued, and re-planning cannot notice: the term row is gone and the
    //    stale rows are inactive, so a fresh snapshot has nothing left to prove. Storing the exact payload
    //    alongside the run means recovery replays the decision that was already made instead of trying to
    //    re-derive it from data this transaction has destroyed.
    const rebuildPayload = indexRebuildPayload(mutations);
    const runInput = createTermChangeRunInput({
      planId,
      requestedBy: appliedBy,
      request,
      groups: Object.fromEntries(mutationGroupCounts(mutations)),
      indexRebuilds: rebuildPayload,
      // Durable outbox: exact updated source content and its version fence commit atomically with
      // the correction, before any queue call can fail or the process can stop.
      reembeds: reembed,
    });
    await tx
      .insert(backgroundJobs)
      .values({
        jobId: termChangeJobId(planId),
        kind: TERM_CHANGE_JOB_KIND,
        status: 'running',
        input: runInput,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: backgroundJobs.jobId,
        // The full payload, not a partial one. This used to overwrite `input` with a shape that dropped the
        // group counts, and it would have dropped the rebuild payload with them: a replay of an interrupted
        // apply would then have replaced the record of the work with a record that could not reproduce it.
        set: { status: 'running', updatedAt: now, input: runInput },
      });
  });

  return reembed;
};

/**
 * Closes a durable run record.
 *
 * Takes the **full job id**, not a plan id. It used to take a plan id and add the `term-change:`
 * prefix itself, but `recoverTermChangeRuns` passes `row.jobId`, which already carries that prefix. The
 * two callers therefore disagreed, and recovery silently updated a `term-change:term-change:<planId>`
 * row that does not exist: an interrupted run that recovery actually finished was left at status
 * `running` forever, so it was re-processed on every later restart and the durable record - the thing
 * an operator reads to see what happened - never showed that the work was done.
 *
 * The id is built in exactly one place now, so the two paths cannot drift apart again.
 */
const completeRun = async (jobId: string, result: Record<string, unknown>) => {
  await getDatabase()
    .update(backgroundJobs)
    .set({ status: 'completed', result, updatedAt: new Date().toISOString() })
    .where(eq(backgroundJobs.jobId, jobId));
};

const queueReembeds = async (targets: ReembedTarget[]): Promise<string[]> => {
  // Queued, never run inline: an HTTP request must not hold a connection open across a provider
  // call, and a queued job is durable and resumable.
  return enqueueTermChangeEmbeddingOutbox(targets, (target) => embeddingJobService.enqueue(target));
};

const runPlan = async (
  request: TermChangeRequest,
  mutations: TermChangeMutation[],
  affectedScopes: TermChangeAffectedScope[],
  planId: string,
  appliedBy: string,
  expectedGroups: Set<TermChangeGroup>,
) => {
  const reembedTargets = await writeTermChangeMutations(mutations, planId, appliedBy, request);
  const reembedQueued = await queueReembeds(reembedTargets);
  // Phase 6. Enqueued only after `writeAll` has committed, and that ordering is the safety property rather
  // than an incidental detail: the delete's transaction has already deactivated the stale index rows, so the
  // obsolete effect is out of retrieval before any rebuild starts. If this enqueue or the rebuild itself
  // fails, the rows stay inactive — recall is lost, correctness is not — and the durable queue retries.
  //
  // If this process dies *before* the enqueue, the same payload is already durable in the run record, so
  // `recoverTermChangeRuns` replays it verbatim rather than re-planning from a snapshot the delete has
  // already invalidated.
  //
  // The rebuild writes no text into any document and reads no artifact value: it re-projects the parent's
  // own stored field and re-embeds the result, which is why ordinary prose containing the removed spelling
  // survives untouched.
  const indexRebuildQueued = await enqueueLegacyIndexRebuild(indexRebuildPayload(mutations));
  // The character cache still has to go: a `correct`, `create` or `merge` can change a character-scope
  // row. The affected scopes are invalidated as well, because a session-scope row lives in the
  // *session* cache and clearing only the character one left a deleted term serving retrieval aliases.
  termStore.clearCharacterCache(request.characterId);
  termStore.invalidateTermScopes(affectedScopes);

  // Post-apply verification. Only the groups this run actually applied are re-checked: a group the
  // reviewer deliberately left out, such as raw conversation text, is expected to still contain the
  // old spelling and must not be reported as a failed correction.
  const verificationPlan = await planFor({ ...request, allowPaidReembed: true });
  const remaining = verificationPlan.mutations.filter((mutation) =>
    termChangeMutationGroups(mutation).some((group) => expectedGroups.has(group)),
  ).length;
  return { reembedQueued, indexRebuildQueued, remaining };
};

export const applyTermChange = async (input: unknown, appliedBy: string): Promise<TermChangeApplyResult> => {
  const request = parseApplyRequest(input);
  const { preview, mutations } = await planFor(request);
  const problems = confirmTermChangePlan(preview, request);
  if (problems.length > 0) {
    throw new ApiError(
      409,
      'The reviewed plan no longer matches the current data.',
      'The plan changed. Review it again.',
      {
        problems,
        planId: preview.planId,
      },
    );
  }
  if (mutations.length === 0) throw new ApiError(409, 'The plan contains no changes.');

  const reembedCount = mutations.filter((mutation) => mutation.kind === 'embedding_reembed').length;
  if (reembedCount > RECAP_REEMBED_CAP) {
    throw new ApiError(409, `Refusing to queue ${reembedCount} paid re-embed calls in a single apply.`);
  }

  const { reembedQueued, indexRebuildQueued, remaining } = await runPlan(
    request,
    mutations,
    preview.affectedScopes,
    preview.planId,
    appliedBy,
    new Set(mutationGroupCounts(mutations).keys()),
  );

  const result: TermChangeApplyResult = {
    planId: preview.planId,
    appliedAt: new Date().toISOString(),
    characterId: preview.characterId,
    operation: preview.operation,
    koreanTerm: preview.koreanTerm,
    ...(preview.toEnglishTerm !== undefined ? { toEnglishTerm: preview.toEnglishTerm } : {}),
    appliedGroups: Array.from(mutationGroupCounts(mutations), ([group, updates]) => ({ group, updates })),
    reembedQueued,
    // Phase 6. Reported, not gated: the single confirmation already authorized the rebuild's embedding
    // calls, so this is an outcome for the operator to see rather than a second cost approval to give.
    //
    // Only outstanding work is reported as queued. A job whose exact work already completed is listed
    // separately, because "queued" is a claim that work will run and that claim must never be made for a
    // finished job.
    indexRebuildQueued: indexRebuildQueued.queued,
    indexRebuildAlreadyCompleted: indexRebuildQueued.alreadyCompleted,
    verification: {
      termRowsUpdated: preview.totals.termRows,
      fieldUpdates: preview.totals.fieldUpdates,
      remainingStaleOccurrences: remaining,
    },
  };
  await completeRun(termChangeJobId(preview.planId), result as unknown as Record<string, unknown>);
  flowLogger.info('termChange', 'plan.applied', {
    characterId: preview.characterId,
    planId: preview.planId,
    operation: preview.operation,
    appliedBy,
    groups: result.appliedGroups,
    reembedQueued: reembedQueued.length,
    indexRebuildQueued: indexRebuildQueued.queued.length,
    indexRebuildAlreadyCompleted: indexRebuildQueued.alreadyCompleted.length,
    indexRebuildSkipped: indexRebuildQueued.skipped,
    remainingStaleOccurrences: remaining,
  });
  return result;
};

export interface TermChangeRecoveryReport {
  jobId: string;
  characterId: string;
  status: 'completed' | 'failed' | 'nothing_to_do';
  appliedMutations: number;
  reembedQueued: number;
  /** Phase 6. Rebuild jobs this recovery left outstanding. */
  indexRebuildQueued: number;
  /** Phase 6. Rebuild jobs whose exact work was already done, so nothing was re-queued for them. */
  indexRebuildAlreadyCompleted: number;
  error?: string;
}

/**
 * The rebuild jobs a stored run record already committed to doing.
 *
 * Read from the record rather than re-derived, and that is the whole recovery story for Phase 6. A delete
 * deactivates its stale index rows in its own transaction and only then enqueues the rebuild, so a process
 * that died in between left rows inactive with nothing queued — and re-planning cannot detect that, because
 * the term row is now gone and the stale rows are inactive, so a fresh snapshot has no candidate work left
 * in it. The payload in the record is the decision, already made; this replays it.
 *
 * Each entry is validated rather than cast: the row was written by a previous process, and a malformed
 * payload has neither a parent fence nor any row identity, so running it would mean writing rows chosen by
 * an unvalidated record.
 */
export const storedIndexRebuildJobs = (storedInput: unknown): { jobs: LegacyIndexRebuildJob[]; problems: string[] } => {
  const raw = (storedInput as { indexRebuilds?: unknown } | null | undefined)?.indexRebuilds;
  if (!Array.isArray(raw)) return { jobs: [], problems: [] };
  const jobs: LegacyIndexRebuildJob[] = [];
  const problems: string[] = [];
  for (const entry of raw) {
    const parsed = termIndexRebuildJobSchema.safeParse(entry);
    if (parsed.success) {
      jobs.push(parsed.data);
      continue;
    }
    problems.push(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; '),
    );
  }
  return { jobs, problems };
};

/** Merges two enqueue reports by job id, so a replayed payload and a re-planned one are not double counted. */
const mergeEnqueueReports = (...reports: LegacyIndexRebuildEnqueueReport[]): LegacyIndexRebuildEnqueueReport => ({
  queued: Array.from(new Set(reports.flatMap((report) => report.queued))),
  alreadyCompleted: Array.from(new Set(reports.flatMap((report) => report.alreadyCompleted))),
  skipped: Array.from(new Set(reports.flatMap((report) => report.skipped))),
});

/**
 * Everything recovery touches, injected so the interrupted-run path is testable end to end without a
 * database, a provider, or a clock. The default implementation is the one production uses; there is no
 * second behaviour behind this seam.
 */
export interface TermChangeRecoveryDeps {
  /** Durable run records that are still open. */
  listOpenRuns: (limit: number) => Promise<{ jobId: string; input: unknown }[]>;
  /** The plan a stored request recomputes to right now. */
  plan: (request: TermChangeRequest) => Promise<{ preview: TermChangePreview; mutations: TermChangeMutation[] }>;
  /**
   * Commits the outstanding mutations and queues their follow-up work.
   *
   * `planId` is the id of the **original** run's record, not the recomputed plan's digest: recovery is
   * re-running a run that is already recorded, and writing it under a freshly computed digest would leave the
   * original `running` row open forever, to be reprocessed on every later restart.
   */
  applyPlan: (
    request: TermChangeRequest,
    mutations: TermChangeMutation[],
    preview: TermChangePreview,
    appliedBy: string,
    planId: string,
  ) => Promise<{ reembedQueued: string[]; indexRebuildQueued: LegacyIndexRebuildEnqueueReport }>;
  /** Enqueues the rebuild payload the delete's transaction persisted. */
  enqueueIndexRebuilds: (jobs: readonly LegacyIndexRebuildJob[]) => Promise<LegacyIndexRebuildEnqueueReport>;
  /** Replays exact source/version/content intents committed with a correction. */
  enqueueEmbeddingOutbox?: (entries: readonly TermChangeEmbeddingOutboxEntry[]) => Promise<string[]>;
  /** Closes a run record. */
  complete: (jobId: string, result: Record<string, unknown>) => Promise<void>;
  /** Records a failure against a run record, leaving it open for a later attempt. */
  recordError: (jobId: string, error: string) => Promise<void>;
}

const databaseRecoveryDeps: TermChangeRecoveryDeps = {
  listOpenRuns: async (limit) => {
    const rows = await getDatabase()
      .select({ jobId: backgroundJobs.jobId, input: backgroundJobs.input })
      .from(backgroundJobs)
      .where(and(eq(backgroundJobs.kind, TERM_CHANGE_JOB_KIND), inArray(backgroundJobs.status, ['running', 'queued'])))
      .limit(limit);
    return rows.map((row) => ({ jobId: row.jobId, input: row.input }));
  },
  plan: async (request) => planFor(request),
  applyPlan: async (request, mutations, preview, appliedBy, planId) =>
    runPlan(
      request,
      mutations,
      preview.affectedScopes,
      planId,
      appliedBy,
      new Set(mutationGroupCounts(mutations).keys()),
    ),
  enqueueIndexRebuilds: (jobs) => enqueueLegacyIndexRebuild(jobs),
  enqueueEmbeddingOutbox: (entries) => queueReembeds([...entries]),
  complete: completeRun,
  recordError: async (jobId, error) => {
    await getDatabase()
      .update(backgroundJobs)
      .set({ error, updatedAt: new Date().toISOString() })
      .where(eq(backgroundJobs.jobId, jobId));
  },
};

/**
 * Finishes one interrupted run.
 *
 * Two kinds of outstanding work, and the order between them matters:
 *
 * 1. **The rebuild payload the delete's transaction already committed to.** Replayed first, and
 *    independently of any re-planning, because it is the only record of the work once the delete has
 *    committed. A plan recomputed from live data cannot find it: the term row is gone and the stale rows
 *    are inactive, so the plan is empty and the rows would stay inactive forever.
 * 2. **Whatever the stored request still recomputes to.** Every mutation is idempotent and fenced, so
 *    re-planning yields exactly the outstanding part and re-running converges instead of writing twice.
 *
 * Recovery deliberately does not re-check the original plan digest: the point of recovery is that part of
 * the plan is already applied, so the digest has legitimately moved.
 */
export const recoverTermChangeRun = async (
  row: { jobId: string; input: unknown },
  deps: TermChangeRecoveryDeps = databaseRecoveryDeps,
): Promise<TermChangeRecoveryReport> => {
  const stored = row.input as { request?: unknown; planId?: string } | null;
  if (!stored?.request) {
    await deps.recordError(row.jobId, 'missing stored request');
    return {
      jobId: row.jobId,
      characterId: '',
      status: 'failed',
      appliedMutations: 0,
      reembedQueued: 0,
      indexRebuildQueued: 0,
      indexRebuildAlreadyCompleted: 0,
      error: 'missing stored request',
    };
  }
  try {
    const request = parseRequest(stored.request);
    // Replayed before planning: after a committed correction, the current plan can be empty and
    // cannot reconstruct the exact document/version that still needs a durable embedding job.
    const embeddingOutbox = readTermChangeEmbeddingOutbox(stored);
    if (embeddingOutbox.problems.length > 0) {
      throw new Error(`invalid embedding outbox: ${embeddingOutbox.problems.join(' | ')}`);
    }
    const storedReembedQueued =
      embeddingOutbox.entries.length > 0
        ? await (deps.enqueueEmbeddingOutbox ?? ((entries) => queueReembeds([...entries])))(embeddingOutbox.entries)
        : [];
    // Replayed first, so a failure in the re-plan below cannot cost the rebuild work.
    const replayed = storedIndexRebuildJobs(stored);
    const replayedReport =
      replayed.jobs.length > 0 ? await deps.enqueueIndexRebuilds(replayed.jobs) : mergeEnqueueReports();
    if (replayed.problems.length > 0) {
      // A payload this process cannot reproduce is left visible rather than quietly dropped: the rows it
      // stood for stay inactive, and an operator needs to know which ones.
      flowLogger.error('termChange', 'recovery.rebuild.invalid', { jobId: row.jobId, problems: replayed.problems });
    }

    const { preview, mutations } = await deps.plan(request);
    if (mutations.length === 0) {
      const rebuilds = replayedReport;
      const outstanding = rebuilds.queued.length > 0;
      await deps.complete(row.jobId, {
        recoveredAt: new Date().toISOString(),
        appliedMutations: 0,
        reembedQueued: storedReembedQueued.length,
        indexRebuildQueued: rebuilds.queued.length,
        indexRebuildAlreadyCompleted: rebuilds.alreadyCompleted.length,
        indexRebuildSkipped: rebuilds.skipped,
      });
      return {
        jobId: row.jobId,
        characterId: request.characterId,
        // The apply itself has nothing left to do, so the run is only "completed" when the rebuilds it
        // committed to are still outstanding. Reporting `completed` for a run whose rebuilds can never be
        // reproduced would close the only record an operator has.
        status: outstanding || storedReembedQueued.length > 0 ? 'completed' : 'nothing_to_do',
        appliedMutations: 0,
        reembedQueued: storedReembedQueued.length,
        indexRebuildQueued: rebuilds.queued.length,
        indexRebuildAlreadyCompleted: rebuilds.alreadyCompleted.length,
        ...(replayed.problems.length > 0
          ? { error: `unreproducible rebuild payload: ${replayed.problems.join(' | ')}` }
          : {}),
      };
    }
    const { reembedQueued: replannedReembeds, indexRebuildQueued } = await deps.applyPlan(
      request,
      mutations,
      preview,
      'recovery',
      stored.planId ?? row.jobId,
    );
    const rebuilds = mergeEnqueueReports(replayedReport, indexRebuildQueued);
    const allReembedsQueued = Array.from(new Set([...storedReembedQueued, ...replannedReembeds]));
    await deps.complete(row.jobId, {
      recoveredAt: new Date().toISOString(),
      appliedMutations: mutations.length,
      reembedQueued: allReembedsQueued.length,
      indexRebuildQueued: rebuilds.queued.length,
      indexRebuildAlreadyCompleted: rebuilds.alreadyCompleted.length,
      indexRebuildSkipped: rebuilds.skipped,
    });
    return {
      jobId: row.jobId,
      characterId: request.characterId,
      status: 'completed',
      appliedMutations: mutations.length,
      reembedQueued: allReembedsQueued.length,
      indexRebuildQueued: rebuilds.queued.length,
      indexRebuildAlreadyCompleted: rebuilds.alreadyCompleted.length,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await deps.recordError(row.jobId, message);
    return {
      jobId: row.jobId,
      characterId: '',
      status: 'failed',
      appliedMutations: 0,
      reembedQueued: 0,
      indexRebuildQueued: 0,
      indexRebuildAlreadyCompleted: 0,
      error: message,
    };
  }
};

/**
 * Finishes term-change runs that were interrupted after their durable record was written.
 *
 * Registered with the durable background workers, so a process that died mid-apply picks the work
 * back up on its own rather than leaving the character half-corrected.
 */
export const recoverTermChangeRuns = async (
  limit = 20,
  deps: TermChangeRecoveryDeps = databaseRecoveryDeps,
): Promise<TermChangeRecoveryReport[]> => {
  const rows = await deps.listOpenRuns(limit);
  if (rows.length === 0) return [];

  const reports: TermChangeRecoveryReport[] = [];
  for (const row of rows) {
    reports.push(await recoverTermChangeRun(row, deps));
  }
  flowLogger.info('termChange', 'run.recovery', { runs: reports.length, reports });
  return reports;
};

registerDurableRecovery(async () => {
  await recoverTermChangeRuns();
});
