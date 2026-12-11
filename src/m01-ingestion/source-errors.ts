import type { RepositorySourceKind } from '../core/types';

/**
 * Classifying source-acquisition failures — git clone/probe errors, archive
 * problems, missing paths.
 *
 * Built on the same reasoning as `llm/failures.ts`: a QA engineer (and, as it
 * turned out while building this, the developer too) cannot act on a raw
 * `fatal: unable to update url base from redirection` any more than on a raw
 * provider stack trace. Misclassifying is worse than leaving a case
 * unclassified, because it sends someone to fix the wrong thing — GitLab's own
 * error for "this isn't a valid git request" happens to be a redirect to its
 * sign-in page, which reads exactly like a permissions problem even when the
 * real cause is a malformed URL.
 */

export type SourceErrorCategory =
  | 'AUTH_REQUIRED'
  | 'INVALID_CREDENTIALS'
  | 'PERMISSION_DENIED'
  | 'INVALID_URL_FORMAT'
  | 'REPO_NOT_FOUND'
  | 'BRANCH_NOT_FOUND'
  | 'NETWORK_UNREACHABLE'
  | 'LOCAL_PATH_NOT_FOUND'
  | 'UNKNOWN';

export interface SourceErrorClassification {
  category: SourceErrorCategory;
  title: string;
  /** Plain-English explanation, no git/protocol jargon. */
  message: string;
  guidance: string;
  /** Whether trying the same request again could plausibly succeed. */
  retryable: boolean;
  /** Whether the UI should open the credential modal rather than just showing an error. */
  requiresCredentials: boolean;
}

export interface ClassifyContext {
  /** Was a credential already supplied for this attempt? Distinguishes "needs one" from "the one given was wrong". */
  hadCredentials: boolean;
  /** Did the input URL need its tree/blob page stripped before this attempt? */
  wasPageUrl: boolean;
  host: RepositorySourceKind;
}

const RULES: Array<{ category: SourceErrorCategory; test: RegExp; build: (ctx: ClassifyContext) => Omit<SourceErrorClassification, 'category'> }> = [
  {
    category: 'REPO_NOT_FOUND',
    test: /repository .* not found|fatal: remote.*not found|\b404\b.*repository/i,
    build: () => ({
      title: 'Repository not found',
      message: 'No repository was found at this URL.',
      guidance: 'Check the URL for typos, and confirm the project still exists under this exact path.',
      retryable: false,
      requiresCredentials: false,
    }),
  },
  {
    category: 'BRANCH_NOT_FOUND',
    test: /couldn'?t find remote ref|remote branch .* not found|fatal: couldn'?t find remote ref/i,
    build: () => ({
      title: 'Branch not found',
      message: 'The requested branch does not exist in this repository.',
      guidance: 'Pick a branch from the list the platform detected, rather than typing one.',
      retryable: false,
      requiresCredentials: false,
    }),
  },
  {
    category: 'NETWORK_UNREACHABLE',
    test: /could not resolve host|getaddrinfo|enotfound|network is unreachable|econnrefused|timed out|etimedout/i,
    build: () => ({
      title: 'Could not reach the server',
      message: 'This machine could not connect to the host at all.',
      guidance: 'Check connectivity, VPN, or any proxy required to reach this host, then retry.',
      retryable: true,
      requiresCredentials: false,
    }),
  },
  {
    category: 'INVALID_CREDENTIALS',
    test: /authentication failed|\b401\b|invalid username or password|bad credentials/i,
    build: (ctx) => ({
      title: 'Credentials rejected',
      message: ctx.hadCredentials
        ? 'The username/token combination was rejected by the server.'
        : 'This repository requires authentication.',
      guidance:
        'GitHub and GitLab Cloud no longer accept an account password for this — use a Personal Access Token with repository read access instead.',
      retryable: true,
      requiresCredentials: true,
    }),
  },
  {
    category: 'PERMISSION_DENIED',
    test: /\b403\b|permission denied|you are not allowed|access denied|forbidden/i,
    build: (ctx) => ({
      title: 'Access denied',
      message: ctx.hadCredentials
        ? 'These credentials are valid, but this account does not have access to this repository.'
        : 'This account does not have permission to access this repository.',
      guidance: 'Confirm with whoever owns the repository that this account (or token) has been granted read access to it.',
      retryable: false,
      requiresCredentials: false,
    }),
  },
  {
    category: 'AUTH_REQUIRED',
    // GitLab's generic answer to almost anything it cannot make sense of over
    // the git smart-HTTP protocol — including a private repo with no
    // credential, and (misleadingly) a malformed URL — is a redirect to its
    // own sign-in page. Context decides which explanation fits: a URL we did
    // NOT have to rewrite, with no credential supplied yet, is most likely a
    // private repo asking to be unlocked.
    test: /unable to update url base from redirection|could not read username|terminal prompts disabled|fatal: could not read/i,
    build: (ctx) => ({
      title: 'This repository requires access',
      message: ctx.wasPageUrl
        ? 'The server rejected the request. This can happen when the URL still contains a page path the server does not expect.'
        : 'The server redirected this request to a sign-in page, which usually means the repository is private.',
      guidance: ctx.wasPageUrl
        ? 'The detected repository URL and branch are shown above — confirm them and retry.'
        : 'Enter a username and access token for this host to continue.',
      retryable: true,
      requiresCredentials: !ctx.wasPageUrl,
    }),
  },
];

/** Strips anything credential-shaped before a message is ever stored or displayed. */
export function redactSourceErrorMessage(message: string, extraSecrets: string[] = []): string {
  let result = message.replace(/^(https?:\/\/)[^/@\s]*@/gim, '$1');
  for (const secret of extraSecrets) {
    if (secret) result = result.split(secret).join('[REDACTED]');
  }
  return result.slice(0, 800);
}

export function classifySourceError(error: unknown, ctx: ClassifyContext): SourceErrorClassification {
  const message = (error as Error)?.message ?? String(error ?? '');

  for (const rule of RULES) {
    if (rule.test.test(message)) {
      return { category: rule.category, ...rule.build(ctx) };
    }
  }

  return {
    category: 'UNKNOWN',
    title: 'Could not access this source',
    message: 'The platform could not connect to or read this source, for a reason it does not recognise.',
    guidance: 'The technical detail below is shown in full because guessing at a cause here would send you to fix the wrong thing.',
    retryable: true,
    requiresCredentials: false,
  };
}
