import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG } from '../core/config';
import type { Feature, TestSpecification } from '../core/types';
import { emitSpecFile } from './emitter';

/**
 * Regression tests for the confirmed §16.1 defect: a scenario classified
 * `exploratory` (or `partially-supported`) can still have individual
 * evidence-backed expected results, and the generated script's own English
 * comment must agree with what it actually asserts. The bug was a blanket
 * "this scenario asserts nothing" comment printed off the scenario-level
 * classification alone, while the assertions section below it emitted a real
 * `expect()` anyway — a literal contradiction inside the generated file.
 */

function minimalFeature(): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'Create Thing',
    module_id: 'MOD_ONE',
    category: 'crud',
    description: '',
    implementation: {
      frontend_components: [],
      entry_points: [{ path: '/things/new', kind: 'page', evidence: {} as never }],
      event_handlers: [],
      api_calls: [{ method: 'POST', url: '/api/things', dynamic: false } as never],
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
    analysis_coverage: { frontend: 'complete', api: 'none', backend: 'none', database: 'none' },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: 50,
    confidence: 0.8,
  } as unknown as Feature;
}

function specWith(
  classification: TestSpecification['classification'],
  expectedResults: TestSpecification['expected_results'],
): TestSpecification {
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
    classification,
    gherkin: { feature: 'F', scenario: 'S', tags: [], steps: [] },
    involved_features: ['FEAT_ONE'],
    preconditions: [],
    steps: [{ order: 1, action: 'click', target: 'Save', description: 'Click save', evidence_refs: [] }],
    expected_results: expectedResults,
    test_data: {},
    evidence_refs: [],
    covers_validations: [],
    unknowns: [],
    generation: { provider: 'heuristic', model: 'deterministic-v1', generated_at: new Date().toISOString(), packet_id: 'PKT' },
  } as unknown as TestSpecification;
}

function emit(spec: TestSpecification): string {
  const result = emitSpecFile({
    specs: [spec],
    feature: minimalFeature(),
    packet: undefined,
    moduleName: 'General',
    config: DEFAULT_CONFIG,
  });
  return result.code;
}

describe('emitter classification/assertion consistency', () => {
  it('says "asserts nothing" only when genuinely nothing is evidence-backed', () => {
    const code = emit(
      specWith('exploratory', [
        { result_id: 'R1', assertion: 'something unknown happens', observable: 'unknown', evidence_refs: [], evidence_backed: false },
      ]),
    );

    assert.match(code, /EXPLORATORY.*asserts nothing/s);
    assert.doesNotMatch(code, /^\s*expect\(/m);
  });

  it('never claims a scenario asserts nothing while emitting a real expect()', () => {
    const code = emit(
      specWith('exploratory', [
        { result_id: 'R1', assertion: 'a POST request is issued to /api/things', observable: 'request-issued', evidence_refs: [], evidence_backed: true },
        { result_id: 'R2', assertion: 'something unknown happens afterward', observable: 'unknown', evidence_refs: [], evidence_backed: false },
      ]),
    );

    const claimsAssertsNothing = /asserts nothing/i.test(code);
    const hasRealAssertion = /\bexpect\(/.test(code);

    assert.ok(!(claimsAssertsNothing && hasRealAssertion), 'the comment and the code must never contradict each other');
    assert.ok(hasRealAssertion, 'the evidence-backed result must still be asserted');
    assert.match(code, /PARTIALLY ESTABLISHED/);
    assert.match(code, /1 of 2 expected result/);
  });

  it('describes a fully evidence-backed partially-supported case accurately', () => {
    const code = emit(
      specWith('partially-supported', [
        { result_id: 'R1', assertion: 'a POST request is issued to /api/things', observable: 'request-issued', evidence_refs: [], evidence_backed: true },
      ]),
    );

    assert.doesNotMatch(code, /asserts nothing/i);
    assert.match(code, /evidence-backed and asserted as a real expectation/);
    assert.match(code, /\bexpect\(/);
  });

  it('waits for a dialog to be visible before interacting with it', () => {
    const feature = minimalFeature();
    feature.ui_elements = [
      {
        element_id: 'EL1',
        kind: 'dialog',
        name: 'confirmModal',
        text: 'Confirm',
        handlers: [],
        locator_hints: [{ strategy: 'test-id', value: 'confirm-modal', preference: 0, evidence: {} as never }],
        evidence: {} as never,
      } as never,
    ];
    const spec = specWith('implementation-backed', [
      { result_id: 'R1', assertion: 'the dialog closes', observable: 'element-visible', evidence_refs: [], evidence_backed: true },
    ]);
    spec.steps = [{ order: 1, action: 'click', target: 'confirmModal', description: 'Click the modal', evidence_refs: [] }];

    const result = emitSpecFile({ specs: [spec], feature, packet: undefined, moduleName: 'General', config: DEFAULT_CONFIG });

    assert.match(result.code, /waitFor\(\{ state: 'visible' \}\)/);
  });

  it('does not emit a dialog wait for an ordinary button', () => {
    const feature = minimalFeature();
    feature.ui_elements = [
      { element_id: 'EL1', kind: 'button', name: 'Save', text: 'Save', handlers: [], locator_hints: [{ strategy: 'test-id', value: 'save', preference: 0, evidence: {} as never }], evidence: {} as never } as never,
    ];
    const spec = specWith('implementation-backed', [
      { result_id: 'R1', assertion: 'a POST request is issued to /api/things', observable: 'request-issued', evidence_refs: [], evidence_backed: true },
    ]);
    spec.steps = [{ order: 1, action: 'click', target: 'Save', description: 'Click save', evidence_refs: [] }];

    const result = emitSpecFile({ specs: [spec], feature, packet: undefined, moduleName: 'General', config: DEFAULT_CONFIG });

    assert.doesNotMatch(result.code, /waitFor\(\{ state: 'visible' \}\)/);
  });

  it('leaves an implementation-backed scenario without the exploratory/partial commentary at all', () => {
    const code = emit(
      specWith('implementation-backed', [
        { result_id: 'R1', assertion: 'a POST request is issued to /api/things', observable: 'request-issued', evidence_refs: [], evidence_backed: true },
      ]),
    );

    assert.doesNotMatch(code, /EXPLORATORY/);
    assert.doesNotMatch(code, /PARTIALLY ESTABLISHED/);
    assert.match(code, /\bexpect\(/);
  });
});
