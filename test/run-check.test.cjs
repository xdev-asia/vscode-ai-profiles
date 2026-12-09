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

/* ---------- S1: more cases ---------- */
const unchecked = result => assert.equal(result.state, 'unchecked');

test('a verify that is still running never gives passed or failed, whatever its checks hold', () => {
  for (const checks of [[], [check('npm test')], [check('npm test', false)], [check('npm test'), check('npm run lint', false)]]) {
    for (const time of [50, 100, 500]) {
      const result = runCheck(run({ verify: { time, running: true, checks } }));
      assert.equal(result.state, 'unchecked', JSON.stringify({ time, checks: checks.length }));
      assert.ok(result.reasons.includes('No verify command ran on this run.'));
    }
  }
  // A running verify does not undo an override: only a finished verify replaces it.
  const override = { time: 300, action: 'merge', state: 'unchecked', reasons: ['r'] };
  assert.equal(runCheck(run({ override, verify: { time: 400, running: true, checks: [check('npm test', false)] } })).state, 'overridden');
});

test('order in time: a step that ends after a passed verify makes it unchecked, a newer verify passes again', () => {
  const steps = ended => [step('Implement', { ended: 100 }), step('Review', { ended })];
  const verify = time => ({ time, checks: [check('npm test')] });
  const older = runCheck(run({ steps: steps(200), verify: verify(150) }));
  unchecked(older);
  assert.ok(older.reasons.includes('The verify commands ran before the last step.'));
  assert.equal(runCheck(run({ steps: steps(200), verify: verify(250) })).state, 'passed');
  assert.equal(runCheck(run({ steps: steps(200), verify: verify(200) })).state, 'passed', 'the same millisecond counts as after the step');
  assert.equal(runCheck(run({ steps: steps(200), verify: verify(199) })).state, 'unchecked', 'one millisecond before does not');
});

test('an override followed by a later step and a second override', () => {
  const override = time => ({ time, action: 'merge', state: 'unchecked', reasons: ['No verify command ran on this run.'] });
  const steps = [step('Implement', { ended: 100 }), step('Tests', { ended: 400 })];
  assert.equal(runCheck(run({ steps, override: override(300) })).state, 'unchecked', 'a later step undoes the first override');
  assert.equal(runCheck(run({ steps, override: override(500) })).state, 'overridden', 'a second override covers the later step');
  assert.deepEqual(runCheck(run({ steps, override: override(500) })).reasons, ['No verify command ran on this run.']);
  // A verify from before the second override does not beat it; one after does.
  assert.equal(runCheck(run({ steps, override: override(500), verify: { time: 450, checks: [check('npm test', false)] } })).state, 'overridden');
  assert.equal(runCheck(run({ steps, override: override(500), verify: { time: 600, checks: [check('npm test', false)] } })).state, 'failed');
  assert.equal(runCheck(run({ steps, override: override(500), verify: { time: 450, checks: [check('npm test')] } })).state, 'overridden');
});

test('a failed verify followed by a later step is unchecked: the failure is about older work', () => {
  const result = runCheck(run({ steps: [step('Implement', { ended: 100 }), step('Implement', { ended: 300 })], verify: { time: 200, checks: [check('npm test', false)] } }));
  unchecked(result);
  assert.ok(result.reasons.includes('The verify commands ran before the last step.'));
  assert.ok(!result.reasons.some(reason => reason.includes('failed')));
});

test('odd shapes of a run give a state and never throw', () => {
  const base = { id: 'r', request: 'x', prompt: '', time: 1, costUsd: 0, sessions: [] };
  const shapes = {
    stoppedWithSkipped: run({ status: 'stopped', steps: [step('Implement'), step('Review', { status: 'skipped', tests: undefined, ended: undefined }), step('Tests', { status: 'skipped', tests: undefined, ended: undefined })] }),
    blocked: run({ status: 'active', steps: [step('Implement'), step('Review', { status: 'blocked', tests: undefined, summary: 'Question' })] }),
    emptySteps: run({ steps: [] }),
    missingSteps: { ...base, status: 'done' },
    olderState: { ...base, status: 'done', steps: [{ role: 'Implement', brief: 'b', status: 'done' }] },
    emptyOverride: run({ override: { time: 500, action: 'push', state: 'failed', reasons: [] } }),
    missingChecks: run({ verify: { time: 500 } })
  };
  for (const [name, shape] of Object.entries(shapes)) {
    const result = runCheck(shape);
    assert.ok(['unchecked', 'passed', 'failed', 'overridden'].includes(result.state), name);
    assert.ok(Array.isArray(result.reasons), name);
  }
  assert.ok(runCheck(shapes.stoppedWithSkipped).reasons.includes('The Tests step was skipped.'));
  assert.equal(runCheck(shapes.blocked).state, 'unchecked');
  assert.deepEqual(runCheck(shapes.missingSteps).reasons, ['No verify command ran on this run.']);
  assert.deepEqual(runCheck(shapes.olderState).state, 'unchecked');
  assert.deepEqual(runCheck(shapes.emptyOverride), { state: 'overridden', reasons: [] });
  assert.equal(runCheck(shapes.missingChecks).state, 'unchecked');
});

test('a tests text never appears in a reason; a long verify command is one short line; many failures give many reasons', () => {
  const secret = `SECRET-${'t'.repeat(1_000)}\nnot run\nsecond`;
  const result = runCheck(run({ steps: [step('Implement'), step('Review', { tests: secret })] }));
  assert.deepEqual(result.reasons, ['No verify command ran on this run.', 'Review step 2 reported no tests.']);
  const fine = runCheck(run({ steps: [step('Implement', { tests: `SECRET-${'t'.repeat(1_000)}\nline` })], verify: { time: 100, checks: [check('npm test')] } }));
  assert.deepEqual(fine, { state: 'passed', reasons: [] });

  const long = runCheck(run({ verify: { time: 200, checks: [check(`${'a'.repeat(250)}\r\n${'b'.repeat(250)}\n`, false)] } }));
  assert.equal(long.reasons.length, 1);
  assert.ok(long.reasons[0].length <= 200);
  assert.ok(!/[\r\n]/.test(long.reasons[0]));

  const many = runCheck(run({ verify: { time: 200, checks: Array.from({ length: 30 }, (_, index) => check(`cmd ${index + 1}`, false)) } }));
  assert.equal(many.state, 'failed');
  assert.equal(many.reasons.length, 30);
  const shown = guardDelivery(plan(), many, 'merge', async () => {}).detail;
  assert.equal(shown.split('\n').filter(item => item.startsWith('- ')).length, 9, '8 reasons and the "and more" line');
  assert.ok(shown.includes('- cmd 1 failed with exit code 1.') && shown.includes('- cmd 8 failed'));
  assert.ok(!shown.includes('cmd 9 failed'));
  assert.ok(shown.includes('- and 22 more'));
});

test('the words that count as no tests, in any letter case, and reports that do not', () => {
  const counts = tests => runCheck(run({ steps: [step('Implement', { tests })] })).reasons.includes('Implement step 1 reported no tests.');
  for (const text of ['not run', 'NOT RUN', 'Did Not Run', 'COULD NOT RUN', 'could not run the suite', 'No Tests', 'NO TESTS here', 'skipped', 'SKIPPED', 'Skipped: no browser']) assert.ok(counts(text), text);
  for (const text of ['npm test: 412 passed', 'ran node --test, all green', '2 tests added and run']) assert.ok(!counts(text), text);
  assert.ok(counts('   '), 'blank is no report');
});
