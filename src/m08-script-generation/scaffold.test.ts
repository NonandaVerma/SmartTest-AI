import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parse } from '@babel/parser';

import type { Feature, FunctionalityRegistry, TestSpecification } from '../core/types';
import { buildAuthHelper, buildCommonHelper, buildTestDataFixture } from './scaffold';

/**
 * Scaffold generation had no test coverage at all before this file, despite
 * shipping two files the QA actually has to use and one security guarantee
 * the platform states outright ("credentials are never written into generated
 * code").
 *
 * Two properties matter most here and are pinned below:
 *
 *  1. The auth helper REFUSES TO GUESS. Where static analysis cannot recover
 *     a login flow, it must emit a scaffold that fails loudly, not an
 *     invented flow - a fabricated login produces tests that fail for
 *     reasons unrelated to the feature under test, which is worse than no
 *     helper at all.
 *  2. No credential value ever reaches the generated source. Credentials are
 *     read from the environment at run time, full stop.
 *
 * Everything asserted is driven by whatever the registry actually contains,
 * so the behaviour is identical for any application in any language.
 */

const evidence = (id: string) => ({
  evidence_id: id,
  file: 'Login.jsx',
  type: 'ast-node' as const,
  confidence: 0.9,
  verification: 'verified' as const,
});

function element(elementId: string, props: Record<string, unknown>) {
  return { element_id: elementId, handlers: [], locator_hints: [], evidence: evidence(`EV_${elementId}`), ...props };
}

/** A registry whose authentication feature has a fully recoverable login form. */
function registryWithLogin(): FunctionalityRegistry {
  const feature = {
    feature_id: 'FEAT_LOGIN',
    name: 'User sign-in',
    module_id: 'MOD_ONE',
    category: 'authentication',
    implementation: {
      frontend_components: ['Login.jsx'],
      entry_points: [{ path: '/login', kind: 'page', evidence: evidence('EV_ENTRY') }],
      event_handlers: [],
      api_calls: [],
      routes: [],
      backend_controllers: [],
      backend_functions: [],
      services: [],
      database_entities: [],
    },
    ui_elements: [
      element('E_USER', { kind: 'input', name: 'email', input_type: 'email' }),
      element('E_PASS', { kind: 'input', name: 'password', input_type: 'password' }),
      element('E_SUBMIT', { kind: 'button', name: 'submit', text: 'Sign In' }),
    ],
    validations: [],
    auth_requirements: [],
    flows: [],
    state_models: [],
    related_features: [],
    source_evidence: [evidence('EV_FEATURE')],
    known_unknowns: [],
  } as unknown as Feature;

  return { run_id: 'r', application_name: 'App', modules: [], features: [feature], api_bindings: [], relationships: [], unknowns: [], coverage_obligations: [], stats: {} as never } as unknown as FunctionalityRegistry;
}

/** A registry with no authentication feature at all. */
function registryWithoutLogin(): FunctionalityRegistry {
  return { run_id: 'r', application_name: 'App', modules: [], features: [], api_bindings: [], relationships: [], unknowns: [], coverage_obligations: [], stats: {} as never } as unknown as FunctionalityRegistry;
}

function specWithData(testData: Record<string, string>): TestSpecification {
  return { test_id: 'TC001', test_data: testData } as unknown as TestSpecification;
}

/** Every generated file ships to the user, so it must at least parse. */
function assertParses(code: string, label: string): void {
  assert.doesNotThrow(
    () => parse(code, { sourceType: 'module', plugins: ['typescript'], errorRecovery: false }),
    `${label} must be syntactically valid ES module JavaScript`,
  );
}

describe('buildAuthHelper', () => {
  it('emits the recovered login flow when the source establishes one', () => {
    const code = buildAuthHelper(registryWithLogin());

    assert.match(code, /recovered from/i, 'it should say the flow came from source');
    assert.match(code, /Sign In/, 'it should use the discovered submit button name');
    assert.match(code, /\/login/, 'it should use the discovered entry point');
    assert.ok(!/is not implemented/.test(code), 'a recovered flow must not emit the not-implemented scaffold');
    assertParses(code, 'auth helper (recovered)');
  });

  it('refuses to invent a login flow when none could be recovered, and fails loudly instead', () => {
    const code = buildAuthHelper(registryWithoutLogin());

    assert.match(code, /could NOT be recovered/i);
    assert.match(code, /TODO: complete the login interaction/);
    // The decisive assertion: it must throw rather than silently "succeed".
    assert.match(code, /throw new Error\(/);
    assert.match(code, /is not implemented/);
    assertParses(code, 'auth helper (scaffold)');
  });

  it('never writes a credential value into generated source, in either mode', () => {
    for (const [label, registry] of [
      ['recovered', registryWithLogin()],
      ['scaffold', registryWithoutLogin()],
    ] as const) {
      const code = buildAuthHelper(registry);

      // Credentials must come from the environment, never a literal.
      assert.match(code, /process\.env\.TEST_USERNAME/, `${label}: username must be read from the environment`);
      assert.match(code, /process\.env\.TEST_PASSWORD/, `${label}: password must be read from the environment`);

      // No assignment of a literal to a credential-named binding.
      assert.ok(
        !/(?:USERNAME|PASSWORD|SECRET|TOKEN)\s*=\s*["'][^"']+["']/.test(code),
        `${label}: a credential literal must never appear in generated code`,
      );
    }
  });

  it('fails with an actionable message when credentials are absent at run time', () => {
    const code = buildAuthHelper(registryWithLogin());
    assert.match(code, /TEST_USERNAME and TEST_PASSWORD/);
  });
});

describe('buildTestDataFixture', () => {
  it('derives values from the specifications rather than inventing them', () => {
    const code = buildTestDataFixture([specWithData({ email: 'user@example.com', name: 'Test User' })]);

    assert.match(code, /"email": "user@example\.com"/);
    assert.match(code, /"name": "Test User"/);
    assertParses(code, 'test-data fixture');
  });

  it('states plainly that the values are placeholders, not discovered application data', () => {
    const code = buildTestDataFixture([specWithData({ email: 'user@example.com' })]);
    assert.match(code, /NOT fixtures discovered in the application/);
  });

  it('drops the "(empty)" marker rather than emitting it as a literal value', () => {
    const code = buildTestDataFixture([specWithData({ optionalField: '(empty)' })]);
    assert.ok(!/\(empty\)/.test(code), '"(empty)" is a marker, not a value a test should fill in');
  });

  it('collapses the same field across many specifications into one entry', () => {
    const code = buildTestDataFixture([
      specWithData({ email: 'first@example.com' }),
      specWithData({ email: 'second@example.com' }),
    ]);

    assert.equal(code.match(/"email":/g)?.length, 1, 'one entry per field, not one per specification');
  });

  it('produces a valid, parseable file even when no specification carries test data', () => {
    const code = buildTestDataFixture([]);
    assertParses(code, 'test-data fixture (empty)');
    assert.match(code, /export const testData/);
  });

  it('emits the boundary and uniqueness helpers the generated tests rely on', () => {
    const code = buildTestDataFixture([]);
    assert.match(code, /export function stringOfLength/);
    assert.match(code, /export function uniqueSuffix/);
  });
});

describe('buildCommonHelper', () => {
  it('produces a parseable module', () => {
    assertParses(buildCommonHelper(), 'common helper');
  });
});
