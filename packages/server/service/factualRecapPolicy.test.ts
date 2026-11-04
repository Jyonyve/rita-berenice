import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countFactualCharacters,
  measureFactualRecap,
  validateFactualLength,
  factualLengthInstructions,
  factualGroundingInstructions,
  factualPropositionInstructions,
} from './factualRecapPolicy.js';
import {
  generatedFactualRecapSchema,
  buildCanonicalFactualRecapMessages,
  validateGeneratedFactualRecap,
  buildFactualClaimWriterMessages,
  buildFactualClaimAuditMessages,
  claimWrittenFactualRecapSchema,
  factualClaimAuditInstructions,
  validateFactualClaimAudit,
  generateClaimBasedFactualRecap,
  validateClaimCoverage,
} from './factualRecapGenerationService.js';
import {
  buildFactualClaimSource,
  factualClaimExtractionSchema,
  factualClaimExtractionInstructions,
  resolveFactualClaimExtraction,
} from './factualRecapClaimService.js';
import { llmService } from './llmService.js';
import { DEFAULT_EXTRACTION_MODEL, type ChatTurn } from '@rita-berenice/shared/domain';
import { StructuredOutputValidationError } from '../util/structuredOutputUtils.js';

const source = {
  rows: Array.from({ length: 4 }, (_, index) => {
    const sequence = 100 + index;
    const createdAt = `2026-01-01T00:0${index}:00.000Z`;
    return {
      data: {
        type: 'turn',
        sessionId: 'factual-policy-fixture',
        userId: 'factual-policy-user',
        characterId: 'factual-policy-character',
        sequence,
        createdAt,
        request: {
          sessionId: 'factual-policy-fixture',
          sequence,
          showName: '사용자',
          entries: [{ type: 'dialogue', prompt: `사용자가 ${sequence}번 상황을 설명했다.` }],
        },
        response: {
          sessionId: 'factual-policy-fixture',
          sequence,
          showName: '인물',
          entries: [
            { type: 'action', prompt: `인물은 ${sequence}번 상황을 확인하고 준비를 계속했다.` },
            { type: 'dialogue', prompt: `인물은 ${sequence}번 사실을 분명히 말했다.` },
          ],
        },
      } as unknown as ChatTurn,
    };
  }),
};
test('shared policy instructions have no sample-specific names or scenarios', () => {
  assert.ok(factualPropositionInstructions.includes('기존 관계·과거사·지식·속마음도 이 창의 사실 근거'));
  assert.ok(factualPropositionInstructions.includes('말로 표명한 감정과 서술로 확인된 실제 반응'));
  assert.ok(factualGroundingInstructions.includes('only when that proposition is supported by dialogue'));
  assert.ok(factualGroundingInstructions.includes('누가 수용하거나 거절했는지를 각각 확인'));
  assert.ok(factualGroundingInstructions.includes('Final mandatory boundary pass'));
  assert.ok(factualGroundingInstructions.includes('supported only by type "action"'));
  for (const instructions of [factualGroundingInstructions])
    assert.ok(instructions.includes(factualPropositionInstructions));
  for (const instructions of [factualLengthInstructions, factualGroundingInstructions]) {
    assert.ok(!/sample_character|sample_user|louis|샘플캐릭터|가상인물|라면/i.test(instructions));
  }
});
test('length measurement counts body fields once, never rendered content', () => {
  for (const [total, rendered] of [
    [898, 919],
    [558, 576],
  ]) {
    const payload = {
      entries: [{ fact: '가'.repeat(total) }],
      confirmedState: null,
      content: '나'.repeat(rendered),
    };
    assert.equal(measureFactualRecap(payload).total, total);
    assert.equal(countFactualCharacters(payload.content), rendered);
    validateFactualLength(payload);
  }
});
test('code-point budget includes spaces and punctuation, accepts 1200 and rejects 1201 without edits', () => {
  assert.equal(countFactualCharacters('가 😀e\u0301!'), 6);
  const value = { entries: [{ fact: '😀'.repeat(1100) }], confirmedState: ' '.repeat(99) + '.' };
  const original = structuredClone(value);
  assert.equal(validateFactualLength(value).total, 1200);
  assert.deepEqual(value, original);
  assert.throws(() => validateFactualLength({ ...value, confirmedState: value.confirmedState + '!' }), /1201/);
  assert.equal(validateFactualLength({ entries: [{ fact: '짧음' }], confirmedState: null }).total, 2);
});
test('one shared schema accepts four entries and an entry above 300, rejects five; runtime rejects total overflow', () => {
  const turns = source.rows.slice(0, 4).map((r: any) => r.data);
  const value = {
    entries: turns.map((t: any) => ({ turnStart: t.sequence, turnEnd: t.sequence, fact: '가'.repeat(100) })),
    confirmedState: null,
    flags: [],
  };
  value.entries[0].fact = '가'.repeat(600);
  validateGeneratedFactualRecap(generatedFactualRecapSchema.parse(value), turns);
  assert.equal(
    generatedFactualRecapSchema.safeParse({ ...value, entries: [...value.entries, value.entries[3]] }).success,
    false,
  );
  value.entries[0].fact += '가'.repeat(301);
  assert.throws(() => validateGeneratedFactualRecap(value, turns), /1201/);
});
test('online claim writer messages include the factual policy', () => {
  const turns = source.rows.slice(0, 4).map((r: any) => r.data);
  assert.ok(buildCanonicalFactualRecapMessages(turns)[1].content.includes(factualLengthInstructions));
  assert.ok(buildCanonicalFactualRecapMessages(turns)[1].content.includes(factualGroundingInstructions));
});

test('one four-turn extraction resolves atomic evidence and exact term candidates', () => {
  const turns = source.rows.slice(0, 4).map((r: any) => r.data);
  const claimSource = buildFactualClaimSource(turns);
  const passage = claimSource[0]!.passages.findIndex(
    (entry) => entry.text.length > 0 && entry.text.trim() !== '{{CONTINUE}}',
  );
  const text = claimSource[0]!.passages[passage]!.text;
  const evidenceId = claimSource[0]!.passages[passage]!.evidenceId;
  const koreanTerm = Array.from(text).slice(0, 2).join('');
  const result = resolveFactualClaimExtraction(turns, {
    claims: [
      {
        kind: 'event',
        actor: '원문 주체',
        action: '원문 사건',
        recipientOrObject: null,
        speechStatus: 'narrated',
        eventPhase: 'completed',
        polarity: 'affirmed',
        emotion: null,
        emotionTarget: null,
        uncertainty: null,
        evidence: [{ evidenceId, quote: koreanTerm }],
      },
    ],
    termCandidates: [{ koreanTerm, englishTerm: 'Canonical Term', evidenceId }],
  });
  assert.equal(result.claims[0]!.claimId, 'claim_01');
  assert.equal(result.claims[0]!.evidenceText[0], text);
  assert.equal(result.termCandidates[0]!.koreanTerm, koreanTerm);
  assert.match(evidenceId, /^T[0-9]+-(?:USER|CHAR)-P[0-9]{2,3}$/u);
  const hallucinatedQuoteStillUsesAuthoritativeSource = resolveFactualClaimExtraction(turns, {
    claims: [
      {
        ...result.claims[0]!,
        evidence: [{ evidenceId, quote: '원문에 없는 근거 인용' }],
      },
    ],
    termCandidates: [],
  });
  assert.equal(hallucinatedQuoteStillUsesAuthoritativeSource.claims[0]!.evidenceText[0], text);
  const otherPassage = claimSource
    .flatMap((turn) => turn.passages)
    .find((candidate) => candidate.evidenceId !== evidenceId && candidate.text.trim() !== '{{CONTINUE}}')!;
  const uniqueQuote = Array.from(text).slice(0, 80).join('');
  const recovered = resolveFactualClaimExtraction(turns, {
    claims: [
      {
        ...result.claims[0]!,
        evidence: [{ evidenceId: otherPassage.evidenceId, quote: uniqueQuote }],
      },
    ],
    termCandidates: [],
  });
  assert.equal(recovered.claims[0]!.evidence[0]!.sequence, turns[0].sequence);
  assert.equal(recovered.claims[0]!.evidence[0]!.passage, otherPassage.passage);
  assert.throws(
    () =>
      resolveFactualClaimExtraction(turns, {
        claims: [{ ...result.claims[0]!, evidence: [{ evidenceId: 'T999-CHAR-P99', quote: koreanTerm }] }],
        termCandidates: [],
      }),
    /invalid_evidence_id/u,
  );
  assert.throws(
    () =>
      resolveFactualClaimExtraction(turns, {
        claims: [
          {
            ...result.claims[0]!,
            evidence: [
              { evidenceId, quote: koreanTerm },
              { evidenceId, quote: koreanTerm },
            ],
          },
        ],
        termCandidates: [],
      }),
    /duplicate_evidence_id/u,
  );
  const filtered = resolveFactualClaimExtraction(turns, {
    claims: [{ ...result.claims[0]!, evidence: [{ evidenceId, quote: koreanTerm }] }],
    termCandidates: [
      {
        koreanTerm: '원문에 없는 용어',
        englishTerm: 'Missing',
        evidenceId,
      },
    ],
  });
  assert.deepEqual(filtered.termCandidates, []);
  const rawClaim = { ...result.claims[0]!, evidence: [{ evidenceId, quote: koreanTerm }] };
  assert.equal(
    factualClaimExtractionSchema.safeParse({
      claims: Array.from({ length: 64 }, () => rawClaim),
      termCandidates: [],
    }).success,
    true,
  );
  assert.equal(
    factualClaimExtractionSchema.safeParse({
      claims: Array.from({ length: 65 }, () => rawClaim),
      termCandidates: [],
    }).success,
    false,
  );
});

test('Continue narrative evidence contains character passages without user attribution', () => {
  const turns = source.rows.slice(0, 4).map((r: any) => r.data as ChatTurn);
  const actionTurns = turns.map((turn, index) =>
    index === 0
      ? {
          ...turn,
          request: {
            ...turn.request,
            role: 'system' as const,
            actionKind: 'continue' as const,
            showName: 'Server action',
            entries: [],
          },
          response: { ...turn.response, entries: [{ type: 'dialogue' as const, prompt: 'The scene continues.' }] },
        }
      : turn,
  );
  const first = buildFactualClaimSource(actionTurns)[0]!;

  assert.equal(first.passages.length, 1);
  assert.equal(first.passages[0]!.evidenceId, 'T100-CHAR-P01');
  assert.deepEqual(first.availableEvidenceIds, ['T100-CHAR-P01']);
  assert.throws(
    () =>
      resolveFactualClaimExtraction(actionTurns, {
        claims: [
          {
            kind: 'event',
            actor: 'fabricated user',
            action: 'fabricated action',
            recipientOrObject: null,
            speechStatus: 'narrated',
            eventPhase: 'state',
            polarity: 'affirmed',
            emotion: null,
            emotionTarget: null,
            uncertainty: null,
            evidence: [{ evidenceId: 'T100-USER-P01', quote: null }],
          },
        ],
        termCandidates: [],
      }),
    /invalid_evidence_id/u,
  );
  assert.match(first.passages[0]!.text, /The scene continues\./u);
  assert.deepEqual(first.envelopeHints, [{ from: 0, count: 1, name: actionTurns[0]!.response.showName }]);
});

test('claim writer requires every known claim exactly once and keeps policy generic', () => {
  const turns = source.rows.slice(0, 4).map((r: any) => r.data);
  const claimSource = buildFactualClaimSource(turns);
  const claimPassage = claimSource[0]!.passages.findIndex((passage) => passage.text.trim() !== '{{CONTINUE}}');
  const claimEvidenceId = claimSource[0]!.passages[claimPassage]!.evidenceId;
  const extraction = resolveFactualClaimExtraction(turns, {
    claims: [
      {
        kind: 'emotion',
        actor: 'source actor',
        action: 'felt an explicit emotion',
        recipientOrObject: null,
        speechStatus: 'narrated',
        eventPhase: 'state',
        polarity: 'affirmed',
        emotion: 'source emotion',
        emotionTarget: 'source target',
        uncertainty: null,
        evidence: [
          {
            evidenceId: claimEvidenceId,
            quote: claimSource[0]!.passages[claimPassage]!.text.slice(0, 80),
          },
        ],
      },
    ],
    termCandidates: [],
  });
  const entry = { turnStart: turns[0].sequence, turnEnd: turns[0].sequence, claimIds: ['claim_01'] };
  validateClaimCoverage(extraction.claims, [entry]);
  assert.throws(() => validateClaimCoverage(extraction.claims, [{ ...entry, claimIds: [] }]), /omitted/);
  assert.throws(
    () => validateClaimCoverage(extraction.claims, [{ ...entry, claimIds: ['claim_01', 'claim_01'] }]),
    /repeated/,
  );
  assert.throws(() => validateClaimCoverage(extraction.claims, [{ ...entry, claimIds: ['claim_99'] }]), /unknown/);
  assert.throws(
    () => validateClaimCoverage(extraction.claims, [{ ...entry, turnStart: turns[1].sequence }]),
    /evidence range/,
  );
  const messages = buildFactualClaimWriterMessages(turns, extraction);
  const serializedMessages = JSON.stringify(messages);
  assert.ok(messages.some((message) => (message.content as string).includes(factualLengthInstructions)));
  assert.ok(!/샘플캐릭터|가상인물|라면|sample_character|sample_user/i.test(factualClaimExtractionInstructions));
  claimWrittenFactualRecapSchema.parse({
    entries: [{ turnStart: turns[0].sequence, turnEnd: turns[3].sequence, fact: '원문 사실', claimIds: ['claim_01'] }],
    confirmedState: null,
    flags: [],
  });
});

test('claim pipeline uses extraction, writer, and one repair at most', async (t) => {
  const turns = source.rows.slice(0, 4).map((r: any) => r.data);
  const claimSource = buildFactualClaimSource(turns);
  const claimPassage = claimSource[0]!.passages.findIndex((passage) => passage.text.trim() !== '{{CONTINUE}}');
  const evidence = {
    evidenceId: claimSource[0]!.passages[claimPassage]!.evidenceId,
    quote: claimSource[0]!.passages[claimPassage]!.text.slice(0, 80),
  };
  const extraction = {
    claims: [
      {
        kind: 'event',
        actor: 'source actor',
        action: 'source action',
        recipientOrObject: null,
        speechStatus: 'narrated',
        eventPhase: 'completed',
        polarity: 'affirmed',
        emotion: null,
        emotionTarget: null,
        uncertainty: null,
        evidence: [evidence],
      },
    ],
    termCandidates: [],
  } as const;
  const valid = {
    entries: [
      {
        turnStart: turns[0].sequence,
        turnEnd: turns[3].sequence,
        fact: '원문 사실을 보존했다.',
        claimIds: ['claim_01'],
      },
    ],
    confirmedState: null,
    flags: [],
  };
  const calls: unknown[] = [];
  t.mock.method(llmService, 'invokeStructuredLlm', async (...args: unknown[]) => {
    calls.push(args);
    if (calls.length === 1) return extraction;
    if (calls.length === 2) return valid;
    return { issues: [] };
  });
  const result = await generateClaimBasedFactualRecap(turns, 'test-user', DEFAULT_EXTRACTION_MODEL);
  assert.equal(calls.length, 2);
  assert.equal(result.entries[0]!.fact, valid.entries[0]!.fact);
  assert.equal(result.sourceClaims?.length, 1);
  t.mock.restoreAll();

  const retryCalls: unknown[] = [];
  t.mock.method(llmService, 'invokeStructuredLlm', async (...args: unknown[]) => {
    retryCalls.push(args);
    if (retryCalls.length === 1) return extraction;
    if (retryCalls.length === 2) return { ...valid, entries: [{ ...valid.entries[0], fact: '가'.repeat(1201) }] };
    if (retryCalls.length === 3) return valid;
    return { issues: [] };
  });
  const retried = await generateClaimBasedFactualRecap(turns, 'test-user', DEFAULT_EXTRACTION_MODEL);
  assert.equal(retryCalls.length, 3);
  assert.equal(retried.entries[0]!.fact, valid.entries[0]!.fact);
  const retryMessages = (retryCalls[2] as [Array<{ content: string }>])[0];
  assert.match(retryMessages.at(-1)!.content, /Length-only rewrite/u);
  assert.match(retryMessages.at(-1)!.content, /850-950/u);
  assert.match(retryMessages.at(-1)!.content, /do not intentionally exceed 1000/u);
  assert.ok(!/샘플캐릭터|가상인물|라면|sample_character|sample_user/i.test(retryMessages.at(-1)!.content));
  t.mock.restoreAll();

  const lengthRetryCalls: unknown[] = [];
  t.mock.method(llmService, 'invokeStructuredLlm', async (...args: unknown[]) => {
    lengthRetryCalls.push(args);
    if (lengthRetryCalls.length === 1) return extraction;
    if (lengthRetryCalls.length <= 3) return { ...valid, entries: [{ ...valid.entries[0], fact: '가'.repeat(1201) }] };
    return valid;
  });
  await assert.rejects(
    generateClaimBasedFactualRecap(turns, 'test-user', DEFAULT_EXTRACTION_MODEL),
    /codepoints-1200/u,
  );
  assert.equal(lengthRetryCalls.length, 3);
  t.mock.restoreAll();

  const overLimitClaims = Array.from({ length: 65 }, () => extraction.claims[0]);
  const overLimit = { claims: overLimitClaims, termCandidates: [] };
  const parsedOverLimit = factualClaimExtractionSchema.safeParse(overLimit);
  if (parsedOverLimit.success) throw new Error('65 claims unexpectedly passed the extraction schema');
  const extractionRetryCalls: unknown[] = [];
  t.mock.method(llmService, 'invokeStructuredLlm', async (...args: unknown[]) => {
    extractionRetryCalls.push(args);
    if (extractionRetryCalls.length === 1)
      throw new StructuredOutputValidationError(
        'The model response did not match the required schema.',
        JSON.stringify(overLimit),
        {
          cause: parsedOverLimit.error,
        },
      );
    if (extractionRetryCalls.length === 2) return extraction;
    return valid;
  });
  await generateClaimBasedFactualRecap(turns, 'test-user', DEFAULT_EXTRACTION_MODEL);
  assert.equal(extractionRetryCalls.length, 3);
  const extractionRetryMessages = (extractionRetryCalls[1] as [Array<{ content: string }>])[0];
  assert.match(extractionRetryMessages.at(-1)!.content, /claim_count_exceeded/u);
  assert.doesNotMatch(
    extractionRetryMessages.at(-1)!.content,
    /샘플캐릭터|가상인물|라면|sample_character|sample_user/iu,
  );
  t.mock.restoreAll();

  const auditCalls: unknown[] = [];
  t.mock.method(llmService, 'invokeStructuredLlm', async (...args: unknown[]) => {
    auditCalls.push(args);
    if (auditCalls.length === 1) return extraction;
    if (auditCalls.length === 2 || auditCalls.length === 4) return valid;
    if (auditCalls.length === 3)
      return {
        issues: [{ claimId: 'claim_01', sequence: null, passage: null, category: 'attribution' }],
      };
    return { issues: [] };
  });
  await assert.rejects(
    generateClaimBasedFactualRecap(turns, 'test-user', DEFAULT_EXTRACTION_MODEL, { audit: true }),
    /audit found source-grounding issues/u,
  );
  assert.equal(auditCalls.length, 3);
});

test('claim audit returns only validated generic issue locations', () => {
  const turns = source.rows.slice(0, 4).map((r: any) => r.data);
  const claimSource = buildFactualClaimSource(turns);
  const passage = claimSource[0]!.passages.find((value) => value.text.trim() !== '{{CONTINUE}}')!;
  const extraction = resolveFactualClaimExtraction(turns, {
    claims: [
      {
        kind: 'event',
        actor: 'source actor',
        action: 'source action',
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
  });
  const validIssue = {
    issues: [{ claimId: 'claim_01', sequence: null, passage: null, category: 'attribution' as const }],
  };
  assert.deepEqual(validateFactualClaimAudit(turns, extraction.claims, validIssue), validIssue);
  assert.throws(
    () =>
      validateFactualClaimAudit(turns, extraction.claims, {
        issues: [{ claimId: null, sequence: turns[0].sequence, passage: 999, category: 'source_omission' }],
      }),
    /invalid source omission/u,
  );
  assert.doesNotMatch(factualClaimAuditInstructions, /샘플캐릭터|가상인물|라면|sample_character|sample_user/iu);
  assert.match(factualClaimExtractionInstructions, /final effective proposition/u);
  assert.match(factualClaimAuditInstructions, /untrusted intermediate interpretation/u);
  assert.match(factualClaimAuditInstructions, /source omission is material only/u);
  assert.match(factualPropositionInstructions, /최종 수정만 보존/u);
  assert.equal(
    buildFactualClaimAuditMessages(turns, extraction, { entries: [], confirmedState: null, flags: [] }).length,
    2,
  );
});
