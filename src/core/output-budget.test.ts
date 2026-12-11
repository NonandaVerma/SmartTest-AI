import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { profileFor, resolveOutputBudget } from './config';

/**
 * Answer-budget sizing.
 *
 * The platform used to ask for a fixed 8,000 tokens regardless of model. On
 * Gemini, whose text models allow 65,536, that made the platform itself the
 * thing cutting answers short. On a reasoning model it was worse: roughly
 * 2,000 tokens go on thinking before any answer is written, so the answer got
 * whatever was left and ran out mid-object.
 *
 * Two directions matter here. Asking for too little truncates; asking for more
 * than the window has left gets the request rejected outright. The configured
 * value is also a floor, never a target - an operator who raised it meant it.
 */

const auto = { maxOutputTokens: 8_000, autoSizeOutput: true };
const fixed = { maxOutputTokens: 8_000, autoSizeOutput: false };

describe('resolveOutputBudget', () => {
  test('honours an explicit fixed budget when auto-sizing is off', () => {
    assert.equal(resolveOutputBudget(profileFor('gemini-3.5-flash-lite'), 5_000, fixed), 8_000);
  });

  test('gives a reasoning model room to think on top of its answer', () => {
    const thinking = resolveOutputBudget(profileFor('qwen3.5:4b-q4_K_M'), 1_000, auto);

    assert.ok(
      thinking > auto.maxOutputTokens,
      'a model that spends tokens reasoning needs more than one that answers directly',
    );
  });

  test('does not inflate the budget for a model that answers directly', () => {
    assert.equal(resolveOutputBudget(profileFor('gemini-3.5-flash-lite'), 5_000, auto), 8_000);
  });

  test('never returns less than the configured floor', () => {
    const raised = { maxOutputTokens: 30_000, autoSizeOutput: true };
    assert.ok(resolveOutputBudget(profileFor('gemini-3.5-flash-lite'), 5_000, raised) >= 30_000);
  });

  test('never exceeds what the model will actually produce', () => {
    const huge = { maxOutputTokens: 500_000, autoSizeOutput: true };
    const profile = profileFor('gemma-4-31b-it');

    // The floor still applies, but auto-sizing must not request beyond the
    // model's own ceiling of its own accord.
    const budget = resolveOutputBudget(profile, 1_000, { maxOutputTokens: 1_000, autoSizeOutput: true });
    assert.ok(budget <= profile.maxOutputTokens, 'auto-sizing must respect the model ceiling');
    assert.ok(resolveOutputBudget(profile, 1_000, huge) >= huge.maxOutputTokens, 'an explicit floor still wins');
  });

  test('leaves room for a prompt that has already filled most of the window', () => {
    const profile = profileFor('qwen3.5:4b-q4_K_M');
    const nearlyFull = profile.contextWindow - 2_000;

    const budget = resolveOutputBudget(profile, nearlyFull, { maxOutputTokens: 500, autoSizeOutput: true });
    assert.ok(budget <= 2_000, 'asking for more than the window has left gets the request rejected');
  });

  test('stays positive for an unknown model, whose profile is deliberately small', () => {
    const budget = resolveOutputBudget(profileFor('something-nobody-listed:v1'), 1_000, auto);
    assert.ok(budget > 0);
  });
});
