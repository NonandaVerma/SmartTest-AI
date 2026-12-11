import * as fs from 'node:fs';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import { simpleGit } from 'simple-git';
import type { RepositorySourceKind } from '../core/types';
import { isInside, toPosix } from '../core/paths';
import type { Logger } from '../core/logger';
import { classifySourceError, redactSourceErrorMessage } from './source-errors';
import { detectHost, parseRepositoryUrl } from './url-parsing';

/**
 * Repository acquisition: turn whatever the user supplied into a local
 * directory the rest of the pipeline can read.
 *
 * Two credential paths exist on purpose. `tokenEnv` (CLI) reads a token from
 * an environment variable, so nothing sensitive lands in shell history. A UI
 * session instead submits a `credential` directly — there is no shell to leak
 * into, and no one should have to export an environment variable to use a
 * browser form. Both are stripped from every value that gets persisted or
 * displayed, because the source reference ends up in the run manifest and in
 * reports.
 */

export interface Credential {
  username?: string;
  token: string;
  /**
   * Explicit host override. `detectHost()` works from the URL's hostname
   * (`gitlab.` must appear in it), which fails for a self-hosted instance
   * with an unrelated domain name — the one case this exists to cover, since
   * the credential-prefix format genuinely differs per host and guessing
   * wrong means an otherwise-valid token gets rejected.
   */
  host?: RepositorySourceKind;
}

export interface AcquireOptions {
  /** URL, archive path, or local directory. */
  reference: string;
  /** Destination for clones/extractions. Local paths are used in place. */
  workDir: string;
  branch?: string;
  /** Shallow clone depth. 1 is enough: the platform analyses a snapshot. */
  depth?: number;
  /** Env var name holding a PAT/token for private repositories (CLI path). */
  tokenEnv?: string;
  /** A credential submitted directly, e.g. from the UI's connect-source modal. */
  credential?: Credential;
  logger: Logger;
}

export interface AcquireResult {
  kind: RepositorySourceKind;
  /** Absolute path to the extracted/cloned tree. */
  localPath: string;
  /** Credential-free reference safe to persist. */
  sanitizedReference: string;
  commit?: string;
  branch?: string;
}

export async function acquireRepository(options: AcquireOptions): Promise<AcquireResult> {
  const { reference, logger } = options;

  if (isGitUrl(reference)) {
    return cloneGitRepository(options);
  }

  const resolved = path.resolve(reference);
  if (!fs.existsSync(resolved)) {
    throw new Error(
      `Cannot access "${reference}". Provide a git URL, a path to a .zip archive, or an existing directory.`,
    );
  }

  const stat = fs.statSync(resolved);

  if (stat.isDirectory()) {
    logger.info(`Using local repository at ${resolved}`);
    const gitInfo = await readLocalGitInfo(resolved);
    return {
      kind: 'local-path',
      localPath: resolved,
      sanitizedReference: toPosix(resolved),
      ...gitInfo,
    };
  }

  if (stat.isFile() && resolved.toLowerCase().endsWith('.zip')) {
    return extractZip(resolved, options.workDir, logger);
  }

  throw new Error(`Unsupported source "${reference}". Expected a git URL, a .zip archive, or a directory.`);
}

export interface ProbeOptions {
  reference: string;
  tokenEnv?: string;
  credential?: Credential;
  logger: Logger;
}

export interface ProbeResult {
  kind: 'git' | 'local-path' | 'zip';
  /** The repository URL this will actually clone — shown back to the user, since it may differ from what they typed. */
  cleanUrl?: string;
  host?: RepositorySourceKind;
  /** Every branch found on the remote. */
  branches?: string[];
  /** The remote's HEAD branch. */
  defaultBranch?: string;
  /** A branch the input URL itself named (a "browse this branch" page), if any. */
  detectedBranch?: string;
  /** True when the input had to be rewritten from a browse-this-branch page into a clonable URL. */
  wasPageUrl?: boolean;
}

/**
 * Confirm a source can actually be reached, and — for a git URL — what
 * branches exist, without doing a full clone. This is what lets the UI ask
 * "which branch?" and "do you need to sign in?" BEFORE committing to a clone,
 * instead of discovering either one from a confusing failure afterward.
 *
 * Local paths and archives are handled the same entry point so the UI never
 * has to branch on source type itself — it always calls one "connect" step.
 */
export async function probeRepository(options: ProbeOptions): Promise<ProbeResult> {
  const { reference, tokenEnv, credential, logger } = options;

  if (!isGitUrl(reference)) {
    const resolved = path.resolve(reference);
    if (!fs.existsSync(resolved)) {
      throw new SourceAcquisitionError(`Cannot access "${reference}".`, {
        category: 'LOCAL_PATH_NOT_FOUND',
        title: 'Path not found',
        message: `No file or folder exists at "${reference}".`,
        guidance: 'Check the path for typos and confirm it is reachable from this machine.',
        retryable: false,
        requiresCredentials: false,
      });
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) return { kind: 'local-path' };
    if (stat.isFile() && resolved.toLowerCase().endsWith('.zip')) return { kind: 'zip' };

    throw new SourceAcquisitionError(`Unsupported source "${reference}".`, {
      category: 'LOCAL_PATH_NOT_FOUND',
      title: 'Unsupported file type',
      message: 'This file is not a .zip archive.',
      guidance: 'Provide a folder, a git URL, or a .zip archive.',
      retryable: false,
      requiresCredentials: false,
    });
  }

  const parsed = parseRepositoryUrl(reference);
  const cloneUrl = buildAuthenticatedUrl(parsed.cleanUrl, tokenEnv, credential);

  const git = simpleGit();
  try {
    const raw = await git.listRemote(['--symref', '--heads', cloneUrl]);
    const { branches, defaultBranch } = parseLsRemoteOutput(raw);

    logger.success(`Found ${branches.length} branch(es) at ${sanitizeGitUrl(parsed.cleanUrl)}`);

    return {
      kind: 'git',
      cleanUrl: parsed.cleanUrl,
      host: parsed.host,
      branches,
      defaultBranch,
      detectedBranch: parsed.branch,
      wasPageUrl: parsed.wasPageUrl,
    };
  } catch (error) {
    const classification = classifySourceError(error, {
      hadCredentials: Boolean(credential?.token || (tokenEnv && process.env[tokenEnv])),
      wasPageUrl: parsed.wasPageUrl,
      host: parsed.host,
    });
    const secrets = [credential?.token, tokenEnv ? process.env[tokenEnv] : undefined].filter((s): s is string => Boolean(s));
    const message = redactSourceErrorMessage(String((error as Error).message), secrets);
    throw new SourceAcquisitionError(`Could not read ${sanitizeGitUrl(parsed.cleanUrl)}: ${message}`, classification);
  }
}

/**
 * Parse the output of `git ls-remote --symref --heads <url>` into the two
 * things the UI's branch picker needs. Pulled out as a pure function so it is
 * testable against captured real output, without a network call or a local
 * git fixture repo.
 */
export function parseLsRemoteOutput(raw: string): { branches: string[]; defaultBranch?: string } {
  const branches: string[] = [];
  let defaultBranch: string | undefined;

  for (const line of raw.split('\n')) {
    const symref = line.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD\b/);
    if (symref) {
      defaultBranch = symref[1];
      continue;
    }
    const head = line.match(/refs\/heads\/(\S+)\s*$/);
    if (head) branches.push(head[1]);
  }

  return { branches, defaultBranch };
}

function isGitUrl(reference: string): boolean {
  return (
    /^https?:\/\//i.test(reference) ||
    /^git@/.test(reference) ||
    /^ssh:\/\//i.test(reference) ||
    /^git:\/\//i.test(reference)
  );
}

/** Removes `user:token@` from an https URL so it is safe to log and persist. */
export function sanitizeGitUrl(url: string): string {
  return url.replace(/^(https?:\/\/)[^/@]*@/i, '$1');
}

/** What to put in the username slot of the URL for token auth — hosts disagree. */
export function credentialPrefix(host: RepositorySourceKind, username: string | undefined, token: string): string {
  if (host === 'git-gitlab') return username ? `${username}:${token}` : `oauth2:${token}`;
  if (host === 'git-bitbucket') return username ? `${username}:${token}` : `x-token-auth:${token}`;
  return `${token}:x-oauth-basic`;
}

/**
 * Inject credentials for a private repository, from whichever source was
 * given. At most one of `tokenEnv` / `credential` is normally set; if both
 * are (unusual), the explicit credential wins as the fresher, more specific
 * input.
 */
function buildAuthenticatedUrl(url: string, tokenEnv?: string, credential?: Credential): string {
  if (!/^https?:\/\//i.test(url)) return url;

  const token = credential?.token ?? (tokenEnv ? process.env[tokenEnv] : undefined);
  if (!token) {
    if (tokenEnv && !credential) {
      throw new Error(`Environment variable ${tokenEnv} is not set, but --token-env ${tokenEnv} was requested.`);
    }
    return url;
  }

  const prefix = credentialPrefix(credential?.host ?? detectHost(url), credential?.username, token);
  return url.replace(/^(https?:\/\/)/i, `$1${prefix}@`);
}

/**
 * Thrown by any failed acquisition attempt, carrying the classification
 * alongside the message rather than leaving a caller to re-parse it from
 * text. The CLI only ever reads `.message`; the UI server reads
 * `.classification` to render the proper modal/error card instead of a raw
 * stack trace.
 */
export class SourceAcquisitionError extends Error {
  constructor(
    message: string,
    readonly classification: ReturnType<typeof classifySourceError>,
  ) {
    super(message);
    this.name = 'SourceAcquisitionError';
  }
}

async function cloneGitRepository(options: AcquireOptions): Promise<AcquireResult> {
  const { reference, workDir, depth = 1, tokenEnv, credential, logger } = options;

  // Defence in depth: a "browse this branch" page URL is stripped here too,
  // not only in the UI's probe step, so a CLI user pasting one directly gets
  // the same correction rather than a confusing protocol-level failure.
  const parsed = parseRepositoryUrl(reference);
  const branch = options.branch ?? parsed.branch;

  const sanitized = sanitizeGitUrl(parsed.cleanUrl);
  const target = path.join(workDir, 'source');

  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
  fs.mkdirSync(target, { recursive: true });

  const cloneUrl = buildAuthenticatedUrl(parsed.cleanUrl, tokenEnv, credential);
  logger.info(`Cloning ${sanitized}${branch ? ` (branch ${branch})` : ''}…`);

  const git = simpleGit();
  const args = ['--depth', String(depth), '--single-branch'];
  if (branch) args.push('--branch', branch);

  try {
    await git.clone(cloneUrl, target, args);
  } catch (error) {
    const classification = classifySourceError(error, {
      hadCredentials: Boolean(credential?.token || (tokenEnv && process.env[tokenEnv])),
      wasPageUrl: parsed.wasPageUrl,
      host: parsed.host,
    });
    const secrets = [credential?.token, tokenEnv ? process.env[tokenEnv] : undefined].filter((s): s is string => Boolean(s));
    const message = redactSourceErrorMessage(String((error as Error).message), secrets);
    throw new SourceAcquisitionError(`Clone failed for ${sanitized}: ${message}`, classification);
  }

  const info = await readLocalGitInfo(target);
  logger.success(`Cloned to ${target}${info.commit ? ` @ ${info.commit.slice(0, 8)}` : ''}`);

  return {
    kind: parsed.host,
    localPath: target,
    sanitizedReference: sanitized,
    ...info,
  };
}

async function readLocalGitInfo(dir: string): Promise<{ commit?: string; branch?: string }> {
  if (!fs.existsSync(path.join(dir, '.git'))) return {};
  try {
    const git = simpleGit(dir);
    const [commit, branchSummary] = await Promise.all([
      git.revparse(['HEAD']).catch(() => undefined),
      git.branch().catch(() => undefined),
    ]);
    return { commit: commit?.trim(), branch: branchSummary?.current };
  } catch {
    // A repo without commits, or a shallow clone with an odd state, is fine.
    return {};
  }
}

function extractZip(archivePath: string, workDir: string, logger: Logger): AcquireResult {
  const target = path.join(workDir, 'source');
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
  fs.mkdirSync(target, { recursive: true });

  logger.info(`Extracting ${path.basename(archivePath)}…`);

  const zip = new AdmZip(archivePath);
  let extracted = 0;
  let rejected = 0;

  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;

    const destination = path.resolve(target, entry.entryName);

    // Zip-slip: an entry named "../../etc/passwd" must never escape the root.
    if (!isInside(target, destination)) {
      rejected++;
      logger.warn(`Rejected archive entry outside extraction root: ${entry.entryName}`);
      continue;
    }

    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, entry.getData());
    extracted++;
  }

  if (extracted === 0) {
    throw new Error(`Archive ${path.basename(archivePath)} contained no extractable files.`);
  }

  logger.success(`Extracted ${extracted} files${rejected ? ` (${rejected} unsafe entries rejected)` : ''}`);

  return {
    kind: 'zip',
    localPath: target,
    sanitizedReference: path.basename(archivePath),
  };
}

/**
 * Find the directory the application actually lives in.
 *
 * Archives routinely wrap everything in a single top-level folder
 * (`my-app-main/`), and treating that wrapper as the root corrupts every
 * repository-relative path downstream.
 */
export function resolveRootDirectory(localPath: string): string {
  let current = localPath;

  for (let depth = 0; depth < 3; depth++) {
    const entries = fs.readdirSync(current, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));

    const directories = entries.filter((e) => e.isDirectory());
    const files = entries.filter((e) => e.isFile());

    // Descend only through a lone wrapper directory with no sibling files.
    if (directories.length === 1 && files.length === 0) {
      current = path.join(current, directories[0].name);
      continue;
    }
    break;
  }

  return current;
}
