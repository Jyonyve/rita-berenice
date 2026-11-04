import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Request, RequestHandler, Response, Router } from 'express';
import type { CharacterResponse } from '@rita-berenice/shared/api';
import { ApiError } from '@rita-berenice/shared/domain';

import { characterStore } from '../store/characterStore.js';
import { termStore } from '../store/termStore.js';
import termRoutes from './term.routes.js';

/**
 * Authorization regressions for the canonical term endpoints.
 *
 * The plan and apply endpoints read a character's generated data and then write to it, so ownership
 * has to be proven before the snapshot is loaded. These tests invoke the registered handlers
 * directly with an already-verified session, which is the same seam the rest of the server's route
 * authorization suite uses. No HTTP, database, object storage, or model provider is contacted.
 */

const requestWithUser = (ritaUserId?: string) =>
  ({
    session: ritaUserId
      ? { getUserId: () => 'provider-user', getAccessTokenPayload: () => ({ ritaUserId }) }
      : undefined,
  }) as unknown as Request;

type RouteResult = { status: number; body: unknown };

const invokeRoute = (
  router: Router,
  path: string,
  options: { body?: Record<string, unknown>; params?: Record<string, string>; ritaUserId?: string } = {},
): Promise<RouteResult> => {
  const layers = router.stack as { route?: { path: string; stack: { handle: RequestHandler }[] } }[];
  const handler = layers.find((layer) => layer.route?.path === path)?.route?.stack.at(-1)?.handle;
  assert.ok(handler, `Missing route ${path}`);
  return new Promise((resolve, reject) => {
    const req = Object.assign(requestWithUser(options.ritaUserId ?? 'viewer'), {
      body: options.body ?? {},
      params: options.params ?? {},
      get: () => undefined,
    });
    let status = 200;
    const res = {
      status: (value: number) => {
        status = value;
        return res;
      },
      setHeader: () => res,
      json: (value: unknown) => {
        resolve({ status, body: value });
        return res;
      },
    } as unknown as Response;
    handler(req, res, (error?: unknown) => reject(error ?? new Error('Unexpected route fallthrough')));
  });
};

const statusOf = (error: unknown): number => (error instanceof ApiError ? error.status : 500);

const ownedBy = (userId: string) =>
  ({
    characterInfo: { characterId: 'sample_character', userId, visibility: 'private' },
    characterInfos: [],
    characterPortraits: {},
    characterAvatars: {},
  }) as unknown as CharacterResponse;

const PLAN_BODY = { characterId: 'sample_character', koreanTerm: '샘플용어', canonicalEnglishTerm: 'SampleTerm' };
const APPLY_BODY = { ...PLAN_BODY, planId: 'a'.repeat(64), apply: true };
const CREATE_BODY = { ...PLAN_BODY, operation: 'create' };
const CREATE_APPLY_BODY = { ...CREATE_BODY, planId: 'a'.repeat(64), apply: true };
const MERGE_BODY = { ...PLAN_BODY, operation: 'merge', duplicateKoreanTerm: '샘플용어' };
const MERGE_APPLY_BODY = { ...MERGE_BODY, planId: 'a'.repeat(64), apply: true };
/**
 * A delete carries no replacement spelling, exactly as the Term Manager now sends it. It is written out
 * in full rather than derived from `PLAN_BODY`, so this suite cannot silently start exercising the old
 * shape that carried an echoed spelling the server rejected as malformed.
 */
const DELETE_BODY = {
  characterId: 'sample_character',
  koreanTerm: '샘플단어',
  operation: 'delete',
  confirmNotAProperNoun: true,
};
const DELETE_APPLY_BODY = { ...DELETE_BODY, planId: 'a'.repeat(64), apply: true };

describe('term routes reject a request with no verified session', () => {
  it('refuses the inventory endpoint', async () => {
    await assert.rejects(
      invokeRoute(termRoutes, '/get-term-inventory/:characterId', {
        params: { characterId: 'sample_character' },
        ritaUserId: '',
      }),
      (error) => statusOf(error) === 401,
    );
  });

  it('refuses the preview endpoint', async () => {
    await assert.rejects(
      invokeRoute(termRoutes, '/preview-term-change', { body: PLAN_BODY, ritaUserId: '' }),
      (error) => statusOf(error) === 401,
    );
  });

  it('refuses the apply endpoint', async () => {
    await assert.rejects(
      invokeRoute(termRoutes, '/apply-term-change', { body: APPLY_BODY, ritaUserId: '' }),
      (error) => statusOf(error) === 401,
    );
  });

  it('refuses a term creation with no verified session, exactly as it refuses a correction', async () => {
    // Creating a canonical term is a write to the owner's character, so it is behind the same
    // session and ownership fences as a correction. An endpoint that only guarded `correct` would let
    // an unauthenticated caller register arbitrary proper nouns in a character.
    await assert.rejects(
      invokeRoute(termRoutes, '/preview-term-change', { body: CREATE_BODY, ritaUserId: '' }),
      (error) => statusOf(error) === 401,
    );
    await assert.rejects(
      invokeRoute(termRoutes, '/apply-term-change', { body: CREATE_APPLY_BODY, ritaUserId: '' }),
      (error) => statusOf(error) === 401,
    );
  });

  it('refuses a term deletion with no verified session, exactly as it refuses a creation', async () => {
    // A delete removes a row from a character. Making it reachable without a session — or without
    // ownership — would let a caller destroy a proper name out of someone else's term map, which is a
    // write, not a read, however few rows it touches.
    await assert.rejects(
      invokeRoute(termRoutes, '/preview-term-change', { body: DELETE_BODY, ritaUserId: '' }),
      (error) => statusOf(error) === 401,
    );
    await assert.rejects(
      invokeRoute(termRoutes, '/apply-term-change', { body: DELETE_APPLY_BODY, ritaUserId: '' }),
      (error) => statusOf(error) === 401,
    );
  });
});

describe('term routes refuse a character the caller does not own', () => {
  const asForeignViewer = async (
    context: { mock: { method: (obj: unknown, key: string, impl: (...args: never[]) => unknown) => unknown } },
    run: () => Promise<unknown>,
  ) => {
    context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('someone-else')) as never);
    await run();
  };

  it('refuses the inventory endpoint with 403 and never reads the term store', async (context) => {
    const lookup = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('someone-else')) as never);
    const clear = context.mock.method(termStore, 'clearAllCaches', () => undefined);
    await assert.rejects(
      invokeRoute(termRoutes, '/get-term-inventory/:characterId', { params: { characterId: 'sample_character' } }),
      (error) => statusOf(error) === 403,
    );
    assert.equal(lookup.mock.callCount(), 1, 'ownership must be proven from the stored character, not the request');
    assert.equal(clear.mock.callCount(), 0, 'no store work may run for a character the caller does not own');
  });

  it('refuses the preview endpoint with 403', async (context) => {
    await asForeignViewer(context, async () => {
      await assert.rejects(
        invokeRoute(termRoutes, '/preview-term-change', { body: PLAN_BODY }),
        (error) => statusOf(error) === 403,
      );
    });
  });

  it('refuses the apply endpoint with 403', async (context) => {
    await asForeignViewer(context, async () => {
      await assert.rejects(
        invokeRoute(termRoutes, '/apply-term-change', { body: APPLY_BODY }),
        (error) => statusOf(error) === 403,
      );
    });
  });

  it('refuses a term creation for a character the caller does not own, with 403', async (context) => {
    // A create inserts a row into the character, so proving ownership first is the only thing standing
    // between an unauthenticated-looking request and a term injected into someone else's character.
    const lookup = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('someone-else')) as never);
    await assert.rejects(
      invokeRoute(termRoutes, '/preview-term-change', { body: CREATE_BODY }),
      (error) => statusOf(error) === 403,
    );
    await assert.rejects(
      invokeRoute(termRoutes, '/apply-term-change', { body: CREATE_APPLY_BODY }),
      (error) => statusOf(error) === 403,
    );
    assert.equal(lookup.mock.callCount(), 2, 'ownership must be proven from the stored character, not the request');
  });

  it('refuses a term deletion for a character the caller does not own, with 403', async (context) => {
    // Making deletion reachable for a non-owner would let a caller remove a proper name from someone
    // else's term map. Ownership is proven from the stored character before any snapshot is read, so a
    // refused delete discloses nothing and touches nothing.
    const lookup = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('someone-else')) as never);
    await assert.rejects(
      invokeRoute(termRoutes, '/preview-term-change', { body: DELETE_BODY }),
      (error) => statusOf(error) === 403,
    );
    await assert.rejects(
      invokeRoute(termRoutes, '/apply-term-change', { body: DELETE_APPLY_BODY }),
      (error) => statusOf(error) === 403,
    );
    assert.equal(lookup.mock.callCount(), 2);
  });
});

describe('term routes validate the request before doing any work', () => {
  it('rejects a preview without a character or Korean term with 400', async (context) => {
    const lookup = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('viewer')) as never);
    await assert.rejects(
      invokeRoute(termRoutes, '/preview-term-change', { body: { koreanTerm: '샘플용어' } }),
      (error) => statusOf(error) === 400,
    );
    assert.equal(lookup.mock.callCount(), 0, 'a malformed request must not reach the character lookup');
  });

  it('rejects an apply without a plan digest with 400', async (context) => {
    const lookup = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('viewer')) as never);
    await assert.rejects(
      invokeRoute(termRoutes, '/apply-term-change', {
        body: { characterId: 'sample_character', koreanTerm: '샘플용어' },
      }),
      (error) => statusOf(error) === 400,
    );
    assert.equal(lookup.mock.callCount(), 0);
  });

  it('rejects a delete apply with no plan digest with 400, before the character lookup', async (context) => {
    // A delete has no replacement spelling to echo, so `planId` is the only reviewable confirmation it
    // carries. Without one there is nothing that could be matched against the plan the server recomputes,
    // so the request must not reach the character at all.
    const lookup = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('viewer')) as never);
    await assert.rejects(
      invokeRoute(termRoutes, '/apply-term-change', {
        body: { characterId: 'sample_character', koreanTerm: '샘플단어' },
      }),
      (error) => statusOf(error) === 400,
    );
    assert.equal(lookup.mock.callCount(), 0);
  });

  it('rejects a malformed delete apply with 400 rather than guessing what the caller meant', async (context) => {
    // These bodies all reach the service's own validation because they carry the required keys. A
    // delete carrying a replacement spelling, a delete without an explicit apply, and a delete with a
    // non-digest `planId` must each be refused outright instead of being repaired into something the
    // reviewer did not read.
    const owned = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('viewer')) as never);
    const malformed: Record<string, unknown>[] = [
      { ...DELETE_APPLY_BODY, canonicalEnglishTerm: 'Sample Word' },
      { ...DELETE_APPLY_BODY, apply: undefined },
      { ...DELETE_APPLY_BODY, planId: 'not-a-digest' },
    ];
    for (const body of malformed) {
      await assert.rejects(
        invokeRoute(termRoutes, '/apply-term-change', { body: body as Record<string, unknown> }),
        (error) => statusOf(error) === 400,
        `expected 400 for ${JSON.stringify(body)}`,
      );
    }
    assert.equal(owned.mock.callCount(), malformed.length, 'ownership is still proven for a well-formed delete');
  });
});

describe('term routes preserve opaque authoritative character IDs', () => {
  it('forwards the canonical Sample Character ID exactly for correction, create, merge and delete previews and applies', async (context) => {
    // `Sample Character_original` was a stale denormalized term-row value.  The term
    // reader now returns the relational authority (`sample_character_original`), and
    // this boundary must forward it unchanged rather than introducing a second
    // normalization/reconstruction rule.
    const canonicalId = 'sample_character_original';
    const seen: string[] = [];
    context.mock.method(characterStore, 'getCharacter', (async (characterId: string) => {
      seen.push(characterId);
      return ownedBy('viewer');
    }) as never);
    const bodies = [
      { path: '/preview-term-change', body: { ...PLAN_BODY, characterId: canonicalId } },
      { path: '/apply-term-change', body: { ...APPLY_BODY, characterId: canonicalId } },
      { path: '/preview-term-change', body: { ...CREATE_BODY, characterId: canonicalId } },
      { path: '/apply-term-change', body: { ...CREATE_APPLY_BODY, characterId: canonicalId } },
      { path: '/preview-term-change', body: { ...MERGE_BODY, characterId: canonicalId } },
      { path: '/apply-term-change', body: { ...MERGE_APPLY_BODY, characterId: canonicalId } },
      { path: '/preview-term-change', body: { ...DELETE_BODY, characterId: canonicalId } },
      { path: '/apply-term-change', body: { ...DELETE_APPLY_BODY, characterId: canonicalId } },
    ];
    for (const { path, body } of bodies) {
      await assert.rejects(invokeRoute(termRoutes, path, { body }), () => true);
    }
    assert.deepEqual(
      seen,
      bodies.map(() => canonicalId),
    );
  });

  it('does not lowercase an explicitly mixed-case opaque character ID', async (context) => {
    const opaqueId = 'MiXeD_Opaque_Character';
    const seen: string[] = [];
    context.mock.method(characterStore, 'getCharacter', (async (characterId: string) => {
      seen.push(characterId);
      return ownedBy('viewer');
    }) as never);
    await assert.rejects(
      invokeRoute(termRoutes, '/preview-term-change', { body: { ...PLAN_BODY, characterId: opaqueId } }),
      () => true,
    );
    assert.deepEqual(seen, [opaqueId]);
  });
});

/**
 * Phase 4: the artifact inventory must not weaken a single existing fence.
 *
 * The inventory reads more rows than Phase 2 did — index rows in particular, which the document query
 * could never see — so it is exactly the kind of change that could quietly widen what a preview touches or
 * bill. These assert the three things that must stay true regardless: ownership is still proven first, the
 * digest still gates the apply, and serializing a preview costs nothing and mutates nothing.
 */
describe('the Phase 4 deletion inventory adds no privilege, cost or mutation', () => {
  it('proves ownership before the inventory is read, exactly as Phase 2 did', async (context) => {
    // The inventory widens the snapshot, so the ordering matters more than before: a widened read is only
    // safe because the refusal happens first.
    const lookup = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('someone-else')) as never);
    await assert.rejects(
      invokeRoute(termRoutes, '/preview-term-change', { body: DELETE_BODY }),
      (error) => statusOf(error) === 403,
    );
    assert.equal(lookup.mock.callCount(), 1);
  });

  it('leaves the digest fence the only thing that can change what an apply writes', async (context) => {
    // Phase 4 adds an advisory section to the preview. If it entered the digest, an accounting change could
    // invalidate a plan a reviewer already approved; if it loosened the fence, an unrelated change could
    // not. Both are pinned by the planner suite, so here the point is only that the route still delegates
    // to the same apply path rather than treating a preview as a licence to write.
    const owned = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('viewer')) as never);
    await assert.rejects(
      invokeRoute(termRoutes, '/apply-term-change', { body: { ...DELETE_APPLY_BODY, planId: 'b'.repeat(64) } }),
      // No database is reachable in this environment, so the request fails inside the recomputed plan rather
      // than being accepted. What matters is that it got past authorization, i.e. it was not short-circuited.
      () => true,
    );
    assert.equal(owned.mock.callCount(), 1, 'a well-formed delete is still authorized before the plan is recomputed');
  });

  it('serializes an advisory inventory without contacting a provider or writing anything', async (context) => {
    const owned = context.mock.method(characterStore, 'getCharacter', (async () => ownedBy('viewer')) as never);
    const clearCharacterCache = context.mock.method(termStore, 'clearCharacterCache', () => undefined);
    const invalidateScopes = context.mock.method(termStore, 'invalidateTermScopes', () => undefined);

    // The preview path is exercised through the same plan/digest machinery the CLI uses, over a snapshot
    // carrying index rows and an injected cache line. Nothing here may reach a provider: the inventory is
    // computed from hashes and row identity alone.
    const { planTermChange } = await import('../service/termChange/termChangePlan.js');
    // An opaque recorded hash, not a real one: this test asserts that an inventory survives serialization
    // and that planning mutates nothing, so the specific hash is irrelevant and must not be mistaken for a
    // claim about how one is computed.
    const termMapHash = 'a'.repeat(16);
    const { preview } = planTermChange(
      {
        characterId: 'sample_character',
        termRows: [
          {
            termId: 'term-1',
            termType: 'character',
            scopeId: 'sample_character',
            characterId: 'sample_character',
            sessionId: null,
            koreanTerm: '샘플단어',
            englishTerm: 'Sample Word',
            data: {},
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        chatTurns: [],
        recaps: [],
        embeddings: [],
        lores: [],
        histories: [],
        pendingJobs: [],
        indexRecords: [
          {
            embeddingId: 'idx-1',
            contentType: 'KEYWORD',
            sourceType: 'chat',
            sourceId: 'sample_character_s1_0_turn',
            content: 'sample_word',
            contentHash: 'h1',
            metadata: {},
            active: true,
            sessionId: 'sample_character_s1',
            characterId: 'sample_character',
            userId: 'owner-1',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        enrichmentCacheEntries: [{ cacheKey: 'cache-1', sourceId: 'sample_character_s1_0_turn', termMapHash }],
      },
      {
        operation: 'delete',
        characterId: 'sample_character',
        koreanTerm: '샘플단어',
        includeSessionScopes: true,
        includeLore: false,
        includeAuthoritativeSourceText: false,
        allowPaidReembed: false,
        maxPaidEmbeddingCalls: 0,
        maxFieldUpdates: 500,
        confirmNotAProperNoun: true,
      },
    );

    const inventory = preview.deletionImpact!.inventory!;
    assert.equal(inventory.entries.find((entry) => entry.kind === 'embedding_index_record')!.enumerated, 1);
    // Round-tripping the preview through JSON is what both surfaces actually do, so it is what is asserted:
    // the advisory section must survive serialization as data, not as a live handle onto anything.
    const serialized = JSON.parse(JSON.stringify(preview)) as typeof preview;
    assert.deepEqual(serialized.deletionImpact!.inventory, inventory);
    assert.equal(preview.totals.expectedPaidEmbeddingCalls, 0, 'a preview must never queue a paid call');
    assert.equal(clearCharacterCache.mock.callCount(), 0, 'a preview must not invalidate a cache');
    assert.equal(invalidateScopes.mock.callCount(), 0, 'a preview must not invalidate a scope');
    assert.equal(owned.mock.callCount(), 0, 'planning itself needs no character read');
  });
});
