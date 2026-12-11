import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { createGzip } from 'node:zlib';
import AdmZip from 'adm-zip';
import { availableCredentials } from '../core/env';
import type { Logger } from '../core/logger';
import { PLATFORM_VERSION, STAGE_ORDER, STAGE_TITLES } from '../core/store';
import type { QaDecisionInput, StageName } from '../core/types';
import { probeRepository, SourceAcquisitionError, type Credential } from '../m01-ingestion';
import { JobRunner, type JobEvent, type JobRequest } from './job-runner';
import { RunsReader } from './runs-api';

/** The probe step is request/response, not a streamed run — nothing here needs a visible log. */
const silentLogger: Logger = {
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
  stage() {},
  success() {},
  child() {
    return silentLogger;
  },
};

/**
 * Local web server for the UI.
 *
 * Built on Node's `http` module rather than a framework. The routing surface
 * is about twenty endpoints over files that already exist on disk; a framework
 * would add a dependency and a build step without removing much code.
 *
 * Security posture, stated plainly: this binds to 127.0.0.1 and has NO
 * authentication. It is a local developer tool. Binding it to 0.0.0.0 exposes
 * read access to every analysed repository on the machine and the ability to
 * start new runs, so `--host` requires an explicit opt-in flag.
 */

export interface UiServerOptions {
  workspaceDir: string;
  port: number;
  host: string;
  /** Set when the user explicitly asked to bind beyond localhost. */
  allowRemote: boolean;
}

interface Route {
  method: 'GET' | 'POST' | 'DELETE';
  pattern: RegExp;
  handler: (context: RouteContext) => void | Promise<void>;
}

interface RouteContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: string[];
  query: URLSearchParams;
  body: () => Promise<unknown>;
}

export function createUiServer(options: UiServerOptions): http.Server {
  const reader = new RunsReader(options.workspaceDir);
  const jobs = new JobRunner(options.workspaceDir);
  const staticDir = resolveStaticDir();

  const routes: Route[] = [
    // --- Meta -------------------------------------------------------------
    {
      method: 'GET',
      pattern: /^\/api\/meta$/,
      handler: async ({ res }) => {
        sendJson(res, 200, {
          version: PLATFORM_VERSION,
          phase: 1,
          workspace: path.resolve(options.workspaceDir),
          stages: STAGE_ORDER.map((stage, index) => ({
            stage,
            index: index + 1,
            title: STAGE_TITLES[stage],
          })),
          // Names only. Never values, never lengths beyond presence.
          credentials: availableCredentials(),
          providers: await buildProviderList(),
          busy: jobs.busy,
        });
      },
    },

    // --- Candidate projects ------------------------------------------------
    // Without this the "new analysis" form is a blank text box, and the user
    // has to know a path before the tool is any use. Discovering what is
    // already on disk makes the first run a click instead of a guess.
    {
      method: 'GET',
      pattern: /^\/api\/sources$/,
      handler: ({ res }) => sendJson(res, 200, { sources: discoverSources(reader) }),
    },

    // --- Connect source -----------------------------------------------------
    // The step that answers "can this even be reached, and which branch?"
    // BEFORE a clone is attempted — no auth modal or branch picker would be
    // possible otherwise without discovering the problem from a failed run.
    {
      method: 'POST',
      pattern: /^\/api\/source\/probe$/,
      handler: async ({ res, body }) => {
        const payload = (await body()) as { source?: string; credential?: Credential };

        if (!payload?.source || typeof payload.source !== 'string') {
          return sendJson(res, 400, { error: 'A source path or URL is required.' });
        }

        try {
          const result = await probeRepository({
            reference: payload.source,
            credential: payload.credential,
            logger: silentLogger,
          });
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          if (error instanceof SourceAcquisitionError) {
            return sendJson(res, 200, { ok: false, ...error.classification, technical: error.message });
          }
          sendJson(res, 200, {
            ok: false,
            category: 'UNKNOWN',
            title: 'Could not access this source',
            message: (error as Error).message,
            guidance: 'Check the source and try again.',
            retryable: true,
            requiresCredentials: false,
            technical: (error as Error).message,
          });
        }
      },
    },

    // --- Runs -------------------------------------------------------------
    {
      method: 'GET',
      pattern: /^\/api\/runs$/,
      handler: ({ res }) => sendJson(res, 200, { runs: reader.list() }),
    },
    {
      method: 'POST',
      pattern: /^\/api\/runs$/,
      handler: async ({ res, body }) => {
        const payload = (await body()) as JobRequest;

        if (!payload?.source || typeof payload.source !== 'string') {
          return sendJson(res, 400, { error: 'A source repository path or URL is required.' });
        }

        try {
          const job = jobs.start(payload);
          sendJson(res, 202, { job_id: job.job_id, status: job.status });
        } catch (error) {
          // 409: the server is fine, the request conflicts with current state.
          sendJson(res, 409, { error: (error as Error).message });
        }
      },
    },
    {
      // Stopping a run. Separate from DELETE, which removes a finished run's
      // artifacts: this asks a running one to stop and keeps what it produced.
      method: 'POST',
      pattern: /^\/api\/jobs\/([^/]+)\/stop$/,
      handler: ({ res, params }) => {
        const stopped = jobs.stop(params[0]);
        if (!stopped) {
          // Not an error worth a 4xx: the run finishing on its own a moment
          // before the click is the same outcome the caller wanted.
          return sendJson(res, 200, { stopping: false, reason: 'That run is not running.' });
        }
        sendJson(res, 202, { stopping: true });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/runs\/([^/]+)$/,
      handler: ({ res, params }) => {
        const overview = reader.overview(params[0]);
        if (!overview) return sendJson(res, 404, { error: 'Run not found.' });
        sendJson(res, 200, overview);
      },
    },
    {
      method: 'DELETE',
      pattern: /^\/api\/runs\/([^/]+)$/,
      handler: ({ res, params }) => {
        const removed = reader.remove(params[0]);
        sendJson(res, removed ? 200 : 404, removed ? { deleted: true } : { error: 'Run not found.' });
      },
    },

    // --- Run detail -------------------------------------------------------
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/features$/, handler: ({ res, params }) => sendJson(res, 200, { features: reader.features(params[0]) }) },
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/features\/([^/]+)$/, handler: ({ res, params }) => {
        const feature = reader.featureDetail(params[0], params[1]);
        if (!feature) return sendJson(res, 404, { error: 'Feature not found.' });
        sendJson(res, 200, feature);
      },
    },
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/tests$/, handler: ({ res, params }) => sendJson(res, 200, { tests: reader.tests(params[0]) }) },
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/rejected$/, handler: ({ res, params }) => sendJson(res, 200, { rejected: reader.rejected(params[0]) }) },
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/scripts$/, handler: ({ res, params }) => sendJson(res, 200, { scripts: reader.scripts(params[0]) }) },
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/feature-files$/, handler: ({ res, params }) => sendJson(res, 200, { files: reader.featureFiles(params[0]) }) },
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/traceability$/, handler: ({ res, params }) => sendJson(res, 200, reader.traceability(params[0]) ?? { rows: [] }) },
    {
      method: 'GET',
      pattern: /^\/api\/runs\/([^/]+)\/module-catalogue$/,
      handler: ({ res, params }) => {
        const result = reader.moduleCatalogue(params[0]);
        sendJson(res, 200, result ?? { modules: [], totals: undefined, not_yet_computed: true });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/runs\/([^/]+)\/qa-review-queue$/,
      handler: ({ res, params }) => {
        const result = reader.qaReviewQueue(params[0]);
        sendJson(res, 200, result ?? { items: [], not_yet_computed: true });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/runs\/([^/]+)\/qualifications$/,
      handler: ({ res, params }) => {
        const result = reader.qualifications(params[0]);
        if (!result) {
          // Distinguish "not reached yet" from "evaluated, nothing qualified" —
          // an empty array would silently claim the latter.
          return sendJson(res, 200, { qualifications: [], summary: undefined, not_yet_computed: true });
        }
        sendJson(res, 200, result);
      },
    },
    {
      method: 'POST',
      pattern: /^\/api\/runs\/([^/]+)\/qualifications\/([^/]+)\/decision$/,
      handler: async ({ res, params, body }) => {
        const payload = (await body()) as Partial<QaDecisionInput>;
        const validStatuses = ['not-reviewed', 'under-review', 'confirmed', 'rejected-by-qa', 'deferred'];

        if (!payload?.status || !validStatuses.includes(payload.status)) {
          return sendJson(res, 400, { error: `status must be one of: ${validStatuses.join(', ')}` });
        }

        const result = reader.recordQaDecision(params[0], params[1], {
          status: payload.status,
          reviewer: payload.reviewer,
          notes: payload.notes,
          confirmed_without_new_evidence: payload.confirmed_without_new_evidence,
        });

        if (!result.ok) return sendJson(res, 404, { error: result.error });
        sendJson(res, 200, { ok: true });
      },
    },
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/gaps$/, handler: ({ res, params }) => sendJson(res, 200, reader.coverageGaps(params[0])) },
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/questions$/, handler: ({ res, params }) => sendJson(res, 200, { questions: reader.questions(params[0]) }) },
    { method: 'GET', pattern: /^\/api\/runs\/([^/]+)\/diagnostics$/, handler: ({ res, params }) => sendJson(res, 200, reader.diagnostics(params[0])) },

    // --- Evidence drill-down ----------------------------------------------
    {
      method: 'GET',
      pattern: /^\/api\/runs\/([^/]+)\/source$/,
      handler: ({ res, params, query }) => {
        const file = query.get('file');
        if (!file) return sendJson(res, 400, { error: 'A file parameter is required.' });

        const start = query.get('start') ? Number(query.get('start')) : undefined;
        const end = query.get('end') ? Number(query.get('end')) : undefined;

        const result = reader.sourceExcerpt(params[0], file, start, end);
        if ('error' in result) return sendJson(res, 404, result);
        sendJson(res, 200, result);
      },
    },

    // --- Download the generated package -----------------------------------
    {
      method: 'GET',
      pattern: /^\/api\/runs\/([^/]+)\/download$/,
      handler: ({ res, params }) => {
        const outputDir = reader.outputDir(params[0]);
        if (!fs.existsSync(outputDir)) {
          return sendJson(res, 404, { error: 'This run produced no test package.' });
        }

        try {
          const zip = new AdmZip();
          zip.addLocalFolder(outputDir);
          const buffer = zip.toBuffer();

          res.writeHead(200, {
            'content-type': 'application/zip',
            'content-disposition': `attachment; filename="${params[0]}-playwright-tests.zip"`,
            'content-length': buffer.length,
          });
          res.end(buffer);
        } catch (error) {
          sendJson(res, 500, { error: `Could not build the archive: ${(error as Error).message}` });
        }
      },
    },

    // --- Jobs and live progress -------------------------------------------
    { method: 'GET', pattern: /^\/api\/jobs$/, handler: ({ res }) => sendJson(res, 200, { jobs: jobs.list().map(summariseJob) }) },
    {
      method: 'GET',
      pattern: /^\/api\/jobs\/([^/]+)$/,
      handler: ({ res, params }) => {
        const job = jobs.get(params[0]);
        if (!job) return sendJson(res, 404, { error: 'Job not found.' });
        sendJson(res, 200, { ...summariseJob(job), events: job.events });
      },
    },
    {
      method: 'GET',
      pattern: /^\/api\/jobs\/([^/]+)\/events$/,
      handler: ({ req, res, params }) => streamJobEvents(jobs, params[0], req, res),
    },
  ];

  return http.createServer((req, res) => {
    const started = Date.now();

    // Same-origin only. The UI is served from this origin, so no CORS headers
    // are emitted — a page on another origin should not be able to read a
    // developer's analysed source.
    const origin = req.headers.origin;
    if (origin && !isSameOrigin(origin, req.headers.host)) {
      return sendJson(res, 403, { error: 'Cross-origin requests are not permitted.' });
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      return sendJson(res, 400, { error: 'Malformed URL.' });
    }

    const pathname = decodeURIComponent(url.pathname);

    // API
    if (pathname.startsWith('/api/')) {
      const route = routes.find((r) => r.method === req.method && r.pattern.test(pathname));

      if (!route) {
        return sendJson(res, 404, { error: `No route for ${req.method} ${pathname}` });
      }

      const match = route.pattern.exec(pathname)!;

      const context: RouteContext = {
        req,
        res,
        params: match.slice(1),
        query: url.searchParams,
        body: () => readJsonBody(req),
      };

      Promise.resolve(route.handler(context))
        .catch((error: Error) => {
          if (!res.headersSent) sendJson(res, 500, { error: error.message });
        })
        .finally(() => {
          if (process.env.UATP_UI_VERBOSE) {
            process.stdout.write(`  ${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms\n`);
          }
        });

      return;
    }

    // Static assets, with SPA fallback to index.html
    serveStatic(staticDir, pathname, req, res);
  });
}

// ---------------------------------------------------------------------------
// Server-sent events
// ---------------------------------------------------------------------------

/**
 * Stream a job's progress.
 *
 * Replays buffered events first so a client that connects late — or reloads
 * mid-run — sees the whole run rather than only what happens next.
 */
function streamJobEvents(
  jobs: JobRunner,
  jobId: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const job = jobs.get(jobId);
  if (!job) return sendJson(res, 404, { error: 'Job not found.' });

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // Disables proxy buffering, which otherwise holds events until the stream closes.
    'x-accel-buffering': 'no',
  });

  const send = (event: JobEvent): void => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  for (const event of job.events) send(event);

  // A finished job needs no subscription; close once history is delivered.
  if (job.status === 'completed' || job.status === 'failed') {
    res.end();
    return;
  }

  const listener = (event: JobEvent): void => {
    send(event);
    if (event.type === 'done' || event.type === 'error') {
      jobs.off(`job:${jobId}`, listener);
      clearInterval(heartbeat);
      res.end();
    }
  };

  jobs.on(`job:${jobId}`, listener);

  // Comment frames keep intermediaries from closing an idle connection during
  // a long CPU-bound stage that emits nothing.
  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);

  req.on('close', () => {
    jobs.off(`job:${jobId}`, listener);
    clearInterval(heartbeat);
  });
}

// ---------------------------------------------------------------------------
// Static assets
// ---------------------------------------------------------------------------

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(
  staticDir: string,
  pathname: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const absolute = path.resolve(staticDir, relative);

  // The SPA serves index.html for unknown paths, but an escape attempt should
  // be refused rather than silently redirected.
  if (!absolute.startsWith(path.resolve(staticDir))) {
    return sendJson(res, 403, { error: 'Forbidden.' });
  }

  const target = fs.existsSync(absolute) && fs.statSync(absolute).isFile()
    ? absolute
    : path.join(staticDir, 'index.html');

  if (!fs.existsSync(target)) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('UI assets are missing. Run `npm run build` to copy them into dist/, then restart.');
    return;
  }

  const extension = path.extname(target).toLowerCase();
  const headers: http.OutgoingHttpHeaders = {
    'content-type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
    // A local dev tool should always serve current assets; stale caching here
    // produces confusing "my change did not apply" reports.
    'cache-control': 'no-cache',
  };

  const acceptsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] as string ?? '');

  if (acceptsGzip && ['.html', '.js', '.css', '.json'].includes(extension)) {
    headers['content-encoding'] = 'gzip';
    res.writeHead(200, headers);
    fs.createReadStream(target).pipe(createGzip()).pipe(res);
    return;
  }

  res.writeHead(200, headers);
  fs.createReadStream(target).pipe(res);
}

/** Locate the static assets, whether running from dist/ or from src/. */
function resolveStaticDir(): string {
  const fromDist = path.join(__dirname, 'static');
  if (fs.existsSync(fromDist)) return fromDist;

  return path.resolve(__dirname, '..', '..', 'src', 'ui', 'static');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // A run request is a few hundred bytes; anything larger is not legitimate.
    if (size > 1_000_000) throw new Error('Request body too large.');
    chunks.push(chunk as Buffer);
  }

  if (!chunks.length) return {};

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Request body is not valid JSON.');
  }
}

function isSameOrigin(origin: string, host: string | undefined): boolean {
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function summariseJob(job: ReturnType<JobRunner['list']>[number]) {
  return {
    job_id: job.job_id,
    run_id: job.run_id,
    status: job.status,
    created_at: job.created_at,
    finished_at: job.finished_at,
    error: job.error,
    current_stage: job.current_stage,
    current_stage_index: job.current_stage_index,
    source: job.request.source,
    provider: job.request.provider,
  };
}

interface SourceCandidate {
  path: string;
  label: string;
  kind: 'example' | 'recent';
  detail: string;
  file_count?: number;
  languages?: string[];
}

/**
 * Find projects worth offering as a starting point.
 *
 * Two sources: bundled examples, and anything previously analysed. Deliberately
 * shallow — this is a convenience list, not a filesystem browser. Offering to
 * walk the whole disk from a no-auth local server is not a trade worth making.
 */
function discoverSources(reader: RunsReader): SourceCandidate[] {
  const candidates: SourceCandidate[] = [];

  // Bundled examples.
  const examplesDir = path.resolve(process.cwd(), 'examples');
  if (fs.existsSync(examplesDir)) {
    for (const entry of fs.readdirSync(examplesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;

      const dir = path.join(examplesDir, entry.name);
      const scan = shallowScan(dir);

      candidates.push({
        path: `./examples/${entry.name}`,
        label: entry.name,
        kind: 'example',
        detail: 'Bundled sample project',
        file_count: scan.files,
        languages: scan.languages,
      });
    }
  }

  // Previously analysed sources, most recent first, de-duplicated.
  const seen = new Set(candidates.map((c) => c.path));
  for (const run of reader.list()) {
    const source = run.source_reference;
    if (!source || seen.has(source)) continue;
    seen.add(source);

    candidates.push({
      path: source,
      label: run.application_name,
      kind: 'recent',
      detail: `Last analysed ${new Date(run.created_at).toLocaleDateString()}`,
      languages: run.primary_stack.slice(0, 4),
    });

    if (candidates.length > 20) break;
  }

  return candidates;
}

/** Cheap file/extension census, bounded so a huge tree cannot stall the request. */
function shallowScan(dir: string): { files: number; languages: string[] } {
  const extensions = new Map<string, number>();
  let files = 0;

  const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'vendor', '__pycache__', '.venv']);
  const EXTENSION_LABEL: Record<string, string> = {
    '.js': 'JavaScript', '.jsx': 'React', '.ts': 'TypeScript', '.tsx': 'React',
    '.py': 'Python', '.cfc': 'ColdFusion', '.cfm': 'ColdFusion', '.cs': 'C#',
    '.java': 'Java', '.php': 'PHP', '.rb': 'Ruby', '.go': 'Go',
    '.sql': 'SQL', '.html': 'HTML', '.vue': 'Vue',
  };

  const walk = (current: string, depth: number): void => {
    if (depth > 5 || files > 4000) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;

      if (entry.isDirectory()) walk(path.join(current, entry.name), depth + 1);
      else if (entry.isFile()) {
        files++;
        const label = EXTENSION_LABEL[path.extname(entry.name).toLowerCase()];
        if (label) extensions.set(label, (extensions.get(label) ?? 0) + 1);
      }
    }
  };

  walk(dir, 0);

  const languages = [...extensions.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name]) => name);

  return { files, languages };
}

/**
 * Models offered per provider.
 *
 * `quota` describes the free tier, because that is what actually determines
 * whether a run completes. The platform makes roughly one call per feature, so
 * a 40-feature repository needs ~40 requests — and a model capped at 20/day
 * will spend most of the run falling back to the deterministic engine no
 * matter how capable it is.
 */
/**
 * Where a local model server is expected. Matches the adapter's own default
 * so the UI cannot advertise models from an address the run will not use.
 * Overridable for LM Studio (1234) or a remote gateway.
 */
const LOCAL_BASE_URL = process.env.LOCAL_LLM_BASE_URL ?? 'http://localhost:11434/v1';

const PROVIDER_MODELS: Record<string, Array<{ id: string; label: string; quota?: string; recommended?: boolean }>> = {
  gemini: [
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', quota: '500/day · 15/min', recommended: true },
    { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', quota: '500/day · 15/min' },
    { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', quota: '20/day · 5/min — runs out fast' },
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', quota: '20/day · 5/min — runs out fast' },
    { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite', quota: '20/day · 10/min' },
    { id: 'gemma-4-31b-it', label: 'Gemma 4 31B', quota: '14.4K/day · 30/min — token-capped, best for bulk runs' },
    { id: 'gemma-4-26b-a4b-it', label: 'Gemma 4 26B', quota: '14.4K/day · 30/min — token-capped, best for bulk runs' },
  ],
  anthropic: [
    { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', recommended: true },
    { id: 'claude-opus-5', label: 'Claude Opus 5' },
    { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
  ],
  openai: [
    { id: 'gpt-4.1', label: 'GPT-4.1', recommended: true },
    { id: 'gpt-4o', label: 'GPT-4o' },
  ],
  // All three share identical free-tier quotas, so the largest is the default.
  // The binding limit is 8K tokens/minute and 200K/day — roughly one call a
  // minute and ~27 features a day at current packet sizes.
  groq: [
    { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', quota: '8K tok/min · 200K/day (~27 features)', recommended: true },
    { id: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B', quota: '8K tok/min · 200K/day' },
    { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B', quota: '8K tok/min · 200K/day — fastest, weakest schema' },
  ],
  // Replaced at request time by whatever the local server actually serves -
  // see discoverLocalModels. This entry is only the offline fallback, and it
  // deliberately does not name a model, because guessing one produces a run
  // that fails on the first call with an unhelpful 404.
  local: [],
};

/**
 * Asks the local server which models it actually serves.
 *
 * Hardcoding a model id cannot work here: Ollama names a model
 * `qwen3.5:4b-q4_K_M`, LM Studio uses a publisher path, vLLM uses whatever it
 * was launched with. Any fixed guess is wrong for most setups and fails only
 * once the run has started. The OpenAI-compatible `/models` endpoint is the
 * one thing they all implement, so the server is asked rather than assumed.
 *
 * Returns an empty list when nothing is reachable; the caller reports that as
 * a not-ready provider instead of offering a model that cannot be used.
 */
async function discoverLocalModels(baseUrl: string): Promise<string[]> {
  try {
    const controller = new AbortController();
    // The server is on localhost or it is not there; a long wait only delays
    // the page load for someone who is not running one.
    const timer = setTimeout(() => controller.abort(), 1500);
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) return [];

    const payload = (await response.json()) as { data?: Array<{ id?: string }> };
    return (payload.data ?? []).map((entry) => entry.id).filter((id): id is string => Boolean(id));
  } catch {
    // Unreachable, timed out, or not OpenAI-compatible. All mean the same
    // thing to the caller.
    return [];
  }
}

async function buildProviderList() {
  const credentials = availableCredentials();
  const localModels = await discoverLocalModels(LOCAL_BASE_URL);
  const has = (name: string) => credentials.includes(name);

  return [
    {
      id: 'heuristic',
      label: 'Deterministic (offline)',
      ready: true,
      note: 'No API key needed. Nothing leaves this machine.',
      models: [],
    },
    {
      id: 'gemini',
      label: 'Google Gemini',
      ready: has('GEMINI_API_KEY'),
      note: has('GEMINI_API_KEY') ? 'GEMINI_API_KEY found' : 'Set GEMINI_API_KEY in .env',
      models: PROVIDER_MODELS.gemini,
    },
    {
      id: 'anthropic',
      label: 'Anthropic Claude',
      ready: has('ANTHROPIC_API_KEY'),
      note: has('ANTHROPIC_API_KEY') ? 'ANTHROPIC_API_KEY found' : 'Set ANTHROPIC_API_KEY in .env',
      models: PROVIDER_MODELS.anthropic,
    },
    {
      id: 'groq',
      label: 'Groq',
      ready: has('GROQ_API_KEY'),
      note: has('GROQ_API_KEY')
        ? 'GROQ_API_KEY found — free tier caps at ~27 features/day'
        : 'Set GROQ_API_KEY in .env',
      models: PROVIDER_MODELS.groq,
    },
    {
      id: 'openai',
      label: 'OpenAI',
      ready: has('OPENAI_API_KEY'),
      note: has('OPENAI_API_KEY') ? 'OPENAI_API_KEY found' : 'Set OPENAI_API_KEY in .env',
      models: PROVIDER_MODELS.openai,
    },
    {
      id: 'local',
      label: 'Local model',
      ready: localModels.length > 0,
      note: localModels.length
        ? `${localModels.length} ${localModels.length === 1 ? 'model' : 'models'} found on ${LOCAL_BASE_URL}. ` +
          'No API key needed and nothing leaves this machine.'
        : `No model server answered on ${LOCAL_BASE_URL}. Start one (for example: ollama serve) and reload.`,
      models: localModels.map((id) => ({ id, label: id })),
    },
  ];
}

export { STAGE_ORDER };
export type { StageName };
