import Anthropic from '@anthropic-ai/sdk';
import type { PlatformConfig } from '../core/config';
import {
  estimateTokens,
  type CompletionOutcome,
  type CompletionRequest,
  type CompletionStopReason,
  type ProviderAdapter,
} from './provider';

/**
 * Vendor adapters.
 *
 * Each one does the minimum needed to turn the platform's standardised request
 * into that vendor's wire format and back. Everything that is actually
 * interesting - schema enforcement, retries, budget - lives one layer up in
 * LlmClient, so adding a provider stays cheap.
 */

/**
 * Normalises a provider's stop reason.
 *
 * Each vendor spells the cut-off case differently - `length` for
 * OpenAI-compatible servers, `MAX_TOKENS` for Gemini, `max_tokens` for
 * Anthropic - so the comparison value is passed in rather than guessed.
 */
function stopReasonFrom(reported: string | undefined, truncatedValue: string): CompletionStopReason {
  if (!reported) return 'unknown';
  return reported.toLowerCase() === truncatedValue.toLowerCase() ? 'length' : 'stop';
}

function requireApiKey(envName: string, providerLabel: string): string {
  const key = process.env[envName];
  if (!key) {
    throw new Error(
      `${providerLabel} requires an API key. Set the ${envName} environment variable, ` +
        `or run with --provider heuristic to use the offline deterministic engine.`,
    );
  }
  return key;
}

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

export class AnthropicAdapter implements ProviderAdapter {
  readonly name = 'anthropic';
  readonly isLocal = false;
  private readonly client: Anthropic;

  constructor(
    readonly model: string,
    config: PlatformConfig,
  ) {
    this.client = new Anthropic({
      apiKey: requireApiKey(config.llm.apiKeyEnv ?? 'ANTHROPIC_API_KEY', 'Anthropic'),
      baseURL: config.llm.baseUrl,
      maxRetries: 0, // LlmClient owns retry policy.
      timeout: config.llm.requestTimeoutMs,
    });
  }

  async complete(
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<CompletionOutcome> {
    const response = await this.client.messages.create(
      {
        model: this.model,
        max_tokens: request.maxOutputTokens ?? 8000,
        temperature: request.temperature ?? 0.1,
        system: request.system,
        messages: [{ role: 'user', content: request.user }],
      },
      { signal },
    );

    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('');

    return {
      text,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      stopReason: response.stop_reason === 'max_tokens' ? 'length' : 'stop',
    };
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible (OpenAI, local servers, most gateways)
// ---------------------------------------------------------------------------

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
}

export class OpenAiCompatibleAdapter implements ProviderAdapter {
  constructor(
    readonly name: string,
    readonly model: string,
    readonly isLocal: boolean,
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
  ) {}

  static forOpenAi(model: string, config: PlatformConfig): OpenAiCompatibleAdapter {
    return new OpenAiCompatibleAdapter(
      'openai',
      model,
      false,
      config.llm.baseUrl ?? 'https://api.openai.com/v1',
      requireApiKey(config.llm.apiKeyEnv ?? 'OPENAI_API_KEY', 'OpenAI'),
    );
  }

  /**
   * Groq exposes an OpenAI-compatible endpoint, so no bespoke adapter is
   * needed — only a different base URL and key. Its distinguishing property
   * is a tight tokens-per-minute ceiling rather than a request ceiling, which
   * LlmClient handles through token-aware pacing.
   */
  static forGroq(model: string, config: PlatformConfig): OpenAiCompatibleAdapter {
    return new OpenAiCompatibleAdapter(
      'groq',
      model,
      false,
      config.llm.baseUrl ?? 'https://api.groq.com/openai/v1',
      requireApiKey(config.llm.apiKeyEnv ?? 'GROQ_API_KEY', 'Groq'),
    );
  }

  /**
   * Local models (Ollama, LM Studio, vLLM) expose an OpenAI-compatible API.
   * No key is required, and `isLocal` is true so Module 12 can record that no
   * source left the machine.
   */
  static forLocal(model: string, config: PlatformConfig): OpenAiCompatibleAdapter {
    return new OpenAiCompatibleAdapter(
      'local',
      model,
      true,
      config.llm.baseUrl ?? 'http://localhost:11434/v1',
      config.llm.apiKeyEnv ? process.env[config.llm.apiKeyEnv] : undefined,
    );
  }

  async complete(
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<CompletionOutcome> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const response = await fetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model: this.model,
        temperature: request.temperature ?? 0.1,
        max_tokens: request.maxOutputTokens ?? 8000,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`${this.name} request failed (${response.status}): ${body.slice(0, 300)}`);
    }

    const payload = (await response.json()) as ChatCompletionResponse;
    if (payload.error) throw new Error(`${this.name} error: ${payload.error.message}`);

    const text = payload.choices?.[0]?.message?.content ?? '';

    return {
      text,
      inputTokens: payload.usage?.prompt_tokens ?? estimateTokens(request.system + request.user),
      outputTokens: payload.usage?.completion_tokens ?? estimateTokens(text),
      stopReason: stopReasonFrom(payload.choices?.[0]?.finish_reason, 'length'),
    };
  }
}

// ---------------------------------------------------------------------------
// Google Gemini
// ---------------------------------------------------------------------------

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  error?: { message?: string };
}

/**
 * Keywords Google's `responseSchema` accepts. It takes an OpenAPI subset, not
 * full JSON Schema, and rejects the entire request when an unknown keyword
 * appears - so unsupported ones are dropped rather than passed through.
 */
const GEMINI_SCHEMA_KEYS = new Set([
  'type',
  'format',
  'description',
  'nullable',
  'enum',
  'items',
  'properties',
  'required',
  'minItems',
  'maxItems',
]);

/**
 * Constructs with no `responseSchema` equivalent. A schema using one cannot be
 * represented faithfully, and sending an approximation would constrain the
 * model to the wrong shape - worse than sending no schema at all, because the
 * response comes back confidently malformed instead of merely unvalidated.
 */
const UNREPRESENTABLE_KEYS = ['$ref', 'allOf', 'oneOf', 'not', 'patternProperties', 'additionalItems'];

/**
 * Converts a JSON Schema into Google's `responseSchema` dialect.
 *
 * Returns undefined when the schema cannot be represented faithfully, which
 * callers treat as "send no schema" - the response then relies on prompt
 * instruction plus `extractJson`, exactly as it did before.
 */
export function toGeminiResponseSchema(schemaDescription: string | undefined): unknown | undefined {
  if (!schemaDescription) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(schemaDescription);
  } catch {
    // The description is advisory prose rather than a schema document.
    return undefined;
  }

  const convert = (node: unknown): Record<string, unknown> | undefined => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    const source = node as Record<string, unknown>;

    if (UNREPRESENTABLE_KEYS.some((key) => key in source)) return undefined;

    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
      if (!GEMINI_SCHEMA_KEYS.has(key)) continue;

      if (key === 'properties') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
        const properties: Record<string, unknown> = {};
        for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
          const converted = convert(child);
          if (!converted) return undefined;
          properties[name] = converted;
        }
        // Google rejects an object schema that carries no properties.
        if (!Object.keys(properties).length) return undefined;
        result.properties = properties;
        continue;
      }

      if (key === 'items') {
        const converted = convert(value);
        if (!converted) return undefined;
        result.items = converted;
        continue;
      }

      if (key === 'type') {
        // Unions such as ['string','null'] become a nullable scalar.
        if (Array.isArray(value)) {
          const concrete = value.filter((entry) => entry !== 'null');
          if (concrete.length !== 1) return undefined;
          result.type = String(concrete[0]).toUpperCase();
          if (concrete.length !== value.length) result.nullable = true;
          continue;
        }
        result.type = String(value).toUpperCase();
        continue;
      }

      result[key] = value;
    }

    if (!result.type) return undefined;

    // `required` may only name properties that survived conversion.
    if (Array.isArray(result.required)) {
      const properties = (result.properties ?? {}) as Record<string, unknown>;
      const kept = result.required.filter((name) => typeof name === 'string' && name in properties);
      if (kept.length) result.required = kept;
      else delete result.required;
    }

    return result;
  };

  return convert(parsed);
}

/**
 * Gemma models are served from the same endpoint as Gemini but do not honour
 * `responseMimeType` on its own: asked for JSON they emit their reasoning as
 * prose instead. Measured against gemma-4-31b-it and gemma-4-26b-a4b-it, a
 * populated `responseSchema` is what actually yields a bare JSON object.
 */
function isGemmaModel(model: string): boolean {
  return /(^|\/)gemma/i.test(model);
}

export class GeminiAdapter implements ProviderAdapter {
  readonly name = 'gemini';
  readonly isLocal = false;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(
    readonly model: string,
    config: PlatformConfig,
  ) {
    this.apiKey = requireApiKey(config.llm.apiKeyEnv ?? 'GEMINI_API_KEY', 'Gemini');
    this.baseUrl = config.llm.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
  }

  async complete(
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<CompletionOutcome> {
    const url = `${this.baseUrl.replace(/\/$/, '')}/models/${this.model}:generateContent?key=${this.apiKey}`;

    // Sent only to Gemma, which needs it to produce JSON at all. Gemini
    // already honours responseMimeType on its own, so leaving its request
    // untouched avoids regressing a path that works.
    const responseSchema = isGemmaModel(this.model)
      ? toGeminiResponseSchema(request.schemaDescription)
      : undefined;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: request.system }] },
        contents: [{ role: 'user', parts: [{ text: request.user }] }],
        generationConfig: {
          temperature: request.temperature ?? 0.1,
          maxOutputTokens: request.maxOutputTokens ?? 8000,
          responseMimeType: 'application/json',
          ...(responseSchema ? { responseSchema } : {}),
        },
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Gemini request failed (${response.status}): ${body.slice(0, 300)}`);
    }

    const payload = (await response.json()) as GeminiResponse;
    if (payload.error) throw new Error(`Gemini error: ${payload.error.message}`);

    const text = payload.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';

    return {
      text,
      inputTokens: payload.usageMetadata?.promptTokenCount ?? estimateTokens(request.system + request.user),
      outputTokens: payload.usageMetadata?.candidatesTokenCount ?? estimateTokens(text),
      stopReason: stopReasonFrom(payload.candidates?.[0]?.finishReason, 'MAX_TOKENS'),
    };
  }
}
