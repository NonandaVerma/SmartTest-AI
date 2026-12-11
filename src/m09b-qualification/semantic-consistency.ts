import type { Feature, SpecDecision, TestSpecification, TestStep } from '../core/types';

/**
 * Master Prompt 2, Workstream E: a specification can pass every structural
 * and evidence check Modules 06/07/09 run and still describe the wrong test
 * — "Delete employee" whose steps only open the record, "Submit empty form"
 * whose fields are all populated. Nothing in the pipeline checked this before
 * this file; the audit confirmed it (M09b item #12, CONFIRMED OPEN).
 *
 * These are deliberately narrow, deterministic text/structure checks, not an
 * LLM judging its own output. Each one answers a specific, checkable question
 * about whether the title/objective's claim is actually backed by the
 * scenario's own steps and data — the same "claim must have evidence"
 * principle the rest of the platform already applies to the implementation,
 * now applied to the specification's internal consistency.
 *
 * Output shape matches `SpecDecision['checks']` so these slot directly into
 * the existing VALID gate alongside Module 07's checks — no second
 * qualification scheme, per §3.5/§13.4.
 */

export type SemanticCheck = SpecDecision['checks'][number];

const DELETE_WORDS = /\b(delete|remove|destroy)\b/i;
const CANCEL_WORDS = /\b(cancel|abort|discard)\b/i;
const EMPTY_WORDS = /\b(empty|blank)\b/i;
const MISSING_WORDS = /\bmissing\b/i;

/**
 * Quoted spans are frequently a cited permission/field/value name, not a
 * claim about what the scenario does — "A user without \"employee.delete\"
 * attempts create employee" is a create-permission test, not a delete one.
 * Stripping quotes before matching is what tells these apart.
 */
function textOf(spec: TestSpecification): string {
  return `${spec.title} ${spec.objective}`.replace(/"[^"]*"/g, '');
}

function stepText(step: TestStep): string {
  return `${step.target ?? ''} ${step.description}`;
}

/**
 * "Delete X" / "Remove X" must be backed by a step that actually targets a
 * delete-like control or action — not just a view/open step. A title
 * claiming deletion while the steps only navigate to and inspect the record
 * is exactly the master prompt's "Title says Delete employee, steps only
 * open the record" example.
 */
/**
 * A UI-presence/smoke check ("Delete Employee - interface elements are
 * present") legitimately names the feature in its title without performing
 * the feature's action — it is checking the control exists, not using it.
 * The action-claim checks below do not apply to these.
 */
function isPresenceCheck(spec: TestSpecification): boolean {
  return spec.test_type === 'ui' && spec.test_level === 'smoke';
}

function checkDeleteClaim(spec: TestSpecification): SemanticCheck | undefined {
  if (isPresenceCheck(spec)) return undefined;
  if (!DELETE_WORDS.test(textOf(spec))) return undefined;

  const hasDeleteStep = spec.steps.some(
    (step) => (step.action === 'click' || step.action === 'press') && DELETE_WORDS.test(stepText(step)),
  );

  if (hasDeleteStep) return undefined;

  return {
    check: 'title-action-alignment',
    passed: false,
    severity: 'critical',
    message: `Title/objective claims a delete/remove action, but no step clicks or presses a target matching "delete"/"remove"/"destroy". The scenario does not perform what its title promises.`,
  };
}

/**
 * "Cancel X" must be backed by a step that actually cancels — the master
 * prompt's "Title says Cancel deletion, but no cancel action occurs" example.
 */
function checkCancelClaim(spec: TestSpecification): SemanticCheck | undefined {
  if (isPresenceCheck(spec)) return undefined;
  if (!CANCEL_WORDS.test(textOf(spec))) return undefined;

  const hasCancelStep = spec.steps.some(
    (step) => (step.action === 'click' || step.action === 'press') && CANCEL_WORDS.test(stepText(step)),
  );

  if (hasCancelStep) return undefined;

  return {
    check: 'title-action-alignment',
    passed: false,
    severity: 'critical',
    message: `Title/objective claims a cancel action, but no step clicks or presses a target matching "cancel"/"abort"/"discard". The scenario does not perform what its title promises.`,
  };
}

/**
 * "Submit empty form" / "with a blank field" contradicted by a fill step that
 * actually supplies a non-empty value — the master prompt's "Title says
 * Submit empty form, but every field is populated" example. Checked the
 * other direction too: a title that does not claim emptiness but every
 * meaningful field is left unfilled while the scenario is not itself an
 * emptiness/validation scenario is a weaker, non-critical signal, so it is
 * intentionally not flagged here to avoid false positives on scenarios that
 * legitimately have no fields to fill (e.g. a pure navigation check).
 */
function checkEmptyFieldClaim(spec: TestSpecification): SemanticCheck | undefined {
  const text = textOf(spec);
  if (!EMPTY_WORDS.test(text) && !MISSING_WORDS.test(text)) return undefined;

  const fillsWithValue = spec.steps.filter((step) => step.action === 'fill' && step.value && step.value.trim().length > 0);
  if (fillsWithValue.length === 0) return undefined;

  return {
    check: 'title-action-alignment',
    passed: false,
    severity: 'critical',
    message:
      `Title/objective claims an empty, blank or missing field, but ${fillsWithValue.length} fill step(s) supply ` +
      `a non-empty value (e.g. target="${fillsWithValue[0].target ?? 'unknown'}" value="${fillsWithValue[0].value}"). ` +
      `The test data contradicts the scenario it claims to exercise.`,
  };
}

/**
 * A request-issued expected result with no step that could plausibly trigger
 * it (no click/press after the last fill, no goto) is an action-sequence gap
 * — the master prompt's "missing actions between an initial interaction and
 * the expected result" item. Kept conservative: only fires when there is
 * literally no click/press anywhere in the scenario, since Playwright forms
 * can legitimately submit via keyboard (press) rather than a click.
 */
function checkRequestNeedsTrigger(spec: TestSpecification): SemanticCheck | undefined {
  // response-status shares the same requirement as request-issued: both can
  // only be observed once something actually submits.
  const claimsRequest = spec.expected_results.some((r) => r.observable === 'request-issued' || r.observable === 'response-status');
  if (!claimsRequest) return undefined;

  const hasTrigger = spec.steps.some((step) => step.action === 'click' || step.action === 'press');
  if (hasTrigger) return undefined;

  return {
    check: 'action-sequence-completeness',
    passed: false,
    severity: 'critical',
    message:
      'An expected result claims a request was issued or a response status was observed, but no step clicks or presses ' +
      'anything that could trigger a submission. The sequence is missing the action that would cause the claimed request.',
  };
}

/**
 * A "positive"-typed scenario claims to exercise the successful path. If its
 * own fill-step values violate a constraint the implementation itself
 * declares on that field (required, length, pattern), the scenario cannot
 * actually be testing success — it will fail for the wrong reason, a
 * validation rejection, rather than verifying what its title/objective
 * claims. Checked purely against structural field metadata already extracted
 * from source (`UIElement.required/max_length/min_length/pattern`) — never
 * against a field or business rule the implementation does not itself state.
 *
 * Conservative by construction: only runs for `test_type === 'positive'`
 * (the platform's own, explicit "this should succeed" declaration), and only
 * against constraints the source evidence actually declares — an element
 * with no declared pattern/length is never second-guessed.
 */
function matchesTarget(element: Feature['ui_elements'][number], target: string | undefined): boolean {
  if (!target) return false;
  const t = target.trim().toLowerCase();
  return (element.name ?? '').trim().toLowerCase() === t || (element.label ?? '').trim().toLowerCase() === t;
}

function checkPositiveScenarioDataValidity(spec: TestSpecification, feature: Feature | undefined): SemanticCheck | undefined {
  if (spec.test_type !== 'positive' || !feature) return undefined;

  const violations: string[] = [];

  for (const step of spec.steps) {
    if (step.action !== 'fill' || step.value === undefined) continue;
    const element = feature.ui_elements.find((e) => matchesTarget(e, step.target));
    if (!element) continue;

    if (element.required && step.value.trim() === '') {
      violations.push(`"${step.target}" is required but left empty`);
      continue;
    }
    if (element.max_length !== undefined && step.value.length > element.max_length) {
      violations.push(`"${step.target}" value is ${step.value.length} characters, exceeding its own maxLength of ${element.max_length}`);
      continue;
    }
    if (element.min_length !== undefined && step.value.length < element.min_length) {
      violations.push(`"${step.target}" value is ${step.value.length} characters, under its own minLength of ${element.min_length}`);
      continue;
    }
    if (element.pattern) {
      try {
        if (!new RegExp(element.pattern).test(step.value)) {
          violations.push(`"${step.target}" value "${step.value}" does not match its own declared pattern ${element.pattern}`);
        }
      } catch {
        // An unparseable pattern from source is a source-analysis concern, not
        // a specification-consistency one; not this check's job to flag it.
      }
    }
  }

  if (!violations.length) return undefined;

  return {
    check: 'positive-scenario-data-validity',
    passed: false,
    severity: 'critical',
    message:
      `This is a positive (should-succeed) scenario, but its own test data violates a constraint the implementation ` +
      `declares on the same field: ${violations.join('; ')}. It would fail on a validation rejection, not verify success.`,
  };
}

/** Runs every semantic-consistency check and returns only the ones that found a problem. */
export function checkSemanticConsistency(spec: TestSpecification, feature?: Feature): SemanticCheck[] {
  return [
    checkDeleteClaim(spec),
    checkCancelClaim(spec),
    checkEmptyFieldClaim(spec),
    checkRequestNeedsTrigger(spec),
    checkPositiveScenarioDataValidity(spec, feature),
  ].filter((c): c is SemanticCheck => c !== undefined);
}
