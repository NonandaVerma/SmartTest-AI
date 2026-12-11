import * as fs from 'node:fs';
import * as path from 'node:path';
import { listRuns, RunStore } from '../core/store';
import { qualificationSignature, recordQaDecision as persistQaDecision, withQaDecisions } from '../core/qa-decisions';
import {
  buildFileToSubmodule,
  buildModuleTestCatalogue,
  buildQaReviewQueue,
  resolveFeatureSubmodule,
} from '../m11-packaging/module-catalogue';
import type {
  CodeAnalysisResult,
  Feature,
  FunctionalityRegistry,
  QaDecisionInput,
  QualificationResult,
  RepositoryInventory,
  RunManifest,
  ScriptGenerationResult,
  ScriptValidationResult,
  SpecValidationResult,
  TechnologyRegistry,
  TestIntelligenceResult,
  TestSpecification,
  TraceabilityResult,
} from '../core/types';

/**
 * Read layer for the UI.
 *
 * The pipeline already persists one JSON artifact per stage, so the UI needs
 * no database and no duplicated analysis — it reshapes artifacts for display.
 * That also means the UI can never disagree with the CLI: both read the same
 * bytes.
 *
 * Everything here degrades gracefully. A run that stopped after stage 5 has no
 * scripts, and asking for them returns an empty result rather than throwing —
 * partial runs are normal and the UI must show how far they got.
 */

export interface RunSummaryCard {
  run_id: string;
  application_name: string;
  source_reference: string;
  created_at: string;
  updated_at: string;
  status: 'completed' | 'running' | 'failed' | 'partial';
  failed_stage?: string;
  stages_completed: number;
  stages_total: number;
  /** Present once the registry stage has run. */
  counts?: {
    modules: number;
    features: number;
    tests: number;
    scripts: number;
    exploratory: number;
    /** Split by authoring engine, so a mixed run reports its real composition. */
    llm_authored: number;
    deterministic_authored: number;
  };
  primary_stack: string[];
}

export class RunsReader {
  constructor(private readonly workspaceDir: string) {}

  /** All runs, newest first. */
  list(): RunSummaryCard[] {
    return listRuns(this.workspaceDir).map((manifest) => this.toCard(manifest));
  }

  private toCard(manifest: RunManifest): RunSummaryCard {
    const completed = manifest.stages.filter((s) => s.status === 'completed').length;
    const failed = manifest.stages.find((s) => s.status === 'failed');
    const running = manifest.stages.find((s) => s.status === 'running');

    const status: RunSummaryCard['status'] = failed
      ? 'failed'
      : running
        ? 'running'
        : completed === manifest.stages.length
          ? 'completed'
          : 'partial';

    const card: RunSummaryCard = {
      run_id: manifest.run_id,
      application_name: manifest.application_name,
      source_reference: manifest.source_reference,
      created_at: manifest.created_at,
      updated_at: manifest.updated_at,
      status,
      failed_stage: failed?.stage,
      stages_completed: completed,
      stages_total: manifest.stages.length,
      primary_stack: [],
    };

    // Pull display counts from whatever artifacts exist, without failing when
    // the run stopped early.
    const registry = this.tryRead<FunctionalityRegistry>(manifest.run_id, '05-functionality-registry.json');
    const validation = this.tryRead<SpecValidationResult>(manifest.run_id, '07-spec-validation.json');
    const generation = this.tryRead<ScriptGenerationResult>(manifest.run_id, '08-script-generation.json');
    const technology = this.tryRead<TechnologyRegistry>(manifest.run_id, '02-technology-registry.json');

    if (technology) card.primary_stack = technology.primary_stack;

    if (registry) {
      const specs = validation ? [...validation.approved, ...validation.needs_review] : [];
      card.counts = {
        modules: registry.modules.length,
        features: registry.features.length,
        tests: specs.length,
        scripts: generation?.scripts.length ?? 0,
        exploratory: specs.filter((s) => s.classification === 'exploratory').length,
        llm_authored: specs.filter((s) => (s.generation?.provider ?? 'heuristic') !== 'heuristic').length,
        deterministic_authored: specs.filter((s) => (s.generation?.provider ?? 'heuristic') === 'heuristic').length,
      };
    }

    return card;
  }

  manifest(runId: string): RunManifest | undefined {
    return this.tryReadFile<RunManifest>(path.join(this.runDir(runId), 'run-manifest.json'));
  }

  /** Everything the overview tab needs, in one request. */
  overview(runId: string): unknown {
    const manifest = this.manifest(runId);
    if (!manifest) return undefined;

    const inventory = this.tryRead<RepositoryInventory>(runId, '01-repository-inventory.json');
    const technology = this.tryRead<TechnologyRegistry>(runId, '02-technology-registry.json');
    const registry = this.tryRead<FunctionalityRegistry>(runId, '05-functionality-registry.json');
    const intelligence = this.tryRead<TestIntelligenceResult>(runId, '06-test-intelligence.json');
    const validation = this.tryRead<SpecValidationResult>(runId, '07-spec-validation.json');
    const scriptValidation = this.tryRead<ScriptValidationResult>(runId, '09-script-validation.json');
    const traceability = this.tryRead<TraceabilityResult>(runId, '10-traceability.json');
    const summary = this.tryReadFile<Record<string, unknown>>(
      path.join(this.runDir(runId), 'reports', 'summary.json'),
    );

    const specs = validation ? [...validation.approved, ...validation.needs_review] : [];

    return {
      manifest,
      card: this.toCard(manifest),
      ingestion: inventory
        ? {
            files_scanned: inventory.stats.total_scanned,
            files_skipped: inventory.stats.total_skipped,
            bytes: inventory.stats.total_bytes_scanned,
            by_category: inventory.stats.by_category,
            skipped_by_reason: inventory.stats.skipped_by_reason,
            root: inventory.root_directory,
            commit: inventory.source.commit,
            branch: inventory.source.branch,
          }
        : undefined,
      technology: technology
        ? {
            primary_stack: technology.primary_stack,
            languages: technology.languages,
            findings: technology.findings
              .filter((f) => f.confidence >= 0.6)
              .map((f) => ({
                name: f.name,
                kind: f.kind,
                version: f.version ?? f.version_range,
                scope: f.scope,
                confidence: f.confidence,
                evidence_count: f.evidence.length,
              })),
            external_dependencies: technology.external_dependencies.map((d) => ({
              name: d.name,
              reason: d.reason,
            })),
            unknowns: technology.unknowns,
          }
        : undefined,
      registry: registry
        ? {
            application_name: registry.application_name,
            stats: registry.stats,
            modules: registry.modules.map((m) => ({
              module_id: m.module_id,
              name: m.name,
              technologies: m.technologies,
              frameworks: m.frameworks,
              file_count: m.files.length,
              confidence: m.confidence,
              root_directories: m.root_directories,
              feature_count: registry.features.filter((f) => f.module_id === m.module_id).length,
              submodule_count: m.submodules.length,
            })),
            // Sum of what each module already reports, not a separate count —
            // the two numbers cannot disagree because there is only one of them.
            total_submodules: registry.modules.reduce((total, m) => total + m.submodules.length, 0),
            unknowns: registry.unknowns,
            testability: countBy(registry.features, (f) => f.testability),
          }
        : undefined,
      generation: specs.length
        ? {
            proposed: (intelligence?.specifications.length ?? 0) + (intelligence?.rejected.length ?? 0),
            rejected_by_guardrails: intelligence?.rejected.length ?? 0,
            rejected_by_validation: validation?.rejected.length ?? 0,
            approved: validation?.approved.length ?? 0,
            needs_review: validation?.needs_review.length ?? 0,
            by_category: countBy(specs, (s) => s.scenario_category),
            by_classification: countBy(specs, (s) => s.classification),
            by_generation_mode: countBy(specs, (s) =>
              (s.generation?.provider ?? 'heuristic') === 'heuristic' ? 'deterministic' : 'llm',
            ),
            // A scenario counts under every discipline it performs, so these
            // sum to more than the test total — that is correct, not a bug.
            by_discipline: specs.reduce<Record<string, number>>((acc, spec) => {
              for (const discipline of spec.test_disciplines ?? []) {
                acc[discipline] = (acc[discipline] ?? 0) + 1;
              }
              return acc;
            }, {}),
            unverified_expectations: specs.reduce(
              (total, s) => total + s.expected_results.filter((r) => !r.evidence_backed).length,
              0,
            ),
          }
        : undefined,
      scripts: scriptValidation
        ? {
            approved: scriptValidation.approved_script_ids.length,
            needs_review: scriptValidation.needs_review_script_ids.length,
            rejected: scriptValidation.rejected_script_ids.length,
            issues: countBy(
              scriptValidation.reports.flatMap((r) => r.issues),
              (i) => i.check,
            ),
          }
        : undefined,
      traceability: traceability
        ? {
            summary: traceability.summary,
            disclaimer: traceability.coverage_disclaimer,
            missing_scripts: traceability.missing_scripts,
            partial: traceability.rows.filter((r) => r.mapping === 'partial').length,
          }
        : undefined,
      summary,
      generation_provenance: buildGenerationView(intelligence),
      // The qualification outcome is a separate fact from the spec-validation
      // counts above — `approved` there is M07's own verdict; `qualified` here
      // is Module 09b's, re-derived from gates M07 doesn't apply by itself.
      // Both are shown, never merged, so the two never silently disagree.
      qualification: this.qualifications(runId)?.summary,
      provider_usage: [
        ...(intelligence?.provider_usage ?? []),
        ...(this.tryRead<ScriptGenerationResult>(runId, '08-script-generation.json')?.provider_usage ?? []),
      ],
    };
  }

  /** Features, shaped for the features tab. */
  features(runId: string): unknown[] {
    const registry = this.tryRead<FunctionalityRegistry>(runId, '05-functionality-registry.json');
    if (!registry) return [];

    const validation = this.tryRead<SpecValidationResult>(runId, '07-spec-validation.json');
    const specs = validation ? [...validation.approved, ...validation.needs_review] : [];

    const moduleNames = new Map(registry.modules.map((m) => [m.module_id, m.name]));

    // Submodule resolution is shared with the module catalogue rather than
    // re-derived here: two copies of this rule would drift, and the UI would
    // then group features differently from the catalogue they are counted in.
    const fileToSubmodule = buildFileToSubmodule(registry.modules);
    const submoduleNames = new Map(
      registry.modules.flatMap((m) => m.submodules.map((s) => [s.submodule_id, s.name] as const)),
    );

    return registry.features.map((feature) => {
      const submoduleId = resolveFeatureSubmodule(feature, fileToSubmodule);
      return {
        ...this.shapeFeature(feature),
        module_name: moduleNames.get(feature.module_id) ?? 'Unknown',
        submodule_name: (submoduleId && submoduleNames.get(submoduleId)) || 'Other',
        test_count: specs.filter((s) => s.feature_id === feature.feature_id).length,
      };
    });
  }

  featureDetail(runId: string, featureId: string): unknown {
    const registry = this.tryRead<FunctionalityRegistry>(runId, '05-functionality-registry.json');
    const feature = registry?.features.find((f) => f.feature_id === featureId);
    if (!feature || !registry) return undefined;

    const validation = this.tryRead<SpecValidationResult>(runId, '07-spec-validation.json');
    const specs = validation ? [...validation.approved, ...validation.needs_review] : [];

    return {
      ...this.shapeFeature(feature),
      module_name: registry.modules.find((m) => m.module_id === feature.module_id)?.name,

      ui_elements: feature.ui_elements.map((element) => ({
        kind: element.kind,
        name: element.name,
        label: element.label,
        text: element.text,
        input_type: element.input_type,
        required: element.required,
        max_length: element.max_length,
        locator: element.locator_hints[0]
          ? {
              strategy: element.locator_hints[0].strategy,
              value: element.locator_hints[0].value,
              name: element.locator_hints[0].name,
            }
          : null,
        evidence: shapeEvidence(element.evidence),
      })),

      validations: feature.validations.map((rule) => ({
        rule_id: rule.rule_id,
        kind: rule.kind,
        description: rule.description,
        field: rule.field,
        message: rule.message,
        layer: rule.layer,
        evidence: shapeEvidence(rule.evidence),
      })),

      auth_requirements: feature.auth_requirements.map((check) => ({
        kind: check.kind,
        subject: check.subject,
        evidence: shapeEvidence(check.evidence),
      })),

      endpoints: [
        ...feature.implementation.api_calls.map((c) => ({
          method: c.method,
          path: c.url,
          direction: 'outbound' as const,
          dynamic: c.dynamic,
          evidence: shapeEvidence(c.evidence),
        })),
        ...feature.implementation.routes.map((r) => ({
          method: r.method,
          path: r.path,
          direction: 'route' as const,
          dynamic: r.dynamic,
          evidence: shapeEvidence(r.evidence),
        })),
      ],

      flows: feature.flows.map((flow) => ({
        flow_id: flow.flow_id,
        completeness: flow.completeness,
        cross_technology: flow.cross_technology,
        terminated_reason: flow.terminated_reason,
        steps: flow.steps.map((step) => ({
          layer: step.layer,
          file: step.file,
          symbol: step.symbol,
          description: step.description,
          evidence: step.evidence ? shapeEvidence(step.evidence) : null,
        })),
      })),

      state_models: feature.state_models,
      related_features: feature.related_features.map((link) => ({
        ...link,
        name: registry.features.find((f) => f.feature_id === link.feature_id)?.name,
      })),

      source_evidence: feature.source_evidence.map(shapeEvidence),
      tests: specs
        .filter((s) => s.feature_id === featureId)
        .map((s) => ({ test_id: s.test_id, title: s.title, classification: s.classification })),
    };
  }

  private shapeFeature(feature: Feature) {
    return {
      feature_id: feature.feature_id,
      name: feature.name,
      module_id: feature.module_id,
      category: feature.category,
      description: feature.description,
      testability: feature.testability,
      evidence_status: feature.evidence_status,
      overall_status: feature.overall_status,
      analysis_coverage: feature.analysis_coverage,
      risk_score: feature.risk_score,
      confidence: feature.confidence,
      known_unknowns: feature.known_unknowns,
      counts: {
        ui_elements: feature.ui_elements.length,
        validations: feature.validations.length,
        endpoints: feature.implementation.api_calls.length + feature.implementation.routes.length,
        flows: feature.flows.length,
      },
      entry_points: feature.implementation.entry_points.map((e) => e.path),
      components: feature.implementation.frontend_components,
      database_entities: feature.implementation.database_entities,
      source_files: [...new Set(feature.source_evidence.map((e) => e.file))],
    };
  }

  /** Test specifications, shaped for the tests tab. */
  tests(runId: string): unknown[] {
    const validation = this.tryRead<SpecValidationResult>(runId, '07-spec-validation.json');
    if (!validation) return [];

    const registry = this.tryRead<FunctionalityRegistry>(runId, '05-functionality-registry.json');
    const generation = this.tryRead<ScriptGenerationResult>(runId, '08-script-generation.json');
    const traceability = this.tryRead<TraceabilityResult>(runId, '10-traceability.json');

    const featureNames = new Map(registry?.features.map((f) => [f.feature_id, f.name]) ?? []);

    // Submodule per feature, resolved by the same shared rule the module
    // catalogue uses, so a test's submodule here always agrees with the one
    // shown in the Modules drill-down.
    const submoduleByFeature = new Map<string, string>();
    if (registry) {
      const fileToSubmodule = buildFileToSubmodule(registry.modules);
      const submoduleNames = new Map(
        registry.modules.flatMap((m) => m.submodules.map((sub) => [sub.submodule_id, sub.name] as const)),
      );
      for (const feature of registry.features) {
        const id = resolveFeatureSubmodule(feature, fileToSubmodule);
        submoduleByFeature.set(feature.feature_id, (id && submoduleNames.get(id)) || 'Other');
      }
    }

    const scriptByTest = new Map<string, { path: string; script_id: string }>();

    for (const script of generation?.scripts ?? []) {
      for (const testId of script.test_ids) {
        scriptByTest.set(testId, { path: script.relative_path, script_id: script.script_id });
      }
    }

    const traceByTest = new Map(traceability?.rows.map((r) => [r.test_id, r]) ?? []);
    const qualByTest = new Map((this.qualifications(runId)?.qualifications ?? []).map((q) => [q.test_id, q]));

    const shape = (spec: TestSpecification, reviewFlag: boolean) => ({
      test_id: spec.test_id,
      title: spec.title,
      objective: spec.objective,
      feature_id: spec.feature_id,
      feature_name: featureNames.get(spec.feature_id),
      submodule_name: submoduleByFeature.get(spec.feature_id) ?? 'Other',
      module_id: spec.module_id,
      scenario_category: spec.scenario_category,
      test_disciplines: spec.test_disciplines ?? [],
      classification: spec.classification,
      // Which engine wrote this test case. Surfaced on every view that lists
      // tests, because a QA reading a mixed run otherwise has no way to tell a
      // model-authored case from a deterministic one.
      generation_mode: spec.generation?.provider === 'heuristic' ? 'deterministic' : 'llm',
      generation_provider: spec.generation?.provider ?? 'heuristic',
      generation_model: spec.generation?.model ?? 'deterministic-v1',
      test_type: spec.test_type,
      test_level: spec.test_level,
      priority: spec.priority,
      needs_review: reviewFlag,
      gherkin: spec.gherkin,
      preconditions: spec.preconditions,
      steps: spec.steps,
      expected_results: spec.expected_results,
      test_data: spec.test_data,
      covers_validations: spec.covers_validations,
      unknowns: spec.unknowns,
      open_questions: spec.open_questions ?? [],
      runtime_setup: spec.runtime_setup,
      value_scores: spec.value_scores,
      quality: spec.quality,
      decision: spec.decision,
      generation: spec.generation,
      script: scriptByTest.get(spec.test_id) ?? null,
      traceability: traceByTest.get(spec.test_id) ?? null,
      // Module 09b's verdict — kept as its own object, never merged into
      // `decision` above, since qualification status, M07's status, and
      // script validation status are three separate facts (§12.3).
      qualification: qualByTest.get(spec.test_id) ?? null,
    });

    return [
      ...validation.approved.map((s) => shape(s, false)),
      ...validation.needs_review.map((s) => shape(s, true)),
    ];
  }

  /** Rejected specifications, so the UI can show what was refused and why. */
  rejected(runId: string): unknown[] {
    const intelligence = this.tryRead<TestIntelligenceResult>(runId, '06-test-intelligence.json');
    const validation = this.tryRead<SpecValidationResult>(runId, '07-spec-validation.json');

    const fromGuardrails = (intelligence?.rejected ?? []).map((entry) => ({
      test_id: entry.specification.test_id,
      title: entry.specification.title,
      feature_id: entry.specification.feature_id,
      stage: 'Module 06 guardrails',
      score: entry.specification.quality?.score,
      reasons: entry.reasons.map((r) => ({ check: r.check, severity: r.severity, message: r.message })),
    }));

    const fromValidation = (validation?.rejected ?? []).map((spec) => ({
      test_id: spec.test_id,
      title: spec.title,
      feature_id: spec.feature_id,
      stage: 'Module 07 validation',
      score: spec.decision?.validation_score,
      reasons: (spec.decision?.checks ?? [])
        .filter((c) => !c.passed)
        .map((c) => ({ check: c.check, severity: c.severity, message: c.message })),
    }));

    return [...fromGuardrails, ...fromValidation];
  }

  scripts(runId: string): unknown[] {
    const generation = this.tryRead<ScriptGenerationResult>(runId, '08-script-generation.json');
    if (!generation) return [];

    const scriptValidation = this.tryRead<ScriptValidationResult>(runId, '09-script-validation.json');
    const reports = new Map(scriptValidation?.reports.map((r) => [r.script_id, r]) ?? []);

    const files = [
      ...generation.scripts.map((script) => ({
        script_id: script.script_id,
        relative_path: script.relative_path,
        kind: 'spec' as const,
        test_ids: script.test_ids,
        code: script.code,
        generation: script.generation,
        validation: reports.get(script.script_id) ?? null,
      })),
      ...generation.helpers.map((helper) => ({
        script_id: `helper:${helper.relative_path}`,
        relative_path: helper.relative_path,
        kind: 'helper' as const,
        test_ids: [],
        code: helper.code,
        generation: null,
        validation: null,
      })),
      ...generation.fixtures.map((fixture) => ({
        script_id: `fixture:${fixture.relative_path}`,
        relative_path: fixture.relative_path,
        kind: 'fixture' as const,
        test_ids: [],
        code: fixture.code,
        generation: null,
        validation: null,
      })),
      {
        script_id: 'config',
        relative_path: generation.config.relative_path,
        kind: 'config' as const,
        test_ids: [],
        code: generation.config.code,
        generation: null,
        validation: null,
      },
    ];

    return files.sort((a, b) => a.relative_path.localeCompare(b.relative_path));
  }

  /** Gherkin feature files written into the package. */
  featureFiles(runId: string): Array<{ relative_path: string; content: string }> {
    const dir = path.join(this.runDir(runId), 'playwright-output', 'features');
    if (!fs.existsSync(dir)) return [];

    const files: Array<{ relative_path: string; content: string }> = [];

    const walk = (current: string): void => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const absolute = path.join(current, entry.name);
        if (entry.isDirectory()) walk(absolute);
        else if (entry.name.endsWith('.feature')) {
          files.push({
            relative_path: path.relative(dir, absolute).split(path.sep).join('/'),
            content: fs.readFileSync(absolute, 'utf8'),
          });
        }
      }
    };

    walk(dir);
    return files.sort((a, b) => a.relative_path.localeCompare(b.relative_path));
  }

  traceability(runId: string): TraceabilityResult | undefined {
    return this.tryRead<TraceabilityResult>(runId, '10-traceability.json');
  }

  /**
   * Qualification results, shaped for QA review.
   *
   * Returns `undefined` for a run that stopped before the qualification stage
   * — including every run completed before this stage existed — rather than
   * fabricated zeros. A reader asking "is this qualified?" needs to be able to
   * tell "no cases qualified" from "this was never evaluated".
   */
  qualifications(runId: string): QualificationResult | undefined {
    const result = this.tryRead<QualificationResult>(runId, '09b-qualification.json');
    if (!result) return undefined;
    // The artifact is a snapshot from when the qualification stage last ran;
    // decisions recorded afterward — the normal case, since review happens
    // once generation is already done — only exist in the decision store, so
    // they are overlaid on every read rather than baked in once.
    return withQaDecisions(this.runDir(runId), result);
  }

  /**
   * The Project -> Module -> Submodule -> Feature -> Test Case hierarchy,
   * built live from the same artifacts §4.6's data model describes.
   *
   * Reads stage artifacts directly rather than the packaged report file, so
   * this is available as soon as qualification has run — not only after a
   * full run reaches Module 11.
   */
  moduleCatalogue(runId: string): unknown {
    const registry = this.tryRead<FunctionalityRegistry>(runId, '05-functionality-registry.json');
    const qualification = this.qualifications(runId);
    const intelligence = this.tryRead<TestIntelligenceResult>(runId, '06-test-intelligence.json');
    const validation = this.tryRead<SpecValidationResult>(runId, '07-spec-validation.json');

    if (!registry || !qualification || !intelligence || !validation) return undefined;
    return buildModuleTestCatalogue(registry, qualification, intelligence, validation);
  }

  /** The flat, prioritised QA review queue — every case needing a human decision, across every module. */
  qaReviewQueue(runId: string): unknown {
    const registry = this.tryRead<FunctionalityRegistry>(runId, '05-functionality-registry.json');
    const qualification = this.qualifications(runId);
    const intelligence = this.tryRead<TestIntelligenceResult>(runId, '06-test-intelligence.json');
    const validation = this.tryRead<SpecValidationResult>(runId, '07-spec-validation.json');

    if (!registry || !qualification || !intelligence || !validation) return undefined;
    return buildQaReviewQueue(qualification, registry, intelligence, validation);
  }

  /**
   * Record a QA engineer's decision on one test case.
   *
   * Writes directly to the run's decision store without touching the
   * pipeline — a decision is a human fact layered onto an automated result,
   * never a re-run of the analysis that produced it. `signature` is computed
   * from the current qualification artifact so a later re-analysis that
   * changes the underlying finding can flag this decision stale rather than
   * silently presenting it as still current.
   */
  recordQaDecision(runId: string, testId: string, input: QaDecisionInput): { ok: true } | { ok: false; error: string } {
    const qualification = this.qualifications(runId);
    const record = qualification?.qualifications.find((q) => q.test_id === testId);
    if (!record) {
      return { ok: false, error: `No qualification record for test case "${testId}" in this run.` };
    }

    persistQaDecision(this.runDir(runId), testId, input, qualificationSignature(record));
    return { ok: true };
  }

  coverageGaps(runId: string): unknown {
    const validation = this.tryRead<SpecValidationResult>(runId, '07-spec-validation.json');
    const registry = this.tryRead<FunctionalityRegistry>(runId, '05-functionality-registry.json');
    if (!validation) return { gaps: [] };

    const featureNames = new Map(registry?.features.map((f) => [f.feature_id, f.name]) ?? []);

    return {
      gaps: validation.coverage_gaps.map((gap) => ({
        ...gap,
        feature_name: featureNames.get(gap.feature_id),
      })),
      regeneration_requests: validation.regeneration_requests,
    };
  }

  /** The open questions — the most actionable output the platform produces. */
  questions(runId: string): unknown[] {
    const validation = this.tryRead<SpecValidationResult>(runId, '07-spec-validation.json');
    const registry = this.tryRead<FunctionalityRegistry>(runId, '05-functionality-registry.json');
    if (!validation) return [];

    const featureNames = new Map(registry?.features.map((f) => [f.feature_id, f.name]) ?? []);
    const specs = [...validation.approved, ...validation.needs_review];

    return specs
      .filter((spec) => spec.open_questions?.length || spec.classification === 'exploratory')
      .map((spec) => ({
        test_id: spec.test_id,
        scenario: spec.title,
        category: spec.scenario_category,
        classification: spec.classification,
        feature_id: spec.feature_id,
        feature_name: featureNames.get(spec.feature_id),
        questions: spec.open_questions ?? [],
        unverified: spec.expected_results.filter((r) => !r.evidence_backed).map((r) => r.assertion),
      }));
  }

  /**
   * Read a slice of analysed source, for evidence drill-down.
   *
   * This is the feature that makes "evidence-grounded" tangible rather than a
   * claim: a reviewer clicks a test step and sees the exact lines that justify
   * it. Path traversal is rejected — the UI binds to localhost, but a read
   * endpoint that accepts arbitrary paths is not something to leave lying
   * around regardless.
   */
  sourceExcerpt(
    runId: string,
    file: string,
    lineStart?: number,
    lineEnd?: number,
    context = 6,
  ): { file: string; from: number; to: number; highlight_from?: number; highlight_to?: number; lines: string[] } | { error: string } {
    const inventory = this.tryRead<RepositoryInventory>(runId, '01-repository-inventory.json');
    if (!inventory) return { error: 'This run has no repository inventory.' };

    const root = path.resolve(inventory.root_directory);
    const absolute = path.resolve(root, file);

    if (!absolute.startsWith(root + path.sep) && absolute !== root) {
      return { error: 'Refusing to read outside the analysed repository.' };
    }
    if (!inventory.files.some((f) => f.path === file)) {
      return { error: `"${file}" is not part of this run's inventory.` };
    }
    if (!fs.existsSync(absolute)) {
      return { error: `"${file}" no longer exists on disk. The analysed source may have been moved or cleaned up.` };
    }

    let content: string;
    try {
      content = fs.readFileSync(absolute, 'utf8');
    } catch (error) {
      return { error: `Could not read "${file}": ${(error as Error).message}` };
    }

    const all = content.split(/\r?\n/);

    if (lineStart === undefined) {
      return { file, from: 1, to: Math.min(all.length, 400), lines: all.slice(0, 400) };
    }

    const start = Math.max(1, lineStart - context);
    const end = Math.min(all.length, (lineEnd ?? lineStart) + context);

    return {
      file,
      from: start,
      to: end,
      highlight_from: lineStart,
      highlight_to: lineEnd ?? lineStart,
      lines: all.slice(start - 1, end),
    };
  }

  /** Diagnostics: where extraction was incomplete. */
  diagnostics(runId: string): unknown {
    const analysis = this.tryRead<CodeAnalysisResult>(runId, '04-code-analysis.json');
    const inventory = this.tryRead<RepositoryInventory>(runId, '01-repository-inventory.json');
    if (!analysis) return { files: [], unknowns: [] };

    return {
      stats: analysis.stats,
      files: analysis.files
        .filter((f) => f.diagnostics.length || f.status !== 'ok')
        .map((f) => ({
          file: f.file,
          language: f.language,
          extractor: f.extractor,
          status: f.status,
          diagnostics: f.diagnostics,
        })),
      unresolved_flows: analysis.flows
        .filter((f) => f.completeness !== 'complete')
        .map((f) => ({
          flow_id: f.flow_id,
          entry: f.steps[0]?.file,
          completeness: f.completeness,
          terminated_reason: f.terminated_reason,
        })),
      unknowns: analysis.unknowns,
      skipped: inventory?.skipped.slice(0, 500) ?? [],
      skipped_total: inventory?.skipped.length ?? 0,
    };
  }

  outputDir(runId: string): string {
    return path.join(this.runDir(runId), 'playwright-output');
  }

  exists(runId: string): boolean {
    return fs.existsSync(path.join(this.runDir(runId), 'run-manifest.json'));
  }

  private runDir(runId: string): string {
    // Run ids are generated, but this endpoint takes them from the URL.
    if (!/^run_[A-Za-z0-9._-]+$/.test(runId)) {
      throw new Error(`Invalid run id: ${runId}`);
    }
    return path.resolve(this.workspaceDir, runId);
  }

  private tryRead<T>(runId: string, artifact: string): T | undefined {
    return this.tryReadFile<T>(path.join(this.runDir(runId), 'artifacts', artifact));
  }

  private tryReadFile<T>(file: string): T | undefined {
    if (!fs.existsSync(file)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    } catch {
      return undefined;
    }
  }

  /** Delete a run and everything under it. */
  remove(runId: string): boolean {
    const dir = this.runDir(runId);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
}

function shapeEvidence(evidence: { file: string; symbol?: string; line_start?: number; line_end?: number; type: string; confidence: number; verification: string; note?: string; snippet?: string }) {
  return {
    file: evidence.file,
    symbol: evidence.symbol,
    line_start: evidence.line_start,
    line_end: evidence.line_end,
    type: evidence.type,
    confidence: evidence.confidence,
    verification: evidence.verification,
    note: evidence.note,
    snippet: evidence.snippet,
  };
}

/**
 * Shape the generation report for the overview tab.
 *
 * Counts are derived from the per-feature records rather than carried as
 * separate totals, so the panel cannot drift out of step with the records it
 * is summarising.
 *
 * Returns undefined for runs recorded before generation tracking existed:
 * showing zeros would claim nothing failed, when the truth is that nothing
 * was measured.
 */
function buildGenerationView(intelligence: TestIntelligenceResult | undefined) {
  const generation = intelligence?.generation;
  if (!generation) return undefined;

  const features = generation.features ?? [];
  const generated = features.filter((f) => f.status === 'generated');

  return {
    mode: generation.mode,
    provider: generation.provider,
    model: generation.model,
    silent_fallback_enabled: generation.silent_fallback_enabled,
    summary: {
      features_considered: features.length,
      generated: generated.length,
      blocked: features.filter((f) => f.status === 'blocked').length,
      skipped: features.filter((f) => f.status === 'skipped').length,
      generated_by_llm: generated.filter((f) => f.actual_mode === 'llm').length,
      generated_deterministically: generated.filter((f) => f.actual_mode === 'deterministic').length,
      qa_selected_deterministic: generated.filter((f) => f.qa_selected_fallback).length,
    },
    blocked_features: features
      .filter((f) => f.status === 'blocked')
      .map((f) => ({
        feature_id: f.feature_id,
        feature_name: f.feature_name,
        category: f.failure?.category,
        // Already redacted at the point of capture; not re-derived here.
        message: f.failure?.message,
        guidance: f.failure?.guidance,
        retryable: f.failure?.retryable ?? false,
        permanent: f.failure?.permanent ?? false,
      })),
    skipped_features: features
      .filter((f) => f.status === 'skipped')
      .map((f) => ({ feature_id: f.feature_id, feature_name: f.feature_name })),
  };
}

function countBy<T>(items: T[], select: (item: T) => string): Record<string, number> {
  return items.reduce<Record<string, number>>((acc, item) => {
    const key = select(item);
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
}

export { RunStore };
