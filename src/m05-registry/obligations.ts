import { stableId } from '../core/ids';
import type { CoverageObligation, Feature } from '../core/types';

/**
 * Derives the set of testable behaviours a feature's evidence establishes -
 * independent of whether anything currently tests them.
 *
 * This runs once per feature, from evidence alone, before Module 06 ever
 * generates a scenario. It is the "what could legitimately be tested here"
 * question; coverage *state* (is a given obligation actually covered) is a
 * separate question answered later by matching specifications against
 * `obligation_id` (Module 07's `recomputeCoverageGaps`).
 *
 * Deliberately conservative: an obligation is only emitted when the feature's
 * own evidence supports it existing. A feature with one validation rule gets
 * one validation obligation, not an invented set designed to reach a target
 * count.
 */
export function deriveCoverageObligations(feature: Feature): CoverageObligation[] {
  const obligations: CoverageObligation[] = [];
  const base = (suffix: string) => stableId('OBL', feature.feature_id, suffix);

  // The feature's own primary reachable action - every feature with any
  // observable surface has exactly one of these, regardless of how much else
  // is known about it.
  const hasSurface =
    feature.implementation.entry_points.length > 0 ||
    feature.implementation.api_calls.length > 0 ||
    feature.ui_elements.length > 0;

  if (hasSurface) {
    const primaryEvidence = feature.source_evidence.slice(0, 3).map((e) => e.evidence_id);
    const testable = feature.testability === 'high' || feature.testability === 'medium';
    obligations.push({
      obligation_id: base('workflow'),
      feature_id: feature.feature_id,
      module_id: feature.module_id,
      kind: 'normal-workflow',
      behavior: `The feature's primary workflow (${feature.name}) can be completed successfully`,
      evidence_refs: primaryEvidence,
      confidence: feature.confidence,
      actionable: testable && primaryEvidence.length > 0,
      reason_if_not_actionable: testable
        ? primaryEvidence.length
          ? undefined
          : 'No source evidence available to ground this workflow.'
        : `Feature testability is "${feature.testability}".`,
    });
  }

  // One obligation per distinct validation rule - never collapsed into a
  // single "validation works" obligation, since each rule is independently
  // testable and independently evidenced.
  for (const rule of feature.validations) {
    const matchesField =
      Boolean(rule.field) &&
      feature.ui_elements.some((e) => `${e.name ?? ''} ${e.label ?? ''}`.toLowerCase().includes(rule.field!.toLowerCase()));

    obligations.push({
      obligation_id: base(`validation-${rule.rule_id}`),
      feature_id: feature.feature_id,
      module_id: feature.module_id,
      kind: 'validation',
      behavior: rule.description,
      evidence_refs: [rule.evidence.evidence_id],
      confidence: rule.evidence.verification === 'verified' ? 0.9 : 0.6,
      actionable: matchesField,
      reason_if_not_actionable: matchesField ? undefined : `No UI field matches the rule's field "${rule.field ?? 'unknown'}".`,
    });
  }

  // One obligation per distinct auth/permission boundary - "is this reachable
  // by the role it claims to restrict, and refused for any other role".
  const seenAuthSubjects = new Set<string>();
  for (const check of feature.auth_requirements) {
    const key = `${check.kind}:${check.subject ?? ''}`;
    if (seenAuthSubjects.has(key)) continue;
    seenAuthSubjects.add(key);

    obligations.push({
      obligation_id: base(`auth-${check.check_id}`),
      feature_id: feature.feature_id,
      module_id: feature.module_id,
      kind: 'auth-boundary',
      behavior: check.subject
        ? `Access is restricted by ${check.kind} ("${check.subject}")`
        : `Access requires ${check.kind}`,
      evidence_refs: [check.evidence.evidence_id],
      confidence: check.evidence.verification === 'verified' ? 0.9 : 0.6,
      actionable: true,
    });
  }

  // One obligation per known state transition - only when the implementation
  // establishes both the states and the legal moves between them.
  for (const model of feature.state_models) {
    if (!model.transitions_known) continue;
    for (const transition of model.transitions) {
      obligations.push({
        obligation_id: base(`transition-${model.field}-${transition.from}-${transition.to}`),
        feature_id: feature.feature_id,
        module_id: feature.module_id,
        kind: 'state-transition',
        behavior: `${model.entity ?? feature.name}'s "${model.field}" can move from "${transition.from}" to "${transition.to}"${
          transition.trigger ? ` via ${transition.trigger}` : ''
        }`,
        evidence_refs: [transition.evidence.evidence_id],
        confidence: 0.8,
        actionable: true,
      });
    }
  }

  // One obligation per additional reachable entry point beyond the primary
  // one already covered by the normal-workflow obligation above - a feature
  // reachable from more than one route/page is not fully exercised by
  // testing only the first.
  if (feature.implementation.entry_points.length > 1) {
    for (const entryPoint of feature.implementation.entry_points.slice(1)) {
      obligations.push({
        obligation_id: base(`entry-${entryPoint.path}`),
        feature_id: feature.feature_id,
        module_id: feature.module_id,
        kind: 'entry-point',
        behavior: `The feature is also reachable via ${entryPoint.path}`,
        evidence_refs: [],
        confidence: 0.5,
        actionable: feature.testability === 'high' || feature.testability === 'medium',
        reason_if_not_actionable:
          feature.testability === 'high' || feature.testability === 'medium'
            ? undefined
            : `Feature testability is "${feature.testability}".`,
      });
    }
  }

  return obligations;
}
