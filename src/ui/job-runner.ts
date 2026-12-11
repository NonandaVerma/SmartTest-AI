import { releaseAll } from '../core/shutdown';
import { EventEmitter } from 'node:events';
import type { PlatformConfig } from '../core/config';
import { loadConfig, PROVIDER_DEFAULT_MODELS } from '../core/config';
import type { Logger, LogLevel } from '../core/logger';
import { STAGE_ORDER, STAGE_TITLES } from '../core/store';
import type { GenerationMode, StageName } from '../core/types';
import type { Credential } from '../m01-ingestion';
import { runPipeline } from '../pipeline';

/**
 * Run execution for the UI.
 *
 * Runs happen in-process rather than in a child process, because the pipeline
 * is already async and keeping it in-process means the UI observes exactly the
 * same code path the CLI does — no serialisation boundary where behaviour
 * could diverge.
 *
 * The consequence to be honest about: a CPU-heavy stage (parsing thousands of
 * files) blocks the event loop, so progress events arrive in bursts at stage
 * boundaries rather than smoothly. Stage-level granularity is what a user
 * needs here, so that trade is acceptable. It would not be acceptable for a
 * multi-user server, which this is not.
 */

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface JobEvent {
  type: 'status' | 'stage' | 'log' | 'done' | 'error';
  at: string;
  status?: JobStatus;
  stage?: StageName;
  stage_index?: number;
  stage_total?: number;
  stage_title?: string;
  level?: LogLevel;
  message?: string;
  run_id?: string;
  summary?: unknown;
}

export interface JobRequest {
  source: string;
  provider?: PlatformConfig['llm']['provider'];
  model?: string;
  budget?: number;
  minTestability?: 'high' | 'medium' | 'limited';
  appUrl?: string;
  branch?: string;
  tokenEnv?: string;
  /** A credential submitted through the connect-source modal, for this run only — never persisted. */
  credential?: Credential;
  until?: StageName;
  includeTests?: boolean;
  useLlmForCode?: boolean;
  excludeGlobs?: string[];
  /**
   * Which engine authors scenarios. Defaults to deterministic for the
   * `heuristic` provider and LLM otherwise, but is sent explicitly so the
   * choice is recorded rather than inferred.
   */
  generationMode?: GenerationMode;
  /** Features QA chose to generate deterministically after a failure. */
  deterministicFeatureIds?: string[];
  /** Features QA chose to leave ungenerated. */
  skippedFeatureIds?: string[];
}

export interface Job {
  /**
   * Set while the job is running so it can be stopped. Not serialised to the
   * client - it exists only inside this process.
   */
  controller?: AbortController;
  job_id: string;
  run_id?: string;
  status: JobStatus;
  request: JobRequest;
  created_at: string;
  finished_at?: string;
  error?: string;
  current_stage?: StageName;
  current_stage_index?: number;
  events: JobEvent[];
}

/**
 * Captures pipeline log output as structured events.
 * Implements the same Logger interface the CLI uses, so the pipeline cannot
 * tell the difference.
 */
class StreamingLogger implements Logger {
  constructor(
    private readonly emit: (event: JobEvent) => void,
    private readonly scope?: string,
  ) {}

  private push(level: LogLevel, message: string, detail?: unknown): void {
    const text = this.scope ? `[${this.scope}] ${message}` : message;
    this.emit({
      type: 'log',
      at: new Date().toISOString(),
      level,
      message: detail !== undefined && typeof detail === 'string' ? `${text} — ${detail}` : text,
    });
  }

  error(message: string, detail?: unknown): void {
    this.push('error', message, detail);
  }
  warn(message: string, detail?: unknown): void {
    this.push('warn', message, detail);
  }
  info(message: string, detail?: unknown): void {
    this.push('info', message, detail);
  }
  debug(message: string, detail?: unknown): void {
    this.push('debug', message, detail);
  }
  trace(): void {
    // Dropped: trace volume would swamp the event stream.
  }
  success(message: string): void {
    this.push('info', message);
  }

  stage(index: number, total: number, title: string): void {
    this.emit({
      type: 'stage',
      at: new Date().toISOString(),
      stage: STAGE_ORDER[index - 1],
      stage_index: index,
      stage_total: total,
      stage_title: title,
    });
  }

  child(scope: string): Logger {
    return new StreamingLogger(this.emit, this.scope ? `${this.scope}:${scope}` : scope);
  }
}

export class JobRunner extends EventEmitter {
  private readonly jobs = new Map<string, Job>();
  private sequence = 0;
  /** Only one run at a time: the pipeline is CPU-bound and parallel runs would thrash. */
  private active: string | undefined;

  constructor(private readonly workspaceDir: string) {
    super();
    // Many SSE clients can subscribe to one job; the default cap of 10 is low.
    this.setMaxListeners(100);
  }

  get busy(): boolean {
    return this.active !== undefined;
  }

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  get(jobId: string): Job | undefined {
    return this.jobs.get(jobId);
  }

  /** Most recent job for a run, so the UI can reattach after a refresh. */
  findByRunId(runId: string): Job | undefined {
    return this.list().find((job) => job.run_id === runId);
  }

  start(request: JobRequest): Job {
    if (this.active) {
      throw new Error('A run is already in progress. Wait for it to finish before starting another.');
    }

    this.sequence++;
    const jobId = `job_${Date.now().toString(36)}_${this.sequence}`;

    const job: Job = {
      job_id: jobId,
      status: 'queued',
      request,
      created_at: new Date().toISOString(),
      events: [],
    };

    job.controller = new AbortController();

    this.jobs.set(jobId, job);
    this.active = jobId;

    // Deliberately not awaited: start() returns immediately so the HTTP
    // request completes and the client can subscribe to the event stream.
    void this.execute(job);

    return job;
  }

  /**
   * Stops the running job.
   *
   * Aborting is a request, not an instruction obeyed instantly: the pipeline
   * stops at the next stage boundary and an in-flight provider request is
   * cancelled, so a local model can take a moment to let go. The status change
   * is reported when the run actually stops rather than here, so the UI never
   * claims a run has stopped while it is still working.
   */
  stop(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    // 'queued' counts: start() returns before execute() flips the status, so a
    // click landing in that window would otherwise do nothing - and clicking
    // Stop the instant a run begins is exactly when someone realises they
    // picked the wrong source.
    if (!job || (job.status !== 'running' && job.status !== 'queued')) return false;

    job.controller?.abort();
    this.emitEvent(job, {
      type: 'log',
      at: new Date().toISOString(),
      level: 'warn',
      message: 'Stopping — finishing the current step, then releasing the model. Completed work is kept.',
    });

    return true;
  }

  private emitEvent(job: Job, event: JobEvent): void {
    job.events.push(event);

    // Bound the buffer. A late-subscribing client gets recent history, not the
    // entire run, which is the right trade for a long analysis.
    if (job.events.length > 2000) job.events.splice(0, job.events.length - 2000);

    if (event.type === 'stage' && event.stage) {
      job.current_stage = event.stage;
      job.current_stage_index = event.stage_index;
    }

    this.emit(`job:${job.job_id}`, event);
    this.emit('job', { job_id: job.job_id, event });
  }

  private async execute(job: Job): Promise<void> {
    const emit = (event: JobEvent) => this.emitEvent(job, event);

    // Stopped before any work began.
    if (job.controller?.signal.aborted) {
      job.status = 'cancelled';
      job.finished_at = new Date().toISOString();
      emit({ type: 'done', at: job.finished_at, status: 'cancelled', message: 'The run was stopped before it started.' });
      this.active = undefined;
      return;
    }

    job.status = 'running';
    emit({ type: 'status', at: new Date().toISOString(), status: 'running' });

    try {
      const config = this.buildConfig(job.request);
      const logger = new StreamingLogger(emit);

      emit({
        type: 'log',
        at: new Date().toISOString(),
        level: 'info',
        message: `Starting analysis of ${job.request.source} using the ${config.llm.provider} provider`,
      });

      const result = await runPipeline({
        source: job.request.source,
        config,
        logger,
        branch: job.request.branch,
        tokenEnv: job.request.tokenEnv,
        credential: job.request.credential,
        until: job.request.until,
        useLlmForCode: job.request.useLlmForCode,
        signal: job.controller?.signal,
      });

      job.run_id = result.runId;
      job.status = 'completed';
      job.finished_at = new Date().toISOString();

      emit({
        type: 'done',
        at: job.finished_at,
        status: 'completed',
        run_id: result.runId,
        summary: result.summary,
      });
    } catch (error) {
      // A deliberate stop is not a failure, and reporting it as one sends
      // somebody looking for a bug they caused on purpose.
      const stopped = (error as Error).name === 'PipelineStoppedError' || job.controller?.signal.aborted;

      job.status = stopped ? 'cancelled' : 'failed';
      job.error = stopped ? undefined : (error as Error).message;
      job.finished_at = new Date().toISOString();

      emit({
        type: stopped ? 'done' : 'error',
        at: job.finished_at,
        status: job.status,
        message: stopped ? 'The run was stopped. Everything completed before that point was kept.' : job.error,
        run_id: job.run_id,
      });
    } finally {
      this.active = undefined;

      // Whether the run finished, failed, or was stopped: a local model stays
      // loaded and keeps working until something tells it not to.
      await releaseAll();
    }
  }

  private buildConfig(request: JobRequest): PlatformConfig {
    const overrides: Record<string, unknown> = { workspaceDir: this.workspaceDir };

    if (request.provider) {
      overrides.llm = {
        provider: request.provider,
        model: request.model ?? PROVIDER_DEFAULT_MODELS[request.provider],
      };
    }

    const testIntelligence: Record<string, unknown> = {};
    if (request.budget) testIntelligence.scenarioBudgetPerFeature = request.budget;
    if (request.minTestability) testIntelligence.minTestability = request.minTestability;
    if (Object.keys(testIntelligence).length) overrides.testIntelligence = testIntelligence;

    if (request.appUrl) overrides.scriptGeneration = { baseUrl: request.appUrl };

    // Generation mode is the QA engineer's decision, so it is carried
    // explicitly rather than inferred downstream. The per-feature lists are how
    // a recovery decision — "generate these two deterministically, skip that
    // one" — reaches the pipeline on a re-run.
    overrides.generation = {
      mode: request.generationMode ?? (request.provider === 'heuristic' ? 'deterministic' : 'llm'),
      allowSilentFallback: false,
      deterministicFeatureIds: request.deterministicFeatureIds ?? [],
      skippedFeatureIds: request.skippedFeatureIds ?? [],
    };

    const ingestion: Record<string, unknown> = {};
    if (request.includeTests) ingestion.includeExistingTests = true;
    if (request.excludeGlobs?.length) ingestion.excludeGlobs = request.excludeGlobs;
    if (Object.keys(ingestion).length) overrides.ingestion = ingestion;

    return loadConfig(undefined, overrides as Partial<PlatformConfig>);
  }
}

export { STAGE_ORDER, STAGE_TITLES };
