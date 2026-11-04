import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { METADATA_TYPES } from '@rita-berenice/shared/config';
import type { TermChangePreview, TermChangeRequest, TermIndexRebuildJob } from '@rita-berenice/shared/domain';

import { planTermChange, type TermChangeSnapshot } from './termChangePlan.js';
import { recoverTermChangeRun, storedIndexRebuildJobs, type TermChangeRecoveryDeps } from './termChangeService.js';
import type { TermChangeMutation } from './termChangePlan.js';

/**
 * Crash recovery for a canonical delete's rebuild.
 *
 * The failure this exists for is a process that dies in the window between the delete's transaction
 * committing and its rebuild being enqueued. The rows are already inactive at that point — that ordering is
 * the safety property — and nothing is queued to replace them.
 *
 * Re-planning cannot close that window, and these tests prove why rather than asserting it: the snapshot a
 * recovery run would read after the delete has committed has no term row and no active index row, so the plan
 * it recomputes contains no rebuild work at all. The decision therefore has to be persisted with the run, and
 * recovery replays it. Everything below is deterministic and offline: no database, no provider, no clock.
 */

const CHARACTER = 'sample_character_abc';
const SESSION = 'sample_character_abc_0_11111111';
const KOREAN_TERM = '샘플단어';
const TURN_ID = 'turn-1';

const deleteRequest: TermChangeRequest = {
  operation: 'delete',
  characterId: CHARACTER,
  koreanTerm: KOREAN_TERM,
  includeSessionScopes: true,
  includeLore: false,
  includeAuthoritativeSourceText: false,
  allowPaidReembed: false,
  maxPaidEmbeddingCalls: 0,
  maxFieldUpdates: 500,
  confirmNotAProperNoun: true,
};

const termRow = (termId: string, termType: string, scopeId: string) => ({
  termId,
  termType,
  scopeId,
  characterId: CHARACTER,
  sessionId: termType === METADATA_TYPES.SESSION ? scopeId : null,
  koreanTerm: KOREAN_TERM,
  englishTerm: 'Sample Word',
  data: {},
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const chatTurn = {
  chatTurnId: TURN_ID,
  sessionId: SESSION,
  characterId: CHARACTER,
  sequence: 1,
  data: { chatTurnId: TURN_ID, keywordList: ['sample_character', 'sample_word'] },
  updatedAt: '2026-01-02T00:00:00.000Z',
};

const indexRecord = {
  embeddingId: 'idx-1',
  contentType: 'KEYWORD',
  sourceType: 'chat',
  sourceId: TURN_ID,
  content: 'sample_word',
  contentHash: 'h-idx',
  // No recorded lineage at all. This is the production shape, and the reason the rebuild exists at all.
  metadata: {},
  active: true,
  sessionId: SESSION,
  characterId: CHARACTER,
  userId: 'user-1',
  updatedAt: '2026-01-03T00:00:00.000Z',
};

const snapshot = (overrides: Partial<TermChangeSnapshot> = {}): TermChangeSnapshot => ({
  characterId: CHARACTER,
  termRows: [
    termRow('term-character', METADATA_TYPES.CHARACTER, CHARACTER),
    termRow('term-session', METADATA_TYPES.SESSION, SESSION),
  ],
  chatTurns: [chatTurn],
  recaps: [],
  embeddings: [],
  lores: [],
  histories: [],
  pendingJobs: [],
  indexRecords: [indexRecord],
  ...overrides,
});

/** The snapshot a recovery run reads *after* the delete committed: no term row, no active index row. */
const snapshotAfterCommit = (): TermChangeSnapshot => ({
  ...snapshot(),
  termRows: [],
  // The loader only ever reads active index rows, and the delete's transaction made these inactive.
  indexRecords: [],
});

const regenerateMutations = (mutations: readonly TermChangeMutation[]) =>
  mutations.filter(
    (mutation): mutation is Extract<TermChangeMutation, { kind: 'embedding_index_regenerate' }> =>
      mutation.kind === 'embedding_index_regenerate',
  );

/** The durable payload exactly as the delete's transaction writes it, round-tripped through `jsonb`. */
const durableRunInput = (): {
  planId: string;
  requestedBy: string;
  request: TermChangeRequest;
  indexRebuilds: unknown;
} => {
  const { mutations } = planTermChange(snapshot(), deleteRequest);
  const indexRebuilds = regenerateMutations(mutations).map(({ kind: _kind, group: _group, ...job }) => job);
  return JSON.parse(
    JSON.stringify({
      planId: 'a'.repeat(64),
      requestedBy: 'operator',
      request: deleteRequest,
      indexRebuilds,
    }),
  );
};

const PREVIEW = { planId: 'a'.repeat(64) } as unknown as TermChangePreview;

interface Recorder {
  enqueued: TermIndexRebuildJob[][];
  completed: { jobId: string; result: Record<string, unknown> }[];
  errors: { jobId: string; error: string }[];
  applied: number;
  appliedRecordIds: string[];
  planCalls: number;
}

const depsFor = (
  overrides: {
    plan?: TermChangeRecoveryDeps['plan'];
    enqueue?: TermChangeRecoveryDeps['enqueueIndexRebuilds'];
    applyPlan?: TermChangeRecoveryDeps['applyPlan'];
  } = {},
): { deps: TermChangeRecoveryDeps; log: Recorder } => {
  const log: Recorder = { enqueued: [], completed: [], errors: [], applied: 0, appliedRecordIds: [], planCalls: 0 };
  const deps: TermChangeRecoveryDeps = {
    listOpenRuns: async () => [],
    plan: async (request) => {
      log.planCalls += 1;
      return overrides.plan ? overrides.plan(request) : { preview: PREVIEW, mutations: [] };
    },
    applyPlan: async (_request, mutations, _preview, _appliedBy, planId) => {
      log.applied += mutations.length;
      log.appliedRecordIds.push(planId);
      return overrides.applyPlan
        ? overrides.applyPlan(_request, mutations, PREVIEW, 'recovery', 'a'.repeat(64))
        : { reembedQueued: [], indexRebuildQueued: { queued: [], alreadyCompleted: [], skipped: [] } };
    },
    enqueueIndexRebuilds: async (jobs) => {
      log.enqueued.push([...jobs]);
      return overrides.enqueue
        ? overrides.enqueue(jobs)
        : { queued: jobs.map(() => 'job-1'), alreadyCompleted: [], skipped: [] };
    },
    complete: async (jobId, result) => {
      log.completed.push({ jobId, result });
    },
    recordError: async (jobId, error) => {
      log.errors.push({ jobId, error });
    },
  };
  return { deps, log };
};

describe('the crash window: a committed delete leaves no re-plannable work', () => {
  it('re-planning after the commit finds no rebuild, which is why the payload has to be durable', () => {
    const before = planTermChange(snapshot(), deleteRequest);
    assert.equal(
      regenerateMutations(before.mutations).length,
      1,
      'before the delete commits, the plan does name the rebuild',
    );

    // The exact state a recovery run would read. Nothing about it names the work: the term row is gone, so
    // the delete's scopes are empty, and the deactivated index row is not even loaded.
    const after = planTermChange(snapshotAfterCommit(), deleteRequest);
    assert.deepEqual(after.mutations, [], 'there is nothing left for a re-plan to find');
    assert.ok(
      after.preview.blocked.some((problem) => /No term row exists/.test(problem)),
      'and it is blocked, so recovery would have reported "nothing to do"',
    );
  });

  it('replays the stored payload instead, and it survives a jsonb round trip', () => {
    const stored = durableRunInput();
    // The column is `jsonb`, so the payload is read back as plain JSON. Anything that does not survive this
    // round trip cannot be what recovery replays.
    const { jobs, problems } = storedIndexRebuildJobs(stored);
    assert.deepEqual(problems, []);
    assert.equal(jobs.length, 1);
    assert.deepEqual(jobs[0], {
      sourceType: 'chat',
      sourceId: TURN_ID,
      sessionId: SESSION,
      characterId: CHARACTER,
      userId: 'user-1',
      expectedSourceUpdatedAt: chatTurn.updatedAt,
      contentTypes: ['KEYWORD'],
      staleEmbeddingIds: ['idx-1'],
    });
  });

  it('reports a payload it cannot reproduce rather than dropping it quietly', () => {
    const { jobs, problems } = storedIndexRebuildJobs({
      indexRebuilds: [{ sourceType: 'lore', sourceId: 'lore-1' }, { contentTypes: ['KEYWORD'] }],
    });
    assert.deepEqual(jobs, [], 'a payload with no parent fence and no row targets is never run');
    assert.equal(problems.length, 2, 'but the operator is told which records could not be reproduced');
  });

  it('treats a record written before this payload existed as having no work to replay', () => {
    assert.deepEqual(storedIndexRebuildJobs({ planId: 'x', request: deleteRequest }), {
      jobs: [],
      problems: [],
    });
  });
});

describe('recoverTermChangeRun: the committed delete whose enqueue never happened', () => {
  it('enqueues the stored rebuild and reports the run completed', async () => {
    const stored = durableRunInput();
    const { deps, log } = depsFor();
    const report = await recoverTermChangeRun(
      {
        jobId: 'term-change:abc',
        input: { planId: stored.planId, request: stored.request, indexRebuilds: stored.indexRebuilds },
      },
      deps,
    );

    assert.equal(log.enqueued.length, 1, 'the rebuild is enqueued even though the plan found nothing');
    assert.equal(log.enqueued[0]![0]!.sourceId, TURN_ID);
    assert.deepEqual(log.enqueued[0]![0]!.staleEmbeddingIds, ['idx-1']);
    assert.equal(report.status, 'completed', 'the run is not closed while its rebuild is still outstanding');
    assert.equal(report.indexRebuildQueued, 1);
    assert.equal(log.applied, 0, 'the delete itself was already applied by the crashed process');
    assert.equal(log.completed.length, 1);
    assert.equal(log.completed[0]!.result.indexRebuildQueued, 1, 'the durable record says what is outstanding');
  });

  it('enqueues before it re-plans, so a re-plan failure cannot cost the rebuild', async () => {
    const stored = durableRunInput();
    const { deps, log } = depsFor({
      plan: async () => {
        throw new Error('snapshot is unavailable');
      },
    });
    const report = await recoverTermChangeRun(
      { jobId: 'term-change:abc', input: { request: stored.request, indexRebuilds: stored.indexRebuilds } },
      deps,
    );

    assert.equal(log.enqueued.length, 1, 'the payload was replayed before the plan was attempted');
    assert.equal(log.planCalls, 1);
    assert.equal(report.status, 'failed', 'the run is left open, because its plan was never finished');
    assert.match(report.error!, /snapshot is unavailable/);
    assert.equal(log.errors.length, 1, 'and the durable record carries the reason');
  });

  it('reports nothing to do when the stored rebuilds had already completed', async () => {
    // The honest inverse of the false "queued" report: the work is finished, so the run is not outstanding
    // and must not be described as though something is still going to run.
    const stored = durableRunInput();
    const { deps } = depsFor({
      enqueue: async (jobs) => ({
        queued: [],
        alreadyCompleted: jobs.map(() => 'job-done'),
        skipped: [],
      }),
    });
    const report = await recoverTermChangeRun(
      { jobId: 'term-change:abc', input: { request: stored.request, indexRebuilds: stored.indexRebuilds } },
      deps,
    );
    assert.equal(report.status, 'nothing_to_do');
    assert.equal(report.indexRebuildQueued, 0);
    assert.equal(report.indexRebuildAlreadyCompleted, 1);
  });

  it('still applies the outstanding mutations, and does not double count a replayed job', async () => {
    const stored = durableRunInput();
    const jobId = 'job-1';
    const { deps, log } = depsFor({
      plan: async () => {
        // A crash before the commit: the term row is still there, so the plan still has the delete in it.
        const { preview, mutations } = planTermChange(snapshot(), deleteRequest);
        return { preview, mutations };
      },
      enqueue: async () => ({ queued: [jobId], alreadyCompleted: [], skipped: [] }),
    });
    const report = await recoverTermChangeRun(
      {
        jobId: 'term-change:abc',
        input: { planId: stored.planId, request: stored.request, indexRebuilds: stored.indexRebuilds },
      },
      deps,
    );

    assert.equal(log.applied, planTermChange(snapshot(), deleteRequest).mutations.length);
    assert.equal(report.status, 'completed');
    // The replayed payload and the re-planned one are the same job, and the report counts it once.
    assert.equal(report.indexRebuildQueued, 1, 'the same job id is not counted twice');
    // The re-applied work is recorded under the **original** run's plan id. Recovery is re-running a run
    // that already has a record; writing it under the freshly recomputed digest would leave the original
    // `running` row open forever, to be reprocessed on every later restart.
    assert.deepEqual(log.appliedRecordIds, [stored.planId]);
  });

  it("falls back to the run's own record id when no plan id was stored", async () => {
    const { deps, log } = depsFor({ plan: async () => ({ preview: PREVIEW, mutations: [{ kind: 'noop' } as never] }) });
    await recoverTermChangeRun({ jobId: 'term-change:abc', input: { request: deleteRequest } }, deps);
    assert.deepEqual(log.appliedRecordIds, ['term-change:abc']);
  });

  it('fails a record with no stored request, and never claims a rebuild it cannot describe', async () => {
    const { deps, log } = depsFor();
    const report = await recoverTermChangeRun({ jobId: 'term-change:abc', input: { planId: 'x' } }, deps);
    assert.equal(report.status, 'failed');
    assert.match(report.error!, /missing stored request/);
    assert.deepEqual(log.enqueued, []);
    assert.equal(log.completed.length, 0, 'a run with nothing to act on is not closed as finished');
  });
});
