import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classifyLlmFailure } from './failures';
import { LlmTruncationError } from './provider';

/**
 * Truncation detection.
 *
 * Both directions used to be invisible. A cut-off answer arrived as unparsable
 * text and was classified INVALID_JSON_RESPONSE, which reads as "this model
 * cannot produce JSON" and sends an operator to replace a model that was
 * working fine. A clipped prompt was worse: the model answered confidently
 * from evidence it had only partly received, and nothing anywhere said so.
 *
 * What these pin is that the two are told apart from each other and from a
 * schema failure, and that neither is retried - the same request is cut at the
 * same place until a limit moves, so a retry only spends quota to reproduce
 * it.
 */
describe('truncation classification', () => {
  test('a cut-off answer is reported as truncation, not as bad JSON', () => {
    const classified = classifyLlmFailure(
      new LlmTruncationError('The model reached its 8000-token answer limit and stopped mid-sentence.', 'response'),
    );

    assert.equal(classified.category, 'RESPONSE_TRUNCATED');
  });

  test('a clipped prompt is told apart from a cut-off answer', () => {
    const classified = classifyLlmFailure(
      new LlmTruncationError(
        'Evidence was cut before the model saw it: about 6,100 tokens were sent but the server only read 4,096.',
        'evidence',
      ),
    );

    assert.equal(classified.category, 'EVIDENCE_TRUNCATED');
  });

  test('neither is retried, because the same request is cut at the same place', () => {
    for (const error of [
      new LlmTruncationError('The model reached its answer limit and stopped mid-sentence.', 'response'),
      new LlmTruncationError('Evidence was cut before the model saw it.', 'evidence'),
    ]) {
      const classified = classifyLlmFailure(error);
      assert.equal(classified.retryable, false, error.message);
    }
  });

  test('neither is permanent, since raising a limit resolves both', () => {
    const classified = classifyLlmFailure(new LlmTruncationError('Evidence was cut before the model saw it.', 'evidence'));
    assert.equal(classified.permanent, false);
  });

  test('guidance names the setting to change, not the symptom', () => {
    const evidence = classifyLlmFailure(
      new LlmTruncationError('Evidence was cut before the model saw it.', 'evidence'),
    );
    assert.match(evidence.guidance, /num_ctx/, 'a reader must be told which limit to raise');

    const response = classifyLlmFailure(
      new LlmTruncationError('The model reached its answer limit and stopped mid-sentence.', 'response'),
    );
    assert.match(response.guidance, /maxOutputTokens/);
  });

  test('a genuine schema failure is still classified as one', () => {
    const schemaError = Object.assign(new Error('Response did not match the schema.'), { name: 'LlmSchemaError' });
    assert.equal(classifyLlmFailure(schemaError).category, 'SCHEMA_VALIDATION_FAILED');
  });
});
