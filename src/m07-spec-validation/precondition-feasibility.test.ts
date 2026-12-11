import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Feature, FunctionalityRegistry, TestSpecification, TestStep } from '../core/types';
import { validatePreconditions } from './index';

/**
 * Master Prompt 2, Workstream G §10.1/§10.3: a precondition that merely
 * states existing data ("Given an existing invoice already in status
 * 'paid'") is not automatically achievable just because it is written down.
 * Before this, nothing checked whether a supported way to actually create
 * that data existed anywhere - these tests pin the new check, built purely
 * from structural signals (precondition wording pattern + `create`-category
 * feature presence in the same module) so it applies to any entity in any
 * codebase, never a specific field or domain.
 */

const evidence = (id: string) => ({ evidence_id: id, file: 'f.jsx', type: 'ast-node' as const, confidence: 0.9, verification: 'verified' as const });

function step(overrides: Partial<TestStep>): TestStep {
  return { order: 1, action: 'click', description: '', evidence_refs: [], ...overrides };
}

function featureFixture(overrides: Partial<Feature> = {}): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'Cancel Order',
    module_id: 'MOD_ONE',
    category: 'update',
    implementation: {
      frontend_components: [],
      entry_points: [{ path: '/orders/1', kind: 'page', evidence: evidence('EV1') }],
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
    analysis_coverage: { frontend: 'complete', api: 'unknown', backend: 'unknown', database: 'unknown' },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: 50,
    confidence: 0.8,
    ...overrides,
  } as unknown as Feature;
}

function registryFixture(features: Feature[]): FunctionalityRegistry {
  return { run_id: 'r', application_name: 'A', modules: [], features, api_bindings: [], relationships: [], unknowns: [], coverage_obligations: [], stats: {} as never } as unknown as FunctionalityRegistry;
}

function specFixture(overrides: Partial<TestSpecification> = {}): TestSpecification {
  return {
    test_id: 'TC001',
    feature_id: 'FEAT_ONE',
    module_id: 'MOD_ONE',
    title: 'A scenario',
    objective: 'Verify something',
    test_type: 'positive',
    test_level: 'critical-functional',
    priority: 'medium',
    scenario_category: 'normal-workflow',
    test_disciplines: ['functional'],
    classification: 'implementation-backed',
    gherkin: { feature: 'F', scenario: 'S', tags: [], steps: [] },
    involved_features: ['FEAT_ONE'],
    preconditions: [],
    steps: [],
    expected_results: [],
    test_data: {},
    evidence_refs: [],
    covers_validations: [],
    unknowns: [],
    ...overrides,
  } as unknown as TestSpecification;
}

describe('validatePreconditions — existing-data feasibility', () => {
  it('fails when a precondition assumes existing data with no create-route in the module and no setup steps', () => {
    const feature = featureFixture();
    const registry = registryFixture([feature]);
    const spec = specFixture({ preconditions: ['an existing order already in status "shipped"'] });

    const result = validatePreconditions(spec, feature, registry);
    assert.equal(result.passed, false);
    assert.match(result.message, /pre-existing data/);
  });

  it('passes when a create-category feature exists elsewhere in the same module', () => {
    const feature = featureFixture();
    const createFeature = featureFixture({ feature_id: 'FEAT_CREATE', category: 'create' });
    const registry = registryFixture([feature, createFeature]);
    const spec = specFixture({ preconditions: ['an existing order already in status "shipped"'] });

    const result = validatePreconditions(spec, feature, registry);
    assert.equal(result.passed, true);
  });

  it('passes when the scenario establishes its own data via setup steps before the main action', () => {
    const feature = featureFixture();
    const registry = registryFixture([feature]);
    const spec = specFixture({
      preconditions: ['an existing order already in status "shipped"'],
      steps: [
        step({ order: 1, action: 'click', target: 'Create Order', description: 'Create a new order' }),
        step({ order: 2, action: 'click', target: 'Mark Shipped', description: 'Mark the order shipped' }),
        step({ order: 3, action: 'click', target: 'Cancel', description: 'Cancel the order' }),
      ],
    });

    const result = validatePreconditions(spec, feature, registry);
    assert.equal(result.passed, true);
  });

  it('does not flag an ordinary precondition that does not claim existing data', () => {
    const feature = featureFixture();
    const registry = registryFixture([feature]);
    const spec = specFixture({ preconditions: ['the user is authenticated'] });

    const result = validatePreconditions(spec, feature, registry);
    assert.equal(result.passed, true);
  });

  it('flags a required entity state that no evidenced transition can reach', () => {
    // Knowing a status field's legal values (e.g. from a SQL CHECK constraint)
    // does not establish how a record gets into one of them.
    const feature = featureFixture({
      state_models: [
        { field: 'status', entity: 'Order', states: ['active', 'inactive', 'terminated'], transitions: [], transitions_known: false, evidence: [] },
      ],
    } as Partial<Feature>);
    const registry = registryFixture([feature]);
    const spec = specFixture({
      preconditions: ['"status" has the discovered values [active, inactive, terminated], so a record can be in "inactive" when the action is attempted.'],
    });

    const result = validatePreconditions(spec, feature, registry);
    assert.equal(result.passed, false);
    assert.match(result.message, /no transition into that state is established/);
    // Only the required state is named, never the whole recited value set.
    assert.match(result.message, /"inactive"/);
    assert.ok(!/"terminated"/.test(result.message), 'a merely-recited value must not be reported as required');
  });

  it('accepts a required state when the implementation establishes a transition into it', () => {
    const feature = featureFixture({
      state_models: [
        {
          field: 'status',
          entity: 'Order',
          states: ['active', 'inactive'],
          transitions: [{ from: 'active', to: 'inactive', trigger: 'deactivate', evidence: evidence('EV_T') }],
          transitions_known: true,
          evidence: [],
        },
      ],
    } as Partial<Feature>);
    const registry = registryFixture([feature]);
    const spec = specFixture({ preconditions: ['the record is in "inactive" state'] });

    assert.equal(validatePreconditions(spec, feature, registry).passed, true);
  });

  it('does not flag a state the precondition only recites without requiring', () => {
    const feature = featureFixture({
      state_models: [
        { field: 'status', entity: 'Order', states: ['active', 'archived'], transitions: [], transitions_known: false, evidence: [] },
      ],
    } as Partial<Feature>);
    const registry = registryFixture([feature]);
    // Mentions both values, requires neither.
    const spec = specFixture({ preconditions: ['the status field accepts active and archived'] });

    assert.equal(validatePreconditions(spec, feature, registry).passed, true);
  });

  it('is entirely generic: the same logic applies regardless of entity or module naming', () => {
    const feature = featureFixture({ feature_id: 'FEAT_POLICY', name: 'Cancel Policy', module_id: 'MOD_INSURANCE' });
    const registry = registryFixture([feature]);
    const spec = specFixture({
      feature_id: 'FEAT_POLICY',
      module_id: 'MOD_INSURANCE',
      preconditions: ['an existing policy already in status "active"'],
    });

    const result = validatePreconditions(spec, feature, registry);
    assert.equal(result.passed, false);
  });
});
