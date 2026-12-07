// Two members on one real git remote: Alex publishes a plan and a blocked step, Kim asks to approve and answer, and
// Alex's machine checks, asks, applies, and reports back through the branch.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { TeamBranch, gitIn } = require('../dist/team-git.js');
const { TeamSync } = require('../dist/team-sync.js');
const { memberId } = require('../dist/team-board.js');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const step = (role, status, extra = {}) => ({ role, brief: `${role} brief`, profile: 'p', kind: 'claude', accountId: 'a', revision: 'r', status, ...extra });

function member(root, remote, name, state, options = {}) {
  const dir = join(root, name);
  git(root, 'clone', '--quiet', remote, dir);
  git(dir, 'config', 'user.email', `${name}@example.com`);
  git(dir, 'config', 'user.name', name);
  const applied = [];
  const asked = [];
  const recorded = [];
  const host = {
    member: async () => ({ id: memberId(`${name}@example.com`), name }),
    source: () => state,
    approvals: () => options.approvals ?? 'ask',
    ask: async (action, summary) => { asked.push(summary); return options.choice?.(action); },
    apply: async (action) => {
      if (options.fail) throw new Error(options.fail);
      applied.push(action);
      if (action.kind === 'approvePlan') state.plan = undefined;
    },
    changed: () => undefined,
    record: (action, ok, details) => recorded.push({ action, ok, ...details })
  };
  const sync = new TeamSync(new TeamBranch(gitIn(dir), join(root, `${name}.index`)), host, 10);
  return { sync, applied, asked, recorded, state, id: memberId(`${name}@example.com`) };
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-team-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  git(root, 'init', '--quiet', '--bare', remote);
  return { root, remote };
}

const alexState = () => ({
  runs: [{ id: 'r1', request: 'Health check', prompt: '', time: 1, status: 'active', steps: [step('Implement', 'blocked', { question: 'Which port?' })], costUsd: 0, sessions: [] }],
  plan: { id: 'p1', jobs: [{ role: 'Tests', brief: 'Write tests', profile: 'p' }] },
  busyRuns: []
});

test('a teammate sees the board, asks, and the owner applies after saying yes', async (t) => {
  const { root, remote } = setup(t);
  const alex = member(root, remote, 'alex', alexState(), { choice: () => 'apply' });
  const kim = member(root, remote, 'kim', { runs: [], busyRuns: [] });
  await alex.sync.sync();
  await kim.sync.sync();
  const view = kim.sync.view();
  assert.deepEqual(view.members.map(item => item.name), ['alex']);
  const plan = view.columns.find(column => column.id === 'backlog').cards[0];
  const question = view.columns.find(column => column.id === 'blocked').cards[0];
  assert.equal(question.question, 'Which port?');

  assert.match(await kim.sync.request({ card: plan.id }), /Sent to alex/);
  await assert.rejects(kim.sync.request({ card: question.id }), /Write an answer/);
  await kim.sync.request({ card: question.id, answer: '8080' });
  assert.equal(kim.sync.view().members[0].requested, 2);

  await alex.sync.sync(); // asks; the yes starts another sync that applies both
  await new Promise(resolve => setTimeout(resolve, 50));
  await alex.sync.sync();
  assert.equal(alex.asked.length, 2);
  assert.match(alex.asked[0], /kim approves your plan \(1 task\)/);
  assert.match(alex.asked[1], /kim answers Implement on “Health check”: “8080”/);
  assert.deepEqual(alex.applied.map(action => action.kind), ['approvePlan', 'answer']);
  assert.equal(alex.applied[1].answer, '8080');

  await kim.sync.sync();
  assert.equal(kim.sync.view().members[0].requested, 0, 'the owner handled both and removed the request files');
  assert.equal(git(remote, 'ls-tree', '-r', '--name-only', 'xdev-squad', 'actions/'), '');
  const alexDoc = kim.sync.docOf(alex.id);
  assert.deepEqual(alexDoc.handled.map(item => item.result), ['applied', 'applied']);
  assert.equal(alexDoc.plan, undefined, 'the plan is no longer pending on Alex\'s board');
  assert.ok(alex.recorded.some(entry => entry.action === 'team_request_handled' && entry.from === 'kim'));
});

test('a request that no longer fits is marked stale without asking; a declined one is not applied', async (t) => {
  const { root, remote } = setup(t);
  const alex = member(root, remote, 'alex', alexState(), { choice: () => 'decline' });
  const kim = member(root, remote, 'kim', { runs: [], busyRuns: [] });
  await alex.sync.sync();
  await kim.sync.sync();
  const plan = kim.sync.view().columns.find(column => column.id === 'backlog').cards[0];
  await kim.sync.request({ card: plan.id });
  await kim.sync.request({ card: kim.sync.view().columns.find(column => column.id === 'blocked').cards[0].id, answer: '80' });
  alex.state.plan = undefined; // Alex approved it alone meanwhile.
  await alex.sync.sync();
  await new Promise(resolve => setTimeout(resolve, 50));
  await alex.sync.sync();
  assert.equal(alex.asked.length, 1, 'only the answer is asked about');
  assert.deepEqual(alex.applied, []);
  await kim.sync.sync();
  assert.deepEqual(kim.sync.docOf(alex.id).handled.map(item => [item.result, item.note ?? '']),
    [['stale', 'The plan is no longer waiting for approval.'], ['declined', '']]);
});

test('apply mode runs without asking; ignore mode leaves requests where they are; a failure is reported', async (t) => {
  const { root, remote } = setup(t);
  const alex = member(root, remote, 'alex', alexState(), { approvals: 'ignore' });
  const kim = member(root, remote, 'kim', { runs: [], busyRuns: [] });
  await alex.sync.sync();
  await kim.sync.sync();
  await kim.sync.request({ card: kim.sync.view().columns.find(column => column.id === 'backlog').cards[0].id });
  await alex.sync.sync();
  assert.equal(git(remote, 'ls-tree', '-r', '--name-only', 'xdev-squad', 'actions/').split('\n').length, 1);

  const bob = member(root, remote, 'bob', alexState(), { approvals: 'apply', fail: 'No account can run Tests.' });
  await bob.sync.sync();
  await kim.sync.sync();
  await kim.sync.request({ card: kim.sync.view().columns.find(column => column.id === 'backlog').cards.find(card => card.owner === 'bob').id });
  await bob.sync.sync();
  assert.equal(bob.asked.length, 0);
  await kim.sync.sync();
  assert.deepEqual(kim.sync.docOf(bob.id).handled.map(item => [item.result, item.note]), [['failed', 'No account can run Tests.']]);
  await assert.rejects(kim.sync.request({ card: 'team:000000000000:plan:x:0' }), /changed/);
});

test('only changes are published, and a reload keeps the handled list', async (t) => {
  const { root, remote } = setup(t);
  const state = alexState();
  const alex = member(root, remote, 'alex', state);
  await alex.sync.sync();
  await alex.sync.sync();
  assert.equal(git(remote, 'rev-list', '--count', 'xdev-squad'), '1', 'nothing changed, nothing pushed');
  state.busyRuns = ['r1'];
  alex.sync.publishSoon();
  await new Promise(resolve => setTimeout(resolve, 100));
  await alex.sync.sync();
  assert.equal(git(remote, 'rev-list', '--count', 'xdev-squad'), '2');
  const again = new TeamSync(new TeamBranch(gitIn(join(root, 'alex')), join(root, 'again.index')), {
    member: async () => ({ id: alex.id, name: 'alex' }), source: () => state, approvals: () => 'ask',
    ask: async () => undefined, apply: async () => undefined, changed: () => undefined, record: () => undefined
  });
  await again.sync();
  assert.equal(git(remote, 'rev-list', '--count', 'xdev-squad'), '2', 'a new window does not republish the same board');
});

test('a waiting request can be answered from MCP; the VS Code question answered later does nothing', async (t) => {
  const { root, remote } = setup(t);
  let answerInVsCode = [];
  const alex = member(root, remote, 'alex', alexState(), { choice: () => new Promise(resolve => answerInVsCode.push(resolve)) });
  const kim = member(root, remote, 'kim', { runs: [], busyRuns: [] });
  await alex.sync.sync();
  await kim.sync.sync();
  const plan = kim.sync.view().columns.find(column => column.id === 'backlog').cards[0];
  await kim.sync.request({ card: plan.id });
  await kim.sync.request({ card: kim.sync.view().columns.find(column => column.id === 'blocked').cards[0].id, answer: '8080' });
  assert.deepEqual(alex.sync.waiting(), []);
  await alex.sync.sync();
  const waiting = alex.sync.waiting();
  assert.deepEqual(waiting.map(item => [item.kind, item.from]), [['approvePlan', 'kim'], ['answer', 'kim']]);
  assert.match(waiting[0].summary, /kim approves your plan/);

  assert.deepEqual(await alex.sync.answer(waiting[0].id, 'apply'), { result: 'applied' });
  assert.deepEqual(alex.applied.map(action => action.kind), ['approvePlan']);
  assert.deepEqual(alex.sync.waiting().map(item => item.kind), ['answer']);
  await assert.rejects(alex.sync.answer(waiting[0].id, 'apply'), /not waiting any more/);
  assert.deepEqual(await alex.sync.answer(waiting[1].id, 'decline'), { result: 'declined' });

  // The questions shown in VS Code are answered afterwards: nothing more happens.
  for (const resolve of answerInVsCode) resolve('apply');
  await new Promise(resolve => setTimeout(resolve, 50));
  await alex.sync.sync();
  assert.deepEqual(alex.applied.map(action => action.kind), ['approvePlan']);
  assert.deepEqual(alex.sync.waiting(), []);
  await kim.sync.sync();
  assert.deepEqual(kim.sync.docOf(alex.id).handled.map(item => item.result), ['applied', 'declined']);
});

test('a request the teammate withdraws, or one that goes stale, stops waiting', async (t) => {
  const { root, remote } = setup(t);
  const alex = member(root, remote, 'alex', alexState(), { choice: () => new Promise(() => undefined) });
  const kim = member(root, remote, 'kim', { runs: [], busyRuns: [] });
  await alex.sync.sync();
  await kim.sync.sync();
  await kim.sync.request({ card: kim.sync.view().columns.find(column => column.id === 'backlog').cards[0].id });
  await alex.sync.sync();
  assert.equal(alex.sync.waiting().length, 1);
  alex.state.plan = undefined;
  await alex.sync.sync();
  assert.deepEqual(alex.sync.waiting(), [], 'stale');
});
