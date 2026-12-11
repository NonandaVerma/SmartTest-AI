import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Feature, TestSpecification } from '../core/types';
import { validateAuthorizationClaims } from './index';

/**
 * Master Prompt 2, Workstream I §12.1: "Do not generate a test for a role
 * that has no supporting evidence." Also §18.2's hallucination battery,
 * which lists "an unsupported role" as a claim that must never reach the
 * qualified suite.
 *
 * The pre-existing `no-unsupported-business-rules` check could not cover
 * this: it only asks whether the feature enforces *any* access control, so a
 * scenario inventing a specific role passed as long as some unrelated
 * permission existed on the feature.
 *
 * Every assertion here is driven by `AuthCheck.subject` values - whatever
 * the extractors actually found in that repository's source - so the logic
 * is identical for an RBAC app, a scope-based API, or a plain
 * is-logged-in check, in any language.
 */

const evidence = (id: string) => ({
  evidence_id: id,
  file: 'f.js',
  type: 'ast-node' as const,
  confidence: 0.9,
  verification: 'verified' as const,
});

function featureWithAuth(subjects: Array<string | undefined>): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'Some Feature',
    module_id: 'MOD_ONE',
    ui_elements: [],
    validations: [],
    auth_requirements: subjects.map((subject, index) => ({
      check_id: `AUTH${index}`,
      kind: 'permission',
      subject,
      evidence: evidence(`EV${index}`),
    })),
    source_evidence: [],
  } as unknown as Feature;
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

describe('validateAuthorizationClaims', () => {
  it('rejects a scenario naming a role the implementation never declares', () => {
    const feature = featureWithAuth(['employee.delete']);
    const spec = specFixture({
      preconditions: ['an authenticated session holding "billing.admin" is available'],
    });

    const result = validateAuthorizationClaims(spec, feature);
    assert.equal(result.passed, false);
    assert.equal(result.severity, 'critical');
    assert.match(result.message, /billing\.admin/);
    // The message must name what WAS found, so a reviewer can see the real set.
    assert.match(result.message, /employee\.delete/);
  });

  it('accepts a scenario whose quoted permission matches evidence exactly (the real sample-app case)', () => {
    const feature = featureWithAuth(['employee.delete']);
    const spec = specFixture({
      preconditions: ['an authenticated session holding "employee.delete" is available'],
    });

    assert.equal(validateAuthorizationClaims(spec, feature).passed, true);
  });

  it('accepts a negative-permission scenario ("WITHOUT ...") naming an evidenced permission', () => {
    const feature = featureWithAuth(['employee.delete']);
    const spec = specFixture({
      title: 'A user without "employee.delete" attempts the action',
      preconditions: ['an authenticated session WITHOUT "employee.delete" is available'],
    });

    assert.equal(validateAuthorizationClaims(spec, feature).passed, true);
  });

  it('does not mistake a quoted field value for a role claim', () => {
    // The precondition mentions authentication AND contains a quoted string,
    // but the quoted token is not preceded by a role-flavoured keyword - so
    // it must not be read as a permission claim.
    const feature = featureWithAuth(['employee.delete']);
    const spec = specFixture({
      preconditions: ['the user is authenticated and enters "test@example.com" in the email field'],
    });

    assert.equal(validateAuthorizationClaims(spec, feature).passed, true);
  });

  it('matches loosely enough that "admin" is not called an invention when source declares "role:admin"', () => {
    const feature = featureWithAuth(['role:admin']);
    const spec = specFixture({ preconditions: ['the user has role "admin"'] });

    assert.equal(validateAuthorizationClaims(spec, feature).passed, true);
  });

  it('flags a permission-boundary scenario on a feature with no access control at all, as a review item not a rejection', () => {
    const feature = featureWithAuth([]);
    const spec = specFixture({ scenario_category: 'permission' });

    const result = validateAuthorizationClaims(spec, feature);
    assert.equal(result.passed, false);
    // Major, not critical: the control may live in middleware this feature
    // does not own, so "cannot confirm" is the honest verdict.
    assert.equal(result.severity, 'major');
  });

  it('also catches a permission scenario identified only by its role-based-access discipline', () => {
    const feature = featureWithAuth([]);
    const spec = specFixture({ test_disciplines: ['role-based-access'] });

    assert.equal(validateAuthorizationClaims(spec, feature).passed, false);
  });

  it('leaves an ordinary non-permission scenario alone on a feature with no access control', () => {
    const feature = featureWithAuth([]);
    const spec = specFixture({ preconditions: ['the page is reachable'] });

    assert.equal(validateAuthorizationClaims(spec, feature).passed, true);
  });

  it('is entirely generic: identical behaviour for an API scope scheme in a different domain', () => {
    const feature = featureWithAuth(['policies:write']);
    const invented = specFixture({ preconditions: ['a token with scope "claims:approve" is available'] });
    const supported = specFixture({ preconditions: ['a token with scope "policies:write" is available'] });

    assert.equal(validateAuthorizationClaims(invented, feature).passed, false);
    assert.equal(validateAuthorizationClaims(supported, feature).passed, true);
  });
});
