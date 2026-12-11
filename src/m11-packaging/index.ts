import type { Logger } from '../core/logger';
import type { RunStore } from '../core/store';
import type {
  CodeAnalysisResult,
  FunctionalityRegistry,
  GeneratedScript,
  QualificationResult,
  RepositoryInventory,
  ScriptGenerationResult,
  ScriptValidationResult,
  SecurityReport,
  SpecValidationResult,
  TechnologyRegistry,
  TestIntelligenceResult,
  TraceabilityResult,
} from '../core/types';
import { slugify } from '../core/ids';
import { renderFeatureFile } from '../m06-test-intelligence/gherkin';
import { buildReadme } from '../m08-script-generation';
import { buildHtmlReport } from './html-report';
import { buildModuleTestCatalogue, buildQaReviewQueue } from './module-catalogue';

/**
 * MODULE 11 - Final Test Package & Reporting
 *
 * Assembles the deliverable: an independently usable Playwright package plus
 * the reports that explain how it came to exist.
 *
 * The reports are not an afterthought. A generated test suite that nobody can
 * interrogate is a liability - the first time one fails, the team has no way to
 * tell whether the application broke or the generator was wrong. So every test
 * ships with its source evidence, its accept/reject rationale, and an explicit
 * record of what was NOT verified.
 */

export interface PackagingOptions {
  store: RunStore;
  inventory: RepositoryInventory;
  technology: TechnologyRegistry;
  analysis: CodeAnalysisResult;
  registry: FunctionalityRegistry;
  intelligence: TestIntelligenceResult;
  validation: SpecValidationResult;
  generation: ScriptGenerationResult;
  scripts: GeneratedScript[];
  scriptValidation: ScriptValidationResult;
  qualification: QualificationResult;
  traceability: TraceabilityResult;
  security: SecurityReport;
  logger: Logger;
  runId: string;
}

export interface PackageSummary {
  run_id: string;
  application_name: string;
  generated_at: string;
  output_directory: string;
  phase: 1;
  counts: {
    files_scanned: number;
    files_skipped: number;
    modules: number;
    features: number;
    specifications_generated: number;
    specifications_rejected: number;
    specifications_approved: number;
    scripts_generated: number;
    scripts_approved: number;
    scripts_needing_review: number;
    tests_delivered: number;
  };
  files_written: string[];
  /** What a consumer must do before these tests can run. */
  prerequisites: string[];
  /** What Phase 1 did not and could not establish. */
  limitations: string[];
}

export function runPackaging(options: PackagingOptions): PackageSummary {
  const {
    store,
    inventory,
    technology,
    analysis,
    registry,
    intelligence,
    validation,
    generation,
    scripts,
    scriptValidation,
    qualification,
    traceability,
    security,
    logger,
    runId,
  } = options;

  const filesWritten: string[] = [];
  const write = (relativePath: string, content: string): void => {
    store.writeOutputFile(relativePath, content);
    filesWritten.push(relativePath);
  };

  // --- Only ship scripts that are usable ----------------------------------
  // A rejected script (unparseable or unsafe) in the package would mean the
  // suite does not even start. Scripts needing review DO ship, flagged, because
  // a human with application knowledge can finish them.
  const rejected = new Set(scriptValidation.rejected_script_ids);
  const shippable = scripts.filter((s) => !rejected.has(s.script_id));

  for (const script of shippable) {
    write(script.relative_path, script.code);
  }

  write(generation.config.relative_path, generation.config.code);
  write(generation.package_manifest.relative_path, generation.package_manifest.code);

  for (const helper of generation.helpers) write(helper.relative_path, helper.code);
  for (const fixture of generation.fixtures) write(fixture.relative_path, fixture.code);

  const needsAuth = shippable.some((s) => s.helpers_used.includes('ensureAuthenticated'));

  write(
    'README.md',
    buildReadme({
      applicationName: registry.application_name,
      specCount: traceability.summary.specs_approved,
      scriptCount: shippable.length,
      needsAuth,
      baseUrl: undefined,
    }),
  );

  // --- Gherkin feature files ----------------------------------------------
  // Shipped as a first-class artifact, not a byproduct. These are what a QA
  // lead or product owner can actually review, and reviewing them is how the
  // platform's unverified expectations get resolved by someone who knows the
  // application. Every unestablished outcome is marked inline.
  for (const [relativePath, content] of buildFeatureFiles(validation, registry)) {
    write(relativePath, content);
  }

  // --- Reports shipped inside the package ---------------------------------
  write('reports/test-cases.json', JSON.stringify(buildTestCaseCatalogue(validation, registry), null, 2));
  write('reports/open-questions.json', JSON.stringify(buildOpenQuestionsReport(validation, registry), null, 2));
  write('reports/validation-report.json', JSON.stringify(buildValidationReport(intelligence, validation, scriptValidation), null, 2));
  write('reports/traceability-report.json', JSON.stringify(traceability, null, 2));
  write('reports/coverage-gaps.json', JSON.stringify(buildCoverageGapReport(validation, registry), null, 2));
  write('reports/evidence-index.json', JSON.stringify(buildEvidenceIndex(registry), null, 2));
  write('reports/generation-report.json', JSON.stringify(buildGenerationReport(intelligence, scripts), null, 2));
  write(
    'reports/module-test-catalogue.json',
    JSON.stringify(buildModuleTestCatalogue(registry, qualification, intelligence, validation), null, 2),
  );
  write(
    'reports/qa-review-queue.json',
    JSON.stringify(buildQaReviewQueue(qualification, registry, intelligence, validation), null, 2),
  );

  write('.gitignore', ['node_modules/', 'playwright-report/', 'test-results/', 'reports/results.json', ''].join('\n'));

  // --- Run-level reports, kept outside the deliverable --------------------
  store.writeReport('security-report.json', JSON.stringify(security, null, 2));
  store.writeReport('repository-manifest.json', JSON.stringify(buildRepositoryManifest(inventory), null, 2));
  store.writeReport('technology-report.json', JSON.stringify(technology, null, 2));
  store.writeReport('analysis-diagnostics.json', JSON.stringify(buildDiagnosticsReport(analysis), null, 2));

  const summary = buildSummary({
    runId,
    registry,
    inventory,
    intelligence,
    validation,
    scripts: shippable,
    scriptValidation,
    traceability,
    outputDirectory: store.outputDir,
    filesWritten,
    needsAuth,
    security,
  });

  store.writeReport('summary.html', buildHtmlReport({ summary, registry, validation, traceability, scriptValidation, intelligence, technology, analysis }));
  store.writeReport('summary.json', JSON.stringify(summary, null, 2));

  logger.success(`Wrote ${filesWritten.length} file(s) to ${store.outputDir}`);
  if (rejected.size) {
    logger.warn(`${rejected.size} script(s) were withheld from the package because they failed static validation.`);
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Report builders
// ---------------------------------------------------------------------------

/**
 * Render one .feature file per application feature.
 *
 * Grouped by feature rather than by category so a reviewer reads everything
 * about "Create Employee" in one place, which is how someone with application
 * knowledge actually works through a suite.
 */
function buildFeatureFiles(
  validation: SpecValidationResult,
  registry: FunctionalityRegistry,
): Array<[string, string]> {
  const specs = [...validation.approved, ...validation.needs_review];
  const files: Array<[string, string]> = [];

  const byFeature = new Map<string, typeof specs>();
  for (const spec of specs) {
    const list = byFeature.get(spec.feature_id) ?? [];
    list.push(spec);
    byFeature.set(spec.feature_id, list);
  }

  for (const [featureId, featureSpecs] of byFeature) {
    const feature = registry.features.find((f) => f.feature_id === featureId);
    if (!feature) continue;

    const module = registry.modules.find((m) => m.module_id === feature.module_id);
    const moduleSlug = slugify(module?.name ?? 'general');
    const featureSlug = slugify(feature.name);

    const exploratory = featureSpecs.filter((s) => s.classification === 'exploratory').length;

    const description = [
      feature.description,
      '',
      `Module: ${module?.name ?? 'unknown'}`,
      `Evidence status: ${feature.evidence_status}`,
      `Source: ${[...new Set(feature.source_evidence.map((e) => e.file))].slice(0, 4).join(', ')}`,
      '',
      'Steps marked [NOT ESTABLISHED] describe outcomes static analysis could not',
      'confirm. They are recorded as questions, not requirements, and the generated',
      'Playwright tests do not assert them.',
      ...(exploratory
        ? ['', `${exploratory} scenario(s) below are exploratory: they investigate behaviour rather than verify it.`]
        : []),
    ];

    const content = renderFeatureFile(
      feature.name,
      description,
      featureSpecs.map((spec) => spec.gherkin),
    );

    files.push([`features/${moduleSlug}/${featureSlug}.feature`, content]);
  }

  return files;
}

/**
 * The questions this run could not answer.
 *
 * Arguably the most actionable artifact the platform produces: each entry is a
 * specific, answerable question about application behaviour that static
 * analysis could not settle. Answering one converts an exploratory scenario
 * into a real regression test.
 */
function buildOpenQuestionsReport(validation: SpecValidationResult, registry: FunctionalityRegistry) {
  const specs = [...validation.approved, ...validation.needs_review];
  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));

  const questions = specs
    .filter((spec) => spec.open_questions?.length || spec.classification === 'exploratory')
    .map((spec) => {
      const feature = featureById.get(spec.feature_id);
      return {
        test_id: spec.test_id,
        scenario: spec.title,
        category: spec.scenario_category,
        classification: spec.classification,
        feature: { feature_id: spec.feature_id, name: feature?.name, module_id: spec.module_id },
        questions: spec.open_questions ?? [],
        unverified_expectations: spec.expected_results
          .filter((r) => !r.evidence_backed)
          .map((r) => r.assertion),
        why_it_matters: spec.objective,
      };
    });

  return {
    generated_at: new Date().toISOString(),
    description:
      'Situations the analysis established are reachable, whose outcome it could not determine. ' +
      'Each is a specific question about application behaviour. Answering one lets the corresponding ' +
      'exploratory scenario become a real regression test.',
    total: questions.length,
    by_category: questions.reduce<Record<string, number>>((acc, q) => {
      acc[q.category] = (acc[q.category] ?? 0) + 1;
      return acc;
    }, {}),
    items: questions,
  };
}

/**
 * The test case catalogue: every delivered test with its provenance.
 * This is what lets a reviewer answer "why does this test exist and what does
 * it actually check" without reading the generator's source.
 */
function buildTestCaseCatalogue(validation: SpecValidationResult, registry: FunctionalityRegistry) {
  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));

  const render = (spec: SpecValidationResult['approved'][number], reviewFlag: boolean) => {
    const feature = featureById.get(spec.feature_id);

    return {
      test_id: spec.test_id,
      title: spec.title,
      objective: spec.objective,
      feature: {
        feature_id: spec.feature_id,
        name: feature?.name,
        module_id: spec.module_id,
        testability: feature?.testability,
      },
      classification: {
        test_type: spec.test_type,
        test_level: spec.test_level,
        priority: spec.priority,
      },
      preconditions: spec.preconditions,
      steps: spec.steps.map((step) => ({
        order: step.order,
        action: step.action,
        target: step.target,
        value: step.value,
        description: step.description,
      })),
      expected_results: spec.expected_results.map((result) => ({
        assertion: result.assertion,
        observable: result.observable,
        evidence_backed: result.evidence_backed,
        // Spelled out so nobody has to infer what the boolean means.
        note: result.evidence_backed
          ? 'Supported by implementation evidence; asserted in the generated test.'
          : 'NOT established by static analysis; recorded as an annotation, not asserted.',
      })),
      covers_validations: spec.covers_validations.map((ruleId) => {
        const rule = feature?.validations.find((v) => v.rule_id === ruleId);
        return {
          rule_id: ruleId,
          description: rule?.description,
          source: rule ? `${rule.evidence.file}${rule.evidence.line_start ? `:${rule.evidence.line_start}` : ''}` : undefined,
        };
      }),
      not_verified: spec.unknowns,
      source_evidence: (feature?.source_evidence ?? []).slice(0, 8).map((e) => ({
        file: e.file,
        symbol: e.symbol,
        lines: e.line_start ? `${e.line_start}${e.line_end && e.line_end !== e.line_start ? `-${e.line_end}` : ''}` : undefined,
        verification: e.verification,
      })),
      decision: spec.decision
        ? {
            status: spec.decision.status,
            score: spec.decision.validation_score,
            rationale: spec.decision.rationale,
          }
        : undefined,
      requires_manual_review: reviewFlag,
      generated_by: `${spec.generation.provider}/${spec.generation.model}`,
    };
  };

  return {
    generated_at: new Date().toISOString(),
    application: registry.application_name,
    total: validation.approved.length + validation.needs_review.length,
    test_cases: [
      ...validation.approved.map((spec) => render(spec, false)),
      ...validation.needs_review.map((spec) => render(spec, true)),
    ],
  };
}

/** Why each test was accepted or rejected, at both validation stages. */
function buildValidationReport(
  intelligence: TestIntelligenceResult,
  validation: SpecValidationResult,
  scriptValidation: ScriptValidationResult,
) {
  return {
    generated_at: new Date().toISOString(),

    generation_guardrails: {
      description:
        'Deterministic checks applied by Module 06 immediately after scenario generation. ' +
        'A critical failure rejects a scenario regardless of its weighted score.',
      rejected: intelligence.rejected.map((entry) => ({
        test_id: entry.specification.test_id,
        title: entry.specification.title,
        feature_id: entry.specification.feature_id,
        score: entry.specification.quality?.score,
        reasons: entry.reasons.map((r) => ({ check: r.check, severity: r.severity, message: r.message })),
      })),
      accepted_count: intelligence.specifications.length,
    },

    specification_validation: {
      description:
        'Independent re-validation by Module 07 against the Application Functionality Registry. ' +
        'This stage does not trust Module 06 conclusions and re-derives every claim.',
      approved: validation.approved.map((spec) => ({
        test_id: spec.test_id,
        title: spec.title,
        score: spec.decision?.validation_score,
        rationale: spec.decision?.rationale,
      })),
      needs_review: validation.needs_review.map((spec) => ({
        test_id: spec.test_id,
        title: spec.title,
        score: spec.decision?.validation_score,
        rationale: spec.decision?.rationale,
        failed_checks: spec.decision?.checks.filter((c) => !c.passed),
      })),
      rejected: validation.rejected.map((spec) => ({
        test_id: spec.test_id,
        title: spec.title,
        status: spec.decision?.status,
        rationale: spec.decision?.rationale,
        failed_checks: spec.decision?.checks.filter((c) => !c.passed),
      })),
      duplicates: validation.duplicates,
    },

    script_validation: {
      description:
        'Static validation by Module 09 of whether the generated code correctly implements its approved specification. ' +
        'No script was executed.',
      reports: scriptValidation.reports.map((report) => ({
        script_id: report.script_id,
        status: report.status,
        attempts: report.attempts,
        issues: report.issues.map((issue) => ({
          check: issue.check,
          severity: issue.severity,
          message: issue.message,
          line: issue.line,
          test_id: issue.test_id,
        })),
        limitations: report.limitations,
      })),
    },

    regeneration_requests: validation.regeneration_requests,
  };
}

/**
 * How this run's content was produced, and what stopped it being produced.
 *
 * Exists because "85 of 91 specifications were model-authored" was a figure
 * nobody could check. The counts here are derived from the per-feature records
 * rather than restated, and blocked features are listed explicitly so a reader
 * can see what the run did *not* cover as easily as what it did.
 */
function buildGenerationReport(intelligence: TestIntelligenceResult, scripts: GeneratedScript[]) {
  const generation = intelligence.generation;
  const features = generation?.features ?? [];

  const byStatus = (status: string) => features.filter((f) => f.status === status);
  const blocked = byStatus('blocked');
  const skipped = byStatus('skipped');
  const generated = byStatus('generated');

  // Script provenance is independent of scenario provenance: a run can author
  // scenarios with a model and still emit every script deterministically.
  const scriptProvenance = scripts.reduce<Record<string, number>>((acc, script) => {
    const key = `${script.generation.provider}/${script.generation.model}`;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

  return {
    run_id: intelligence.run_id,
    mode: generation?.mode ?? 'deterministic',
    provider: generation?.provider ?? 'heuristic',
    model: generation?.model ?? 'deterministic-v1',
    silent_fallback_enabled: generation?.silent_fallback_enabled ?? false,

    summary: {
      features_considered: features.length,
      generated: generated.length,
      blocked: blocked.length,
      skipped: skipped.length,
      // Separated deliberately: a deterministic specification in an LLM run is
      // only legitimate if a person asked for it.
      generated_by_llm: generated.filter((f) => f.actual_mode === 'llm').length,
      generated_deterministically: generated.filter((f) => f.actual_mode === 'deterministic').length,
      qa_selected_deterministic: generated.filter((f) => f.qa_selected_fallback).length,
    },

    scenario_failures_by_category: (generation?.failures ?? []).reduce<Record<string, number>>((acc, failure) => {
      acc[failure.category] = (acc[failure.category] ?? 0) + 1;
      return acc;
    }, {}),

    script_provenance: scriptProvenance,

    blocked_features: blocked.map((record) => ({
      feature_id: record.feature_id,
      feature_name: record.feature_name,
      category: record.failure?.category,
      message: record.failure?.message,
      guidance: record.failure?.guidance,
      retryable: record.failure?.retryable ?? false,
      permanent: record.failure?.permanent ?? false,
    })),

    skipped_features: skipped.map((record) => ({
      feature_id: record.feature_id,
      feature_name: record.feature_name,
    })),

    features,
    failures: generation?.failures ?? [],
  };
}

function buildCoverageGapReport(validation: SpecValidationResult, registry: FunctionalityRegistry) {
  const featureById = new Map(registry.features.map((f) => [f.feature_id, f]));

  return {
    generated_at: new Date().toISOString(),
    description:
      'Behaviours discovered in the application source that have no corresponding test. ' +
      'A gap marked not actionable could not be covered with the evidence available — ' +
      'no test was invented to close it.',
    gaps: validation.coverage_gaps.map((gap) => {
      const feature = featureById.get(gap.feature_id);
      return {
        gap_id: gap.gap_id,
        kind: gap.kind,
        behavior: gap.behavior,
        feature: { feature_id: gap.feature_id, name: feature?.name, module_id: feature?.module_id },
        actionable: gap.actionable,
        reason_if_not_actionable: gap.reason_if_not_actionable,
      };
    }),
    summary: {
      total: validation.coverage_gaps.length,
      actionable: validation.coverage_gaps.filter((g) => g.actionable).length,
      not_actionable: validation.coverage_gaps.filter((g) => !g.actionable).length,
      by_kind: validation.coverage_gaps.reduce<Record<string, number>>((acc, gap) => {
        acc[gap.kind] = (acc[gap.kind] ?? 0) + 1;
        return acc;
      }, {}),
    },
  };
}

/** Flat index mapping every feature to the source that proves it exists. */
function buildEvidenceIndex(registry: FunctionalityRegistry) {
  return {
    generated_at: new Date().toISOString(),
    application: registry.application_name,
    features: registry.features.map((feature) => ({
      feature_id: feature.feature_id,
      name: feature.name,
      module_id: feature.module_id,
      category: feature.category,
      testability: feature.testability,
      evidence_status: feature.evidence_status,
      analysis_coverage: feature.analysis_coverage,
      implementation: {
        components: feature.implementation.frontend_components,
        entry_points: feature.implementation.entry_points.map((e) => e.path),
        endpoints: [
          ...feature.implementation.api_calls.map((c) => `${c.method} ${c.url}`),
          ...feature.implementation.routes.map((r) => `${r.method} ${r.path}`),
        ],
        controllers: feature.implementation.backend_controllers,
        services: feature.implementation.services,
        database_entities: feature.implementation.database_entities,
      },
      validations: feature.validations.map((v) => ({
        rule_id: v.rule_id,
        kind: v.kind,
        description: v.description,
        field: v.field,
        layer: v.layer,
        source: `${v.evidence.file}${v.evidence.line_start ? `:${v.evidence.line_start}` : ''}`,
        verification: v.evidence.verification,
      })),
      known_unknowns: feature.known_unknowns.map((u) => ({ subject: u.subject, reason: u.reason })),
      source_files: [...new Set(feature.source_evidence.map((e) => e.file))],
    })),
  };
}

/** The scanned/skipped manifest Module 01 is required to produce. */
function buildRepositoryManifest(inventory: RepositoryInventory) {
  return {
    generated_at: new Date().toISOString(),
    source: inventory.source,
    root_directory: inventory.root_directory,
    stats: inventory.stats,
    scanned: inventory.files.map((f) => ({
      path: f.path,
      language: f.language,
      category: f.category,
      lines: f.lines,
      size: f.size,
      contains_secrets: f.contains_secrets ?? false,
    })),
    skipped: inventory.skipped,
    configuration_files: inventory.configuration_files,
  };
}

function buildDiagnosticsReport(analysis: CodeAnalysisResult) {
  const withDiagnostics = analysis.files.filter((f) => f.diagnostics.length || f.status !== 'ok');

  return {
    generated_at: new Date().toISOString(),
    description:
      'Files where extraction was incomplete. These represent application behaviour the platform may not know about.',
    stats: analysis.stats,
    files: withDiagnostics.map((file) => ({
      file: file.file,
      language: file.language,
      extractor: file.extractor,
      status: file.status,
      diagnostics: file.diagnostics,
    })),
    unresolved_flows: analysis.flows
      .filter((f) => f.completeness !== 'complete')
      .map((flow) => ({
        flow_id: flow.flow_id,
        entry: flow.steps[0]?.file,
        completeness: flow.completeness,
        terminated_reason: flow.terminated_reason,
        steps: flow.steps.map((s) => `${s.layer}: ${s.description}`),
      })),
    unknowns: analysis.unknowns,
  };
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

function buildSummary(input: {
  runId: string;
  registry: FunctionalityRegistry;
  inventory: RepositoryInventory;
  intelligence: TestIntelligenceResult;
  validation: SpecValidationResult;
  scripts: GeneratedScript[];
  scriptValidation: ScriptValidationResult;
  traceability: TraceabilityResult;
  outputDirectory: string;
  filesWritten: string[];
  needsAuth: boolean;
  security: SecurityReport;
}): PackageSummary {
  const prerequisites: string[] = [
    'Install dependencies: npm install && npx playwright install --with-deps chromium',
    'Set PLAYWRIGHT_BASE_URL to a development or staging instance of the application.',
  ];

  if (input.needsAuth) {
    prerequisites.push('Set TEST_USERNAME and TEST_PASSWORD, and complete helpers/auth.js if it is marked incomplete.');
  }

  const unresolvedScripts = input.scripts.filter((s) => /UNRESOLVED TARGET/.test(s.code));
  if (unresolvedScripts.length) {
    prerequisites.push(
      `Complete ${unresolvedScripts.length} script(s) containing UNRESOLVED TARGET markers: ` +
        unresolvedScripts.map((s) => s.relative_path).join(', '),
    );
  }

  if (input.scriptValidation.needs_review_script_ids.length) {
    prerequisites.push(
      `Review ${input.scriptValidation.needs_review_script_ids.length} script(s) flagged by static validation ` +
        '(see reports/validation-report.json).',
    );
  }

  const limitations: string[] = [
    'No test in this package has ever been executed. Treat the first run as a verification pass.',
    'Locators were derived from source and may not resolve at runtime due to conditional rendering.',
    input.traceability.coverage_disclaimer,
  ];

  const partiallyAnalyzed = input.registry.features.filter((f) => f.overall_status !== 'fully_analyzed').length;
  if (partiallyAnalyzed) {
    limitations.push(
      `${partiallyAnalyzed} of ${input.registry.features.length} feature(s) were only partially analysed; ` +
        'their server-side or persistence behaviour is not established and is not asserted.',
    );
  }

  const externalDependencies = input.registry.api_bindings.filter((b) => b.resolution === 'unresolved-external').length;
  if (externalDependencies) {
    limitations.push(
      `${externalDependencies} API call(s) target services outside this repository; their behaviour is unknown.`,
    );
  }

  if (input.security.secrets.length) {
    limitations.push(
      `${input.security.secrets.length} potential secret(s) were detected and redacted during analysis ` +
        '(see reports/security-report.json).',
    );
  }

  return {
    run_id: input.runId,
    application_name: input.registry.application_name,
    generated_at: new Date().toISOString(),
    output_directory: input.outputDirectory,
    phase: 1,
    counts: {
      files_scanned: input.inventory.stats.total_scanned,
      files_skipped: input.inventory.stats.total_skipped,
      modules: input.registry.modules.length,
      features: input.registry.features.length,
      specifications_generated: input.intelligence.specifications.length + input.intelligence.rejected.length,
      specifications_rejected: input.intelligence.rejected.length + input.validation.rejected.length,
      specifications_approved: input.validation.approved.length + input.validation.needs_review.length,
      scripts_generated: input.scripts.length,
      scripts_approved: input.scriptValidation.approved_script_ids.length,
      scripts_needing_review: input.scriptValidation.needs_review_script_ids.length,
      tests_delivered: input.traceability.summary.specs_mapped,
    },
    files_written: input.filesWritten.sort(),
    prerequisites,
    limitations,
  };
}

export { buildHtmlReport } from './html-report';
