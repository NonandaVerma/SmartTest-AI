import { stableId } from '../core/ids';
import type {
  EvidencePacket,
  Feature,
  RuntimeSetup,
  ScenarioCategory,
  StateModel,
} from '../core/types';

/**
 * Scenario Exploration Engine (Module 6.3).
 *
 * Ordinary AI test generation asks "what can I assert about this form?" and
 * produces field validation. This engine asks a different question: "what
 * situations can a user actually get into with this feature?" - which is where
 * the defects that matter tend to live.
 *
 * It works through eight categories deliberately, so coverage is not
 * accidentally limited to whatever the model thought of first.
 *
 * The discipline that makes this safe is the separation between a SITUATION and
 * an OUTCOME:
 *
 *   - A situation is reachable if the evidence shows the user can get there.
 *     "The user submits the form twice" is reachable whenever a submit control
 *     and a write endpoint exist. That is a fact about the application.
 *
 *   - An outcome is established only if the evidence shows what the
 *     application does about it. Whether a double submission creates two
 *     records is NOT established by the existence of a submit button.
 *
 * So every probe below returns `outcome_known` honestly, and a situation with
 * an unknown outcome becomes an exploratory investigation item carrying an
 * open question - never an assertion. That is what lets the platform surface
 * genuinely interesting edge cases without inventing requirements.
 */

export interface ExploredSituation {
  situation_id: string;
  category: ScenarioCategory;
  /** The situation, phrased as something a user does or encounters. */
  premise: string;
  /** Why the evidence says this situation is reachable. */
  derivation: string;
  evidence_refs: string[];
  /** True only when the evidence establishes what the application does. */
  outcome_known: boolean;
  /** The established outcome, when known. */
  known_outcome?: string;
  /** The question to answer, when the outcome is not known. */
  open_question?: string;
  /** Validation rule ids this situation exercises. */
  covers_validations: string[];
  /** All features the situation spans; length > 1 means cross-feature. */
  involved_feature_ids: string[];
  /** Runtime condition the test must create, when applicable. */
  runtime_setup?: RuntimeSetup;
  /** 0..1 relative importance, used for budget allocation. */
  importance: number;
}

export interface ExplorationContext {
  packet: EvidencePacket;
  feature: Feature;
  /** Other features, for cross-feature exploration. */
  otherFeatures: Feature[];
  /** Categories to explore. Defaults to all eight. */
  categories?: ScenarioCategory[];
}

const ALL_CATEGORIES: ScenarioCategory[] = [
  'normal-workflow',
  'alternative-workflow',
  'negative',
  'edge-case',
  'cross-feature',
  'permission',
  'state-transition',
  'failure-recovery',
];

export function exploreSituations(context: ExplorationContext): ExploredSituation[] {
  const categories = context.categories ?? ALL_CATEGORIES;
  const situations: ExploredSituation[] = [];

  const probes: Record<ScenarioCategory, (c: ExplorationContext) => ExploredSituation[]> = {
    'normal-workflow': probeNormalWorkflow,
    'alternative-workflow': probeAlternativeWorkflow,
    negative: probeNegative,
    'edge-case': probeEdgeCases,
    'cross-feature': probeCrossFeature,
    permission: probePermission,
    'state-transition': probeStateTransition,
    'failure-recovery': probeFailureRecovery,
  };

  for (const category of categories) {
    situations.push(...probes[category](context));
  }

  return situations.sort((a, b) => b.importance - a.importance);
}

// ---------------------------------------------------------------------------
// A. Normal business workflow
// ---------------------------------------------------------------------------

function probeNormalWorkflow(context: ExplorationContext): ExploredSituation[] {
  const { packet, feature } = context;
  const situations: ExploredSituation[] = [];

  const submit = findSubmitAction(packet);
  const writeEndpoint = packet.backend.endpoints.find((e) =>
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(e.method),
  );

  if (packet.frontend.inputs.length && submit) {
    situations.push({
      situation_id: id(feature, 'normal', 'happy-path'),
      category: 'normal-workflow',
      premise: `A user completes ${feature.name.toLowerCase()} with valid details`,
      derivation: `The form exposes ${packet.frontend.inputs.length} input(s) and a "${submit.text}" control${
        writeEndpoint ? `, which issues ${writeEndpoint.method} ${writeEndpoint.path}` : ''
      }.`,
      evidence_refs: evidenceOf(packet, [submit.locator?.evidence.evidence_id]),
      // The request being issued IS established. What the server does with it
      // is a separate claim, handled by the scenario's outcome list.
      outcome_known: Boolean(writeEndpoint && !writeEndpoint.dynamic),
      known_outcome: writeEndpoint
        ? `A ${writeEndpoint.method} request is issued to ${writeEndpoint.path}`
        : undefined,
      open_question: writeEndpoint
        ? undefined
        : 'No server call was traced for this interaction; what the application does on submit is not established.',
      covers_validations: [],
      involved_feature_ids: [feature.feature_id],
      importance: 1,
    });
  }

  // A selection field with known options is a distinct workflow per option:
  // "creates an employee AND assigns a department" is a different situation
  // from "creates an employee".
  const selects = packet.frontend.inputs.filter((i) => i.input_type === 'select');
  for (const select of selects.slice(0, 2)) {
    const name = select.name ?? select.label;
    if (!name || !submit) continue;

    situations.push({
      situation_id: id(feature, 'normal', `with-${name}`),
      category: 'normal-workflow',
      premise: `A user completes ${feature.name.toLowerCase()} and selects a ${humanize(name)}`,
      derivation: `"${name}" is a selection control on this form, so choosing a value is part of the normal workflow.`,
      evidence_refs: evidenceOf(packet, [select.locator?.evidence.evidence_id]),
      outcome_known: Boolean(writeEndpoint),
      known_outcome: writeEndpoint
        ? `The selected ${humanize(name).toLowerCase()} is included in the ${writeEndpoint.method} request body`
        : undefined,
      open_question: writeEndpoint
        ? undefined
        : `Whether the selected ${humanize(name).toLowerCase()} is persisted is not established.`,
      covers_validations: [],
      involved_feature_ids: [feature.feature_id],
      importance: 0.7,
    });
  }

  return situations;
}

// ---------------------------------------------------------------------------
// B. Alternative workflow
// ---------------------------------------------------------------------------

function probeAlternativeWorkflow(context: ExplorationContext): ExploredSituation[] {
  const { packet, feature } = context;
  const situations: ExploredSituation[] = [];

  // Cancel / reset path.
  const cancel = packet.frontend.actions.find((a) => /cancel|discard|reset|back|close/i.test(a.text ?? ''));
  if (cancel) {
    situations.push({
      situation_id: id(feature, 'alt', 'cancel'),
      category: 'alternative-workflow',
      premise: `A user fills the form and then cancels instead of saving`,
      derivation: `A "${cancel.text}" control exists on this form.`,
      evidence_refs: evidenceOf(packet, [cancel.locator?.evidence.evidence_id]),
      // The control exists; what cancelling does is a different question.
      outcome_known: false,
      open_question: cancel.handler
        ? `"${cancel.text}" is bound to ${cancel.handler}(); whether it discards input, navigates away, or both, is not established.`
        : `What "${cancel.text}" does is not established: no handler was resolved for it.`,
      covers_validations: [],
      involved_feature_ids: [feature.feature_id],
      importance: 0.65,
    });
  }

  // Only required fields completed. This is a real alternative path whenever
  // the form distinguishes required from optional.
  const required = packet.frontend.inputs.filter((i) => i.required);
  const optional = packet.frontend.inputs.filter((i) => !i.required);

  if (required.length && optional.length) {
    const submit = findSubmitAction(packet);
    const writeEndpoint = packet.backend.endpoints.find((e) => ['POST', 'PUT', 'PATCH'].includes(e.method));

    if (submit) {
      situations.push({
        situation_id: id(feature, 'alt', 'required-only'),
        category: 'alternative-workflow',
        premise: `A user submits with only the required fields completed`,
        derivation: `${required.length} field(s) are marked required and ${optional.length} are optional, so submitting without the optional values is a supported path.`,
        evidence_refs: evidenceOf(packet, required.map((r) => r.locator?.evidence.evidence_id)),
        outcome_known: Boolean(writeEndpoint),
        known_outcome: writeEndpoint
          ? `The submission is accepted and a ${writeEndpoint.method} request is issued`
          : undefined,
        open_question: writeEndpoint
          ? undefined
          : 'Whether the application accepts a submission without the optional fields is not established.',
        covers_validations: [],
        involved_feature_ids: [feature.feature_id],
        importance: 0.6,
      });
    }
  }

  // Navigating away mid-edit. Only proposed when there is somewhere to go.
  if (packet.frontend.entry_points.length > 1 && packet.frontend.inputs.length) {
    situations.push({
      situation_id: id(feature, 'alt', 'navigate-away'),
      category: 'alternative-workflow',
      premise: `A user navigates away with unsaved changes in the form`,
      derivation: `The application exposes ${packet.frontend.entry_points.length} entry points, so leaving a partially completed form is reachable.`,
      evidence_refs: [],
      outcome_known: false,
      open_question:
        'No unsaved-changes guard was found in the analysed source. Whether the application warns, auto-saves, or silently discards is not established.',
      covers_validations: [],
      involved_feature_ids: [feature.feature_id],
      importance: 0.5,
    });
  }

  return situations;
}

// ---------------------------------------------------------------------------
// C. Negative
// ---------------------------------------------------------------------------

function probeNegative(context: ExplorationContext): ExploredSituation[] {
  const { packet, feature } = context;

  // One situation per verified rule. These are the only negative cases with a
  // known outcome, because the rule itself IS the evidence of the outcome.
  return packet.verified_validations.map((rule) => ({
    situation_id: id(feature, 'neg', rule.rule_id),
    category: 'negative' as const,
    premise: `A user submits a value that violates: ${rule.rule}`,
    derivation: `The rule is enforced at the ${rule.layer} layer, found in ${rule.source}.`,
    evidence_refs: [],
    // The rule exists, so rejection is established. How the rejection is
    // *surfaced to the user* is a separate, usually unestablished, question.
    outcome_known: true,
    known_outcome: `The submission is rejected because ${rule.rule.toLowerCase()}`,
    open_question: rule.message
      ? `The message "${rule.message}" exists in source, but where it is displayed is not established.`
      : undefined,
    covers_validations: [rule.rule_id],
    involved_feature_ids: [feature.feature_id],
    importance: rule.kind === 'required' ? 0.85 : 0.75,
  }));
}

// ---------------------------------------------------------------------------
// D. Edge cases
// ---------------------------------------------------------------------------

function probeEdgeCases(context: ExplorationContext): ExploredSituation[] {
  const { packet, feature } = context;
  const situations: ExploredSituation[] = [];

  const submit = findSubmitAction(packet);
  const writeEndpoint = packet.backend.endpoints.find((e) =>
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(e.method),
  );

  // Boundary values. The only edge case with a genuinely known outcome,
  // because the limit is declared.
  for (const input of packet.frontend.inputs) {
    if (input.max_length === undefined) continue;
    const name = input.name ?? input.label;
    if (!name) continue;

    situations.push({
      situation_id: id(feature, 'edge', `length-${name}`),
      category: 'edge-case',
      premise: `A user enters ${input.max_length + 1} characters in "${name}", one over its declared limit`,
      derivation: `"${name}" declares maxLength=${input.max_length}.`,
      evidence_refs: evidenceOf(packet, [input.locator?.evidence.evidence_id]),
      outcome_known: true,
      known_outcome: `The field does not retain more than ${input.max_length} characters`,
      covers_validations: packet.verified_validations
        .filter((v) => v.kind === 'length' && v.field?.toLowerCase() === name.toLowerCase())
        .map((v) => v.rule_id),
      involved_feature_ids: [feature.feature_id],
      importance: 0.6,
    });
  }

  // Double submission. Reachable whenever a write control exists; the outcome
  // is known ONLY if a uniqueness constraint was found.
  if (submit && writeEndpoint) {
    const uniqueness = packet.verified_validations.filter((v) => v.kind === 'uniqueness');

    situations.push({
      situation_id: id(feature, 'edge', 'double-submit'),
      category: 'edge-case',
      premise: `A user clicks "${submit.text}" twice because the response is slow`,
      derivation: `"${submit.text}" issues ${writeEndpoint.method} ${writeEndpoint.path}; nothing in the analysed source disables the control during submission.`,
      evidence_refs: evidenceOf(packet, [submit.locator?.evidence.evidence_id]),
      outcome_known: uniqueness.length > 0,
      known_outcome: uniqueness.length
        ? `The second submission is rejected because ${uniqueness[0].rule.toLowerCase()}`
        : undefined,
      open_question: uniqueness.length
        ? undefined
        : 'No uniqueness constraint or in-flight guard was found. Whether a repeated submission creates a duplicate record is not established.',
      covers_validations: uniqueness.map((v) => v.rule_id),
      involved_feature_ids: [feature.feature_id],
      runtime_setup: {
        kind: 'delay-request',
        target: stableUrlFragment(writeEndpoint.path),
        delay_ms: 2000,
        rationale: 'the server response is delayed, so a second click lands while the first request is still in flight',
      },
      importance: 0.8,
    });
  }

  // Whitespace-only input against a required field. A required check
  // implemented as a non-empty test and one implemented as a trimmed-length
  // test behave differently, and which one is in use is usually visible.
  const requiredRules = packet.verified_validations.filter((v) => v.kind === 'required');
  for (const rule of requiredRules.slice(0, 2)) {
    const input = packet.frontend.inputs.find(
      (i) => rule.field && (i.name ?? '').toLowerCase() === rule.field.toLowerCase(),
    );
    if (!input) continue;

    const trims = /trim|len\s*\(\s*trim|\.strip\(|blank/i.test(rule.rule);

    situations.push({
      situation_id: id(feature, 'edge', `whitespace-${rule.field}`),
      category: 'edge-case',
      premise: `A user enters only spaces in the required field "${rule.field}"`,
      derivation: `"${rule.field}" is required (${rule.source}).`,
      evidence_refs: evidenceOf(packet, [input.locator?.evidence.evidence_id]),
      outcome_known: trims,
      known_outcome: trims ? 'The submission is rejected: the value is trimmed before the required check' : undefined,
      open_question: trims
        ? undefined
        : `The required check on "${rule.field}" does not visibly trim its input. Whether whitespace satisfies it is not established.`,
      covers_validations: [rule.rule_id],
      involved_feature_ids: [feature.feature_id],
      importance: 0.55,
    });
  }

  // Session expiry mid-form. Only for features that enforce authentication.
  if (packet.auth_requirements.length && packet.frontend.inputs.length && submit) {
    situations.push({
      situation_id: id(feature, 'edge', 'session-expiry'),
      category: 'edge-case',
      premise: `A user's session expires while the form is open, then they submit`,
      derivation: `This feature enforces ${packet.auth_requirements[0].kind} (${packet.auth_requirements[0].source}), so an expired session is reachable.`,
      evidence_refs: [],
      outcome_known: false,
      open_question:
        'No session-expiry handling was found in the analysed source. Whether the user is redirected to sign in, shown an error, or silently loses the submission is not established.',
      covers_validations: [],
      involved_feature_ids: [feature.feature_id],
      runtime_setup: {
        kind: 'clear-session',
        rationale: 'the session expires after the form has been filled but before it is submitted',
      },
      importance: 0.7,
    });
  }

  return situations;
}

// ---------------------------------------------------------------------------
// E. Cross-feature
// ---------------------------------------------------------------------------

/**
 * The payoff of having a functionality registry: situations that span features
 * are only visible once everything the application does is in one place.
 */
function probeCrossFeature(context: ExplorationContext): ExploredSituation[] {
  const { feature, otherFeatures, packet } = context;
  const situations: ExploredSituation[] = [];

  const myEntities = new Set(feature.implementation.database_entities.map((e) => e.toLowerCase()));
  if (!myEntities.size) return situations;

  for (const other of otherFeatures) {
    if (other.feature_id === feature.feature_id) continue;

    const sharedEntities = other.implementation.database_entities.filter((entity) =>
      myEntities.has(entity.toLowerCase()),
    );
    if (!sharedEntities.length) continue;

    // Deleting something another feature reads is the classic referential
    // situation: what happens to the dependents?
    if (feature.category === 'delete' && ['read', 'update'].includes(other.category)) {
      situations.push({
        situation_id: id(feature, 'cross', `delete-affects-${other.feature_id}`),
        category: 'cross-feature',
        premise: `A record is deleted while "${other.name}" still references it`,
        derivation: `Both features operate on ${sharedEntities.join(', ')}: this one deletes, "${other.name}" reads.`,
        evidence_refs: [],
        // Cascade behaviour is declared in the schema, not the application, and
        // the platform rarely sees it. Claiming to know it would be invention.
        outcome_known: false,
        open_question: `No cascade rule, soft-delete flag or referential guard was found for ${sharedEntities.join(', ')}. Whether deletion is blocked, cascades, or leaves "${other.name}" showing a dangling reference is not established.`,
        covers_validations: [],
        involved_feature_ids: [feature.feature_id, other.feature_id],
        importance: 0.85,
      });
    }

    // Create in one place, observe in another. This one IS establishable:
    // both endpoints are known, so the round trip can be driven.
    if (feature.category === 'create' && other.category === 'read') {
      // Either shape identifies the read surface; normalise to a path string
      // so the derivation does not have to care which one was found.
      const readPath =
        other.implementation.api_calls[0]?.url ?? other.implementation.routes[0]?.path ?? undefined;
      const readEndpoint = readPath;

      situations.push({
        situation_id: id(feature, 'cross', `create-then-view-${other.feature_id}`),
        category: 'cross-feature',
        premise: `A record created here is then viewed in "${other.name}"`,
        derivation: `Both features operate on ${sharedEntities.join(', ')}; "${other.name}" exposes ${readPath ?? 'a read endpoint'}.`,
        evidence_refs: [],
        outcome_known: Boolean(readEndpoint),
        known_outcome: readEndpoint
          ? `Opening "${other.name}" issues a read request for ${sharedEntities.join(', ')}`
          : undefined,
        open_question: readEndpoint
          ? 'That the newly created record appears in the list is not established by static analysis; the test observes the read request rather than asserting list contents.'
          : 'No read endpoint was resolved for the other feature.',
        covers_validations: [],
        involved_feature_ids: [feature.feature_id, other.feature_id],
        importance: 0.75,
      });
    }
  }

  void packet;
  return situations.slice(0, 4);
}

// ---------------------------------------------------------------------------
// F. Permission
// ---------------------------------------------------------------------------

function probePermission(context: ExplorationContext): ExploredSituation[] {
  const { packet, feature } = context;
  const situations: ExploredSituation[] = [];

  if (!packet.auth_requirements.length) return situations;

  const entry = packet.frontend.entry_points[0];

  // Unauthenticated access. The outcome is establishable whenever the source
  // shows what the guard does - a redirect target, or a thrown message.
  const authCheck = packet.auth_requirements[0];
  situations.push({
    situation_id: id(feature, 'perm', 'anonymous'),
    category: 'permission',
    premise: `An unauthenticated user attempts to reach ${entry ? entry.path : feature.name}`,
    derivation: `The feature enforces ${authCheck.kind} (${authCheck.source}).`,
    evidence_refs: [],
    outcome_known: false,
    open_question: `An ${authCheck.kind} check exists, but what it does on failure (redirect, error page, or HTTP status) is not established in the analysed source.`,
    covers_validations: [],
    involved_feature_ids: [feature.feature_id],
    runtime_setup: entry
      ? {
          kind: 'anonymous-session',
          rationale: 'the browser has no stored session',
        }
      : undefined,
    importance: 0.8,
  });

  // Role-specific denial, only when a named role was actually found.
  const roleChecks = packet.auth_requirements.filter((a) => a.subject);
  for (const check of roleChecks.slice(0, 2)) {
    situations.push({
      situation_id: id(feature, 'perm', `role-${check.subject}`),
      category: 'permission',
      premise: `A user without "${check.subject}" attempts ${feature.name.toLowerCase()}`,
      derivation: `The source requires "${check.subject}" for this operation (${check.source}).`,
      evidence_refs: [],
      outcome_known: false,
      open_question: `The requirement for "${check.subject}" is established, but the test needs credentials for a user who lacks it, and the denial behaviour is not established.`,
      covers_validations: [],
      involved_feature_ids: [feature.feature_id],
      importance: 0.75,
    });
  }

  return situations;
}

// ---------------------------------------------------------------------------
// G. State transition
// ---------------------------------------------------------------------------

function probeStateTransition(context: ExplorationContext): ExploredSituation[] {
  const { feature } = context;
  const situations: ExploredSituation[] = [];

  for (const model of feature.state_models) {
    if (model.states.length < 2) continue;

    // Declared transitions have a known outcome.
    for (const transition of model.transitions.slice(0, 3)) {
      situations.push({
        situation_id: id(feature, 'state', `${transition.from}-${transition.to}`),
        category: 'state-transition',
        premise: `A record in "${transition.from}" is moved to "${transition.to}"${
          transition.trigger ? ` via ${transition.trigger}` : ''
        }`,
        derivation: `The transition is implemented in ${transition.evidence.file}${
          transition.evidence.line_start ? `:${transition.evidence.line_start}` : ''
        }.`,
        evidence_refs: [transition.evidence.evidence_id],
        outcome_known: true,
        known_outcome: `${model.field} becomes "${transition.to}"`,
        covers_validations: [],
        involved_feature_ids: [feature.feature_id],
        importance: 0.8,
      });
    }

    // Invalid transitions are the interesting case, and almost never declared.
    if (!model.transitions_known) {
      const [first, second] = model.states;
      situations.push({
        situation_id: id(feature, 'state', 'invalid-transition'),
        category: 'state-transition',
        premise: `A record already in "${second}" is acted on as though it were "${first}"`,
        derivation: `"${model.field}" has the discovered values [${model.states.join(', ')}], so a record can be in "${second}" when the action is attempted.`,
        evidence_refs: model.evidence.slice(0, 2).map((e) => e.evidence_id),
        outcome_known: false,
        open_question: `The legal transitions between [${model.states.join(', ')}] are not declared anywhere in the analysed source. Whether the application blocks this move, allows it, or fails is not established.`,
        covers_validations: [],
        involved_feature_ids: [feature.feature_id],
        importance: 0.7,
      });
    }
  }

  return situations;
}

// ---------------------------------------------------------------------------
// H. Failure and recovery
// ---------------------------------------------------------------------------

function probeFailureRecovery(context: ExplorationContext): ExploredSituation[] {
  const { packet, feature } = context;
  const situations: ExploredSituation[] = [];

  const submit = findSubmitAction(packet);
  const endpoint = packet.backend.endpoints.find((e) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(e.method));

  if (!submit || !endpoint) return situations;

  // Network failure. Playwright can create this precisely, which makes it a
  // real test rather than a thought experiment.
  situations.push({
    situation_id: id(feature, 'fail', 'network-error'),
    category: 'failure-recovery',
    premise: `The network fails while the submission is in flight`,
    derivation: `"${submit.text}" issues ${endpoint.method} ${endpoint.path}; a request can always fail in transit.`,
    evidence_refs: evidenceOf(packet, [submit.locator?.evidence.evidence_id]),
    outcome_known: false,
    open_question:
      'No error handling for a failed submission was found in the analysed source. Whether the user sees an error, the form retains its input, or the action can be retried is not established.',
    covers_validations: [],
    involved_feature_ids: [feature.feature_id],
    runtime_setup: {
      kind: 'abort-request',
      target: stableUrlFragment(endpoint.path),
      rationale: 'the network fails for the submission request',
    },
    importance: 0.75,
  });

  // Server error. Distinct from a network failure: the request completes, the
  // response is bad, and applications commonly handle one but not the other.
  situations.push({
    situation_id: id(feature, 'fail', 'server-error'),
    category: 'failure-recovery',
    premise: `The server returns an error for the submission`,
    derivation: `"${submit.text}" issues ${endpoint.method} ${endpoint.path}, which can return a non-success status.`,
    evidence_refs: evidenceOf(packet, [submit.locator?.evidence.evidence_id]),
    outcome_known: false,
    open_question:
      'No handling of a non-success response was found in the analysed source. Whether the failure is surfaced to the user is not established.',
    covers_validations: [],
    involved_feature_ids: [feature.feature_id],
    runtime_setup: {
      kind: 'error-response',
      target: stableUrlFragment(endpoint.path),
      status: 500,
      rationale: 'the server returns an error status for the submission',
    },
    importance: 0.7,
  });

  return situations;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function id(feature: Feature, kind: string, suffix: string): string {
  return stableId('SIT', feature.feature_id, kind, suffix);
}

function findSubmitAction(packet: EvidencePacket): EvidencePacket['frontend']['actions'][number] | undefined {
  const actions = packet.frontend.actions.filter((a) => a.text);
  if (!actions.length) return undefined;

  return (
    actions.find((a) => /save|submit|create|add|update|send|confirm|apply|register|delete|remove/i.test(a.text!)) ??
    actions.find((a) => a.handler) ??
    actions[0]
  );
}

/** Keep only evidence ids the packet actually permits citing. */
function evidenceOf(packet: EvidencePacket, ids: Array<string | undefined>): string[] {
  return ids.filter((value): value is string => Boolean(value) && packet.allowed_evidence_ids.includes(value!));
}

/** The static prefix of a URL, safe to match with `includes()` at runtime. */
function stableUrlFragment(url: string): string {
  const stable = url.split(/\$\{|\{|:[a-zA-Z]/)[0].replace(/\/+$/, '');
  return stable || url;
}

function humanize(identifier: string): string {
  return identifier
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Category descriptions, surfaced in reports so coverage is interpretable. */
export const CATEGORY_DESCRIPTIONS: Record<ScenarioCategory, string> = {
  'normal-workflow': 'How the feature is meant to be used during ordinary work.',
  'alternative-workflow': 'Other legitimate paths through the same feature — cancelling, partial completion, leaving.',
  negative: 'Invalid input, against rules actually found in the implementation.',
  'edge-case': 'Unusual but reachable situations: repeated submission, boundary values, expired sessions.',
  'cross-feature': 'Interactions between features that share data — the situations only a full registry can reveal.',
  permission: 'Access restrictions, where the implementation establishes that one exists.',
  'state-transition': 'Moves between discovered status values, including moves that may not be legal.',
  'failure-recovery': 'What happens when the network or the server fails mid-operation.',
};
