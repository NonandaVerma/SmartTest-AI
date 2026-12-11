import type { RepositorySourceKind } from '../core/types';

/**
 * Turns whatever URL a QA engineer actually has in hand into a clonable
 * repository URL plus the branch it names, when it names one.
 *
 * The case this exists for is concrete, not hypothetical: copying the URL
 * straight out of a browser's address bar while looking at a specific branch
 * is the single most natural thing to do, and it produces a "browse this
 * branch" page URL (GitHub/GitLab `.../tree/<branch>`, Bitbucket
 * `.../src/<branch>`) — not a git-clonable URL. Handed to `git clone`
 * unchanged, that URL produces a confusing protocol-level failure that has
 * nothing to do with permissions, even though GitLab's own error response
 * (a redirect to its sign-in page) makes it look exactly like one.
 */

export interface ParsedRepositoryUrl {
  /** The bare repository URL, safe to pass to `git clone` or `git ls-remote`. */
  cleanUrl: string;
  /** Branch named by the URL itself, if any. */
  branch?: string;
  host: RepositorySourceKind;
  /** True when the input was a "browse this branch" page, not a clone URL — surfaced so the UI can say so rather than silently substituting. */
  wasPageUrl: boolean;
}

interface HostPattern {
  host: RepositorySourceKind;
  /** Matches the browse-a-branch URL shape; group 1 = base repo URL, group 2 = branch. */
  pattern: RegExp;
}

// Order matters only in that GitLab's `/-/tree/` (current) and legacy `/tree/`
// (no `-`, seen on older self-hosted instances — including the one this was
// found against) must both be tried; GitHub and Bitbucket have one shape each.
const PAGE_URL_PATTERNS: HostPattern[] = [
  { host: 'git-github', pattern: /^(https?:\/\/github\.com\/[^/]+\/[^/]+?)(?:\.git)?\/(?:tree|blob)\/([^/]+)(?:\/.*)?$/i },
  { host: 'git-gitlab', pattern: /^(https?:\/\/[^/]*gitlab[^/]*\/.+?)(?:\.git)?\/-\/(?:tree|blob)\/([^/]+)(?:\/.*)?$/i },
  { host: 'git-bitbucket', pattern: /^(https?:\/\/bitbucket\.org\/[^/]+\/[^/]+?)(?:\.git)?\/src\/([^/]+)(?:\/.*)?$/i },
  // Generic/self-hosted GitLab (and any GitLab-alike) without the `/-/` segment
  // that newer GitLab versions introduced — exactly the shape in the
  // screenshot this was built from: `git.example.com/ns/project/tree/branch`.
  { host: 'git-generic', pattern: /^(https?:\/\/[^/]+\/[^/]+\/[^/]+?)(?:\.git)?\/(?:tree|blob)\/([^/]+)(?:\/.*)?$/i },
];

export function detectHost(url: string): RepositorySourceKind {
  const lower = url.toLowerCase();
  if (lower.includes('github.com')) return 'git-github';
  if (lower.includes('gitlab.')) return 'git-gitlab';
  if (lower.includes('bitbucket.')) return 'git-bitbucket';
  return 'git-generic';
}

export function parseRepositoryUrl(input: string): ParsedRepositoryUrl {
  const trimmed = input.trim().replace(/\/+$/, '');

  for (const { host, pattern } of PAGE_URL_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match) {
      return { cleanUrl: match[1], branch: decodeURIComponent(match[2]), host, wasPageUrl: true };
    }
  }

  return { cleanUrl: trimmed, host: detectHost(trimmed), wasPageUrl: false };
}
