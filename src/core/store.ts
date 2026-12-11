import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RunManifest, StageName, StageRecord } from './types';

export const PLATFORM_VERSION = '0.1.0';

/** Stage order is fixed; the pipeline and the resume logic both rely on it. */
export const STAGE_ORDER: StageName[] = [
  'ingestion',
  'technology',
  'modules',
  'analysis',
  'registry',
  'test-intelligence',
  'spec-validation',
  'script-generation',
  'script-validation',
  'qualification',
  'traceability',
  'packaging',
];

export const STAGE_TITLES: Record<StageName, string> = {
  ingestion: 'Project Ingestion & Repository Manager',
  technology: 'Technology & Framework Detection',
  modules: 'Application Structure & Module Identification',
  analysis: 'Deep Source Code Analysis',
  registry: 'Application Functionality Registry',
  'test-intelligence': 'AI Test Intelligence & Test Case Generation',
  'spec-validation': 'Test Specification Validation & Optimization',
  'script-generation': 'Playwright Test Script Generation',
  'script-validation': 'Generated Script Quality Validation',
  qualification: 'Test Case Qualification',
  traceability: 'Test Coverage & Traceability',
  packaging: 'Final Test Package & Reporting',
};

const STAGE_ARTIFACT: Record<StageName, string> = {
  ingestion: '01-repository-inventory.json',
  technology: '02-technology-registry.json',
  modules: '03-module-inventory.json',
  analysis: '04-code-analysis.json',
  registry: '05-functionality-registry.json',
  'test-intelligence': '06-test-intelligence.json',
  'spec-validation': '07-spec-validation.json',
  'script-generation': '08-script-generation.json',
  'script-validation': '09-script-validation.json',
  // "09b" rather than "10" deliberately: renumbering would make this stage's
  // artifact collide with the traceability/packaging filenames that existing
  // run directories already have on disk, breaking resume for old runs.
  qualification: '09b-qualification.json',
  traceability: '10-traceability.json',
  packaging: '11-package-summary.json',
};

/**
 * Filesystem-backed artifact store. Each stage writes exactly one JSON artifact,
 * which makes the pipeline resumable and makes every downstream claim auditable
 * against the stage that produced it.
 */
export class RunStore {
  readonly runDir: string;
  readonly artifactsDir: string;
  readonly sourceDir: string;
  readonly outputDir: string;
  private manifest: RunManifest;

  constructor(
    readonly runId: string,
    workspaceDir: string,
    init?: { applicationName?: string; sourceReference?: string; configSnapshot?: Record<string, unknown> },
  ) {
    this.runDir = path.resolve(workspaceDir, runId);
    this.artifactsDir = path.join(this.runDir, 'artifacts');
    this.sourceDir = path.join(this.runDir, 'source');
    this.outputDir = path.join(this.runDir, 'playwright-output');

    fs.mkdirSync(this.artifactsDir, { recursive: true });

    const manifestPath = this.manifestPath();
    if (fs.existsSync(manifestPath)) {
      this.manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as RunManifest;
      // Reopening an existing run: refresh mutable metadata but keep stage history.
      if (init?.configSnapshot) this.manifest.config_snapshot = init.configSnapshot;
    } else {
      const now = new Date().toISOString();
      this.manifest = {
        run_id: runId,
        created_at: now,
        updated_at: now,
        application_name: init?.applicationName ?? 'unknown-application',
        source_reference: init?.sourceReference ?? '',
        config_snapshot: init?.configSnapshot ?? {},
        stages: STAGE_ORDER.map((stage) => ({ stage, status: 'pending' as const })),
        phase: 1,
        platform_version: PLATFORM_VERSION,
      };
      this.persistManifest();
    }
  }

  private manifestPath(): string {
    return path.join(this.runDir, 'run-manifest.json');
  }

  private persistManifest(): void {
    this.manifest.updated_at = new Date().toISOString();
    fs.writeFileSync(this.manifestPath(), JSON.stringify(this.manifest, null, 2), 'utf8');
  }

  getManifest(): RunManifest {
    return this.manifest;
  }

  setApplicationName(name: string): void {
    this.manifest.application_name = name;
    this.persistManifest();
  }

  setSourceReference(reference: string): void {
    this.manifest.source_reference = reference;
    this.persistManifest();
  }

  artifactPath(stage: StageName): string {
    return path.join(this.artifactsDir, STAGE_ARTIFACT[stage]);
  }

  hasArtifact(stage: StageName): boolean {
    return fs.existsSync(this.artifactPath(stage));
  }

  write<T>(stage: StageName, data: T): void {
    fs.writeFileSync(this.artifactPath(stage), JSON.stringify(data, null, 2), 'utf8');
  }

  read<T>(stage: StageName): T {
    const file = this.artifactPath(stage);
    if (!fs.existsSync(file)) {
      throw new Error(
        `Missing artifact for stage "${stage}" (${STAGE_ARTIFACT[stage]}). ` +
          `Run the pipeline from an earlier stage, or drop --resume.`,
      );
    }
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  }

  tryRead<T>(stage: StageName): T | undefined {
    return this.hasArtifact(stage) ? this.read<T>(stage) : undefined;
  }

  /** Free-form reports that are not stage artifacts (security, audit, html). */
  writeReport(relativePath: string, content: string): string {
    const target = path.join(this.runDir, 'reports', relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    return target;
  }

  /** Writes into the deliverable Playwright package directory. */
  writeOutputFile(relativePath: string, content: string): string {
    const target = path.join(this.outputDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    return target;
  }

  getStage(stage: StageName): StageRecord {
    const record = this.manifest.stages.find((s) => s.stage === stage);
    if (!record) throw new Error(`Unknown stage: ${stage}`);
    return record;
  }

  startStage(stage: StageName): void {
    const record = this.getStage(stage);
    record.status = 'running';
    record.started_at = new Date().toISOString();
    delete record.error;
    this.persistManifest();
  }

  completeStage(stage: StageName, summary?: Record<string, unknown>): void {
    const record = this.getStage(stage);
    record.status = 'completed';
    record.finished_at = new Date().toISOString();
    record.duration_ms = record.started_at
      ? new Date(record.finished_at).getTime() - new Date(record.started_at).getTime()
      : undefined;
    record.artifact = STAGE_ARTIFACT[stage];
    if (summary) record.summary = summary;
    this.persistManifest();
  }

  failStage(stage: StageName, error: unknown): void {
    const record = this.getStage(stage);
    record.status = 'failed';
    record.finished_at = new Date().toISOString();
    record.error = error instanceof Error ? error.message : String(error);
    this.persistManifest();
  }

  skipStage(stage: StageName, reason: string): void {
    const record = this.getStage(stage);
    record.status = 'skipped';
    record.summary = { reason };
    this.persistManifest();
  }

  /** True when a completed artifact exists and can be reused under --resume. */
  isReusable(stage: StageName): boolean {
    return this.getStage(stage).status === 'completed' && this.hasArtifact(stage);
  }
}

/** Finds the most recently created run directory, for `--resume` without an id. */
export function findLatestRun(workspaceDir: string): string | undefined {
  const root = path.resolve(workspaceDir);
  if (!fs.existsSync(root)) return undefined;

  const candidates = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('run_'))
    .map((entry) => ({
      name: entry.name,
      mtime: fs.statSync(path.join(root, entry.name)).mtimeMs,
    }))
    .sort((a, b) => b.mtime - a.mtime);

  return candidates[0]?.name;
}

export function listRuns(workspaceDir: string): RunManifest[] {
  const root = path.resolve(workspaceDir);
  if (!fs.existsSync(root)) return [];

  const manifests: RunManifest[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(root, entry.name, 'run-manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      manifests.push(JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as RunManifest);
    } catch {
      // A corrupt manifest should not hide the other runs.
    }
  }
  return manifests.sort((a, b) => b.created_at.localeCompare(a.created_at));
}
