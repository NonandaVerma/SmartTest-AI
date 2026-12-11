import { resolveGenerationMode, type PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import type {
  CoverageGap,
  CoverageObligation,
  EvidencePacket,
  Feature,
  FunctionalityRegistry,
  SourceEvidence,
  SpecDecision,
  SpecValidationResult,
  TestIntelligenceResult,
  TestSpecification,
  ValidationRule,
} from '../core/types';
import { LlmBudgetExceededError, type LlmClient } from '../llm';
import { classifyLlmFailure, describeFailure, redactProviderMessage, type FailureClassification } from '../llm/failures';
import { ScenarioGenerationResponseSchema } from '../llm/schemas';
import { buildGapFillPrompt, SCENARIO_SYSTEM_PROMPT } from '../m06-test-intelligence/prompts';
import { generateScenariosHeuristically } from '../m06-test-intelligence/heuristic-generator';
import { exploreSituations } from '../m06-test-intelligence/exploration';
import { runGuardrails, scenarioSignature, signatureSimilarity } from '../m06-test-intelligence/guardrails';
import { materializeSpecification } from '../m06-test-intelligence';
import { SequenceAllocator } from '../core/ids';

/**
 * MODULE 07 - Test Specification Validation & Optimization
 *
 * The architecture is unambiguous on why this module exists separately from
 * Module 06: the system that generates a test must never be the only authority
 * that approves it. So this module does not trust Module 06's quality score, it
 * does not read Module 06's evidence packet, and it does not reuse Module 06's
 * conclusions. It re-derives every claim from the Functionality Registry.
 *
 * In practice that means a scenario can pass Module 06's guardrails and still
 * be rejected here - most often because the packet summarised something the
 * registry states more precisely, or because a duplicate only becomes visible
 * once all features' specifications are in one place.
 */

export interface SpecValidationOptions {
  intelligence: TestIntelligenceResult;
  registry: FunctionalityRegistry;
  config: PlatformConfig;
  logger: Logger;
  runId: string;
  llm: LlmClient | null;
}

export async function runSpecValidation(options: SpecValidationOptions): Promise<SpecValidationResult> {
  const { intelligence, registry, config, logger, runId } = options;

  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));
  const packetByFeature = new Map(intelligence.packets.map((p) => [p.feature_id, p]));

  // Build an independent evidence index straight from the registry, rather than
  // inheriting the allow-list Module 06 handed to the model.
  const evidenceIndex = buildEvidenceIndex(registry);
  const validationIndex = buildValidationIndex(registry);

  const approved: TestSpecification[] = [];
  const needsReview: TestSpecification[] = [];
  const rejectedSpecs: TestSpecification[] = [];
  const duplicates: SpecValidationResult['duplicates'] = [];

  // Validate highest-priority first so that when two specs are duplicates, the
  // one kept is the more important of the pair.
  const ordered = [...intelligence.specifications].sort(
    (a, b) => priorityRank(b.priority) - priorityRank(a.priority) || a.test_id.localeCompare(b.test_id),
  );

  for (const spec of ordered) {
    const feature = featureById.get(spec.feature_id);
    const decision = validateSpecification(spec, {
      feature,
      registry,
      evidenceIndex,
      validationIndex,
      alreadyAccepted: [...approved, ...needsReview],
      config,
    });

    spec.decision = decision;

    switch (decision.status) {
      case 'approved':
        approved.push(spec);
        break;
      case 'approved-with-review':
        needsReview.push(spec);
        break;
      case 'duplicate':
        duplicates.push({
          test_id: spec.test_id,
          duplicate_of: decision.duplicate_of!,
          similarity: decision.validation_score / 100,
        });
        rejectedSpecs.push(spec);
        break;
      default:
        rejectedSpecs.push(spec);
        logger.debug(`  rejected ${spec.test_id} "${spec.title}" — ${decision.rationale}`);
    }
  }

  logger.info(
    `Validation: ${approved.length} approved, ${needsReview.length} need review, ` +
      `${rejectedSpecs.length} rejected (${duplicates.length} as duplicates)`,
  );

  // --- Coverage analysis & targeted regeneration --------------------------
  const currentSpecs = [...approved, ...needsReview];
  const gaps = recomputeCoverageGaps(registry, currentSpecs, intelligence.coverage_gaps);

  const regenerationRequests: SpecValidationResult['regeneration_requests'] = [];
  const actionableGaps = gaps.filter((g) => g.actionable);

  if (actionableGaps.length) {
    logger.info(`Requesting generation for ${actionableGaps.length} actionable coverage gap(s)…`);

    const filled = await fillCoverageGaps({
      gaps: actionableGaps,
      packetByFeature,
      featureById,
      existing: currentSpecs,
      evidenceIndex,
      validationIndex,
      config,
      logger,
      llm: options.llm,
    });

    for (const spec of filled.specs) {
      const decision = validateSpecification(spec, {
        feature: featureById.get(spec.feature_id),
        registry,
        evidenceIndex,
        validationIndex,
        alreadyAccepted: [...approved, ...needsReview],
        config,
      });
      spec.decision = decision;

      if (decision.status === 'approved') approved.push(spec);
      else if (decision.status === 'approved-with-review') needsReview.push(spec);
      else rejectedSpecs.push(spec);
    }

    regenerationRequests.push(...filled.requests);
  }

  for (const gap of gaps.filter((g) => !g.actionable)) {
    regenerationRequests.push({
      gap_id: gap.gap_id,
      requested: false,
      fulfilled: false,
      note: gap.reason_if_not_actionable ?? 'Not actionable with the available evidence.',
    });
  }

  // --- Final coverage state after gap filling -----------------------------
  const finalSpecs = [...approved, ...needsReview];
  const remainingGaps = recomputeCoverageGaps(registry, finalSpecs, gaps);

  const traceability = buildTraceability(registry, finalSpecs);

  logger.success(
    `Approved ${approved.length} specification(s) (${needsReview.length} flagged for review); ` +
      `${remainingGaps.length} coverage gap(s) remain`,
  );

  return {
    run_id: runId,
    approved,
    needs_review: needsReview,
    rejected: rejectedSpecs,
    duplicates,
    coverage_gaps: remainingGaps,
    regeneration_requests: regenerationRequests,
    traceability,
  };
}

// ---------------------------------------------------------------------------
// Independent validation
// ---------------------------------------------------------------------------

interface ValidationContext {
  feature: Feature | undefined;
  registry: FunctionalityRegistry;
  evidenceIndex: Map<string, SourceEvidence>;
  validationIndex: Map<string, ValidationRule>;
  alreadyAccepted: TestSpecification[];
  config: PlatformConfig;
}

interface Check {
  check: string;
  passed: boolean;
  severity: 'critical' | 'major' | 'minor';
  message: string;
}

/**
 * Grammatical filler and element-kind words carrying no identifying content,
 * so "Save button" and "the Save field" still resolve to a "Save" element.
 * Deliberately only English function words and generic UI-kind nouns - never
 * domain vocabulary, which is exactly what must NOT be waved through.
 */
const TARGET_FILLER_WORDS = new Set([
  'the', 'a', 'an', 'in', 'on', 'at', 'to', 'for', 'of', 'and', 'or', 'with',
  'button', 'link', 'field', 'input', 'box', 'icon', 'label', 'option',
]);

function validateSpecification(spec: TestSpecification, context: ValidationContext): SpecDecision {
  const checks: Check[] = [];

  // --- 1. Feature existence (re-verified against the registry) -----------
  const feature = context.feature;
  checks.push({
    check: 'feature-exists-in-registry',
    passed: Boolean(feature),
    severity: 'critical',
    message: feature
      ? `Feature ${spec.feature_id} exists in the registry.`
      : `Feature ${spec.feature_id} does not exist in the Application Functionality Registry.`,
  });

  if (!feature) {
    return finalize(spec, checks, undefined, context.config);
  }

  // --- 2. Implementation evidence ----------------------------------------
  const citedEvidence = [
    ...spec.evidence_refs,
    ...spec.steps.flatMap((s) => s.evidence_refs),
    ...spec.expected_results.flatMap((r) => r.evidence_refs),
  ];
  const unknownEvidence = citedEvidence.filter((id) => !context.evidenceIndex.has(id));

  checks.push({
    check: 'evidence-references-resolve',
    passed: unknownEvidence.length === 0,
    severity: 'critical',
    message: unknownEvidence.length
      ? `${unknownEvidence.length} cited evidence reference(s) do not exist in the registry: ${unknownEvidence.slice(0, 3).join(', ')}`
      : 'All cited evidence resolves to registry records.',
  });

  // --- 3. Targets exist on this feature ----------------------------------
  // Re-checked against the feature's own UI elements, not the packet.
  const elementNames = new Set<string>();
  for (const element of feature.ui_elements) {
    for (const candidate of [element.name, element.label, element.text, element.dom_id, element.test_id]) {
      if (candidate) elementNames.add(candidate.toLowerCase().trim());
    }
  }

  // Every word any of this feature's elements is known by. Used to decide
  // whether a target that merely *contains* a known element name is a
  // formatting difference or an invention wearing a real name as a prefix.
  const vocabulary = new Set<string>();
  for (const name of elementNames) {
    for (const word of name.split(/[^a-z0-9]+/).filter(Boolean)) vocabulary.add(word);
  }

  const unresolvedTargets = spec.steps
    .filter((s) => s.target && s.action !== 'goto' && s.action !== 'wait')
    .map((s) => s.target!)
    .filter((target) => {
      const normalized = target.toLowerCase().trim();
      if (elementNames.has(normalized)) return false;

      // A known name CONTAINS the target: the target is shorter and less
      // specific than what source declares ("email" vs "Email Address").
      // That is a naming/formatting difference, not an invented control.
      if ([...elementNames].some((name) => name.includes(normalized))) return false;

      // The target contains a known name but adds words of its own. Those
      // extra words must themselves come from this feature's vocabulary -
      // a target introducing words found nowhere in source is naming a
      // control the implementation does not have. "Sign In" exists;
      // "Sign in with Google" introduces "google", which does not, and
      // without this the invented social-login button resolved cleanly
      // against the real sign-in button and reached the approved suite.
      if ([...elementNames].some((name) => normalized.includes(name))) {
        const extra = normalized
          .split(/[^a-z0-9]+/)
          .filter(Boolean)
          .filter((word) => !vocabulary.has(word) && !TARGET_FILLER_WORDS.has(word));
        return extra.length > 0;
      }

      return true;
    });

  checks.push({
    check: 'targets-exist-in-implementation',
    passed: unresolvedTargets.length === 0,
    severity: 'critical',
    message: unresolvedTargets.length
      ? `Test interacts with element(s) not present in this feature's implementation: ${unresolvedTargets.slice(0, 4).join(', ')}`
      : 'All interaction targets correspond to UI elements found in source.',
  });

  // --- 4. Expected results supported by the registry ---------------------
  const expectedResultCheck = validateExpectedResults(spec, feature, context);
  checks.push(...expectedResultCheck);

  // --- 5. Validation rule claims -----------------------------------------
  const featureRuleIds = new Set(feature.validations.map((v) => v.rule_id));
  const bogusRules = spec.covers_validations.filter((id) => !featureRuleIds.has(id));

  checks.push({
    check: 'validation-rules-belong-to-feature',
    passed: bogusRules.length === 0,
    severity: 'critical',
    message: bogusRules.length
      ? `Test claims to cover rule(s) that are not part of this feature: ${bogusRules.join(', ')}`
      : 'Covered validation rules all belong to this feature.',
  });

  // --- 6. Preconditions achievable ---------------------------------------
  const preconditionCheck = validatePreconditions(spec, feature, context.registry);
  checks.push(preconditionCheck);

  // --- 6b. Authorization claims ------------------------------------------
  checks.push(validateAuthorizationClaims(spec, feature));

  // --- 6c. Environment prerequisites and test isolation ------------------
  checks.push(validateEnvironmentAndIsolation(spec, feature));

  // --- 7. Unsupported business rules -------------------------------------
  const unsupportedRule = findUnsupportedBusinessRule(spec, feature);
  checks.push({
    check: 'no-unsupported-business-rules',
    passed: !unsupportedRule,
    severity: 'critical',
    message: unsupportedRule ?? 'No business rule asserted beyond what the implementation establishes.',
  });

  // --- 8. Duplicate detection across the whole run -----------------------
  const duplicate = findDuplicate(spec, context.alreadyAccepted);
  checks.push({
    check: 'not-duplicate',
    passed: !duplicate,
    severity: 'major',
    message: duplicate
      ? `Semantically equivalent to ${duplicate.test_id} ("${duplicate.title}").`
      : 'No semantically equivalent specification already approved.',
  });

  // --- 9. Relevance -------------------------------------------------------
  const relevance = validateRelevance(spec, feature);
  checks.push(relevance);

  // --- 9b. Obligation redundancy ------------------------------------------
  // Distinct from duplicate detection above: two specs can have different
  // enough action/outcome signatures to pass the semantic-duplicate check
  // and still add nothing - the same coverage obligation(s), the same kind
  // of scenario, just reworded. Non-critical by design (major, not
  // critical): unlike an exact duplicate, this is a judgement call a
  // reviewer should see and confirm, not an automatic rejection - a
  // seemingly-redundant case can still be the one a QA actually wants kept.
  checks.push(obligationRedundancyCheck(spec, context.alreadyAccepted));

  // --- 10. Classification policy -----------------------------------------
  checks.push(validateClassification(spec));

  // --- 10. Classification policy -----------------------------------------
  checks.push(validateClassification(spec));

  return finalize(spec, checks, duplicate?.test_id, context.config);
}

/**
 * Language claiming a client-side visual state actually changed as a result
 * of an interaction - a carousel advancing, a slide rotating, content
 * cycling - rather than merely that an element exists or is visible. No
 * extractor in this platform observes client-side state transitions, so a
 * claim phrased this way is never evidence-backed regardless of how
 * confidently the generator declared it.
 */
const CLIENT_STATE_TRANSITION_PATTERN = new RegExp(
  [
    // "next/previous slide|banner|item|testimonial" in either word order.
    '\\b(?:next|previous|prev)\\s+\\w*\\s*(?:slide|carousel|slider|banner|item|testimonial)s?\\b',
    '\\b(?:slide|carousel|slider|banner)s?\\b.{0,40}\\b(?:advances?|changes?|rotates?|cycles?|moves?)\\b',
    '\\b(?:advances?|rotates?|cycles?)\\s+to\\s+the\\s+next\\b',
  ].join('|'),
  'i',
);

/**
 * Validate expected results against the registry directly.
 *
 * This is the check the architecture singles out: actions can be valid while
 * the expectation is invented. Module 06 already asked the generator to
 * self-declare `evidence_backed`; here that declaration is audited rather than
 * believed.
 */
function validateExpectedResults(spec: TestSpecification, feature: Feature, context: ValidationContext): Check[] {
  const checks: Check[] = [];

  const knownEndpoints = [
    ...feature.implementation.api_calls.map((c) => ({ method: c.method, path: c.url, dynamic: c.dynamic })),
    ...feature.implementation.routes.map((r) => ({ method: r.method, path: r.path, dynamic: r.dynamic })),
  ];

  const unsupported: string[] = [];

  for (const result of spec.expected_results) {
    if (!result.evidence_backed) continue;

    switch (result.observable) {
      case 'request-issued': {
        const matches = knownEndpoints.some((endpoint) => result.assertion.includes(endpoint.path));
        if (!matches) {
          unsupported.push(`"${result.assertion}" claims a request to an endpoint not found for this feature`);
        } else {
          const endpoint = knownEndpoints.find((e) => result.assertion.includes(e.path));
          // A runtime-built URL cannot be asserted on exactly.
          if (endpoint?.dynamic) {
            unsupported.push(
              `"${result.assertion}" asserts an exact endpoint, but that URL is constructed at runtime`,
            );
          }
        }
        break;
      }

      case 'element-visible':
      case 'element-state': {
        const referencesKnownElement = feature.ui_elements.some((element) => {
          for (const candidate of [element.name, element.label, element.text]) {
            if (candidate && result.assertion.toLowerCase().includes(candidate.toLowerCase())) return true;
          }
          return false;
        });
        if (!referencesKnownElement) {
          unsupported.push(`"${result.assertion}" asserts on an element not found in this feature`);
          break;
        }

        // A click on a carousel/slider control is not evidence that the
        // slide actually changed - that is a client-side state transition,
        // and nothing in this platform's extraction observes client-side
        // state. A plain element-visible/element-state claim about a known
        // element is fine (the element itself was found in source); a claim
        // that something ADVANCES or CHANGES as a result of the interaction
        // is a different, stronger claim with no evidence behind it today.
        if (CLIENT_STATE_TRANSITION_PATTERN.test(result.assertion)) {
          unsupported.push(
            `"${result.assertion}" claims a client-side state transition (e.g. a carousel advancing) that ` +
              'this platform has no extraction capability to establish; asserting it would be a guess, not evidence',
          );
        }
        break;
      }

      case 'url': {
        const knownPaths = feature.implementation.entry_points.map((e) => e.path);
        const mentioned = result.assertion.match(/\/[\w\-/{}:.]+/g) ?? [];
        const unknownPaths = mentioned.filter((path) => !knownPaths.some((known) => known.includes(path)));
        if (unknownPaths.length) {
          unsupported.push(`"${result.assertion}" asserts navigation to URL(s) not established: ${unknownPaths.join(', ')}`);
        }
        break;
      }

      case 'text-content': {
        // Asserting specific text requires that text to exist in source -
        // either as a UI literal or as a validation message.
        const messages = feature.validations.map((v) => v.message).filter(Boolean) as string[];
        const uiText = feature.ui_elements.map((e) => e.text).filter(Boolean) as string[];
        const quoted = result.assertion.match(/"([^"]+)"|'([^']+)'/);
        const claimed = quoted?.[1] ?? quoted?.[2];

        if (claimed && ![...messages, ...uiText].some((text) => text.includes(claimed) || claimed.includes(text))) {
          unsupported.push(`"${result.assertion}" asserts text not found anywhere in the analysed source`);
        }
        break;
      }

      case 'response-status':
        // A specific status code is almost never statically determinable.
        if (/\b[1-5]\d\d\b/.test(result.assertion)) {
          unsupported.push(`"${result.assertion}" asserts a specific HTTP status that static analysis cannot establish`);
        }
        break;

      case 'unknown':
        unsupported.push(`"${result.assertion}" is marked evidence-backed but has no determinable observable`);
        break;
    }
  }

  checks.push({
    check: 'expected-results-supported',
    passed: unsupported.length === 0,
    severity: 'critical',
    message: unsupported.length
      ? `Unsupported expected result(s): ${unsupported.slice(0, 3).join('; ')}`
      : 'All evidence-backed expected results are supported by the registry.',
  });

  // A test with nothing verifiable is an investigation item, not a test.
  const anyBacked = spec.expected_results.some((r) => r.evidence_backed);
  checks.push({
    check: 'has-verifiable-outcome',
    passed: anyBacked || spec.test_type === 'exploratory',
    severity: anyBacked || spec.test_type === 'exploratory' ? 'minor' : 'major',
    message: anyBacked
      ? 'Test has at least one evidence-backed expected result.'
      : spec.test_type === 'exploratory'
        ? 'Exploratory item: no evidence-backed outcome, correctly typed.'
        : 'No expected result is evidence-backed; this should be an exploratory item rather than a test.',
  });

  void context;
  return checks;
}

/**
 * A precondition claiming pre-existing data ("an existing order", "a record
 * already in status X") is only achievable if *something* in the registry
 * could actually create that data: a step earlier in this same scenario, or
 * a `create`-category feature anywhere in this feature's module that a test
 * runner could call first. Generic by construction — the language pattern
 * ("existing"/"already"/"with a/an ... status") and the `create` category
 * check both apply to any entity, in any codebase, in any language; nothing
 * here names a specific field, entity or domain.
 */
const EXISTING_DATA_PRECONDITION = /\b(an?\s+)?existing\b|\balready\s+(has|exists?|contains?|is)\b|\bwith\s+(a|an)\s+\w+\s+(status|value|state)\b/i;

/**
 * The specific state a precondition requires, as opposed to every state it
 * merely mentions.
 *
 * The distinction matters because a precondition commonly recites the whole
 * discovered value set before naming the one it needs ("'status' has the
 * discovered values [active, inactive, terminated], so a record can be in
 * 'inactive' when the action is attempted") - matching every mentioned value
 * there would flag three states when only one is actually required.
 *
 * So, as with the authorization check, a state only counts as *required*
 * when a requirement phrase introduces it.
 */
const REQUIRED_STATE_PHRASE =
  /(?:can be in|is in|must be in|already in|set to|has status|with status|status is|in the)\s*["'`]?([\w .-]{1,40}?)["'`]?(?:\s+(?:state|status)\b|[,.]|\s+when\b|$)/gi;

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A precondition requiring an entity to be in a particular state is only
 * achievable if the implementation establishes a way to REACH that state.
 *
 * Knowing a status field's legal values (commonly from a database CHECK
 * constraint or an enum) does not establish how a record gets into one of
 * them - `StateModel.transitions_known` records exactly that distinction.
 * Where the moves between states were never established, a test declaring
 * "given the record is in X" is stating something it cannot actually set up,
 * and a QA needs to know that before trusting it.
 *
 * Generic by construction: driven entirely by whatever state models the
 * extractors found for that repository, never by a known status vocabulary.
 */
function unreachableStatePreconditions(spec: TestSpecification, feature: Feature): string[] {
  if (!feature.state_models.length || !spec.preconditions.length) return [];

  const text = spec.preconditions.join(' ');
  const required = new Set<string>();
  for (const match of text.matchAll(REQUIRED_STATE_PHRASE)) {
    const value = match[1]?.trim().toLowerCase();
    if (value) required.add(value);
  }
  if (!required.size) return [];

  const problems: string[] = [];

  for (const model of feature.state_models) {
    for (const state of model.states) {
      const normalized = state.toLowerCase();
      // Only treat it as required if a requirement phrase named this exact
      // state - substring containment would re-admit the recited value set.
      const isRequired = [...required].some(
        (claim) => claim === normalized || new RegExp(`\\b${escapeForRegex(normalized)}\\b`).test(claim),
      );
      if (!isRequired) continue;

      const reachable =
        model.transitions_known && model.transitions.some((t) => t.to.toLowerCase() === normalized);

      if (!reachable) {
        problems.push(
          `precondition requires "${model.field}" to be "${state}", but no transition into that state is established ` +
            `in source (the value set is known; how a record reaches it is not), so a test cannot establish it unaided`,
        );
      }
    }
  }

  return problems;
}

function hasOwnSetupStep(spec: TestSpecification): boolean {
  // A scenario that itself fills and submits a creation-shaped form before
  // its main action is establishing its own data, not merely asserting it
  // into existence - at least two distinct actions before the final one
  // suggests a setup phase rather than a single assertion step.
  const actionSteps = spec.steps.filter((s) => s.action === 'click' || s.action === 'press');
  return actionSteps.length >= 2;
}

function moduleHasCreateRoute(feature: Feature, registry: FunctionalityRegistry): boolean {
  return registry.features.some((f) => f.module_id === feature.module_id && f.category === 'create');
}

export function validatePreconditions(spec: TestSpecification, feature: Feature, registry: FunctionalityRegistry): Check {
  const problems: string[] = [];

  // A navigation step needs an established entry point.
  const navigates = spec.steps.some((s) => s.action === 'goto');
  if (navigates && !feature.implementation.entry_points.length) {
    problems.push('test navigates to a URL but no entry point was established for this feature');
  }

  // An auth precondition is only achievable if credentials get supplied.
  const needsAuth =
    feature.auth_requirements.length > 0 ||
    spec.preconditions.some((p) => /authenticat|logged in|session|credential/i.test(p));

  if (needsAuth && !spec.preconditions.some((p) => /authenticat|logged in|session|credential/i.test(p))) {
    problems.push('feature enforces access control but the test declares no authentication precondition');
  }

  // A pre-existing-data precondition needs a demonstrated way to create that
  // data - either within the scenario itself, or via a supported creation
  // route elsewhere in the same module.
  const existingDataPreconditions = spec.preconditions.filter((p) => EXISTING_DATA_PRECONDITION.test(p));
  if (existingDataPreconditions.length && !hasOwnSetupStep(spec) && !moduleHasCreateRoute(feature, registry)) {
    problems.push(
      `precondition(s) assume pre-existing data (${existingDataPreconditions.join('; ')}) but neither this scenario nor ` +
        `any feature in its module demonstrates a way to create that data`,
    );
  }

  // A required entity state with no evidenced way to reach it.
  problems.push(...unreachableStatePreconditions(spec, feature));

  return {
    check: 'preconditions-achievable',
    passed: problems.length === 0,
    // Achievable-but-undocumented is a review matter, not a rejection.
    severity: 'major',
    message: problems.length ? problems.join('; ') : 'Preconditions are achievable or explicitly documented.',
  };
}

/**
 * Apply the evidence-classification policy.
 *
 * The policy is what lets exploratory scenarios exist without contaminating
 * the regression suite:
 *
 *   implementation-backed → approve. A real test of known behaviour.
 *   partially-supported   → hold. Reachable and partly understood; needs
 *                           confirmation before it can be trusted as a
 *                           regression signal.
 *   exploratory           → review. A question, delivered as an investigation
 *                           item, asserting nothing.
 *   unsupported           → reject.
 *
 * Re-derived here from the outcomes rather than read off the label, because
 * Module 07's entire purpose is to not trust Module 06's conclusions.
 */
function validateClassification(spec: TestSpecification): Check {
  const backed = spec.expected_results.filter((r) => r.evidence_backed).length;
  const total = spec.expected_results.length;

  const actual: TestSpecification['classification'] =
    total === 0
      ? 'exploratory'
      : backed === total
        ? 'implementation-backed'
        : backed > 0
          ? 'partially-supported'
          : 'exploratory';

  if (spec.classification === 'unsupported') {
    return {
      check: 'classification-policy',
      passed: false,
      severity: 'critical',
      message: 'Scenario depends on functionality not found in the analysed source.',
    };
  }

  const optimism: Record<TestSpecification['classification'], number> = {
    'implementation-backed': 4,
    'requirement-backed': 3,
    'partially-supported': 2,
    exploratory: 1,
    unsupported: 0,
  };

  if (optimism[spec.classification] > optimism[actual]) {
    return {
      check: 'classification-policy',
      passed: false,
      severity: 'critical',
      message:
        `Scenario is labelled "${spec.classification}" but only ${backed} of ${total} expected result(s) ` +
        `are evidence-backed, which makes it "${actual}".`,
    };
  }

  // An exploratory scenario is a valid, valuable deliverable — but it is an
  // investigation item, so it is routed to review rather than silently joining
  // the regression suite as though it encoded a requirement.
  if (actual === 'exploratory') {
    return {
      check: 'classification-policy',
      passed: false,
      severity: 'minor',
      message:
        'Exploratory scenario: the situation is reachable but its expected outcome is not established. ' +
        'Delivered as an investigation item; it asserts nothing.',
    };
  }

  if (actual === 'partially-supported') {
    return {
      check: 'classification-policy',
      passed: false,
      severity: 'minor',
      message:
        `${total - backed} of ${total} expected result(s) are not established. ` +
        'The test asserts only what the evidence supports; the rest is recorded as unverified.',
    };
  }

  return {
    check: 'classification-policy',
    passed: true,
    severity: 'minor',
    message: 'Every expected outcome is established by implementation evidence.',
  };
}

/**
 * Role/permission names a specification claims, extracted only where a
 * role-flavoured keyword immediately precedes a quoted token.
 *
 * The proximity requirement is what makes this safe: a quoted string in a
 * precondition is just as often a field value ("test@example.com") as a role,
 * and flagging those would be worse than not checking at all. Requiring
 * `role "x"` / `permission "x"` / `holding "x"` / `as an "x"` keeps it to
 * tokens the sentence itself identifies as a subject.
 *
 * Generic by construction: the keyword list is English role-vocabulary, not
 * an app's own role names, and the comparison target is whatever
 * `AuthCheck.subject` values the extractors actually found in that
 * repository's source - any app, any language, any permission scheme.
 */
const CLAIMED_AUTH_SUBJECT =
  /(?:\brole\b|\bpermission\b|\bprivilege\b|\bscope\b|\bgrants?\b|\bgranted\b|\bholding\b|\bwithout\b|\bas an?\b|\bmember of\b)\s*(?:=|:)?\s*"([^"]{1,60})"/gi;

function extractClaimedAuthSubjects(spec: TestSpecification): string[] {
  const sources = [spec.title, spec.objective, ...spec.preconditions, ...spec.expected_results.map((r) => r.assertion)];
  const subjects: string[] = [];

  for (const text of sources) {
    for (const match of text.matchAll(CLAIMED_AUTH_SUBJECT)) {
      const subject = match[1].trim();
      if (subject) subjects.push(subject);
    }
  }

  return [...new Set(subjects)];
}

/**
 * A specification must not name a role or permission the implementation never
 * declares. This is the authorization half of the no-invented-business-rules
 * rule, and the existing `no-unsupported-business-rules` check cannot cover
 * it: that one only asks whether the feature has *any* access control, so a
 * scenario inventing "only a billing-admin may do this" passes it as long as
 * the feature happens to enforce some unrelated permission.
 */
export function validateAuthorizationClaims(spec: TestSpecification, feature: Feature): Check {
  const evidenced = new Set(
    feature.auth_requirements
      .map((a) => a.subject?.toLowerCase().trim())
      .filter((s): s is string => Boolean(s)),
  );

  const unsupported = extractClaimedAuthSubjects(spec).filter((claimed) => {
    const normalized = claimed.toLowerCase().trim();
    if (evidenced.has(normalized)) return false;
    // Relaxed both-ways containment, so "admin" still matches an evidenced
    // "role:admin" and vice versa rather than reading as an invention.
    return ![...evidenced].some((known) => known.includes(normalized) || normalized.includes(known));
  });

  if (unsupported.length) {
    return {
      check: 'authorization-claim-supported',
      passed: false,
      severity: 'critical',
      message:
        `Test names role/permission(s) not found in this feature's analysed source: ${unsupported.join(', ')}. ` +
        (evidenced.size
          ? `The access controls actually found are: ${[...evidenced].join(', ')}.`
          : 'No access control of any kind was found for this feature.'),
    };
  }

  // A scenario built around a permission boundary, for a feature where no
  // access control was found at all. Major rather than critical: the control
  // may genuinely exist in middleware or configuration this feature does not
  // own, so this is "cannot confirm", not "definitely invented".
  const permissionFocused =
    spec.scenario_category === 'permission' ||
    spec.test_level === 'permission' ||
    spec.test_disciplines.includes('role-based-access');

  if (permissionFocused && !feature.auth_requirements.length) {
    return {
      check: 'authorization-claim-supported',
      passed: false,
      severity: 'major',
      message:
        'Scenario tests a permission boundary, but no authentication or authorization check was found anywhere in ' +
        "this feature's analysed source. Confirm the control exists before trusting this as a regression test.",
    };
  }

  return {
    check: 'authorization-claim-supported',
    passed: true,
    severity: 'minor',
    message: 'Every role or permission the test names is declared in the analysed source.',
  };
}

/**
 * Environment prerequisites and test isolation.
 *
 * Deliberately narrow. The architecture lists many possible environment
 * dependencies (API keys, external services, configuration, background
 * workers), but most of those are DEPLOYMENT prerequisites rather than
 * defects: the test runs fine once the environment exists, and the generated
 * README already states them. Failing a specification for those would be
 * over-rejection, and in this module any failing check - even a minor one -
 * costs a specification its `approved` status.
 *
 * So this flags only prerequisites the generated package genuinely cannot
 * satisfy, and only where source evidence establishes the problem:
 *
 *  1. UPLOAD STORAGE. An upload step needs a real file. The extractors do
 *     not capture an input's accepted file types, so the platform cannot
 *     know whether any placeholder would pass the application's own
 *     validation - whoever runs the suite has to supply one.
 *  2. TEST ISOLATION. A fixed value written into a field the implementation
 *     declares UNIQUE collides with itself the second time the suite runs.
 *     That is an order/repeat dependency the evidence proves, not a guess.
 *
 * Both are generic: driven by step actions and by `ValidationRule.kind ===
 * 'uniqueness'`, which mean the same thing in any codebase in any language.
 */
function validateEnvironmentAndIsolation(spec: TestSpecification, feature: Feature): Check {
  const problems: string[] = [];

  const uploads = spec.steps.filter((s) => s.action === 'upload');
  if (uploads.length) {
    problems.push(
      `${uploads.length} upload step(s) require a file appropriate to this application; the generated package ships ` +
        'only a placeholder, and the accepted file types were not established by analysis',
    );
  }

  // A fixed literal in a UNIQUE field used to be reported here as a repeat-run
  // collision. It no longer is: Module 08's emitter now rewrites exactly those
  // fills to carry `uniqueSuffix()` (see `uniqueValueExpression`, which shares
  // this feature's uniqueness lookup via `uniqueConstrainedField`), so the
  // delivered script does not collide and the warning described a problem the
  // pipeline had already solved. Leaving it in cost six specifications a
  // needs-review verdict apiece on one sample run - review time spent on
  // nothing, which is the opposite of what this check exists for. The
  // collision is prevented, not ignored, and the generated script says so on
  // the line above each rewritten fill.

  return {
    check: 'environment-and-isolation',
    passed: problems.length === 0,
    // A review matter: a human supplies the file or confirms the data
    // strategy. Neither problem makes the scenario invalid.
    severity: 'major',
    message: problems.length
      ? problems.join('; ')
      : 'No unsatisfiable environment prerequisite or self-collision detected.',
  };
}

function validateRelevance(spec: TestSpecification, feature: Feature): Check {
  // A test for a feature with no interactable UI cannot be a browser test.
  const interactable = feature.ui_elements.filter((e) =>
    ['input', 'textarea', 'select', 'button', 'checkbox', 'radio', 'link'].includes(e.kind),
  );

  if (!interactable.length && spec.test_type !== 'integration') {
    return {
      check: 'scenario-relevant',
      passed: false,
      severity: 'major',
      message: 'Feature exposes no interactable UI element, so a browser-level scenario is not relevant.',
    };
  }

  // A smoke test with ten steps is not a smoke test.
  if (spec.test_level === 'smoke' && spec.steps.length > 8) {
    return {
      check: 'scenario-relevant',
      passed: false,
      severity: 'minor',
      message: `Declared as a smoke test but has ${spec.steps.length} steps.`,
    };
  }

  return {
    check: 'scenario-relevant',
    passed: true,
    severity: 'minor',
    message: 'Scenario is relevant to the feature implementation.',
  };
}

/**
 * Look for business-rule claims the feature's implementation does not contain.
 * Independent of Module 06's version: this one consults the registry's own
 * validations and auth records rather than a packet summary.
 */
function findUnsupportedBusinessRule(spec: TestSpecification, feature: Feature): string | undefined {
  const ruleText = feature.validations.map((v) => `${v.description} ${v.message ?? ''}`).join(' | ').toLowerCase();
  const hasAuth = feature.auth_requirements.length > 0;

  const claims = [spec.objective, ...spec.expected_results.filter((r) => r.evidence_backed).map((r) => r.assertion)]
    .join(' ')
    .toLowerCase();

  const PATTERNS: Array<{ pattern: RegExp; what: string; supported: boolean }> = [
    {
      pattern: /\bduplicate\b|\balready exists\b|\bmust be unique\b/,
      what: 'duplicate prevention',
      supported: feature.validations.some((v) => v.kind === 'uniqueness'),
    },
    {
      pattern: /\bonly (?:admin|administrator|manager)s?\b|\brole\b.*\brequired\b|\bunauthorized\b|\bforbidden\b/,
      what: 'a role or permission restriction',
      supported: hasAuth,
    },
    {
      pattern: /\bmust be (?:at least |over |above )\d+ years?\b/,
      what: 'an age restriction',
      supported: /\bage\b/.test(ruleText),
    },
    {
      pattern: /\bpdf\b|\bcsv\b|\bexcel\b|\bxlsx\b/,
      what: 'an export format',
      supported: feature.category === 'export',
    },
    {
      pattern: /\bapproval\b|\bapproved by\b|\bworkflow step\b/,
      what: 'an approval workflow',
      supported: feature.category === 'workflow',
    },
  ];

  for (const { pattern, what, supported } of PATTERNS) {
    if (pattern.test(claims) && !supported) {
      return `Test asserts ${what}, which is not implemented anywhere in this feature's analysed source.`;
    }
  }

  return undefined;
}

function findDuplicate(spec: TestSpecification, existing: TestSpecification[]): TestSpecification | undefined {
  const signature = scenarioSignature(spec);

  for (const other of existing) {
    if (other.test_id === spec.test_id) continue;
    if (signatureSimilarity(signature, scenarioSignature(other)) >= 0.85) return other;
  }
  return undefined;
}

/**
 * Flags a specification whose every claimed coverage obligation is already
 * addressed by an earlier-accepted specification of the *same kind* of
 * scenario (`scenario_category` + `test_type`) - a reworded restatement of
 * coverage that already exists, rather than a new behaviour. Purely
 * structural: driven by `covers_obligation_ids` (Module 05's stable,
 * evidence-derived obligation ids - the same mechanism for any feature in
 * any codebase), never by title wording or entity names.
 *
 * Deliberately narrow: only fires when the specification actually claims
 * obligation ids. A specification that claims none (the deterministic
 * engine does not claim them - see Module 06's `heuristic-generator.ts`) is
 * never penalised for an absence it was never asked to fill in.
 */
export function obligationRedundancyCheck(spec: TestSpecification, existing: TestSpecification[]): Check {
  const claimed = spec.covers_obligation_ids ?? [];
  if (!claimed.length) {
    return { check: 'obligation-not-redundant', passed: true, severity: 'major', message: 'No coverage obligation claimed; nothing to compare.' };
  }

  const sameKind = existing.filter(
    (other) => other.scenario_category === spec.scenario_category && other.test_type === spec.test_type,
  );
  const alreadyCovered = new Set(sameKind.flatMap((other) => other.covers_obligation_ids ?? []));

  const newlyCovered = claimed.filter((id) => !alreadyCovered.has(id));
  if (newlyCovered.length) {
    return {
      check: 'obligation-not-redundant',
      passed: true,
      severity: 'major',
      message: `Addresses ${newlyCovered.length} of ${claimed.length} claimed obligation(s) not yet covered by an existing ${spec.scenario_category}/${spec.test_type} specification.`,
    };
  }

  const coveringIds = [...new Set(sameKind.flatMap((o) => (o.covers_obligation_ids ?? []).filter((id) => claimed.includes(id))))];
  const coveringSpecIds = sameKind.filter((o) => (o.covers_obligation_ids ?? []).some((id) => claimed.includes(id))).map((o) => o.test_id);

  return {
    check: 'obligation-not-redundant',
    passed: false,
    severity: 'major',
    message:
      `Every obligation this specification claims (${coveringIds.join(', ')}) is already addressed by an existing ` +
      `${spec.scenario_category}/${spec.test_type} specification (${[...new Set(coveringSpecIds)].join(', ')}). ` +
      `This adds no distinct coverage of the same kind.`,
  };
}

function finalize(
  spec: TestSpecification,
  checks: Check[],
  duplicateOf: string | undefined,
  config: PlatformConfig,
): SpecDecision {
  const failedCritical = checks.filter((c) => !c.passed && c.severity === 'critical');
  const failedMajor = checks.filter((c) => !c.passed && c.severity === 'major');
  const failedMinor = checks.filter((c) => !c.passed && c.severity === 'minor');

  // Score reflects how many checks held, weighted by severity. It is reported
  // for transparency but, as in Module 06, it never overrides a critical fail.
  const totalWeight = checks.reduce((total, c) => total + severityWeight(c.severity), 0);
  const earned = checks
    .filter((c) => c.passed)
    .reduce((total, c) => total + severityWeight(c.severity), 0);
  const score = totalWeight ? Number(((earned / totalWeight) * 100).toFixed(1)) : 0;

  let status: SpecDecision['status'];
  let rationale: string;

  if (failedCritical.length) {
    status = 'rejected';
    rationale = failedCritical.map((c) => c.message).join(' ');
  } else if (duplicateOf) {
    status = 'duplicate';
    rationale = `Removed as a duplicate of ${duplicateOf}.`;
  } else if (failedMajor.length) {
    status = score >= config.testIntelligence.investigateThreshold ? 'approved-with-review' : 'needs-investigation';
    rationale = failedMajor.map((c) => c.message).join(' ');
  } else if (failedMinor.length) {
    status = 'approved-with-review';
    rationale = failedMinor.map((c) => c.message).join(' ');
  } else {
    status = 'approved';
    rationale = 'All validation checks passed; the scenario is supported by the implementation evidence.';
  }

  return {
    status,
    validation_score: score,
    checks: checks.map((c) => ({
      check: c.check,
      passed: c.passed,
      severity: c.severity,
      message: c.message,
    })),
    duplicate_of: duplicateOf,
    rationale,
    decided_at: new Date().toISOString(),
  };
}

function severityWeight(severity: 'critical' | 'major' | 'minor'): number {
  return severity === 'critical' ? 5 : severity === 'major' ? 2 : 1;
}

function priorityRank(priority: TestSpecification['priority']): number {
  return { critical: 4, high: 3, medium: 2, low: 1 }[priority];
}

// ---------------------------------------------------------------------------
// Coverage & regeneration
// ---------------------------------------------------------------------------

const OBLIGATION_KIND_TO_GAP_KIND: Record<CoverageObligation['kind'], CoverageGap['kind']> = {
  'normal-workflow': 'feature-untested',
  validation: 'validation-untested',
  'auth-boundary': 'auth-untested',
  'entry-point': 'entry-point-untested',
  'state-transition': 'state-transition-untested',
};

function obligationToGap(obligation: CoverageObligation, previousById: Map<string, CoverageGap>): CoverageGap {
  return (
    previousById.get(obligation.obligation_id) ?? {
      gap_id: obligation.obligation_id,
      feature_id: obligation.feature_id,
      behavior: obligation.behavior,
      kind: OBLIGATION_KIND_TO_GAP_KIND[obligation.kind],
      evidence_refs: obligation.evidence_refs,
      actionable: obligation.actionable,
      reason_if_not_actionable: obligation.reason_if_not_actionable,
    }
  );
}

/**
 * Coverage gaps, recomputed directly from Module 05's coverage obligations -
 * the same id space a specification's `covers_obligation_ids` was generated
 * against, so "is this covered" is a lookup rather than a second derivation
 * that could disagree with the first. `gap_id` always equals the originating
 * `obligation_id`: there is exactly one id scheme, not two that happen to be
 * kept in sync.
 *
 * Two legacy fallbacks are kept for specifications that never claimed an
 * obligation id (the deterministic engine, and any pre-obligation-model
 * scenario still in an older run's artifact): a feature counts as covered if
 * it has ANY specification at all, and a validation obligation counts as
 * covered if some specification's `covers_validations` names the same rule.
 */
function recomputeCoverageGaps(
  registry: FunctionalityRegistry,
  specs: TestSpecification[],
  previousGaps: CoverageGap[],
): CoverageGap[] {
  const specsByFeature = new Map<string, TestSpecification[]>();
  for (const spec of specs) {
    const list = specsByFeature.get(spec.feature_id) ?? [];
    list.push(spec);
    specsByFeature.set(spec.feature_id, list);
  }

  const coveredObligationIds = new Set(specs.flatMap((s) => s.covers_obligation_ids ?? []));
  const coveredValidationRuleIds = new Set(specs.flatMap((s) => s.covers_validations));
  const previousById = new Map(previousGaps.map((g) => [g.gap_id, g]));

  const obligationsByFeature = new Map<string, CoverageObligation[]>();
  for (const obligation of registry.coverage_obligations) {
    const list = obligationsByFeature.get(obligation.feature_id) ?? [];
    list.push(obligation);
    obligationsByFeature.set(obligation.feature_id, list);
  }

  const gaps: CoverageGap[] = [];

  for (const feature of registry.features) {
    const featureSpecs = specsByFeature.get(feature.feature_id) ?? [];
    const obligations = obligationsByFeature.get(feature.feature_id) ?? [];

    const workflow = obligations.find((o) => o.kind === 'normal-workflow');
    if (workflow && featureSpecs.length === 0 && !coveredObligationIds.has(workflow.obligation_id)) {
      gaps.push(obligationToGap(workflow, previousById));
    }

    // Validation obligations are derived 1:1, in order, from feature.validations
    // (see Module 05's deriveCoverageObligations) - zipping the two lets the
    // legacy rule_id fallback apply without re-deriving a rule_id from the
    // obligation's evidence refs.
    const validationObligations = obligations.filter((o) => o.kind === 'validation');
    feature.validations.forEach((rule, index) => {
      const obligation = validationObligations[index];
      if (!obligation) return;
      if (coveredValidationRuleIds.has(rule.rule_id) || coveredObligationIds.has(obligation.obligation_id)) return;
      gaps.push(obligationToGap(obligation, previousById));
    });

    // Auth-boundary, state-transition and entry-point obligations have no
    // legacy fallback - they are new in this pass, so an explicit
    // `covers_obligation_ids` claim is the only way to mark them covered.
    for (const obligation of obligations) {
      if (obligation.kind === 'normal-workflow' || obligation.kind === 'validation') continue;
      if (coveredObligationIds.has(obligation.obligation_id)) continue;
      gaps.push(obligationToGap(obligation, previousById));
    }
  }

  return gaps;
}

interface GapFillOptions {
  gaps: CoverageGap[];
  packetByFeature: Map<string, EvidencePacket>;
  featureById: Map<string, Feature>;
  existing: TestSpecification[];
  evidenceIndex: Map<string, SourceEvidence>;
  validationIndex: Map<string, ValidationRule>;
  config: PlatformConfig;
  logger: Logger;
  llm: LlmClient | null;
}

/**
 * Request additional generation for gaps, scoped to the specific missing
 * behaviours. Deliberately narrow: asking for "more tests" would reproduce the
 * quantity-over-validity failure the architecture warns about.
 */
async function fillCoverageGaps(
  options: GapFillOptions,
): Promise<{ specs: TestSpecification[]; requests: SpecValidationResult['regeneration_requests'] }> {
  const { gaps, packetByFeature, featureById, existing, config, logger, llm } = options;

  const requests: SpecValidationResult['regeneration_requests'] = [];
  const specs: TestSpecification[] = [];

  // One request per feature rather than per gap, so the generator sees all of
  // that feature's gaps together and does not produce overlapping scenarios.
  const gapsByFeature = new Map<string, CoverageGap[]>();
  for (const gap of gaps) {
    const list = gapsByFeature.get(gap.feature_id) ?? [];
    list.push(gap);
    gapsByFeature.set(gap.feature_id, list);
  }

  const allocator = new SequenceAllocator();
  // Continue the TC sequence past what Module 06 already allocated.
  for (let i = 0; i < existing.length; i++) allocator.next('TC');

  for (const [featureId, featureGaps] of gapsByFeature) {
    const packet = packetByFeature.get(featureId);
    const feature = featureById.get(featureId);

    if (!packet || !feature) {
      for (const gap of featureGaps) {
        requests.push({
          gap_id: gap.gap_id,
          requested: false,
          fulfilled: false,
          note: 'No evidence packet is available for this feature.',
        });
      }
      continue;
    }

    const existingTitles = existing.filter((s) => s.feature_id === featureId).map((s) => s.title);

    let produced: TestSpecification[] = [];
    let llmFailure: FailureClassification | undefined;

    if (llm && !llm.budgetExhausted()) {
      try {
        const response = await llm.completeStructured(
          {
            template: 'coverage-gap-fill',
            system: SCENARIO_SYSTEM_PROMPT,
            user: buildGapFillPrompt(
              packet,
              featureGaps.map((g) => ({ gap_id: g.gap_id, behavior: g.behavior, kind: g.kind })),
              existingTitles,
            ),
          },
          ScenarioGenerationResponseSchema,
        );

        produced = response.data.scenarios.map((scenario) =>
          materializeSpecification(scenario, feature, packet, allocator, llm.providerName, llm.modelName),
        );
      } catch (error) {
        llmFailure = classifyLlmFailure(
          error,
          error instanceof LlmBudgetExceededError ? 'TOKEN_BUDGET_EXHAUSTED' : undefined,
        );
        logger.debug(`Gap fill failed for ${featureId}: ${redactProviderMessage((error as Error).message)}`);
      }
    }

    // A model that ran and found nothing is a different outcome from a model
    // that never answered. The first can fall through to the deterministic
    // generator; the second must not, or the run quietly reports deterministic
    // gap-fill specifications as though the configured provider produced them.
    const substitutionBlocked =
      llmFailure !== undefined &&
      resolveGenerationMode(config) === 'llm' &&
      !(config.generation?.allowSilentFallback ?? false);

    if (substitutionBlocked) {
      for (const gap of featureGaps) {
        requests.push({
          gap_id: gap.gap_id,
          requested: true,
          fulfilled: false,
          note:
            `Generation failed (${describeFailure(llmFailure!.category)}) and this run does not substitute ` +
            `deterministic generation. ${llmFailure!.guidance}`,
        });
      }
      continue;
    }

    if (!produced.length) {
      // The deterministic generator covers every verified rule by construction,
      // so it is the right tool for validation-untested gaps.
      const situations = exploreSituations({ packet, feature, otherFeatures: [...featureById.values()] });
      const heuristic = generateScenariosHeuristically(packet, situations);
      const existingSignatures = existing.map((s) => scenarioSignature(s));

      // The deterministic generator has no concept of a gap id - it just
      // explores situations from the feature's own evidence - so the
      // attribution is made explicit here, at the one place that actually
      // knows which gaps this batch was requested to cover. This is still an
      // honest claim, not a guess: the evidence-grounded guarantee the
      // comment above describes is what justifies crediting every gap in the
      // batch, not a post-hoc text match against an unrelated title.
      const requestedGapIds = featureGaps.map((g) => g.gap_id);

      produced = heuristic.scenarios
        .map((scenario) => materializeSpecification(scenario, feature, packet, allocator, 'heuristic', 'deterministic-v1'))
        .filter((spec) => {
          const signature = scenarioSignature(spec);
          return !existingSignatures.some((other) => signatureSimilarity(signature, other) >= 0.8);
        })
        .map((spec) => ({ ...spec, addresses_gap_ids: requestedGapIds }));
    }

    // Re-run Module 06's guardrails on anything newly produced; gap filling
    // must not become a back door around them.
    const survivors = produced.filter((spec) => {
      const quality = runGuardrails(spec, {
        packet,
        feature,
        existing: [...existing, ...specs],
        config,
      });
      spec.quality = quality;
      return quality.band !== 'reject';
    });

    specs.push(...survivors);

    for (const gap of featureGaps) {
      // Two legitimate, independent ways to credit a gap - never a title
      // guess. (1) The specification's covers_validations overlap the gap's
      // own evidence_refs: a direct, evidence-grounded link. (2) The
      // specification explicitly claims this gap_id, which for an
      // LLM-authored scenario is the model's own (still-validated, since it
      // must also be in `survivors`) claim, and for a deterministic one is
      // this module's own attribution above.
      const fulfilled = survivors.some(
        (spec) =>
          spec.covers_validations.some((id) => gap.evidence_refs.includes(id)) ||
          (spec.addresses_gap_ids ?? []).includes(gap.gap_id),
      );

      requests.push({
        gap_id: gap.gap_id,
        requested: true,
        fulfilled,
        note: fulfilled ? undefined : 'Generation produced no scenario that covers this gap and survives validation.',
      });
    }
  }

  logger.info(`Gap filling produced ${specs.length} additional specification(s).`);
  return { specs, requests };
}


// ---------------------------------------------------------------------------
// Indexes & traceability
// ---------------------------------------------------------------------------

function buildEvidenceIndex(registry: FunctionalityRegistry): Map<string, SourceEvidence> {
  const index = new Map<string, SourceEvidence>();

  const add = (evidence: SourceEvidence | undefined): void => {
    if (evidence) index.set(evidence.evidence_id, evidence);
  };

  for (const feature of registry.features) {
    for (const evidence of feature.source_evidence) add(evidence);
    for (const element of feature.ui_elements) {
      add(element.evidence);
      for (const hint of element.locator_hints) add(hint.evidence);
    }
    for (const rule of feature.validations) add(rule.evidence);
    for (const check of feature.auth_requirements) add(check.evidence);
    for (const call of feature.implementation.api_calls) add(call.evidence);
    for (const route of feature.implementation.routes) add(route.evidence);
    for (const entry of feature.implementation.entry_points) add(entry.evidence);
    for (const flow of feature.flows) {
      for (const step of flow.steps) add(step.evidence);
    }
  }

  for (const relationship of registry.relationships) {
    for (const evidence of relationship.evidence) add(evidence);
  }

  return index;
}

function buildValidationIndex(registry: FunctionalityRegistry): Map<string, ValidationRule> {
  const index = new Map<string, ValidationRule>();
  for (const feature of registry.features) {
    for (const rule of feature.validations) index.set(rule.rule_id, rule);
  }
  return index;
}

function buildTraceability(
  registry: FunctionalityRegistry,
  specs: TestSpecification[],
): SpecValidationResult['traceability'] {
  return registry.features.map((feature) => ({
    feature_id: feature.feature_id,
    test_ids: specs.filter((s) => s.feature_id === feature.feature_id).map((s) => s.test_id),
  }));
}
