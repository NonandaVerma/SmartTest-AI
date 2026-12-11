import type { ModelProfile } from '../core/config';
import { memoryCeiling } from './ollama-adapter';

/**
 * What a local model server will actually give a model, as opposed to what the
 * model is built for.
 *
 * These are different numbers and conflating them is the trap: Ollama serves a
 * model advertising a 262,144-token architecture inside a 4,096-token window
 * unless told otherwise, and clips anything longer without complaining. The
 * profile table can state the architecture; only the server can state the
 * allocation.
 */
export interface LocalModelCapacity {
  /** Context the model architecture supports, per the server. */
  architectureWindow?: number;
  /** Window the server will actually allocate, when it says. */
  runtimeWindow?: number;
  /** Parameter count as reported, e.g. "4.2B". */
  parameterSize?: string;
  /** Quantisation as reported, e.g. "Q4_K_M". */
  quantization?: string;
  /**
   * True when the server answered but named no runtime window, which is the
   * common case and means its own default applies. Recorded rather than
   * guessed at, so a caller can say "unknown" instead of inventing a number.
   */
  runtimeWindowUnstated: boolean;
}

/**
 * Formats a token count with thousands separators.
 *
 * Explicitly en-US rather than `toLocaleString()`, whose grouping follows the
 * machine's locale - the same report would read "262,144" on one machine and
 * "2,62,144" on another. A delivered report should not change shape depending
 * on who ran it.
 */
function tokens(count: number): string {
  return count.toLocaleString('en-US');
}

/** Ollama's default context window when a model does not override it. */
export const OLLAMA_DEFAULT_CONTEXT = 4_096;

interface OllamaShowResponse {
  model_info?: Record<string, unknown>;
  parameters?: string;
  details?: { parameter_size?: string; quantization_level?: string };
}

/**
 * Asks a local server what it will really give this model.
 *
 * Returns undefined when nothing answers, which a caller must treat as "not
 * known" rather than "fine" - an unreachable server is exactly the case where
 * assuming a generous window causes silent clipping.
 */
export async function probeLocalCapacity(
  baseUrl: string,
  model: string,
  timeoutMs = 2_000,
): Promise<LocalModelCapacity | undefined> {
  // The native endpoint sits beside the OpenAI-compatible one rather than
  // under it: .../v1 is the compatibility shim, /api is where Ollama reports
  // what it actually knows about a model.
  const root = baseUrl.replace(/\/v1\/?$/, '').replace(/\/+$/, '');

  let payload: OllamaShowResponse;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetch(`${root}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!response.ok) return undefined;
    payload = (await response.json()) as OllamaShowResponse;
  } catch {
    // Unreachable, timed out, or not an Ollama-style server.
    return undefined;
  }

  return {
    architectureWindow: architectureWindowFrom(payload.model_info),
    runtimeWindow: numParameterFrom(payload.parameters, 'num_ctx'),
    parameterSize: payload.details?.parameter_size,
    quantization: payload.details?.quantization_level,
    runtimeWindowUnstated: numParameterFrom(payload.parameters, 'num_ctx') === undefined,
  };
}

/**
 * The architecture's context length is namespaced by model family -
 * `qwen35.context_length`, `llama.context_length` - so the family cannot be
 * assumed and the key is matched by suffix instead.
 */
function architectureWindowFrom(modelInfo: Record<string, unknown> | undefined): number | undefined {
  if (!modelInfo) return undefined;

  for (const [key, value] of Object.entries(modelInfo)) {
    if (!key.endsWith('.context_length')) continue;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/** Reads one value out of the server's whitespace-separated parameter block. */
function numParameterFrom(parameters: string | undefined, name: string): number | undefined {
  if (!parameters) return undefined;

  const match = parameters.match(new RegExp(`^\\s*${name}\\s+(\\d+)\\s*$`, 'mi'));
  if (!match) return undefined;

  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * The window a packet of this size will actually be judged against.
 *
 * Resolution order is deliberate: what the server says it will allocate, then
 * its documented default, then the profile's architecture figure. The
 * architecture number comes last because it is the most optimistic and the
 * least likely to be what the run gets.
 */
export function effectiveWindow(
  capacity: LocalModelCapacity | undefined,
  profile: ModelProfile,
  /**
   * Whether the caller sets the window itself on every request. True for the
   * native Ollama adapter, which is the normal local path.
   *
   * This distinction matters: the server's *current* default says nothing
   * about what a request can ask for. Judging against the default made
   * pre-flight refuse packets the adapter would have had no trouble reading,
   * and sent them to the deterministic engine for a limit that no longer
   * applied.
   */
  callerSetsWindow = false,
): number {
  if (callerSetsWindow) {
    // What the adapter will actually request: as much as the architecture
    // allows, bounded by what this machine can hold.
    const architecture = capacity?.architectureWindow ?? profile.contextWindow;
    return Math.min(architecture, memoryCeiling());
  }

  if (capacity?.runtimeWindow) return capacity.runtimeWindow;
  if (capacity) return OLLAMA_DEFAULT_CONTEXT;
  return profile.contextWindow;
}

/**
 * A plain-English warning when a packet will not fit, or undefined when it
 * will.
 *
 * Written for whoever reads the run output rather than whoever configured it:
 * what happened, why, and the exact command that fixes it. No token counts
 * presented as a thing the reader is expected to already understand.
 */
export function describeCapacityRisk(
  capacity: LocalModelCapacity | undefined,
  profile: ModelProfile,
  packetTokens: number,
  model: string,
  callerSetsWindow = false,
): string | undefined {
  const window = effectiveWindow(capacity, profile, callerSetsWindow);
  if (packetTokens <= window) return undefined;

  // No local server answered, so this is a hosted model whose window is fixed.
  // Telling the reader to run ollama commands would send them to fix something
  // that is not theirs to change.
  if (!capacity) {
    return (
      `Evidence for this feature is larger than ${model} can read in one go: about ` +
      `${tokens(packetTokens)} tokens of evidence against a ${tokens(window)}-token limit. ` +
      `Anything generated would be based on part of the evidence, so it would not be trustworthy. ` +
      `Reduce the evidence included per feature, or choose a model with a larger context window.`
    );
  }

  if (callerSetsWindow) {
    return (
      `Evidence for this feature needs about ${tokens(packetTokens)} tokens, but this machine can only hold ` +
      `${tokens(window)} with the memory currently free. Anything generated would be based on part of the ` +
      `evidence, so it would not be trustworthy. Close other applications to free memory, or use a hosted ` +
      `model, which has no such limit.`
    );
  }

  const architecture = capacity.architectureWindow ?? profile.contextWindow;
  const suggested = suggestedWindow(packetTokens, architecture);

  const cause = capacity.runtimeWindowUnstated
    ? `The server has not been given a context size for this model, so its ${tokens(OLLAMA_DEFAULT_CONTEXT)}-token default applies` +
      (architecture > OLLAMA_DEFAULT_CONTEXT
        ? ` — even though ${model} itself supports ${tokens(architecture)}.`
        : '.')
    : `The server is set to allow ${tokens(window)} tokens for this model.`;

  return (
    `Evidence for this feature is larger than the model can read in one go. ${cause} ` +
    `Anything generated would be based on part of the evidence, so it would not be trustworthy. ` +
    `To fix it, run "ollama run ${model}", then "/set parameter num_ctx ${suggested}", ` +
    `then "/save ${shortName(model)}-${Math.round(suggested / 1024)}k" and select that model instead.`
  );
}

/**
 * Next power-of-two window that fits, with headroom for the answer, capped at
 * what the architecture allows. Powers of two because that is how these are
 * conventionally set, and a familiar number is easier to act on.
 */
function suggestedWindow(packetTokens: number, architectureWindow: number): number {
  const needed = packetTokens * 2;
  let window = OLLAMA_DEFAULT_CONTEXT;
  while (window < needed && window < architectureWindow) window *= 2;
  return Math.min(window, architectureWindow);
}

/** Model id without its tag, for naming a saved variant. */
function shortName(model: string): string {
  return model.split(':')[0];
}
