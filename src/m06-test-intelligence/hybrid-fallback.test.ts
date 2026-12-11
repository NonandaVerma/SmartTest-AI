import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG, type PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import type { FunctionalityRegistry } from '../core/types';
import type { LlmClient } from '../llm';
import { runTestIntelligence } from './index';

/**
 * Hybrid generation.
 *
 * The product goal is LLM-first: the model should author as many
 * specifications as possible, with the deterministic engine as a floor rather
 * than a convenient escape hatch. A temporary provider failure is not a
 * verdict on a feature - measured against a loaded endpoint, a 503 cleared
 * only after repeated attempts across a minute, while the in-call retry gives
 * up in roughly twenty-eight seconds.
 *
 * So the behaviour pinned here is that a retryable failure is re-attempted
 * across passes before the fallback is reached, and that when the fallback is
 * reached the resulting work says so. The regression that matters is the
 * fallback becoming cheap: if a single failure sends a feature straight to the
 * deterministic engine, most of a run ends up deterministic and the platform
 * stops being what it claims to be.
 */

const silentLogger = {
  info() {},
  warn() {},
  debug() {},
  trace() {},
  error() {},
  success() {},
  child() {
    return silentLogger;
  },
} as unknown as Logger;

const noopSecurity = { audit() {} } as never;

function registryFixture(): FunctionalityRegistry {
  const feature = (id: string, name: string) => ({
    feature_id: id,
    name,
    module_id: 'MOD_TEST',
    category: 'crud',
    description: `${name} feature`,
    implementation: {
      frontend_components: ['app/thing.cfm'],
      entry_points: [],
      event_handlers: [],
      api_calls: [],
      routes: [],
      backend_controllers: [],
      backend_functions: [],
      services: [],
      database_entities: [],
    },
    ui_elements: [],
    validations: [],
    auth_requirements: [],
    flows: [],
    state_models: [],
    related_features: [],
    source_evidence: [],
    analysis_coverage: {
      frontend: 'complete',
      api: 'none',
      backend: 'none',
      database: 'none',
    },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high' as const,
    risk_score: 50,
    confidence: 0.8,
  });

  return {
    run_id: 'test-run',
    modules: [{ module_id: 'MOD_TEST', name: 'Test Module' }],
    features: [feature('FEAT_ONE', 'Create Thing'), feature('FEAT_TWO', 'Delete Thing')],
    validation_rules: [],
    unknowns: [],
    coverage_obligations: [],
  } as unknown as FunctionalityRegistry;
}

function configFor(overrides: Partial<PlatformConfig['generation']> = {}): PlatformConfig {
  return {
    ...DEFAULT_CONFIG,
    llm: { ...DEFAULT_CONFIG.llm, provider: 'gemini' },
    generation: {
      ...DEFAULT_CONFIG.generation,
      mode: 'llm',
      // Nothing to wait for behind a stub client.
      retryPassDelayMs: 0,
      ...overrides,
    },
  };
}

/** A client that fails a set number of times before succeeding. */
function flakyClient(failures: number, error: () => Error) {
  let calls = 0;
  const client = {
    providerName: 'gemini',
    modelName: 'gemini-3.5-flash-lite',
    budgetExhausted: () => false,
    usage: () => ({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      calls,
      input_tokens: 0,
      output_tokens: 0,
      estimated_cost_usd: 0,
      failures: 0,
      repairs: 0,
    }),
    async completeStructured() {
      calls++;
      if (calls <= failures) throw error();
      return {
        data: { scenarios: [], declined: [] },
        raw: '',
        usage: { input_tokens: 10, output_tokens: 10 },
        model: 'gemini-3.5-flash-lite',
        attempts: 1,
      };
    },
  };
  return { client: client as unknown as LlmClient, calls: () => calls };
}

/** A 503, which the failure classifier treats as temporary and retryable. */
const transient = () => new Error('Gemini request failed (503): This model is currently experiencing high demand.');

async function run(config: PlatformConfig, llm: LlmClient | null) {
  return runTestIntelligence({
    registry: registryFixture(),
    readFile: (() => '') as never,
    config,
    logger: silentLogger,
    runId: 'test-run',
    llm,
    security: noopSecurity,
  } as never);
}

describe('hybrid generation: LLM-first with a tagged deterministic floor', () => {
  it('re-attempts a temporary failure on a later pass instead of falling back immediately', async () => {
    // Fails once, succeeds on the second pass.
    const { client, calls } = flakyClient(1, transient);
    const result = await run(configFor({ llmRetryPasses: 3, deterministicFallback: true }), client);

    assert.ok(calls() > 1, 'the feature must be re-attempted, not abandoned after one failure');
    const record = result.generation.features[0];
    assert.equal(record.actual_mode, 'llm', 'a recoverable failure must not consume the fallback');
    assert.equal(record.status, 'generated');
  });

  it('spends every pass before reaching the deterministic engine', async () => {
    // Never succeeds, so every pass is used on every feature.
    const { client, calls } = flakyClient(Number.MAX_SAFE_INTEGER, transient);
    const passes = 3;
    const featureCount = registryFixture().features.length;

    await run(configFor({ llmRetryPasses: passes, deterministicFallback: true }), client);

    assert.equal(
      calls(),
      passes * featureCount,
      'every feature must be re-attempted on every pass before the fallback is reached',
    );
  });

  it('falls back to the deterministic engine once the passes are exhausted', async () => {
    const { client } = flakyClient(Number.MAX_SAFE_INTEGER, transient);
    const result = await run(configFor({ llmRetryPasses: 2, deterministicFallback: true }), client);

    const record = result.generation.features[0];
    assert.equal(record.status, 'generated', 'the feature must still be covered');
    assert.equal(record.actual_mode, 'deterministic');
    assert.equal(record.provider, 'heuristic');
  });

  it('records the failure that caused the fallback, so the reason is never lost', async () => {
    const { client } = flakyClient(Number.MAX_SAFE_INTEGER, transient);
    const result = await run(configFor({ llmRetryPasses: 1, deterministicFallback: true }), client);

    const record = result.generation.features[0];
    assert.ok(record.failure, 'a fallback without a recorded cause is indistinguishable from a chosen one');
    assert.equal(record.failure?.category, 'PROVIDER_UNAVAILABLE');
  });

  it('blocks instead of falling back when the fallback is disabled', async () => {
    const { client } = flakyClient(Number.MAX_SAFE_INTEGER, transient);
    const result = await run(configFor({ llmRetryPasses: 1, deterministicFallback: false }), client);

    const record = result.generation.features[0];
    assert.equal(record.status, 'blocked');
    assert.equal(record.actual_mode, 'none');
  });

  it('does not spend retry passes on a permanent failure', async () => {
    // An invalid key will never start working; retrying it wastes the run.
    const { client, calls } = flakyClient(Number.MAX_SAFE_INTEGER, () => new Error('API key not valid. Please pass a valid API key.'));
    await run(configFor({ llmRetryPasses: 3, deterministicFallback: true }), client);

    assert.equal(calls(), 1, 'a permanent failure must be recognised on the first attempt');
  });
});
