const assert = require('node:assert/strict');
const { test } = require('node:test');
const { changeFigures, deliveryTime } = require('../dist/value.js');

const now = Date.parse('2026-12-09T08:00:00Z');
const hour = 3_600_000, minute = 60_000;
const at = time => new Date(time).toISOString();
const step = (minutes, attempts, costUsd, extra = {}) => ({ role: 'Implement', brief: 'b', profile: 'a', status: 'done', tests: '12 passed', ms: minutes * minute, attempts, costUsd, ...extra });
const tree = (extra = {}) => ({ target: '.', branch: 'xdev/squad/x', commit: 'c0ffee', ...extra });
/** The verify commands passed after the last step. */
const passed = ended => ({ started: ended + minute, time: ended + 2 * minute, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 1, output: '' }] });
/** A finished run that started `started` hours ago and was committed `finished` hours ago. */
const run = (id, started, finished, steps, extra = {}) => ({
  id, request: 'r', prompt: `Prompt of ${id}`, time: now - started * hour, finished: now - finished * hour, status: 'done', sessions: [],
  costUsd: steps.reduce((sum, item) => sum + item.costUsd, 0), steps: steps.map(item => ({ ...item, ended: now - finished * hour })), ...extra
});

/** A workflow with two runs, three tasks of one parallel plan, a run alone, a run that still works, and a run that wrote only text. */
function sample() {
  const runs = [
    run('a1', 8, 6, [step(30, 2, 1.2), step(10, 1, 0.3, { role: 'Review' })], { costUsd: 1.75, trees: [tree({ pushed: { time: now - 5 * hour, url: 'https://git.example.com/mr/1' } })], verify: passed(now - 6 * hour) }),
    run('a2', 7, 4, [step(50, 1, 2)], { costUsd: 1.5, trees: [tree({ merged: now - 3 * hour })], verify: passed(now - 4 * hour) }),
    run('b1', 30, 28, [step(20, 1, 0.4)], { title: 'Task one', batch: 'plan-9', trees: [tree({ pushed: { time: now - 27 * hour } })], verify: passed(now - 28 * hour) }),
    run('b2', 30, 29, [step(45, 3, 0.9)], { title: 'Task two', batch: 'plan-9', trees: [tree({ pushed: { time: now - 26 * hour } })] }),
    run('b3', 30, 29, [step(5, 1, 0.1)], { title: 'Task three', batch: 'plan-9', combinedInto: 'b1', trees: [tree()] }),
    run('c1', 2, 1, [step(15, 1, 0, { tokens: 5000 })], {
      trees: [tree({ pushed: { time: now - 30 * minute } })], override: { time: now - 31 * minute, action: 'push', state: 'unchecked', reasons: ['No verify command ran on this run.'] }
    }),
    { id: 'd1', request: 'r', prompt: 'Still working', time: now - 20 * minute, status: 'active', sessions: [], costUsd: 0, steps: [{ role: 'Implement', brief: 'b', profile: 'a', status: 'running', attempts: 1 }], trees: [tree()] },
    run('e1', 50, 49, [step(3, 1, 0.05)])
  ];
  const workflow = { id: 'wf-1', brief: 'Readiness probe', approved: [], version: 2, time: now - 10 * hour, runs: ['a1', 'a2', 'gone'] };
  return { runs, workflow };
}

test('a run is delivered when every worktree was merged or pushed at or after its last commit', () => {
  const base = { id: 'r', request: 'r', prompt: 'p', time: now - hour, finished: now - 10 * minute, status: 'done', sessions: [], costUsd: 0, steps: [] };
  assert.equal(deliveryTime({ ...base, trees: [tree({ pushed: { time: now - 5 * minute } })] }), now - 5 * minute);
  assert.equal(deliveryTime({ ...base, trees: [tree({ pushed: { time: now - 10 * minute } })] }), now - 10 * minute, 'at the time of the commit counts');
  assert.equal(deliveryTime({ ...base, trees: [tree({ merged: now - 4 * minute, pushed: { time: now - 30 * minute } })] }), now - 4 * minute, 'the later of a merge and a push');
  assert.equal(deliveryTime({ ...base, trees: [tree({ merged: now - 4 * minute }), tree({ target: 'api', pushed: { time: now - minute } })] }), now - minute);
  assert.equal(deliveryTime({ ...base, trees: [tree({ merged: now - 4 * minute }), tree({ target: 'api' })] }), undefined);
  assert.equal(deliveryTime({ ...base, trees: [tree({ pushed: { time: now - 30 * minute } })] }), undefined, 'pushed before the last commit');
  assert.equal(deliveryTime({ ...base, trees: [tree({ merged: now - 30 * minute })] }), undefined, 'merged before the last commit');
  assert.equal(deliveryTime({ ...base, status: 'active', trees: [tree({ pushed: { time: now - 5 * minute } })] }), undefined);
  assert.equal(deliveryTime({ ...base, trees: [] }), undefined);
  assert.equal(deliveryTime(base), undefined);
});

test('one request is one change: a workflow with its runs, the tasks of a parallel plan, or a run alone', () => {
  const { runs, workflow } = sample();
  const rows = changeFigures(runs, workflow);
  assert.deepEqual(rows.map(row => [row.kind, row.id, row.runs]), [
    ['run', 'd1', ['d1']], ['run', 'c1', ['c1']], ['workflow', 'wf-1', ['a1', 'a2']], ['run', 'b1', ['b1', 'b2', 'b3']], ['run', 'e1', ['e1']]
  ], 'the newest request first');
  const [working, alone, flow, plan, text] = rows;

  // The workflow: asked 10 hours ago, its last run merged 3 hours ago. The runs worked 40 and 50 minutes; only the longer one is taken off.
  assert.deepEqual(flow, {
    kind: 'workflow', id: 'wf-1', title: 'Readiness probe', runs: ['a1', 'a2'], requestedAt: at(now - 10 * hour), requestedFrom: 'workflow', deliveredAt: at(now - 3 * hour),
    leadMs: 7 * hour, workerMs: 50 * minute, waitMs: 7 * hour - 50 * minute, costUsd: 3.75, costMissing: false, tries: 4, steps: 3, check: 'passed', counted: true, reason: null
  });
  // The parallel plan: one row, from when the plan was approved to the last push. The task that was merged into another needs no delivery of its own.
  assert.deepEqual(plan, {
    kind: 'run', id: 'b1', title: 'Task one', runs: ['b1', 'b2', 'b3'], requestedAt: at(now - 30 * hour), requestedFrom: 'plan', deliveredAt: at(now - 26 * hour),
    leadMs: 4 * hour, workerMs: 45 * minute, waitMs: 4 * hour - 45 * minute, costUsd: 1.4, costMissing: false, tries: 5, steps: 3, check: 'unchecked', counted: false, reason: 'unchecked'
  });
  // A run alone, pushed while nothing had checked it, with a step that reports tokens and no cost.
  assert.deepEqual(alone, {
    kind: 'run', id: 'c1', title: 'Prompt of c1', runs: ['c1'], requestedAt: at(now - 2 * hour), requestedFrom: 'plan', deliveredAt: at(now - 30 * minute),
    leadMs: 90 * minute, workerMs: 15 * minute, waitMs: 75 * minute, costUsd: 0, costMissing: true, tries: 1, steps: 1, check: 'overridden', counted: false, reason: 'overridden'
  });
  assert.deepEqual([working.deliveredAt, working.leadMs, working.waitMs, working.workerMs, working.tries, working.counted, working.reason], [null, null, null, 0, 1, false, 'active']);
  assert.deepEqual([text.deliveredAt, text.leadMs, text.check, text.counted, text.reason], [null, null, 'unchecked', false, 'notDelivered'], 'a run without a worktree delivers nothing');
});

test('a change is not delivered until each of its runs is, and its check is the worst of them', () => {
  const { runs, workflow } = sample();
  const [a1, a2] = runs;
  const figures = (first, second) => changeFigures([first, second], workflow)[0];
  assert.equal(figures(a1, { ...a2, trees: [tree()] }).reason, 'notDelivered');
  assert.equal(figures(a1, { ...a2, trees: [tree()] }).leadMs, null);
  assert.equal(figures(a1, { ...a2, status: 'active' }).reason, 'active', 'an active run comes first');
  const failed = { ...a2, verify: { ...a2.verify, checks: [{ repo: '.', command: 'npm test', ok: false, code: 1, ms: 1, output: '' }] } };
  assert.deepEqual([figures(a1, failed).check, figures(a1, failed).reason, figures(a1, failed).counted], ['failed', 'failed', false]);
  assert.equal(figures({ ...a1, verify: undefined }, failed).check, 'failed', 'failed is worse than unchecked');
  // A run that was merged into another run of the change is delivered with it, and its own check does not count.
  const into = figures(a1, { ...a2, combinedInto: 'a1', trees: [tree()], verify: undefined });
  assert.deepEqual([into.deliveredAt, into.check, into.counted], [at(now - 5 * hour), 'passed', true]);
  // A run that was merged into a run this machine no longer keeps still needs its own delivery.
  assert.equal(changeFigures([{ ...a2, combinedInto: 'removed', trees: [tree()] }], undefined)[0].reason, 'notDelivered');
});

test('a workflow that kept no start time counts from the approval of the plan, and the wait is never below zero', () => {
  const { runs, workflow } = sample();
  const [a1] = runs;
  const old = changeFigures([a1], { ...workflow, time: undefined })[0];
  assert.deepEqual([old.kind, old.requestedAt, old.requestedFrom, old.leadMs], ['workflow', at(now - 8 * hour), 'plan', 3 * hour]);
  const long = changeFigures([{ ...a1, steps: [step(600, 1, 1)] }], workflow)[0];
  assert.deepEqual([long.leadMs, long.workerMs, long.waitMs], [5 * hour, 10 * hour, 0]);
  assert.deepEqual(changeFigures([], workflow), [], 'a workflow without runs is no change yet');
  assert.deepEqual(changeFigures([], undefined), []);
});
