const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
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
const { SquadArtifacts } = require('../dist/squad-artifacts.js');
const { evidenceFile, insertChangelog, parseRequirements, mentionedRequirements, verifyReport } = require('../dist/workflow.js');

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
  const open = artifacts => new SquadChat(storage, accounts, squad, () => {}, host, artifacts);
  return { open, runs, worktrees, checks, changelogs, host, storage };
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

/**
 * A workflow whose Build stage is done by one run, in a worktree whose folder exists: Verify is the current stage.
 * `extraHost` adds to the host, and `artifacts` is the store of shared artifacts.
 */
async function atVerify(t, extraHost = {}, artifacts) {
  const made = await setup(request => request.mode === 'plan'
    ? report({ reply: 'One step', tasks: [{ role: 'Implement', brief: 'REQ-1: add GET /health' }] })
    : report({ status: 'done', summary: `${request.role} done`, files_changed: ['src/health.ts'], tests: 'npm test passed', memory: [] }), extraHost);
  const folder = await mkdtemp(join(tmpdir(), 'xdev-verify-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  made.worktrees.create = async (repo, runId) => ({ repo, path: folder, branch: `xdev/squad/${runId.slice(0, 8)}`, base: 'base0' });
  const chat = made.open(artifacts);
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

test('the Verify stage runs no check command that is not agreed to: one failed check names the setting, for the stage and its run', { timeout: 20_000 }, async t => {
  let state = 'needed';
  const { chat, id, runId, checks } = await atVerify(t, { verifyList: async () => ({ commands: ['npm test'], agreement: { state }, from: 'xdevAi.sdlc.verifyCommands' }) });
  const sentence = 'The check commands of workspace are not agreed to on this computer, so none of them ran. Read them with “xDev AI: Review Workspace Commands”, then run the checks again.';
  await (await chat.draftStage(id, 4)).finished;
  assert.deepEqual(checks, [], 'no check ran');
  const failed = { repo: '.', command: 'xdevAi.sdlc.verifyCommands', ok: false, code: null, ms: 0, output: sentence };
  assert.deepEqual(chat.snapshot().workflow.checks.map(check => ({ ...check })), [failed]);
  assert.deepEqual(chat.run(runId).verify.checks.map(check => ({ ...check })), [failed]);
  assert.ok(chat.snapshot().entries.some(entry => entry.run === runId && entry.text === sentence));
  // Agreed: the list of that read runs, not the planned commands.
  state = 'agreed';
  await (await chat.draftStage(id, 4)).finished;
  assert.deepEqual(checks.map(check => check.command), ['npm test']);
  assert.deepEqual(chat.snapshot().workflow.checks.map(check => [check.command, check.ok]), [['npm test', true]]);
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

/* ---------- The evidence file ---------- */

const day = Date.parse('2026-12-01T09:00:00Z');

/** A workflow at Build with two requirements, of which a finished task covers the first, and its one run. */
function evidenceInput() {
  const workflow = {
    id: 'wf-1', brief: 'Add a health endpoint\n\nWith tests.', version: 2, time: day,
    approved: ['- REQ-1: GET /health returns 200\n- REQ-2: Document it', 'Design', 'Plan'],
    requirements: [{ id: 'REQ-1', text: 'GET /health returns 200' }, { id: 'REQ-2', text: 'Document it' }],
    runs: ['run-1'],
    log: [
      { stage: 'Requirements', time: day + 1_000, by: 'human' },
      { stage: 'Design', time: day + 2_000, by: 'team: Linh' },
      { stage: 'Plan', time: day + 4_000, by: 'auto' }
    ]
  };
  const runs = [{
    id: 'run-1', title: 'Add GET /health', status: 'done', costUsd: 0.25, attempts: 2,
    steps: [{ role: 'Implement', brief: 'REQ-1: add GET /health', status: 'done', summary: 'Added src/health.ts' }, { role: 'Review', brief: 'Review the change', status: 'done' }],
    branches: [{ repo: '.', branch: 'xdev/squad/run-1', commit: 'abc1234567890' }],
    check: { state: 'passed', reasons: [] },
    gates: [{ kind: 'plan', time: day + 3_000, by: 'Duy Tran', from: 'vscode' }]
  }];
  return { workflow, runs };
}

test('the evidence file has a row for each requirement, and names the one without a finished task under what is not covered', () => {
  const { workflow, runs } = evidenceInput();
  const { markdown } = evidenceFile(workflow, runs);
  assert.match(markdown, /^# Evidence file · Draft: not released\n/, 'Release is not approved yet');
  assert.match(markdown, /- Title: Add a health endpoint\n/);
  assert.match(markdown, /- Cost: \$0\.25 · Tries: 2\n/);
  assert.match(markdown, /\| REQ-1: GET \/health returns 200 \| Implement \(done\) \| Done \| `xdev\/squad\/run-1` · commit abc1234567 \| checked \|/);
  assert.match(markdown, /\| REQ-2: Document it \| — \| Not covered \| — \| — \|/);
  assert.match(markdown, /\| Plan approved · Add GET \/health \| Duy Tran \| VS Code \| +\|/);
  const open = markdown.split('## What is not covered\n')[1];
  assert.match(open, /^- REQ-2 has no finished task\.$/m);
  assert.doesNotMatch(open, /REQ-1/);
  // A stage approved as "human" names no one; a teammate's approval and the gate of the plan name a person.
  assert.match(open, /^- Stage approvals record that a person approved, not who or where: Requirements\.$/m);
});

test('the JSON form of the evidence file parses, has v 1, and its SHA-256 ends the Markdown; the same records give the same file', () => {
  const { workflow, runs } = evidenceInput();
  const file = evidenceFile(workflow, runs);
  const data = JSON.parse(file.json);
  assert.equal(data.v, 1);
  assert.equal(data.released, false);
  assert.deepEqual(data.requirements.map(item => [item.id, item.state]), [['REQ-1', 'done'], ['REQ-2', 'not covered']]);
  assert.deepEqual(data.notCovered.requirements, ['REQ-2']);
  assert.deepEqual(data.gates.map(gate => [gate.what, gate.stage ?? gate.run]), [['stage', 'Requirements'], ['stage', 'Design'], ['plan', 'run-1'], ['stage', 'Plan']], 'in order of time');
  const sha256 = createHash('sha256').update(file.json, 'utf8').digest('hex');
  assert.equal(file.sha256, sha256);
  assert.ok(file.markdown.endsWith(`SHA-256 of the JSON form: \`${sha256}\`\n`));
  assert.deepEqual(evidenceFile(workflow, runs), file);

  // Released, with every requirement covered and every person named: no draft, and "Nothing." is not covered.
  const released = evidenceFile({
    ...workflow, approved: [...workflow.approved, 'Build', 'Verify', 'Release'], requirements: [workflow.requirements[0]],
    log: [{ ...workflow.log[0], by: 'team: Duy' }, ...workflow.log.slice(1), ...['Build', 'Verify', 'Release'].map((stage, index) => ({ stage, time: day + 5_000 + index, by: 'team: Duy' }))]
  }, runs);
  assert.match(released.markdown, /^# Evidence file\n/);
  assert.match(released.markdown, /- Released: 2026-12-01T09:00:05\.002Z\n/);
  assert.match(released.markdown, /## What is not covered\n\nNothing\.\n\nSHA-256 of the JSON form: `[0-9a-f]{64}`\n$/);
  assert.equal(JSON.parse(released.json).released, true);
});

test('each gate of a run records who said yes and where, and the evidence file shows them in order of time', { timeout: 20_000 }, async t => {
  let name = 'Duy Tran';
  const asked = [];
  const { chat, runId } = await atVerify(t, { gitUser: async folder => { asked.push(folder); return name; } });
  // The plan was approved in VS Code: git names the person in the repository the run works in, as it did for the
  // two stages approved before it.
  assert.deepEqual(asked, ['/repo', '/repo', '/repo']);
  assert.deepEqual(chat.run(runId).gates.map(gate => [gate.kind, gate.from, gate.by]), [['plan', 'vscode', 'Duy Tran']]);

  // Pushed from VS Code before anything checked the run.
  assert.equal(runCheckState(chat.run(runId)).state, 'unchecked');
  await chat.recordPush(runId, '.', { remote: 'origin', target: 'main', url: 'https://git.example/mr/1', mergeRequest: true });
  // Checked, then merged through MCP.
  await new Promise(resolve => setTimeout(resolve, 3));
  await chat.verifyRun(runId);
  assert.equal(runCheckState(chat.run(runId)).state, 'passed');
  await chat.recordMerge(runId, '.', 'main', { from: 'mcp' });
  // git has no name for the person at the deploy.
  name = undefined;
  await chat.recordDeploy(runId, '.', { from: 'main' });

  assert.deepEqual(asked, ['/repo', '/repo', '/repo', '/repo', '/repo', '/repo']);
  const gates = chat.run(runId).gates;
  assert.deepEqual(gates.map(gate => [gate.kind, gate.repo, gate.from, gate.by, gate.override?.state]), [
    ['plan', undefined, 'vscode', 'Duy Tran', undefined],
    ['push', '.', 'vscode', 'Duy Tran', 'unchecked'],
    ['merge', '.', 'mcp', 'Duy Tran', undefined],
    ['deploy', '.', 'vscode', undefined, undefined]
  ]);
  assert.deepEqual(gates[1].override.reasons, ['No verify command ran on this run.']);
  assert.ok(gates.every((gate, index) => !index || gate.time >= gates[index - 1].time));

  const { markdown } = chat.evidenceFile();
  const rows = markdown.split('\n').filter(line => /^\| \d{4}-/.test(line));
  const row = pattern => rows.findIndex(line => pattern.test(line));
  const plan = row(/^\| [^|]+ \| Plan approved · [^|]+ \| Duy Tran \| VS Code \| +\|$/);
  const push = row(/^\| [^|]+ \| Push · [^|]+ \| Duy Tran \| VS Code \| not checked \|$/);
  const merge = row(/^\| [^|]+ \| Merge · [^|]+ \| Duy Tran \| MCP \| +\|$/);
  const deploy = row(/^\| [^|]+ \| Deploy · [^|]+ \| no name in git \| VS Code \| +\|$/);
  assert.ok(plan >= 0 && plan < push && push < merge && merge < deploy, rows.join('\n'));
  const open = markdown.split('## What is not covered\n')[1];
  assert.match(open, /^- Deploy · .+: No person is recorded: git gave no user\.name for the repository\.$/m);
  assert.doesNotMatch(open, /Push ·|Merge ·|Plan approved ·|Run “/, 'the run is checked now, and every other gate names a person');
});

test('a run and a workflow saved before gates were kept still load: their gates say "not recorded" and are listed as not covered', async () => {
  const { open, storage } = await setup(() => report({}), { gitUser: async () => 'Duy Tran' });
  const time = Date.parse('2026-11-02T08:00:00Z');
  await storage.update('squadChat.v1', {
    entries: [],
    runs: [{
      id: 'old-run', request: 'Add a health endpoint', prompt: 'Add a health endpoint', time, finished: time + 60_000, status: 'done', approver: 'human', costUsd: 0.5, sessions: [],
      steps: [{ role: 'Implement', brief: 'REQ-1: add GET /health', profile: 'Implement account', kind: 'claude', status: 'done', tests: 'npm test passed', ended: time + 30_000 }],
      trees: [{
        target: '.', repo: '/repo', path: '/repo/.wt/old', branch: 'xdev/squad/old', base: 'base0', commit: 'c0ffee9', merged: time + 120_000,
        pushed: { remote: 'origin', target: 'main', mergeRequest: true, url: 'https://git.example/mr/2', time: time + 180_000 }
      }]
    }],
    workflow: {
      id: 'old-wf', brief: 'Add a health endpoint', version: 2, time: time - 60_000, approved: ['- REQ-1: GET /health returns 200', 'Design', 'Plan', 'Build'],
      requirements: [{ id: 'REQ-1', text: 'GET /health returns 200' }], runs: ['old-run'],
      log: ['Requirements', 'Design', 'Plan', 'Build'].map((stage, index) => ({ stage, time: time - 50_000 + index * 100_000, by: index < 2 ? 'human' : 'auto' }))
    }
  });
  const chat = open();
  const file = chat.evidenceFile();
  for (const what of ['Plan approved', 'Merge', 'Push']) {
    assert.match(file.markdown, new RegExp(`\\| ${what} · Add a health endpoint \\| not recorded \\| not recorded \\| +\\|`), what);
  }
  const open1 = file.markdown.split('## What is not covered\n')[1];
  assert.equal(open1.match(/: The run is from before gates were recorded: who said yes, and where, are not known\.$/gm).length, 3);
  // Its stages were approved before stages kept who and where.
  assert.match(file.markdown, /\| Stage Requirements approved \| a person, name not recorded \| not recorded \| +\|/);
  assert.match(file.markdown, /\| Stage Build completed \| Squad \(automatic\) \| — \| +\|/);
  assert.match(open1, /^- Stage approvals record that a person approved, not who or where: Requirements, Design\.$/m);
  assert.deepEqual(JSON.parse(file.json).notCovered.gates.filter(gate => gate.run === 'old-run').map(gate => gate.what), ['plan', 'merge', 'push']);
  assert.match(chat.workflowReport(), /^# SDLC report/);

  // The run works as before, and a new gate is kept with who and where.
  await chat.recordPush('old-run', '.', { remote: 'origin', target: 'main', mergeRequest: true, url: 'https://git.example/mr/3' });
  assert.deepEqual(chat.run('old-run').gates.map(gate => [gate.kind, gate.from, gate.by]), [['push', 'vscode', 'Duy Tran']]);
  const after = chat.evidenceFile().markdown;
  assert.match(after, /\| Push · Add a health endpoint \| Duy Tran \| VS Code \| not checked \|/);
  assert.match(after, /\| Merge · Add a health endpoint \| not recorded \| not recorded \| +\|/);
  assert.doesNotMatch(after, /\| Push · Add a health endpoint \| not recorded/);
});

/** Takes a workflow from Verify through Release. */
async function release(chat, id) {
  await (await chat.draftStage(id, 4)).finished;
  await chat.approveStage(id, 4, chat.snapshot().workflow.draft);
  await chat.approveStage(id, 5, '## 1.1.0\n\n### Added\n\n- GET /health (REQ-1)');
  assert.equal(chat.snapshot().workflow.approved.length, 6);
}

test('approving Release keeps the evidence file as a shared artifact and writes its hash to the audit log', { timeout: 20_000 }, async t => {
  const audited = [];
  const dir = await mkdtemp(join(tmpdir(), 'xdev-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const artifacts = new SquadArtifacts(dir);
  const { chat, id } = await atVerify(t, { gitUser: async () => 'Duy Tran', audit: (...entry) => audited.push(entry) }, artifacts);
  await release(chat, id);

  const list = await artifacts.list();
  assert.equal(list.length, 1);
  const released = new Date(chat.snapshot().workflow.log[5].time).toISOString().slice(0, 10);
  assert.equal(list[0].name, `Evidence · Add a health endpoint · ${released}`);
  assert.equal(list[0].author, 'xDev AI');
  const file = chat.evidenceFile();
  assert.equal((await artifacts.read(list[0].id)).content, file.markdown);
  assert.match(file.markdown, /^# Evidence file\n/, 'no longer a draft');
  assert.match(list[0].description, new RegExp(file.sha256));
  const written = audited.filter(([action]) => action === 'evidence_written');
  assert.deepEqual(written.map(([, ok, details]) => [ok, details.workflowId, details.sha256]), [[true, id, file.sha256]]);
  assert.ok(chat.snapshot().entries.some(entry => entry.text === `Evidence file saved as the shared artifact “${list[0].name}”.`));
});

test('a failure to keep the evidence file does not stop the release, and the chat says so', { timeout: 20_000 }, async t => {
  const audited = [];
  const dir = await mkdtemp(join(tmpdir(), 'xdev-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const artifacts = new SquadArtifacts(dir);
  artifacts.save = async () => { throw new Error('The disk is full.'); };
  const { chat, id, worktrees } = await atVerify(t, { audit: (...entry) => audited.push(entry) }, artifacts);
  await release(chat, id);
  assert.match(worktrees.committed.at(-1), /^Release notes: /, 'the release commit is made');
  assert.ok(chat.snapshot().entries.some(entry => /^The evidence file was not saved: The disk is full\. The release is not affected\. Save the file with “xDev AI: Export Evidence File”\.$/.test(entry.text)));
  assert.deepEqual(audited.filter(([action]) => action === 'evidence_written').map(([, ok]) => ok), [false]);
});

/* ---------- Who approved a stage, and where ---------- */

test('a stage approval records the person git names in the first folder, and where the yes was given; a stage Squad completes names no one', { timeout: 20_000 }, async t => {
  const asked = [];
  const { chat, id } = await atVerify(t, { gitUser: async folder => { asked.push(folder); return 'Duy Tran'; } });
  const row = record => [record.stage, record.by, record.person, record.from];
  assert.deepEqual(chat.snapshot().workflow.log.map(row), [
    ['Requirements', 'human', 'Duy Tran', 'vscode'], ['Design', 'human', 'Duy Tran', 'vscode'],
    ['Plan', 'auto', undefined, undefined], ['Build', 'auto', undefined, undefined]
  ]);
  assert.deepEqual(asked, ['/repo', '/repo', '/repo'], 'once for each stage, and once for the plan');

  // A teammate's yes from the team board names the teammate, as `by` does; git is not asked.
  await (await chat.draftStage(id, 4)).finished;
  await chat.approveStage(id, 4, chat.snapshot().workflow.draft, undefined, { by: 'team: Linh' });
  assert.deepEqual(row(chat.snapshot().workflow.log[4]), ['Verify', 'team: Linh', 'team: Linh', 'vscode']);
  assert.equal(asked.length, 3);

  // A yes asked through MCP.
  await chat.approveStage(id, 5, '## 1.1.0\n- GET /health', undefined, { from: 'mcp' });
  assert.deepEqual(row(chat.snapshot().workflow.log[5]), ['Release', 'human', 'Duy Tran', 'mcp']);
  // `by` is as it was, so the report reads as before.
  assert.match(chat.workflowReport(), /^\| Requirements \| Approved \| [^|]+ · human \|$/m);
  assert.match(chat.workflowReport(), /^\| Verify \| Approved \| [^|]+ · team: Linh \|$/m);
});

test('git that fails, or does not answer within 3 seconds, never holds a stage approval: the stage then names no one, and the evidence file says so', { timeout: 20_000 }, async () => {
  let answer = async () => { throw new Error('git: not found'); };
  const { open } = await setup(() => report({}), { gitUser: folder => answer(folder) });
  const chat = open();
  await chat.startWorkflow('Add a health endpoint');
  const { id } = chat.snapshot().workflow;
  let started = Date.now();
  await chat.approveStage(id, 0, 'REQ-1: GET /health returns 200');
  assert.ok(Date.now() - started < 2_000, 'a failure of git is not waited for');

  // git never answers.
  answer = () => new Promise(() => {});
  started = Date.now();
  await chat.approveStage(id, 1, 'Design');
  const waited = Date.now() - started;
  assert.ok(waited >= 2_900 && waited < 6_000, `waited ${waited} ms`);

  assert.deepEqual(chat.snapshot().workflow.log.map(record => [record.stage, record.person, record.from]), [['Requirements', undefined, 'vscode'], ['Design', undefined, 'vscode']]);
  const { markdown } = chat.evidenceFile();
  assert.match(markdown, /\| Stage Requirements approved \| no name in git \| VS Code \| +\|/);
  assert.match(markdown, /\| Stage Design approved \| no name in git \| VS Code \| +\|/);
  const open1 = markdown.split('## What is not covered\n')[1];
  assert.match(open1, /^- Stage Design approved \(\d{4}-[^)]+\): No person is recorded: git gave no user\.name for the repository\.$/m);
  assert.doesNotMatch(open1, /Stage approvals record/, 'these stages say where they were approved');
});

test('one approval asks git once for each folder, however many runs it starts', { timeout: 20_000 }, async () => {
  const asked = [];
  const { open } = await setup(() => report({}), { gitUser: async folder => { asked.push(folder); return 'Duy Tran'; } });
  const chat = open();
  await chat.submitPlan({ request: 'Add a and test it', summary: 'Two tasks at once', parallel: true, tasks: [{ role: 'Implement', brief: 'Add a' }, { role: 'Tests', brief: 'Test a' }] });
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  assert.equal(chat.snapshot().runs.length, 2);
  assert.deepEqual(chat.snapshot().runs.map(run => run.gates.map(gate => [gate.kind, gate.by, gate.from])), [[['plan', 'Duy Tran', 'vscode']], [['plan', 'Duy Tran', 'vscode']]]);
  assert.deepEqual(asked, ['/repo']);
});

test('in a workflow whose every gate names a person, the Gates table names each one and where, and nothing is left under what is not covered', { timeout: 20_000 }, async t => {
  const { chat, id } = await atVerify(t, { gitUser: async () => 'Duy Tran' });
  await release(chat, id);
  const { markdown, json } = chat.evidenceFile();
  const rows = markdown.split('## Gates\n')[1].split('\n## ')[0].split('\n').filter(line => /^\| \d{4}-/.test(line)).map(line => line.split(' | ').slice(1).join(' | '));
  assert.deepEqual(rows.map(line => line.replace(/Plan approved · [^|]+ \|/, 'Plan approved · (run) |')), [
    'Stage Requirements approved | Duy Tran | VS Code |  |',
    'Stage Design approved | Duy Tran | VS Code |  |',
    'Plan approved · (run) | Duy Tran | VS Code |  |',
    'Stage Plan completed | Squad (automatic) | — |  |',
    'Stage Build completed | Squad (automatic) | — |  |',
    'Stage Verify approved | Duy Tran | VS Code |  |',
    'Stage Release approved | Duy Tran | VS Code |  |'
  ]);
  assert.match(markdown, /## What is not covered\n\nNothing\.\n\nSHA-256 of the JSON form: `[0-9a-f]{64}`\n$/);
  const data = JSON.parse(json);
  assert.deepEqual(data.notCovered, { requirements: [], runs: [], gates: [] });
  assert.deepEqual(data.gates.filter(gate => gate.what === 'stage').map(gate => [gate.stage, gate.by, gate.from]), [
    ['Requirements', 'Duy Tran', 'vscode'], ['Design', 'Duy Tran', 'vscode'], ['Plan', 'auto', undefined], ['Build', 'auto', undefined],
    ['Verify', 'Duy Tran', 'vscode'], ['Release', 'Duy Tran', 'vscode']
  ]);
});

test('gates of the same millisecond keep the order of the log, with the gates of the runs before the first stage Squad completed', () => {
  const { workflow, runs } = evidenceInput();
  const at = day + 5_000, later = day + 6_000;
  workflow.log = [
    { stage: 'Requirements', time: day + 1_000, by: 'human', person: 'Duy Tran', from: 'vscode' },
    { stage: 'Design', time: at, by: 'human', person: 'Duy Tran', from: 'vscode' },
    { stage: 'Plan', time: at, by: 'auto' },
    { stage: 'Build', time: later, by: 'auto' },
    { stage: 'Verify', time: later, by: 'human', person: 'Duy Tran', from: 'vscode' }
  ];
  runs[0].gates = [{ kind: 'plan', time: at, by: 'Duy Tran', from: 'vscode' }, { kind: 'push', time: later, by: 'Duy Tran', from: 'vscode' }];
  const { json } = evidenceFile(workflow, runs);
  assert.deepEqual(JSON.parse(json).gates.map(gate => gate.what === 'stage' ? gate.stage : gate.what), [
    'Requirements', 'Design', 'plan', 'Plan', 'push', 'Build', 'Verify'
  ], 'a stage Squad completed never goes after a stage approved after it');
});

test('the evidence file names a yes given on the operations web, for a stage and for a gate of a run, as given there', () => {
  const { workflow, runs } = evidenceInput();
  workflow.log[1] = { stage: 'Design', time: day + 2_000, by: 'web: Linh', person: 'web: Linh', from: 'web' };
  runs[0].gates = [{ kind: 'plan', time: day + 3_000, by: 'web: Linh', from: 'web' }];
  const { markdown } = evidenceFile(workflow, runs);
  assert.match(markdown, /\| Stage Design approved \| web: Linh \| Operations web \| +\|/);
  assert.match(markdown, /\| Plan approved · Add GET \/health \| web: Linh \| Operations web \| +\|/);
  assert.doesNotMatch(markdown.split('## What is not covered\n')[1], /Design|Plan approved/);
});

test('the evidence file shows a stage approved through MCP or by a teammate with who and where, and one from before with "not recorded"', () => {
  const { workflow, runs } = evidenceInput();
  workflow.log = [
    { stage: 'Requirements', time: day + 1_000, by: 'human', person: 'Duy Tran', from: 'mcp' },
    { stage: 'Design', time: day + 2_000, by: 'team: Linh', person: 'team: Linh', from: 'vscode' },
    { stage: 'Plan', time: day + 4_000, by: 'auto' }
  ];
  const { markdown } = evidenceFile(workflow, runs);
  assert.match(markdown, /\| Stage Requirements approved \| Duy Tran \| MCP \| +\|/);
  assert.match(markdown, /\| Stage Design approved \| team: Linh \| VS Code \| +\|/);
  assert.doesNotMatch(markdown.split('## What is not covered\n')[1], /Stage/);

  workflow.log[0] = { stage: 'Requirements', time: day + 1_000, by: 'human' };
  const before = evidenceFile(workflow, runs).markdown;
  assert.match(before, /\| Stage Requirements approved \| a person, name not recorded \| not recorded \| +\|/);
  assert.match(before.split('## What is not covered\n')[1], /^- Stage approvals record that a person approved, not who or where: Requirements\.$/m);
});
