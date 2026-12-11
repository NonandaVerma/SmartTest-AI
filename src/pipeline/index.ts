import * as path from 'node:path';
import type { PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import { RunStore, STAGE_ORDER, STAGE_TITLES } from '../core/store';
import { runId as newRunId } from '../core/ids';
import type {
  CodeAnalysisResult,
  FunctionalityRegistry,
  ModuleInventory,
  QualificationResult,
  RepositoryInventory,
  ScriptGenerationResult,
  ScriptValidationResult,
  SpecValidationResult,
  StageName,
  TechnologyRegistry,
  TestIntelligenceResult,
  TraceabilityResult,
} from '../core/types';
import { createFileReader, runIngestion, type Credential, type RepoFileReader } from '../m01-ingestion';
import { runTechnologyDetection } from '../m02-technology';
import { runModuleIdentification } from '../m03-modules';
import { runCodeAnalysis, type ApiBinding } from '../m04-analysis';
import { runFunctionalityRegistry } from '../m05-registry';
import { runTestIntelligence } from '../m06-test-intelligence';
import { runSpecValidation } from '../m07-spec-validation';
import { runScriptGeneration } from '../m08-script-generation';
import { runScriptValidation } from '../m09-script-validation';
import { runQualification } from '../m09b-qualification';
import { runTraceability } from '../m10-traceability';
import { runPackaging, type PackageSummary } from '../m11-packaging';
import { SecurityContext } from '../m12-security/audit';
import { createLlmClient } from '../llm';

/**
 * Pipeline orchestrator.
 *
 * Runs the eleven Phase 1 stages in order, persisting one artifact per stage.
 * Three properties the design depends on:
 *
 *  - Resumability. Analysing a large enterprise repository is expensive, and a
 *    failure in Module 08 should not force a re-parse of 40,000 files. Each
 *    stage reads its predecessor's artifact from disk, so `--resume` can pick
 *    up anywhere.
 *  - Honest failure. A stage that fails marks itself failed in the manifest and
 *    stops the run. The pipeline never produces a package from partial state
 *    and calls it complete.
 *  - Degradation, not collapse. Where a stage can produce a weaker but valid
 *    result (no LLM available, a file that will not parse), it does so and
 *    records why — rather than failing the whole run.
 */

export interface PipelineOptions {
  /** Repository URL, archive path or directory. */
  source?: string;
  config: PlatformConfig;
  logger: Logger;
  /** Resume an existing run by id. */
  resumeRunId?: string;
  /** Stop after this stage. */
  until?: StageName;
  /** Force re-execution from this stage even if artifacts exist. */
  from?: StageName;
  branch?: string;
  tokenEnv?: string;
  /** A credential submitted directly (UI path), rather than via an env var. */
  credential?: Credential;
  /** File path -> module name overrides for Module 03. */
  moduleOverrides?: Record<string, string>;
  /** Use the LLM for Playwright code generation (Module 08). */
  useLlmForCode?: boolean;
  /**
   * Aborts the run between stages.
   *
   * Checked at stage boundaries rather than inside a stage, because a stage
   * writes one artifact and a half-written artifact is worse than a run that
   * takes a few seconds longer to notice it was stopped. Work already
   * finished is kept, so a stopped run can be resumed.
   */
  signal?: AbortSignal;
}

/** Raised when a run is stopped deliberately, so it is not reported as a crash. */
export class PipelineStoppedError extends Error {
  constructor(readonly completedStage?: string) {
    super('The run was stopped.');
    this.name = 'PipelineStoppedError';
  }
}

export interface PipelineResult {
  runId: string;
  store: RunStore;
  summary?: PackageSummary;
  completedStages: StageName[];
  skippedStages: StageName[];
}

export async function runPipeline(options: PipelineOptions): Promise<PipelineResult> {
  const { config, logger } = options;

  const runId = options.resumeRunId ?? newRunId();
  const isResume = Boolean(options.resumeRunId);

  const store = new RunStore(runId, config.workspaceDir, {
    sourceReference: options.source ?? '',
    configSnapshot: snapshotConfig(config),
  });

  if (!isResume && !options.source) {
    throw new Error('A source repository is required. Pass a git URL, a .zip path, or a directory.');
  }

  logger.info(`Run ${runId}${isResume ? ' (resumed)' : ''} → ${store.runDir}`);

  const security = new SecurityContext(runId, config);
  security.audit('run.started', runId, { resumed: isResume, source: options.source });

  const llm = createLlmClient(config, logger);

  const stages = resolveStagePlan(options);
  const completed: StageName[] = [];
  const skipped: StageName[] = [];

  // Shared state threaded between stages. Populated either by running a stage
  // or by reading its persisted artifact when resuming.
  const state: PipelineState = { store, config, logger, security, llm, runId, signal: options.signal };

  let summary: PackageSummary | undefined;

  let lastCompletedStage: StageName | undefined;

  for (const [index, stage] of stages.entries()) {
    // Between stages, never mid-stage: an artifact is written whole or not at
    // all, and everything finished so far stays on disk for a resume.
    if (options.signal?.aborted) {
      logger.warn(`Stopped before "${STAGE_TITLES[stage]}". Completed work has been kept and can be resumed.`);
      throw new PipelineStoppedError(lastCompletedStage);
    }

    const stageNumber = STAGE_ORDER.indexOf(stage) + 1;

    // Reuse a completed artifact unless the user asked to re-run from here.
    if (shouldReuse(stage, store, options)) {
      logger.stage(stageNumber, STAGE_ORDER.length, `${STAGE_TITLES[stage]} (reusing artifact)`);
      await loadStageArtifact(stage, state);
      skipped.push(stage);
      continue;
    }

    logger.stage(stageNumber, STAGE_ORDER.length, STAGE_TITLES[stage]);
    store.startStage(stage);

    try {
      const result = await executeStage(stage, state, options);
      store.completeStage(stage, result);
      completed.push(stage);

      if (stage === 'packaging') summary = state.summary;
    } catch (error) {
      store.failStage(stage, error);
      security.audit('stage.failed', stage, { error: (error as Error).message });

      logger.error(`Stage "${STAGE_TITLES[stage]}" failed: ${(error as Error).message}`);
      if ((error as Error).stack && config.workspaceDir) {
        logger.debug('Stack trace', (error as Error).stack);
      }

      // Persist what we have so the run is still inspectable and resumable.
      store.writeReport('security-report.json', JSON.stringify(security.buildReport(), null, 2));
      throw error;
    }

    void index;
  }

  security.audit('run.completed', runId, {
    stages_completed: completed.length,
    stages_reused: skipped.length,
  });

  // Written here too, so a run that stopped early via --until still has it.
  store.writeReport('security-report.json', JSON.stringify(security.buildReport(), null, 2));

  return { runId, store, summary, completedStages: completed, skippedStages: skipped };
}

// ---------------------------------------------------------------------------
// Stage execution
// ---------------------------------------------------------------------------

interface PipelineState {
  store: RunStore;
  config: PlatformConfig;
  logger: Logger;
  security: SecurityContext;
  llm: ReturnType<typeof createLlmClient>;
  runId: string;
  /** Threaded to the stages long enough that waiting for them defeats a stop. */
  signal?: AbortSignal;

  readFile?: RepoFileReader;
  inventory?: RepositoryInventory;
  technology?: TechnologyRegistry;
  modules?: ModuleInventory;
  analysis?: CodeAnalysisResult;
  bindings?: ApiBinding[];
  registry?: FunctionalityRegistry;
  intelligence?: TestIntelligenceResult;
  validation?: SpecValidationResult;
  generation?: ScriptGenerationResult;
  scriptValidation?: ScriptValidationResult;
  qualification?: QualificationResult;
  traceability?: TraceabilityResult;
  summary?: PackageSummary;
}

async function executeStage(
  stage: StageName,
  state: PipelineState,
  options: PipelineOptions,
): Promise<Record<string, unknown>> {
  switch (stage) {
    case 'ingestion':
      return runIngestionStage(state, options);
    case 'technology':
      return runTechnologyStage(state);
    case 'modules':
      return runModulesStage(state, options);
    case 'analysis':
      return runAnalysisStage(state);
    case 'registry':
      return runRegistryStage(state);
    case 'test-intelligence':
      return runIntelligenceStage(state);
    case 'spec-validation':
      return runSpecValidationStage(state);
    case 'script-generation':
      return runScriptGenerationStage(state, options);
    case 'script-validation':
      return runScriptValidationStage(state);
    case 'qualification':
      return runQualificationStage(state);
    case 'traceability':
      return runTraceabilityStage(state);
    case 'packaging':
      return runPackagingStage(state);
  }
}

async function runIngestionStage(state: PipelineState, options: PipelineOptions): Promise<Record<string, unknown>> {
  const inventory = await runIngestion({
    reference: options.source!,
    workDir: state.store.runDir,
    branch: options.branch,
    tokenEnv: options.tokenEnv,
    credential: options.credential,
    logger: state.logger,
    config: state.config,
    runId: state.runId,
    security: state.security,
  });

  state.inventory = inventory;
  state.readFile = createFileReader(inventory.root_directory);
  state.store.setSourceReference(inventory.source.reference);
  state.store.write('ingestion', inventory);

  return {
    files_scanned: inventory.stats.total_scanned,
    files_skipped: inventory.stats.total_skipped,
    bytes: inventory.stats.total_bytes_scanned,
  };
}

function runTechnologyStage(state: PipelineState): Record<string, unknown> {
  const technology = runTechnologyDetection({
    inventory: requireState(state.inventory, 'ingestion'),
    readFile: requireReader(state),
    logger: state.logger,
    runId: state.runId,
  });

  state.technology = technology;
  state.store.write('technology', technology);

  return {
    findings: technology.findings.length,
    primary_stack: technology.primary_stack,
    languages: technology.languages.slice(0, 5).map((l) => l.name),
  };
}

function runModulesStage(state: PipelineState, options: PipelineOptions): Record<string, unknown> {
  const modules = runModuleIdentification({
    inventory: requireState(state.inventory, 'ingestion'),
    technology: requireState(state.technology, 'technology'),
    readFile: requireReader(state),
    logger: state.logger,
    runId: state.runId,
    overrides: options.moduleOverrides,
  });

  state.modules = modules;
  state.store.setApplicationName(modules.project_name);
  state.store.write('modules', modules);

  return {
    modules: modules.modules.length,
    relationships: modules.relationships.length,
    unassigned: modules.unassigned_files.length,
  };
}

function runAnalysisStage(state: PipelineState): Record<string, unknown> {
  const result = runCodeAnalysis({
    inventory: requireState(state.inventory, 'ingestion'),
    modules: requireState(state.modules, 'modules'),
    technology: state.technology,
    readFile: requireReader(state),
    config: state.config,
    logger: state.logger,
    runId: state.runId,
    security: state.security,
  });

  const { bindings, ...analysis } = result;
  state.analysis = analysis;
  state.bindings = bindings;

  // Bindings travel with the analysis artifact so a resume can recover them.
  state.store.write('analysis', { ...analysis, bindings });

  return analysis.stats as unknown as Record<string, unknown>;
}

function runRegistryStage(state: PipelineState): Record<string, unknown> {
  const registry = runFunctionalityRegistry({
    inventory: requireState(state.inventory, 'ingestion'),
    moduleInventory: requireState(state.modules, 'modules'),
    analysis: requireState(state.analysis, 'analysis'),
    bindings: state.bindings ?? [],
    logger: state.logger,
    runId: state.runId,
  });

  state.registry = registry;
  state.store.write('registry', registry);

  return registry.stats as unknown as Record<string, unknown>;
}

async function runIntelligenceStage(state: PipelineState): Promise<Record<string, unknown>> {
  const intelligence = await runTestIntelligence({
    registry: requireState(state.registry, 'registry'),
    readFile: requireReader(state),
    config: state.config,
    logger: state.logger,
    runId: state.runId,
    llm: state.llm,
    security: state.security,
    signal: state.signal,
  });

  state.intelligence = intelligence;
  state.store.write('test-intelligence', intelligence);

  return {
    specifications: intelligence.specifications.length,
    rejected: intelligence.rejected.length,
    coverage_gaps: intelligence.coverage_gaps.length,
    provider: intelligence.provider_usage[0]?.provider,
  };
}

async function runSpecValidationStage(state: PipelineState): Promise<Record<string, unknown>> {
  const validation = await runSpecValidation({
    intelligence: requireState(state.intelligence, 'test-intelligence'),
    registry: requireState(state.registry, 'registry'),
    config: state.config,
    logger: state.logger,
    runId: state.runId,
    llm: state.llm,
  });

  state.validation = validation;
  state.store.write('spec-validation', validation);

  return {
    approved: validation.approved.length,
    needs_review: validation.needs_review.length,
    rejected: validation.rejected.length,
    duplicates: validation.duplicates.length,
    remaining_gaps: validation.coverage_gaps.length,
  };
}

async function runScriptGenerationStage(
  state: PipelineState,
  options: PipelineOptions,
): Promise<Record<string, unknown>> {
  const generation = await runScriptGeneration({
    validation: requireState(state.validation, 'spec-validation'),
    registry: requireState(state.registry, 'registry'),
    packets: requireState(state.intelligence, 'test-intelligence').packets,
    config: state.config,
    logger: state.logger,
    runId: state.runId,
    llm: state.llm,
    useLlmForCode: options.useLlmForCode,
  });

  state.generation = generation;
  state.store.write('script-generation', generation);

  return {
    scripts: generation.scripts.length,
    helpers: generation.helpers.length,
    fixtures: generation.fixtures.length,
  };
}

async function runScriptValidationStage(state: PipelineState): Promise<Record<string, unknown>> {
  const generation = requireState(state.generation, 'script-generation');

  const { result, scripts } = await runScriptValidation({
    generation,
    validation: requireState(state.validation, 'spec-validation'),
    registry: requireState(state.registry, 'registry'),
    config: state.config,
    logger: state.logger,
    runId: state.runId,
    llm: state.llm,
  });

  // Corrections may have rewritten script code; keep the generation artifact
  // authoritative so Modules 10 and 11 see what was actually validated.
  state.generation = { ...generation, scripts };
  state.store.write('script-generation', state.generation);

  state.scriptValidation = result;
  state.store.write('script-validation', result);

  return {
    approved: result.approved_script_ids.length,
    needs_review: result.needs_review_script_ids.length,
    rejected: result.rejected_script_ids.length,
  };
}

function runQualificationStage(state: PipelineState): Record<string, unknown> {
  const result = runQualification({
    intelligence: requireState(state.intelligence, 'test-intelligence'),
    validation: requireState(state.validation, 'spec-validation'),
    registry: requireState(state.registry, 'registry'),
    generation: requireState(state.generation, 'script-generation'),
    scriptValidation: requireState(state.scriptValidation, 'script-validation'),
    logger: state.logger,
    runId: state.runId,
    runDir: state.store.runDir,
  });

  state.qualification = result;
  state.store.write('qualification', result);

  return result.summary as unknown as Record<string, unknown>;
}

function runTraceabilityStage(state: PipelineState): Record<string, unknown> {
  const traceability = runTraceability({
    validation: requireState(state.validation, 'spec-validation'),
    scripts: requireState(state.generation, 'script-generation').scripts,
    scriptValidation: requireState(state.scriptValidation, 'script-validation'),
    registry: requireState(state.registry, 'registry'),
    logger: state.logger,
    runId: state.runId,
  });

  state.traceability = traceability;
  state.store.write('traceability', traceability);

  return traceability.summary as unknown as Record<string, unknown>;
}

function runPackagingStage(state: PipelineState): Record<string, unknown> {
  const generation = requireState(state.generation, 'script-generation');

  const summary = runPackaging({
    store: state.store,
    inventory: requireState(state.inventory, 'ingestion'),
    technology: requireState(state.technology, 'technology'),
    analysis: requireState(state.analysis, 'analysis'),
    registry: requireState(state.registry, 'registry'),
    intelligence: requireState(state.intelligence, 'test-intelligence'),
    validation: requireState(state.validation, 'spec-validation'),
    generation,
    scripts: generation.scripts,
    scriptValidation: requireState(state.scriptValidation, 'script-validation'),
    qualification: requireState(state.qualification, 'qualification'),
    traceability: requireState(state.traceability, 'traceability'),
    security: state.security.buildReport(),
    logger: state.logger,
    runId: state.runId,
  });

  state.summary = summary;
  state.store.write('packaging', summary);

  return {
    tests_delivered: summary.counts.tests_delivered,
    files_written: summary.files_written.length,
    output: summary.output_directory,
  };
}

// ---------------------------------------------------------------------------
// Resume support
// ---------------------------------------------------------------------------

/**
 * Rehydrate a stage's output from disk instead of re-running it.
 * Reading the artifact rather than re-deriving is what makes resume honest:
 * downstream stages see exactly the bytes that were validated, not a fresh
 * computation that may differ.
 */
async function loadStageArtifact(stage: StageName, state: PipelineState): Promise<void> {
  const { store } = state;

  switch (stage) {
    case 'ingestion': {
      const inventory = store.read<RepositoryInventory>('ingestion');
      state.inventory = inventory;
      state.readFile = createFileReader(inventory.root_directory);
      break;
    }
    case 'technology':
      state.technology = store.read<TechnologyRegistry>('technology');
      break;
    case 'modules': {
      const stored = store.read<ModuleInventory>('modules');
      // Runs recorded before the Module -> Submodule hierarchy existed have no
      // `submodules` field. Default it rather than letting a resume crash, and
      // leave it empty rather than inventing a hierarchy the run never found.
      state.modules = {
        ...stored,
        modules: stored.modules.map((module) => ({ ...module, submodules: module.submodules ?? [] })),
      };
      break;
    }
    case 'analysis': {
      const stored = store.read<CodeAnalysisResult & { bindings?: ApiBinding[] }>('analysis');
      const { bindings, ...analysis } = stored;
      state.analysis = analysis;
      state.bindings = bindings ?? [];
      break;
    }
    case 'registry':
      state.registry = store.read<FunctionalityRegistry>('registry');
      break;
    case 'test-intelligence':
      state.intelligence = store.read<TestIntelligenceResult>('test-intelligence');
      break;
    case 'spec-validation':
      state.validation = store.read<SpecValidationResult>('spec-validation');
      break;
    case 'script-generation':
      state.generation = store.read<ScriptGenerationResult>('script-generation');
      break;
    case 'script-validation':
      state.scriptValidation = store.read<ScriptValidationResult>('script-validation');
      break;
    case 'qualification':
      state.qualification = store.read<QualificationResult>('qualification');
      break;
    case 'traceability':
      state.traceability = store.read<TraceabilityResult>('traceability');
      break;
    case 'packaging':
      state.summary = store.read<PackageSummary>('packaging');
      break;
  }
}

function shouldReuse(stage: StageName, store: RunStore, options: PipelineOptions): boolean {
  if (!options.resumeRunId) return false;
  if (!store.isReusable(stage)) return false;

  // --from forces re-execution of that stage and everything after it.
  if (options.from) {
    const fromIndex = STAGE_ORDER.indexOf(options.from);
    const stageIndex = STAGE_ORDER.indexOf(stage);
    if (stageIndex >= fromIndex) return false;
  }

  return true;
}

function resolveStagePlan(options: PipelineOptions): StageName[] {
  const endIndex = options.until ? STAGE_ORDER.indexOf(options.until) : STAGE_ORDER.length - 1;

  if (options.until && endIndex < 0) {
    throw new Error(`Unknown stage "${options.until}". Valid stages: ${STAGE_ORDER.join(', ')}`);
  }

  if (options.from && !STAGE_ORDER.includes(options.from)) {
    throw new Error(`Unknown stage "${options.from}". Valid stages: ${STAGE_ORDER.join(', ')}`);
  }

  return STAGE_ORDER.slice(0, endIndex + 1);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requireState<T>(value: T | undefined, producedBy: StageName): T {
  if (value === undefined) {
    throw new Error(
      `Internal error: stage "${producedBy}" output is unavailable. ` +
        'Run the pipeline from that stage, or drop --resume to start fresh.',
    );
  }
  return value;
}

function requireReader(state: PipelineState): RepoFileReader {
  if (!state.readFile) {
    throw new Error('Repository file reader is unavailable; the ingestion stage must run first.');
  }
  return state.readFile;
}

/** Config snapshot for the run manifest, with secrets-adjacent fields removed. */
function snapshotConfig(config: PlatformConfig): Record<string, unknown> {
  return {
    ingestion: config.ingestion,
    analysis: config.analysis,
    testIntelligence: config.testIntelligence,
    scriptGeneration: config.scriptGeneration,
    llm: {
      provider: config.llm.provider,
      model: config.llm.model,
      temperature: config.llm.temperature,
      maxTotalTokens: config.llm.maxTotalTokens,
      maxCostUsd: config.llm.maxCostUsd,
      // apiKeyEnv is the NAME of an env var, never its value - but omitting it
      // keeps the manifest free of anything that hints at credential layout.
    },
    security: config.security,
  };
}

export { STAGE_ORDER, STAGE_TITLES } from '../core/store';
export type { PackageSummary } from '../m11-packaging';
export { relativeOutputPath };

function relativeOutputPath(store: RunStore, absolute: string): string {
  return path.relative(store.runDir, absolute).split(path.sep).join('/');
}
