// The check state of a run: unchecked, passed, failed, or overridden.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runCheck, guardDelivery } = require('../dist/run-check.js');

const step = (role, extra = {}) => ({ role, brief: `${role} brief`, profile: 'alex', kind: 'claude', accountId: 'claude:1', revision: 'r', status: 'done', tests: 'npm test: 3 passed', ended: 100, ...extra });
const run = (extra = {}) => ({ id: 'r1', request: 'Req', prompt: '', time: 1, status: 'done', steps: [step('Implement'), step('Tests')], costUsd: 0, sessions: [], ...extra });
const check = (command, ok = true) => ({ repo: '.', command, ok, code: ok ? 0 : 1, ms: 5, output: '' });

test('a run with no verify command is unchecked and says so', () => {
  const result = runCheck(run());
  assert.equal(result.state, 'unchecked');
  assert.deepEqual(result.reasons, ['No verify command ran on this run.']);
});

test('a finished verify with all checks ok, not older than the last step, passes', () => {
  assert.deepEqual(runCheck(run({ verify: { time: 100, checks: [check('npm test')] } })), { state: 'passed', reasons: [] });
  assert.deepEqual(runCheck(run({ verify: { time: 500, checks: [check('npm test')] } })), { state: 'passed', reasons: [] });
});

test('a failed check fails the run and names its command', () => {
  const result = runCheck(run({ verify: { time: 200, checks: [check('npm run lint'), check('npm test', false)] } }));
  assert.equal(result.state, 'failed');
  assert.ok(result.reasons.some(reason => reason.includes('npm test')));
});

test('a verify that is still running decides nothing', () => {
  const result = runCheck(run({ verify: { time: 200, running: true, checks: [check('npm test', false)] } }));
  assert.equal(result.state, 'unchecked');
});

test('a verify with no checks does not pass', () => {
  assert.equal(runCheck(run({ verify: { time: 200, checks: [] } })).state, 'unchecked');
});

test('a verify older than the last step leaves the run unchecked, failed or not', () => {
  const old = runCheck(run({ verify: { time: 50, checks: [check('npm test')] } }));
  assert.equal(old.state, 'unchecked');
  assert.ok(old.reasons.includes('The verify commands ran before the last step.'));
  const oldFailed = runCheck(run({ verify: { time: 50, checks: [check('npm test', false)] } }));
  assert.equal(oldFailed.state, 'unchecked');
  assert.ok(oldFailed.reasons.includes('The verify commands ran before the last step.'));
});

test('a step that reports no tests is named, counting from 1', () => {
  for (const tests of ['', 'Tests were not run', 'did not run anything', 'could not run npm', 'no tests exist', 'Skipped']) {
    const result = runCheck(run({ steps: [step('Implement'), step('Review', { tests })] }));
    assert.equal(result.state, 'unchecked');
    assert.ok(result.reasons.includes('Review step 2 reported no tests.'), tests);
  }
});

test('a skipped Tests step is a reason', () => {
  const result = runCheck(run({ steps: [step('Implement'), step('Tests', { status: 'skipped', tests: undefined })] }));
  assert.ok(result.reasons.includes('The Tests step was skipped.'));
});

test("a worker's own report never passes a run", () => {
  assert.equal(runCheck(run({ steps: [step('Implement', { tests: 'npm test: all 40 passed' })] })).state, 'unchecked');
});

test('an override gives overridden with its reasons, until a verify finishes after it', () => {
  const override = { time: 300, action: 'merge', state: 'unchecked', reasons: ['No verify command ran on this run.'] };
  assert.deepEqual(runCheck(run({ override })), { state: 'overridden', reasons: override.reasons });
  assert.equal(runCheck(run({ override, verify: { time: 250, checks: [check('npm test', false)] } })).state, 'overridden');
  assert.equal(runCheck(run({ override, verify: { time: 400, checks: [check('npm test')] } })).state, 'passed');
  assert.equal(runCheck(run({ override, verify: { time: 400, checks: [check('npm test', false)] } })).state, 'failed');
});

test('reasons are one line of at most 200 characters', () => {
  const long = `npm run ${'x'.repeat(400)}\nsecond line`;
  const result = runCheck(run({ verify: { time: 200, checks: [check(long, false)] } }));
  assert.equal(result.state, 'failed');
  for (const reason of result.reasons) {
    assert.ok(reason.length <= 200);
    assert.ok(!/[\r\n]/.test(reason));
  }
});

test('a run saved before this change is unchecked and does not throw', () => {
  const old = { id: 'r', request: 'x', prompt: '', time: 1, status: 'done', costUsd: 0, sessions: [], steps: [{ role: 'Implement', brief: 'b', status: 'done' }] };
  assert.equal(runCheck(old).state, 'unchecked');
  assert.equal(runCheck({ ...old, steps: [] }).state, 'unchecked');
});

test('a step skipped after the verify, with no end time, leaves the run passed', () => {
  const result = runCheck(run({ steps: [step('Implement'), step('Review', { status: 'skipped', tests: undefined, ended: undefined })], verify: { time: 150, checks: [check('npm test')] } }));
  assert.equal(result.state, 'passed');
});

test('an override covers only the work that existed when it was made', () => {
  const override = { time: 300, action: 'merge', state: 'unchecked', reasons: ['No verify command ran on this run.'] };
  assert.equal(runCheck(run({ override })).state, 'overridden');
  const later = runCheck(run({ override, steps: [step('Implement'), step('Tests', { ended: 301 })] }));
  assert.equal(later.state, 'unchecked');
  assert.ok(later.reasons.includes('No verify command ran on this run.'));
  assert.equal(runCheck(run({ override, steps: [step('Implement', { ended: 300 })] })).state, 'overridden');
});

const plan = (extra = {}) => ({ title: 'Merge into main', detail: 'Merges 2 files.', label: 'Merge', apply: async () => ({ summary: 'Merged.', links: ['a'] }), ...extra });

test('guardDelivery returns the same plan for a passed or overridden run and never asks', async () => {
  for (const state of ['passed', 'overridden']) {
    let asked = 0;
    const input = plan();
    const guarded = guardDelivery(input, { state, reasons: ['x'] }, 'merge', async () => { asked += 1; });
    assert.equal(guarded, input);
    await guarded.apply();
    assert.equal(asked, 0);
  }
});

test('guardDelivery names an unchecked or failed run in the title, detail, and label', () => {
  const reasons = Array.from({ length: 10 }, (_, index) => `reason ${index + 1}`);
  const unchecked = guardDelivery(plan(), { state: 'unchecked', reasons }, 'merge', async () => {});
  assert.equal(unchecked.title, 'This run is not checked. Merge into main');
  assert.equal(unchecked.label, 'Merge Unchecked Run');
  assert.equal(unchecked.detail, `Not checked:\n${reasons.slice(0, 8).map(reason => `- ${reason}`).join('\n')}\n- and 2 more\n\nMerges 2 files.`);
  const failed = guardDelivery(plan({ label: 'Push' }), { state: 'failed', reasons: ['npm test failed.'] }, 'push', async () => {});
  assert.equal(failed.title, 'The checks of this run failed. Merge into main');
  assert.equal(failed.label, 'Push Failed Run');
  assert.equal(failed.detail, 'Failed:\n- npm test failed.\n\nMerges 2 files.');
  const eight = guardDelivery(plan(), { state: 'unchecked', reasons: reasons.slice(0, 8) }, 'push', async () => {});
  assert.ok(!eight.detail.includes('more'));
  assert.equal(eight.label, 'Push Unchecked Run');
});

test('guardDelivery asks first, then applies, and returns the result unchanged', async () => {
  const order = [];
  const result = { summary: 'Merged.', links: [] };
  const check = { state: 'unchecked', reasons: ['r'] };
  const guarded = guardDelivery(plan({ apply: async () => { order.push('apply'); return result; } }), check, 'merge', async got => { order.push(got); });
  assert.equal(await guarded.apply(), result);
  assert.deepEqual(order, [check, 'apply']);
});

test('guardDelivery lets errors pass and skips the old apply when the confirmation fails', async () => {
  let applied = 0;
  const base = plan({ apply: async () => { applied += 1; return { summary: '', links: [] }; } });
  await assert.rejects(guardDelivery(base, { state: 'unchecked', reasons: [] }, 'merge', async () => { throw new Error('no record'); }).apply(), /no record/);
  assert.equal(applied, 0);
  const broken = plan({ apply: async () => { throw new Error('conflict'); } });
  await assert.rejects(guardDelivery(broken, { state: 'failed', reasons: [] }, 'push', async () => {}).apply(), /conflict/);
});

test('guardDelivery does not change the plan it is given', () => {
  const input = plan();
  const apply = input.apply;
  guardDelivery(input, { state: 'unchecked', reasons: ['r'] }, 'merge', async () => {});
  assert.deepEqual({ ...input, apply: undefined }, { title: 'Merge into main', detail: 'Merges 2 files.', label: 'Merge', apply: undefined });
  assert.equal(input.apply, apply);
});
