import * as fs from 'node:fs';
import * as path from 'node:path';

import type { GenerationMode } from './types';

/**
 * Platform configuration. Every knob that affects what the AI is allowed to do
 * is here and gets snapshotted into the run manifest, so any generated test
 * package can be explained after the fact.
 */
export interface PlatformConfig {
  /** Where run artifacts are written. */
  workspaceDir: string;

  ingestion: {
    /** Files larger than this are inventoried but not read for analysis. */
    maxFileSizeBytes: number;
    /** Hard ceiling on files scanned; protects against pathological repos. */
    maxFiles: number;
    /** Extra glob patterns to exclude, on top of the built-in defaults. */
    excludeGlobs: string[];
    /** Analyse the repo's own pre-existing tests (off by default per spec). */
    includeExistingTests: boolean;
  };

  analysis: {
    /** Max files handed to any single extractor pass. */
    maxFilesPerModule: number;
    /** Max depth when tracing UI -> API -> controller -> service -> db. */
    maxFlowDepth: number;
    /** Allow shelling out to `python` for real Python AST parsing. */
    enablePythonAst: boolean;
    /** Seconds before an external parser subprocess is abandoned. */
    externalParserTimeoutMs: number;
  };

  testIntelligence: {
    /** Default scenario budget per feature. Spec: configurable, not a fixed number. */
    scenarioBudgetPerFeature: number;
    /** Features below this testability are not sent to the LLM as established functionality. */
    minTestability: 'high' | 'medium' | 'limited';
    /** Include exploratory (non-evidence-backed) investigation items in output. */
    emitExploratoryItems: boolean;
    /** Max source excerpt lines per evidence packet. Caps token spend and leakage. */
    maxExcerptLinesPerPacket: number;
    /** Weighted scoring; a critical failure still overrides any score. */
    weights: {
      feature_existence: number;
      implementation_evidence: number;
      expected_result_correctness: number;
      feasibility: number;
      ui_api_alignment: number;
      non_duplication: number;
    };
    acceptThreshold: number;
    reviewThreshold: number;
    investigateThreshold: number;
  };

  scriptGeneration: {
    /** Base URL written into playwright.config.js. Unknown unless the user supplies it. */
    baseUrl?: string;
    /** Max AI correction attempts in the Module 09 repair loop. */
    maxCorrectionAttempts: number;
    /** Emit soft checks (console note) instead of hard assertions for unverified expectations. */
    softAssertUnverified: boolean;
  };

  llm: {
    provider: 'anthropic' | 'openai' | 'gemini' | 'groq' | 'local' | 'heuristic';
    model: string;
    temperature: number;
    /**
     * Smallest answer budget to allow. Treated as a floor rather than a fixed
     * value when `autoSizeOutput` is on.
     */
    maxOutputTokens: number;
    /**
     * Whether the answer budget is derived from the chosen model instead of
     * being fixed.
     *
     * The fixed 8,000 default was set once and never revisited, and it is far
     * below what current models allow - Gemini's text models accept 65,536 -
     * so the platform, not the provider, was cutting answers short. It also
     * ignored reasoning models, which spend part of that budget thinking
     * before they write anything: roughly 2,000 tokens on a short input when
     * measured, leaving correspondingly less for the answer itself.
     */
    autoSizeOutput: boolean;
    /**
     * Whether stopping the platform also quits the local model server, rather
     * than only unloading the model it loaded.
     *
     * Unloading always happens and frees the memory that matters. Quitting
     * additionally ends the service, which is what someone wants when the
     * server exists only to serve this platform - but it would be rude on a
     * machine where the server was already running for something else, so it
     * is stated rather than assumed.
     */
    quitLocalServerOnExit: boolean;
    /** Per-run ceiling. Pipeline stops calling the provider once exceeded. */
    maxTotalTokens: number;
    maxCostUsd: number;
    requestTimeoutMs: number;
    maxRetries: number;
    baseUrl?: string;
    apiKeyEnv?: string;
    /**
     * Requests per minute to pace at. Undefined means "look it up from
     * MODEL_RPM_LIMITS, and don't throttle if the model is unknown".
     */
    requestsPerMinute?: number;
    /**
     * Tokens per minute to pace at. Undefined means "look it up from
     * MODEL_TPM_LIMITS". On token-constrained providers this is the limit
     * that actually binds.
     */
    tokensPerMinute?: number;
  };

  /**
   * How scenarios get authored, and what happens when that fails.
   *
   * Generation mode is a QA decision. The platform must not answer an LLM
   * failure by producing deterministic scenarios that look the same in the
   * report — that makes the provenance figures meaningless.
   */
  generation: {
    /**
     * `llm` uses the configured provider. `deterministic` uses the heuristic
     * engine deliberately. Derived from `llm.provider` when not set, so a
     * `heuristic` provider means deterministic mode.
     */
    mode?: GenerationMode;
    /**
     * Permit the platform to substitute deterministic generation when an LLM
     * call fails.
     *
     * Off by default and not exposed in the UI. It exists so the previous
     * behaviour remains reachable for comparison, not because it is advisable:
     * with it on, a run's reported generation method stops being reliable.
     */
    allowSilentFallback: boolean;
    /**
     * How many times the whole feature list is re-attempted when the provider
     * fails temporarily.
     *
     * One pass is not enough against a loaded provider: a 503 recovered only
     * after twelve attempts over a minute when measured, while the in-call
     * retry gives up after three attempts in roughly twenty-eight seconds.
     * Features that hit a temporary failure are re-queued and tried again
     * later in the run, by which point the spike has usually passed.
     */
    llmRetryPasses: number;
    /**
     * Pause before each retry pass, in milliseconds.
     *
     * Exists so the wait can be removed in tests. Retrying a loaded provider
     * immediately reproduces the same failure and spends the quota twice, so
     * the default is a real pause; a suite driving a stub provider has nothing
     * to wait for and sets it to zero.
     */
    retryPassDelayMs: number;
    /**
     * Whether a feature the model could not produce falls back to the
     * deterministic engine instead of being reported as blocked.
     *
     * Distinct from `allowSilentFallback`: that one is untraceable, this one
     * is stamped on every test case through `generation.mode`, so a reader can
     * always tell which engine wrote what. Enabled by default because an
     * unwritten feature helps nobody, and the tag keeps the report honest.
     */
    deterministicFallback: boolean;
    /**
     * Features a QA engineer explicitly chose to generate deterministically
     * after seeing an LLM failure. Recorded per feature so a deliberate mixed
     * run stays distinguishable from a silent one.
     */
    deterministicFeatureIds: string[];
    /** Features a QA engineer explicitly chose to leave ungenerated. */
    skippedFeatureIds: string[];
  };

  security: {
    redactSecrets: boolean;
    /** Never send file contents outside the process. */
    offlineOnly: boolean;
    neutralizePromptInjection: boolean;
    auditLog: boolean;
  };
}

export const DEFAULT_CONFIG: PlatformConfig = {
  workspaceDir: 'runs',

  ingestion: {
    maxFileSizeBytes: 1_500_000,
    maxFiles: 50_000,
    excludeGlobs: [],
    includeExistingTests: false,
  },

  analysis: {
    maxFilesPerModule: 2_000,
    maxFlowDepth: 8,
    enablePythonAst: true,
    externalParserTimeoutMs: 15_000,
  },

  testIntelligence: {
    scenarioBudgetPerFeature: 8,
    minTestability: 'limited',
    emitExploratoryItems: true,
    maxExcerptLinesPerPacket: 240,
    // Weights mirror the architecture doc. They are initial design choices and
    // are meant to be calibrated against a real evaluation set, not treated as
    // measured accuracy.
    weights: {
      feature_existence: 0.2,
      implementation_evidence: 0.25,
      expected_result_correctness: 0.2,
      feasibility: 0.15,
      ui_api_alignment: 0.1,
      non_duplication: 0.1,
    },
    acceptThreshold: 90,
    reviewThreshold: 75,
    investigateThreshold: 50,
  },

  scriptGeneration: {
    maxCorrectionAttempts: 2,
    softAssertUnverified: true,
  },

  llm: {
    provider: 'heuristic',
    model: 'deterministic-v1',
    temperature: 0.1,
    maxOutputTokens: 8_000,
    autoSizeOutput: true,
    quitLocalServerOnExit: true,
    maxTotalTokens: 2_000_000,
    maxCostUsd: 25,
    requestTimeoutMs: 120_000,
    maxRetries: 3,
  },

  generation: {
    allowSilentFallback: false,
    llmRetryPasses: 3,
    retryPassDelayMs: 5_000,
    deterministicFallback: true,
    deterministicFeatureIds: [],
    skippedFeatureIds: [],
  },

  security: {
    redactSecrets: true,
    offlineOnly: false,
    neutralizePromptInjection: true,
    auditLog: true,
  },
};

/**
 * The generation mode a config implies.
 *
 * Mode is normally inferred from the provider, because selecting the
 * `heuristic` provider *is* choosing deterministic generation. An explicit
 * `generation.mode` overrides that, which is what lets the UI offer the choice
 * as its own control.
 */
export function resolveGenerationMode(config: PlatformConfig): GenerationMode {
  if (config.generation?.mode) return config.generation.mode;
  return config.llm.provider === 'heuristic' ? 'deterministic' : 'llm';
}

/** Model defaults per provider, applied when the user names a provider but no model. */
/**
 * Default model per provider.
 *
 * Gemini defaults to a `-lite` tier deliberately. The platform makes one call
 * per feature, so a 40-feature repository needs ~40 calls — and Google's free
 * tier allows only 20 requests/day on the standard Flash models versus 500 on
 * Flash Lite. The larger model is worthless if two thirds of the run falls
 * back to the deterministic engine because the daily quota ran out.
 */
export const PROVIDER_DEFAULT_MODELS: Record<PlatformConfig['llm']['provider'], string> = {
  anthropic: 'claude-sonnet-5',
  openai: 'gpt-4.1',
  gemini: 'gemini-3.5-flash-lite',
  // Largest model on Groq's free tier. The smaller ones share identical
  // quotas, so there is no quota argument for taking a weaker model — and
  // schema adherence matters here, because a repair costs another full call.
  groq: 'openai/gpt-oss-120b',
  local: 'local-model',
  heuristic: 'deterministic-v1',
};

/**
 * Known free-tier request-per-minute ceilings, used to pace requests.
 *
 * Exceeding RPM is what produces the 503 "high demand" responses — the
 * platform was firing as fast as it could generate packets, which on a
 * 5 RPM model means most requests are rejected.
 */
/**
 * What a model can actually handle, as opposed to how fast it may be called.
 *
 * The platform already paced requests (RPM) and spend (TPM/cost), but had no
 * notion of *capacity* - whether a packet fits at all. That gap is what lets a
 * server silently truncate a 6,000-token evidence packet to its 4,096-token
 * window and answer from half the evidence, which is precisely the
 * confidently-wrong output this platform exists to prevent.
 *
 * `source` is recorded because the numbers differ in how much they can be
 * trusted, and a guess must never be presented as a measurement.
 */
export interface ModelProfile {
  /** Total input the model accepts, in tokens. */
  contextWindow: number;
  /** Largest response the model will produce, in tokens. */
  maxOutputTokens: number;
  /** Free-tier request ceiling per minute, when one applies. */
  rpm?: number;
  /** Token ceiling per minute, when that binds before RPM does. */
  tpm?: number;
  /** Request ceiling per day, which is what usually ends a long run. */
  rpd?: number;
  /**
   * Whether the model emits reasoning before its answer. Reasoning is charged
   * as output, so an `always` model needs materially more output headroom
   * than its answer alone suggests - measured at ~2,000 reasoning tokens for
   * a seven-line function on qwen3.5.
   */
  reasoning: 'none' | 'optional' | 'always';
  /**
   * True when the serving runtime, not the model, decides the usable window.
   * Ollama defaults `num_ctx` to 4,096 regardless of what the architecture
   * supports, so `contextWindow` here is an upper bound the run may not get.
   * Treat these as unverified until the server is asked.
   */
  runtimeWindowVaries?: boolean;
  /**
   * provider-api: read from the provider's own models endpoint.
   * documented:   published by the vendor, not verified here.
   * estimated:    inferred from the model family; the weakest grade.
   */
  source: 'provider-api' | 'documented' | 'estimated';
}

/**
 * Conservative fallback for a model nobody has described.
 *
 * Deliberately small. Guessing high means silently truncated packets;
 * guessing low means the packet is split or the feature degrades to the
 * deterministic engine, which is recoverable and honest.
 */
export const UNKNOWN_MODEL_PROFILE: ModelProfile = {
  contextWindow: 8_192,
  maxOutputTokens: 4_096,
  reasoning: 'optional',
  runtimeWindowVaries: true,
  source: 'estimated',
};

export const MODEL_PROFILES: Record<string, ModelProfile> = {
  // --- Google Gemini -------------------------------------------------------
  // Context and output limits read from the live models endpoint on
  // 2026-12-04. Rate limits are the free tier as reported in the console.
  'gemini-3.5-flash-lite': { contextWindow: 1_048_576, maxOutputTokens: 65_536, rpm: 15, tpm: 250_000, rpd: 500, reasoning: 'none', source: 'provider-api' },
  'gemini-3.1-flash-lite': { contextWindow: 1_048_576, maxOutputTokens: 65_536, rpm: 15, tpm: 250_000, rpd: 500, reasoning: 'none', source: 'provider-api' },
  'gemini-2.5-flash-lite': { contextWindow: 1_048_576, maxOutputTokens: 65_536, rpm: 10, tpm: 250_000, rpd: 20, reasoning: 'none', source: 'provider-api' },
  'gemini-3.5-flash': { contextWindow: 1_048_576, maxOutputTokens: 65_536, rpm: 5, tpm: 250_000, rpd: 20, reasoning: 'none', source: 'provider-api' },
  'gemini-3.6-flash': { contextWindow: 1_048_576, maxOutputTokens: 65_536, rpm: 5, tpm: 250_000, rpd: 20, reasoning: 'none', source: 'provider-api' },
  'gemini-3.8-flash': { contextWindow: 1_048_576, maxOutputTokens: 65_536, rpm: 5, tpm: 250_000, rpd: 20, reasoning: 'none', source: 'provider-api' },
  'gemini-3-flash': { contextWindow: 1_048_576, maxOutputTokens: 65_536, rpm: 5, tpm: 250_000, rpd: 20, reasoning: 'none', source: 'provider-api' },
  'gemini-2.5-flash': { contextWindow: 1_048_576, maxOutputTokens: 65_536, rpm: 5, tpm: 250_000, rpd: 20, reasoning: 'none', source: 'provider-api' },

  // Gemma is served from the same endpoint but is token-capped, not
  // request-capped: 16K/min against a measured ~6,000-token packet is roughly
  // two calls a minute, far below its 30 RPM.
  'gemma-4-31b-it': { contextWindow: 262_144, maxOutputTokens: 32_768, rpm: 30, tpm: 16_000, rpd: 14_400, reasoning: 'none', source: 'provider-api' },
  'gemma-4-26b-a4b-it': { contextWindow: 262_144, maxOutputTokens: 32_768, rpm: 30, tpm: 16_000, rpd: 14_400, reasoning: 'none', source: 'provider-api' },

  // --- OpenAI --------------------------------------------------------------
  'gpt-4.1': { contextWindow: 1_047_576, maxOutputTokens: 32_768, reasoning: 'none', source: 'documented' },
  'gpt-4o': { contextWindow: 128_000, maxOutputTokens: 16_384, reasoning: 'none', source: 'documented' },

  // --- Anthropic -----------------------------------------------------------
  'claude-sonnet-5': { contextWindow: 200_000, maxOutputTokens: 64_000, reasoning: 'optional', source: 'documented' },
  'claude-opus-5': { contextWindow: 200_000, maxOutputTokens: 64_000, reasoning: 'optional', source: 'documented' },
  'claude-haiku-4-5-20251001': { contextWindow: 200_000, maxOutputTokens: 64_000, reasoning: 'optional', source: 'documented' },

  // --- Groq ----------------------------------------------------------------
  // The 8K tokens/minute ceiling is the real constraint, not the 30 RPM.
  'openai/gpt-oss-120b': { contextWindow: 131_072, maxOutputTokens: 32_768, rpm: 30, tpm: 8_000, reasoning: 'none', source: 'documented' },
  'openai/gpt-oss-20b': { contextWindow: 131_072, maxOutputTokens: 32_768, rpm: 30, tpm: 8_000, reasoning: 'none', source: 'documented' },
  'qwen/qwen3.8-27b': { contextWindow: 131_072, maxOutputTokens: 32_768, rpm: 30, tpm: 8_000, reasoning: 'optional', source: 'documented' },
};

/**
 * Local model families, matched by prefix rather than exact id.
 *
 * A local tag carries quantisation and size - `qwen3.5:4b-q4_K_M`,
 * `deepseek-r1:7b` - so an exact-match table would never hit. Every entry is
 * marked `runtimeWindowVaries` because Ollama's `num_ctx` default of 4,096
 * overrides whatever the architecture supports, and only the server can say
 * what was actually allocated.
 */
export const LOCAL_MODEL_FAMILIES: Array<{ prefix: string; profile: ModelProfile }> = [
  // Reasoning families. qwen3.5 was measured emitting ~2,000 reasoning tokens
  // before any answer, for a seven-line input.
  { prefix: 'qwen3.5', profile: { contextWindow: 262_144, maxOutputTokens: 32_768, reasoning: 'always', runtimeWindowVaries: true, source: 'estimated' } },
  { prefix: 'qwen3', profile: { contextWindow: 32_768, maxOutputTokens: 16_384, reasoning: 'always', runtimeWindowVaries: true, source: 'estimated' } },
  { prefix: 'deepseek-r1', profile: { contextWindow: 131_072, maxOutputTokens: 32_768, reasoning: 'always', runtimeWindowVaries: true, source: 'estimated' } },

  { prefix: 'qwen2.5', profile: { contextWindow: 32_768, maxOutputTokens: 8_192, reasoning: 'none', runtimeWindowVaries: true, source: 'estimated' } },
  { prefix: 'deepseek-v3', profile: { contextWindow: 131_072, maxOutputTokens: 8_192, reasoning: 'none', runtimeWindowVaries: true, source: 'estimated' } },
  { prefix: 'deepseek-coder', profile: { contextWindow: 131_072, maxOutputTokens: 8_192, reasoning: 'none', runtimeWindowVaries: true, source: 'estimated' } },
  { prefix: 'gemma3', profile: { contextWindow: 131_072, maxOutputTokens: 8_192, reasoning: 'none', runtimeWindowVaries: true, source: 'estimated' } },
  { prefix: 'gemma2', profile: { contextWindow: 8_192, maxOutputTokens: 4_096, reasoning: 'none', runtimeWindowVaries: true, source: 'estimated' } },
  { prefix: 'llama3', profile: { contextWindow: 131_072, maxOutputTokens: 8_192, reasoning: 'none', runtimeWindowVaries: true, source: 'estimated' } },
  { prefix: 'mistral', profile: { contextWindow: 32_768, maxOutputTokens: 8_192, reasoning: 'none', runtimeWindowVaries: true, source: 'estimated' } },
  { prefix: 'phi', profile: { contextWindow: 131_072, maxOutputTokens: 8_192, reasoning: 'none', runtimeWindowVaries: true, source: 'estimated' } },
];

/**
 * Resolves the profile for a model id.
 *
 * Exact match first, then local-family prefix, then the conservative unknown
 * profile. Never returns undefined: a caller that cannot get an answer here
 * would have to invent one, and inventing capacity is the failure this table
 * exists to stop.
 */
/**
 * How much of a reasoning model's answer budget is spent before it writes
 * anything.
 *
 * First measured at roughly 2,000 tokens for a seven-line input on qwen3.5,
 * which proved far too optimistic in practice: against real evidence packets
 * the same model exhausted a 12,000-token budget on reasoning alone and every
 * answer truncated. Reserved rather than hoped for, because running out
 * mid-answer produces an object that cannot be parsed, while the cost of
 * over-reserving is only an allowance that goes unused.
 *
 * Suppressing reasoning outright is better where the server supports it - see
 * the Ollama adapter - and this is the fallback for where it does not.
 */
const REASONING_RESERVE_TOKENS = 12_000;

/**
 * The answer budget to request for one call.
 *
 * Takes the model's own ceiling rather than a fixed number, keeps the
 * configured value as a floor so an explicit setting is never silently
 * lowered, and leaves room inside the context window for the prompt that has
 * already been spent. Reasoning models get their thinking allowance on top of
 * the answer rather than out of it.
 */
export function resolveOutputBudget(
  profile: ModelProfile,
  promptTokens: number,
  config: Pick<PlatformConfig['llm'], 'maxOutputTokens' | 'autoSizeOutput'>,
): number {
  if (!config.autoSizeOutput) return config.maxOutputTokens;

  // Providers that count the prompt and the answer against one window will
  // reject a request asking for more than what is left.
  const roomLeft = Math.max(0, profile.contextWindow - promptTokens);
  const ceiling = Math.min(profile.maxOutputTokens, roomLeft || profile.maxOutputTokens);

  const reserve = profile.reasoning === 'always' ? REASONING_RESERVE_TOKENS : 0;
  const wanted = config.maxOutputTokens + reserve;

  // Never below the configured floor: an operator who raised it meant it.
  return Math.max(config.maxOutputTokens, Math.min(wanted, ceiling));
}

export function profileFor(model: string): ModelProfile {
  const exact = MODEL_PROFILES[model];
  if (exact) return exact;

  // Local tags append size and quantisation after a colon.
  const base = model.split(':')[0].toLowerCase();
  // Longest prefix wins, so `qwen3.5` is preferred over `qwen3`.
  const family = [...LOCAL_MODEL_FAMILIES]
    .sort((a, b) => b.prefix.length - a.prefix.length)
    .find((entry) => base.startsWith(entry.prefix));

  return family?.profile ?? UNKNOWN_MODEL_PROFILE;
}

export const MODEL_RPM_LIMITS: Record<string, number> = {
  'gemini-3.5-flash-lite': 15,
  'gemini-3.1-flash-lite': 15,
  'gemini-2.5-flash-lite': 10,
  'gemini-3.5-flash': 5,
  'gemini-3.6-flash': 5,
  'gemini-3.8-flash': 5,
  'gemini-2.5-flash': 5,
  'gemini-3-flash': 5,

  // Gemma trades a far larger daily allowance (14,400/day against 500) for a
  // tight token ceiling - see MODEL_TPM_LIMITS, which is what actually binds.
  'gemma-4-31b-it': 30,
  'gemma-4-26b-a4b-it': 30,

  'openai/gpt-oss-120b': 30,
  'openai/gpt-oss-20b': 30,
  'qwen/qwen3.8-27b': 30,
};

/**
 * Known tokens-per-minute ceilings.
 *
 * For some providers this binds long before the request ceiling does. Groq's
 * free tier allows 30 requests/minute but only 8,000 tokens/minute — and a
 * single evidence packet plus its response averages ~7,500 tokens, so the real
 * throughput is about one call per minute. Pacing on RPM alone would issue 30
 * requests and have 29 of them rejected.
 */
export const MODEL_TPM_LIMITS: Record<string, number> = {
  'openai/gpt-oss-120b': 8_000,
  'openai/gpt-oss-20b': 8_000,
  'qwen/qwen3.8-27b': 8_000,
  'allam-2-7b': 6_000,

  'gemini-3.5-flash-lite': 250_000,
  'gemini-3.1-flash-lite': 250_000,
  'gemini-3.5-flash': 250_000,

  // The binding constraint for Gemma. At a measured ~6,000 tokens per evidence
  // packet this allows roughly two to three calls a minute, far under its
  // 30 RPM - so pacing on requests alone would have most of them rejected.
  'gemma-4-31b-it': 16_000,
  'gemma-4-26b-a4b-it': 16_000,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(override)) return base;
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override)) {
    const current = result[key];
    result[key] = isPlainObject(current) && isPlainObject(value) ? deepMerge(current, value) : value;
  }
  return result as T;
}

export function loadConfig(configPath?: string, overrides?: Partial<PlatformConfig>): PlatformConfig {
  let fileConfig: unknown = {};

  const candidate = configPath ?? findDefaultConfigFile();
  if (candidate && fs.existsSync(candidate)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(candidate, 'utf8'));
    } catch (error) {
      throw new Error(`Invalid config file at ${candidate}: ${(error as Error).message}`);
    }
  }

  let config = deepMerge(DEFAULT_CONFIG, fileConfig);
  if (overrides) config = deepMerge(config, overrides);

  // A named provider without a named model gets that provider's default rather
  // than silently inheriting 'deterministic-v1'.
  if (config.llm.provider !== 'heuristic' && config.llm.model === DEFAULT_CONFIG.llm.model) {
    config.llm.model = PROVIDER_DEFAULT_MODELS[config.llm.provider];
  }

  validateConfig(config);
  return config;
}

function findDefaultConfigFile(): string | undefined {
  for (const name of ['uatp.config.json', '.uatprc.json']) {
    const candidate = path.resolve(process.cwd(), name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function validateConfig(config: PlatformConfig): void {
  const errors: string[] = [];

  const weightSum = Object.values(config.testIntelligence.weights).reduce((a, b) => a + b, 0);
  if (Math.abs(weightSum - 1) > 0.001) {
    errors.push(`testIntelligence.weights must sum to 1.0 (got ${weightSum.toFixed(3)})`);
  }

  const { acceptThreshold, reviewThreshold, investigateThreshold } = config.testIntelligence;
  if (!(acceptThreshold > reviewThreshold && reviewThreshold > investigateThreshold)) {
    errors.push('testIntelligence thresholds must satisfy accept > review > investigate');
  }

  if (config.scriptGeneration.maxCorrectionAttempts < 0 || config.scriptGeneration.maxCorrectionAttempts > 10) {
    errors.push('scriptGeneration.maxCorrectionAttempts must be between 0 and 10');
  }

  if (config.security.offlineOnly && config.llm.provider !== 'heuristic' && config.llm.provider !== 'local') {
    errors.push(
      `security.offlineOnly is set but llm.provider is "${config.llm.provider}"; use "heuristic" or "local"`,
    );
  }

  if (errors.length) {
    throw new Error(`Invalid configuration:\n  - ${errors.join('\n  - ')}`);
  }
}
