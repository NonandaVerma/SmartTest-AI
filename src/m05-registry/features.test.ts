import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type {
  CodeAnalysisResult,
  ModuleInventory,
  RepositoryInventory,
  UIElement,
} from '../core/types';
import { buildFeatureName, inferEntity, selectRelevantUiElements } from './features';
import { runFunctionalityRegistry } from './index';

/**
 * Regression tests for a cross-contamination risk in evidence attachment: a
 * page offering several unrelated actions (e.g. a "Logout" link alongside a
 * "Delete" button) used to attach EVERY button on the page to EVERY feature
 * discovered there, because the old rule treated any `button` element as
 * universally "structural" evidence regardless of what it actually did.
 *
 * (The specific real-world case that surfaced this — "Delete Employee"
 * picking "Add Employee" as its action — also involved the button literally
 * mentioning the entity name, which `mentionsEntity` alone cannot
 * disambiguate; that part is resolved one layer up, by Module 06's
 * category-verb-based action selection. This fix narrows the *evidence*
 * attached to a feature; it does not by itself guarantee the *right* button
 * is chosen when two actions share both a page and an entity name.)
 *
 * The fix is generic by construction: it keys off `FeatureCategory` (a
 * structural CRUD/workflow bucket shared by every feature in any codebase,
 * in any language), paired with `CATEGORY_ACTION_VERBS` — the same
 * vocabulary Module 06 uses to pick an action — never an entity name, a
 * literal button label, or anything project-specific.
 */

const evidence = (id: string) => ({
  evidence_id: id,
  file: 'Page.jsx',
  type: 'ast-node' as const,
  confidence: 0.9,
  verification: 'verified' as const,
});

function button(id: string, text: string, overrides: Partial<UIElement> = {}): UIElement {
  return {
    element_id: id,
    kind: 'button',
    text,
    handlers: [{ event: 'click', symbol: 'onClick' }],
    locator_hints: [],
    evidence: evidence(id),
    ...overrides,
  };
}

function field(id: string, name: string, required = false): UIElement {
  return {
    element_id: id,
    kind: 'input',
    name,
    required,
    handlers: [],
    locator_hints: [],
    evidence: evidence(id),
  };
}

describe('selectRelevantUiElements', () => {
  it('excludes a button belonging to an unrelated action on the same page, for a category with a known verb vocabulary', () => {
    // Deliberately does not mention the entity ("employee") in either button -
    // a button that DOES also mention the entity (e.g. "Add Employee") is a
    // separate, harder ambiguity this function cannot fully resolve alone
    // (two actions, same entity, same page); that disambiguation happens one
    // layer up, in Module 06's category-verb-based action selection.
    const elements = [button('B1', 'Logout'), button('B2', 'Delete')];
    const result = selectRelevantUiElements(elements, 'employee', 'delete');

    assert.ok(!result.some((e) => e.element_id === 'B1'), 'the unrelated "Logout" button must not be pulled in');
    assert.ok(result.some((e) => e.element_id === 'B2'), 'the matching "Delete" button must be included');
  });

  it('includes a button whose text matches the feature category even without mentioning the entity', () => {
    const elements = [button('B1', 'Save'), button('B2', 'Cancel')];
    const result = selectRelevantUiElements(elements, 'invoice', 'create');

    assert.ok(result.some((e) => e.element_id === 'B1'));
  });

  it('falls back to every interactable element when nothing matches, rather than returning nothing', () => {
    // An icon-only button with no text at all - verb matching cannot possibly
    // succeed, so losing it entirely would be worse than the old blanket rule.
    const elements = [button('B1', '')];
    const result = selectRelevantUiElements(elements, 'ticket', 'delete');

    assert.equal(result.length, 1);
  });

  it('keeps the previous blanket-button behaviour for a category with no defined verb vocabulary', () => {
    const elements = [button('B1', 'Export to CSV'), button('B2', 'Print')];
    const result = selectRelevantUiElements(elements, 'report', 'read');

    assert.equal(result.length, 2);
  });

  it('always keeps a required field regardless of category or wording', () => {
    const elements = [field('F1', 'ssn', true), button('B1', 'Totally Unrelated Action')];
    const result = selectRelevantUiElements(elements, 'applicant', 'delete');

    assert.ok(result.some((e) => e.element_id === 'F1'));
  });

  it('is entirely generic: swapping the domain (invoices instead of employees) produces the same behaviour', () => {
    const elements = [button('B1', 'Create Invoice'), button('B2', 'Void Invoice')];
    // "void" is not in the delete vocabulary, so this exercises the fallback,
    // proving the rule is driven by category/vocabulary, not by "invoice".
    const result = selectRelevantUiElements(elements, 'invoice', 'delete');

    assert.equal(result.length, 2, 'falls back to all interactable elements when none match the category verb');
  });
});

describe('runFunctionalityRegistry unbound backend filtering', () => {
  const silentLogger = {
    error() {},
    warn() {},
    info() {},
    debug() {},
    trace() {},
    stage() {},
    success() {},
    child() {
      return silentLogger;
    },
  };

  function baseAnalysis(overrides: Partial<CodeAnalysisResult['files'][number]>): CodeAnalysisResult['files'][number] {
    return {
      file: 'file.js',
      language: 'JavaScript',
      extractor: 'javascript-ast',
      status: 'ok',
      ui_elements: [],
      functions: [],
      classes: [],
      routes: [],
      api_calls: [],
      event_handlers: [],
      validations: [],
      db_operations: [],
      auth_checks: [],
      imports: [],
      navigation: [],
      diagnostics: [],
      ...overrides,
    };
  }

  it('does not turn unbound backend routes or server-side cfhttp calls into phantom features when UI exists', () => {
    const moduleInventory: ModuleInventory = {
      run_id: 'r1',
      project_name: 'App',
      modules: [
        {
          module_id: 'MOD_ORDERS',
          name: 'Order Management',
          root_directories: ['frontend/orders', 'backend/handlers'],
          technologies: ['Vue', 'ColdFusion'],
          frameworks: [],
          files: ['frontend/orders/Orders.vue', 'backend/handlers/orders.cfc', 'backend/handlers/caching.cfc'],
          layers: {
            frontend: ['frontend/orders/Orders.vue'],
            backend: ['backend/handlers/orders.cfc', 'backend/handlers/caching.cfc'],
            api: [],
            data: [],
            shared: [],
            config: [],
            test: [],
            unknown: [],
          },
          submodules: [],
          grouping_evidence: [],
          confidence: 0.9,
          analysis_status: 'pending',
          user_overridden: false,
        },
      ],
      relationships: [],
      unassigned_files: [],
      unknowns: [],
    };

    const analysis: CodeAnalysisResult = {
      run_id: 'r1',
      files: [
        baseAnalysis({
          file: 'frontend/orders/Orders.vue',
          ui_elements: [button('B1', 'Create Order')],
        }),
        baseAnalysis({
          file: 'backend/handlers/caching.cfc',
          language: 'ColdFusion',
          routes: [
            {
              route_id: 'RT_CACHE',
              path: '/caching/clear',
              method: 'POST',
              handler_symbol: 'clear',
              framework: 'ColdBox convention',
              dynamic: false,
              requires_auth: 'unknown',
              evidence: evidence('EV_RT'),
            },
          ],
          api_calls: [
            {
              call_id: 'API_CFHTTP',
              url: 'https://internal.service/ping',
              method: 'GET',
              mechanism: 'cfhttp',
              dynamic: false,
              evidence: evidence('EV_CFHTTP'),
            },
          ],
        }),
      ],
      flows: [],
      unknowns: [],
      stats: {
        files_analyzed: 2,
        files_failed: 0,
        by_extractor: {},
        ui_elements: 1,
        functions: 0,
        routes: 1,
        api_calls: 1,
        validations: 0,
      },
    };

    const registry = runFunctionalityRegistry({
      inventory: { run_id: 'r1', files: [], skipped: [], configuration_files: [] } as unknown as RepositoryInventory,
      moduleInventory,
      analysis,
      bindings: [],
      logger: silentLogger,
      runId: 'r1',
    });

    assert.equal(registry.features.length, 1, 'only the UI-backed feature should exist');
    assert.ok(registry.features[0].ui_elements.length > 0);
    assert.ok(
      registry.unknowns.some((u) => /Unbound backend routes \(1\)/.test(u.subject)),
      'skipped unbound routes must be recorded honestly as a known unknown',
    );
  });

  it('keeps route features in a pure API repository that has zero UI elements', () => {
    const moduleInventory: ModuleInventory = {
      run_id: 'r2',
      project_name: 'ApiOnly',
      modules: [
        {
          module_id: 'MOD_API',
          name: 'Orders Management',
          root_directories: ['handlers'],
          technologies: ['ColdFusion'],
          frameworks: [],
          files: ['handlers/orders.cfc'],
          layers: { frontend: [], backend: ['handlers/orders.cfc'], api: [], data: [], shared: [], config: [], test: [], unknown: [] },
          submodules: [],
          grouping_evidence: [],
          confidence: 0.9,
          analysis_status: 'pending',
          user_overridden: false,
        },
      ],
      relationships: [],
      unassigned_files: [],
      unknowns: [],
    };

    const analysis: CodeAnalysisResult = {
      run_id: 'r2',
      files: [
        baseAnalysis({
          file: 'handlers/orders.cfc',
          language: 'ColdFusion',
          routes: [
            {
              route_id: 'RT_ORD',
              path: '/orders/index',
              method: 'GET',
              handler_symbol: 'index',
              framework: 'ColdBox convention',
              dynamic: false,
              requires_auth: 'unknown',
              evidence: evidence('EV_RT2'),
            },
          ],
        }),
      ],
      flows: [],
      unknowns: [],
      stats: { files_analyzed: 1, files_failed: 0, by_extractor: {}, ui_elements: 0, functions: 0, routes: 1, api_calls: 0, validations: 0 },
    };

    const registry = runFunctionalityRegistry({
      inventory: { run_id: 'r2', files: [], skipped: [], configuration_files: [] } as unknown as RepositoryInventory,
      moduleInventory,
      analysis,
      bindings: [],
      logger: silentLogger,
      runId: 'r2',
    });

    assert.equal(registry.features.length, 1);
  });
});

describe('runFunctionalityRegistry empty-module handling', () => {
  const silent = {
    error() {}, warn() {}, info() {}, debug() {}, trace() {}, stage() {}, success() {},
    child() { return silent; },
  };

  function moduleEntry(id: string, name: string, files: string[]) {
    return {
      module_id: id,
      name,
      root_directories: [files[0].split('/').slice(0, -1).join('/')],
      technologies: ['Vue'],
      frameworks: [],
      files,
      layers: { frontend: files, backend: [], api: [], data: [], shared: [], config: [], test: [], unknown: [] },
      submodules: [],
      grouping_evidence: [],
      confidence: 0.9,
      analysis_status: 'pending' as const,
      user_overridden: false,
    };
  }

  function analysisFor(file: string, ui: UIElement[]) {
    return {
      file, language: 'Vue', extractor: 'markup-dom', status: 'ok' as const,
      ui_elements: ui, functions: [], classes: [], routes: [], api_calls: [], event_handlers: [],
      validations: [], db_operations: [], auth_checks: [], imports: [], navigation: [], diagnostics: [],
    };
  }

  /**
   * A file group that yields no feature produces no test case, no coverage
   * obligation and nothing to review - but it still inflates the module
   * count and every module-wise tally built on it. Measured on a real
   * application: 38 of 108 "modules" held zero features.
   */
  it('excludes a module that produced no feature, and records it as a gap rather than dropping it silently', () => {
    const moduleInventory = {
      run_id: 'r', project_name: 'App',
      modules: [
        moduleEntry('MOD_ORDERS', 'Order Management', ['src/views/orders/List.vue']),
        moduleEntry('MOD_SHELL', 'App Shell Management', ['src/components/AppFooter.vue']),
      ],
      relationships: [], unassigned_files: [], unknowns: [],
    } as unknown as ModuleInventory;

    const analysis = {
      run_id: 'r',
      files: [
        analysisFor('src/views/orders/List.vue', [button('B1', 'Create Order')]),
        // Shell file with no interactable surface -> no feature.
        analysisFor('src/components/AppFooter.vue', []),
      ],
      flows: [], stats: {} as never, unknowns: [],
    } as unknown as CodeAnalysisResult;

    const registry = runFunctionalityRegistry({
      inventory: { files: [], skipped: [] } as unknown as RepositoryInventory,
      moduleInventory,
      analysis,
      bindings: [],
      logger: silent as never,
      runId: 'r',
    });

    const names = registry.modules.map((m) => m.name);
    assert.ok(names.includes('Order Management'), 'a module with features must survive');
    assert.ok(!names.includes('App Shell Management'), 'a module with no feature must not be listed');

    // Excluded, not hidden.
    const gap = registry.unknowns.find((u) => /produced no testable feature/.test(u.subject));
    assert.ok(gap, 'the excluded group must be reported as a known unknown');
    assert.match(gap!.reason, /App Shell Management/);

    // The headline count must agree with what is actually listed.
    assert.equal(registry.stats.modules, registry.modules.length);
  });

  it('never orphans a feature by removing the module that owns it', () => {
    const moduleInventory = {
      run_id: 'r', project_name: 'App',
      modules: [moduleEntry('MOD_ORDERS', 'Order Management', ['src/views/orders/List.vue'])],
      relationships: [], unassigned_files: [], unknowns: [],
    } as unknown as ModuleInventory;

    const analysis = {
      run_id: 'r',
      files: [analysisFor('src/views/orders/List.vue', [button('B1', 'Create Order')])],
      flows: [], stats: {} as never, unknowns: [],
    } as unknown as CodeAnalysisResult;

    const registry = runFunctionalityRegistry({
      inventory: { files: [], skipped: [] } as unknown as RepositoryInventory,
      moduleInventory, analysis, bindings: [], logger: silent as never, runId: 'r',
    });

    const moduleIds = new Set(registry.modules.map((m) => m.module_id));
    for (const feature of registry.features) {
      assert.ok(moduleIds.has(feature.module_id), `feature ${feature.name} must keep its module`);
    }
  });
});

describe('inferEntity — directory fallback', () => {
  /**
   * Frontend code is organised by entity and named by action:
   * `views/package/Add.vue`, `views/dealer/Edit.vue`,
   * `views/notifications/create.vue`. Every one of those basenames is a verb,
   * so symbol inference found no entity and the feature became "Create
   * resource". Measured on a real application: 42 of 168 features - a
   * quarter of the registry - carried that meaningless name while the entity
   * sat in the path the whole time.
   */
  it('takes the entity from the directory when the file name is an action', () => {
    assert.equal(inferEntity(undefined, undefined, 'Add', undefined, 'src/views/package/Add.vue'), 'package');
    assert.equal(inferEntity(undefined, undefined, 'create', undefined, 'src/views/notifications/create.vue'), 'notification');
    assert.equal(inferEntity(undefined, undefined, 'Edit', undefined, 'src/views/dealer/Edit.vue'), 'dealer');
  });

  it('skips structural directories, which describe where code lives, not what it is about', () => {
    // `views` and `src` must never become the entity.
    assert.equal(inferEntity(undefined, undefined, 'Add', undefined, 'src/views/Add.vue'), undefined);
  });

  it('still prefers a real endpoint path over the directory', () => {
    assert.equal(inferEntity('/api/orders', undefined, 'Add', undefined, 'src/views/package/Add.vue'), 'order');
  });

  it('produces a usable feature name end to end', () => {
    const entity = inferEntity(undefined, undefined, 'Add', undefined, 'src/views/inventory/Add.vue');
    assert.equal(buildFeatureName('create', entity), 'Create Inventory');
  });
});
