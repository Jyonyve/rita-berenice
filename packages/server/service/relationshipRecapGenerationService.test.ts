import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RELATIONSHIP_RECAP_MODEL, type ChatTurn } from '@rita-berenice/shared/domain';
import {
  buildRelationshipSnapshotPrompt,
  buildRelationshipRecapInfo,
  generatedRelationshipSnapshotSchema,
  generatedRelationshipSnapshotV3Schema,
  renderRelationshipSnapshotV3,
  hashRelationshipSnapshot,
  assertRelationshipSnapshotV4Predecessor,
  generateRelationshipSnapshot,
  renderRelationshipSnapshot,
  validateGeneratedRelationshipSnapshot,
} from './relationshipRecapGenerationService.js';
import { llmService } from './llmService.js';
import { withProviderEvidence } from './providerEvidence.js';

const buildTurns = (count = 4): ChatTurn[] =>
  Array.from({ length: count }, (_, index) => {
    const sequence = index;
    return {
      type: 'turn',
      sessionId: 'relationship-prompt-fixture',
      userId: 'relationship-prompt-user',
      characterId: 'relationship-prompt-character',
      profileId: 'relationship-prompt-profile',
      sequence,
      createdAt: `2026-01-01T00:0${index}:00.000Z`,
      request: {
        sessionId: 'relationship-prompt-fixture',
        sequence,
        showName: '사용자',
        entries: [{ type: 'dialogue', prompt: `사용자가 ${sequence}번 상황을 말했다.` }],
      },
      response: {
        sessionId: 'relationship-prompt-fixture',
        sequence,
        showName: '인물',
        entries: [
          { type: 'action', prompt: `인물은 ${sequence}번 상황을 확인했다.` },
          { type: 'dialogue', prompt: `인물은 ${sequence}번 사실을 말했다.` },
        ],
      },
    } as unknown as ChatTurn;
  });

test('relationship snapshot prompt uses the ordinary user/character source turns', () => {
  const prompt = buildRelationshipSnapshotPrompt(buildTurns());

  assert.match(prompt, /<OriginalSourceTurnsJson>/);
  assert.match(prompt, /<PreviousRelationshipSnapshotJson>/);
  assert.match(prompt, /"showName":"사용자"/);
  assert.match(prompt, /"showName":"인물"/);
  assert.match(prompt, /"sequence":0/);
  assert.match(prompt, /"sequence":3/);
  assert.match(prompt, /describe the shape of this relationship, not to collect every fact about it/);
  assert.match(prompt, /A meaningful shift may be brief, and permanence is not required/);
  assert.match(prompt, /A passing emotion, one flirtatious phrase/);
  assert.match(prompt, /permanence is not required/);
  assert.match(prompt, /a missing predecessor snapshot means there is no recorded baseline/);
  assert.match(prompt, /missing predecessor entry alone does not prove a new relationship change/);
  assert.match(
    prompt,
    /A resolved formal status, newly stated commitment, or recovered commitment is not automatically a relationship change/,
  );
  assert.match(prompt, /model judgments, classification verdicts, permanence claims/);
  assert.match(prompt, /one coherent human-facing account/);
  assert.match(prompt, /Do not pad for length/);
  assert.doesNotMatch(prompt, /1,200-1,500 Korean characters|minimum nor a hard cap/);
  assert.doesNotMatch(prompt, /300-900 Korean characters/);
  assert.match(prompt, /complete, natural Korean sentence with a clear predicate ending/);
  assert.match(prompt, /clear predicate ending in plain declarative ~다 style/);
  assert.match(prompt, /plain declarative ~다 style/);
  assert.match(prompt, /do not use 습니다\/습니까 honorific ending/);
  assert.match(prompt, /Apply the same prose style to a non-null human-readable observation/);
  assert.match(prompt, /remove repeated ideas across fields/);
  assert.match(prompt, /Use the source participants’ actual names naturally; avoid parenthetical system-role labels/);
  assert.match(
    prompt,
    /Do not expose internal field names, outcome enums, source-sequence\/evidence bookkeeping, classification labels, or review\/process language in prose/,
  );
  assert.match(prompt, /This is an interpretive relationship account, not a fact inventory/);
  assert.match(prompt, /how the other appears to understand or be affected by it/);
  assert.match(prompt, /Include both User and Character perspectives when evidence supports both/);
  assert.match(
    prompt,
    /A contextual interpretation of a person’s feelings, motives, expectations, or understanding is allowed/,
  );
  assert.match(prompt, /centered on the current window’s meaningful relationship delta/);
  assert.match(prompt, /do not replay prior window narratives/);
  assert.match(
    prompt,
    /A possible softening of resentment or movement toward forgiveness may be described as an interpretation/,
  );
  assert.match(
    prompt,
    /Ground each psychological interpretation in concrete dialogue, narration, behavior, or a linked reaction/,
  );
  assert.match(prompt, /You may rephrase or combine compatible propositions into clear, connected Korean/);
  assert.match(prompt, /compare each still-valid prior proposition with the updated state/);
  assert.doesNotMatch(prompt, /copy unchanged list items verbatim|reuse its exact text|invent hidden feelings/);
  // The production prompt never emits the former experimental narrative projection markers.
  assert.doesNotMatch(prompt, /envelopeName|sourceLayout|narrative_without_embedded_status/);
});

test('cumulative prompt carries compatible propositions in one field and permits explicit withdrawal', () => {
  const turns = buildTurns();
  turns[0]!.request.entries = [
    {
      type: 'dialogue',
      prompt:
        'I value my colleague and prefer clear communication. I would like a short pause before our next conversation.',
    },
  ];
  const previous = {
    content: JSON.stringify({
      userStance: 'The User values the colleague and prefers clear communication.',
    }),
  } as never;
  const compatiblePrompt = buildRelationshipSnapshotPrompt(turns, previous);

  assert.match(compatiblePrompt, /Every state field may contain multiple independent propositions/);
  assert.match(compatiblePrompt, /merge compatible new source-grounded information alongside it/);
  assert.match(compatiblePrompt, /does not by itself replace or invalidate other clauses/);
  assert.match(compatiblePrompt, /The User values the colleague and prefers clear communication/);
  assert.match(compatiblePrompt, /I would like a short pause before our next conversation/);

  turns[0]!.request.entries = [
    {
      type: 'dialogue',
      prompt: 'I explicitly withdraw my earlier preference for clear communication.',
    },
  ];
  const withdrawalPrompt = buildRelationshipSnapshotPrompt(turns, previous);
  assert.match(withdrawalPrompt, /explicit withdrawal/);
  assert.match(withdrawalPrompt, /I explicitly withdraw my earlier preference for clear communication/);
  // This is an input/prompt contract regression; it does not claim to prove model compliance.
  assert.match(
    withdrawalPrompt,
    /only when the current source explicitly contradicts, withdraws, or supersedes that same proposition/,
  );
});

test('relationship snapshot schema permits a cumulative body over 1,200 characters without an aggregate cap', () => {
  const snapshot = {
    stateChange: 'changed' as const,
    relationshipNarrative: '샘플캐릭터가 가상인물의 반응을 두려워하면서도 먼저 설명해 오해를 줄이려 한다.',
    relationshipStatus: '관계'.repeat(150),
    characterStance: '캐릭터'.repeat(166),
    userStance: '사용자'.repeat(166),
    establishedBoundaries: [],
    activeCommitments: [],
    unresolvedTensions: [],
    interactionNorms: [],
    stablePatterns: [],
    relationshipTrajectory: null,
    recentChanges: ['현재 창의 의미 있는 변화'],
    evidenceSequences: [0],
    observation: null,
    observationEvidenceSequences: [],
    flags: [],
  };

  assert.ok(
    snapshot.relationshipStatus.length +
      snapshot.characterStance.length +
      snapshot.userStance.length +
      snapshot.recentChanges[0]!.length >
      1_200,
  );
  assert.equal(generatedRelationshipSnapshotSchema.parse(snapshot).stateChange, 'changed');
});

test('relationship renderer presents validated fields as connected prose without internal field headings', () => {
  const generated = {
    stateChange: 'changed' as const,
    relationshipNarrative: '샘플캐릭터는 가상인물의 반응을 걱정하면서도 먼저 설명해 오해를 줄이려 한다.',
    relationshipStatus: '두 사람은 서로 다른 선택을 존중하려 노력한다.',
    characterStance: '인물은 사용자의 반응을 걱정하면서도 먼저 설명하려 한다.',
    userStance: '사용자는 인물의 침묵을 거절로 받아들여 대화를 미룬다.',
    establishedBoundaries: ['사용자는 다음 대화 전에 잠시 생각할 시간을 요청했다.'],
    activeCommitments: [],
    unresolvedTensions: [],
    interactionNorms: [],
    stablePatterns: [],
    relationshipTrajectory: null,
    recentChanges: ['인물의 설명은 사용자가 침묵을 무관심으로 해석하는 일을 줄였다.'],
    evidenceSequences: [0],
    observation: null,
    observationEvidenceSequences: [],
    flags: [],
  };
  const rendered = renderRelationshipSnapshot(generated);

  assert.equal(rendered, generated.relationshipNarrative);
  assert.doesNotMatch(rendered, /사용자의 태도|관계 변화/);
  assert.doesNotMatch(rendered, /현재 관계:|캐릭터의 태도:|사용자의 태도:|확정된 경계:|최근 변화:/);
});

test('v4 recap stores one narrative and hashes it with separate structured metadata', () => {
  const turns = buildTurns();
  const generated = generatedRelationshipSnapshotSchema.parse({
    stateChange: 'changed',
    relationshipNarrative: '샘플캐릭터는 가상인물의 침묵을 거절로 오해할까 두려워 먼저 설명한다.',
    relationshipStatus: '두 사람은 서로를 배려한다.',
    characterStance: '샘플캐릭터는 오해를 걱정한다.',
    userStance: '가상인물는 설명을 원한다.',
    establishedBoundaries: [],
    activeCommitments: [],
    unresolvedTensions: [],
    interactionNorms: [],
    stablePatterns: [],
    relationshipTrajectory: null,
    recentChanges: ['샘플캐릭터가 먼저 설명했다.'],
    evidenceSequences: [0],
    observation: null,
    observationEvidenceSequences: [],
    flags: [],
  });
  const recap = buildRelationshipRecapInfo(turns, generated, undefined, 'fixture', '2026-01-01T00:00:00.000Z', [], {
    windowStart: 0,
    windowEnd: 3,
  });
  assert.equal(recap.content, generated.relationshipNarrative);
  assert.equal(recap.relationshipMetadata?.contractVersion, 4);
  assert.notEqual(
    hashRelationshipSnapshot(recap),
    hashRelationshipSnapshot({ ...recap, content: `${recap.content} 수정` }),
  );
  assert.notEqual(
    hashRelationshipSnapshot(recap),
    hashRelationshipSnapshot({
      ...recap,
      relationshipMetadata: { ...recap.relationshipMetadata!, characterStance: '다른 입장' },
    }),
  );
  assert.notEqual(
    hashRelationshipSnapshot(recap),
    hashRelationshipSnapshot({
      ...recap,
      relationshipMetadata: { ...recap.relationshipMetadata!, contractVersion: 3 } as unknown as NonNullable<
        typeof recap.relationshipMetadata
      >,
    }),
  );
  assert.equal(
    generatedRelationshipSnapshotSchema.safeParse(
      Object.fromEntries(Object.entries(generated).filter(([key]) => key !== 'relationshipNarrative')),
    ).success,
    false,
  );
  assert.equal(
    generatedRelationshipSnapshotSchema.safeParse({ ...generated, relationshipNarrative: '' }).success,
    false,
  );
  assert.equal(
    generatedRelationshipSnapshotSchema.safeParse({ ...generated, relationshipNarrative: null }).success,
    false,
  );
  assert.equal(
    generatedRelationshipSnapshotSchema.safeParse({ ...generated, stateChange: 'unchanged' }).success,
    false,
  );
  assert.equal(
    generatedRelationshipSnapshotSchema.safeParse({
      ...generated,
      stateChange: 'unchanged',
      relationshipNarrative: null,
      relationshipStatus: null,
      characterStance: null,
      userStance: null,
      recentChanges: [],
      evidenceSequences: [],
    }).success,
    true,
  );
});

test('v3 audit rendering preserves its historical structured projection', () => {
  const legacy = generatedRelationshipSnapshotV3Schema.parse({
    stateChange: 'changed',
    relationshipStatus: '둘은 가까워졌다.',
    characterStance: null,
    userStance: null,
    establishedBoundaries: [],
    activeCommitments: [],
    unresolvedTensions: [],
    interactionNorms: [],
    stablePatterns: [],
    relationshipTrajectory: null,
    recentChanges: ['서로 마음을 열었다.'],
    evidenceSequences: [0],
    observation: null,
    observationEvidenceSequences: [],
    flags: [],
  });
  assert.equal(renderRelationshipSnapshotV3(legacy), '- 현재 관계: 둘은 가까워졌다.\n- 최근 변화: 서로 마음을 열었다.');
});

test('v4 predecessor validation fails closed for schema-v3 records and accepts v4 lineage', () => {
  const current = buildRelationshipRecapInfo(
    buildTurns(),
    generatedRelationshipSnapshotSchema.parse({
      stateChange: 'changed',
      relationshipNarrative: '두 사람은 서로의 태도를 새롭게 이해하기 시작했다.',
      relationshipStatus: null,
      characterStance: null,
      userStance: null,
      establishedBoundaries: [],
      activeCommitments: [],
      unresolvedTensions: [],
      interactionNorms: [],
      stablePatterns: [],
      relationshipTrajectory: null,
      recentChanges: ['서로의 태도를 새롭게 이해했다.'],
      evidenceSequences: [0],
      observation: null,
      observationEvidenceSequences: [],
      flags: [],
    }),
    undefined,
    'fixture',
    '2026-01-01T00:00:00.000Z',
    [],
    { windowStart: 0, windowEnd: 3 },
  );
  assert.doesNotThrow(() => assertRelationshipSnapshotV4Predecessor(current));
  assert.throws(
    () =>
      assertRelationshipSnapshotV4Predecessor({
        ...current,
        flagList: current.flagList.filter((flag) => flag !== 'relationship_snapshot:v2'),
        relationshipMetadata: undefined,
      }),
    /preserve v3 history and start a fresh v4 candidate chain at window 0-3/,
  );
  const v3Predecessor = {
    ...current,
    content: '- 현재 관계: 기존 관계',
    relationshipMetadata: undefined,
    flagList: ['relationship_snapshot:v1'],
  };
  assert.throws(
    () => assertRelationshipSnapshotV4Predecessor(v3Predecessor),
    /preserve v3 history and start a fresh v4 candidate chain at window 0-3/,
  );
});

test('v4 generation rejects a legacy predecessor before the Jev or generator request', async () => {
  const current = buildRelationshipRecapInfo(
    buildTurns(),
    generatedRelationshipSnapshotSchema.parse({
      stateChange: 'changed',
      relationshipNarrative: '두 사람은 서로의 태도를 새롭게 이해하기 시작했다.',
      relationshipStatus: null,
      characterStance: null,
      userStance: null,
      establishedBoundaries: [],
      activeCommitments: [],
      unresolvedTensions: [],
      interactionNorms: [],
      stablePatterns: [],
      relationshipTrajectory: null,
      recentChanges: ['서로의 태도를 새롭게 이해했다.'],
      evidenceSequences: [0],
      observation: null,
      observationEvidenceSequences: [],
      flags: [],
    }),
    undefined,
    'fixture',
    '2026-01-01T00:00:00.000Z',
    [],
    { windowStart: 0, windowEnd: 3 },
  );
  const legacyPredecessor = {
    ...current,
    content: '- 현재 관계: 기존 관계',
    relationshipMetadata: undefined,
    flagList: ['relationship_snapshot:v1'],
  };
  const originalInvoke = llmService.invokeStructuredLlm;
  let jevCalls = 0;
  let generatorCalls = 0;
  llmService.invokeStructuredLlm = (async () => {
    generatorCalls += 1;
    throw new Error('Generator must not run for an unsupported predecessor.');
  }) as typeof llmService.invokeStructuredLlm;
  try {
    await assert.rejects(
      () =>
        generateRelationshipSnapshot(buildTurns(), legacyPredecessor, 'relationship-prompt-user', undefined, {
          semanticGateApiKey: 'fixture-only',
          semanticGateFetchImpl: async () => {
            jevCalls += 1;
            throw new Error('Jev must not run for an unsupported predecessor.');
          },
        }),
      /requires no predecessor or a verified v4 predecessor/,
    );
    assert.equal(jevCalls, 0);
    assert.equal(generatorCalls, 0);
  } finally {
    llmService.invokeStructuredLlm = originalInvoke;
  }
});

test('observation prompt orders state synthesis before residual coverage in all state outcomes', () => {
  const turns = buildTurns(8);
  turns[4]!.request.entries = [
    {
      type: 'dialogue',
      prompt: 'The speakers agree to a new schedule, and one speaker shares a current concern about the arrangement.',
    },
  ];
  const previous = {
    content: JSON.stringify({
      relationshipStatus: 'The speakers have an ongoing relationship.',
      userStance: 'The User prefers clear scheduling updates.',
    }),
  } as never;
  const previousObservation = {
    windowStart: 0,
    windowEnd: 3,
    sourceHash: 'a'.repeat(64),
    text: 'The previous window included a brief scheduling discussion.',
  };
  const prompt = buildRelationshipSnapshotPrompt(turns, previous, previousObservation);

  const stateStep = prompt.indexOf(
    'update the cumulative structured relationship metadata and identify the current meaningful relationship delta',
  );
  const compareStep = prompt.indexOf(
    'compare all current-window relationship information with the finalized metadata and delta',
  );
  const observationStep = prompt.indexOf(
    'return a concise, human-readable, source-grounded observation only for worthwhile relational context',
  );
  assert.ok(stateStep >= 0 && stateStep < compareStep && compareStep < observationStep);
  assert.match(prompt, /Run step 3 for changed, unchanged, and uncertain alike/);
  assert.match(prompt, /otherwise return null/);
  assert.match(prompt, /A brief reaction can merit a note without becoming standing state/);
  assert.match(prompt, /Do not enumerate every event or passing feeling/);
  assert.match(prompt, /promote transient or ambiguous information into standing state/);
  assert.match(prompt, /invent unsupported private thoughts, or write model judgments, classification verdicts/);
  assert.match(prompt, /The User prefers clear scheduling updates/);
  assert.match(
    prompt,
    /<ImmediatelyPreviousWindowObservationContextOnly>[\s\S]*The previous window included a brief scheduling discussion[\s\S]*<\/ImmediatelyPreviousWindowObservationContextOnly>/,
  );
  assert.match(
    prompt,
    /<ImmediatelyPreviousWindowObservationContextOnly>[\s\S]*"windowStart":0[\s\S]*"windowEnd":3[\s\S]*"sourceHash":"a{64}"[\s\S]*<\/ImmediatelyPreviousWindowObservationContextOnly>/,
  );
  assert.doesNotMatch(prompt, /older observation backlog|observation history/);

  const emptyState = {
    relationshipNarrative: null,
    relationshipStatus: null,
    characterStance: null,
    userStance: null,
    establishedBoundaries: [],
    activeCommitments: [],
    unresolvedTensions: [],
    interactionNorms: [],
    stablePatterns: [],
    relationshipTrajectory: null,
    recentChanges: [],
    evidenceSequences: [],
    flags: [],
  };
  const residualObservation = {
    version: 1 as const,
    text: 'A speaker shared a current concern about the new schedule.',
    evidenceSequences: [4],
  };
  for (const stateChange of ['changed', 'unchanged', 'uncertain'] as const) {
    const changedState =
      stateChange === 'changed'
        ? {
            ...emptyState,
            relationshipNarrative: 'The speakers have begun to understand each other differently.',
            relationshipStatus: 'The speakers have an ongoing relationship.',
            recentChanges: ['The speakers agreed to a new schedule.'],
            evidenceSequences: [4],
          }
        : emptyState;
    const parsed = generatedRelationshipSnapshotSchema.parse({
      ...changedState,
      stateChange,
      observation: residualObservation,
      observationEvidenceSequences: [4],
    });
    assert.equal(parsed.stateChange, stateChange);
    assert.equal(parsed.observation?.text, residualObservation.text);
    assert.equal(validateGeneratedRelationshipSnapshot(parsed, turns).observation?.evidenceSequences[0], 4);
  }

  const fullyRepresented = generatedRelationshipSnapshotSchema.parse({
    ...emptyState,
    stateChange: 'changed',
    relationshipNarrative: 'The speakers understand each other more clearly.',
    relationshipStatus: 'The speakers have an ongoing relationship.',
    recentChanges: [
      'The speakers agreed to a new schedule.',
      'A speaker shared a current concern about the new schedule.',
    ],
    evidenceSequences: [4],
    observation: null,
    observationEvidenceSequences: [],
  });
  assert.equal(fullyRepresented.observation, null);
  const noDistinctInformation = generatedRelationshipSnapshotSchema.parse({
    ...emptyState,
    stateChange: 'unchanged',
    relationshipNarrative: null,
    observation: null,
    observationEvidenceSequences: [],
  });
  assert.equal(noDistinctInformation.observation, null);
  // Synthetic prompt/input-contract coverage only; it does not establish real-model compliance.
});

test('production invocation orders one Jev attempt before generation without requiring a filesystem evidence sink', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relationship-sequence-'));
  const originalInvoke = llmService.invokeStructuredLlm;
  const order: string[] = [];
  try {
    llmService.invokeStructuredLlm = (async (_messages, model, _userId, _schema, options) => {
      order.push('generator');
      assert.equal(model.model, RELATIONSHIP_RECAP_MODEL.model);
      assert.equal(options?.singleAttempt, true);
      assert.equal(options?.captureRawProviderResponse, true);
      return {
        stateChange: 'unchanged',
        relationshipNarrative: null,
        relationshipStatus: null,
        characterStance: null,
        userStance: null,
        establishedBoundaries: [],
        activeCommitments: [],
        unresolvedTensions: [],
        interactionNorms: [],
        stablePatterns: [],
        relationshipTrajectory: null,
        recentChanges: [],
        evidenceSequences: [],
        flags: [],
      } as never;
    }) as typeof llmService.invokeStructuredLlm;
    await generateRelationshipSnapshot(buildTurns(), undefined, 'relationship-prompt-user', undefined, {
      singleAttempt: true,
      disableStructuredOutputRepair: true,
      captureRawProviderResponse: true,
      semanticGateApiKey: 'test-only',
      semanticGateFetchImpl: async () => {
        order.push('jev');
        return new Response(
          JSON.stringify({
            model: 'jev-1.13.0',
            answers: {
              relationship_delta: {
                type: 'choice',
                choice: 'uncertain',
                probabilities: { durable_change: 0, no_durable_change: 0, uncertain: 1 },
              },
              one_sided_stance: { type: 'noul', noul: 0.5 },
              mutual_consent_or_commitment: { type: 'noul', noul: 0.5 },
              source_grounded_delta: { type: 'noul', noul: 0.5 },
              summary_worthiness: { type: 'noul', noul: 0.5 },
            },
          }),
          { status: 200 },
        );
      },
    });
    assert.deepEqual(order, ['jev', 'generator']);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    llmService.invokeStructuredLlm = originalInvoke;
    await rm(directory, { recursive: true, force: true });
  }
});

test('missing shared Jev key falls through to the configured relationship generator', async () => {
  const priorKey = process.env.TYPESAFE_API_KEY;
  const originalInvoke = llmService.invokeStructuredLlm;
  let gateCalls = 0;
  let generatorCalls = 0;
  delete process.env.TYPESAFE_API_KEY;
  llmService.invokeStructuredLlm = (async () => {
    generatorCalls += 1;
    return {
      stateChange: 'unchanged',
      relationshipNarrative: null,
      relationshipStatus: null,
      characterStance: null,
      userStance: null,
      establishedBoundaries: [],
      activeCommitments: [],
      unresolvedTensions: [],
      interactionNorms: [],
      stablePatterns: [],
      relationshipTrajectory: null,
      recentChanges: [],
      evidenceSequences: [],
      observation: null,
      observationEvidenceSequences: [],
      flags: [],
    } as never;
  }) as typeof llmService.invokeStructuredLlm;
  try {
    await generateRelationshipSnapshot(buildTurns(), undefined, 'relationship-prompt-user', undefined, {
      semanticGateFetchImpl: async () => {
        gateCalls += 1;
        return new Response('{}');
      },
    });
    assert.equal(gateCalls, 0);
    assert.equal(generatorCalls, 1);
  } finally {
    if (priorKey === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = priorKey;
    llmService.invokeStructuredLlm = originalInvoke;
  }
});

test('production snapshot gate records unchanged cumulative assessment without generation at the 0.75 cutoff', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relationship-policy-skip-'));
  const path = join(directory, 'evidence.jsonl');
  const originalInvoke = llmService.invokeStructuredLlm;
  let generationCalls = 0;
  llmService.invokeStructuredLlm = (async () => {
    generationCalls += 1;
    throw new Error('Generation must be skipped for this fixture');
  }) as typeof llmService.invokeStructuredLlm;
  try {
    const generated = await withProviderEvidence({ path, runId: 'skip-run', purpose: 'relationship-policy-test' }, () =>
      generateRelationshipSnapshot(buildTurns(), undefined, 'relationship-prompt-user', undefined, {
        semanticGateApiKey: 'fixture-only',
        semanticGateFetchImpl: async () =>
          new Response(
            JSON.stringify({
              model: 'typesafe/jev-test',
              id: 'jev-request-1',
              answers: {
                relationship_delta: {
                  type: 'choice',
                  choice: 'no_durable_change',
                  probabilities: { durable_change: 0.15, no_durable_change: 0.75, uncertain: 0.1 },
                },
                one_sided_stance: { type: 'noul', noul: 0.2 },
                mutual_consent_or_commitment: { type: 'noul', noul: 0.1 },
                source_grounded_delta: { type: 'noul', noul: 0.2 },
                summary_worthiness: { type: 'noul', noul: 0.2 },
              },
            }),
            { status: 200 },
          ),
      }),
    );
    assert.equal(generated.stateChange, 'unchanged');
    assert.equal(generated.relationshipNarrative, null);
    assert.equal(generated.semanticGateProvenance?.policyDecision, 'skip_terra');
    assert.equal(generated.semanticGateProvenance?.noDurableChangeProbability, 0.75);
    assert.equal(generationCalls, 0);
    const records = (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      records.map((record) => record.type),
      ['request', 'response'],
    );
    assert.equal(records[1].output.questionVersion, 6);
    assert.equal(records[1].output.routingPolicy.minimumProbability, 0.75);
    assert.equal(records[1].output.routingPolicy.version, 3);
    assert.equal(records[1].output.gateDecision, 'skip_terra');
  } finally {
    llmService.invokeStructuredLlm = originalInvoke;
    await rm(directory, { recursive: true, force: true });
  }
});

test('relationship snapshot omits user attribution for Continue and retains character response', () => {
  const turns = buildTurns().map((turn, index) =>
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
  const prompt = buildRelationshipSnapshotPrompt(turns);
  const source = prompt.split('<OriginalSourceTurnsJson>')[1]?.split('</OriginalSourceTurnsJson>')[0] ?? '';

  const serializedTurns = JSON.parse(source) as Array<Record<string, unknown>>;
  assert.doesNotMatch(source, /Server action/u);
  assert.equal('user' in serializedTurns[0]!, false);
  assert.match(JSON.stringify(serializedTurns[0]), /The scene continues\./u);
});
