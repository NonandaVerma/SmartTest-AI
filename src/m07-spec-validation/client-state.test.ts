import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG } from '../core/config';
import type { Logger } from '../core/logger';
import type { Feature, FunctionalityRegistry, TestIntelligenceResult, TestSpecification } from '../core/types';
import { runSpecValidation } from './index';

/**
 * Regression test for part of the confirmed §16.9 defect: a click on a
 * carousel/slider control was treated as proof the slide changed, because
 * `element-state` assertions were only checked against "does this mention a
 * known element", never against "is this claiming a client-side state
 * transition nothing here can observe". A carousel is a plain button as far
 * as extraction is concerned - clicking "Next" is real evidence the button
 * exists, not evidence the slide advanced.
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

function featureFixture(): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'Event Carousel',
    module_id: 'MOD_ONE',
    category: 'crud',
    description: '',
    implementation: {
      frontend_components: [],
      entry_points: [],
      event_handlers: [],
      api_calls: [],
      routes: [],
      backend_controllers: [],
      backend_functions: [],
      services: [],
      database_entities: [],
    },
    ui_elements: [
      { element_id: 'EL1', kind: 'button', name: 'nextSlide', text: 'Next', handlers: [], locator_hints: [], evidence: {} as never } as never,
    ],
    validations: [],
    auth_requirements: [],
    flows: [],
    state_models: [],
    related_features: [],
    source_evidence: [],
    analysis_coverage: { frontend: 'complete', api: 'none', backend: 'none', database: 'none' },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: 50,
    confidence: 0.8,
  } as unknown as Feature;
}

function registryFixture(feature: Feature): FunctionalityRegistry {
  return {
    run_id: 'test-run',
    application_name: 'Test',
    modules: [{ module_id: 'MOD_ONE', name: 'M', confidence: 0.9, files: [], layers: {} as never, submodules: [], grouping_evidence: [], root_directories: [], technologies: [], frameworks: [], analysis_status: 'pending', user_overridden: false }],
    features: [feature],
    api_bindings: [],
    relationships: [],
    unknowns: [],
    coverage_obligations: [],
    stats: {} as never,
  } as unknown as FunctionalityRegistry;
}

function specFixture(assertion: string, observable: TestSpecification['expected_results'][number]['observable']): TestSpecification {
  return {
    test_id: 'TC001',
    feature_id: 'FEAT_ONE',
    module_id: 'MOD_ONE',
    title: 'Click next on the carousel',
    objective: 'Verify',
    test_type: 'positive',
    test_level: 'critical-functional',
    priority: 'medium',
    scenario_category: 'normal-workflow',
    test_disciplines: ['functional'],
    classification: 'implementation-backed',
    gherkin: { feature: 'F', scenario: 'S', tags: [], steps: [] },
    involved_features: ['FEAT_ONE'],
    preconditions: [],
    steps: [{ order: 1, action: 'click', target: 'nextSlide', description: 'Click next', evidence_refs: [] }],
    expected_results: [{ result_id: 'R1', assertion, observable, evidence_refs: [], evidence_backed: true }],
    test_data: {},
    evidence_refs: [],
    covers_validations: [],
    unknowns: [],
    generation: { provider: 'heuristic', model: 'deterministic-v1', generated_at: new Date().toISOString(), packet_id: 'PKT' },
  } as unknown as TestSpecification;
}

function intelligenceFixture(spec: TestSpecification): TestIntelligenceResult {
  return {
    run_id: 'test-run',
    specifications: [spec],
    rejected: [],
    packets: [],
    coverage_gaps: [],
    provider_usage: [],
    generation: {
      mode: 'deterministic',
      provider: 'heuristic',
      model: 'deterministic-v1',
      silent_fallback_enabled: false,
      features: [],
      failures: [],
      blocked_feature_ids: [],
      skipped_feature_ids: [],
    },
  };
}

describe('client-side state transition claims', () => {
  it('refuses to credit "the next slide is shown" as evidence-backed', async () => {
    const feature = featureFixture();
    const spec = specFixture('the next slide is shown in the carousel', 'element-state');

    const result = await runSpecValidation({
      intelligence: intelligenceFixture(spec),
      registry: registryFixture(feature),
      config: DEFAULT_CONFIG,
      logger: silentLogger,
      runId: 'test-run',
      llm: null,
    });

    const decided = [...result.approved, ...result.needs_review, ...result.rejected].find((s) => s.test_id === 'TC001');
    assert.ok(decided, 'the specification must still be tracked somewhere');
    const check = decided!.decision!.checks.find((c) => c.check === 'expected-results-supported');
    assert.ok(check, 'expected-results-supported must have run');
    assert.equal(check!.passed, false, 'a claimed carousel transition must fail this check');
    assert.match(check!.message, /client-side state transition/);
  });

  it('still allows an ordinary element-visible claim about a known element', async () => {
    const feature = featureFixture();
    const spec = specFixture('the nextSlide button is visible', 'element-visible');

    const result = await runSpecValidation({
      intelligence: intelligenceFixture(spec),
      registry: registryFixture(feature),
      config: DEFAULT_CONFIG,
      logger: silentLogger,
      runId: 'test-run',
      llm: null,
    });

    const decided = [...result.approved, ...result.needs_review, ...result.rejected].find((s) => s.test_id === 'TC001');
    const check = decided!.decision!.checks.find((c) => c.check === 'expected-results-supported');
    assert.equal(check!.passed, true, 'a plain visibility claim about a real element must not be penalised');
  });
});
