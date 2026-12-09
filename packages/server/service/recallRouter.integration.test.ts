import assert from 'node:assert/strict';
import test from 'node:test';

import type { MemoryResponse } from '@rita-berenice/shared/api';
import type { LangCode } from '@rita-berenice/shared/config';
import type { AiModelInfo, CharacterInfo, ChatTurn, ProfileInfo, TempChatTurn } from '@rita-berenice/shared/domain';

import { chatStore } from '../store/chatStore.js';
import { documentStore } from '../store/documentStore.js';
import { historyStore } from '../store/historyStore.js';
import { loreStore } from '../store/loreStore.js';
import { recapStore } from '../store/recapStore.js';
import { tempStore } from '../store/tempStore.js';
import { sessionStore } from '../store/sessionStore.js';
import { characterStore } from '../store/characterStore.js';
import { memoryEngine } from './memoryEngine.js';
import { personaEngine } from './personaEngine.js';
import { ragQueryService } from './ragQueryService.js';
import { continueTempResponse, receiveBotResponse } from './orchestrationService.js';
import type { RecallRouterGateRunner } from './recallRouterGate.js';

const CHARACTER = {
  characterId: 'demo_char',
  userId: 'owner-1',
  showName: '샘플캐릭터',
  name: '샘플캐릭터',
} as unknown as CharacterInfo;
const PROFILE = { sessionId: 'demo_char_1', userId: 'user-1', showName: '가상인물' } as unknown as ProfileInfo;
const AI_MODEL = { model: 'gpt-5.6-terra' } as unknown as AiModelInfo;

const turn = (sequence: number, request: string, response: string): ChatTurn =>
  ({
    chatTurnId: `t${sequence}`,
    sequence,
    request: { entries: [{ type: 'dialogue', prompt: request }] },
    response: { entries: [{ type: 'dialogue', prompt: response }] },
  }) as unknown as ChatTurn;

const fastGate: RecallRouterGateRunner = async () => ({
  outcome: 'fast',
  reason: 'probability_below_ceiling',
  probability: 0.1,
  latencyMs: 4,
  recentTurnCount: 1,
  termEntryCount: 0,
  source: 'jev',
});
const hybridGate: RecallRouterGateRunner = async () => ({
  outcome: 'hybrid',
  reason: 'probability_at_or_above_ceiling',
  probability: 0.9,
  latencyMs: 4,
  recentTurnCount: 1,
  termEntryCount: 0,
  source: 'jev',
});

const stubRecallStores = (loreInfos: unknown[] = []) => {
  const counters = { transform: 0, chatSemantic: 0, chatKeyword: 0 };
  const originals = {
    transform: ragQueryService.transformQuery,
    chatSemantic: chatStore.queryChatTurns,
    loreSemantic: loreStore.queryLores,
    historySemantic: historyStore.queryHistories,
    recapSemantic: recapStore.queryRecaps,
    recapLatest: recapStore.getLatestRecap,
    docs: documentStore.queryApproved,
    chatKeywords: chatStore.queryChatTurnsByKeywords,
    loreKeywords: loreStore.queryLoresByKeywords,
    historyKeywords: historyStore.queryHistoriesByKeywords,
    recapKeywords: recapStore.queryRecapsByKeywords,
  };
  ragQueryService.transformQuery = (async () => {
    counters.transform += 1;
    return {
      queryTexts: ['alpha'],
      translatedQuery: 'alpha',
      filterCriteria: {},
      criticalTerm: 'alpha',
      termAliases: [],
    };
  }) as unknown as typeof ragQueryService.transformQuery;
  chatStore.queryChatTurns = (async () => {
    counters.chatSemantic += 1;
    return { chatTurns: [] };
  }) as unknown as typeof chatStore.queryChatTurns;
  loreStore.queryLores = (async () => ({ loreInfos })) as unknown as typeof loreStore.queryLores;
  historyStore.queryHistories = (async () => ({ historyInfos: [] })) as unknown as typeof historyStore.queryHistories;
  recapStore.queryRecaps = (async () => []) as unknown as typeof recapStore.queryRecaps;
  recapStore.getLatestRecap = (async () => null) as unknown as typeof recapStore.getLatestRecap;
  documentStore.queryApproved = (async () => []) as unknown as typeof documentStore.queryApproved;
  chatStore.queryChatTurnsByKeywords = (async () => {
    counters.chatKeyword += 1;
    return { chatTurns: [] };
  }) as unknown as typeof chatStore.queryChatTurnsByKeywords;
  loreStore.queryLoresByKeywords = (async () => ({
    loreInfos: [],
  })) as unknown as typeof loreStore.queryLoresByKeywords;
  historyStore.queryHistoriesByKeywords = (async () => ({
    historyInfos: [],
  })) as unknown as typeof historyStore.queryHistoriesByKeywords;
  recapStore.queryRecapsByKeywords = (async () => []) as unknown as typeof recapStore.queryRecapsByKeywords;
  return {
    counters,
    restore: () => {
      ragQueryService.transformQuery = originals.transform;
      chatStore.queryChatTurns = originals.chatSemantic;
      loreStore.queryLores = originals.loreSemantic;
      historyStore.queryHistories = originals.historySemantic;
      recapStore.queryRecaps = originals.recapSemantic;
      recapStore.getLatestRecap = originals.recapLatest;
      documentStore.queryApproved = originals.docs;
      chatStore.queryChatTurnsByKeywords = originals.chatKeywords;
      loreStore.queryLoresByKeywords = originals.loreKeywords;
      historyStore.queryHistoriesByKeywords = originals.historyKeywords;
      recapStore.queryRecapsByKeywords = originals.recapKeywords;
    },
  };
};

const recall = (recentChatTurns: ChatTurn[], gate: RecallRouterGateRunner, timing?: unknown) =>
  memoryEngine.recallRelevantMemories(
    'demo_char_1',
    '지금 이 장면을 이어서 해 줘',
    'user-1',
    recentChatTurns,
    CHARACTER,
    PROFILE,
    'kor' as LangCode,
    'gpt-5.6-terra',
    undefined,
    timing as never,
    gate,
  );

test('fast returns the recent-only MemoryResponse and skips transform, stores, and rerank', async () => {
  const { counters, restore } = stubRecallStores();
  const marks: Array<{ phase: string; counts?: Record<string, number | boolean> }> = [];
  const timing = { mark: (phase: string, counts?: Record<string, number | boolean>) => marks.push({ phase, counts }) };
  try {
    const recent = [turn(1, 'q1', 'r1'), turn(2, 'q2', 'r2')];
    const response = (await recall(recent, fastGate, timing)) as MemoryResponse;

    assert.equal(counters.transform, 0, 'query transform must not run on fast');
    assert.equal(counters.chatSemantic, 0, 'semantic store must not run on fast');
    assert.equal(counters.chatKeyword, 0, 'keyword store must not run on fast');
    assert.deepEqual(response.shortTermHistory, recent);
    assert.deepEqual(response.longTermHistory, []);
    assert.deepEqual(response.relevantLore, []);
    assert.deepEqual(response.relevantHistory, []);
    assert.equal(response.factualRecapSummary, '');
    assert.equal(response.relationshipRecapSummary, '');
    const recallComplete = marks.find((mark) => mark.phase === 'memoryRecall.complete');
    assert.equal(recallComplete?.counts?.routeFast, true, 'fast must still emit a recall-complete diagnostic');
  } finally {
    restore();
  }
});

test('hybrid executes the unchanged recall path', async () => {
  const { counters, restore } = stubRecallStores([{ loreId: 'stub-lore' }]);
  try {
    const response = (await recall([turn(1, 'q1', 'r1')], hybridGate)) as MemoryResponse;

    assert.equal(counters.transform, 1, 'query transform must run on hybrid');
    assert.ok(counters.chatSemantic >= 1, 'semantic store must run on hybrid');
    assert.equal(response.relevantLore[0]?.loreId, 'stub-lore');
  } finally {
    restore();
  }
});

test('every non-fast gate reason executes the hybrid path', async () => {
  for (const reason of ['probability_at_or_above_ceiling', 'no_key', 'disabled', 'term_lookup_failed'] as const) {
    const { counters, restore } = stubRecallStores();
    try {
      const gate: RecallRouterGateRunner = async () => ({
        outcome: 'hybrid',
        reason,
        probability: null,
        latencyMs: 1,
        recentTurnCount: 1,
        termEntryCount: 0,
        source: reason === 'probability_at_or_above_ceiling' ? 'jev' : 'gate',
      });
      await recall([turn(1, 'q1', 'r1')], gate);
      assert.equal(counters.transform, 1, `hybrid path must run for reason ${reason}`);
    } finally {
      restore();
    }
  }
});

test('initial and continuation orchestration both route through the shared recall boundary', async () => {
  const originalRecall = memoryEngine.recallRelevantMemories;
  const originalGenerate = personaEngine.generateResponse;
  const originalContinue = personaEngine.continueResponse;
  const originalGetSession = sessionStore.getSession;
  const originalGetVisibleCharacter = characterStore.getVisibleCharacter;
  const originalGetTemp = tempStore.getTempChatTurn;
  const originalSaveTemp = tempStore.saveTempChatTurn;
  let recallCalls = 0;

  const makeTempTurn = (generationStatus: 'complete' | 'length_limited'): TempChatTurn =>
    ({
      userId: 'user-1',
      tempTurnId: 'demo_char_1_6_temp',
      sessionId: 'demo_char_1',
      sequence: 6,
      type: 'temp',
      createdAt: '2026-08-24T00:00:00.000Z',
      updatedAt: '2026-08-24T00:00:00.000Z',
      setCount: 1,
      fixedSetNo: -1,
      chatTurnSets: [
        {
          setNo: 0,
          request: { entries: [{ type: 'dialogue', prompt: '이전 메시지' }] },
          response: { entries: [{ type: 'dialogue', prompt: '네' }], generationStatus },
        },
      ],
    }) as unknown as TempChatTurn;

  const sessionInfo = {
    sessionId: 'demo_char_1',
    userId: 'user-1',
    characterId: 'demo_char',
    profileId: 'profile-1',
    title: 'Fixture',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 0,
    status: 'active' as const,
    type: 'session' as const,
    lastCharMessage: '',
    userNote: '',
  };
  sessionStore.getSession = async () => ({ sessionInfo, sessionInfos: [sessionInfo] });
  characterStore.getVisibleCharacter = async () => ({
    characterInfo: CHARACTER,
    characterInfos: [CHARACTER],
    characterPortraits: {},
    characterAvatars: {},
  });
  memoryEngine.recallRelevantMemories = (async () => {
    recallCalls += 1;
    return {
      langCode: 'kor',
      shortTermHistory: [],
      longTermHistory: [],
      relevantLore: [],
      relevantHistory: [],
    } as MemoryResponse;
  }) as unknown as typeof memoryEngine.recallRelevantMemories;
  personaEngine.generateResponse = (async () => ({
    response: '"안녕"',
    emotion: 'neutral',
    generationStatus: 'complete',
  })) as unknown as typeof personaEngine.generateResponse;
  personaEngine.continueResponse = (async () => ({
    response: '이어서 말할게',
    emotion: 'neutral',
    generationStatus: 'complete',
  })) as unknown as typeof personaEngine.continueResponse;
  tempStore.getTempChatTurn = (async () => ({
    tempChatTurn: makeTempTurn('complete'),
  })) as unknown as typeof tempStore.getTempChatTurn;
  tempStore.saveTempChatTurn = (async () => ({
    updatedAt: new Date().toISOString(),
  })) as unknown as typeof tempStore.saveTempChatTurn;

  try {
    await receiveBotResponse(
      {
        sequence: 6,
        sessionId: 'demo_char_1',
        userId: 'user-1',
        inputJsonString: JSON.stringify([{ type: 'dialogue', prompt: '안녕' }]),
      },
      CHARACTER,
      PROFILE,
      AI_MODEL,
      [],
    );
    assert.equal(recallCalls, 1, 'initial generation must use the shared recall boundary');

    await continueTempResponse(makeTempTurn('length_limited'), 0, CHARACTER, PROFILE, AI_MODEL, []);
    assert.equal(recallCalls, 2, 'continuation must use the shared recall boundary');
  } finally {
    memoryEngine.recallRelevantMemories = originalRecall;
    personaEngine.generateResponse = originalGenerate;
    personaEngine.continueResponse = originalContinue;
    sessionStore.getSession = originalGetSession;
    characterStore.getVisibleCharacter = originalGetVisibleCharacter;
    tempStore.getTempChatTurn = originalGetTemp;
    tempStore.saveTempChatTurn = originalSaveTemp;
  }
});
