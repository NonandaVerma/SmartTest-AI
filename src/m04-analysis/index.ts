import type { PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import { makeUnknown } from '../core/evidence';
import type {
  CodeAnalysisResult,
  FileAnalysis,
  KnownUnknown,
  ModuleInventory,
  RepositoryInventory,
  TechnologyRegistry,
} from '../core/types';
import { classifyLayer } from '../m03-modules/naming';
import type { RepoFileReader } from '../m01-ingestion';
import { sanitizeUntrustedText } from '../m12-security/prompt-safety';
import type { SecurityContext } from '../m12-security/audit';
import { ExtractorRegistry, type Extractor } from './extractor';
import { JavaScriptExtractor } from './extractors/javascript';
import { MarkupExtractor } from './extractors/markup';
import { ColdFusionExtractor } from './extractors/coldfusion';
import { PythonExtractor } from './extractors/python';
import { BackendOopExtractor } from './extractors/backend-oop';
import { SqlExtractor } from './extractors/sql';
import { GenericExtractor } from './extractors/generic';
import { bindApiCallsToRoutes, traceImplementationFlows, type ApiBinding } from './flows';
import { findEmbeddedScripts, mayContainEmbeddedScript } from './embedded-scripts';

/**
 * The single JavaScript extractor instance used for embedded `<script>`
 * bodies. Shared with the registry's own instance in spirit but held
 * separately so composite extraction does not depend on registry ordering.
 */
const EMBEDDED_SCRIPT_EXTRACTOR = new JavaScriptExtractor();

/**
 * MODULE 04 - Deep Source Code Analysis
 *
 * Runs language-appropriate extractors over the files Module 03 grouped, then
 * traces implementation flows across those extractions.
 *
 * The orchestrator's own job is narrow on purpose: choose an extractor, run it
 * safely, and never let one bad file sink the run. The intelligence lives in
 * the extractors (what a language means) and in the flow tracer (how the pieces
 * connect).
 */

export function createDefaultRegistry(): ExtractorRegistry {
  return new ExtractorRegistry()
    .register(new JavaScriptExtractor())
    .register(new PythonExtractor())
    .register(new ColdFusionExtractor())
    .register(new BackendOopExtractor())
    .register(new SqlExtractor())
    .register(new MarkupExtractor())
    .register(new GenericExtractor());
}

export interface CodeAnalysisOptions {
  inventory: RepositoryInventory;
  modules: ModuleInventory;
  /**
   * What Module 02 established about this project's stack. Extraction adapts
   * to it: which HTTP client to recognise, which validation library declares
   * the rules. Optional so a caller analysing in isolation still works.
   */
  technology?: TechnologyRegistry;
  readFile: RepoFileReader;
  config: PlatformConfig;
  logger: Logger;
  runId: string;
  security: SecurityContext;
  registry?: ExtractorRegistry;
}

export function runCodeAnalysis(options: CodeAnalysisOptions): CodeAnalysisResult & { bindings: ApiBinding[] } {
  const { inventory, modules, readFile, config, logger, runId, security } = options;
  const capabilities = options.technology?.capabilities ?? [];
  const registry = options.registry ?? createDefaultRegistry();

  const inventoryByPath = new Map(inventory.files.map((f) => [f.path, f]));
  const knownFiles = new Set(inventory.files.map((f) => f.path));

  // Analyse files that belong to a module first, then unassigned source files -
  // the latter still carry routes and validations a module may depend on.
  const moduleFiles = new Set(modules.modules.flatMap((m) => m.files));
  const targets = [
    ...modules.modules.flatMap((m) => m.files.slice(0, config.analysis.maxFilesPerModule)),
    ...modules.unassigned_files.filter((f) => !moduleFiles.has(f)),
  ];

  const uniqueTargets = [...new Set(targets)];

  const analyses: FileAnalysis[] = [];
  const byExtractor: Record<string, number> = {};
  const unknowns: KnownUnknown[] = [];
  let failed = 0;

  logger.info(`Analysing ${uniqueTargets.length} file(s)…`);

  for (const filePath of uniqueTargets) {
    const file = inventoryByPath.get(filePath);
    if (!file) continue;

    const extractor = registry.resolve(file);
    if (!extractor) {
      logger.trace(`No extractor for ${filePath}`);
      continue;
    }

    let content: string;
    try {
      content = readFile(filePath);
    } catch (error) {
      failed++;
      logger.debug(`Could not read ${filePath}: ${(error as Error).message}`);
      continue;
    }

    // Repository text is untrusted input. Neutralise injection-shaped spans
    // before anything derived from this file can reach a prompt.
    if (config.security.neutralizePromptInjection) {
      const sanitized = sanitizeUntrustedText(filePath, content);
      if (sanitized.findings.length) {
        security.recordInjections(sanitized.findings);
        logger.debug(`Neutralised ${sanitized.findings.length} injection-shaped span(s) in ${filePath}`);
        content = sanitized.sanitized;
      }
    }

    const analysis = runExtractorSafely(extractor, {
      file,
      content,
      knownFiles,
      config,
      logger,
      configValues: inventory.configuration_values,
      capabilities,
    });

    // The host extractor read the document; the JavaScript inside it still
    // needs a real parser. Without this a Vue SFC's <script>, or a template's
    // inline jQuery, is only ever regex-scanned — which is why a measured 67
    // of 259 .vue files containing API calls yielded detections in 3.
    mergeEmbeddedScriptAnalysis(analysis, extractor, {
      file,
      content,
      knownFiles,
      config,
      logger,
      configValues: inventory.configuration_values,
      capabilities,
    });

    if (analysis.status === 'failed') failed++;
    if (analysis.status === 'skipped' && isEmpty(analysis)) continue;

    byExtractor[analysis.extractor] = (byExtractor[analysis.extractor] ?? 0) + 1;
    analyses.push(analysis);
  }

  logger.info('Tracing implementation flows…');

  const layerOf = (file: string) => {
    const record = inventoryByPath.get(file);
    return classifyLayer(file, record?.language, record?.category ?? 'source');
  };
  const languageOf = (file: string) => inventoryByPath.get(file)?.language;

  const traceOptions = {
    analyses,
    layerOf,
    languageOf,
    maxDepth: config.analysis.maxFlowDepth,
    configValues: inventory.configuration_values,
  };

  const bindings = bindApiCallsToRoutes(traceOptions);
  const flows = traceImplementationFlows(traceOptions, bindings);

  // Record unresolved calls as explicit unknowns rather than dropping them.
  const unresolvedExternal = bindings.filter((b) => b.resolution === 'unresolved-external');
  const unresolvedInternal = bindings.filter((b) => b.resolution === 'unresolved-internal');

  if (unresolvedExternal.length) {
    unknowns.push(
      makeUnknown({
        subject: 'Backend implementation for external API calls',
        reason: `${unresolvedExternal.length} call(s) target absolute external URLs whose implementation is outside this repository.`,
        resolution_hint: 'Provide access to the external service source, or treat these as integration boundaries.',
        searched: [...new Set(unresolvedExternal.map((b) => b.callFile))].slice(0, 10),
      }),
    );
  }

  if (unresolvedInternal.length) {
    unknowns.push(
      makeUnknown({
        subject: 'Route definitions for internal API calls',
        reason: `${unresolvedInternal.length} internal call(s) could not be matched to a route definition in the analysed source.`,
        resolution_hint:
          'The routes may be declared in configuration, generated at runtime, or live in a part of the system not ingested.',
        searched: [...new Set(unresolvedInternal.map((b) => `${b.call.method} ${b.call.url}`))].slice(0, 15),
      }),
    );
  }

  const partialFlows = flows.filter((f) => f.completeness === 'partial');
  if (partialFlows.length) {
    logger.debug(`${partialFlows.length} of ${flows.length} flows are partial (trace could not reach the data layer)`);
  }

  const stats = {
    files_analyzed: analyses.length,
    files_failed: failed,
    by_extractor: byExtractor,
    ui_elements: sum(analyses, (a) => a.ui_elements.length),
    functions: sum(analyses, (a) => a.functions.length),
    routes: sum(analyses, (a) => a.routes.length),
    api_calls: sum(analyses, (a) => a.api_calls.length),
    validations: sum(analyses, (a) => a.validations.length),
  };

  logger.success(
    `Analysed ${stats.files_analyzed} file(s): ${stats.ui_elements} UI elements, ${stats.functions} functions, ` +
      `${stats.routes} routes, ${stats.api_calls} API calls, ${stats.validations} validation rules, ${flows.length} flows`,
  );

  if (stats.ui_elements === 0) {
    unknowns.push(
      makeUnknown({
        subject: 'User interface elements',
        reason:
          'No interactable UI elements were extracted from any analysed file. Browser-level Playwright tests require a UI surface.',
        resolution_hint:
          'Confirm the repository contains the application frontend, or whether the UI is generated by a technology not yet supported by an extractor.',
        searched: uniqueTargets.slice(0, 20),
      }),
    );
  }

  return {
    run_id: runId,
    files: analyses,
    flows,
    stats,
    unknowns,
    bindings,
  };
}

/** Identity of a request for duplicate-suppression: same verb, same endpoint. */
function apiCallKey(call: { method: string; url: string }): string {
  return `${call.method} ${call.url}`;
}

/** Arrays on FileAnalysis that embedded-script findings contribute to. */
const MERGEABLE_FINDINGS = [
  'ui_elements',
  'functions',
  'classes',
  'routes',
  'api_calls',
  'event_handlers',
  'validations',
  'db_operations',
  'auth_checks',
  'imports',
  'navigation',
  // Without this a Vue component's calls into its service module are dropped
  // on merge, and the flow tracer can never cross into where the request
  // actually lives.
  'outbound_calls',
] as const;

/**
 * Parse the JavaScript embedded in a host document and fold the findings into
 * the host's own analysis.
 *
 * Runs the real `JavaScriptExtractor`, not a second simplified implementation,
 * so embedded code is understood exactly as well as a standalone `.js` file.
 * Script bodies arrive pre-padded (see `findEmbeddedScripts`) so every line
 * and column the parser reports already refers to the host file — evidence
 * stays clickable and the UI's source drill-down keeps working unchanged.
 *
 * Skipped when the host IS the JavaScript extractor: a `.js` file has no
 * embedded script, and re-running would duplicate every finding.
 */
function mergeEmbeddedScriptAnalysis(
  analysis: FileAnalysis,
  hostExtractor: Extractor,
  context: Parameters<Extractor['extract']>[0],
): void {
  if (hostExtractor.name === EMBEDDED_SCRIPT_EXTRACTOR.name) return;
  if (!mayContainEmbeddedScript(context.content)) return;

  const scripts = findEmbeddedScripts(context.content);
  if (!scripts.length) return;

  let parsed = 0;
  let failedBlocks = 0;

  for (const script of scripts) {
    const result = runExtractorSafely(EMBEDDED_SCRIPT_EXTRACTOR, {
      ...context,
      content: script.code,
      // The host file's extension describes the document, not the script, so
      // the parser is told explicitly. `file` is left alone on purpose: every
      // finding must keep citing the real host path.
      syntax: script.typescript ? 'ts' : 'js',
    });

    // A single malformed block must not discard the others, nor mark the host
    // file failed - the host document itself parsed fine.
    if (result.status === 'failed') {
      failedBlocks++;
      continue;
    }

    parsed++;

    // The markup extractor also regex-scans inline scripts for obvious AJAX
    // shapes, so the same request can arrive twice: once guessed, once
    // parsed. Drop the guessed copy — the AST one carries a real method,
    // resolved URL and an exact evidence range, and a duplicated call would
    // otherwise become a duplicated binding and a duplicated feature.
    const parsedCalls = new Set(result.api_calls.map(apiCallKey));
    if (parsedCalls.size) {
      analysis.api_calls = analysis.api_calls.filter((call) => !parsedCalls.has(apiCallKey(call)));
    }

    for (const key of MERGEABLE_FINDINGS) {
      (analysis[key] as unknown[]).push(...(result[key] as unknown[]));
    }
    analysis.diagnostics.push(...result.diagnostics);
  }

  if (!parsed && !failedBlocks) return;

  // Recorded on the analysis so the Diagnostics view shows that embedded code
  // was examined, and how much of it could not be read.
  if (failedBlocks) {
    analysis.diagnostics.push(
      `${failedBlocks} of ${scripts.length} embedded <script> block(s) could not be parsed; their behaviour is not represented.`,
    );
    if (analysis.status === 'ok') analysis.status = 'partial';
  }
}

/**
 * An extractor crashing on one pathological file must not abort analysis of a
 * 50,000-file repository. Failures are recorded as a failed FileAnalysis so the
 * gap is visible in the artifact rather than invisible.
 */
function runExtractorSafely(
  extractor: Extractor,
  context: Parameters<Extractor['extract']>[0],
): FileAnalysis {
  try {
    return extractor.extract(context);
  } catch (error) {
    return {
      file: context.file.path,
      language: context.file.language ?? 'unknown',
      extractor: extractor.name,
      status: 'failed',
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
      diagnostics: [`Extractor "${extractor.name}" threw: ${(error as Error).message}`],
    };
  }
}

function isEmpty(analysis: FileAnalysis): boolean {
  return (
    analysis.ui_elements.length === 0 &&
    analysis.functions.length === 0 &&
    analysis.classes.length === 0 &&
    analysis.routes.length === 0 &&
    analysis.api_calls.length === 0 &&
    analysis.validations.length === 0 &&
    analysis.db_operations.length === 0 &&
    analysis.auth_checks.length === 0
  );
}

function sum<T>(items: T[], select: (item: T) => number): number {
  return items.reduce((total, item) => total + select(item), 0);
}

export { ExtractorRegistry } from './extractor';
export type { Extractor, ExtractorContext } from './extractor';
export type { ApiBinding } from './flows';
