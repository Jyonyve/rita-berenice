import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { CacheProvider } from '@emotion/react';
import createCache from '@emotion/cache';
import { CssBaseline, ThemeProvider } from '@mui/material';
import { parseChatEntries, StreamingChatEntryParser } from '@rita-berenice/shared/util';
import { getTheme } from '../../style/globalStyle.js';
import { StreamingChatText } from './StreamingChatText.js';

const renderStream = (input: string, localizeDirections = false) => {
  const parser = new StreamingChatEntryParser();
  const segments = parser.append(input);
  const cache = createCache({ key: 'mui' });

  return renderToStaticMarkup(
    <CacheProvider value={cache}>
      <ThemeProvider theme={getTheme('dark')}>
        <CssBaseline />
        <StreamingChatText segments={segments} localizeDirections={localizeDirections} />
      </ThemeProvider>
    </CacheProvider>,
  );
};

test('an open narrative tail is action-styled while dialogue and closed actions retain their styles', () => {
  const markup = renderStream('Hello. *She reaches for the cup.');
  assert.match(markup, /class="[^"]*assistantDialogue[^"]*"/);
  assert.match(markup, /class="[^"]*assistantAction[^"]*"/);
  assert.match(markup, />Hello\.<\/p>/);
  assert.match(markup, />She reaches for the cup\.<\/p>/);
  assert.match(markup, /data-stream-provisional="true"/);

  const withAnotherOpen = renderStream('Hello. *She reaches for the cup.* Then *she smiles');
  assert.equal((withAnotherOpen.match(/class="[^"]*assistantAction[^"]*"/g) ?? []).length, 2);
  assert.match(withAnotherOpen, />She reaches for the cup\.<\/p>/);
  assert.match(withAnotherOpen, />she smiles<\/p>/);
  assert.match(withAnotherOpen, /Hello\./);
});

test('streamed HTML remains sanitized and direction tokens use the final chat renderer', () => {
  const unsafe = renderStream('*She says <strong onclick="alert(1)">hello</strong><script>alert(2)</script>*');
  assert.match(unsafe, /<strong>hello<\/strong>/);
  assert.doesNotMatch(unsafe, /onclick|<script|<img/);

  const directions = renderStream('*{{CONTINUE}}*', true);
  assert.match(directions, /이어서 진행/);
});

test('closing a stream produces the same rendered segment semantics as the canonical parser', () => {
  const text = 'Dialogue *first action* then *second action*';
  const parser = new StreamingChatEntryParser();
  const segments = parser.append(text);
  const finalized = parser.finish();
  assert.deepEqual(
    segments.map(({ entry }) => entry),
    parseChatEntries(text, 'asterisk-actions'),
  );
  assert.deepEqual(finalized, parseChatEntries(text, 'asterisk-actions'));
});
