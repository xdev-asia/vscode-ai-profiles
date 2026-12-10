const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { runCheck, stopGraceMs, writeChangelog } = require('../dist/sdlc-check.js');
const { runCheckState } = require('../dist/run-check.js');
const { insertChangelog, parseRequirements, mentionedRequirements, verifyReport } = require('../dist/workflow.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];

function memento() {
  const values = new Map();
  return { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

function report(output, extra = {}) {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, ...extra });
}

async function setup(respond, extraHost = {}) {
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  const profiles = roleNames.map((role, index) => ({
    provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000`
  }));
  for (const [index, role] of roleNames.entries()) {
    await squad.save(role, { account: `claude:0000000${index}-0000-0000-0000-000000000000`, brief: '', status: 'Ready', blocker: '' });
  }
  const runs = [];
  const worktrees = {
    committed: [],
    async create(folder, id) { return { repo: folder, path: `${folder}/.wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
    async commit(tree, message) { this.committed.push(message); return { commit: `c0ffee${this.committed.length}`, stat: ' a.ts | 2 +-', files: 1 }; },
    async remove() {},
    async changedFiles() { return ['src/a.ts']; },
    async changes() { return []; },
    async discard() {}
  };
  const checks = [];
  const changelogs = [];
  const host = {
    profiles: async () => profiles,
    executable: async () => '/bin/claude',
    folder: () => '/repo',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async request => { runs.push(request); return respond(request); },
    worktrees,
    verifyCommands: () => ['npm test', 'npm run lint'],
    check: async (cwd, command) => { checks.push({ cwd, command }); return host.result(command); },
    result: () => ({ code: 0, output: 'ok', ms: 5 }),
    writeChangelog: async (folder, entry) => { changelogs.push({ folder, entry }); },
    ...extraHost
  };
  const open = () => new SquadChat(storage, accounts, squad, () => {}, host);
  return { open, runs, worktrees, checks, changelogs, host };
}

async function settle(chat) {
  const end = Date.now() + 2_000;
  while (chat.snapshot().busy) {
    assert.ok(Date.now() < end, 'Chat did not settle');
    await tick();
  }
}

test('an SDLC workflow plans with Lead, builds on a worktree, verifies with real checks, and commits the release notes', async () => {
  const { open, runs, worktrees, checks, changelogs, host } = await setup(request => {
    if (request.mode === 'plan') {
      return report({ reply: 'Three steps', tasks: [
        { role: 'Implement', brief: 'REQ-1: add GET /health' }, { role: 'Tests', brief: 'REQ-1, REQ-2: test the endpoint' }
      ] });
    }
    if (request.mode === 'ask') {
      return report({ status: 'done', summary: 'Design ready', files_changed: [], tests: '', memory: [],
        artifacts: [{ name: 'Design', kind: 'markdown', content: '# Design\nUse src/health.ts' }] });
    }
    return report({ status: 'done', summary: `${request.role} done`, files_changed: ['src/health.ts'], tests: 'npm test passed', memory: [] });
  });
  // The Verify stage runs its commands only in a worktree whose folder is there.
  worktrees.create = async (folder, runId) => ({ repo: folder, path: tmpdir(), branch: `xdev/squad/${runId.slice(0, 8)}`, base: 'base0' });
  const chat = open();
  await chat.startWorkflow('Add a health endpoint');
  const { id } = chat.snapshot().workflow;
  await chat.approveStage(id, 0, '- REQ-1: GET /health returns 200\n- REQ-2: It is covered by tests\n- REQ-3: Document it');

  // A Claude Code Lead drafts a text stage read-only, and its markdown artifact becomes the draft.
  await (await chat.draftStage(id, 1)).finished;
  assert.equal(runs.at(-1).mode, 'ask');
  assert.match(runs.at(-1).system, /drafting the Design stage/);
  assert.equal(chat.snapshot().workflow.draft, '# Design\nUse src/health.ts');
  await chat.approveStage(id, 1, chat.snapshot().workflow.draft);

  // Plan: Lead's plan is linked to the workflow; approving it in Chat completes the stage.
  await (await chat.draftStage(id, 2)).finished;
  assert.equal(runs.at(-1).mode, 'plan');
  const prompt = JSON.parse(runs.at(-1).prompt).request;
  assert.match(prompt, /REQ-1: GET \/health returns 200/);
  assert.match(prompt, /Use src\/health\.ts/);
  const { plan, workflow } = chat.snapshot();
  assert.equal(workflow.planId, plan.id);
  await assert.rejects(chat.approveStage(id, 2, 'skip'), /waiting in Chat/);
  await (await chat.approve(plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  assert.deepEqual(chat.snapshot().workflow.runs, [runId]);
  assert.equal(chat.snapshot().workflow.approved.length, 3);
  assert.match(chat.snapshot().workflow.approved[2], /Implement \(Implement account\): REQ-1: add GET \/health/);
  assert.equal(chat.snapshot().workflow.log[2].by, 'auto');

  // Build completes when the linked run finishes and is committed.
  await assert.rejects(chat.approveStage(id, 3, 'done'), /still active/);
  await (await chat.runStep(runId)).finished;
  assert.equal(chat.snapshot().workflow.approved.length, 3);
  await (await chat.runStep(runId)).finished;
  await settle(chat);
  assert.equal(chat.snapshot().runs[0].status, 'done');
  assert.equal(chat.snapshot().workflow.approved.length, 4);
  assert.match(chat.snapshot().workflow.approved[3], /Branch xdev\/squad\/\w+ · c0ffee1/);

  // Verify runs each command in the run's worktree; a failure blocks approval without an override.
  host.result = command => command === 'npm run lint' ? { code: 1, output: 'lint: 2 problems', ms: 7 } : { code: 0, output: 'ok', ms: 5 };
  await (await chat.draftStage(id, 4)).finished;
  const tree = chat.snapshot().runs[0].trees[0].path;
  assert.deepEqual(checks, [{ cwd: tree, command: 'npm test' }, { cwd: tree, command: 'npm run lint' }]);
  assert.match(chat.snapshot().workflow.draft, /1 of 2 checks failed/);
  assert.match(chat.snapshot().workflow.draft, /lint: 2 problems/);
  await assert.rejects(chat.approveStage(id, 4, chat.snapshot().workflow.draft), /1 of 2 checks failed/);
  // The stage ran its commands in the run's own worktree, so they are the run's checks too.
  const failedVerify = chat.run(runId).verify;
  assert.deepEqual(failedVerify.checks.map(check => [check.repo, check.command, check.ok]), [['.', 'npm test', true], ['.', 'npm run lint', false]]);
  assert.ok(failedVerify.started <= failedVerify.time && failedVerify.running === undefined);
  assert.deepEqual(runCheckState(chat.run(runId)), { state: 'failed', reasons: ['npm run lint failed with exit code 1.'] });
  host.result = () => ({ code: 0, output: 'ok', ms: 5 });
  await (await chat.verifyStage(id, 4)).finished;
  assert.match(chat.snapshot().workflow.draft, /All 2 checks passed/);
  assert.deepEqual(runCheckState(chat.run(runId)), { state: 'passed', reasons: [] }, 'the run is checked by the Verify stage, without xdev_squad_verify');
  await chat.approveStage(id, 4, chat.snapshot().workflow.draft);

  // Release writes the approved entry to the worktree and commits it on the run branch.
  await new Promise(resolve => setTimeout(resolve, 3));
  await chat.approveStage(id, 5, '## 1.1.0\n\n### Added\n\n- GET /health (REQ-1)');
  // The release notes are written by xDev AI itself, so the run stays checked and Push does not warn after every release.
  assert.equal(chat.run(runId).touched, undefined);
  assert.deepEqual(runCheckState(chat.run(runId)), { state: 'passed', reasons: [] });
  assert.deepEqual(changelogs, [{ folder: tree, entry: '## 1.1.0\n\n### Added\n\n- GET /health (REQ-1)' }]);
  assert.match(worktrees.committed.at(-1), /^Release notes: /);
  assert.equal(chat.snapshot().runs[0].trees[0].commit, 'c0ffee2');
  assert.deepEqual(chat.snapshot().workflow.released, [{ repo: '.', commit: 'c0ffee2' }]);
  assert.ok(chat.snapshot().runs[0].finished >= chat.snapshot().workflow.log[4].time, 'the release commit counts as unpushed work');

  const text = chat.workflowReport();
  assert.match(text, /\| REQ-1: GET \/health returns 200 \| Implement \(done\), Tests \(done\) \| Done \|/);
  assert.match(text, /\| REQ-2: It is covered by tests \| Tests \(done\) \| Done \|/);
  assert.match(text, /\| REQ-3: Document it \| — \| Not covered \|/);
  assert.match(text, /All 2 checks passed/);
  assert.match(text, /commit c0ffee2/);
});

test('a plan discarded in Chat is unlinked, and Verify needs commands to run', async () => {
  const { open } = await setup(request => report({ reply: 'One step', tasks: [{ role: 'Implement', brief: 'Do it' }] }),
    { verifyCommands: () => [] });
  const chat = open();
  await chat.startWorkflow('Small change');
  const { id } = chat.snapshot().workflow;
  await chat.approveStage(id, 0, 'REQ-1: change');
  await chat.approveStage(id, 1, 'Design');
  await (await chat.planStage(id, 2)).finished;
  await chat.discard(chat.snapshot().plan.id);
  assert.equal(chat.snapshot().workflow.planId, undefined);
  await chat.approveStage(id, 2, 'Planned elsewhere');
  await chat.approveStage(id, 3, 'Built elsewhere');
  await assert.rejects(chat.verifyStage(id, 4), /xdevAi\.sdlc\.verifyCommands/);
});

const waitFor = async (found, what) => {
  const end = Date.now() + 5_000;
  while (!found()) {
    assert.ok(Date.now() < end, `${what} did not happen`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

/** A workflow whose Build stage is done by one run, in a worktree whose folder exists: Verify is the current stage. */
async function atVerify(t) {
  const made = await setup(request => request.mode === 'plan'
    ? report({ reply: 'One step', tasks: [{ role: 'Implement', brief: 'REQ-1: add GET /health' }] })
    : report({ status: 'done', summary: `${request.role} done`, files_changed: ['src/health.ts'], tests: 'npm test passed', memory: [] }));
  const folder = await mkdtemp(join(tmpdir(), 'xdev-verify-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  made.worktrees.create = async (repo, runId) => ({ repo, path: folder, branch: `xdev/squad/${runId.slice(0, 8)}`, base: 'base0' });
  const chat = made.open();
  await chat.startWorkflow('Add a health endpoint');
  const { id } = chat.snapshot().workflow;
  await chat.approveStage(id, 0, '- REQ-1: GET /health returns 200');
  await chat.approveStage(id, 1, 'Use src/health.ts');
  await (await chat.draftStage(id, 2)).finished;
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  await settle(chat);
  assert.equal(chat.snapshot().workflow.approved.length, 4, 'Verify is the current stage');
  /** Holds each command of the checks until `release`, or until it is stopped. */
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const hold = () => {
    made.host.check = (cwd, command, signal) => new Promise(resolve => {
      made.checks.push({ cwd, command });
      signal.addEventListener('abort', () => resolve({ code: null, output: '[xDev] Stopped.', ms: 1 }), { once: true });
      void held.then(() => resolve({ code: 0, output: 'ok', ms: 5 }));
    });
  };
  return { ...made, chat, id, runId, folder, hold, release: () => release() };
}

test('the Verify stage holds its runs while its commands run there: no step starts, and Run Checks waits for it', { timeout: 20_000 }, async t => {
  const { chat, id, runId, checks, hold, release } = await atVerify(t);
  hold();
  const stage = await chat.draftStage(id, 4);
  await waitFor(() => checks.length === 1, 'the first command starting');
  assert.deepEqual(chat.snapshot().checkingRuns, [runId]);
  await assert.rejects(chat.verifyRun(runId), { message: 'The Verify stage of the workflow is running the checks of this run. Wait for it to end.' });
  // Feedback makes the finished run active again; its step would change the files the commands read.
  await chat.requestChanges(runId, 'Rename the route');
  await assert.rejects(chat.runStep(runId), { message: 'The checks of this run are running. Start the step when they end.' });
  assert.equal(chat.run(runId).steps.at(-1).status, 'pending');
  release();
  await stage.finished;
  assert.deepEqual(chat.snapshot().checkingRuns, [], 'the hold ends with the stage');
  assert.equal(chat.run(runId).verify.checks.length, 2);
  await (await chat.runStep(runId)).finished;
  assert.equal(chat.run(runId).steps.at(-1).status, 'done');
});

test('a Verify stage that is stopped lets go of its runs, and Stop of a run it holds stops it', { timeout: 20_000 }, async t => {
  const { chat, id, runId, checks, hold } = await atVerify(t);
  hold();
  for (const stop of [() => chat.cancel(), () => chat.cancel(runId)]) {
    checks.length = 0;
    const stage = await chat.draftStage(id, 4);
    await waitFor(() => checks.length === 1, 'the first command starting');
    assert.deepEqual(chat.snapshot().checkingRuns, [runId]);
    stop();
    await stage.finished;
    assert.deepEqual(chat.snapshot().checkingRuns, []);
    assert.equal(checks.length, 1, 'the next command did not start');
    assert.equal(chat.run(runId).verify, undefined, 'a stage that was stopped decided nothing');
    assert.equal(chat.snapshot().workflow.checks, undefined);
  }
});

test('the Verify stage keeps the checks of a run that started after it did', { timeout: 20_000 }, async t => {
  const { chat, id, runId, checks, open, host, hold, release } = await atVerify(t);
  // Another window on the same workspace: it does not know what this window holds.
  const other = open();
  hold();
  const stage = await chat.draftStage(id, 4);
  await waitFor(() => checks.length === 1, 'the first command starting');
  await new Promise(resolve => setTimeout(resolve, 3));
  host.check = async () => ({ code: 1, output: 'newer files, and they fail', ms: 5 });
  const newer = await other.verifyRun(runId);
  assert.equal(newer.length, 2);
  const kept = other.run(runId).verify;
  host.check = async () => ({ code: 0, output: 'ok', ms: 5 });
  release();
  await stage.finished;
  // The stage read older files than the checks of the other window, so those stay the checks of the run.
  assert.deepEqual(chat.run(runId).verify, kept);
  assert.deepEqual(chat.run(runId).verify.checks.map(check => check.ok), [false, false]);
  assert.equal(chat.snapshot().workflow.checks.length, 2, 'the stage keeps its own result');
});

test('the Verify stage leaves out a worktree whose folder is gone, and records no failed check for it', { timeout: 20_000 }, async t => {
  const { chat, id, runId, checks, folder } = await atVerify(t);
  await rm(folder, { recursive: true, force: true });
  await (await chat.draftStage(id, 4)).finished;
  assert.deepEqual(checks, [{ cwd: '/repo', command: 'npm test' }, { cwd: '/repo', command: 'npm run lint' }], 'with no worktree left, the commands run in the workspace folder');
  assert.equal(chat.run(runId).verify, undefined, 'nothing ran in the worktree of the run');
  assert.deepEqual(chat.snapshot().workflow.checks.map(check => [check.repo, check.ok]), [['.', true], ['.', true]]);
});

test('requirements, changelog, and check report helpers', async () => {
  assert.deepEqual(parseRequirements('# Req\n1. **REQ-1** — Sign in\n- REQ-2: Sign out\nREQ-1: duplicate'), [
    { id: 'REQ-1', text: 'Sign in' }, { id: 'REQ-2', text: 'Sign out' }
  ]);
  assert.deepEqual(parseRequirements('- First\n- Second'), [{ id: 'REQ-1', text: 'First' }, { id: 'REQ-2', text: 'Second' }]);
  assert.deepEqual(mentionedRequirements('req-2 and REQ-9', [{ id: 'REQ-1', text: '' }, { id: 'REQ-2', text: '' }]), ['REQ-2']);
  assert.equal(insertChangelog('', '## 1.0.0\n- x'), '# Changelog\n\n## 1.0.0\n- x\n');
  assert.equal(insertChangelog('# Changelog\n\nNotes.\n\n## 0.9.0\n- y\n', '## 1.0.0\n- x'), '# Changelog\n\nNotes.\n\n## 1.0.0\n- x\n\n## 0.9.0\n- y\n');
  assert.match(verifyReport([{ repo: '.', command: 'npm test', ok: false, code: 2, ms: 1500, output: 'boom' }]), /1 of 1 checks failed\.\n- FAIL `npm test` · exit 2 · 1\.5s[\s\S]*boom/);
});

test('runCheck reports exit codes, output, timeouts, and stops; writeChangelog creates and updates CHANGELOG.md', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'xdev-sdlc-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const node = JSON.stringify(process.execPath);
  const passed = await runCheck(folder, `${node} -e "console.log('all good')"`, new AbortController().signal, 10_000);
  assert.equal(passed.code, 0);
  assert.match(passed.output, /all good/);
  const failed = await runCheck(folder, `${node} -e "console.error('bad'); process.exit(3)"`, new AbortController().signal, 10_000);
  assert.equal(failed.code, 3);
  assert.match(failed.output, /bad/);
  const slow = await runCheck(folder, `${node} -e "setTimeout(() => {}, 20000)"`, new AbortController().signal, 300);
  assert.notEqual(slow.code, 0);
  assert.match(slow.output, /Stopped after/);
  const controller = new AbortController();
  const stopped = runCheck(folder, `${node} -e "setTimeout(() => {}, 20000)"`, controller.signal, 10_000);
  setTimeout(() => controller.abort(), 100);
  assert.match((await stopped).output, /Stopped\./);

  await writeChangelog(folder, '## 1.0.0\n- First');
  assert.equal(await readFile(join(folder, 'CHANGELOG.md'), 'utf8'), '# Changelog\n\n## 1.0.0\n- First\n');
  await writeFile(join(folder, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.0\n- First\n');
  await writeChangelog(folder, '## 1.1.0\n- Second');
  assert.equal(await readFile(join(folder, 'CHANGELOG.md'), 'utf8'), '# Changelog\n\n## 1.1.0\n- Second\n\n## 1.0.0\n- First\n');
});

test('a check that is stopped and never closes resolves after a short wait, with no exit code and the output so far', { timeout: 15_000 }, async () => {
  const { EventEmitter } = require('node:events');
  const childProcess = require('node:child_process');
  const { spawn } = childProcess;
  const started = [];
  // A child whose pipes never close: a process under the shell lives on and holds them, such as a dev server.
  const fake = (command, args) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, killed: false, kills: 0,
      // A process id is given only where the tree is ended by taskkill, which is the fake too; elsewhere it would name a real process group.
      pid: process.platform === 'win32' ? 4242 : undefined,
      kill() { this.kills++; this.killed = true; return true; }
    });
    started.push({ command, args: Array.isArray(args) ? args : undefined, child });
    return child;
  };
  childProcess.spawn = fake;
  try {
    for (const how of ['timeout', 'abort']) {
      started.length = 0;
      const controller = new AbortController();
      const began = Date.now();
      const running = runCheck(process.cwd(), 'npm run dev', controller.signal, how === 'timeout' ? 50 : 60_000);
      started[0].child.stdout.emit('data', Buffer.from('listening on 3000'));
      if (how === 'abort') setTimeout(() => controller.abort(), 50);
      const result = await running;
      const took = Date.now() - began;
      assert.equal(result.code, null, how);
      assert.match(result.output, /listening on 3000/);
      assert.match(result.output, how === 'timeout' ? /\[xDev\] Stopped after/ : /\[xDev\] Stopped\./);
      assert.ok(took >= stopGraceMs && took < stopGraceMs + 2_000, `${how}: resolved after ${took} ms`);
      if (process.platform === 'win32') {
        // The whole tree under the shell is ended, not the shell alone.
        assert.deepEqual(started.slice(1).map(item => [item.command, item.args]), [['taskkill', ['/pid', '4242', '/t', '/f']]]);
      } else assert.equal(started[0].child.kills, 1);
    }
  } finally {
    childProcess.spawn = spawn;
  }
});

test('a check that outlives its timeout is ended with every process under it', { timeout: 15_000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'xdev-sdlc-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const began = Date.now();
  const result = await runCheck(folder, `${JSON.stringify(process.execPath)} -e "console.log('pid ' + process.pid); setTimeout(() => {}, 60000)"`, new AbortController().signal, 500);
  const took = Date.now() - began;
  assert.equal(result.code, null);
  assert.match(result.output, /Stopped after/);
  assert.ok(took < 3_500, `resolved after ${took} ms`);
  const pid = Number(/pid (\d+)/.exec(result.output)?.[1]);
  assert.ok(pid > 0, result.output);
  for (let waited = 0; alive(pid) && waited < 2_000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(alive(pid), false, 'the command still runs');
});

test('the Verify stage starts the service of each linked run for its checks, passes the variable, and stops it afterwards', async () => {
  const calls = [];
  const setting = { '.': { start: 'make db-${runId}', stop: 'make stop-${runId}', env: { DATABASE_URL: 'postgres://db/app_${runId}' } } };
  const { open, worktrees } = await setup(request => request.mode === 'plan'
    ? report({ reply: 'One step', tasks: [{ role: 'Implement', brief: 'REQ-1: add GET /health' }] })
    : request.mode === 'ask'
      ? report({ status: 'done', summary: 'Design ready', files_changed: [], tests: '', memory: [], artifacts: [{ name: 'Design', kind: 'markdown', content: '# Design' }] })
      : report({ status: 'done', summary: 'done', files_changed: ['src/health.ts'], tests: 'npm test passed', memory: [] }), {
    verifyCommands: () => ['npm test'],
    services: () => ({ trusted: true, setting }),
    check: async (cwd, command, signal, env) => { calls.push({ command, env }); return { code: 0, output: command === 'npm test' ? `ok ${env?.DATABASE_URL}` : 'ok', ms: 1 }; }
  });
  worktrees.create = async (folder, runId) => ({ repo: folder, path: tmpdir(), branch: `xdev/squad/${runId.slice(0, 8)}`, base: 'base0' });
  const chat = open();
  await chat.startWorkflow('Add a health endpoint');
  const { id } = chat.snapshot().workflow;
  await chat.approveStage(id, 0, '- REQ-1: GET /health returns 200');
  await (await chat.draftStage(id, 1)).finished;
  await chat.approveStage(id, 1, chat.snapshot().workflow.draft);
  await (await chat.draftStage(id, 2)).finished;
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  await settle(chat);
  assert.equal(chat.snapshot().runs[0].status, 'done');
  const short = runId.slice(0, 8);
  calls.length = 0;
  await (await chat.draftStage(id, 4)).finished;
  assert.deepEqual(calls.map(call => call.command), [`make db-${short}`, 'npm test', `make stop-${short}`]);
  assert.equal(calls[1].env.DATABASE_URL, `postgres://db/app_${short}`);
  assert.match(chat.snapshot().workflow.draft, /All 1 checks passed/);
  assert.equal(chat.run(runId).verify.checks[0].output, 'ok <DATABASE_URL>', 'the run keeps the output without the value');
  assert.doesNotMatch(JSON.stringify(chat.snapshot().workflow), new RegExp(`app_${short}`));
  assert.ok(chat.run(runId).services[0].stopped);
  assert.equal(calls.filter(call => /stop-/.test(call.command)).length, 1);
});
