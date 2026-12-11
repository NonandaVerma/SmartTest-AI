import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_PROFILES, UNKNOWN_MODEL_PROFILE, profileFor } from './config';

/**
 * The profile table answers "will this packet fit", so the failure that
 * matters is an over-generous answer: it lets an oversized packet go out and
 * be silently truncated by the server, which is the confidently-wrong output
 * the platform exists to prevent. These guard the conservative direction.
 */
describe('profileFor', () => {
  test('resolves a known hosted model exactly', () => {
    const profile = profileFor('gemini-3.5-flash-lite');
    assert.equal(profile.contextWindow, 1_048_576);
    assert.equal(profile.rpd, 500);
    assert.equal(profile.source, 'provider-api');
  });

  test('matches a local model despite its size and quantisation tag', () => {
    const profile = profileFor('qwen3.5:4b-q4_K_M');
    assert.equal(profile.reasoning, 'always');
    assert.equal(profile.runtimeWindowVaries, true);
  });

  test('prefers the longest matching family so qwen3.5 does not resolve as qwen3', () => {
    assert.notEqual(profileFor('qwen3.5:4b').contextWindow, profileFor('qwen3:8b').contextWindow);
    assert.equal(profileFor('qwen3.5:4b').contextWindow, 262_144);
  });

  test('recognises reasoning families, which need extra output headroom', () => {
    for (const model of ['qwen3.5:4b-q4_K_M', 'deepseek-r1:7b', 'qwen3:8b']) {
      assert.equal(profileFor(model).reasoning, 'always', model);
    }
  });

  test('falls back to the conservative unknown profile rather than guessing high', () => {
    const profile = profileFor('some-model-nobody-has-described:v1');
    assert.deepEqual(profile, UNKNOWN_MODEL_PROFILE);
    assert.ok(profile.contextWindow <= 8_192, 'unknown models must assume a small window');
  });

  test('never returns undefined, because a caller would have to invent capacity', () => {
    for (const model of ['', 'x', '::::', 'Qwen3.5:LATEST']) {
      assert.ok(profileFor(model).contextWindow > 0, model);
    }
  });

  test('marks every local family as runtime-variable, since the server sets num_ctx', () => {
    for (const model of ['qwen3.5:4b', 'deepseek-r1:7b', 'llama3:8b', 'mistral:7b', 'gemma3:4b']) {
      assert.equal(profileFor(model).runtimeWindowVaries, true, model);
    }
  });

  test('keeps hosted profiles internally consistent', () => {
    for (const [model, profile] of Object.entries(MODEL_PROFILES)) {
      assert.ok(profile.contextWindow > profile.maxOutputTokens, `${model}: output must fit inside the window`);
      assert.ok(profile.maxOutputTokens > 0, model);
      if (profile.rpm) assert.ok(profile.rpm > 0, model);
    }
  });

  test('records where each number came from, so a guess is never read as a measurement', () => {
    assert.equal(profileFor('gemma-4-31b-it').source, 'provider-api');
    assert.equal(profileFor('gpt-4.1').source, 'documented');
    assert.equal(profileFor('qwen3.5:4b').source, 'estimated');
  });
});
