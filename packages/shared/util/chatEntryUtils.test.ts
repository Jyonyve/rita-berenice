import assert from 'node:assert/strict';
import test from 'node:test';
import { displayLengthLimitedOpenAction, parseChatEntries, StreamingChatEntryParser } from './chatEntryUtils.js';

const everyPartition = (text: string): string[][] => {
  const partitions: string[][] = [];
  const boundaryCount = Math.max(text.length - 1, 0);

  for (let mask = 0; mask < 2 ** boundaryCount; mask += 1) {
    const chunks: string[] = [];
    let start = 0;
    for (let boundary = 0; boundary < boundaryCount; boundary += 1) {
      if (mask & (1 << boundary)) {
        chunks.push(text.slice(start, boundary + 1));
        start = boundary + 1;
      }
    }
    if (start < text.length) chunks.push(text.slice(start));
    partitions.push(chunks);
  }

  return partitions;
};

const parseChunks = (chunks: string[]) => {
  const parser = new StreamingChatEntryParser();
  chunks.forEach((chunk) => parser.append(chunk));
  return parser.finish();
};

test('finalized stream parsing matches the canonical parser for every partition of short marker cases', () => {
  for (const text of ['*a*', '**x**', '*a**b*']) {
    for (const chunks of everyPartition(text)) {
      assert.deepEqual(parseChunks(chunks), parseChatEntries(text, 'asterisk-actions'), JSON.stringify(chunks));
    }
  }
});

test('finalized stream parsing matches the canonical parser across varied spans, line breaks, and escapes', () => {
  const examples = [
    'Are you awake?\n*She waits by the door.*\nI brought coffee.',
    'First *one* and *two* last',
    '**bold** and ***triple***',
    '*outer *inner-looking* tail',
    String.raw`\*escaped-looking* marker`,
    'line\r\n*action\r\nwith a newline*ending',
  ];

  for (const text of examples) {
    const partitions = Array.from({ length: text.length + 1 }, (_, split) => [text.slice(0, split), text.slice(split)]);
    partitions.push(Array.from(text));
    partitions.push([text.slice(0, 3), text.slice(3, 8), text.slice(8)]);

    for (const chunks of partitions) {
      assert.deepEqual(parseChunks(chunks), parseChatEntries(text, 'asterisk-actions'), JSON.stringify(chunks));
    }
  }
});

test('an opening marker styles only its current tail and the closing marker keeps its stable identity', () => {
  const parser = new StreamingChatEntryParser();
  const opened = parser.append('Before *closed* between *open span');

  assert.deepEqual(
    opened.map(({ entry, provisional }) => [entry.type, entry.prompt, provisional]),
    [
      ['dialogue', 'Before', false],
      ['action', 'closed', false],
      ['dialogue', 'between', false],
      ['action', 'open span', true],
    ],
  );

  const completed = parser.append('* and *second span* tail');
  assert.deepEqual(
    completed.slice(0, 4).map(({ key, entry }) => [key, entry.type, entry.prompt]),
    [
      [0, 'dialogue', 'Before'],
      [1, 'action', 'closed'],
      [2, 'dialogue', 'between'],
      [3, 'action', 'open span'],
    ],
  );
  assert.equal(completed[3]?.provisional, false);
  assert.deepEqual(
    parser.finish(),
    parseChatEntries('Before *closed* between *open span* and *second span* tail', 'asterisk-actions'),
  );
});

test('an unmatched tail previews as action but finish resolves it as literal dialogue', () => {
  const parser = new StreamingChatEntryParser();
  const display = parser.append('Plain *unfinished narrative');

  assert.deepEqual(
    display.map(({ entry, provisional }) => [entry.type, entry.prompt, provisional]),
    [
      ['dialogue', 'Plain', false],
      ['action', 'unfinished narrative', true],
    ],
  );
  assert.deepEqual(parser.finish(), parseChatEntries('Plain *unfinished narrative', 'asterisk-actions'));
});

test('empty streams and reset do not carry marker state into the next response', () => {
  const parser = new StreamingChatEntryParser();
  assert.deepEqual(parser.append(''), []);
  assert.deepEqual(parser.append('*unfinished'), [
    { key: 0, entry: { type: 'action', prompt: 'unfinished' }, provisional: true },
  ]);

  parser.reset();
  assert.deepEqual(parser.append('new *response*'), [
    { key: 0, entry: { type: 'dialogue', prompt: 'new' }, provisional: false },
    { key: 1, entry: { type: 'action', prompt: 'response' }, provisional: false },
  ]);
  assert.deepEqual(parser.finish(), parseChatEntries('new *response*', 'asterisk-actions'));
});

test('length-limit display recovery styles only a nonempty unmatched tail without changing source entries', () => {
  const text = 'Before *closed* then *open narrative';
  const source = parseChatEntries(text, 'asterisk-actions');
  assert.deepEqual(displayLengthLimitedOpenAction(source), [
    { type: 'dialogue', prompt: 'Before' },
    { type: 'action', prompt: 'closed' },
    { type: 'dialogue', prompt: 'then' },
    { type: 'action', prompt: 'open narrative' },
  ]);
  assert.deepEqual(source, parseChatEntries(text, 'asterisk-actions'));
  for (const normal of ['A closed *action*', 'Literal trailing *', 'Empty pair **']) {
    assert.deepEqual(
      displayLengthLimitedOpenAction(parseChatEntries(normal, 'asterisk-actions')),
      parseChatEntries(normal, 'asterisk-actions'),
    );
  }
});
