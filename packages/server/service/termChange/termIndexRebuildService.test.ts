import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { METADATA_TYPES } from '@rita-berenice/shared/config';
import type { ChatTurn, RecapInfo } from '@rita-berenice/shared/domain';

import {
  indexRebuildDeactivationTarget,
  legacyIndexRebuildJobId,
  type LegacyIndexRebuildJob,
} from './termDeletionPropagation.js';
import {
  __testing,
  enqueueLegacyIndexRebuild,
  legacyIndexRebuildStoredVectors,
  runLegacyIndexRebuild,
  type LegacyIndexRebuildQueue,
} from './termIndexRebuildService.js';
import { LEGACY_EMBEDDING_DIMENSIONS, NATIVE_EMBEDDING_DIMENSIONS } from '../embeddingService.js';

/**
 * Phase 6 executor: the failure and recovery behaviour.
 *
 * The provider is mocked and the database is injected, so every case here is deterministic and nothing spends
 * money. What these tests pin is the ordering property and the write's target, because together they are the
 * whole safety argument:
 *
 * **The parent fence is read before anything is deactivated, and only this job's own rows are ever
 * disabled.** The plan-named rows were already deactivated by the delete's transaction, before this job
 * existed, so the rows still at risk here are a concurrent writer's fresh projection of the same field and
 * this job's own earlier output. A rebuild whose parent moved must touch neither, and a rebuild that runs
 * with the fence intact must not be able to reach a row the plan never named.
 */

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(join(here, rel), 'utf8');

const JOB: LegacyIndexRebuildJob = {
  sourceType: 'chat',
  sourceId: 'turn-1',
  sessionId: 'sample_character_spinoff_11111111',
  characterId: 'sample_character_spinoff',
  userId: 'owner-1',
  expectedSourceUpdatedAt: '2026-01-01T00:00:00.000Z',
  contentTypes: ['KEYWORD'],
  staleEmbeddingIds: ['idx-1', 'idx-2'],
};

const TURN = {
  chatTurnId: 'turn-1',
  // Ordinary prose that happens to contain the deleted ordinary noun's spelling, plus a genuine keyword.
  keywordList: ['sample_character', 'sample_word'],
  request: { entries: [{ prompt: 'It was common_word in the city.' }] },
} as unknown as ChatTurn;

interface Recorder {
  /** The deactivation targets, in call order, as the executor asked for them. */
  deactivated: string[][];
  /** Rows handed to the writer, in call order. */
  written: Array<Array<{ contentType: string; content: string; contentHash: string; embedding: number[] }>>;
  /** Whether the provider was called, and with what. */
  embedded: string[][];
  /** The interleaving of fence, deactivate and write, which is the property under test. */
  order: string[];
}

const recorder = (): Recorder => ({ deactivated: [], written: [], embedded: [], order: [] });

const depsFor = (
  log: Recorder,
  overrides: {
    parent?:
      | { kind: 'chat'; document: ChatTurn; version: string }
      | { kind: 'recap'; document: RecapInfo; version: string }
      | undefined;
    embedFails?: boolean;
    ownedRowCount?: number;
  } = {},
) => ({
  loadParent: async () => {
    log.order.push('fence');
    return overrides.parent === undefined && 'parent' in overrides
      ? undefined
      : (overrides.parent ?? { kind: 'chat' as const, document: TURN, version: JOB.expectedSourceUpdatedAt });
  },
  embed: async (contents: string[]) => {
    log.embedded.push(contents);
    log.order.push('embed');
    if (overrides.embedFails) throw new Error('embedding provider unavailable');
    return contents.map(() => new Array(NATIVE_EMBEDDING_DIMENSIONS).fill(0.5));
  },
  persist: async (
    _job: LegacyIndexRebuildJob,
    rows: Array<{ contentType: string; content: string; contentHash: string; embedding: number[] }>,
  ) => {
    log.written.push(rows);
    log.order.push('write');
  },
  deactivateOwned: async (job: LegacyIndexRebuildJob) => {
    // The target is exactly the plan-named rows; the executor cannot widen it.
    log.deactivated.push(indexRebuildDeactivationTarget(job).embeddingIds);
    log.order.push('deactivate');
    return overrides.ownedRowCount ?? 1;
  },
});

describe('runLegacyIndexRebuild: the successful replacement', () => {
  it('derives the replacement from the parent and re-embeds it through the provider abstraction', async () => {
    const log = recorder();
    const result = await runLegacyIndexRebuild(JOB, depsFor(log));

    assert.equal(result.written, 2);
    // The rebuilt rows come from the parent's own field. Note that `sample_word` is present in the rebuilt
    // projection: the parent still says it, and the rebuild's contract is to be faithful to the parent, not
    // to strip a word the delete never rewrote.
    assert.deepEqual(
      log.written[0]!.map((row) => ({ contentType: row.contentType, content: row.content })),
      [
        { contentType: 'KEYWORD', content: 'sample_character' },
        { contentType: 'KEYWORD', content: 'sample_word' },
      ],
    );
    // Each row carries the hash of its own content and the vector the single provider call returned, so a
    // replay can recognise identical work instead of paying for it twice.
    for (const row of log.written[0]!) {
      assert.equal(row.contentHash, createHash('sha256').update(row.content).digest('hex'));
      assert.equal(row.embedding.length, NATIVE_EMBEDDING_DIMENSIONS);
    }
    assert.deepEqual(log.embedded[0], ['sample_character', 'sample_word'], 'one provider call for the whole batch');
  });

  it('reads the parent fence first, then deactivates, then writes', async () => {
    const log = recorder();
    await runLegacyIndexRebuild(JOB, depsFor(log));
    assert.deepEqual(
      log.order,
      ['fence', 'deactivate', 'embed', 'write'],
      'nothing may be disabled before the fence that entitles this job to touch the parent at all',
    );
  });

  it('reports how many of its own rows it superseded so an operator can see the scope', async () => {
    const log = recorder();
    const result = await runLegacyIndexRebuild(JOB, depsFor(log, { ownedRowCount: 3 }));
    assert.equal(result.leftInactive, 3);
  });

  it('never rewrites the parent, so raw conversation is untouched', async () => {
    const log = recorder();
    const before = JSON.stringify(TURN.request);
    await runLegacyIndexRebuild(JOB, depsFor(log));
    assert.equal(JSON.stringify(TURN.request), before);
    // And the token the rebuild dropped, if any, came from the parent's field rather than from the stale row:
    // the only text the rebuild consumed is `keywordList`.
    assert.deepEqual(TURN.keywordList, ['sample_character', 'sample_word']);
  });
});

describe('runLegacyIndexRebuild: a void fence disables nothing', () => {
  it('touches no row when the parent moved since the plan', async () => {
    const log = recorder();
    const result = await runLegacyIndexRebuild(JOB, depsFor(log, { parent: undefined }));
    assert.equal(result.skipped, 'parent_changed');
    assert.equal(result.written, 0);
    assert.equal(result.leftInactive, 0);
    // The load-bearing assertion. The rows the plan named are already inactive — the delete's transaction did
    // that before this job existed — so the only rows a void-expectation job could still disable are a
    // concurrent writer's fresh projection of the same field, and this job is not entitled to say anything
    // about the parent any more.
    assert.deepEqual(log.deactivated, [], 'a job whose fence failed must disable nothing');
    assert.deepEqual(log.embedded, [], 'no provider call is spent on a void expectation');
    assert.deepEqual(log.written, []);
  });

  it("leaves an imported Rofan summary's rows alone rather than rebuilding or disabling them", async () => {
    const log = recorder();
    const result = await runLegacyIndexRebuild(
      { ...JOB, sourceType: 'recap', sourceId: 'rofan-1' },
      depsFor(log, {
        parent: {
          kind: 'recap',
          document: {
            type: METADATA_TYPES.SUMMARY,
            recapId: 'rofan-1',
            flagList: ['rofan_episode'],
            content: 'The episode as imported.',
          } as unknown as RecapInfo,
          version: JOB.expectedSourceUpdatedAt,
        },
      }),
    );
    assert.equal(result.skipped, 'authoritative_recap');
    assert.deepEqual(log.embedded, [], 'the single source of truth for episode text is never re-projected');
    assert.deepEqual(log.deactivated, [], 'and its rows are left exactly as the delete left them');
  });

  it('still supersedes its own earlier output when the parent no longer projects the field', async () => {
    const log = recorder();
    const result = await runLegacyIndexRebuild(
      JOB,
      depsFor(log, {
        parent: {
          kind: 'chat',
          document: { chatTurnId: 'turn-1', keywordList: [] } as unknown as ChatTurn,
          version: JOB.expectedSourceUpdatedAt,
        },
      }),
    );
    assert.equal(result.written, 0);
    assert.deepEqual(log.embedded, [], 'an empty projection costs no provider call');
    // With the fence intact, a job that wrote a generation in an earlier attempt still takes that generation
    // out of retrieval: it is this job's own row, and leaving a superseded projection live is the failure the
    // deactivate-before-write ordering exists to prevent.
    assert.deepEqual(log.deactivated, [['idx-1', 'idx-2']]);
  });

  it('leaves a provider failure with the rows it owns inactive and nothing written', async () => {
    const log = recorder();
    await assert.rejects(
      () => runLegacyIndexRebuild(JOB, depsFor(log, { embedFails: true })),
      /embedding provider unavailable/,
    );
    // The deactivation already happened and nothing undoes it, so a row this job owns is inactive. The rows
    // the plan named were made inactive by the delete's transaction, and this job never reactivates anything.
    assert.deepEqual(log.deactivated, [['idx-1', 'idx-2']]);
    assert.deepEqual(log.written, [], 'nothing was written after the failure');
  });

  it('is idempotent: a replay produces the same rows rather than accumulating work', async () => {
    const first = recorder();
    const second = recorder();
    const a = await runLegacyIndexRebuild(JOB, depsFor(first));
    const b = await runLegacyIndexRebuild(JOB, depsFor(second));
    // The durable job id is stable, so a retry enqueues rather than duplicates. Even if a lease expiry causes
    // the worker to run twice, the projection is a pure function of the parent, so both runs write the same
    // content, and the second supersedes the first by row marker rather than accumulating a second generation.
    assert.deepEqual(a, b);
    assert.deepEqual(first.written, second.written);
  });
});

describe('runLegacyIndexRebuild: only the deactivated content types are touched', () => {
  it('does not rebuild a field the delete never removed', async () => {
    const log = recorder();
    await runLegacyIndexRebuild(
      { ...JOB, contentTypes: ['TOPIC'] },
      depsFor(log, {
        parent: {
          kind: 'chat',
          // The parent has keywords *and* topics. The job asked only for topics, so only topics are written:
          // a delete must not re-embed a field it did not take out of retrieval.
          document: {
            chatTurnId: 'turn-1',
            keywordList: ['sample_character'],
            topicList: ['politics'],
          } as unknown as ChatTurn,
          version: JOB.expectedSourceUpdatedAt,
        },
      }),
    );
    assert.deepEqual(log.embedded, [['politics']]);
    assert.deepEqual(log.deactivated, [['idx-1', 'idx-2']]);
  });
});

describe('the deactivation target can only ever be row identities', () => {
  it('builds both deactivation predicates from the same target, and from nothing else', () => {
    // A source-level assertion, in the same spirit as `embeddingPhaseCompatibility.test.ts`: the SQL is only
    // reachable with a database, and the property that matters is which clauses the predicate can contain. If
    // anyone re-adds a `(sourceType, sourceId, contentType)` sweep — which is what a superseded-row set is
    // replacing — these two fail before a reviewer can apply a delete that disables a row nobody planned for.
    const service = read('termIndexRebuildService.ts');
    const updateSites = [...service.matchAll(/update\(memoryEmbeddings\)/g)];
    assert.equal(
      updateSites.length,
      2,
      'the transaction supersede and the standalone deactivation are the only writes',
    );
    for (const site of updateSites) {
      assert.match(
        service.slice(site.index, site.index + 260),
        /where\(ownedRowPredicate\(job\)\)/,
        'every deactivation filters through the one row-identity predicate',
      );
    }
    assert.doesNotMatch(
      service,
      /eq\(memoryEmbeddings\.(sourceType|sourceId|contentType)\)/,
      'no deactivation may be targeted by parent or content type',
    );
  });

  it('re-asserts the parent fence inside the write transaction, before it disables anything', () => {
    // The parent is read, and the vectors paid for, before the write transaction opens, so the fence has to
    // be checked again inside it. This transaction is the one that disables rows, which makes it the last
    // point at which a void expectation can still be refused.
    const service = read('termIndexRebuildService.ts');
    const persist = service.slice(service.indexOf('  persist: async'), service.indexOf('  deactivateOwned: async'));
    const fence = persist.indexOf('parentFenceHolds(tx, job)');
    const deactivation = persist.indexOf('ownedRowPredicate(job)');
    assert.ok(fence > 0, 'the write transaction re-checks the fence');
    assert.ok(deactivation > fence, 'and it does so before it disables a single row');
    // The fence is the version comparison, not a bare existence check: a parent that moved is not the parent
    // this job was planned against.
    assert.match(service, /updatedAt} = \$\{job\.expectedSourceUpdatedAt\}::timestamptz`/);
  });

  it("derives the predicate from the plan-named ids and this job's own marker", () => {
    const predicate = __testing.ownedRowPredicate(JOB) as unknown as { queryChunks: unknown[] };
    assert.ok(predicate, 'the predicate is always defined: a rebuild always owns at least one row identity');
    // The one literal value the predicate can compare against beyond the row ids is this job's own id, which
    // is how a retry finds the rows a previous attempt of *this* job wrote.
    const target = indexRebuildDeactivationTarget(JOB);
    assert.deepEqual(target.embeddingIds, ['idx-1', 'idx-2']);
    assert.equal(target.marker, legacyIndexRebuildJobId(JOB));
  });
});

describe('legacyIndexRebuildStoredVectors: one paid call, the width the column actually has', () => {
  const vectors = [new Array(NATIVE_EMBEDDING_DIMENSIONS).fill(0.25)];

  it('truncates to the legacy width when the column is still 1536', () => {
    for (const phase of ['legacy', 'dual'] as const) {
      const stored = legacyIndexRebuildStoredVectors(phase, vectors);
      // `text-embedding-3-*` is Matryoshka, so the 1536 vector is the leading 1536 values of the same
      // response. Writing the full 3072 into a `vector(1536)` column is a hard PostgreSQL error, and the
      // rebuild is the one path that would have hit it on every legacy or dual database.
      assert.equal(stored.stored[0]!.length, LEGACY_EMBEDDING_DIMENSIONS, `${phase} must store 1536 values`);
      assert.deepEqual(stored.stored[0], vectors[0]!.slice(0, LEGACY_EMBEDDING_DIMENSIONS));
    }
  });

  it('fills the native column alongside the legacy one only in the dual phase', () => {
    assert.equal(legacyIndexRebuildStoredVectors('dual', vectors).native![0]!.length, NATIVE_EMBEDDING_DIMENSIONS);
    // `legacy` has no native column to write, and `native` has no legacy column: writing either would be an
    // error, so neither phase produces one.
    assert.equal(legacyIndexRebuildStoredVectors('legacy', vectors).native, undefined);
    assert.equal(legacyIndexRebuildStoredVectors('native', vectors).native, undefined);
  });

  it('stores the full width once the column itself is native', () => {
    const stored = legacyIndexRebuildStoredVectors('native', vectors);
    assert.equal(stored.stored[0]!.length, NATIVE_EMBEDDING_DIMENSIONS);
    assert.deepEqual(stored.stored[0], vectors[0]);
  });
});

const snapshotOf = (jobId: string, status: string) => ({
  jobId,
  status,
  attempts: status === 'completed' ? 1 : 0,
  maxAttempts: 3,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const fakeQueue = (existing: Record<string, string> = {}) => {
  const enqueued: string[] = [];
  const retried: string[] = [];
  const queue: LegacyIndexRebuildQueue = {
    enqueue: async (jobId) => {
      enqueued.push(jobId);
      return snapshotOf(jobId, existing[jobId] ?? 'queued') as never;
    },
    retryFailed: async (jobId) => {
      retried.push(jobId);
      return snapshotOf(jobId, 'queued') as never;
    },
  };
  return { queue, enqueued, retried };
};

describe('enqueueLegacyIndexRebuild: the report is what actually happened', () => {
  it('reports a new job as queued', async () => {
    const { queue, enqueued } = fakeQueue();
    const report = await enqueueLegacyIndexRebuild([JOB], queue);
    assert.deepEqual(report.queued, [legacyIndexRebuildJobId(JOB)]);
    assert.deepEqual(report.alreadyCompleted, []);
    assert.deepEqual(enqueued, [legacyIndexRebuildJobId(JOB)]);
  });

  it('gives two deletes over one parent two distinct jobs, rather than one that never runs', async () => {
    const { queue, enqueued } = fakeQueue();
    const report = await enqueueLegacyIndexRebuild([JOB, { ...JOB, staleEmbeddingIds: ['idx-9'] }], queue);
    assert.equal(report.queued.length, 2, 'both deletes queue their own rebuild');
    assert.equal(new Set(enqueued).size, 2, 'and they are two rows, not one conflicting insert');
  });

  it('does not report an already-completed job as queued', async () => {
    // The false report: a conflicting insert returns the row that is already there, so counting it as
    // "queued" claimed work that would never run.
    const jobId = legacyIndexRebuildJobId(JOB);
    const { queue, retried } = fakeQueue({ [jobId]: 'completed' });
    const report = await enqueueLegacyIndexRebuild([JOB], queue);
    assert.deepEqual(report.queued, []);
    assert.deepEqual(report.alreadyCompleted, [jobId]);
    assert.deepEqual(retried, [], 'a completed job must not be reset');
  });

  it('retries an exhausted job instead of leaving it failed forever', async () => {
    // The durable drain only claims `queued` rows and expired `running` leases, so without this an exhausted
    // rebuild had no code path that could ever restart it: the rows stayed inactive permanently.
    const jobId = legacyIndexRebuildJobId(JOB);
    const { queue, retried } = fakeQueue({ [jobId]: 'failed' });
    const report = await enqueueLegacyIndexRebuild([JOB], queue);
    assert.deepEqual(retried, [jobId]);
    assert.deepEqual(report.queued, [jobId]);
    assert.deepEqual(report.alreadyCompleted, []);
  });

  it('counts a still-pending job as outstanding rather than as new work', async () => {
    const jobId = legacyIndexRebuildJobId(JOB);
    const { queue } = fakeQueue({ [jobId]: 'running' });
    const report = await enqueueLegacyIndexRebuild([JOB], queue);
    assert.deepEqual(report.queued, [jobId], 'a running job will still finish, so the work is outstanding');
    assert.deepEqual(report.alreadyCompleted, []);
  });

  it('skips a payload that asks for something that is not a rebuildable index projection', async () => {
    const { queue, enqueued } = fakeQueue();
    const report = await enqueueLegacyIndexRebuild(
      [{ ...JOB, contentTypes: ['KEYWORD', 'primary'] as string[] }],
      queue,
    );
    assert.deepEqual(report.queued, []);
    assert.deepEqual(enqueued, [], 'an unrecognised content type is never handed to the queue');
    assert.equal(report.skipped.length, 1);
  });

  it('skips a payload that is not a valid job at all, rather than casting it', async () => {
    const { queue, enqueued } = fakeQueue();
    const report = await enqueueLegacyIndexRebuild([{ sourceType: 'lore' } as never], queue);
    assert.deepEqual(enqueued, []);
    assert.deepEqual(report.skipped, ['<invalid payload>']);
  });
});
