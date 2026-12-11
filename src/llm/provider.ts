import type { z } from 'zod';
import type { GenerationFailureCategory, ProviderUsage } from '../core/types';
import {
  MODEL_RPM_LIMITS,
  MODEL_TPM_LIMITS,
  profileFor,
  resolveOutputBudget,
  type PlatformConfig,
} from '../core/config';
import type { Logger } from '../core/logger';
import { classifyLlmFailure, describeFailure } from './failures';

/**
 * Model-independent LLM integration layer.
 *
 * The architecture is explicit that the platform must not be coupled to one
 * vendor, and that the things worth standardising are the *contract* around the
 * model, not the model itself: input format, output schema, error handling,
 * version tracking, and token/cost limits.
 *
 * Two rules are enforced here rather than left to each provider:
 *
 *  1. Every call must declare an output schema, and the response is validated
 *     against it before any caller sees it. A model that returns prose where
 *     JSON was required is a failed call, not a partial success.
 *
 *  2. Budget is checked before each call. A runaway generation loop on a large
 *     repository is a real cost risk, and stopping is always safer than
 *     continuing with a half-built test suite - the pipeline degrades to the
 *     evidence it already has.
 */

export interface CompletionRequest {
  /** Stable identifier for the prompt template used; recorded for traceability. */
  template: string;
  system: string;
  user: string;
  /** JSON Schema shown to the model. Separate from the zod validator. */
  schemaDescription?: string;
  maxOutputTokens?: number;
  temperature?: number;
}

export interface CompletionResult<T> {
  data: T;
  raw: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
  };
  model: string;
  /** Number of attempts, including schema-repair retries. */
  attempts: number;
}

export class LlmBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmBudgetExceededError';
  }
}

export class LlmSchemaError extends Error {
  constructor(
    message: string,
    readonly raw: string,
    /**
     * The last underlying failure, when the attempts ended in a transport or
     * provider error rather than a malformed response. Without it every
     * failure looks like a schema problem, and a rejected API key gets
     * reported as "the model did not follow the output contract".
     */
    readonly underlying?: string,
  ) {
    super(message);
    this.name = 'LlmSchemaError';
  }
}

/**
 * A provider failure that retrying cannot fix — a rejected key, a model the
 * account cannot reach, a revoked permission.
 *
 * Thrown immediately rather than after exhausting the retry budget: repeating
 * a request the provider has already refused on configuration grounds wastes
 * the run's quota and delays telling the operator the one thing they need to
 * know.
 */
export class LlmProviderError extends Error {
  constructor(
    message: string,
    readonly category: GenerationFailureCategory,
  ) {
    super(message);
    this.name = 'LlmProviderError';
  }
}

/** What a concrete vendor adapter must implement. */
export interface ProviderAdapter {
  readonly name: string;
  readonly model: string;
  /** True when the adapter runs in-process and sends nothing externally. */
  readonly isLocal: boolean;

  complete(request: CompletionRequest, signal?: AbortSignal): Promise<CompletionOutcome>;

  /**
   * Releases anything this adapter caused to be held outside the process.
   *
   * Only a local server has anything to release: a hosted provider keeps
   * nothing on this machine once a request returns. Optional so that remains
   * the default rather than something every adapter must restate.
   */
  release?(): Promise<void>;
}

/**
 * Why a provider stopped producing tokens.
 *
 * `length` is the one that matters: the answer was cut off mid-sentence
 * because it hit the output ceiling, not because the model had finished. Every
 * provider reports this and the platform used to discard it, so a truncated
 * response surfaced as "the model cannot produce JSON" - blaming the model for
 * something the caller did.
 */
export type CompletionStopReason = 'stop' | 'length' | 'unknown';

export interface CompletionOutcome {
  text: string;
  inputTokens: number;
  outputTokens: number;
  stopReason?: CompletionStopReason;
}

/**
 * Raised when a response was cut off, or when the prompt was.
 *
 * Separate from a schema failure because the remedy is different: a schema
 * failure may succeed on a retry, while a truncation repeats until a limit is
 * changed. Retrying it unchanged burns quota to reproduce the same result.
 */
export class LlmTruncationError extends Error {
  constructor(
    message: string,
    readonly side: 'response' | 'evidence',
  ) {
    super(message);
    this.name = 'LlmTruncationError';
  }
}

/**
 * How much smaller the server's reported prompt size may be than the estimate
 * before it is treated as proof of clipping.
 *
 * `estimateTokens` is approximate, and a tokenizer can legitimately differ
 * from it by a fair margin, so the threshold is deliberately loose: it catches
 * a prompt cut roughly in half, not one that merely tokenized efficiently.
 */
const INPUT_CLIP_RATIO = 0.6;

/**
 * Floor for a local model's per-request timeout.
 *
 * Generous on purpose: the cost of waiting is a slower run, while the cost of
 * cutting it short is a feature that falls back to the deterministic engine
 * for no reason other than impatience.
 */
const LOCAL_REQUEST_TIMEOUT_MS = 600_000;

/** Rough per-million-token pricing, used only for budget guardrails. */
const COST_TABLE: Record<string, { input: number; output: number }> = {
  'claude-opus-5': { input: 5, output: 25 },
  'claude-sonnet-5': { input: 3, output: 15 },
  'claude-haiku-4-5-20251001': { input: 1, output: 5 },
  'gpt-4.1': { input: 2, output: 8 },
  'gpt-4o': { input: 2.5, output: 10 },
  'gemini-3.5-flash': { input: 0.3, output: 2.5 },
  'gemini-3.5-flash-lite': { input: 0.1, output: 0.4 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'gemini-2.5-pro': { input: 1.25, output: 10 },
  // Groq's free tier bills nothing; the ceiling that matters is tokens per
  // minute and per day, which pacing handles rather than cost accounting.
  'openai/gpt-oss-120b': { input: 0, output: 0 },
  'openai/gpt-oss-20b': { input: 0, output: 0 },
  'qwen/qwen3.8-27b': { input: 0, output: 0 },
  default: { input: 3, output: 15 },
};

function estimateCost(model: string, inputTokens: number, outputTokens: number): number {
  const rates = COST_TABLE[model] ?? COST_TABLE.default;
  return (inputTokens / 1_000_000) * rates.input + (outputTokens / 1_000_000) * rates.output;
}

/**
 * Wraps a vendor adapter with schema validation, retry, budget enforcement and
 * usage accounting. Callers only ever talk to this.
 */
export class LlmClient {
  private inputTokens = 0;
  private outputTokens = 0;
  private calls = 0;
  private failures = 0;
  private repairs = 0;
  private costUsd = 0;

  /** Wall-clock time the next request is allowed to start. */
  private nextRequestAt = 0;
  private readonly minIntervalMs: number;

  /** Tokens-per-minute ceiling, 0 when unknown or unlimited. */
  private readonly tpmLimit: number;
  /** Rolling record of recent spend, for the TPM window. */
  private readonly recentSpend: Array<{ at: number; tokens: number }> = [];
  /** Running mean of observed output size, used to forecast a call's cost. */
  private averageOutputTokens = 2_500;
  /** Capacity of the chosen model, resolved once at construction. */
  private readonly modelProfile: ReturnType<typeof profileFor>;

  constructor(
    private readonly adapter: ProviderAdapter,
    private readonly config: PlatformConfig,
    private readonly logger: Logger,
  ) {
    // Explicit config wins, then the legacy rate tables, then the model
    // profile. The profile is consulted last so an operator override and the
    // existing per-model entries keep their precedence.
    const profile = profileFor(adapter.model);
    this.modelProfile = profile;
    const rpm = config.llm.requestsPerMinute ?? MODEL_RPM_LIMITS[adapter.model] ?? profile.rpm;

    // Pace at 85% of the stated ceiling. Free-tier limits are enforced over a
    // sliding window, so hitting exactly the documented rate still produces
    // rejections; leaving headroom is what turns a run that mostly 503s into
    // one that mostly succeeds.
    this.minIntervalMs = rpm ? Math.ceil(60_000 / (rpm * 0.85)) : 0;

    const tpm = config.llm.tokensPerMinute ?? MODEL_TPM_LIMITS[adapter.model] ?? profile.tpm;
    // Same 85% headroom rationale as RPM: the window is enforced as a sliding
    // one, so spending right up to the stated ceiling still gets rejected.
    this.tpmLimit = tpm ? Math.floor(tpm * 0.85) : 0;

    if (this.minIntervalMs > 0 || this.tpmLimit > 0) {
      logger.debug(
        `Pacing ${adapter.model}:` +
          (rpm ? ` ~${rpm} req/min (${this.minIntervalMs}ms apart)` : '') +
          (tpm ? ` · ~${tpm.toLocaleString()} tokens/min` : ''),
      );
    }
  }

  /**
   * Wait until both the request-rate and token-rate budgets allow a call.
   *
   * Request pacing alone is insufficient on providers whose token ceiling is
   * the tighter constraint. Groq's free tier permits 30 requests/minute but
   * only 8,000 tokens/minute, and one evidence packet plus its response
   * averages ~7,500 tokens — so RPM-only pacing would fire 30 requests a
   * minute and have almost all of them rejected.
   */
  private async waitForSlot(estimatedTokens: number): Promise<void> {
    // 1. Request-rate gate.
    if (this.minIntervalMs > 0) {
      const waitMs = this.nextRequestAt - Date.now();
      if (waitMs > 0) await delay(waitMs);
      this.nextRequestAt = Date.now() + this.minIntervalMs;
    }

    if (this.tpmLimit <= 0) return;

    // 2. Token-rate gate: wait until the oldest spend ages out of the window.
    for (let guard = 0; guard < 120; guard++) {
      const windowStart = Date.now() - 60_000;

      while (this.recentSpend.length && this.recentSpend[0].at < windowStart) {
        this.recentSpend.shift();
      }

      const spent = this.recentSpend.reduce((total, entry) => total + entry.tokens, 0);
      if (spent + estimatedTokens <= this.tpmLimit) break;

      // Wait just past the moment the oldest entry leaves the window.
      const oldest = this.recentSpend[0];
      if (!oldest) break; // A single call larger than the whole budget: let it try.

      const waitMs = Math.max(500, oldest.at + 60_000 - Date.now() + 250);
      this.logger.debug(
        `Token budget: ${spent.toLocaleString()}/${this.tpmLimit.toLocaleString()} used this minute, ` +
          `waiting ${(waitMs / 1000).toFixed(1)}s`,
      );
      await delay(waitMs);
    }
  }

  /** Record actual spend so the TPM window reflects reality, not estimates. */
  private recordSpend(tokens: number, outputTokens: number): void {
    if (this.tpmLimit > 0) this.recentSpend.push({ at: Date.now(), tokens });

    // Exponential moving average keeps the forecast adaptive without letting
    // one unusually long response skew every subsequent estimate.
    this.averageOutputTokens = Math.round(this.averageOutputTokens * 0.7 + outputTokens * 0.3);
  }

  get providerName(): string {
    return this.adapter.name;
  }

  get modelName(): string {
    return this.adapter.model;
  }

  /**
   * How long to wait for one completion.
   *
   * The configured default suits a hosted provider answering in seconds. A
   * local model on a processor is a different order of magnitude - measured at
   * 194 seconds for a single request - so a 120-second budget cancelled every
   * call just before it would have succeeded, and the run spent its retries
   * reproducing the same timeout.
   */
  private requestTimeoutMs(): number {
    if (!this.adapter.isLocal) return this.config.llm.requestTimeoutMs;
    return Math.max(this.config.llm.requestTimeoutMs, LOCAL_REQUEST_TIMEOUT_MS);
  }

  /**
   * Releases the provider's external resources.
   *
   * Called when a run ends by any route - finished, failed, or interrupted -
   * because a local model stays loaded until something tells it not to.
   */
  async release(): Promise<void> {
    await this.adapter.release?.();
  }

  get isLocal(): boolean {
    return this.adapter.isLocal;
  }

  /** True when the next call would exceed a configured limit. */
  budgetExhausted(): boolean {
    const totalTokens = this.inputTokens + this.outputTokens;
    return totalTokens >= this.config.llm.maxTotalTokens || this.costUsd >= this.config.llm.maxCostUsd;
  }

  usage(): ProviderUsage {
    return {
      provider: this.adapter.name,
      model: this.adapter.model,
      calls: this.calls,
      input_tokens: this.inputTokens,
      output_tokens: this.outputTokens,
      estimated_cost_usd: Number(this.costUsd.toFixed(4)),
      failures: this.failures,
      repairs: this.repairs,
    };
  }

  /**
   * Request structured output validated against a zod schema.
   * On a schema violation the model is given its own output and the validation
   * errors, and asked to correct it - bounded by `maxRetries` so a model that
   * cannot produce the shape fails loudly instead of looping.
   */
  async completeStructured<S extends z.ZodTypeAny>(
    request: CompletionRequest,
    schema: S,
    /**
     * Stops the call when the run is stopped.
     *
     * Without this a stop only takes effect once the current request
     * finishes, which on a local model is a minute at best and ten at worst -
     * so the user clicks Stop and watches it carry on. The provider is told
     * to abandon the request rather than being waited out.
     */
    runSignal?: AbortSignal,
  ): Promise<CompletionResult<z.output<S>>> {
    if (this.budgetExhausted()) {
      throw new LlmBudgetExceededError(
        `LLM budget exhausted (${this.inputTokens + this.outputTokens} tokens, ` +
          `$${this.costUsd.toFixed(2)}). Raise llm.maxTotalTokens / llm.maxCostUsd to continue.`,
      );
    }

    let lastRaw = '';
    let lastError = '';
    const maxAttempts = Math.max(1, this.config.llm.maxRetries);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const effectiveRequest: CompletionRequest =
        attempt === 1
          ? request
          : {
              ...request,
              user: buildRepairPrompt(request.user, lastRaw, lastError),
            };

      if (attempt > 1) this.repairs++;

      // Forecast this call's cost: the prompt is known, the response is not,
      // so use the running mean of observed outputs.
      const estimatedTokens =
        estimateTokens(effectiveRequest.system + effectiveRequest.user) + this.averageOutputTokens;

      await this.waitForSlot(estimatedTokens);

      const controller = new AbortController();
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.requestTimeoutMs());

      // Either reason ends the request: the timeout, or the user stopping the
      // run. A stop is not a timeout and must not be reported as one.
      const signal = runSignal ? AbortSignal.any([controller.signal, runSignal]) : controller.signal;

      try {
        // Sized from the model rather than from a fixed default, so the
        // platform stops being the thing that cuts answers short on models
        // that allow far more, and so a reasoning model gets room to think
        // without spending the answer's share of the budget.
        const outputBudget =
          effectiveRequest.maxOutputTokens ??
          resolveOutputBudget(
            this.modelProfile,
            estimateTokens(effectiveRequest.system + effectiveRequest.user),
            this.config.llm,
          );

        const response = await this.adapter.complete(
          {
            ...effectiveRequest,
            temperature: effectiveRequest.temperature ?? this.config.llm.temperature,
            maxOutputTokens: outputBudget,
          },
          signal,
        );

        this.calls++;
        this.inputTokens += response.inputTokens;
        this.outputTokens += response.outputTokens;
        this.costUsd += estimateCost(this.adapter.model, response.inputTokens, response.outputTokens);
        this.recordSpend(response.inputTokens + response.outputTokens, response.outputTokens);

        lastRaw = response.text;

        // --- Post-flight: did everything actually fit? --------------------
        //
        // Checked before parsing, because a truncated response usually fails
        // to parse and would otherwise be misreported as the model being
        // incapable of JSON.
        if (response.stopReason === 'length') {
          throw new LlmTruncationError(
            `The model reached its ${outputBudget.toLocaleString('en-US')}-token ` +
              `answer limit and stopped mid-sentence, so its reply is incomplete. ` +
              `Raise llm.maxOutputTokens, or choose a model that does not spend part of its answer budget reasoning.`,
            'response',
          );
        }

        // Some servers silently clip a prompt that exceeds their context
        // window rather than refusing it - Ollama does this at its 4,096-token
        // default. The server reports how many prompt tokens it actually read,
        // so a count materially below what was sent is proof it was clipped.
        // This catches the behaviour without knowing anything about Ollama.
        const sentTokens = estimateTokens(effectiveRequest.system + effectiveRequest.user);
        if (response.inputTokens > 0 && sentTokens > 0 && response.inputTokens < sentTokens * INPUT_CLIP_RATIO) {
          throw new LlmTruncationError(
            `Evidence was cut before the model saw it: about ${sentTokens.toLocaleString('en-US')} tokens were sent ` +
              `but the server only read ${response.inputTokens.toLocaleString('en-US')}. Any answer would be based on ` +
              `part of the evidence, so it was rejected. Raise the server's context window - on Ollama this is ` +
              `num_ctx, which defaults to 4,096 regardless of what the model supports.`,
            'evidence',
          );
        }

        const parsed = extractJson(response.text);
        if (parsed === undefined) {
          lastError = 'Response did not contain a parseable JSON object.';
          this.logger.debug(`[${request.template}] attempt ${attempt}: ${lastError}`);
          continue;
        }

        const validated = schema.safeParse(parsed);
        if (!validated.success) {
          lastError = validated.error.issues
            .slice(0, 8)
            .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
            .join('; ');
          this.logger.debug(`[${request.template}] attempt ${attempt} schema violation: ${lastError}`);
          continue;
        }

        return {
          data: validated.data,
          raw: response.text,
          usage: { input_tokens: response.inputTokens, output_tokens: response.outputTokens },
          model: this.adapter.model,
          attempts: attempt,
        };
      } catch (error) {
        this.failures++;

        // "This operation was aborted" is uninformative on its own; say which
        // timeout fired so a slow provider is distinguishable from a bad one.
        lastError = timedOut
          ? `Request exceeded the ${this.config.llm.requestTimeoutMs}ms timeout`
          : (error as Error).message;

        if (error instanceof LlmBudgetExceededError) throw error;

        this.logger.debug(`[${request.template}] attempt ${attempt} failed: ${lastError}`);

        // Configuration failures are final. Retrying a rejected key spends two
        // more requests from the same account to learn the same thing.
        const classified = classifyLlmFailure(error);
        // A stopped run is not a failure to recover from.
        if (runSignal?.aborted) {
          throw new Error('The run was stopped.');
        }

        // Retrying a truncation unchanged reproduces it exactly and spends
        // the quota twice. The limit has to move first.
        if (error instanceof LlmTruncationError) {
          this.logger.warn(`[${request.template}] ${error.message}`);
          throw error;
        }

        if (classified.permanent) {
          this.logger.warn(
            `[${request.template}] ${describeFailure(classified.category)} — not retrying. ${classified.guidance}`,
          );
          throw new LlmProviderError(lastError, classified.category);
        }

        if (attempt < maxAttempts && isTransient(error)) {
          const waitMs = backoffFor(lastError, attempt);
          this.logger.debug(`[${request.template}] retrying in ${(waitMs / 1000).toFixed(1)}s`);

          // Push the rate-limit window out too. Retrying immediately after a
          // 429/503 is what turns one rejection into a cascade of them.
          this.nextRequestAt = Math.max(this.nextRequestAt, Date.now() + waitMs);
          await delay(waitMs);
        }
      } finally {
        clearTimeout(timeout);
      }
    }

    this.failures++;
    throw new LlmSchemaError(
      `[${request.template}] failed to produce schema-valid output after ${maxAttempts} attempt(s): ${lastError}`,
      lastRaw,
      lastError,
    );
  }
}

function buildRepairPrompt(originalUser: string, rawOutput: string, error: string): string {
  return [
    originalUser,
    '',
    '--- CORRECTION REQUIRED ---',
    'Your previous response did not satisfy the required output schema.',
    '',
    'Your previous response was:',
    rawOutput.slice(0, 4000),
    '',
    'The validation errors were:',
    error,
    '',
    'Return ONLY a corrected JSON object that satisfies the schema.',
    'Do not add commentary, markdown fences, or explanation.',
    'Do not invent new content to satisfy the schema — if a required field has no',
    'evidence to support it, omit the entire item rather than fabricating a value.',
  ].join('\n');
}

/**
 * Pull a JSON object out of a model response.
 * Handles the common wrappers (markdown fences, leading prose) without being
 * clever enough to "fix" genuinely malformed output - that should fail.
 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();

  const direct = tryParse(trimmed);
  if (direct !== undefined) return direct;

  // ```json ... ```
  const fenced = trimmed.match(/```(?:json)?\s*\n([\s\S]*?)\n?```/);
  if (fenced) {
    const parsed = tryParse(fenced[1]);
    if (parsed !== undefined) return parsed;
  }

  // First balanced {...} or [...] in the text.
  for (const [open, close] of [
    ['{', '}'],
    ['[', ']'],
  ] as const) {
    const start = trimmed.indexOf(open);
    if (start < 0) continue;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < trimmed.length; i++) {
      const char = trimmed[i];

      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        continue;
      }
      if (char === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;

      if (char === open) depth++;
      else if (char === close) {
        depth--;
        if (depth === 0) {
          const parsed = tryParse(trimmed.slice(start, i + 1));
          if (parsed !== undefined) return parsed;
          break;
        }
      }
    }
  }

  return undefined;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isTransient(error: unknown): boolean {
  const message = (error as Error).message?.toLowerCase() ?? '';
  return /timeout|abort|econnreset|etimedout|socket|network|429|500|502|503|504|overloaded|rate.?limit|unavailable|high demand/.test(
    message,
  );
}

/**
 * How long to wait before retrying.
 *
 * Capacity rejections (429, 503, "high demand") need materially longer waits
 * than a dropped socket. Retrying a quota rejection after 500ms just consumes
 * another request from the same exhausted budget and makes the problem worse.
 *
 * Honours a server-supplied `retryDelay` / `Retry-After` when present, since
 * the provider knows better than any heuristic here.
 */
function backoffFor(message: string, attempt: number): number {
  const serverHint = message.match(/retry(?:-after|delay)["':\s]+(\d+)(?:s|\s|"|,|})/i);
  if (serverHint) {
    return Math.min(60_000, Number(serverHint[1]) * 1000 + 500);
  }

  const isCapacity = /429|503|rate.?limit|quota|high demand|unavailable|overloaded/i.test(message);

  return isCapacity
    ? Math.min(45_000, 4_000 * 2 ** (attempt - 1)) // 4s, 8s, 16s, 32s…
    : Math.min(8_000, 500 * 2 ** attempt); // 1s, 2s, 4s…
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Rough token estimate used by local/heuristic adapters for accounting. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
