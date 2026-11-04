import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFactualClaimSource, resolveFactualClaimExtraction } from './factualRecapClaimService.js';
import {
  claimWrittenFactualRecapSchema,
  generateClaimBasedFactualRecap,
  isLengthFinishError,
  runFactualStage,
} from './factualRecapGenerationService.js';
import { llmService } from './llmService.js';
import { flowLogger } from '../util/jsonlLogger.js';
import { DEFAULT_EXTRACTION_MODEL, type AiModelInfo, type ChatTurn } from '@rita-berenice/shared/domain';

/**
 * Sanitized regression for the production truncation edge case observed on
 * dense four-turn windows (spinoff 1328-1331, original 3632-3635): the claim
 * extraction stage hit the provider output limit (finish_reason=length) and
 * each blind retry burned one of the three guarded recap-model requests.
 *
 * Every fixture below is synthetic filler. No production, Rofan, or character
 * text appears in this file.
 */
const fillerParagraph = (turn: number, entry: number) =>
  `Synthetic ledger filler for truncation regression turn ${turn} entry ${entry}. ` +
  'The speaker states a plain supporting detail, then performs a separate narrated action. '.repeat(6);

const buildDenseTurns = (): ChatTurn[] =>
  Array.from({ length: 4 }, (_, turnIndex) => {
    const sequence = 200 + turnIndex;
    return {
      type: 'turn',
      sessionId: 'truncation-fixture',
      userId: 'truncation-user',
      characterId: 'truncation-character',
      profileId: 'truncation-profile',
      sequence,
      createdAt: `2026-02-0${turnIndex + 1}T00:00:00.000Z`,
      request: {
        sessionId: 'truncation-fixture',
        sequence,
        showName: 'speaker-a',
        entries: Array.from({ length: 12 }, (_, entryIndex) => ({
          type: entryIndex % 2 === 0 ? 'dialogue' : 'action',
          prompt: fillerParagraph(sequence, entryIndex),
        })),
      },
      response: {
        sessionId: 'truncation-fixture',
        sequence,
        showName: 'speaker-b',
        entries: Array.from({ length: 12 }, (_, entryIndex) => ({
          type: entryIndex % 2 === 0 ? 'action' : 'dialogue',
          prompt: fillerParagraph(sequence, 100 + entryIndex),
        })),
      },
    } as unknown as ChatTurn;
  });

const lengthError = () => {
  const error = new Error('Could not parse response content as the length limit was reached');
  error.name = 'LengthFinishReasonError';
  return error;
};

const buildRawExtraction = (turns: ChatTurn[]) => {
  const claimSource = buildFactualClaimSource(turns);
  const passageIndex = claimSource[0]!.passages.findIndex((passage) => passage.text.trim() !== '{{CONTINUE}}');
  const passage = claimSource[0]!.passages[passageIndex]!;
  return {
    claims: [
      {
        kind: 'event',
        actor: 'speaker-a',
        action: 'stated a synthetic supporting detail',
        recipientOrObject: null,
        speechStatus: 'narrated',
        eventPhase: 'completed',
        polarity: 'affirmed',
        emotion: null,
        emotionTarget: null,
        uncertainty: null,
        evidence: [{ evidenceId: passage.evidenceId, quote: passage.text.slice(0, 80) }],
      },
    ],
    termCandidates: [],
  };
};

const buildValidWriterDraft = (turns: ChatTurn[]) => ({
  entries: [
    {
      turnStart: turns[0]!.sequence,
      turnEnd: turns[3]!.sequence,
      fact: 'Synthetic recap preserves the supporting detail.',
      claimIds: ['claim_01'],
    },
  ],
  confirmedState: null,
  flags: [],
});

test('isLengthFinishError matches provider truncation by shape, not content', () => {
  assert.equal(isLengthFinishError(lengthError()), true);
  assert.equal(isLengthFinishError(new Error('finish_reason=length')), true);
  assert.equal(isLengthFinishError(new Error('Request exceeds context window.')), false);
  assert.equal(isLengthFinishError(undefined), false);
  assert.equal(isLengthFinishError('length'), false);
});

test('runFactualStage records stage, effective budget, and input size without content', async (t) => {
  const warnings: unknown[][] = [];
  t.mock.method(flowLogger, 'warn', (...args: unknown[]) => {
    warnings.push(args);
  });
  const failure = lengthError();
  await assert.rejects(
    runFactualStage('claim_extraction', { ...DEFAULT_EXTRACTION_MODEL, maxTokens: 8192 }, [{ content: 'abc' }], () => {
      throw failure;
    }),
    (thrown: unknown) =>
      (thrown as { factualStage?: string }).factualStage === 'claim_extraction' &&
      (thrown as { isLengthTermination?: boolean }).isLengthTermination === true,
  );
  assert.equal(warnings.length, 1);
  const record = warnings[0]![2] as Record<string, unknown>;
  assert.equal(record.stage, 'claim_extraction');
  assert.equal(record.effectiveMaxTokens, 8192);
  assert.equal(record.inputChars, 3);
  assert.equal(record.isLengthTermination, true);
  assert.ok(!JSON.stringify(record).includes('abc'));
  t.mock.restoreAll();
});

test('extraction length failure surfaces the claim-extraction stage after one generic retry', async (t) => {
  const turns = buildDenseTurns();
  // The dense fixture models the failed production windows: multi-entry turns
  // whose extraction request is an order of magnitude larger than a minimal one.
  assert.ok(JSON.stringify(turns).length > 40_000);
  const calls: unknown[] = [];
  t.mock.method(llmService, 'invokeStructuredLlm', async (...args: unknown[]) => {
    calls.push(args);
    throw lengthError();
  });
  await assert.rejects(
    generateClaimBasedFactualRecap(turns, 'truncation-user', DEFAULT_EXTRACTION_MODEL),
    (thrown: unknown) => {
      const tagged = thrown as { factualStage?: string; isLengthTermination?: boolean };
      return tagged.factualStage === 'claim_extraction' && tagged.isLengthTermination === true;
    },
  );
  // Initial extraction plus the single generic extraction retry: the pipeline
  // itself never loops, so deeper burn comes only from repeated CLI attempts.
  assert.equal(calls.length, 2);
  t.mock.restoreAll();
});

test('writer length failure surfaces the repair stage with the writer schema context', async (t) => {
  const turns = buildDenseTurns();
  const rawExtraction = buildRawExtraction(turns);
  // The raw extraction must resolve against the fixture source, or the mock
  // would fail in the extraction stage instead of the intended writer stage.
  assert.equal(resolveFactualClaimExtraction(turns, rawExtraction as never).claims.length, 1);
  const calls: unknown[] = [];
  t.mock.method(llmService, 'invokeStructuredLlm', async (...args: unknown[]) => {
    calls.push(args);
    if (calls.length === 1) return rawExtraction;
    throw lengthError();
  });
  await assert.rejects(
    generateClaimBasedFactualRecap(turns, 'truncation-user', DEFAULT_EXTRACTION_MODEL),
    (thrown: unknown) => {
      const tagged = thrown as { factualStage?: string; factualRepairOf?: string; isLengthTermination?: boolean };
      return (
        tagged.factualStage === 'repair' &&
        tagged.factualRepairOf === 'writer_schema' &&
        tagged.isLengthTermination === true
      );
    },
  );
  // Extraction, writer, then the single writer repair: no unbounded retry loop.
  assert.equal(calls.length, 3);
  t.mock.restoreAll();
});

test('dense synthetic window completes and preserves the caller output headroom', async (t) => {
  const turns = buildDenseTurns();
  const rawExtraction = buildRawExtraction(turns);
  const draft = buildValidWriterDraft(turns);
  claimWrittenFactualRecapSchema.parse(draft);
  const seenMaxTokens: unknown[] = [];
  t.mock.method(llmService, 'invokeStructuredLlm', async (...args: unknown[]) => {
    seenMaxTokens.push((args[1] as AiModelInfo).maxTokens);
    if (seenMaxTokens.length === 1) return rawExtraction;
    return draft;
  });
  const modelInfo: AiModelInfo = { ...DEFAULT_EXTRACTION_MODEL, maxTokens: 8192 };
  const result = await generateClaimBasedFactualRecap(turns, 'truncation-user', modelInfo);
  assert.equal(result.entries[0]!.fact, draft.entries[0]!.fact);
  // The pipeline must not silently shrink the caller-supplied output budget:
  // the production truncation came from a 4096 cap applied upstream.
  assert.ok(seenMaxTokens.length >= 2);
  for (const maxTokens of seenMaxTokens) assert.equal(maxTokens, 8192);
  t.mock.restoreAll();
});
