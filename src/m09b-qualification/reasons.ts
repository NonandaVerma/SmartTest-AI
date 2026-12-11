import type {
  AppModule,
  Feature,
  FunctionalityRegistry,
  ReviewEvidenceRef,
  ReviewReason,
  ReviewReasonCode,
  ScriptValidationIssue,
  SpecDecision,
  TestSpecification,
} from '../core/types';

type RegistryApiBinding = FunctionalityRegistry['api_bindings'][number];

/**
 * Turns a check result into something a QA engineer can act on.
 *
 * The product brief is specific about the bar here: "Backend behavior
 * unknown" is not acceptable; the reason has to name the endpoint, the
 * handler if one is known, and what to go verify. That only works if the
 * reason is built from the actual check message and the actual feature
 * evidence rather than a fixed per-code template — a template can describe a
 * category of problem, but only the data can describe *this* problem.
 */

/** Maps an M07 check name to the reason code that best describes its failure. */
const CHECK_TO_REASON: Record<string, ReviewReasonCode> = {
  'feature-exists-in-registry': 'SOURCE_ANALYSIS_INCOMPLETE',
  'evidence-references-resolve': 'SOURCE_ANALYSIS_INCOMPLETE',
  'validation-rules-belong-to-feature': 'SOURCE_ANALYSIS_INCOMPLETE',
  'expected-results-supported': 'ASSERTION_NOT_SUPPORTED',
  'has-verifiable-outcome': 'OUTCOME_NOT_ESTABLISHED',
  'no-unsupported-business-rules': 'ASSERTION_NOT_SUPPORTED',
  'classification-policy': 'OUTCOME_NOT_ESTABLISHED',
  'targets-exist-in-implementation': 'LOCATOR_UNRESOLVED',
  'preconditions-achievable': 'PRECONDITION_UNVERIFIED',
  'authorization-claim-supported': 'AUTH_REQUIREMENT_UNKNOWN',
  'environment-and-isolation': 'PRECONDITION_UNVERIFIED',
  'not-duplicate': 'DUPLICATE_CANDIDATE',
  'scenario-relevant': 'SCENARIO_NOT_RELEVANT',
  'obligation-not-redundant': 'SCENARIO_NOT_RELEVANT',
  'title-action-alignment': 'SCENARIO_SEMANTICALLY_INCONSISTENT',
  'action-sequence-completeness': 'SCENARIO_SEMANTICALLY_INCONSISTENT',
  'positive-scenario-data-validity': 'SCENARIO_SEMANTICALLY_INCONSISTENT',
};

const REASON_TITLES: Record<ReviewReasonCode, string> = {
  OUTCOME_NOT_ESTABLISHED: 'Expected behaviour is not established',
  BACKEND_FLOW_UNRESOLVED: 'Frontend request cannot be fully traced to backend behaviour',
  PRECONDITION_UNVERIFIED: 'Required initial state is not established',
  LOCATOR_UNRESOLVED: 'No sufficiently supported locator is available',
  AUTH_REQUIREMENT_UNKNOWN: 'Authentication or authorization behaviour is unclear',
  CROSS_MODULE_LINK_MISSING: 'Relationship between involved features is not established',
  SOURCE_ANALYSIS_INCOMPLETE: 'Relevant implementation was not fully analysed',
  SCRIPT_VALIDATION_FAILED: 'Generated script has validation problems',
  ASSERTION_NOT_SUPPORTED: 'An expected result lacks adequate evidence',
  DUPLICATE_CANDIDATE: 'Equivalent coverage already exists',
  FEATURE_OWNERSHIP_UNCERTAIN: 'Functional module assignment is uncertain',
  GHERKIN_SPEC_INCONSISTENT: 'Gherkin does not accurately represent the specification',
  SCENARIO_NOT_RELEVANT: 'Scenario does not exercise this feature meaningfully',
  BACKEND_ROUTE_INFERRED: 'Backend handler was inferred from convention, not a declared route',
  SCENARIO_SEMANTICALLY_INCONSISTENT: 'Title or objective does not match what the scenario actually does',
};

const SUGGESTED_INVESTIGATION: Record<ReviewReasonCode, string[]> = {
  OUTCOME_NOT_ESTABLISHED: [
    'Exercise this situation manually and record what the application actually does.',
    'If a handler or service owns this behaviour, inspect it directly rather than inferring from the UI.',
  ],
  BACKEND_FLOW_UNRESOLVED: [
    'Locate the handler the frontend request targets and confirm what it does with the request.',
    'Confirm the response shape before adding an assertion on it.',
  ],
  PRECONDITION_UNVERIFIED: [
    'Confirm what state the application must be in before this scenario runs, and how a test can reach it.',
  ],
  LOCATOR_UNRESOLVED: [
    'Check whether the element exists in the rendered DOM — a locator can exist in source and never render.',
    'If it exists, add a stable test id or role+name combination source-side rather than relying on text.',
  ],
  AUTH_REQUIREMENT_UNKNOWN: [
    'Confirm what authentication state this feature requires, and how a test can establish it.',
  ],
  CROSS_MODULE_LINK_MISSING: [
    'Confirm how the involved features actually interact at runtime before asserting a cross-feature outcome.',
  ],
  SOURCE_ANALYSIS_INCOMPLETE: [
    'Re-run analysis with broader scope if this file or symbol was excluded or truncated.',
    'Confirm the claim directly against source before trusting it.',
  ],
  SCRIPT_VALIDATION_FAILED: ['Open the script validation report for the specific issues raised against this script.'],
  ASSERTION_NOT_SUPPORTED: [
    'Confirm the expected result against source, then either find the missing evidence or soften the assertion.',
  ],
  DUPLICATE_CANDIDATE: ['Compare against the case this duplicates; keep whichever is more complete and reject the other.'],
  FEATURE_OWNERSHIP_UNCERTAIN: [
    'Confirm which functional module actually owns this feature before trusting module-level reporting for it.',
  ],
  GHERKIN_SPEC_INCONSISTENT: ['Compare the Gherkin text against the specification steps and correct the mismatch.'],
  SCENARIO_NOT_RELEVANT: ['Confirm whether this scenario is worth keeping, or rewrite it against a real interaction.'],
  BACKEND_ROUTE_INFERRED: [
    "Open the framework's routing configuration and confirm the request really reaches the handler named here.",
    'If the route is overridden there, the server-side effect this test expects may belong to a different handler entirely.',
  ],
  SCENARIO_SEMANTICALLY_INCONSISTENT: [
    'Re-read the title and objective against the actual steps and test data, and correct whichever one is wrong.',
  ],
};

/** Build one ReviewReason from a failed (or note-worthy) M07 check. */
export function reasonFromCheck(
  check: SpecDecision['checks'][number],
  spec: TestSpecification,
  feature: Feature | undefined,
): ReviewReason {
  const code = CHECK_TO_REASON[check.check] ?? 'SOURCE_ANALYSIS_INCOMPLETE';
  const refined = refineCode(code, check.message);

  return {
    code: refined,
    severity: check.severity,
    title: REASON_TITLES[refined],
    detail: check.message,
    missing_evidence: deriveMissingEvidence(refined, check.message),
    existing_evidence: deriveExistingEvidence(refined, feature),
    affected_checks: [check.check],
    suggested_investigation: SUGGESTED_INVESTIGATION[refined],
    resolution_criteria: resolutionCriteria(refined, spec),
  };
}

/**
 * Some M07 checks cover more than one underlying situation, distinguishable
 * only by the message text — "preconditions-achievable" fails for both a
 * missing entry point and an undeclared auth precondition, and conflating
 * them loses exactly the specificity the review workflow depends on.
 */
function refineCode(code: ReviewReasonCode, message: string): ReviewReasonCode {
  if (code === 'PRECONDITION_UNVERIFIED' && /authenticat|logged in|session|credential/i.test(message)) {
    return 'AUTH_REQUIREMENT_UNKNOWN';
  }
  return code;
}

function deriveMissingEvidence(code: ReviewReasonCode, message: string): string[] {
  switch (code) {
    case 'LOCATOR_UNRESOLVED':
      return ['A UI element matching the test target, found in source'];
    case 'OUTCOME_NOT_ESTABLISHED':
    case 'ASSERTION_NOT_SUPPORTED':
      return ['Source evidence establishing the expected outcome'];
    case 'AUTH_REQUIREMENT_UNKNOWN':
      return ['A declared authentication precondition, or confirmation none is required'];
    case 'PRECONDITION_UNVERIFIED':
      return ['An established entry point or initial state for this scenario'];
    case 'BACKEND_FLOW_UNRESOLVED':
      return ['A resolved route binding the frontend request to its backend handler'];
    default:
      return [message];
  }
}

function deriveExistingEvidence(code: ReviewReasonCode, feature: Feature | undefined): ReviewEvidenceRef[] {
  if (!feature) return [];

  // Point at whatever evidence the feature already carries that is closest to
  // the problem, so a reviewer starts from something rather than nothing.
  const first = feature.source_evidence[0];
  if (!first) return [];

  if (code === 'LOCATOR_UNRESOLVED' || code === 'OUTCOME_NOT_ESTABLISHED' || code === 'ASSERTION_NOT_SUPPORTED') {
    return [
      {
        evidence_id: first.evidence_id,
        file: first.file,
        line_start: first.line_start,
        line_end: first.line_end,
        symbol: first.symbol,
        note: 'Existing analysed evidence for this feature — not necessarily the relevant line, but the nearest known reference.',
      },
    ];
  }

  return [];
}

function resolutionCriteria(code: ReviewReasonCode, spec: TestSpecification): string[] {
  switch (code) {
    case 'LOCATOR_UNRESOLVED':
      return ['A source-backed locator exists for every interaction target in this scenario.'];
    case 'OUTCOME_NOT_ESTABLISHED':
    case 'ASSERTION_NOT_SUPPORTED':
      return [`Every expected result in "${spec.title}" is backed by implementation evidence, or is removed.`];
    case 'AUTH_REQUIREMENT_UNKNOWN':
      return ['The scenario declares an explicit, source-backed authentication precondition.'];
    case 'DUPLICATE_CANDIDATE':
      return ['Confirmed as genuinely distinct coverage, or formally merged with the case it duplicates.'];
    case 'SCENARIO_SEMANTICALLY_INCONSISTENT':
      return [`The title, objective, steps and test data of "${spec.title}" all describe the same behaviour.`];
    default:
      return ['The underlying check passes on re-validation.'];
  }
}

/** Build a ReviewReason from a rejected or needs-review script validation issue. */
export function reasonFromScriptIssue(issue: ScriptValidationIssue): ReviewReason {
  return {
    code: 'SCRIPT_VALIDATION_FAILED',
    severity: issue.severity === 'info' ? 'minor' : issue.severity,
    title: REASON_TITLES.SCRIPT_VALIDATION_FAILED,
    detail: issue.message,
    missing_evidence: [],
    existing_evidence: [],
    affected_checks: [issue.check],
    suggested_investigation: issue.fix_hint
      ? [issue.fix_hint, ...SUGGESTED_INVESTIGATION.SCRIPT_VALIDATION_FAILED]
      : SUGGESTED_INVESTIGATION.SCRIPT_VALIDATION_FAILED,
    resolution_criteria: ['The generated script passes this check without a correction attempt.'],
  };
}

export function reasonForUncertainOwnership(feature: Feature, module: AppModule | undefined): ReviewReason | undefined {
  if (!module || module.confidence >= 0.55) return undefined;

  return {
    code: 'FEATURE_OWNERSHIP_UNCERTAIN',
    severity: 'minor',
    title: REASON_TITLES.FEATURE_OWNERSHIP_UNCERTAIN,
    detail:
      `"${feature.name}" is reported under module "${module.name}", but that grouping was built from weak signals ` +
      `(confidence ${module.confidence.toFixed(2)}) and may not reflect the application's real functional boundaries.`,
    missing_evidence: ['A stronger grouping signal — shared routes, imports, or an explicit module override'],
    existing_evidence: module.grouping_evidence.slice(0, 2).map((e) => ({
      file: e.files[0],
      note: e.detail,
    })),
    affected_checks: ['module-confidence'],
    suggested_investigation: SUGGESTED_INVESTIGATION.FEATURE_OWNERSHIP_UNCERTAIN,
    resolution_criteria: ['The module assignment is confirmed or corrected via --module-overrides.'],
  };
}

/**
 * A request that DOES resolve to a handler, but only because a framework
 * convention says it should — no declared route was found.
 *
 * `reasonForUnresolvedBackend` below cannot cover this: it fires on
 * `resolution !== 'resolved'`, and a convention-derived binding reports
 * `'resolved'`. So before this, a handler the platform guessed from a folder
 * layout was presented exactly like one read out of a routing table, which is
 * precisely what the architecture forbids ("never present an inferred handler
 * as fully verified").
 *
 * Generic by construction: it reads the route's own evidence
 * (`type: 'convention'` or `verification: 'inferred'`), which every extractor
 * already sets. Any convention-routed framework in any language — ColdBox,
 * Rails, Django, Laravel, ASP.NET MVC — is covered without naming one.
 */
export function reasonForInferredBackendRoute(
  feature: Feature,
  bindings: RegistryApiBinding[],
): ReviewReason | undefined {
  const calledPaths = new Set(feature.implementation.api_calls.map((c) => c.url));
  if (!calledPaths.size) return undefined;

  const inferred = bindings.filter((b) => {
    if (!calledPaths.has(b.call.url) || b.resolution !== 'resolved' || !b.route) return false;
    return b.route.evidence.type === 'convention' || b.route.evidence.verification === 'inferred';
  });

  if (!inferred.length) return undefined;

  const sample = inferred[0];
  const route = sample.route!;
  const handler = route.handler_symbol ? `${route.handler_symbol}()` : route.path;

  return {
    code: 'BACKEND_ROUTE_INFERRED',
    severity: 'major',
    title: REASON_TITLES.BACKEND_ROUTE_INFERRED,
    detail:
      `The request "${sample.call.method} ${sample.call.url}" was matched to ${handler} by ` +
      `${route.framework ?? 'a framework'} convention, not by a declared route. The mapping is plausible but ` +
      'unconfirmed — routing configuration the analysis cannot see may send this request elsewhere, so any expected ' +
      "result describing this handler's server-side effect is not established.",
    missing_evidence: ['A declared route mapping this request to a specific handler'],
    existing_evidence: [
      {
        evidence_id: route.evidence.evidence_id,
        file: route.evidence.file,
        line_start: route.evidence.line_start,
        line_end: route.evidence.line_end,
        symbol: route.handler_symbol,
        note: route.evidence.note ?? 'Handler matched by framework convention.',
      },
    ],
    affected_checks: ['api-binding-resolution'],
    suggested_investigation: SUGGESTED_INVESTIGATION.BACKEND_ROUTE_INFERRED,
    resolution_criteria: [
      'The routing configuration confirms this request reaches this handler, or the scenario stops asserting the server-side effect.',
    ],
  };
}

export function reasonForUnresolvedBackend(feature: Feature, bindings: RegistryApiBinding[]): ReviewReason | undefined {
  const calledPaths = new Set(feature.implementation.api_calls.map((c) => c.url));
  if (!calledPaths.size) return undefined;

  const unresolved = bindings.filter(
    (b) => calledPaths.has(b.call.url) && b.resolution !== 'resolved',
  );
  if (!unresolved.length) return undefined;

  const sample = unresolved[0];

  return {
    code: 'BACKEND_FLOW_UNRESOLVED',
    severity: 'major',
    title: REASON_TITLES.BACKEND_FLOW_UNRESOLVED,
    detail:
      `The frontend issues a request to "${sample.call.url}", but the platform could not resolve which backend ` +
      `handler serves it (${sample.resolution}${sample.note ? `: ${sample.note}` : ''}). ` +
      'An expected result describing the server-side effect of this request is not established.',
    missing_evidence: ['A resolved route or handler definition matching this request'],
    existing_evidence: [{ note: `Request evidence: ${sample.call.method} ${sample.call.url}` }],
    affected_checks: ['api-binding-resolution'],
    suggested_investigation: SUGGESTED_INVESTIGATION.BACKEND_FLOW_UNRESOLVED,
    resolution_criteria: ['The route resolves to a specific handler, or the scenario is scoped to not assert the server-side effect.'],
  };
}
