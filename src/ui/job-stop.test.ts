import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { JobRunner } from './job-runner';

/**
 * Stopping a run.
 *
 * Before this existed the only way to stop a run was to kill the terminal,
 * which did not stop it: the pipeline carried on and a local model stayed
 * loaded holding several gigabytes. So the behaviour that matters is that the
 * request is accepted, the run ends as *stopped* rather than *failed*, and the
 * runner frees up for the next run.
 *
 * The race fixed here is narrow and real: `start()` returns before `execute()`
 * sets the status to running, so a click landing in that window used to be
 * rejected with "that run is not running" - which is exactly when someone
 * realises they picked the wrong repository.
 */

function runner(): JobRunner {
  return new JobRunner(path.join(os.tmpdir(), 'claude-job-stop-test'));
}

/** A source that cannot be analysed, so no real work is attempted. */
const unusable = { source: path.join(os.tmpdir(), 'no-such-repository-xyz') } as never;

describe('stopping a run', () => {
  test('accepts a stop issued the instant the run starts', () => {
    const jobs = runner();
    const job = jobs.start(unusable);

    // The status at this point is an implementation detail - execute() sets
    // it synchronously today, but a queued job must be stoppable either way,
    // because clicking Stop immediately is exactly when someone realises they
    // picked the wrong repository.
    assert.ok(['queued', 'running'].includes(job.status));
    assert.equal(jobs.stop(job.job_id), true, 'a run must be stoppable as soon as it exists');
  });

  test('reports a stopped run as stopped, not as a failure', async () => {
    const jobs = runner();
    const job = jobs.start(unusable);
    jobs.stop(job.job_id);

    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(jobs.get(job.job_id)?.status, 'cancelled');
    assert.equal(jobs.get(job.job_id)?.error, undefined, 'a deliberate stop has no error to report');
  });

  test('frees the runner so another run can start', async () => {
    const jobs = runner();
    const job = jobs.start(unusable);
    jobs.stop(job.job_id);

    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(jobs.busy, false, 'a stopped run must not hold the single run slot');
    assert.doesNotThrow(() => jobs.start(unusable));
  });

  test('a second click while still stopping is harmless', () => {
    const jobs = runner();
    const job = jobs.start(unusable);

    // Aborting twice is the same request twice, not an error: the run has not
    // stopped yet, so the honest answer is still "stopping".
    assert.equal(jobs.stop(job.job_id), true);
    assert.equal(jobs.stop(job.job_id), true);
  });

  test('declines once the run has already ended', async () => {
    const jobs = runner();
    const job = jobs.start(unusable);
    jobs.stop(job.job_id);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(jobs.stop(job.job_id), false, 'there is nothing left to stop');
  });

  test('ignores a stop for a job that does not exist', () => {
    assert.equal(runner().stop('job_nope'), false);
  });

  test('records why the run ended, so the log is not silent about it', async () => {
    const jobs = runner();
    const job = jobs.start(unusable);
    jobs.stop(job.job_id);

    await new Promise((resolve) => setTimeout(resolve, 50));

    const messages = (jobs.get(job.job_id)?.events ?? []).map((e) => e.message ?? '').join(' ');
    assert.match(messages, /stopp?(ed|ing)/i, 'the run log must say it was stopped');
  });
});
