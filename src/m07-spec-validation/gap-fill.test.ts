import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG } from '../core/config';
import { SequenceAllocator } from '../core/ids';
import type { Logger } from '../core/logger';
import type { Feature, FunctionalityRegistry, TestIntelligenceResult } from '../core/types';
import type { LlmClient } from '../llm';
import { materializeSpecification } from '../m06-test-intelligence';
import { buildEvidencePacket } from '../m06-test-intelligence/packet';
import { deriveCoverageObligations } from '../m05-registry/obligations';
import { runSpecValidation } from './index';

/**
 * Regression tests for the confirmed §16.3 defect: gap-fill "fulfilled"
 * detection used a substring match between the scenario's model-authored
 * title and the gap's mechanically-derived behaviour text, which a real run
 * measured at 0 of 9 gaps detected as fulfilled even though specifications
 * were actually produced for them.
 *
 * The fix is an explicit `addresses_gap_id` the generator sets and Module 07
 * checks directly - these tests pin that link at both ends: the schema/
 * materialisation layer that carries it, and the end-to-end behaviour that a
 * title bearing no textual resemblance to the gap still gets credited.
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
    name: 'Create Employee',
    module_id: 'MOD_ONE',
    category: 'crud',
    description: '',
    implementation: {
      frontend_components: ['EmployeeForm.jsx'],
      entry_points: [{ path: '/employees/new', kind: 'page', evidence: { evidence_id: 'EV2', file: 'EmployeeForm.jsx', type: 'ast-node', confidence: 0.9, verification: 'verified' } }],
      event_handlers: [],
      api_calls: [{ method: 'POST', url: '/api/employees', dynamic: false, evidence: { evidence_id: 'EV3', file: 'EmployeeForm.jsx', type: 'ast-node', confidence: 0.9, verification: 'verified' } }],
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
    source_evidence: [{ evidence_id: 'EV1', file: 'EmployeeForm.jsx', type: 'ast-node', confidence: 0.9, verification: 'verified' }],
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
    application_name: 'Test App',
    modules: [{ module_id: 'MOD_ONE', name: 'Employees', confidence: 0.9, files: [], layers: {} as never, submodules: [], grouping_evidence: [], root_directories: [], technologies: [], frameworks: [], analysis_status: 'pending', user_overridden: false }],
    features: [feature],
    api_bindings: [],
    relationships: [],
    unknowns: [],
    coverage_obligations: deriveCoverageObligations(feature),
    stats: {} as never,
  } as unknown as FunctionalityRegistry;
}

function intelligenceFixture(packet: ReturnType<typeof buildEvidencePacket>): TestIntelligenceResult {
  return {
    run_id: 'test-run',
    specifications: [], // no coverage at all -> a feature-untested gap
    rejected: [],
    packets: [packet],
    coverage_gaps: [],
    provider_usage: [],
    generation: {
      mode: 'llm',
      provider: 'mock',
      model: 'mock-model',
      silent_fallback_enabled: false,
      features: [],
      failures: [],
      blocked_feature_ids: [],
      skipped_feature_ids: [],
    },
  };
}

describe('gap-fill fulfilment detection', () => {
  it('carries addresses_gap_id from a generated scenario into the specification', () => {
    const feature = featureFixture();
    const packet = buildEvidencePacket(feature, { registry: registryFixture(feature), readFile: (() => '') as never, config: DEFAULT_CONFIG });

    const scenario = {
      title: 'A title with no resemblance to the gap behaviour text at all',
      objective: 'Cover the gap',
      test_type: 'positive' as const,
      test_level: 'critical-functional' as const,
      priority: 'medium' as const,
      scenario_category: 'normal-workflow' as const,
      classification: 'implementation-backed' as const,
      test_disciplines: ['functional' as const],
      involved_features: ['FEAT_ONE'],
      preconditions: [],
      steps: [{ order: 1, action: 'click' as const, target: 'Save', description: 'Click save', evidence_refs: [] }],
      expected_results: [
        { result_id: 'R1', assertion: 'a POST request is issued to /api/employees', observable: 'request-issued' as const, evidence_refs: [], evidence_backed: true },
      ],
      test_data: {},
      feature_id: 'FEAT_ONE',
      covers_validations: [],
      covers_obligation_ids: [],
      evidence_refs: [],
      unknowns: [],
      open_questions: [],
      addresses_gap_id: 'GAP_SOMETHING',
    };

    const spec = materializeSpecification(scenario, feature, packet, new SequenceAllocator(), 'mock', 'mock-model');
    assert.deepEqual(spec.addresses_gap_ids, ['GAP_SOMETHING']);
  });

  it('leaves addresses_gap_ids undefined when the generator did not set it', () => {
    const feature = featureFixture();
    const packet = buildEvidencePacket(feature, { registry: registryFixture(feature), readFile: (() => '') as never, config: DEFAULT_CONFIG });

    const scenario = {
      title: 'Ordinary scenario',
      objective: 'Verify',
      test_type: 'positive' as const,
      test_level: 'critical-functional' as const,
      priority: 'medium' as const,
      scenario_category: 'normal-workflow' as const,
      classification: 'implementation-backed' as const,
      test_disciplines: ['functional' as const],
      involved_features: ['FEAT_ONE'],
      preconditions: [],
      steps: [],
      expected_results: [],
      test_data: {},
      feature_id: 'FEAT_ONE',
      covers_validations: [],
      covers_obligation_ids: [],
      evidence_refs: [],
      unknowns: [],
      open_questions: [],
    };

    const spec = materializeSpecification(scenario, feature, packet, new SequenceAllocator(), 'mock', 'mock-model');
    assert.equal(spec.addresses_gap_ids, undefined);
  });

  it('credits a gap as fulfilled via explicit id even when the title bears no resemblance to it — the exact case the old substring match failed on', async () => {
    const feature = featureFixture();
    const registry = registryFixture(feature);
    const packet = buildEvidencePacket(feature, { registry, readFile: (() => '') as never, config: DEFAULT_CONFIG });

    // gap_id now equals the originating obligation_id directly (Module 05's
    // deriveCoverageObligations), so the test predicts the real id from the
    // same function recomputeCoverageGaps reads from, rather than depending
    // on internal access.
    const expectedGapId = deriveCoverageObligations(feature).find((o) => o.kind === 'normal-workflow')!.obligation_id;

    let capturedPrompt = '';
    const mockLlm = {
      providerName: 'mock',
      modelName: 'mock-model',
      budgetExhausted: () => false,
      async completeStructured(request: { user: string }) {
        capturedPrompt = request.user;
        return {
          data: {
            scenarios: [
              {
                title: 'Totally unrelated wording that shares no words with "Create Employee"',
                objective: 'Cover the gap',
                test_type: 'positive',
                test_level: 'critical-functional',
                priority: 'medium',
                scenario_category: 'normal-workflow',
                classification: 'implementation-backed',
                test_disciplines: ['functional'],
                involved_features: ['FEAT_ONE'],
                preconditions: [],
                steps: [{ order: 1, action: 'goto', target: '/employees/new', description: 'Navigate to the entry point', evidence_refs: [] }],
                expected_results: [
                  { result_id: 'R1', assertion: 'a POST request is issued to /api/employees', observable: 'request-issued', evidence_refs: [], evidence_backed: true },
                ],
                test_data: {},
                feature_id: 'FEAT_ONE',
                covers_validations: [],
                evidence_refs: [],
                unknowns: [],
                open_questions: [],
                addresses_gap_id: expectedGapId,
              },
            ],
            declined: [],
          },
          raw: '',
          usage: { input_tokens: 10, output_tokens: 10 },
          model: 'mock-model',
          attempts: 1,
        };
      },
    } as unknown as LlmClient;

    const result = await runSpecValidation({
      intelligence: intelligenceFixture(packet),
      registry,
      config: DEFAULT_CONFIG,
      logger: silentLogger,
      runId: 'test-run',
      llm: mockLlm,
    });

    // Confirms the prompt actually told the model the real gap_id, closing the
    // loop that was previously missing entirely (no id was ever sent).
    assert.ok(capturedPrompt.includes(expectedGapId), 'the prompt must include the real gap_id for the model to echo back');

    const request = result.regeneration_requests.find((r) => r.gap_id === expectedGapId);
    assert.ok(request, 'the gap must be tracked in regeneration_requests');
    assert.equal(request!.fulfilled, true, 'explicit id linkage must credit the gap despite the title matching nothing');
  });
});
