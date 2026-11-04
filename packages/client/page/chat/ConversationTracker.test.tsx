import assert from 'node:assert/strict';
import test from 'node:test';
import { TRACKER_PRESETS, LANG_KEYS } from '@rita-berenice/shared/config';
import { DEFAULT_LANG, langConstants } from '@rita-berenice/shared/config';
import { renderTrackerTemplate } from '@rita-berenice/shared/util';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildTrackerSrcDoc, ConversationTrackerDisplay, getTrackerDefinition } from './ConversationTracker.js';

test('tracker picker catalog contains the nine trusted presets and bilingual labels', () => {
  assert.equal(TRACKER_PRESETS.length, 9);
  assert.equal(new Set(TRACKER_PRESETS.map(({ id }) => id)).size, 9);
  assert.ok(langConstants[LANG_KEYS.TRACKER_PRESET][DEFAULT_LANG === 'kor' ? 'kor' : 'eng']);
  assert.ok(langConstants[LANG_KEYS.TRACKER_PRESET_NONE].kor);
  assert.ok(langConstants[LANG_KEYS.TRACKER_PRESET_NONE].eng);
});

test('tracker renderer resolves only the matching preset version', () => {
  const [preset] = TRACKER_PRESETS;
  assert.ok(preset);
  assert.equal(
    getTrackerDefinition({
      preset: { id: preset.id, name: preset.name, version: preset.version },
      characterName: 'Rita',
      userName: 'Alex',
      status: 'complete',
      values: {},
    }),
    preset,
  );
  assert.equal(
    getTrackerDefinition({
      preset: { id: preset.id, name: preset.name, version: 'old-version' },
      characterName: 'Rita',
      userName: 'Alex',
      status: 'complete',
      values: {},
    }),
    undefined,
  );
});

test('tracker HTML is isolated, responsive, and has one disclosure for native and plain templates', () => {
  const plain = buildTrackerSrcDoc('<section>state</section>', 'Tracker');
  assert.equal((plain.match(/<details\b/g) ?? []).length, 1);
  assert.match(plain, /default-src 'none'/);
  assert.match(plain, /name="viewport"/);
  const authored = buildTrackerSrcDoc('<details><summary>State</summary><p>Body</p></details>', 'Tracker');
  assert.equal((authored.match(/<details\b/g) ?? []).length, 1);
  assert.doesNotMatch(authored, /<script\b/i);
  const preset = TRACKER_PRESETS.find(({ id }) => !id.endsWith('-legacy'));
  assert.ok(preset);
  const values = Object.fromEntries(
    preset.fields.map(({ key, presentation }) => [key, presentation === 'percent' ? '50' : 'ok']),
  );
  const markup = renderToStaticMarkup(
    <ConversationTrackerDisplay
      tracker={{
        preset: { id: preset.id, name: preset.name, version: preset.version },
        characterName: 'Rita',
        userName: 'Alex',
        status: 'complete',
        values,
      }}
    />,
  );
  assert.match(markup, /sandbox="allow-same-origin"/);
  assert.doesNotMatch(markup, /sandbox="[^"]*allow-scripts/);
  assert.match(markup, /srcdoc=/i);
});

test('all trusted presets retain one initially closed disclosure without nesting complete documents', () => {
  for (const preset of TRACKER_PRESETS) {
    assert.equal((preset.htmlTemplate.match(/<details\b/gi) ?? []).length, 1, preset.id);
    assert.doesNotMatch(preset.htmlTemplate, /<details\b[^>]*\bopen(?:\s|=|>)/i, preset.id);
    const values = Object.fromEntries(
      preset.fields.map(({ key, presentation }) => [key, presentation === 'percent' ? '50' : 'example']),
    );
    const rendered = renderTrackerTemplate(preset, values, { characterName: 'Rita', userName: 'Alex' });
    const doc = buildTrackerSrcDoc(rendered, preset.name);
    assert.equal((doc.match(/<details\b/gi) ?? []).length, 1, preset.id);
    if (/<html\b/i.test(preset.htmlTemplate)) {
      assert.equal((doc.match(/<html\b/gi) ?? []).length, 1, preset.id);
      assert.equal((doc.match(/<head\b/gi) ?? []).length, 1, preset.id);
      assert.equal((doc.match(/<body\b/gi) ?? []).length, 1, preset.id);
    }
  }
});

test('tracker values render as escaped text in the isolated document', () => {
  const preset = TRACKER_PRESETS.find(({ fields }) => fields.some(({ key }) => key === 'summary'));
  assert.ok(preset);
  const values = Object.fromEntries(
    preset.fields.map(({ key, presentation }) => [
      key,
      presentation === 'percent' ? '50' : key === 'summary' ? '<img src=x onerror=alert(1)>' : 'ok',
    ]),
  );
  const html = renderTrackerTemplate(preset, values, { characterName: 'Rita', userName: 'Alex' });
  assert.ok(html);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(html, /<img src=x/i);
});

test('the two legacy presets render native SafeRichText disclosures with separate rows', () => {
  for (const preset of TRACKER_PRESETS.filter(({ id }) => id.endsWith('-legacy'))) {
    const values = Object.fromEntries(
      preset.fields.map(({ key, presentation }) => [key, presentation === 'percent' ? '50' : 'value']),
    );
    const markup = renderToStaticMarkup(
      <ConversationTrackerDisplay
        tracker={{
          preset: { id: preset.id, name: preset.name, version: preset.version },
          characterName: 'Rita',
          userName: 'Alex',
          status: 'complete',
          values,
        }}
      />,
    );

    assert.equal((markup.match(/<details\b/gi) ?? []).length, 1, preset.id);
    assert.equal((markup.match(/<summary\b/gi) ?? []).length, 1, preset.id);
    if (preset.id === 'starter-spinoff-legacy') {
      assert.equal((markup.match(/<p\b/gi) ?? []).length, 3, preset.id);
      assert.match(markup, /\[🌟현 안정도 50%\]\[📅value · value · value\]/, preset.id);
      assert.doesNotMatch(markup, /\[📍/, preset.id);
    }
    assert.match(markup, /assistantAction/, preset.id);
    assert.doesNotMatch(markup, /<details\b[^>]*\bopen(?:\s|=|>)/i, preset.id);
    assert.doesNotMatch(markup, /<iframe\b/i, preset.id);
  }
});

test('the seven authored presets remain sandboxed iframe documents', () => {
  for (const preset of TRACKER_PRESETS.filter(({ id }) => !id.endsWith('-legacy'))) {
    const values = Object.fromEntries(
      preset.fields.map(({ key, presentation }) => [key, presentation === 'percent' ? '50' : 'value']),
    );
    const markup = renderToStaticMarkup(
      <ConversationTrackerDisplay
        tracker={{
          preset: { id: preset.id, name: preset.name, version: preset.version },
          characterName: 'Rita',
          userName: 'Alex',
          status: 'complete',
          values,
        }}
      />,
    );

    assert.equal((markup.match(/<iframe\b/gi) ?? []).length, 1, preset.id);
    assert.match(markup, /sandbox="allow-same-origin"/, preset.id);
    assert.doesNotMatch(markup, /sandbox="[^"]*allow-scripts/i, preset.id);
  }
});
