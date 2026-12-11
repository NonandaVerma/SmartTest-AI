import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import { classifyFile, detectLanguage, MANIFEST_FILENAMES } from '../core/languages';
import { relativeTo, toPosix } from '../core/paths';
import type { FileRecord, RepositoryInventory, SkipReason, SkippedFileRecord } from '../core/types';
import { scanContentForSecrets } from '../m12-security/secrets';
import type { SecurityContext } from '../m12-security/audit';
import {
  filterDirectory,
  filterFile,
  formatBytes,
  isAmbiguousDirectory,
  looksBinary,
  looksMinified,
  resolveAmbiguousDirectory,
  type FilterOptions,
} from './filters';
import { acquireRepository, resolveRootDirectory, type AcquireOptions } from './acquire';
import { extractSafeConfigValues, isConfigValueSource } from './config-values';

export type { Credential, ProbeOptions, ProbeResult } from './acquire';
export { credentialPrefix, parseLsRemoteOutput, probeRepository, SourceAcquisitionError } from './acquire';
export type { SourceErrorCategory, SourceErrorClassification } from './source-errors';
export { parseRepositoryUrl } from './url-parsing';

/**
 * MODULE 01 - Project Ingestion & Repository Manager
 *
 * Produces a normalized repository inventory: every file that will be analysed,
 * and every file that was skipped together with the reason. The skip manifest is
 * a first-class deliverable, not a debug log - it is how a reviewer confirms the
 * platform did not quietly ignore half the application.
 */

export interface IngestionOptions extends Omit<AcquireOptions, 'workDir'> {
  config: PlatformConfig;
  workDir: string;
  runId: string;
  security: SecurityContext;
}

export async function runIngestion(options: IngestionOptions): Promise<RepositoryInventory> {
  const { config, logger, security, runId } = options;

  const acquired = await acquireRepository({
    reference: options.reference,
    workDir: options.workDir,
    branch: options.branch,
    depth: options.depth,
    tokenEnv: options.tokenEnv,
    credential: options.credential,
    logger,
  });

  security.audit('repository.acquired', acquired.sanitizedReference, {
    kind: acquired.kind,
    commit: acquired.commit,
  });

  const rootDirectory = resolveRootDirectory(acquired.localPath);
  if (rootDirectory !== acquired.localPath) {
    logger.info(`Application root resolved to ${toPosix(path.relative(acquired.localPath, rootDirectory))}/`);
  }

  const filterOptions: FilterOptions = {
    maxFileSizeBytes: config.ingestion.maxFileSizeBytes,
    includeExistingTests: config.ingestion.includeExistingTests,
    excludePatterns: config.ingestion.excludeGlobs,
  };

  const walker = new RepositoryWalker(rootDirectory, filterOptions, config, logger, security);
  walker.walk();

  const inventory = walker.buildInventory(runId, {
    kind: acquired.kind,
    reference: acquired.sanitizedReference,
    resolved_root: toPosix(rootDirectory),
    commit: acquired.commit,
    branch: acquired.branch,
    ingested_at: new Date().toISOString(),
  });

  logger.success(
    `Inventoried ${inventory.stats.total_scanned} files ` +
      `(${formatBytes(inventory.stats.total_bytes_scanned)}), skipped ${inventory.stats.total_skipped}`,
  );

  // Surface the top skip reasons - an unexpectedly large bucket usually means a
  // filter is wrong for this repository, and silently proceeding would be worse.
  const topReasons = Object.entries(inventory.stats.skipped_by_reason)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);
  for (const [reason, count] of topReasons) {
    logger.debug(`  skipped ${count} × ${reason}`);
  }

  return inventory;
}

class RepositoryWalker {
  private readonly files: FileRecord[] = [];
  private readonly skipped: SkippedFileRecord[] = [];
  private readonly configurationFiles: string[] = [];
  /** Routing values recovered from excluded credential-bearing config files. */
  private readonly configValues: Record<string, string> = {};
  private totalSeen = 0;
  private bytesScanned = 0;
  private limitReached = false;

  constructor(
    private readonly root: string,
    private readonly filterOptions: FilterOptions,
    private readonly config: PlatformConfig,
    private readonly logger: Logger,
    private readonly security: SecurityContext,
  ) {}

  walk(): void {
    this.walkDirectory(this.root);
    if (this.limitReached) {
      this.logger.warn(
        `File limit of ${this.config.ingestion.maxFiles} reached; remaining files were not inventoried.`,
      );
    }
  }

  private walkDirectory(absoluteDir: string): void {
    if (this.limitReached) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
    } catch (error) {
      this.recordSkip(relativeTo(this.root, absoluteDir), 'unreadable', (error as Error).message);
      return;
    }

    for (const entry of entries) {
      if (this.limitReached) return;

      const absolute = path.join(absoluteDir, entry.name);
      const relative = relativeTo(this.root, absolute);

      if (entry.isSymbolicLink()) {
        // Symlinks invite cycles and escapes; record and move on.
        this.recordSkip(relative, 'unreadable', 'symbolic link');
        continue;
      }

      if (entry.isDirectory()) {
        this.handleDirectory(entry.name, absolute, relative);
        continue;
      }

      if (entry.isFile()) {
        this.handleFile(entry.name, absolute, relative);
      }
    }
  }

  private handleDirectory(name: string, absolute: string, relative: string): void {
    const decision = filterDirectory(name, relative, this.filterOptions);

    if (decision.skip) {
      this.recordDirectorySkip(relative, decision.reason!, decision.detail);
      return;
    }

    // CommandBox installs the ColdBox framework itself into `<root>/coldbox/`
    // (containing `system/` and its own `box.json`), which is a dependency
    // tree rather than application source.
    if (name.toLowerCase() === 'coldbox' && fs.existsSync(path.join(absolute, 'system'))) {
      this.recordDirectorySkip(relative, 'dependency-directory', 'installed ColdBox framework');
      return;
    }

    // Ambiguous names (`vendor`, `build`, `packages`) need a content peek before
    // we can tell dependency soup from genuine application source.
    if (isAmbiguousDirectory(name)) {
      const extensions = this.peekExtensions(absolute);
      const resolved = resolveAmbiguousDirectory(name, extensions);
      if (resolved.skip) {
        this.recordDirectorySkip(relative, resolved.reason!, resolved.detail);
        return;
      }
      this.logger.debug(`Kept ambiguous directory ${relative || name}/ - contains application source`);
    }

    this.walkDirectory(absolute);
  }

  private peekExtensions(absoluteDir: string): string[] {
    try {
      return fs
        .readdirSync(absoluteDir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .slice(0, 200)
        .map((e) => path.extname(e.name).toLowerCase());
    } catch {
      return [];
    }
  }

  private recordDirectorySkip(relative: string, reason: SkipReason, detail?: string): void {
    // Record the directory once rather than enumerating thousands of children.
    this.skipped.push({ path: `${relative}/`, reason, detail });
    this.logger.trace(`skip dir ${relative}/ (${reason})`);
  }

  private handleFile(name: string, absolute: string, relative: string): void {
    this.totalSeen++;

    if (this.files.length >= this.config.ingestion.maxFiles) {
      this.limitReached = true;
      return;
    }

    const ext = path.extname(name).toLowerCase();

    let size: number;
    try {
      size = fs.statSync(absolute).size;
    } catch (error) {
      this.recordSkip(relative, 'unreadable', (error as Error).message);
      return;
    }

    const decision = filterFile(relative, name, ext, size, this.filterOptions);
    if (decision.skip) {
      this.recordSkip(relative, decision.reason!, decision.detail, size);
      if (decision.reason === 'secret-bearing') {
        this.security.withhold(relative, 'credential-bearing filename');
        // The file stays excluded, withheld and unanalysed. Only vetted
        // routing values are lifted out of it - a base URL is what makes a
        // frontend's composed endpoints resolvable, and excluding the file
        // wholesale is why no call could bind to a backend route.
        this.collectConfigValues(name, absolute, size);
      }
      return;
    }

    const category = classifyFile(relative, ext);

    // Pre-existing tests are excluded by default (per spec) but still recorded,
    // because knowing the app already has tests is itself useful information.
    if (category === 'test' && !this.filterOptions.includeExistingTests) {
      this.recordSkip(relative, 'existing-test-artifact', 'pre-existing test file', size);
      return;
    }

    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(absolute);
    } catch (error) {
      this.recordSkip(relative, 'unreadable', (error as Error).message, size);
      return;
    }

    if (looksBinary(buffer)) {
      this.recordSkip(relative, 'binary', 'binary content detected', size);
      return;
    }

    const content = buffer.toString('utf8');

    if (looksMinified(content)) {
      this.recordSkip(relative, 'minified', 'minified or bundled content detected', size);
      return;
    }

    let containsSecrets = false;
    if (this.config.security.redactSecrets) {
      const scan = scanContentForSecrets(relative, content);
      if (scan.findings.length) {
        this.security.recordSecrets(scan.findings);
        containsSecrets = true;
      }
      if (scan.shouldExcludeFile) {
        this.security.withhold(relative, 'file contains multiple critical secrets');
        this.recordSkip(relative, 'secret-bearing', 'multiple critical secrets detected', size);
        return;
      }
    }

    const record: FileRecord = {
      path: relative,
      ext,
      size,
      hash: createHash('sha256').update(buffer).digest('hex').slice(0, 16),
      lines: countLines(content),
      language: detectLanguage(relative, ext),
      category,
    };
    if (containsSecrets) record.contains_secrets = true;

    this.files.push(record);
    this.bytesScanned += size;

    if (category === 'manifest' || category === 'config' || MANIFEST_FILENAMES.has(name.toLowerCase())) {
      this.configurationFiles.push(relative);
    }
  }

  /**
   * Mine an excluded credential-bearing file for routing values only.
   *
   * Bounded by size because a pathological "`.env`" could be anything, and
   * failures are swallowed: this is a best-effort enrichment, never a reason
   * to fail ingestion of a repository.
   */
  private collectConfigValues(fileName: string, absolutePath: string, size: number): void {
    if (!isConfigValueSource(fileName)) return;
    if (size > 256 * 1024) return;

    try {
      const values = extractSafeConfigValues(fs.readFileSync(absolutePath, 'utf8'));
      for (const [key, value] of Object.entries(values)) {
        // First definition wins, so `.env` beats `.env.production` only by
        // walk order; both are recorded as candidates for the same key and a
        // later one does not silently overwrite an earlier.
        if (!(key in this.configValues)) this.configValues[key] = value;
      }
    } catch {
      // Unreadable config is simply absent, exactly as before this existed.
    }
  }

  private recordSkip(relativePath: string, reason: SkipReason, detail?: string, size?: number): void {
    this.skipped.push({ path: relativePath, reason, detail, size });
  }

  buildInventory(runId: string, source: RepositoryInventory['source']): RepositoryInventory {
    const byExtension: Record<string, number> = {};
    const byCategory: Record<string, number> = {};
    for (const file of this.files) {
      byExtension[file.ext || '(none)'] = (byExtension[file.ext || '(none)'] ?? 0) + 1;
      byCategory[file.category] = (byCategory[file.category] ?? 0) + 1;
    }

    const skippedByReason: Record<string, number> = {};
    for (const skip of this.skipped) {
      skippedByReason[skip.reason] = (skippedByReason[skip.reason] ?? 0) + 1;
    }

    return {
      run_id: runId,
      source,
      root_directory: source.resolved_root,
      files: this.files.sort((a, b) => a.path.localeCompare(b.path)),
      skipped: this.skipped.sort((a, b) => a.path.localeCompare(b.path)),
      configuration_files: [...new Set(this.configurationFiles)].sort(),
      configuration_values: this.configValues,
      stats: {
        total_seen: this.totalSeen,
        total_scanned: this.files.length,
        total_skipped: this.skipped.length,
        total_bytes_scanned: this.bytesScanned,
        by_extension: sortRecord(byExtension),
        by_category: sortRecord(byCategory),
        skipped_by_reason: sortRecord(skippedByReason),
      },
    };
  }
}

function countLines(content: string): number {
  if (!content) return 0;
  let count = 1;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') count++;
  }
  return count;
}

function sortRecord(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).sort((a, b) => b[1] - a[1]));
}

/**
 * Read a file from the ingested repository.
 * Centralised so that every read goes through the same root, and so callers
 * cannot accidentally read a path outside the analysed tree.
 */
export function createFileReader(rootDirectory: string) {
  const cache = new Map<string, string>();

  return function readRepoFile(relativePath: string): string {
    const cached = cache.get(relativePath);
    if (cached !== undefined) return cached;

    const absolute = path.resolve(rootDirectory, relativePath);
    const normalizedRoot = path.resolve(rootDirectory);
    if (!absolute.startsWith(normalizedRoot)) {
      throw new Error(`Refusing to read outside repository root: ${relativePath}`);
    }

    const content = fs.readFileSync(absolute, 'utf8');
    // Bounded cache: enterprise repos can hold far more text than memory allows.
    if (cache.size < 4000) cache.set(relativePath, content);
    return content;
  };
}

export type RepoFileReader = ReturnType<typeof createFileReader>;
