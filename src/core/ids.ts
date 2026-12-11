import { createHash, randomBytes } from 'node:crypto';

/**
 * Deterministic identifiers matter here: re-running analysis on an unchanged
 * repository must produce the same feature/evidence ids, otherwise traceability
 * reports churn and incremental analysis cannot diff anything.
 */

export function shortHash(input: string, length = 10): string {
  return createHash('sha256').update(input).digest('hex').slice(0, length);
}

/** Stable id from semantic parts, e.g. stableId('FEAT', module, featureName). */
export function stableId(prefix: string, ...parts: Array<string | number | undefined>): string {
  const basis = parts.filter((p) => p !== undefined && p !== '').join('::');
  return `${prefix}_${shortHash(basis, 10).toUpperCase()}`;
}

/** Sequential, human-friendly ids (TC001, FEAT_001) for report readability. */
export class SequenceAllocator {
  private counters = new Map<string, number>();

  next(prefix: string, pad = 3): string {
    const current = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, current);
    return `${prefix}${String(current).padStart(pad, '0')}`;
  }

  reset(prefix?: string): void {
    if (prefix) this.counters.delete(prefix);
    else this.counters.clear();
  }
}

export function runId(): string {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 15);
  return `run_${stamp}_${randomBytes(3).toString('hex')}`;
}

/** Filesystem- and URL-safe slug used for test package directory names. */
export function slugify(input: string): string {
  return (
    input
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .toLowerCase()
      .slice(0, 60) || 'unnamed'
  );
}
