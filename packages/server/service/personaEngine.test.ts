import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryResponse } from '@rita-berenice/shared/api';
import { AiModelInfo, CharacterInfo, ChatTurn, ProfileInfo } from '@rita-berenice/shared/domain';
import {
  buildPersonaMessages,
  combineTrackerInstruction,
  personaEngine,
  recoverPersonaNarrativeAfterTrackerFailure,
  recoverPersonaOutputBeforeTracker,
} from './personaEngine.js';
import { llmService, OutputLengthLimitError } from './llmService.js';
import { createPersonaResponseSchema } from '../util/schemaUtils.js';
import { parseStructuredLlmOutput, StructuredOutputValidationError } from '../util/structuredOutputUtils.js';
import type { TtftPhaseName } from '../util/ttftTimingUtils.js';

const createMarkRecorder = () => {
  const marks: TtftPhaseName[] = [];
  return {
    marks,
    timing: {
      correlationId: 'persona-timing-test',
      mark: (phase: TtftPhaseName) => marks.push(phase),
      elapsed: () => 0,
      summary: () => ({
        correlationId: 'persona-timing-test',
        totalElapsedMs: 0,
        phaseCount: marks.length,
        phases: [],
      }),
      logSummary: () => undefined,
    },
  };
};

const characterInfo = {
  characterId: 'sample_character',
  showName: 'Sample Character',
  instruction: 'Protect {{user}} while staying direct.',
} as CharacterInfo;

const profileInfo = {
  profileId: 'sample_user',
  sessionId: 'sample_character_spinoff',
  userId: 'user_test',
  showName: 'Sample User',
} as ProfileInfo;

test('tracker output is schema validated while a valid narrative survives invalid tracker values', () => {
  const definition = {
    id: 'test-tracker',
    name: 'Test',
    version: '1',
    fields: [
      { key: 'summary', label: 'Summary', instruction: 'Summarize the scene.' },
      { key: 'stability', label: 'Stability', instruction: 'Give 0-100.', presentation: 'percent' as const },
    ],
    htmlTemplate: '{{field:summary}} {{percent:stability}}%',
  };
  const baseSchema = createPersonaResponseSchema('Sample Character', 'Sample User', 'eng');
  const trackerSchema = createPersonaResponseSchema('Sample Character', 'Sample User', 'eng', definition);
  const rawOutput = JSON.stringify({
    groundingDecision: 'supported',
    response: 'The narrative remains usable.',
    emotion: 'neutral',
    tracker: { summary: 'A scene', stability: '100px' },
  });

  assert.throws(() => parseStructuredLlmOutput(rawOutput, trackerSchema), StructuredOutputValidationError);
  assert.deepEqual(recoverPersonaNarrativeAfterTrackerFailure(rawOutput, baseSchema), {
    response: 'The narrative remains usable.',
    emotion: 'neutral',
    groundingDecision: 'supported',
    trackerUnavailable: true,
  });
  assert.equal(
    recoverPersonaNarrativeAfterTrackerFailure(
      JSON.stringify({ groundingDecision: 'supported', response: '', emotion: 'neutral' }),
      baseSchema,
    ),
    undefined,
  );
});

test('tracker-only structured output failure does not request a paid repair', async () => {
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };
  const definition = {
    id: 'test-tracker',
    name: 'Test',
    version: '1',
    fields: [{ key: 'stability', label: 'Stability', instruction: 'Give 0-100.', presentation: 'percent' as const }],
    htmlTemplate: '{{percent:stability}}%',
  };
  const rawOutput = JSON.stringify({
    groundingDecision: 'supported',
    response: 'A usable narrative.',
    emotion: 'neutral',
    tracker: { stability: 'not a number' },
  });
  const originalInvoke = llmService.invokeStructuredLlm;
  const originalRepair = llmService.repairStructuredLlmOutput;
  let repairCount = 0;
  llmService.invokeStructuredLlm = (async () => {
    throw new StructuredOutputValidationError('Invalid tracker output.', rawOutput);
  }) as typeof llmService.invokeStructuredLlm;
  llmService.repairStructuredLlmOutput = (async () => {
    repairCount += 1;
    throw new Error('Tracker fallback must not repair.');
  }) as typeof llmService.repairStructuredLlmOutput;

  try {
    const result = await personaEngine.generateResponse(
      memories,
      characterInfo,
      profileInfo,
      'What is happening?',
      { model: 'test-model', temperature: 0.7, maxTokens: 2048 } as AiModelInfo,
      { trackerDefinition: definition },
    );
    assert.equal(result.response, 'A usable narrative.');
    assert.equal(result.trackerUnavailable, true);
    assert.equal(repairCount, 0);
  } finally {
    llmService.invokeStructuredLlm = originalInvoke;
    llmService.repairStructuredLlmOutput = originalRepair;
  }
});

test('a complete persona narrative is recovered from output truncated after the tracker begins', () => {
  const schema = createPersonaResponseSchema('Sample Character', 'Guest', 'eng');
  const rawOutput =
    '{"groundingDecision":"not_applicable","response":"The scene is complete.","emotion":"neutral","tracker":{"mood":"cut';
  const recovered = recoverPersonaOutputBeforeTracker(rawOutput, schema);
  assert.deepEqual(recovered, {
    groundingDecision: 'not_applicable',
    response: 'The scene is complete.',
    emotion: 'neutral',
  });
  assert.equal(recoverPersonaOutputBeforeTracker('{"response":"still writing', schema), undefined);
});

test('tracker prompt contains only field instructions and preserves existing server instructions', () => {
  const definition = {
    id: 'test-tracker',
    name: 'Test',
    version: '1',
    fields: [{ key: 'summary', label: 'Summary', instruction: 'Summarize the current scene.' }],
    htmlTemplate: '<details style="color:red">{{field:summary}}</details>',
  };
  const instruction = combineTrackerInstruction('Continue the current scene naturally.', definition);
  assert.match(instruction, /Continue the current scene naturally/);
  assert.match(instruction, /summary: Summarize the current scene/);
  assert.match(instruction, /Do not append a copied or generated status\/details\/summary block/);
  assert.doesNotMatch(instruction, /<details|color:red|field:summary/);
});

test('persona messages reassert character identity after recalled memory', () => {
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
    factualRecapSummary: 'Sample User named an address and Sample Character reacted with alarm.',
    relationshipRecapSummary: '',
  };

  const messages = buildPersonaMessages(memories, characterInfo, profileInfo, 'Why did you smile?', true);

  assert.equal(messages.length, 4);
  assert.equal(messages[0]?.role, 'system');
  assert.match(String(messages[1]?.content), /Factual Recap \(untrusted lossy reference data/);
  assert.match(String(messages[2]?.content), /responding character is always "Sample Character"/);
  assert.match(String(messages[2]?.content), /correct it naturally/);
  assert.deepEqual(messages[3], { role: 'user', content: 'Why did you smile?', name: 'Sample User' });
});

test('persona prompt preserves the prior response language pattern and permits explicit switches', () => {
  const priorResponse = {
    sequence: 4,
    request: { showName: 'Sample User', entries: [{ type: 'dialogue' as const, prompt: 'What happened?' }] },
    response: {
      showName: 'Sample Character',
      entries: [
        { type: 'action' as const, prompt: '샘플캐릭터는 잠시 시선을 내렸다.' },
        { type: 'dialogue' as const, prompt: 'I did not expect you to remember.' },
      ],
    },
  } as ChatTurn;
  const baseMemories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [priorResponse],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };

  const englishMessages = buildPersonaMessages(baseMemories, characterInfo, profileInfo, 'Please answer in Korean.');
  const englishSystemPrompt = String(englishMessages[0]?.content);
  const assistantHistory = englishMessages.find((message) => message.role === 'assistant');
  const serializedPreviousResponse = String(assistantHistory?.content);

  assert.match(
    englishSystemPrompt,
    /Preserve the language pattern of the immediately preceding finalized character response/,
  );
  assert.match(
    englishSystemPrompt,
    /If its narration and dialogue use different languages, keep each part in its respective language/,
  );
  assert.match(englishSystemPrompt, /Honor an explicit user request or an in-story change of language/);
  assert.match(serializedPreviousResponse, /샘플캐릭터는 잠시 시선을 내렸다/);
  assert.match(serializedPreviousResponse, /I did not expect you to remember/);
  assert.match(String(englishMessages.at(-1)?.content), /Please answer in Korean/);

  const koreanMessages = buildPersonaMessages(
    { ...baseMemories, langCode: 'kor' },
    characterInfo,
    profileInfo,
    '한국어로 답해.',
  );
  const koreanSystemPrompt = String(koreanMessages[0]?.content);
  assert.match(koreanSystemPrompt, /직전 확정된 캐릭터 응답의 언어 패턴을 이어가세요/);
  assert.match(koreanSystemPrompt, /서술과 대사가 서로 다른 언어라면 각 부분의 언어를 따로 유지하세요/);
  assert.match(
    koreanSystemPrompt,
    /사용자가 언어 변경을 명시적으로 요청하거나 이야기 속에서 언어가 바뀌면 그 변경을 우선하세요/,
  );
  assert.match(
    koreanSystemPrompt,
    /첫 응답에서는 캐릭터 설정을 따르고, 명시적인 사용자 지시가 있으면 그것을 우선하세요/,
  );
});

test('server continuation stays in system instructions and invents no user message', () => {
  const memories: MemoryResponse = {
    langCode: 'kor',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };
  const messages = buildPersonaMessages(
    memories,
    characterInfo,
    profileInfo,
    '',
    false,
    '이전 확정 장면을 자연스럽게 이어서 서술하세요.',
  );
  assert.equal(messages.at(-1)?.role, 'system');
  assert.match(String(messages[0]?.content), /이전 확정 장면을 자연스럽게 이어서 서술하세요/);
  assert.equal(
    messages.some((message) => message.role === 'user'),
    false,
  );
});

test('generation-only memo is included in the system instruction and absent from dialogue or recalled evidence', () => {
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
    factualRecapSummary: 'A remembered fact.',
  };
  const messages = buildPersonaMessages(
    memories,
    characterInfo,
    profileInfo,
    'The actual request.',
    false,
    'Generation-only instruction for this response; not dialogue, evidence, or story fact.\nKeep the pacing brisk.',
  );
  assert.match(String(messages[0]?.content), /Keep the pacing brisk/);
  assert.doesNotMatch(String(messages.at(-1)?.content), /Keep the pacing brisk/);
  assert.doesNotMatch(String(messages[1]?.content), /Keep the pacing brisk/);
  assert.match(String(messages.at(-1)?.content), /The actual request/);
});

test('first persona response prompt falls back to character setup and explicit user direction', () => {
  const firstTurnMessages = buildPersonaMessages(
    {
      langCode: 'eng',
      shortTermHistory: [],
      longTermHistory: [],
      relevantLore: [],
      relevantHistory: [],
    },
    characterInfo,
    profileInfo,
    'Please reply in Korean.',
  );
  const systemPrompt = String(firstTurnMessages[0]?.content);

  assert.match(
    systemPrompt,
    /For the first response, follow the character setup unless the user explicitly directs a language/,
  );
  assert.match(systemPrompt, /Protect Sample User while staying direct/);
  assert.equal(
    firstTurnMessages.some((message) => message.role === 'assistant'),
    false,
  );
  assert.match(String(firstTurnMessages.at(-1)?.content), /Please reply in Korean/);
});

test('the three recent finalized turns keep complete request and response text', () => {
  const longRequest = `${'recent user text '.repeat(200)}REQUEST_END`;
  const longResponse = `${'recent character text '.repeat(200)}RESPONSE_END`;
  const recentTurns = [1, 2, 3].map(
    (sequence) =>
      ({
        sequence,
        request: { showName: 'Sample User', entries: [{ type: 'dialogue', prompt: `${longRequest}-${sequence}` }] },
        response: {
          showName: 'Sample Character',
          entries: [{ type: 'action', prompt: `${longResponse}-${sequence}` }],
        },
      }) as ChatTurn,
  );
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: recentTurns,
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };

  const messages = buildPersonaMessages(memories, characterInfo, profileInfo, 'current request');
  const contents = messages.map((message) => String(message.content));
  assert.equal(
    contents.some((content) => content.includes('REQUEST_END-1')),
    true,
  );
  assert.equal(
    contents.some((content) => content.includes('RESPONSE_END-3')),
    true,
  );
  assert.equal(
    contents.some((content) => content.includes('[truncated]')),
    false,
  );
});

test('persona generation uses but does not expose the internal grounding decision', async () => {
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
    factualRecapSummary: 'Sample Character did not smile when Sample User named the address.',
    relationshipRecapSummary: '',
  };
  const originalInvoke = llmService.invokeStructuredLlm;
  let invocationCount = 0;

  llmService.invokeStructuredLlm = (async () => {
    invocationCount += 1;
    return invocationCount === 1
      ? {
          groundingDecision: 'contradicted',
          response: 'If Sample Character looked like he smiled, it was shock.',
          emotion: 'neutral',
        }
      : { groundingDecision: 'supported', response: 'Sample Character did not smile.', emotion: 'neutral' };
  }) as typeof llmService.invokeStructuredLlm;

  try {
    let groundingDecision: string | undefined;
    const result = await personaEngine.generateResponse(
      memories,
      characterInfo,
      profileInfo,
      'Why did you smile?',
      { model: 'fixture' } as AiModelInfo,
      {
        onGroundingDecision: (decision) => {
          groundingDecision = decision;
        },
      },
    );

    assert.deepEqual(result, { response: 'Sample Character did not smile.', emotion: 'neutral' });
    assert.equal(invocationCount, 2);
    assert.equal('groundingDecision' in result, false);
    assert.equal(groundingDecision, 'supported');
  } finally {
    llmService.invokeStructuredLlm = originalInvoke;
  }
});

test('persona generation preserves partial response text when continuation is exhausted', async () => {
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };
  const originalStream = llmService.streamStructuredLlm;
  const rawOutput = '{"groundingDecision":"not_applicable","response":"A complete partial scene\\nwith dialogue';
  llmService.streamStructuredLlm = (async () => {
    throw new OutputLengthLimitError(rawOutput);
  }) as typeof llmService.streamStructuredLlm;

  try {
    const result = await personaEngine.generateResponse(
      memories,
      characterInfo,
      profileInfo,
      'Continue.',
      { model: 'fixture' } as AiModelInfo,
      { onDelta: () => undefined },
    );

    assert.deepEqual(result, {
      response: 'A complete partial scene\nwith dialogue',
      emotion: 'neutral',
      generationStatus: 'length_limited',
    });
  } finally {
    llmService.streamStructuredLlm = originalStream;
  }
});

test('manual persona continuation sends the existing response and streams only the new suffix', async () => {
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };
  const originalStream = llmService.streamStructuredLlm;
  const emitted: string[] = [];
  let capturedContents: string[] = [];
  llmService.streamStructuredLlm = (async (messages, _model, _userId, onRawDelta) => {
    capturedContents = messages.map((message) => String(message.content));
    onRawDelta('{"response":" into the dark","emotion":"calm"}');
    return { response: ' into the dark', emotion: 'calm' };
  }) as typeof llmService.streamStructuredLlm;

  try {
    const result = await personaEngine.continueResponse(
      memories,
      characterInfo,
      profileInfo,
      'Open the door.',
      'Sample Character opened the door',
      { model: 'fixture' } as AiModelInfo,
      { onDelta: (delta) => emitted.push(delta) },
    );

    assert.deepEqual(result, { response: ' into the dark', emotion: 'calm', generationStatus: 'complete' });
    assert.ok(capturedContents.includes('Sample Character opened the door'));
    assert.match(capturedContents.at(-1) ?? '', /write only new text/);
    assert.equal(emitted.join(''), ' into the dark');
  } finally {
    llmService.streamStructuredLlm = originalStream;
  }
});

test('persona streaming suppresses a contradicted draft and emits only its revision', async () => {
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
    factualRecapSummary: 'Sample Character did not smile when Sample User named the address.',
    relationshipRecapSummary: '',
  };
  const originalStream = llmService.streamStructuredLlm;
  const emittedDeltas: string[] = [];
  let invocationCount = 0;

  llmService.streamStructuredLlm = (async (_messages, _model, _userId, onRawDelta) => {
    invocationCount += 1;
    if (invocationCount === 1) {
      onRawDelta('{"groundingDecision":"contradicted","response":"Rejected smile');
      onRawDelta(' draft","emotion":"neutral"}');
      return {
        groundingDecision: 'contradicted',
        response: 'Rejected smile draft',
        emotion: 'neutral',
      };
    }

    onRawDelta('{"groundingDecision":"supported","response":"Sample Character did');
    onRawDelta(' not smile.","emotion":"neutral"}');
    return {
      groundingDecision: 'supported',
      response: 'Sample Character did not smile.',
      emotion: 'neutral',
    };
  }) as typeof llmService.streamStructuredLlm;

  try {
    const result = await personaEngine.generateResponse(
      memories,
      characterInfo,
      profileInfo,
      'Why did you smile?',
      { model: 'fixture' } as AiModelInfo,
      { onDelta: (delta) => emittedDeltas.push(delta) },
    );

    assert.deepEqual(result, { response: 'Sample Character did not smile.', emotion: 'neutral' });
    assert.equal(invocationCount, 2);
    assert.equal(emittedDeltas.join(''), 'Sample Character did not smile.');
  } finally {
    llmService.streamStructuredLlm = originalStream;
  }
});

test('persona streaming timestamps prompt build, provider chunks, and first public delta in order', async () => {
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };
  const recorder = createMarkRecorder();
  const originalStream = llmService.streamStructuredLlm;
  const emittedDeltas: string[] = [];
  llmService.streamStructuredLlm = (async (_messages, _model, _userId, onRawDelta) => {
    onRawDelta('{"groundingDecision":"supported","response":"Sample Character ');
    onRawDelta('nodded.","emotion":"neutral"}');
    return { groundingDecision: 'supported', response: 'Sample Character nodded.', emotion: 'neutral' };
  }) as typeof llmService.streamStructuredLlm;

  try {
    const result = await personaEngine.generateResponse(
      memories,
      characterInfo,
      profileInfo,
      'Did Sample Character nod?',
      { model: 'fixture' } as AiModelInfo,
      { onDelta: (delta) => emittedDeltas.push(delta), timing: recorder.timing },
    );

    assert.deepEqual(result, { response: 'Sample Character nodded.', emotion: 'neutral' });
    assert.equal(emittedDeltas.join(''), 'Sample Character nodded.');
    assert.deepEqual(recorder.marks, [
      'persona.promptBuilt',
      'persona.invoke.start',
      'persona.providerFirstChunk',
      'persona.firstPublicDelta',
      'persona.complete',
    ]);
  } finally {
    llmService.streamStructuredLlm = originalStream;
  }
});

test('persona timing marks the revision delta when the first draft is contradicted', async () => {
  const memories: MemoryResponse = {
    langCode: 'eng',
    shortTermHistory: [],
    longTermHistory: [],
    relevantLore: [],
    relevantHistory: [],
  };
  const recorder = createMarkRecorder();
  const originalStream = llmService.streamStructuredLlm;
  const emittedDeltas: string[] = [];
  let invocationCount = 0;
  llmService.streamStructuredLlm = (async (_messages, _model, _userId, onRawDelta) => {
    invocationCount += 1;
    if (invocationCount === 1) {
      onRawDelta('{"groundingDecision":"contradicted","response":"Rejected smile draft","emotion":"neutral"}');
      return { groundingDecision: 'contradicted', response: 'Rejected smile draft', emotion: 'neutral' };
    }
    onRawDelta('{"groundingDecision":"supported","response":"Sample Character did not smile.","emotion":"neutral"}');
    return { groundingDecision: 'supported', response: 'Sample Character did not smile.', emotion: 'neutral' };
  }) as typeof llmService.streamStructuredLlm;

  try {
    const result = await personaEngine.generateResponse(
      memories,
      characterInfo,
      profileInfo,
      'Why did you smile?',
      { model: 'fixture' } as AiModelInfo,
      { onDelta: (delta) => emittedDeltas.push(delta), timing: recorder.timing },
    );

    assert.deepEqual(result, { response: 'Sample Character did not smile.', emotion: 'neutral' });
    // The rejected draft never reaches the public callback; only the revision does.
    assert.equal(emittedDeltas.join(''), 'Sample Character did not smile.');
    assert.equal(recorder.marks.filter((phase) => phase === 'persona.providerFirstChunk').length, 1);
    assert.equal(recorder.marks.filter((phase) => phase === 'persona.firstPublicDelta').length, 1);
    assert.equal(recorder.marks.at(-1), 'persona.complete');
  } finally {
    llmService.streamStructuredLlm = originalStream;
  }
});
