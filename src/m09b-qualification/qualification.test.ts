import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import type { Logger } from '../core/logger';
import { recordQaDecision } from '../core/qa-decisions';
import type {
  Feature,
  FunctionalityRegistry,
  GuardrailFinding,
  ScriptGenerationResult,
  ScriptValidationResult,
  SpecDecision,
  SpecValidationResult,
  TestIntelligenceResult,
  TestSpecification,
} from '../core/types';
import { runQualification } from './index';

/**
 * Qualification-engine tests.
 *
 * These pin the hard-gate requirement the product brief is explicit about:
 * a high score on one dimension must never rescue a critical failure on
 * another, and a passing script must never upgrade an unsupported
 * specification. Both are easy to get subtly wrong with a single weighted
 * score, which is exactly the design this engine was built to avoid.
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

function check(name: string, passed: boolean, severity: 'critical' | 'major' | 'minor', message = name): SpecDecision['checks'][number] {
  return { check: name, passed, severity, message };
}

function decision(checks: SpecDecision['checks'], status: SpecDecision['status'], duplicateOf?: string): SpecDecision {
  return {
    status,
    validation_score: 80,
    checks,
    duplicate_of: duplicateOf,
    rationale: 'test fixture',
    decided_at: new Date().toISOString(),
  };
}

const ALL_PASS_CHECKS = [
  check('feature-exists-in-registry', true, 'critical'),
  check('evidence-references-resolve', true, 'critical'),
  check('targets-exist-in-implementation', true, 'critical'),
  check('expected-results-supported', true, 'critical'),
  check('has-verifiable-outcome', true, 'minor'),
  check('validation-rules-belong-to-feature', true, 'critical'),
  check('preconditions-achievable', true, 'major'),
  check('no-unsupported-business-rules', true, 'critical'),
  check('not-duplicate', true, 'major'),
  check('scenario-relevant', true, 'minor'),
  check('classification-policy', true, 'minor'),
];

function spec(overrides: Partial<TestSpecification> = {}): TestSpecification {
  return {
    test_id: 'TC001',
    feature_id: 'FEAT_ONE',
    module_id: 'MOD_ONE',
    title: 'A test case',
    objective: 'Verify something',
    test_type: 'positive',
    test_level: 'critical-functional',
    priority: 'high',
    scenario_category: 'normal-workflow',
    test_disciplines: ['functional'],
    classification: 'implementation-backed',
    gherkin: { feature: 'Feature', scenario: 'Scenario', tags: [], steps: [] },
    involved_features: ['FEAT_ONE'],
    preconditions: [],
    steps: [],
    expected_results: [],
    test_data: {},
    evidence_refs: [],
    covers_validations: [],
    unknowns: [],
    generation: { provider: 'gemini', model: 'gemini-3.5-flash-lite', generated_at: new Date().toISOString(), packet_id: 'PKT1' },
    decision: decision(ALL_PASS_CHECKS, 'approved'),
    ...overrides,
  };
}

function featureFixture(overrides: Partial<Feature> = {}): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'Create Thing',
    module_id: 'MOD_ONE',
    category: 'crud',
    description: 'Creates a thing',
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
    validations: [],
    auth_requirements: [],
    flows: [],
    state_models: [],
    related_features: [],
    source_evidence: [{ evidence_id: 'EV1', file: 'app/thing.cfm', type: 'ui-element', confidence: 0.8, verification: 'verified_static' }],
    analysis_coverage: {
      frontend: 'complete',
      api: 'none',
      backend: 'none',
      database: 'none',
    },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: 50,
    confidence: 0.8,
    ...overrides,
  } as unknown as Feature;
}

function registryFixture(features: Feature[] = [featureFixture()]): FunctionalityRegistry {
  return {
    run_id: 'test-run',
    application_name: 'Test App',
    modules: [{ module_id: 'MOD_ONE', name: 'Thing Management', confidence: 0.9, files: [], layers: {}, submodules: [], grouping_evidence: [], root_directories: [], technologies: [], frameworks: [], analysis_status: 'pending', user_overridden: false }],
    features,
    api_bindings: [],
    relationships: [],
    unknowns: [],
    stats: {} as never,
  } as unknown as FunctionalityRegistry;
}

function intelligenceFixture(rejected: TestIntelligenceResult['rejected'] = []): TestIntelligenceResult {
  return {
    run_id: 'test-run',
    specifications: [],
    rejected,
    packets: [],
    coverage_gaps: [],
    provider_usage: [],
    generation: {
      mode: 'llm',
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      silent_fallback_enabled: false,
      features: [],
      failures: [],
      blocked_feature_ids: [],
      skipped_feature_ids: [],
    },
  };
}

function validationFixture(
  specs: TestSpecification[],
  duplicates: SpecValidationResult['duplicates'] = [],
): SpecValidationResult {
  const approved = specs.filter((s) => s.decision?.status === 'approved');
  const needsReview = specs.filter((s) => s.decision?.status && s.decision.status !== 'approved' && s.decision.status !== 'rejected' && s.decision.status !== 'duplicate');
  const rejected = specs.filter((s) => s.decision?.status === 'rejected' || s.decision?.status === 'duplicate');

  return {
    run_id: 'test-run',
    approved,
    needs_review: needsReview,
    rejected,
    duplicates,
    coverage_gaps: [],
    regeneration_requests: [],
    traceability: [],
  };
}

function generationFixture(testIds: string[] = ['TC001']): ScriptGenerationResult {
  return {
    run_id: 'test-run',
    scripts: testIds.length
      ? [
          {
            script_id: 'SCRIPT1',
            relative_path: 'tests/thing/create.spec.js',
            module_id: 'MOD_ONE',
            module_slug: 'thing',
            test_ids: testIds,
            code: '',
            helpers_used: [],
            fixtures_used: [],
            generation: { provider: 'deterministic', model: 'emitter-v1', generated_at: new Date().toISOString(), attempt: 1 },
          },
        ]
      : [],
    helpers: [],
    fixtures: [],
    config: { relative_path: '', code: '' },
    package_manifest: { relative_path: '', code: '' },
    provider_usage: [],
    llm_code_failures: [],
  };
}

function scriptValidationFixture(status: ScriptValidationResult['reports'][number]['status'], issues: ScriptValidationResult['reports'][number]['issues'] = []): ScriptValidationResult {
  return {
    run_id: 'test-run',
    reports: [
      {
        script_id: 'SCRIPT1',
        status,
        issues,
        attempts: 1,
        limitations: [],
        validated_at: new Date().toISOString(),
      },
    ],
    approved_script_ids: status === 'approved' ? ['SCRIPT1'] : [],
    needs_review_script_ids: status === 'needs-human-review' ? ['SCRIPT1'] : [],
    rejected_script_ids: status === 'rejected' ? ['SCRIPT1'] : [],
  };
}

function tempRunDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uatp-qualification-test-'));
  return dir;
}

function qualify(
  specs: TestSpecification[],
  options: {
    features?: Feature[];
    rejected?: TestIntelligenceResult['rejected'];
    duplicates?: SpecValidationResult['duplicates'];
    scriptStatus?: ScriptValidationResult['reports'][number]['status'];
    scriptIssues?: ScriptValidationResult['reports'][number]['issues'];
    noScript?: boolean;
  } = {},
) {
  const registry = registryFixture(options.features);
  return runQualification({
    intelligence: intelligenceFixture(options.rejected),
    validation: validationFixture(specs, options.duplicates),
    registry,
    generation: generationFixture(options.noScript ? [] : specs.map((s) => s.test_id)),
    scriptValidation: scriptValidationFixture(options.scriptStatus ?? 'approved', options.scriptIssues),
    logger: silentLogger,
    runId: 'test-run',
    runDir: tempRunDir(),
  });
}

describe('qualification engine', () => {
  it('qualifies a case where all three gates pass and the script is approved', () => {
    const result = qualify([spec()]);
    const q = result.qualifications[0];

    assert.equal(q.status, 'qualified');
    assert.equal(q.valid.passed, true);
    assert.equal(q.relevant.passed, true);
    assert.equal(q.executable.passed, true);
    assert.equal(q.script_validation_status, 'approved');
  });

  it('rejects regardless of relevance when a critical validity check fails', () => {
    // Perfectly relevant and executable, but the evidence does not resolve —
    // a high relevance/executability result must not rescue this.
    const checks = ALL_PASS_CHECKS.map((c) =>
      c.check === 'evidence-references-resolve' ? check(c.check, false, 'critical', 'cited evidence does not exist') : c,
    );
    const result = qualify([spec({ decision: decision(checks, 'rejected') })]);
    const q = result.qualifications[0];

    assert.equal(q.status, 'rejected');
    assert.equal(q.valid.passed, false);
    assert.ok(q.valid.critical_failures.length > 0);
  });

  it('rejects when expected results are unsupported, even with perfect relevance', () => {
    const checks = ALL_PASS_CHECKS.map((c) =>
      c.check === 'expected-results-supported'
        ? check(c.check, false, 'critical', 'asserts an endpoint not found for this feature')
        : c,
    );
    const result = qualify([spec({ decision: decision(checks, 'rejected') })]);
    assert.equal(result.qualifications[0].status, 'rejected');
  });

  it('marks needs-review, not rejected, when only executability fails', () => {
    const checks = ALL_PASS_CHECKS.map((c) =>
      c.check === 'targets-exist-in-implementation'
        ? check(c.check, false, 'critical', 'interacts with element(s) not present in this feature')
        : c,
    );
    const result = qualify([spec({ decision: decision(checks, 'approved-with-review') })]);
    const q = result.qualifications[0];

    assert.equal(q.executable.passed, false);
    assert.equal(q.status, 'needs-review', 'an executability problem should not be as severe as a validity failure');
    assert.ok(q.reasons.some((r) => r.code === 'LOCATOR_UNRESOLVED'));
  });

  it('routes an unsupported business rule claim to rejected', () => {
    const checks = ALL_PASS_CHECKS.map((c) =>
      c.check === 'no-unsupported-business-rules'
        ? check(c.check, false, 'critical', 'asserts a role restriction not implemented anywhere')
        : c,
    );
    const result = qualify([spec({ decision: decision(checks, 'rejected') })]);
    assert.equal(result.qualifications[0].status, 'rejected');
  });

  it('marks an exploratory scenario as needs-review with a non-empty reason', () => {
    const checks = ALL_PASS_CHECKS.map((c) => {
      if (c.check === 'classification-policy') return check(c.check, false, 'minor', 'Exploratory scenario: outcome not established');
      if (c.check === 'has-verifiable-outcome') return check(c.check, false, 'major', 'No expected result is evidence-backed');
      return c;
    });
    const result = qualify([spec({ classification: 'exploratory', decision: decision(checks, 'approved-with-review') })]);
    const q = result.qualifications[0];

    assert.equal(q.status, 'needs-review');
    assert.ok(q.reasons.length > 0, 'an exploratory case must still carry an actionable reason, not a bare status');
    assert.ok(q.reasons.some((r) => r.code === 'OUTCOME_NOT_ESTABLISHED'));
  });

  it('gives a partially-supported case a reason even when every other check passes', () => {
    // Regression for a real defect: a case whose ONLY failing check is
    // classification-policy at minor severity (partially-supported, with
    // has-verifiable-outcome still passing because at least one result is
    // backed) used to have its one reason deliberately suppressed as "not a
    // problem" - leaving 24 of 56 needs-review cases in a live run with zero
    // reasons at all. That check's message is the only thing that explains
    // why the case needs review, so it must never be the one reason omitted.
    const checks = ALL_PASS_CHECKS.map((c) =>
      c.check === 'classification-policy'
        ? check(c.check, false, 'minor', '1 of 2 expected result(s) are not established.')
        : c,
    );
    const result = qualify([spec({ classification: 'partially-supported', decision: decision(checks, 'approved-with-review') })]);
    const q = result.qualifications[0];

    assert.equal(q.status, 'needs-review');
    assert.ok(q.reasons.length > 0, 'a partially-supported case must not reach the queue with zero reasons');
    assert.ok(q.reasons.some((r) => r.code === 'OUTCOME_NOT_ESTABLISHED'));
  });

  it('marks a duplicate distinctly from rejected, with a reason citing the original', () => {
    const checks = ALL_PASS_CHECKS.map((c) =>
      c.check === 'not-duplicate' ? check(c.check, false, 'major', 'Semantically equivalent to TC000 ("Original case").') : c,
    );
    const result = qualify(
      [spec({ decision: decision(checks, 'duplicate', 'TC000') })],
      { duplicates: [{ test_id: 'TC001', duplicate_of: 'TC000', similarity: 0.9 }] },
    );
    const q = result.qualifications[0];

    assert.equal(q.status, 'duplicate');
    assert.equal(q.duplicate_of, 'TC000');
    assert.ok(q.reasons.some((r) => r.code === 'DUPLICATE_CANDIDATE'));
  });

  it('does not let a rejected script downgrade an otherwise-qualified specification', () => {
    // Per the architecture: specification qualified + script rejected means
    // the specification stays qualified and the script is withheld — the
    // qualification status is about the specification, not the code.
    const result = qualify([spec()], {
      scriptStatus: 'rejected',
      scriptIssues: [{ issue_id: 'I1', check: 'safety', severity: 'critical', message: 'embedded credential detected' }],
    });
    const q = result.qualifications[0];

    assert.equal(q.status, 'qualified', 'spec-level qualification must stay independent of script validation');
    assert.equal(q.script_validation_status, 'rejected');
    assert.ok(q.reasons.some((r) => r.code === 'SCRIPT_VALIDATION_FAILED'));
  });

  it('does not let an approved script upgrade an unsupported specification', () => {
    const checks = ALL_PASS_CHECKS.map((c) =>
      c.check === 'evidence-references-resolve' ? check(c.check, false, 'critical', 'does not exist') : c,
    );
    const result = qualify([spec({ decision: decision(checks, 'rejected') })], { scriptStatus: 'approved' });
    assert.equal(result.qualifications[0].status, 'rejected', 'a passing script must never rescue an invalid specification');
  });

  it('reports not-generated when no script exists for an approved specification', () => {
    const result = qualify([spec()], { noScript: true });
    assert.equal(result.qualifications[0].script_validation_status, 'not-generated');
  });

  it('surfaces guardrail-rejected scenarios that never reached specification validation', () => {
    const rejectedSpec = spec({ test_id: 'TC999', decision: undefined });
    const reasons: GuardrailFinding[] = [{ check: 'no-invented-field', severity: 'critical', message: 'references a field not in the evidence packet' }];

    const result = qualify([], { rejected: [{ specification: rejectedSpec, reasons }] });
    const q = result.qualifications.find((r) => r.test_id === 'TC999');

    assert.ok(q, 'a guardrail-rejected scenario must still appear in the qualification report');
    assert.equal(q!.status, 'rejected');
    assert.ok(q!.reasons.length > 0);
  });

  it('flags uncertain feature ownership from low module confidence', () => {
    const lowConfidenceRegistryFeature = featureFixture();
    const result = runQualification({
      intelligence: intelligenceFixture(),
      validation: validationFixture([spec()]),
      registry: {
        ...registryFixture([lowConfidenceRegistryFeature]),
        modules: [
          {
            module_id: 'MOD_ONE',
            name: 'Thing Management',
            confidence: 0.3,
            files: [],
            layers: {} as never,
            submodules: [],
            grouping_evidence: [{ signal: 'file-naming', detail: 'weak signal', files: [], weight: 0.3 }],
            root_directories: [],
            technologies: [],
            frameworks: [],
            analysis_status: 'pending',
            user_overridden: false,
          },
        ],
      },
      generation: generationFixture(),
      scriptValidation: scriptValidationFixture('approved'),
      logger: silentLogger,
      runId: 'test-run',
      runDir: tempRunDir(),
    });

    const q = result.qualifications[0];
    assert.ok(q.reasons.some((r) => r.code === 'FEATURE_OWNERSHIP_UNCERTAIN'));
  });

  it('carries multiple independent reasons on one case rather than reporting only the first', () => {
    const checks = ALL_PASS_CHECKS.map((c) => {
      if (c.check === 'preconditions-achievable') return check(c.check, false, 'major', 'test navigates to a URL but no entry point was established');
      if (c.check === 'not-duplicate') return check(c.check, false, 'major', 'Semantically equivalent to TC000.');
      return c;
    });
    const result = qualify([spec({ decision: decision(checks, 'approved-with-review') })]);
    const q = result.qualifications[0];

    assert.ok(q.reasons.length >= 2, `expected multiple reasons, got ${q.reasons.length}`);
    const codes = new Set(q.reasons.map((r) => r.code));
    assert.ok(codes.has('PRECONDITION_UNVERIFIED') || codes.has('AUTH_REQUIREMENT_UNKNOWN'));
    assert.ok(codes.has('DUPLICATE_CANDIDATE'));
  });

  it('keeps evidence classification, qualification status and script status as separate, non-overwriting facts', () => {
    const result = qualify([spec({ classification: 'partially-supported' })], { scriptStatus: 'needs-human-review' });
    const q = result.qualifications[0];

    // None of these three may be derived from one another.
    assert.equal(q.evidence_classification, 'partially-supported');
    assert.equal(q.script_validation_status, 'needs-human-review');
    assert.equal(q.status, 'qualified', 'the specification itself passed every gate and M07 approved it');
  });

  it('never produces a needs-review case with zero reasons, across every M07 check that can route there', () => {
    // One case per check that can legitimately cause approved-with-review /
    // needs-investigation, including the one (classification-policy, minor)
    // that is easy to assume needs no explanation because it isn't "broken".
    const reviewCausingChecks = [
      'preconditions-achievable',
      'scenario-relevant',
      'not-duplicate',
      'classification-policy',
      'has-verifiable-outcome',
    ];

    for (const checkName of reviewCausingChecks) {
      const checks = ALL_PASS_CHECKS.map((c) =>
        c.check === checkName ? check(c.check, false, c.severity, `${checkName} did not pass`) : c,
      );
      const result = qualify([spec({ test_id: `TC_${checkName}`, decision: decision(checks, 'approved-with-review') })]);
      const q = result.qualifications[0];

      if (q.status === 'needs-review') {
        assert.ok(
          q.reasons.length > 0,
          `a needs-review case caused by "${checkName}" failing must carry at least one reason`,
        );
      }
    }
  });
});

describe('QA review decisions', () => {
  it('defaults to not-reviewed when no decision has been recorded', () => {
    const result = qualify([spec()]);
    assert.equal(result.qualifications[0].qa_review.status, 'not-reviewed');
  });

  it('persists a QA decision across a recompute without being overwritten by the automated pass', () => {
    const dir = tempRunDir();
    const registry = registryFixture();

    const first = runQualification({
      intelligence: intelligenceFixture(),
      validation: validationFixture([spec()]),
      registry,
      generation: generationFixture(),
      scriptValidation: scriptValidationFixture('approved'),
      logger: silentLogger,
      runId: 'test-run',
      runDir: dir,
    });

    const signature = [
      first.qualifications[0].status,
      first.qualifications[0].evidence_classification,
      first.qualifications[0].spec_validation_status,
      first.qualifications[0].script_validation_status,
    ].join('|');

    recordQaDecision(dir, 'TC001', { status: 'confirmed', reviewer: 'qa@example.com', notes: 'Verified manually' }, signature);

    const second = runQualification({
      intelligence: intelligenceFixture(),
      validation: validationFixture([spec()]),
      registry,
      generation: generationFixture(),
      scriptValidation: scriptValidationFixture('approved'),
      logger: silentLogger,
      runId: 'test-run',
      runDir: dir,
    });

    const q = second.qualifications[0];
    assert.equal(q.qa_review.status, 'confirmed');
    assert.equal(q.qa_review.reviewer, 'qa@example.com');
    assert.equal(q.qa_review.stale, false, 'the automated result has not changed, so the decision must not be flagged stale');
  });

  it('flags a standing decision stale when the automated result changes underneath it', () => {
    const dir = tempRunDir();
    const registry = registryFixture();

    const first = runQualification({
      intelligence: intelligenceFixture(),
      validation: validationFixture([spec()]),
      registry,
      generation: generationFixture(),
      scriptValidation: scriptValidationFixture('approved'),
      logger: silentLogger,
      runId: 'test-run',
      runDir: dir,
    });

    const signature = [
      first.qualifications[0].status,
      first.qualifications[0].evidence_classification,
      first.qualifications[0].spec_validation_status,
      first.qualifications[0].script_validation_status,
    ].join('|');

    recordQaDecision(dir, 'TC001', { status: 'confirmed' }, signature);

    // Re-analysis changes the underlying finding: the script is now rejected.
    const second = runQualification({
      intelligence: intelligenceFixture(),
      validation: validationFixture([spec()]),
      registry,
      generation: generationFixture(),
      scriptValidation: scriptValidationFixture('rejected', [
        { issue_id: 'I1', check: 'safety', severity: 'critical', message: 'embedded credential detected' },
      ]),
      logger: silentLogger,
      runId: 'test-run',
      runDir: dir,
    });

    const q = second.qualifications[0];
    assert.equal(q.qa_review.status, 'confirmed', 'the decision itself is preserved, not erased');
    assert.equal(q.qa_review.stale, true, 'but it must be flagged stale since the finding it answered has changed');
  });
});
