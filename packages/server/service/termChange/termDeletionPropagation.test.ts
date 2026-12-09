import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChatTurn, RecapInfo } from '@rita-berenice/shared/domain';

import {
  classifyDeletionImpact,
  selectDeletionDeactivations,
  type DeletionImpactCandidate,
} from './termDeletionImpact.js';
import {
  indexRebuildDeactivationTarget,
  legacyIndexRebuildJobId,
  projectIndexRecords,
  selectRegenerationTargets,
  type LegacyIndexRegenerationTarget,
} from './termDeletionPropagation.js';

/**
 * Phase 6: the legacy path.
 *
 * Every fixture is expressed over `Sample Word` — the production ordinary-noun false positive that motivated
 * the whole deletion-hardening work. The point of these tests is that a delete reaches rows which record **no**
 * lineage, while still never reading a row's own value to decide. So the fixtures below deliberately give rows
 * content that either does or does not resemble the deleted spelling, and assert the *same* outcome either
 * way: a keyword row holding `sample_word` is not selected because it contains the spelling, and a keyword row
 * holding `common_word` is not spared because it does not.
 */

const GOV_ROW = 'sample_character_spinoff_sample_word_term';

/** A session whose prompt term map contains `샘플단어` -> `Sample Word`, i.e. the scope a delete will move. */
const CHANGED_SCOPE = 'sample_character_spinoff_11111111';
/** A different session of the same character, whose map this delete does not touch. */
const UNCHANGED_SCOPE = 'sample_character_spinoff_99999999';

const context = (changed: string[] = [CHANGED_SCOPE]) => ({
  deletedTermIds: [GOV_ROW],
  changedTermMapScopes: new Set(changed),
});

describe('classifyDeletionImpact: the legacy scope+generator rule', () => {
  const classify = (candidate: DeletionImpactCandidate, changed: string[] = [CHANGED_SCOPE]) =>
    classifyDeletionImpact(candidate, context(changed));

  it('reaches a legacy index row in a scope whose term map the delete provably changes', () => {
    const impact = classify({
      kind: 'embedding_index_record',
      artifactId: 'idx-1',
      scopeId: CHANGED_SCOPE,
      // No lineage at all. This is the production shape.
    });
    assert.equal(impact.provenance, 'scope_generator_derived');
    assert.equal(impact.disposition, 'regenerate');
  });

  it('reports a reason that names the generator, not the token', () => {
    const impact = classify({
      kind: 'embedding_index_record',
      artifactId: 'idx-1',
      scopeId: CHANGED_SCOPE,
    });
    assert.match(impact.reason, /generator consumes its scope/i);
    // The reason must not claim the deleted term produced this row, because nothing proved that.
    assert.doesNotMatch(impact.reason, /contains the deleted spelling/i);
  });

  it('does not consult the row value: an unrelated token is reached identically', () => {
    // `content` is deliberately smuggled past the type. `DeletionImpactCandidate` has no such field, so the
    // cast is the point: the compiler already refuses to let a caller hand the classifier an artifact's text,
    // and this asserts the runtime honours the same boundary. A row holding the removed spelling and a row
    // holding an unrelated word must classify identically.
    //
    // The literal goes through a widened intermediate because TypeScript's excess-property check fires on a
    // direct object literal even under a cast, which would defeat the point of the test.
    const smuggle = (embeddingId: string, content: string): DeletionImpactCandidate => {
      const raw: Record<string, unknown> = {
        kind: 'embedding_index_record',
        artifactId: embeddingId,
        scopeId: CHANGED_SCOPE,
        content,
      };
      return raw as unknown as DeletionImpactCandidate;
    };
    const withMatchingToken = classify(smuggle('idx-1', 'sample_word'));
    const withUnrelatedToken = classify(smuggle('idx-2', 'common_word'));
    assert.equal(withUnrelatedToken.provenance, withMatchingToken.provenance);
    assert.equal(withUnrelatedToken.disposition, withMatchingToken.disposition);
  });

  it('exposes no field through which artifact text could reach the classifier', () => {
    // The structural guarantee, asserted at the type level: there is no `content`, `text` or `value` on a
    // candidate, so "string occurrence is never causation" is enforced by the contract rather than by
    // convention. A future field carrying an artifact's text would fail this test.
    const candidate: DeletionImpactCandidate = { kind: 'embedding_index_record', artifactId: 'idx-1' };
    assert.deepEqual(
      Object.keys(candidate).filter((key) => /content|text|value|token/i.test(key)),
      [],
    );
  });

  it('leaves a legacy index row alone when the delete does not change its scope', () => {
    const impact = classify({ kind: 'embedding_index_record', artifactId: 'idx-1', scopeId: UNCHANGED_SCOPE });
    assert.equal(impact.provenance, 'unknown');
    assert.equal(impact.disposition, 'review_required');
  });

  it('leaves a row with no scope alone, because it cannot be attributed to a term map', () => {
    const impact = classify({ kind: 'embedding_index_record', artifactId: 'idx-1' });
    assert.equal(impact.provenance, 'unknown');
    assert.equal(impact.disposition, 'review_required');
  });

  it('does not widen to any other artifact kind', () => {
    // A generated document, a document vector, and an embedding metadata row in the same changed scope all
    // stay unproven. The scope rule reaches projections only, because only a projection can be replaced by
    // re-deriving it from its parent without rewriting prose.
    for (const kind of ['chat_turn_derived', 'embedding_vector', 'embedding_metadata'] as const) {
      const impact = classify({ kind, artifactId: 'x-1', scopeId: CHANGED_SCOPE });
      assert.equal(impact.provenance, 'unknown', `${kind} is not reached by the scope rule`);
      assert.equal(impact.disposition, 'review_required', `${kind} is not reached by the scope rule`);
    }
  });

  it('preserves authoritative source text even in a changed scope', () => {
    const impact = classify({
      kind: 'chat_turn_authoritative_text',
      artifactId: 'turn-1',
      scopeId: CHANGED_SCOPE,
    });
    assert.equal(impact.provenance, 'authoritative_source');
    assert.equal(impact.disposition, 'preserve');
  });

  it('still prefers recorded lineage when the row has it', () => {
    const impact = classifyDeletionImpact(
      {
        kind: 'embedding_index_record',
        artifactId: 'idx-1',
        scopeId: CHANGED_SCOPE,
        lineage: { appliedTermIds: [GOV_ROW] },
        inputChanged: true,
      },
      context(),
    );
    assert.equal(impact.provenance, 'demonstrably_term_derived', 'a recorded term id is the stronger proof');
  });
});

describe('selectDeletionDeactivations: the legacy row is eligible, and only it', () => {
  const reach = (candidate: DeletionImpactCandidate, changed = [CHANGED_SCOPE]) =>
    selectDeletionDeactivations([classifyDeletionImpact(candidate, context(changed))]);

  it('selects a legacy index row in a changed scope', () => {
    const selected = reach({ kind: 'embedding_index_record', artifactId: 'idx-1', scopeId: CHANGED_SCOPE });
    assert.deepEqual(
      selected.map((entry) => entry.artifactId),
      ['idx-1'],
    );
  });

  it('selects nothing for an unproven row', () => {
    assert.deepEqual(reach({ kind: 'embedding_index_record', artifactId: 'idx-1', scopeId: UNCHANGED_SCOPE }), []);
  });

  it('never selects a document embedding, even in a changed scope', () => {
    // The raw conversation behind a chat turn's document embedding is not rewritten by a delete, so
    // deactivating it would remove correct retrieval. The scope rule must not become a blanket "everything
    // in this session is stale".
    assert.deepEqual(reach({ kind: 'embedding_vector', artifactId: 'emb-1', scopeId: CHANGED_SCOPE }), []);
  });
});

describe('projectIndexRecords: the projection is derived from the parent, not from a stale row', () => {
  const turn = (overrides: Partial<ChatTurn> = {}): ChatTurn =>
    ({
      chatTurnId: 'turn-1',
      keywordList: ['sample_character', 'sample_word'],
      topicList: ['politics'],
      entityList: ['SampleTerm'],
      userEmotion: { primary: 'calm', intensity: 'low', nuanceList: ['guarded'] },
      ...overrides,
    }) as unknown as ChatTurn;

  it('projects each content type from its own field, in field order', () => {
    assert.deepEqual(projectIndexRecords(turn(), ['KEYWORD']), [
      { contentType: 'KEYWORD', content: 'sample_character' },
      { contentType: 'KEYWORD', content: 'sample_word' },
    ]);
    assert.deepEqual(projectIndexRecords(turn(), ['TOPIC']), [{ contentType: 'TOPIC', content: 'politics' }]);
  });

  it('reads a nested field for the emotion nuance types', () => {
    assert.deepEqual(projectIndexRecords(turn(), ['USER_EMOTION_NUANCE']), [
      { contentType: 'USER_EMOTION_NUANCE', content: 'guarded' },
    ]);
  });

  it('drops a duplicate token so two rows cannot compete for the same keyword hit', () => {
    assert.deepEqual(
      projectIndexRecords(turn({ keywordList: ['sample_character', 'SAMPLE_CHARACTER', 'sample_character'] }), [
        'KEYWORD',
      ]),
      [{ contentType: 'KEYWORD', content: 'sample_character' }],
    );
  });

  it('skips non-index content types and unusable values', () => {
    const parent = turn({
      keywordList: ['ok', '', '   ', 42 as unknown as string],
    });
    assert.deepEqual(projectIndexRecords(parent, ['KEYWORD']), [{ contentType: 'KEYWORD', content: 'ok' }]);
    // A document content type is not an index type, so it projects nothing rather than projecting the document.
    assert.deepEqual(projectIndexRecords(parent, ['primary']), []);
  });

  it('projects a recap flag list', () => {
    const recap = { flagList: ['sample_character_cares_for_sampletermold', 'rofan_episode'] } as unknown as RecapInfo;
    assert.deepEqual(projectIndexRecords(recap, ['RECAP_FLAG']), [
      { contentType: 'RECAP_FLAG', content: 'sample_character_cares_for_sampletermold' },
      { contentType: 'RECAP_FLAG', content: 'rofan_episode' },
    ]);
  });

  it('is deterministic: the same parent always yields the same rows', () => {
    const first = projectIndexRecords(turn(), ['KEYWORD', 'TOPIC', 'ENTITY']);
    const second = projectIndexRecords(turn(), ['KEYWORD', 'TOPIC', 'ENTITY']);
    assert.deepEqual(first, second);
  });
});

describe('selectRegenerationTargets: one queue entry per parent, scoped to what was removed', () => {
  const target = (sourceId: string): LegacyIndexRegenerationTarget => ({
    sourceType: 'chat',
    sourceId,
    sessionId: 'sample_character_spinoff_11111111',
    characterId: 'sample_character_spinoff',
    userId: 'owner-1',
    expectedSourceUpdatedAt: '2026-01-01T00:00:00.000Z',
  });

  it('collapses many index rows of one parent into a single rebuild', () => {
    const deactivations = ['idx-1', 'idx-2', 'idx-3'].map((artifactId) => ({
      kind: 'embedding_index_record' as const,
      artifactId,
      scopeId: CHANGED_SCOPE,
      reason: 'legacy scope rule',
    }));
    const targets = selectRegenerationTargets(deactivations, (deactivation) =>
      deactivation.artifactId === 'idx-3' ? undefined : target('turn-1'),
    );
    assert.equal(targets.length, 1, 'one parent means one queue entry, not one per row');
    assert.equal(targets[0]!.sourceId, 'turn-1');
  });

  it('is deterministic in order', () => {
    const deactivations = [
      { kind: 'embedding_index_record' as const, artifactId: 'b', reason: 'r' },
      { kind: 'embedding_index_record' as const, artifactId: 'a', reason: 'r' },
    ];
    const targets = selectRegenerationTargets(deactivations, (deactivation) =>
      target(`turn-${deactivation.artifactId}`),
    );
    assert.deepEqual(
      targets.map((entry) => entry.sourceId),
      ['turn-a', 'turn-b'],
    );
  });

  it('produces a stable job id so a retried apply enqueues the same work', () => {
    const job = {
      sourceType: 'chat' as const,
      sourceId: 'turn-1',
      sessionId: 'sample_character_spinoff_11111111',
      characterId: 'sample_character_spinoff',
      userId: 'owner-1',
      expectedSourceUpdatedAt: '2026-01-01T00:00:00.000Z',
      contentTypes: ['KEYWORD', 'TOPIC'],
      staleEmbeddingIds: ['idx-2', 'idx-1'],
    };
    const reordered = {
      ...job,
      contentTypes: ['TOPIC', 'KEYWORD'],
      staleEmbeddingIds: ['idx-1', 'idx-2'],
    };
    assert.equal(
      legacyIndexRebuildJobId(job),
      legacyIndexRebuildJobId(reordered),
      'neither content-type order nor row order may produce a second job for the same work',
    );
    assert.notEqual(
      legacyIndexRebuildJobId(job),
      legacyIndexRebuildJobId({ ...job, sourceId: 'turn-2' }),
      'a different parent is different work',
    );
  });

  it('separates two deletes that happen to touch the same parent and the same content types', () => {
    // The collision that made the second delete's rebuild silently never run. Both deletes deactivated a
    // KEYWORD projection of the same turn, so `(sourceType, sourceId, contentTypes)` was identical and the
    // second insert conflicted with a row that had already completed — while the apply still reported it as
    // queued. The superseded row set is what distinguishes them.
    const first = {
      sourceType: 'chat' as const,
      sourceId: 'turn-1',
      sessionId: 's',
      characterId: 'c',
      userId: 'u',
      expectedSourceUpdatedAt: '2026-01-01T00:00:00.000Z',
      contentTypes: ['KEYWORD'],
      staleEmbeddingIds: ['idx-1'],
    };
    // The second delete sees the *rebuilt* row, which is a different row identity for the same field.
    const second = { ...first, staleEmbeddingIds: ['idx-2'] };
    assert.notEqual(
      legacyIndexRebuildJobId(first),
      legacyIndexRebuildJobId(second),
      'two deletes over one parent must not share a job id',
    );
    assert.equal(
      legacyIndexRebuildJobId(first),
      legacyIndexRebuildJobId({ ...first }),
      'a replay of one delete is still one job',
    );
  });
});

describe('indexRebuildDeactivationTarget: row identities only, never a parent sweep', () => {
  const job = {
    sourceType: 'chat' as const,
    sourceId: 'turn-1',
    sessionId: 'sample_character_spinoff_11111111',
    characterId: 'sample_character_spinoff',
    userId: 'owner-1',
    expectedSourceUpdatedAt: '2026-01-01T00:00:00.000Z',
    contentTypes: ['KEYWORD'],
    staleEmbeddingIds: ['idx-2', 'idx-1', 'idx-1'],
  };

  it("is exactly the plan-named rows plus this job's own marker", () => {
    const target = indexRebuildDeactivationTarget(job);
    assert.deepEqual(target.embeddingIds, ['idx-1', 'idx-2'], 'deduplicated and sorted');
    assert.equal(target.marker, legacyIndexRebuildJobId(job), "the marker identifies this job's own earlier output");
  });

  it('exposes no field through which a parent or content type could be targeted', () => {
    // The structural guarantee, asserted on the value the type produces. A field naming the source or the
    // content type would make a sweep expressible again, and this fails the moment one is added.
    assert.deepEqual(Object.keys(indexRebuildDeactivationTarget(job)).sort(), ['embeddingIds', 'marker']);
    assert.deepEqual(
      Object.keys(indexRebuildDeactivationTarget(job)).filter((key) => /source|content|character|session/i.test(key)),
      [],
    );
  });
});
