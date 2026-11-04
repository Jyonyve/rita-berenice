import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldServeSpaFallback } from './spaFallbackUtils.js';

test('CSR shell serves the landing page and client routes on direct access or refresh', () => {
  for (const path of [
    '/',
    '/character',
    '/character/new',
    '/character/abc123',
    '/character/edit/abc123',
    '/chat',
    '/chat/session-1',
    '/user',
    '/history/history-1',
    '/document/session-1',
    '/lore',
    '/lore/some-lore',
    '/auth',
    '/auth/reset-password',
    '/error',
  ]) {
    assert.equal(shouldServeSpaFallback(path), true, `${path} should serve the CSR shell`);
  }
});

test('CSR shell never disguises unknown API routes as HTML', () => {
  for (const path of ['/api', '/api/', '/api/character', '/api/auth', '/api/auth/signin', '/api/user/get-me']) {
    assert.equal(shouldServeSpaFallback(path), false, `${path} must not serve the CSR shell`);
  }
});

test('CSR shell never bypasses private runtime image verification', () => {
  for (const path of [
    '/assets/character',
    '/assets/character/new_character.webp',
    '/assets/character/abc/portrait.webp',
    '/assets/profile/abc/avatar.webp',
    '/assets/user',
    '/assets/user/abc/avatar.webp',
  ]) {
    assert.equal(shouldServeSpaFallback(path), false, `${path} must not serve the CSR shell`);
  }
});

test('CSR shell never serves legacy temp originals', () => {
  for (const path of ['/temp_image', '/temp_image/foo.webp']) {
    assert.equal(shouldServeSpaFallback(path), false, `${path} must not serve the CSR shell`);
  }
});

test('CSR shell never disguises missing static assets as the shell', () => {
  for (const path of [
    '/js/app-abc123.js',
    '/assets/app-abc123.css',
    '/favicon.ico',
    '/site.webmanifest',
    '/logo.png',
    '/images/portrait.webp',
    '/fonts/app.woff2',
  ]) {
    assert.equal(shouldServeSpaFallback(path), false, `${path} must not serve the CSR shell`);
  }
});

test('CSR shell ignores query strings and rejects unknown browser paths', () => {
  assert.equal(shouldServeSpaFallback('/character?tab=lore'), true);
  assert.equal(shouldServeSpaFallback('/unknown-page'), false);
  assert.equal(shouldServeSpaFallback('/api/character?x=1'), false);
  assert.equal(shouldServeSpaFallback(''), false);
});
