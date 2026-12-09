const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { runCheck, writeChangelog } = require('../dist/sdlc-check.js');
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
