import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Feature } from '../core/types';
import { deriveCoverageObligations } from './obligations';

/**
 * Master Prompt 2, Workstream B: before this, "coverage" was only a post-hoc
 * gap list computed after generation (Module 07's `recomputeCoverageGaps`).
 * These tests pin the new pre-generation obligation model: every testable
 * behaviour a feature's evidence establishes gets a stable id, independent of
 * whether anything currently tests it.
 */

const evidence = (id: string, overrides: Partial<Feature['source_evidence'][number]> = {}) => ({
  evidence_id: id,
  file: 'Form.jsx',
  type: 'ast-node' as const,
  confidence: 0.9,
  verification: 'verified' as const,
  ...overrides,
});

function baseFeature(overrides: Partial<Feature> = {}): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'Create Employee',
    module_id: 'MOD_ONE',
    category: 'create',
    description: '',
    implementation: {
      frontend_components: ['EmployeeForm.jsx'],
      entry_points: [{ path: '/employees/new', kind: 'page', evidence: evidence('EV_ENTRY') }],
      event_handlers: [],
      api_calls: [{ method: 'POST', url: '/api/employees', dynamic: false, evidence: evidence('EV_API') }],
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
    source_evidence: [evidence('EV1')],
    analysis_coverage: { frontend: 'complete', api: 'complete', backend: 'complete', database: 'unknown' },
    overall_status: 'fully_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: 50,
    confidence: 0.85,
    ...overrides,
  } as unknown as Feature;
}

describe('deriveCoverageObligations', () => {
  it('derives exactly one normal-workflow obligation for a feature with an observable surface', () => {
    const obligations = deriveCoverageObligations(baseFeature());
    const workflow = obligations.filter((o) => o.kind === 'normal-workflow');
    assert.equal(workflow.length, 1);
    assert.equal(workflow[0].feature_id, 'FEAT_ONE');
    assert.equal(workflow[0].actionable, true);
  });

  it('produces no obligations at all for a feature with zero observable surface', () => {
    const feature = baseFeature({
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
      ui_elements: [],
    });
    assert.deepEqual(deriveCoverageObligations(feature), []);
  });

  it('derives one validation obligation per distinct rule, not a single collapsed one', () => {
    const feature = baseFeature({
      ui_elements: [{ element_id: 'E1', kind: 'input', name: 'email', evidence: evidence('EV_UI') } as never],
      validations: [
        { rule_id: 'RULE_EMAIL', kind: 'format', description: 'Email must be a valid address', field: 'email', evidence: evidence('EV_RULE1') } as never,
        { rule_id: 'RULE_NAME', kind: 'required', description: 'Name is required', field: 'name', evidence: evidence('EV_RULE2') } as never,
      ],
    });

    const obligations = deriveCoverageObligations(feature).filter((o) => o.kind === 'validation');
    assert.equal(obligations.length, 2);
    assert.notEqual(obligations[0].obligation_id, obligations[1].obligation_id);
    // The field with no matching UI element is correctly flagged non-actionable.
    const nameObligation = obligations.find((o) => o.behavior.includes('Name'));
    assert.equal(nameObligation?.actionable, false);
    assert.match(nameObligation?.reason_if_not_actionable ?? '', /no ui field matches/i);
  });

  it('derives an auth-boundary obligation from an auth requirement, deduplicating identical subjects', () => {
    const feature = baseFeature({
      auth_requirements: [
        { check_id: 'AUTH1', kind: 'role', subject: 'admin', evidence: evidence('EV_AUTH1') } as never,
        { check_id: 'AUTH2', kind: 'role', subject: 'admin', evidence: evidence('EV_AUTH2') } as never,
      ],
    });

    const obligations = deriveCoverageObligations(feature).filter((o) => o.kind === 'auth-boundary');
    assert.equal(obligations.length, 1);
    assert.match(obligations[0].behavior, /admin/);
  });

  it('derives a state-transition obligation only when transitions are known, never guessed', () => {
    const known = baseFeature({
      state_models: [
        {
          field: 'status',
          entity: 'Order',
          states: ['pending', 'shipped'],
          transitions: [{ from: 'pending', to: 'shipped', trigger: 'ship', evidence: evidence('EV_TRANS') }],
          transitions_known: true,
          evidence: [evidence('EV_STATE')],
        },
      ],
    });
    const unknown = baseFeature({
      state_models: [
        {
          field: 'status',
          entity: 'Order',
          states: ['pending', 'shipped'],
          transitions: [],
          transitions_known: false,
          evidence: [evidence('EV_STATE')],
        },
      ],
    });

    assert.equal(deriveCoverageObligations(known).filter((o) => o.kind === 'state-transition').length, 1);
    assert.equal(deriveCoverageObligations(unknown).filter((o) => o.kind === 'state-transition').length, 0);
  });

  it('produces stable ids across repeated calls, so coverage state can be tracked across runs', () => {
    const feature = baseFeature();
    const first = deriveCoverageObligations(feature).map((o) => o.obligation_id);
    const second = deriveCoverageObligations(feature).map((o) => o.obligation_id);
    assert.deepEqual(first, second);
  });
});
