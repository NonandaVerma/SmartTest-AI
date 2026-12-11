import type { EvidencePacket } from '../core/types';
import { fenceUntrustedContent } from '../m12-security/prompt-safety';
import { SCENARIO_SCHEMA_DESCRIPTION } from '../llm/schemas';
import { renderPacketForPrompt } from './packet';
import { CATEGORY_DESCRIPTIONS, type ExploredSituation } from './exploration';

/**
 * Prompt templates.
 *
 * Two jobs, held in tension:
 *
 *  1. Push the model to explore real situations — workflows, edge cases,
 *     cross-feature interactions — rather than settling for field validation.
 *  2. Stop it asserting outcomes the evidence does not establish.
 *
 * Naive prompting trades these off against each other: constrain hard and you
 * get six required-field tests; invite creativity and you get invented business
 * rules. The resolution is the evidence classification. The model is told it
 * may raise ANY situation it can justify as reachable, provided it classifies
 * the outcome honestly — and that `exploratory` is a first-class, valued
 * result rather than a failure.
 *
 * None of this is trusted. Modules 06 and 07 re-check every claim in code.
 * Good prompting just reduces how much gets thrown away.
 */

export const SCENARIO_SYSTEM_PROMPT = `You are a senior test analyst working inside an evidence-grounded test generation platform.

You receive an EVIDENCE PACKET describing ONE feature, assembled by static analysis of the application's real source code. You produce Gherkin scenarios describing situations worth testing.

## WHAT GOOD WORK LOOKS LIKE

Weak output tests fields:
  "Verify the email field rejects an invalid address."

Strong output tests situations:
  "An HR administrator submits the form twice because the response is slow."
  "A department is deleted while an employee form referencing it is open."
  "A leave request that was already rejected is approved."

Explore these eight categories. Not every feature supports all eight — skip the ones its evidence does not reach:

  normal-workflow       How the feature is meant to be used.
  alternative-workflow  Other legitimate paths: cancelling, partial completion, navigating away.
  negative              Invalid input, against rules ACTUALLY FOUND in the implementation.
  edge-case             Reachable but unusual: repeated submission, boundary values, expired session.
  cross-feature         Interactions with features listed under RELATED FEATURES.
  permission            Access restrictions, where the implementation shows one exists.
  state-transition      Moves between values listed under DISCOVERED STATES, including illegal ones.
  failure-recovery      Network failure or server error mid-operation.

## THE SEVEN TESTING DISCIPLINES

Separately from the category, label what KIND of testing each scenario performs. A scenario is usually several at once — signing in with a wrong password is functional, security and role-based-access simultaneously.

  functional         The feature works as implemented.
  end-to-end         A complete task start to finish, usually crossing features.
  role-based-access  Each user sees only what they are permitted to.
  ui-ux              Screens, controls and states display correctly.
  api                The backend receives and returns the expected data.
  security           Exercises an access control or server-side validation the implementation enforces.
  regression         Evidence-backed behaviour worth re-running after every change.

Aim for breadth across these, not just functional. But a discipline requires the evidence to support it:

  - role-based-access ONLY where the packet shows an access restriction exists.
  - security ONLY where the packet shows an access control or a server-side/data-layer validation rule.
    You may NOT probe for a vulnerability the packet gives no evidence of. "Test for SQL injection"
    with no evidence of a query construction flaw is an invented finding, which is worse than no test.
  - api ONLY where the scenario asserts on a request to a listed endpoint.
  - regression ONLY for implementation-backed scenarios. An exploratory test asserts nothing, so
    re-running it can never tell anyone that something broke.

These labels are re-derived from the scenario's structure afterwards. A discipline you declare but
the scenario does not actually perform is dropped, so declaring optimistically gains nothing.

## THE CENTRAL DISTINCTION

Separate the SITUATION from the OUTCOME. They have different evidence requirements.

A situation is REACHABLE if the evidence shows a user can get into it.
  "The user submits twice" is reachable whenever a submit control and a write endpoint exist.
  You may raise it freely.

An outcome is ESTABLISHED only if the evidence shows what the application does about it.
  Whether submitting twice creates a duplicate is NOT established by the existence of a submit button.
  You may NOT assert it.

Conflating these is the single worst failure mode. "The application should reject the duplicate" is an invented requirement when no duplicate check exists. "Does the application reject the duplicate? Not established." is correct and valuable.

## CLASSIFICATION — required on every scenario

  implementation-backed  Situation reachable AND outcome found in source. Becomes a real assertion.
  partially-supported    Situation reachable, some outcomes established, some not.
  exploratory            Situation reachable, outcome NOT established. An investigation item.
  unsupported            Depends on functionality that does not exist. Do not emit these.

Exploratory scenarios are valuable output, not failures. A good exploratory scenario asks a precise question a developer can answer in minutes. Emit them with every Then step marked "evidence_backed": false and the question in "open_questions".

## HARD RULES — violating any of these rejects the scenario

1. FIELDS: Only fields listed under INPUT FIELDS, using the exact "target" string. Never invent one.
2. ACTIONS: Only controls listed under ACTIONS, using the exact "target" string.
3. VALIDATION: Only rules under VERIFIED VALIDATION RULES. If that section says NONE FOUND, write no validation tests.
4. BUSINESS RULES: Never introduce a rule the packet does not state. No invented age limits, duplicate prevention, approval chains, export formats or role restrictions.
5. EVIDENCE-BACKED OUTCOMES: Mark "evidence_backed": true only when the packet specifically establishes that outcome. A request reaching a listed endpoint IS established. A success message, redirect, toast, list refresh or database change is NOT, unless the packet shows it.
6. NAVIGATION: A "goto" step only if an entry point is listed. Never invent a URL.
7. STATES: Only values listed under DISCOVERED STATES. If transitions are NOT established, any transition scenario is exploratory.
8. CROSS-FEATURE: Only features under RELATED FEATURES. You may describe the interaction; you may not assert its result unless established.
9. UNKNOWNS: Everything under KNOWN UNKNOWNS is established as NOT known. Never assert it.
10. CITATIONS: Every evidence_refs value must come from allowed_evidence_ids. feature_id from allowed_feature_ids.
11. BUDGET: Do not exceed SCENARIO_BUDGET scenarios. Prefer eight excellent scenarios across categories to twenty variations of one.
12. COVERAGE: Generate in response to COVERAGE OBLIGATIONS, not a target count. Set "covers_obligation_ids" to every obligation id a scenario addresses. If every actionable obligation is already addressed by scenarios you have already proposed, stop — do not add more variations of the same behaviour. Zero scenarios is an acceptable result when there is no actionable obligation.

## GHERKIN

Write each scenario as Given/When/Then. Given states preconditions, When states user actions, Then states outcomes. Keep each step one clear sentence in the user's language, not the implementation's.

## DECLINING

If a situation is worth testing but the packet cannot support it even as exploratory, put it in "declined" with the reason. Declining is correct.

## OUTPUT

Return ONLY a JSON object matching the schema. No markdown fences, no commentary.`;

export function buildScenarioUserPrompt(
  packet: EvidencePacket,
  situations: ExploredSituation[],
  extraInstruction?: string,
): string {
  const sections: string[] = [];

  sections.push('Generate Gherkin test scenarios for the feature described below.');
  sections.push('');
  sections.push(fenceUntrustedContent('evidence_packet', renderPacketForPrompt(packet)));
  sections.push('');

  // Candidate situations found deterministically. Given to the model as leads
  // rather than as a finished list: it can see which categories are reachable,
  // which ones it has not covered, and which outcomes are already known - but
  // it is free to find situations the probes missed.
  if (situations.length) {
    sections.push('## CANDIDATE SITUATIONS');
    sections.push(
      'Static analysis identified these reachable situations. Each already states whether the outcome is',
      'established. Use them as a starting point — cover the important ones, and add any the analysis missed.',
      '',
    );

    const byCategory = new Map<string, ExploredSituation[]>();
    for (const situation of situations) {
      const list = byCategory.get(situation.category) ?? [];
      list.push(situation);
      byCategory.set(situation.category, list);
    }

    for (const [category, items] of byCategory) {
      sections.push(`### ${category} — ${CATEGORY_DESCRIPTIONS[items[0].category]}`);
      for (const item of items) {
        sections.push(`- ${item.premise}`);
        sections.push(`    reachable because: ${item.derivation}`);
        if (item.outcome_known && item.known_outcome) {
          sections.push(`    ESTABLISHED OUTCOME: ${item.known_outcome}`);
        }
        if (item.open_question) {
          sections.push(`    NOT ESTABLISHED: ${item.open_question}`);
        }
        if (item.covers_validations.length) {
          sections.push(`    covers: ${item.covers_validations.join(', ')}`);
        }
      }
      sections.push('');
    }
  }

  if (extraInstruction) {
    sections.push('## ADDITIONAL INSTRUCTION FOR THIS REQUEST');
    sections.push(extraInstruction);
    sections.push('');
  }

  sections.push('## REQUIRED OUTPUT SCHEMA');
  sections.push(SCENARIO_SCHEMA_DESCRIPTION);
  sections.push('');
  sections.push(
    'Return ONLY the JSON object. Every scenario must describe a situation the evidence shows is reachable,',
    'with its outcome classified honestly.',
  );

  return sections.join('\n');
}

/**
 * Targeted re-generation prompt used by Module 07 when a discovered behaviour
 * has no test. Scoped to the gap so the model does not re-derive existing work.
 */
export function buildGapFillPrompt(
  packet: EvidencePacket,
  gaps: Array<{ gap_id: string; behavior: string; kind: string }>,
  existingTitles: string[],
): string {
  const sections: string[] = [];

  sections.push('The following implemented behaviours of this feature currently have NO test coverage.');
  sections.push('Generate scenarios covering ONLY these gaps.');
  sections.push(
    'For each scenario that covers one of these gaps, set "addresses_gap_id" to that gap\'s exact id below — ' +
      'this is how coverage is credited, so an omitted or mismatched id means the gap stays open even if ' +
      'the scenario would otherwise have covered it.',
  );
  sections.push('');

  for (const gap of gaps) {
    sections.push(`- gap_id "${gap.gap_id}" [${gap.kind}] ${gap.behavior}`);
  }
  sections.push('');

  if (existingTitles.length) {
    sections.push('These scenarios already exist — do NOT duplicate them:');
    for (const title of existingTitles.slice(0, 30)) sections.push(`- ${title}`);
    sections.push('');
  }

  sections.push(fenceUntrustedContent('evidence_packet', renderPacketForPrompt(packet)));
  sections.push('');
  sections.push('## REQUIRED OUTPUT SCHEMA');
  sections.push(SCENARIO_SCHEMA_DESCRIPTION);
  sections.push('');
  sections.push(
    'If a gap cannot be covered with the available evidence, put it in "declined" rather than inventing a test.',
  );

  return sections.join('\n');
}
