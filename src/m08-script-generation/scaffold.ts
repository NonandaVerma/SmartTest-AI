import type { PlatformConfig } from '../core/config';
import type { FunctionalityRegistry, TestSpecification } from '../core/types';

/**
 * Deliverable package scaffolding.
 *
 * The architecture asks for a package a developer can take and use
 * independently, and notes that configuration and helpers should be included
 * "only when required by the generated scripts". So each piece here is emitted
 * conditionally, and nothing claims capability the generated tests do not have.
 *
 * One governance point from Module 12 is enforced in the config rather than
 * left to documentation: generated tests must not silently acquire production
 * access. The config refuses to run without an explicitly supplied base URL and
 * ships with credentials read from the environment only.
 */

export function buildPlaywrightConfig(options: {
  config: PlatformConfig;
  specs: TestSpecification[];
  needsAuth: boolean;
}): string {
  const { config, specs, needsAuth } = options;

  const hasUploads = specs.some((s) => s.steps.some((step) => step.action === 'upload'));
  const baseUrl = config.scriptGeneration.baseUrl;

  return `// @ts-check
import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright configuration for the generated test package.
 *
 * BASE URL
 * --------
 * ${
   baseUrl
     ? `Defaults to the value supplied at generation time (${baseUrl}).`
     : `No base URL could be determined from static analysis, so one MUST be supplied.`
 }
 * Override per environment with PLAYWRIGHT_BASE_URL.
 *
 * SAFETY
 * ------
 * These tests were generated from source analysis and have never been executed
 * against a running application. Point them at a development or staging
 * environment first. Several tests perform write operations; running them
 * against production data would modify it.
 */

const baseURL = process.env.PLAYWRIGHT_BASE_URL${baseUrl ? ` ?? ${JSON.stringify(baseUrl)}` : ''};

if (!baseURL) {
  throw new Error(
    'No base URL configured. Set PLAYWRIGHT_BASE_URL to the application under test, ' +
      'for example: PLAYWRIGHT_BASE_URL=http://localhost:3000 npx playwright test',
  );
}

export default defineConfig({
  testDir: './tests',
  // Generated tests have never run; a first pass should surface every failure
  // rather than hiding flakiness behind retries.
  retries: 0,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  workers: process.env.CI ? 2 : undefined,

  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
    ['json', { outputFile: 'reports/results.json' }],
  ],

  use: {
    baseURL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },

  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // Enable additional browsers once the suite is green on one.
    // { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    // { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
${
  needsAuth
    ? `
  // Some features enforce access control in source. Supply credentials via
  // environment variables; they are never embedded in the generated code.
  //   TEST_USERNAME, TEST_PASSWORD, TEST_LOGIN_URL
`
    : ''
}${
    hasUploads
      ? `
  // Some tests upload files. Place sample files under ./fixtures/ before running.
`
      : ''
  }});
`;
}

export function buildPackageJson(options: { applicationName: string; needsAuth: boolean }): string {
  return (
    JSON.stringify(
      {
        name: `${slug(options.applicationName)}-generated-tests`,
        version: '0.1.0',
        private: true,
        type: 'module',
        description: `Playwright test package generated from static analysis of ${options.applicationName}`,
        scripts: {
          test: 'playwright test',
          'test:headed': 'playwright test --headed',
          'test:ui': 'playwright test --ui',
          'test:smoke': 'playwright test --grep @smoke',
          'test:critical': 'playwright test --grep @critical',
          'test:negative': 'playwright test --grep @negative',
          report: 'playwright show-report',
          install: 'playwright install --with-deps chromium',
        },
        devDependencies: {
          '@playwright/test': '^1.49.0',
        },
      },
      null,
      2,
    ) + '\n'
  );
}

/**
 * Authentication helper.
 *
 * Emitted only when at least one feature has an access check in source. The
 * login flow itself is frequently NOT discoverable by static analysis, so the
 * helper is explicit about what it does not know rather than guessing a form
 * layout and producing a test that fails for the wrong reason.
 */
export function buildAuthHelper(registry: FunctionalityRegistry): string {
  const authFeature = registry.features.find((f) => f.category === 'authentication');

  const loginEntry = authFeature?.implementation.entry_points[0]?.path;
  const usernameField = authFeature?.ui_elements.find((e) =>
    /user|email|login|account/i.test(`${e.name ?? ''} ${e.label ?? ''}`),
  );
  const passwordField = authFeature?.ui_elements.find(
    (e) => e.input_type === 'password' || /password|passwd|pwd/i.test(`${e.name ?? ''} ${e.label ?? ''}`),
  );
  const submitButton = authFeature?.ui_elements.find(
    (e) => e.kind === 'button' && /log ?in|sign ?in|submit|continue/i.test(`${e.text ?? ''} ${e.label ?? ''}`),
  );

  const discovered = Boolean(loginEntry && usernameField && passwordField && submitButton);

  return `// @ts-check

/**
 * Authentication helper.
 *
 * ${
   discovered
     ? `The login flow below was recovered from ${authFeature!.source_evidence[0]?.file ?? 'source analysis'}.`
     : `A complete login flow could NOT be recovered from the analysed source.
 * The implementation below is a scaffold that MUST be completed before any
 * test requiring authentication can run. It is deliberately left incomplete
 * rather than guessed, because a fabricated login flow produces tests that
 * fail for reasons unrelated to the feature under test.`
 }
 *
 * Credentials are read from the environment and are never written into
 * generated code.
 */

const USERNAME = process.env.TEST_USERNAME;
const PASSWORD = process.env.TEST_PASSWORD;
const LOGIN_URL = process.env.TEST_LOGIN_URL${loginEntry ? ` ?? ${JSON.stringify(loginEntry)}` : ''};

/** Tracks whether this worker has already authenticated. */
let authenticated = false;

/**
 * @param {import('@playwright/test').Page} page
 */
export async function ensureAuthenticated(page) {
  if (authenticated) return;

  if (!USERNAME || !PASSWORD) {
    throw new Error(
      'This test requires authentication. Set TEST_USERNAME and TEST_PASSWORD ' +
        'before running, for example:\\n' +
        '  TEST_USERNAME=qa.user TEST_PASSWORD=*** npx playwright test',
    );
  }

  if (!LOGIN_URL) {
    throw new Error(
      'No login URL was established by static analysis. Set TEST_LOGIN_URL to ' +
        'the application login page before running authenticated tests.',
    );
  }

  await page.goto(LOGIN_URL);

${
  discovered
    ? `  await page.locator(${JSON.stringify(fieldSelector(usernameField!))}).fill(USERNAME);
  await page.locator(${JSON.stringify(fieldSelector(passwordField!))}).fill(PASSWORD);
  await page.getByRole('button', { name: ${JSON.stringify(submitButton!.text ?? 'Log in')} }).click();

  // The post-login destination was not established by static analysis, so this
  // waits for navigation away from the login page rather than asserting a URL.
  await page.waitForURL((url) => !url.pathname.includes(new URL(LOGIN_URL, page.url()).pathname), {
    timeout: 20_000,
  });`
    : `  // TODO: complete the login interaction for this application.
  //
  // Static analysis did not recover a usable login form. Fill in the three
  // steps below using the real selectors from your application:
  //
  //   await page.getByLabel('Username').fill(USERNAME);
  //   await page.getByLabel('Password').fill(PASSWORD);
  //   await page.getByRole('button', { name: 'Sign in' }).click();
  //   await page.waitForURL('**/dashboard');
  throw new Error(
    'ensureAuthenticated() is not implemented. Static analysis could not recover ' +
      'this application\\'s login flow; complete helpers/auth.js before running ' +
      'authenticated tests.',
  );`
}

  authenticated = true;
}

/** Clears cached auth state; call between tests that need different identities. */
export function resetAuthentication() {
  authenticated = false;
}
`;
}

/**
 * Test data fixtures.
 *
 * Values here are derived from field types and declared constraints found in
 * source — nothing is invented to satisfy a business rule that was not found.
 */
export function buildTestDataFixture(specs: TestSpecification[]): string {
  const byField = new Map<string, Set<string>>();

  for (const spec of specs) {
    for (const [field, value] of Object.entries(spec.test_data)) {
      const set = byField.get(field) ?? new Set();
      set.add(value);
      byField.set(field, set);
    }
  }

  const entries = [...byField.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([field, values]) => {
      const list = [...values].filter((v) => v && v !== '(empty)');
      const primary = list[0] ?? '';
      return `  ${JSON.stringify(field)}: ${JSON.stringify(primary)},`;
    });

  return `// @ts-check

/**
 * Test data derived from field types and constraints found in the application
 * source. Values are intentionally generic; replace them with data appropriate
 * to your test environment.
 *
 * These are NOT fixtures discovered in the application — they are safe
 * placeholders that satisfy the constraints static analysis established.
 */

export const testData = {
${entries.join('\n')}
};

/** Builds a string of exactly \`length\` characters, for boundary tests. */
export function stringOfLength(length) {
  return 'x'.repeat(length);
}

/** A unique suffix, for tests that must avoid colliding with existing records. */
export function uniqueSuffix() {
  return \`\${Date.now()}\${Math.floor(Math.random() * 1000)}\`;
}
`;
}

export function buildCommonHelper(): string {
  return `// @ts-check

/**
 * Shared helpers for the generated suite.
 *
 * Kept deliberately small. Helpers that paper over unknown application
 * behaviour (waiting for a toast, asserting a success banner) are absent on
 * purpose — static analysis did not establish that such elements exist.
 */

/**
 * Wait for the page to settle after an interaction.
 * @param {import('@playwright/test').Page} page
 */
export async function waitForSettled(page) {
  await page.waitForLoadState('domcontentloaded');
  // 'networkidle' is discouraged for assertions, but is a reasonable settle
  // point for generated tests that do not yet know the app's loading signals.
  await page.waitForLoadState('networkidle').catch(() => {
    // A page with long-polling or websockets never reaches networkidle;
    // proceeding is correct rather than failing the test here.
  });
}

/**
 * Collect requests matching a URL fragment during an action.
 * @param {import('@playwright/test').Page} page
 * @param {string} urlFragment
 * @param {() => Promise<void>} action
 */
export async function captureRequests(page, urlFragment, action) {
  /** @type {import('@playwright/test').Request[]} */
  const captured = [];

  const listener = (request) => {
    if (request.url().includes(urlFragment)) captured.push(request);
  };

  page.on('request', listener);
  try {
    await action();
  } finally {
    page.off('request', listener);
  }

  return captured;
}
`;
}

export function buildReadme(options: {
  applicationName: string;
  specCount: number;
  scriptCount: number;
  needsAuth: boolean;
  baseUrl?: string;
}): string {
  return `# Generated Playwright Test Package — ${options.applicationName}

${options.specCount} validated test specification(s) across ${options.scriptCount} spec file(s), generated from static analysis of the application source.

## Before you run these

These tests have **never been executed**. They were generated from source code
analysis and statically validated — syntax, Playwright API usage, locator
provenance and specification alignment have all been checked, but nothing here
has touched a browser.

That distinction matters: a locator can be present in source and still never
appear in the rendered DOM because of a runtime condition. Treat the first run
as a verification pass, not a regression run.

Point the suite at a **development or staging** environment. Several tests
perform write operations.

## Setup

\`\`\`bash
npm install
npx playwright install --with-deps chromium
\`\`\`

## Running

\`\`\`bash
${options.baseUrl ? '' : 'export PLAYWRIGHT_BASE_URL=http://localhost:3000   # required\n'}${
    options.needsAuth
      ? 'export TEST_USERNAME=...\nexport TEST_PASSWORD=...\n'
      : ''
  }
npm test                 # everything
npm run test:smoke       # @smoke only
npm run test:critical    # @critical only
npm run test:headed      # watch it run
\`\`\`

## Start with the feature files

\`features/\` holds the same scenarios in Gherkin. Read those first — they are
written in your application's language, not Playwright's, and they are the
fastest way to see whether the platform understood the feature correctly.

A step marked \`# [NOT ESTABLISHED]\` is an outcome static analysis could not
confirm. It is recorded as a question, never asserted.

## Two kinds of test in here

**Implementation-backed** (\`@implementation-backed\`) — both the situation and
its expected outcome were found in the source. These are real regression tests.

**Exploratory** (\`@exploratory\`) — the situation is reachable, but what the
application does about it is not established. These exercise the situation and
record what happens; they assert nothing. **A passing exploratory test does not
mean the behaviour is correct.**

Run only the established ones with:

\`\`\`bash
npx playwright test --grep-invert @exploratory
\`\`\`

\`reports/open-questions.json\` lists every question behind an exploratory
scenario. Answering one lets you promote that scenario to a real assertion.

## Scenario categories

Tests are tagged by the kind of situation they explore:

| Tag | Covers |
| --- | --- |
| \`@normal-workflow\` | How the feature is meant to be used |
| \`@alternative-workflow\` | Cancelling, partial completion, navigating away |
| \`@negative\` | Invalid input, against rules found in the implementation |
| \`@edge-case\` | Repeat submission, boundary values, expired session |
| \`@cross-feature\` | Interactions between features that share data |
| \`@permission\` | Access restrictions |
| \`@state-transition\` | Moves between discovered status values |
| \`@failure-recovery\` | Network or server failure mid-operation |

## How to read a test

Every test carries annotations explaining its provenance:

| Annotation | Meaning |
| --- | --- |
| \`feature\` | The registry feature id this test came from |
| \`objective\` | What the test verifies or investigates |
| \`category\` | Which situation category it explores |
| \`classification\` | How established its expected outcome is |
| \`covers-validation\` | Validation rule ids exercised |
| \`open-question\` | What a developer needs to answer |
| \`not-verified\` | Behaviour this test deliberately does **not** check |
| \`unverified-expectation\` | An outcome expected but not evidence-backed |
| \`unresolved-assertion\` | An assertion whose target could not be located in source |

An \`unverified-expectation\` is not a defect. It records that analysis could
not establish the outcome, so the generator declined to assert it rather than
guessing. Confirm the real behaviour, then promote it to a proper \`expect()\`.

## Reports

| File | Contents |
| --- | --- |
| \`reports/test-cases.json\` | Every test with its full provenance |
| \`reports/open-questions.json\` | What this run could not determine |
| \`reports/validation-report.json\` | Why each scenario was accepted or rejected |
| \`reports/traceability-report.json\` | Specification-to-script mapping |
| \`reports/coverage-gaps.json\` | Discovered behaviour with no test |
| \`reports/evidence-index.json\` | Feature-to-source-evidence index |
`;
}

function fieldSelector(element: { name?: string; dom_id?: string; test_id?: string }): string {
  if (element.test_id) return `[data-testid="${element.test_id}"]`;
  if (element.name) return `[name="${element.name}"]`;
  if (element.dom_id) return `#${element.dom_id}`;
  return 'input';
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'application'
  );
}
