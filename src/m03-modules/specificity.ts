/**
 * Token specificity — telling business domains apart from structural scaffolding.
 *
 * Module grouping works by matching domain tokens drawn from paths and
 * filenames. That breaks when a token describes *where code lives* rather than
 * *what business thing it is*. In a repository laid out as:
 *
 *     admin/products.cfm   admin/faq.cfm   admin/enquiries.cfm   ...
 *
 * every one of those files carries the token `admin`. If a shared token is
 * enough to merge two groups, `admin` alone merges all of them, and the
 * repository collapses into a single module. That is exactly what happened to
 * the observed Halloween Shop run: 57 files, one module, confidence 0.97.
 *
 * The distinction cannot be hardcoded. `admin` is structural in a storefront
 * whose admin area spans half the tree, but genuinely discriminating in a
 * repository where one file out of two hundred concerns administration. The
 * same is true of `api`, `portal`, `dashboard`, `mobile`, `v2` and any
 * convention a given codebase happens to use.
 *
 * So it is measured instead of assumed, using document frequency: a token
 * carried by a large share of the candidate files cannot distinguish those
 * files from each other, whatever it means in English.
 */

/** A token on this share or more of candidate files is treated as structural. */
const STRUCTURAL_DF_THRESHOLD = 0.25;

/**
 * Below this many files, document frequency is too noisy to act on — in a
 * six-file repository every token looks common.
 */
const MIN_FILES_FOR_ANALYSIS = 8;

/**
 * A token must appear on at least this many files before it can be demoted.
 * Guards against a two-file repository where every token trivially hits 50%.
 */
const MIN_OCCURRENCES_FOR_STRUCTURAL = 3;

/**
 * Demotion is only meaningful when something else remains to group by. If the
 * repository has fewer distinct tokens than this, everything is "common" and
 * demoting tokens would leave nothing to cluster on.
 */
const MIN_DISTINCT_TOKENS = 4;

export interface TokenSpecificity {
  /** Number of candidate files carrying this token. */
  occurrences(token: string): number;
  /** Share of candidate files carrying this token, 0..1. */
  documentFrequency(token: string): number;
  /**
   * How well this token distinguishes one functional area from another, 0..1.
   * A token on every file scores 0; a token on one file scores near 1.
   */
  specificity(token: string): number;
  /**
   * True when the token describes repository structure rather than a business
   * domain. Structural tokens still name a parent group — they just cannot
   * justify merging two otherwise-unrelated clusters.
   */
  isStructural(token: string): boolean;
  /** Every token judged structural, most common first. Useful for reporting. */
  structuralTokens(): string[];
  totalFiles: number;
  /** False when the repository was too small to analyse; nothing is demoted. */
  analysed: boolean;
}

/**
 * Measure how discriminating each domain token is across the repository.
 *
 * @param fileDomains token lists already extracted per file, keyed by path
 */
export function computeTokenSpecificity(fileDomains: Map<string, string[]>): TokenSpecificity {
  const totalFiles = fileDomains.size;
  const counts = new Map<string, number>();

  for (const tokens of fileDomains.values()) {
    // A token counts once per file however often it appears in that path.
    for (const token of new Set(tokens)) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }

  const analysed = totalFiles >= MIN_FILES_FOR_ANALYSIS && counts.size >= MIN_DISTINCT_TOKENS;

  const structural = new Set<string>();
  if (analysed) {
    for (const [token, count] of counts) {
      if (count < MIN_OCCURRENCES_FOR_STRUCTURAL) continue;
      if (count / totalFiles >= STRUCTURAL_DF_THRESHOLD) structural.add(token);
    }

    // A repository must retain something to group by. If every token was
    // demoted, the measurement is telling us the repository is one cohesive
    // area rather than that all its tokens are noise — so demote nothing.
    if (structural.size === counts.size) structural.clear();
  }

  const occurrences = (token: string) => counts.get(token) ?? 0;
  const documentFrequency = (token: string) => (totalFiles ? occurrences(token) / totalFiles : 0);

  return {
    occurrences,
    documentFrequency,
    specificity: (token) => {
      const count = occurrences(token);
      if (!count || !totalFiles) return 0;
      return Math.max(0, Math.min(1, 1 - count / totalFiles));
    },
    isStructural: (token) => structural.has(token),
    structuralTokens: () => [...structural].sort((a, b) => occurrences(b) - occurrences(a)),
    totalFiles,
    analysed,
  };
}

/**
 * Split a file's tokens into the part that identifies its functional area and
 * the part that merely locates it in the tree.
 *
 * When every token is structural the file still needs an identity, so the
 * structural tokens are used rather than returning nothing — a file under
 * `admin/` with no other signal is better described as Admin than as
 * unclassified.
 */
export function partitionTokens(
  tokens: string[],
  specificity: TokenSpecificity,
): { identity: string[]; structural: string[]; fellBackToStructural: boolean } {
  const identity = tokens.filter((t) => !specificity.isStructural(t));
  const structural = tokens.filter((t) => specificity.isStructural(t));

  if (!identity.length && structural.length) {
    return { identity: structural, structural: [], fellBackToStructural: true };
  }

  return { identity, structural, fellBackToStructural: false };
}
