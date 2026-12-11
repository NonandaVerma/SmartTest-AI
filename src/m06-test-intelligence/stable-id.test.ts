import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SequenceAllocator } from '../core/ids';
import { DEFAULT_CONFIG } from '../core/config';
import type { Feature } from '../core/types';
import { materializeSpecification } from './index';
import { buildEvidencePacket } from './packet';

/**
 * Regression tests for §16.6: `test_id` (TC001, TC002, ...) is allocated
 * sequentially per run, so re-running the same repository assigns different
 * ids to the same scenario depending on generation order - two runs cannot
 * be diffed, and there is no way to recognise "this is the case reviewed
 * before". `stable_id` is a content-derived identity meant to survive that;
 * these tests pin the two properties that make it worth having: the same
 * scenario gets the same id regardless of allocation order, and a genuinely
 * different scenario never collides with it.
 */

function featureFixture(): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'Create Employee',
    module_id: 'MOD_ONE',
    category: 'crud',
    description: '',
    implementation: {
      frontend_components: [],
      entry_points: [{ path: '/employees/new', kind: 'page', evidence: { evidence_id: 'EV2', file: 'f.cfm', type: 'ast-node', confidence: 0.9, verification: 'verified' } }],
      event_handlers: [],
      api_calls: [{ method: 'POST', url: '/api/employees', dynamic: false, evidence: { evidence_id: 'EV3', file: 'f.cfm', type: 'ast-node', confidence: 0.9, verification: 'verified' } }],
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
    source_evidence: [{ evidence_id: 'EV1', file: 'f.cfm', type: 'ast-node', confidence: 0.9, verification: 'verified' }],
    analysis_coverage: { frontend: 'complete', api: 'none', backend: 'none', database: 'none' },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: 50,
    confidence: 0.8,
  } as unknown as Feature;
}

function registryFixture(feature: Feature) {
  return {
    run_id: 'test-run',
    application_name: 'Test',
    modules: [{ module_id: 'MOD_ONE', name: 'M', confidence: 0.9, files: [], layers: {} as never, submodules: [], grouping_evidence: [], root_directories: [], technologies: [], frameworks: [], analysis_status: 'pending' as const, user_overridden: false }],
    features: [feature],
    api_bindings: [],
    relationships: [],
    unknowns: [],
    coverage_obligations: [],
    stats: {} as never,
  } as never;
}

function scenarioFixture(overrides: Record<string, unknown> = {}) {
  return {
    title: 'A scenario',
    objective: 'Verify something',
    test_type: 'positive',
    test_level: 'critical-functional',
    priority: 'medium',
    scenario_category: 'normal-workflow',
    classification: 'implementation-backed',
    test_disciplines: ['functional'],
    involved_features: ['FEAT_ONE'],
    preconditions: [],
    steps: [{ order: 1, action: 'click', target: 'Save', description: 'Click save', evidence_refs: [] }],
    expected_results: [{ result_id: 'R1', assertion: 'a POST request is issued to /api/employees', observable: 'request-issued', evidence_refs: [], evidence_backed: true }],
    test_data: {},
    feature_id: 'FEAT_ONE',
    covers_validations: [],
    evidence_refs: [],
    unknowns: [],
    open_questions: [],
    ...overrides,
  } as never;
}

function materialize(allocator: SequenceAllocator, scenarioOverrides: Record<string, unknown> = {}) {
  const feature = featureFixture();
  const packet = buildEvidencePacket(feature, { registry: registryFixture(feature), readFile: (() => '') as never, config: DEFAULT_CONFIG });
  return materializeSpecification(scenarioFixture(scenarioOverrides), feature, packet, allocator, 'heuristic', 'deterministic-v1');
}

describe('stable scenario identity', () => {
  it('is independent of allocation order — a "second run" generating the same scenario first gets the same id', () => {
    // Run A: this scenario is the second one generated (TC002).
    const allocatorA = new SequenceAllocator();
    allocatorA.next('TC'); // something else occupies TC001 in this run
    const specA = materialize(allocatorA);

    // Run B: an independent run where this exact scenario is generated first (TC001).
    const allocatorB = new SequenceAllocator();
    const specB = materialize(allocatorB);

    assert.notEqual(specA.test_id, specB.test_id, 'sanity check: the sequential ids genuinely differ between the two runs');
    assert.equal(specA.stable_id, specB.stable_id, 'the content-derived identity must agree regardless of allocation order');
  });

  it('gives genuinely different scenarios different stable ids, never colliding', () => {
    const allocator = new SequenceAllocator();
    const normal = materialize(allocator, { scenario_category: 'normal-workflow' });
    const negative = materialize(allocator, {
      scenario_category: 'negative',
      steps: [{ order: 1, action: 'fill', target: 'Email', value: 'not-an-email', description: 'Enter invalid email', evidence_refs: [] }],
      expected_results: [{ result_id: 'R2', assertion: 'a validation error is shown', observable: 'text-content', evidence_refs: [], evidence_backed: true }],
    });

    assert.notEqual(normal.stable_id, negative.stable_id);
  });

  it('is sensitive to which validation rules are covered, not just the action shape', () => {
    const allocator = new SequenceAllocator();
    const coversA = materialize(allocator, { covers_validations: ['RULE_A'] });
    const coversB = materialize(allocator, { covers_validations: ['RULE_B'] });

    assert.notEqual(coversA.stable_id, coversB.stable_id);
  });

  it('keeps test_id as a plain sequential display number, separate from identity', () => {
    const allocator = new SequenceAllocator();
    const spec = materialize(allocator);
    assert.match(spec.test_id, /^TC\d+$/);
    assert.notEqual(spec.test_id, spec.stable_id);
  });
});
