const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { startMcp } = require('../dist/mcp-transport.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

test('MCP controls the shared workflow and requires approval for the current draft', { timeout: 10_000 }, async t => {
  let confirm;
  let prompt;
  const vscode = { window: { showWarningMessage(title, options, label) {
    prompt = { title, ...options, label };
    return new Promise(resolve => { confirm = resolve; });
  } } };
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
  });
  const { xdevMcpTools } = require('../dist/mcp.js');
  const persisted = new Map();
  const storage = { get: key => persisted.get(key), update: async (key, value) => persisted.set(key, value) };
  const accounts = { read: async () => ({ accounts: [
    { id: 'api1', name: 'Work', provider: 'openai', model: 'example', apiKey: 'secret-key' }
  ] }) };
  const profiles = { list: async () => [{ provider: 'claude', name: 'Personal', configDir: '/secret-location/id' }] };
  const squad = new SquadChat(storage, accounts, new SquadStore(storage), () => {});
  const connection = await startMcp('0.0.0', xdevMcpTools(squad, accounts, profiles));
  t.after(() => connection.dispose());
  assert.equal((await fetch(connection.url, { method: 'POST' })).status, 401);
  assert.equal((await fetch(connection.url, { method: 'POST', headers: { ...connection.headers, Origin: 'https://example.com' } })).status, 403);
  assert.equal((await fetch(connection.url, {
    method: 'POST', headers: { ...connection.headers, 'Content-Type': 'application/json' }, body: 'a'.repeat(1024 * 1024 + 1)
  })).status, 413);

  const client = new Client({ name: 'xdev-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.url), {
    requestInit: { headers: connection.headers }
  }));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 17);
  const invoke = (name, args = {}) => client.callTool({ name: `xdev_${name}`, arguments: args });
  const call = async (name, args) => {
    const result = await invoke(name, args);
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  assert.deepEqual(await call('accounts_list'), {
    api: [{ id: 'api1', name: 'Work', provider: 'openai', model: 'example', active: false }],
    terminals: [{ id: 'claude:id', name: 'Personal', provider: 'claude', signedIn: null }]
  });
  assert.equal((await call('workflow_status')).workflow, null);
  const wrong = await invoke('workflow_start', { brief: 'Add pagination', breif: 'typo' });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /xdev_workflow_start does not take the argument "breif"\. Valid arguments: .*brief/);
  const { workflow } = await call('workflow_start', { brief: 'Add pagination' });
  const stage = { workflowId: workflow.id, step: 0 };
  assert.equal((await call('workflow_stage_context', stage)).brief, 'Add pagination');
  await call('workflow_submit_draft', { ...stage, draft: 'Keep offset paging and add cursors.' });
  assert.equal(squad.snapshot().workflow.draft, 'Keep offset paging and add cursors.');
  assert.equal((await invoke('workflow_submit_draft', { ...stage, draft: 'Overwrite' })).isError, true);

  let request = call('workflow_request_approval', stage);
  const waitForDialog = async () => {
    for (let tries = 0; tries < 100 && !confirm; tries++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(typeof confirm, 'function');
  };
  await waitForDialog();
  assert.equal(prompt.detail, squad.snapshot().workflow.draft);
  assert.equal(prompt.modal, true);
  confirm(undefined);
  confirm = undefined;
  assert.deepEqual(await request, { approved: false });
  assert.equal((await call('workflow_status')).workflow.stage, 'Requirements');

  request = call('workflow_request_approval', stage);
  await waitForDialog();
  confirm(prompt.label);
  assert.equal((await request).workflow.stage, 'Design');
  assert.deepEqual(squad.snapshot().workflow.approved, ['Keep offset paging and add cursors.']);
  assert.equal((await invoke('workflow_request_approval', stage)).isError, true);
  await squad.customizations.setTool('xdev_sdlc', false);
  assert.equal((await invoke('workflow_status')).isError, true);
});

test('MCP account tools follow the access level, confirm risky changes, and never expose account directories', { timeout: 20_000 }, async t => {
  const vscode = { window: { showWarningMessage: async () => undefined } };
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
  });
  const { xdevMcpTools, checkSettingValue, lockedSetting } = require('../dist/mcp.js');
  const { TerminalProfiles, terminalProfileId } = require('../dist/terminal-profiles.js');
  const { newMcpToken } = require('../dist/mcp-transport.js');
  const { mkdtemp, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');

  const dir = await mkdtemp(join(tmpdir(), 'xdev-mcp-accounts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profiles = new TerminalProfiles(dir);
  const busy = await profiles.add('claude', 'Busy');
  const free = await profiles.add('claude', 'Free');
  const out = await profiles.add('claude', 'Signed out');
  const codex = await profiles.add('codex', 'Codex');
  const ids = Object.fromEntries([busy, free, out, codex].map(profile => [profile.name, terminalProfileId(profile)]));
  const future = Date.now() + 3_600_000;
  const usage = {
    [ids.Busy]: { plan: 'max', windows: [{ label: '5h', used: 80, resetsAt: future }] },
    [ids.Free]: { plan: 'pro', windows: [{ label: '5h', used: 10, resetsAt: future }, { label: '7d', used: 30, resetsAt: future }] },
    [ids['Signed out']]: { windows: [], signedOut: true }
  };

  let level = 'off';
  let answer = false;
  const confirmations = [];
  const performed = [];
  let remembered = [
    { id: '11111111-2222-4333-8444-555555555555', account: 'claude:a', bypass: false, open: true, folder: '/work' },
    { id: '21111111-2222-4333-8444-555555555555', account: 'codex:b', bypass: true, open: false }
  ];
  const audited = [];
  const transcript = [{ kind: 'prompt', text: 'fix the bug' }, { kind: 'text', text: 'Looking.' }];
  const settingSchemas = {
    'xdevAi.squad.maxParallelRuns': { type: 'integer', minimum: 1, maximum: 8 }, 'xdevAi.squad.approver': { type: 'string', enum: ['human', 'ai'] },
    'xdevAi.mcp.squadControl': { type: 'string' }, 'xdevAi.claudeExecutable': { type: 'string' },
    'xdevAi.squad.services': { type: 'object' }
  };
  const settingValues = { 'xdevAi.squad.maxParallelRuns': 2, 'xdevAi.squad.approver': 'human', 'xdevAi.mcp.squadControl': 'off', 'xdevAi.claudeExecutable': '' };
  let pool;
  const host = {
    level: () => level,
    usage: id => usage[id],
    refreshUsage: async () => {},
    perform: async (action, id) => { performed.push([action, id]); return action !== 'remove' || answer; },
    openTerminals: () => remembered,
    reopenTerminals: async () => { const closed = remembered.filter(terminal => !terminal.open); closed.forEach(terminal => { terminal.open = true; }); return closed.length; },
    closeTerminal: id => { const before = remembered.length; remembered = remembered.filter(terminal => terminal.id !== id); return remembered.length < before; },
    terminalSession: async id => {
      if (id !== remembered[0].id) throw new Error('Unknown terminal id. Call xdev_terminals_list.');
      return { account: 'Busy', sessionId: 's', items: transcript };
    },
    auditLog: async last => audited.slice(-last),
    overview: async () => ({
      attention: ['Lan asks you: approve the plan', 'Review (1/1) of “x” asks: y', 'Out needs sign-in'], totals: {},
      team: { shared: true, members: [{ name: 'Lan' }], requests: [{ from: 'Lan', summary: 'approve the plan' }] }, accounts: [], terminals: [], workflow: null, plan: null,
      roles: [{ role: 'Lead' }], runs: [{ id: 'r', step: 'Review (1/1)' }], library: {}, mcp: null, activity: [],
      gitBash: { holder: 'stuck', since: '2026-12-10T08:00:00.000Z' }
    }),
    settings: () => ({ values: settingValues, locked: Object.keys(settingSchemas).filter(lockedSetting) }),
    setting: (key, value) => {
      const checked = checkSettingValue(settingSchemas, key, value);
      return { from: settingValues[key], apply: async () => { settingValues[key] = checked; } };
    },
    changed: () => {},
    confirm: async (title, detail) => { confirmations.push({ title, detail }); return answer; },
    audit: (action, ok, details) => audited.push({ action, ok, details }),
    addApiProfile: async () => true,
    removeApiProfile: async () => answer,
    setPool: async (mode, accounts) => { pool = { mode, accounts }; }
  };
  let selected;
  const accounts = {
    read: async () => ({ accounts: [{ id: 'api1', name: 'Key', provider: 'openai', model: 'm', apiKey: 'secret-key' }], activeId: 'api1' }),
    select: async id => { selected = id; }
  };
  const persisted = new Map();
  const storage = { get: key => persisted.get(key), update: async (key, value) => persisted.set(key, value) };
  const squad = new SquadChat(storage, accounts, new SquadStore(storage), () => {});

  const connect = async () => {
    const connection = await startMcp('0.0.0', xdevMcpTools(squad, accounts, profiles, host), { token: newMcpToken() });
    const client = new Client({ name: 'xdev-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(connection.url), { requestInit: { headers: connection.headers } }));
    t.after(async () => { await client.close(); connection.dispose(); });
    const invoke = (name, args = {}) => client.callTool({ name: `xdev_${name}`, arguments: args });
    const call = async (name, args) => {
      const result = await invoke(name, args);
      assert.equal(result.isError, undefined, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    return { client, invoke, call, names: (await client.listTools()).tools.map(tool => tool.name) };
  };

  let session = await connect();
  assert.ok(!session.names.some(name => name.startsWith('xdev_account')));

  level = 'read';
  session = await connect();
  assert.ok(session.names.includes('xdev_accounts_pick'));
  assert.ok(session.names.includes('xdev_terminals_list'));
  assert.ok(session.names.includes('xdev_settings_get') && session.names.includes('xdev_audit_log'));
  // With Squad control off, the overview leaves Squad out.
  const overview = await session.call('overview');
  assert.deepEqual(overview.attention, ['Out needs sign-in']);
  assert.equal('runs' in overview || 'roles' in overview || 'workflow' in overview || 'team' in overview, false);
  // The Git Bash holder is about the machine, not about Squad: it stays.
  assert.deepEqual(overview.gitBash, { holder: 'stuck', since: '2026-12-10T08:00:00.000Z' });
  assert.match((await session.client.listTools()).tools.find(tool => tool.name === 'xdev_overview').description, /gitBash/);
  assert.ok(!session.names.includes('xdev_terminal_session') && !session.names.includes('xdev_settings_set'));
  assert.ok(!session.names.includes('xdev_terminals_reopen'));
  assert.ok(!session.names.includes('xdev_account_remove'));
  const listing = await session.call('accounts_list');
  assert.doesNotMatch(JSON.stringify(listing), /secret-key|xdev-mcp-accounts|configDir/);
  assert.equal(listing.api[0].active, true);
  const free5h = listing.terminals.find(account => account.id === ids.Free);
  assert.deepEqual(free5h.quota.map(window => window.usedPercent), [10, 30]);
  assert.equal(listing.terminals.find(account => account.id === ids['Signed out']).signedIn, false);
  assert.equal((await session.call('accounts_pick', { provider: 'claude' })).account.id, ids.Free);

  level = 'manage';
  session = await connect();
  const { call, invoke, names } = session;
  assert.ok(names.includes('xdev_account_remove'));
  const removeTool = (await session.client.listTools()).tools.find(tool => tool.name === 'xdev_account_remove');
  assert.equal(removeTool.annotations.destructiveHint, true);

  const tagged = await call('account_set_tags', { id: ids.Free, tags: ['Team-A', 'backup'] });
  assert.deepEqual(tagged.tags, ['team-a', 'backup']);
  await call('account_set_note', { id: ids.Free, note: 'Owner: Lan' });
  await call('account_rename', { id: ids.Free, name: 'Free seat' });
  assert.equal((await call('account_usage', { id: ids.Free })).name, 'Free seat');
  assert.equal((await call('accounts_pick', { tag: 'backup' })).account.id, ids.Free);
  await call('account_set_disabled', { id: ids.Free, disabled: true });
  assert.equal((await call('accounts_pick', { provider: 'claude' })).account.id, ids.Busy);
  assert.equal((await invoke('terminal_open', { id: ids.Free })).isError, true);
  assert.equal((await invoke('account_set_tags', { id: ids.Free, tags: ['bad tag'] })).isError, true);
  assert.equal((await invoke('account_rename', { id: 'claude:missing', name: 'x' })).isError, true);

  assert.deepEqual(await call('terminal_open', { id: ids.Busy }), { done: true });
  assert.deepEqual((await call('terminals_list')).terminals.map(terminal => terminal.open), [true, false]);
  const reopened = await call('terminals_reopen');
  assert.equal(reopened.opened, 1);
  assert.deepEqual(reopened.terminals.map(terminal => terminal.open), [true, true]);
  assert.deepEqual(await call('terminal_close', { id: '21111111-2222-4333-8444-555555555555' }), { done: true });
  assert.equal((await invoke('terminal_close', { id: '21111111-2222-4333-8444-555555555555' })).isError, true);
  assert.equal((await call('terminals_list')).terminals.length, 1);

  // A terminal's session is followed from where the client left off.
  const terminal = '11111111-2222-4333-8444-555555555555';
  const first = await call('terminal_session', { id: terminal });
  assert.equal(first.entries, 2);
  assert.deepEqual(first.items.map(item => item.text), ['fix the bug', 'Looking.']);
  setTimeout(() => transcript.push({ kind: 'tool', text: 'Read src/a.ts' }), 100);
  const next = await call('terminal_session', { id: terminal, after: 2, waitSeconds: 5 });
  assert.equal(next.new, 1);
  assert.equal(next.entries, 3);
  assert.deepEqual(next.items.map(item => item.text), ['Read src/a.ts']);
  assert.equal((await call('terminal_session', { id: terminal, after: 3, waitSeconds: 0 })).new, 0);
  assert.equal((await invoke('terminal_session', { id: 'nope' })).isError, true);

  // Settings: read at any level above off; a change asks the user and never reaches what clients may do.
  const read = await call('settings_get', { prefix: 'xdevAi.squad' });
  assert.deepEqual(Object.keys(read.settings), ['xdevAi.squad.maxParallelRuns', 'xdevAi.squad.approver']);
  assert.deepEqual(read.lockedForClients, ['xdevAi.mcp.squadControl', 'xdevAi.claudeExecutable']);
  answer = false;
  assert.equal((await call('settings_set', { key: 'xdevAi.squad.maxParallelRuns', value: 4 })).done, false);
  assert.equal(settingValues['xdevAi.squad.maxParallelRuns'], 2);
  assert.match(confirmations.at(-1).detail, /From:\n2\n\nTo:\n4/);
  answer = true;
  assert.deepEqual(await call('settings_set', { key: 'xdevAi.squad.maxParallelRuns', value: 4 }), { done: true });
  assert.equal(settingValues['xdevAi.squad.maxParallelRuns'], 4);
  await call('settings_set', { key: 'xdevAi.squad.maxParallelRuns', value: null });
  // A setting that holds commands shows them first, so that they cannot sit beyond the cut of the JSON, and its audit entry has no variable value.
  const some = count => Object.fromEntries(Array.from({ length: count }, (_, at) => [`repo${at}`, { start: `docker compose -p x${at} up -d db`, env: { DATABASE_URL: `postgres://user:hunter2-${at}@db/app` } }]));
  const sentence = 'xDev AI runs these commands on this computer when a run starts.';
  const services = some(20);
  await call('settings_set', { key: 'xdevAi.squad.services', value: services });
  const shown = confirmations.at(-1).detail;
  assert.ok(JSON.stringify(services, null, 2).length > 1_500, 'the value is longer than the cut');
  assert.match(shown, /"repo0" start: "docker compose -p x0 up -d db"\n"repo0" env: DATABASE_URL\n"repo1" start:/);
  assert.ok(shown.indexOf('"repo19" start: "docker compose -p x19 up -d db"') < shown.indexOf(sentence));
  assert.ok(shown.indexOf(sentence) < shown.indexOf('From:'));
  assert.doesNotMatch(JSON.stringify(audited), /hunter2/);
  assert.match(JSON.stringify(audited.filter(entry => entry.action.startsWith('settings_set'))), /<DATABASE_URL>/);
  // More command lines than a confirmation shows: not confirmed through MCP, and nothing asked.
  const asked = confirmations.length;
  const refused = await invoke('settings_set', { key: 'xdevAi.squad.services', value: some(40) });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Too many commands to show for a confirmation\. Change the setting in VS Code\./);
  assert.equal(confirmations.length, asked);
  // What the client reads is cut at 4,000 characters: the JSON after the commands is cut, not the commands or the sentence.
  await call('settings_set', { key: 'xdevAi.squad.services', value: some(25) });
  await call('settings_set', { key: 'xdevAi.squad.services', value: some(26) });
  const cut = confirmations.at(-1).detail;
  assert.ok(cut.length <= 4_000, `the text has ${cut.length} characters`);
  assert.ok(cut.includes('"repo25" start: "docker compose -p x25 up -d db"') && cut.includes(sentence));
  assert.match(cut, /From:\n[\s\S]*…[\s\S]*To:\n/);
  await call('settings_set', { key: 'xdevAi.squad.services', value: null });
  assert.equal(settingValues['xdevAi.squad.maxParallelRuns'], undefined);
  for (const [key, value] of [['xdevAi.mcp.squadControl', 'run'], ['xdevAi.claudeExecutable', 'C:/x.exe'], ['xdevAi.nope', 1],
    ['xdevAi.squad.maxParallelRuns', 99], ['xdevAi.squad.maxParallelRuns', 'two'], ['xdevAi.squad.approver', 'nobody']]) {
    assert.equal((await invoke('settings_set', { key, value })).isError, true, key);
  }
  assert.equal(settingValues['xdevAi.mcp.squadControl'], 'off');
  answer = false;

  // A new account is created only after the user's yes, and then its sign-in opens.
  assert.equal((await call('account_add', { provider: 'codex', name: 'Second' })).done, false);
  assert.equal((await profiles.list('codex')).length, 1);
  answer = true;
  const added = await call('account_add', { provider: 'codex', name: 'Second' });
  assert.equal(added.account.name, 'Second');
  assert.equal(added.signInOpened, true);
  assert.deepEqual(performed.pop(), ['signIn', added.account.id]);
  answer = false;
  assert.ok((await call('audit_log', { last: 5 })).entries.some(entry => entry.action === 'account_add' && entry.ok));
  assert.equal((await call('terminal_sign_in', { id: ids['Signed out'] })).done, false);
  assert.equal(confirmations.at(-1).detail.includes('xDev AI MCP'), true);
  answer = true;
  assert.deepEqual(await call('terminal_sign_in', { id: ids['Signed out'] }), { done: true });
  assert.deepEqual(performed, [['open', ids.Busy], ['signIn', ids['Signed out']]]);

  answer = false;
  assert.equal((await call('account_remove', { id: ids.Codex })).done, false);
  assert.equal((await call('api_profile_add', { provider: 'openai', name: 'New', model: 'gpt' })).done, false);
  answer = true;
  assert.deepEqual(await call('api_profile_add', { provider: 'openai', name: 'New', model: 'gpt' }), { done: true });
  assert.equal((await invoke('api_profile_add', { provider: 'openai', name: 'New', model: 'gpt', apiKey: 'x' })).isError, true);

  await call('api_profile_select', { id: 'api1' });
  assert.equal(selected, 'api1');
  // xDev Chat: one message to an API profile. The provider is a stub here; the key goes to it and nowhere else.
  const providerCalls = [];
  let providerReply = 'Hello from the model.';
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!String(url).startsWith('https://api.openai.com/')) return realFetch(url, init);
    providerCalls.push({ url: String(url), authorization: init.headers.Authorization, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ choices: [{ message: { content: providerReply } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const chatted = await call('chat', { message: 'Say hello.' });
  assert.deepEqual(chatted, { profile: { id: 'api1', name: 'Key', provider: 'openai', model: 'm' }, reply: 'Hello from the model.' });
  assert.deepEqual(providerCalls, [{
    url: 'https://api.openai.com/v1/chat/completions', authorization: 'Bearer secret-key', body: { model: 'm', messages: [{ role: 'user', content: 'Say hello.' }] }
  }]);
  assert.equal((await call('chat', { message: 'Again.', profileId: 'api1' })).reply, 'Hello from the model.');
  providerReply = 'x'.repeat(40_000);
  const long = await call('chat', { message: 'A long one.' });
  assert.equal(long.reply.length, 32_000);
  assert.equal(long.truncated, true);
  const unknownProfile = await invoke('chat', { message: 'Hi', profileId: 'nope' });
  assert.equal(unknownProfile.isError, true);
  assert.match(unknownProfile.content[0].text, /Unknown API profile id/);
  assert.equal((await invoke('chat', { message: '   ' })).isError, true);
  assert.equal(providerCalls.length, 3);
  assert.ok(audited.some(entry => entry.action === 'chat' && entry.ok));

  await call('squad_set_pool', { mode: 'quota', accounts: [ids.Busy, ids.Free] });
  assert.deepEqual(pool, { mode: 'quota', accounts: [ids.Busy, ids.Free] });
  // A Codex account can be named in the pool; an account of another kind cannot.
  await call('squad_set_pool', { mode: 'quota', accounts: [ids.Busy, ids.Codex] });
  assert.deepEqual(pool, { mode: 'quota', accounts: [ids.Busy, ids.Codex] });
  assert.equal((await invoke('squad_set_pool', { mode: 'quota', accounts: ['gemini:00000000-0000-0000-0000-000000000009'] })).isError, true);

  assert.ok(audited.some(entry => entry.action === 'account_set_tags' && entry.ok));
  assert.ok(audited.some(entry => entry.action === 'squad_set_pool' && !entry.ok));
  assert.doesNotMatch(JSON.stringify(audited), /secret-key/);

  level = 'read';
  assert.equal((await invoke('account_set_disabled', { id: ids.Free, disabled: false })).isError, true);
  // Reading accounts does not let a client spend the API quota.
  assert.equal((await invoke('chat', { message: 'Hi' })).isError, true);
  assert.equal(providerCalls.length, 3);
  assert.ok(!(await connect()).names.includes('xdev_chat'));
});

test('MCP keeps a saved token and port, and reports a port in use', { timeout: 10_000 }, async t => {
  const { newMcpToken, validMcpToken } = require('../dist/mcp-transport.js');
  const token = newMcpToken();
  assert.equal(validMcpToken(token), true);
  const first = await startMcp('0.0.0', [], { token });
  t.after(() => first.dispose());
  assert.equal(first.headers.Authorization, `Bearer ${token}`);
  const port = Number(new URL(first.url).port);
  // The code lets a second window fall back to a free port.
  await assert.rejects(startMcp('0.0.0', [], { port, token }), error => /in use/.test(error.message) && error.code === 'EADDRINUSE');
  await assert.rejects(startMcp('0.0.0', [], { token: 'short' }), /not valid/);
});

test('the audit log records JSON lines and clips long values', async t => {
  const { AuditLog } = require('../dist/audit.js');
  const { mkdtemp, readFile, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'xdev-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines = [];
  const log = new AuditLog(join(dir, 'nested', 'audit.jsonl'), { appendLine: line => lines.push(line) });
  await log.record('mcp', 'account_set_note', true, { id: 'claude:x', note: 'n'.repeat(500) });
  await log.record('user', 'terminal_remove', false, { id: 'claude:y' }, new Error('gone'));
  const entries = (await readFile(log.file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(entries.length, 2);
  assert.equal(entries[0].details.note.length, 201);
  assert.equal(entries[1].error, 'gone');
  assert.equal(lines.length, 2);
});
