import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { describeHardwareRisk, memoryCeiling } from './ollama-adapter';

const GB = 1024 ** 3;

/**
 * Local-model safety limits.
 *
 * Measured against a real machine: 15.8 GB total with 1.9 GB free, a six-core
 * CPU and no dedicated graphics card, where one 9,000-token request at a
 * 16,384-token window took 194 seconds. That case is the reason these exist -
 * a context window is paid for in memory and in time whether or not it is
 * filled, and exhausting a user's memory two hours into a run is worse than
 * reading less evidence per call.
 *
 * Both functions must therefore fail toward the cautious answer, and must
 * speak in minutes rather than tokens, because the person reading the warning
 * is not expected to know what a token is.
 */

describe('memoryCeiling', () => {
  test('keeps to the smallest window when memory is nearly spent', () => {
    // Below the reserve there is nothing to claim, so the floor applies.
    assert.equal(memoryCeiling(1.2 * GB), 4_096);
  });

  test('affords a useful window on a busy but adequate machine', () => {
    // The measured cost of a 16,384-token window is ~0.5 GB, not several, so
    // a machine with a couple of gigabytes free must not be capped at the
    // floor - that was the defect this replaced, and it made local generation
    // fall back to the deterministic engine for no real reason.
    assert.ok(memoryCeiling(3 * GB) >= 16_384);
  });

  test('scales the cost with model size rather than assuming one model', () => {
    const small = memoryCeiling(6 * GB, 4);
    const large = memoryCeiling(6 * GB, 30);

    assert.ok(large <= small, 'a larger model costs more per token, so it must not be given a larger window');
  });

  test('grows with available memory', () => {
    const ceilings = [1.9, 5, 9, 15, 24].map((gb) => memoryCeiling(gb * GB));
    const sorted = [...ceilings].sort((a, b) => a - b);

    assert.deepEqual(ceilings, sorted, 'more free memory must never mean a smaller window');
  });

  test('never returns a window too small to hold a prompt at all', () => {
    assert.ok(memoryCeiling(0.1 * GB) >= 4_096);
  });
});

describe('describeHardwareRisk', () => {
  test('says nothing for a short run on a machine with memory to spare', () => {
    assert.equal(describeHardwareRisk(5, 190, 12 * GB), undefined);
  });

  test('warns when a run will take hours', () => {
    const warning = describeHardwareRisk(175, 190, 12 * GB) ?? '';

    assert.match(warning, /hours/, 'the cost must be stated in time the reader can judge');
    assert.match(warning, /175 features/);
  });

  test('warns about memory separately from time', () => {
    const tight = describeHardwareRisk(175, 190, 1.9 * GB) ?? '';
    const roomy = describeHardwareRisk(175, 190, 12 * GB) ?? '';

    assert.match(tight, /1\.9 GB of memory is free/);
    assert.doesNotMatch(roomy, /memory is free/, 'a machine with room must not be warned about memory');
  });

  test('offers the faster alternative rather than only stating the problem', () => {
    const warning = describeHardwareRisk(175, 190, 1.9 * GB) ?? '';
    assert.match(warning, /hosted model/);
  });

  test('speaks in minutes and seconds, never in tokens or gigabytes of context', () => {
    const warning = describeHardwareRisk(175, 190, 1.9 * GB) ?? '';

    assert.doesNotMatch(warning, /token/i);
    assert.doesNotMatch(warning, /num_ctx/);
  });

  test('scales its estimate with the number of features', () => {
    const small = describeHardwareRisk(40, 190, 1.9 * GB) ?? '';
    const large = describeHardwareRisk(400, 190, 1.9 * GB) ?? '';

    const hoursIn = (text: string) => Number(text.match(/about ([\d.]+) hours/)?.[1] ?? 0);
    assert.ok(hoursIn(large) > hoursIn(small));
  });
});
