import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { extractSafeConfigValues, isConfigValueSource } from './config-values';

/**
 * `.env` files are excluded as credential-bearing, and must stay excluded.
 * But on a real application that exclusion also discarded
 * `VITE_APP_API_URL`, leaving every composed endpoint
 * (`${BASE_URL}/api/sections`) unresolvable — no call bound to a backend
 * route and zero end-to-end flows were traced.
 *
 * These tests pin the narrow exception: routing facts are recovered, and
 * anything that could be a credential is not. The security guarantee is the
 * point, so the refusals matter as much as the extractions.
 */

describe('extractSafeConfigValues', () => {
  it('recovers a base URL, the value that makes composed endpoints resolvable', () => {
    const values = extractSafeConfigValues('VITE_APP_API_URL="http://127.0.0.1:43756/ilsWebApi/"');
    assert.equal(values.VITE_APP_API_URL, 'http://127.0.0.1:43756/ilsWebApi/');
  });

  it('refuses credential-shaped keys even when the value looks like a URL', () => {
    const values = extractSafeConfigValues(
      [
        'API_KEY=https://not-really-a-url-but-shaped-like-one',
        'STRIPE_SECRET=https://x',
        'AUTH_TOKEN=/token',
        'DB_PASSWORD=/p',
        'SESSION_SECRET=/s',
        'DATABASE_DSN=https://db',
      ].join('\n'),
    );
    assert.deepEqual(values, {}, 'no credential-shaped key may survive, whatever its value looks like');
  });

  it('refuses values that are not routing facts, so nothing is kept "just in case"', () => {
    const values = extractSafeConfigValues(
      ['APP_NAME=Inventreefy', 'DEBUG=true', 'PORT=5173', 'RETRIES=3'].join('\n'),
    );
    assert.deepEqual(values, {});
  });

  it('refuses a URL carrying embedded credentials, which is itself a secret', () => {
    const values = extractSafeConfigValues('SERVICE_URL=https://admin:hunter2@internal.example.com/api');
    assert.deepEqual(values, {});
  });

  it('handles quoting, export prefixes, comments and blank lines', () => {
    const values = extractSafeConfigValues(
      [
        '# routing config',
        '',
        "export BASE_PATH='/ilsWebApi'",
        'VITE_API="https://api.example.com/v1"   ',
        'OTHER=/plain/path # trailing comment',
      ].join('\n'),
    );

    assert.equal(values.BASE_PATH, '/ilsWebApi');
    assert.equal(values.VITE_API, 'https://api.example.com/v1');
    assert.equal(values.OTHER, '/plain/path');
  });

  it('keeps a real secrets file empty of anything useful to an attacker', () => {
    // A representative mixed file: the routing value survives, nothing else.
    const values = extractSafeConfigValues(
      [
        'VITE_APP_API_URL=https://api.example.com/',
        'VITE_STRIPE_PUBLIC_KEY=pk_live_abc123',
        'JWT_SECRET=supersecretvalue',
        'SMTP_PASSWORD=hunter2',
      ].join('\n'),
    );

    assert.deepEqual(Object.keys(values), ['VITE_APP_API_URL']);
  });
});

describe('isConfigValueSource', () => {
  it('recognises dotenv files in their usual variants', () => {
    for (const name of ['.env', '.env.local', '.env.production', '.env.stag', '.env.dev']) {
      assert.equal(isConfigValueSource(name), true, name);
    }
  });

  it('does not claim unrelated files', () => {
    for (const name of ['env.js', 'environment.ts', 'config.json', 'README.md']) {
      assert.equal(isConfigValueSource(name), false, name);
    }
  });
});
