import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG, type PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import type { FunctionalityRegistry, GenerationMode } from '../core/types';
import { LlmBudgetExceededError, LlmSchemaError, type LlmClient } from '../llm';
import { runTestIntelligence } from './index';

/**
 * Generation-mode tests.
 *
 * The behaviour being pinned is the one the product brief calls
 * non-negotiable: in LLM mode, a provider failure must never be answered by
 * generating scenarios some other way. The old code called the heuristic
 * generator in the catch block, which made a failed run and a successful run
 * produce output that looked identical.
 *
 * So most of these assert on what did *not* happen — no specifications, no
 * deterministic substitution — which is the part that silently regresses.
 */

const silentLogger: Logger = {
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
  stage() {},
  success() {},
  child() {
    return silentLogger;
  },
};

const noopSecurity = {
  audit() {},
} as never;

/**
 * A registry with two testable features. Deliberately minimal: these tests are
 * about generation control flow, not about evidence extraction.
 */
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

function configFor(mode: GenerationMode, overrides: Partial<PlatformConfig['generation']> = {}): PlatformConfig {
  return {
    ...DEFAULT_CONFIG,
    llm: { ...DEFAULT_CONFIG.llm, provider: mode === 'llm' ? 'gemini' : 'heuristic' },
    generation: {
      ...DEFAULT_CONFIG.generation,
      mode,
      // No provider to wait for behind a stub client.
      retryPassDelayMs: 0,
      // These cases are about how a failure propagates, so they pin the
      // blocking behaviour explicitly rather than inheriting whatever the
      // fallback default happens to be. The fallback path has its own suite.
      deterministicFallback: false,
      llmRetryPasses: 1,
      ...overrides,
    },
  };
}

/** A client whose every call behaves however the test says. */
function mockClient(behaviour: () => Promise<unknown>): LlmClient {
  let calls = 0;
  return {
    providerName: 'gemini',
    modelName: 'gemini-3.5-flash-lite',
    get callCount() {
      return calls;
    },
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
      const result = await behaviour();
      return { data: result, raw: '', usage: { input_tokens: 10, output_tokens: 10 }, model: 'gemini-3.5-flash-lite', attempts: 1 };
    },
  } as unknown as LlmClient;
}

const emptyScenarioResponse = { scenarios: [], declined: [] };

async function run(config: PlatformConfig, llm: LlmClient | null) {
  return runTestIntelligence({
    registry: registryFixture(),
    readFile: (() => '') as never,
    config,
    logger: silentLogger,
    runId: 'test-run',
    llm,
    security: noopSecurity,
  });
}

describe('generation mode', () => {
  it('records LLM provenance when generation succeeds', async () => {
    const result = await run(configFor('llm'), mockClient(async () => emptyScenarioResponse));

    assert.equal(result.generation.mode, 'llm');
    assert.equal(result.generation.blocked_feature_ids.length, 0);
    assert.equal(result.generation.features.length, 2);

    for (const record of result.generation.features) {
      assert.equal(record.status, 'generated');
      assert.equal(record.actual_mode, 'llm');
      assert.equal(record.provider, 'gemini');
      assert.equal(record.qa_selected_fallback, false);
    }
  });

  it('blocks the feature instead of generating it another way when the provider fails', async () => {
    const result = await run(
      configFor('llm'),
      mockClient(async () => {
        throw new Error('503 Service Unavailable: overloaded');
      }),
    );

    assert.equal(result.specifications.length, 0, 'a failed LLM run must not produce specifications');
    assert.equal(result.generation.blocked_feature_ids.length, 2);

    for (const record of result.generation.features) {
      assert.equal(record.status, 'blocked');
      assert.equal(record.actual_mode, 'none', 'nothing generated these scenarios');
      assert.equal(record.scenarios_generated, 0);
      assert.equal(record.qa_selected_fallback, false);
      assert.equal(record.failure?.category, 'PROVIDER_UNAVAILABLE');
    }
  });

  it('preserves successful features when only some fail', async () => {
    let call = 0;
    const result = await run(
      configFor('llm'),
      mockClient(async () => {
        call++;
        if (call === 1) return emptyScenarioResponse;
        throw new Error('503 Service Unavailable');
      }),
    );

    const generated = result.generation.features.filter((f) => f.status === 'generated');
    const blocked = result.generation.features.filter((f) => f.status === 'blocked');

    assert.equal(generated.length, 1, 'the successful feature must survive');
    assert.equal(blocked.length, 1);
    assert.equal(generated[0].actual_mode, 'llm');
  });

  it('stops calling the provider after a permanent configuration failure', async () => {
    const client = mockClient(async () => {
      throw new Error('API key not valid. Please pass a valid API key.');
    });

    const result = await run(configFor('llm'), client);

    // Both features are reported, but the provider is asked only once: the
    // second request would return the same answer at the cost of a round trip.
    assert.equal(result.generation.blocked_feature_ids.length, 2);
    assert.equal((client as unknown as { callCount: number }).callCount, 1);

    for (const record of result.generation.features) {
      assert.equal(record.failure?.category, 'INVALID_API_KEY');
      assert.equal(record.failure?.permanent, true);
    }
  });

  it('blocks every feature when LLM mode is selected with no client', async () => {
    const result = await run(configFor('llm'), null);

    assert.equal(result.specifications.length, 0);
    assert.equal(result.generation.blocked_feature_ids.length, 2);
    assert.equal(result.generation.features[0].actual_mode, 'none');
  });

  it('classifies a budget ceiling as a budget failure and stops calling', async () => {
    const client = mockClient(async () => {
      throw new LlmBudgetExceededError('Token budget exhausted for this run.');
    });

    const result = await run(configFor('llm'), client);

    assert.equal(result.generation.blocked_feature_ids.length, 2);
    assert.equal((client as unknown as { callCount: number }).callCount, 1, 'budget exhaustion stops further calls');
    assert.equal(result.generation.features[0].failure?.category, 'TOKEN_BUDGET_EXHAUSTED');
  });

  it('reports a schema failure as a schema failure', async () => {
    const result = await run(
      configFor('llm'),
      mockClient(async () => {
        throw new LlmSchemaError('failed after 3 attempt(s)', '{}', 'scenarios.0.title: Required');
      }),
    );

    assert.equal(result.generation.features[0].failure?.category, 'SCHEMA_VALIDATION_FAILED');
    assert.equal(result.generation.features[0].status, 'blocked');
  });

  it('generates deterministically when that is the selected mode, without marking it a fallback', async () => {
    const result = await run(configFor('deterministic'), null);

    assert.equal(result.generation.mode, 'deterministic');
    assert.equal(result.generation.blocked_feature_ids.length, 0);

    for (const record of result.generation.features) {
      assert.equal(record.actual_mode, 'deterministic');
      assert.equal(record.status, 'generated');
      // Nobody "fell back" — this is what was asked for.
      assert.equal(record.qa_selected_fallback, false);
    }
  });

  it('marks a QA-chosen deterministic feature distinctly from the run default', async () => {
    const config = configFor('llm', { deterministicFeatureIds: ['FEAT_ONE'] });
    const result = await run(
      config,
      mockClient(async () => emptyScenarioResponse),
    );

    const chosen = result.generation.features.find((f) => f.feature_id === 'FEAT_ONE')!;
    const normal = result.generation.features.find((f) => f.feature_id === 'FEAT_TWO')!;

    assert.equal(chosen.actual_mode, 'deterministic');
    assert.equal(chosen.qa_selected_fallback, true, 'a deliberate QA choice must be distinguishable');
    assert.equal(normal.actual_mode, 'llm');
    assert.equal(normal.qa_selected_fallback, false);
  });

  it('reports a skipped feature as skipped, not as generated', async () => {
    const config = configFor('llm', { skippedFeatureIds: ['FEAT_ONE'] });
    const result = await run(
      config,
      mockClient(async () => emptyScenarioResponse),
    );

    const skipped = result.generation.features.find((f) => f.feature_id === 'FEAT_ONE')!;
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.actual_mode, 'none');
    assert.equal(skipped.scenarios_generated, 0);
    assert.deepEqual(result.generation.skipped_feature_ids, ['FEAT_ONE']);
  });

  it('substitutes only when the escape hatch is explicitly enabled', async () => {
    const config = configFor('llm', { allowSilentFallback: true });
    const result = await run(
      config,
      mockClient(async () => {
        throw new Error('503 Service Unavailable');
      }),
    );

    assert.equal(result.generation.silent_fallback_enabled, true);
    assert.equal(result.generation.blocked_feature_ids.length, 0);

    for (const record of result.generation.features) {
      assert.equal(record.actual_mode, 'deterministic');
      // Still not a QA choice — and the failure is retained either way, so the
      // report cannot claim the model authored this.
      assert.equal(record.qa_selected_fallback, false);
      assert.ok(record.failure, 'the failure must be recorded even when substituted');
    }
  });

  it('never attributes a deterministic specification to the model', async () => {
    const result = await run(
      configFor('llm', { allowSilentFallback: true }),
      mockClient(async () => {
        throw new Error('503 Service Unavailable');
      }),
    );

    for (const spec of result.specifications) {
      assert.notEqual(spec.generation.provider, 'gemini');
    }
  });
});
