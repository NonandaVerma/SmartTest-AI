import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Feature, TestSpecification, TestStep, UIElement } from '../core/types';
import { checkSemanticConsistency } from './semantic-consistency';

/**
 * Master Prompt 2, Workstream E regression tests — pinned directly against
 * the failure examples the prompt itself lists:
 *   "Title says Delete employee, but the steps only open the employee record."
 *   "Title says Submit empty form, but every field is populated."
 *   "Title says Cancel deletion, but no cancel action occurs."
 *   "Missing actions between an initial interaction and the expected result."
 *
 * Before this file, M09b had no check at all for whether a specification's
 * title/objective matched its own steps and data (audit item #12, CONFIRMED
 * OPEN) — a scenario could pass every evidence and structural check and
 * still describe the wrong test entirely.
 */

function step(overrides: Partial<TestStep>): TestStep {
  return { order: 1, action: 'click', description: '', evidence_refs: [], ...overrides };
}

function specFixture(overrides: Partial<TestSpecification> = {}): TestSpecification {
  return {
    test_id: 'TC001',
    feature_id: 'FEAT_ONE',
    module_id: 'MOD_ONE',
    title: 'A user completes the workflow',
    objective: 'Verify the workflow completes',
    test_type: 'positive',
    test_level: 'critical-functional',
    priority: 'medium',
    scenario_category: 'normal-workflow',
    test_disciplines: ['functional'],
    classification: 'implementation-backed',
    gherkin: { feature: 'F', scenario: 'S', tags: [], steps: [] },
    involved_features: ['FEAT_ONE'],
    preconditions: [],
    steps: [step({ order: 1, action: 'goto', description: 'Navigate to the page' })],
    expected_results: [],
    test_data: {},
    evidence_refs: [],
    covers_validations: [],
    unknowns: [],
    ...overrides,
  } as unknown as TestSpecification;
}

function uiField(overrides: Partial<UIElement>): UIElement {
  return {
    element_id: 'E1',
    kind: 'input',
    handlers: [],
    locator_hints: [],
    evidence: { evidence_id: 'EV1', file: 'f.jsx', type: 'ast-node', confidence: 0.9, verification: 'verified' },
    ...overrides,
  } as UIElement;
}

function featureWithElements(elements: UIElement[]): Feature {
  return { ui_elements: elements } as unknown as Feature;
}

describe('checkSemanticConsistency', () => {
  it('flags "Delete employee" when no step clicks or presses a delete-like target', () => {
    const spec = specFixture({
      title: 'Delete employee',
      objective: 'Verify the employee record is deleted',
      steps: [step({ order: 1, action: 'goto', description: 'Open the employee record' })],
    });

    const findings = checkSemanticConsistency(spec);
    assert.ok(findings.some((f) => f.check === 'title-action-alignment' && f.severity === 'critical'));
  });

  it('does not mistake a quoted permission name for a delete claim (a real false positive found on a live run)', () => {
    const spec = specFixture({
      title: 'A user without "employee.delete" attempts create employee',
      objective: 'The requirement for "employee.delete" is established, but the denial behaviour is not established.',
      steps: [
        step({ order: 1, action: 'goto', description: 'Open the create page' }),
        step({ order: 2, action: 'fill', target: 'employeeName', value: 'Test Name', description: 'Fill the name field' }),
        step({ order: 3, action: 'click', target: 'Save Employee', description: 'Click save' }),
      ],
    });

    assert.deepEqual(checkSemanticConsistency(spec), []);
  });

  it('does not flag a UI-presence check that names the feature without performing its action (a real false positive found on a live run)', () => {
    const spec = specFixture({
      title: 'Delete Employee - interface elements are present',
      objective: 'Verify the UI elements that implement "Delete Employee" are rendered and reachable.',
      test_type: 'ui',
      test_level: 'smoke',
      steps: [step({ order: 1, action: 'goto', description: 'Navigate to the employees page' })],
    });

    assert.deepEqual(checkSemanticConsistency(spec), []);
  });

  it('does not flag "Delete employee" when a step actually targets delete', () => {
    const spec = specFixture({
      title: 'Delete employee',
      objective: 'Verify the employee record is deleted',
      steps: [
        step({ order: 1, action: 'goto', description: 'Open the employee record' }),
        step({ order: 2, action: 'click', target: 'Delete', description: 'Click the delete button' }),
      ],
    });

    assert.deepEqual(checkSemanticConsistency(spec), []);
  });

  it('flags "Submit empty form" when a fill step supplies a non-empty value', () => {
    const spec = specFixture({
      title: 'Submit empty form',
      objective: 'Verify validation rejects an empty form',
      steps: [step({ order: 1, action: 'fill', target: 'Name', value: 'Jane Doe', description: 'Fill the name field' })],
    });

    const findings = checkSemanticConsistency(spec);
    const finding = findings.find((f) => f.check === 'title-action-alignment');
    assert.ok(finding);
    assert.match(finding!.message, /non-empty value/);
  });

  it('does not flag an empty-field claim when no field is actually filled', () => {
    const spec = specFixture({
      title: 'Submit with a blank required field',
      objective: 'Verify validation rejects a blank field',
      steps: [step({ order: 1, action: 'click', target: 'Submit', description: 'Click submit without filling the field' })],
    });

    assert.deepEqual(checkSemanticConsistency(spec), []);
  });

  it('flags "Cancel deletion" when no step performs a cancel action', () => {
    const spec = specFixture({
      title: 'Cancel deletion',
      objective: 'Verify cancelling the deletion keeps the record',
      steps: [step({ order: 1, action: 'click', target: 'Delete', description: 'Click delete' })],
    });

    const findings = checkSemanticConsistency(spec);
    assert.ok(findings.some((f) => f.check === 'title-action-alignment'));
  });

  it('does not flag "Cancel deletion" when a step clicks a cancel-like target', () => {
    const spec = specFixture({
      title: 'Cancel deletion',
      objective: 'Verify cancelling the deletion keeps the record',
      steps: [
        step({ order: 1, action: 'click', target: 'Delete', description: 'Click delete' }),
        step({ order: 2, action: 'click', target: 'Cancel', description: 'Click cancel in the confirmation dialog' }),
      ],
    });

    assert.deepEqual(checkSemanticConsistency(spec), []);
  });

  it('flags a request-issued expected result with no click or press anywhere in the scenario', () => {
    const spec = specFixture({
      title: 'A user submits the form',
      objective: 'Verify the form submission sends a request',
      steps: [step({ order: 1, action: 'goto', description: 'Navigate to the page' }), step({ order: 2, action: 'fill', target: 'Name', value: 'Jane', description: 'Fill the name field' })],
      expected_results: [{ result_id: 'R1', assertion: 'a request is issued', observable: 'request-issued', evidence_refs: [], evidence_backed: true }],
    });

    const findings = checkSemanticConsistency(spec);
    assert.ok(findings.some((f) => f.check === 'action-sequence-completeness'));
  });

  it('does not flag a request-issued result when a step presses a key to submit', () => {
    const spec = specFixture({
      title: 'A user submits the form by pressing Enter',
      objective: 'Verify the form submission sends a request',
      steps: [step({ order: 1, action: 'fill', target: 'Name', value: 'Jane', description: 'Fill the name field' }), step({ order: 2, action: 'press', target: 'Enter', description: 'Press Enter to submit' })],
      expected_results: [{ result_id: 'R1', assertion: 'a request is issued', observable: 'request-issued', evidence_refs: [], evidence_backed: true }],
    });

    assert.deepEqual(checkSemanticConsistency(spec), []);
  });

  it('flags a request-issued claim backed only by a response-status expectation with no trigger step (generalized beyond request-issued)', () => {
    const spec = specFixture({
      title: 'A user submits the form',
      objective: 'Verify the server returns a success status',
      steps: [step({ order: 1, action: 'fill', target: 'Name', value: 'Jane', description: 'Fill the name field' })],
      expected_results: [{ result_id: 'R1', assertion: 'a 200 status is returned', observable: 'response-status', evidence_refs: [], evidence_backed: true }],
    });

    const findings = checkSemanticConsistency(spec);
    assert.ok(findings.some((f) => f.check === 'action-sequence-completeness'));
  });

  it('flags a positive scenario whose fill value violates the field\'s own maxLength', () => {
    const feature = featureWithElements([uiField({ name: 'email', max_length: 20 })]);
    const spec = specFixture({
      test_type: 'positive',
      title: 'A user creates an account with valid details',
      objective: 'Verify account creation succeeds',
      steps: [step({ order: 1, action: 'fill', target: 'email', value: 'a'.repeat(25) + '@example.com', description: 'Fill email' })],
    });

    const findings = checkSemanticConsistency(spec, feature);
    const finding = findings.find((f) => f.check === 'positive-scenario-data-validity');
    assert.ok(finding);
    assert.match(finding!.message, /maxLength/);
  });

  it('flags a positive scenario that leaves a required field empty', () => {
    const feature = featureWithElements([uiField({ name: 'name', required: true })]);
    const spec = specFixture({
      test_type: 'positive',
      title: 'A user creates an account with valid details',
      objective: 'Verify account creation succeeds',
      steps: [step({ order: 1, action: 'fill', target: 'name', value: '', description: 'Fill name' })],
    });

    const findings = checkSemanticConsistency(spec, feature);
    assert.ok(findings.some((f) => f.check === 'positive-scenario-data-validity'));
  });

  it('flags a positive scenario whose value does not match the field\'s own pattern', () => {
    const feature = featureWithElements([uiField({ name: 'zip', pattern: '^[0-9]{5}$' })]);
    const spec = specFixture({
      test_type: 'positive',
      title: 'A user creates an account with valid details',
      objective: 'Verify account creation succeeds',
      steps: [step({ order: 1, action: 'fill', target: 'zip', value: 'ABCDE', description: 'Fill zip' })],
    });

    const findings = checkSemanticConsistency(spec, feature);
    assert.ok(findings.some((f) => f.check === 'positive-scenario-data-validity'));
  });

  it('does not flag a positive scenario whose data satisfies every declared constraint', () => {
    const feature = featureWithElements([uiField({ name: 'zip', pattern: '^[0-9]{5}$', max_length: 5, required: true })]);
    const spec = specFixture({
      test_type: 'positive',
      title: 'A user creates an account with valid details',
      objective: 'Verify account creation succeeds',
      steps: [step({ order: 1, action: 'fill', target: 'zip', value: '12345', description: 'Fill zip' })],
    });

    assert.deepEqual(checkSemanticConsistency(spec, feature), []);
  });

  it('does not apply data-validity checks to a non-positive scenario (e.g. negative/boundary), where violating a constraint is the point', () => {
    const feature = featureWithElements([uiField({ name: 'email', max_length: 20 })]);
    const spec = specFixture({
      test_type: 'boundary',
      title: 'Email exceeding the maximum length is rejected',
      objective: 'Verify the implementation rejects an over-length email',
      steps: [step({ order: 1, action: 'fill', target: 'email', value: 'a'.repeat(25) + '@example.com', description: 'Fill email' })],
    });

    assert.deepEqual(checkSemanticConsistency(spec, feature), []);
  });

  it('is entirely generic: the same constraint-violation logic applies regardless of field name or domain', () => {
    const feature = featureWithElements([uiField({ name: 'policyNumber', pattern: '^POL-[0-9]{6}$' })]);
    const spec = specFixture({
      test_type: 'positive',
      title: 'An agent issues a policy with valid details',
      objective: 'Verify policy issuance succeeds',
      steps: [step({ order: 1, action: 'fill', target: 'policyNumber', value: 'not-a-policy-number', description: 'Fill policy number' })],
    });

    assert.ok(checkSemanticConsistency(spec, feature).some((f) => f.check === 'positive-scenario-data-validity'));
  });

  it('raises no findings at all for an ordinary, internally-consistent scenario', () => {
    const spec = specFixture({
      title: 'A user successfully creates an employee',
      objective: 'Verify the create workflow completes',
      steps: [
        step({ order: 1, action: 'goto', description: 'Navigate to the create page' }),
        step({ order: 2, action: 'fill', target: 'Name', value: 'Jane Doe', description: 'Fill the name field' }),
        step({ order: 3, action: 'click', target: 'Save', description: 'Click save' }),
      ],
      expected_results: [{ result_id: 'R1', assertion: 'a POST request is issued', observable: 'request-issued', evidence_refs: [], evidence_backed: true }],
    });

    assert.deepEqual(checkSemanticConsistency(spec), []);
  });
});
