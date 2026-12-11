import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { credentialPrefix, parseLsRemoteOutput } from './acquire';
import { classifySourceError } from './source-errors';
import { parseRepositoryUrl } from './url-parsing';

/**
 * Tests for the "connect to source" functionality: parsing whatever URL a QA
 * engineer actually has, classifying whatever git throws back, and
 * extracting a credential-host override correctly.
 *
 * The case these are built from is a real, reported one: a GitLab CE
 * instance's "browse this branch" page URL
 * (`git.example.com/ns/project/tree/developer`) was pasted directly into the
 * source field. Handed to `git clone` unchanged, it produced
 * `fatal: unable to update url base from redirection ... redirect:
 * .../users/sign_in` — which reads exactly like a permissions failure and is
 * not one; the URL was never a clonable repository URL to begin with.
 */

describe('parseRepositoryUrl', () => {
  it('strips a legacy (no "/-/") GitLab branch-browse URL and extracts the branch', () => {
    const result = parseRepositoryUrl('http://git.lucidloc.com/nitin.b/CFSummit2026/tree/developer');
    assert.equal(result.cleanUrl, 'http://git.lucidloc.com/nitin.b/CFSummit2026');
    assert.equal(result.branch, 'developer');
    assert.equal(result.wasPageUrl, true);
  });

  it('strips a modern GitLab "/-/tree/" branch-browse URL', () => {
    const result = parseRepositoryUrl('https://gitlab.com/group/project/-/tree/feature-x');
    assert.equal(result.cleanUrl, 'https://gitlab.com/group/project');
    assert.equal(result.branch, 'feature-x');
    assert.equal(result.host, 'git-gitlab');
  });

  it('strips a GitHub "tree" branch-browse URL', () => {
    const result = parseRepositoryUrl('https://github.com/org/repo/tree/developer');
    assert.equal(result.cleanUrl, 'https://github.com/org/repo');
    assert.equal(result.branch, 'developer');
    assert.equal(result.host, 'git-github');
  });

  it('strips a GitHub "blob" file-view URL, keeping only the branch', () => {
    const result = parseRepositoryUrl('https://github.com/org/repo/blob/main/src/index.ts');
    assert.equal(result.cleanUrl, 'https://github.com/org/repo');
    assert.equal(result.branch, 'main');
  });

  it('strips a Bitbucket "src" branch-browse URL', () => {
    const result = parseRepositoryUrl('https://bitbucket.org/team/project/src/release-2/README.md');
    assert.equal(result.cleanUrl, 'https://bitbucket.org/team/project');
    assert.equal(result.branch, 'release-2');
    assert.equal(result.host, 'git-bitbucket');
  });

  it('leaves an already-clonable URL untouched, with no branch detected', () => {
    const result = parseRepositoryUrl('https://github.com/org/repo');
    assert.equal(result.cleanUrl, 'https://github.com/org/repo');
    assert.equal(result.branch, undefined);
    assert.equal(result.wasPageUrl, false);
  });

  it('leaves an already-clonable .git URL untouched', () => {
    const result = parseRepositoryUrl('https://github.com/org/repo.git');
    assert.equal(result.wasPageUrl, false);
    assert.equal(result.branch, undefined);
  });
});

describe('parseLsRemoteOutput', () => {
  it('extracts every branch and the symref-reported default', () => {
    const raw = [
      'ref: refs/heads/main\tHEAD',
      'abc123\tHEAD',
      'abc123\trefs/heads/main',
      'def456\trefs/heads/developer',
      'ghi789\trefs/heads/release-2',
    ].join('\n');

    const result = parseLsRemoteOutput(raw);
    assert.equal(result.defaultBranch, 'main');
    assert.deepEqual(result.branches.sort(), ['developer', 'main', 'release-2']);
  });

  it('returns no default branch when the server did not report a symref', () => {
    const raw = ['abc123\trefs/heads/main', 'def456\trefs/heads/developer'].join('\n');
    const result = parseLsRemoteOutput(raw);
    assert.equal(result.defaultBranch, undefined);
    assert.deepEqual(result.branches.sort(), ['developer', 'main']);
  });

  it('ignores non-branch refs (tags) entirely', () => {
    const raw = ['abc\trefs/heads/main', 'def\trefs/tags/v1.0.0'].join('\n');
    const result = parseLsRemoteOutput(raw);
    assert.deepEqual(result.branches, ['main']);
  });
});

describe('credentialPrefix', () => {
  it('uses oauth2 for GitLab when no username is given', () => {
    assert.equal(credentialPrefix('git-gitlab', undefined, 'TOKEN'), 'oauth2:TOKEN');
  });

  it('uses the given username for GitLab when one is provided', () => {
    assert.equal(credentialPrefix('git-gitlab', 'alice', 'TOKEN'), 'alice:TOKEN');
  });

  it('uses x-token-auth for Bitbucket when no username is given', () => {
    assert.equal(credentialPrefix('git-bitbucket', undefined, 'TOKEN'), 'x-token-auth:TOKEN');
  });

  it('uses x-oauth-basic for GitHub and anything else', () => {
    assert.equal(credentialPrefix('git-github', undefined, 'TOKEN'), 'TOKEN:x-oauth-basic');
    assert.equal(credentialPrefix('git-generic', undefined, 'TOKEN'), 'TOKEN:x-oauth-basic');
  });
});

describe('classifySourceError', () => {
  const ctx = (overrides = {}) => ({ hadCredentials: false, wasPageUrl: false, host: 'git-generic' as const, ...overrides });

  it('classifies the exact reported failure as AUTH_REQUIRED when the URL was already clean', () => {
    const error = new Error(
      "fatal: unable to update url base from redirection\n  asked for: http://git.lucidloc.com/nitin.b/CFSummit2026/info/refs?service=git-upload-pack\n  redirect: http://git.lucidloc.com/users/sign_in",
    );
    const result = classifySourceError(error, ctx());
    assert.equal(result.category, 'AUTH_REQUIRED');
    assert.equal(result.requiresCredentials, true);
  });

  it('does not prompt for credentials again when the failure followed rewriting a page URL', () => {
    // Belt-and-braces: if parsing still leaves something the server rejects
    // the same way, it should not be presented as a credentials problem a
    // second time — the URL itself is what needs re-checking.
    const error = new Error('fatal: unable to update url base from redirection\n  redirect: .../users/sign_in');
    const result = classifySourceError(error, ctx({ wasPageUrl: true }));
    assert.equal(result.requiresCredentials, false);
  });

  it('distinguishes invalid credentials (already tried) from auth required (first attempt)', () => {
    const error = new Error('remote: HTTP Basic: Access denied. fatal: Authentication failed for ...');
    const first = classifySourceError(error, ctx({ hadCredentials: false }));
    const retry = classifySourceError(error, ctx({ hadCredentials: true }));

    assert.equal(first.category, 'INVALID_CREDENTIALS');
    assert.match(first.message, /requires authentication/i);
    assert.match(retry.message, /rejected/i);
  });

  it('classifies a 403 as permission denied, distinct from invalid credentials', () => {
    const error = new Error('remote: HTTP/1.1 403 Forbidden');
    const result = classifySourceError(error, ctx({ hadCredentials: true }));
    assert.equal(result.category, 'PERMISSION_DENIED');
    assert.equal(result.retryable, false);
  });

  it('classifies a missing repository distinctly from an auth problem', () => {
    const error = new Error("fatal: repository 'https://github.com/org/does-not-exist' not found");
    const result = classifySourceError(error, ctx());
    assert.equal(result.category, 'REPO_NOT_FOUND');
    assert.equal(result.requiresCredentials, false);
  });

  it('classifies a missing branch distinctly, so the fix is "pick a real branch" not "sign in"', () => {
    const error = new Error("fatal: couldn't find remote ref refs/heads/nonexistent-branch");
    const result = classifySourceError(error, ctx());
    assert.equal(result.category, 'BRANCH_NOT_FOUND');
  });

  it('classifies DNS/connectivity failures as network, not auth', () => {
    const error = new Error('fatal: unable to access: Could not resolve host: git.example.com');
    const result = classifySourceError(error, ctx());
    assert.equal(result.category, 'NETWORK_UNREACHABLE');
    assert.equal(result.requiresCredentials, false);
  });

  it('admits ignorance rather than guessing for an unrecognised error', () => {
    const error = new Error('the flux capacitor desynchronised');
    const result = classifySourceError(error, ctx());
    assert.equal(result.category, 'UNKNOWN');
  });
});
