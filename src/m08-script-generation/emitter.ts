import type { PlatformConfig } from '../core/config';
import type { EvidencePacket, Feature, LocatorHint, TestSpecification, TestStep, UIElementKind } from '../core/types';
import { quote, renderLocator } from '../m04-analysis/locators';
import { uniqueConstrainedField } from '../m05-registry/features';
import { resolveTargetLocator } from '../m06-test-intelligence/guardrails';
import { renderGherkin } from '../m06-test-intelligence/gherkin';

/**
 * Deterministic Playwright code emitter.
 *
 * Code generation is the one stage where a deterministic approach is not just
 * a safe fallback but genuinely the better tool. By the time a specification
 * reaches here, every step has an approved target and every target has a
 * locator derived from source evidence. Translating that into Playwright calls
 * is a mechanical mapping - and a mechanical mapping cannot invent a selector,
 * which is exactly the failure Module 09 would otherwise have to catch.
 *
 * The LLM path (see prompts.ts) remains available, and Module 09 validates both
 * identically. Nothing here is trusted more than the model is.
 *
 * Assertion policy, enforced here rather than left to style:
 *   evidence_backed: true  → a real `expect(...)`
 *   evidence_backed: false → an annotation + comment explaining what is unknown
 *
 * That is what keeps an unverified expectation from becoming a failing test
 * that teams then "fix" by weakening it.
 */

export interface EmitOptions {
  specs: TestSpecification[];
  feature: Feature;
  packet: EvidencePacket | undefined;
  moduleName: string;
  config: PlatformConfig;
}

export interface EmittedScript {
  code: string;
  testIds: string[];
  helpersUsed: string[];
  fixturesUsed: string[];
  /** Locators that could not be resolved; Module 09 will flag these. */
  unresolvedTargets: string[];
}

export function emitSpecFile(options: EmitOptions): EmittedScript {
  const { specs, feature, packet, moduleName } = options;

  const lines: string[] = [];
  const helpersUsed = new Set<string>();
  const fixturesUsed = new Set<string>();
  const unresolvedTargets: string[] = [];

  const needsAuth = feature.auth_requirements.length > 0;
  // Decided before the header, because the import has to be written above the
  // tests that use it. Uses the same predicate the emission does, so an
  // import can never appear without a use or a use without an import.
  const needsUniqueValues = requiresUniqueValues(specs, feature);

  // --- File header --------------------------------------------------------
  lines.push('// @ts-check');
  lines.push("import { expect, test } from '@playwright/test';");
  if (needsAuth) {
    lines.push("import { ensureAuthenticated } from '../../helpers/auth.js';");
    helpersUsed.add('ensureAuthenticated');
  }
  if (needsUniqueValues) {
    lines.push("import { uniqueSuffix } from '../../fixtures/test-data.js';");
    fixturesUsed.add('uniqueSuffix');
  }
  lines.push('');
  lines.push('/**');
  lines.push(` * ${moduleName} - ${feature.name}`);
  lines.push(' *');
  lines.push(` * Generated from verified implementation evidence (feature ${feature.feature_id}).`);
  lines.push(` * Source: ${summarizeSources(feature)}`);
  lines.push(' *');
  lines.push(' * Assertions appear ONLY where static analysis established the expected');
  // Generated files stay ASCII: they are read by varied editors and CI logs
  // whose encoding we do not control.
  lines.push(' * behaviour. Outcomes that could not be verified are recorded as');
  lines.push(' * test.info() annotations rather than assertions, so the suite does not');
  lines.push(' * encode guesses as requirements.');
  lines.push(' */');
  lines.push('');

  // --- Describe block -----------------------------------------------------
  lines.push(`test.describe(${quote(`${feature.name} [${feature.feature_id}]`)}, () => {`);

  if (needsAuth) {
    lines.push('');
    lines.push('  test.beforeEach(async ({ page }) => {');
    lines.push('    // This feature enforces access control in source; see annotations below.');
    lines.push('    await ensureAuthenticated(page);');
    lines.push('  });');
  }

  for (const spec of specs) {
    lines.push('');
    lines.push(...emitTest(spec, feature, packet, options.config, unresolvedTargets, fixturesUsed).map(indent(1)));
  }

  lines.push('});');
  lines.push('');

  return {
    code: lines.join('\n'),
    testIds: specs.map((s) => s.test_id),
    helpersUsed: [...helpersUsed],
    fixturesUsed: [...fixturesUsed],
    unresolvedTargets: [...new Set(unresolvedTargets)],
  };
}

function emitTest(
  spec: TestSpecification,
  feature: Feature,
  packet: EvidencePacket | undefined,
  config: PlatformConfig,
  unresolvedTargets: string[],
  fixturesUsed: Set<string>,
): string[] {
  const lines: string[] = [];

  // Tags make the suite filterable by level and type, which matters once a
  // generated package reaches a real CI pipeline.
  const tags = [`@${spec.test_level}`, `@${spec.test_type}`, `@${spec.priority}`].join(' ');
  const title = `${spec.test_id} - ${spec.title}`;

  lines.push(`test(${quote(`${title} ${tags}`)}, async ({ page }) => {`);

  // --- Gherkin -------------------------------------------------------------
  // The scenario in the reviewer's language, carried into the code so the
  // "what is this test for" question is answerable without opening a report.
  lines.push('  /*');
  for (const line of renderGherkin(spec.gherkin, { indent: '  ' }).split('\n')) {
    lines.push(`   * ${line}`);
  }
  lines.push('   */');

  // --- Traceability annotations ------------------------------------------
  lines.push(`  test.info().annotations.push({ type: 'feature', description: ${quote(spec.feature_id)} });`);
  lines.push(`  test.info().annotations.push({ type: 'objective', description: ${quote(spec.objective)} });`);
  lines.push(`  test.info().annotations.push({ type: 'category', description: ${quote(spec.scenario_category)} });`);
  lines.push(
    `  test.info().annotations.push({ type: 'classification', description: ${quote(spec.classification)} });`,
  );

  // A scenario-level classification describes the OVERALL situation; it is
  // not a promise about every individual expected result. A scenario can be
  // classified 'exploratory' because its outcome as a whole is not fully
  // established, while still having one or two results that ARE
  // evidence-backed and WILL be asserted below (`isMoreOptimistic()` in
  // Module 06 deliberately keeps a cautious overall label even when some
  // individual outcomes are proven). Describing such a case as "asserts
  // nothing" is false and was a confirmed defect - the comment must agree
  // with what the Assertions section below actually emits, so the backed/
  // unbacked split is computed first and the comment is chosen from it.
  const classificationBackedCount = spec.expected_results.filter((r) => r.evidence_backed).length;
  const classificationTotalCount = spec.expected_results.length;

  if (spec.classification === 'exploratory' || spec.classification === 'partially-supported') {
    lines.push('');
    if (classificationBackedCount === 0) {
      lines.push('  // EXPLORATORY: this scenario investigates behaviour the source does not establish.');
      lines.push('  // It exercises the situation and records what happens; it asserts nothing about');
      lines.push('  // what SHOULD happen, because that is not known. Passing does not mean correct.');
    } else if (classificationBackedCount < classificationTotalCount) {
      lines.push(
        `  // PARTIALLY ESTABLISHED: ${classificationBackedCount} of ${classificationTotalCount} expected result(s) ` +
          'are evidence-backed and ARE asserted below. The remaining',
      );
      lines.push(
        `  // ${classificationTotalCount - classificationBackedCount} are not established by static analysis and are recorded as` +
          ' annotations only, not asserted.',
      );
    } else {
      // Every individual result is backed, yet the generator still declared a
      // cautious overall label (e.g. the situation itself is less than fully
      // certain). The assertions below are real; say so plainly.
      lines.push('  // Every expected result below is evidence-backed and asserted as a real expectation.');
      lines.push(`  // The scenario carries a cautious overall classification ("${spec.classification}"), ` + 'but nothing here is unverified.');
    }
    for (const question of spec.open_questions ?? []) {
      lines.push(`  test.info().annotations.push({ type: 'open-question', description: ${quote(question)} });`);
    }
  }

  if (spec.covers_validations.length) {
    lines.push(
      `  test.info().annotations.push({ type: 'covers-validation', description: ${quote(spec.covers_validations.join(', '))} });`,
    );
  }

  // --- Preconditions ------------------------------------------------------
  if (spec.preconditions.length) {
    lines.push('');
    lines.push('  // Preconditions:');
    for (const precondition of spec.preconditions) {
      lines.push(`  //   - ${precondition}`);
    }
  }

  // --- Unknowns -----------------------------------------------------------
  // Surfaced in the report output, so a reviewer reading a passing test knows
  // what it did NOT check.
  if (spec.unknowns.length) {
    lines.push('');
    for (const unknown of spec.unknowns) {
      lines.push(`  test.info().annotations.push({ type: 'not-verified', description: ${quote(unknown)} });`);
    }
  }

  // --- Runtime condition ---------------------------------------------------
  // Must precede any navigation: a route handler registered after goto()
  // never sees the requests that page load already issued.
  if (spec.runtime_setup) {
    lines.push('');
    lines.push(...emitRuntimeSetup(spec.runtime_setup).map(indent(1)));
  }

  // --- Request observation setup -----------------------------------------
  // Set up BEFORE the action; a listener attached afterwards misses the call.
  const requestAssertions = spec.expected_results.filter(
    (r) => r.observable === 'request-issued' && r.evidence_backed,
  );

  if (requestAssertions.length) {
    const endpoint = extractEndpoint(requestAssertions[0].assertion, feature);
    if (endpoint) {
      lines.push('');
      lines.push('  // Observe the request this interaction is evidenced to issue.');
      lines.push(`  const requestPromise = page.waitForRequest(`);
      lines.push(
        `    (request) => request.url().includes(${quote(endpoint.path)})` +
          `${endpoint.method !== 'UNKNOWN' ? ` && request.method() === ${quote(endpoint.method)}` : ''},`,
      );
      lines.push('    { timeout: 15_000 },');
      lines.push('  );');
      fixturesUsed.add('request-observation');
    }
  }

  // --- Steps --------------------------------------------------------------
  lines.push('');

  // A session-expiry scenario clears state after the form is filled but before
  // it is submitted; that ordering is the whole point of the scenario.
  const clearBeforeIndex =
    spec.runtime_setup?.kind === 'clear-session'
      ? spec.steps.findIndex((step) => step.action === 'click')
      : -1;

  for (const [index, step] of spec.steps.entries()) {
    if (index === clearBeforeIndex) {
      lines.push('  // The session expires while the form is open.');
      lines.push('  await page.context().clearCookies();');
      lines.push("  await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });");
      lines.push('');
    }
    lines.push(...emitStep(step, feature, packet, unresolvedTargets, fixturesUsed).map(indent(1)));
  }

  // --- Assertions ---------------------------------------------------------
  lines.push('');
  const backed = spec.expected_results.filter((r) => r.evidence_backed);
  const unbacked = spec.expected_results.filter((r) => !r.evidence_backed);

  if (backed.length) {
    lines.push('  // Verified expectations - each is supported by implementation evidence.');
    for (const result of backed) {
      lines.push(...emitAssertion(result, feature, packet, requestAssertions.includes(result)).map(indent(1)));
    }
  }

  if (unbacked.length) {
    lines.push('');
    lines.push('  // Unverified expectations - recorded, NOT asserted.');
    lines.push('  // Static analysis did not establish these outcomes. Asserting them would');
    lines.push('  // encode a guess as a requirement. Phase 2 runtime observation can confirm');
    lines.push('  // them, at which point they can be promoted to real assertions.');
    for (const result of unbacked) {
      lines.push(
        `  test.info().annotations.push({ type: 'unverified-expectation', description: ${quote(result.assertion)} });`,
      );
    }
  }

  if (!backed.length && config.scriptGeneration.softAssertUnverified) {
    lines.push('');
    lines.push('  // No assertion is evidence-backed for this scenario. The test exercises the');
    lines.push('  // interaction and confirms the page remains responsive, which is the most');
    lines.push('  // this evidence supports.');
    lines.push('  await expect(page).toHaveTitle(/.*/);');
  }

  lines.push('});');
  return lines;
}

/**
 * Create the runtime condition a scenario needs.
 *
 * These are the edge cases Playwright can genuinely produce. Emitting them as
 * real interception code is what turns "the network fails during submission"
 * from a description into a test that actually exercises the failure path.
 */
function emitRuntimeSetup(setup: NonNullable<TestSpecification['runtime_setup']>): string[] {
  const lines: string[] = [];
  lines.push(`// Runtime condition: ${setup.rationale}`);

  switch (setup.kind) {
    case 'abort-request':
      lines.push(`await page.route(`);
      lines.push(`  (url) => url.pathname.includes(${quote(setup.target ?? '/')}),`);
      lines.push(`  (route) => route.abort('failed'),`);
      lines.push(`);`);
      break;

    case 'delay-request':
      lines.push(`await page.route(`);
      lines.push(`  (url) => url.pathname.includes(${quote(setup.target ?? '/')}),`);
      lines.push(`  async (route) => {`);
      lines.push(`    await new Promise((resolve) => setTimeout(resolve, ${setup.delay_ms ?? 2000}));`);
      lines.push(`    await route.continue();`);
      lines.push(`  },`);
      lines.push(`);`);
      break;

    case 'error-response':
      lines.push(`await page.route(`);
      lines.push(`  (url) => url.pathname.includes(${quote(setup.target ?? '/')}),`);
      lines.push(`  (route) => route.fulfill({`);
      lines.push(`    status: ${setup.status ?? 500},`);
      lines.push(`    contentType: 'application/json',`);
      lines.push(`    body: JSON.stringify({ error: 'Simulated server error' }),`);
      lines.push(`  }),`);
      lines.push(`);`);
      break;

    case 'anonymous-session':
      lines.push(`// Start with no stored session.`);
      lines.push(`await page.context().clearCookies();`);
      lines.push(`await page.context().clearPermissions();`);
      break;

    case 'clear-session':
      lines.push(`// Session is cleared after the form is prepared, below.`);
      break;
  }

  return lines;
}

function emitStep(
  step: TestStep,
  feature: Feature,
  packet: EvidencePacket | undefined,
  unresolvedTargets: string[],
  fixturesUsed: Set<string>,
): string[] {
  const lines: string[] = [];
  lines.push(`// Step ${step.order}: ${step.description}`);

  if (step.action === 'goto') {
    const path = step.target ?? feature.implementation.entry_points[0]?.path;
    if (!path) {
      lines.push('// SKIPPED: no entry-point URL was established by analysis.');
      return lines;
    }
    lines.push(`await page.goto(${quote(path)});`);
    return lines;
  }

  if (step.action === 'wait') {
    lines.push(`await page.waitForLoadState('networkidle');`);
    return lines;
  }

  if (step.action === 'expect') {
    // Expectations belong in the assertion block, not interleaved with actions.
    lines.push(`// (assertion handled in the verification block below)`);
    return lines;
  }

  const locator = resolveLocator(step.target, feature, packet);
  if (!locator) {
    if (step.target) unresolvedTargets.push(step.target);
    lines.push(`// UNRESOLVED TARGET: "${step.target ?? '(none)'}" has no locator derivable from source evidence.`);
    lines.push(`// This step requires manual completion before the test can run.`);
    return lines;
  }

  const expression = renderLocator(locator);
  // The comment records WHY this selector was chosen, which is what makes a
  // generated suite maintainable rather than mysterious.
  lines.push(`// locator strategy: ${locator.strategy} (source: ${locator.evidence.file}${locator.evidence.line_start ? `:${locator.evidence.line_start}` : ''})`);

  // A dialog is not a plain element: interacting with its contents before it
  // has actually opened is the single most common way a generated test races
  // the UI. Containment (which fields live inside which dialog) is not
  // currently extracted, so this only covers the step that targets the
  // dialog itself - but that case is real and previously unhandled entirely
  // (confirmed: a carousel/dialog control was emitted as a plain click with
  // no visibility wait at all).
  if (resolveElementKind(step.target, feature) === 'dialog') {
    lines.push(`await ${expression}.waitFor({ state: 'visible' });`);
  }

  switch (step.action) {
    case 'fill': {
      // A fixed value written into a field the implementation declares UNIQUE
      // collides with the record the previous run created, so the suite only
      // passes once. The generated fixture ships uniqueSuffix() for exactly
      // this; before this it was emitted and never used.
      const uniqueExpression = step.value ? uniqueValueExpression(step.value, step.target, feature) : undefined;
      if (uniqueExpression) {
        fixturesUsed.add('uniqueSuffix');
        // Say WHY the literal was rewritten, so a reader does not mistake it
        // for an arbitrary choice - the same reason the locator strategy is
        // recorded above.
        lines.push(
          `// "${uniqueConstrainedField(feature, step.target)}" is declared UNIQUE in source, so this value carries a` +
            ' run-unique suffix; a fixed literal would collide on the second run.',
        );
        lines.push(`await ${expression}.fill(${uniqueExpression});`);
      } else {
        lines.push(`await ${expression}.fill(${quote(step.value ?? '')});`);
      }
      break;
    }
    case 'click':
      lines.push(`await ${expression}.click();`);
      break;
    case 'select':
      lines.push(`await ${expression}.selectOption(${quote(step.value ?? '')});`);
      break;
    case 'check':
      lines.push(`await ${expression}.check();`);
      break;
    case 'uncheck':
      lines.push(`await ${expression}.uncheck();`);
      break;
    case 'press':
      lines.push(`await ${expression}.press(${quote(step.value ?? 'Enter')});`);
      break;
    case 'upload':
      lines.push(`// File upload requires a fixture file supplied at execution time.`);
      lines.push(`await ${expression}.setInputFiles(${quote(step.value ?? 'fixtures/upload-sample.txt')});`);
      break;
    default:
      lines.push(`// Unsupported action "${step.action}".`);
  }

  return lines;
}

function emitAssertion(
  result: TestSpecification['expected_results'][number],
  feature: Feature,
  packet: EvidencePacket | undefined,
  isRequestAssertion: boolean,
): string[] {
  const lines: string[] = [];
  lines.push(`// ${result.assertion}`);

  switch (result.observable) {
    case 'request-issued': {
      if (isRequestAssertion) {
        lines.push('const request = await requestPromise;');
        const endpoint = extractEndpoint(result.assertion, feature);
        if (endpoint && endpoint.method !== 'UNKNOWN') {
          lines.push(`expect(request.method()).toBe(${quote(endpoint.method)});`);
        }
        if (endpoint) {
          lines.push(`expect(request.url()).toContain(${quote(endpoint.path)});`);
        }
      }
      break;
    }

    case 'element-visible': {
      const locator = resolveAssertionLocator(result.assertion, feature, packet);
      if (locator) {
        lines.push(`await expect(${renderLocator(locator)}).toBeVisible();`);
      } else {
        lines.push(`// No locator could be derived for this assertion; recorded as an annotation instead.`);
        lines.push(`test.info().annotations.push({ type: 'unresolved-assertion', description: ${quote(result.assertion)} });`);
      }
      break;
    }

    case 'element-state': {
      const locator = resolveAssertionLocator(result.assertion, feature, packet);
      if (!locator) {
        lines.push(`test.info().annotations.push({ type: 'unresolved-assertion', description: ${quote(result.assertion)} });`);
        break;
      }

      const expression = renderLocator(locator);
      const assertion = result.assertion.toLowerCase();

      if (/does not retain more than (\d+)/.test(assertion)) {
        const max = Number(assertion.match(/does not retain more than (\d+)/)![1]);
        lines.push(`const value = await ${expression}.inputValue();`);
        lines.push(`expect(value.length).toBeLessThanOrEqual(${max});`);
      } else if (/accepts (\d+) characters/.test(assertion)) {
        const length = Number(assertion.match(/accepts (\d+) characters/)![1]);
        lines.push(`const value = await ${expression}.inputValue();`);
        lines.push(`expect(value.length).toBe(${length});`);
      } else if (/invalid|blocked|rejected/.test(assertion)) {
        // Native constraint validation is the only client-side rejection
        // signal that is portable across frameworks.
        lines.push(`const isValid = await ${expression}.evaluate((el) => el.checkValidity?.() ?? true);`);
        lines.push('expect(isValid).toBe(false);');
      } else if (/disabled/.test(assertion)) {
        lines.push(`await expect(${expression}).toBeDisabled();`);
      } else if (/enabled/.test(assertion)) {
        lines.push(`await expect(${expression}).toBeEnabled();`);
      } else {
        lines.push(`await expect(${expression}).toBeVisible();`);
      }
      break;
    }

    case 'text-content': {
      const quoted = result.assertion.match(/"([^"]+)"|'([^']+)'/);
      const text = quoted?.[1] ?? quoted?.[2];
      if (text) {
        lines.push(`await expect(page.getByText(${quote(text)})).toBeVisible();`);
      } else {
        lines.push(`test.info().annotations.push({ type: 'unresolved-assertion', description: ${quote(result.assertion)} });`);
      }
      break;
    }

    case 'url': {
      const path = result.assertion.match(/\/[\w\-/{}:.]+/)?.[0];
      if (path) {
        lines.push(`await expect(page).toHaveURL(new RegExp(${quote(escapeRegex(path))}));`);
      }
      break;
    }

    case 'response-status':
    case 'unknown':
    default:
      lines.push(`test.info().annotations.push({ type: 'unresolved-assertion', description: ${quote(result.assertion)} });`);
  }

  return lines;
}

// ---------------------------------------------------------------------------
// Locator resolution
// ---------------------------------------------------------------------------

function resolveLocator(
  target: string | undefined,
  feature: Feature,
  packet: EvidencePacket | undefined,
): LocatorHint | undefined {
  if (!target) return undefined;

  // Prefer the packet, so generation and guardrails agree on resolution.
  if (packet) {
    const fromPacket = resolveTargetLocator(target, packet);
    if (fromPacket) return fromPacket;
  }

  const normalized = target.toLowerCase().trim();

  const exact = feature.ui_elements.find((element) =>
    [element.name, element.label, element.text, element.test_id, element.dom_id]
      .filter(Boolean)
      .some((candidate) => candidate!.toLowerCase().trim() === normalized),
  );
  if (exact?.locator_hints.length) return exact.locator_hints[0];

  const partial = feature.ui_elements.find((element) =>
    [element.name, element.label, element.text]
      .filter(Boolean)
      .some((candidate) => {
        const value = candidate!.toLowerCase();
        return value.includes(normalized) || normalized.includes(value);
      }),
  );

  return partial?.locator_hints[0];
}

/**
 * The discovered kind of the element a step name resolves to, using the same
 * matching as `resolveLocator` so the two never disagree about which element
 * a target refers to.
 */
/**
 * A fill value for a field the implementation itself declares UNIQUE,
 * rewritten to carry a run-unique suffix.
 *
 * A fixed literal written into a unique column collides with the record the
 * previous run created, so the suite passes once and fails every run after -
 * one of the most common reasons a generated create-test gets written off as
 * flaky. `uniqueSuffix()` already shipped in the generated fixture for
 * exactly this purpose and nothing ever called it.
 *
 * Returns undefined unless a uniqueness rule in this feature's OWN evidence
 * covers the target, so an ordinary field keeps its literal value. The
 * rewrite only happens where the implementation declares the constraint -
 * never on a guess about which fields "look unique".
 */
function uniqueValueExpression(
  value: string | undefined,
  target: string | undefined,
  feature: Feature,
): string | undefined {
  if (!value || !target) return undefined;
  if (!uniqueConstrainedField(feature, target)) return undefined;

  // Escape anything that would terminate or interpolate inside the template
  // literal this returns.
  const safe = value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');

  // An email has to stay a valid address, so the suffix goes in the local
  // part rather than being appended after the domain.
  const email = safe.match(/^([^@\s]+)@([^@\s]+)$/);
  if (email) return `\`${email[1]}+\${uniqueSuffix()}@${email[2]}\``;

  return `\`${safe}-\${uniqueSuffix()}\``;
}

/** Whether any fill step in these specs targets a UNIQUE-constrained field. */
function requiresUniqueValues(specs: TestSpecification[], feature: Feature): boolean {
  return specs.some((spec) =>
    spec.steps.some(
      (step) => step.action === 'fill' && uniqueValueExpression(step.value, step.target, feature) !== undefined,
    ),
  );
}

function resolveElementKind(target: string | undefined, feature: Feature): UIElementKind | undefined {
  if (!target) return undefined;
  const normalized = target.toLowerCase().trim();

  const exact = feature.ui_elements.find((element) =>
    [element.name, element.label, element.text, element.test_id, element.dom_id]
      .filter(Boolean)
      .some((candidate) => candidate!.toLowerCase().trim() === normalized),
  );
  return exact?.kind;
}

function resolveAssertionLocator(
  assertion: string,
  feature: Feature,
  packet: EvidencePacket | undefined,
): LocatorHint | undefined {
  // Assertions quote the element they are about: `The "Email" field is visible`.
  const quoted = assertion.match(/"([^"]+)"|'([^']+)'/);
  const name = quoted?.[1] ?? quoted?.[2];
  if (name) {
    const resolved = resolveLocator(name, feature, packet);
    if (resolved) return resolved;
  }

  // Fall back to any element whose name appears in the assertion text.
  const lower = assertion.toLowerCase();
  const match = feature.ui_elements.find((element) =>
    [element.name, element.label, element.text]
      .filter(Boolean)
      .some((candidate) => candidate!.length > 2 && lower.includes(candidate!.toLowerCase())),
  );

  return match?.locator_hints[0];
}

function extractEndpoint(
  assertion: string,
  feature: Feature,
): { method: string; path: string } | undefined {
  const endpoints = [
    ...feature.implementation.api_calls.map((c) => ({ method: c.method, path: c.url })),
    ...feature.implementation.routes.map((r) => ({ method: r.method, path: r.path })),
  ];

  // Longest match first, so `/api/employees/{id}` wins over `/api`.
  const sorted = [...endpoints].sort((a, b) => b.path.length - a.path.length);
  const matched = sorted.find((endpoint) => assertion.includes(endpoint.path));
  if (matched) {
    // Strip runtime-interpolated segments so `url().includes(...)` still matches.
    const stable = matched.path.split(/\$\{|\{|:[a-zA-Z]/)[0].replace(/\/+$/, '');
    return { method: matched.method, path: stable || matched.path };
  }

  const explicit = assertion.match(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s,]+)/i);
  if (explicit) return { method: explicit[1].toUpperCase(), path: explicit[2] };

  return undefined;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function indent(levels: number): (line: string) => string {
  const pad = '  '.repeat(levels);
  return (line) => (line ? pad + line : line);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function summarizeSources(feature: Feature): string {
  const files = [...new Set(feature.source_evidence.map((e) => e.file))].slice(0, 4);
  return files.length ? files.join(', ') : 'no source files recorded';
}
