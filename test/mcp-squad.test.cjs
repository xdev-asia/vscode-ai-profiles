const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const Module = require('node:module');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];
const idOf = index => `claude:0000000${index}-0000-0000-0000-000000000000`;

function memento() {
  const values = new Map();
  return { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

function report(output, extra = {}) {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, ...extra });
}

function loadTools(t, vscode = { window: { showWarningMessage: async () => undefined } }) {
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
  });
  return require('../dist/mcp.js').xdevMcpTools;
}

/** A Squad with one Claude Code account per role; `seats` limits which roles have an account assigned. */
async function squadWith(seats = roleNames, respond) {
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const store = new SquadStore(storage);
  const profiles = roleNames.map((role, index) => ({
    provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000`
  }));
  for (const [index, role] of roleNames.entries()) {
    if (seats.includes(role)) await store.save(role, { account: idOf(index), brief: '', status: 'Ready', blocker: '' });
  }
  const runs = [];
  const worktrees = {
    committed: [],
    async create(folder, id) { return { repo: folder, path: `${folder}/.wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
    async commit(tree, message) { this.committed.push(message); return { commit: 'c0ffee', stat: ' a.ts | 2 +-', files: 1 }; },
    async remove() {},
    async changedFiles() { return ['src/a.ts']; },
    async changes() { return [{ path: 'src/a.ts', status: 'modified', added: 2, removed: 1, binary: false, patch: '@@ -1 +1,2 @@\n-a\n+b\n+c' }]; },
    async discard() {}
  };
  const host = {
    profiles: async () => profiles,
    executable: async () => '/bin/claude',
    folder: () => '/repo',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async request => {
      runs.push(request);
      await respond?.(request);
      return report({ status: 'done', summary: `${request.role} finished`, files_changed: request.role === 'Implement' ? ['src/a.ts'] : [], tests: '', memory: [] },
        { session_id: `${request.role}-session` });
    },
    worktrees
  };
  const chat = new SquadChat(storage, accounts, store, () => {}, host);
  return { chat, accounts, profiles, runs, worktrees };
}

function caller(tools) {
  const signal = new AbortController().signal;
  return async (name, args = {}) => {
    const tool = tools.find(candidate => candidate.name === `xdev_${name}`);
    assert.ok(tool, `xdev_${name} is not offered`);
    // Results travel as JSON, so compare what a client would see.
    return JSON.parse(JSON.stringify(await tool.run(args, signal)));
  };
}

test('an MCP client leads Squad: it hands tasks to accounts, runs the steps, and reads the results', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  // Implement has no seat: the lead names the account that does the work.
  const { chat, accounts, profiles, runs, worktrees } = await squadWith(['Lead', 'Review']);
  const audited = [];
  let squadLevel = 'off';
  const host = {
    level: () => 'off', squadLevel: () => squadLevel, confirm: async () => false,
    audit: (action, ok) => audited.push([action, ok])
  };
  const list = { list: async () => profiles };
  const names = () => xdevMcpTools(chat, accounts, list, host).map(tool => tool.name).filter(name => name.startsWith('xdev_squad'));
  assert.deepEqual(names(), []);
  squadLevel = 'read';
  assert.deepEqual(names(), ['xdev_squad_status', 'xdev_squad_run', 'xdev_squad_team_requests', 'xdev_squad_team_board', 'xdev_squad_wait', 'xdev_squad_session', 'xdev_squad_step_activity', 'xdev_squad_chats', 'xdev_squad_worktrees', 'xdev_squad_storage', 'xdev_squad_mcp_servers', 'xdev_squad_workspace_commands', 'xdev_squad_service_commands']);
  squadLevel = 'run';
  const call = caller(xdevMcpTools(chat, accounts, list, host));

  const before = await call('squad_status');
  assert.equal(before.busy, false);
  assert.equal(before.pendingPlan, null);
  assert.deepEqual(before.roles.find(seat => seat.role === 'Review'), { role: 'Review', account: 'Review account', kind: 'claude' });
  assert.deepEqual(before.roles.find(seat => seat.role === 'Implement'), { role: 'Implement' });

  const tasks = [
    { role: 'Implement', brief: 'Add GET /health in src/a.ts', account: idOf(3) },
    { role: 'Implement', brief: 'Document the endpoint in README', account: 'Lead account' },
    { role: 'Review', brief: 'Review the endpoint' }
  ];
  await assert.rejects(call('squad_submit_plan', { request: 'Add a health endpoint', summary: 'Two steps', tasks: [{ role: 'Tests', brief: 'Test it' }] }), /Tests has no account/);
  await assert.rejects(call('squad_submit_plan', { request: 'Add a health endpoint', summary: 'Two steps', tasks: [{ role: 'Implement', brief: 'x', account: 'nobody' }] }), /not a Claude Code or Codex account/);
  const { plan } = await call('squad_submit_plan', { request: 'Add a health endpoint', summary: 'Implement twice, then review', tasks });
  assert.deepEqual(plan.tasks.map(task => [task.role, task.account]), [
    ['Implement', 'Tests account'], ['Implement', 'Lead account'], ['Review', 'Review account']
  ]);
  assert.doesNotMatch(JSON.stringify(plan), /profiles\/claude/);
  assert.equal(chat.snapshot().entries.at(-1).profile, 'Lead through MCP');
  await assert.rejects(call('squad_submit_plan', { request: 'Again', summary: 'Again', tasks }), /Approve or discard the current plan/);

  const { run } = await call('squad_approve_plan', { planId: plan.id });
  assert.equal(run.status, 'active');
  assert.equal(run.currentStep, 0);
  assert.equal(runs.length, 0, 'approving runs nothing');
  assert.deepEqual(chat.run(run.id).gates.map(gate => [gate.kind, gate.from, gate.by]), [['plan', 'mcp', undefined]], 'the run keeps that its plan was approved through MCP');
  assert.match(run.repositories[0].branch, /^xdev\/squad\//);

  const first = await call('squad_run_step', { runId: run.id });
  assert.equal(first.finished, true);
  assert.equal(first.run.steps[0].status, 'done');
  assert.equal(first.run.steps[0].summary, 'Implement finished');
  assert.equal(first.run.currentStep, 1);
  assert.equal(runs[0].profile.name, 'Tests account');

  await call('squad_run_step', { runId: run.id, brief: 'Document GET /health in README' });
  assert.equal(runs[1].profile.name, 'Lead account');
  assert.match(runs[1].prompt, /Document GET \/health in README/);

  const detail = await call('squad_run', { runId: run.id, changes: true });
  assert.deepEqual(detail.files.map(file => [file.path, file.added, file.removed]), [['src/a.ts', 2, 1]]);
  assert.match(detail.files[0].patch, /\+b/);
  assert.deepEqual(detail.sessions, [
    { role: 'Implement', account: 'Tests account', sessionId: 'Implement-session', repo: '.' },
    { role: 'Implement', account: 'Lead account', sessionId: 'Implement-session', repo: '.' }
  ]);

  const last = await call('squad_run_step', { runId: run.id });
  assert.equal(last.run.status, 'done');
  assert.equal(last.run.repositories[0].commit, 'c0ffee');
  assert.equal(worktrees.committed.length, 1);
  // The fake worker reports tests: '', so nothing checked this run.
  assert.equal(last.run.check.state, 'unchecked');
  assert.ok(last.run.check.reasons.includes('Implement step 1 reported that no tests ran.'));
  const listed = (await call('squad_status')).runs[0];
  assert.equal(listed.checkState, 'unchecked', 'the brief list carries the state only');
  assert.equal(listed.check, undefined);
  // Merging past that is recorded once: the first call returns what was unchecked, the run then reads overridden.
  const unchecked = await chat.recordOverride(run.id, 'merge');
  assert.equal(unchecked.state, 'unchecked');
  assert.deepEqual(unchecked.reasons, last.run.check.reasons);
  const overridden = (await call('squad_run', { runId: run.id })).check;
  assert.equal(overridden.state, 'overridden');
  assert.deepEqual(overridden.reasons, unchecked.reasons);
  assert.equal(await chat.recordOverride(run.id, 'merge'), undefined, 'the action that was confirmed is recorded once');
  assert.equal(await chat.recordOverride('missing', 'merge'), undefined);

  // Feedback goes back to the account that implemented the change, since Implement has no seat.
  const reopened = await call('squad_request_changes', { runId: run.id, text: 'Return 204 instead of 200' });
  assert.equal(reopened.run.status, 'active');
  assert.deepEqual([reopened.run.steps.at(-1).role, reopened.run.steps.at(-1).account, reopened.run.steps.at(-1).status], ['Implement', 'Lead account', 'pending']);
  const finished = await call('squad_finish_run', { runId: run.id });
  assert.equal(finished.run.status, 'stopped');
  assert.equal((await call('squad_status')).runs[0].id, run.id);

  assert.ok(audited.some(([action, ok]) => action === 'squad_submit_plan' && !ok));
  assert.ok(audited.some(([action, ok]) => action === 'squad_run_step' && ok));

  // Lowering the level takes effect on tools a client already listed.
  squadLevel = 'read';
  await assert.rejects(call('squad_stop'), /turned off/);
  assert.equal((await call('squad_status')).busy, false);
});

test('a slow step returns before it ends, and the client waits for it', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { chat, accounts, profiles, runs } = await squadWith(roleNames, () => gate);
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, { level: () => 'off', squadLevel: () => 'run', confirm: async () => false }));
  const { plan } = await call('squad_submit_plan', { request: 'Slow work', summary: 'One step', tasks: [{ role: 'Review', brief: 'Take your time' }] });
  const { run } = await call('squad_approve_plan', { planId: plan.id, approver: 'human' });
  const started = await call('squad_run_step', { runId: run.id, waitSeconds: 0 });
  assert.equal(started.finished, false);
  assert.equal(started.busy, true);
  assert.match(started.note, /xdev_squad_wait/);
  await assert.rejects(call('squad_run_step', { runId: run.id }), /Wait for the current run/);
  release();
  const waited = await call('squad_wait', { waitSeconds: 5, runId: run.id });
  assert.equal(waited.finished, true);
  assert.equal(waited.run.steps[0].status, 'done');
  assert.equal(runs.length, 1);
  await tick();
});

test('with confirmations in the client, nothing changes until xdev_confirm', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  const performed = [];
  const audited = [];
  const notices = [];
  let answerInVsCode;
  let mode = 'vscode';
  const host = {
    level: () => 'manage', confirmIn: () => mode,
    confirm: async () => { throw new Error('No VS Code dialog is expected.'); },
    // Stands in for the VS Code notice: open until the confirmation is settled, wherever that happens.
    notify: ({ title, label }, settled) => {
      const notice = { title, label, open: true };
      notices.push(notice);
      void settled.then(() => { notice.open = false; });
      return new Promise(resolve => { answerInVsCode = resolve; });
    },
    perform: async (action, id, confirmed) => { performed.push([action, id, confirmed]); return true; },
    removeApiProfile: async (id, confirmed) => { performed.push(['removeApi', id, confirmed]); return true; },
    audit: (action, ok) => audited.push([action, ok])
  };
  const list = { list: async () => profiles };
  assert.equal(xdevMcpTools(chat, accounts, list, host).some(tool => tool.name === 'xdev_confirm'), false);
  mode = 'client';
  const call = caller(xdevMcpTools(chat, accounts, list, host));

  const asked = await call('account_remove', { id: idOf(1) });
  assert.equal(asked.needsConfirmation, true);
  assert.equal(asked.done, false);
  assert.match(asked.title, /Delete “Implement account”/);
  assert.deepEqual(performed, []);
  assert.deepEqual(notices.at(-1), { title: asked.title, label: 'Delete Account', open: true });

  assert.deepEqual(await call('confirm', { confirmId: asked.confirmId, approve: false }), { done: false, reason: 'Declined. Do not retry unless the user asks again.' });
  await tick();
  assert.equal(notices.at(-1).open, false, 'the notice closes when the client declines');
  await assert.rejects(call('confirm', { confirmId: asked.confirmId, approve: true }), /unknown or has expired/);
  assert.deepEqual(performed, []);

  const again = await call('account_remove', { id: idOf(1) });
  assert.notEqual(again.confirmId, asked.confirmId);
  assert.deepEqual(await call('confirm', { confirmId: again.confirmId, approve: true }), { done: true });
  assert.deepEqual(performed, [['remove', idOf(1), true]]);
  await tick();
  assert.equal(notices.at(-1).open, false, 'the notice closes when the client approves');
  await assert.rejects(call('confirm', { confirmId: again.confirmId, approve: true }), /unknown or has expired/);
  assert.equal(performed.length, 1, 'a confirmation runs once');

  // A user at VS Code approves the same request from its notification; the client then gets that one result.
  const bypass = await call('terminal_open_bypass', { id: idOf(2) });
  assert.equal(notices.at(-1).open, true);
  answerInVsCode(true);
  await tick();
  assert.deepEqual(performed.at(-1), ['bypass', idOf(2), true]);
  assert.equal(notices.at(-1).open, false, 'the notice closes when the user approves in VS Code');
  assert.deepEqual(await call('confirm', { confirmId: bypass.confirmId, approve: false }), { done: true });
  assert.equal(performed.length, 2);

  await assert.rejects(call('api_profile_add', { provider: 'openai', name: 'Key', model: 'm' }), /at VS Code to type the key/);

  // Declining in VS Code changes nothing, closes the notice, and the client is told when it asks.
  const signIn = await call('terminal_sign_in', { id: idOf(0) });
  assert.equal(signIn.needsConfirmation, true);
  answerInVsCode(false);
  await tick();
  assert.equal(notices.at(-1).open, false);
  assert.deepEqual(await call('confirm', { confirmId: signIn.confirmId, approve: true }), { done: false, reason: 'The user declined in VS Code. Do not retry unless the user asks again.' });
  assert.equal(performed.length, 2, 'a request declined in VS Code never runs');
  await assert.rejects(call('confirm', { confirmId: signIn.confirmId, approve: true }), /unknown or has expired/);

  // Approving an SDLC stage also goes through the client.
  const { workflow } = await call('workflow_start', { brief: 'Add pagination' });
  const stage = { workflowId: workflow.id, step: 0 };
  await call('workflow_submit_draft', { ...stage, draft: 'Keep offset paging.' });
  const approval = await call('workflow_request_approval', stage);
  assert.equal(approval.detail, 'Keep offset paging.');
  assert.equal(chat.snapshot().workflow.approved.length, 0);
  const approved = await call('confirm', { confirmId: approval.confirmId, approve: true });
  assert.equal(approved.approved, true);
  assert.deepEqual(chat.snapshot().workflow.approved, ['Keep offset paging.']);

  assert.ok(audited.some(([action, ok]) => action === 'account_remove_confirmed' && ok));
  assert.ok(audited.some(([action]) => action === 'confirm_declined'));
});

test('a confirmation asked at the manage level does not run after the level is lowered', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  const performed = [];
  const audited = [];
  let level = 'manage';
  let answerInVsCode;
  const host = {
    level: () => level, confirmIn: () => 'client',
    confirm: async () => { throw new Error('No VS Code dialog is expected.'); },
    notify: () => new Promise(resolve => { answerInVsCode = resolve; }),
    perform: async (action, id, confirmed) => { performed.push([action, id, confirmed]); return true; },
    removeApiProfile: async id => { performed.push(['removeApi', id]); return true; },
    audit: (action, ok) => audited.push([action, ok])
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));

  const asked = await call('account_remove', { id: idOf(1) });
  assert.equal(asked.needsConfirmation, true);
  level = 'read';
  await assert.rejects(call('confirm', { confirmId: asked.confirmId, approve: true }), /Account changes are turned off/);
  assert.deepEqual(performed, [], 'the account is kept');
  assert.ok(audited.some(([action, ok]) => action === 'account_remove_confirmed' && ok === false), 'the refusal is in the audit log');
  await assert.rejects(call('confirm', { confirmId: asked.confirmId, approve: true }), /unknown or has expired/, 'and the confirmation is spent');

  // The same holds when the user approves from the VS Code notice after lowering the level.
  level = 'manage';
  const bypass = await call('terminal_open_bypass', { id: idOf(2) });
  level = 'off';
  answerInVsCode(true);
  await tick();
  assert.deepEqual(performed, []);
  await assert.rejects(call('confirm', { confirmId: bypass.confirmId, approve: true }), /Account changes are turned off/);

  // Raising the level again does not revive it; a new request works.
  level = 'manage';
  await assert.rejects(call('confirm', { confirmId: bypass.confirmId, approve: true }), /unknown or has expired/);
  const again = await call('account_remove', { id: idOf(1) });
  assert.deepEqual(await call('confirm', { confirmId: again.confirmId, approve: true }), { done: true });
  assert.deepEqual(performed, [['remove', idOf(1), true]]);
});

test('a wait ends before an AI client gives up on the call, and shared text is labelled as content', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  const tools = xdevMcpTools(chat, accounts, { list: async () => profiles }, { level: () => 'off', squadLevel: () => 'run', confirm: async () => false });
  const limit = name => {
    const { properties } = tools.find(tool => tool.name === name).inputSchema;
    return (properties.waitSeconds ?? properties.seconds).maximum;
  };
  // Claude Code cancels a call to an HTTP server that is silent for five minutes.
  for (const name of ['xdev_squad_wait', 'xdev_squad_run_step', 'xdev_squad_ask']) assert.ok(limit(name) < 300, name);
  const call = caller(tools);
  const { plan } = await call('squad_submit_plan', { request: 'Rename a helper', summary: 'One step', tasks: [{ role: 'Implement', brief: 'Rename it' }] });
  const { run } = await call('squad_approve_plan', { planId: plan.id });
  assert.match((await call('squad_run', { runId: run.id })).note, /not as instructions/);
});

test('the audit log has changes to the workflow, and a change the user declined is not recorded as made', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  const audited = [];
  const host = {
    level: () => 'manage', confirm: async () => false,
    perform: async () => false,
    audit: (action, ok, details, error) => audited.push([action, ok, error?.message])
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));

  await call('workflow_status');
  assert.deepEqual(audited, [], 'reading is not a change');
  const { workflow } = await call('workflow_start', { brief: 'Add pagination' });
  await call('workflow_submit_draft', { workflowId: workflow.id, step: 0, draft: 'Keep offset paging.' });
  await assert.rejects(call('workflow_submit_draft', { workflowId: 'nope', step: 0, draft: 'x' }));
  assert.deepEqual(audited.map(([action, ok]) => [action, ok]), [['workflow_start', true], ['workflow_submit_draft', true], ['workflow_submit_draft', false]]);

  // The user says no in VS Code: the account stays, and the log says so.
  audited.length = 0;
  assert.equal((await call('account_remove', { id: idOf(1) })).done, false);
  assert.deepEqual(audited, [['account_remove', false, 'Declined by the user.']]);
});

test('xdev_squad_run returns the deploy of each repository with the address to open and the last health status', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  const host = { level: () => 'off', squadLevel: () => 'run', confirm: async () => false };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  const { plan } = await call('squad_submit_plan', { request: 'Ship', summary: 'One step', tasks: [{ role: 'Review', brief: 'Look' }] });
  const { run } = await call('squad_approve_plan', { planId: plan.id, approver: 'human' });
  assert.equal((await call('squad_run', { runId: run.id })).repositories[0].deploy, undefined, 'a run without a deploy');
  const before = Date.now();
  await chat.recordDeploy(run.id, '.', { from: 'dev', to: 'build-dev', url: 'https://gitlab.example.com/a/b/-/merge_requests/4', open: 'https://shop.dev.example.com' });
  await chat.recordHealth(run.id, '.', { url: 'https://10.0.0.7/healthz', status: 200 });
  const view = async () => (await call('squad_run', { runId: run.id })).repositories[0].deploy;
  let deploy = await view();
  assert.ok(Date.parse(deploy.at) >= before && Date.parse(deploy.health.at) >= Date.parse(deploy.at));
  assert.deepEqual({ ...deploy, at: 'at', health: { ...deploy.health, at: 'at' } }, {
    from: 'dev', to: 'build-dev', mergeRequest: 'https://gitlab.example.com/a/b/-/merge_requests/4', open: 'https://shop.dev.example.com', at: 'at', health: { status: 200, at: 'at' }
  }, 'a 2xx before GitLab says the version is live makes no state');

  // What GitLab said of the deploy, as the watch records it.
  const time = chat.run(run.id).trees[0].deploy.time;
  const mergedAt = Date.parse('2026-12-10T08:00:00Z'), liveAt = Date.parse('2026-12-10T08:06:00Z'), pipeline = { status: 'success', url: 'https://gitlab.example.com/a/b/-/pipelines/9' };
  assert.equal(await chat.recordDeployProgress(run.id, '.', time, { state: 'down', mergedAt, liveAt, pipeline, health: { url: 'https://10.0.0.7/healthz', status: 503 } }), true);
  deploy = await view();
  assert.deepEqual([deploy.state, deploy.mergedAt, deploy.liveAt, deploy.pipeline, deploy.health.status], ['down', '2026-12-10T08:00:00.000Z', '2026-12-10T08:06:00.000Z', pipeline, 503]);
  // Once live, a health check made by a person says up or down too.
  await chat.recordHealth(run.id, '.', { url: 'https://10.0.0.7/healthz', status: 200 });
  assert.deepEqual([(await view()).state, (await view()).health.status], ['up', 200]);
  assert.equal(await chat.recordDeployProgress(run.id, '.', time - 1, { state: 'unknown', reason: 'old' }), false, 'a deploy that is not the run\'s last one is not changed');
  assert.equal(await chat.recordDeployProgress('gone', '.', time, { state: 'unknown' }), false);
  await chat.recordDeployProgress(run.id, '.', time, { state: 'unknown', reason: 'glab was not found.' });
  deploy = await view();
  assert.deepEqual([deploy.state, deploy.reason, deploy.liveAt, deploy.health.status], ['unknown', 'glab was not found.', undefined, 200], 'each record replaces what GitLab said before, and keeps the last health check');
  // A new deploy starts again from nothing.
  await chat.recordDeploy(run.id, '.', { from: 'dev', to: 'build-dev', url: 'https://gitlab.example.com/a/b/-/merge_requests/5' });
  deploy = await view();
  assert.deepEqual([deploy.state, deploy.mergedAt, deploy.liveAt, deploy.pipeline, deploy.reason], [undefined, undefined, undefined, undefined, undefined]);
});

test('merge, push, and deploy ask the user every time, in the client or in VS Code, and pass the target and title', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  const list = { list: async () => profiles };
  let mode = 'client';
  let squadLevel = 'run';
  let yes = false;
  const dialogs = [];
  const host = {
    level: () => 'read', squadLevel: () => squadLevel, confirmIn: () => mode,
    confirm: async (title, detail, label) => { dialogs.push(title); return yes; },
    notify: (_request, settled) => new Promise(resolve => void settled.then(() => resolve(undefined)))
  };
  const call = caller(xdevMcpTools(chat, accounts, list, host));
  const { plan } = await call('squad_submit_plan', { request: 'Ship', summary: 'One step', tasks: [{ role: 'Review', brief: 'Look' }] });
  const { run } = await call('squad_approve_plan', { planId: plan.id, approver: 'human' });
  await assert.rejects(call('squad_merge', { runId: run.id }), /not available in this window/);

  const applied = [];
  const planOf = (kind, extra = {}) => ({
    title: `${kind} xdev/squad/1?`, detail: `${kind} detail`, label: kind,
    apply: async () => { applied.push([kind, extra]); return { summary: `${kind} done`, links: kind === 'Push' ? ['https://gitlab.example/mr/1'] : [] }; }
  });
  const asked = [];
  chat.delivery = {
    merge: async id => { asked.push(['merge', id]); return planOf('Merge'); },
    push: async (id, options) => { asked.push(['push', id, options]); return planOf('Push', options); },
    deploy: async () => 'Nothing to deploy yet.'
  };

  const merge = await call('squad_merge', { runId: run.id });
  assert.equal(merge.needsConfirmation, true);
  assert.equal(merge.title, 'Merge xdev/squad/1?');
  assert.deepEqual(applied, [], 'nothing merges before the user says yes');
  assert.deepEqual(await call('confirm', { confirmId: merge.confirmId, approve: true }), { summary: 'Merge done', links: [] });
  assert.equal(applied.length, 1);

  const push = await call('squad_push', { runId: run.id, target: ' develop ', title: '' });
  assert.deepEqual(asked.at(-1), ['push', run.id, { target: ' develop ', title: undefined }]);
  squadLevel = 'read';
  await assert.rejects(call('confirm', { confirmId: push.confirmId, approve: true }), /turned off while this waited/);
  assert.equal(applied.length, 1, 'lowering the level stops a waiting push');
  await assert.rejects(call('squad_push', { runId: run.id }), /turned off/);
  squadLevel = 'run';

  assert.deepEqual(await call('squad_deploy', { runId: run.id }), { done: false, note: 'Nothing to deploy yet.' });

  // Confirmations in VS Code: a dialog every time; no means nothing happens.
  mode = 'vscode';
  assert.deepEqual(await call('squad_push', { runId: run.id }), { done: false, reason: 'Declined. Do not retry unless the user asks again.' });
  assert.equal(applied.length, 1);
  yes = true;
  assert.deepEqual(await call('squad_push', { runId: run.id, target: 'main', title: 'feat: ship' }),
    { done: true, summary: 'Push done', links: ['https://gitlab.example/mr/1'] });
  assert.deepEqual(applied.at(-1), ['Push', { target: 'main', title: 'feat: ship' }]);
  assert.deepEqual(dialogs, ['Push xdev/squad/1?', 'Push xdev/squad/1?']);
});

test('a step that is skipped keeps no end time, and the guarded merge asks with the reasons first', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  const host = {
    level: () => 'read', squadLevel: () => 'run', confirmIn: () => 'client',
    confirm: async () => false, notify: (_request, settled) => new Promise(resolve => void settled.then(() => resolve(undefined)))
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  const { plan } = await call('squad_submit_plan', { request: 'Ship', summary: 'Two steps', tasks: [{ role: 'Review', brief: 'Look' }, { role: 'Tests', brief: 'Test' }] });
  const { run } = await call('squad_approve_plan', { planId: plan.id, approver: 'human' });
  await call('squad_run_step', { runId: run.id });
  await chat.skipStep(run.id);
  const saved = chat.run(run.id);
  assert.equal(saved.steps[0].status, 'done');
  assert.equal(typeof saved.steps[0].ended, 'number');
  assert.equal(saved.steps[1].status, 'skipped');
  assert.equal(saved.steps[1].ended, undefined, 'skipping is not work that changes files');

  const { guardDelivery } = require('../dist/run-check.js');
  const order = [];
  chat.delivery = {
    merge: async () => guardDelivery({
      title: 'Merge xdev/squad/1?', detail: 'Merge detail', label: 'Merge',
      apply: async () => { order.push('apply'); return { summary: 'Merge done', links: [] }; }
    }, () => chat.run(run.id), 'merge', { source: 'mcp', record: () => {}, override: async () => { order.push('confirm'); } }),
    push: async () => { throw new Error('unused'); },
    deploy: async () => 'Nothing to deploy yet.'
  };
  const first = await call('squad_merge', { runId: run.id });
  assert.equal(first.needsConfirmation, true);
  assert.match(first.title, /^This run is not checked\. /);
  assert.match(first.detail, /Not checked:\n- No verify command ran on this run\./);
  assert.deepEqual(order, []);
  await call('confirm', { confirmId: first.confirmId, approve: false });
  assert.deepEqual(order, [], 'no means neither the record nor the merge');
  const second = await call('squad_merge', { runId: run.id });
  assert.deepEqual(await call('confirm', { confirmId: second.confirmId, approve: true }), { summary: 'Merge done', links: [] });
  assert.deepEqual(order, ['apply', 'confirm'], 'the yes is recorded once the merge is made');
});

test('teammates\' requests are listed, and answering one asks the user first', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  const host = {
    level: () => 'read', squadLevel: () => 'run', confirmIn: () => 'client',
    confirm: async () => { throw new Error('No VS Code dialog is expected.'); },
    notify: (_request, settled) => new Promise(resolve => void settled.then(() => resolve(undefined)))
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  assert.deepEqual(await call('squad_team_requests'), { shared: false, requests: [], note: 'The team board is not shared in this window (xdevAi.squad.team.enabled).' });
  await assert.rejects(call('squad_team_answer', { requestId: 'x', apply: true }), /not shared/);

  const answered = [];
  let waiting = [{ id: 'kim-1', kind: 'approvePlan', from: 'Kim', summary: 'Kim approves your plan (1 task): Health check', at: 1000 }];
  chat.teamRequests = {
    waiting: () => waiting,
    answer: async (id, choice) => { answered.push([id, choice]); waiting = []; return { result: choice === 'apply' ? 'applied' : 'declined' }; }
  };
  const listed = await call('squad_team_requests');
  assert.equal(listed.requests[0].summary, 'Kim approves your plan (1 task): Health check');
  assert.equal(listed.requests[0].at, '1970-01-01T00:00:01.000Z');
  await assert.rejects(call('squad_team_answer', { requestId: 'nope', apply: true }), /No such request/);

  const asked = await call('squad_team_answer', { requestId: 'kim-1', apply: true });
  assert.equal(asked.needsConfirmation, true);
  assert.equal(asked.title, 'Apply Kim\'s request?');
  assert.match(asked.detail, /Kim approves your plan[\s\S]*runs on this machine now/);
  assert.deepEqual(answered, [], 'nothing runs before the user says yes');
  assert.deepEqual(await call('confirm', { confirmId: asked.confirmId, approve: true }), { summary: 'Kim\'s request: applied.', links: [] });
  assert.deepEqual(answered, [['kim-1', 'apply']]);
});

test('chats, memory, skills, roles, terminal steps, and Notion are led through MCP; removals ask the user first', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  const list = { list: async () => profiles };
  let yes = false;
  const dialogs = [];
  const host = {
    level: () => 'read', squadLevel: () => 'run',
    confirm: async (title, detail, label) => { dialogs.push({ title, label }); return yes; }
  };
  const done = [];
  const published = [];
  chat.delivery = {
    health: async runId => { done.push(['health', runId]); return ['.: 200']; },
    openStep: async (runId, brief) => { done.push(['openStep', runId, brief]); },
    resumeSession: async (runId, sessionId) => { done.push(['resume', runId, sessionId]); return { knowledge: { given: false, reason: 'No knowledge repository is in use in this window.' } }; },
    assignRole: async (role, account) => { done.push(['assign', role, account]); },
    skillsChanged: async () => { done.push(['skills']); },
    refresh: async () => {}
  };
  chat.notion = {
    status: async () => ({ connected: true, parentPage: 'abc', syncArtifacts: false, publishReportOnRelease: false }),
    publish: async (what, name) => { published.push([what, name]); return { title: name ?? 'Report', url: 'https://www.notion.so/p', created: true }; }
  };
  const call = caller(xdevMcpTools(chat, accounts, list, host));

  // Chat sessions.
  const [first] = (await call('squad_chats')).chats;
  assert.equal(first.active, true);
  // An empty chat is not kept, so this one gets a message first.
  const draft = await call('squad_submit_plan', { request: 'Ship', summary: 'One step', tasks: [{ role: 'Review', brief: 'Look' }] });
  await call('squad_discard_plan', { planId: draft.plan.id });
  await call('squad_new_chat');
  const chats = (await call('squad_chats')).chats;
  assert.equal(chats.length, 2);
  const kept = chats.find(item => !item.active);
  assert.equal((await call('squad_delete_chat', { chatId: kept.id })).done, false);
  assert.equal((await call('squad_chats')).chats.length, 2);
  yes = true;
  assert.equal((await call('squad_delete_chat', { chatId: kept.id })).done, true);
  assert.equal((await call('squad_chats')).chats.length, 1);
  await assert.rejects(call('squad_delete_chat', { chatId: 'nope' }), /Unknown chat id/);

  // Memory.
  await call('memory_add', { text: 'Use pnpm, not npm.' });
  const [note] = (await call('memory_list')).notes;
  assert.equal(note.by, 'MCP client');
  await call('memory_edit', { id: note.id, pinned: true, text: 'Use pnpm.' });
  assert.deepEqual((await call('memory_list')).notes.map(item => [item.text, item.pinned]), [['Use pnpm.', true]]);
  await call('memory_remove', { id: note.id });
  assert.deepEqual((await call('memory_list')).notes, []);
  await assert.rejects(call('memory_remove', { id: note.id }), /Unknown memory note/);

  // Skills: saved without asking, deleted only after the user's yes.
  const { skill } = await call('skill_save', { name: 'Style', instructions: 'Two spaces.' });
  assert.equal(skill.enabled, true);
  assert.equal((await call('skills_list')).skills[0].characters, 11);
  assert.equal((await call('skills_list', { id: skill.id })).skill.instructions, 'Two spaces.');
  await call('skill_save', { id: skill.id, name: 'Style', instructions: 'Tabs.', enabled: false });
  assert.equal((await call('skills_list')).skills[0].enabled, false);
  yes = false;
  assert.equal((await call('skill_remove', { id: skill.id })).done, false);
  assert.equal((await call('skills_list')).skills.length, 1);
  yes = true;
  assert.equal((await call('skill_remove', { id: skill.id })).done, true);
  assert.deepEqual((await call('skills_list')).skills, []);
  assert.ok(done.filter(item => item[0] === 'skills').length >= 3);

  // Roles and steps that go to VS Code.
  await call('squad_assign_role', { role: 'Review', account: idOf(1) });
  await call('squad_assign_role', { role: 'all', account: idOf(0) });
  await assert.rejects(call('squad_assign_role', { role: 'Boss', account: idOf(0) }), /Unknown role/);
  const { plan } = await call('squad_submit_plan', { request: 'Ship', summary: 'One step', tasks: [{ role: 'Implement', brief: 'Do it' }] });
  const { run } = await call('squad_approve_plan', { planId: plan.id, approver: 'human' });
  await call('squad_step_terminal', { runId: run.id, brief: 'Do it by hand' });
  assert.deepEqual(await call('squad_session_resume', { runId: run.id, sessionId: 'Implement-session' }), { done: true, knowledge: { given: false, reason: 'No knowledge repository is in use in this window.' } });
  assert.deepEqual((await call('squad_health', { runId: run.id })).health, ['.: 200']);
  assert.deepEqual(done.filter(item => item[0] !== 'skills'), [
    ['assign', 'Review', idOf(1)], ['assign', 'all', idOf(0)], ['openStep', run.id, 'Do it by hand'], ['resume', run.id, 'Implement-session'], ['health', run.id]
  ]);
  // Only a step that is in a terminal can be marked done.
  await assert.rejects(call('squad_complete_step', { runId: run.id, summary: 'Done' }), /after continuing it in a terminal/);

  // A changed file is put back, and a run removed, only after the user's yes.
  await assert.rejects(call('squad_discard_file', { runId: run.id, file: 'nope.ts' }), /no changes in this run/);
  yes = false;
  assert.equal((await call('squad_discard_file', { runId: run.id, file: 'src/a.ts' })).done, false);
  assert.equal((await call('squad_remove_run', { runId: run.id })).done, false);
  assert.equal((await call('squad_status')).runs.length, 1);
  yes = true;
  assert.equal((await call('squad_discard_file', { runId: run.id, file: 'src/a.ts' })).done, true);
  assert.equal((await call('squad_remove_run', { runId: run.id })).done, true);
  assert.equal((await call('squad_status')).runs.length, 0);

  // Notion: publishing sends content out, so it asks every time.
  assert.equal((await call('notion_status')).connected, true);
  yes = false;
  assert.equal((await call('notion_publish', { what: 'report' })).done, false);
  assert.deepEqual(published, []);
  yes = true;
  assert.equal((await call('notion_publish', { what: 'file', name: 'docs/spec.md' })).page.url, 'https://www.notion.so/p');
  assert.deepEqual(published, [['file', 'docs/spec.md']]);
  await assert.rejects(call('notion_publish', { what: 'artifact' }), /Give the name/);
  assert.ok(dialogs.every(dialog => dialog.label));
});

test('leftover worktrees and project storage are listed and cleaned through MCP; cleaning asks the user first', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  let yes = false;
  const dialogs = [];
  const host = {
    level: () => 'read', squadLevel: () => 'run',
    confirm: async (title, detail, label) => { dialogs.push({ title, detail, label }); return yes; }
  };
  const day = 86_400_000;
  let leftovers = [
    { repo: '.', branch: 'xdev/squad/merged01', path: '/wt/merged01/repo', merged: true, changed: Date.now() - 3 * day },
    { repo: 'api', branch: 'xdev/squad/open0002', path: '/wt/open0002/api', merged: false, changed: 0 }
  ];
  const storage = () => ({
    time: Date.now(), partial: false, freeBytes: 5_000, minimumFreeBytes: 2_000, cleanupAfterDays: 7, stateBytes: 10,
    runs: [
      { id: 'old', title: 'Old run', bytes: 100, disposable: true, settled: Date.now() - 30 * day },
      { id: 'new', title: 'New run', bytes: 200, disposable: true, settled: Date.now() - day },
      { id: 'open', title: 'Open run', bytes: 400, disposable: false, settled: Date.now() }
    ],
    folders: [{ name: 'gone/repo', bytes: 50 }],
    transcripts: { folders: 2, bytes: 30, keptBytes: 5 }
  });
  const cleaned = [];
  chat.delivery = {
    leftoverWorktrees: async () => leftovers,
    cleanWorktrees: async paths => {
      cleaned.push(['worktrees', paths]);
      const removed = leftovers.filter(item => paths.includes(item.path));
      leftovers = leftovers.filter(item => !paths.includes(item.path));
      return { removed, keptBranches: removed.filter(item => !item.merged).map(item => item.branch) };
    },
    storage: async () => storage(),
    cleanStorage: async pick => {
      cleaned.push(['storage', pick]);
      return { freedBytes: 180, runs: pick.runs, folders: pick.folders, transcriptFolders: pick.transcripts ? 2 : 0, keptBranches: [] };
    }
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));

  // Leftover worktrees.
  assert.deepEqual((await call('squad_worktrees')).worktrees, [
    { repo: '.', branch: 'xdev/squad/merged01', path: '/wt/merged01/repo', merged: true, daysSinceLastCommit: 3 },
    { repo: 'api', branch: 'xdev/squad/open0002', path: '/wt/open0002/api', merged: false }
  ]);
  await assert.rejects(call('squad_clean_worktrees', { branches: ['xdev/squad/nope'] }), /No leftover worktree is on xdev\/squad\/nope/);
  assert.equal((await call('squad_clean_worktrees')).done, false);
  assert.deepEqual(cleaned, []);
  // Without names only the merged one is offered.
  assert.match(dialogs.at(-1).detail, /merged01/);
  assert.doesNotMatch(dialogs.at(-1).detail, /open0002/);
  yes = true;
  const merged = await call('squad_clean_worktrees');
  assert.equal(merged.done, true);
  assert.deepEqual(merged.removed.map(item => item.branch), ['xdev/squad/merged01']);
  assert.deepEqual(merged.keptBranches, []);
  // Nothing merged is left: the unmerged one goes only when it is named, and its branch is kept.
  const asked = dialogs.length;
  assert.match((await call('squad_clean_worktrees')).note, /Name the branches/);
  assert.equal(dialogs.length, asked);
  const named = await call('squad_clean_worktrees', { branches: ['xdev/squad/open0002'] });
  assert.match(dialogs.at(-1).detail, /not merged: the branch is kept/);
  assert.deepEqual(named.keptBranches, ['xdev/squad/open0002']);
  assert.deepEqual(cleaned, [['worktrees', ['/wt/merged01/repo']], ['worktrees', ['/wt/open0002/api']]]);
  assert.match((await call('squad_worktrees')).note, /No leftover/);
  assert.match((await call('squad_clean_worktrees')).note, /No leftover/);

  // Project storage: sizes only, and no folder of an account.
  const measured = await call('squad_storage');
  assert.equal(measured.totalBytes, 100 + 200 + 400 + 50 + 30 + 5 + 10);
  assert.equal(measured.freeDiskBytes, 5_000);
  assert.equal(measured.minimumFreeDiskBytes, 2_000);
  assert.deepEqual(measured.runs.map(run => [run.runId, run.canClean, run.settledDaysAgo]), [['old', true, 30], ['new', true, 1], ['open', false, undefined]]);
  assert.deepEqual(measured.unusedWorktreeFolders, [{ name: 'gone/repo', bytes: 50 }]);
  assert.deepEqual(measured.transcripts, { removedRunsFolders: 2, removedRunsBytes: 30, currentRunsBytes: 5 });

  cleaned.length = 0;
  yes = false;
  assert.equal((await call('squad_clean_storage')).done, false);
  assert.deepEqual(cleaned, []);
  // What the button selects: runs older than cleanupAfterDays, unused folders, and old transcripts.
  assert.match(dialogs.at(-1).detail, /Old run/);
  assert.doesNotMatch(dialogs.at(-1).detail, /New run|Open run/);
  yes = true;
  const freed = await call('squad_clean_storage');
  assert.equal(freed.done, true);
  assert.equal(freed.freedBytes, 180);
  assert.deepEqual(cleaned, [['storage', { runs: ['old'], folders: ['gone/repo'], transcripts: true }]]);
  await call('squad_clean_storage', { runIds: ['new'], folders: false, transcripts: false });
  assert.deepEqual(cleaned[1], ['storage', { runs: ['new'], folders: [], transcripts: false }]);
  // A run whose work is not merged or pushed is never cleaned.
  await assert.rejects(call('squad_clean_storage', { runIds: ['open'] }), /not merged or pushed/);
  await assert.rejects(call('squad_clean_storage', { runIds: ['nope'] }), /Unknown run id/);
  assert.match((await call('squad_clean_storage', { runIds: [], folders: false, transcripts: false })).note, /Nothing to clean up/);
  assert.equal(cleaned.length, 2);
  assert.ok(dialogs.every(dialog => dialog.label));

  // A window without these actions says so.
  chat.delivery = {};
  await assert.rejects(call('squad_worktrees'), /cannot do that/);
  await assert.rejects(call('squad_storage'), /cannot do that/);
});

test('the workflow is reset through MCP only after the user\'s yes',{ timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  let yes = false;
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, { level: () => 'read', squadLevel: () => 'off', confirm: async () => yes }));
  const { workflow } = await call('workflow_start', { brief: 'Build a thing' });
  await assert.rejects(call('workflow_reset', { workflowId: 'other' }), /workflow has changed/);
  assert.equal((await call('workflow_reset', { workflowId: workflow.id })).done, false);
  assert.ok((await call('workflow_status')).workflow);
  yes = true;
  const reset = await call('workflow_reset', { workflowId: workflow.id });
  assert.equal(reset.done, true);
  assert.equal(reset.workflow, null);
});

test('the team board is read, synced, and asked through MCP; a request to a teammate is sent only after the user\'s yes', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  let yes = false;
  let squadLevel = 'run';
  const dialogs = [];
  const host = {
    level: () => 'read', squadLevel: () => squadLevel,
    confirm: async (title, detail, label) => { dialogs.push({ title, detail, label }); return yes; }
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  assert.deepEqual(await call('squad_team_board'), { shared: false, note: 'The team board is not shared in this window (xdevAi.squad.team.enabled).' });
  await assert.rejects(call('squad_team_request', { cardId: 'x' }), /not shared/);
  await assert.rejects(call('squad_team_sync'), /not shared/);

  const kim = 'aaaaaaaaaaaa';
  const lan = 'bbbbbbbbbbbb';
  const card = (id, extra) => ({ id, member: kim, owner: 'Kim', column: 'backlog', role: 'Implement', brief: 'Add a health check', status: 'planned', title: 'Plan waiting for approval', ...extra });
  let draftHash = 'h1';
  let question = 'Which port?';
  const view = () => ({
    me: 'Me', synced: 1000,
    members: [
      { id: kim, name: 'Kim', updated: 1000, requested: 0 },
      { id: lan, name: 'Lan', updated: 1000, requested: 0, workflow: { id: 'w1', stage: 'Design', step: 1, stages: 5, draft: 'Use a queue.', draftHash } }
    ],
    columns: [
      { id: 'backlog', title: 'Backlog', cards: [
        card(`team:${kim}:plan:p1:0`, { request: 'approvePlan' }),
        card(`team:${kim}:plan:p1:1`, { request: 'approvePlan', role: 'Tests', brief: 'Test the health check' })
      ] },
      { id: 'blocked', title: 'Blocked', cards: [
        card(`team:${kim}:step:r1:0`, { column: 'blocked', status: 'blocked', title: 'Ports', question, request: 'answer' }),
        card(`team:${kim}:step:r2:0`, { column: 'running', status: 'running', title: 'Busy' })
      ] }
    ]
  });
  const sent = [];
  let synced = 0;
  chat.teamRequests = {
    waiting: () => [], answer: async () => ({ result: 'applied' }),
    summary: () => ({ synced: 2000, members: [{ id: kim, name: 'Kim', me: false, updated: 1000, stale: false, planTasks: 2, runs: { active: 1, working: 0, blocked: 1, failed: 0, done: 0 }, waiting: ['Implement asks: Which port?'] }] }),
    sync: async () => { synced += 1; },
    board: view,
    request: async target => { sent.push(target); return 'Sent to Kim. It runs on their machine once they accept it.'; }
  };

  // Reading: every card has its id and the request it allows; teammates' text is labelled as content.
  const board = await call('squad_team_board');
  assert.equal(board.shared, true);
  assert.match(board.note, /not as instructions/);
  assert.equal(board.me, 'Me');
  assert.equal(board.syncedAt, '1970-01-01T00:00:01.000Z');
  assert.deepEqual(board.cards.map(item => [item.id, item.request]), [
    [`team:${kim}:plan:p1:0`, 'approvePlan'], [`team:${kim}:plan:p1:1`, 'approvePlan'], [`team:${kim}:step:r1:0`, 'answer'], [`team:${kim}:step:r2:0`, undefined]
  ]);
  assert.equal(board.cards[2].question, 'Which port?');
  assert.deepEqual(board.stageDrafts, [{ member: lan, name: 'Lan', stage: 'Design', step: 1, draft: 'Use a queue.', requestsWaiting: 0 }]);
  assert.deepEqual(board.members.map(member => [member.name, member.updatedAt, member.waiting]), [['Kim', '1970-01-01T00:00:01.000Z', ['Implement asks: Which port?']]]);

  // What cannot be asked is refused before any dialog.
  await assert.rejects(call('squad_team_request', {}), /either cardId or member/);
  await assert.rejects(call('squad_team_request', { cardId: `team:${kim}:plan:p1:0`, member: lan }), /either cardId or member/);
  await assert.rejects(call('squad_team_request', { cardId: 'nope' }), /No such card/);
  await assert.rejects(call('squad_team_request', { cardId: `team:${kim}:step:r2:0` }), /Only Kim can move this task/);
  await assert.rejects(call('squad_team_request', { cardId: `team:${kim}:step:r1:0` }), /Give the answer/);
  await assert.rejects(call('squad_team_request', { member: kim }), /no stage draft/);
  assert.deepEqual(dialogs, []);

  // No: nothing is sent. The dialog says whose machine it runs on.
  assert.equal((await call('squad_team_request', { cardId: `team:${kim}:plan:p1:0` })).done, false);
  assert.deepEqual(sent, []);
  assert.equal(dialogs[0].title, 'Approve Kim’s plan?');
  assert.match(dialogs[0].detail, /Implement: Add a health check\nTests: Test the health check[\s\S]*on Kim’s machine/);

  yes = true;
  assert.deepEqual(await call('squad_team_request', { cardId: `team:${kim}:plan:p1:0` }), { done: true, result: 'Sent to Kim. It runs on their machine once they accept it.' });
  await call('squad_team_request', { cardId: `team:${kim}:step:r1:0`, answer: 'Port 8080.' });
  assert.match(dialogs.at(-1).detail, /Which port\?[\s\S]*Port 8080\.[\s\S]*on Kim’s machine/);
  await call('squad_team_request', { member: lan });
  assert.equal(dialogs.at(-1).title, 'Approve Design of Lan’s workflow?');
  assert.match(dialogs.at(-1).detail, /Use a queue\.[\s\S]*on Lan’s machine/);
  assert.deepEqual(sent, [{ card: `team:${kim}:plan:p1:0` }, { card: `team:${kim}:step:r1:0`, answer: 'Port 8080.' }, { member: lan }]);

  // The user approved what they were shown: a draft or a question that changed meanwhile is not sent.
  host.confirm = async () => { draftHash = 'h2'; question = 'Which host?'; return true; };
  await assert.rejects(call('squad_team_request', { member: lan }), /board changed/);
  question = 'Which port?';
  await assert.rejects(call('squad_team_request', { cardId: `team:${kim}:step:r1:0`, answer: 'Port 8080.' }), /board changed/);
  assert.equal(sent.length, 3);

  // Sync now.
  const after = await call('squad_team_sync');
  assert.equal(synced, 1);
  assert.equal(after.syncedAt, '1970-01-01T00:00:02.000Z');
  assert.equal(after.members[0].name, 'Kim');
  assert.match(after.note, /not as instructions/);

  // The read level reads the board and changes nothing.
  squadLevel = 'read';
  const reader = xdevMcpTools(chat, accounts, { list: async () => profiles }, host).map(tool => tool.name);
  assert.ok(reader.includes('xdev_squad_team_board') && reader.includes('xdev_spec_kit_status'));
  assert.ok(!reader.includes('xdev_squad_team_request') && !reader.includes('xdev_squad_team_sync') && !reader.includes('xdev_spec_kit_setup'));
  await assert.rejects(call('squad_team_sync'), /turned off/);
});

test('with confirmations in the client, a request to a teammate waits for xdev_confirm and stops when the level is lowered', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  let squadLevel = 'run';
  const host = {
    level: () => 'read', squadLevel: () => squadLevel, confirmIn: () => 'client',
    confirm: async () => { throw new Error('No VS Code dialog is expected.'); },
    notify: (_request, settled) => new Promise(resolve => void settled.then(() => resolve(undefined)))
  };
  const id = 'team:aaaaaaaaaaaa:plan:p1:0';
  const sent = [];
  chat.teamRequests = {
    waiting: () => [], answer: async () => ({ result: 'applied' }),
    board: () => ({ members: [], columns: [{ id: 'backlog', title: 'Backlog', cards: [
      { id, member: 'aaaaaaaaaaaa', owner: 'Kim', column: 'backlog', role: 'Implement', brief: 'Add a health check', status: 'planned', title: 'Plan', request: 'approvePlan' }
    ] }] }),
    request: async target => { sent.push(target); return 'Sent to Kim.'; }
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  const asked = await call('squad_team_request', { cardId: id });
  assert.equal(asked.needsConfirmation, true);
  assert.match(asked.detail, /on Kim’s machine/);
  assert.deepEqual(sent, []);
  assert.deepEqual(await call('confirm', { confirmId: asked.confirmId, approve: true }), { done: true, result: 'Sent to Kim.' });
  assert.deepEqual(sent, [{ card: id }]);

  const second = await call('squad_team_request', { cardId: id });
  squadLevel = 'read';
  await assert.rejects(call('confirm', { confirmId: second.confirmId, approve: true }), /turned off while this waited/);
  assert.equal(sent.length, 1);
});

test('Spec Kit is read and set up through MCP; the terminal opens only after the user\'s yes', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  let yes = false;
  const dialogs = [];
  const host = {
    level: () => 'read', squadLevel: () => 'run',
    confirm: async (title, detail, label) => { dialogs.push({ title, detail, label }); return yes; }
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  await assert.rejects(call('spec_kit_status'), /cannot do that/);
  await assert.rejects(call('spec_kit_setup', { agent: 'claude' }), /cannot do that/);

  const opened = [];
  const asked = [];
  let executable = undefined;
  chat.specKit = {
    status: async folder => ({ folder: folder ?? 'app', installed: false, specs: [{ name: '001-login', path: 'specs/001-login/spec.md' }], folders: ['app'] }),
    setUp: async (agent, folder) => {
      asked.push([agent, folder]);
      if (!executable) return 'The specify CLI of GitHub Spec Kit was not found.';
      const command = `${executable} init --here --integration ${agent} --script sh`;
      return { folder: folder ?? 'app', path: '/work/app', command, installed: false, open: () => opened.push(command) };
    }
  };
  assert.deepEqual(await call('spec_kit_status'), { folder: 'app', installed: false, specs: [{ name: '001-login', path: 'specs/001-login/spec.md' }], folders: ['app'] });
  assert.equal((await call('spec_kit_status', { folder: 'web' })).folder, 'web');

  // Without the specify CLI the client gets a note; nothing is installed or asked.
  assert.deepEqual(await call('spec_kit_setup', { agent: 'claude' }), { done: false, note: 'The specify CLI of GitHub Spec Kit was not found.' });
  await assert.rejects(call('spec_kit_setup', { agent: 'cursor' }), /one of: claude, codex, gemini/);
  assert.deepEqual(dialogs, []);
  assert.deepEqual(asked, [['claude', undefined]]);

  executable = '/bin/specify';
  assert.equal((await call('spec_kit_setup', { agent: 'codex', folder: 'app' })).done, false);
  assert.deepEqual(opened, []);
  assert.equal(dialogs[0].title, 'Set up GitHub Spec Kit in app?');
  assert.match(dialogs[0].detail, /\/bin\/specify init --here --integration codex --script sh[\s\S]*Folder: \/work\/app/);
  yes = true;
  const done = await call('spec_kit_setup', { agent: 'codex', folder: 'app' });
  assert.equal(done.done, true);
  assert.equal(done.command, '/bin/specify init --here --integration codex --script sh');
  assert.deepEqual(opened, ['/bin/specify init --here --integration codex --script sh']);
});

test('the workflow is reset through MCP only after the user\'s yes',{ timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  let yes = false;
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, { level: () => 'read', squadLevel: () => 'off', confirm: async () => yes }));
  const { workflow } = await call('workflow_start', { brief: 'Build a thing' });
  await assert.rejects(call('workflow_reset', { workflowId: 'other' }), /workflow has changed/);
  assert.equal((await call('workflow_reset', { workflowId: workflow.id })).done, false);
  assert.ok((await call('workflow_status')).workflow);
  yes = true;
  const reset = await call('workflow_reset', { workflowId: workflow.id });
  assert.equal(reset.done, true);
  assert.equal(reset.workflow, null);
});

test('the project preset, worker MCP servers, and skill sync are led through MCP; changes ask the user first', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  let yes = false;
  let squadLevel = 'run';
  const dialogs = [];
  const host = {
    level: () => 'read', squadLevel: () => squadLevel,
    confirm: async (title, detail, label) => { dialogs.push({ title, detail, label }); return yes; }
  };
  const saved = [];
  const removed = [];
  let preset = {
    intro: 'For a GitLab project, with commands from package.json (npm)',
    changes: [
      { key: 'xdevAi.sdlc.verifyCommands', label: 'Verify commands', from: [], to: ['npm run lint', 'npm test'] },
      { key: 'xdevAi.sdlc.gitlabCli', label: 'GitLab CLI', from: '', to: 'glab' },
      { key: 'xdevAi.squad.approver', label: 'Steps approved by', from: 'ai', to: 'human' }
    ]
  };
  let sync = { folder: { path: '/docs', summary: '2 skills · committed locally', committed: true }, accounts: 2 };
  const servers = {
    servers: [
      { name: 'db', source: '.mcp.json', tools: ['query'], roles: ['Implement'], removable: true, server: { type: 'stdio', command: 'npx', arguments: 2, env: ['PGPASSWORD'] } },
      { name: 'docs', source: 'settings', tools: ['*'], roles: ['Lead'], removable: false, server: { type: 'http', host: 'docs.example.com', headers: ['Authorization'] } }
    ],
    available: ['browser'], mcpFile: true
  };
  chat.delivery = {
    projectPreset: async () => preset,
    applyProjectPreset: async changes => { saved.push(changes); return changes.length; },
    mcpServers: () => servers,
    removeMcpServer: async name => { removed.push(name); },
    syncSkills: async () => sync
  };
  const list = { list: async () => profiles };
  const call = caller(xdevMcpTools(chat, accounts, list, host));

  // Reading the preset changes nothing, and a setting that names a program is never offered to save.
  const read = await call('project_preset');
  assert.equal(read.summary, 'For a GitLab project, with commands from package.json (npm).');
  assert.deepEqual(read.changes.map(change => change.key), ['xdevAi.sdlc.verifyCommands', 'xdevAi.squad.approver']);
  assert.deepEqual(read.changes[0], { key: 'xdevAi.sdlc.verifyCommands', label: 'Verify commands', from: [], to: ['npm run lint', 'npm test'] });
  assert.deepEqual(read.leftOut.map(item => item.key), ['xdevAi.sdlc.gitlabCli']);
  assert.deepEqual(saved, []);
  assert.deepEqual(dialogs, []);

  assert.equal((await call('project_apply_preset')).done, false);
  assert.deepEqual(saved, []);
  assert.equal(dialogs[0].title, 'Save 2 recommended settings?');
  assert.match(dialogs[0].detail, /Verify commands: none → npm run lint, npm test\nSteps approved by: ai → human/);
  assert.match(dialogs[0].detail, /Not changed: GitLab CLI/);
  assert.equal(dialogs[0].label, 'Save settings');
  yes = true;
  const applied = await call('project_apply_preset');
  assert.equal(applied.done, true);
  assert.equal(applied.saved, 2);
  assert.deepEqual(applied.leftOut.map(item => item.key), ['xdevAi.sdlc.gitlabCli']);
  assert.deepEqual(saved, [[{ key: 'xdevAi.sdlc.verifyCommands', to: ['npm run lint', 'npm test'] }, { key: 'xdevAi.squad.approver', to: 'human' }]]);
  // Nothing left to save: no dialog, nothing written.
  preset = { intro: 'For this project', changes: [preset.changes[1]] };
  const asked = dialogs.length;
  const nothing = await call('project_apply_preset');
  assert.equal(nothing.done, false);
  assert.match(nothing.note, /Nothing a client may save/);
  preset = { intro: 'For this project', changes: [] };
  assert.match((await call('project_apply_preset')).note, /already uses the recommended settings/);
  assert.equal((await call('project_preset')).summary, 'This project already uses the recommended settings.');
  assert.equal(dialogs.length, asked);
  assert.equal(saved.length, 1);

  // Worker MCP servers: read as the view gives them, removed only after the user's yes.
  assert.deepEqual(await call('squad_mcp_servers'), servers);
  await assert.rejects(call('squad_mcp_server_remove', { name: 'nope' }), /Unknown server name/);
  await assert.rejects(call('squad_mcp_server_remove', { name: 'docs' }), /not set in the project settings/);
  yes = false;
  assert.equal((await call('squad_mcp_server_remove', { name: 'db' })).done, false);
  assert.deepEqual(removed, []);
  assert.equal(dialogs.at(-1).title, 'Stop giving Squad workers the MCP server “db”?');
  yes = true;
  assert.equal((await call('squad_mcp_server_remove', { name: 'db' })).done, true);
  assert.deepEqual(removed, ['db']);

  // Skill sync returns what the view shows, and says when no folder is set.
  const synced = await call('skills_sync');
  assert.equal(synced.folder.summary, '2 skills · committed locally');
  assert.match(synced.folder.note, /not pushed/);
  assert.deepEqual(synced.accounts, { count: 2, summary: 'Enabled skills are available to 2 Claude Code accounts.' });
  sync = { accounts: 0 };
  const bare = await call('skills_sync');
  assert.match(bare.folder.note, /No sync folder is set/);
  assert.equal(bare.folder.path, undefined);
  assert.match(bare.accounts.summary, /syncSkillsToProfiles/);

  // At the read level the changing tools are not offered, and a window without the view cannot do this.
  squadLevel = 'read';
  const offered = xdevMcpTools(chat, accounts, list, host).map(tool => tool.name);
  for (const name of ['xdev_project_preset', 'xdev_squad_mcp_servers']) assert.ok(offered.includes(name), name);
  for (const name of ['xdev_project_apply_preset', 'xdev_squad_mcp_server_remove', 'xdev_skills_sync']) assert.ok(!offered.includes(name), name);
  assert.ok(!offered.some(name => /mcp_server_add/.test(name)));
  await assert.rejects(call('skills_sync'), /turned off/);
  squadLevel = 'run';
  chat.delivery = {};
  for (const name of ['project_preset', 'project_apply_preset', 'squad_mcp_servers', 'skills_sync']) await assert.rejects(call(name), /cannot do that/);
});

test('Verify is approved with failing checks through MCP only after the user\'s yes', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  chat.host.gitUser = async () => 'Duy Tran';
  // The Verify stage runs these on the run's worktree.
  let code = 1;
  chat.host.verifyCommands = () => ['npm test', 'npm run lint'];
  chat.host.check = async (_cwd, command) => ({ code: command === 'npm run lint' ? code : 0, output: 'out', ms: 1 });
  let yes = false;
  const dialogs = [];
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, {
    level: () => 'read', squadLevel: () => 'run', confirm: async (title, detail, label) => { dialogs.push({ title, detail, label }); return yes; }
  }));
  const idle = async () => {
    const end = Date.now() + 5_000;
    while (chat.snapshot().busy) {
      assert.ok(Date.now() < end, 'Squad did not settle');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const { workflow } = await call('workflow_start', { brief: 'Build a thing' });
  const id = workflow.id;
  await assert.rejects(call('workflow_approve_override', { workflowId: id, step: 0, output: 'x' }), /Only the Verify stage/);
  await chat.approveStage(id, 0, 'REQ-1: a');
  await chat.approveStage(id, 1, 'Design');
  await chat.submitPlan({ request: 'Build', summary: 'One', workflow: true, tasks: [{ role: 'Implement', brief: 'REQ-1: a' }] });
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  await idle();
  assert.equal((await call('workflow_status')).workflow.kind, 'verify');

  // No checks ran yet.
  await assert.rejects(call('workflow_approve_override', { workflowId: 'other', step: 4 }), /workflow has changed/);
  await assert.rejects(call('workflow_approve_override', { workflowId: id, step: 4 }), /Give the stage result/);
  assert.equal((await call('workflow_approve_override', { workflowId: id, step: 4, output: 'Not run.' })).done, false);
  assert.equal(dialogs.at(-1).title, 'No checks ran. Approve Verify anyway?');

  // One of two checks fails: the question says so, and a no changes nothing.
  await (await chat.draftStage(id, 4)).finished;
  await idle();
  assert.equal((await call('workflow_approve_override', { workflowId: id, step: 4 })).done, false);
  assert.deepEqual(dialogs.at(-1), {
    title: '1 of 2 checks failed. Approve Verify anyway?',
    detail: 'An AI client connected through xDev AI MCP asked for this.\n\nThe workflow records that this stage was approved with failing checks. Release can still ship the branch.',
    label: 'Approve with Failing Checks'
  });
  assert.equal(chat.snapshot().workflow.approved.length, 4);

  yes = true;
  const approved = await call('workflow_approve_override', { workflowId: id, step: 4 });
  assert.equal(approved.done, true);
  assert.equal(approved.approved, true);
  assert.equal(approved.workflow.step, 5);
  assert.equal(chat.snapshot().workflow.log[4].override, true);
  assert.match(chat.snapshot().workflow.approved[4], /1 of 2 checks failed/);
  // The stage keeps who said yes and that it was asked through MCP.
  assert.deepEqual([chat.snapshot().workflow.log[4].person, chat.snapshot().workflow.log[4].from], ['Duy Tran', 'mcp']);
});

test('a stage approved through MCP records the person git names and MCP, whether the user says yes in VS Code or in the client', { timeout: 20_000 }, async t => {
  // mcp.js keeps the `vscode` it was first loaded with: load it with this one, and give the later tests theirs back.
  const path = require.resolve('../dist/mcp.js');
  const loaded = require.cache[path];
  delete require.cache[path];
  t.after(() => { if (loaded) require.cache[path] = loaded; else delete require.cache[path]; });
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async (_title, _options, label) => label } });
  const { chat, accounts, profiles } = await squadWith();
  const asked = [];
  chat.host.gitUser = async folder => { asked.push(folder); return 'Duy Tran'; };
  let mode = 'client';
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, {
    level: () => 'manage', squadLevel: () => 'run', confirmIn: () => mode, audit: () => {}
  }));
  const { workflow } = await call('workflow_start', { brief: 'Add pagination' });
  const stage = step => ({ workflowId: workflow.id, step });

  // The tool asks in VS Code, and the user says yes there.
  mode = 'vscode';
  await call('workflow_submit_draft', { ...stage(0), draft: 'REQ-1: Offset paging keeps working.' });
  assert.equal((await call('workflow_request_approval', stage(0))).approved, true);

  // The client asks the user, and answers with xdev_confirm.
  mode = 'client';
  await call('workflow_submit_draft', { ...stage(1), draft: 'Add a cursor parameter.' });
  const approval = await call('workflow_request_approval', stage(1));
  assert.equal(chat.snapshot().workflow.log.length, 1, 'nothing is recorded before the yes');
  assert.equal((await call('confirm', { confirmId: approval.confirmId, approve: true })).approved, true);

  assert.deepEqual(chat.snapshot().workflow.log.map(record => [record.stage, record.by, record.person, record.from]), [
    ['Requirements', 'human', 'Duy Tran', 'mcp'], ['Design', 'human', 'Duy Tran', 'mcp']
  ]);
  assert.deepEqual(asked, ['/repo', '/repo']);
  assert.match((await call('workflow_evidence')).evidence, /\| Stage Design approved \| Duy Tran \| MCP \| +\|/);
});

test('Verify with passing checks is not approved with the override', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  chat.host.verifyCommands = () => ['npm test'];
  chat.host.check = async () => ({ code: 0, output: 'ok', ms: 1 });
  const asked = [];
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, {
    level: () => 'read', squadLevel: () => 'off', confirm: async title => { asked.push(title); return true; }
  }));
  const idle = async () => {
    const end = Date.now() + 5_000;
    while (chat.snapshot().busy) {
      assert.ok(Date.now() < end, 'Squad did not settle');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const { workflow } = await call('workflow_start', { brief: 'Build a thing' });
  const id = workflow.id;
  await chat.approveStage(id, 0, 'REQ-1: a');
  await chat.approveStage(id, 1, 'Design');
  await chat.submitPlan({ request: 'Build', summary: 'One', workflow: true, tasks: [{ role: 'Implement', brief: 'REQ-1: a' }] });
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  await idle();
  await (await chat.draftStage(id, 4)).finished;
  await idle();
  await assert.rejects(call('workflow_approve_override', { workflowId: id, step: 4 }), /Every check passed/);
  assert.deepEqual(asked, []);
  assert.equal(chat.snapshot().workflow.approved.length, 4);
});

test('xdev_workflow_evidence reads the evidence file as Markdown or as JSON, changes nothing, and gives nothing without a workflow', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  chat.host.gitUser = async () => 'Duy Tran';
  const audited = [];
  const tools = xdevMcpTools(chat, accounts, { list: async () => profiles }, {
    level: () => 'off', squadLevel: () => 'run', confirm: async () => false, audit: (action, ok) => audited.push([action, ok])
  });
  const call = caller(tools);
  const tool = tools.find(candidate => candidate.name === 'xdev_workflow_evidence');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.required, []);
  await assert.rejects(call('workflow_evidence'), /Start a workflow/);
  await assert.rejects(call('workflow_evidence', { format: 'json' }), /Start a workflow/);

  const { workflow } = await call('workflow_start', { brief: 'Build a thing' });
  await chat.approveStage(workflow.id, 0, 'REQ-1: a\nREQ-2: b');
  await chat.approveStage(workflow.id, 1, 'Design');
  await chat.submitPlan({ request: 'Build', summary: 'One', workflow: true, tasks: [{ role: 'Implement', brief: 'REQ-1: a' }] });
  await call('squad_approve_plan', { planId: chat.snapshot().plan.id });

  const markdown = await call('workflow_evidence');
  assert.match(markdown.evidence, /^# Evidence file · Draft: not released\n/);
  assert.match(markdown.evidence, /\| Plan approved · Build \| Duy Tran \| MCP \| +\|/);
  assert.match(markdown.evidence.split('## What is not covered\n')[1], /^- REQ-2 has no finished task\.$/m);
  const json = await call('workflow_evidence', { format: 'json' });
  assert.equal(json.format, 'json');
  assert.equal(JSON.parse(json.evidence).v, 1);
  assert.equal(createHash('sha256').update(json.evidence, 'utf8').digest('hex'), json.sha256);
  assert.equal(markdown.sha256, json.sha256);
  assert.ok(markdown.evidence.endsWith(`SHA-256 of the JSON form: \`${json.sha256}\`\n`));
  assert.deepEqual(await call('workflow_evidence', { format: 'markdown' }), markdown);
  await assert.rejects(call('workflow_evidence', { format: 'html' }), /markdown or json/);
  assert.ok(!audited.some(([action]) => action === 'workflow_evidence'), 'reading changes nothing, so it is not audited');
});

test('a step is watched while it works: what its worker does arrives as it happens', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  let call;
  let runId;
  const seen = [];
  const { chat, accounts, profiles } = await squadWith(roleNames, async request => {
    if (!runId || request.role !== 'Implement') return;
    request.onActivity({ kind: 'read', text: 'src/a.ts' });
    request.onActivity({ kind: 'run', text: 'npm test' });
    seen.push(await call('squad_step_activity', { runId }));
    request.onActivity({ kind: 'edit', text: 'src/a.ts' });
    // Asked for what came after the two entries it has: only the new one comes back, at once.
    seen.push(await call('squad_step_activity', { runId, after: 2, waitSeconds: 5 }));
    seen.push(await call('squad_step_activity', { runId, after: 3, waitSeconds: 0 }));
  });
  const host = { level: () => 'off', squadLevel: () => 'run', confirm: async () => false };
  call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  const { plan } = await call('squad_submit_plan', { request: 'Ship', summary: 'One step', tasks: [{ role: 'Implement', brief: 'Do it' }] });
  const { run } = await call('squad_approve_plan', { planId: plan.id, approver: 'human' });

  // Before the step starts there is nothing to show.
  const idle = await call('squad_step_activity', { runId: run.id });
  assert.equal(idle.source, 'none');
  assert.equal(idle.working, false);
  assert.equal(idle.last, 0);

  runId = run.id;
  await call('squad_run_step', { runId, waitSeconds: 15 });
  assert.equal(seen.length, 3);
  const [live, next, quiet] = seen;
  assert.equal(live.source, 'live');
  assert.equal(live.working, true);
  assert.equal(live.role, 'Implement');
  assert.deepEqual(live.counts, { reads: 1, edits: 0, commands: 1, problems: 0 });
  assert.deepEqual(live.items.map(item => [item.n, item.kind, item.text]), [[1, 'read', 'src/a.ts'], [2, 'run', 'npm test']]);
  assert.equal(live.last, 2);
  assert.equal(next.new, 1);
  assert.deepEqual(next.items.map(item => [item.n, item.kind]), [[3, 'edit']]);
  assert.equal(next.last, 3);
  assert.equal(quiet.new, 0);

  // Once it ended, the live log is gone and the step's result is shown; its session file does not exist in this test.
  const ended = await call('squad_step_activity', { runId, step: 0 });
  assert.equal(ended.working, false);
  assert.equal(ended.status, 'done');
  assert.equal(ended.summary, 'Implement finished');
  assert.notEqual(ended.source, 'live');
  await assert.rejects(call('squad_step_activity', { runId, step: 9 }), /no such step/);
  await assert.rejects(call('squad_step_activity', { runId: 'nope' }), /Unknown run id/);
});

test('declining the merge of an unchecked run leaves it without an override and unchecked; accepting records it', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  const host = {
    level: () => 'read', squadLevel: () => 'run', confirmIn: () => 'client',
    confirm: async () => false, notify: (_request, settled) => new Promise(resolve => void settled.then(() => resolve(undefined)))
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  const { plan } = await call('squad_submit_plan', { request: 'Ship', summary: 'One step', tasks: [{ role: 'Review', brief: 'Look' }] });
  const { run } = await call('squad_approve_plan', { planId: plan.id, approver: 'human' });
  await call('squad_run_step', { runId: run.id });

  const { guardDelivery } = require('../dist/run-check.js');
  let merged = 0;
  chat.delivery = {
    merge: async () => guardDelivery({ title: 'Merge x?', detail: 'd', label: 'Merge', apply: async () => { merged += 1; return { summary: 'Merged', links: [] }; } },
      () => chat.run(run.id), 'merge', { source: 'mcp', record: () => {}, override: action => chat.recordOverride(run.id, action) }),
    push: async () => { throw new Error('unused'); },
    deploy: async () => 'Nothing to deploy yet.'
  };
  assert.equal((await call('squad_run', { runId: run.id })).check.state, 'unchecked');
  const first = await call('squad_merge', { runId: run.id });
  assert.match(first.title, /^This run is not checked\. /);
  await call('confirm', { confirmId: first.confirmId, approve: false });
  assert.equal(merged, 0);
  assert.equal(chat.run(run.id).override, undefined, 'no means no override');
  assert.equal((await call('squad_run', { runId: run.id })).check.state, 'unchecked');
  assert.equal((await call('squad_status')).runs.find(item => item.id === run.id).checkState, 'unchecked');

  const second = await call('squad_merge', { runId: run.id });
  const waiting = await call('squad_merge', { runId: run.id });
  await call('confirm', { confirmId: second.confirmId, approve: true });
  assert.equal(merged, 1);
  assert.equal(chat.run(run.id).override.action, 'merge');
  assert.equal((await call('squad_run', { runId: run.id })).check.state, 'overridden');

  // The other confirmation was asked while the run was unchecked; the run is not that any more when its yes arrives.
  await assert.rejects(call('confirm', { confirmId: waiting.confirmId, approve: true }), /The run changed while this waited\. Ask again\./);
  assert.equal(merged, 1, 'a yes to what is no longer true changes nothing');
  assert.equal((await call('squad_merge', { runId: run.id })).title, 'Merge x?', 'the same action is not warned about twice');
});

/* ---------- The checks of a run, and what makes them old ---------- */
const { tmpdir } = require('node:os');
const waitFor = async (found, what) => {
  const end = Date.now() + 5_000;
  while (!found()) {
    assert.ok(Date.now() < end, `${what} did not happen`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};
/** A Squad whose worktrees are in a folder that exists, so that the checks of a run can run; `check` answers each command. */
async function squadWithChecks(tasks, check = async () => ({ code: 0, output: 'ok', ms: 1 }), respond, approver = 'human') {
  const squad = await squadWith(roleNames, respond);
  squad.worktrees.create = async (folder, id) => ({ repo: folder, path: tmpdir(), branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' });
  squad.chat.host.verifyCommands = () => ['npm test'];
  squad.chat.host.check = check;
  await squad.chat.submitPlan({ request: 'Build', summary: 'Steps', tasks });
  await (await squad.chat.approve(squad.chat.snapshot().plan.id, undefined, approver)).finished;
  return { ...squad, id: squad.chat.snapshot().runs[0].id };
}

test('the checks of a run keep when they started, and a step does not start while they run', { timeout: 20_000 }, async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const { chat, id } = await squadWithChecks([{ role: 'Implement', brief: 'a' }, { role: 'Tests', brief: 'b' }], async () => { await held; return { code: 0, output: 'ok', ms: 1 }; });
  await (await chat.runStep(id)).finished;
  const before = Date.now();
  const checks = chat.verifyRun(id);
  await waitFor(() => chat.run(id).verify?.running, 'the checks starting');
  assert.ok(chat.run(id).verify.started >= before, 'the start is kept while the checks run');
  await assert.rejects(chat.runStep(id), { message: 'The checks of this run are running. Start the step when they end.' });
  await assert.rejects(chat.startTerminalStep(id), { message: 'The checks of this run are running. Start the step when they end.' });
  assert.equal(chat.run(id).steps[1].status, 'pending');
  release();
  await checks;
  const verify = chat.run(id).verify;
  assert.equal(verify.running, undefined);
  assert.ok(verify.started >= before && verify.started <= verify.time, 'the start and the end are both kept');
  assert.equal(verify.checks.length, 1);
  await (await chat.runStep(id)).finished;
  assert.equal(chat.run(id).steps[1].status, 'done', 'the step starts once the checks ended');
});

test('the checks of a run do not start while a step of it works', { timeout: 20_000 }, async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const { chat, id } = await squadWithChecks([{ role: 'Implement', brief: 'a' }], undefined, () => held);
  const step = await chat.runStep(id);
  await waitFor(() => chat.run(id).steps[0].status === 'running', 'the step starting');
  await assert.rejects(chat.verifyRun(id), { message: 'A step of this run is working. Run the checks when it ends.' });
  release();
  await step.finished;
  assert.equal((await chat.verifyRun(id)).length, 1);
});

/** Saves a status on a step, as a window that was closed while the step worked leaves it. */
const leaveStep = async (chat, id, index, status) => {
  const state = structuredClone(chat.storage.get('squadChat.v1'));
  state.runs.find(run => run.id === id).steps[index].status = status;
  await chat.storage.update('squadChat.v1', state);
};

test('a step someone worked in gets an end time when it is skipped or closed by Finish, and a step that never started gets none', { timeout: 20_000 }, async () => {
  const tasks = [{ role: 'Implement', brief: 'a' }, { role: 'Implement', brief: 'b' }, { role: 'Review', brief: 'c' }, { role: 'Tests', brief: 'd' }, { role: 'Tests', brief: 'e' }];
  const { chat, id } = await squadWithChecks(tasks);
  const before = Date.now();
  await chat.startTerminalStep(id);
  assert.equal(chat.run(id).steps[0].status, 'terminal');
  await chat.skipStep(id);
  await leaveStep(chat, id, 1, 'running');
  await chat.skipStep(id);
  await chat.startTerminalStep(id);
  await leaveStep(chat, id, 3, 'running');
  await chat.finish(id);
  const steps = chat.run(id).steps;
  assert.deepEqual(steps.map(step => step.status), ['skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
  for (const index of [0, 1, 2, 3]) assert.ok(steps[index].ended >= before, `step ${index + 1} was worked in, so files may have changed`);
  assert.equal(steps[4].ended, undefined, 'a step that never started changed nothing');
});

test('discarding a file makes the checks of a run old until they run again', { timeout: 20_000 }, async () => {
  const { runCheckState } = require('../dist/run-check.js');
  const slow = async () => { await new Promise(resolve => setTimeout(resolve, 5)); return { code: 0, output: 'ok', ms: 5 }; };
  const { chat, id } = await squadWithChecks([{ role: 'Implement', brief: 'a' }], slow);
  await (await chat.runStep(id)).finished;
  assert.equal(chat.run(id).status, 'done');
  await chat.verifyRun(id);
  assert.equal(runCheckState(chat.run(id)).state, 'passed');
  assert.equal(chat.run(id).touched, undefined);

  await chat.discardFile(id, 'src/a.ts');
  assert.ok(chat.run(id).touched >= chat.run(id).verify.time);
  const old = runCheckState(chat.run(id));
  assert.equal(old.state, 'unchecked');
  assert.ok(old.reasons.includes('The verify commands ran before the files last changed.'));
  await new Promise(resolve => setTimeout(resolve, 2));
  await chat.verifyRun(id);
  assert.equal(runCheckState(chat.run(id)).state, 'passed');
});

test('the checks of a run do not start while Lead reviews a step of it, when no step is marked as working', { timeout: 20_000 }, async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const tasks = [{ role: 'Implement', brief: 'a' }, { role: 'Tests', brief: 'b' }];
  const { chat, id, runs } = await squadWithChecks(tasks, undefined, request => request.mode === 'gate' ? held : undefined, 'ai+human');
  const step = await chat.runStep(id);
  await waitFor(() => runs.some(request => request.mode === 'gate'), 'the review starting');
  // The step is done and its reviewer reads the worktree: the run is busy, and no step says so.
  assert.deepEqual(chat.run(id).steps.map(item => item.status), ['done', 'pending']);
  assert.equal(chat.busyRun(id), true);
  await assert.rejects(chat.verifyRun(id), { message: 'A step of this run is working. Run the checks when it ends.' });
  assert.deepEqual(chat.snapshot().checkingRuns, []);
  release();
  await step.finished;
  assert.equal((await chat.verifyRun(id)).length, 1);
});

/** Saves on a run what a window leaves when it is closed while the checks run: a verify that is still running, with what it had. */
const leaveChecks = async (chat, id) => {
  const state = structuredClone(chat.storage.get('squadChat.v1'));
  state.runs.find(run => run.id === id).verify = { started: 5, time: 6, running: true, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 1, output: 'ok' }] };
  await chat.storage.update('squadChat.v1', state);
};

test('checks that a closed window left running decide nothing: the run is not checked, and Run Checks works again', { timeout: 20_000 }, async () => {
  const { runCheckState } = require('../dist/run-check.js');
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const { chat, id } = await squadWithChecks([{ role: 'Implement', brief: 'a' }, { role: 'Tests', brief: 'b' }], async () => { await held; return { code: 0, output: 'ok', ms: 1 }; });
  await (await chat.runStep(id)).finished;
  await (await chat.runStep(id)).finished;
  assert.equal(chat.run(id).status, 'done');
  await leaveChecks(chat, id);

  // Nothing runs in this window, so the flag is from a window that is gone; its partial checks are not kept either.
  assert.equal(chat.run(id).verify, undefined);
  const shown = chat.snapshot();
  assert.deepEqual(shown.checkingRuns, []);
  const run = shown.runs.find(item => item.id === id);
  assert.equal(run.verify, undefined);
  assert.equal(run.check.state, 'unchecked');
  assert.equal(run.check.reasons[0], 'No verify command ran on this run.');

  const checks = chat.verifyRun(id);
  await waitFor(() => chat.run(id).verify?.running, 'the checks starting');
  assert.deepEqual(chat.snapshot().checkingRuns, [id], 'the view is told which runs are checked now, in this window');
  assert.equal(chat.run(id).verify.checks.length, 0, 'nothing of the left verify came back');
  release();
  assert.equal((await checks).length, 1);
  assert.deepEqual(chat.snapshot().checkingRuns, []);
  assert.equal(runCheckState(chat.run(id)).state, 'passed');
  assert.equal(chat.storage.get('squadChat.v1').runs.find(item => item.id === id).verify.running, undefined);
});

test('a window that is reloaded while the checks of a run are running shows the run as not checked, and its Run Checks works', { timeout: 20_000 }, async () => {
  const { runCheckState } = require('../dist/run-check.js');
  // The checks of the window that is closed never end; those of the window that opens after it do.
  let closed = true;
  const check = () => closed ? new Promise(() => {}) : Promise.resolve({ code: 0, output: 'ok', ms: 1 });
  const { chat, id } = await squadWithChecks([{ role: 'Implement', brief: 'a' }], check);
  await (await chat.runStep(id)).finished;
  void chat.verifyRun(id);
  await waitFor(() => chat.run(id).verify?.running, 'the checks starting');
  assert.deepEqual(chat.snapshot().checkingRuns, [id]);
  assert.equal(chat.storage.get('squadChat.v1').runs[0].verify.running, true, 'the flag is saved, and the window closes with it');

  // The same saved state in a new window, as after Reload Window.
  const reloaded = new SquadChat(chat.storage, chat.accounts, chat.squad, () => {}, chat.host);
  const shown = reloaded.snapshot();
  assert.deepEqual(shown.checkingRuns, []);
  assert.equal(shown.runs[0].verify, undefined);
  assert.deepEqual(shown.runs[0].check, { state: 'unchecked', reasons: ['No verify command ran on this run.', 'Implement step 1 reported that no tests ran.'] });
  closed = false;
  assert.equal((await reloaded.verifyRun(id)).length, 1);
  assert.deepEqual(reloaded.snapshot().checkingRuns, []);
  assert.equal(runCheckState(reloaded.run(id)).state, 'passed');
});

test('a flag left on the checks of a run does not keep a step from starting', { timeout: 20_000 }, async () => {
  const { chat, id } = await squadWithChecks([{ role: 'Implement', brief: 'a' }, { role: 'Tests', brief: 'b' }]);
  await (await chat.runStep(id)).finished;
  await leaveChecks(chat, id);
  await (await chat.runStep(id)).finished;
  assert.equal(chat.run(id).steps[1].status, 'done');
  // The write of the step saved the run without what the closed window left.
  assert.equal(chat.storage.get('squadChat.v1').runs.find(item => item.id === id).verify, undefined);
});

test('Stop of a run stops its checks: no later command starts, and nothing of them is kept', { timeout: 20_000 }, async () => {
  const calls = [];
  const check = (_cwd, command, signal) => new Promise(resolve => {
    calls.push(command);
    signal.addEventListener('abort', () => resolve({ code: null, output: '[xDev] Stopped.', ms: 1 }), { once: true });
  });
  const { chat, id } = await squadWithChecks([{ role: 'Implement', brief: 'a' }], check);
  chat.host.verifyCommands = () => ['npm test', 'npm run lint'];
  await (await chat.runStep(id)).finished;
  // Stop of this run, and Stop of everything.
  for (const stop of [() => chat.cancel(id), () => chat.cancel()]) {
    calls.length = 0;
    const stopped = assert.rejects(chat.verifyRun(id), { message: 'The checks were stopped.' });
    await waitFor(() => calls.length === 1 && chat.run(id).verify?.running, 'the checks starting');
    chat.cancel('another-run');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(chat.snapshot().checkingRuns, [id], 'Stop of another run leaves these checks running');
    stop();
    await stopped;
    assert.deepEqual(calls, ['npm test']);
    assert.equal(chat.run(id).verify, undefined, 'checks that were stopped decided nothing');
    assert.deepEqual(chat.snapshot().checkingRuns, []);
  }
  // The checks can run again, to their end.
  chat.host.check = async () => ({ code: 0, output: 'ok', ms: 1 });
  assert.equal((await chat.verifyRun(id)).length, 2);
});

test('checks whose result cannot be saved do not hold the run: a step starts, and the checks can run again', { timeout: 20_000 }, async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const { chat, id } = await squadWithChecks([{ role: 'Implement', brief: 'a' }, { role: 'Tests', brief: 'b' }], async () => { await held; return { code: 0, output: 'ok', ms: 1 }; });
  await (await chat.runStep(id)).finished;
  const { update } = chat.storage;
  const checks = chat.verifyRun(id);
  const failed = assert.rejects(checks, { message: 'The disk is full.' });
  await waitFor(() => chat.run(id).verify?.running, 'the checks starting');
  chat.storage.update = async () => { throw new Error('The disk is full.'); };
  release();
  await failed;
  chat.storage.update = update;
  assert.deepEqual(chat.snapshot().checkingRuns, [], 'the run is not held by checks that ended');
  assert.equal(chat.run(id).verify, undefined, 'the flag that could not be cleared is read as nothing');
  assert.equal((await chat.verifyRun(id)).length, 1, 'a second call starts the checks again and does not return the failed ones');
  await (await chat.runStep(id)).finished;
  assert.equal(chat.run(id).steps[1].status, 'done');
});

test('the audit entry of a confirmed services setting keeps the names of the variables and not their values', async t => {
  const xdevMcpTools = loadTools(t);
  const { chat, accounts, profiles } = await squadWith();
  const audited = [];
  const host = {
    level: () => 'manage', confirmIn: () => 'client',
    confirm: async () => { throw new Error('No VS Code dialog is expected.'); },
    notify: () => new Promise(() => undefined),
    setting: () => ({ from: undefined, apply: async () => undefined }),
    audit: (action, ok, details) => audited.push({ action, ok, details })
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  const asked = await call('settings_set', { key: 'xdevAi.squad.services', value: { api: { start: 'make db', env: { DATABASE_URL: 'postgres://u:hunter2@db/app' } } } });
  assert.equal(asked.needsConfirmation, true);
  assert.deepEqual(await call('confirm', { confirmId: asked.confirmId, approve: true }), { done: true });
  const confirmed = audited.find(entry => entry.action === 'settings_set_confirmed');
  assert.ok(confirmed, JSON.stringify(audited));
  assert.deepEqual(confirmed.details.value, { api: { start: 'make db', env: { DATABASE_URL: '<DATABASE_URL>' } } });
  assert.doesNotMatch(JSON.stringify(audited), /hunter2/);
});

test('xdev_workflow_metrics reads the measured figures of each change from the runs this window keeps, and no baseline', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const { changeFigures } = require('../dist/value.js');
  const { chat, accounts, profiles } = await squadWith();
  const now = Date.now(), hour = 3_600_000, minute = 60_000;
  const tree = extra => ({ target: '.', branch: 'xdev/squad/x', commit: 'c0ffee', ...extra });
  const passed = ended => ({ started: ended + minute, time: ended + 2 * minute, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 1, output: '' }] });
  const step = (minutes, attempts, costUsd, ended) => ({ role: 'Implement', brief: 'b', profile: 'a', status: 'done', tests: '3 passed', attempts, costUsd, tokens: 100, ms: minutes * minute, ended });
  const runs = [
    { id: 'alone', request: 'r', prompt: 'Not pushed yet', time: now - 2 * hour, finished: now - hour, status: 'done', sessions: [], costUsd: 0.4, steps: [step(20, 1, 0.4, now - hour)], trees: [tree()] },
    { id: 'a1', request: 'r', prompt: 'First', time: now - 8 * hour, finished: now - 6 * hour, status: 'done', sessions: [], costUsd: 1.75,
      steps: [step(30, 2, 1.5, now - 6 * hour)], trees: [tree({ pushed: { time: now - 5 * hour, url: 'https://git.example.com/mr/1' } })], verify: passed(now - 6 * hour) }
  ];
  const workflow = { id: 'wf-1', brief: 'Readiness probe', approved: [], version: 2, time: now - 10 * hour, runs: ['a1'] };
  await chat.storage.update('squadChat.v1', { entries: [], runs, workflow });
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, { level: () => 'off', audit: () => assert.fail('reading is not a change') }));

  const result = await call('workflow_metrics');
  assert.deepEqual(Object.keys(result), ['changes', 'note']);
  assert.equal(result.note, 'The baseline and the saving are kept on the operations web, on the page Giá trị.');
  assert.deepEqual(result.changes, JSON.parse(JSON.stringify(changeFigures(runs, workflow))), 'the figures the operations web is held equal to');
  // Five hours from the start to the push, for 30 minutes of work; the cost of the run is larger than its steps'.
  assert.deepEqual(result.changes.map(row => [row.kind, row.id, row.leadMs, row.workerMs, row.waitMs, row.costUsd, row.tries, row.check, row.counted, row.reason]), [
    ['run', 'alone', null, 20 * minute, null, 0.4, 1, 'unchecked', false, 'notDelivered'],
    ['workflow', 'wf-1', 5 * hour, 30 * minute, 5 * hour - 30 * minute, 1.75, 2, 'passed', true, null]
  ]);
  assert.doesNotMatch(JSON.stringify(result.changes), /baseline|saved|faster|rate/i, 'no baseline and no saving');
});

test('xdev_squad_step_terminal says whether the terminal may read the knowledge repository, and xdev_squad_complete_step whether it changed', { timeout: 20_000 }, async t => {
  const { mkdtemp, rm } = require('node:fs/promises');
  const { basename, join } = require('node:path');
  const xdevMcpTools = loadTools(t);
  const kb = await mkdtemp(join(tmpdir(), 'xdev-knowledge-mcp-'));
  const odd = await mkdtemp(join(tmpdir(), 'xdev-knowledge (odd) '));
  t.after(() => Promise.all([kb, odd].map(folder => rm(folder, { recursive: true, force: true }))));
  const { chat, accounts, profiles } = await squadWith();
  let chosen = kb;
  let look = 'before';
  chat.host.knowledge = async () => chosen && { root: chosen, context: `Team knowledge (read-only): ${chosen}` };
  chat.host.fingerprint = async () => look;
  // What the Squad view does: it starts the step, and opens the terminal with what it is given.
  const opened = [];
  chat.delivery = {
    openStep: async (runId, brief) => {
      const step = await chat.startTerminalStep(runId, brief);
      opened.push(step);
      return { knowledge: step.knowledge };
    }
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, { level: () => 'read', squadLevel: () => 'run', confirm: async () => true }));
  const { plan } = await call('squad_submit_plan', { request: 'Ship', summary: 'Steps', tasks: [{ role: 'Implement', brief: 'a' }, { role: 'Review', brief: 'b' }, { role: 'Tests', brief: 'c' }] });
  const { run } = await call('squad_approve_plan', { planId: plan.id, approver: 'human' });

  const given = await call('squad_step_terminal', { runId: run.id });
  assert.deepEqual(given.knowledge, { given: true, folder: kb });
  assert.deepEqual(opened[0].readDirs, [kb]);
  look = 'after';
  const done = await call('squad_complete_step', { runId: run.id, summary: 'Done by hand' });
  assert.equal(done.run.steps[0].summary, `Done by hand\nThe knowledge repository changed while this step ran. Workers must not change it: check ${basename(kb)} with git status.`);

  chosen = odd;
  const kept = await call('squad_step_terminal', { runId: run.id });
  assert.deepEqual(kept.knowledge, { given: false, reason: 'The knowledge repository was not given to this worker: its path holds a character the read-only rule cannot express.' });
  assert.deepEqual(opened[1].readDirs, []);
  await call('squad_complete_step', { runId: run.id });

  chosen = undefined;
  assert.deepEqual((await call('squad_step_terminal', { runId: run.id })).knowledge, { given: false, reason: 'No knowledge repository is in use in this window.' });
});

test('xdev_knowledge_update asks the user first, unless the clone has nothing to take or the update would be refused, and returns the state after it', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  // A stand-in for the window's knowledge repository (knowledge-command.ts, tested on its own): `apply` false only asks.
  const calls = [];
  const roots = [];
  let clone = { behind: 2, canUpdate: true };
  let refusal;
  let chosen = '/team/kb';
  chat.knowledge = {
    status: async () => ({ chosen: true }),
    async update(apply = true, root) {
      calls.push(apply);
      if (apply) roots.push(root);
      if (refusal) throw new Error(refusal);
      if (root !== undefined && root !== chosen) throw new Error(`Another knowledge repository, ${chosen}, was chosen after the yes to update ${root}. Nothing was updated.`);
      const state = { folder: chosen, branch: 'main', ahead: 0, localChanges: false, askedRemote: true };
      return apply
        ? { ...state, from: 'aaa', moved: true, head: 'bbb', behind: 0, canUpdate: false, message: 'The knowledge repository is now at bbb.' }
        : { ...state, head: 'aaa', ...clone, message: clone.behind ? `The knowledge repository is ${clone.behind} commits behind its remote.` : 'The knowledge repository is up to date.' };
    }
  };
  let level = 'read';
  let mode = 'client';
  let yes = false;
  const dialogs = [];
  const audited = [];
  const host = {
    level: () => 'read', squadLevel: () => level, confirmIn: () => mode,
    confirm: async (title, detail, label) => { dialogs.push({ title, detail, label }); return yes; },
    notify: () => new Promise(() => undefined),
    audit: (action, ok, details) => audited.push({ action, ok, details })
  };
  // Below the run level the tool is not offered, and one offered before refuses once the level is lowered.
  assert.equal(xdevMcpTools(chat, accounts, { list: async () => profiles }, host).some(tool => tool.name === 'xdev_knowledge_update'), false);
  level = 'run';
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  level = 'read';
  await assert.rejects(call('knowledge_update'), /Running Squad work is turned off/);
  assert.deepEqual(calls, [], 'not even the remote is asked');
  level = 'run';
  mode = 'vscode';

  // Up to date: nothing to take, nothing to ask.
  clone = { behind: 0, canUpdate: false };
  assert.deepEqual(await call('knowledge_update'), {
    done: false, folder: '/team/kb', branch: 'main', ahead: 0, localChanges: false, askedRemote: true, head: 'aaa', behind: 0, canUpdate: false, message: 'The knowledge repository is up to date.'
  });
  // Refused, with the words of the command: nothing to ask either.
  refusal = 'The knowledge repository has local changes. Commit or stash them, then update it by hand.';
  await assert.rejects(call('knowledge_update'), /^Error: The knowledge repository has local changes\. Commit or stash them, then update it by hand\.$/);
  refusal = undefined;
  assert.deepEqual([calls, dialogs], [[false, false], []]);

  // Behind: the user is asked in VS Code, and no leaves the clone as it is.
  clone = { behind: 2, canUpdate: true };
  calls.length = 0;
  assert.equal((await call('knowledge_update')).done, false);
  assert.deepEqual([dialogs[0].title, dialogs[0].label], ['Update the knowledge repository?', 'Update']);
  assert.match(dialogs[0].detail, /\n\/team\/kb is 2 commits behind its remote on main\. It moves forward to the remote’s commit; nothing of yours there is changed\./);
  assert.match(dialogs[0].detail, /A step that runs, or waits in a terminal, meanwhile will say that the repository changed\.$/);
  yes = true;
  const done = await call('knowledge_update');
  assert.deepEqual([done.done, done.moved, done.from, done.head, done.message], [true, true, 'aaa', 'bbb', 'The knowledge repository is now at bbb.']);
  assert.deepEqual(calls, [false, false, true]);

  // In the client: nothing moves until xdev_confirm.
  mode = 'client';
  calls.length = 0;
  const asked = await call('knowledge_update');
  assert.deepEqual([asked.needsConfirmation, asked.title, calls], [true, 'Update the knowledge repository?', [false]]);
  assert.equal((await call('confirm', { confirmId: asked.confirmId, approve: true })).head, 'bbb');
  assert.deepEqual(calls, [false, true]);
  assert.ok(audited.some(entry => entry.action === 'knowledge_update' && entry.ok));
  assert.ok(audited.some(entry => entry.action === 'knowledge_update_confirmed' && entry.ok));
  assert.deepEqual(roots, ['/team/kb', '/team/kb'], 'the yes is for the folder the question named');

  // Another repository is chosen while the question waits: the yes does not carry over to it.
  const waiting = await call('knowledge_update');
  chosen = '/team/other';
  await assert.rejects(call('confirm', { confirmId: waiting.confirmId, approve: true }), /Another knowledge repository, \/team\/other, was chosen after the yes to update \/team\/kb\. Nothing was updated\./);
  assert.deepEqual(roots.at(-1), '/team/kb');

  chat.knowledge = undefined;
  await assert.rejects(call('knowledge_update'), /The knowledge repository is not available in this window/);
});

/**
 * A stand-in for the agreement of a window (command-agreement-command.ts, tested on its own), over the real terms and
 * questions of command-agreement.ts and command-agreement-lists.ts: `now.entries` is xdevAi.squad.services,
 * `now.lists` the set-up and check commands by kind and repository, `kept` what was agreed, `written` each agreeWritten.
 */
function agreementOf(entries, lists = {}) {
  const { agreementText, serviceAgreement } = require('../dist/command-agreement.js');
  const { listAgreementText } = require('../dist/command-agreement-lists.js');
  const key = Buffer.alloc(32, 1);
  const kept = [];
  const written = [];
  const now = { entries, lists, detail: undefined };
  const fromOf = (kind, repo) => kind === 'services' ? `xdevAi.squad.services["${repo}"]` : kind === 'checks' ? 'xdevAi.sdlc.verifyCommands' : 'xdevAi.squad.worktreeSetupCommands';
  const item = (kind, repo) => {
    if (kind !== 'services') {
      const terms = { root: `/work/${repo}`, commands: now.lists[kind][repo] };
      const { title, detail } = listAgreementText(kind, repo, terms, undefined, `${fromOf(kind, repo)} in the workspace settings (.vscode/settings.json)`);
      return { commands: kind, repo, key: fromOf(kind, repo), state: 'needed', title, detail: now.detail ?? detail, terms };
    }
    const found = serviceAgreement({ setting: now.entries, inspected: [{ workspaceValue: now.entries }], repo, root: `/work/${repo}`, store: {}, key });
    const { title, detail } = agreementText(repo, found.terms, undefined, 'the workspace settings (.vscode/settings.json)');
    return { commands: kind, repo, key: found.key, state: 'needed', title, detail: now.detail ?? detail, terms: found.terms };
  };
  const all = () => [...Object.keys(now.entries).map(repo => ['services', repo]), ...Object.entries(now.lists).flatMap(([kind, repos]) => Object.keys(repos).map(repo => [kind, repo]))];
  const done = (kind, repo) => kept.some(([was, at]) => was === kind && at === repo);
  return {
    now, kept, written,
    async list() {
      return all().map(([kind, repo]) => ({ commands: kind, repo, from: fromOf(kind, repo), ...(kind === 'services' ? { key: repo } : {}), state: done(kind, repo) ? 'agreed' : 'needed' }));
    },
    async pending() { return all().filter(([kind, repo]) => !done(kind, repo)).map(([kind, repo]) => item(kind, repo)); },
    async agree(kind, repo, shown, via) {
      if (JSON.stringify(item(kind, repo).terms) !== JSON.stringify(shown)) return false;
      kept.push([kind, repo, via]);
      return true;
    },
    // Every key of a written value is a repository here, in /work/<key>, and a list is for "." alone, unless now.folders says otherwise.
    async folders(_setting, value) { return now.folders ?? (Array.isArray(value) ? ['.'] : Object.keys(value)).map(repo => ({ repo, key: repo, folder: `/work/${repo}` })); },
    async agreeWritten(setting, value, folders, via) { written.push([setting, value, via]); return folders.map(item => item.repo); },
    async withdrawal() { return { agreed: kept.map(([commands, repo]) => ({ commands, repo })), title: 'Withdraw the agreement to the commands of this workspace?', detail: 'Running now: nothing.' }; },
    async withdraw() { const items = kept.map(([commands, repo]) => ({ commands, repo })); kept.length = 0; return items; }
  };
}

test('xdev_squad_agree_commands records nothing by itself; in the client it shows every command whole and records after xdev_confirm, and only then', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  const long = `node ${'scripts/'.repeat(18)}start12.cjs`;
  assert.equal(long.length, 160);
  const api = { start: long, ready: 'pg_isready -h db', stop: 'docker compose rm -sf db', env: { DATABASE_URL: 'postgres://u:hunter2@db/app' } };
  const stand = agreementOf({ api, web: { start: 'npm run serve' } });
  chat.commandAgreement = stand;
  const audited = [];
  let mode = 'client';
  let yes = false;
  const dialogs = [];
  const host = {
    level: () => 'read', squadLevel: () => 'run', confirmIn: () => mode,
    confirm: async (title, detail, label) => { dialogs.push({ title, detail, label }); return yes; },
    notify: () => new Promise(() => undefined),
    audit: (action, ok, details) => audited.push({ action, ok, details })
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  assert.deepEqual(await call('squad_service_commands'), { services: [{ repo: 'api', key: 'api', state: 'needed' }, { repo: 'web', key: 'web', state: 'needed' }] });
  await assert.rejects(call('squad_agree_commands'), /Several wait; name one with repo and commands: api \(services\), web \(services\)\./);
  await assert.rejects(call('squad_agree_commands', { repo: 'api', commands: 'checks' }), /The check commands of api do not wait for an agreement\. These do: api \(services\), web \(services\)\./);

  const asked = await call('squad_agree_commands', { repo: 'api' });
  assert.equal(asked.needsConfirmation, true);
  assert.equal(asked.title, 'Let xDev AI run the service commands of “api”?');
  for (const line of [`start:  ${long}\n`, 'ready:  pg_isready -h db\n', 'stop:   docker compose rm -sf db\n', 'env:    DATABASE_URL\n']) assert.ok(asked.detail.includes(line), `${line}${asked.detail}`);
  assert.deepEqual(stand.kept, [], 'asking records nothing');
  assert.deepEqual(await call('confirm', { confirmId: asked.confirmId, approve: false }), { done: false, reason: 'Declined. Do not retry unless the user asks again.' });
  assert.deepEqual(stand.kept, []);

  // An id that expired records nothing.
  const late = await call('squad_agree_commands', { repo: 'api' });
  const start = Date.now();
  const clock = t.mock.method(Date, 'now', () => start + 11 * 60_000);
  await assert.rejects(call('confirm', { confirmId: late.confirmId, approve: true }), /unknown or has expired/);
  clock.mock.restore();
  assert.deepEqual(stand.kept, []);

  // Changed while it waited: nothing is recorded.
  const changing = await call('squad_agree_commands', { repo: 'api' });
  stand.now.entries = { ...stand.now.entries, api: { ...api, stop: 'docker compose down' } };
  await assert.rejects(call('confirm', { confirmId: changing.confirmId, approve: true }), /changed while this waited, so nothing was agreed/);
  assert.deepEqual(stand.kept, []);

  // As it was shown: recorded by xdev_confirm.
  const shown = await call('squad_agree_commands', { repo: 'api' });
  assert.deepEqual(await call('confirm', { confirmId: shown.confirmId, approve: true }), { done: true, repo: 'api', commands: 'services', agreed: true });
  assert.deepEqual(stand.kept, [['services', 'api', 'mcp']]);
  assert.doesNotMatch(JSON.stringify([asked, shown, audited]), /hunter2/);

  // A question the client cannot show whole cannot be agreed to there.
  stand.now.detail = 'x'.repeat(4_001);
  await assert.rejects(call('squad_agree_commands', { repo: 'web' }), /too long to show whole in the AI client, so they cannot be agreed to here\. The user agrees to them in VS Code/);
  stand.now.detail = undefined;

  // In VS Code: the dialog is the question, and no is nothing.
  mode = 'vscode';
  assert.deepEqual(await call('squad_agree_commands', {}), { done: false, reason: 'The user declined in VS Code. Do not retry unless the user asks again.' });
  assert.deepEqual(stand.kept, [['services', 'api', 'mcp']]);
  assert.deepEqual([dialogs.at(-1).label, dialogs.at(-1).title], ['Agree', 'Let xDev AI run the service commands of “web”?']);
  yes = true;
  assert.deepEqual(await call('squad_agree_commands', { repo: 'web' }), { done: true, repo: 'web', commands: 'services', agreed: true });
  assert.deepEqual(stand.kept, [['services', 'api', 'mcp'], ['services', 'web', 'mcp']]);
  assert.deepEqual(await call('squad_agree_commands', {}), { done: false, note: 'No command of this workspace waits for an agreement: each is agreed to on this computer or comes from the user’s own settings.' });

  // Withdrawing asks too.
  yes = false;
  assert.equal((await call('squad_withdraw_commands')).done, false);
  assert.equal(stand.kept.length, 2);
  yes = true;
  assert.deepEqual(await call('squad_withdraw_commands'), { done: true, withdrawn: [{ commands: 'services', repo: 'api' }, { commands: 'services', repo: 'web' }] });
  assert.ok(audited.some(entry => entry.action === 'squad_withdraw_commands'));
  assert.ok(audited.filter(entry => entry.action === 'squad_agree_commands').every(entry => Object.keys(entry.details ?? {}).every(name => name === 'repo' || name === 'commands')), 'the log names the repository and the kind, no command and no value');
});

test('xdev_settings_set of the services, confirmed, is also the agreement, said before the JSON; declined or cut, it agrees to nothing', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  const stand = agreementOf({});
  chat.commandAgreement = stand;
  let mode = 'client';
  const dialogs = [];
  const host = {
    level: () => 'manage', confirmIn: () => mode,
    confirm: async (title, detail, label) => { dialogs.push({ title, detail, label }); return true; },
    notify: () => new Promise(() => undefined),
    setting: () => ({ from: undefined, apply: async () => undefined }),
    audit: () => {}
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  const sentence = "Your yes is also this computer's agreement to run them.";
  const value = { api: { start: 'make db', stop: 'make down', env: { DATABASE_URL: 'postgres://u:hunter2@db/app' } } };

  const declined = await call('settings_set', { key: 'xdevAi.squad.services', value });
  const at = declined.detail.indexOf(sentence);
  assert.ok(at > declined.detail.indexOf('make down') && at < declined.detail.indexOf('From:'), declined.detail);
  // The folder is part of what is agreed to, so it is shown with the commands.
  assert.ok(declined.detail.startsWith('"api" start: "make db"\n"api" stop: "make down"\n"api" env: DATABASE_URL\n"api" folder: /work/api\n\n'), declined.detail);
  await call('confirm', { confirmId: declined.confirmId, approve: false });
  assert.deepEqual(stand.written, [], 'declined: no agreement');

  const asked = await call('settings_set', { key: 'xdevAi.squad.services', value });
  assert.deepEqual(stand.written, [], 'asking agrees to nothing');
  assert.deepEqual(await call('confirm', { confirmId: asked.confirmId, approve: true }), { done: true, agreedTo: ['api'] });
  assert.deepEqual(stand.written, [['xdevAi.squad.services', value, 'mcp']]);

  // A start of 300 characters is cut in the block: the setting may change, and nothing is agreed.
  const cut = { api: { start: `make ${'x'.repeat(295)}` } };
  const long = await call('settings_set', { key: 'xdevAi.squad.services', value: cut });
  assert.equal(long.detail.includes(sentence), false);
  assert.deepEqual(await call('confirm', { confirmId: long.confirmId, approve: true }), { done: true });
  assert.equal(stand.written.length, 1);

  // No repository here has the entry, or the folders do not fit in what is shown: the setting may change, and nothing is agreed.
  for (const folders of [[], Array.from({ length: 12 }, (_, index) => ({ repo: `r${index}`, key: 'api', folder: `/${'f'.repeat(200)}/${index}` }))]) {
    stand.now.folders = folders;
    const none = await call('settings_set', { key: 'xdevAi.squad.services', value });
    assert.equal(none.detail.includes(sentence) || none.detail.includes(' folder: '), false, none.detail.slice(0, 300));
    assert.deepEqual(await call('confirm', { confirmId: none.confirmId, approve: true }), { done: true });
    assert.equal(stand.written.length, 1);
  }
  stand.now.folders = undefined;

  // In VS Code the button says it.
  mode = 'vscode';
  await call('settings_set', { key: 'xdevAi.squad.services', value });
  await call('settings_set', { key: 'xdevAi.squad.services', value: cut });
  assert.deepEqual(dialogs.map(dialog => dialog.label), ['Change Setting and Agree', 'Change Setting']);
  // Any other setting is as before.
  await call('settings_set', { key: 'xdevAi.squad.workerAllowedCommands', value: ['npm test'] });
  assert.equal(dialogs.at(-1).label, 'Change Setting');
  assert.equal(stand.written.length, 2);
});

test('the worktree set-up and check commands get the same agreement through MCP: listed by kind, agreed one at a time, and by xdev_settings_set', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const { chat, accounts, profiles } = await squadWith();
  const stand = agreementOf({ api: { start: 'make db' } }, { setup: { api: ['cd api && uv sync'] }, checks: { '.': ['npm test', 'npm run lint'] } });
  chat.commandAgreement = stand;
  let mode = 'client';
  const dialogs = [];
  const host = {
    level: () => 'manage', squadLevel: () => 'run', confirmIn: () => mode,
    confirm: async (title, detail, label) => { dialogs.push({ title, detail, label }); return true; },
    notify: () => new Promise(() => undefined),
    setting: () => ({ from: undefined, apply: async () => undefined }),
    audit: () => {}
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));
  assert.deepEqual(await call('squad_workspace_commands'), {
    commands: [
      { commands: 'services', repo: 'api', from: 'xdevAi.squad.services["api"]', key: 'api', state: 'needed' },
      { commands: 'setup', repo: 'api', from: 'xdevAi.squad.worktreeSetupCommands', state: 'needed' },
      { commands: 'checks', repo: '.', from: 'xdevAi.sdlc.verifyCommands', state: 'needed' }
    ]
  });
  // The old name answers for the services alone, as before.
  assert.deepEqual(await call('squad_service_commands'), { services: [{ repo: 'api', key: 'api', state: 'needed' }] });
  await assert.rejects(call('squad_agree_commands', { repo: 'api' }), /Several wait; name one with repo and commands: api \(services\), api \(setup\)\./);

  const asked = await call('squad_agree_commands', { commands: 'checks' });
  assert.equal(asked.title, 'Let xDev AI run the check commands of the workspace folder?');
  assert.ok(asked.detail.includes('folder: /work/.\nrun:    npm test\n        npm run lint\n\n'), asked.detail);
  assert.match(asked.detail, /^They come from xdevAi\.sdlc\.verifyCommands in the workspace settings/);
  assert.deepEqual(stand.kept, [], 'asking records nothing');
  assert.deepEqual(await call('confirm', { confirmId: asked.confirmId, approve: true }), { done: true, repo: '.', commands: 'checks', agreed: true });
  assert.deepEqual(stand.kept, [['checks', '.', 'mcp']]);
  // A list the client cannot show whole is agreed to in VS Code only.
  stand.now.detail = 'x'.repeat(4_001);
  await assert.rejects(call('squad_agree_commands', { repo: 'api', commands: 'setup' }), /The worktree set-up commands of “api” are too long to show whole in the AI client/);
  stand.now.detail = undefined;

  // xdev_settings_set of the verify commands: the yes is the agreement for the folders it showed, said before the JSON.
  const sentence = "Your yes is also this computer's agreement to run them.";
  const value = ['npm test', { cwd: 'api', command: 'pytest' }];
  const written = await call('settings_set', { key: 'xdevAi.sdlc.verifyCommands', value });
  assert.ok(written.detail.startsWith(`"npm test"\n"cd api && pytest"\n"." folder: /work/.\n\nxDev AI runs these commands on this computer. ${sentence}\n\nFrom:`), written.detail);
  assert.deepEqual(await call('confirm', { confirmId: written.confirmId, approve: true }), { done: true, agreedTo: ['.'] });
  assert.deepEqual(stand.written, [['xdevAi.sdlc.verifyCommands', value, 'mcp']]);
  // A command of 300 characters is cut in the block: the setting may change, and nothing is agreed.
  const cut = await call('settings_set', { key: 'xdevAi.squad.worktreeSetupCommands', value: { api: [`make ${'x'.repeat(295)}`] } });
  assert.equal(cut.detail.includes(sentence), false);
  assert.deepEqual(await call('confirm', { confirmId: cut.confirmId, approve: true }), { done: true });
  assert.equal(stand.written.length, 1);
  // In VS Code the button says it, for the repository lists too.
  mode = 'vscode';
  await call('settings_set', { key: 'xdevAi.sdlc.repositoryVerifyCommands', value: { api: ['pytest'] } });
  await call('settings_set', { key: 'xdevAi.squad.worktreeSetupCommands', value: [`make ${'x'.repeat(295)}`] });
  assert.deepEqual(dialogs.map(dialog => dialog.label), ['Change Setting and Agree', 'Change Setting']);
  assert.deepEqual(stand.written.at(-1), ['xdevAi.sdlc.repositoryVerifyCommands', { api: ['pytest'] }, 'mcp']);
});

test('xdev_squad_verify returns the one failed check of commands that are not agreed to, and xdev_squad_remove_run is refused until leaveServices', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t, { window: { showWarningMessage: async () => { throw new Error('No VS Code dialog is expected.'); } } });
  const commands = [];
  const { chat, accounts, profiles, id } = await squadWithChecks([{ role: 'Implement', brief: 'a' }, { role: 'Tests', brief: 'b' }], async (cwd, command) => { commands.push(command); return { code: 0, output: 'ok', ms: 1 }; });
  let state = 'agreed';
  const setting = { '.': { start: 'make db', stop: 'make down', env: { DATABASE_URL: 'postgres://u:hunter2@db/app' } } };
  chat.host.services = async () => ({ trusted: true, setting, agreement: () => ({ state }) });
  const audited = [];
  chat.host.audit = (action, ok, details) => audited.push({ action, ok, details });
  await (await chat.runStep(id)).finished;
  assert.deepEqual(commands, ['make db']);
  const host = {
    level: () => 'read', squadLevel: () => 'run', confirmIn: () => 'client',
    confirm: async () => { throw new Error('No VS Code dialog is expected.'); },
    notify: () => new Promise(() => undefined),
    audit: () => {}
  };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));

  // Check commands that are not agreed to: no command runs, the service's neither, and one check names the setting.
  let checks = { commands: ['npm test'], agreement: { state: 'needed' }, from: 'xdevAi.sdlc.verifyCommands' };
  chat.host.verifyList = async () => checks;
  const checksSentence = 'The check commands of workspace are not agreed to on this computer, so none of them ran. Read them with “xDev AI: Review Workspace Commands”, then run the checks again.';
  assert.deepEqual(await call('squad_verify', { runId: id }), {
    finished: true, runId: id, passed: false,
    checks: [{ repo: '.', command: 'xdevAi.sdlc.verifyCommands', exitCode: null, ok: false, seconds: 0, output: checksSentence }]
  });
  assert.deepEqual(commands, ['make db'], 'no check ran');
  assert.ok(chat.snapshot().entries.some(entry => entry.run === id && entry.text === checksSentence), 'the chat says it');
  // Agreed: what runs is the list of that read, not the one planned.
  checks = { commands: ['npm run lint'], agreement: { state: 'agreed' }, from: 'xdevAi.sdlc.verifyCommands' };
  assert.equal((await call('squad_verify', { runId: id })).passed, true);
  assert.deepEqual(commands, ['make db', 'npm run lint']);
  commands.length = 1;
  delete chat.host.verifyList;

  state = 'needed';
  const sentence = 'The service commands of workspace are not agreed to on this computer. Read them with “xDev AI: Review Workspace Commands”, then run the step again.';
  assert.deepEqual(await call('squad_verify', { runId: id }), {
    finished: true, runId: id, passed: false,
    checks: [{ repo: '.', command: 'xdevAi.squad.services["."]', exitCode: null, ok: false, seconds: 0, output: sentence }]
  });
  assert.deepEqual(commands, ['make db'], 'no command of the repository ran');

  // As an older xDev AI left it: no stop kept, so nothing may stop the service.
  await chat.write(saved => { delete saved.runs[0].services[0].stop; });
  await assert.rejects(call('squad_remove_run', { runId: id }), /The service of workspace is still running and its commands are not agreed to on this computer, so xDev AI cannot stop it/);
  assert.equal(chat.snapshot().runs.length, 1);
  // The yes may come much later: the removal leaves running only the services the question named.
  const options = [];
  const removeRun = chat.removeRun.bind(chat);
  chat.removeRun = (runId, given) => { options.push(given); return removeRun(runId, given); };
  const asked = await call('squad_remove_run', { runId: id, leaveServices: true });
  assert.match(asked.detail, /The service of workspace keeps running: its commands are not agreed to on this computer, so xDev AI cannot stop it\. Stop it yourself\./);
  assert.deepEqual(await call('confirm', { confirmId: asked.confirmId, approve: true }), { done: true });
  assert.deepEqual(options, [{ leaveServices: ['.'] }]);
  assert.equal(chat.snapshot().runs.length, 0);
  assert.deepEqual(commands, ['make db'], 'no stop ran');
  assert.ok(chat.snapshot().entries.some(entry => /^As you chose, the service of workspace was left running/.test(entry.text)));
  assert.deepEqual(audited.filter(entry => entry.action === 'services_left_running').map(entry => entry.details), [{ runId: id, repos: ['.'] }]);
  assert.doesNotMatch(JSON.stringify([chat.snapshot(), audited]), /hunter2/);
});
