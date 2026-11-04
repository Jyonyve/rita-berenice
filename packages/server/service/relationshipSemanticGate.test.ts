import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ChatTurn } from '@rita-berenice/shared/domain';
import {
  buildRelationshipSemanticGateState,
  evaluateRelationshipSemanticGate,
  RELATIONSHIP_SEMANTIC_GATE_ENDPOINT,
  RELATIONSHIP_SEMANTIC_GATE_MODEL,
  RELATIONSHIP_SEMANTIC_GATE_POLICY,
  RELATIONSHIP_SEMANTIC_GATE_QUESTIONS,
  resolveRelationshipSemanticGateApiKey,
  shouldSkipRelationshipSnapshot,
  validateRelationshipSemanticGateRequest,
} from './relationshipSemanticGate.js';
import { withProviderEvidence } from './providerEvidence.js';

const turn = (sequence: number): ChatTurn =>
  ({
    sequence,
    sessionId: 'session-1',
    userId: 'user-1',
    characterId: 'character-1',
    request: { showName: 'User', entries: [] },
    response: { showName: 'Character', entries: [] },
    flagList: [],
    relationshipShiftList: [],
  }) as unknown as ChatTurn;

const withEvidence = async <T>(task: (path: string) => Promise<T>): Promise<T> => {
  const directory = await mkdtemp(join(tmpdir(), 'relationship-gate-'));
  const path = join(directory, 'evidence.jsonl');
  try {
    return await withProviderEvidence({ path, runId: 'run-1', purpose: 'relationship-semantic-gate' }, () =>
      task(path),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const validAnswers = (choice: 'durable_change' | 'no_durable_change' | 'uncertain') => ({
  relationship_delta: {
    type: 'choice',
    choice,
    probabilities: {
      durable_change: choice === 'durable_change' ? 1 : 0,
      no_durable_change: choice === 'no_durable_change' ? 1 : 0,
      uncertain: choice === 'uncertain' ? 1 : 0,
    },
  },
  one_sided_stance: { type: 'noul', noul: 0.7 },
  mutual_consent_or_commitment: { type: 'noul', noul: 0.6 },
  source_grounded_delta: { type: 'noul', noul: 0.8 },
  summary_worthiness: { type: 'noul', noul: 0.1 },
});

test('relationship gate builds a complete source and previous-state contract', () => {
  const state = buildRelationshipSemanticGateState({
    currentTurns: [turn(0), turn(1), turn(2), turn(3)],
    previous: undefined,
    sourceHash: 'a'.repeat(64),
    previousHash: 'b'.repeat(64),
    userId: 'user-1',
  });
  assert.equal(state.contractVersion, 6);
  assert.equal(state.currentWindow.length, 4);
  assert.equal(state.sourceHash, 'a'.repeat(64));
  assert.equal(state.previousSnapshot, null);
  assert.equal(state.participants.characterId, 'character-1');
  assert.equal(RELATIONSHIP_SEMANTIC_GATE_POLICY.minimumProbability, 0.75);
  assert.equal(RELATIONSHIP_SEMANTIC_GATE_POLICY.version, 3);
});

test('relationship and factual Jev use the same TypeSafe key resolver', () => {
  assert.equal(resolveRelationshipSemanticGateApiKey(undefined, { TYPESAFE_API_KEY: 'registered' }), 'registered');
  assert.equal(resolveRelationshipSemanticGateApiKey('explicit', { TYPESAFE_API_KEY: 'registered' }), 'explicit');
  assert.equal(resolveRelationshipSemanticGateApiKey(undefined, {}), undefined);
});

test('relationship routing skip uses inclusive 0.75 and 0.20 boundaries only for no-durable-change', () => {
  const base = {
    selectedChoice: 'no_durable_change' as const,
    noDurableChangeProbability: 0.75,
    summaryWorthiness: 0.2,
  };
  assert.equal(shouldSkipRelationshipSnapshot(base), true);
  assert.equal(shouldSkipRelationshipSnapshot({ ...base, noDurableChangeProbability: 0.749 }), false);
  assert.equal(shouldSkipRelationshipSnapshot({ ...base, summaryWorthiness: 0.201 }), false);
  assert.equal(shouldSkipRelationshipSnapshot({ ...base, selectedChoice: 'uncertain' }), false);
  assert.equal(shouldSkipRelationshipSnapshot({ ...base, selectedChoice: 'durable_change' }), false);
});

test('outbound request matches the typed System One contract and rejects missing discriminators', () => {
  const state = buildRelationshipSemanticGateState({
    currentTurns: [turn(0), turn(1), turn(2), turn(3)],
    sourceHash: 'a'.repeat(64),
    previousHash: 'b'.repeat(64),
    userId: 'user-1',
  });
  const request = { model: RELATIONSHIP_SEMANTIC_GATE_MODEL, state, questions: RELATIONSHIP_SEMANTIC_GATE_QUESTIONS };
  assert.doesNotThrow(() => validateRelationshipSemanticGateRequest(request));
  assert.match(
    RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.relationship_delta.instructions,
    /meaningfully changes how either person understands or treats the other/,
  );
  assert.match(
    RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.relationship_delta.instructions,
    /how the other appears to understand or be affected by it and responds/,
  );
  assert.match(
    RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.relationship_delta.instructions,
    /motives, ambivalence, and psychological context that a person may not recognize/,
  );
  assert.match(
    RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.relationship_delta.criteria.durable_change,
    /well-supported contextual interpretation[\s\S]*permanence is not required/,
  );
  assert.match(RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.relationship_delta.criteria.uncertain, /remains unclear/);
  assert.match(
    RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.source_grounded_delta.instructions,
    /well-supported interpretation of context, not only explicitly named feelings/,
  );
  assert.match(
    RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.source_grounded_delta.criteria.false,
    /Scene-local conduct can support a meaningful short-lived signal/,
  );
  assert.match(
    RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.mutual_consent_or_commitment.criteria.true,
    /do not infer that it continues beyond its stated scope/,
  );
  assert.doesNotMatch(RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.mutual_consent_or_commitment.criteria.false, /scene-local/);
  assert.match(
    RELATIONSHIP_SEMANTIC_GATE_QUESTIONS.summary_worthiness.instructions,
    /A short-lived signal may qualify/,
  );
  assert.deepEqual(Object.fromEntries(Object.entries(request.questions).map(([id, question]) => [id, question.type])), {
    relationship_delta: 'choice',
    one_sided_stance: 'noul',
    mutual_consent_or_commitment: 'noul',
    source_grounded_delta: 'noul',
    summary_worthiness: 'noul',
  });
  const invalid = structuredClone(request);
  delete (invalid.questions.relationship_delta as { type?: string }).type;
  assert.throws(() => validateRelationshipSemanticGateRequest(invalid));
});

test('relationship gate uses factual Jev TypeSafe endpoint/auth and records explicit evidence', async () => {
  await withEvidence(async (path) => {
    let captured: { model: string; state: unknown; questions: typeof RELATIONSHIP_SEMANTIC_GATE_QUESTIONS } | undefined;
    const result = await evaluateRelationshipSemanticGate({
      currentTurns: [turn(0), turn(1), turn(2), turn(3)],
      sourceHash: 'a'.repeat(64),
      previousHash: 'b'.repeat(64),
      userId: 'user-1',
      apiKey: 'test-key',
      fetchImpl: async (url, init) => {
        assert.equal(url, RELATIONSHIP_SEMANTIC_GATE_ENDPOINT);
        assert.equal(init?.method, 'POST');
        assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-key');
        captured = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            id: 'req-1',
            model: 'jev-1.13.0',
            provider: 'typesafe',
            generation_id: 'gen-1',
            answers: validAnswers('durable_change'),
            usage: { input_tokens: 10, output_tokens: 1, cost: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    assert.deepEqual(captured, {
      model: RELATIONSHIP_SEMANTIC_GATE_MODEL,
      state: buildRelationshipSemanticGateState({
        currentTurns: [turn(0), turn(1), turn(2), turn(3)],
        sourceHash: 'a'.repeat(64),
        previousHash: 'b'.repeat(64),
        userId: 'user-1',
      }),
      questions: RELATIONSHIP_SEMANTIC_GATE_QUESTIONS,
    });
    assert.equal(result.decision, 'candidate');
    assert.equal(result.route, 'terra');
    assert.equal(result.effectiveModel, 'jev-1.13.0');
    assert.equal(result.effectiveProvider, 'typesafe');
    assert.equal(result.requestId, 'req-1');
    assert.equal(result.generationId, 'gen-1');
    const lines = (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].type, 'request');
    assert.equal(lines[1].type, 'response');
    assert.equal(lines[1].output.effectiveModel, 'jev-1.13.0');
    assert.equal(lines[1].output.effectiveProvider, 'typesafe');
    assert.equal(lines[1].output.generationId, 'gen-1');
    assert.equal(lines[1].output.cost, 0);
  });
});

test('the selected no-change Choice at probability 1 uses the persisted skip route', async () => {
  await withEvidence(async () => {
    const result = await evaluateRelationshipSemanticGate({
      currentTurns: [turn(0), turn(1), turn(2), turn(3)],
      sourceHash: 'a'.repeat(64),
      previousHash: 'b'.repeat(64),
      userId: 'user-1',
      apiKey: 'test-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'jev-1.13.0',
            answers: validAnswers('no_durable_change'),
          }),
          {
            status: 200,
          },
        ),
    });
    assert.equal(result.decision, 'rejected');
    assert.equal(result.route, 'skip_terra');
    assert.equal(result.provenance?.policyDecision, 'skip_terra');
    assert.equal(result.provenance?.policyVersion, 3);
    assert.equal(result.provenance?.noDurableChangeProbability, 1);
  });
});

test('gate threshold is inclusive at 0.75 and below-threshold or conflicting Choice runs generation', async () => {
  await withEvidence(async () => {
    const run = async (
      choice: 'durable_change' | 'no_durable_change' | 'uncertain',
      noChangeProbability: number,
      summaryWorthiness = 0.2,
    ) =>
      evaluateRelationshipSemanticGate({
        currentTurns: [turn(0), turn(1), turn(2), turn(3)],
        sourceHash: 'a'.repeat(64),
        previousHash: 'b'.repeat(64),
        userId: 'user-1',
        apiKey: 'test-key',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              model: 'jev-1.13.0',
              answers: {
                relationship_delta: {
                  type: 'choice',
                  choice,
                  probabilities: {
                    durable_change: 1 - noChangeProbability - 0.05,
                    no_durable_change: noChangeProbability,
                    uncertain: 0.05,
                  },
                },
                one_sided_stance: { type: 'noul', noul: 0.5 },
                mutual_consent_or_commitment: { type: 'noul', noul: 0.5 },
                source_grounded_delta: { type: 'noul', noul: 0.5 },
                summary_worthiness: { type: 'noul', noul: summaryWorthiness },
              },
            }),
            { status: 200 },
          ),
      });
    assert.equal((await run('no_durable_change', 0.7499)).route, 'terra');
    assert.equal((await run('no_durable_change', 0.75)).route, 'skip_terra');
    assert.equal((await run('no_durable_change', 0.75, 0.2001)).route, 'terra');
    assert.equal((await run('no_durable_change', 0.75, 0.2)).route, 'skip_terra');
    assert.equal((await run('durable_change', 0.9)).route, 'terra');
    assert.equal((await run('uncertain', 0.95)).route, 'terra');
  });
});

test('out-of-range Choice probabilities are malformed and fail open only with raw evidence', async () => {
  await withEvidence(async (path) => {
    const result = await evaluateRelationshipSemanticGate({
      currentTurns: [turn(0), turn(1), turn(2), turn(3)],
      sourceHash: 'a'.repeat(64),
      previousHash: 'b'.repeat(64),
      userId: 'user-1',
      apiKey: 'test-key',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            model: 'jev-1.13.0',
            answers: {
              relationship_delta: {
                type: 'choice',
                choice: 'no_durable_change',
                probabilities: { durable_change: 0, no_durable_change: 1.01, uncertain: 0 },
              },
              one_sided_stance: { type: 'noul', noul: 0.5 },
              mutual_consent_or_commitment: { type: 'noul', noul: 0.5 },
              source_grounded_delta: { type: 'noul', noul: 0.5 },
              summary_worthiness: { type: 'noul', noul: 0.1 },
            },
          }),
          { status: 200 },
        ),
    });
    assert.equal(result.errorKind, 'malformed');
    assert.equal(result.route, 'terra');
    const response = JSON.parse((await readFile(path, 'utf8')).trim().split('\n')[1]!);
    assert.match(response.output.rawOutput, /1\.01/);
    assert.equal(response.output.gateDecision, 'provider_error_fallback');
  });
});

test('provider evidence is optional in the runtime path; malformed responses still fall back', async () => {
  let calls = 0;
  const missing = await evaluateRelationshipSemanticGate({
    currentTurns: [turn(0), turn(1), turn(2), turn(3)],
    sourceHash: 'a'.repeat(64),
    previousHash: 'b'.repeat(64),
    userId: 'user-1',
    apiKey: 'test-key',
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ model: 'jev-1.13.0', answers: validAnswers('durable_change') }));
    },
  });
  assert.equal(missing.decision, 'candidate');
  assert.equal(calls, 1);
  await withEvidence(async () => {
    const malformed = await evaluateRelationshipSemanticGate({
      currentTurns: [turn(0), turn(1), turn(2), turn(3)],
      sourceHash: 'a'.repeat(64),
      previousHash: 'b'.repeat(64),
      userId: 'user-1',
      apiKey: 'test-key',
      fetchImpl: async () => new Response('{not-json', { status: 200 }),
    });
    assert.equal(malformed.decision, 'error');
    assert.equal(malformed.route, 'terra');
  });
});

test('missing factual Jev credential is explicit and makes no request', async () => {
  const configured = process.env.TYPESAFE_API_KEY;
  delete process.env.TYPESAFE_API_KEY;
  let calls = 0;
  try {
    await withEvidence(async () => {
      const result = await evaluateRelationshipSemanticGate({
        currentTurns: [turn(0), turn(1), turn(2), turn(3)],
        sourceHash: 'a'.repeat(64),
        previousHash: 'b'.repeat(64),
        userId: 'user-1',
        fetchImpl: async () => {
          calls += 1;
          return new Response('{}');
        },
      });
      assert.equal(result.errorKind, 'configuration');
      assert.match(result.error ?? '', /TYPESAFE_API_KEY/);
      assert.equal(calls, 0);
    });
  } finally {
    if (configured === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = configured;
  }
});

test('production relationship gate runs without an evidence path or provider-evidence context', async () => {
  const previous = process.env.RELATIONSHIP_SEMANTIC_GATE_EVIDENCE_FILE;
  const key = process.env.TYPESAFE_API_KEY;
  delete process.env.RELATIONSHIP_SEMANTIC_GATE_EVIDENCE_FILE;
  process.env.TYPESAFE_API_KEY = 'registered-factual-jev-key';
  try {
    let calls = 0;
    const result = await evaluateRelationshipSemanticGate({
      currentTurns: [turn(0), turn(1), turn(2), turn(3)],
      sourceHash: 'a'.repeat(64),
      previousHash: 'b'.repeat(64),
      userId: 'user-1',
      fetchImpl: async (url, init) => {
        calls += 1;
        assert.equal(url, 'https://api.typesafe.ai/v1/systemone');
        assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer registered-factual-jev-key');
        return new Response(JSON.stringify({ model: 'jev-1.13.0', answers: validAnswers('durable_change') }));
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.decision, 'candidate');
    assert.equal(result.errorKind, undefined);
  } finally {
    if (previous === undefined) delete process.env.RELATIONSHIP_SEMANTIC_GATE_EVIDENCE_FILE;
    else process.env.RELATIONSHIP_SEMANTIC_GATE_EVIDENCE_FILE = previous;
    if (key === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = key;
  }
});

test('provider HTTP and network errors are durably recorded before generator fallback', async () => {
  await withEvidence(async (path) => {
    let httpCalls = 0;
    let networkCalls = 0;
    const httpError = await evaluateRelationshipSemanticGate({
      currentTurns: [turn(0), turn(1), turn(2), turn(3)],
      sourceHash: 'a'.repeat(64),
      previousHash: 'b'.repeat(64),
      userId: 'user-1',
      apiKey: 'test-key',
      fetchImpl: async () => {
        httpCalls += 1;
        return new Response(JSON.stringify({ error: 'upstream' }), { status: 503 });
      },
    });
    assert.equal(httpError.decision, 'error');
    assert.equal(httpError.route, 'terra');
    const networkError = await evaluateRelationshipSemanticGate({
      currentTurns: [turn(0), turn(1), turn(2), turn(3)],
      sourceHash: 'c'.repeat(64),
      previousHash: 'd'.repeat(64),
      userId: 'user-1',
      apiKey: 'test-key',
      fetchImpl: async () => {
        networkCalls += 1;
        throw new Error('network down');
      },
    });
    assert.equal(networkError.decision, 'error');
    assert.equal(httpCalls, 1, 'HTTP errors fall back without retrying Jev');
    assert.equal(networkCalls, 1, 'network errors fall back without retrying Jev');
    const lines = (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const responses = lines.filter((line) => line.type === 'response');
    assert.equal(responses.length, 2);
    assert.equal(responses[0].output.cost, null);
    assert.equal(responses[0].output.usage, null);
    assert.match(responses[0].output.rawOutput, /upstream/);
    assert.match(responses[1].output.rawError, /network down/);
  });
});

test('evidence sink failure aborts instead of becoming a provider fallback', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relationship-gate-failure-'));
  try {
    await assert.rejects(
      () =>
        withProviderEvidence({ path: directory, runId: 'run-1', purpose: 'relationship-semantic-gate' }, () =>
          evaluateRelationshipSemanticGate({
            currentTurns: [turn(0), turn(1), turn(2), turn(3)],
            sourceHash: 'a'.repeat(64),
            previousHash: 'b'.repeat(64),
            userId: 'user-1',
            apiKey: 'test-key',
            fetchImpl: async () => new Response('{}', { status: 200 }),
          }),
        ),
      /Provider evidence persistence failed/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
