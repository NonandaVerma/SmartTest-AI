import type { Logger } from './logger';

/**
 * Releasing what the platform started outside its own process.
 *
 * Stopping the platform used to stop only the platform. A local model server
 * is a separate service, so closing the terminal left a loaded model holding
 * ~3.9 GB of memory and still working on a run nobody was waiting for any
 * more. Anything the platform causes to be held elsewhere is registered here
 * and released on every exit path, not just the tidy one.
 */

type ReleaseFn = () => Promise<void> | void;

interface Registration {
  /** Shown in logs so a slow release can be attributed. */
  label: string;
  release: ReleaseFn;
}

const registrations = new Set<Registration>();
let signalsWired = false;
let releasing = false;

/**
 * Registers something to release when the platform stops.
 *
 * Returns a function that both releases it and removes the registration, for
 * the ordinary case where the owner finishes before the process does.
 */
export function onShutdown(label: string, release: ReleaseFn): () => Promise<void> {
  const registration: Registration = { label, release };
  registrations.add(registration);

  return async () => {
    registrations.delete(registration);
    await runRelease(registration);
  };
}

/**
 * Releases everything registered.
 *
 * Never throws: this runs while the process is already stopping, and a failure
 * to release one thing must not prevent the rest from being released.
 * Idempotent, because an interrupt and a normal exit can both reach it.
 */
export async function releaseAll(logger?: Logger): Promise<void> {
  if (releasing) return;
  releasing = true;

  const pending = [...registrations];
  registrations.clear();

  for (const registration of pending) {
    logger?.debug(`Releasing ${registration.label}…`);
    await runRelease(registration, logger);
  }

  releasing = false;
}

async function runRelease(registration: Registration, logger?: Logger): Promise<void> {
  try {
    await registration.release();
  } catch (error) {
    // Worth saying, not worth failing for.
    logger?.debug(`Could not release ${registration.label}: ${(error as Error).message}`);
  }
}

/**
 * Wires the signals a user actually uses to stop a run.
 *
 * Ctrl+C is the normal case and the one that previously leaked. The handlers
 * are added once per process and deliberately do not call `process.exit`
 * themselves beyond a bounded wait: an external service may be slow to answer,
 * and a platform that hangs on exit is its own problem.
 */
export function wireShutdownSignals(logger?: Logger, onDone?: () => void): void {
  if (signalsWired) return;
  signalsWired = true;

  const handle = (signal: string) => async () => {
    logger?.info(`\nStopping (${signal}) — releasing local resources…`);

    // A service that will not answer must not hold the process open.
    const timer = setTimeout(() => {
      onDone?.();
      process.exit(0);
    }, 5_000);
    timer.unref();

    await releaseAll(logger);
    clearTimeout(timer);
    onDone?.();
    process.exit(0);
  };

  process.on('SIGINT', handle('SIGINT'));
  process.on('SIGTERM', handle('SIGTERM'));

  // Covers a normal exit and an unhandled throw. Only synchronous work runs
  // here, so this is a backstop rather than the primary path.
  process.on('exit', () => {
    for (const registration of registrations) {
      try {
        void registration.release();
      } catch {
        // Nothing useful can be done at this point.
      }
    }
  });
}

/** Test seam: clears state between cases. */
export function resetShutdownRegistryForTests(): void {
  registrations.clear();
  releasing = false;
}

/** Test seam: how many releases are currently registered. */
export function registeredCountForTests(): number {
  return registrations.size;
}
