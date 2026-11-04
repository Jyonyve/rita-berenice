import assert from 'node:assert/strict';
import test from 'node:test';

import { z } from 'zod';

import { credentialStore } from '../store/credentialStore.js';
import type { AiModelInfo } from '@rita-berenice/shared/domain';
import type { ChatCompletionMessageParam } from 'openai/resources/index.mjs';
import { llmService } from './llmService.js';
import type { TtftPhaseName, TtftTimer } from '../util/ttftTimingUtils.js';

// Deterministic proof that the pre-provider timing marks fire in order and that adding them does
// not change streaming output or failure propagation. No network: the provider client is stubbed.

const makeTimer = () => {
  const marks: Array<{ phase: TtftPhaseName; counts?: Record<string, number | boolean> }> = [];
  const timer: TtftTimer = {
    correlationId: 'test',
    mark: (phase, counts) => marks.push({ phase, ...(counts ? { counts } : {}) }),
    elapsed: () => 0,
    summary: () => ({ correlationId: 'test', totalElapsedMs: 0, phaseCount: marks.length, phases: [] }),
    logSummary: () => {},
  };
  return { timer, marks };
};

const googleModel = {
  platform: 'direct',
  provider: 'google',
  model: 'gemini-3.7-flash',
  maxTokens: 256,
  temperature: 0.5,
} as unknown as AiModelInfo;
const messages: ChatCompletionMessageParam[] = [{ role: 'user', content: 'hi' }];
const schema = z.object({ value: z.string() });

const stubClient = (chunks: unknown[] | (() => unknown[])) => ({
  stream: async () => {
    const list = typeof chunks === 'function' ? chunks() : chunks;
    return (async function* () {
      for (const chunk of list) yield chunk;
    })();
  },
});

test('pre-provider timing marks fire in deterministic order and preserve streaming output', async () => {
  const { timer, marks } = makeTimer();
  const originalCreate = llmService.createLlmInstance;
  const forwarded: string[] = [];
  llmService.createLlmInstance = (async () =>
    stubClient([{ content: '{"value":"ok"}' }])) as unknown as typeof llmService.createLlmInstance;
  try {
    const result = await llmService.streamStructuredLlm(
      messages,
      googleModel,
      'user-1',
      (delta) => forwarded.push(delta),
      schema,
      { timing: timer },
    );
    assert.deepEqual(result, { value: 'ok' });
    assert.deepEqual(forwarded, ['{"value":"ok"}']);
    assert.deepEqual(
      marks.map((mark) => mark.phase),
      [
        'llm.request.start',
        'llm.messages.prepared',
        'llm.tokenBudget.validated',
        'llm.client.ready',
        'llm.providerRequest.issued',
        'llm.providerResponse.ready',
        'llm.firstRawChunk',
        'llm.stream.complete',
      ],
    );
    assert.equal(
      marks.find((mark) => mark.phase === 'llm.firstRawChunk')?.counts?.deltaLength,
      '{"value":"ok"}'.length,
    );
    assert.equal(
      marks.find((mark) => mark.phase === 'llm.stream.complete')?.counts?.outputLength,
      '{"value":"ok"}'.length,
    );
  } finally {
    llmService.createLlmInstance = originalCreate;
  }
});

test('a provider failure still rejects and does not mark a ready response', async () => {
  const { timer, marks } = makeTimer();
  const originalCreate = llmService.createLlmInstance;
  llmService.createLlmInstance = (async () => ({
    stream: async () => {
      throw new Error('provider down');
    },
  })) as unknown as typeof llmService.createLlmInstance;
  try {
    await assert.rejects(
      () => llmService.streamStructuredLlm(messages, googleModel, 'user-1', () => {}, schema, { timing: timer }),
      /provider down/,
    );
    const phases = marks.map((mark) => mark.phase);
    assert.ok(phases.includes('llm.providerRequest.issued'));
    assert.equal(phases.includes('llm.providerResponse.ready'), false);
    assert.equal(phases.includes('llm.stream.complete'), false);
  } finally {
    llmService.createLlmInstance = originalCreate;
  }
});

test('credential resolution is timed without exposing key values', async () => {
  const { timer, marks } = makeTimer();
  const originalKeys = credentialStore.getDecryptedUserApiKeys;
  credentialStore.getDecryptedUserApiKeys = (async () => ({
    googleApiKey: 'secret-value',
  })) as unknown as typeof credentialStore.getDecryptedUserApiKeys;
  try {
    const client = await llmService.createLlmInstance(googleModel, 'user-1', { timing: timer });
    assert.ok(client);
    const credentialMark = marks.find((mark) => mark.phase === 'llm.credentials.resolved');
    assert.equal(credentialMark?.counts?.keyCount, 1);
    assert.equal(JSON.stringify(marks).includes('secret-value'), false);
  } finally {
    credentialStore.getDecryptedUserApiKeys = originalKeys;
  }
});
