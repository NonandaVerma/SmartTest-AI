import type { PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import type {
  Feature,
  FunctionalityRegistry,
  GeneratedScript,
  ScriptGenerationResult,
  ScriptValidationIssue,
  ScriptValidationReport,
  ScriptValidationResult,
  SpecValidationResult,
  TestSpecification,
} from '../core/types';
import { LlmBudgetExceededError, type LlmClient } from '../llm';
import { ScriptCorrectionResponseSchema } from '../llm/schemas';
import { buildCorrectionPrompt, SCRIPT_SYSTEM_PROMPT } from '../m08-script-generation/prompts';
import { collectAllowedLocators, runStaticChecks, type CheckContext } from './checks';

/**
 * MODULE 09 - Generated Playwright Script Quality Validation
 *
 * Validates that the generated code correctly implements the approved
 * specification - a different question from Module 07's "is the scenario
 * correct?".
 *
 * When validation fails the scripts are not discarded. A bounded correction
 * loop feeds the specific failures plus the original specification back to the
 * generator, revalidates, and escalates to human review if the issue survives.
 * The bound matters: without it, a model that cannot satisfy a check will loop
 * indefinitely, and an unbounded repair loop on a large suite is both expensive
 * and a reliable way to quietly degrade tests until they pass.
 */

/** Stated plainly on every report, because Phase 1 genuinely cannot settle these. */
const PHASE_ONE_LIMITATIONS = [
  'Scripts have not been executed; runtime behaviour is unverified.',
  'A locator present in source may never appear in the rendered DOM due to runtime conditions.',
  'Timing, loading states and asynchronous rendering cannot be assessed statically.',
  'Assertions were checked against the approved specification, not against real application responses.',
  'Test data availability and environment preconditions are assumed, not confirmed.',
];

export interface ScriptValidationOptions {
  generation: ScriptGenerationResult;
  validation: SpecValidationResult;
  registry: FunctionalityRegistry;
  config: PlatformConfig;
  logger: Logger;
  runId: string;
  llm: LlmClient | null;
}

export async function runScriptValidation(
  options: ScriptValidationOptions,
): Promise<{ result: ScriptValidationResult; scripts: GeneratedScript[] }> {
  const { generation, validation, registry, config, logger, runId, llm } = options;

  const specById = new Map(
    [...validation.approved, ...validation.needs_review].map((spec) => [spec.test_id, spec]),
  );
  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));

  const reports: ScriptValidationReport[] = [];
  const scripts = [...generation.scripts];

  const maxAttempts = config.scriptGeneration.maxCorrectionAttempts;

  for (let i = 0; i < scripts.length; i++) {
    const script = scripts[i];

    const specs = script.test_ids
      .map((id) => specById.get(id))
      .filter((spec): spec is TestSpecification => Boolean(spec));

    const feature = resolveFeature(specs, featureById);

    if (!feature) {
      reports.push({
        script_id: script.script_id,
        status: 'needs-human-review',
        issues: [
          {
            issue_id: `${script.script_id}-no-feature`,
            check: 'spec-alignment',
            severity: 'critical',
            message: 'Script could not be matched to a feature in the registry; its provenance cannot be verified.',
          },
        ],
        attempts: 0,
        limitations: PHASE_ONE_LIMITATIONS,
        validated_at: new Date().toISOString(),
      });
      continue;
    }

    const context: CheckContext = {
      script,
      specs,
      feature,
      allowedLocators: collectAllowedLocators(feature),
      allScripts: scripts,
    };

    let issues = runStaticChecks(context);
    let attempts = 1;
    let currentScript = script;

    // --- Correction loop --------------------------------------------------
    while (hasBlockingIssues(issues) && attempts <= maxAttempts) {
      const corrected = await attemptCorrection({
        script: currentScript,
        issues,
        specs,
        feature,
        llm,
        logger,
        attempt: attempts,
      });

      if (!corrected) break;

      currentScript = {
        ...currentScript,
        code: corrected.code,
        generation: { ...currentScript.generation, attempt: attempts + 1 },
      };

      const revalidated = runStaticChecks({ ...context, script: currentScript });

      // Keep the correction only if it genuinely improved matters. A "fix"
      // that trades three critical issues for four is not a fix.
      if (blockingCount(revalidated) < blockingCount(issues)) {
        issues = revalidated;
        scripts[i] = currentScript;
        logger.debug(
          `  ${currentScript.relative_path}: correction ${attempts} resolved ` +
            `${blockingCount(runStaticChecks(context)) - blockingCount(revalidated)} blocking issue(s)`,
        );
      } else {
        logger.debug(`  ${currentScript.relative_path}: correction ${attempts} did not improve; keeping prior version`);
        break;
      }

      attempts++;
    }

    const status = deriveStatus(issues, attempts > 1);

    reports.push({
      script_id: currentScript.script_id,
      status,
      issues,
      attempts,
      limitations: buildLimitations(currentScript, issues),
      validated_at: new Date().toISOString(),
    });

    scripts[i].validation = reports[reports.length - 1];
  }

  const approved = reports.filter((r) => r.status === 'approved' || r.status === 'approved-with-warnings');
  const needsReview = reports.filter((r) => r.status === 'needs-human-review');
  const rejected = reports.filter((r) => r.status === 'rejected');

  logger.success(
    `Validated ${reports.length} script(s): ${approved.length} approved, ` +
      `${needsReview.length} need human review, ${rejected.length} rejected`,
  );

  const byCheck = reports
    .flatMap((r) => r.issues)
    .reduce<Record<string, number>>((acc, issue) => {
      acc[issue.check] = (acc[issue.check] ?? 0) + 1;
      return acc;
    }, {});

  if (Object.keys(byCheck).length) {
    logger.debug(`Issues by check: ${Object.entries(byCheck).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  }

  return {
    result: {
      run_id: runId,
      reports,
      approved_script_ids: approved.map((r) => r.script_id),
      needs_review_script_ids: needsReview.map((r) => r.script_id),
      rejected_script_ids: rejected.map((r) => r.script_id),
    },
    scripts,
  };
}

// ---------------------------------------------------------------------------
// Correction loop
// ---------------------------------------------------------------------------

interface CorrectionOptions {
  script: GeneratedScript;
  issues: ScriptValidationIssue[];
  specs: TestSpecification[];
  feature: Feature;
  llm: LlmClient | null;
  logger: Logger;
  attempt: number;
}

async function attemptCorrection(
  options: CorrectionOptions,
): Promise<{ code: string; unresolved: string[] } | undefined> {
  const { script, issues, specs, feature, llm, logger, attempt } = options;

  const blocking = issues.filter((i) => i.severity === 'critical' || i.severity === 'major');

  // Without a model, the deterministic emitter already produced its best
  // output - re-running it would reproduce the same result.
  if (!llm || llm.budgetExhausted()) {
    logger.debug(
      `  ${script.relative_path}: ${blocking.length} blocking issue(s), no correction provider available; escalating to review`,
    );
    return undefined;
  }

  try {
    const response = await llm.completeStructured(
      {
        template: 'script-correction',
        system: SCRIPT_SYSTEM_PROMPT,
        user: buildCorrectionPrompt(script.code, blocking, specs, feature),
      },
      ScriptCorrectionResponseSchema,
    );

    logger.debug(
      `  ${script.relative_path}: correction attempt ${attempt} returned ` +
        `${response.data.changes.length} change(s), ${response.data.unresolved.length} unresolved`,
    );

    return { code: response.data.code, unresolved: response.data.unresolved };
  } catch (error) {
    if (error instanceof LlmBudgetExceededError) {
      logger.warn('LLM budget exhausted during script correction; remaining issues escalate to human review.');
    } else {
      logger.debug(`  ${script.relative_path}: correction attempt ${attempt} failed: ${(error as Error).message}`);
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Status derivation
// ---------------------------------------------------------------------------

function hasBlockingIssues(issues: ScriptValidationIssue[]): boolean {
  return issues.some((i) => i.severity === 'critical');
}

function blockingCount(issues: ScriptValidationIssue[]): number {
  return issues.filter((i) => i.severity === 'critical' || i.severity === 'major').length;
}

function deriveStatus(issues: ScriptValidationIssue[], wasCorrected: boolean): ScriptValidationReport['status'] {
  const critical = issues.filter((i) => i.severity === 'critical');
  const major = issues.filter((i) => i.severity === 'major');

  if (critical.length) {
    // Syntax and safety failures make a script unusable; everything else
    // critical is something a human can resolve with application knowledge.
    const unusable = critical.some((i) => i.check === 'syntax' || i.check === 'safety');
    return unusable ? 'rejected' : 'needs-human-review';
  }

  if (major.length) return 'needs-human-review';
  if (issues.length || wasCorrected) return 'approved-with-warnings';

  return 'approved';
}

function buildLimitations(script: GeneratedScript, issues: ScriptValidationIssue[]): string[] {
  const limitations = [...PHASE_ONE_LIMITATIONS];

  const unresolvedLocators = issues.filter((i) => i.check === 'locator-evidence');
  if (unresolvedLocators.length) {
    limitations.push(
      `${unresolvedLocators.length} locator(s) in this script could not be traced to source evidence and need manual confirmation.`,
    );
  }

  if (/UNRESOLVED TARGET/.test(script.code)) {
    limitations.push('This script contains steps marked UNRESOLVED TARGET that require manual completion before it can run.');
  }

  if (/ensureAuthenticated/.test(script.code)) {
    limitations.push('This script requires working authentication credentials and a completed helpers/auth.js.');
  }

  if (/unverified-expectation/.test(script.code)) {
    limitations.push(
      'This script records expectations that static analysis could not verify; they are annotated rather than asserted.',
    );
  }

  return limitations;
}

function resolveFeature(
  specs: TestSpecification[],
  featureById: Map<string, Feature>,
): Feature | undefined {
  for (const spec of specs) {
    const feature = featureById.get(spec.feature_id);
    if (feature) return feature;
  }
  return undefined;
}

export { collectAllowedLocators, runStaticChecks } from './checks';
export { PHASE_ONE_LIMITATIONS };
