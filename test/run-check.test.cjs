// The check state of a run: unchecked, passed, failed, or overridden.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runCheckState, guardDelivery, deliveryCheck } = require('../dist/run-check.js');

const step = (role, extra = {}) => ({ role, brief: `${role} brief`, profile: 'alex', kind: 'claude', accountId: 'claude:1', revision: 'r', status: 'done', tests: 'npm test: 3 passed', ended: 100, ...extra });
const run = (extra = {}) => ({ id: 'r1', request: 'Req', prompt: '', time: 1, status: 'done', steps: [step('Implement'), step('Tests')], costUsd: 0, sessions: [], ...extra });
const check = (command, ok = true) => ({ repo: '.', command, ok, code: ok ? 0 : 1, ms: 5, output: '' });

test('a run with no verify command is unchecked and says so', () => {
  const result = runCheckState(run());
  assert.equal(result.state, 'unchecked');
  assert.deepEqual(result.reasons, ['No verify command ran on this run.']);
});

test('a finished verify with all checks ok, not older than the last step, passes', () => {
  assert.deepEqual(runCheckState(run({ verify: { time: 100, checks: [check('npm test')] } })), { state: 'passed', reasons: [] });
  assert.deepEqual(runCheckState(run({ verify: { time: 500, checks: [check('npm test')] } })), { state: 'passed', reasons: [] });
});

test('a failed check fails the run and names its command', () => {
  const result = runCheckState(run({ verify: { time: 200, checks: [check('npm run lint'), check('npm test', false)] } }));
  assert.equal(result.state, 'failed');
  assert.ok(result.reasons.some(reason => reason.includes('npm test')));
});

test('a verify that is still running decides nothing', () => {
  const result = runCheckState(run({ verify: { time: 200, running: true, checks: [check('npm test', false)] } }));
  assert.deepEqual(result.reasons, ['The checks are running.'], 'and the run says so, not that no command ran');
  assert.equal(result.state, 'unchecked');
});

test('a verify with no checks does not pass', () => {
  assert.equal(runCheckState(run({ verify: { time: 200, checks: [] } })).state, 'unchecked');
});

test('a verify older than the last step leaves the run unchecked, failed or not', () => {
  const old = runCheckState(run({ verify: { time: 50, checks: [check('npm test')] } }));
  assert.equal(old.state, 'unchecked');
  assert.ok(old.reasons.includes('The verify commands ran before the last step.'));
  const oldFailed = runCheckState(run({ verify: { time: 50, checks: [check('npm test', false)] } }));
  assert.equal(oldFailed.state, 'unchecked');
  assert.ok(oldFailed.reasons.includes('The verify commands ran before the last step.'));
});

test('a step that reports no tests is named, counting from 1', () => {
  for (const tests of ['', 'Tests were not run', 'did not run anything', 'could not run npm', 'no tests exist', 'Skipped']) {
    const result = runCheckState(run({ steps: [step('Implement'), step('Tests', { tests })] }));
    assert.equal(result.state, 'unchecked');
    assert.ok(result.reasons.includes('Tests step 2 reported that no tests ran.'), tests);
  }
});

test('only a step that is there to run tests is asked for them: Implement and Tests, not Review', () => {
  const reasons = role => runCheckState(run({ steps: [step(role, { tests: '' }), step(role, { tests: 'not run' }), step(role, { tests: undefined })] })).reasons;
  assert.deepEqual(reasons('Implement'), ['No verify command ran on this run.', 'Implement step 1 reported that no tests ran.', 'Implement step 2 reported that no tests ran.', 'Implement step 3 reported that no tests ran.']);
  assert.deepEqual(reasons('Tests').slice(1), ['Tests step 1 reported that no tests ran.', 'Tests step 2 reported that no tests ran.', 'Tests step 3 reported that no tests ran.']);
  assert.deepEqual(reasons('Review'), ['No verify command ran on this run.'], 'a Review step reads the change and runs no tests');
  assert.deepEqual(reasons('Lead'), ['No verify command ran on this run.']);
});

test('a skipped Tests step is a reason', () => {
  const result = runCheckState(run({ steps: [step('Implement'), step('Tests', { status: 'skipped', tests: undefined })] }));
  assert.ok(result.reasons.includes('The Tests step was skipped.'));
});

test("a worker's own report never passes a run", () => {
  assert.equal(runCheckState(run({ steps: [step('Implement', { tests: 'npm test: all 40 passed' })] })).state, 'unchecked');
});

test('an override gives overridden with its reasons, until a verify finishes after it', () => {
  const override = { time: 300, action: 'merge', state: 'unchecked', reasons: ['No verify command ran on this run.'] };
  assert.deepEqual(runCheckState(run({ override })), { state: 'overridden', reasons: override.reasons, actions: ['merge'] });
  assert.equal(runCheckState(run({ override, verify: { time: 250, checks: [check('npm test', false)] } })).state, 'overridden');
  assert.equal(runCheckState(run({ override, verify: { time: 400, checks: [check('npm test')] } })).state, 'passed');
  assert.equal(runCheckState(run({ override, verify: { time: 400, checks: [check('npm test', false)] } })).state, 'failed');
});

test('reasons are one line of at most 200 characters', () => {
  const long = `npm run ${'x'.repeat(400)}\nsecond line`;
  const result = runCheckState(run({ verify: { time: 200, checks: [check(long, false)] } }));
  assert.equal(result.state, 'failed');
  for (const reason of result.reasons) {
    assert.ok(reason.length <= 200);
    assert.ok(!/[\r\n]/.test(reason));
  }
});

test('a run saved before this change is unchecked and does not throw', () => {
  const old = { id: 'r', request: 'x', prompt: '', time: 1, status: 'done', costUsd: 0, sessions: [], steps: [{ role: 'Implement', brief: 'b', status: 'done' }] };
  assert.equal(runCheckState(old).state, 'unchecked');
  assert.equal(runCheckState({ ...old, steps: [] }).state, 'unchecked');
});

test('a step skipped after the verify, with no end time, leaves the run passed', () => {
  const result = runCheckState(run({ steps: [step('Implement'), step('Review', { status: 'skipped', tests: undefined, ended: undefined })], verify: { time: 150, checks: [check('npm test')] } }));
  assert.equal(result.state, 'passed');
});

test('an override covers only the work that existed when it was made', () => {
  const override = { time: 300, action: 'merge', state: 'unchecked', reasons: ['No verify command ran on this run.'] };
  assert.equal(runCheckState(run({ override })).state, 'overridden');
  const later = runCheckState(run({ override, steps: [step('Implement'), step('Tests', { ended: 301 })] }));
  assert.equal(later.state, 'unchecked');
  assert.ok(later.reasons.includes('No verify command ran on this run.'));
  assert.equal(runCheckState(run({ override, steps: [step('Implement', { ended: 300 })] })).state, 'overridden');
});

const plan = (extra = {}) => ({ title: 'Merge into main', detail: 'Merges 2 files.', label: 'Merge', apply: async () => ({ summary: 'Merged.', links: ['a'] }), ...extra });
/** The callbacks a guard is given, and what they were called with, in order. */
const callbacks = (extra = {}) => {
  const calls = [];
  return { calls, source: 'user', record: (...args) => { calls.push(['audit', ...args]); }, override: async action => { calls.push(['override', action]); }, ...extra };
};
const passing = { time: 100, checks: [check('npm test')] };
const failing = commands => ({ time: 200, checks: commands.map(command => check(command, false)) });
/** A run that can change while a confirmation waits: `now` is what the guard reads. */
const changing = first => {
  const state = { now: first };
  return { state, current: () => state.now };
};

test('the guard keeps the text of a passed or overridden run, and applies it without a record', async () => {
  const override = { time: 300, action: 'merge', state: 'unchecked', reasons: ['No verify command ran on this run.'] };
  for (const record of [run({ verify: passing }), run({ override })]) {
    const guard = callbacks();
    const result = { summary: 'Merged.', links: [] };
    const input = plan({ apply: async () => result });
    const guarded = guardDelivery(input, () => record, 'merge', guard);
    assert.deepEqual([guarded.title, guarded.detail, guarded.label], [input.title, input.detail, input.label]);
    assert.equal(await guarded.apply(), result);
    assert.deepEqual(guard.calls, []);
  }
});

test('the guard names an unchecked or failed run in the title and detail', () => {
  const commands = Array.from({ length: 10 }, (_, index) => `cmd ${index + 1}`);
  const reasons = commands.map(command => `${command} failed with exit code 1.`);
  const failed = guardDelivery(plan(), () => run({ verify: failing(commands) }), 'merge', callbacks());
  assert.equal(failed.title, 'The checks of this run failed. Merge into main');
  assert.ok(failed.detail.startsWith(`Failed:\n${reasons.slice(0, 8).map(reason => `- ${reason}`).join('\n')}\n- and 2 more\n`));
  assert.ok(failed.detail.endsWith('\n\nMerges 2 files.'));
  const unchecked = guardDelivery(plan({ label: 'Push' }), () => run(), 'push', callbacks());
  assert.equal(unchecked.title, 'This run is not checked. Merge into main');
  assert.ok(unchecked.detail.startsWith('Not checked:\n- No verify command ran on this run.\n'));
  const eight = guardDelivery(plan(), () => run({ verify: failing(commands.slice(0, 8)) }), 'push', callbacks());
  assert.ok(!eight.detail.includes(' more'));
});

test('the warning ends its list with how to check the run, and its button says the change is made anyway', () => {
  const how = 'Run the checks first with Run Checks on the run, or xdev_squad_verify.';
  const unchecked = guardDelivery(plan(), () => run(), 'merge', callbacks());
  assert.equal(unchecked.detail, `Not checked:\n- No verify command ran on this run.\n${how}\n\nMerges 2 files.`);
  const failed = guardDelivery(plan({ label: 'Push and open merge request' }), () => run({ verify: failing(['npm test']) }), 'push', callbacks());
  assert.equal(failed.detail, `Failed:\n- npm test failed with exit code 1.\n${how}\n\nMerges 2 files.`);
  const many = guardDelivery(plan(), () => run({ verify: failing(Array.from({ length: 9 }, (_, index) => `cmd ${index + 1}`)) }), 'merge', callbacks());
  assert.ok(many.detail.includes(`\n- and 1 more\n${how}\n\n`));
  assert.ok(!guardDelivery(plan(), () => run({ verify: passing }), 'merge', callbacks()).detail.includes(how), 'a checked run is told nothing');
  // The title says whether the run is not checked or failed; the button only says that the person goes on.
  assert.deepEqual([unchecked.label, failed.label], ['Merge Anyway', 'Push Anyway']);
  assert.equal(guardDelivery(plan(), () => run({ verify: failing(['npm test']) }), 'merge', callbacks()).label, 'Merge Anyway');
  assert.equal(guardDelivery(plan(), () => run(), 'push', callbacks()).label, 'Push Anyway');
  assert.equal(guardDelivery(plan(), () => run({ verify: passing }), 'merge', callbacks()).label, 'Merge');
});

test('the guard checks the run again when the change starts, and refuses when it is not what was shown', async () => {
  const changed = { message: 'The run changed while this waited. Ask again.' };
  const later = [step('Implement'), step('Tests', { ended: 900 })];
  const cases = {
    'unchecked, then a verify passed': [run(), run({ verify: passing })],
    'unchecked, then a verify failed': [run(), run({ verify: failing(['npm test']) })],
    'passed, then a step ended': [run({ verify: passing }), run({ verify: passing, steps: later })],
    'passed, then a verify failed': [run({ verify: passing }), run({ verify: failing(['npm test']) })],
    'failed, then another command failed': [run({ verify: failing(['npm test']) }), run({ verify: failing(['npm run lint']) })],
    'unchecked, then for another reason': [run(), run({ verify: passing, steps: later })],
    'the run was removed': [run(), undefined]
  };
  for (const [name, [asked, now]] of Object.entries(cases)) {
    let applied = 0;
    const guard = callbacks();
    const { state, current } = changing(asked);
    const guarded = guardDelivery(plan({ apply: async () => { applied += 1; return { summary: '', links: [] }; } }), current, 'merge', guard);
    const before = guard.calls.length;
    state.now = now;
    await assert.rejects(guarded.apply(), changed, name);
    assert.equal(applied, 0, name);
    assert.equal(guard.calls.length, before, `${name}: nothing is recorded`);
  }
});

test('the guard applies the plan when the run is what was shown, and returns the result unchanged', async () => {
  for (const record of [run(), run({ verify: failing(['npm test']) }), run({ verify: passing })]) {
    const result = { summary: 'Merged.', links: [] };
    // The run is read again each time, so an equal run that is another object counts as unchanged.
    const guarded = guardDelivery(plan({ apply: async () => result }), () => structuredClone(record), 'merge', callbacks());
    assert.equal(await guarded.apply(), result);
  }
});

test('showing the warning writes an audit entry, once for each plan, and a plan that does not warn writes none', () => {
  const reasons = ['No verify command ran on this run.'];
  for (const [action, name] of [['merge', 'squad_merge_warned'], ['push', 'squad_push_warned']]) {
    const guard = callbacks();
    guardDelivery(plan(), () => run(), action, guard);
    assert.deepEqual(guard.calls, [['audit', 'user', name, true, { runId: 'r1', state: 'unchecked', reasons }]]);
  }
  const failed = callbacks();
  guardDelivery(plan(), () => run({ verify: failing(['npm test']) }), 'merge', failed);
  assert.deepEqual(failed.calls, [['audit', 'user', 'squad_merge_warned', true, { runId: 'r1', state: 'failed', reasons: ['npm test failed with exit code 1.'] }]]);
  const quiet = callbacks();
  guardDelivery(plan(), () => run({ verify: passing }), 'merge', quiet);
  assert.deepEqual(quiet.calls, []);
});

test('every audit entry carries the source that asked: the person in the Squad view, or an MCP client', async () => {
  for (const source of ['user', 'mcp']) {
    const guard = callbacks({ source });
    await guardDelivery(plan(), () => run(), 'push', guard).apply();
    await assert.rejects(guardDelivery(plan({ apply: async () => { throw new Error('rejected'); } }), () => run(), 'push', guard).apply(), /rejected/);
    const entries = guard.calls.filter(call => call[0] === 'audit');
    assert.deepEqual(entries.map(entry => [entry[2], entry[3]]), [['squad_push_warned', true], ['squad_push_unchecked', true], ['squad_push_warned', true], ['squad_push_unchecked', false]]);
    for (const entry of entries) assert.equal(entry[1], source);
  }
});

test('a reason goes to the audit log without what looks like a secret, and the person still reads the command', async () => {
  const guard = callbacks();
  const guarded = guardDelivery(plan(), () => run({ verify: failing(['PASSWORD=hunter2 npm test']) }), 'merge', guard);
  await guarded.apply();
  assert.ok(guarded.detail.includes('PASSWORD=hunter2 npm test failed with exit code 1.'));
  const entries = guard.calls.filter(call => call[0] === 'audit');
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.deepEqual(entry[4].reasons,['PASSWORD=*** npm test failed with exit code 1.']);
    assert.ok(!JSON.stringify(entry).includes('hunter2'));
  }
});

test('the yes is recorded after the change is made: the change, then the override, then the audit entry', async () => {
  const guard = callbacks();
  const result = { summary: 'Merged.', links: [] };
  const guarded = guardDelivery(plan({ apply: async () => { guard.calls.push(['apply']); return result; } }), () => run(), 'merge', guard);
  guard.calls.length = 0;
  assert.equal(await guarded.apply(), result);
  assert.deepEqual(guard.calls, [
    ['apply'], ['override', 'merge'],
    ['audit', 'user', 'squad_merge_unchecked', true, { runId: 'r1', state: 'unchecked', reasons: ['No verify command ran on this run.'] }]
  ]);
});

test('a change that fails records no override, writes an audit entry that is not ok, and the error goes on', async () => {
  const conflict = new Error('CONFLICT in a.txt');
  const guard = callbacks();
  const guarded = guardDelivery(plan({ apply: async () => { throw conflict; } }), () => run({ verify: failing(['npm test']) }), 'push', guard);
  guard.calls.length = 0;
  await assert.rejects(guarded.apply(), error => error === conflict);
  assert.deepEqual(guard.calls, [['audit', 'user', 'squad_push_unchecked', false, { runId: 'r1', state: 'failed', reasons: ['npm test failed with exit code 1.'] }, conflict]]);

  // A passed run that fails to merge has nothing to record: no warning was confirmed.
  const quiet = callbacks();
  await assert.rejects(guardDelivery(plan({ apply: async () => { throw conflict; } }), () => run({ verify: passing }), 'merge', quiet).apply(), error => error === conflict);
  assert.deepEqual(quiet.calls, []);
});

test('a change that was made stays made when its override cannot be saved, and the audit entry says so', async () => {
  const guard = callbacks({ override: async () => { throw new Error('disk full'); } });
  const result = { summary: 'Merged.', links: [] };
  const guarded = guardDelivery(plan({ apply: async () => result }), () => run(), 'merge', guard);
  guard.calls.length = 0;
  assert.equal(await guarded.apply(), result);
  assert.deepEqual(guard.calls, [['audit', 'user', 'squad_merge_unchecked', true, { runId: 'r1', state: 'unchecked', reasons: ['No verify command ran on this run.'], overrideSaved: false }]]);
});

test('a yes covers one action: a confirmed merge does not silence the push, and the other way round', async () => {
  const override = (action, state = 'unchecked') => ({ time: 300, action, state, reasons: ['What was confirmed.'] });
  for (const [done, next] of [['merge', 'push'], ['push', 'merge']]) {
    const record = run({ override: override(done) });
    assert.equal(runCheckState(record).state, 'overridden', 'the run reads overridden whatever is asked next');
    const again = callbacks();
    assert.equal(guardDelivery(plan(), () => record, done, again).title, 'Merge into main');
    assert.deepEqual(again.calls, [], 'the action that was confirmed is not warned about again');

    const other = callbacks();
    const guarded = guardDelivery(plan(), () => record, next, other);
    assert.equal(guarded.title, 'This run is not checked. Merge into main');
    assert.ok(guarded.detail.startsWith('Not checked:\n- No verify command ran on this run.\n'), 'the reasons are those of the run now');
    await guarded.apply();
    assert.deepEqual(other.calls.map(call => call.slice(0, 4)), [
      ['audit', 'user', `squad_${next}_warned`, true], ['override', next], ['audit', 'user', `squad_${next}_unchecked`, true]
    ]);
    assert.equal(other.calls[0][4].state, 'unchecked');
  }
  // A merge confirmed past failed checks: the push is warned about with the failure.
  const failed = run({ verify: failing(['npm test']), override: { ...override('merge', 'failed'), time: 300 } });
  assert.equal(guardDelivery(plan(), () => failed, 'push', callbacks()).title, 'The checks of this run failed. Merge into main');
  assert.equal(guardDelivery(plan(), () => failed, 'merge', callbacks()).title, 'Merge into main');
  assert.deepEqual(deliveryCheck(failed, 'push'), { state: 'failed', reasons: ['npm test failed with exit code 1.'] });
  assert.equal(deliveryCheck(failed, 'merge').state, 'overridden');
  assert.equal(deliveryCheck(run({ verify: passing }), 'push').state, 'passed');
});

test('the yes is kept for each action it was said to: after a merge and a push were confirmed, neither is asked about again', () => {
  const confirmed = (extra = {}) => ({ time: 300, action: 'push', actions: ['merge', 'push'], state: 'unchecked', reasons: ['What was confirmed.'], ...extra });
  const both = run({ override: confirmed() });
  assert.deepEqual(runCheckState(both), { state: 'overridden', reasons: ['What was confirmed.'], actions: ['merge', 'push'] });
  for (const action of ['merge', 'push']) {
    const guard = callbacks();
    assert.equal(guardDelivery(plan(), () => both, action, guard).title, 'Merge into main', action);
    assert.deepEqual(guard.calls, []);
    assert.equal(deliveryCheck(both, action).state, 'overridden');
  }
  // The check names the actions in one order, whatever the order they were confirmed in, and each once.
  assert.deepEqual(runCheckState(run({ override: confirmed({ action: 'merge', actions: ['push', 'merge', 'push'] }) })).actions, ['merge', 'push']);
  // An override saved with one action, before the list was kept, is read as a list of one.
  const one = run({ override: { time: 300, action: 'push', state: 'unchecked', reasons: [] } });
  assert.deepEqual(runCheckState(one).actions, ['push']);
  assert.equal(deliveryCheck(one, 'push').state, 'overridden');
  assert.equal(deliveryCheck(one, 'merge').state, 'unchecked');
  // What is not an action is not read as one, and an override that names none covers none.
  assert.deepEqual(runCheckState(run({ override: confirmed({ action: 'deploy', actions: ['deploy', 7, null, 'push'] }) })).actions, ['push']);
  assert.deepEqual(runCheckState(run({ override: confirmed({ action: undefined, actions: 'push' }) })).actions, []);
  const none = run({ override: { time: 300, state: 'unchecked', reasons: [] } });
  assert.deepEqual(runCheckState(none).actions, []);
  for (const action of ['merge', 'push']) assert.equal(deliveryCheck(none, action).state, 'unchecked');
  // Work after the yes is not covered by it, for either action.
  const later = run({ override: confirmed(), steps: [step('Implement'), step('Tests', { ended: 301 })] });
  for (const action of ['merge', 'push']) assert.equal(guardDelivery(plan(), () => later, action, callbacks()).title, 'This run is not checked. Merge into main');
});

test('a change to several repositories that fails after the first leaves a trace: the override, and an audit entry that says it was partial', async () => {
  const tree = (target, extra = {}) => ({ target, repo: `/w/${target}`, path: `/t/${target}`, branch: 'xdev/squad/1', base: 'b', commit: 'c1', ...extra });
  const conflict = new Error('CONFLICT in web/a.ts');
  const details = { runId: 'r1', state: 'unchecked', reasons: ['No verify command ran on this run.'] };
  const cases = [
    ['merge', { merged: 50 }],
    ['push', { pushed: { remote: 'origin', branch: 'xdev/squad/1', time: 50 } }]
  ];
  for (const [action, made] of cases) {
    // The first repository is changed, then the second fails.
    const { state, current } = changing(run({ trees: [tree('api'), tree('web')] }));
    const guard = callbacks();
    const guarded = guardDelivery(plan({ apply: async () => { state.now = run({ trees: [tree('api', made), tree('web')] }); throw conflict; } }), current, action, guard);
    guard.calls.length = 0;
    await assert.rejects(guarded.apply(), error => error === conflict);
    assert.deepEqual(guard.calls, [
      ['override', action],
      ['audit', 'user', `squad_${action}_unchecked`, false, { ...details, partial: true }, conflict]
    ], action);

    // Nothing was changed before it failed: no override, and the entry does not say partial.
    const nothing = callbacks();
    const untouched = run({ trees: [tree('api', made), tree('web')] });
    const failing = guardDelivery(plan({ apply: async () => { throw conflict; } }), () => untouched, action, nothing);
    nothing.calls.length = 0;
    await assert.rejects(failing.apply(), error => error === conflict);
    assert.deepEqual(nothing.calls, [['audit', 'user', `squad_${action}_unchecked`, false, details, conflict]], `${action}: what was made before does not count`);

    // A repository that was pushed or merged again counts as changed.
    const again = changing(run({ trees: [tree('api', made), tree('web')] }));
    const repeated = callbacks();
    const newer = action === 'merge' ? { merged: 60 } : { pushed: { ...made.pushed, time: 60 } };
    const second = guardDelivery(plan({ apply: async () => { again.state.now = run({ trees: [tree('api', newer), tree('web')] }); throw conflict; } }), again.current, action, repeated);
    repeated.calls.length = 0;
    await assert.rejects(second.apply(), error => error === conflict);
    assert.deepEqual(repeated.calls.map(call => call[0]), ['override', 'audit']);
  }
  // The other action of the run does not make this one partial: a push that landed while a merge failed.
  const other = changing(run({ trees: [tree('api'), tree('web')] }));
  const guard = callbacks();
  const merging = guardDelivery(plan({ apply: async () => { other.state.now = run({ trees: [tree('api', cases[1][1]), tree('web')] }); throw conflict; } }), other.current, 'merge', guard);
  guard.calls.length = 0;
  await assert.rejects(merging.apply(), error => error === conflict);
  assert.deepEqual(guard.calls, [['audit', 'user', 'squad_merge_unchecked', false, details, conflict]]);

  // The run is gone, or the override cannot be saved: the error still goes on, and the entry says what is known.
  const gone = changing(run({ trees: [tree('api'), tree('web')] }));
  const lost = callbacks({ override: async () => { throw new Error('disk full'); } });
  const unsaved = guardDelivery(plan({ apply: async () => { gone.state.now = run({ trees: [tree('api', { merged: 50 }), tree('web')] }); throw conflict; } }), gone.current, 'merge', lost);
  lost.calls.length = 0;
  await assert.rejects(unsaved.apply(), error => error === conflict);
  assert.deepEqual(lost.calls, [['audit', 'user', 'squad_merge_unchecked', false, { ...details, partial: true, overrideSaved: false }, conflict]]);
  const removed = changing(run({ trees: [tree('api'), tree('web')] }));
  const after = callbacks();
  const vanished = guardDelivery(plan({ apply: async () => { removed.state.now = undefined; throw conflict; } }), removed.current, 'merge', after);
  after.calls.length = 0;
  await assert.rejects(vanished.apply(), error => error === conflict);
  assert.deepEqual(after.calls, [['audit', 'user', 'squad_merge_unchecked', false, details, conflict]]);
});

test('the guard does not change the plan it is given, and a run that is gone cannot be asked about', () => {
  const input = plan();
  const apply = input.apply;
  guardDelivery(input, () => run(), 'merge', callbacks());
  assert.deepEqual({ ...input, apply: undefined }, { title: 'Merge into main', detail: 'Merges 2 files.', label: 'Merge', apply: undefined });
  assert.equal(input.apply, apply);
  assert.throws(() => guardDelivery(plan(), () => undefined, 'merge', callbacks()), /no longer available/);
});

/* ---------- S1: more cases ---------- */
const unchecked = result => assert.equal(result.state, 'unchecked');

test('a verify that is still running never gives passed or failed, whatever its checks hold', () => {
  for (const checks of [[], [check('npm test')], [check('npm test', false)], [check('npm test'), check('npm run lint', false)]]) {
    for (const time of [50, 100, 500]) {
      const result = runCheckState(run({ verify: { time, running: true, checks } }));
      assert.equal(result.state, 'unchecked', JSON.stringify({ time, checks: checks.length }));
      assert.deepEqual(result.reasons, ['The checks are running.']);
    }
  }
  // A running verify does not undo an override: only a finished verify replaces it.
  const override = { time: 300, action: 'merge', state: 'unchecked', reasons: ['r'] };
  assert.equal(runCheckState(run({ override, verify: { time: 400, running: true, checks: [check('npm test', false)] } })).state, 'overridden');
});

test('order in time: a step that ends after a passed verify makes it unchecked, a newer verify passes again', () => {
  const steps = ended => [step('Implement', { ended: 100 }), step('Review', { ended })];
  const verify = time => ({ time, checks: [check('npm test')] });
  const older = runCheckState(run({ steps: steps(200), verify: verify(150) }));
  unchecked(older);
  assert.ok(older.reasons.includes('The verify commands ran before the last step.'));
  assert.equal(runCheckState(run({ steps: steps(200), verify: verify(250) })).state, 'passed');
  assert.equal(runCheckState(run({ steps: steps(200), verify: verify(200) })).state, 'passed', 'the same millisecond counts as after the step');
  assert.equal(runCheckState(run({ steps: steps(200), verify: verify(199) })).state, 'unchecked', 'one millisecond before does not');
});

test('an override followed by a later step and a second override', () => {
  const override = time => ({ time, action: 'merge', state: 'unchecked', reasons: ['No verify command ran on this run.'] });
  const steps = [step('Implement', { ended: 100 }), step('Tests', { ended: 400 })];
  assert.equal(runCheckState(run({ steps, override: override(300) })).state, 'unchecked', 'a later step undoes the first override');
  assert.equal(runCheckState(run({ steps, override: override(500) })).state, 'overridden', 'a second override covers the later step');
  assert.deepEqual(runCheckState(run({ steps, override: override(500) })).reasons, ['No verify command ran on this run.']);
  // A verify from before the second override does not beat it; one after does.
  assert.equal(runCheckState(run({ steps, override: override(500), verify: { time: 450, checks: [check('npm test', false)] } })).state, 'overridden');
  assert.equal(runCheckState(run({ steps, override: override(500), verify: { time: 600, checks: [check('npm test', false)] } })).state, 'failed');
  assert.equal(runCheckState(run({ steps, override: override(500), verify: { time: 450, checks: [check('npm test')] } })).state, 'overridden');
});

test('a failed verify followed by a later step is unchecked: the failure is about older work', () => {
  const result = runCheckState(run({ steps: [step('Implement', { ended: 100 }), step('Implement', { ended: 300 })], verify: { time: 200, checks: [check('npm test', false)] } }));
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
    const result = runCheckState(shape);
    assert.ok(['unchecked', 'passed', 'failed', 'overridden'].includes(result.state), name);
    assert.ok(Array.isArray(result.reasons), name);
  }
  assert.ok(runCheckState(shapes.stoppedWithSkipped).reasons.includes('The Tests step was skipped.'));
  assert.equal(runCheckState(shapes.blocked).state, 'unchecked');
  assert.deepEqual(runCheckState(shapes.missingSteps).reasons, ['No verify command ran on this run.']);
  assert.deepEqual(runCheckState(shapes.olderState).state, 'unchecked');
  assert.deepEqual(runCheckState(shapes.emptyOverride), { state: 'overridden', reasons: [], actions: ['push'] });
  assert.equal(runCheckState(shapes.missingChecks).state, 'unchecked');
});

test('a tests text never appears in a reason; a long verify command is one short line; many failures give many reasons', () => {
  const secret = `Not run: SECRET-${'t'.repeat(1_000)}\nsecond`;
  const result = runCheckState(run({ steps: [step('Implement'), step('Tests', { tests: secret })] }));
  assert.deepEqual(result.reasons, ['No verify command ran on this run.', 'Tests step 2 reported that no tests ran.']);
  const fine = runCheckState(run({ steps: [step('Implement', { tests: `SECRET-${'t'.repeat(1_000)}\nline` })], verify: { time: 100, checks: [check('npm test')] } }));
  assert.deepEqual(fine, { state: 'passed', reasons: [] });

  const long = runCheckState(run({ verify: { time: 200, checks: [check(`${'a'.repeat(250)}\r\n${'b'.repeat(250)}\n`, false)] } }));
  assert.equal(long.reasons.length, 1);
  assert.ok(long.reasons[0].length <= 200);
  assert.ok(!/[\r\n]/.test(long.reasons[0]));

  const many = runCheckState(run({ verify: { time: 200, checks: Array.from({ length: 30 }, (_, index) => check(`cmd ${index + 1}`, false)) } }));
  assert.equal(many.state, 'failed');
  assert.equal(many.reasons.length, 30);
  const shown = guardDelivery(plan(), () => run({ verify: failing(Array.from({ length: 30 }, (_, index) => `cmd ${index + 1}`)) }), 'merge', callbacks()).detail;
  assert.equal(shown.split('\n').filter(item => item.startsWith('- ')).length, 9, '8 reasons and the "and more" line');
  assert.ok(shown.includes('- cmd 1 failed with exit code 1.') && shown.includes('- cmd 8 failed'));
  assert.ok(!shown.includes('cmd 9 failed'));
  assert.ok(shown.includes('- and 22 more'));
});

/** Reports of a worker that say no tests ran. */
const noTestReports = [
  'not run', 'Not run: no database', 'Did not run', 'didn\'t run', 'could not run the tests', 'couldn\'t run e2e', 'unable to run the tests', 'cannot run tests',
  'tests were not executed', 'not executed', 'N/A', 'n/a', 'none', 'None.', 'no tests', 'No tests were run', 'skipped', 'Skipped: no database',
  'Chưa chạy được test', 'không chạy test',
  // As the earlier pattern read them.
  'Tests were not run', 'did not run anything', 'could not run npm', 'could not run the suite', 'no tests exist', 'NO TESTS here', 'Skipped: no browser',
  // The shape the worker's schema asks for: the commands that ran and their outcome.
  'Tests: not run', 'npm test: not run (command not allowed)', 'The tests could not be run', 'Tests have not been run', 'Tests weren\'t run', 'Tests weren’t run',
  'npm test was not run', 'The suite was not run', 'npm test could not run: no database', 'Wrote the tests but could not run them', 'npm test: skipped',
  'Not applicable', '0 passed', '0 tests', 'npm test: 0 passing', 'Tests: none', 'npm test:\n  not run'
];
/** Reports of tests that ran, with words in them that an earlier pattern took for "no tests". */
const testReports = [
  'npm test: 412 passed', '412 passed, 1 skipped', '40 passed, 0 skipped', 'All 30 tests passed; nothing was skipped', 'No tests failed: 40 passed',
  'Added 3 tests; no tests failed', 'Added a skipped-state badge; 5 passed', 'Ran it: 12 passed (no tests failing)', 'ran node --test, all green', '2 tests added and run',
  'None failed; 12 passed', 'No test failures in 40 tests', 'Skipped 1, 40 passed',
  // A count of passed tests above zero says that tests ran, whatever else the report says.
  'Skipped: 0, Passed: 12', 'npm test: 12 passed, 0 failed', 'node --test: 40 passed; lint: not run', 'not run on Windows; 3 passed on Linux', '10 passed', '100 tests passed',
  'passed=7', 'The run did not run into a failure: all green'
];

test('reading what a worker says about its tests stays quick on long texts made to make a pattern try again and again', () => {
  const flagged = tests => runCheckState(run({ steps: [step('Implement', { tests })] })).reasons.includes('Implement step 1 reported that no tests ran.');
  // Texts made to make a pattern try again and again: long runs of what each part of it starts with.
  const hard = [
    '1 '.repeat(50_000), '12 a '.repeat(30_000), 'not '.repeat(50_000), 'not be '.repeat(30_000), 'pass '.repeat(40_000), 'no test '.repeat(30_000),
    ': '.repeat(60_000), 'the tests were '.repeat(10_000), `${' '.repeat(100_000)}x`, `${'0 '.repeat(50_000)}`, 'n\'t '.repeat(40_000), 'tests '.repeat(40_000)
  ];
  const began = Date.now();
  for (const text of hard) assert.equal(typeof flagged(text), 'boolean');
  assert.ok(Date.now() - began < 2_000, `took ${Date.now() - began} ms`);
});

test('a report that says no tests ran is told from a report of tests that ran', () => {
  const line = 'Implement step 1 reported that no tests ran.';
  const flagged = tests => runCheckState(run({ steps: [step('Implement', { tests })] })).reasons.includes(line);
  for (const text of noTestReports) {
    for (const shape of [text, text.toUpperCase(), text.toLowerCase(), `  ${text}\n`, `- ${text}`, text.normalize('NFD')]) assert.equal(flagged(shape), true, JSON.stringify(shape));
  }
  for (const text of testReports) {
    for (const shape of [text, text.toUpperCase(), `  ${text}\n`]) assert.equal(flagged(shape), false, JSON.stringify(shape));
  }
  for (const empty of ['', '   ', '\n', undefined]) assert.equal(flagged(empty), true, `empty counts as no tests: ${JSON.stringify(empty)}`);
});

test('what a worker says about its tests changes a reason and never the state', () => {
  const passing = { time: 100, checks: [check('npm test')] };
  for (const tests of [...noTestReports, ...testReports, '']) {
    assert.equal(runCheckState(run({ steps: [step('Implement', { tests })] })).state, 'unchecked', tests);
    // A verify that passed wins over a worker's "not run".
    assert.deepEqual(runCheckState(run({ steps: [step('Implement', { tests })], verify: passing })), { state: 'passed', reasons: [] }, tests);
  }
});

/* ---------- S1: what makes a passed run old ---------- */
test('a verify counts from when it started: a step that ended while it ran leaves the run unchecked', () => {
  const verify = (started, time, ok = true) => ({ started, time, checks: [check('npm test', ok)] });
  assert.equal(runCheckState(run({ verify: verify(100, 200) })).state, 'passed', 'the steps ended at 100, the verify started then');
  const during = runCheckState(run({ verify: verify(90, 200) }));
  assert.equal(during.state, 'unchecked');
  assert.ok(during.reasons.includes('The verify commands ran before the last step.'));
  assert.equal(runCheckState(run({ verify: verify(90, 200, false) })).state, 'unchecked', 'a failure on older files is not the state either');
  assert.equal(runCheckState(run({ verify: verify(100, 200, false) })).state, 'failed');
  // A verify saved before its start was kept counts from when it ended, as before.
  assert.equal(runCheckState(run({ verify: { time: 100, checks: [check('npm test')] } })).state, 'passed');
  assert.equal(runCheckState(run({ verify: { time: 99, checks: [check('npm test')] } })).state, 'unchecked');
});

test('a step that is working leaves the run unchecked and is named, whatever the verify and the override say', () => {
  const override = { time: 900, action: 'merge', state: 'unchecked', reasons: ['x'] };
  for (const status of ['running', 'terminal']) {
    const steps = [step('Implement'), step('Tests', { status, tests: undefined, ended: undefined })];
    for (const extra of [{}, { verify: passing }, { verify: failing(['npm test']) }, { verify: { started: 800, time: 900, checks: [check('npm test')] } }, { override }]) {
      const result = runCheckState(run({ status: 'active', steps, ...extra }));
      assert.equal(result.state, 'unchecked', `${status} ${JSON.stringify(Object.keys(extra))}`);
      assert.ok(result.reasons.includes('Step 2 is working.'), status);
    }
  }
  // A step that waits, or asks, is not working: the verify still counts.
  for (const status of ['pending', 'planned', 'blocked']) {
    const waiting = runCheckState(run({ status: 'active', steps: [step('Implement'), step('Tests', { status, tests: undefined, ended: undefined })], verify: passing }));
    assert.equal(waiting.state, 'passed', status);
  }
});

test('files that changed outside a step make a verify old, as a step does', () => {
  const verify = started => ({ started, time: started + 50, checks: [check('npm test')] });
  const old = runCheckState(run({ touched: 300, verify: verify(200) }));
  assert.equal(old.state, 'unchecked');
  assert.deepEqual(old.reasons, ['The verify commands ran before the files last changed.']);
  assert.equal(runCheckState(run({ touched: 300, verify: verify(300) })).state, 'passed');
  assert.equal(runCheckState(run({ touched: 300, verify: { started: 200, time: 250, checks: [check('npm test', false)] } })).state, 'unchecked', 'a failure is about the files from before');
  // An override covers the files as they were when the person said yes.
  const override = { time: 250, action: 'merge', state: 'unchecked', reasons: ['x'] };
  assert.equal(runCheckState(run({ touched: 240, override })).state, 'overridden');
  assert.equal(runCheckState(run({ touched: 300, override })).state, 'unchecked');
});

test('every repository of a run that has a commit needs a check of its own', () => {
  const tree = (target, extra = {}) => ({ target, repo: `/work/${target}`, path: `/trees/${target}`, branch: 'xdev/squad/1', base: 'b0', commit: 'c1', ...extra });
  const checkIn = (repo, ok = true) => ({ ...check('npm test', ok), repo });
  const verify = (...checks) => ({ started: 100, time: 200, checks });
  const both = [tree('.'), tree('api')];
  assert.deepEqual(runCheckState(run({ trees: both, verify: verify(checkIn('.'), checkIn('api')) })), { state: 'passed', reasons: [] });
  assert.deepEqual(runCheckState(run({ trees: both, verify: verify(checkIn('.')) })), { state: 'unchecked', reasons: ['No verify command ran in api.'] });
  assert.deepEqual(runCheckState(run({ trees: both, verify: verify(checkIn('api')) })), { state: 'unchecked', reasons: ['No verify command ran in workspace.'] });
  assert.deepEqual(runCheckState(run({ trees: [tree('api'), tree('web')], verify: verify(checkIn('.')) })).reasons, ['No verify command ran in api.', 'No verify command ran in web.']);
  // A repository in which the run committed nothing has nothing to check.
  assert.equal(runCheckState(run({ trees: [tree('.'), tree('api', { commit: undefined })], verify: verify(checkIn('.')) })).state, 'passed');
  // A failure is known, whatever was left out.
  assert.equal(runCheckState(run({ trees: both, verify: verify(checkIn('.', false)) })).state, 'failed');
  // An old verify says both: it is old, and it left a repository out.
  const old = runCheckState(run({ trees: both, verify: { started: 50, time: 60, checks: [checkIn('.')] } }));
  assert.deepEqual(old.reasons, ['The verify commands ran before the last step.', 'No verify command ran in api.']);
  // A run without worktrees, as an older state or a text-only run has, keeps the rule of one check.
  assert.equal(runCheckState(run({ trees: [], verify: verify(checkIn('.')) })).state, 'passed');
  assert.equal(runCheckState(run({ verify: verify(checkIn('.')) })).state, 'passed');
});
