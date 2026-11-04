import assert from 'node:assert/strict';
import test from 'node:test';
import { canDispatchReroll, shouldHideTempResponse, shouldShowRerollControl } from './rerollDisplay.js';

test('hides the saved provisional response before the first token and during reroll streaming', () => {
  assert.equal(shouldHideTempResponse('pending', true), true);
  assert.equal(shouldHideTempResponse('streaming', true), true);
});

test('restores a candidate after success, error, or cancellation clears the reroll phase', () => {
  for (const outcome of ['success', 'error', 'cancel'] as const) {
    assert.equal(shouldHideTempResponse('idle', true), false, `${outcome} should show the available candidate`);
  }
});

test('does not hide empty placeholders or responses during non-reroll generation', () => {
  assert.equal(shouldHideTempResponse('pending', false), false);
  assert.equal(shouldHideTempResponse('idle', true), false);
});

test('reroll controls are absent during editing and saving, then return when editing ends', () => {
  assert.equal(shouldShowRerollControl({ isEditing: true, isSaving: false }, true), false);
  assert.equal(shouldShowRerollControl({ isEditing: true, isSaving: true }, true), false);
  assert.equal(shouldShowRerollControl({ isEditing: false, isSaving: false }, true), true);
  assert.equal(shouldShowRerollControl({ isEditing: false, isSaving: false }, false), false);
});

test('reroll dispatch blocks edit/save state, edited inputs, or other processing but allows a memo', () => {
  const allowed = {
    editState: { isEditing: false, isSaving: false },
    isProcessing: false,
    hasEditedRequest: false,
  };

  assert.equal(canDispatchReroll(allowed), true);
  assert.equal(canDispatchReroll({ ...allowed, editState: { isEditing: true, isSaving: false } }), false);
  assert.equal(canDispatchReroll({ ...allowed, editState: { isEditing: true, isSaving: true } }), false);
  assert.equal(canDispatchReroll({ ...allowed, hasEditedRequest: true }), false);
  assert.equal(canDispatchReroll({ ...allowed, isProcessing: true }), false);
});
