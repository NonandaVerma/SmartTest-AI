import type { PlatformConfig } from '../core/config';
import { stableId } from '../core/ids';
import type {
  EvidencePacket,
  Feature,
  GuardrailFinding,
  TestQualityAssessment,
  TestSpecification,
} from '../core/types';

/**
 * Deterministic generation guardrails and quality scoring.
 *
 * Nothing here consults a model. That is the point: the architecture requires
 * that the system which generates a test is never the sole authority that
 * approves it, and prompt-level instructions are advisory at best. These checks
 * are code, and they run on every scenario regardless of which provider
 * produced it - including the heuristic one.
 *
 * The scoring policy has one inviolable rule, stated explicitly in the
 * architecture: a weighted score must never override a critical failure. A
 * scenario that references a nonexistent feature or invents a business rule is
 * rejected even if it scores perfectly on everything else. `assessQuality`
 * enforces that by banding on `critical_failures` before it looks at `score`.
 */

export interface GuardrailContext {
  packet: EvidencePacket;
  feature: Feature;
  /** Specs already accepted, for duplicate detection. */
  existing: TestSpecification[];
  config: PlatformConfig;
}

export function runGuardrails(spec: TestSpecification, context: GuardrailContext): TestQualityAssessment {
  const critical: GuardrailFinding[] = [];
  const findings: GuardrailFinding[] = [];

  const featureExistence = checkFeatureExistence(spec, context, critical);
  const implementationEvidence = checkImplementationEvidence(spec, context, critical, findings);
  const expectedResults = checkExpectedResults(spec, context, critical, findings);
  const feasibility = checkFeasibility(spec, context, findings);
  const alignment = checkUiApiAlignment(spec, context, critical, findings);
  const nonDuplication = checkDuplication(spec, context, findings);

  checkInventedBusinessRules(spec, context, critical);
  checkUnknownViolations(spec, context, critical);
  checkClassificationHonesty(spec, critical, findings);
  checkCrossFeatureClaims(spec, context, critical);

  return assessQuality(
    {
      feature_existence: featureExistence,
      implementation_evidence: implementationEvidence,
      expected_result_correctness: expectedResults,
      feasibility,
      ui_api_alignment: alignment,
      non_duplication: nonDuplication,
    },
    critical,
    findings,
    context.config,
  );
}

/**
 * Combine dimension scores into a band.
 * Critical failures short-circuit; the weighted score only decides between the
 * non-rejected bands.
 */
export function assessQuality(
  dimensions: TestQualityAssessment['dimensions'],
  criticalFailures: GuardrailFinding[],
  findings: GuardrailFinding[],
  config: PlatformConfig,
): TestQualityAssessment {
  const weights = config.testIntelligence.weights;

  const score =
    (dimensions.feature_existence * weights.feature_existence +
      dimensions.implementation_evidence * weights.implementation_evidence +
      dimensions.expected_result_correctness * weights.expected_result_correctness +
      dimensions.feasibility * weights.feasibility +
      dimensions.ui_api_alignment * weights.ui_api_alignment +
      dimensions.non_duplication * weights.non_duplication) *
    100;

  const rounded = Number(score.toFixed(1));

  // A critical failure is dispositive. No score can buy it back.
  const band: TestQualityAssessment['band'] = criticalFailures.length
    ? 'reject'
    : rounded >= config.testIntelligence.acceptThreshold
      ? 'strong'
      : rounded >= config.testIntelligence.reviewThreshold
        ? 'accept-with-review'
        : rounded >= config.testIntelligence.investigateThreshold
          ? 'needs-investigation'
          : 'reject';

  return {
    dimensions,
    score: rounded,
    critical_failures: criticalFailures,
    findings,
    band,
  };
}

// ---------------------------------------------------------------------------
// Check 1: Feature existence
// ---------------------------------------------------------------------------

function checkFeatureExistence(
  spec: TestSpecification,
  context: GuardrailContext,
  critical: GuardrailFinding[],
): number {
  if (!context.packet.allowed_feature_ids.includes(spec.feature_id)) {
    critical.push({
      check: 'feature-existence',
      severity: 'critical',
      message: `Test references feature "${spec.feature_id}", which is not in the registry for this packet.`,
      detail: `Allowed: ${context.packet.allowed_feature_ids.join(', ')}`,
    });
    return 0;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Check 2: Implementation evidence
// ---------------------------------------------------------------------------

function checkImplementationEvidence(
  spec: TestSpecification,
  context: GuardrailContext,
  critical: GuardrailFinding[],
  findings: GuardrailFinding[],
): number {
  const allowed = new Set(context.packet.allowed_evidence_ids);

  const cited = [
    ...spec.evidence_refs,
    ...spec.steps.flatMap((s) => s.evidence_refs),
    ...spec.expected_results.flatMap((r) => r.evidence_refs),
  ];

  const fabricated = cited.filter((id) => !allowed.has(id));
  if (fabricated.length) {
    // Citing an evidence id that does not exist is fabrication of the proof
    // itself, which is strictly worse than citing nothing.
    critical.push({
      check: 'implementation-evidence',
      severity: 'critical',
      message: `Test cites ${fabricated.length} evidence reference(s) that do not exist.`,
      detail: fabricated.slice(0, 5).join(', '),
    });
    return 0;
  }

  // Validation rule ids must also be real.
  const knownRules = new Set(context.packet.verified_validations.map((v) => v.rule_id));
  const invalidRules = spec.covers_validations.filter((id) => !knownRules.has(id));
  if (invalidRules.length) {
    critical.push({
      check: 'implementation-evidence',
      severity: 'critical',
      message: `Test claims to cover validation rule(s) that were never found in source: ${invalidRules.join(', ')}.`,
    });
    return 0;
  }

  const interactionSteps = spec.steps.filter((s) => s.action !== 'goto' && s.action !== 'wait');
  const stepsWithEvidence = interactionSteps.filter((s) => s.evidence_refs.length > 0);

  if (!interactionSteps.length) {
    findings.push({
      check: 'implementation-evidence',
      severity: 'major',
      message: 'Test contains no interaction steps.',
    });
    return 0.3;
  }

  const ratio = stepsWithEvidence.length / interactionSteps.length;
  if (ratio < 0.5) {
    findings.push({
      check: 'implementation-evidence',
      severity: 'major',
      message: `Only ${stepsWithEvidence.length} of ${interactionSteps.length} interaction steps cite supporting evidence.`,
    });
  }

  return Math.max(0.2, ratio);
}

// ---------------------------------------------------------------------------
// Check 3: Expected-result verification
// ---------------------------------------------------------------------------

/**
 * Validated independently of the actions, because a test can have perfectly
 * valid steps and a completely invented expectation - the exact failure mode
 * the architecture calls out (click Save → "redirects to /dashboard").
 */
function checkExpectedResults(
  spec: TestSpecification,
  context: GuardrailContext,
  critical: GuardrailFinding[],
  findings: GuardrailFinding[],
): number {
  if (!spec.expected_results.length) {
    critical.push({
      check: 'expected-result',
      severity: 'critical',
      message: 'Test has no expected results; it cannot verify anything.',
    });
    return 0;
  }

  const allowed = new Set(context.packet.allowed_evidence_ids);
  const endpointPaths = context.packet.backend.endpoints.map((e) => e.path);
  const entryPaths = context.packet.frontend.entry_points.map((e) => e.path);

  let backedCount = 0;

  for (const result of spec.expected_results) {
    const assertion = result.assertion.toLowerCase();

    if (result.evidence_backed) {
      // A claim of evidence must actually be supported.
      const hasRefs = result.evidence_refs.some((id) => allowed.has(id));

      const isRequestClaim =
        result.observable === 'request-issued' && endpointPaths.some((p) => result.assertion.includes(p));

      if (!hasRefs && !isRequestClaim) {
        critical.push({
          check: 'expected-result',
          severity: 'critical',
          message: `Expected result claims to be evidence-backed but cites no valid evidence: "${result.assertion}"`,
        });
        continue;
      }
      backedCount++;
    }

    // Outcomes that static analysis cannot establish, asserted as fact.
    const UNVERIFIABLE_CLAIMS: Array<{ pattern: RegExp; what: string }> = [
      { pattern: /\bredirect(?:s|ed)?\s+to\b|\bnavigat(?:es|ed)\s+to\b/, what: 'a post-action redirect' },
      { pattern: /\bsuccess (?:message|notification|toast|banner|alert)\b/, what: 'a success message' },
      { pattern: /\bsaved (?:to|in) the database\b|\bpersisted\b|\bstored in\b/, what: 'database persistence' },
      { pattern: /\bemail (?:is )?sent\b|\bnotification (?:is )?sent\b/, what: 'an outbound notification' },
      { pattern: /\bappears? in the list\b|\blist (?:is )?(?:refreshed|updated)\b/, what: 'a list refresh' },
      { pattern: /\brecord count\b|\btotal (?:increases|decreases)\b/, what: 'a record count change' },
    ];

    for (const { pattern, what } of UNVERIFIABLE_CLAIMS) {
      if (!pattern.test(assertion)) continue;

      if (result.evidence_backed) {
        critical.push({
          check: 'expected-result',
          severity: 'critical',
          message: `Expected result asserts ${what} as established behaviour, which static analysis cannot determine: "${result.assertion}"`,
          detail: 'Mark it evidence_backed: false, or remove it.',
        });
      } else {
        findings.push({
          check: 'expected-result',
          severity: 'minor',
          message: `Expected result references ${what}; correctly marked as not evidence-backed.`,
        });
      }
    }

    // A URL assertion must name a path the analysis actually found.
    if (result.observable === 'url') {
      const mentioned = result.assertion.match(/\/[\w\-/{}:.]*/g) ?? [];
      const unknownPaths = mentioned.filter(
        (path) => path.length > 1 && ![...endpointPaths, ...entryPaths].some((known) => known.includes(path)),
      );
      if (unknownPaths.length && result.evidence_backed) {
        critical.push({
          check: 'expected-result',
          severity: 'critical',
          message: `Expected result asserts navigation to URL(s) not found in the analysed source: ${unknownPaths.join(', ')}`,
        });
      }
    }
  }

  // The dimension measures how much of the test is actually verifiable.
  const ratio = backedCount / spec.expected_results.length;

  if (ratio === 0) {
    findings.push({
      check: 'expected-result',
      severity: 'major',
      message: 'No expected result in this test is evidence-backed; it can only be an exploratory item.',
    });
  }

  return ratio;
}

// ---------------------------------------------------------------------------
// Check 4: Feasibility
// ---------------------------------------------------------------------------

function checkFeasibility(
  spec: TestSpecification,
  context: GuardrailContext,
  findings: GuardrailFinding[],
): number {
  let score = 1;

  // Can Playwright reach the page?
  const needsNavigation = spec.steps.some((s) => s.action === 'goto');
  if (needsNavigation && !context.packet.frontend.entry_points.length) {
    findings.push({
      check: 'feasibility',
      severity: 'major',
      message: 'Test navigates to a URL but no entry point was established for this feature.',
    });
    score -= 0.35;
  }

  // Can Playwright find the elements?
  const targets = spec.steps.filter((s) => s.target && s.action !== 'goto').map((s) => s.target!);
  const resolvable = targets.filter((target) => resolveTargetLocator(target, context.packet) !== undefined);

  if (targets.length && resolvable.length < targets.length) {
    const missing = targets.filter((t) => !resolveTargetLocator(t, context.packet));
    findings.push({
      check: 'feasibility',
      severity: 'major',
      message: `${missing.length} step target(s) have no locator derivable from source: ${missing.slice(0, 4).join(', ')}`,
    });
    score -= 0.3 * (missing.length / targets.length);
  }

  // Are credentials available?
  if (context.packet.auth_requirements.length) {
    findings.push({
      check: 'feasibility',
      severity: 'minor',
      message: 'Feature requires authentication; the test needs credentials supplied at execution time.',
    });
    score -= 0.1;
  }

  // Unsafe side effects - a destructive test against shared data needs setup.
  if (spec.test_type !== 'ui' && /delete|remove|destroy|purge/i.test(spec.title)) {
    findings.push({
      check: 'feasibility',
      severity: 'minor',
      message: 'Test performs a destructive operation; it requires isolated test data to be safe to run.',
    });
    score -= 0.1;
  }

  // Can the outcome be observed at all?
  const observable = spec.expected_results.some((r) => r.observable !== 'unknown');
  if (!observable) {
    findings.push({
      check: 'feasibility',
      severity: 'major',
      message: 'No expected result has a determinable observable; the test cannot verify anything at runtime.',
    });
    score -= 0.3;
  }

  return Math.max(0, Number(score.toFixed(3)));
}

// ---------------------------------------------------------------------------
// Check 5: UI / API alignment
// ---------------------------------------------------------------------------

function checkUiApiAlignment(
  spec: TestSpecification,
  context: GuardrailContext,
  critical: GuardrailFinding[],
  findings: GuardrailFinding[],
): number {
  const { packet } = context;

  const knownFields = new Set(
    packet.frontend.inputs.flatMap((i) => [i.name, i.label].filter(Boolean).map((v) => v!.toLowerCase())),
  );
  const knownActions = new Set(
    packet.frontend.actions.map((a) => a.text).filter(Boolean).map((v) => v!.toLowerCase()),
  );

  const invented: string[] = [];

  for (const step of spec.steps) {
    if (!step.target || step.action === 'goto' || step.action === 'wait') continue;

    const target = step.target.toLowerCase();
    const known =
      knownFields.has(target) ||
      knownActions.has(target) ||
      [...knownFields, ...knownActions].some((k) => k.includes(target) || target.includes(k));

    if (!known) invented.push(step.target);
  }

  if (invented.length) {
    // Interacting with an element that does not exist in source is the
    // clearest possible form of invented functionality.
    critical.push({
      check: 'ui-api-alignment',
      severity: 'critical',
      message: `Test interacts with ${invented.length} element(s) not found in the analysed source: ${invented.slice(0, 5).join(', ')}`,
    });
    return 0;
  }

  // The test's operation should match the endpoint's method.
  const writeSteps = spec.steps.some((s) => ['fill', 'select', 'check', 'upload'].includes(s.action));
  const writeEndpoints = packet.backend.endpoints.filter((e) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(e.method));

  if (writeSteps && packet.backend.endpoints.length && !writeEndpoints.length && spec.test_type !== 'ui') {
    findings.push({
      check: 'ui-api-alignment',
      severity: 'minor',
      message: 'Test fills inputs but only read endpoints were found for this feature.',
    });
    return 0.7;
  }

  return 1;
}

// ---------------------------------------------------------------------------
// Check 6: Duplicate detection
// ---------------------------------------------------------------------------

/**
 * Semantic deduplication on feature + action shape + expected outcome, as the
 * architecture specifies. "Create employee successfully" and "Save a new
 * employee" must collapse to one scenario; title similarity alone would miss
 * that entirely.
 */
function checkDuplication(
  spec: TestSpecification,
  context: GuardrailContext,
  findings: GuardrailFinding[],
): number {
  const signature = scenarioSignature(spec);

  for (const existing of context.existing) {
    if (existing.test_id === spec.test_id) continue;

    const similarity = signatureSimilarity(signature, scenarioSignature(existing));
    if (similarity >= 0.85) {
      findings.push({
        check: 'non-duplication',
        severity: 'major',
        message: `Semantically duplicates ${existing.test_id} ("${existing.title}") — similarity ${(similarity * 100).toFixed(0)}%.`,
      });
      return 0;
    }
    if (similarity >= 0.7) {
      findings.push({
        check: 'non-duplication',
        severity: 'minor',
        message: `Overlaps substantially with ${existing.test_id} ("${existing.title}").`,
      });
      return 0.5;
    }
  }

  return 1;
}

export interface ScenarioSignature {
  featureId: string;
  /** Ordered action+target pairs, normalised. */
  actions: string[];
  /** Normalised outcome claims. */
  outcomes: string[];
  validations: string[];
  testType: string;
}

export function scenarioSignature(spec: TestSpecification): ScenarioSignature {
  return {
    featureId: spec.feature_id,
    actions: spec.steps
      .filter((s) => s.action !== 'wait')
      .map((s) => `${s.action}:${normalize(s.target ?? '')}:${classifyValue(s.value)}`),
    outcomes: spec.expected_results.map((r) => `${r.observable}:${normalize(r.assertion)}`),
    validations: [...spec.covers_validations].sort(),
    testType: spec.test_type,
  };
}

/**
 * A content-derived identifier that survives a re-run, unlike `test_id`.
 *
 * `test_id` (TC001, TC002, ...) is allocated sequentially during one run and
 * answers "which test is this in this run's listing" - a display number, not
 * an identity. Re-running the same repository allocates the same numbers to
 * whatever scenarios happen to be generated in whatever order this time,
 * which means two runs cannot be diffed and nothing can tell "this is the
 * same test case as before" from "this happens to occupy the same slot".
 *
 * `stable_id` answers a different question: what makes this scenario *this*
 * scenario, regardless of when it was generated. It reuses `scenarioSignature`
 * - the same normalised action sequence, outcome claims, validation coverage
 * and test type already used for duplicate detection - plus the scenario
 * category the signature itself does not carry. Two specs with the same
 * stable_id are the same scenario by construction; two with different ones
 * are different scenarios even if a human might describe them similarly,
 * which is the property that keeps this from accidentally merging distinct
 * cases the way a looser identity (e.g. title alone) would.
 */
export function stableScenarioId(spec: TestSpecification): string {
  const signature = scenarioSignature(spec);
  return stableId(
    'STC',
    signature.featureId,
    spec.scenario_category,
    signature.testType,
    signature.actions.join('|'),
    signature.outcomes.join('|'),
    signature.validations.join('|'),
  );
}

export function signatureSimilarity(a: ScenarioSignature, b: ScenarioSignature): number {
  if (a.featureId !== b.featureId) return 0;

  // Tests covering different validation rules are different tests, full stop,
  // even when their action sequences look identical.
  if (a.validations.length || b.validations.length) {
    if (a.validations.join() !== b.validations.join()) return 0;
  }

  // Different test types exercise different things (a boundary test and a
  // positive test share most of their steps by nature).
  if (a.testType !== b.testType) return 0;

  const actionSimilarity = jaccard(new Set(a.actions), new Set(b.actions));
  const outcomeSimilarity = jaccard(new Set(a.outcomes), new Set(b.outcomes));

  // Actions dominate: two tests doing the same thing are duplicates even if
  // they word their expectations differently.
  return actionSimilarity * 0.65 + outcomeSimilarity * 0.35;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  const intersection = [...a].filter((item) => b.has(item)).length;
  const union = new Set([...a, ...b]).size;
  return union ? intersection / union : 0;
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(?:the|a|an|is|are|was|were|be|to|of|in|on|with|and|that|should|must|will|verify|check|ensure)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Bucket a value rather than comparing it literally, so two tests that fill
 * "John Smith" and "Jane Doe" into the same field count as the same action.
 */
function classifyValue(value: string | undefined): string {
  if (value === undefined) return 'none';
  if (value === '') return 'empty';
  if (/^x{10,}$/i.test(value)) return 'overlong';
  if (/^\d+$/.test(value)) return 'numeric';
  if (/@/.test(value)) return value.includes('.') ? 'valid-email' : 'invalid-email';
  if (/invalid|not-a|!!!/.test(value)) return 'invalid';
  return 'valid';
}

// ---------------------------------------------------------------------------
// Check 7: Invented business rules
// ---------------------------------------------------------------------------

/**
 * Catches the specific failure the architecture names: an LLM asserting a
 * business rule nobody implemented ("employee age must be above 18",
 * "duplicate email is rejected", "only admins may delete").
 */
function checkInventedBusinessRules(
  spec: TestSpecification,
  context: GuardrailContext,
  critical: GuardrailFinding[],
): void {
  const { packet } = context;

  const verifiedRuleText = packet.verified_validations.map((v) => v.rule.toLowerCase()).join(' | ');
  const hasAuthEvidence = packet.auth_requirements.length > 0;
  const hasUniquenessRule = packet.verified_validations.some((v) => v.kind === 'uniqueness');

  const RULE_PATTERNS: Array<{ pattern: RegExp; what: string; permitted: () => boolean }> = [
    {
      pattern: /\b(?:duplicate|already exists|must be unique|uniqueness)\b/i,
      what: 'a uniqueness/duplicate-prevention rule',
      permitted: () => hasUniquenessRule,
    },
    {
      pattern: /\bonly (?:admin|administrator|manager|owner)s?\b|\badmin[- ]only\b|\brequires? the \w+ role\b/i,
      what: 'a role restriction',
      permitted: () => hasAuthEvidence,
    },
    {
      pattern: /\bmust be (?:at least |over |above |under )?\d+ years?\b|\bage (?:limit|restriction)\b/i,
      what: 'an age restriction',
      permitted: () => /\bage\b/.test(verifiedRuleText),
    },
    {
      pattern: /\bexport(?:s|ed)? (?:to )?(?:pdf|csv|excel|xlsx)\b|\bdownload(?:s|ed)? (?:the )?(?:report|pdf|csv)\b/i,
      what: 'an export capability',
      permitted: () => packet.category === 'export',
    },
    {
      pattern: /\bapprov(?:al|es|ed)\b|\bworkflow (?:state|status|step)\b|\bsubmitted for review\b/i,
      what: 'an approval workflow',
      permitted: () => packet.category === 'workflow',
    },
    {
      pattern: /\bmandatory field\b|\brequired field\b/i,
      what: 'a required-field rule',
      permitted: () =>
        packet.verified_validations.some((v) => v.kind === 'required') ||
        packet.frontend.inputs.some((i) => i.required),
    },
  ];

  // Only the assertions and the objective make a claim about behaviour; step
  // descriptions narrate actions and should not be policed this way.
  const claimText = [spec.objective, ...spec.expected_results.map((r) => r.assertion)].join(' ');

  for (const { pattern, what, permitted } of RULE_PATTERNS) {
    if (!pattern.test(claimText)) continue;
    if (permitted()) continue;

    // An exploratory item is allowed to raise the question, as long as it does
    // not present the answer as established.
    const assertedAsFact = spec.expected_results.some(
      (r) => pattern.test(r.assertion) && r.evidence_backed,
    );
    if (spec.test_type === 'exploratory' && !assertedAsFact) continue;

    critical.push({
      check: 'invented-business-rule',
      severity: 'critical',
      message: `Test asserts ${what} that was not found anywhere in the analysed source.`,
      detail: `Matched in: "${claimText.match(pattern)?.[0]}"`,
    });
  }
}

// ---------------------------------------------------------------------------
// Check 8: Known-unknown violations
// ---------------------------------------------------------------------------

/**
 * The registry recorded specific things as NOT established. Asserting one of
 * them as fact is a direct contradiction of evidence the platform already
 * holds, which makes it a critical failure rather than a judgement call.
 */
function checkUnknownViolations(
  spec: TestSpecification,
  context: GuardrailContext,
  critical: GuardrailFinding[],
): void {
  const backedAssertions = spec.expected_results.filter((r) => r.evidence_backed);
  if (!backedAssertions.length) return;

  for (const unknown of context.packet.known_unknowns) {
    const subject = unknown.subject.toLowerCase();

    const keywords = subject
      .split(/\s+/)
      .filter((word) => word.length > 4 && !['behaviour', 'behavior', 'this', 'that', 'feature'].includes(word));

    if (!keywords.length) continue;

    for (const result of backedAssertions) {
      const assertion = result.assertion.toLowerCase();
      const matches = keywords.filter((keyword) => assertion.includes(keyword));

      // Require a strong overlap so a single common word does not trip this.
      if (matches.length >= Math.min(2, keywords.length)) {
        critical.push({
          check: 'known-unknown-violation',
          severity: 'critical',
          message: `Test asserts "${result.assertion}" as established, but the registry recorded "${unknown.subject}" as NOT established.`,
          detail: unknown.reason,
        });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Check 9: Classification honesty
// ---------------------------------------------------------------------------

/**
 * The classification must not claim more certainty than the outcomes support.
 *
 * This is what keeps exploratory scenario generation safe. The platform wants
 * the model to raise interesting situations freely — repeated submissions,
 * expired sessions, deleted dependencies — but a situation labelled
 * `implementation-backed` becomes a hard assertion in the generated code and,
 * downstream, a statement about what the application is required to do.
 *
 * So the label is checked against the evidence rather than believed. Being
 * more cautious than necessary is fine; being more confident is not.
 */
function checkClassificationHonesty(
  spec: TestSpecification,
  critical: GuardrailFinding[],
  findings: GuardrailFinding[],
): void {
  const backed = spec.expected_results.filter((r) => r.evidence_backed).length;
  const total = spec.expected_results.length;

  switch (spec.classification) {
    case 'implementation-backed':
      if (backed < total || total === 0) {
        critical.push({
          check: 'classification-honesty',
          severity: 'critical',
          message:
            `Scenario is classified "implementation-backed" but only ${backed} of ${total} expected result(s) ` +
            'are evidence-backed.',
          detail: 'Classify it "partially-supported" or "exploratory", or remove the unsupported outcomes.',
        });
      }
      break;

    case 'partially-supported':
      if (backed === 0) {
        critical.push({
          check: 'classification-honesty',
          severity: 'critical',
          message:
            'Scenario is classified "partially-supported" but no expected result is evidence-backed; it is exploratory.',
        });
      }
      break;

    case 'exploratory':
      // An exploratory scenario asserting a known outcome is a contradiction,
      // and would emit a hard assertion the classification says is unknown.
      if (backed > 0) {
        findings.push({
          check: 'classification-honesty',
          severity: 'minor',
          message:
            `Scenario is classified "exploratory" but ${backed} expected result(s) are evidence-backed; ` +
            'it may warrant a stronger classification.',
        });
      }
      if (!spec.open_questions?.length) {
        findings.push({
          check: 'classification-honesty',
          severity: 'minor',
          message:
            'Exploratory scenario records no open question. An investigation item should state what a developer needs to answer.',
        });
      }
      break;

    case 'unsupported':
      critical.push({
        check: 'classification-honesty',
        severity: 'critical',
        message: 'Scenario is classified "unsupported": it depends on functionality not present in the source.',
      });
      break;

    case 'requirement-backed':
      // The platform has no requirements source in Phase 1, so this label
      // cannot currently be substantiated by anything it can check.
      findings.push({
        check: 'classification-honesty',
        severity: 'major',
        message:
          'Scenario claims to be requirement-backed, but no requirements source was supplied to this run. ' +
          'Treated as needing confirmation.',
      });
      break;
  }
}

// ---------------------------------------------------------------------------
// Check 10: Cross-feature claims
// ---------------------------------------------------------------------------

/**
 * A cross-feature scenario may describe an interaction between two features,
 * but may not assert what happens to the *other* feature unless that is
 * established. Cascade behaviour, referential integrity and downstream
 * recalculation are exactly the things that live in a schema or a stored
 * procedure the platform never sees.
 */
function checkCrossFeatureClaims(
  spec: TestSpecification,
  context: GuardrailContext,
  critical: GuardrailFinding[],
): void {
  if (spec.scenario_category !== 'cross-feature' && spec.involved_features.length <= 1) return;

  const permitted = new Set([
    context.feature.feature_id,
    ...context.feature.related_features.map((r) => r.feature_id),
  ]);

  const unknownFeatures = spec.involved_features.filter((id) => !permitted.has(id));
  if (unknownFeatures.length) {
    critical.push({
      check: 'cross-feature-claim',
      severity: 'critical',
      message:
        `Scenario spans feature(s) with no established relationship to this one: ${unknownFeatures.join(', ')}.`,
      detail: `Related features: ${[...permitted].join(', ')}`,
    });
    return;
  }

  // Asserting a downstream effect requires evidence of that effect.
  const CASCADE_CLAIMS = /\bcascade|\bautomatically (?:updated|removed|deleted|reassigned)|\bdependent records?\b|\borphan/i;

  for (const result of spec.expected_results) {
    if (!result.evidence_backed) continue;
    if (!CASCADE_CLAIMS.test(result.assertion)) continue;

    critical.push({
      check: 'cross-feature-claim',
      severity: 'critical',
      message: `Scenario asserts a cascade or dependency effect as established: "${result.assertion}"`,
      detail:
        'Referential behaviour is declared in the database schema, which this analysis did not establish. ' +
        'Mark the outcome evidence_backed: false.',
    });
  }
}

// ---------------------------------------------------------------------------
// Shared target resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a scenario step's target to a locator from the packet.
 * Shared with Module 08 so generation and validation agree on what "this target
 * exists" means - a disagreement there would produce scripts that pass
 * validation but target nothing.
 */
export function resolveTargetLocator(
  target: string,
  packet: EvidencePacket,
): EvidencePacket['frontend']['inputs'][number]['locator'] | undefined {
  const normalized = target.toLowerCase().trim();

  for (const input of packet.frontend.inputs) {
    const candidates = [input.name, input.label].filter(Boolean).map((v) => v!.toLowerCase());
    if (candidates.includes(normalized)) return input.locator;
  }

  for (const action of packet.frontend.actions) {
    if (action.text?.toLowerCase() === normalized) return action.locator;
  }

  // Fall back to a contains match, which covers label/name drift.
  for (const input of packet.frontend.inputs) {
    const haystack = `${input.name ?? ''} ${input.label ?? ''}`.toLowerCase();
    if (haystack.includes(normalized) || (normalized && haystack.trim() && normalized.includes(haystack.trim()))) {
      return input.locator;
    }
  }

  for (const action of packet.frontend.actions) {
    const text = action.text?.toLowerCase() ?? '';
    if (text && (text.includes(normalized) || normalized.includes(text))) return action.locator;
  }

  return undefined;
}
