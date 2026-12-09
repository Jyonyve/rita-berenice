import type { ChatMessage, ChatMessageSet, ChatTurnCdo } from '@rita-berenice/shared/domain';
import { parseTextToEntries, parseEntriesToText } from '../../util/chatParseUtils.js';

export type TempRequestMode = 'text' | 'continue';
export type ComposerMode = 'continue' | 'send';
export type RequestEditorState =
  | { mode: 'text'; text: string; suggestionOpen: boolean; suggestionActive: boolean }
  | { mode: 'continue' };

export const shouldShowUserMessage = (actionKind?: 'continue'): boolean => actionKind !== 'continue';

/** Pin finalization to the exact selected candidate so server-owned tracker data follows it. */
export const buildCandidateFinalizationCdo = (
  identity: Pick<ChatTurnCdo, 'userId' | 'sessionId' | 'sequence'>,
  candidate: ChatMessageSet,
): ChatTurnCdo => ({
  ...identity,
  tempSetNo: candidate.setNo,
  request: candidate.request,
  response: candidate.response,
});

export const getComposerMode = (value: string): ComposerMode => (value.trim() ? 'send' : 'continue');

export const getTempRequestMode = (request: ChatMessage): TempRequestMode =>
  request.actionKind === 'continue' ? 'continue' : 'text';

export const getTempRequestEditorText = (request: ChatMessage): string =>
  request.actionKind === 'continue' ? '' : parseEntriesToText(request.entries);

export const createRequestEditorState = (request: ChatMessage): RequestEditorState =>
  request.actionKind === 'continue'
    ? { mode: 'continue' }
    : { mode: 'text', text: getTempRequestEditorText(request), suggestionOpen: false, suggestionActive: false };

/** Literal @ text remains text; only selecting the suggestion creates the action. */
export const updateRequestEditorText = (state: RequestEditorState, text: string): RequestEditorState => ({
  mode: 'text',
  text,
  suggestionOpen: text === '@',
  suggestionActive: false,
});

export const selectContinueSuggestion = (): RequestEditorState => ({ mode: 'continue' });

/** Backspace unwraps the chip into an ordinary command string without selecting it again. */
export const unwrapContinueChip = (commandText: string): RequestEditorState => ({
  mode: 'text',
  text: commandText,
  suggestionOpen: false,
  suggestionActive: false,
});

export const buildTempRequestDraft = (
  set: ChatMessageSet,
  mode: TempRequestMode,
  text: string,
  userShowName: string,
): ChatMessage => {
  if (mode === 'continue') {
    return { ...set.request, role: 'system', showName: 'Server action', actionKind: 'continue', entries: [] };
  }
  return {
    ...set.request,
    role: 'user',
    showName: userShowName,
    actionKind: undefined,
    entries: parseTextToEntries(text),
  };
};

export const requestEditorToDraft = (
  set: ChatMessageSet,
  state: RequestEditorState,
  userShowName: string,
): ChatMessage => buildTempRequestDraft(set, state.mode, state.mode === 'text' ? state.text : '', userShowName);

export const shouldShowContinueSuggestion = (state: RequestEditorState): boolean =>
  state.mode === 'text' && state.suggestionOpen && state.text === '@';

export const highlightContinueSuggestion = (state: RequestEditorState): RequestEditorState =>
  state.mode === 'text' && shouldShowContinueSuggestion(state) ? { ...state, suggestionActive: true } : state;

export const shouldSelectContinueSuggestionForKey = (
  state: RequestEditorState,
  key: string,
  isComposing: boolean,
): boolean => !isComposing && shouldShowContinueSuggestion(state) && key === 'Enter';

/** Toolbar rerolls deliberately read the saved candidate, never an editor draft. */
export const getSavedCandidateRequest = (set: ChatMessageSet): ChatMessage => set.request;

/** Use the saved request as memo context; only the legacy edit path can supply a different draft. */
export const getRerollRequestContext = (
  editedRequest: ChatMessage | undefined,
  savedRequest: ChatMessage,
  memo: string,
): ChatMessage | undefined => editedRequest ?? (memo.trim() ? savedRequest : undefined);

/** A replay can return a turn that has since gained another candidate; select its own result. */
export const getGeneratedCandidateIndex = (
  sets: ChatMessageSet[],
  generationId?: string,
  fallbackIndex = sets.length - 1,
): number => {
  if (generationId) {
    const replayedIndex = sets.findIndex((set) => set.response.generationId === generationId);
    if (replayedIndex >= 0) return replayedIndex;
  }
  return fallbackIndex;
};

/** Preserve the selected candidate by stable setNo when a same-session temporary turn is reloaded. */
export const getRefreshedCandidateIndex = (
  previousTurn: { sessionId: string; sequence: number; chatTurnSets: ChatMessageSet[] } | undefined,
  previousIndex: number,
  nextTurn: { sessionId: string; sequence: number; chatTurnSets: ChatMessageSet[] },
): number => {
  if (previousTurn?.sessionId === nextTurn.sessionId && previousTurn.sequence === nextTurn.sequence) {
    const selectedSetNo = previousTurn.chatTurnSets[previousIndex]?.setNo;
    const preservedIndex = nextTurn.chatTurnSets.findIndex((set) => set.setNo === selectedSetNo);
    if (preservedIndex >= 0) return preservedIndex;
  }
  return nextTurn.chatTurnSets.length - 1;
};

/** The memo is request metadata for one generation, not another chat entry. */
export const buildEditRerollInput = (
  request: ChatMessage,
  memo: string,
): {
  request: { actionKind: 'continue' } | { entries: ChatMessage['entries'] };
  memo?: string;
} => ({
  request: request.actionKind === 'continue' ? { actionKind: 'continue' } : { entries: request.entries },
  ...(memo.trim() ? { memo: memo.trim() } : {}),
});

export const saveCandidateAndClose = async (save: () => Promise<boolean>, close: () => void): Promise<boolean> => {
  try {
    if (!(await save())) return false;
    close();
    return true;
  } catch {
    return false;
  }
};
