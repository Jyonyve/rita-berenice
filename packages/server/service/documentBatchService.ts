import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { and, desc, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import type {
  AiModelInfo,
  DocumentBatchStatusInfo,
  DocumentBatchFailure,
  DocumentInfo,
  DocumentSourceRefs,
  SessionInfo,
} from '@rita-berenice/shared/domain';
import { ApiError } from '@rita-berenice/shared/domain';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { getDatabase } from '../db/postgresClient.js';
import { backgroundJobs, documentBatchItems, documentBatchJobs, documents, sessions } from '../db/schema.js';
import { buildDocumentDraft, applyDocumentDraftRewrite, toAuthoritativeDocumentInfo } from '../store/documentStore.js';
import { DurableBackgroundQueue, registerDurableRecovery } from '../util/durableBackgroundQueue.js';
import {
  withProviderEvidence,
  recordProviderRequest,
  recordProviderResponse,
  sanitizeProviderFailure,
} from '../service/providerEvidence.js';
import { llmService } from './llmService.js';
import {
  generatedDocumentSchema,
  resolveDocumentGroundingMode,
  resolveGeneratedDocumentAttribution,
} from './documentGenerationService.js';
import {
  normalizeDocumentBatchResults,
  ProviderHttpError,
  type DocumentBatchRequest,
} from './documentBatchProvider.js';
import { flowLogger } from '../util/jsonlLogger.js';
import { canonicalJson } from '../util/canonicalHash.js';
import { toDocumentBatchFailures } from '../util/documentBatchFailureHistory.js';

const JOB_KIND = 'document-generation-batch';
const evidencePath = join(process.cwd(), '.local', 'evidence', 'document-batch-provider.jsonl');
const POLL_DELAY_MS = 15_000;

export interface EnqueueDocumentBatchInput {
  operation: 'generate' | 'rewrite';
  userId: string;
  session: SessionInfo;
  clientRequestId: string;
  aiModelInfo: AiModelInfo;
  promptMessages: Array<{ role: 'system' | 'user'; content: string }>;
  inputSnapshot: Record<string, unknown>;
  sourceRefs: DocumentSourceRefs;
  retrievalEnabled: boolean;
  originalDocument?: DocumentInfo;
}

const publicInfo = (
  row: typeof documentBatchJobs.$inferSelect,
  itemCount: number,
  completedCount: number,
  failedCount: number,
): DocumentBatchStatusInfo => ({
  batchId: row.batchId,
  sessionId: row.sessionId,
  operation: row.operation as DocumentBatchStatusInfo['operation'],
  status: row.status as DocumentBatchStatusInfo['status'],
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  itemCount,
  completedCount,
  failedCount,
  retryEligible:
    row.status === 'failed' && row.retryDisposition === 'provider_terminal' && Boolean(row.externalBatchId),
  failureKind: row.failureKind as DocumentBatchStatusInfo['failureKind'],
  ...(row.notificationAcknowledgedAt ? { notificationAcknowledgedAt: row.notificationAcknowledgedAt } : {}),
});

const safeSummary = (value: unknown): string => {
  const message = value instanceof Error ? value.message : String(value);
  return message.replace(/(?:sk-[A-Za-z0-9_-]{10,}|Bearer\s+\S+)/gu, '[credential redacted]').slice(0, 1000);
};

const evidenceFailure = (value: unknown): unknown => {
  const scrub = (input: unknown): unknown => {
    if (typeof input === 'string')
      return input
        .replace(/Bearer\s+\S+/giu, 'Bearer [credential redacted]')
        .replace(/\b(?:sk-(?:proj-|ant-|or-)?|AIza)[A-Za-z0-9_-]{10,}/gu, '[credential redacted]');
    if (Array.isArray(input)) return input.map(scrub);
    if (input && typeof input === 'object')
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>).map(([key, entry]) => [key, scrub(entry)]),
      );
    return input;
  };
  return scrub(sanitizeProviderFailure(value));
};

const terminalStatus = (status: string): 'completed' | 'failed' | 'expired' | 'cancelled' | undefined => {
  const value = status.toLowerCase().replace(/^job_state_/u, '');
  if (['completed', 'succeeded', 'partially_succeeded', 'ended'].includes(value)) return 'completed';
  if (['failed', 'expired', 'cancelled', 'canceled'].includes(value))
    return value === 'canceled' ? 'cancelled' : (value as 'failed' | 'expired' | 'cancelled');
  return undefined;
};

const applyResult = async (batchId: string, itemId: string, text: string): Promise<void> => {
  const parsed = generatedDocumentSchema.parse(JSON.parse(text));
  const now = new Date().toISOString();
  const db = getDatabase();
  await db.transaction(async (tx) => {
    const [parent] = await tx
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, batchId))
      .for('update');
    const [item] = await tx
      .select()
      .from(documentBatchItems)
      .where(eq(documentBatchItems.itemId, itemId))
      .for('update');
    if (!parent || !item || item.appliedDocumentId || ['completed', 'failed'].includes(item.status)) return;
    const sourceRefs = item.sourceRefsSnapshot as DocumentSourceRefs;
    const [sourceSession] = await tx
      .select()
      .from(sessions)
      .where(and(eq(sessions.sessionId, parent.sessionId), eq(sessions.userId, parent.userId)))
      .for('update');
    if (!sourceSession) throw new ApiError(409, 'The source session was deleted before document generation completed.');
    const inputSnapshot = item.inputSnapshot as Record<string, unknown>;
    const sessionSnapshotUpdatedAt = inputSnapshot.sessionUpdatedAt;
    const sessionData = sourceSession.data as SessionInfo;
    if (
      sourceSession.status !== 'active' ||
      sourceSession.characterId !== inputSnapshot.characterId ||
      (typeof sessionSnapshotUpdatedAt === 'string' && sessionData.updatedAt !== sessionSnapshotUpdatedAt)
    )
      throw new ApiError(409, 'The source session changed after this document generation request.');
    const generated = resolveGeneratedDocumentAttribution(parsed);
    const common = {
      userId: parent.userId,
      sessionId: parent.sessionId,
      characterId: inputSnapshot.characterId as string,
      origin: 'generated' as const,
      retrievalEnabled: Boolean(inputSnapshot.retrievalEnabled),
      title: generated.title,
      body: generated.body,
      documentKind: generated.documentKind ?? undefined,
      issuer: generated.issuer,
      viewpoint: generated.viewpoint,
      claimMode: generated.claimMode,
      eventKey: generated.eventKey ?? undefined,
      timelineOrder: generated.timelineOrder ?? undefined,
      inWorldTime: generated.inWorldTime ?? undefined,
      groundingMode: resolveDocumentGroundingMode(sourceRefs, generated.includesInventedDetails),
      requestText:
        parent.operation === 'generate'
          ? String((item.inputSnapshot as any).requestText)
          : String((item.inputSnapshot as any).editInstruction),
      sourceRefs,
      modelName: parent.model,
      promptVersion: parent.operation === 'generate' ? 'in-world-document-v2' : 'in-world-document-rewrite-v2',
    };
    let saved: DocumentInfo;
    if (parent.operation === 'generate') {
      const stableId = `${parent.sessionId}_${itemId.replace(/[^a-zA-Z0-9]/gu, '').slice(0, 8)}_document`;
      saved = buildDocumentDraft(common, stableId, now);
      await tx.insert(documents).values({
        documentId: stableId,
        userId: saved.userId,
        sessionId: saved.sessionId,
        characterId: saved.characterId,
        origin: 'generated',
        status: 'draft',
        retrievalEnabled: false,
        data: saved,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      const original = item.originalDocumentId;
      if (!original || item.originalRevision === null)
        throw new ApiError(409, 'Rewrite snapshot is missing its source document revision.');
      const [currentRow] = await tx
        .select()
        .from(documents)
        .where(and(eq(documents.documentId, original), eq(documents.userId, parent.userId)))
        .for('update');
      if (!currentRow || currentRow.status !== 'draft')
        throw new ApiError(409, 'The original draft was deleted or is no longer a draft.');
      const current = toAuthoritativeDocumentInfo(currentRow);
      const input = item.inputSnapshot as { editInstruction: string; expectedRevision: number };
      const rewriteInput = { editInstruction: input.editInstruction, expectedRevision: input.expectedRevision } as any;
      saved = applyDocumentDraftRewrite(
        current,
        rewriteInput,
        {
          title: generated.title,
          body: generated.body,
          documentKind: generated.documentKind ?? undefined,
          issuer: generated.issuer ?? undefined,
          viewpoint: generated.viewpoint ?? undefined,
          claimMode: generated.claimMode,
          eventKey: generated.eventKey ?? undefined,
          timelineOrder: generated.timelineOrder ?? undefined,
          inWorldTime: generated.inWorldTime ?? undefined,
          groundingMode: common.groundingMode,
          requestText: common.requestText,
          sourceRefs,
          modelName: parent.model,
          promptVersion: common.promptVersion,
        },
        now,
      );
      const updated = await tx
        .update(documents)
        .set({ data: saved, updatedAt: now })
        .where(
          and(eq(documents.documentId, original), eq(documents.userId, parent.userId), eq(documents.status, 'draft')),
        )
        .returning({ documentId: documents.documentId });
      if (!updated[0]) throw new ApiError(409, 'The original draft changed while the batch result was being applied.');
    }
    await tx
      .update(documentBatchItems)
      .set({ status: 'completed', appliedDocumentId: saved.documentId, updatedAt: now })
      .where(eq(documentBatchItems.itemId, itemId));
  });
};

type DocumentBatchTick = { batchId: string; sequence: number };
const tickJobId = ({ batchId, sequence }: DocumentBatchTick) => `document-batch:${batchId}:${sequence}`;

export interface DocumentBatchWorkerDependencies {
  providerFactory?: (model: AiModelInfo, userId: string) => ReturnType<typeof llmService.createDocumentBatchClient>;
  now?: () => Date;
  withEvidence?: typeof withProviderEvidence;
  recordRequest?: typeof recordProviderRequest;
  recordResponse?: typeof recordProviderResponse;
}

const enqueueNextTick = async (
  batchId: string,
  status: string,
  delayMs = POLL_DELAY_MS,
  now = new Date(),
): Promise<void> => {
  const db = getDatabase();
  const dueAt = new Date(now.getTime() + delayMs).toISOString();
  await db.transaction(async (tx) => {
    const [parent] = await tx
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.batchId, batchId))
      .for('update');
    if (!parent || ['completed', 'partial', 'failed'].includes(parent.status)) return;
    const sequence = parent.workerSequence + 1;
    await tx
      .update(documentBatchJobs)
      .set({ status, workerSequence: sequence, nextPollAt: dueAt, updatedAt: now.toISOString() })
      .where(eq(documentBatchJobs.batchId, batchId));
    await tx
      .insert(backgroundJobs)
      .values({
        jobId: tickJobId({ batchId, sequence }),
        kind: JOB_KIND,
        input: { batchId, sequence },
        status: 'queued',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      })
      .onConflictDoNothing();
  });
};

const failItem = async (
  itemId: string,
  raw: unknown,
  output: string | null,
  reason: string,
  failureKind: string,
): Promise<void> => {
  const now = new Date().toISOString();
  await getDatabase()
    .update(documentBatchItems)
    .set({
      status: 'failed',
      providerResult: raw as any,
      rawOutput: output,
      errorSummary: reason,
      failureKind,
      updatedAt: now,
    })
    .where(eq(documentBatchItems.itemId, itemId));
};

const finishBatch = async (batchId: string): Promise<void> => {
  const db = getDatabase();
  await db.transaction(async (tx) => {
    const items = await tx.select().from(documentBatchItems).where(eq(documentBatchItems.batchId, batchId));
    const successes = items.filter((item) => item.status === 'completed').length;
    const failures = items.filter((item) => item.status === 'failed').length;
    if (successes + failures < items.length) return;
    const status = failures === 0 ? 'completed' : successes > 0 ? 'partial' : 'failed';
    const retryDisposition =
      status === 'failed' && items.every((item) => item.failureKind === 'provider_terminal')
        ? 'provider_terminal'
        : 'none';
    const failureKind =
      failures === 0 ? 'none' : (items.find((item) => item.status === 'failed')?.failureKind ?? 'invalid_output');
    const now = new Date().toISOString();
    await tx
      .update(documentBatchJobs)
      .set({ status, retryDisposition, failureKind, nextPollAt: null, terminalAt: now, updatedAt: now })
      .where(eq(documentBatchJobs.batchId, batchId));
  });
};

const applyTerminalResults = async (
  batchId: string,
  parent: typeof documentBatchJobs.$inferSelect,
  items: (typeof documentBatchItems.$inferSelect)[],
  polled: { status: string; results?: unknown[]; error?: unknown; raw?: unknown },
): Promise<void> => {
  const terminal = terminalStatus(polled.status);
  if (!terminal) return;
  const results = normalizeDocumentBatchResults(parent.provider, polled.results, parent.platform);
  for (const item of items) {
    const result = results.get(item.itemId);
    if (!result || !result.text || result.error) {
      const reason = result?.error
        ? `Provider item failed: ${result.error}`
        : 'Provider result did not include this document item.';
      const failureKind =
        result?.failureKind === 'provider_terminal'
          ? 'provider_terminal'
          : result?.failureKind === 'invalid_output'
            ? 'invalid_output'
            : terminal !== 'completed'
              ? 'provider_terminal'
              : 'missing_result';
      await failItem(item.itemId, result?.raw ?? polled.raw ?? null, result?.text ?? null, reason, failureKind);
      continue;
    }
    try {
      await applyResult(batchId, item.itemId, result.text);
    } catch (error) {
      const failureKind = error instanceof ApiError && error.status === 409 ? 'source_stale' : 'invalid_output';
      await failItem(item.itemId, result.raw, result.text, safeSummary(error), failureKind);
    }
  }
  await finishBatch(batchId);
};

const reconcileSubmission = async (
  batchId: string,
  itemIds: string[],
  createdAt: string,
  provider: Awaited<ReturnType<typeof llmService.createDocumentBatchClient>>,
  deps: Required<Pick<DocumentBatchWorkerDependencies, 'withEvidence' | 'recordRequest' | 'recordResponse' | 'now'>>,
): Promise<{
  outcome: 'matched' | 'pending' | 'unresolved';
  completed?: { status: 'completed'; results?: unknown[]; error?: unknown; raw?: unknown };
}> => {
  if (!provider.reconcile) return { outcome: 'unresolved' };
  const reconciled = await deps.withEvidence(
    { path: evidencePath, runId: batchId, purpose: 'document-generation-batch-reconcile' },
    async () => {
      const evidenceCallId = await deps.recordRequest({
        operation: 'reconcile-submission',
        batchId,
        expectedItemIds: itemIds,
        createdAt,
      });
      try {
        const result = await provider.reconcile!(batchId, itemIds, createdAt);
        await deps.recordResponse(
          {
            operation: 'reconcile-submission',
            outcome: result?.status ?? (result?.externalId ? 'matched' : 'unresolved'),
            rawResponse: result?.raw ?? null,
          },
          evidenceCallId,
        );
        return result;
      } catch (error) {
        await deps.recordResponse(
          {
            operation: 'reconcile-submission',
            rejected: true,
            rawFailure: evidenceFailure(error),
            reconciliationEvidence: evidenceFailure(
              error && typeof error === 'object'
                ? (error as Record<string, unknown>).reconciliationEvidence
                : undefined,
            ),
          },
          evidenceCallId,
        );
        throw error;
      }
    },
  );
  if (!reconciled || !reconciled.externalId || reconciled.status === 'pending' || reconciled.status === 'unresolved')
    return { outcome: reconciled?.status ?? 'unresolved' };
  const now = deps.now().toISOString();
  await getDatabase()
    .update(documentBatchJobs)
    .set({
      externalBatchId: reconciled.externalId,
      status: 'submitted',
      errorSummary: null,
      terminalAt: null,
      nextPollAt: null,
      updatedAt: now,
    })
    .where(eq(documentBatchJobs.batchId, batchId));
  return {
    outcome: 'matched',
    completed: Array.isArray(reconciled.results)
      ? { status: 'completed', results: reconciled.results, raw: reconciled.raw }
      : undefined,
  };
};

export const runDocumentBatchWorkerTick = async (
  { batchId, sequence }: DocumentBatchTick,
  overrides: DocumentBatchWorkerDependencies = {},
): Promise<void> => {
  const deps = {
    providerFactory:
      overrides.providerFactory ??
      ((model: AiModelInfo, userId: string) => llmService.createDocumentBatchClient(model, userId)),
    now: overrides.now ?? (() => new Date()),
    withEvidence: overrides.withEvidence ?? withProviderEvidence,
    recordRequest: overrides.recordRequest ?? recordProviderRequest,
    recordResponse: overrides.recordResponse ?? recordProviderResponse,
  };
  const db = getDatabase();
  const parent = await db.query.documentBatchJobs.findFirst({ where: eq(documentBatchJobs.batchId, batchId) });
  if (!parent || parent.workerSequence !== sequence || ['completed', 'partial', 'failed'].includes(parent.status))
    return;
  const items = await db.select().from(documentBatchItems).where(eq(documentBatchItems.batchId, batchId));
  items.sort((left, right) => left.itemId.localeCompare(right.itemId));
  if (items.length === 0) return;
  const modelInfo = parent.modelSnapshot as AiModelInfo;
  const provider = await deps.providerFactory(modelInfo, parent.userId);
  const requests = items.map(
    (item): DocumentBatchRequest => ({
      itemId: item.itemId,
      messages: item.promptSnapshot as DocumentBatchRequest['messages'],
      schema: item.schemaSnapshot as Record<string, unknown>,
      temperature: Number((item.inputSnapshot as any).temperature ?? modelInfo.temperature ?? 0.85),
      maxTokens: Number(modelInfo.maxTokens ?? 8192),
    }),
  );
  let externalId = parent.externalBatchId ?? undefined;

  if (!externalId && parent.status === 'queued') {
    const now = deps.now().toISOString();
    const claimed = await db
      .update(documentBatchJobs)
      .set({ status: 'submitting', submitIntentAt: now, updatedAt: now })
      .where(
        and(
          eq(documentBatchJobs.batchId, batchId),
          eq(documentBatchJobs.status, 'queued'),
          eq(documentBatchJobs.workerSequence, sequence),
        ),
      )
      .returning({ batchId: documentBatchJobs.batchId });
    if (!claimed.length) return;
    try {
      const submitted = await deps.withEvidence(
        { path: evidencePath, runId: batchId, purpose: 'document-generation-batch-submit' },
        async () => {
          const evidenceCallId = await deps.recordRequest({
            userId: parent.userId,
            provider: parent.provider,
            model: parent.model,
            requests,
          });
          try {
            const result = await provider.submit(batchId, requests);
            await deps.recordResponse(
              {
                userId: parent.userId,
                provider: parent.provider,
                model: parent.model,
                rawResponse: result.raw,
                externalBatchId: result.externalId,
              },
              evidenceCallId,
            );
            return result;
          } catch (error) {
            await deps.recordResponse(
              {
                userId: parent.userId,
                provider: parent.provider,
                model: parent.model,
                rejected: true,
                rawFailure: evidenceFailure(error),
              },
              evidenceCallId,
            );
            throw error;
          }
        },
      );
      externalId = submitted.externalId;
      await db
        .update(documentBatchJobs)
        .set({
          externalBatchId: externalId,
          status: 'submitted',
          retryDisposition: 'none',
          terminalAt: null,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(documentBatchJobs.batchId, batchId));
    } catch (error) {
      const knownReject = error instanceof ProviderHttpError && error.definiteRejection;
      const timestamp = deps.now().toISOString();
      const status = knownReject ? 'failed' : 'submission_unknown';
      await db
        .update(documentBatchJobs)
        .set({
          status,
          retryDisposition: 'none',
          errorSummary: safeSummary(error),
          failureKind: knownReject ? 'provider_rejected' : 'submission_unknown',
          terminalAt: knownReject ? timestamp : null,
          nextPollAt: null,
          updatedAt: timestamp,
        })
        .where(eq(documentBatchJobs.batchId, batchId));
      for (const item of items)
        await db
          .update(documentBatchItems)
          .set({
            status,
            errorSummary: safeSummary(error),
            failureKind: knownReject ? 'provider_rejected' : 'submission_unknown',
            updatedAt: timestamp,
          })
          .where(eq(documentBatchItems.itemId, item.itemId));
      return;
    }
    await enqueueNextTick(batchId, 'submitted', POLL_DELAY_MS, deps.now());
    return;
  }

  if (!externalId && ['submitting', 'submission_unknown'].includes(parent.status)) {
    if (parent.status === 'submitting') {
      const timestamp = deps.now().toISOString();
      await db
        .update(documentBatchJobs)
        .set({
          status: 'submission_unknown',
          failureKind: 'submission_unknown',
          errorSummary: 'Submission result is unknown; automatic resubmission is disabled.',
          updatedAt: timestamp,
        })
        .where(eq(documentBatchJobs.batchId, batchId));
      await db
        .update(documentBatchItems)
        .set({ status: 'submission_unknown', updatedAt: timestamp })
        .where(eq(documentBatchItems.batchId, batchId));
    }
    const reconciliation = await reconcileSubmission(
      batchId,
      items.map((item) => item.itemId),
      parent.submitIntentAt ?? parent.createdAt,
      provider,
      deps,
    ).catch((error) => {
      flowLogger.warn('documentBatchService', 'batch.reconcile.failed', { batchId, error: safeSummary(error) });
      return { outcome: 'unresolved' as const };
    });
    if (reconciliation.outcome === 'matched' && reconciliation.completed) {
      await applyTerminalResults(batchId, parent, items, reconciliation.completed);
    } else if (reconciliation.outcome === 'matched') await enqueueNextTick(batchId, 'submitted', 0, deps.now());
    else if (reconciliation.outcome === 'pending')
      await enqueueNextTick(batchId, 'submission_unknown', POLL_DELAY_MS, deps.now());
    return;
  }

  if (!externalId) return;
  let polled: Awaited<ReturnType<typeof provider.retrieve>>;
  try {
    polled = await deps.withEvidence(
      { path: evidencePath, runId: batchId, purpose: 'document-generation-batch-poll' },
      async () => {
        const evidenceCallId = await deps.recordRequest({
          operation: 'retrieve-batch',
          provider: parent.provider,
          externalBatchId: externalId,
        });
        try {
          const result = await provider.retrieve(externalId!, requests);
          await deps.recordResponse(
            {
              provider: parent.provider,
              model: parent.model,
              rawResponse: result.raw,
              status: result.status,
              results: result.results,
              error: result.error,
            },
            evidenceCallId,
          );
          return result;
        } catch (error) {
          await deps.recordResponse(
            { provider: parent.provider, model: parent.model, rejected: true, rawFailure: evidenceFailure(error) },
            evidenceCallId,
          );
          throw error;
        }
      },
    );
  } catch (error) {
    flowLogger.warn('documentBatchService', 'batch.poll.failed', { batchId, error: safeSummary(error) });
    await enqueueNextTick(batchId, 'processing', POLL_DELAY_MS, deps.now());
    return;
  }
  if (!terminalStatus(polled.status)) {
    await enqueueNextTick(batchId, 'processing', POLL_DELAY_MS, deps.now());
    return;
  }
  await applyTerminalResults(batchId, parent, items, polled);
};

const queue = new DurableBackgroundQueue<DocumentBatchTick, void>(
  JOB_KIND,
  (tick) => runDocumentBatchWorkerTick(tick),
  async (tick, run) => {
    const parent = await getDatabase().query.documentBatchJobs.findFirst({
      where: eq(documentBatchJobs.batchId, tick.batchId),
    });
    if (!parent || parent.workerSequence !== tick.sequence) return;
    if (parent.nextPollAt && Date.parse(parent.nextPollAt) > Date.now()) return;
    await run();
  },
);

registerDurableRecovery(async () => {
  const db = getDatabase();
  // A process can stop after persisting submit intent but before recording the provider
  // response. Mark those jobs explicitly recoverable for review; never enqueue another POST.
  const timestamp = new Date().toISOString();
  const unknown = await db
    .update(documentBatchJobs)
    .set({
      status: 'submission_unknown',
      terminalAt: timestamp,
      errorSummary: 'Provider submission outcome is unknown; automatic resubmission is disabled.',
      updatedAt: timestamp,
    })
    .where(eq(documentBatchJobs.status, 'submitting'))
    .returning({ batchId: documentBatchJobs.batchId });
  for (const row of unknown)
    await db
      .update(documentBatchItems)
      .set({
        status: 'submission_unknown',
        errorSummary: 'Provider submission outcome is unknown; automatic resubmission is disabled.',
        updatedAt: timestamp,
      })
      .where(eq(documentBatchItems.batchId, row.batchId));
  const jobs = await db
    .select({
      batchId: documentBatchJobs.batchId,
      status: documentBatchJobs.status,
      workerSequence: documentBatchJobs.workerSequence,
    })
    .from(documentBatchJobs)
    .where(inArray(documentBatchJobs.status, ['queued', 'submitted', 'processing']));
  for (const job of jobs) {
    const tick: DocumentBatchTick = { batchId: job.batchId, sequence: job.workerSequence };
    const id = tickJobId(tick);
    const existing = await queue.get(id);
    if (existing?.status === 'failed') await queue.retryFailed(id);
    else if (!existing) await queue.enqueue(id, tick);
  }
});

export const documentBatchService = {
  create: async (input: EnqueueDocumentBatchInput): Promise<DocumentBatchStatusInfo> => {
    // Validate key/provider before the durable record is accepted; no synchronous fallback exists.
    // Anthropic exposes authoritative per-model Batch capability metadata. Other
    // model metadata is only an availability check; the provider Batch create
    // endpoint remains the capability authority and definite 4xxs are persisted.
    await llmService.createDocumentBatchClient(input.aiModelInfo, input.userId, true);
    const db = getDatabase();
    const existing = await db.query.documentBatchJobs.findFirst({
      where: and(
        eq(documentBatchJobs.userId, input.userId),
        eq(documentBatchJobs.clientRequestId, input.clientRequestId),
      ),
    });
    const expectedInput = {
      ...input.inputSnapshot,
      characterId: input.session.characterId,
      retrievalEnabled: input.retrievalEnabled,
      temperature: input.aiModelInfo.temperature ?? 0.85,
      sessionUpdatedAt: input.session.updatedAt,
    };
    const expectedSchema = toJsonSchema(generatedDocumentSchema as any) as Record<string, unknown>;
    const assertReplayMatches = (
      parent: typeof documentBatchJobs.$inferSelect,
      item: typeof documentBatchItems.$inferSelect | undefined,
    ) => {
      if (
        !item ||
        parent.sessionId !== input.session.sessionId ||
        parent.operation !== input.operation ||
        canonicalJson(parent.modelSnapshot) !== canonicalJson(input.aiModelInfo) ||
        parent.platform !== input.aiModelInfo.platform ||
        parent.provider !== input.aiModelInfo.provider ||
        parent.model !== input.aiModelInfo.model ||
        canonicalJson(item.inputSnapshot) !== canonicalJson(expectedInput) ||
        canonicalJson(item.promptSnapshot) !== canonicalJson(input.promptMessages) ||
        canonicalJson(item.schemaSnapshot) !== canonicalJson(expectedSchema) ||
        canonicalJson(item.sourceRefsSnapshot) !== canonicalJson(input.sourceRefs) ||
        item.originalDocumentId !== (input.originalDocument?.documentId ?? null) ||
        item.originalRevision !== (input.originalDocument?.revision ?? null)
      )
        throw new ApiError(409, 'The request ID was already used for different document generation input.');
    };
    if (existing) {
      const item = await db.query.documentBatchItems.findFirst({
        where: eq(documentBatchItems.batchId, existing.batchId),
      });
      assertReplayMatches(existing, item);
      if (!item) throw new ApiError(409, 'The request ID was already used for different document generation input.');
      return publicInfo(existing, 1, item.status === 'completed' ? 1 : 0, item.status === 'failed' ? 1 : 0);
    }
    const batchId = randomUUID();
    const itemId = randomUUID();
    const now = new Date().toISOString();
    const modelSnapshot = { ...input.aiModelInfo };
    const schema = toJsonSchema(generatedDocumentSchema as any) as Record<string, unknown>;
    const itemInput = {
      ...input.inputSnapshot,
      characterId: input.session.characterId,
      retrievalEnabled: input.retrievalEnabled,
      temperature: input.aiModelInfo.temperature,
      sessionUpdatedAt: input.session.updatedAt,
    };
    const request: DocumentBatchRequest = {
      itemId,
      messages: input.promptMessages,
      schema,
      temperature: input.aiModelInfo.temperature ?? 0.85,
      maxTokens: input.aiModelInfo.maxTokens ?? 8192,
    };
    const inserted = await db.transaction(async (tx) => {
      const parents = await tx
        .insert(documentBatchJobs)
        .values({
          batchId,
          userId: input.userId,
          sessionId: input.session.sessionId,
          operation: input.operation,
          platform: input.aiModelInfo.platform,
          provider: input.aiModelInfo.provider,
          model: input.aiModelInfo.model,
          status: 'queued',
          clientRequestId: input.clientRequestId,
          modelSnapshot,
          workerSequence: 0,
          nextPollAt: now,
          retryDisposition: 'none',
          failureKind: 'none',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning();
      if (!parents.length) return false;
      await tx.insert(documentBatchItems).values({
        itemId,
        batchId,
        status: 'queued',
        promptSnapshot: input.promptMessages,
        schemaSnapshot: schema,
        inputSnapshot: { ...itemInput, temperature: request.temperature },
        sourceRefsSnapshot: input.sourceRefs,
        originalDocumentId: input.originalDocument?.documentId ?? null,
        originalRevision: input.originalDocument?.revision ?? null,
        createdAt: now,
        updatedAt: now,
      });
      await tx
        .insert(backgroundJobs)
        .values({
          jobId: tickJobId({ batchId, sequence: 0 }),
          kind: JOB_KIND,
          input: { batchId, sequence: 0 },
          status: 'queued',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
      return true;
    });
    if (!inserted) {
      const retry = await db.query.documentBatchJobs.findFirst({
        where: and(
          eq(documentBatchJobs.userId, input.userId),
          eq(documentBatchJobs.clientRequestId, input.clientRequestId),
        ),
      });
      if (!retry) throw new ApiError(409, 'This document generation request has already been accepted.');
      const item = await db.query.documentBatchItems.findFirst({
        where: eq(documentBatchItems.batchId, retry.batchId),
      });
      assertReplayMatches(retry, item);
      return publicInfo(retry, 1, item?.status === 'completed' ? 1 : 0, item?.status === 'failed' ? 1 : 0);
    }
    void queue.drain();
    const parent = (await db.query.documentBatchJobs.findFirst({ where: eq(documentBatchJobs.batchId, batchId) }))!;
    return publicInfo(parent, 1, 0, 0);
  },

  get: async (batchId: string, userId: string): Promise<DocumentBatchStatusInfo> => {
    const parent = await getDatabase().query.documentBatchJobs.findFirst({
      where: and(eq(documentBatchJobs.batchId, batchId), eq(documentBatchJobs.userId, userId)),
    });
    if (!parent) throw new ApiError(404, 'Document batch was not found.');
    const items = await getDatabase().select().from(documentBatchItems).where(eq(documentBatchItems.batchId, batchId));
    return publicInfo(
      parent,
      items.length,
      items.filter((item) => item.status === 'completed').length,
      items.filter((item) => item.status === 'failed').length,
    );
  },

  reconcile: async (batchId: string, userId: string): Promise<DocumentBatchStatusInfo> => {
    const db = getDatabase();
    const parent = await db.query.documentBatchJobs.findFirst({
      where: and(eq(documentBatchJobs.batchId, batchId), eq(documentBatchJobs.userId, userId)),
    });
    if (!parent) throw new ApiError(404, 'Document batch was not found.');
    if (parent.status !== 'submission_unknown' || parent.failureKind !== 'submission_unknown')
      throw new ApiError(409, 'Only an uncertain provider submission can be reconciled.');
    await enqueueNextTick(batchId, 'submission_unknown', 0);
    void queue.drain();
    return documentBatchService.get(batchId, userId);
  },

  list: async (userId: string): Promise<DocumentBatchStatusInfo[]> => {
    const rows = await getDatabase()
      .select()
      .from(documentBatchJobs)
      .where(eq(documentBatchJobs.userId, userId))
      .orderBy(desc(documentBatchJobs.updatedAt))
      .limit(100);
    const result: DocumentBatchStatusInfo[] = [];
    for (const row of rows) {
      const items = await getDatabase()
        .select()
        .from(documentBatchItems)
        .where(eq(documentBatchItems.batchId, row.batchId));
      result.push(
        publicInfo(
          row,
          items.length,
          items.filter((item) => item.status === 'completed').length,
          items.filter((item) => item.status === 'failed').length,
        ),
      );
    }
    return result;
  },

  listFailures: async (
    userId: string,
    sessionId: string,
    cursor?: { createdAt: string; batchId: string },
  ): Promise<{ failures: DocumentBatchFailure[]; nextCursor?: string }> => {
    const db = getDatabase();
    const conditions = [
      eq(documentBatchJobs.userId, userId),
      eq(documentBatchJobs.sessionId, sessionId),
      inArray(documentBatchJobs.status, ['failed', 'partial']),
    ];
    if (cursor) {
      conditions.push(
        or(
          lt(documentBatchJobs.createdAt, cursor.createdAt),
          and(eq(documentBatchJobs.createdAt, cursor.createdAt), lt(documentBatchJobs.batchId, cursor.batchId)),
        )!,
      );
    }
    const parents = await db
      .select()
      .from(documentBatchJobs)
      .where(and(...conditions))
      .orderBy(desc(documentBatchJobs.createdAt), desc(documentBatchJobs.batchId))
      .limit(51);
    const page = parents.slice(0, 50);
    const failures: DocumentBatchFailure[] = [];
    const failedItems = page.length
      ? await db
          .select()
          .from(documentBatchItems)
          .where(
            and(
              inArray(
                documentBatchItems.batchId,
                page.map((parent) => parent.batchId),
              ),
              eq(documentBatchItems.status, 'failed'),
            ),
          )
      : [];
    const itemsByBatch = new Map<string, (typeof failedItems)[number][]>();
    for (const item of failedItems) itemsByBatch.set(item.batchId, [...(itemsByBatch.get(item.batchId) ?? []), item]);
    for (const parent of page) {
      failures.push(...toDocumentBatchFailures(parent, itemsByBatch.get(parent.batchId) ?? []));
    }
    const hasMore = parents.length > 50;
    const last = page.at(-1);
    return {
      failures,
      ...(hasMore && last ? { nextCursor: `${last.createdAt}~${last.batchId}` } : {}),
    };
  },

  acknowledgeFailures: async (batchIds: string[], userId: string, sessionId: string): Promise<void> => {
    if (!batchIds.length) return;
    const db = getDatabase();
    const eligible = await db
      .select({ batchId: documentBatchJobs.batchId })
      .from(documentBatchJobs)
      .innerJoin(documentBatchItems, eq(documentBatchItems.batchId, documentBatchJobs.batchId))
      .where(
        and(
          eq(documentBatchJobs.userId, userId),
          eq(documentBatchJobs.sessionId, sessionId),
          inArray(documentBatchJobs.batchId, batchIds),
          inArray(documentBatchJobs.status, ['failed', 'partial']),
          eq(documentBatchItems.status, 'failed'),
        ),
      )
      .groupBy(documentBatchJobs.batchId);
    const eligibleIds = eligible.map(({ batchId }) => batchId);
    if (!eligibleIds.length) return;
    await db
      .update(documentBatchJobs)
      .set({ notificationAcknowledgedAt: new Date().toISOString() })
      .where(
        and(
          eq(documentBatchJobs.userId, userId),
          eq(documentBatchJobs.sessionId, sessionId),
          inArray(documentBatchJobs.batchId, eligibleIds),
          inArray(documentBatchJobs.status, ['failed', 'partial']),
          isNull(documentBatchJobs.notificationAcknowledgedAt),
        ),
      );
  },

  retry: async (batchId: string, userId: string): Promise<DocumentBatchStatusInfo> => {
    const previous = await getDatabase().query.documentBatchJobs.findFirst({
      where: and(eq(documentBatchJobs.batchId, batchId), eq(documentBatchJobs.userId, userId)),
    });
    if (!previous) throw new ApiError(404, 'Document batch was not found.');
    const item = await getDatabase().query.documentBatchItems.findFirst({
      where: eq(documentBatchItems.batchId, batchId),
    });
    const current = publicInfo(previous, 1, item?.status === 'completed' ? 1 : 0, item?.status === 'failed' ? 1 : 0);
    if (!current.retryEligible || !item) throw new ApiError(409, 'This document batch cannot be retried safely.');
    if (previous.operation === 'rewrite') {
      if (!item.originalDocumentId || item.originalRevision === null)
        throw new ApiError(409, 'The original draft is no longer available for retry.');
      const source = await getDatabase().query.documents.findFirst({
        where: and(eq(documents.documentId, item.originalDocumentId), eq(documents.userId, userId)),
      });
      if (!source || source.status !== 'draft')
        throw new ApiError(409, 'The original draft is no longer available for retry.');
      const authoritative = toAuthoritativeDocumentInfo(source);
      if (authoritative.revision !== item.originalRevision || authoritative.sessionId !== previous.sessionId)
        throw new ApiError(409, 'The original draft changed after the failed batch; reload it before retrying.');
    }
    const inputSnapshot = { ...(item.inputSnapshot as Record<string, unknown>) };
    const sourceSession = await getDatabase().query.sessions.findFirst({
      where: and(eq(sessions.sessionId, previous.sessionId), eq(sessions.userId, userId)),
    });
    if (
      !sourceSession ||
      sourceSession.status !== 'active' ||
      (sourceSession.data as SessionInfo).updatedAt !== inputSnapshot.sessionUpdatedAt
    )
      throw new ApiError(409, 'The source session changed after this document generation request.');
    const characterId = inputSnapshot.characterId;
    const retrievalEnabled = inputSnapshot.retrievalEnabled;
    delete inputSnapshot.characterId;
    delete inputSnapshot.retrievalEnabled;
    delete inputSnapshot.temperature;
    return documentBatchService.create({
      operation: previous.operation as 'generate' | 'rewrite',
      userId,
      session: sourceSession.data as SessionInfo,
      clientRequestId: randomUUID(),
      aiModelInfo: previous.modelSnapshot as AiModelInfo,
      promptMessages: item.promptSnapshot as EnqueueDocumentBatchInput['promptMessages'],
      inputSnapshot,
      sourceRefs: item.sourceRefsSnapshot as DocumentSourceRefs,
      retrievalEnabled: Boolean(retrievalEnabled),
      originalDocument: item.originalDocumentId
        ? ({ documentId: item.originalDocumentId, revision: item.originalRevision } as DocumentInfo)
        : undefined,
    });
  },
};
