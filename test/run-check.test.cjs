// The check state of a run: unchecked, passed, failed, or overridden.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runCheck } = require('../dist/run-check.js');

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
