import assert from 'node:assert/strict';
import test from 'node:test';
import { toJsonSchema } from '@langchain/core/utils/json_schema';
import { fitEnumsForProvider, PROVIDER_MAX_ENUM_VALUES } from './llmService.js';
import { createPersonaResponseSchema } from '../util/schemaUtils.js';

/**
 * Google rejects an oversized `enum` in a JSON-schema response format with `400 INVALID_ARGUMENT`
 * and a generic "Request contains an invalid argument". That is not a degraded response: every chat
 * turn on `gemini-3.8-flash` failed, because the production persona schema carries a 105-value
 * `emotion` enum. Measured against the live model, 92 values are accepted and 96 are rejected.
 *
 * The values are moved verbatim into the field description rather than truncated, so the model still
 * sees the whole vocabulary and no emotion becomes unreachable. The Zod schema remains the only
 * validation authority, so the structured-output repair path is untouched.
 */

const personaJsonSchema = () =>
  toJsonSchema(createPersonaResponseSchema('테스트', '유저', 'kor') as never) as Record<string, unknown>;

const emotionOf = (schema: Record<string, unknown>) =>
  (schema.properties as Record<string, Record<string, unknown>>).emotion!;

test('the production persona schema is the one that breaks, and the fix makes it acceptable', () => {
  const raw = personaJsonSchema();
  const emotion = emotionOf(raw);
  const size = (emotion.enum as string[]).length;
  assert.ok(
    size > PROVIDER_MAX_ENUM_VALUES,
    `the persona emotion enum must exceed the provider cap for this test to mean anything (size=${size})`,
  );

  const fitted = fitEnumsForProvider(raw) as Record<string, unknown>;
  const fittedEmotion = emotionOf(fitted);
  assert.equal('enum' in fittedEmotion, false, 'the oversized enum keyword must be removed');
  assert.ok(String(fittedEmotion.description).length > 0, 'the values must move into the description');
});

test('every original enum value remains visible to the model', () => {
  const raw = personaJsonSchema();
  const original = emotionOf(raw).enum as string[];
  const fittedEmotion = emotionOf(fitEnumsForProvider(raw) as Record<string, unknown>);
  const description = String(fittedEmotion.description);
  for (const value of original) {
    assert.ok(description.includes(value), `value '${value}' must still be offered to the model`);
  }
  // Truncating instead of moving would silently drop the tail of the vocabulary.
  assert.ok(description.includes(original[original.length - 1]!), 'the last value must not be dropped');
});

test('an enum within the cap is passed through untouched', () => {
  const schema = { type: 'object', properties: { mood: { type: 'string', enum: ['a', 'b', 'c'] } } };
  const fitted = fitEnumsForProvider(schema) as typeof schema;
  assert.deepEqual(fitted, schema, 'a schema the provider can already take must not be rewritten');
});

test('the rewrite reaches nested objects and array items', () => {
  const big = Array.from({ length: PROVIDER_MAX_ENUM_VALUES + 1 }, (_, i) => `v${i}`);
  const schema = {
    type: 'object',
    properties: {
      outer: {
        type: 'object',
        properties: { list: { type: 'array', items: { type: 'object', properties: { deep: { enum: big } } } } },
      },
    },
  };
  const fitted = fitEnumsForProvider(schema) as never;
  const deep = (
    fitted as {
      properties: { outer: { properties: { list: { items: { properties: { deep: Record<string, unknown> } } } } } };
    }
  ).properties.outer.properties.list.items.properties.deep;
  assert.equal('enum' in deep, false);
  assert.ok(String(deep.description).includes(big[big.length - 1]!));
});

test('the original schema object is not mutated in place', () => {
  const raw = personaJsonSchema();
  const snapshot = JSON.stringify(raw);
  fitEnumsForProvider(raw);
  assert.equal(JSON.stringify(raw), snapshot, 'the caller may reuse the converted schema');
});

test('the existing description is preserved, not replaced', () => {
  const schema = {
    type: 'object',
    properties: {
      big: { type: 'string', description: 'Existing guidance.', enum: Array.from({ length: 70 }, (_, i) => `v${i}`) },
    },
  };
  const fitted = fitEnumsForProvider(schema) as { properties: { big: { description: string } } };
  assert.ok(fitted.properties.big.description.startsWith('Existing guidance.'));
  assert.ok(fitted.properties.big.description.includes('v69'));
});

test('non-string enum values are rendered rather than dropped', () => {
  const schema = { type: 'object', properties: { n: { enum: Array.from({ length: 70 }, (_, i) => i) } } };
  const fitted = fitEnumsForProvider(schema) as { properties: { n: { description: string } } };
  assert.ok(fitted.properties.n.description.includes('69'), 'numeric values must survive as text');
});
