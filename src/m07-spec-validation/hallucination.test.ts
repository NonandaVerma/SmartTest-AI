import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG } from '../core/config';
import type { Logger } from '../core/logger';
import type { Feature, FunctionalityRegistry, TestIntelligenceResult, TestSpecification } from '../core/types';
import { deriveCoverageObligations } from '../m05-registry/obligations';
import { runSpecValidation } from './index';

/**
 * Master Prompt 2 §18.2 — the adversarial hallucination battery.
 *
 * Each test here deliberately constructs a specification that invents a
 * capability, rule, outcome or target the fixture's evidence does not
 * contain, and asserts it cannot reach the approved suite. Every other
 * aspect of each specification is deliberately valid, so a failure here
 * means the specific invention slipped through — not that something
 * incidental tripped.
 *
 * The fixture is a minimal sign-in feature whose evidence establishes
 * exactly four things: a /login page, an email field, a password field, a
 * "Sign In" button, and a POST to /api/login. Everything else — a social
 * login button, an OTP step, a success toast, a redirect, a database write,
 * a uniqueness rule, a role, a modal — is absent, so any specification
 * claiming one is hallucinating.
 *
 * Nothing in this file is specific to sign-in or to any domain: the same
 * battery would be written identically against any feature in any
 * repository, because what it asserts is "a claim with no matching evidence
 * cannot be approved", which is the platform's single central rule.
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

const evidence = (id: string) => ({
  evidence_id: id,
  file: 'Login.jsx',
  type: 'ast-node' as const,
  confidence: 0.95,
  verification: 'verified' as const,
  line_start: 10,
  line_end: 12,
});

function uiElement(elementId: string, kind: string, name: string, text?: string) {
  return {
    element_id: elementId,
    kind,
    name,
    text,
    handlers: [{ event: 'click', symbol: 'onSubmit' }],
    locator_hints: [],
    evidence: evidence(`EV_${elementId}`),
  };
}

/** A sign-in feature with deliberately narrow, fully-known evidence. */
function featureFixture(): Feature {
  return {
    feature_id: 'FEAT_ONE',
    name: 'User sign-in',
    module_id: 'MOD_ONE',
    category: 'authentication',
    description: '',
    implementation: {
      frontend_components: ['Login.jsx'],
      entry_points: [{ path: '/login', kind: 'page', evidence: evidence('EV_ENTRY') }],
      event_handlers: ['onSubmit'],
      api_calls: [{ method: 'POST', url: '/api/login', dynamic: false, evidence: evidence('EV_API') }],
      routes: [],
      backend_controllers: [],
      backend_functions: [],
      services: [],
      database_entities: [],
    },
    ui_elements: [
      uiElement('E_EMAIL', 'input', 'email'),
      uiElement('E_PASSWORD', 'input', 'password'),
      uiElement('E_SUBMIT', 'button', 'signIn', 'Sign In'),
    ],
    // Deliberately empty: no validation rules, no access control, no state
    // model. Every rule/role/state a specification claims is an invention.
    validations: [],
    auth_requirements: [],
    flows: [],
    state_models: [],
    related_features: [],
    source_evidence: [evidence('EV_FEATURE')],
    analysis_coverage: { frontend: 'complete', api: 'partial', backend: 'unknown', database: 'unknown' },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: 60,
    confidence: 0.9,
  } as unknown as Feature;
}

function registryFixture(feature: Feature): FunctionalityRegistry {
  return {
    run_id: 'test-run',
    application_name: 'Test App',
    modules: [
      {
        module_id: 'MOD_ONE',
        name: 'Access',
        confidence: 0.9,
        files: [],
        layers: {} as never,
        submodules: [],
        grouping_evidence: [],
        root_directories: [],
        technologies: [],
        frameworks: [],
        analysis_status: 'pending',
        user_overridden: false,
      },
    ],
    features: [feature],
    api_bindings: [],
    relationships: [],
    unknowns: [],
    coverage_obligations: deriveCoverageObligations(feature),
    stats: {} as never,
  } as unknown as FunctionalityRegistry;
}

/** A specification that is valid in every respect except what a test overrides. */
function baseSpec(overrides: Partial<TestSpecification> = {}): TestSpecification {
  return {
    test_id: 'TC001',
    feature_id: 'FEAT_ONE',
    module_id: 'MOD_ONE',
    title: 'A user signs in with valid credentials',
    objective: 'Verify the sign-in request is issued',
    test_type: 'positive',
    test_level: 'critical-functional',
    priority: 'high',
    scenario_category: 'normal-workflow',
    test_disciplines: ['functional'],
    classification: 'implementation-backed',
    gherkin: { feature: 'User sign-in', scenario: 'Sign in', tags: [], steps: [] },
    involved_features: ['FEAT_ONE'],
    preconditions: ['/login is reachable'],
    steps: [
      { order: 1, action: 'goto', target: '/login', description: 'Open the sign-in page', evidence_refs: [] },
      { order: 2, action: 'fill', target: 'email', value: 'user@example.com', description: 'Enter the email', evidence_refs: [] },
      { order: 3, action: 'fill', target: 'password', value: 'secret123', description: 'Enter the password', evidence_refs: [] },
      { order: 4, action: 'click', target: 'Sign In', description: 'Submit the form', evidence_refs: [] },
    ],
    expected_results: [
      { result_id: 'R1', assertion: 'a POST request is issued to /api/login', observable: 'request-issued', evidence_refs: [], evidence_backed: true },
    ],
    test_data: {},
    evidence_refs: [],
    covers_validations: [],
    unknowns: [],
    ...overrides,
  } as unknown as TestSpecification;
}

function intelligenceFixture(specs: TestSpecification[]): TestIntelligenceResult {
  return {
    run_id: 'test-run',
    specifications: specs,
    rejected: [],
    packets: [],
    coverage_gaps: [],
    provider_usage: [],
    generation: { mode: 'deterministic', provider: 'heuristic', model: 'deterministic-v1', features: [], failures: [], blocked_feature_ids: [], skipped_feature_ids: [] },
  } as unknown as TestIntelligenceResult;
}

/**
 * Runs one hallucinating specification through Module 07 and returns whether
 * it was approved, plus the checks that failed.
 */
async function approve(spec: TestSpecification) {
  const feature = featureFixture();
  const result = await runSpecValidation({
    intelligence: intelligenceFixture([spec]),
    registry: registryFixture(feature),
    config: DEFAULT_CONFIG,
    logger: silentLogger,
    runId: 'test-run',
    llm: null,
  });

  const approved = result.approved.some((s) => s.test_id === spec.test_id);
  const all = [...result.approved, ...result.needs_review, ...result.rejected];
  const failed = (all.find((s) => s.test_id === spec.test_id)?.decision?.checks ?? []).filter((c) => !c.passed);

  return { approved, failedChecks: failed.map((c) => c.check), messages: failed.map((c) => c.message) };
}

describe('hallucination battery — unsupported claims must never reach the approved suite', () => {
  it('refuses an invented social login capability', async () => {
    const { approved } = await approve(
      baseSpec({
        title: 'A user signs in with Google',
        objective: 'Verify social sign-in through the Google provider works',
        steps: [
          { order: 1, action: 'goto', target: '/login', description: 'Open the sign-in page', evidence_refs: [] },
          { order: 2, action: 'click', target: 'Sign in with Google', description: 'Click the Google button', evidence_refs: [] },
        ],
      }),
    );

    assert.equal(approved, false, 'a social login button that exists nowhere in source must not be approved');
  });

  it('refuses an invented OTP / two-factor step', async () => {
    const { approved } = await approve(
      baseSpec({
        title: 'A user completes sign-in with a one-time passcode',
        objective: 'Verify the OTP challenge is enforced after password entry',
        steps: [
          ...baseSpec().steps,
          { order: 5, action: 'fill', target: 'otpCode', value: '123456', description: 'Enter the one-time passcode', evidence_refs: [] },
        ],
      }),
    );

    assert.equal(approved, false, 'an OTP field absent from source must not be approved');
  });

  it('refuses a success toast asserted as established behaviour', async () => {
    const { approved } = await approve(
      baseSpec({
        expected_results: [
          { result_id: 'R1', assertion: 'a "Login Successful" toast is displayed', observable: 'element-visible', evidence_refs: [], evidence_backed: true },
        ],
      }),
    );

    assert.equal(approved, false, 'a toast message no source establishes must not be asserted as fact');
  });

  it('refuses a post-action redirect asserted as established behaviour', async () => {
    const { approved } = await approve(
      baseSpec({
        expected_results: [
          { result_id: 'R1', assertion: 'the user is redirected to /dashboard', observable: 'url', evidence_refs: [], evidence_backed: true },
        ],
      }),
    );

    assert.equal(approved, false, 'static analysis cannot establish a redirect; it must not be approved as fact');
  });

  it('refuses an invented database persistence outcome', async () => {
    const { approved } = await approve(
      baseSpec({
        expected_results: [
          { result_id: 'R1', assertion: 'a new session row is persisted in the sessions table', observable: 'unknown', evidence_refs: [], evidence_backed: true },
        ],
      }),
    );

    assert.equal(approved, false, 'the fixture establishes no database entity, so persistence cannot be asserted');
  });

  it('refuses an invented duplicate-record rejection rule', async () => {
    const { approved, failedChecks } = await approve(
      baseSpec({
        title: 'Signing in with an already-registered email is rejected as a duplicate',
        objective: 'Verify the application rejects a duplicate account because the email must be unique',
        test_type: 'negative',
      }),
    );

    assert.equal(approved, false, 'the fixture declares no uniqueness rule, so duplicate prevention is invented');
    assert.ok(failedChecks.includes('no-unsupported-business-rules'));
  });

  it('refuses a nonexistent form field', async () => {
    const { approved, failedChecks } = await approve(
      baseSpec({
        steps: [
          ...baseSpec().steps,
          { order: 5, action: 'fill', target: 'companyRegistrationNumber', value: 'X', description: 'Enter the registration number', evidence_refs: [] },
        ],
      }),
    );

    assert.equal(approved, false);
    assert.ok(failedChecks.includes('targets-exist-in-implementation'));
  });

  it('refuses a nonexistent modal interaction', async () => {
    const { approved, failedChecks } = await approve(
      baseSpec({
        steps: [
          ...baseSpec().steps,
          { order: 5, action: 'click', target: 'Confirm in the session-expiry modal', description: 'Confirm in the modal', evidence_refs: [] },
        ],
      }),
    );

    assert.equal(approved, false);
    assert.ok(failedChecks.includes('targets-exist-in-implementation'));
  });

  it('refuses an unsupported role claim', async () => {
    const { approved, failedChecks } = await approve(
      baseSpec({
        title: 'An administrator signs in',
        preconditions: ['/login is reachable', 'an authenticated session holding "billing.admin" is available'],
      }),
    );

    assert.equal(approved, false);
    assert.ok(failedChecks.includes('authorization-claim-supported'));
  });

  it('refuses a cited evidence id that does not exist in the registry', async () => {
    const { approved, failedChecks } = await approve(baseSpec({ evidence_refs: ['EV_DOES_NOT_EXIST'] }));

    assert.equal(approved, false);
    assert.ok(failedChecks.includes('evidence-references-resolve'));
  });

  it('still approves the honest baseline, so the battery proves refusal and not blanket rejection', async () => {
    const { approved, messages } = await approve(baseSpec());

    assert.equal(approved, true, `the evidence-backed baseline must survive: ${messages.join(' | ')}`);
  });
});
