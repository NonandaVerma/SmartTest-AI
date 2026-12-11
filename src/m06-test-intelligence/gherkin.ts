import type {
  EvidenceClassification,
  ExpectedResult,
  GherkinKeyword,
  GherkinScenario,
  GherkinStep,
  ScenarioCategory,
  TestDiscipline,
  TestSpecification,
  TestStep,
} from '../core/types';

/**
 * Gherkin as an intermediate artifact.
 *
 * The platform generates Given/When/Then, validates THAT, and only then
 * translates it into Playwright JavaScript. No Cucumber runtime is introduced -
 * the value is structural and editorial:
 *
 *  - Structure. A scenario is a *situation* (preconditions, actions, outcomes),
 *    not a list of clicks. That framing is what makes the exploration engine
 *    able to reason about workflows, state transitions and cross-feature
 *    interactions instead of only field validation.
 *
 *  - Reviewability. A QA lead or product owner can read a .feature file and say
 *    "that's wrong, the department isn't reassigned, it's blocked". They cannot
 *    do that with a Playwright script. Since the whole platform depends on
 *    humans catching what the evidence could not establish, the reviewable
 *    artifact is load-bearing, not decoration.
 *
 * The one Gherkin convention this module enforces beyond the standard: a Then
 * step whose outcome is not evidence-backed is rendered with an explicit
 * marker, so an unverified expectation can never be mistaken for a requirement
 * by someone skimming the feature file.
 */

/** Rendered beside any outcome the evidence does not establish. */
export const UNVERIFIED_MARKER = '# [NOT ESTABLISHED]';

export function renderGherkin(scenario: GherkinScenario, options?: { indent?: string }): string {
  const indent = options?.indent ?? '  ';
  const lines: string[] = [];

  if (scenario.tags.length) {
    lines.push(scenario.tags.map((tag) => (tag.startsWith('@') ? tag : `@${tag}`)).join(' '));
  }

  const keyword = scenario.examples ? 'Scenario Outline' : 'Scenario';
  lines.push(`${keyword}: ${scenario.scenario}`);

  for (const step of scenario.steps) {
    const marker = step.evidence_backed === false ? `   ${UNVERIFIED_MARKER}` : '';
    lines.push(`${indent}${step.keyword} ${step.text}${marker}`);
  }

  if (scenario.examples) {
    lines.push('');
    lines.push(`${indent}Examples:`);
    lines.push(`${indent}${indent}| ${scenario.examples.headers.join(' | ')} |`);
    for (const row of scenario.examples.rows) {
      lines.push(`${indent}${indent}| ${row.join(' | ')} |`);
    }
  }

  return lines.join('\n');
}

/** Render a complete .feature file for one application feature. */
export function renderFeatureFile(
  featureName: string,
  description: string[],
  scenarios: GherkinScenario[],
): string {
  const lines: string[] = [];

  lines.push(`Feature: ${featureName}`);
  for (const line of description) {
    lines.push(`  ${line}`);
  }
  lines.push('');

  for (const [index, scenario] of scenarios.entries()) {
    if (index > 0) lines.push('');
    lines.push(
      renderGherkin(scenario, { indent: '    ' })
        .split('\n')
        .map((line) => (line ? `  ${line}` : line))
        .join('\n'),
    );
  }

  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

export interface GherkinBuilderInput {
  featureName: string;
  scenarioName: string;
  category: ScenarioCategory;
  classification: EvidenceClassification;
  preconditions: Array<{ text: string; evidence_refs?: string[] }>;
  actions: Array<{ text: string; evidence_refs?: string[] }>;
  outcomes: Array<{ text: string; evidence_refs?: string[]; evidence_backed: boolean }>;
  extraTags?: string[];
}

export function buildGherkin(input: GherkinBuilderInput): GherkinScenario {
  const steps: GherkinStep[] = [];

  appendBlock(steps, 'Given', input.preconditions);
  appendBlock(steps, 'When', input.actions);
  appendBlock(
    steps,
    'Then',
    input.outcomes.map((outcome) => ({
      text: outcome.text,
      evidence_refs: outcome.evidence_refs,
      evidence_backed: outcome.evidence_backed,
    })),
  );

  return {
    feature: input.featureName,
    scenario: input.scenarioName,
    tags: buildTags(input.category, input.classification, input.extraTags),
    steps,
  };
}

function appendBlock(
  steps: GherkinStep[],
  keyword: Exclude<GherkinKeyword, 'And' | 'But'>,
  items: Array<{ text: string; evidence_refs?: string[]; evidence_backed?: boolean }>,
): void {
  for (const [index, item] of items.entries()) {
    steps.push({
      // Gherkin reads badly with repeated keywords; subsequent lines use And.
      keyword: index === 0 ? keyword : 'And',
      text: item.text,
      evidence_refs: item.evidence_refs ?? [],
      ...(item.evidence_backed !== undefined ? { evidence_backed: item.evidence_backed } : {}),
    });
  }
}

export function buildTags(
  category: ScenarioCategory,
  classification: EvidenceClassification,
  extra: string[] = [],
): string[] {
  const tags = [`@${category}`, `@${classification}`];

  // An exploratory scenario is tagged so it can be excluded from a regression
  // run with a single --grep filter. Teams should be able to run only the
  // tests that encode established behaviour.
  if (classification === 'exploratory' || classification === 'partially-supported') {
    tags.push('@needs-confirmation');
  }

  for (const tag of extra) {
    const normalized = tag.startsWith('@') ? tag : `@${tag}`;
    if (!tags.includes(normalized)) tags.push(normalized);
  }

  return tags;
}

/**
 * Derive Gherkin from an already-structured specification.
 *
 * Used when a generator produced steps and expected results but no Gherkin -
 * the two representations must stay consistent, so one is derived from the
 * other rather than both being authored independently.
 */
export function gherkinFromSpecification(
  spec: Pick<
    TestSpecification,
    'title' | 'preconditions' | 'steps' | 'expected_results' | 'scenario_category' | 'classification'
  >,
  featureName: string,
  disciplines: TestDiscipline[] = [],
): GherkinScenario {
  return buildGherkin({
    featureName,
    scenarioName: spec.title,
    category: spec.scenario_category,
    classification: spec.classification,
    extraTags: disciplines,
    preconditions: spec.preconditions.length
      ? spec.preconditions.map((text) => ({ text }))
      : [{ text: 'the application is reachable' }],
    actions: spec.steps.filter((step) => step.action !== 'expect').map(describeAction),
    outcomes: spec.expected_results.map((result) => ({
      text: describeOutcome(result),
      evidence_refs: result.evidence_refs,
      evidence_backed: result.evidence_backed,
    })),
  });
}

function describeAction(step: TestStep): { text: string; evidence_refs: string[] } {
  const target = step.target ? `"${step.target}"` : 'the control';

  const text = (() => {
    switch (step.action) {
      case 'goto':
        return `the user opens ${step.target ?? 'the page'}`;
      case 'fill':
        return step.value === ''
          ? `the user leaves ${target} empty`
          : `the user enters ${describeValue(step.value)} in ${target}`;
      case 'click':
        return `the user clicks ${target}`;
      case 'select':
        return `the user selects ${describeValue(step.value)} in ${target}`;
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
        return step.description;
    }
  })();

  return { text, evidence_refs: step.evidence_refs };
}

function describeValue(value: string | undefined): string {
  if (value === undefined) return 'a value';
  if (value === '') return 'nothing';
  if (value.length > 40) return `a ${value.length}-character value`;
  return `"${value}"`;
}

function describeOutcome(result: ExpectedResult): string {
  // The assertion text is already a sentence; Gherkin reads better without a
  // second subject, so leading articles are trimmed rather than re-worded.
  return result.assertion.replace(/^The\s+/, 'the ').replace(/^A\s+/, 'a ');
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * Classify a scenario by how well-established its expected outcome is.
 *
 * Deliberately derived from the outcomes rather than declared by the
 * generator. A model asked to self-report its own confidence will drift
 * optimistic; counting evidence-backed outcomes will not.
 */
export function classifyScenario(input: {
  outcomes: Array<{ evidence_backed: boolean }>;
  /** True when every element the scenario touches was found in source. */
  allTargetsResolved: boolean;
  /** True when the scenario depends on functionality that was never found. */
  dependsOnMissingFunctionality: boolean;
  /** True when a supplied requirements document establishes the outcome. */
  requirementBacked?: boolean;
}): EvidenceClassification {
  if (input.dependsOnMissingFunctionality) return 'unsupported';
  if (!input.outcomes.length) return 'exploratory';

  const backed = input.outcomes.filter((o) => o.evidence_backed).length;

  if (backed === input.outcomes.length && input.allTargetsResolved) return 'implementation-backed';
  if (input.requirementBacked) return 'requirement-backed';

  // The situation is reachable and some outcome is known, but not all of it.
  if (backed > 0) return 'partially-supported';

  // Nothing about the outcome is established. This is a legitimate question
  // about the application, not a test of known behaviour.
  return 'exploratory';
}

/** What the platform should do with a scenario, given its classification. */
export const CLASSIFICATION_POLICY: Record<
  EvidenceClassification,
  { action: 'approve' | 'hold' | 'review' | 'reject'; rationale: string }
> = {
  'implementation-backed': {
    action: 'approve',
    rationale: 'Behaviour and expected outcome are both established by the analysed source.',
  },
  'requirement-backed': {
    action: 'approve',
    rationale: 'Expected outcome is established by a supplied requirement.',
  },
  'partially-supported': {
    action: 'hold',
    rationale:
      'The situation is reachable and partly understood, but at least one expected outcome is not established. Needs confirmation before it can be treated as a regression test.',
  },
  exploratory: {
    action: 'review',
    rationale:
      'A legitimate question about application behaviour that the evidence cannot answer. Delivered as an investigation item, never as an assertion of required behaviour.',
  },
  unsupported: {
    action: 'reject',
    rationale: 'Depends on functionality that was not found anywhere in the analysed source.',
  },
};
