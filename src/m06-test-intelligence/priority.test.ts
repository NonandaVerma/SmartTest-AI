import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG } from '../core/config';
import { SequenceAllocator } from '../core/ids';
import type { Feature } from '../core/types';
import { materializeSpecification } from './index';
import { buildEvidencePacket } from './packet';

/**
 * Regression tests for §16.8: priority was taken on the model's word with no
 * independent check, unlike classification. These pin the one-directional
 * cap - a declaration is only ever capped down to what the feature's own
 * risk score and scenario signals support, never raised, and the basis is
 * always reported so a caller can tell a verified cap from an unchecked claim.
 */

function featureFixture(riskScore: number): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'Some Feature',
    module_id: 'MOD_ONE',
    category: 'crud',
    description: '',
    implementation: {
      frontend_components: [],
      entry_points: [{ path: '/thing', kind: 'page', evidence: { evidence_id: 'EV2', file: 'f.cfm', type: 'ast-node', confidence: 0.9, verification: 'verified' } }],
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
    source_evidence: [{ evidence_id: 'EV1', file: 'f.cfm', type: 'ast-node', confidence: 0.9, verification: 'verified' }],
    analysis_coverage: { frontend: 'complete', api: 'none', backend: 'none', database: 'none' },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: riskScore,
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

function scenarioFixture(overrides: Record<string, unknown>) {
  return {
    title: 'A scenario',
    objective: 'Verify',
    test_type: 'positive',
    test_level: 'critical-functional',
    priority: 'medium',
    scenario_category: 'normal-workflow',
    classification: 'implementation-backed',
    test_disciplines: ['functional'],
    involved_features: ['FEAT_ONE'],
    preconditions: [],
    steps: [],
    // At least one evidence-backed result, so classification (re-derived
    // independently of this fixture's own declaration) actually resolves to
    // 'implementation-backed' rather than 'exploratory' by default — these
    // tests are about priority, and must not accidentally trip the separate
    // exploratory-penalty signal in derivePriority.
    expected_results: [{ result_id: 'R1', assertion: 'something happens', observable: 'unknown', evidence_refs: [], evidence_backed: true }],
    test_data: {},
    feature_id: 'FEAT_ONE',
    covers_validations: [],
    evidence_refs: [],
    unknowns: [],
    open_questions: [],
    ...overrides,
  } as never;
}

function materialize(riskScore: number, scenarioOverrides: Record<string, unknown>) {
  const feature = featureFixture(riskScore);
  const packet = buildEvidencePacket(feature, { registry: registryFixture(feature), readFile: (() => '') as never, config: DEFAULT_CONFIG });
  return materializeSpecification(scenarioFixture(scenarioOverrides), feature, packet, new SequenceAllocator(), 'heuristic', 'deterministic-v1');
}

describe('priority re-derivation', () => {
  it('caps a declared "critical" on a low-risk, non-security, non-exploratory feature', () => {
    const spec = materialize(10, { priority: 'critical', classification: 'implementation-backed', test_disciplines: ['functional'] });
    assert.notEqual(spec.priority, 'critical');
    assert.equal(spec.priority_basis, 'derived');
  });

  it('never raises a declared priority, even on a high-risk feature', () => {
    const spec = materialize(95, { priority: 'low', classification: 'implementation-backed' });
    assert.equal(spec.priority, 'low', 'a cautious human/model declaration must never be overridden upward');
    assert.equal(spec.priority_basis, 'model-suggested');
  });

  it('leaves a declaration that evidence already supports as model-suggested, not derived', () => {
    const spec = materialize(80, { priority: 'critical', classification: 'implementation-backed' });
    assert.equal(spec.priority, 'critical');
    assert.equal(spec.priority_basis, 'model-suggested');
  });

  it('credits a security/permission scenario with a higher band than risk score alone would give', () => {
    // risk 30 alone derives 'medium'; the security/permission boost takes it
    // to 'high', which is exactly what the declaration says - no cap needed.
    const spec = materialize(30, {
      priority: 'high',
      classification: 'implementation-backed',
      scenario_category: 'permission',
      test_disciplines: ['functional', 'security'],
    });
    assert.equal(spec.priority, 'high');
    assert.equal(spec.priority_basis, 'model-suggested');
  });

  it('does not let an exploratory scenario claim critical priority on an uncapped basis', () => {
    const lowRisk = materialize(30, {
      priority: 'critical',
      classification: 'exploratory',
      expected_results: [{ result_id: 'R1', assertion: 'unknown outcome', observable: 'unknown', evidence_refs: [], evidence_backed: false }],
    });
    assert.equal(lowRisk.classification, 'exploratory', 'sanity check: this fixture must actually resolve to exploratory');
    assert.notEqual(lowRisk.priority, 'critical');
    assert.equal(lowRisk.priority_basis, 'derived');
  });
});
