import os from 'node:os';
import type { PlatformConfig } from '../core/config';
import { estimateTokens, type CompletionOutcome, type CompletionRequest, type ProviderAdapter } from './provider';
import { OpenAiCompatibleAdapter } from './adapters';

/**
 * Ollama's native endpoint, used instead of its OpenAI-compatible shim.
 *
 * The shim cannot set `num_ctx`, and Ollama defaults it to 4,096 regardless of
 * what a model supports - then silently clips anything longer. Measured here:
 * a ~9,000-token prompt was read in full with `num_ctx: 16384` and clipped
 * without it. Sizing the window per request is therefore the difference
 * between the model reading the evidence and inventing from part of it, and it
 * is something the platform can do without the user knowing the word "token".
 */
export class OllamaAdapter implements ProviderAdapter {
  readonly name = 'local';
  readonly isLocal = true;
  private readonly baseUrl: string;
  /** Used when the server turns out not to speak Ollama's native API. */
  private readonly fallback: OpenAiCompatibleAdapter;
  private nativeUnavailable = false;

  constructor(
    readonly model: string,
    config: PlatformConfig,
    /**
     * Largest window the model's architecture allows, from the capacity
     * probe. Requests are never sized beyond it.
     */
    private readonly architectureWindow: number,
  ) {
    this.fallback = OpenAiCompatibleAdapter.forLocal(model, config);
    // Strip the compatibility suffix: the native API is a sibling of /v1,
    // not a child of it.
    this.baseUrl = (config.llm.baseUrl ?? 'http://localhost:11434/v1').replace(/\/v1\/?$/, '').replace(/\/+$/, '');
  }

  async complete(request: CompletionRequest, signal?: AbortSignal): Promise<CompletionOutcome> {
    // LM Studio and vLLM serve the OpenAI-compatible routes but not Ollama's
    // native ones, so a native call there returns 404 on every request. The
    // check is made once and remembered: the cost is a smaller context window
    // on those servers, which is the same position the platform was in before
    // native support existed.
    if (this.nativeUnavailable) return this.fallback.complete(request, signal);

    const promptTokens = estimateTokens(request.system + request.user);
    const answerTokens = request.maxOutputTokens ?? 8_000;
    const numCtx = this.windowFor(promptTokens + answerTokens);

    const response = await fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal,
      body: JSON.stringify({
        model: this.model,
        // Streamed because a large window takes minutes to respond on modest
        // hardware, and a non-streamed request hits the client's header
        // timeout long before the model finishes. Measured at 194s for a
        // 9,000-token prompt at num_ctx 16384.
        stream: true,
        format: 'json',
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
        // Reasoning is charged as output and is not wanted here: the platform
        // needs a JSON object, not the model's working. Measured on
        // qwen3.5:4b, thinking consumed a 12,000-token budget before any
        // answer was written, so every call truncated. Servers that do not
        // recognise this field ignore it.
        think: false,
        options: {
          num_ctx: numCtx,
          num_predict: answerTokens,
          temperature: request.temperature ?? 0.1,
        },
      }),
    });

    // 404 or 405 means this is not an Ollama-style server at all, rather than
    // a request this server refused.
    if (response.status === 404 || response.status === 405) {
      this.nativeUnavailable = true;
      return this.fallback.complete(request, signal);
    }

    if (!response.ok || !response.body) {
      const body = await response.text().catch(() => '');
      throw new Error(`Ollama request failed (${response.status}): ${body.slice(0, 300)}`);
    }

    return readChatStream(response.body, request);
  }

  /**
   * Unloads the model from memory.
   *
   * Ollama keeps a model resident for several minutes after the last request,
   * which is helpful between calls and wrong once a run is over: measured at
   * ~3.9 GB still held after the platform had stopped. A zero keep-alive tells
   * it to release immediately.
   */
  async release(): Promise<void> {
    if (this.nativeUnavailable) return;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      await fetch(`${this.baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ model: this.model, keep_alive: 0 }),
      });
      clearTimeout(timer);
    } catch {
      // The server may already be gone, which is the desired end state
      // anyway. Failing to unload must never fail a run that has finished.
    }
  }

  /**
   * The context window to ask for.
   *
   * Sized to what this request actually needs rather than to the maximum the
   * model allows: a window is paid for in memory and in time whether or not it
   * is filled, and on modest hardware an oversized one is the difference
   * between a run finishing and a run being abandoned.
   */
  private windowFor(neededTokens: number): number {
    // Powers of two from Ollama's own default upward.
    let window = 4_096;
    while (window < neededTokens && window < this.architectureWindow) window *= 2;

    return Math.min(window, this.architectureWindow, memoryCeiling());
  }
}

/**
 * Largest context window this machine should be asked to hold.
 *
 * Deliberately crude, and deliberately low. The exact memory cost of a window
 * depends on the model's layer count and attention shape, which cannot be read
 * reliably from the server - so rather than compute a number that would be
 * confidently wrong, this caps the window by available memory with a wide
 * margin. The user may well have other work open, and a run that exhausts
 * their memory two hours in is worse than one that reads slightly less
 * evidence per call.
 */
/**
 * Quits the local model server itself, not just the loaded model.
 *
 * Unloading frees the model's memory but leaves the service running. Quitting
 * is a heavier action - the server may have been started for something other
 * than this platform, and other work may depend on it - so it is deliberately
 * opt-in rather than the default for stopping a run.
 *
 * Returns quietly on anything unexpected: this runs while the process is
 * already stopping, and failing to quit a service must never become the
 * reason a run reports failure.
 */
export async function quitLocalServer(): Promise<void> {
  const { exec } = await import('node:child_process');

  // Platform-specific by necessity: no server exposes a shutdown endpoint, so
  // the process has to be ended by name.
  const command =
    process.platform === 'win32'
      ? 'taskkill /F /IM "ollama app.exe" & taskkill /F /IM ollama.exe'
      : 'pkill -f "ollama"';

  await new Promise<void>((resolve) => {
    // Already stopped is the desired end state, so a non-zero exit is ignored.
    exec(command, () => resolve());
  });
}

/**
 * Memory a context window costs, per 1,000 tokens, for a 4-billion-parameter
 * model.
 *
 * Measured rather than derived: the same model loaded at num_ctx 4096 and
 * 16384 occupied 2.93 GB and 3.41 GB, so 12,288 extra tokens cost 0.48 GB.
 *
 * The earlier thresholds this replaces assumed free memory had to accommodate
 * the whole model, and so refused windows the machine could hold comfortably -
 * capping a 16 GB machine at 4,096 tokens when the true cost of 16,384 was
 * half a gigabyte.
 */
const KV_MB_PER_1K_TOKENS_AT_4B = 41;

/** Parameter count the measurement above was taken at. */
const MEASURED_AT_BILLIONS = 4.2;

/** Memory left untouched for the operating system and the user's own work. */
const RESERVED_BYTES = 1024 ** 3;

/** Share of what remains that a context window may claim. */
const SAFETY_FRACTION = 0.5;

/**
 * Largest context window this machine should be asked to hold.
 *
 * Costs only the key/value cache, not the model weights: by the time a window
 * is chosen the model is already resident, so the weights are spent either
 * way. A gigabyte is reserved before anything is claimed, because the user has
 * their own work open - a browser alone can hold two - and a run that exhausts
 * their memory an hour in is worse than one that reads slightly less evidence
 * per call.
 */
export function memoryCeiling(freeBytes: number = os.freemem(), parameterBillions = MEASURED_AT_BILLIONS): number {
  // The cache scales with the model's layer and attention count, which
  // parameter count stands in for. Crude, but anchored to a real measurement
  // rather than to an architecture guess.
  const mbPer1k = KV_MB_PER_1K_TOKENS_AT_4B * (parameterBillions / MEASURED_AT_BILLIONS);

  const claimableMb = (Math.max(0, freeBytes - RESERVED_BYTES) * SAFETY_FRACTION) / 1024 ** 2;
  const affordableTokens = (claimableMb / mbPer1k) * 1_000;

  // Powers of two, because that is how these are conventionally set.
  let window = 4_096;
  while (window * 2 <= affordableTokens && window < 65_536) window *= 2;

  return window;
}

/**
 * A warning about what this run will cost in time, or undefined when the
 * machine can take it.
 *
 * Phrased in minutes and in what the reader can see, never in tokens or
 * gigabytes. A CPU-only machine can technically run a local model and will
 * still be running it hours later, which is worth knowing before starting
 * rather than discovering at feature forty.
 */
export function describeHardwareRisk(
  featureCount: number,
  secondsPerFeature = 190,
  freeBytes: number = os.freemem(),
): string | undefined {
  const freeGb = freeBytes / 1024 ** 3;
  const hours = (featureCount * secondsPerFeature) / 3_600;

  if (hours < 0.5 && freeGb >= 3) return undefined;

  const duration = hours < 1 ? `${Math.round(hours * 60)} minutes` : `about ${hours.toFixed(1)} hours`;
  const memory =
    freeGb < 3
      ? ` Only ${freeGb.toFixed(1)} GB of memory is free, so the model will read less evidence per feature than it could, and other applications may slow down.`
      : '';

  return (
    `This local model is running on the processor rather than a graphics card, which makes it slow: ` +
    `roughly ${Math.round(secondsPerFeature)} seconds per feature, so ${featureCount} features will take ` +
    `${duration}.${memory} A hosted model would finish the same work in minutes. ` +
    `Local generation is best used to check a handful of features before committing to a full run.`
  );
}

/**
 * Reads a streamed chat response.
 *
 * Ollama emits one JSON object per line and reports its totals only on the
 * final one, so the stream is consumed to the end even though the platform
 * does not display partial output.
 */
async function readChatStream(
  body: ReadableStream<Uint8Array>,
  request: CompletionRequest,
): Promise<CompletionOutcome> {
  let buffered = '';
  let text = '';
  let promptTokens: number | undefined;
  let answerTokens: number | undefined;
  let doneReason: string | undefined;

  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffered += Buffer.from(chunk).toString('utf8');

    // The final line may be incomplete until the next chunk arrives.
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';

    for (const line of lines) {
      if (!line.trim()) continue;
      let frame: {
        message?: { content?: string };
        done?: boolean;
        done_reason?: string;
        prompt_eval_count?: number;
        eval_count?: number;
        error?: string;
      };
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }

      if (frame.error) throw new Error(`Ollama error: ${frame.error}`);

      text += frame.message?.content ?? '';
      if (frame.prompt_eval_count !== undefined) promptTokens = frame.prompt_eval_count;
      if (frame.eval_count !== undefined) answerTokens = frame.eval_count;
      if (frame.done_reason) doneReason = frame.done_reason;
    }
  }

  return {
    text,
    inputTokens: promptTokens ?? estimateTokens(request.system + request.user),
    outputTokens: answerTokens ?? estimateTokens(text),
    // Ollama reports "length" when it stopped at num_predict rather than
    // because the model finished.
    stopReason: doneReason === 'length' ? 'length' : doneReason ? 'stop' : 'unknown',
  };
}
