import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { TestSpecification } from '../core/types';
import { obligationRedundancyCheck } from './index';

/**
 * Master Prompt 2, Workstream B §5.4: minimal meaningful scenario selection.
 * Distinct from the existing semantic-duplicate check (action+outcome
 * signature) — two specifications can have different enough wording/steps to
 * pass that check and still claim the exact same coverage obligation, in the
 * exact same kind of scenario, adding nothing. This is the check that catches
 * that case, purely via `covers_obligation_ids` + `scenario_category` +
 * `test_type` — never by entity name or title wording, so it applies
 * identically to any feature in any codebase.
 */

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

describe('obligationRedundancyCheck', () => {
  it('passes a specification that claims no obligation ids at all', () => {
    const result = obligationRedundancyCheck(specFixture({ covers_obligation_ids: undefined }), []);
    assert.equal(result.passed, true);
  });

  it('passes the first specification to claim a given obligation', () => {
    const spec = specFixture({ covers_obligation_ids: ['OBL_1'] });
    const result = obligationRedundancyCheck(spec, []);
    assert.equal(result.passed, true);
  });

  it('fails when every claimed obligation is already covered by an existing specification of the same kind', () => {
    const existing = specFixture({ test_id: 'TC000', covers_obligation_ids: ['OBL_1'] });
    const candidate = specFixture({ test_id: 'TC002', covers_obligation_ids: ['OBL_1'] });

    const result = obligationRedundancyCheck(candidate, [existing]);
    assert.equal(result.passed, false);
    assert.match(result.message, /OBL_1/);
    assert.match(result.message, /TC000/);
  });

  it('passes when the candidate covers at least one obligation nothing existing addresses yet', () => {
    const existing = specFixture({ test_id: 'TC000', covers_obligation_ids: ['OBL_1'] });
    const candidate = specFixture({ test_id: 'TC002', covers_obligation_ids: ['OBL_1', 'OBL_2'] });

    const result = obligationRedundancyCheck(candidate, [existing]);
    assert.equal(result.passed, true);
  });

  it('does not treat the same obligation as redundant across a different scenario_category (e.g. negative vs normal-workflow)', () => {
    const existing = specFixture({ test_id: 'TC000', scenario_category: 'negative', covers_obligation_ids: ['OBL_1'] });
    const candidate = specFixture({ test_id: 'TC002', scenario_category: 'normal-workflow', covers_obligation_ids: ['OBL_1'] });

    const result = obligationRedundancyCheck(candidate, [existing]);
    assert.equal(result.passed, true);
  });

  it('does not treat the same obligation as redundant across a different test_type', () => {
    const existing = specFixture({ test_id: 'TC000', test_type: 'positive', covers_obligation_ids: ['OBL_1'] });
    const candidate = specFixture({ test_id: 'TC002', test_type: 'exploratory', covers_obligation_ids: ['OBL_1'] });

    const result = obligationRedundancyCheck(candidate, [existing]);
    assert.equal(result.passed, true);
  });

  it('never fails with critical severity — a redundancy finding is always a reviewable judgement call, not an automatic rejection', () => {
    const existing = specFixture({ test_id: 'TC000', covers_obligation_ids: ['OBL_1'] });
    const candidate = specFixture({ test_id: 'TC002', covers_obligation_ids: ['OBL_1'] });

    const result = obligationRedundancyCheck(candidate, [existing]);
    assert.equal(result.severity, 'major');
  });

  it('is entirely generic: the same logic applies regardless of feature, module or obligation naming', () => {
    const existing = specFixture({ test_id: 'TC000', feature_id: 'FEAT_INVOICE', covers_obligation_ids: ['OBL_POLICY_ISSUE_WORKFLOW'] });
    const candidate = specFixture({ test_id: 'TC002', feature_id: 'FEAT_INVOICE', covers_obligation_ids: ['OBL_POLICY_ISSUE_WORKFLOW'] });

    assert.equal(obligationRedundancyCheck(candidate, [existing]).passed, false);
  });
});
