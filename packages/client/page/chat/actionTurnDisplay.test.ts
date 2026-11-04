import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessageSet } from '@rita-berenice/shared/domain';
import { LANG_KEYS } from '@rita-berenice/shared/config';
import { getLangText } from '../../util/translateUtils.js';
import {
  createRequestEditorState,
  buildEditRerollInput,
  buildCandidateFinalizationCdo,
  getSavedCandidateRequest,
  getRerollRequestContext,
  getGeneratedCandidateIndex,
  getComposerMode,
  highlightContinueSuggestion,
  getTempRequestEditorText,
  requestEditorToDraft,
  saveCandidateAndClose,
  selectContinueSuggestion,
  shouldShowContinueSuggestion,
  shouldSelectContinueSuggestionForKey,
  updateRequestEditorText,
  unwrapContinueChip,
} from './actionTurnDisplay.js';

const continueSet = {
  setNo: 0,
  request: { role: 'system', actionKind: 'continue', entries: [], showName: 'Server action' },
  response: { entries: [{ type: 'dialogue', prompt: 'A response.' }] },
} as unknown as ChatMessageSet;
const textSet = {
  ...continueSet,
  request: { role: 'user', entries: [{ type: 'dialogue', prompt: 'Ask this.' }], showName: 'Reader' },
} as unknown as ChatMessageSet;

test('typed @ opens the Continue suggestion, while literal and quoted @ text remain ordinary text', () => {
  const emptyState = createRequestEditorState(textSet.request);
  assert.equal(shouldShowContinueSuggestion(updateRequestEditorText(emptyState, '@')), true);
  assert.equal(shouldShowContinueSuggestion(updateRequestEditorText(emptyState, 'mail me @home')), false);
  const literal = requestEditorToDraft(textSet, updateRequestEditorText(emptyState, 'say "@continue"'), 'Reader');
  assert.equal(literal.actionKind, undefined);
  assert.deepEqual(literal.entries, [{ type: 'dialogue', prompt: 'say "@continue"' }]);
});

test('selecting Continue creates the action chip; Backspace unwraps to editable, unselected text', () => {
  const selected = selectContinueSuggestion();
  assert.equal(selected.mode, 'continue');
  const unwrapped = unwrapContinueChip('@continue');
  assert.deepEqual(unwrapped, { mode: 'text', text: '@continue', suggestionOpen: false, suggestionActive: false });
  assert.equal(shouldShowContinueSuggestion(unwrapped), false);
  const action = requestEditorToDraft(continueSet, selected, 'Reader');
  assert.equal(action.actionKind, 'continue');
  assert.deepEqual(action.entries, []);
  const normal = requestEditorToDraft(continueSet, updateRequestEditorText(unwrapped, ''), 'Reader');
  assert.equal(normal.actionKind, undefined);
  assert.deepEqual(normal.entries, []);
});

test('finalization CDO follows the selected candidate set number and its exact messages', () => {
  const candidate = { ...textSet, setNo: 7 };
  const cdo = buildCandidateFinalizationCdo({ userId: 'user-id', sessionId: 'session-id', sequence: 12 }, candidate);
  assert.equal(cdo.tempSetNo, 7);
  assert.equal(cdo.request, candidate.request);
  assert.equal(cdo.response, candidate.response);
  assert.equal(cdo.sequence, 12);
});

test('editing a text candidate preserves its saved content and action-to-text starts empty', () => {
  assert.equal(getTempRequestEditorText(textSet.request), 'Ask this.');
  assert.deepEqual(createRequestEditorState(continueSet.request), { mode: 'continue' });
  const draft = requestEditorToDraft(
    textSet,
    updateRequestEditorText(createRequestEditorState(textSet.request), 'A typo fixed.'),
    'Reader',
  );
  assert.equal(draft.actionKind, undefined);
  assert.equal(draft.showName, 'Reader');
  assert.deepEqual(draft.entries, [{ type: 'dialogue', prompt: 'A typo fixed.' }]);
});

test('ordinary Save edits a candidate while a reroll memo is kept out of its conversation entries', () => {
  const edited = requestEditorToDraft(
    textSet,
    updateRequestEditorText(createRequestEditorState(textSet.request), 'Corrected input'),
    'Reader',
  );
  const reroll = buildEditRerollInput(edited, 'Keep the same point of view.');
  assert.ok('entries' in reroll.request);
  if (!('entries' in reroll.request)) return;
  assert.deepEqual(reroll.request.entries, [{ type: 'dialogue', prompt: 'Corrected input' }]);
  assert.deepEqual(reroll.memo, 'Keep the same point of view.');
  assert.deepEqual(reroll.request.entries, edited.entries);
  assert.equal(getSavedCandidateRequest(textSet).entries[0].prompt, 'Ask this.');
});

test('memo-only rerolls use the saved request context and no-note rerolls need no request override', () => {
  assert.equal(getRerollRequestContext(undefined, textSet.request, ''), undefined);
  assert.equal(getRerollRequestContext(undefined, textSet.request, 'Use a quieter tone.'), textSet.request);
  const unsavedDraft = { ...textSet.request, entries: [{ type: 'dialogue' as const, prompt: 'Unsaved edit' }] };
  assert.equal(getRerollRequestContext(unsavedDraft, textSet.request, 'Use a quieter tone.'), unsavedDraft);
});

test('switching back to an older candidate reads that candidate’s saved request', () => {
  const older = {
    ...textSet,
    setNo: 1,
    request: { ...textSet.request, entries: [{ type: 'dialogue' as const, prompt: 'Older saved ask' }] },
  };
  assert.equal(getSavedCandidateRequest(older).entries[0].prompt, 'Older saved ask');
  assert.equal(getSavedCandidateRequest(textSet).entries[0].prompt, 'Ask this.');
});

test('a stream replay selects its own candidate when a later one already exists', () => {
  const sets = [
    { ...textSet, response: { ...textSet.response, generationId: 'replayed-generation' } },
    { ...textSet, setNo: 1, response: { ...textSet.response, generationId: 'later-generation' } },
  ];
  assert.equal(getGeneratedCandidateIndex(sets, 'replayed-generation'), 0);
  assert.equal(getGeneratedCandidateIndex(sets, 'later-generation'), 1);
  assert.equal(getGeneratedCandidateIndex(sets), 1);
});

test('empty composer selects Continue and nonempty composer selects a new text request', () => {
  assert.equal(getComposerMode(''), 'continue');
  assert.equal(getComposerMode('  \n'), 'continue');
  assert.equal(getComposerMode('A new request'), 'send');
});

test('suggestion keyboard selection accepts Enter and ArrowDown but leaves IME composition untouched', () => {
  const suggestion = updateRequestEditorText(createRequestEditorState(textSet.request), '@');
  assert.equal(shouldSelectContinueSuggestionForKey(suggestion, 'Enter', false), true);
  assert.equal(shouldSelectContinueSuggestionForKey(suggestion, 'ArrowDown', false), false);
  const highlighted = highlightContinueSuggestion(suggestion);
  assert.equal(highlighted.mode === 'text' && highlighted.suggestionActive, true);
  assert.equal(shouldSelectContinueSuggestionForKey(suggestion, 'Enter', true), false);
  assert.equal(shouldSelectContinueSuggestionForKey(suggestion, 'Escape', false), false);
});

test('new command and reroll copy has Korean and English catalog entries', () => {
  assert.equal(getLangText(LANG_KEYS.CONTINUE_ACTION_LABEL, 'kor'), '이어서 진행');
  assert.equal(getLangText(LANG_KEYS.CONTINUE_ACTION_LABEL, 'eng'), 'Continue');
  assert.equal(getLangText(LANG_KEYS.CONTINUE_COMMAND_TEXT, 'kor'), '@continue');
  assert.equal(getLangText(LANG_KEYS.CONTINUE_COMMAND_TEXT, 'eng'), '@continue');
  assert.equal(getLangText(LANG_KEYS.REQUEST_EDITOR_PLACEHOLDER, 'kor'), '이어서 진행하려면 @를 입력하세요.');
  assert.equal(getLangText(LANG_KEYS.REQUEST_EDITOR_PLACEHOLDER, 'eng'), 'Type @ to continue the story.');
  assert.equal(getLangText(LANG_KEYS.REROLL_NOTE_LABEL, 'kor'), '이번 리롤에 바라는 점');
  assert.equal(getLangText(LANG_KEYS.REROLL_NOTE_LABEL, 'eng'), 'What you’d like in this reroll');
  assert.equal(
    getLangText(LANG_KEYS.REROLL_NOTE_HELP, 'kor'),
    '이번 답변을 만들 때만 참고하며 대화 기록에는 추가되지 않습니다.',
  );
  assert.equal(
    getLangText(LANG_KEYS.REROLL_NOTE_HELP, 'eng'),
    'Used only for this response and not added to the conversation.',
  );
  assert.equal(
    getLangText(LANG_KEYS.TEMP_TURN_SAVE_FAILED, 'kor'),
    '임시 턴을 저장하지 못했습니다. 변경 사항을 확인하고 다시 시도해 주세요.',
  );
  assert.equal(
    getLangText(LANG_KEYS.TEMP_TURN_SAVE_FAILED, 'eng'),
    'The temporary turn could not be saved. Check the changes and try again.',
  );
  assert.equal(
    getLangText(LANG_KEYS.REROLL_MISSING_CONTEXT, 'kor'),
    '다시 생성할 응답을 찾지 못했습니다. 대화를 새로고침한 뒤 다시 시도해 주세요.',
  );
  assert.equal(
    getLangText(LANG_KEYS.REROLL_MISSING_CONTEXT, 'eng'),
    'The response to reroll could not be found. Refresh the conversation and try again.',
  );
  assert.equal(getLangText(LANG_KEYS.REROLL_FAILED, 'kor'), '응답을 다시 만들지 못했습니다. 다시 시도해 주세요.');
  assert.equal(
    getLangText(LANG_KEYS.REROLL_FAILED, 'eng'),
    'The response could not be generated again. Please try again.',
  );
  assert.equal(
    getLangText(LANG_KEYS.CONTINUE_GENERATION_FAILED, 'kor'),
    '이야기를 이어서 만들지 못했습니다. 다시 시도해 주세요.',
  );
  assert.equal(
    getLangText(LANG_KEYS.CONTINUE_GENERATION_FAILED, 'eng'),
    'The story could not be continued. Please try again.',
  );
});

test('Save closes the editor only after persistence succeeds and leaves it open on failure', async () => {
  let closeCount = 0;
  const close = () => {
    closeCount += 1;
  };
  assert.equal(await saveCandidateAndClose(async () => false, close), false);
  assert.equal(
    await saveCandidateAndClose(async () => {
      throw new Error('stale version');
    }, close),
    false,
  );
  assert.equal(closeCount, 0);
  assert.equal(await saveCandidateAndClose(async () => true, close), true);
  assert.equal(closeCount, 1);
});
