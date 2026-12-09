import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCharacterTermScanSource, createCharacterTermScanJobService } from './characterTermScanJobService.js';

const waitForTerminalStatus = async (
  service: ReturnType<typeof createCharacterTermScanJobService>,
  characterId: string,
) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const snapshot = service.get(characterId);
    if (snapshot?.status === 'completed' || snapshot?.status === 'failed') return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Character term scan job did not complete.');
};

test('buildCharacterTermScanSource includes character baseline text', () => {
  const source = buildCharacterTermScanSource({
    name: '샘플캐릭터',
    showName: '강샘플캐릭터',
    title: '이세계의 영웅',
    worldIntroduction: '화이트아웃과 래빗홀이 존재한다.',
    description: '샘플 마법를 지닌 오버히터.',
    instruction: '샘플캐릭터의 관점으로 응답한다.',
  });

  assert.match(source, /화이트아웃/);
  assert.match(source, /샘플 마법/);
  assert.match(source, /샘플캐릭터의 관점/);
});

test('character term scan jobs deduplicate unchanged source text', async () => {
  let callCount = 0;
  const service = createCharacterTermScanJobService(async (input) => {
    callCount += 1;
    return { characterId: input.characterId, extractedTermCount: 2, resolvedTermCount: 2 };
  });
  const input = {
    characterId: 'sample_character_spinoff',
    userId: 'user',
    sourceUpdatedAt: '2026-01-01T00:00:00.000Z',
    sourceText: '화이트아웃',
  };

  const first = service.enqueue(input);
  const second = service.enqueue(input);
  const completed = await waitForTerminalStatus(service, input.characterId);

  assert.equal(first.jobId, second.jobId);
  assert.equal(completed.status, 'completed');
  assert.equal(callCount, 1);
});

test('character term scan jobs rescan changed baseline text', async () => {
  let callCount = 0;
  const service = createCharacterTermScanJobService(async (input) => {
    callCount += 1;
    return { characterId: input.characterId, extractedTermCount: 1, resolvedTermCount: 1 };
  });

  service.enqueue({
    characterId: 'sample_character_spinoff',
    userId: 'user',
    sourceUpdatedAt: '2026-01-01T00:00:00.000Z',
    sourceText: '화이트아웃',
  });
  await waitForTerminalStatus(service, 'sample_character_spinoff');
  service.enqueue({
    characterId: 'sample_character_spinoff',
    userId: 'user',
    sourceUpdatedAt: '2026-01-02T00:00:00.000Z',
    sourceText: '화이트아웃과 래빗홀',
  });
  await waitForTerminalStatus(service, 'sample_character_spinoff');

  assert.equal(callCount, 2);
});
