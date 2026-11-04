import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { estimateTokensUpperBound, utf8ByteLength } from './tokenEstimateUtils.js';

const sourceOf = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');

test('empty and single-character strings keep an exact byte bound', () => {
  assert.equal(estimateTokensUpperBound(''), 0);
  assert.equal(utf8ByteLength(''), 0);
  assert.equal(estimateTokensUpperBound('a'), 1);
  assert.equal(estimateTokensUpperBound('hello'), 5);
});

test('ASCII English is measured one byte per character', () => {
  const text = 'The quick brown fox jumps over the lazy dog.';
  assert.equal(estimateTokensUpperBound(text), text.length);
  assert.equal(estimateTokensUpperBound(text), Buffer.byteLength(text, 'utf8'));
});

test('Korean is measured by UTF-8 bytes, not UTF-16 code units', () => {
  const text = '한국어 문장';
  assert.equal(utf8ByteLength(text), 16);
  assert.ok(estimateTokensUpperBound(text) > text.length);
  assert.equal(estimateTokensUpperBound(text), utf8ByteLength(text));
});

test('emoji and astral characters are counted by their full UTF-8 length', () => {
  assert.equal(estimateTokensUpperBound('😀'), 4);
  assert.equal(estimateTokensUpperBound('👩‍👩‍👧‍👦'), Buffer.byteLength('👩‍👩‍👧‍👦', 'utf8'));
  assert.ok(estimateTokensUpperBound('😀') > '😀'.length);
});

test('the estimate is exactly the UTF-8 byte upper bound for any input', () => {
  for (const text of ['', 'a', '한국어', '😀🎉🚀', 'mixed 한글 😀 text']) {
    assert.ok(estimateTokensUpperBound(text) >= utf8ByteLength(text));
    assert.equal(estimateTokensUpperBound(text), utf8ByteLength(text));
  }
});

test('runtime source files no longer import tiktoken', () => {
  const runtimeSources = ['queryUtils.ts', '../service/llmService.ts', '../service/embeddingService.ts'];
  for (const relativePath of runtimeSources) {
    const source = sourceOf(relativePath);
    assert.equal(
      /from\s+['"]tiktoken['"]|require\(\s*['"]tiktoken['"]\s*\)/.test(source),
      false,
      `${relativePath} still references tiktoken`,
    );
  }
});
