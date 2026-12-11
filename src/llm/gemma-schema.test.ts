import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { toGeminiResponseSchema } from './adapters';

/**
 * Gemma needs a populated `responseSchema` to emit JSON at all, so these
 * guard the conversion from the platform's JSON Schema into Google's dialect.
 * The failure that matters is a silent one: an approximated schema constrains
 * the model to the wrong shape, which is worse than sending nothing.
 */
describe('toGeminiResponseSchema', () => {
  test('returns undefined when there is no schema to convert', () => {
    assert.equal(toGeminiResponseSchema(undefined), undefined);
    assert.equal(toGeminiResponseSchema(''), undefined);
  });

  test('returns undefined for advisory prose rather than a schema document', () => {
    assert.equal(toGeminiResponseSchema('An object with a title and steps.'), undefined);
  });

  test('uppercases types and keeps supported keywords', () => {
    const converted = toGeminiResponseSchema(
      JSON.stringify({
        type: 'object',
        properties: { title: { type: 'string', description: 'Scenario title' } },
        required: ['title'],
      }),
    );

    assert.deepEqual(converted, {
      type: 'OBJECT',
      properties: { title: { type: 'STRING', description: 'Scenario title' } },
      required: ['title'],
    });
  });

  test('drops keywords Google rejects instead of passing them through', () => {
    const converted = toGeminiResponseSchema(
      JSON.stringify({
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string', pattern: '^[A-Z]+$' } },
      }),
    ) as Record<string, unknown>;

    assert.ok(!('$schema' in converted));
    assert.ok(!('additionalProperties' in converted));
    const properties = converted.properties as Record<string, Record<string, unknown>>;
    assert.ok(!('pattern' in properties.id));
  });

  test('converts nested arrays of objects', () => {
    const converted = toGeminiResponseSchema(
      JSON.stringify({
        type: 'object',
        properties: {
          steps: { type: 'array', items: { type: 'object', properties: { action: { type: 'string' } } } },
        },
      }),
    );

    assert.deepEqual(converted, {
      type: 'OBJECT',
      properties: {
        steps: { type: 'ARRAY', items: { type: 'OBJECT', properties: { action: { type: 'STRING' } } } },
      },
    });
  });

  test('turns a nullable union into a nullable scalar', () => {
    const converted = toGeminiResponseSchema(
      JSON.stringify({ type: 'object', properties: { note: { type: ['string', 'null'] } } }),
    ) as Record<string, Record<string, unknown>>;

    assert.deepEqual(converted.properties.note, { type: 'STRING', nullable: true });
  });

  test('bails out rather than approximating constructs it cannot represent', () => {
    for (const unrepresentable of [{ $ref: '#/definitions/Step' }, { oneOf: [{ type: 'string' }] }]) {
      const schema = JSON.stringify({ type: 'object', properties: { step: unrepresentable } });
      assert.equal(toGeminiResponseSchema(schema), undefined);
    }
  });

  test('drops required entries naming properties that did not survive', () => {
    const converted = toGeminiResponseSchema(
      JSON.stringify({ type: 'object', properties: { kept: { type: 'string' } }, required: ['kept', 'ghost'] }),
    ) as Record<string, unknown>;

    assert.deepEqual(converted.required, ['kept']);
  });

  test('rejects an object schema with no usable properties, which Google refuses', () => {
    assert.equal(toGeminiResponseSchema(JSON.stringify({ type: 'object', properties: {} })), undefined);
  });
});
