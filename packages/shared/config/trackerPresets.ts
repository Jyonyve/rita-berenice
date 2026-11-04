import type { TrackerDefinition, TrackerFieldDefinition } from '../domain/session/session.type.js';

const field = (
  key: string,
  label: string,
  instruction: string,
  presentation: TrackerFieldDefinition['presentation'] = 'text',
): TrackerFieldDefinition => ({ key, label, instruction, presentation });

const legacyCard = (heading: string, body: string): string =>
  `<details class="legacy-status-card"><summary>${heading}</summary><div class="legacy-status-body">${body}</div></details>`;

const legacyOriginalFields = [
  field(
    'relationship',
    'Relationship',
    'Describe the current relationship between the character and user in a few words.',
  ),
  field(
    'storyDate',
    'Story date and weekday',
    'Give the in-story date, year, and weekday in the established setting calendar.',
  ),
  field('storyTime', 'Time', 'Give the current in-story time.'),
  field('location', 'Location', 'Name the current scene location, with a useful room or area when known.'),
  field('summary', 'Scene summary', 'Summarize the current scene and its outcome in one or two concise sentences.'),
];

const legacySpinoffFields = [
  field('stability', 'Stability', 'Give the character’s current stability as a number from 0 to 100.', 'percent'),
  field('storyDate', 'Story date and weekday', 'Give the in-story date, year, and weekday.'),
  field('storyTime', 'Time', 'Give the current in-story time.'),
  field('location', 'Location', 'Name the current scene location, with a useful room or area when known.'),
  field('characterOutfit', 'Character outfit', 'Describe the character’s current clothing.'),
  field(
    'characterState',
    'Character state',
    'Describe the character’s current posture, position, and notable condition.',
  ),
  field('userOutfit', 'User outfit', 'Describe the user’s current clothing.'),
  field('userState', 'User state', 'Describe the user’s current posture, position, and notable condition.'),
  field('summary', 'Scene summary', 'Summarize the current scene and its outcome in one or two concise sentences.'),
];

const legacyOriginal: TrackerDefinition = {
  id: 'starter-original-legacy',
  name: 'Original story status',
  version: '1',
  fields: legacyOriginalFields,
  htmlTemplate: legacyCard(
    '[💞 {{field:relationship}}][📅{{field:storyDate}} · {{field:storyTime}} · {{field:location}}]',
    '<p>[📑 {{field:summary}}]</p>',
  ),
};

const legacySpinoff: TrackerDefinition = {
  id: 'starter-spinoff-legacy',
  name: 'Spinoff character status',
  version: '1',
  fields: legacySpinoffFields,
  htmlTemplate: legacyCard(
    '[🌟현 안정도 {{percent:stability}}%][📅{{field:storyDate}} · {{field:storyTime}} · {{field:location}}]',
    '<p>[🤎 {{characterName}}: {{field:characterOutfit}} · {{field:characterState}}]</p><p>[💋 {{userName}}: {{field:userOutfit}} · {{field:userState}}]</p><p>[📑 {{field:summary}}]</p>',
  ),
};

export const TRACKER_PRESETS: readonly TrackerDefinition[] = [legacyOriginal, legacySpinoff];

/** Resolve a preset, optionally requiring the exact version pinned in conversation history. */
export const getTrackerPreset = (id: string, version?: string): TrackerDefinition | undefined => {
  const preset = TRACKER_PRESETS.find((candidate) => candidate.id === id);
  if (!preset || (version !== undefined && preset.version !== version)) return undefined;
  return preset;
};
