#!/usr/bin/env node
import { releaseAll } from '../core/shutdown';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Command, Option } from 'commander';
import pc from 'picocolors';
import { DEFAULT_CONFIG, loadConfig, PROVIDER_DEFAULT_MODELS, type PlatformConfig } from '../core/config';
import { availableCredentials, KNOWN_ENV_VARS, loadEnvFile } from '../core/env';
import { createLogger, type LogLevel } from '../core/logger';
import { findLatestRun, listRuns, PLATFORM_VERSION, RunStore, STAGE_ORDER, STAGE_TITLES } from '../core/store';
import type { StageName } from '../core/types';
import { runPipeline } from '../pipeline';

/**
 * Command-line interface.
 *
 * Design notes:
 *  - Credentials are accepted only as environment variable NAMES (--token-env),
 *    never as values, so nothing sensitive lands in shell history.
 *  - `analyze` stops before any test generation, which is the right first
 *    command against an unfamiliar repository: see what the platform found
 *    before spending tokens on it.
 *  - Every destructive or outward-facing action requires an explicit flag.
 */

// Load .env before any command parses options, so a key placed there is
// visible to provider construction. Real environment variables always win.
const envResult = loadEnvFile();

const program = new Command();

program
  .name('uatp')
  .description('Universal AI Application Testing & Intelligence Platform — Phase 1')
  .version(PLATFORM_VERSION);

// ---------------------------------------------------------------------------
// generate
// ---------------------------------------------------------------------------

program
  .command('generate', { isDefault: true })
  .description('Analyse an application and generate a validated Playwright test package')
  .argument('[source]', 'git URL, .zip archive, or local directory')
  .option('-c, --config <path>', 'path to a configuration file')
  .option('-o, --workspace <dir>', 'directory for run artifacts', DEFAULT_CONFIG.workspaceDir)
  .option('-b, --branch <name>', 'git branch to clone')
  .option('--token-env <NAME>', 'environment variable holding a repository access token')
  .addOption(
    new Option('-p, --provider <name>', 'LLM provider').choices([
      'heuristic',
      'anthropic',
      'openai',
      'gemini',
      'groq',
      'local',
    ]),
  )
  .option('-m, --model <name>', 'model identifier for the chosen provider')
  .option('--api-key-env <NAME>', 'environment variable holding the LLM API key')
  .option('--base-url <url>', 'override the LLM API base URL (for gateways and local servers)')
  .option('--app-url <url>', 'base URL of the application under test, written into playwright.config.js')
  .option('--budget <n>', 'per-feature scenario budget', String(DEFAULT_CONFIG.testIntelligence.scenarioBudgetPerFeature))
  .option('--max-tokens <n>', 'total LLM token ceiling for the run')
  .option('--max-cost <usd>', 'total LLM cost ceiling for the run in USD')
  .addOption(
    new Option('--min-testability <level>', 'lowest feature testability to generate for').choices([
      'high',
      'medium',
      'limited',
    ]),
  )
  .addOption(
    new Option(
      '--generation-mode <mode>',
      'which engine authors scenarios; defaults to deterministic for the heuristic provider and llm otherwise',
    ).choices(['llm', 'deterministic']),
  )
  .option(
    '--allow-silent-fallback',
    'permit deterministic substitution when an LLM call fails (off by default: it makes the run\'s reported generation method unreliable)',
  )
  .option('--llm-code', 'use the LLM for Playwright code generation instead of the deterministic emitter')
  .option('--offline', 'refuse any provider that sends source outside this process')
  .option('--include-tests', "analyse the repository's existing test files")
  .option('--exclude <glob...>', 'additional paths to exclude from analysis')
  .option('--module-overrides <path>', 'JSON file mapping file paths to module names')
  .option('--resume [runId]', 'resume a previous run (defaults to the most recent)')
  .option('--from <stage>', `re-run from this stage onward (${STAGE_ORDER.join(', ')})`)
  .option('--until <stage>', 'stop after this stage')
  .addOption(new Option('-l, --log-level <level>', 'log verbosity').choices(['silent', 'error', 'warn', 'info', 'debug', 'trace']))
  .action(async (source: string | undefined, opts: GenerateOptions) => {
    await executeGenerate(source, opts);
  });

// ---------------------------------------------------------------------------
// analyze
// ---------------------------------------------------------------------------

program
  .command('analyze')
  .description('Analyse an application and report what was discovered, without generating tests')
  .argument('<source>', 'git URL, .zip archive, or local directory')
  .option('-c, --config <path>', 'path to a configuration file')
  .option('-o, --workspace <dir>', 'directory for run artifacts', DEFAULT_CONFIG.workspaceDir)
  .option('-b, --branch <name>', 'git branch to clone')
  .option('--token-env <NAME>', 'environment variable holding a repository access token')
  .option('--exclude <glob...>', 'additional paths to exclude from analysis')
  .addOption(new Option('-l, --log-level <level>', 'log verbosity').choices(['silent', 'error', 'warn', 'info', 'debug', 'trace']))
  .action(async (source: string, opts: GenerateOptions) => {
    // Analysis stops at the registry: everything discovered, nothing generated.
    await executeGenerate(source, { ...opts, until: 'registry', provider: 'heuristic' });
  });

// ---------------------------------------------------------------------------
// runs / show
// ---------------------------------------------------------------------------

program
  .command('runs')
  .description('List previous runs')
  .option('-o, --workspace <dir>', 'directory holding run artifacts', DEFAULT_CONFIG.workspaceDir)
  .option('-n, --limit <n>', 'maximum runs to list', '20')
  .action((opts: { workspace: string; limit: string }) => {
    const manifests = listRuns(opts.workspace).slice(0, Number(opts.limit) || 20);

    if (!manifests.length) {
      process.stdout.write(`No runs found in ${path.resolve(opts.workspace)}\n`);
      return;
    }

    process.stdout.write('\n');
    for (const manifest of manifests) {
      const completed = manifest.stages.filter((s) => s.status === 'completed').length;
      const failed = manifest.stages.find((s) => s.status === 'failed');

      const status = failed
        ? pc.red(`failed at ${failed.stage}`)
        : completed === manifest.stages.length
          ? pc.green('complete')
          : pc.yellow(`${completed}/${manifest.stages.length} stages`);

      process.stdout.write(
        `${pc.bold(manifest.run_id)}  ${manifest.application_name}\n` +
          `  ${pc.dim(manifest.created_at)}  ${status}\n` +
          `  ${pc.dim(manifest.source_reference || '(no source recorded)')}\n\n`,
      );
    }
  });

program
  .command('show')
  .description('Show the summary of a run')
  .argument('[runId]', 'run id (defaults to the most recent)')
  .option('-o, --workspace <dir>', 'directory holding run artifacts', DEFAULT_CONFIG.workspaceDir)
  .option('--json', 'emit the raw summary JSON')
  .action((runIdArg: string | undefined, opts: { workspace: string; json?: boolean }) => {
    const runId = runIdArg ?? findLatestRun(opts.workspace);
    if (!runId) {
      fail(`No runs found in ${path.resolve(opts.workspace)}`);
    }

    const summaryPath = path.resolve(opts.workspace, runId!, 'reports', 'summary.json');
    if (!fs.existsSync(summaryPath)) {
      fail(`Run ${runId} has no summary; it may not have reached the packaging stage.`);
    }

    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));

    if (opts.json) {
      process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
      return;
    }

    printSummary(summary, path.resolve(opts.workspace, runId!));
  });

// ---------------------------------------------------------------------------
// stages / init-config
// ---------------------------------------------------------------------------

program
  .command('stages')
  .description('List the Phase 1 pipeline stages')
  .action(() => {
    process.stdout.write('\n');
    for (const [index, stage] of STAGE_ORDER.entries()) {
      process.stdout.write(
        `  ${pc.dim(String(index + 1).padStart(2, '0'))}  ${pc.bold(stage.padEnd(20))} ${STAGE_TITLES[stage]}\n`,
      );
    }
    process.stdout.write('\n');
  });

// ---------------------------------------------------------------------------
// ui
// ---------------------------------------------------------------------------

program
  .command('ui')
  .description('Start the local web interface')
  .option('-p, --port <n>', 'port to listen on', '4000')
  .option('-o, --workspace <dir>', 'directory holding run artifacts', DEFAULT_CONFIG.workspaceDir)
  .option('--host <address>', 'bind address (localhost only unless --allow-remote)', '127.0.0.1')
  .option(
    '--allow-remote',
    'permit binding beyond localhost — this exposes analysed source and run control with NO authentication',
  )
  .option('--no-open', 'do not open a browser automatically')
  .action(async (opts: { port: string; workspace: string; host: string; allowRemote?: boolean; open?: boolean }) => {
    const port = Number(opts.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be a valid port number');

    const isLocal = opts.host === '127.0.0.1' || opts.host === 'localhost' || opts.host === '::1';
    if (!isLocal && !opts.allowRemote) {
      fail(
        `Refusing to bind to ${opts.host}. The UI has no authentication and exposes read access to every ` +
          'analysed repository plus the ability to start runs. Pass --allow-remote if you genuinely intend this.',
      );
    }

    // Imported lazily: the UI pulls in the HTTP server and zip machinery, and
    // every other command would pay that cost at startup for nothing.
    const { createUiServer } = await import('../ui/server');

    const server = createUiServer({
      workspaceDir: opts.workspace,
      port,
      host: opts.host,
      allowRemote: Boolean(opts.allowRemote),
    });

    server.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        fail(`Port ${port} is already in use. Try: node dist/cli/index.js ui --port ${port + 1}`);
      }
      fail(error.message);
    });

    server.listen(port, opts.host, () => {
      // Open the exact bound address rather than `localhost` when bound to
      // 127.0.0.1: on Windows, `localhost` resolves to `::1` first, so another
      // process listening on `[::1]:4000` silently hijacks requests without
      // triggering EADDRINUSE here.
      const displayHost = opts.host === '::1' ? '[::1]' : opts.host;
      const url = `http://${displayHost}:${port}`;

      process.stdout.write(
        `\n${pc.bold('Test Intelligence')} ${pc.dim(`v${PLATFORM_VERSION}`)}\n` +
          `${pc.green('✔')} UI running at ${pc.cyan(url)}\n` +
          `${pc.dim('  workspace:')} ${path.resolve(opts.workspace)}\n`,
      );

      if (!isLocal) {
        process.stdout.write(
          pc.yellow(`\n⚠  Bound to ${opts.host} with no authentication. Anyone who can reach this port can\n`) +
            pc.yellow('   read your analysed source and start new analyses.\n'),
        );
      }

      process.stdout.write(pc.dim('\n  Ctrl+C to stop\n\n'));

      if (opts.open !== false) openBrowser(url);
    });

    const shutdown = async () => {
      process.stdout.write(pc.dim('\nShutting down…\n'));

      // Closing the HTTP server is not the whole job: a local model loaded by
      // a run is a separate service and stays resident, holding memory and
      // finishing work nobody is waiting for, until it is told to stop.
      await releaseAll();

      server.close(() => process.exit(0));
      // A hung keep-alive connection should not block exit indefinitely.
      setTimeout(() => process.exit(0), 2000).unref();
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

/**
 * Pre-flight check.
 *
 * A first run against an unfamiliar codebase has several ways to fail for
 * boring reasons — no .env, a key in the wrong variable, no Python for the AST
 * bridge. Diagnosing those from a stack trace mid-pipeline is miserable, so
 * they get their own command.
 */
program
  .command('doctor')
  .description('Check the environment: credentials, optional parsers, configuration')
  .action(() => {
    const ok = (label: string, detail = '') => process.stdout.write(`  ${pc.green('✔')} ${label}${detail ? pc.dim(`  ${detail}`) : ''}\n`);
    const warn = (label: string, detail = '') => process.stdout.write(`  ${pc.yellow('!')} ${label}${detail ? pc.dim(`  ${detail}`) : ''}\n`);

    process.stdout.write(`\n${pc.bold('Environment')}\n`);

    const node = process.versions.node;
    const nodeMajor = Number(node.split('.')[0]);
    if (nodeMajor >= 18) ok(`Node.js ${node}`);
    else warn(`Node.js ${node}`, 'version 18.17 or later is required');

    if (envResult.file) {
      ok('.env found', envResult.file);
      if (envResult.applied.length) ok(`Loaded ${envResult.applied.length} variable(s)`, envResult.applied.join(', '));
      if (envResult.skipped.length) {
        warn(`${envResult.skipped.length} skipped`, `already set in the shell: ${envResult.skipped.join(', ')}`);
      }
    } else {
      warn('.env not found', 'run `uatp init-env` to create one, or export variables directly');
    }

    process.stdout.write(`\n${pc.bold('Credentials')}\n`);
    let anyKey = false;
    for (const entry of KNOWN_ENV_VARS) {
      const value = process.env[entry.name];
      if (!value) continue;
      anyKey = true;
      // Length only — never any part of the secret.
      ok(entry.name, `${entry.purpose} (${value.length} chars)`);
    }
    if (!anyKey) {
      warn('No credentials found', 'the heuristic provider works without any — try it first');
    }

    process.stdout.write(`\n${pc.bold('Optional parsers')}\n`);
    const python = detectPython();
    if (python) ok(`Python ${python.version}`, `${python.command} — full AST extraction for .py files`);
    else warn('Python 3 not found', 'Python files fall back to pattern matching (reduced confidence)');

    process.stdout.write(`\n${pc.bold('Configuration')}\n`);
    try {
      const config = loadConfig();
      ok('Configuration valid', `provider: ${config.llm.provider}, workspace: ${config.workspaceDir}`);
    } catch (error) {
      warn('Configuration invalid', (error as Error).message);
    }

    process.stdout.write(`\n${pc.dim('Next:')} node dist/cli/index.js analyze ./examples/sample-hrms\n\n`);
  });

program
  .command('init-env')
  .description('Write a .env template for API keys')
  .option('-f, --file <path>', 'destination', '.env')
  .option('--force', 'overwrite an existing file')
  .action((opts: { file: string; force?: boolean }) => {
    const target = path.resolve(opts.file);

    if (fs.existsSync(target) && !opts.force) {
      fail(`${opts.file} already exists. Pass --force to overwrite it (this will destroy any keys in it).`);
    }

    const lines = [
      '# Credentials for the Universal AI Application Testing Platform.',
      '#',
      '# This file is git-ignored. Never commit it.',
      '# Variables already set in your shell take precedence over anything here.',
      '#',
      '# The platform runs fully without any of these, using the deterministic',
      '# "heuristic" provider. Keys are only needed for LLM-driven generation.',
      '',
      '# --- LLM providers (set the one you use) ---',
      '',
      '# Google Gemini — https://aistudio.google.com/apikey',
      '# Use with: --provider gemini',
      'GEMINI_API_KEY=',
      '',
      '# Groq — https://console.groq.com/keys',
      '# Use with: --provider groq',
      '# Free tier: 8K tokens/min, 200K/day (~27 features per day).',
      '# GROQ_API_KEY=',
      '',
      '# Anthropic (Claude) — https://console.anthropic.com/settings/keys',
      '# Use with: --provider anthropic',
      '# ANTHROPIC_API_KEY=',
      '',
      '# OpenAI — https://platform.openai.com/api-keys',
      '# Use with: --provider openai',
      '# OPENAI_API_KEY=',
      '',
      '# --- Private repository access (optional) ---',
      '',
      '# Use with: --token-env GITHUB_TOKEN',
      '# GITHUB_TOKEN=',
      '# GITLAB_TOKEN=',
      '# BITBUCKET_TOKEN=',
      '',
      '# --- Generated test package (optional) ---',
      '',
      '# Base URL of the application under test.',
      '# PLAYWRIGHT_BASE_URL=http://localhost:3000',
      '',
    ];

    fs.writeFileSync(target, lines.join('\n'), 'utf8');

    process.stdout.write(`${pc.green('✔')} Wrote ${opts.file}\n`);
    process.stdout.write(`${pc.dim('  Paste your key after')} GEMINI_API_KEY=${pc.dim(', then run:')}\n`);
    process.stdout.write(`${pc.dim('  node dist/cli/index.js doctor')}\n`);
  });

program
  .command('init-config')
  .description('Write a commented default configuration file')
  .option('-f, --file <path>', 'destination', 'uatp.config.json')
  .option('--force', 'overwrite an existing file')
  .action((opts: { file: string; force?: boolean }) => {
    const target = path.resolve(opts.file);

    if (fs.existsSync(target) && !opts.force) {
      fail(`${opts.file} already exists. Pass --force to overwrite it.`);
    }

    fs.writeFileSync(target, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
    process.stdout.write(`${pc.green('✔')} Wrote ${opts.file}\n`);
  });

// ---------------------------------------------------------------------------
// Shared implementation
// ---------------------------------------------------------------------------

interface GenerateOptions {
  config?: string;
  workspace?: string;
  branch?: string;
  tokenEnv?: string;
  provider?: PlatformConfig['llm']['provider'];
  model?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  appUrl?: string;
  budget?: string;
  maxTokens?: string;
  maxCost?: string;
  minTestability?: 'high' | 'medium' | 'limited';
  generationMode?: 'llm' | 'deterministic';
  allowSilentFallback?: boolean;
  llmCode?: boolean;
  offline?: boolean;
  includeTests?: boolean;
  exclude?: string[];
  moduleOverrides?: string;
  resume?: string | boolean;
  from?: string;
  until?: string;
  logLevel?: LogLevel;
}

async function executeGenerate(source: string | undefined, opts: GenerateOptions): Promise<void> {
  const logger = createLogger(opts.logLevel ?? 'info');

  try {
    const config = buildConfig(opts);

    const resumeRunId =
      opts.resume === true ? findLatestRun(config.workspaceDir) : typeof opts.resume === 'string' ? opts.resume : undefined;

    if (opts.resume && !resumeRunId) {
      fail(`No run found to resume in ${path.resolve(config.workspaceDir)}`);
    }

    const moduleOverrides = opts.moduleOverrides ? readModuleOverrides(opts.moduleOverrides) : undefined;

    printBanner(source, resumeRunId, config);

    const started = Date.now();

    const result = await runPipeline({
      source,
      config,
      logger,
      resumeRunId,
      branch: opts.branch,
      tokenEnv: opts.tokenEnv,
      from: opts.from as StageName | undefined,
      until: opts.until as StageName | undefined,
      moduleOverrides,
      useLlmForCode: opts.llmCode,
    });

    const elapsed = ((Date.now() - started) / 1000).toFixed(1);

    if (result.summary) {
      printSummary(result.summary, result.store.runDir);
    } else {
      process.stdout.write(
        `\n${pc.green('✔')} Stopped after "${opts.until}". ` +
          `Artifacts: ${pc.cyan(result.store.artifactsDir)}\n`,
      );
      printDiscoverySummary(result.store);
    }

    process.stdout.write(pc.dim(`\nCompleted in ${elapsed}s\n`));
  } catch (error) {
    logger.error((error as Error).message);
    process.exitCode = 1;
  } finally {
    // Runs whether the pipeline finished, failed, or threw. A local model
    // stays loaded and keeps working otherwise - measured at ~3.9 GB still
    // held after the platform had stopped.
    await releaseAll(logger);
  }
}

function buildConfig(opts: GenerateOptions): PlatformConfig {
  const overrides: Record<string, unknown> = {};

  if (opts.workspace) overrides.workspaceDir = opts.workspace;

  const ingestion: Record<string, unknown> = {};
  if (opts.includeTests) ingestion.includeExistingTests = true;
  if (opts.exclude?.length) ingestion.excludeGlobs = opts.exclude;
  if (Object.keys(ingestion).length) overrides.ingestion = ingestion;

  const testIntelligence: Record<string, unknown> = {};
  if (opts.budget) {
    const budget = Number(opts.budget);
    if (!Number.isFinite(budget) || budget < 1) fail('--budget must be a positive number');
    testIntelligence.scenarioBudgetPerFeature = budget;
  }
  if (opts.minTestability) testIntelligence.minTestability = opts.minTestability;
  if (Object.keys(testIntelligence).length) overrides.testIntelligence = testIntelligence;

  const scriptGeneration: Record<string, unknown> = {};
  if (opts.appUrl) scriptGeneration.baseUrl = opts.appUrl;
  if (Object.keys(scriptGeneration).length) overrides.scriptGeneration = scriptGeneration;

  const llm: Record<string, unknown> = {};
  if (opts.provider) {
    llm.provider = opts.provider;
    // A named provider without a model gets that provider's default rather than
    // inheriting the heuristic engine's placeholder.
    if (!opts.model) llm.model = PROVIDER_DEFAULT_MODELS[opts.provider];
  }
  if (opts.model) llm.model = opts.model;
  if (opts.apiKeyEnv) llm.apiKeyEnv = opts.apiKeyEnv;
  if (opts.baseUrl) llm.baseUrl = opts.baseUrl;
  if (opts.maxTokens) {
    const tokens = Number(opts.maxTokens);
    if (!Number.isFinite(tokens) || tokens < 1) fail('--max-tokens must be a positive number');
    llm.maxTotalTokens = tokens;
  }
  if (opts.maxCost) {
    const cost = Number(opts.maxCost);
    if (!Number.isFinite(cost) || cost < 0) fail('--max-cost must be a non-negative number');
    llm.maxCostUsd = cost;
  }
  if (Object.keys(llm).length) overrides.llm = llm;

  const generation: Record<string, unknown> = {};
  if (opts.generationMode) generation.mode = opts.generationMode;
  if (opts.allowSilentFallback) generation.allowSilentFallback = true;
  if (Object.keys(generation).length) overrides.generation = generation;

  if (opts.offline) {
    overrides.security = { ...(overrides.security as object), offlineOnly: true };
    if (!opts.provider) {
      overrides.llm = { ...(overrides.llm as object), provider: 'heuristic' };
    }
  }

  return loadConfig(opts.config, overrides as Partial<PlatformConfig>);
}

function readModuleOverrides(filePath: string): Record<string, string> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) fail(`Module overrides file not found: ${filePath}`);

  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      fail(`${filePath} must contain a JSON object mapping file paths to module names.`);
    }
    return parsed as Record<string, string>;
  } catch (error) {
    fail(`Could not read ${filePath}: ${(error as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function printBanner(source: string | undefined, resumeRunId: string | undefined, config: PlatformConfig): void {
  process.stdout.write(
    `\n${pc.bold('Universal AI Application Testing & Intelligence Platform')} ${pc.dim(`v${PLATFORM_VERSION} · Phase 1`)}\n`,
  );
  if (source) process.stdout.write(`${pc.dim('Source:')}   ${source}\n`);
  if (resumeRunId) process.stdout.write(`${pc.dim('Resuming:')} ${resumeRunId}\n`);
  process.stdout.write(
    `${pc.dim('Provider:')} ${config.llm.provider}${config.llm.provider !== 'heuristic' ? ` (${config.llm.model})` : ''}\n`,
  );

  // Confirm a .env was picked up. Names only — never values.
  if (envResult.file && envResult.applied.length) {
    process.stdout.write(
      `${pc.dim('Env:')}      ${path.basename(envResult.file)} → ${envResult.applied.join(', ')}\n`,
    );
  }

  // A key present but unused is almost always a mistake worth flagging.
  if (config.llm.provider === 'heuristic') {
    const keys = availableCredentials().filter((name) => name.endsWith('_API_KEY'));
    if (keys.length) {
      const suggestion = keys[0].replace('_API_KEY', '').toLowerCase();
      process.stdout.write(
        pc.dim(`           ${keys.join(', ')} found but unused — add --provider ${suggestion} to use it\n`),
      );
    }
  }
}

function printSummary(summary: SummaryShape, runDir: string): void {
  const c = summary.counts;

  process.stdout.write(`\n${pc.bold('─'.repeat(64))}\n`);
  process.stdout.write(`${pc.bold(summary.application_name)}\n\n`);

  const row = (label: string, value: string | number, color?: (s: string) => string): void => {
    const rendered = color ? color(String(value)) : String(value);
    process.stdout.write(`  ${label.padEnd(30)} ${rendered}\n`);
  };

  process.stdout.write(pc.dim('  DISCOVERED\n'));
  row('Files analysed', c.files_scanned.toLocaleString());
  row('Files skipped', c.files_skipped.toLocaleString());
  row('Modules', c.modules);
  row('Features', c.features);

  process.stdout.write(pc.dim('\n  GENERATED\n'));
  row('Scenarios proposed', c.specifications_generated);
  row('Rejected by guardrails', c.specifications_rejected, c.specifications_rejected ? pc.yellow : undefined);
  row('Specifications approved', c.specifications_approved, pc.green);

  process.stdout.write(pc.dim('\n  DELIVERED\n'));
  row('Spec files', c.scripts_generated);
  row('Scripts approved', c.scripts_approved, pc.green);
  row('Scripts needing review', c.scripts_needing_review, c.scripts_needing_review ? pc.yellow : undefined);
  row('Tests fully traced', c.tests_delivered, pc.green);

  if (summary.prerequisites?.length) {
    process.stdout.write(pc.dim('\n  BEFORE RUNNING\n'));
    for (const prerequisite of summary.prerequisites) {
      process.stdout.write(`  ${pc.yellow('›')} ${prerequisite}\n`);
    }
  }

  process.stdout.write(pc.dim('\n  OUTPUT\n'));
  process.stdout.write(`  ${pc.cyan(summary.output_directory)}\n`);
  process.stdout.write(`  ${pc.dim('report:')}  ${path.join(runDir, 'reports', 'summary.html')}\n`);
  process.stdout.write(`${pc.bold('─'.repeat(64))}\n`);
}

/** Shown when the run stopped before packaging, e.g. `analyze`. */
function printDiscoverySummary(store: RunStore): void {
  const registry = store.tryRead<{
    application_name: string;
    stats: Record<string, number>;
    features: Array<{ name: string; testability: string; module_id: string; validations: unknown[] }>;
    modules: Array<{ module_id: string; name: string; technologies: string[]; files: string[] }>;
    unknowns: Array<{ subject: string; reason: string }>;
  }>('registry');

  if (!registry) return;

  process.stdout.write(`\n${pc.bold('─'.repeat(64))}\n`);
  process.stdout.write(`${pc.bold(registry.application_name)}\n\n`);

  process.stdout.write(pc.dim('  MODULES\n'));
  for (const module of registry.modules.slice(0, 12)) {
    const featureCount = registry.features.filter((f) => f.module_id === module.module_id).length;
    process.stdout.write(
      `  ${module.name.padEnd(34).slice(0, 34)} ${String(module.files.length).padStart(4)} files` +
        `  ${String(featureCount).padStart(3)} features  ${pc.dim(module.technologies.join('/') || '—')}\n`,
    );
  }
  if (registry.modules.length > 12) {
    process.stdout.write(pc.dim(`  … and ${registry.modules.length - 12} more\n`));
  }

  const byTestability = registry.features.reduce<Record<string, number>>((acc, f) => {
    acc[f.testability] = (acc[f.testability] ?? 0) + 1;
    return acc;
  }, {});

  process.stdout.write(pc.dim('\n  FEATURE TESTABILITY\n'));
  for (const level of ['high', 'medium', 'limited', 'unsupported']) {
    if (!byTestability[level]) continue;
    const color = level === 'high' ? pc.green : level === 'unsupported' ? pc.dim : pc.yellow;
    process.stdout.write(`  ${level.padEnd(30)} ${color(String(byTestability[level]))}\n`);
  }

  if (registry.unknowns.length) {
    process.stdout.write(pc.dim('\n  RECORDED UNKNOWNS\n'));
    for (const unknown of registry.unknowns.slice(0, 5)) {
      process.stdout.write(`  ${pc.yellow('?')} ${unknown.subject}\n`);
    }
    if (registry.unknowns.length > 5) {
      process.stdout.write(pc.dim(`  … and ${registry.unknowns.length - 5} more\n`));
    }
  }

  process.stdout.write(`\n  ${pc.dim('Full registry:')} ${store.artifactPath('registry')}\n`);
  process.stdout.write(`${pc.bold('─'.repeat(64))}\n`);
}

interface SummaryShape {
  application_name: string;
  output_directory: string;
  prerequisites?: string[];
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
}

/** Open the default browser, per platform. Failure is never fatal. */
function openBrowser(url: string): void {
  const { spawn } = require('node:child_process') as typeof import('node:child_process');

  const [command, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '""', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];

  try {
    spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // Headless or locked-down environment — the URL is already printed.
  }
}

/** Probe for a usable Python 3, for the `doctor` report. */
function detectPython(): { command: string; version: string } | undefined {
  const { spawnSync } = require('node:child_process') as typeof import('node:child_process');

  for (const command of ['python3', 'python', 'py']) {
    try {
      const result = spawnSync(command, ['-c', 'import sys;print(".".join(map(str,sys.version_info[:3])))'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      const version = result.stdout?.trim();
      if (result.status === 0 && version?.startsWith('3')) return { command, version };
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

function fail(message: string): never {
  process.stderr.write(`${pc.red('✖')} ${message}\n`);
  process.exit(1);
}

program.parseAsync(process.argv).catch((error: Error) => {
  process.stderr.write(`${pc.red('✖')} ${error.message}\n`);
  process.exit(1);
});
