import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { TermDeleteRequestCoordinator } from './termDeleteRequestCoordinator.js';

describe('term delete request fences', () => {
  it('ignores an old preview after a newer preview starts', () => {
    const c = new TermDeleteRequestCoordinator();
    const old = c.begin('preview');
    const newest = c.begin('preview');
    assert.equal(c.current('preview', old), false);
    assert.equal(c.current('preview', newest), true);
  });

  it('keeps apply cleanup valid when catch-triggered preview advances generation', () => {
    const c = new TermDeleteRequestCoordinator();
    const apply = c.begin('apply');
    c.begin('preview');
    assert.equal(c.applyCurrent(apply), true);
    assert.equal(c.current('preview', apply), false);
  });

  it('makes apply success terminal so every older preview settlement is ignored', () => {
    const c = new TermDeleteRequestCoordinator();
    const preview = c.begin('preview');
    const apply = c.begin('apply');
    assert.equal(c.completeApply(apply), true);
    assert.equal(c.current('preview', preview), false);
    assert.equal(c.applyCurrent(apply), false);
    assert.equal(c.begin('preview'), 0);
    assert.equal(c.begin('apply'), 0);
  });

  it('ignores deferred preview success, error, and finally after apply completes', async () => {
    let settlePreview!: () => void;
    const previewPromise = new Promise<void>((resolve) => {
      settlePreview = resolve;
    });
    let rejectPreview!: () => void;
    const rejectedPreview = new Promise<void>((_resolve, reject) => {
      rejectPreview = () => reject(new Error('stale preview'));
    });
    const c = new TermDeleteRequestCoordinator();
    const preview = c.begin('preview');
    const apply = c.begin('apply');
    assert.equal(c.completeApply(apply), true);

    settlePreview();
    await previewPromise;
    assert.equal(c.current('preview', preview), false);
    rejectPreview();
    await rejectedPreview.catch(() => undefined);
    assert.equal(c.current('preview', preview), false);
  });

  it('keeps a terminal success fence local to one mount and allows a fresh remount', () => {
    const mounted = new TermDeleteRequestCoordinator();
    const apply = mounted.begin('apply');
    assert.equal(mounted.completeApply(apply), true);
    const remount = new TermDeleteRequestCoordinator();
    const preview = remount.begin('preview');
    assert.notEqual(preview, 0);
    assert.equal(remount.current('preview', preview), true);
  });

  it('invalidates stale settlements and unmount settlements', () => {
    const c = new TermDeleteRequestCoordinator();
    const first = c.begin('preview');
    c.invalidate();
    assert.equal(c.current('preview', first), false);
    const second = c.begin('preview');
    c.unmount();
    assert.equal(c.current('preview', second), false);
    assert.equal(c.applyCurrent(second), false);
  });

  it('allows StrictMode effect replay to request again on the same coordinator', () => {
    const c = new TermDeleteRequestCoordinator();
    const first = c.begin('preview');
    c.unmount();
    assert.equal(c.current('preview', first), false);
    c.mount();
    const request = c.begin('preview');
    assert.notEqual(request, 0);
    assert.equal(c.current('preview', request), true);
    assert.equal(c.current('preview', first), false);
  });

  it('does not reactivate a coordinator after a successful apply', () => {
    const c = new TermDeleteRequestCoordinator();
    const apply = c.begin('apply');
    assert.equal(c.completeApply(apply), true);
    c.unmount();
    c.mount();
    assert.equal(c.begin('preview'), 0);
  });
});
