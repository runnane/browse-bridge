import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSmoke } from '../src/core/smoke.js';

/** Records what runSmoke did, in order. */
function rig(overrides = {}) {
  const calls = [];
  return {
    calls,
    opts: {
      steps: async () => ({ text: 'ok', errors: [] }),
      partial: () => ({ errors: ['console boom'] }),
      writeJson: (j) => calls.push(['write', j]),
      quit: async () => { calls.push(['quit']); },
      exit: (c) => calls.push(['exit', c]),
      timeoutMs: 200,
      quitTimeoutMs: 100,
      ...overrides,
    },
  };
}

test('smoke: every step succeeding writes the JSON without an error and leaves the exit to quit()', async () => {
  const { calls, opts } = rig();
  const res = await runSmoke(opts);
  assert.deepEqual(res, { json: { text: 'ok', errors: [] }, code: 0 });
  assert.deepEqual(calls, [['write', { text: 'ok', errors: [] }], ['quit']]);
});

test('smoke: a rejected page script writes the error and what was collected, then exits non-zero', async () => {
  const { calls, opts } = rig({
    steps: async (progress) => {
      progress('render the window');
      throw new Error('Script failed to execute');
    },
  });
  const res = await runSmoke(opts);
  assert.equal(res.code, 1);
  assert.equal(res.json.error, 'smoke failed during "render the window": Script failed to execute');
  assert.deepEqual(res.json.errors, ['console boom']);
  assert.deepEqual(calls, [['write', res.json], ['quit'], ['exit', 1]]);
});

test('smoke: a step that never resolves hits the bound, names its stage and exits non-zero', async () => {
  const { calls, opts } = rig({
    steps: (progress) => { progress('open the window'); return new Promise(() => {}); },
    timeoutMs: 50,
  });
  const res = await runSmoke(opts);
  assert.equal(res.code, 1);
  assert.equal(res.json.error, 'smoke failed during "open the window": timed out after 50 ms');
  assert.deepEqual(calls.at(-1), ['exit', 1]);
  assert.equal(calls[0][0], 'write');
});

test('smoke: a quit() that throws or hangs cannot hold the exit', async () => {
  for (const quit of [async () => { throw new Error('closeMaster refused'); }, () => new Promise(() => {})]) {
    const { calls, opts } = rig({ quit, quitTimeoutMs: 30 });
    const res = await runSmoke(opts);
    assert.equal(res.code, 0);
    assert.deepEqual(calls, [['write', { text: 'ok', errors: [] }], ['exit', 0]]);
  }
});

test('smoke: a JSON that cannot be written is a failure, not a silent success', async () => {
  const { calls, opts } = rig({ writeJson: () => { throw new Error('EACCES'); } });
  const res = await runSmoke(opts);
  assert.equal(res.code, 1);
  assert.match(res.json.error, /could not write the smoke JSON: EACCES/);
  assert.deepEqual(calls.at(-1), ['exit', 1]);
});
