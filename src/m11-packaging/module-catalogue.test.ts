import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type {
  Feature,
  FunctionalityRegistry,
  QualificationResult,
  ReviewReason,
  SpecValidationResult,
  TestCaseQualification,
  TestIntelligenceResult,
  TestSpecification,
} from '../core/types';
import { buildModuleTestCatalogue, buildQaReviewQueue } from './module-catalogue';

/**
 * Module-wise organization tests (Workstream D / §8.5's acceptance criteria).
 *
 * The property under test throughout is reconciliation: every count here is
 * supposed to be a sum of records produced elsewhere, never a second
 * independent tally. If a module's total ever disagreed with the sum of its
 * submodules' totals, that would mean two code paths computed "how many test
 * cases does this module have" and got different answers — exactly the kind
 * of drift the brief singles out as unacceptable.
 */

function feature(overrides: Partial<Feature> & Pick<Feature, 'feature_id' | 'name' | 'module_id'>): Feature {
  return {
    category: 'crud',
    description: '',
    implementation: {
      frontend_components: [],
      entry_points: [],
      event_handlers: [],
      api_calls: [],
      routes: [],
      backend_controllers: [],
      backend_functions: [],
      services: [],
      database_entities: [],
    },
    ui_elements: [],
    validations: [],
    auth_requirements: [],
    flows: [],
    state_models: [],
    related_features: [],
    source_evidence: [],
    analysis_coverage: { frontend: 'complete', api: 'none', backend: 'none', database: 'none' },
    overall_status: 'partially_analyzed',
    evidence_status: 'verified_static',
    known_unknowns: [],
    testability: 'high',
    risk_score: 50,
    confidence: 0.8,
    ...overrides,
  } as unknown as Feature;
}

function module(overrides: Partial<FunctionalityRegistry['modules'][number]> & { module_id: string; name: string }) {
  return {
    confidence: 0.8,
    files: [],
    layers: {} as never,
    submodules: [],
    group_token: undefined,
    grouping_evidence: [],
    root_directories: [],
    technologies: [],
    frameworks: [],
    analysis_status: 'pending' as const,
    user_overridden: false,
    ...overrides,
  };
}

function qualification(overrides: Partial<TestCaseQualification> & Pick<TestCaseQualification, 'test_id' | 'feature_id' | 'module_id' | 'status'>): TestCaseQualification {
  return {
    // Left blank by default so the fallback to the real registry feature name
    // (what production code always has) is what the tests actually exercise.
    feature_name: '',
    valid: { passed: true, critical_failures: [], notes: [] },
    relevant: { passed: true, critical_failures: [], notes: [] },
    executable: { passed: true, critical_failures: [], notes: [] },
    evidence_classification: 'implementation-backed',
    generation: { mode: 'deterministic', provider: 'heuristic', model: 'deterministic-v1' },
    spec_validation_status: 'approved',
    spec_validation_score: 90,
    script_validation_status: 'approved',
    reasons: [],
    qa_review: { status: 'not-reviewed' },
    computed_at: new Date().toISOString(),
    ...overrides,
  };
}

function spec(overrides: Partial<TestSpecification> & Pick<TestSpecification, 'test_id' | 'feature_id' | 'module_id'>): TestSpecification {
  return {
    title: `Test ${overrides.test_id}`,
    objective: '',
    test_type: 'positive',
    test_level: 'critical-functional',
    priority: 'medium',
    scenario_category: 'normal-workflow',
    test_disciplines: ['functional'],
    classification: 'implementation-backed',
    gherkin: { feature: 'F', scenario: 'S', tags: [], steps: [] },
    involved_features: [overrides.feature_id],
    preconditions: [],
    steps: [],
    expected_results: [],
    test_data: {},
    evidence_refs: [],
    covers_validations: [],
    unknowns: [],
    generation: { provider: 'heuristic', model: 'deterministic-v1', generated_at: new Date().toISOString(), packet_id: 'PKT' },
    ...overrides,
  } as TestSpecification;
}

function intelligenceFixture(): TestIntelligenceResult {
  return {
    run_id: 'test-run',
    specifications: [],
    rejected: [],
    packets: [],
    coverage_gaps: [],
    provider_usage: [],
    generation: {
      mode: 'deterministic',
      provider: 'heuristic',
      model: 'deterministic-v1',
      silent_fallback_enabled: false,
      features: [],
      failures: [],
      blocked_feature_ids: [],
      skipped_feature_ids: [],
    },
  };
}

describe('module test catalogue', () => {
  // Fixture: MOD_ADMIN has two submodules (Product, FAQ); MOD_SHOP has none.
  // FEAT_PRODUCT -> Product submodule (2 cases: 1 qualified, 1 needs-review)
  // FEAT_FAQ     -> FAQ submodule (1 case: rejected)
  // FEAT_SHOP    -> no submodule, direct under MOD_SHOP (1 case: duplicate)
  // FEAT_PRODUCT also relates to FEAT_SHOP, crossing modules.
  const featProduct = feature({
    feature_id: 'FEAT_PRODUCT',
    name: 'Product Management',
    module_id: 'MOD_ADMIN',
    source_evidence: [{ evidence_id: 'E1', file: 'admin/products.cfm', type: 'ast-node', confidence: 0.8, verification: 'verified' }],
    related_features: [{ feature_id: 'FEAT_SHOP', relationship: 'shares-entity', detail: 'both touch the products table' }],
  });
  const featFaq = feature({
    feature_id: 'FEAT_FAQ',
    name: 'FAQ Management',
    module_id: 'MOD_ADMIN',
    source_evidence: [{ evidence_id: 'E2', file: 'admin/faq.cfm', type: 'ast-node', confidence: 0.8, verification: 'verified' }],
  });
  const featShop = feature({
    feature_id: 'FEAT_SHOP',
    name: 'Shop Browsing',
    module_id: 'MOD_SHOP',
    source_evidence: [{ evidence_id: 'E3', file: 'shop.cfm', type: 'ast-node', confidence: 0.8, verification: 'verified' }],
  });

  const registry: FunctionalityRegistry = {
    run_id: 'test-run',
    application_name: 'Test App',
    modules: [
      module({
        module_id: 'MOD_ADMIN',
        name: 'Admin Management',
        submodules: [
          { submodule_id: 'SUB_PRODUCT', name: 'Product Management', files: ['admin/products.cfm'], domain_tokens: ['product'], evidence: [], confidence: 0.7 },
          { submodule_id: 'SUB_FAQ', name: 'FAQ Management', files: ['admin/faq.cfm'], domain_tokens: ['faq'], evidence: [], confidence: 0.7 },
        ],
      }),
      module({ module_id: 'MOD_SHOP', name: 'Application Root' }),
      module({ module_id: 'MOD_EMPTY', name: 'Unused Module', confidence: 0.4 }),
    ],
    features: [featProduct, featFaq, featShop],
    api_bindings: [],
    relationships: [],
    unknowns: [],
    stats: {} as never,
  } as unknown as FunctionalityRegistry;

  const specs: TestSpecification[] = [
    spec({ test_id: 'TC001', feature_id: 'FEAT_PRODUCT', module_id: 'MOD_ADMIN', priority: 'high', scenario_category: 'normal-workflow', test_disciplines: ['functional', 'regression'] }),
    spec({ test_id: 'TC002', feature_id: 'FEAT_PRODUCT', module_id: 'MOD_ADMIN', priority: 'medium', scenario_category: 'negative', test_disciplines: ['functional'] }),
    spec({ test_id: 'TC003', feature_id: 'FEAT_FAQ', module_id: 'MOD_ADMIN', priority: 'low', scenario_category: 'edge-case', test_disciplines: ['ui-ux'] }),
    spec({ test_id: 'TC004', feature_id: 'FEAT_SHOP', module_id: 'MOD_SHOP', priority: 'critical', scenario_category: 'normal-workflow', test_disciplines: ['functional'] }),
  ];

  const quals: TestCaseQualification[] = [
    qualification({ test_id: 'TC001', feature_id: 'FEAT_PRODUCT', module_id: 'MOD_ADMIN', status: 'qualified' }),
    qualification({ test_id: 'TC002', feature_id: 'FEAT_PRODUCT', module_id: 'MOD_ADMIN', status: 'needs-review', reasons: [
      { code: 'LOCATOR_UNRESOLVED', severity: 'critical', title: 't', detail: 'd', missing_evidence: [], existing_evidence: [], affected_checks: [], suggested_investigation: [], resolution_criteria: [] } as ReviewReason,
    ] }),
    qualification({ test_id: 'TC003', feature_id: 'FEAT_FAQ', module_id: 'MOD_ADMIN', status: 'rejected' }),
    qualification({ test_id: 'TC004', feature_id: 'FEAT_SHOP', module_id: 'MOD_SHOP', status: 'duplicate', duplicate_of: 'TC999' }),
  ];

  const qualificationResult: QualificationResult = {
    run_id: 'test-run',
    qualifications: quals,
    summary: { qualified: 1, needs_review: 1, rejected: 1, duplicate: 1 },
  };

  const validation: SpecValidationResult = {
    run_id: 'test-run',
    approved: [specs[0]],
    needs_review: [specs[1]],
    rejected: [specs[2], specs[3]],
    duplicates: [{ test_id: 'TC004', duplicate_of: 'TC999', similarity: 0.9 }],
    coverage_gaps: [],
    regeneration_requests: [],
    traceability: [],
  };

  const intelligence = intelligenceFixture();

  const catalogue = buildModuleTestCatalogue(registry, qualificationResult, intelligence, validation);

  it('reconciles module totals with the sum of their submodules and direct features', () => {
    for (const mod of catalogue.modules) {
      const summed = { qualified: 0, needs_review: 0, rejected: 0, duplicate: 0, total: 0 };
      for (const sub of mod.submodules) {
        summed.qualified += sub.counts.qualified;
        summed.needs_review += sub.counts.needs_review;
        summed.rejected += sub.counts.rejected;
        summed.duplicate += sub.counts.duplicate;
        summed.total += sub.counts.total;
      }
      for (const feat of mod.features) {
        summed.qualified += feat.counts.qualified;
        summed.needs_review += feat.counts.needs_review;
        summed.rejected += feat.counts.rejected;
        summed.duplicate += feat.counts.duplicate;
        summed.total += feat.counts.total;
      }
      assert.deepEqual(summed, mod.counts, `${mod.module_id} counts must equal the sum of its children`);
    }
  });

  it('reconciles run totals with the sum of every module', () => {
    const summed = { qualified: 0, needs_review: 0, rejected: 0, duplicate: 0, total: 0 };
    for (const mod of catalogue.modules) {
      summed.qualified += mod.counts.qualified;
      summed.needs_review += mod.counts.needs_review;
      summed.rejected += mod.counts.rejected;
      summed.duplicate += mod.counts.duplicate;
      summed.total += mod.counts.total;
    }
    assert.deepEqual(summed, catalogue.totals);
    assert.deepEqual(catalogue.totals, { qualified: 1, needs_review: 1, rejected: 1, duplicate: 1, total: 4 });
  });

  it('assigns a test case to exactly one module and at most one submodule', () => {
    const admin = catalogue.modules.find((m) => m.module_id === 'MOD_ADMIN')!;
    const seen = new Set<string>();
    for (const sub of admin.submodules) {
      for (const feat of sub.features) {
        for (const tc of feat.test_cases) {
          assert.ok(!seen.has(tc.test_id), `${tc.test_id} appeared more than once`);
          seen.add(tc.test_id);
        }
      }
    }
    for (const feat of admin.features) {
      for (const tc of feat.test_cases) {
        assert.ok(!seen.has(tc.test_id), `${tc.test_id} appeared more than once`);
        seen.add(tc.test_id);
      }
    }
    assert.deepEqual(seen, new Set(['TC001', 'TC002', 'TC003']));
  });

  it('resolves a feature to its submodule from its own evidence files', () => {
    const admin = catalogue.modules.find((m) => m.module_id === 'MOD_ADMIN')!;
    const productSub = admin.submodules.find((s) => s.submodule_id === 'SUB_PRODUCT')!;
    const faqSub = admin.submodules.find((s) => s.submodule_id === 'SUB_FAQ')!;

    assert.equal(productSub.features.length, 1);
    assert.equal(productSub.features[0].feature_id, 'FEAT_PRODUCT');
    assert.equal(productSub.counts.total, 2);

    assert.equal(faqSub.features.length, 1);
    assert.equal(faqSub.counts.total, 1);
  });

  it('places a feature directly under its module when no submodule matches', () => {
    const shop = catalogue.modules.find((m) => m.module_id === 'MOD_SHOP')!;
    assert.equal(shop.submodules.length, 0);
    assert.equal(shop.features.length, 1);
    assert.equal(shop.features[0].feature_id, 'FEAT_SHOP');
    assert.equal(shop.counts.total, 1);
  });

  it('records a cross-module relationship without duplicating the feature or its test cases', () => {
    const admin = catalogue.modules.find((m) => m.module_id === 'MOD_ADMIN')!;
    const productEntry = admin.submodules.flatMap((s) => s.features).find((f) => f.feature_id === 'FEAT_PRODUCT')!;

    assert.deepEqual(productEntry.related_module_ids, ['MOD_SHOP']);
    // The relationship is recorded once, not as a second copy of the feature
    // or its test cases anywhere else in the catalogue.
    const allFeatureIds = catalogue.modules.flatMap((m) => [
      ...m.submodules.flatMap((s) => s.features.map((f) => f.feature_id)),
      ...m.features.map((f) => f.feature_id),
    ]);
    assert.equal(allFeatureIds.filter((id) => id === 'FEAT_PRODUCT').length, 1);
  });

  it('gives an empty module a meaningful empty state, not a crash or undefined', () => {
    const empty = catalogue.modules.find((m) => m.module_id === 'MOD_EMPTY')!;
    assert.deepEqual(empty.submodules, []);
    assert.deepEqual(empty.features, []);
    assert.deepEqual(empty.counts, { qualified: 0, needs_review: 0, rejected: 0, duplicate: 0, total: 0 });
    assert.deepEqual(empty.by_scenario_category, {});
    assert.deepEqual(empty.by_discipline, {});
  });

  it('tallies scenario category and discipline independently of each other', () => {
    const admin = catalogue.modules.find((m) => m.module_id === 'MOD_ADMIN')!;
    // TC001: normal-workflow/functional+regression, TC002: negative/functional, TC003: edge-case/ui-ux
    assert.equal(admin.by_scenario_category['normal-workflow'], 1);
    assert.equal(admin.by_scenario_category['negative'], 1);
    assert.equal(admin.by_scenario_category['edge-case'], 1);
    assert.equal(admin.by_discipline['functional'], 2);
    assert.equal(admin.by_discipline['regression'], 1);
    assert.equal(admin.by_discipline['ui-ux'], 1);
  });

  it('never forces a count that is not actually there', () => {
    // MOD_SHOP has one duplicate case and nothing else — it must not report
    // a qualified or needs-review count it does not have.
    const shop = catalogue.modules.find((m) => m.module_id === 'MOD_SHOP')!;
    assert.equal(shop.counts.qualified, 0);
    assert.equal(shop.counts.needs_review, 0);
    assert.equal(shop.counts.rejected, 0);
    assert.equal(shop.counts.duplicate, 1);
  });

  describe('QA review queue', () => {
    const queue = buildQaReviewQueue(qualificationResult, registry, intelligence, validation);

    it('includes only needs-review cases, not qualified, rejected or duplicate ones', () => {
      assert.equal(queue.items.length, 1);
      assert.equal(queue.items[0].test_id, 'TC002');
    });

    it('resolves human-readable feature and module names, not just ids', () => {
      const item = queue.items[0];
      assert.equal(item.feature_name, 'Product Management');
      assert.equal(item.module_name, 'Admin Management');
      assert.equal(item.title, 'Test TC002');
    });

    it('surfaces the most severe reason first', () => {
      assert.deepEqual(queue.items[0].top_reason_codes, ['LOCATOR_UNRESOLVED']);
    });
  });
});
