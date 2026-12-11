import type { EvidenceClassification, EvidencePacket, ScenarioCategory } from '../core/types';
import type { GeneratedScenario, ScenarioGenerationResponse } from '../llm/schemas';
import { buildTags } from './gherkin';
import type { ExploredSituation } from './exploration';
import { CATEGORY_ACTION_VERBS } from '../m05-registry/features';

/**
 * Deterministic scenario generator.
 *
 * Driven by the Scenario Exploration Engine: each reachable situation becomes a
 * scenario, with its outcome classified from the situation's own
 * `outcome_known` flag rather than from anyone's judgement.
 *
 * It cannot hallucinate, because every field is constructed from packet data.
 * That makes it three things at once:
 *
 *  1. A working offline engine, so the platform runs end-to-end with no API key
 *     and no source leaving the machine.
 *  2. The control in any model evaluation: a provider that cannot beat this is
 *     not earning its cost.
 *  3. The operational definition of "evidence-backed" in this codebase. Where
 *     this refuses to assert something, the guardrails refuse it too.
 *
 * What it does NOT do is find situations a human would. The probes are fixed,
 * so the exploration is broad but shallow — which is exactly where a good model
 * earns its place.
 */

type PacketInput = EvidencePacket['frontend']['inputs'][number];
type PacketAction = EvidencePacket['frontend']['actions'][number];

export function generateScenariosHeuristically(
  packet: EvidencePacket,
  situations: ExploredSituation[] = [],
): ScenarioGenerationResponse {
  const scenarios: GeneratedScenario[] = [];
  const declined: ScenarioGenerationResponse['declined'] = [];

  const context: BuildContext = {
    packet,
    entryPoint: packet.frontend.entry_points[0],
    inputs: packet.frontend.inputs.filter((i) => i.name ?? i.label),
    submitAction: pickSubmitAction(packet),
    primaryEndpoint: packet.backend.endpoints[0],
  };

  // A UI-presence scenario is always valid: the packet proves these elements
  // exist in source, which needs no behavioural evidence at all.
  const presence = buildPresenceScenario(context);
  if (presence) scenarios.push(presence);

  for (const situation of situations) {
    const built = buildFromSituation(situation, context);

    if (built) scenarios.push(built);
    else {
      declined.push({
        behavior: situation.premise,
        reason:
          'The situation is reachable, but no browser-level interaction could be constructed from the available UI evidence.',
      });
    }
  }

  // Record what was deliberately not generated. These feed the coverage-gap
  // report, where "we looked and the evidence was not there" is the finding.
  for (const unknown of packet.known_unknowns) {
    declined.push({ behavior: unknown.subject, reason: unknown.reason });
  }

  if (!packet.verified_validations.length) {
    declined.push({
      behavior: 'Input validation behaviour',
      reason: 'No validation rules were found in the analysed source for this feature.',
    });
  }

  if (!packet.auth_requirements.length) {
    declined.push({
      behavior: 'Access control behaviour',
      reason: 'No authentication or authorization check was found for this feature.',
    });
  }

  // Highest-value scenarios survive the budget cut.
  const ranked = scenarios.sort((a, b) => priorityRank(b.priority) - priorityRank(a.priority));

  return { scenarios: ranked.slice(0, packet.scenario_budget), declined };
}

interface BuildContext {
  packet: EvidencePacket;
  entryPoint: EvidencePacket['frontend']['entry_points'][number] | undefined;
  inputs: PacketInput[];
  submitAction: PacketAction | undefined;
  primaryEndpoint: EvidencePacket['backend']['endpoints'][number] | undefined;
}

// ---------------------------------------------------------------------------
// Scenario construction
// ---------------------------------------------------------------------------

function buildPresenceScenario(context: BuildContext): GeneratedScenario | undefined {
  const { packet, inputs, entryPoint } = context;
  if (!inputs.length && !packet.frontend.actions.length) return undefined;

  const outcomes = [
    ...inputs.slice(0, 6).map((input) => ({
      assertion: `The "${input.name ?? input.label}" field is visible`,
      observable: 'element-visible' as const,
      evidence_refs: allowed(packet, [input.locator?.evidence.evidence_id]),
      evidence_backed: Boolean(input.locator),
    })),
    ...packet.frontend.actions.slice(0, 3).map((action) => ({
      assertion: `The "${action.text}" control is visible`,
      observable: 'element-visible' as const,
      evidence_refs: allowed(packet, [action.locator?.evidence.evidence_id]),
      evidence_backed: Boolean(action.locator),
    })),
  ];

  const steps = navigationSteps(entryPoint, 1);

  return finish({
    context,
    category: 'normal-workflow',
    title: `${packet.feature_name} - interface elements are present`,
    objective: `Verify the UI elements that implement "${packet.feature_name}" are rendered and reachable.`,
    testType: 'ui',
    testLevel: 'smoke',
    priority: 'medium',
    preconditions: entryPoint ? [`${entryPoint.path} is reachable`] : ['the feature screen is reachable'],
    steps,
    outcomes,
    testData: {},
    coversValidations: [],
    unknowns: entryPoint ? [] : ['No entry-point URL was established; a starting URL must be supplied.'],
    openQuestions: [],
  });
}

function buildFromSituation(situation: ExploredSituation, context: BuildContext): GeneratedScenario | undefined {
  switch (situation.category) {
    case 'normal-workflow':
      return buildWorkflowScenario(situation, context);
    case 'negative':
      return buildValidationScenario(situation, context);
    case 'edge-case':
      return buildEdgeCaseScenario(situation, context);
    case 'alternative-workflow':
      return buildAlternativeScenario(situation, context);
    case 'permission':
    case 'failure-recovery':
      return buildConditionScenario(situation, context);
    case 'cross-feature':
    case 'state-transition':
      // These need a second feature's UI or a seeded record, neither of which
      // static analysis can supply. They are emitted as investigation items so
      // the situation is not lost, but no interaction is fabricated.
      return buildInvestigationItem(situation, context);
    default:
      return undefined;
  }
}

function buildWorkflowScenario(situation: ExploredSituation, context: BuildContext): GeneratedScenario | undefined {
  const { inputs, submitAction, primaryEndpoint, entryPoint, packet } = context;
  if (!inputs.length || !submitAction) return undefined;

  const steps = navigationSteps(entryPoint, 1);
  let order = steps.length + 1;

  for (const input of inputs) {
    const target = input.name ?? input.label!;
    steps.push({
      order: order++,
      action: 'fill',
      target,
      value: sampleValue(input),
      description: `Enter a valid value in "${target}"`,
      evidence_refs: allowed(packet, [input.locator?.evidence.evidence_id]),
    });
  }

  steps.push({
    order: order++,
    action: 'click',
    target: submitAction.text!,
    description: `Click "${submitAction.text}"`,
    evidence_refs: allowed(packet, [submitAction.locator?.evidence.evidence_id]),
  });

  // The only asserted outcome is that the request is issued - the one thing
  // static evidence establishes. Success messages, redirects and persistence
  // become unknowns, not assertions.
  const outcomes = primaryEndpoint
    ? [
        {
          assertion: `A ${primaryEndpoint.method} request is issued to ${primaryEndpoint.path}`,
          observable: 'request-issued' as const,
          evidence_refs: allowed(packet, [packet.allowed_evidence_ids[0]]),
          evidence_backed: !primaryEndpoint.dynamic,
        },
      ]
    : [
        {
          assertion: 'The form submission is accepted without a client-side validation error',
          observable: 'element-state' as const,
          evidence_refs: [],
          evidence_backed: false,
        },
      ];

  return finish({
    context,
    category: situation.category,
    title: situation.premise,
    objective: `Verify the implemented happy path for "${packet.feature_name}".`,
    testType: 'positive',
    testLevel: 'critical-functional',
    priority: packet.category === 'create' || packet.category === 'update' ? 'critical' : 'high',
    preconditions: preconditionsFor(context),
    steps,
    outcomes,
    testData: Object.fromEntries(inputs.map((i) => [i.name ?? i.label!, sampleValue(i)])),
    coversValidations: situation.covers_validations,
    unknowns: positivePathUnknowns(packet),
    openQuestions: situation.open_question ? [situation.open_question] : [],
    situation,
  });
}

function buildValidationScenario(situation: ExploredSituation, context: BuildContext): GeneratedScenario | undefined {
  const { packet, inputs, submitAction, entryPoint } = context;
  if (!submitAction || !inputs.length) return undefined;

  const ruleId = situation.covers_validations[0];
  const rule = packet.verified_validations.find((v) => v.rule_id === ruleId);
  if (!rule) return undefined;

  const target = matchFieldToRule(rule, inputs);
  if (!target) return undefined;

  const targetName = target.name ?? target.label!;
  const invalidValue = invalidValueForRule(rule, target);
  if (invalidValue === undefined) return undefined;

  const steps = navigationSteps(entryPoint, 1);
  let order = steps.length + 1;

  for (const input of inputs) {
    const name = input.name ?? input.label!;
    const isTarget = name === targetName;

    steps.push({
      order: order++,
      action: 'fill',
      target: name,
      value: isTarget ? invalidValue : sampleValue(input),
      description: isTarget
        ? invalidValue === ''
          ? `Leave "${name}" empty`
          : `Enter an invalid value in "${name}"`
        : `Enter a valid value in "${name}"`,
      evidence_refs: allowed(packet, [input.locator?.evidence.evidence_id]),
    });
  }

  steps.push({
    order: order++,
    action: 'click',
    target: submitAction.text!,
    description: `Click "${submitAction.text}"`,
    evidence_refs: allowed(packet, [submitAction.locator?.evidence.evidence_id]),
  });

  // A rule enforced in the browser is observable in the DOM; one enforced on
  // the server is only observable as a rejected request. Asserting the wrong
  // one is a quiet and common source of flaky generated tests.
  const clientEnforced = rule.layer === 'frontend' || (rule.kind === 'required' && target.required === true);

  const outcomes = rule.message
    ? [
        {
          assertion: `The application reports "${rule.message}"`,
          observable: 'text-content' as const,
          evidence_refs: [],
          // The message exists in source; that it is DISPLAYED is a separate
          // claim the static evidence does not make.
          evidence_backed: false,
        },
      ]
    : clientEnforced
      ? [
          {
            assertion: `The submission is blocked and "${targetName}" is reported as invalid`,
            observable: 'element-state' as const,
            evidence_refs: allowed(packet, [target.locator?.evidence.evidence_id]),
            evidence_backed: true,
          },
        ]
      : [
          {
            assertion: 'The request is rejected rather than completing successfully',
            observable: 'response-status' as const,
            evidence_refs: [],
            evidence_backed: false,
          },
        ];

  return finish({
    context,
    category: 'negative',
    title: `${rule.rule} - rejected`,
    objective: `Verify the validation rule "${rule.rule}" found in ${rule.source}.`,
    testType: 'negative',
    testLevel: 'negative',
    priority: rule.kind === 'required' ? 'high' : 'medium',
    preconditions: preconditionsFor(context),
    steps,
    outcomes,
    testData: { [targetName]: invalidValue === '' ? '(empty)' : invalidValue },
    coversValidations: [rule.rule_id],
    unknowns: situation.open_question ? [situation.open_question] : [],
    openQuestions: situation.open_question ? [situation.open_question] : [],
    situation,
  });
}

function buildEdgeCaseScenario(situation: ExploredSituation, context: BuildContext): GeneratedScenario | undefined {
  const { packet, inputs, submitAction, entryPoint } = context;

  // Boundary-length edge cases interact with one specific field.
  const lengthMatch = situation.premise.match(/enters (\d+) characters in "([^"]+)"/);
  if (lengthMatch && submitAction) {
    const length = Number(lengthMatch[1]);
    const targetName = lengthMatch[2];
    const target = inputs.find((i) => (i.name ?? i.label) === targetName);
    if (!target) return undefined;

    const steps = navigationSteps(entryPoint, 1);
    let order = steps.length + 1;

    for (const input of inputs) {
      const name = input.name ?? input.label!;
      steps.push({
        order: order++,
        action: 'fill',
        target: name,
        value: name === targetName ? 'x'.repeat(length) : sampleValue(input),
        description:
          name === targetName ? `Enter ${length} characters in "${name}"` : `Enter a valid value in "${name}"`,
        evidence_refs: allowed(packet, [input.locator?.evidence.evidence_id]),
      });
    }

    steps.push({
      order: order++,
      action: 'click',
      target: submitAction.text!,
      description: `Click "${submitAction.text}"`,
      evidence_refs: allowed(packet, [submitAction.locator?.evidence.evidence_id]),
    });

    return finish({
      context,
      category: 'edge-case',
      title: situation.premise,
      objective: `Verify the declared length limit on "${targetName}".`,
      testType: 'boundary',
      testLevel: 'boundary',
      priority: 'medium',
      preconditions: preconditionsFor(context),
      steps,
      outcomes: [
        {
          assertion: situation.known_outcome ?? `The field does not retain more than ${length - 1} characters`,
          observable: 'element-state' as const,
          evidence_refs: allowed(packet, [target.locator?.evidence.evidence_id]),
          evidence_backed: situation.outcome_known,
        },
      ],
      testData: { [targetName]: `${length} characters` },
      coversValidations: situation.covers_validations,
      unknowns: situation.open_question ? [situation.open_question] : [],
      openQuestions: situation.open_question ? [situation.open_question] : [],
      situation,
    });
  }

  // Double submission: fill once, click twice, observe how many requests go out.
  if (situation.situation_id.includes('double-submit') && submitAction && inputs.length) {
    const steps = navigationSteps(entryPoint, 1);
    let order = steps.length + 1;

    for (const input of inputs) {
      const name = input.name ?? input.label!;
      steps.push({
        order: order++,
        action: 'fill',
        target: name,
        value: sampleValue(input),
        description: `Enter a valid value in "${name}"`,
        evidence_refs: allowed(packet, [input.locator?.evidence.evidence_id]),
      });
    }

    steps.push({
      order: order++,
      action: 'click',
      target: submitAction.text!,
      description: `Click "${submitAction.text}"`,
      evidence_refs: allowed(packet, [submitAction.locator?.evidence.evidence_id]),
    });
    steps.push({
      order: order++,
      action: 'click',
      target: submitAction.text!,
      description: `Click "${submitAction.text}" again before the first request completes`,
      evidence_refs: allowed(packet, [submitAction.locator?.evidence.evidence_id]),
    });

    return finish({
      context,
      category: 'edge-case',
      title: situation.premise,
      objective: 'Investigate how the application handles a repeated submission.',
      testType: situation.outcome_known ? 'negative' : 'exploratory',
      testLevel: 'negative',
      priority: 'high',
      preconditions: preconditionsFor(context),
      steps,
      outcomes: [
        {
          assertion:
            situation.known_outcome ?? 'The application handles the repeated submission without creating a duplicate',
          observable: situation.outcome_known ? ('response-status' as const) : ('unknown' as const),
          evidence_refs: [],
          evidence_backed: situation.outcome_known,
        },
      ],
      testData: {},
      coversValidations: situation.covers_validations,
      unknowns: situation.open_question ? [situation.open_question] : [],
      openQuestions: situation.open_question ? [situation.open_question] : [],
      situation,
    });
  }

  // Whitespace-only and session-expiry edge cases.
  if (situation.situation_id.includes('whitespace') && submitAction) {
    const fieldMatch = situation.premise.match(/required field "([^"]+)"/);
    const targetName = fieldMatch?.[1];
    const target = inputs.find((i) => (i.name ?? i.label)?.toLowerCase() === targetName?.toLowerCase());
    if (!target || !targetName) return undefined;

    const steps = navigationSteps(entryPoint, 1);
    let order = steps.length + 1;

    for (const input of inputs) {
      const name = input.name ?? input.label!;
      steps.push({
        order: order++,
        action: 'fill',
        target: name,
        value: name === (target.name ?? target.label) ? '   ' : sampleValue(input),
        description:
          name === (target.name ?? target.label) ? `Enter only spaces in "${name}"` : `Enter a valid value in "${name}"`,
        evidence_refs: allowed(packet, [input.locator?.evidence.evidence_id]),
      });
    }

    steps.push({
      order: order++,
      action: 'click',
      target: submitAction.text!,
      description: `Click "${submitAction.text}"`,
      evidence_refs: allowed(packet, [submitAction.locator?.evidence.evidence_id]),
    });

    return finish({
      context,
      category: 'edge-case',
      title: situation.premise,
      objective: 'Investigate whether whitespace satisfies the required-field check.',
      testType: situation.outcome_known ? 'negative' : 'exploratory',
      testLevel: 'negative',
      priority: 'medium',
      preconditions: preconditionsFor(context),
      steps,
      outcomes: [
        {
          assertion: situation.known_outcome ?? unestablishedOutcomeText(situation),
          observable: situation.outcome_known ? ('element-state' as const) : ('unknown' as const),
          evidence_refs: [],
          evidence_backed: situation.outcome_known,
        },
      ],
      testData: { [targetName]: '(spaces only)' },
      coversValidations: situation.covers_validations,
      unknowns: situation.open_question ? [situation.open_question] : [],
      openQuestions: situation.open_question ? [situation.open_question] : [],
      situation,
    });
  }

  return buildConditionScenario(situation, context);
}

function buildAlternativeScenario(situation: ExploredSituation, context: BuildContext): GeneratedScenario | undefined {
  const { packet, inputs, entryPoint } = context;

  // "Only required fields completed" is the one alternative path that can be
  // driven deterministically; the rest depend on unestablished behaviour.
  if (situation.situation_id.includes('required-only')) {
    const required = inputs.filter((i) => i.required);
    const submit = context.submitAction;
    if (!required.length || !submit) return undefined;

    const steps = navigationSteps(entryPoint, 1);
    let order = steps.length + 1;

    for (const input of required) {
      const name = input.name ?? input.label!;
      steps.push({
        order: order++,
        action: 'fill',
        target: name,
        value: sampleValue(input),
        description: `Enter a valid value in the required field "${name}"`,
        evidence_refs: allowed(packet, [input.locator?.evidence.evidence_id]),
      });
    }

    steps.push({
      order: order++,
      action: 'click',
      target: submit.text!,
      description: `Click "${submit.text}" without completing the optional fields`,
      evidence_refs: allowed(packet, [submit.locator?.evidence.evidence_id]),
    });

    return finish({
      context,
      category: 'alternative-workflow',
      title: situation.premise,
      objective: 'Verify the feature accepts a submission with only its required fields completed.',
      testType: 'positive',
      testLevel: 'critical-functional',
      priority: 'medium',
      preconditions: preconditionsFor(context),
      steps,
      outcomes: [
        {
          assertion: situation.known_outcome ?? unestablishedOutcomeText(situation),
          observable: situation.outcome_known ? ('request-issued' as const) : ('unknown' as const),
          evidence_refs: [],
          evidence_backed: situation.outcome_known,
        },
      ],
      testData: Object.fromEntries(required.map((i) => [i.name ?? i.label!, sampleValue(i)])),
      coversValidations: [],
      unknowns: situation.open_question ? [situation.open_question] : [],
      openQuestions: situation.open_question ? [situation.open_question] : [],
      situation,
    });
  }

  return buildConditionScenario(situation, context);
}

/**
 * Scenarios whose distinguishing feature is a runtime condition - a failed
 * request, an anonymous session, an expired cookie. Playwright can create all
 * of these precisely, so they are real tests rather than descriptions.
 */
function buildConditionScenario(situation: ExploredSituation, context: BuildContext): GeneratedScenario | undefined {
  const { packet, inputs, submitAction, entryPoint } = context;

  const steps = navigationSteps(entryPoint, 1);
  let order = steps.length + 1;

  // An anonymous-access scenario is navigation only; filling a form the user
  // cannot reach would be incoherent.
  const navigationOnly = situation.runtime_setup?.kind === 'anonymous-session';

  // A role-denial scenario tests the absence of a permission, so the session
  // precondition must state what the user LACKS.
  const deniedRole = situation.premise.match(/without "([^"]+)"/)?.[1];

  if (!navigationOnly && inputs.length && submitAction) {
    for (const input of inputs) {
      const name = input.name ?? input.label!;
      steps.push({
        order: order++,
        action: 'fill',
        target: name,
        value: sampleValue(input),
        description: `Enter a valid value in "${name}"`,
        evidence_refs: allowed(packet, [input.locator?.evidence.evidence_id]),
      });
    }

    steps.push({
      order: order++,
      action: 'click',
      target: submitAction.text!,
      description: `Click "${submitAction.text}"`,
      evidence_refs: allowed(packet, [submitAction.locator?.evidence.evidence_id]),
    });
  }

  if (steps.length === 0) return undefined;

  return finish({
    context,
    category: situation.category,
    title: situation.premise,
    objective: situation.open_question ?? `Verify behaviour when: ${situation.premise}`,
    testType: situation.outcome_known ? 'negative' : 'exploratory',
    testLevel: situation.category === 'permission' ? 'permission' : 'negative',
    priority: situation.importance >= 0.75 ? 'high' : 'medium',
    preconditions: [
      ...preconditionsFor(context, { anonymous: navigationOnly, withoutRole: deniedRole }),
      ...(situation.runtime_setup ? [lowerFirst(situation.runtime_setup.rationale).replace(/\.$/, '')] : []),
    ],
    steps,
    outcomes: [
      {
        assertion: situation.known_outcome ?? unestablishedOutcomeText(situation),
        observable: situation.outcome_known ? ('element-state' as const) : ('unknown' as const),
        evidence_refs: [],
        evidence_backed: situation.outcome_known,
      },
    ],
    testData: {},
    coversValidations: situation.covers_validations,
    unknowns: situation.open_question ? [situation.open_question] : [],
    openQuestions: situation.open_question ? [situation.open_question] : [],
    situation,
  });
}

/**
 * A situation worth recording that cannot be driven by a browser test from
 * static evidence alone - typically because it needs a pre-existing record in a
 * particular state, or a second feature's UI.
 *
 * Emitting it as an investigation item keeps the finding instead of discarding
 * it, without fabricating an interaction that would not work.
 */
function buildInvestigationItem(situation: ExploredSituation, context: BuildContext): GeneratedScenario | undefined {
  const { entryPoint } = context;
  const steps = navigationSteps(entryPoint, 1);

  if (!steps.length) {
    steps.push({
      order: 1,
      action: 'wait',
      description: 'Reach the feature under test (entry point not established by analysis)',
      evidence_refs: [],
    });
  }

  return finish({
    context,
    category: situation.category,
    title: situation.premise,
    objective: situation.open_question ?? situation.derivation,
    testType: 'exploratory',
    testLevel: 'integration',
    priority: situation.importance >= 0.8 ? 'high' : 'medium',
    preconditions: [
      situation.derivation,
      'This scenario requires test data in a specific state, which static analysis cannot provision.',
    ],
    steps,
    outcomes: [
      {
        assertion: situation.known_outcome ?? situation.premise,
        observable: 'unknown' as const,
        evidence_refs: [],
        evidence_backed: false,
      },
    ],
    testData: {},
    coversValidations: situation.covers_validations,
    unknowns: [
      situation.open_question ?? 'The application behaviour in this situation is not established.',
      'The test requires manual setup before it can run.',
    ],
    openQuestions: situation.open_question ? [situation.open_question] : [],
    situation,
  });
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

interface FinishInput {
  context: BuildContext;
  category: ScenarioCategory;
  title: string;
  objective: string;
  testType: GeneratedScenario['test_type'];
  testLevel: GeneratedScenario['test_level'];
  priority: GeneratedScenario['priority'];
  preconditions: string[];
  steps: GeneratedScenario['steps'];
  outcomes: GeneratedScenario['expected_results'];
  testData: Record<string, string>;
  coversValidations: string[];
  unknowns: string[];
  openQuestions: string[];
  situation?: ExploredSituation;
}

function finish(input: FinishInput): GeneratedScenario {
  const { context, situation } = input;
  const packet = context.packet;

  // Classification is DERIVED from the outcomes, never declared. A generator
  // that could self-report its own confidence would drift optimistic; counting
  // evidence-backed outcomes cannot.
  const backed = input.outcomes.filter((o) => o.evidence_backed).length;
  const classification: EvidenceClassification =
    backed === input.outcomes.length && backed > 0
      ? 'implementation-backed'
      : backed > 0
        ? 'partially-supported'
        : 'exploratory';

  const gherkinSteps = buildGherkinSteps(input);

  return {
    title: input.title,
    objective: input.objective,
    test_type: classification === 'exploratory' ? 'exploratory' : input.testType,
    test_level: input.testLevel,
    priority: input.priority,
    scenario_category: input.category,
    // Left empty deliberately: materializeSpecification derives the real set
    // from the finished scenario. Guessing here would just be overridden.
    test_disciplines: [],
    classification,
    gherkin_steps: gherkinSteps,
    involved_features: situation?.involved_feature_ids ?? [packet.feature_id],
    preconditions: input.preconditions,
    steps: input.steps,
    expected_results: input.outcomes,
    test_data: input.testData,
    feature_id: packet.feature_id,
    covers_validations: input.coversValidations,
    // Left empty: the deterministic engine does not claim obligation ids for
    // itself. Module 07 recomputes obligation coverage independently by
    // cross-referencing `covers_validations` and feature evidence, so this
    // is not a gap in tracking - just not a claim this generator makes.
    covers_obligation_ids: [],
    evidence_refs: allowed(packet, [packet.allowed_evidence_ids[0]]),
    unknowns: input.unknowns,
    open_questions: input.openQuestions,
    runtime_setup: situation?.runtime_setup,
  };
}

function buildGherkinSteps(input: FinishInput): GeneratedScenario['gherkin_steps'] {
  const steps: NonNullable<GeneratedScenario['gherkin_steps']> = [];

  const preconditions = input.preconditions.length ? input.preconditions : ['the application is reachable'];
  for (const [index, text] of preconditions.entries()) {
    steps.push({ keyword: index === 0 ? 'Given' : 'And', text: lowerFirst(text), evidence_refs: [] });
  }

  const actions = input.steps.filter((step) => step.action !== 'expect');
  for (const [index, step] of actions.entries()) {
    steps.push({
      keyword: index === 0 ? 'When' : 'And',
      text: gherkinActionText(step),
      evidence_refs: step.evidence_refs,
    });
  }

  for (const [index, outcome] of input.outcomes.entries()) {
    steps.push({
      keyword: index === 0 ? 'Then' : 'And',
      text: lowerFirst(outcome.assertion),
      evidence_refs: outcome.evidence_refs,
      evidence_backed: outcome.evidence_backed,
    });
  }

  return steps;
}

function gherkinActionText(step: GeneratedScenario['steps'][number]): string {
  const target = step.target ? `"${step.target}"` : 'the control';

  switch (step.action) {
    case 'goto':
      return `the user opens ${step.target ?? 'the page'}`;
    case 'fill':
      return step.value === ''
        ? `the user leaves ${target} empty`
        : step.value && step.value.length > 40
          ? `the user enters a ${step.value.length}-character value in ${target}`
          : `the user enters "${step.value ?? ''}" in ${target}`;
    case 'click':
      return `the user clicks ${target}`;
    case 'select':
      return `the user selects "${step.value ?? ''}" in ${target}`;
    case 'check':
      return `the user checks ${target}`;
    case 'uncheck':
      return `the user clears ${target}`;
    case 'press':
      return `the user presses ${step.value ?? 'Enter'}`;
    case 'upload':
      return `the user uploads a file to ${target}`;
    case 'wait':
      return 'the page finishes loading';
    default:
      return lowerFirst(step.description);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pickSubmitAction(packet: EvidencePacket): PacketAction | undefined {
  const actions = packet.frontend.actions.filter((a) => a.text);
  if (!actions.length) return undefined;

  const categoryVerbs = CATEGORY_ACTION_VERBS[packet.category];

  return (
    (categoryVerbs && actions.find((a) => categoryVerbs.test(a.text!))) ??
    actions.find((a) => /save|submit|create|add|update|send|confirm|apply|register|login|sign in/i.test(a.text!)) ??
    actions.find((a) => a.handler) ??
    actions[0]
  );
}

function navigationSteps(
  entryPoint: EvidencePacket['frontend']['entry_points'][number] | undefined,
  startOrder: number,
): GeneratedScenario['steps'] {
  if (!entryPoint) return [];

  return [
    {
      order: startOrder,
      action: 'goto',
      target: entryPoint.path,
      description: `Open ${entryPoint.path}`,
      evidence_refs: [],
    },
  ];
}

function preconditionsFor(
  context: BuildContext,
  options?: { anonymous?: boolean; withoutRole?: string },
): string[] {
  const preconditions: string[] = [];
  const { packet, entryPoint } = context;

  preconditions.push(
    entryPoint
      ? `${entryPoint.path} is reachable`
      : 'the feature screen is reachable (entry-point URL not established by analysis)',
  );

  // An access-control scenario is specifically about NOT having the access.
  // Emitting the standard authenticated precondition here would produce a
  // Given block that contradicts the scenario it introduces.
  if (options?.anonymous) {
    preconditions.push('the user has no authenticated session');
    return preconditions;
  }

  if (options?.withoutRole) {
    preconditions.push(`an authenticated session WITHOUT "${options.withoutRole}" is available`);
    return preconditions;
  }

  if (packet.auth_requirements.length) {
    const roles = packet.auth_requirements.map((a) => a.subject).filter(Boolean);
    preconditions.push(
      roles.length
        ? `an authenticated session holding ${roles.join(' or ')} is available`
        : 'an authenticated session is available',
    );
  }

  return preconditions;
}

function matchFieldToRule(
  rule: EvidencePacket['verified_validations'][number],
  inputs: PacketInput[],
): PacketInput | undefined {
  if (!rule.field) return inputs.length === 1 ? inputs[0] : undefined;

  const field = rule.field.toLowerCase().replace(/[\s_-]/g, '');

  const exact = inputs.find((input) => (input.name ?? '').toLowerCase().replace(/[\s_-]/g, '') === field);
  if (exact) return exact;

  return inputs.find((input) => {
    const haystack = `${input.name ?? ''} ${input.label ?? ''}`.toLowerCase().replace(/[\s_-]/g, '');
    return haystack.includes(field) || (haystack.trim() && field.includes(haystack.trim()));
  });
}

function invalidValueForRule(
  rule: EvidencePacket['verified_validations'][number],
  input: PacketInput,
): string | undefined {
  switch (rule.kind) {
    case 'required':
      return '';
    case 'format':
      if (/email/i.test(rule.rule) || input.input_type === 'email') return 'not-an-email';
      if (input.pattern) return '!!!invalid!!!';
      return undefined;
    case 'length': {
      const max = input.max_length ?? extractNumber(rule.rule);
      return max !== undefined ? 'x'.repeat(max + 1) : undefined;
    }
    case 'range': {
      const bound = extractNumber(rule.rule);
      if (bound === undefined) return undefined;
      return /at least|greater|minimum|min/i.test(rule.rule) ? String(bound - 1) : String(bound + 1);
    }
    case 'type':
      return input.input_type === 'number' ? 'not-a-number' : undefined;
    // Uniqueness needs a known existing record; enum/comparison/custom rules
    // have no derivable counter-example.
    default:
      return undefined;
  }
}

function extractNumber(text: string): number | undefined {
  const match = text.match(/\b(\d+)\b/);
  return match ? Number(match[1]) : undefined;
}

function sampleValue(input: PacketInput): string {
  const type = (input.input_type ?? 'text').toLowerCase();
  const name = (input.name ?? input.label ?? '').toLowerCase();

  if (type === 'email' || /email/.test(name)) return 'test.user@example.com';
  if (type === 'password' || /password/.test(name)) return 'Test1234!';
  if (type === 'number' || /amount|count|quantity|age|salary/.test(name)) return '10';
  if (type === 'date' || /date|dob|birth/.test(name)) return '2024-01-15';
  if (type === 'tel' || /phone|mobile|tel/.test(name)) return '5551234567';
  if (type === 'url' || /url|website|link/.test(name)) return 'https://example.com';
  if (/name/.test(name)) return 'Test Name';

  const value = 'Test Value';
  return input.max_length !== undefined && input.max_length < value.length
    ? value.slice(0, input.max_length)
    : value;
}

function positivePathUnknowns(packet: EvidencePacket): string[] {
  const unknowns: string[] = [];

  if (packet.known_unknowns.some((u) => /post-submission|success|redirect/i.test(u.subject))) {
    unknowns.push('The outcome after a successful submission is not established; no success assertion is made.');
  }
  if (!packet.backend.database_entities.length) {
    unknowns.push('No persistence behaviour was traced; the test does not assert that data was stored.');
  }

  return unknowns;
}

function allowed(packet: EvidencePacket, ids: Array<string | undefined>): string[] {
  return ids.filter((id): id is string => Boolean(id) && packet.allowed_evidence_ids.includes(id!));
}

function priorityRank(priority: GeneratedScenario['priority']): number {
  return { critical: 4, high: 3, medium: 2, low: 1 }[priority];
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/**
 * The Then clause for a situation whose outcome is not established.
 *
 * Phrased as an observation rather than an expectation. "The application
 * handles the situation" sounds like a requirement nobody wrote; "the response
 * is recorded for review" says exactly what the test does — it reaches the
 * situation and reports what happened, leaving the judgement to a human who
 * knows the application.
 */
function unestablishedOutcomeText(situation: ExploredSituation): string {
  return (
    "The application's response to this situation is observed and recorded for review" +
    (situation.open_question ? ` (open question: ${situation.open_question})` : '')
  );
}

export { buildTags };
