import type { EvidencePacket, Feature, TestDiscipline, TestSpecification } from '../core/types';

/**
 * Test discipline derivation.
 *
 * Disciplines are DERIVED from what a scenario actually does, not declared by
 * whoever generated it. The reason is the same one that governs evidence
 * classification: a generator asked to self-label drifts toward the labels it
 * thinks are wanted, and "we have security tests" is exactly the claim that
 * must not be made loosely.
 *
 * So each rule below keys off something structural — an auth check in the
 * source, a request assertion, a cross-feature span — rather than off the
 * scenario's wording.
 *
 * The honesty constraint matters most for `security`. A test only counts as
 * security testing if it exercises a control the application actually
 * implements. Probing for a vulnerability the platform has no evidence of
 * would be inventing a requirement, which is the failure this whole system
 * exists to prevent.
 */

export interface DisciplineContext {
  feature: Feature;
  packet?: EvidencePacket;
  /** True when the scenario spans more than one feature. */
  crossFeature: boolean;
}

export function deriveDisciplines(
  spec: Pick<
    TestSpecification,
    | 'scenario_category'
    | 'test_type'
    | 'test_level'
    | 'steps'
    | 'expected_results'
    | 'covers_validations'
    | 'classification'
    | 'runtime_setup'
    | 'involved_features'
    | 'title'
  >,
  context: DisciplineContext,
): TestDiscipline[] {
  const disciplines = new Set<TestDiscipline>();
  const { feature } = context;

  const hasInteraction = spec.steps.some((s) => ['fill', 'click', 'select', 'check', 'uncheck', 'press', 'upload'].includes(s.action));
  const assertsRequest = spec.expected_results.some((r) => r.observable === 'request-issued');
  const assertsElement = spec.expected_results.some((r) => ['element-visible', 'element-state'].includes(r.observable));
  const hasAuthEvidence = feature.auth_requirements.length > 0;

  // --- functional --------------------------------------------------------
  // Exercising an implemented operation through the UI. The default for any
  // scenario that drives the feature and checks an outcome.
  if (hasInteraction && (assertsRequest || assertsElement || spec.covers_validations.length)) {
    disciplines.add('functional');
  }

  // --- end-to-end --------------------------------------------------------
  // A complete task, start to finish. Either it spans features, or it walks a
  // traced chain that actually reached the data layer — both mean the test
  // covers more than one unit of implementation.
  const spansFeatures = context.crossFeature || spec.involved_features.length > 1;
  const reachesDataLayer = feature.flows.some(
    (flow) => flow.completeness === 'complete' && flow.steps.some((step) => step.layer === 'data'),
  );
  const startsAtEntryPoint = spec.steps.some((s) => s.action === 'goto');

  if (spansFeatures || (startsAtEntryPoint && reachesDataLayer && hasInteraction)) {
    disciplines.add('end-to-end');
  }

  // --- role-based-access -------------------------------------------------
  // Only when the implementation establishes that a restriction exists.
  // Without that evidence this would be testing an access rule nobody wrote.
  if (hasAuthEvidence && (spec.scenario_category === 'permission' || spec.test_level === 'permission')) {
    disciplines.add('role-based-access');
  }

  // --- ui-ux -------------------------------------------------------------
  // Rendering and control state. Presence checks qualify; so does any
  // assertion about what the user can see or interact with.
  if (spec.test_type === 'ui' || assertsElement) {
    disciplines.add('ui-ux');
  }

  // --- api ---------------------------------------------------------------
  // The test observes the request the backend receives. This is the only
  // backend contract Phase 1 can check without executing the server.
  if (assertsRequest || feature.implementation.api_calls.length > 0) {
    if (assertsRequest) disciplines.add('api');
  }

  // --- security ----------------------------------------------------------
  for (const discipline of deriveSecurityDisciplines(spec, context)) {
    disciplines.add(discipline);
  }

  // --- regression --------------------------------------------------------
  // Only evidence-backed scenarios belong in a regression suite. An
  // exploratory test asserts nothing, so re-running it can never tell you
  // that something broke — including it would make the suite look stronger
  // than it is.
  if (spec.classification === 'implementation-backed' || spec.classification === 'requirement-backed') {
    disciplines.add('regression');
  }

  // Every scenario is at least one thing. A scenario that drives the UI but
  // asserts nothing verifiable is still exercising the interface.
  if (!disciplines.size) disciplines.add(hasInteraction ? 'functional' : 'ui-ux');

  return [...disciplines].sort();
}

/**
 * Security disciplines, each requiring specific evidence.
 *
 * Deliberately narrow. Static analysis can establish that a control EXISTS and
 * that a test exercises it. It cannot establish that the application is
 * vulnerable — claiming otherwise would be a fabricated finding with real
 * consequences.
 */
function deriveSecurityDisciplines(
  spec: Parameters<typeof deriveDisciplines>[0],
  context: DisciplineContext,
): TestDiscipline[] {
  const { feature } = context;
  const result: TestDiscipline[] = [];

  const hasAuthEvidence = feature.auth_requirements.length > 0;

  // Access control: exercising an authentication or authorization check that
  // the source shows is enforced.
  const exercisesAccessControl =
    hasAuthEvidence &&
    (spec.scenario_category === 'permission' ||
      spec.runtime_setup?.kind === 'anonymous-session' ||
      spec.runtime_setup?.kind === 'clear-session');

  // Input validation enforced server-side: submitting a value the backend
  // rejects is a check that the rejection is not client-side only.
  const exercisesServerValidation = spec.covers_validations.some((ruleId) => {
    const rule = feature.validations.find((v) => v.rule_id === ruleId);
    return rule && (rule.layer === 'backend' || rule.layer === 'data');
  });

  // A credential field present in the feature means auth data is handled here.
  const handlesCredentials = feature.ui_elements.some(
    (element) =>
      element.input_type === 'password' ||
      /password|passwd|secret|token|apikey|api_key/i.test(`${element.name ?? ''} ${element.label ?? ''}`),
  );

  if (exercisesAccessControl || exercisesServerValidation || (handlesCredentials && spec.scenario_category === 'negative')) {
    result.push('security');
  }

  return result;
}

/** Human-readable labels, used in reports and the UI. */
export const DISCIPLINE_LABELS: Record<TestDiscipline, string> = {
  functional: 'Functional',
  'end-to-end': 'End-to-End',
  'role-based-access': 'Role-Based Access',
  'ui-ux': 'UI/UX',
  api: 'API',
  security: 'Security',
  regression: 'Regression',
};

export const DISCIPLINE_DESCRIPTIONS: Record<TestDiscipline, string> = {
  functional: 'Checks that a feature of the application works as implemented.',
  'end-to-end': 'Checks that a complete task works from start to finish, usually across features.',
  'role-based-access': 'Checks that each user sees only what they are permitted to.',
  'ui-ux': 'Checks that screens, controls and states display correctly.',
  api: 'Checks that the backend receives and returns the expected data.',
  security: 'Exercises an access control or server-side validation the implementation enforces.',
  regression: 'Evidence-backed behaviour worth re-running after every change.',
};

/**
 * Which disciplines a feature could support, and which are out of reach.
 *
 * Used for coverage reporting: "this feature has no security tests" is only a
 * gap if the feature actually implements a security control. Otherwise it is
 * simply not applicable, and reporting it as missing would push someone to
 * write a test for a control that does not exist.
 */
export function applicableDisciplines(feature: Feature): {
  applicable: TestDiscipline[];
  not_applicable: Array<{ discipline: TestDiscipline; reason: string }>;
} {
  const applicable: TestDiscipline[] = ['functional', 'regression'];
  const notApplicable: Array<{ discipline: TestDiscipline; reason: string }> = [];

  const interactable = feature.ui_elements.filter((e) =>
    ['input', 'textarea', 'select', 'button', 'checkbox', 'radio', 'link'].includes(e.kind),
  );

  if (interactable.length) applicable.push('ui-ux');
  else notApplicable.push({ discipline: 'ui-ux', reason: 'No interactable UI element was found for this feature.' });

  if (feature.implementation.api_calls.length || feature.implementation.routes.length) {
    applicable.push('api');
  } else {
    notApplicable.push({ discipline: 'api', reason: 'No API call or route was traced for this feature.' });
  }

  if (feature.auth_requirements.length) {
    applicable.push('role-based-access');
    applicable.push('security');
  } else {
    notApplicable.push({
      discipline: 'role-based-access',
      reason: 'No authentication or authorization check was found. Testing access rules here would mean inventing them.',
    });
    // Server-side validation is the other route into security testing.
    const hasServerValidation = feature.validations.some((v) => v.layer === 'backend' || v.layer === 'data');
    if (hasServerValidation) applicable.push('security');
    else {
      notApplicable.push({
        discipline: 'security',
        reason: 'No access control or server-side validation was found for this feature.',
      });
    }
  }

  const reachesDataLayer = feature.flows.some((f) => f.completeness === 'complete');
  const hasRelations = feature.related_features.some((r) => r.relationship === 'shares-entity');

  if (reachesDataLayer || hasRelations) {
    applicable.push('end-to-end');
  } else {
    notApplicable.push({
      discipline: 'end-to-end',
      reason: 'No complete implementation chain was traced, and no other feature shares its data.',
    });
  }

  return { applicable: [...new Set(applicable)].sort(), not_applicable: notApplicable };
}
