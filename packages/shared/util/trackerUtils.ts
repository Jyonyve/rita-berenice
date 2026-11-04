import type { TrackerDefinition, TrackerValues } from '../domain/session/session.type.js';

const TRACKER_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const TRACKER_TOKEN = /\{\{([^{}]+)\}\}/g;
const PERCENT_VALUE = /^(?:100(?:\.0+)?|(?:[0-9]{1,2})(?:\.[0-9]+)?)$/;

export const isValidTrackerPercent = (value: string): boolean => {
  if (!PERCENT_VALUE.test(value)) return false;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 100;
};

export const escapeTrackerHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });

export const validateTrackerDefinition = (definition: TrackerDefinition): string[] => {
  const errors: string[] = [];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(definition.id)) errors.push('Invalid tracker id.');
  if (!definition.name.trim() || definition.name.length > 120) errors.push('Invalid tracker name.');
  if (!definition.version.trim() || definition.version.length > 40) errors.push('Invalid tracker version.');
  if (definition.fields.length < 1 || definition.fields.length > 32) errors.push('Invalid tracker field count.');
  if (definition.htmlTemplate.length > 80_000) errors.push('Tracker template exceeds the size limit.');
  const fields = new Map<string, TrackerDefinition['fields'][number]>();
  for (const field of definition.fields) {
    if (!TRACKER_KEY.test(field.key) || fields.has(field.key)) errors.push(`Invalid tracker field key '${field.key}'.`);
    if (!field.label.trim() || field.label.length > 120) errors.push(`Invalid label for '${field.key}'.`);
    if (!field.instruction.trim() || field.instruction.length > 800)
      errors.push(`Invalid instruction for '${field.key}'.`);
    if (field.presentation && field.presentation !== 'text' && field.presentation !== 'percent')
      errors.push(`Invalid presentation for '${field.key}'.`);
    fields.set(field.key, field);
  }
  const supported = new Map<string, TrackerDefinition['fields'][number]>();
  for (const field of definition.fields) {
    supported.set(`field:${field.key}`, field);
    if (field.presentation === 'percent') supported.set(`percent:${field.key}`, field);
  }
  supported.set('characterName', { key: 'characterName', label: 'Character', instruction: 'Server resolved.' });
  supported.set('userName', { key: 'userName', label: 'User', instruction: 'Server resolved.' });
  for (const match of definition.htmlTemplate.matchAll(TRACKER_TOKEN)) {
    const token = match[1] ?? '';
    const field = supported.get(token);
    if (!field) errors.push(`Unknown tracker template token '${token}'.`);
    else if (token.startsWith('field:') && field.presentation === 'percent')
      errors.push(`Percent field '${field.key}' must use a percent placeholder.`);
    else if (token.startsWith('percent:') && field.presentation !== 'percent')
      errors.push(`Percent placeholder requires a percent field '${field.key}'.`);
  }
  return [...new Set(errors)];
};

export const validateTrackerValues = (definition: TrackerDefinition, values: unknown): values is TrackerValues => {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return false;
  const record = values as Record<string, unknown>;
  const expectedKeys = definition.fields.map((field) => field.key).sort();
  if (JSON.stringify(Object.keys(record).sort()) !== JSON.stringify(expectedKeys)) return false;
  return definition.fields.every((field) => {
    const value = record[field.key];
    return (
      typeof value === 'string' &&
      value.length <= 2_000 &&
      (field.presentation !== 'percent' || isValidTrackerPercent(value))
    );
  });
};

export const renderTrackerTemplate = (
  definition: TrackerDefinition,
  values: TrackerValues,
  identities: { characterName: string; userName: string },
): string => {
  if (validateTrackerDefinition(definition).length || !validateTrackerValues(definition, values)) return '';
  const replacements = new Map<string, string>();
  for (const field of definition.fields) {
    const value = values[field.key];
    replacements.set(`field:${field.key}`, escapeTrackerHtml(value));
    if (field.presentation === 'percent') replacements.set(`percent:${field.key}`, value);
  }
  replacements.set('characterName', escapeTrackerHtml(identities.characterName));
  replacements.set('userName', escapeTrackerHtml(identities.userName));
  return definition.htmlTemplate.replace(
    TRACKER_TOKEN,
    (placeholder, key: string) => replacements.get(key) ?? placeholder,
  );
};
