const assert = require('node:assert/strict');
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
  assert.deepEqual(names(), ['xdev_squad_status', 'xdev_squad_run', 'xdev_squad_team_requests', 'xdev_squad_wait', 'xdev_squad_session', 'xdev_squad_chats', 'xdev_squad_worktrees', 'xdev_squad_storage']);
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
    resumeSession: async (runId, sessionId) => { done.push(['resume', runId, sessionId]); },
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
  await call('squad_session_resume', { runId: run.id, sessionId: 'Implement-session' });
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
