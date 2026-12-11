import type { Logger } from '../core/logger';
import type {
  Feature,
  FunctionalityRegistry,
  GeneratedScript,
  ScriptValidationResult,
  SpecValidationResult,
  TestSpecification,
  TraceabilityResult,
  TraceabilityRow,
} from '../core/types';

/**
 * MODULE 10 - Test Coverage & Traceability
 *
 * Answers the question the architecture raises directly: how do we know every
 * approved test case actually became a Playwright script, correctly?
 *
 * The distinction this module is careful about is scenario coverage versus
 * code coverage. Without executing the tests or instrumenting the application,
 * the platform cannot claim that any percentage of source lines is exercised.
 * It can only state which discovered behaviours have a corresponding test. That
 * caveat is attached to the artifact itself, not left to a footnote, because
 * "85% coverage" read off a static report is exactly the kind of number that
 * gets quoted to a steering committee.
 */

const COVERAGE_DISCLAIMER =
  'This report measures SCENARIO coverage: which discovered behaviours have a corresponding generated test. ' +
  'It is not source-code coverage. No test has been executed and the application was not instrumented, ' +
  'so no claim is made about which lines, branches or paths are exercised at runtime. ' +
  'Runtime coverage measurement is Phase 2 scope.';

export interface TraceabilityOptions {
  validation: SpecValidationResult;
  scripts: GeneratedScript[];
  scriptValidation: ScriptValidationResult;
  registry: FunctionalityRegistry;
  logger: Logger;
  runId: string;
}

export function runTraceability(options: TraceabilityOptions): TraceabilityResult {
  const { validation, scripts, scriptValidation, registry, logger, runId } = options;

  const allSpecs = [...validation.approved, ...validation.needs_review];
  const specById = new Map(allSpecs.map((spec) => [spec.test_id, spec]));
  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));
  const reportByScriptId = new Map(scriptValidation.reports.map((r) => [r.script_id, r]));

  // Map each test id to the script(s) claiming to implement it.
  const scriptsByTestId = new Map<string, GeneratedScript[]>();
  for (const script of scripts) {
    for (const testId of script.test_ids) {
      const list = scriptsByTestId.get(testId) ?? [];
      list.push(script);
      scriptsByTestId.set(testId, list);
    }
  }

  // --- Rows: one per approved specification --------------------------------
  const rows: TraceabilityRow[] = [];

  for (const spec of allSpecs) {
    const feature = featureById.get(spec.feature_id);
    const matchingScripts = scriptsByTestId.get(spec.test_id) ?? [];
    const script = matchingScripts[0];
    const report = script ? reportByScriptId.get(script.script_id) : undefined;

    const stepsInSpec = spec.steps.filter((s) => !['wait', 'expect'].includes(s.action)).length;
    const assertionsInSpec = spec.expected_results.filter((r) => r.evidence_backed).length;

    const represented = script
      ? countRepresentation(script, spec)
      : { steps: 0, assertions: 0 };

    const mapping: TraceabilityRow['mapping'] = !script
      ? 'missing-script'
      : represented.steps < stepsInSpec || represented.assertions < assertionsInSpec
        ? 'partial'
        : 'mapped';

    rows.push({
      test_id: spec.test_id,
      feature_id: spec.feature_id,
      feature_name: feature?.name ?? 'Unknown feature',
      module_id: spec.module_id,
      spec_status: spec.decision?.status ?? 'approved',
      script_id: script?.script_id,
      script_path: script?.relative_path,
      script_status: report?.status,
      steps_in_spec: stepsInSpec,
      steps_represented: represented.steps,
      assertions_in_spec: assertionsInSpec,
      assertions_represented: represented.assertions,
      mapping,
    });
  }

  // --- Extra tests in scripts with no approved specification ---------------
  const approvedTestIds = new Set(allSpecs.map((s) => s.test_id));
  const unsupportedExtras: TraceabilityResult['unsupported_extra_tests'] = [];

  for (const script of scripts) {
    for (const testId of script.test_ids) {
      if (approvedTestIds.has(testId)) continue;
      unsupportedExtras.push({
        script_id: script.script_id,
        test_id: testId,
        reason: 'Script implements a test id that does not correspond to any approved specification.',
      });
    }

    // Tests present in the file but absent from the declared test_ids list.
    for (const declared of extractTestIdsFromCode(script.code)) {
      if (script.test_ids.includes(declared) || approvedTestIds.has(declared)) continue;
      unsupportedExtras.push({
        script_id: script.script_id,
        test_id: declared,
        reason: 'Test appears in the generated file but was not declared or approved.',
      });
    }
  }

  // --- Duplicate coverage ---------------------------------------------------
  const duplicateCoverage: TraceabilityResult['duplicate_coverage'] = [];

  for (const [testId, implementingScripts] of scriptsByTestId) {
    if (implementingScripts.length <= 1) continue;
    duplicateCoverage.push({
      test_ids: [testId],
      reason: `Implemented in ${implementingScripts.length} scripts: ${implementingScripts.map((s) => s.relative_path).join(', ')}`,
    });
  }

  // --- Feature-level coverage ----------------------------------------------
  const featureCoverage = buildFeatureCoverage(registry, allSpecs, rows);

  // --- Summary ---------------------------------------------------------------
  const missingScripts = rows.filter((r) => r.mapping === 'missing-script').map((r) => r.test_id);

  const validationsTotal = registry.features.reduce((total, f) => total + f.validations.length, 0);
  const validationsCovered = new Set(allSpecs.flatMap((s) => s.covers_validations)).size;

  const summary = {
    specs_approved: allSpecs.length,
    specs_mapped: rows.filter((r) => r.mapping === 'mapped').length,
    scripts_total: scripts.length,
    scripts_approved: scriptValidation.approved_script_ids.length,
    features_total: registry.features.length,
    features_covered: featureCoverage.filter((f) => f.status === 'covered').length,
    validations_total: validationsTotal,
    validations_covered: validationsCovered,
  };

  logger.success(
    `Traceability: ${summary.specs_mapped}/${summary.specs_approved} specification(s) fully mapped to scripts; ` +
      `${summary.features_covered}/${summary.features_total} feature(s) covered; ` +
      `${summary.validations_covered}/${summary.validations_total} validation rule(s) covered`,
  );

  if (missingScripts.length) {
    logger.warn(`${missingScripts.length} approved specification(s) have no script: ${missingScripts.slice(0, 8).join(', ')}`);
  }

  const partial = rows.filter((r) => r.mapping === 'partial');
  if (partial.length) {
    logger.warn(
      `${partial.length} script(s) only partially represent their specification: ` +
        partial.slice(0, 5).map((r) => `${r.test_id} (${r.steps_represented}/${r.steps_in_spec} steps)`).join(', '),
    );
  }

  if (unsupportedExtras.length) {
    logger.warn(`${unsupportedExtras.length} test(s) in generated scripts have no approved specification.`);
  }

  return {
    run_id: runId,
    rows: rows.sort((a, b) => a.test_id.localeCompare(b.test_id)),
    feature_coverage: featureCoverage,
    unsupported_extra_tests: unsupportedExtras,
    missing_scripts: missingScripts,
    duplicate_coverage: duplicateCoverage,
    summary,
    coverage_disclaimer: COVERAGE_DISCLAIMER,
  };
}

// ---------------------------------------------------------------------------
// Representation counting
// ---------------------------------------------------------------------------

/**
 * How much of a specification the generated code actually contains.
 *
 * Counted by inspecting the test block's own body rather than the whole file,
 * so a script holding five tests does not credit one test's steps to another.
 */
function countRepresentation(
  script: GeneratedScript,
  spec: TestSpecification,
): { steps: number; assertions: number } {
  const body = extractTestBody(script.code, spec.test_id);
  if (!body) return { steps: 0, assertions: 0 };

  let steps = 0;
  for (const step of spec.steps) {
    if (['wait', 'expect'].includes(step.action)) continue;
    if (stepIsRepresented(body, step)) steps++;
  }

  let assertions = 0;
  for (const result of spec.expected_results) {
    if (!result.evidence_backed) continue;
    if (assertionIsRepresented(body, result)) assertions++;
  }

  return { steps, assertions };
}

function stepIsRepresented(body: string, step: TestSpecification['steps'][number]): boolean {
  const PLAYWRIGHT_METHOD: Partial<Record<TestSpecification['steps'][number]['action'], string>> = {
    fill: 'fill',
    click: 'click',
    select: 'selectOption',
    check: 'check',
    uncheck: 'uncheck',
    press: 'press',
    upload: 'setInputFiles',
    goto: 'goto',
  };

  const method = PLAYWRIGHT_METHOD[step.action];

  if (!method) return false;

  // The step counts as represented when the right action appears AND the
  // target is identifiable nearby - either in a locator or in the step comment
  // the emitter writes.
  const callPattern = new RegExp(`\\.${method}\\s*\\(`);
  if (!callPattern.test(body)) return false;

  if (!step.target) return true;

  const marker = new RegExp(`Step\\s+${step.order}\\s*:`, 'i');
  if (marker.test(body)) return true;

  const escaped = step.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(escaped, 'i').test(body);
}

function assertionIsRepresented(body: string, result: TestSpecification['expected_results'][number]): boolean {
  if (!/\bexpect\s*\(/.test(body)) return false;

  switch (result.observable) {
    case 'request-issued':
      return /waitForRequest|request\.(?:method|url)\s*\(\)/.test(body);
    case 'element-visible':
      return /toBeVisible\s*\(/.test(body);
    case 'element-state':
      return /toBeVisible|toBeDisabled|toBeEnabled|toBeChecked|inputValue|checkValidity|toHaveValue/.test(body);
    case 'text-content':
      return /getByText|toContainText|toHaveText/.test(body);
    case 'url':
      return /toHaveURL/.test(body);
    case 'response-status':
      return /status\s*\(\)|toBe\s*\(\s*\d{3}\s*\)/.test(body);
    default:
      return false;
  }
}

/**
 * Extract a single test block's body by brace matching from its declaration.
 * Regex alone cannot find the end of a block containing nested braces.
 */
function extractTestBody(code: string, testId: string): string | undefined {
  const declaration = new RegExp(`test\\s*\\(\\s*['"\`][^'"\`]*${escapeRegex(testId)}[^'"\`]*['"\`]`);
  const match = declaration.exec(code);
  if (!match) return undefined;

  // The first `{` after the title is the `({ page })` destructuring pattern,
  // not the function body. Skip past the arrow before brace matching, or the
  // "body" comes out as `{ page }` and every step looks unimplemented.
  const afterTitle = match.index + match[0].length;
  const arrow = code.indexOf('=>', afterTitle);
  const searchFrom = arrow >= 0 ? arrow + 2 : afterTitle;

  const open = code.indexOf('{', searchFrom);
  if (open < 0) return undefined;

  let depth = 0;
  let inString: string | null = null;
  let escaped = false;

  for (let i = open; i < code.length; i++) {
    const char = code[i];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (inString) {
      if (char === inString) inString = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      inString = char;
      continue;
    }

    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) return code.slice(open, i + 1);
    }
  }

  return code.slice(open);
}

function extractTestIdsFromCode(code: string): string[] {
  const ids = new Set<string>();
  const pattern = /test\s*\(\s*['"`](TC\d+)/g;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    ids.add(match[1]);
  }
  return [...ids];
}

// ---------------------------------------------------------------------------
// Feature coverage
// ---------------------------------------------------------------------------

function buildFeatureCoverage(
  registry: FunctionalityRegistry,
  specs: TestSpecification[],
  rows: TraceabilityRow[],
): TraceabilityResult['feature_coverage'] {
  const specsByFeature = new Map<string, TestSpecification[]>();
  for (const spec of specs) {
    const list = specsByFeature.get(spec.feature_id) ?? [];
    list.push(spec);
    specsByFeature.set(spec.feature_id, list);
  }

  const mappedTestIds = new Set(rows.filter((r) => r.mapping === 'mapped').map((r) => r.test_id));

  return registry.features.map((feature) => {
    const featureSpecs = specsByFeature.get(feature.feature_id) ?? [];
    const mappedSpecs = featureSpecs.filter((s) => mappedTestIds.has(s.test_id));

    const behaviors = enumerateBehaviors(feature);
    const coveredBehaviors = countCoveredBehaviors(behaviors, mappedSpecs);

    const validationsTotal = feature.validations.length;
    const coveredValidationIds = new Set(mappedSpecs.flatMap((s) => s.covers_validations));
    const validationsCovered = feature.validations.filter((v) => coveredValidationIds.has(v.rule_id)).length;

    const status: TraceabilityResult['feature_coverage'][number]['status'] =
      feature.testability === 'unsupported'
        ? 'not-testable'
        : !mappedSpecs.length
          ? 'uncovered'
          : coveredBehaviors >= behaviors.length && validationsCovered >= validationsTotal
            ? 'covered'
            : 'partial';

    return {
      feature_id: feature.feature_id,
      feature_name: feature.name,
      module_id: feature.module_id,
      testability: feature.testability,
      behaviors_total: behaviors.length,
      behaviors_covered: coveredBehaviors,
      validations_total: validationsTotal,
      validations_covered: validationsCovered,
      status,
    };
  });
}

/**
 * The distinct behaviours a feature implements, derived from evidence.
 * This is the denominator of scenario coverage, so it must come from what was
 * actually discovered - never from an idea of what the feature "should" do.
 */
function enumerateBehaviors(feature: Feature): string[] {
  const behaviors: string[] = [];

  // Each distinct endpoint is a behaviour.
  const endpoints = new Set([
    ...feature.implementation.api_calls.map((c) => `${c.method} ${c.url}`),
    ...feature.implementation.routes.map((r) => `${r.method} ${r.path}`),
  ]);
  behaviors.push(...endpoints);

  // Each validation rule is a behaviour.
  behaviors.push(...feature.validations.map((v) => v.description));

  // Each entry point is a behaviour (the page renders).
  behaviors.push(...feature.implementation.entry_points.map((e) => `render ${e.path}`));

  // An access restriction is a behaviour.
  if (feature.auth_requirements.length) behaviors.push('access control enforced');

  return [...new Set(behaviors)];
}

function countCoveredBehaviors(behaviors: string[], specs: TestSpecification[]): number {
  if (!behaviors.length) return 0;

  const haystack = specs
    .map((spec) =>
      [
        spec.title,
        spec.objective,
        ...spec.expected_results.map((r) => r.assertion),
        ...spec.steps.map((s) => `${s.action} ${s.target ?? ''} ${s.description}`),
        ...spec.covers_validations,
      ].join(' '),
    )
    .join(' ')
    .toLowerCase();

  let covered = 0;
  for (const behavior of behaviors) {
    const lower = behavior.toLowerCase();

    // Endpoint behaviours: match on the path.
    const endpointMatch = lower.match(/^(?:get|post|put|patch|delete|unknown)\s+(\S+)/);
    if (endpointMatch) {
      if (haystack.includes(endpointMatch[1])) covered++;
      continue;
    }

    // Render behaviours: match on the path.
    const renderMatch = lower.match(/^render\s+(\S+)/);
    if (renderMatch) {
      if (haystack.includes(renderMatch[1])) covered++;
      continue;
    }

    // Everything else: significant-word overlap.
    const words = lower
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length > 3);

    if (words.length && words.filter((word) => haystack.includes(word)).length >= Math.ceil(words.length * 0.6)) {
      covered++;
    }
  }

  return covered;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export { COVERAGE_DISCLAIMER };
