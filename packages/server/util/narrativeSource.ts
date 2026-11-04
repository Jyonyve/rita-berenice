import type { ChatMessage, ChatTurn } from '@rita-berenice/shared/domain';

/** Prompt projection only: never rewrites imported messages or their source hashes. */
export const narrativeSourceContract = `Envelope names identify the session participants, not every narrator, actor or quoted speaker. A server-authored continuation has no user envelope or user-authored passages; attribute its source only to the character response.
Entry type is formatting, not proof of who spoke: an entry can contain narration, thoughts, quotations and status text.
Embedded status is context, not output content. Establish relationship parties from the narrative context.
Never assign a marriage label to the people sharing the current scene or treat its repetition as a new relationship change.
Attribute each action, feeling, thought, statement and wish to its actual subject and object. A thought is not spoken dialogue.
Resolve pronouns from the full scene when clear; names need not be repeated in each sentence. Preserve genuine ambiguity only.
Keep possibility distinct from desire, preparation from execution, looking toward a destination from moving there, and reaching a closed door from entering.
Preserve major supporting people's source-backed emotions and actions in factual summaries; do not transfer them to a session participant.
Qualify rumors and inferences briefly in every field, including flags and keywords. Omit unnecessary ambiguous locations.
Do not replace concise story facts with reviewer instructions, explanations of missing evidence, or repeated disclaimers.
For relationship assessment, retain only consequences for the named session pair; supporting people's affection alone does not change that pair.`;

export const projectNarrativeMessage = (message: ChatMessage) => {
  const embeddedStatus: { text: string }[] = [];
  const entries = message.entries
    .map((entry) => ({
      type: entry.type,
      text: entry.prompt
        .replace(/<details\b[^>]*>[\s\S]*?<\/details>/giu, (text) => {
          embeddedStatus.push({
            text,
          });
          return '';
        })
        .trim(),
    }))
    .filter((entry) => entry.text.length > 0);
  return { envelopeName: message.showName, entries, embeddedStatus };
};

export const projectNarrativeTurn = (turn: ChatTurn) => {
  if (turn.type !== 'turn') throw new Error('Narrative input requires an original chat turn, never a recap or summary');
  if (turn.request.actionKind === 'continue') {
    return {
      sequence: turn.sequence,
      createdAt: turn.createdAt,
      sessionPair: { character: turn.response.showName },
      character: projectNarrativeMessage(turn.response),
    };
  }
  return {
    sequence: turn.sequence,
    createdAt: turn.createdAt,
    sessionPair: { user: turn.request.showName, character: turn.response.showName },
    user: projectNarrativeMessage(turn.request),
    character: projectNarrativeMessage(turn.response),
  };
};

export const serializeNarrativeSource = (value: unknown): string =>
  JSON.stringify(value).replaceAll('&', '\\u0026').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
