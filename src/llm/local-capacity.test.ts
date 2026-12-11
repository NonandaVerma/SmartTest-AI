import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { profileFor } from '../core/config';
import {
  OLLAMA_DEFAULT_CONTEXT,
  describeCapacityRisk,
  effectiveWindow,
  type LocalModelCapacity,
} from './local-capacity';

/**
 * Local capacity resolution.
 *
 * The trap these guard is optimism. A model advertising a 262,144-token
 * architecture is routinely served inside a 4,096-token window, and the server
 * clips anything longer without reporting it. Resolving to the architecture
 * figure would therefore let an oversized packet through to be silently cut,
 * which is the failure the platform exists to prevent - so the conservative
 * answer has to win wherever the two disagree.
 */

const qwen = profileFor('qwen3.5:4b-q4_K_M');

describe('effectiveWindow', () => {
  test('prefers what the server says it will allocate', () => {
    const capacity: LocalModelCapacity = {
      architectureWindow: 262_144,
      runtimeWindow: 16_384,
      runtimeWindowUnstated: false,
    };

    assert.equal(effectiveWindow(capacity, qwen), 16_384);
  });

  test('assumes the server default when the server states no window', () => {
    const capacity: LocalModelCapacity = { architectureWindow: 262_144, runtimeWindowUnstated: true };

    assert.equal(
      effectiveWindow(capacity, qwen),
      OLLAMA_DEFAULT_CONTEXT,
      'an unstated window means the default applies, not the architecture maximum',
    );
  });

  test('never resolves to the architecture figure when a server answered', () => {
    const capacity: LocalModelCapacity = { architectureWindow: 262_144, runtimeWindowUnstated: true };

    assert.ok(effectiveWindow(capacity, qwen) < 262_144);
  });

  test('falls back to the profile only when nothing answered', () => {
    assert.equal(effectiveWindow(undefined, qwen), qwen.contextWindow);
  });
});

describe('describeCapacityRisk', () => {
  const unstated: LocalModelCapacity = { architectureWindow: 262_144, runtimeWindowUnstated: true };

  test('says nothing when the evidence fits', () => {
    assert.equal(describeCapacityRisk(unstated, qwen, 1_000, 'qwen3.5:4b-q4_K_M'), undefined);
  });

  test('warns when the evidence is larger than the server will read', () => {
    const warning = describeCapacityRisk(unstated, qwen, 6_100, 'qwen3.5:4b-q4_K_M');
    assert.ok(warning, 'an oversized packet must produce a warning');
  });

  test('explains the cause rather than only the symptom', () => {
    const warning = describeCapacityRisk(unstated, qwen, 6_100, 'qwen3.5:4b-q4_K_M') ?? '';

    assert.match(warning, /4,096/, 'the reader should see which limit applied');
    assert.match(warning, /262,144/, 'and that the model itself supports more');
  });

  test('gives the exact commands to fix it, not a token lecture', () => {
    const warning = describeCapacityRisk(unstated, qwen, 6_100, 'qwen3.5:4b-q4_K_M') ?? '';

    assert.match(warning, /ollama run qwen3\.5:4b-q4_K_M/);
    assert.match(warning, /\/set parameter num_ctx \d+/);
    assert.match(warning, /\/save /);
  });

  test('suggests a window that actually fits the evidence', () => {
    const warning = describeCapacityRisk(unstated, qwen, 6_100, 'qwen3.5:4b-q4_K_M') ?? '';
    const suggested = Number(warning.match(/num_ctx (\d+)/)?.[1]);

    assert.ok(suggested >= 6_100 * 2, 'the suggestion must leave room for the answer as well as the evidence');
  });

  test('never suggests more than the architecture allows', () => {
    const small: LocalModelCapacity = { architectureWindow: 8_192, runtimeWindowUnstated: true };
    const warning = describeCapacityRisk(small, qwen, 100_000, 'tiny:1b') ?? '';
    const suggested = Number(warning.match(/num_ctx (\d+)/)?.[1]);

    assert.equal(suggested, 8_192);
  });

  test('reports a configured window honestly rather than blaming the default', () => {
    const configured: LocalModelCapacity = {
      architectureWindow: 262_144,
      runtimeWindow: 8_192,
      runtimeWindowUnstated: false,
    };
    const warning = describeCapacityRisk(configured, qwen, 20_000, 'qwen3.5:4b-q4_K_M') ?? '';

    assert.match(warning, /set to allow 8,192/);
    assert.doesNotMatch(warning, /has not been given a context size/);
  });
});
