import { parse } from '@babel/parser';
import _traverse, { type NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import { stableId } from '../core/ids';
import type {
  Feature,
  GeneratedScript,
  LocatorHint,
  ScriptValidationIssue,
  TestSpecification,
} from '../core/types';
import { reviewGeneratedCodeSafety } from '../m12-security/prompt-safety';

const traverse = ((_traverse as unknown as { default?: typeof _traverse }).default ??
  _traverse) as typeof _traverse;

/**
 * Static checks for generated Playwright scripts.
 *
 * Module 07 asked "is this scenario correct?". These checks ask a different
 * question: "does this code correctly implement the scenario that was
 * approved?" A script can be perfectly valid JavaScript, use the Playwright API
 * flawlessly, and still be wrong because it dropped two steps and asserted
 * something nobody approved.
 *
 * What CANNOT be established here, and is stated as a limitation rather than
 * implied as a pass: that the script runs. A locator can exist in source and
 * never appear in the rendered DOM. That verification belongs to Phase 2.
 */

export interface CheckContext {
  script: GeneratedScript;
  specs: TestSpecification[];
  feature: Feature;
  /** Every locator expression derivable from this feature's evidence. */
  allowedLocators: Set<string>;
  /** All scripts in the run, for duplicate detection. */
  allScripts: GeneratedScript[];
}

/** Playwright APIs the generated code is permitted to use. */
const PAGE_METHODS = new Set([
  'goto', 'locator', 'getByRole', 'getByText', 'getByLabel', 'getByPlaceholder',
  'getByAltText', 'getByTitle', 'getByTestId', 'waitForLoadState', 'waitForURL',
  'waitForRequest', 'waitForResponse', 'waitForSelector', 'waitForTimeout',
  'click', 'fill', 'press', 'check', 'uncheck', 'selectOption', 'setInputFiles',
  'screenshot', 'title', 'url', 'content', 'evaluate', 'reload', 'goBack',
  'goForward', 'close', 'on', 'off', 'route', 'frameLocator', 'keyboard', 'mouse',
  'context', 'setViewportSize', 'addInitScript', 'exposeFunction',
]);

const LOCATOR_METHODS = new Set([
  'click', 'dblclick', 'fill', 'clear', 'press', 'check', 'uncheck', 'selectOption',
  'setInputFiles', 'hover', 'focus', 'blur', 'textContent', 'innerText', 'innerHTML',
  'inputValue', 'getAttribute', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled',
  'isChecked', 'isEditable', 'count', 'first', 'last', 'nth', 'filter', 'locator',
  'getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByTestId',
  'waitFor', 'scrollIntoViewIfNeeded', 'evaluate', 'all', 'allTextContents',
  'boundingBox', 'dispatchEvent', 'tap', 'selectText', 'highlight',
]);

/**
 * BrowserContext methods, reachable as `page.context().x()`.
 * Without these the checker reports valid interception and session-clearing
 * code as a nonexistent Page API.
 */
const CONTEXT_METHODS = new Set([
  'clearCookies', 'clearPermissions', 'cookies', 'addCookies', 'grantPermissions',
  'setGeolocation', 'setOffline', 'setExtraHTTPHeaders', 'newPage', 'pages',
  'route', 'unroute', 'storageState', 'addInitScript', 'close', 'on', 'off',
  'waitForEvent', 'setDefaultTimeout', 'setDefaultNavigationTimeout', 'tracing',
]);

const EXPECT_MATCHERS = new Set([
  'toBeVisible', 'toBeHidden', 'toBeEnabled', 'toBeDisabled', 'toBeChecked',
  'toBeEditable', 'toBeEmpty', 'toBeFocused', 'toBeAttached', 'toBeInViewport',
  'toContainText', 'toHaveText', 'toHaveValue', 'toHaveValues', 'toHaveAttribute',
  'toHaveClass', 'toHaveCount', 'toHaveCSS', 'toHaveId', 'toHaveJSProperty',
  'toHaveScreenshot', 'toHaveURL', 'toHaveTitle', 'toBe', 'toEqual', 'toContain',
  'toBeTruthy', 'toBeFalsy', 'toBeNull', 'toBeUndefined', 'toBeDefined',
  'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual',
  'toMatch', 'toMatchObject', 'toHaveLength', 'toThrow', 'not', 'resolves', 'rejects',
]);

export function runStaticChecks(context: CheckContext): ScriptValidationIssue[] {
  const issues: ScriptValidationIssue[] = [];

  // --- 1. Syntax ----------------------------------------------------------
  let ast: t.File;
  try {
    ast = parse(context.script.code, {
      sourceType: 'module',
      plugins: ['typescript'],
      errorRecovery: false,
    });
  } catch (error) {
    const message = (error as Error).message;
    const line = Number(message.match(/\((\d+):\d+\)/)?.[1]) || undefined;

    issues.push({
      issue_id: stableId('ISS', context.script.script_id, 'syntax'),
      check: 'syntax',
      severity: 'critical',
      message: `Script is not valid JavaScript: ${message}`,
      line,
      fix_hint: 'Return syntactically valid ES module JavaScript.',
    });

    // Nothing further can be checked on an unparseable file.
    return issues;
  }

  // --- 2-7. AST-driven checks --------------------------------------------
  const analysis = analyzeAst(ast, context);

  issues.push(...checkImports(analysis, context));
  issues.push(...checkTestStructure(analysis, context));
  issues.push(...checkPlaywrightApi(analysis, context));
  issues.push(...checkLocatorEvidence(analysis, context));
  issues.push(...checkSpecAlignment(analysis, context));
  issues.push(...checkAssertionEvidence(analysis, context));

  // --- 8. Hardcoded assumptions -------------------------------------------
  issues.push(...checkHardcodedAssumptions(analysis, context));

  // --- 9. Duplicate scripts ------------------------------------------------
  issues.push(...checkDuplicateScripts(context));

  // --- 10. Safety ----------------------------------------------------------
  for (const safetyIssue of reviewGeneratedCodeSafety(context.script.code)) {
    issues.push({
      issue_id: stableId('ISS', context.script.script_id, 'safety', safetyIssue.rule),
      check: 'safety',
      severity: safetyIssue.severity,
      message: safetyIssue.message,
      line: safetyIssue.line,
      fix_hint: 'Generated tests must not reach outside the page under test or embed credentials.',
    });
  }

  return issues;
}

// ---------------------------------------------------------------------------
// AST analysis
// ---------------------------------------------------------------------------

interface TestBlock {
  title: string;
  testId?: string;
  line: number;
  /** Playwright actions performed, in order. */
  actions: Array<{ method: string; locator?: string; value?: string; line: number }>;
  /** expect(...) calls found. */
  assertions: Array<{ matcher: string; subject: string; line: number }>;
  /** test.info().annotations.push({...}) descriptions. */
  annotations: Array<{ type: string; description: string }>;
  hasAwaitedPlaywrightCall: boolean;
  isAsync: boolean;
  usesPageFixture: boolean;
}

interface AstAnalysis {
  imports: Array<{ source: string; specifiers: string[]; line: number }>;
  describes: Array<{ title: string; line: number }>;
  tests: TestBlock[];
  /** Every locator expression constructed anywhere in the file. */
  locatorExpressions: Array<{ expression: string; line: number }>;
  /** Unawaited Playwright calls, a classic generated-code bug. */
  unawaitedCalls: Array<{ method: string; line: number }>;
  stringLiterals: Array<{ value: string; line: number }>;
  unknownPageMethods: Array<{ method: string; line: number }>;
  unknownMatchers: Array<{ matcher: string; line: number }>;
}

function analyzeAst(ast: t.File, context: CheckContext): AstAnalysis {
  const analysis: AstAnalysis = {
    imports: [],
    describes: [],
    tests: [],
    locatorExpressions: [],
    unawaitedCalls: [],
    stringLiterals: [],
    unknownPageMethods: [],
    unknownMatchers: [],
  };

  const lineOf = (node: t.Node): number => node.loc?.start.line ?? 0;

  traverse(ast, {
    ImportDeclaration(path) {
      analysis.imports.push({
        source: path.node.source.value,
        specifiers: path.node.specifiers.map((spec) =>
          t.isImportSpecifier(spec) && t.isIdentifier(spec.imported) ? spec.imported.name : spec.local.name,
        ),
        line: lineOf(path.node),
      });
    },

    StringLiteral(path) {
      analysis.stringLiterals.push({ value: path.node.value, line: lineOf(path.node) });
    },

    CallExpression(path) {
      const callee = path.node.callee;

      // test.describe('...', () => {})
      if (isMemberCall(callee, 'test', 'describe')) {
        const title = readString(path.node.arguments[0]);
        if (title) analysis.describes.push({ title, line: lineOf(path.node) });
        return;
      }

      // test('...', async ({ page }) => {})
      if (t.isIdentifier(callee, { name: 'test' })) {
        const block = analyzeTestBlock(path, context);
        if (block) analysis.tests.push(block);
        return;
      }

      // page.locator(...) / page.getByRole(...) etc.
      if (t.isMemberExpression(callee) && t.isIdentifier(callee.property)) {
        const method = callee.property.name;
        const objectName = rootObjectName(callee.object);

        if (objectName === 'page' && isLocatorFactory(method)) {
          analysis.locatorExpressions.push({
            expression: renderCallExpression(path.node),
            line: lineOf(path.node),
          });
        }

        // `page.context().clearCookies()` resolves to `page` by root, but the
        // method belongs to BrowserContext, not Page.
        const viaContext = isContextChain(callee.object);

        if (
          objectName === 'page' &&
          !viaContext &&
          !PAGE_METHODS.has(method) &&
          !isLocatorFactory(method)
        ) {
          analysis.unknownPageMethods.push({ method, line: lineOf(path.node) });
        }

        if (viaContext && !CONTEXT_METHODS.has(method)) {
          analysis.unknownPageMethods.push({ method, line: lineOf(path.node) });
        }

        // Matcher on an expect() chain.
        if (EXPECT_MATCHERS.has(method) === false && isExpectChain(callee.object)) {
          analysis.unknownMatchers.push({ matcher: method, line: lineOf(path.node) });
        }

        // Awaiting: an un-awaited locator action silently does nothing useful.
        if (
          (LOCATOR_METHODS.has(method) && objectName === 'page') ||
          (isLocatorChain(callee.object) && LOCATOR_METHODS.has(method))
        ) {
          const isAwaited =
            t.isAwaitExpression(path.parent) ||
            // `const x = page.locator(...)` is fine; it is not an action.
            !isActionMethod(method) ||
            isInsidePromiseCombinator(path);

          if (!isAwaited) {
            analysis.unawaitedCalls.push({ method, line: lineOf(path.node) });
          }
        }
      }
    },
  });

  return analysis;
}

function analyzeTestBlock(path: NodePath<t.CallExpression>, context: CheckContext): TestBlock | undefined {
  const title = readString(path.node.arguments[0]);
  if (!title) return undefined;

  const fn = path.node.arguments[1];
  const isAsync = (t.isArrowFunctionExpression(fn) || t.isFunctionExpression(fn)) && Boolean(fn.async);

  // Does the callback destructure { page }?
  let usesPageFixture = false;
  if ((t.isArrowFunctionExpression(fn) || t.isFunctionExpression(fn)) && fn.params[0]) {
    const param = fn.params[0];
    if (t.isObjectPattern(param)) {
      usesPageFixture = param.properties.some(
        (p) => t.isObjectProperty(p) && t.isIdentifier(p.key) && p.key.name === 'page',
      );
    } else if (t.isIdentifier(param)) {
      usesPageFixture = true;
    }
  }

  const block: TestBlock = {
    title,
    testId: context.specs.find((s) => title.includes(s.test_id))?.test_id,
    line: path.node.loc?.start.line ?? 0,
    actions: [],
    assertions: [],
    annotations: [],
    hasAwaitedPlaywrightCall: false,
    isAsync,
    usesPageFixture,
  };

  path.traverse({
    CallExpression(inner) {
      const callee = inner.node.callee;
      if (!t.isMemberExpression(callee) || !t.isIdentifier(callee.property)) return;

      const method = callee.property.name;
      const line = inner.node.loc?.start.line ?? 0;

      // Actions
      if (isActionMethod(method) && (isLocatorChain(callee.object) || rootObjectName(callee.object) === 'page')) {
        block.actions.push({
          method,
          locator: renderCallExpression(callee.object as t.Expression),
          value: readString(inner.node.arguments[0]),
          line,
        });
        if (t.isAwaitExpression(inner.parent)) block.hasAwaitedPlaywrightCall = true;
        return;
      }

      if (method === 'goto') {
        block.actions.push({ method: 'goto', value: readString(inner.node.arguments[0]), line });
        if (t.isAwaitExpression(inner.parent)) block.hasAwaitedPlaywrightCall = true;
        return;
      }

      // Assertions
      if (EXPECT_MATCHERS.has(method) && isExpectChain(callee.object)) {
        block.assertions.push({
          matcher: method,
          subject: renderCallExpression(callee.object as t.Expression),
          line,
        });
        return;
      }

      // Annotations
      if (
        method === 'push' &&
        t.isMemberExpression(callee.object) &&
        t.isIdentifier(callee.object.property, { name: 'annotations' })
      ) {
        const argument = inner.node.arguments[0];
        if (t.isObjectExpression(argument)) {
          const type = readObjectProperty(argument, 'type');
          const description = readObjectProperty(argument, 'description');
          if (type) block.annotations.push({ type, description: description ?? '' });
        }
      }
    },
  });

  return block;
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

function checkImports(analysis: AstAnalysis, context: CheckContext): ScriptValidationIssue[] {
  const issues: ScriptValidationIssue[] = [];
  const id = (suffix: string) => stableId('ISS', context.script.script_id, 'imports', suffix);

  const playwrightImport = analysis.imports.find((i) => i.source === '@playwright/test');

  if (!playwrightImport) {
    issues.push({
      issue_id: id('missing'),
      check: 'imports',
      severity: 'critical',
      message: 'Script does not import from @playwright/test.',
      fix_hint: "Add: import { expect, test } from '@playwright/test';",
    });
    return issues;
  }

  const usesTest = analysis.tests.length > 0 || analysis.describes.length > 0;
  const usesExpect = analysis.tests.some((block) => block.assertions.length > 0);

  if (usesTest && !playwrightImport.specifiers.includes('test')) {
    issues.push({
      issue_id: id('test'),
      check: 'imports',
      severity: 'critical',
      message: 'Script uses test() but does not import `test`.',
      fix_hint: "Import `test` from '@playwright/test'.",
    });
  }

  if (usesExpect && !playwrightImport.specifiers.includes('expect')) {
    issues.push({
      issue_id: id('expect'),
      check: 'imports',
      severity: 'critical',
      message: 'Script uses expect() but does not import `expect`.',
      fix_hint: "Import `expect` from '@playwright/test'.",
    });
  }

  // Helper imports must point at helpers that were actually generated.
  for (const record of analysis.imports) {
    if (record.source.startsWith('@') || !record.source.startsWith('.')) continue;

    const known = /helpers\/(auth|common)\.js$/.test(record.source) || /fixtures\/test-data\.js$/.test(record.source);
    if (!known) {
      issues.push({
        issue_id: id(record.source),
        check: 'imports',
        severity: 'major',
        message: `Script imports "${record.source}", which is not part of the generated test package.`,
        line: record.line,
        fix_hint: 'Remove the import, or restrict imports to helpers/auth.js, helpers/common.js and fixtures/test-data.js.',
      });
    }
  }

  return issues;
}

function checkTestStructure(analysis: AstAnalysis, context: CheckContext): ScriptValidationIssue[] {
  const issues: ScriptValidationIssue[] = [];
  const id = (suffix: string) => stableId('ISS', context.script.script_id, 'structure', suffix);

  if (!analysis.tests.length) {
    issues.push({
      issue_id: id('no-tests'),
      check: 'test-structure',
      severity: 'critical',
      message: 'Script contains no test() blocks.',
      fix_hint: 'Emit one test() per approved specification.',
    });
    return issues;
  }

  for (const block of analysis.tests) {
    if (!block.isAsync) {
      issues.push({
        issue_id: id(`async-${block.line}`),
        check: 'test-structure',
        severity: 'critical',
        message: `test("${truncate(block.title)}") callback is not async but awaits Playwright calls.`,
        line: block.line,
        fix_hint: 'Declare the callback as `async ({ page }) => { ... }`.',
      });
    }

    if (!block.usesPageFixture && block.actions.length) {
      issues.push({
        issue_id: id(`fixture-${block.line}`),
        check: 'test-structure',
        severity: 'critical',
        message: `test("${truncate(block.title)}") performs page actions but does not declare the { page } fixture.`,
        line: block.line,
        fix_hint: 'Use `async ({ page }) => { ... }`.',
      });
    }

    if (!block.actions.length && !block.assertions.length && !block.annotations.length) {
      issues.push({
        issue_id: id(`empty-${block.line}`),
        check: 'test-structure',
        severity: 'major',
        message: `test("${truncate(block.title)}") performs no actions and makes no assertions.`,
        line: block.line,
      });
    }
  }

  for (const unawaited of analysis.unawaitedCalls) {
    issues.push({
      issue_id: id(`await-${unawaited.line}`),
      check: 'test-structure',
      severity: 'major',
      message: `Playwright action .${unawaited.method}() is not awaited; the test may continue before it completes.`,
      line: unawaited.line,
      fix_hint: `Prefix the call with await.`,
    });
  }

  return issues;
}

function checkPlaywrightApi(analysis: AstAnalysis, context: CheckContext): ScriptValidationIssue[] {
  const issues: ScriptValidationIssue[] = [];
  const id = (suffix: string) => stableId('ISS', context.script.script_id, 'api', suffix);

  for (const unknown of analysis.unknownPageMethods) {
    issues.push({
      issue_id: id(`page-${unknown.method}-${unknown.line}`),
      check: 'playwright-api',
      severity: 'critical',
      message: `page.${unknown.method}() is not a Playwright Page method.`,
      line: unknown.line,
      fix_hint: 'Use a documented Page API method.',
    });
  }

  for (const unknown of analysis.unknownMatchers) {
    issues.push({
      issue_id: id(`matcher-${unknown.matcher}-${unknown.line}`),
      check: 'playwright-api',
      severity: 'critical',
      message: `expect(...).${unknown.matcher}() is not a recognised Playwright or Jest-style matcher.`,
      line: unknown.line,
      fix_hint: 'Use a documented matcher such as toBeVisible, toHaveText or toHaveURL.',
    });
  }

  // Deprecated page-level action shortcuts.
  for (const block of analysis.tests) {
    for (const action of block.actions) {
      if (!action.locator && ['click', 'fill', 'check', 'selectOption'].includes(action.method)) {
        issues.push({
          issue_id: id(`deprecated-${action.line}`),
          check: 'playwright-api',
          severity: 'minor',
          message: `page.${action.method}(selector) is a discouraged legacy API.`,
          line: action.line,
          fix_hint: `Use a locator: page.getByRole(...).${action.method}(...).`,
        });
      }
    }
  }

  return issues;
}

/**
 * Locator provenance.
 *
 * The decisive check of this module. Every locator in the generated script must
 * correspond to one the platform derived from source evidence. A selector that
 * appears nowhere in the evidence was invented, and an invented selector is the
 * single most common way a generated suite looks right and tests nothing.
 */
function checkLocatorEvidence(analysis: AstAnalysis, context: CheckContext): ScriptValidationIssue[] {
  const issues: ScriptValidationIssue[] = [];
  const id = (suffix: string) => stableId('ISS', context.script.script_id, 'locator', suffix);

  for (const { expression, line } of analysis.locatorExpressions) {
    const normalized = normalizeLocatorExpression(expression);
    if (!normalized) continue;

    const matched = [...context.allowedLocators].some(
      (allowed) => normalizeLocatorExpression(allowed) === normalized,
    );

    if (matched) continue;

    // A relaxed match catches formatting differences before raising an issue.
    const relaxed = [...context.allowedLocators].some((allowed) => {
      const a = extractLocatorValue(allowed);
      const b = extractLocatorValue(expression);
      return a && b && a.toLowerCase() === b.toLowerCase();
    });

    if (relaxed) continue;

    issues.push({
      issue_id: id(`${line}`),
      check: 'locator-evidence',
      severity: 'critical',
      message: `Locator ${truncate(expression, 80)} does not correspond to any element found in the analysed source.`,
      line,
      fix_hint:
        `Use one of the evidence-backed locators for this feature: ` +
        [...context.allowedLocators].slice(0, 4).join(' | '),
    });
  }

  return issues;
}

/**
 * Assertion provenance.
 *
 * Catches two things: assertions the approved specification never contained,
 * and assertions implementing an expectation that was explicitly marked as not
 * evidence-backed.
 */
function checkAssertionEvidence(analysis: AstAnalysis, context: CheckContext): ScriptValidationIssue[] {
  const issues: ScriptValidationIssue[] = [];
  const id = (suffix: string) => stableId('ISS', context.script.script_id, 'assertion', suffix);

  for (const block of analysis.tests) {
    const spec = context.specs.find((s) => block.title.includes(s.test_id));
    if (!spec) continue;

    const backed = spec.expected_results.filter((r) => r.evidence_backed);
    const unbacked = spec.expected_results.filter((r) => !r.evidence_backed);

    // Some expectations legitimately need more than one expect() to verify.
    // A "request is issued to X" claim is checked as method AND url, which is
    // one assertion about the application expressed as two calls.
    const expectedAssertionCount = backed.reduce(
      (total, result) => total + (result.observable === 'request-issued' ? 2 : 1),
      0,
    );

    // `toHaveTitle(/.*/)` is the emitter's deliberate no-op liveness check.
    const substantive = block.assertions.filter((a) => a.matcher !== 'not');
    const livenessOnly = substantive.length === 1 && substantive[0].matcher === 'toHaveTitle';

    const backedCount = backed.length;

    if (substantive.length > expectedAssertionCount && !livenessOnly) {
      issues.push({
        issue_id: id(`excess-${block.line}`),
        check: 'assertion-evidence',
        severity: 'major',
        message:
          `${spec.test_id} implements ${substantive.length} assertion(s) but the approved specification has only ` +
          `${backedCount} evidence-backed expected result(s).`,
        test_id: spec.test_id,
        line: block.line,
        fix_hint:
          'Remove assertions the specification does not contain, or record them as ' +
          "test.info().annotations.push({ type: 'unverified-expectation', ... }).",
      });
    }

    // An unverified expectation turned into a real assertion.
    for (const result of unbacked) {
      const keywords = significantWords(result.assertion);
      if (keywords.length < 2) continue;

      const assertedAnyway = block.assertions.some((assertion) => {
        const haystack = `${assertion.matcher} ${assertion.subject}`.toLowerCase();
        return keywords.filter((word) => haystack.includes(word)).length >= 2;
      });

      if (assertedAnyway) {
        issues.push({
          issue_id: id(`unbacked-${block.line}-${result.result_id}`),
          check: 'assertion-evidence',
          severity: 'critical',
          message:
            `${spec.test_id} asserts "${truncate(result.assertion)}", which the specification marks as NOT evidence-backed.`,
          test_id: spec.test_id,
          line: block.line,
          fix_hint:
            "Replace the assertion with test.info().annotations.push({ type: 'unverified-expectation', description: '...' }).",
        });
      }

      // The unverified expectation should at least be recorded.
      const recorded = block.annotations.some(
        (annotation) =>
          annotation.type === 'unverified-expectation' &&
          significantWords(annotation.description).some((word) => keywords.includes(word)),
      );

      if (!recorded && !assertedAnyway) {
        issues.push({
          issue_id: id(`unrecorded-${block.line}-${result.result_id}`),
          check: 'assertion-evidence',
          severity: 'minor',
          message: `${spec.test_id} does not record the unverified expectation "${truncate(result.assertion)}".`,
          test_id: spec.test_id,
          line: block.line,
          fix_hint:
            "Add test.info().annotations.push({ type: 'unverified-expectation', description: '...' }) so reviewers see what was not checked.",
        });
      }
    }
  }

  return issues;
}

/** Every approved step must be represented; no extra tests may appear. */
function checkSpecAlignment(analysis: AstAnalysis, context: CheckContext): ScriptValidationIssue[] {
  const issues: ScriptValidationIssue[] = [];
  const id = (suffix: string) => stableId('ISS', context.script.script_id, 'align', suffix);

  const implementedIds = new Set(
    analysis.tests.map((block) => context.specs.find((s) => block.title.includes(s.test_id))?.test_id).filter(Boolean),
  );

  // Missing tests.
  for (const spec of context.specs) {
    if (implementedIds.has(spec.test_id)) continue;
    issues.push({
      issue_id: id(`missing-${spec.test_id}`),
      check: 'spec-alignment',
      severity: 'critical',
      message: `Approved specification ${spec.test_id} ("${truncate(spec.title)}") has no corresponding test in this script.`,
      test_id: spec.test_id,
      fix_hint: `Add a test whose title begins with "${spec.test_id} - ".`,
    });
  }

  // Extra tests not traceable to an approved specification.
  for (const block of analysis.tests) {
    const spec = context.specs.find((s) => block.title.includes(s.test_id));
    if (spec) continue;

    issues.push({
      issue_id: id(`extra-${block.line}`),
      check: 'spec-alignment',
      severity: 'critical',
      message: `test("${truncate(block.title)}") does not reference any approved test id.`,
      line: block.line,
      fix_hint: 'Every generated test must implement an approved specification and carry its test id in the title.',
    });
  }

  // Step completeness.
  for (const block of analysis.tests) {
    const spec = context.specs.find((s) => block.title.includes(s.test_id));
    if (!spec) continue;

    const interactionSteps = spec.steps.filter((s) => !['wait', 'expect'].includes(s.action));
    const implementedActions = block.actions.length;

    if (implementedActions < interactionSteps.length) {
      issues.push({
        issue_id: id(`steps-${block.line}`),
        check: 'step-completeness',
        severity: 'major',
        message:
          `${spec.test_id} implements ${implementedActions} of ${interactionSteps.length} specified interaction step(s).`,
        test_id: spec.test_id,
        line: block.line,
        fix_hint:
          'Implement every step: ' +
          interactionSteps.map((s) => `${s.order}. ${s.action} ${s.target ?? ''}`.trim()).join('; '),
      });
    }

    // Step order must match the specification.
    const specActions = interactionSteps.map((s) => s.action);
    const codeActions = block.actions.map((a) => (a.method === 'goto' ? 'goto' : a.method));

    const orderMatches = specActions.every((action, index) => {
      const mapped = mapActionToPlaywright(action);
      return codeActions[index] === undefined || codeActions[index] === mapped;
    });

    if (!orderMatches && implementedActions >= interactionSteps.length) {
      issues.push({
        issue_id: id(`order-${block.line}`),
        check: 'step-completeness',
        severity: 'minor',
        message: `${spec.test_id} implements the specified steps in a different order than approved.`,
        test_id: spec.test_id,
        line: block.line,
      });
    }
  }

  return issues;
}

function checkHardcodedAssumptions(analysis: AstAnalysis, context: CheckContext): ScriptValidationIssue[] {
  const issues: ScriptValidationIssue[] = [];
  const id = (suffix: string) => stableId('ISS', context.script.script_id, 'hardcoded', suffix);

  const knownPaths = new Set([
    ...context.feature.implementation.entry_points.map((e) => e.path),
    ...context.feature.implementation.api_calls.map((c) => c.url),
    ...context.feature.implementation.routes.map((r) => r.path),
  ]);

  for (const { value, line } of analysis.stringLiterals) {
    // Absolute URLs bypass the configured baseURL.
    if (/^https?:\/\//i.test(value) && !/localhost|127\.0\.0\.1/.test(value)) {
      issues.push({
        issue_id: id(`url-${line}`),
        check: 'hardcoded-assumption',
        severity: 'critical',
        message: `Script contains an absolute URL "${truncate(value, 60)}".`,
        line,
        fix_hint: 'Use a relative path; the base URL comes from playwright.config.js.',
      });
      continue;
    }

    // A navigation path that analysis never found.
    if (value.startsWith('/') && value.length > 1 && !value.includes(' ')) {
      const known = [...knownPaths].some((path) => path.includes(value) || value.includes(path));
      // Only flag strings that are plausibly used as URLs.
      const usedAsNavigation = analysis.tests.some((block) =>
        block.actions.some((action) => action.method === 'goto' && action.value === value),
      );

      if (usedAsNavigation && !known) {
        issues.push({
          issue_id: id(`path-${line}`),
          check: 'hardcoded-assumption',
          severity: 'critical',
          message: `Script navigates to "${value}", which was not found as an entry point in the analysed source.`,
          line,
          fix_hint:
            knownPaths.size > 0
              ? `Use an established entry point: ${[...knownPaths].slice(0, 3).join(', ')}`
              : 'No entry point was established for this feature; the navigation step needs manual completion.',
        });
      }
    }
  }

  return issues;
}

function checkDuplicateScripts(context: CheckContext): ScriptValidationIssue[] {
  const issues: ScriptValidationIssue[] = [];

  for (const other of context.allScripts) {
    if (other.script_id === context.script.script_id) continue;

    const shared = other.test_ids.filter((id) => context.script.test_ids.includes(id));
    if (!shared.length) continue;

    issues.push({
      issue_id: stableId('ISS', context.script.script_id, 'duplicate', other.script_id),
      check: 'duplicate-script',
      severity: 'major',
      message: `Test id(s) ${shared.join(', ')} are also implemented in ${other.relative_path}.`,
      fix_hint: 'Each approved specification must be implemented exactly once.',
    });
  }

  return issues;
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

function isMemberCall(callee: t.Node, object: string, property: string): boolean {
  return (
    t.isMemberExpression(callee) &&
    t.isIdentifier(callee.object, { name: object }) &&
    t.isIdentifier(callee.property, { name: property })
  );
}

function isLocatorFactory(method: string): boolean {
  return (
    method === 'locator' ||
    method === 'frameLocator' ||
    method.startsWith('getBy')
  );
}

function isActionMethod(method: string): boolean {
  return [
    'click', 'dblclick', 'fill', 'clear', 'press', 'check', 'uncheck',
    'selectOption', 'setInputFiles', 'hover', 'focus', 'tap', 'goto',
  ].includes(method);
}

function rootObjectName(node: t.Node): string | undefined {
  let current: t.Node = node;
  let depth = 0;

  while (depth < 12) {
    if (t.isIdentifier(current)) return current.name;
    if (t.isMemberExpression(current)) {
      current = current.object;
    } else if (t.isCallExpression(current)) {
      current = current.callee;
    } else if (t.isAwaitExpression(current)) {
      current = current.argument;
    } else {
      return undefined;
    }
    depth++;
  }
  return undefined;
}

/** True when the receiver is `page.context()` or `browser.newContext()`. */
function isContextChain(node: t.Node): boolean {
  let current: t.Node = node;
  let depth = 0;

  while (depth < 8) {
    if (t.isCallExpression(current)) {
      const callee = current.callee;
      if (
        t.isMemberExpression(callee) &&
        t.isIdentifier(callee.property) &&
        (callee.property.name === 'context' || callee.property.name === 'newContext')
      ) {
        return true;
      }
      current = callee;
    } else if (t.isMemberExpression(current)) {
      current = current.object;
    } else if (t.isAwaitExpression(current)) {
      current = current.argument;
    } else {
      return false;
    }
    depth++;
  }
  return false;
}

function isLocatorChain(node: t.Node): boolean {
  return rootObjectName(node) === 'page' || /locator|element|field|button|input/i.test(rootObjectName(node) ?? '');
}

function isExpectChain(node: t.Node): boolean {
  let current: t.Node = node;
  let depth = 0;

  while (depth < 12) {
    if (t.isCallExpression(current)) {
      if (t.isIdentifier(current.callee, { name: 'expect' })) return true;
      current = current.callee;
    } else if (t.isMemberExpression(current)) {
      current = current.object;
    } else if (t.isAwaitExpression(current)) {
      current = current.argument;
    } else {
      return false;
    }
    depth++;
  }
  return false;
}

/** `await Promise.all([...])` is a legitimate way to not directly await. */
function isInsidePromiseCombinator(path: NodePath): boolean {
  return Boolean(
    path.findParent(
      (parent) =>
        parent.isCallExpression() &&
        t.isMemberExpression(parent.node.callee) &&
        t.isIdentifier(parent.node.callee.object, { name: 'Promise' }),
    ),
  );
}

function renderCallExpression(node: t.Node): string {
  if (t.isCallExpression(node)) {
    const callee = renderCallExpression(node.callee);
    const args = node.arguments.map(renderArgument).join(', ');
    return `${callee}(${args})`;
  }
  if (t.isMemberExpression(node)) {
    const object = renderCallExpression(node.object);
    const property = t.isIdentifier(node.property) ? node.property.name : '?';
    return `${object}.${property}`;
  }
  if (t.isIdentifier(node)) return node.name;
  if (t.isStringLiteral(node)) return `'${node.value}'`;
  return '?';
}

function renderArgument(node: t.Node): string {
  if (t.isStringLiteral(node)) return `'${node.value}'`;
  if (t.isNumericLiteral(node)) return String(node.value);
  if (t.isObjectExpression(node)) {
    const entries = node.properties
      .filter((p): p is t.ObjectProperty => t.isObjectProperty(p))
      .map((p) => {
        const key = t.isIdentifier(p.key) ? p.key.name : t.isStringLiteral(p.key) ? p.key.value : '?';
        return `${key}: ${renderArgument(p.value)}`;
      });
    return `{ ${entries.join(', ')} }`;
  }
  if (t.isRegExpLiteral(node)) return `/${node.pattern}/${node.flags}`;
  if (t.isIdentifier(node)) return node.name;
  return '?';
}

function readString(node: t.Node | null | undefined): string | undefined {
  if (!node) return undefined;
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && node.quasis.length === 1) return node.quasis[0].value.cooked ?? undefined;
  return undefined;
}

function readObjectProperty(object: t.ObjectExpression, key: string): string | undefined {
  for (const property of object.properties) {
    if (!t.isObjectProperty(property)) continue;
    const name = t.isIdentifier(property.key)
      ? property.key.name
      : t.isStringLiteral(property.key)
        ? property.key.value
        : undefined;
    if (name === key) return readString(property.value);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Locator comparison
// ---------------------------------------------------------------------------

/** Canonical form so `page.getByRole('button', {name: 'Save'})` compares equal regardless of spacing. */
function normalizeLocatorExpression(expression: string): string {
  return expression
    .replace(/\s+/g, '')
    .replace(/"/g, "'")
    .replace(/^page\./, '')
    .toLowerCase();
}

/** The identifying string inside a locator call, for a relaxed comparison. */
function extractLocatorValue(expression: string): string | undefined {
  const match = expression.match(/\(\s*['"]([^'"]+)['"]/);
  return match?.[1];
}

export function collectAllowedLocators(feature: Feature): Set<string> {
  const allowed = new Set<string>();

  for (const element of feature.ui_elements) {
    for (const hint of element.locator_hints) {
      allowed.add(renderLocatorHint(hint));
    }
  }

  return allowed;
}

function renderLocatorHint(hint: LocatorHint): string {
  switch (hint.strategy) {
    case 'test-id':
      return `page.getByTestId('${hint.value}')`;
    case 'role':
      return hint.name ? `page.getByRole('${hint.value}', { name: '${hint.name}' })` : `page.getByRole('${hint.value}')`;
    case 'label':
      return `page.getByLabel('${hint.value}')`;
    case 'placeholder':
      return `page.getByPlaceholder('${hint.value}')`;
    case 'text':
      return `page.getByText('${hint.value}')`;
    case 'alt-text':
      return `page.getByAltText('${hint.value}')`;
    case 'title':
      return `page.getByTitle('${hint.value}')`;
    default:
      return `page.locator('${hint.value}')`;
  }
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

function mapActionToPlaywright(action: string): string {
  return { fill: 'fill', click: 'click', select: 'selectOption', check: 'check', uncheck: 'uncheck', press: 'press', upload: 'setInputFiles', goto: 'goto' }[action] ?? action;
}

function significantWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 3 && !['the', 'that', 'with', 'this', 'from', 'into', 'been', 'will', 'should'].includes(word));
}

function truncate(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
