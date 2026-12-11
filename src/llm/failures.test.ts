import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { classifyLlmFailure, describeFailure, redactProviderMessage } from './failures';
import { LlmBudgetExceededError, LlmProviderError, LlmSchemaError } from './provider';

/**
 * Failure classification tests.
 *
 * Two properties matter more than coverage breadth here.
 *
 * First, a misclassified failure is worse than an unclassified one, because it
 * sends someone to fix the wrong thing. A rejected API key reported as "the
 * model did not follow the output contract" costs an afternoon of changing
 * models.
 *
 * Second, provider errors echo the request, and the request carries the key.
 * Those messages reach the UI and the run reports.
 */

describe('provider message redaction', () => {
  it('removes vendor key shapes', () => {
    const cases = [
      'Request failed with key sk-abcdefghijklmnopqrstuvwxyz123456',
      'Gemini rejected AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7',
      'groq error for gsk_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789',
    ];

    for (const message of cases) {
      const redacted = redactProviderMessage(message);
      assert.ok(/redacted/.test(redacted), `nothing was redacted in: ${redacted}`);
      assert.ok(!/sk-abcdefghij/.test(redacted));
      assert.ok(!/AIzaSyA1b2C3d4/.test(redacted));
      assert.ok(!/gsk_aBcDeFgHiJ/.test(redacted));
    }
  });

  it('removes bearer tokens and echoed key fields', () => {
    const redacted = redactProviderMessage(
      'headers: {"authorization":"Bearer eyJhbGciOiJIUzI1NiJ9abcdefgh","x-api-key":"secretvalue12345"}',
    );
    assert.ok(!/eyJhbGciOiJIUzI1NiJ9abcdefgh/.test(redacted), `token survived: ${redacted}`);
    assert.ok(!/secretvalue12345/.test(redacted), `key survived: ${redacted}`);
  });

  it('removes a key passed in a query string', () => {
    const redacted = redactProviderMessage(
      'GET https://generativelanguage.googleapis.com/v1/models?key=AIzaSyDUMMYKEY1234567890abcdefg failed',
    );
    assert.ok(!/AIzaSyDUMMYKEY/.test(redacted), `key survived: ${redacted}`);
  });

  it('keeps the diagnostic content that makes a message useful', () => {
    const redacted = redactProviderMessage('Gemini request failed (429): rate limit exceeded for this project');
    assert.match(redacted, /429/);
    assert.match(redacted, /rate limit exceeded/);
  });
});

describe('failure classification', () => {
  const cases: Array<[string, string]> = [
    ['API key not valid. Please pass a valid API key.', 'INVALID_API_KEY'],
    ['Incorrect API key provided', 'INVALID_API_KEY'],
    ['401 Unauthorized', 'AUTHENTICATION_FAILED'],
    ['You exceeded your current quota, please check your plan and billing', 'QUOTA_EXHAUSTED'],
    ['429 Too Many Requests: rate limit reached', 'RATE_LIMIT_EXCEEDED'],
    ['model gemini-9-ultra not found', 'MODEL_UNAVAILABLE'],
    ['Request exceeded the 120000ms timeout', 'NETWORK_TIMEOUT'],
    ['503 Service Unavailable: the model is overloaded', 'PROVIDER_UNAVAILABLE'],
    ['fetch failed: ECONNRESET', 'NETWORK_ERROR'],
  ];

  for (const [message, expected] of cases) {
    it(`classifies "${message.slice(0, 44)}" as ${expected}`, () => {
      assert.equal(classifyLlmFailure(new Error(message)).category, expected);
    });
  }

  it('prefers quota over rate limit when a message carries both signals', () => {
    // A quota rejection is also an HTTP 429. Reporting it as a rate limit tells
    // someone to wait a minute for something that resets tomorrow.
    const result = classifyLlmFailure(
      new Error('429: You exceeded your current quota for this project, per day limit reached'),
    );
    assert.equal(result.category, 'QUOTA_EXHAUSTED');
    assert.equal(result.retryable, false);
  });

  it('marks configuration failures permanent and non-retryable', () => {
    for (const message of ['API key not valid', '403 permission denied', 'model not found']) {
      const result = classifyLlmFailure(new Error(message));
      assert.equal(result.permanent, true, `${message} should be permanent`);
      assert.equal(result.retryable, false, `${message} should not be retryable`);
    }
  });

  it('marks transient failures retryable and not permanent', () => {
    for (const message of ['429 rate limit', '503 overloaded', 'ECONNRESET']) {
      const result = classifyLlmFailure(new Error(message));
      assert.equal(result.retryable, true, `${message} should be retryable`);
      assert.equal(result.permanent, false, `${message} should not be permanent`);
    }
  });

  it('reads the real cause through a schema error that wrapped it', () => {
    // Every exhausted retry loop ends in LlmSchemaError, including loops that
    // ended in a rejected key. Trusting the error's name reports an auth
    // problem as a model-output problem.
    const wrapped = new LlmSchemaError(
      '[scenario-generation] failed to produce schema-valid output after 3 attempt(s): API key not valid',
      '',
      'Gemini request failed (400): API key not valid. Please pass a valid API key.',
    );

    assert.equal(classifyLlmFailure(wrapped).category, 'INVALID_API_KEY');
  });

  it('still reports a genuine schema failure as one', () => {
    const wrapped = new LlmSchemaError(
      '[scenario-generation] failed to produce schema-valid output after 3 attempt(s)',
      '{}',
      'scenarios.0.test_level: expected one of smoke, critical-functional',
    );

    assert.equal(classifyLlmFailure(wrapped).category, 'SCHEMA_VALIDATION_FAILED');
  });

  it('distinguishes malformed JSON from a response that failed validation', () => {
    const malformed = new LlmSchemaError('failed', 'Here are the scenarios:', 'Response did not contain a parseable JSON object.');
    assert.equal(classifyLlmFailure(malformed).category, 'INVALID_JSON_RESPONSE');
  });

  it('honours a category the client already determined', () => {
    const error = new LlmProviderError('API key not valid', 'INVALID_API_KEY');
    const result = classifyLlmFailure(error);
    assert.equal(result.category, 'INVALID_API_KEY');
    assert.equal(result.permanent, true);
  });

  it('reports budget ceilings as budget failures, not provider failures', () => {
    const token = classifyLlmFailure(new LlmBudgetExceededError('token ceiling'), 'TOKEN_BUDGET_EXHAUSTED');
    assert.equal(token.category, 'TOKEN_BUDGET_EXHAUSTED');
    assert.equal(token.retryable, false);

    const cost = classifyLlmFailure(new LlmBudgetExceededError('cost ceiling'), 'COST_BUDGET_EXHAUSTED');
    assert.equal(cost.category, 'COST_BUDGET_EXHAUSTED');
  });

  it('admits ignorance rather than guessing', () => {
    const result = classifyLlmFailure(new Error('the flux capacitor desynchronised'));
    assert.equal(result.category, 'UNKNOWN_PROVIDER_ERROR');
  });

  it('gives every category a human-readable title and guidance', () => {
    const categories = [
      'RATE_LIMIT_EXCEEDED',
      'QUOTA_EXHAUSTED',
      'INVALID_API_KEY',
      'AUTHENTICATION_FAILED',
      'MODEL_UNAVAILABLE',
      'NETWORK_TIMEOUT',
      'NETWORK_ERROR',
      'PROVIDER_UNAVAILABLE',
      'INVALID_JSON_RESPONSE',
      'SCHEMA_VALIDATION_FAILED',
      'RETRY_LIMIT_EXCEEDED',
      'TOKEN_BUDGET_EXHAUSTED',
      'COST_BUDGET_EXHAUSTED',
      'UNKNOWN_PROVIDER_ERROR',
    ] as const;

    for (const category of categories) {
      const title = describeFailure(category);
      assert.ok(title && title.length > 4, `${category} has no usable title`);
    }
  });

  it('never returns guidance that leaks a credential', () => {
    const result = classifyLlmFailure(new Error('API key sk-abcdefghijklmnopqrstuvwxyz not valid'));
    assert.ok(!/sk-abcdefghij/.test(result.guidance));
  });
});
