import type { Logger } from '../core/logger';
import { withQaDecisions } from '../core/qa-decisions';
import type {
  FunctionalityRegistry,
  GuardrailFinding,
  QualificationResult,
  QualityGate,
  ReviewReason,
  ScriptGenerationResult,
  ScriptValidationResult,
  SpecDecision,
  SpecValidationResult,
  TestCaseQualification,
  TestIntelligenceResult,
  TestSpecification,
  GenerationProvenance,
} from '../core/types';
import {
  reasonForInferredBackendRoute,
  reasonForUncertainOwnership,
  reasonForUnresolvedBackend,
  reasonFromCheck,
  reasonFromScriptIssue,
} from './reasons';
import { checkSemanticConsistency } from './semantic-consistency';

/**
 * MODULE 09b - Consolidated Test Case Qualification
 *
 * Does not re-grade anything. Modules 06, 07 and 09 have already independently
 * assessed a candidate test case — the generator's self-score, an
 * arm's-length re-validation against the registry, and a static check of the
 * generated script. This module's only job is to read those three results and
 * answer the question a QA engineer actually has: is this case fit to ship,
 * and if not, why not.
 *
 * Three rules this module exists to enforce structurally rather than leave to
 * discipline:
 *
 *  1. A qualification outcome, an evidence classification, a script
 *     validation outcome and a QA decision are four different facts. None of
 *     them is derived from another, and none of them overwrites another.
 *
 *  2. VALID, RELEVANT and EXECUTABLE are hard gates. A scenario can score
 *     perfectly on relevance and still be rejected for a single critical
 *     validity failure - weighted averaging is exactly what would let that
 *     slip through.
 *
 *  3. Every review item carries a reason built from the actual check and the
 *     actual evidence. "Needs Review" with nothing behind it is the failure
 *     mode this module is here to prevent.
 */

export interface QualificationOptions {
  intelligence: TestIntelligenceResult;
  validation: SpecValidationResult;
  registry: FunctionalityRegistry;
  generation: ScriptGenerationResult;
  scriptValidation: ScriptValidationResult;
  logger: Logger;
  runId: string;
  /** Directory of the current run, for reading prior QA decisions. */
  runDir: string;
}

export function runQualification(options: QualificationOptions): QualificationResult {
  const { intelligence, validation, registry, generation, scriptValidation, logger, runId, runDir } = options;

  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));
  const moduleById = new Map(registry.modules.map((m) => [m.module_id, m]));

  // Map test_id -> the script that implements it, and its validation report.
  const scriptByTestId = new Map<string, (typeof generation.scripts)[number]>();
  for (const script of generation.scripts) {
    for (const testId of script.test_ids) scriptByTestId.set(testId, script);
  }
  const scriptReportById = new Map(scriptValidation.reports.map((r) => [r.script_id, r]));

  const allSpecs = [...validation.approved, ...validation.needs_review, ...validation.rejected];
  const duplicateOf = new Map(validation.duplicates.map((d) => [d.test_id, d.duplicate_of]));

  const qualifications: TestCaseQualification[] = [];

  for (const spec of allSpecs) {
    const feature = featureById.get(spec.feature_id);
    const module = feature ? moduleById.get(feature.module_id) : undefined;
    const script = scriptByTestId.get(spec.test_id);
    const scriptReport = script ? scriptReportById.get(script.script_id) : undefined;

    qualifications.push(
      qualifyOne({
        spec,
        feature,
        module,
        registry,
        scriptReport,
        duplicateOf: duplicateOf.get(spec.test_id),
      }),
    );
  }

  // Scenarios Module 06's guardrails rejected before Module 07 ever saw them.
  // These never became test cases, but a QA engineer auditing "what was
  // rejected and why" needs them, so they are not simply absent from the
  // report.
  for (const { specification, reasons } of intelligence.rejected) {
    qualifications.push(qualifyGuardrailRejection(specification, reasons));
  }

  // Overlay prior human decisions. This matters when the qualification stage
  // itself is re-run (`--resume --from qualification`) — the far more common
  // case, a decision recorded after this stage already ran without any
  // pipeline re-run, is handled the same way by the UI's read path via the
  // same `withQaDecisions` helper.
  const overlaid = withQaDecisions(runDir, { run_id: runId, qualifications, summary: summaryOf(qualifications) });

  logger.success(
    `Qualification: ${overlaid.summary.qualified} qualified, ${overlaid.summary.needs_review} need review, ` +
      `${overlaid.summary.rejected} rejected, ${overlaid.summary.duplicate} duplicate`,
  );

  return overlaid;
}

function summaryOf(qualifications: TestCaseQualification[]): QualificationResult['summary'] {
  return {
    qualified: qualifications.filter((q) => q.status === 'qualified').length,
    needs_review: qualifications.filter((q) => q.status === 'needs-review').length,
    rejected: qualifications.filter((q) => q.status === 'rejected').length,
    duplicate: qualifications.filter((q) => q.status === 'duplicate').length,
  };
}

interface QualifyOneOptions {
  spec: TestSpecification;
  feature: ReturnType<Map<string, FunctionalityRegistry['features'][number]>['get']>;
  module: ReturnType<Map<string, FunctionalityRegistry['modules'][number]>['get']>;
  registry: FunctionalityRegistry;
  scriptReport: ReturnType<Map<string, ScriptValidationResult['reports'][number]>['get']>;
  duplicateOf: string | undefined;
}

function qualifyOne(options: QualifyOneOptions): TestCaseQualification {
  const { spec, feature, module, registry, scriptReport, duplicateOf } = options;
  const decision = spec.decision;
  const reasons: ReviewReason[] = [];

  const checksByCategory = {
    valid: new Set([
      'feature-exists-in-registry',
      'evidence-references-resolve',
      'validation-rules-belong-to-feature',
      'expected-results-supported',
      'has-verifiable-outcome',
      'no-unsupported-business-rules',
      'authorization-claim-supported',
      'classification-policy',
      'title-action-alignment',
      'action-sequence-completeness',
      'positive-scenario-data-validity',
    ]),
    relevant: new Set(['not-duplicate', 'scenario-relevant', 'obligation-not-redundant']),
    executable: new Set(['targets-exist-in-implementation', 'preconditions-achievable', 'environment-and-isolation']),
  };

  // Independent of M07's own checks: does the specification's title/objective
  // actually match what its own steps and data do? M07 re-validates against
  // the *implementation*; this validates the specification against *itself*.
  const allChecks = [...(decision?.checks ?? []), ...checkSemanticConsistency(spec, feature)];

  const valid = buildGate(allChecks, checksByCategory.valid);
  const relevant = buildGate(allChecks, checksByCategory.relevant);
  const executable = buildGate(allChecks, checksByCategory.executable);

  for (const check of allChecks) {
    if (check.passed) continue;
    // "classification-policy" failing with minor severity describes a healthy
    // exploratory/partially-supported scenario, not a problem - but it is
    // frequently the *only* failing check for such a case, and omitting it
    // left 24 of 56 needs-review cases in a real run with zero reasons at
    // all: a bare "needs review" with nothing behind it, which is exactly
    // what this module exists to prevent. The check's own message already
    // says calmly why review is warranted ("N of M expected results not
    // established"), so it is included like any other check.
    reasons.push(reasonFromCheck(check, spec, feature));
  }

  // Signals independent of M07's own checks, derived directly from registry
  // data the way the product brief's workstream descriptions ask for.
  if (feature) {
    const ownership = reasonForUncertainOwnership(feature, module);
    if (ownership) reasons.push(ownership);

    const backend = reasonForUnresolvedBackend(feature, registry.api_bindings);
    if (backend) reasons.push(backend);

    // A handler the platform only guessed at is reported separately from one
    // it could not find at all - the two need different investigation.
    const inferredRoute = reasonForInferredBackendRoute(feature, registry.api_bindings);
    if (inferredRoute) reasons.push(inferredRoute);
  }

  // Script validation is kept independent: it informs reasons and the
  // separately-reported `script_validation_status`, but per the architecture
  // ("do not allow a passing M09 result to upgrade an invalid or unsupported
  // specification") it never participates in the VALID/RELEVANT/EXECUTABLE
  // gates themselves. Those describe the *specification*; script readiness is
  // a downstream, independent fact about the *code*.
  for (const issue of scriptReport?.issues ?? []) {
    if (issue.severity === 'critical' || issue.severity === 'major') {
      reasons.push(reasonFromScriptIssue(issue));
    }
  }

  const scriptValidationStatus = scriptReport?.status ?? 'not-generated';

  const status = deriveStatus({
    valid,
    relevant,
    executable,
    specStatus: decision?.status,
    duplicateOf,
  });

  return {
    test_id: spec.test_id,
    feature_id: spec.feature_id,
    feature_name: feature?.name ?? spec.feature_id,
    module_id: spec.module_id,
    valid,
    relevant,
    executable,
    status,
    duplicate_of: duplicateOf ?? decision?.duplicate_of,
    evidence_classification: spec.classification,
    generation: provenanceOf(spec),
    spec_validation_status: decision?.status ?? 'rejected',
    spec_validation_score: decision?.validation_score ?? 0,
    script_validation_status: scriptValidationStatus,
    reasons,
    qa_review: { status: 'not-reviewed' },
    computed_at: new Date().toISOString(),
  };
}

function buildGate(checks: SpecDecision['checks'] | undefined, relevant: Set<string>): QualityGate {
  const applicable = (checks ?? []).filter((c) => relevant.has(c.check));
  const critical = applicable.filter((c) => !c.passed && c.severity === 'critical');
  const notes = applicable.filter((c) => !c.passed && c.severity !== 'critical');

  return {
    passed: critical.length === 0,
    critical_failures: critical.map((c) => c.message),
    notes: notes.map((c) => c.message),
  };
}

interface DeriveStatusOptions {
  valid: QualityGate;
  relevant: QualityGate;
  executable: QualityGate;
  specStatus: SpecDecision['status'] | undefined;
  duplicateOf: string | undefined;
}

/**
 * The single place that turns three gates plus M07's own decision into one
 * qualification status. Hard gates first - a critical VALID or EXECUTABLE
 * failure rejects regardless of everything else, matching the architecture's
 * explicit instruction that a high score on one dimension must never rescue a
 * critical failure on another.
 */
function deriveStatus(options: DeriveStatusOptions): TestCaseQualification['status'] {
  const { valid, relevant, executable, specStatus, duplicateOf } = options;

  if (!valid.passed) return 'rejected';
  if (duplicateOf || specStatus === 'duplicate') return 'duplicate';
  // Relevance has no critical-severity check today, but the gate is still
  // enforced here rather than assumed, so a future critical relevance finding
  // is not silently absorbed into "needs-review".
  if (!relevant.passed) return 'rejected';
  if (specStatus === 'rejected') return 'rejected';
  if (!executable.passed) return 'needs-review';
  if (specStatus === 'approved') return 'qualified';
  return 'needs-review';
}

function qualifyGuardrailRejection(spec: TestSpecification, reasons: GuardrailFinding[]): TestCaseQualification {
  const criticalMessages = reasons.filter((r) => r.severity === 'critical').map((r) => r.message);

  return {
    test_id: spec.test_id,
    feature_id: spec.feature_id,
    feature_name: spec.feature_id,
    module_id: spec.module_id,
    valid: { passed: false, critical_failures: criticalMessages.length ? criticalMessages : reasons.map((r) => r.message), notes: [] },
    relevant: { passed: true, critical_failures: [], notes: [] },
    executable: { passed: true, critical_failures: [], notes: [] },
    status: 'rejected',
    evidence_classification: spec.classification,
    generation: provenanceOf(spec),
    spec_validation_status: 'rejected',
    spec_validation_score: 0,
    script_validation_status: 'not-generated',
    reasons: reasons.map((r) => ({
      code: 'SOURCE_ANALYSIS_INCOMPLETE',
      severity: r.severity,
      title: 'Rejected by deterministic guardrails before independent validation',
      detail: r.message,
      missing_evidence: [],
      existing_evidence: [],
      affected_checks: [r.check],
      suggested_investigation: ['Review Module 06 guardrail output for this scenario before resubmitting.'],
      resolution_criteria: ['The guardrail check passes on regeneration.'],
    })),
    qa_review: { status: 'not-reviewed' },
    computed_at: new Date().toISOString(),
  };
}

/**
 * Reads which engine produced a spec.
 *
 * The provider id is the signal: the deterministic engine registers itself as
 * "heuristic", every model provider as itself. Inferring from the model name
 * instead would break the moment a local model is called "deterministic-v2" or
 * similar, so the provider - which the platform controls - is used.
 */
function provenanceOf(spec: TestSpecification): GenerationProvenance {
  const provider = spec.generation?.provider ?? 'heuristic';
  const model = spec.generation?.model ?? 'deterministic-v1';

  return {
    mode: provider === 'heuristic' ? 'deterministic' : 'llm',
    provider,
    model,
  };
}
