import type {
  AppModule,
  Feature,
  FeatureCatalogueEntry,
  FunctionalityRegistry,
  ModuleCatalogueEntry,
  ModuleTestCatalogue,
  QaReviewQueue,
  QaReviewQueueItem,
  QualificationCounts,
  QualificationResult,
  SpecValidationResult,
  SubmoduleCatalogueEntry,
  TestCaseCatalogueRow,
  TestCaseQualification,
  TestIntelligenceResult,
  TestSpecification,
} from '../core/types';

/**
 * Module-wise test case organization: Project -> Module -> Submodule ->
 * Feature -> Test Case.
 *
 * The one rule this file exists to enforce: every count here is a sum of
 * records already produced elsewhere, never an independent tally. A module's
 * `qualified` count is the count of its features' `qualified` counts, which
 * is the count of its test cases with `status: 'qualified'`. There is no
 * second code path that could disagree with the qualification artifact about
 * how many cases are qualified — the numbers cannot drift apart because
 * there is only one of them.
 *
 * A test case belongs to exactly one module and, within it, to at most one
 * submodule — never duplicated to make a cross-cutting feature "count twice"
 * for visibility. Where a feature genuinely touches more than one module,
 * that is recorded as `related_module_ids` on the feature, not as a second
 * copy of its test cases.
 */

const PRIORITY_RANK: Record<TestSpecification['priority'], number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

function emptyCounts(): QualificationCounts {
  return { qualified: 0, needs_review: 0, rejected: 0, duplicate: 0, total: 0 };
}

function addCounts(into: QualificationCounts, status: TestCaseQualification['status']): void {
  into.total++;
  if (status === 'qualified') into.qualified++;
  else if (status === 'needs-review') into.needs_review++;
  else if (status === 'rejected') into.rejected++;
  else if (status === 'duplicate') into.duplicate++;
}

function mergeCounts(target: QualificationCounts, source: QualificationCounts): void {
  target.qualified += source.qualified;
  target.needs_review += source.needs_review;
  target.rejected += source.rejected;
  target.duplicate += source.duplicate;
  target.total += source.total;
}

/**
 * Which submodule (if any) each file belongs to, per module.
 *
 * Built once from `AppModule.submodules[].files`, which are already disjoint
 * within a module (Module 03 de-duplicates overlapping file claims when it
 * assembles submodules) — so this is a lookup, not a judgement call.
 */
export function buildFileToSubmodule(modules: AppModule[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const module of modules) {
    for (const submodule of module.submodules) {
      for (const file of submodule.files) map.set(file, submodule.submodule_id);
    }
  }
  return map;
}

/**
 * Resolve which submodule a feature belongs to, from the files its own
 * analysed evidence actually touched — never guessed from its name.
 *
 * A feature can show evidence in more than one submodule's files (a frontend
 * page in one area including a shared component from another); the submodule
 * with the most matching files wins, which is the same "majority evidence"
 * rule Module 03 itself uses when a file could plausibly belong to more than
 * one group.
 */
export function resolveFeatureSubmodule(feature: Feature, fileToSubmodule: Map<string, string>): string | undefined {
  const candidateFiles = [
    ...feature.source_evidence.map((e) => e.file),
    ...feature.implementation.frontend_components,
  ];

  const counts = new Map<string, number>();
  for (const file of candidateFiles) {
    const submoduleId = fileToSubmodule.get(file);
    if (submoduleId) counts.set(submoduleId, (counts.get(submoduleId) ?? 0) + 1);
  }
  if (!counts.size) return undefined;

  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

/** Every specification that was ever a candidate, including ones Module 06's guardrails rejected outright. */
function allSpecifications(intelligence: TestIntelligenceResult, validation: SpecValidationResult): TestSpecification[] {
  return [
    ...validation.approved,
    ...validation.needs_review,
    ...validation.rejected,
    ...intelligence.rejected.map((r) => r.specification),
  ];
}

export function buildModuleTestCatalogue(
  registry: FunctionalityRegistry,
  qualification: QualificationResult,
  intelligence: TestIntelligenceResult,
  validation: SpecValidationResult,
): ModuleTestCatalogue {
  const specByTestId = new Map(allSpecifications(intelligence, validation).map((s) => [s.test_id, s]));
  const qualByTestId = new Map(qualification.qualifications.map((q) => [q.test_id, q]));
  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));

  const qualificationsByFeature = new Map<string, TestCaseQualification[]>();
  for (const q of qualification.qualifications) {
    const list = qualificationsByFeature.get(q.feature_id) ?? [];
    list.push(q);
    qualificationsByFeature.set(q.feature_id, list);
  }

  const fileToSubmodule = buildFileToSubmodule(registry.modules);

  const buildFeatureEntry = (feature: Feature): FeatureCatalogueEntry => {
    const featureQuals = qualificationsByFeature.get(feature.feature_id) ?? [];
    const counts = emptyCounts();

    const testCases: TestCaseCatalogueRow[] = featureQuals.map((q) => {
      addCounts(counts, q.status);
      const spec = specByTestId.get(q.test_id);
      return {
        test_id: q.test_id,
        title: spec?.title ?? q.test_id,
        priority: spec?.priority ?? 'medium',
        status: q.status,
        evidence_classification: q.evidence_classification,
        generation_mode: q.generation.mode,
        script_validation_status: q.script_validation_status,
        scenario_category: spec?.scenario_category ?? 'normal-workflow',
        test_disciplines: spec?.test_disciplines ?? [],
        qa_review_status: q.qa_review.status,
      };
    });

    const relatedModuleIds = [
      ...new Set(
        feature.related_features
          .map((r) => featureById.get(r.feature_id)?.module_id)
          .filter((id): id is string => Boolean(id) && id !== feature.module_id),
      ),
    ];

    return {
      feature_id: feature.feature_id,
      feature_name: feature.name,
      testability: feature.testability,
      related_module_ids: relatedModuleIds,
      counts,
      test_cases: testCases,
    };
  };

  const modules: ModuleCatalogueEntry[] = registry.modules.map((module) => {
    const moduleFeatures = registry.features.filter((f) => f.module_id === module.module_id);

    const submoduleById = new Map<string, SubmoduleCatalogueEntry>();
    for (const submodule of module.submodules) {
      submoduleById.set(submodule.submodule_id, {
        submodule_id: submodule.submodule_id,
        submodule_name: submodule.name,
        counts: emptyCounts(),
        features: [],
      });
    }

    const directFeatures: FeatureCatalogueEntry[] = [];
    const moduleCounts = emptyCounts();
    const byCategory: Record<string, number> = {};
    const byDiscipline: Record<string, number> = {};

    for (const feature of moduleFeatures) {
      const entry = buildFeatureEntry(feature);
      mergeCounts(moduleCounts, entry.counts);

      for (const testCase of entry.test_cases) {
        byCategory[testCase.scenario_category] = (byCategory[testCase.scenario_category] ?? 0) + 1;
        for (const discipline of testCase.test_disciplines) {
          byDiscipline[discipline] = (byDiscipline[discipline] ?? 0) + 1;
        }
      }

      const submoduleId = resolveFeatureSubmodule(feature, fileToSubmodule);
      const submodule = submoduleId ? submoduleById.get(submoduleId) : undefined;

      if (submodule) {
        submodule.features.push(entry);
        mergeCounts(submodule.counts, entry.counts);
      } else {
        directFeatures.push(entry);
      }
    }

    return {
      module_id: module.module_id,
      module_name: module.name,
      confidence: module.confidence,
      group_token: module.group_token,
      counts: moduleCounts,
      by_scenario_category: byCategory,
      by_discipline: byDiscipline,
      submodules: [...submoduleById.values()],
      features: directFeatures,
    };
  });

  const totals = emptyCounts();
  for (const module of modules) mergeCounts(totals, module.counts);

  return { run_id: qualification.run_id, modules, totals };
}

/**
 * The flat, cross-module queue a QA engineer actually works from: every case
 * needing a human look, in one list, prioritised.
 *
 * Deliberately excludes `qualified`, `rejected` and `duplicate` — those have
 * already been decided, automatically, one way or the other. This list is
 * exactly the set where a human decision adds value.
 */
export function buildQaReviewQueue(
  qualification: QualificationResult,
  registry: FunctionalityRegistry,
  intelligence: TestIntelligenceResult,
  validation: SpecValidationResult,
): QaReviewQueue {
  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));
  const moduleById = new Map(registry.modules.map((m) => [m.module_id, m]));
  const specByTestId = new Map(allSpecifications(intelligence, validation).map((s) => [s.test_id, s]));

  const items: QaReviewQueueItem[] = qualification.qualifications
    .filter((q) => q.status === 'needs-review')
    .map((q) => {
      const feature = featureById.get(q.feature_id);
      const module = moduleById.get(q.module_id);
      const spec = specByTestId.get(q.test_id);
      const criticalFirst = [...q.reasons].sort((a, b) => severityRank(b.severity) - severityRank(a.severity));

      return {
        test_id: q.test_id,
        title: spec?.title ?? q.test_id,
        feature_id: q.feature_id,
        feature_name: q.feature_name || feature?.name || q.feature_id,
        module_id: q.module_id,
        module_name: module?.name ?? q.module_id,
        priority: spec?.priority ?? 'medium',
        reason_count: q.reasons.length,
        top_reason_codes: criticalFirst.slice(0, 3).map((r) => r.code),
        qa_review_status: q.qa_review.status,
      };
    })
    // Priority first — a critical case with one reason outranks a low-priority
    // case with three. Reason count only breaks ties within the same priority.
    .sort((a, b) => PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] || b.reason_count - a.reason_count);

  return { run_id: qualification.run_id, items };
}

function severityRank(severity: 'critical' | 'major' | 'minor'): number {
  return severity === 'critical' ? 2 : severity === 'major' ? 1 : 0;
}
