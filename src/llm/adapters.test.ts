import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { DEFAULT_CONFIG, type PlatformConfig } from '../core/config';
import { AnthropicAdapter, GeminiAdapter, OpenAiCompatibleAdapter } from './adapters';
import type { CompletionRequest } from './provider';

/**
 * Provider adapters had no test coverage before this file - only the shared
 * failure classifier did. Three of the five providers have never been
 * exercised by a live run either, so an adapter could have been wrong on the
 * wire format or the response shape and nothing would have said so.
 *
 * Both the OpenAI-compatible and Gemini adapters call global `fetch`, so the
 * complete request/response path is testable deterministically here: no
 * network, no API keys, no live provider. What that CANNOT cover is whether
 * the vendor actually accepts the wire format - only a live call settles
 * that, and the project's status documentation says so rather than implying
 * these tests prove it.
 *
 * The Anthropic adapter builds its SDK client in its constructor, so only its
 * key requirement is reachable without injecting the SDK; that limitation is
 * stated here rather than papered over.
 */

const ORIGINAL_FETCH = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

/** Captures the single outbound request and replies with a canned payload. */
function stubFetch(payload: unknown, init: { ok?: boolean; status?: number; body?: string } = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];

  globalThis.fetch = (async (url: string, requestInit: RequestInit) => {
    calls.push({ url: String(url), init: requestInit });
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      json: async () => payload,
      text: async () => init.body ?? JSON.stringify(payload),
    };
  }) as unknown as typeof fetch;

  return calls;
}

const request: CompletionRequest = {
  template: 'test-template',
  system: 'SYSTEM PROMPT',
  user: 'USER PROMPT',
};

function configWith(overrides: Partial<PlatformConfig['llm']>): PlatformConfig {
  return { ...DEFAULT_CONFIG, llm: { ...DEFAULT_CONFIG.llm, ...overrides } } as PlatformConfig;
}

// Note: no default for `apiKey` - a default parameter would swallow an
// explicitly-passed `undefined`, which is exactly the keyless-local case
// these tests need to exercise.
const openAiAdapter = (apiKey: string | undefined, isLocal = false) =>
  new OpenAiCompatibleAdapter('openai', 'gpt-test', isLocal, 'https://api.example.com/v1', apiKey);

describe('OpenAiCompatibleAdapter', () => {
  it('sends the platform request in OpenAI chat format, asking for a JSON object', async () => {
    const calls = stubFetch({ choices: [{ message: { content: '{}' } }] });
    await openAiAdapter('test-key').complete(request);

    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/chat\/completions$/);

    const body = JSON.parse(String(calls[0].init.body));
    assert.equal(body.model, 'gpt-test');
    assert.equal(body.response_format.type, 'json_object');
    assert.deepEqual(
      body.messages,
      [
        { role: 'system', content: 'SYSTEM PROMPT' },
        { role: 'user', content: 'USER PROMPT' },
      ],
      'system and user content must not be merged or reordered',
    );
  });

  it('sends a bearer token when a key is configured, and none when there is not', async () => {
    const withKey = stubFetch({ choices: [{ message: { content: '{}' } }] });
    await openAiAdapter('secret-key').complete(request);
    assert.equal((withKey[0].init.headers as Record<string, string>).authorization, 'Bearer secret-key');

    // A local model server takes no key; sending an empty bearer would be wrong.
    const withoutKey = stubFetch({ choices: [{ message: { content: '{}' } }] });
    await openAiAdapter(undefined, true).complete(request);
    assert.ok(
      !('authorization' in (withoutKey[0].init.headers as Record<string, string>)),
      'no authorization header should be sent when no key is configured',
    );
  });

  it('returns the assistant text and the provider-reported token counts', async () => {
    stubFetch({
      choices: [{ message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 123, completion_tokens: 45 },
    });

    const result = await openAiAdapter('test-key').complete(request);
    assert.equal(result.text, '{"ok":true}');
    assert.equal(result.inputTokens, 123);
    assert.equal(result.outputTokens, 45);
  });

  it('falls back to estimated token counts when the provider omits usage', async () => {
    // Local servers and some gateways routinely omit `usage`; returning 0
    // would silently under-report against the run's token budget.
    stubFetch({ choices: [{ message: { content: 'some text' } }] });

    const result = await openAiAdapter('test-key').complete(request);
    assert.ok(result.inputTokens > 0, 'input tokens must be estimated, not reported as zero');
    assert.ok(result.outputTokens > 0, 'output tokens must be estimated, not reported as zero');
  });

  it('throws with the status and response body when the request fails', async () => {
    stubFetch({}, { ok: false, status: 429, body: 'rate limit exceeded' });

    await assert.rejects(openAiAdapter('test-key').complete(request), (error: Error) => {
      assert.match(error.message, /429/);
      assert.match(error.message, /rate limit exceeded/);
      return true;
    });
  });

  it('throws when the body carries an error despite a 200 response', async () => {
    // Several gateways answer 200 with an error payload rather than a 4xx.
    stubFetch({ error: { message: 'model overloaded' } });

    await assert.rejects(openAiAdapter('test-key').complete(request), /model overloaded/);
  });

  it('returns empty text rather than throwing when the response carries no choices', async () => {
    stubFetch({ choices: [] });

    const result = await openAiAdapter('test-key').complete(request);
    assert.equal(result.text, '', 'an empty completion is a schema failure for the layer above, not a crash here');
  });

  it('builds a local adapter that needs no key and is marked local', () => {
    const adapter = OpenAiCompatibleAdapter.forLocal('llama-test', DEFAULT_CONFIG);
    assert.equal(adapter.isLocal, true, 'Module 12 relies on this to record that no source left the machine');
    assert.equal(adapter.name, 'local');
  });
});

describe('GeminiAdapter', () => {
  const adapter = () => new GeminiAdapter('gemini-test', configWith({ apiKeyEnv: 'TEST_GEMINI_KEY' }));

  function withKey<T>(run: () => T): T {
    process.env.TEST_GEMINI_KEY = 'secret-key';
    try {
      return run();
    } finally {
      delete process.env.TEST_GEMINI_KEY;
    }
  }

  it('sends the platform request in Gemini format, asking for a JSON mime type', async () => {
    const calls = stubFetch({ candidates: [{ content: { parts: [{ text: '{}' }] } }] });
    await withKey(() => adapter()).complete(request);

    assert.match(calls[0].url, /\/models\/gemini-test:generateContent/);

    const body = JSON.parse(String(calls[0].init.body));
    assert.equal(body.systemInstruction.parts[0].text, 'SYSTEM PROMPT');
    assert.equal(body.contents[0].parts[0].text, 'USER PROMPT');
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
  });

  it('joins a multi-part response into one string', async () => {
    // Gemini routinely splits a single answer across parts; taking only the
    // first would silently truncate every long completion.
    stubFetch({ candidates: [{ content: { parts: [{ text: '{"a":' }, { text: '1}' }] } }] });

    const result = await withKey(() => adapter()).complete(request);
    assert.equal(result.text, '{"a":1}');
  });

  it('uses Gemini usage metadata when present and estimates when absent', async () => {
    stubFetch({
      candidates: [{ content: { parts: [{ text: 'x' }] } }],
      usageMetadata: { promptTokenCount: 77, candidatesTokenCount: 9 },
    });
    const reported = await withKey(() => adapter()).complete(request);
    assert.equal(reported.inputTokens, 77);
    assert.equal(reported.outputTokens, 9);

    stubFetch({ candidates: [{ content: { parts: [{ text: 'x' }] } }] });
    const estimated = await withKey(() => adapter()).complete(request);
    assert.ok(estimated.inputTokens > 0 && estimated.outputTokens > 0);
  });

  it('throws on a failed request and on a 200 carrying an error payload', async () => {
    stubFetch({}, { ok: false, status: 503, body: 'service unavailable' });
    await assert.rejects(withKey(() => adapter()).complete(request), /503/);

    stubFetch({ error: { message: 'quota exceeded' } });
    await assert.rejects(withKey(() => adapter()).complete(request), /quota exceeded/);
  });

  it('never leaks the API key into a thrown error, even though the key travels in the URL', async () => {
    // Gemini authenticates via a query parameter, so any error message built
    // from the request URL would publish the key into logs and reports.
    stubFetch({}, { ok: false, status: 400, body: 'bad request' });

    await assert.rejects(withKey(() => adapter()).complete(request), (error: Error) => {
      assert.ok(!error.message.includes('secret-key'), 'the API key must never appear in an error message');
      return true;
    });
  });
});

describe('API key requirement', () => {
  it('refuses to construct a remote adapter without a key, naming the variable and the offline alternative', () => {
    delete process.env.ABSENT_KEY_VAR;
    const config = configWith({ apiKeyEnv: 'ABSENT_KEY_VAR' });

    for (const construct of [
      () => new GeminiAdapter('gemini-test', config),
      () => new AnthropicAdapter('claude-test', config),
      () => OpenAiCompatibleAdapter.forOpenAi('gpt-test', config),
    ]) {
      assert.throws(construct, (error: Error) => {
        assert.match(error.message, /ABSENT_KEY_VAR/, 'the error must name the variable to set');
        assert.match(error.message, /heuristic/, 'the error must offer the offline engine as an alternative');
        return true;
      });
    }
  });
});
