export type RerollDisplayPhase = 'idle' | 'pending' | 'streaming';

export interface TempTurnEditState {
  isEditing: boolean;
  isSaving: boolean;
}

export const canDispatchReroll = (state: {
  editState: TempTurnEditState;
  isProcessing: boolean;
  hasEditedRequest: boolean;
}): boolean =>
  !state.editState.isEditing && !state.editState.isSaving && !state.isProcessing && !state.hasEditedRequest;

export const shouldShowRerollControl = (editState: TempTurnEditState, hasResponse: boolean): boolean =>
  !editState.isEditing && !editState.isSaving && hasResponse;

/** Keep a provisional response hidden until its replacement finishes or the reroll stops. */
export const shouldHideTempResponse = (phase: RerollDisplayPhase, hasResponse: boolean): boolean =>
  hasResponse && phase !== 'idle';
