import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { onShutdown, releaseAll, registeredCountForTests, resetShutdownRegistryForTests } from './shutdown';

/**
 * Releasing external resources.
 *
 * Stopping the platform used to stop only the platform. A local model server
 * is a separate process, so closing the terminal left a model loaded -
 * measured at ~3.9 GB still held, still working on a run nobody was waiting
 * for. Anything held outside this process is registered here and released on
 * every exit path.
 *
 * The behaviour that matters is that releasing is total and survives failure:
 * this runs while the process is already stopping, so one resource refusing to
 * let go must not strand the rest.
 */
describe('shutdown registry', () => {
  beforeEach(() => resetShutdownRegistryForTests());

  test('releases what was registered', async () => {
    let released = false;
    onShutdown('model', () => {
      released = true;
    });

    await releaseAll();
    assert.equal(released, true);
  });

  test('releases everything even when one refuses', async () => {
    const released: string[] = [];
    onShutdown('first', () => {
      released.push('first');
    });
    onShutdown('broken', () => {
      throw new Error('server already gone');
    });
    onShutdown('last', () => {
      released.push('last');
    });

    await releaseAll();

    assert.deepEqual(released, ['first', 'last'], 'a failure must not strand the resources after it');
  });

  test('never throws, because it runs while the process is already stopping', async () => {
    onShutdown('broken', () => Promise.reject(new Error('unreachable')));
    await assert.doesNotReject(() => releaseAll());
  });

  test('is safe to call twice, since an interrupt and a normal exit both reach it', async () => {
    let count = 0;
    onShutdown('model', () => {
      count++;
    });

    await releaseAll();
    await releaseAll();

    assert.equal(count, 1, 'a resource must not be released twice');
  });

  test('awaits an asynchronous release rather than firing and forgetting', async () => {
    let finished = false;
    onShutdown('slow', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      finished = true;
    });

    await releaseAll();
    assert.equal(finished, true, 'unloading a model is a request, not an instant operation');
  });

  test('a resource released by its owner is not released again at shutdown', async () => {
    let count = 0;
    const release = onShutdown('model', () => {
      count++;
    });

    await release();
    assert.equal(registeredCountForTests(), 0, 'the registration must be removed, not left dangling');

    await releaseAll();
    assert.equal(count, 1);
  });
});
