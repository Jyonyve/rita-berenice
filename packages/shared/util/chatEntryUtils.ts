import { ChatEntry } from '../domain/chat/chat.type.js';

export type ChatEntrySyntax = 'asterisk-actions' | 'quoted-dialogue';

export interface StreamingChatEntrySegment {
  /** Stable for a segment's lifetime, including when an open action becomes complete. */
  key: number;
  entry: ChatEntry;
  /** True while the segment still depends on more stream text for its final interpretation. */
  provisional: boolean;
}

const normalizeLineBreaks = (text: string) => text.replace(/\r\n|\r/g, '\n');

const normalizeQuotes = (text: string) =>
  text.replace(/[\u201c\u201d\u201e\u201f]/g, '"').replace(/[\u2018\u2019\u201a\u201b]/g, "'");

const appendEntry = (entries: ChatEntry[], type: ChatEntry['type'], prompt: string) => {
  const normalizedPrompt = normalizeLineBreaks(prompt).trim();
  if (!normalizedPrompt) return;

  const previous = entries.at(-1);
  if (previous?.type === type) {
    entries[entries.length - 1] = { ...previous, prompt: `${previous.prompt}\n${normalizedPrompt}` };
    return;
  }

  entries.push({ type, prompt: normalizedPrompt });
};

const parseAsteriskActions = (text: string): ChatEntry[] => {
  const entries: ChatEntry[] = [];
  const pattern = /\*([^*]+)\*/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    appendEntry(entries, 'dialogue', text.slice(cursor, match.index));
    appendEntry(entries, 'action', match[1]);
    cursor = match.index + match[0].length;
  }

  appendEntry(entries, 'dialogue', text.slice(cursor));
  return entries;
};

/**
 * Parses an append-only response stream with the same first-open/next-close rule as
 * `parseAsteriskActions`. Completed pairs are committed once; only the unmatched tail is
 * reconsidered as new chunks arrive. An unmatched final `*` remains literal dialogue.
 */
export class StreamingChatEntryParser {
  private committedEntries: ChatEntry[] = [];
  private pendingTail = '';

  reset(): void {
    this.committedEntries = [];
    this.pendingTail = '';
  }

  append(chunk: string): StreamingChatEntrySegment[] {
    if (chunk) this.pendingTail += chunk;

    const actionPattern = /\*([^*]+)\*/g;
    let cursor = 0;
    let match: RegExpExecArray | null;

    while ((match = actionPattern.exec(this.pendingTail)) !== null) {
      appendEntry(this.committedEntries, 'dialogue', this.pendingTail.slice(cursor, match.index));
      appendEntry(this.committedEntries, 'action', match[1]);
      cursor = actionPattern.lastIndex;
    }

    if (cursor > 0) this.pendingTail = this.pendingTail.slice(cursor);
    return this.getDisplaySegments();
  }

  /** Resolve an incomplete tail exactly as the finalized parser does: as dialogue text. */
  finish(): ChatEntry[] {
    appendEntry(this.committedEntries, 'dialogue', this.pendingTail);
    this.pendingTail = '';
    return this.committedEntries.map((entry) => ({ ...entry }));
  }

  private getDisplaySegments(): StreamingChatEntrySegment[] {
    const segments: StreamingChatEntrySegment[] = this.committedEntries.map((entry, key) => ({
      key,
      entry,
      provisional: false,
    }));

    const lastMarker = this.pendingTail.lastIndexOf('*');
    const possibleOpenAction = lastMarker >= 0 ? this.pendingTail.slice(lastMarker + 1) : '';
    const hasOpenAction = lastMarker >= 0 && possibleOpenAction.trim().length > 0;

    if (!hasOpenAction) {
      const prompt = normalizeLineBreaks(this.pendingTail).trim();
      if (prompt) {
        segments.push({
          key: segments.length,
          entry: { type: 'dialogue', prompt },
          provisional: this.pendingTail.length > 0,
        });
      }
      return segments;
    }

    const dialoguePrompt = normalizeLineBreaks(this.pendingTail.slice(0, lastMarker)).trim();
    if (dialoguePrompt) {
      segments.push({
        key: segments.length,
        entry: { type: 'dialogue', prompt: dialoguePrompt },
        provisional: false,
      });
    }

    segments.push({
      key: segments.length,
      entry: { type: 'action', prompt: normalizeLineBreaks(possibleOpenAction).trim() },
      provisional: true,
    });
    return segments;
  }
}

/**
 * Display-only recovery for an explicitly length-limited response. The canonical parser keeps
 * an unmatched marker as dialogue; callers must gate this projection on `length_limited` status.
 */
export const displayLengthLimitedOpenAction = (entries: ChatEntry[]): ChatEntry[] => {
  const result = entries.map((entry) => ({ ...entry }));
  const tail = result.at(-1);
  if (tail?.type !== 'dialogue') return result;

  const marker = tail.prompt.lastIndexOf('*');
  if (marker < 0) return result;
  const actionPrompt = tail.prompt.slice(marker + 1).trim();
  if (!actionPrompt) return result;

  const dialoguePrompt = tail.prompt.slice(0, marker).trim();
  result.pop();
  if (dialoguePrompt) result.push({ type: 'dialogue', prompt: dialoguePrompt });
  result.push({ type: 'action', prompt: actionPrompt });
  return result;
};

const parseQuotedDialogue = (text: string): ChatEntry[] => {
  const entries: ChatEntry[] = [];
  const pattern = /"([^"]+)"|([^"]+)/g;

  for (const line of normalizeQuotes(text).split('\n')) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(line)) !== null) {
      if (match[1] !== undefined) {
        appendEntry(entries, 'dialogue', match[1]);
      } else if (match[2] !== undefined) {
        appendEntry(entries, 'action', match[2]);
      }
    }
  }

  return entries;
};

export const parseChatEntries = (text: string, syntax: ChatEntrySyntax): ChatEntry[] => {
  const normalizedText = normalizeLineBreaks(text);
  if (!normalizedText.trim()) return [];

  return syntax === 'asterisk-actions' ? parseAsteriskActions(normalizedText) : parseQuotedDialogue(normalizedText);
};

export const serializeChatEntries = (entries: ChatEntry[], syntax: ChatEntrySyntax): string =>
  entries
    .map((entry) => {
      if (syntax === 'asterisk-actions') {
        return entry.type === 'action' ? `*${entry.prompt}*` : entry.prompt;
      }
      return entry.type === 'dialogue' ? `"${entry.prompt}"` : entry.prompt;
    })
    .join('\n');
