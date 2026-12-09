import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { eq } from 'drizzle-orm';
import type { SessionInfo } from '@rita-berenice/shared/domain';
import { closeDatabase, getDatabase } from '../db/postgresClient.js';
import { characters, sessions, users } from '../db/schema.js';
import { characterStore } from '../store/characterStore.js';
import { chatStore } from '../store/chatStore.js';
import { documentStore } from '../store/documentStore.js';
import { profileStore } from '../store/profileStore.js';
import { llmService } from './llmService.js';
import { memoryEngine } from './memoryEngine.js';
import { modelCatalogService } from './modelCatalogService.js';
import { documentGenerationService } from './documentGenerationService.js';

const url = process.env.DOCUMENT_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  assert.ok(['localhost', '127.0.0.1'].includes(parsed.hostname));
  assert.equal(parsed.port, '25432');
  assert.match(parsed.pathname, /^\/review_test_[a-f0-9]{32}$/u);
  process.env.DATABASE_URL = url;
}
const id = `synthetic-${randomUUID()}`;
const session = { sessionId: id, userId: id, characterId: id, profileId: '', status: 'active' } as SessionInfo;
after(async () => {
  if (!url) return;
  await getDatabase().delete(users).where(eq(users.userId, id));
  await closeDatabase();
});

test(
  'instant generation replays saved result after persistence failure and rewrite recovers proposal',
  { skip: !url },
  async (t) => {
    const db = getDatabase();
    const now = new Date().toISOString();
    await db.insert(users).values({
      userId: id,
      email: `${id}@example.invalid`,
      showName: id,
      data: {} as never,
      createdAt: now,
      updatedAt: now,
    });
    await db
      .insert(characters)
      .values({ characterId: id, userId: id, showName: id, data: {} as never, createdAt: now, updatedAt: now });
    await db.insert(sessions).values({
      sessionId: id,
      userId: id,
      characterId: id,
      profileId: '',
      status: 'active',
      data: session,
      createdAt: now,
      updatedAt: now,
    });
    t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('Unexpected network access');
    });
    t.mock.method(characterStore, 'getVisibleCharacter', async () => ({ characterInfo: {} }) as any);
    t.mock.method(profileStore, 'getProfileBySessionId', async () => ({ profileInfo: {} }) as any);
    t.mock.method(chatStore, 'getRecentChatTurns', async () => ({ chatTurns: [] }) as any);
    t.mock.method(
      modelCatalogService,
      'resolveAiModelInfo',
      async () => ({ platform: 'direct', provider: 'openai', model: 'synthetic', maxTokens: 512 }) as any,
    );
    t.mock.method(
      memoryEngine,
      'recallRelevantMemories',
      async () =>
        ({
          langCode: 'en',
          shortTermHistory: [],
          longTermHistory: [],
          relevantLore: [],
          relevantHistory: [],
          relevantRecaps: [],
          relevantDocuments: [],
        }) as any,
    );
    let calls = 0;
    let failProvider = false;
    const result = {
      title: 'Synthetic title',
      body: 'Synthetic body',
      documentKind: null,
      issuer: null,
      viewpoint: null,
      claimMode: 'unknown',
      eventKey: null,
      timelineOrder: null,
      inWorldTime: null,
      includesInventedDetails: false,
    };
    t.mock.method(llmService, 'invokeStructuredLlm', (async (
      _messages: unknown,
      _model: unknown,
      _user: unknown,
      _schema: unknown,
      options: any,
    ) => {
      calls++;
      await options.persistProviderRequest?.({});
      if (failProvider) throw new Error('synthetic connection loss');
      await options.persistRawModelOutput(JSON.stringify(result), {});
      return result;
    }) as any);
    const complete = documentStore.completeGeneratedDraftRequest;
    let failOnce = true;
    t.mock.method(documentStore, 'completeGeneratedDraftRequest', async (...args: Parameters<typeof complete>) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('synthetic persistence interruption');
      }
      return complete(...args);
    });
    const input = {
      sessionId: id,
      clientRequestId: randomUUID(),
      requestText: 'Synthetic request',
      modelName: 'synthetic',
      retrievalEnabled: false,
      mode: 'instant' as const,
    };
    await assert.rejects(documentGenerationService.generateDraft(input, id, session));
    const recovered = await documentGenerationService.generateDraft(input, id, session);
    assert.ok('documentId' in recovered);
    assert.equal(calls, 1);
    if (!('documentId' in recovered)) return;
    const rewrite = {
      clientRequestId: randomUUID(),
      modelName: 'synthetic',
      editInstruction: 'Revise',
      expectedRevision: recovered.revision,
      mode: 'instant' as const,
      rewritePurpose: 'style' as const,
    };
    await documentGenerationService.rewriteDraft(recovered.documentId, rewrite, id, session);
    let proposal = await documentGenerationService.getRewriteProposal(
      recovered.documentId,
      rewrite.clientRequestId,
      id,
      session,
    );
    for (let i = 0; i < 100 && proposal.documentRewriteStatus !== 'proposal_ready'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      proposal = await documentGenerationService.getRewriteProposal(
        recovered.documentId,
        rewrite.clientRequestId,
        id,
        session,
      );
    }
    assert.equal(proposal.documentRewriteStatus, 'proposal_ready');
    assert.equal(calls, 2);
    await documentGenerationService.rewriteDraft(recovered.documentId, rewrite, id, session);
    assert.equal(calls, 2);
    failProvider = true;
    const uncertain = { ...input, clientRequestId: randomUUID(), requestText: 'Another synthetic request' };
    await assert.rejects(documentGenerationService.generateDraft(uncertain, id, session));
    const retry = await documentGenerationService.generateDraft(uncertain, id, session);
    assert.ok('documentGenerationStatus' in retry && retry.documentGenerationStatus === 'outcome_unknown');
    assert.equal(calls, 3);
  },
);
