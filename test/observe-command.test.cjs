const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { createOps } = require('../server/ops-server.cjs');
const { defaultSkills } = require('../dist/default-skills.js');
const { SquadArtifacts } = require('../dist/squad-artifacts.js');
const { SquadCustomizations } = require('../dist/squad-customizations.js');
const { SquadMemory } = require('../dist/squad-memory.js');

const password = 'correct horse 1';

/**
 * One VS Code for every machine of a test: `current` is the machine whose window is in front, and each machine has
 * its own settings, folder, commands, and answers to the questions VS Code would ask.
 */
let current;
const vscode = {
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  ProgressLocation: { Notification: 15 },
  Uri: { parse: value => ({ toString: () => value }) },
  env: { openExternal: async uri => { const window = current; window.opened.push(uri.toString()); await window.onOpen?.(uri.toString()); return true; } },
  workspace: {
    get isTrusted() { return current.trusted; },
    get workspaceFolders() { return [{ uri: { scheme: 'file', fsPath: current.folder } }]; },
    getConfiguration: section => {
      const machine = current;
      return {
        get: (key, fallback) => machine.settings[`${section}.${key}`] ?? fallback,
        inspect: key => ({ key: `${section}.${key}`, defaultValue: machine.staleSettings ? undefined : '' }),
        update: async (key, value) => { machine.settings[`${section}.${key}`] = value; }
      };
    }
  },
  window: {
    showInputBox: async options => current.ask('input', options),
    showQuickPick: async (items, options) => current.ask('pick', options, items),
    showWarningMessage: async (message, ...rest) => current.ask('warning', { message, detail: rest[0]?.detail }, rest.filter(item => typeof item === 'string')),
    showInformationMessage: async (message, ...rest) => current.ask('information', { message }, rest),
    showErrorMessage: async message => current.ask('error', { message }),
    withProgress: async (_options, task) => task()
  },
  commands: {
    registerCommand: (name, run) => { current.commands.set(name, run); return { dispose() {} }; },
    executeCommand: async (name, ...args) => current.commands.get(name)?.(...args)
  }
};
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
};
const { registerObserve } = require('../dist/observe-command.js');

function memento() {
  const values = new Map();
  return { values, get: key => values.get(key), update: async (key, value) => { value === undefined ? values.delete(key) : values.set(key, value); } };
}

async function site(t) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-observe-'));
  const ops = createOps({ dataDir: join(root, 'server'), scryptN: 1024, log: () => {} });
  // A test may answer a request in place of the server: `intercept` returns true when it did.
  let intercept;
  const server = http.createServer((request, response) => intercept?.(request, response) || ops.handle(request, response));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const machines = [];
  t.after(async () => {
    for (const machine of machines) for (const item of machine.context.subscriptions) item.dispose();
    ops.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  await ops.createUser({ username: 'admin', name: 'Admin', role: 'Admin', password });
  let cookie = '';
  const page = async (path, body, method) => {
    const response = await fetch(base + path, {
      method: method ?? (body ? 'POST' : 'GET'), headers: { 'X-Requested-With': 'xdev-ops', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return response.json();
  };
  await page('/api/login', { username: 'admin', password });

  /** A member's machine: its own account on the web, token, clone of the project, and xDev AI window. */
  const machine = async name => {
    await page('/api/admin/users', { username: name, name: name.toUpperCase(), role: 'Member', password });
    const made = await page('/api/admin/machines', { label: `${name}-pc`, owner: name });
    // Clones of one repository share its name; without a remote, the name is what makes them one project.
    const folder = join(root, name, 'shop-api');
    mkdirSync(folder, { recursive: true });
    const storage = memento(), secrets = new Map(), asked = [], audited = [];
    const squad = {
      runs: [], busyRuns: [], activity: undefined, refreshed: [],
      snapshot() { return { runs: this.runs, busyRuns: this.busyRuns, workflow: this.workflow, plan: this.plan, approver: this.approver }; },
      currentStep: () => 0,
      stepActivity: async () => squad.activity,
      workflowReport: () => '# Report',
      customizations: new SquadCustomizations(storage), memory: new SquadMemory(storage), artifacts: new SquadArtifacts(join(root, name, 'artifacts'))
    };
    squad.delivery = { skillsChanged: async () => { squad.refreshed.push('skills'); }, refresh: async () => { squad.refreshed.push('view'); } };
    const self = {
      name, id: made.machine.id, token: made.token, folder, trusted: true, settings: {}, commands: new Map(), opened: [], asked, audited, squad, answers: {},
      ask(kind, options, items) {
        asked.push({ kind, ...options });
        const answer = self.answers[kind];
        return typeof answer === 'function' ? answer(options, items) : answer;
      },
      context: {
        subscriptions: [], extension: { packageJSON: { version: '0.38.0' } }, workspaceState: memento(),
        secrets: { get: async key => secrets.get(key), store: async (key, value) => { secrets.set(key, value); }, delete: async key => { secrets.delete(key); } }
      },
      secrets,
      /** Runs something as this machine's window. */
      async as(task) {
        current = self;
        return task();
      },
      /** Connects as a user would: `way` is how the machine signs in, 'token' (pasted) or 'browser'. */
      connect(extras = ['activity', 'documents', 'library'], way = 'token') {
        self.answers = {
          input: options => /address/.test(options.title) ? base : self.token,
          pick: (options, items) => options.canPickMany ? items.filter(item => extras.includes(item.key)) : items.find(item => item.way === way),
          warning: (_options, buttons) => buttons[0]
        };
        return self.as(() => vscode.commands.executeCommand('xdevAi.observe.connect'));
      }
    };
    machines.push(self);
    current = self;
    registerObserve(self.context, squad, { read: async () => [{ at: new Date().toISOString(), source: 'user', action: 'squad_send', ok: true, details: { prompt: 'private' } }], record: async (...entry) => { audited.push(entry); } },
      async () => ({
        accounts: [{ name: 'Max', provider: 'Claude Code', plan: 'max', state: 'ok', windows: [{ label: '5h', usedPercent: 10 }] }],
        runs: squad.runs.map(item => ({ id: item.id, title: item.prompt, state: squad.busyRuns.includes(item.id) ? 'working' : 'waiting' }))
      }), async () => typeof self.knowledge === 'function' ? self.knowledge() : self.knowledge);
    return self;
  };
  /** Another person's browser, signed in. */
  const person = async username => {
    let jar = '';
    const call = async (path, body) => {
      const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET', headers: { 'X-Requested-With': 'xdev-ops', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(jar ? { Cookie: jar } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      jar = response.headers.get('set-cookie')?.split(';')[0] ?? jar;
      return { status: response.status, data: await response.json().catch(() => null) };
    };
    await call('/api/login', { username, password });
    return call;
  };
  return { base, page, machine, ops, person, answerWith: handler => { intercept = handler; } };
}

const run = (id, title, extra = {}) => ({
  id, request: 'r', prompt: title, time: Date.now() - 60_000, status: 'active', sessions: [],
  steps: [{ role: 'Implement', profile: 'a', brief: 'private brief', status: 'running', model: 'opus', effort: 'high', costUsd: 0.5, tokens: 100, ms: 1000 }], ...extra
});

test('connecting asks for the address, the token, and consent; then the project is sent, and stops when asked', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { base, page, machine } = await site(t);
  const a = await machine('linh');
  a.squad.runs = [run('run-1', 'Add /healthz')];

  // Settings alone send nothing: a repository could carry them in .vscode/settings.json.
  Object.assign(a.settings, { 'xdevAi.observe.enabled': true, 'xdevAi.observe.url': base });
  const before = await a.as(() => a.squad.observe.status());
  assert.equal(before.connected, false);
  assert.match(before.reason, /No token is saved/);
  await assert.rejects(a.as(() => a.squad.observe.push()), /No token is saved/);
  assert.equal((await page('/api/state')).runs.length, 0);

  // Declining the consent question saves nothing.
  const pasted = (options, items) => options.canPickMany ? items : items.find(item => item.way === 'token');
  a.answers = { input: options => /address/.test(options.title) ? base : a.token, pick: pasted, warning: () => undefined };
  await a.as(() => vscode.commands.executeCommand('xdevAi.observe.connect'));
  assert.equal(a.secrets.size, 0);
  assert.equal((await a.as(() => a.squad.observe.status())).connected, false);

  // A token the server does not know is reported, not saved.
  a.answers = { input: options => /address/.test(options.title) ? base : `xdo_${'x'.repeat(43)}`, pick: pasted, error: () => undefined };
  await a.as(() => vscode.commands.executeCommand('xdevAi.observe.connect'));
  assert.match(a.asked.at(-1).message, /did not accept this token/);
  assert.equal(a.secrets.size, 0);

  a.asked.length = 0;
  await a.connect(['activity']);
  const consent = a.asked.find(item => item.kind === 'warning');
  assert.match(consent.message, /^Send this project to http:\/\/127\.0\.0\.1/);
  assert.match(consent.detail, /signs this machine in as LINH, machine “linh-pc”/);
  assert.match(consent.detail, /live log of working steps/);
  assert.doesNotMatch(consent.detail, /Squad memory/);
  assert.match(consent.detail, /Never sent: API keys/);
  assert.ok(a.asked.find(item => item.kind === 'input' && /token/.test(item.title)).password, 'the token is typed into a password box');
  assert.deepEqual([a.settings['xdevAi.observe.enabled'], a.settings['xdevAi.observe.activity'], a.settings['xdevAi.observe.documents'], a.settings['xdevAi.observe.library']], [true, true, false, false]);
  assert.deepEqual(a.audited.map(entry => entry[1]), ['observe_connect']);

  const state = await page('/api/state');
  assert.deepEqual(state.runs.map(item => [item.title, item.machine, item.cost]), [['Add /healthz', 'linh-pc', 0.5]]);
  assert.deepEqual(state.projects.map(item => item.name), ['shop-api']);
  assert.ok(!JSON.stringify(state).includes('private'), 'briefs and audit details stay on the machine');

  const status = await a.as(() => a.squad.observe.status());
  assert.equal(status.connected, true);
  assert.deepEqual(status.sends, { liveLog: true, stageDocuments: false, library: false });
  assert.equal(status.lastResult, 'sent');
  assert.ok(!JSON.stringify(status).includes(a.token), 'the status never shows the token');
  await assert.rejects(a.as(() => a.squad.observe.syncLibrary()), /library is not shared/);

  // A teammate commits the setting that shares the library: on this computer, where it was not agreed to, nothing changes.
  a.settings['xdevAi.observe.library'] = true;
  a.settings['xdevAi.observe.documents'] = true;
  const widened = await a.as(() => a.squad.observe.status());
  assert.deepEqual(widened.sends, { liveLog: true, stageDocuments: false, library: false });
  assert.deepEqual(widened.notAgreed, ['xdevAi.observe.documents', 'xdevAi.observe.library']);
  await assert.rejects(a.as(() => a.squad.observe.syncLibrary()), /library is not shared/);
  // And a setting that points somewhere else sends nothing there: the token belongs to the address it was typed for.
  a.settings['xdevAi.observe.url'] = 'https://elsewhere.example';
  assert.match((await a.as(() => a.squad.observe.status())).reason, /No token is saved for this address/);
  Object.assign(a.settings, { 'xdevAi.observe.url': base, 'xdevAi.observe.library': false, 'xdevAi.observe.documents': false });

  // While a step works and its log is shared, each look sends the new lines; a quiet window waits for its interval.
  a.squad.busyRuns = ['run-1'];
  a.squad.activity = { source: 'live', since: Date.now() - 30_000, step: 0, role: 'Implement', counts: { reads: 1, edits: 0, commands: 1, problems: 0 }, total: 2, items: [
    { n: 1, kind: 'read', text: 'src/app.ts', time: Date.now() - 20_000 }, { n: 2, kind: 'run', text: 'curl -H "Authorization: Bearer abcdef0123456789" https://x', time: Date.now() - 10_000 }
  ] };
  current = a;
  t.mock.timers.tick(5_000);
  let live;
  for (let attempt = 0; attempt < 100 && !live; attempt++) {
    await wait(20);
    live = (await page('/api/state')).runs[0].live;
  }
  const lines = live.tail.filter(item => item.k !== 'step').map(item => [item.k, item.x]);
  assert.deepEqual(lines[0], ['read', 'src/app.ts']);
  assert.match(lines[1][1], /^curl -H "Authorization: \*\*\*.*https:\/\/x$/);
  assert.ok(!lines[1][1].includes('abcdef0123456789'), 'a token in a command is hidden before it leaves the machine');

  // The token of a machine the admin revoked is refused: the user is told once, and nothing more is sent.
  await page(`/api/admin/machines/${a.id}`, undefined, 'DELETE');
  a.asked.length = 0;
  a.answers = {};
  await assert.rejects(a.as(() => a.squad.observe.push()), /did not accept the token/);
  await assert.rejects(a.as(() => a.squad.observe.push()), /did not accept the token/);
  assert.equal(a.asked.filter(item => item.kind === 'warning' && /no longer accepts/.test(item.message)).length, 1);

  await a.as(() => vscode.commands.executeCommand('xdevAi.observe.disconnect'));
  assert.equal(a.settings['xdevAi.observe.enabled'], false);
  assert.equal((await a.as(() => a.squad.observe.status())).connected, false);
});

test('a window that opened before an update is asked to reload, and nothing is saved or sent', { timeout: 60_000 }, async t => {
  const { base, page, machine } = await site(t);
  const a = await machine('linh');
  a.squad.runs = [run('run-1', 'Add /healthz')];
  a.staleSettings = true;
  a.commands.set('workbench.action.reloadWindow', () => { a.reloaded = true; });

  await a.connect();
  assert.deepEqual(a.asked.map(item => item.kind), ['warning'], 'the address and the token are not asked for');
  assert.match(a.asked[0].message, /Reload this window/);
  assert.match(a.asked[0].detail, /updated after this window opened/);
  assert.equal(a.reloaded, true);
  assert.equal(a.secrets.size, 0);
  assert.deepEqual(a.settings, {});
  assert.equal(a.audited.length, 0);
  assert.equal((await page('/api/state')).runs.length, 0);

  // After the reload VS Code knows the settings, and connecting goes on as usual.
  a.staleSettings = false;
  await a.connect();
  assert.equal(a.settings['xdevAi.observe.enabled'], true);
  assert.equal((await page('/api/state')).runs.length, 1);
});

test('a machine signs in with the browser, without a token typed, and a change is sent on the next look', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { base, page, machine } = await site(t);
  const a = await machine('linh');
  a.squad.runs = [run('run-1', 'Add /healthz')];
  // The person looks at the request on the web and allows it; here the admin's page does.
  let shown;
  a.onOpen = async url => {
    const code = new URL(url).searchParams.get('connect');
    shown = await page(`/api/connect/request?code=${code}`);
    await page('/api/connect/answer', { code, allow: true });
  };
  await a.connect(['activity'], 'browser');
  assert.ok(a.opened[0].startsWith(`${base}/?connect=`), 'the browser opens the operations web with the code');
  assert.equal(shown.label, require('node:os').hostname().slice(0, 40), 'the machine names itself');
  assert.ok(!a.asked.some(item => item.kind === 'input' && /token/.test(item.title)), 'no token is typed');
  assert.match(a.asked.find(item => item.kind === 'warning').detail, /signs this machine in as Admin, machine/);
  const saved = JSON.parse(a.secrets.get('xdevAi.observe.connection'));
  assert.match(saved.token, /^xdo_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(saved.token, a.token, 'the token came from the web, not from the one the admin issued by hand');
  const status = await a.as(() => a.squad.observe.status());
  assert.deepEqual([status.connected, status.lastResult], [true, 'sent']);
  assert.ok(!JSON.stringify(status).includes(saved.token));
  assert.deepEqual((await page('/api/state')).runs.map(item => [item.title, item.machine, item.cost]), [['Add /healthz', shown.label, 0.5]]);

  // A step that used more is on the web after the next look, a second later, not after the interval.
  a.squad.runs[0].steps[0].costUsd = 0.75;
  current = a;
  t.mock.timers.tick(1_000);
  let cost;
  for (let attempt = 0; attempt < 100 && cost !== 0.75; attempt++) {
    await wait(20);
    cost = (await page('/api/state')).runs[0].cost;
  }
  assert.equal(cost, 0.75);

  // A request the person refuses saves nothing.
  const b = await machine('khoa');
  b.onOpen = async url => { await page('/api/connect/answer', { code: new URL(url).searchParams.get('connect'), allow: false }); };
  await b.connect([], 'browser');
  assert.match(b.asked.at(-1).message, /refused on the operations web/);
  assert.equal(b.secrets.size, 0);
  assert.equal((await b.as(() => b.squad.observe.status())).connected, false);
});

test('the library goes up from one machine and comes down on another, with removals and conflicts', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine } = await site(t);
  const a = await machine('linh'), b = await machine('khoa');
  for (const one of [a, b]) await one.squad.customizations.addDefaults(defaultSkills);
  await a.squad.customizations.saveSkill({ name: 'API rules', description: 'Always', instructions: 'Use problem+json.', enabled: true });
  await a.squad.memory.add(['Use pnpm, not npm.'], 'You');
  await a.squad.artifacts.save({ name: 'Design', kind: 'markdown', description: 'The design', content: '# Design v1' }, 'Linh');
  await b.squad.customizations.saveSkill({ name: 'Khoa style', instructions: 'Tabs.', enabled: true });
  await b.squad.memory.add(['use  PNPM, not npm.', 'Node 24 only.'], 'You');

  await a.connect();
  const shelf = async () => (await page('/api/library')).projects[0];
  assert.deepEqual((await shelf()).skills.map(item => item.name).sort(), ['API rules', 'Tasks: Spec Kit', 'Tasks: Superpowers plan']);
  assert.deepEqual((await shelf()).memory.map(item => item.text), ['Use pnpm, not npm.']);
  assert.deepEqual((await shelf()).artifacts.map(item => [item.name, item.by]), [['Design', 'LINH']]);

  await b.connect();
  const names = one => one.squad.customizations.read().skills.map(item => item.name).sort();
  assert.deepEqual(names(b), ['API rules', 'Khoa style', 'Tasks: Spec Kit', 'Tasks: Superpowers plan']);
  assert.equal(b.squad.customizations.read().skills.find(item => item.name === 'API rules').enabled, true);
  assert.deepEqual(b.squad.memory.read().map(item => item.text).sort(), ['Node 24 only.', 'use PNPM, not npm.'], 'a note both wrote is not doubled');
  const copy = await b.squad.artifacts.read('Design');
  assert.deepEqual([copy.content, copy.kind, copy.description, copy.author], ['# Design v1', 'markdown', 'The design', 'LINH']);
  assert.ok(b.squad.refreshed.includes('skills'), 'the accounts get the new skills');
  assert.deepEqual(b.audited.at(-1).slice(0, 3), ['team', 'observe_library_sync', true]);

  const sync = one => one.as(() => one.squad.observe.syncLibrary());
  assert.deepEqual(await sync(b), { sent: 0, received: 0, removed: 0, conflicts: 0, summary: 'In step with the operations web' });
  const first = await sync(a);
  assert.deepEqual([first.sent, first.received, first.removed], [0, 2, 0]);
  assert.deepEqual(names(a), ['API rules', 'Khoa style', 'Tasks: Spec Kit', 'Tasks: Superpowers plan']);
  assert.deepEqual(a.squad.memory.read().map(item => item.text).sort(), ['Node 24 only.', 'Use pnpm, not npm.']);
  assert.equal((await sync(a)).summary, 'In step with the operations web');

  // Linh changes the document and a skill; Khoa deletes a skill and a note. Each change reaches the other machine.
  await a.squad.artifacts.save({ name: 'Design', kind: 'markdown', description: 'The design', content: '# Design v2' }, 'Linh');
  const rules = a.squad.customizations.read().skills.find(item => item.name === 'API rules');
  await a.squad.customizations.saveSkill({ ...rules, instructions: 'Use problem+json. Paginate with cursors.' });
  await sync(a);
  await b.squad.customizations.removeSkill(b.squad.customizations.read().skills.find(item => item.name === 'Khoa style').id);
  await b.squad.memory.remove(b.squad.memory.read().find(item => item.text === 'Node 24 only.').id);
  const second = await sync(b);
  assert.deepEqual([second.sent, second.received, second.removed], [0, 2, 2]);
  assert.equal((await b.squad.artifacts.read('Design')).content, '# Design v2');
  assert.match(b.squad.customizations.read().skills.find(item => item.name === 'API rules').instructions, /cursors/);
  const third = await sync(a);
  assert.deepEqual([third.sent, third.received, third.removed], [0, 0, 2]);
  assert.deepEqual(names(a), ['API rules', 'Tasks: Spec Kit', 'Tasks: Superpowers plan']);
  assert.deepEqual(a.squad.memory.read().map(item => item.text), ['Use pnpm, not npm.']);

  // Both change the same skill: each keeps their own, and the one who syncs second also gets the other's as a copy that is off.
  const edit = async (one, text) => one.squad.customizations.saveSkill({ ...one.squad.customizations.read().skills.find(item => item.name === 'API rules'), instructions: text });
  await edit(a, 'Linh says.');
  await edit(b, 'Khoa says.');
  await sync(a);
  const clash = await sync(b);
  assert.equal(clash.conflicts, 1);
  assert.match(clash.summary, /1 skill conflict kept as “\(sync copy\)”/);
  assert.deepEqual(b.squad.customizations.read().skills.filter(item => /API rules/.test(item.name)).map(item => [item.name, item.instructions, item.enabled]),
    [['API rules', 'Khoa says.', true], ['API rules (sync copy)', 'Linh says.', false]]);
  assert.ok(!(await shelf()).skills.some(item => /sync copy/.test(item.name)), 'the copy stays on that machine');
  await sync(a);
  assert.equal(a.squad.customizations.read().skills.find(item => item.name === 'API rules').instructions, 'Khoa says.');

  // A server that lost its library is filled again from the machines; nothing is deleted on them.
  const count = names(a).length;
  const send = body => fetch(`${a.settings['xdevAi.observe.url']}/api/machine/library`, { method: 'POST', headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const all = await shelf();
  await send({ v: 1, project: { id: all.id, name: all.name }, skills: { remove: all.skills.map(item => item.name) }, memory: { remove: all.memory.map(item => item.id) }, artifacts: { remove: all.artifacts.map(item => item.name) } });
  assert.equal((await shelf()).skills.length, 0);
  const refill = await sync(a);
  assert.equal(refill.removed, 0);
  assert.equal(names(a).length, count);
  assert.equal((await shelf()).skills.length, count);
  assert.equal((await shelf()).artifacts.length, 1);
});

test('what the workspace shares comes down on a machine of any project, and the status names the workspace', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine } = await site(t);
  const a = await machine('linh');
  const rules = { name: 'Conventions', kind: 'markdown', description: 'For every project', content: '# Rules' };
  assert.equal((await page('/api/library/shared', { document: rules })).ok, true);
  // A note of the project, so that the library is never empty: a machine reads an empty one as a server that lost it.
  await a.squad.memory.add(['Use pnpm, not npm.'], 'You');

  await a.connect();
  assert.match(a.asked.find(item => item.kind === 'warning').detail, /signs this machine in as LINH, machine “linh-pc”, into workspace “Workspace”/);
  assert.equal((await a.as(() => a.squad.observe.status())).workspace, 'Workspace');
  const copy = await a.squad.artifacts.read('Conventions');
  assert.deepEqual([copy.content, copy.description, copy.author], ['# Rules', 'For every project', 'Admin']);
  const sync = () => a.as(() => a.squad.observe.syncLibrary());
  const shelves = async () => (({ projects, shared }) => [projects[0].artifacts.map(item => item.name), shared.artifacts.map(item => [item.name, item.version])])(await page('/api/library'));
  assert.equal((await sync()).summary, 'In step with the operations web');
  assert.deepEqual(await shelves(), [[], [['Conventions', 1]]], 'a shared document is not sent back up as the project’s own');

  // Changed on the machine, it becomes the project's own copy; the one the workspace shares stays as it was.
  await a.squad.artifacts.save({ ...rules, content: '# Ours' }, 'Linh');
  assert.equal((await sync()).sent, 1);
  assert.deepEqual(await shelves(), [['Conventions'], [['Conventions', 1]]]);
  assert.equal((await sync()).summary, 'In step with the operations web');

  // Deleted on the machine, the project's copy goes and the shared one comes back.
  await a.squad.artifacts.remove('Conventions');
  await sync();
  await sync();
  assert.equal((await a.squad.artifacts.read('Conventions')).content, '# Rules');
  assert.deepEqual(await shelves(), [[], [['Conventions', 1]]]);

  // Taken back on the web, it leaves the machine.
  assert.equal((await page('/api/library/shared', { remove: { kind: 'artifact', key: 'Conventions' } })).ok, true);
  assert.equal((await sync()).removed, 1);
  assert.deepEqual((await a.squad.artifacts.list()).map(item => item.name), []);
});

test('the list of the knowledge repository goes up with the library; the newer commit is kept and an older clone is told', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine } = await site(t);
  const a = await machine('linh'), b = await machine('khoa');
  const older = 'a'.repeat(40), newer = 'b'.repeat(40);
  const index = (head, recent, titles) => ({ index: {
    remote: 'https://gitlab.example.com/team/kb', branch: 'main', head, headDate: head === newer ? '2026-12-09T10:00:00+07:00' : '2026-12-01T10:00:00+07:00', recent, entry: 'AGENTS.md', total: titles.length,
    entries: titles.map((title, at) => ({ path: at ? `handbook/doc-${at}.md` : 'AGENTS.md', title, size: 10 + at, hash: `${at}abcdef0`, commit: head.slice(0, 12), date: '2026-12-01T10:00:00+07:00' }))
  } });
  for (const each of [a, b]) await each.squad.memory.add([`Note of ${each.name}`], 'You');

  // Without a knowledge repository nothing is sent and the status says nothing about one.
  await a.connect();
  assert.equal((await a.as(() => a.squad.observe.status())).knowledge, undefined);
  assert.equal((await page('/api/library')).knowledge, undefined);

  // Linh's clone is at the newer commit.
  a.knowledge = index(newer, [newer, older], ['Rules', 'Git']);
  const sync = who => who.as(() => who.squad.observe.syncLibrary());
  await sync(a);
  const first = (await a.as(() => a.squad.observe.status())).knowledge;
  assert.deepEqual([first.head, first.documents, first.state], [newer, 2, 'The web shows this list.']);
  let shown = (await page('/api/library')).knowledge;
  assert.deepEqual([shown.head, shown.entries.map(item => item.title), shown.entry, shown.remote, shown.by], [newer, ['Rules', 'Git'], 'AGENTS.md', 'https://gitlab.example.com/team/kb', 'LINH']);
  assert.deepEqual(shown.machines.map(item => [item.label, item.state]), [['linh-pc', 'current']]);
  assert.equal(shown.recent, undefined, 'the page is not sent the list of commits');

  // Khoa's clone is behind: his list does not turn the page back, and he is told.
  b.knowledge = index(older, [older], ['Rules, as they were']);
  await b.connect();
  await sync(b);
  const behind = (await b.as(() => b.squad.observe.status())).knowledge;
  assert.deepEqual([behind.head, behind.state], [older, 'The web keeps the list of a newer commit; this clone is behind.']);
  shown = (await page('/api/library')).knowledge;
  assert.deepEqual([shown.head, shown.entries.map(item => item.title)], [newer, ['Rules', 'Git']]);
  assert.deepEqual(shown.machines.map(item => [item.label, item.head, item.state]).sort(), [['khoa-pc', older, 'behind'], ['linh-pc', newer, 'current']]);

  // An unchanged list is not sent again at once; a changed one is.
  const sentAt = (await a.as(() => a.squad.observe.status())).knowledge.sentAt;
  await sync(a);
  assert.equal((await a.as(() => a.squad.observe.status())).knowledge.sentAt, sentAt);
  a.knowledge = index(newer, [newer, older], ['Rules', 'Git conventions']);
  await sync(a);
  assert.deepEqual((await page('/api/library')).knowledge.entries.map(item => item.title), ['Rules', 'Git conventions']);

  // Reading the repository fails: the library still syncs, the status says why no list went up, and the web keeps the list it has.
  await a.squad.memory.add(['Note made while the repository cannot be read'], 'You');
  a.knowledge = () => { throw new Error('fatal: not a repository'); };
  const failed = await sync(a);
  assert.equal(typeof failed.summary, 'string');
  assert.equal(failed.sent, 1, 'the note went up');
  const status = await a.as(() => a.squad.observe.status());
  assert.equal(status.library.error, undefined);
  assert.deepEqual(status.knowledge, { error: 'The knowledge repository could not be read: fatal: not a repository' });
  assert.deepEqual((await page('/api/library')).knowledge.entries.map(item => item.title), ['Rules', 'Git conventions']);

  // No repository is chosen any more: the status says nothing about one.
  a.knowledge = undefined;
  assert.equal(typeof (await sync(a)).summary, 'string');
  assert.equal((await a.as(() => a.squad.observe.status())).knowledge, undefined);
});

/** A machine whose Squad has a plan that waits, a run that waits for its next step, and a finished run that nothing checked. */
function approvable(a) {
  const { guardDelivery } = require('../dist/run-check.js');
  const calls = [];
  a.squad.runs = [
    run('run-1', 'Add /healthz', { steps: [
      { role: 'Implement', profile: 'a', brief: 'private brief', status: 'done', tests: '5 passed' },
      { role: 'Review', profile: 'b', brief: 'Review the change. private brief', status: 'pending', model: 'sonnet' }
    ] }),
    run('run-2', 'Ship the probe', {
      status: 'done', finished: Date.now() - 5000, steps: [{ role: 'Implement', profile: 'a', brief: 'private brief', status: 'done', tests: '' }],
      trees: [{ target: '.', repo: a.folder, path: join(a.folder, 'wt'), base: 'b0', branch: 'xdev/squad/run-2', commit: 'c2', files: 3 }]
    })
  ];
  a.squad.currentStep = record => record.steps.findIndex(step => step.status !== 'done' && step.status !== 'skipped');
  a.squad.approver = 'human';
  a.squad.plan = { id: 'plan-1', jobs: [{ role: 'Implement', brief: 'Add the endpoint. private brief', profile: 'a', kind: 'claude', repo: '.', model: 'opus' }], preflight: [] };
  a.squad.approve = async (id, _signal, approver, _repo, origin) => {
    if (a.squad.plan?.id !== id) throw new Error('This plan is no longer available.');
    calls.push(['approve', id, approver, origin]);
    a.squad.plan = undefined;
    a.squad.runs.push(run('run-3', 'Add the endpoint', { steps: [{ role: 'Implement', profile: 'a', brief: 'private brief', status: 'pending' }] }));
    return { finished: Promise.resolve([{ author: 'Squad', text: 'Plan approved.' }]) };
  };
  // A step that starts keeps its state here, so its offer stays as it was.
  a.squad.runStep = async id => { calls.push(['runStep', id]); return { finished: new Promise(() => {}) }; };
  a.squad.approveStage = async (...args) => { calls.push(['approveStage', ...args]); };
  const record = runId => a.squad.runs.find(item => item.id === runId);
  // The guard of VS Code, recording to this machine's audit log and saving the override on the run.
  const guard = runId => ({
    source: 'web', record: (...entry) => a.audited.push(entry),
    override: async action => { record(runId).override = { time: Date.now(), reasons: ['No verify command ran on this run.'], action, actions: [action] }; }
  });
  a.squad.delivery.web = {
    merge: async (runId, by) => guardDelivery({ title: 'Merge?', detail: '', label: 'Merge', apply: async () => {
      calls.push(['merge', runId, by]);
      record(runId).trees[0].merged = Date.now();
      return { summary: 'Merged xdev/squad/run-2 into main.', links: [] };
    } }, () => record(runId), 'merge', guard(runId)),
    push: async (runId, options, by) => guardDelivery({ title: 'Push?', detail: '', label: 'Push', apply: async () => {
      calls.push(['push', runId, options, by]);
      return { summary: 'Pushed.', links: [] };
    } }, () => record(runId), 'push', guard(runId)),
    deploy: async () => 'Nothing to deploy yet.',
    pushTarget: async () => ({ target: 'main', title: 'Ship the probe' }),
    deployTargets: () => []
  };
  return calls;
}

test('a yes on the web is carried out once by the machine that offered it, as its button in VS Code would, and anything else is refused', { timeout: 120_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine, person, answerWith } = await site(t);
  const a = await machine('linh');
  const calls = approvable(a);
  await a.connect(['approvals', 'plan', 'step', 'stage', 'merge']);
  const consent = a.asked.find(item => item.kind === 'warning').detail;
  assert.ok(consent.includes('People who may approve on that site can then start work on this computer, and, for the kinds you add, merge, push with your git sign-in, and ask for a deploy. So can someone who takes over that site.'));
  assert.match(consent, /Allowed here: plan, step, stage, merge\./);
  assert.deepEqual([a.settings['xdevAi.observe.approvals'], a.settings['xdevAi.observe.approvalKinds']], [true, ['plan', 'step', 'stage', 'merge']]);
  const status = (await a.as(() => a.squad.observe.status())).approvals;
  assert.deepEqual([status.on, status.kinds, status.asksEverySeconds], [true, ['plan', 'step', 'stage', 'merge'], 3]);

  const linh = await person('linh');
  const offers = async () => (await linh('/api/state')).data.offers;
  const shown = await offers();
  assert.deepEqual(shown.map(offer => offer.kind), ['plan', 'step', 'merge'], 'no push: it was not added on this computer');
  assert.ok(!JSON.stringify(shown).includes('private'), 'a brief stays on the machine');
  assert.deepEqual((await page('/api/state')).offers.map(offer => offer.kind), ['plan', 'step'], 'an admin approves a plan or a step of another person\'s machine, and merges nothing');

  /** Looks again, as the window does every second, until `check` holds. */
  const until = async (check, what) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      current = a;
      t.mock.timers.tick(1_000);
      await wait(15);
      const value = await check();
      if (value) return value;
    }
    assert.fail(`Waited in vain for ${what}.`);
  };
  /** Hands the machine these decisions once, as a server that was taken over could. */
  let handOut;
  answerWith((request, response) => {
    if (!handOut || !request.url.startsWith('/api/machine/decisions')) return false;
    const decisions = handOut;
    handOut = undefined;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ok: true, decisions, next: 3 }));
    return true;
  });
  const decision = (id, offer, extra = {}) => ({ id: id.repeat(16), offer: offer.id, kind: offer.kind, seal: offer.seal, unchecked: false, by: 'LINH', user: 'linh', age: 1000, ...extra });
  const refusal = async (id, what) => {
    const entry = await until(() => a.audited.findLast(item => item[1].startsWith('web_') && item[3].decision === id), what);
    assert.deepEqual(entry.slice(0, 3), ['web', entry[1], false]);
    return entry[3].refused;
  };

  // An offer this machine never made: nothing is done, and the person at the computer is told.
  handOut = [{ ...decision('f', { id: 'e'.repeat(16), kind: 'plan', seal: 'e'.repeat(64) }), by: 'Mallory', user: 'mallory' }];
  assert.equal(await refusal('f'.repeat(16), 'the refusal of a forged yes'), 'This computer did not offer this.');
  assert.match(a.asked.find(item => item.kind === 'warning' && /Mallory/.test(item.message)).message, /not carried out: This computer did not offer this/);
  assert.deepEqual(calls, []);

  // The owner approves the plan on the web: the machine approves it as Approve in VS Code does, says so, and the site shows done.
  const plan = shown.find(offer => offer.kind === 'plan');
  const yes = await linh('/api/decide', { offer: plan.id, seal: plan.seal });
  assert.equal(yes.status, 200);
  await until(() => calls.some(call => call[0] === 'approve'), 'the plan approved');
  assert.deepEqual(calls, [['approve', 'plan-1', 'human', { from: 'web', by: 'web: LINH' }]], 'the gate names the person on the web, not git on this computer');
  assert.ok(a.squad.runs.some(item => item.id === 'run-3'), 'the run exists on the machine');
  assert.ok(a.asked.some(item => item.kind === 'information' && /^Approved on the operations web by LINH: the plan “1 task”\. Its run is ready/.test(item.message)));
  const approved = a.audited.find(item => item[1] === 'web_plan' && item[2]);
  assert.deepEqual([approved[0], approved[3].by, approved[3].user, approved[3].planId, approved[3].decision], ['web', 'LINH', 'linh', 'plan-1', yes.data.decision.id]);
  const done = await until(async () => (await linh('/api/state')).data.decisions.find(item => item.id === yes.data.decision.id && item.state === 'done'), 'the site to show done');
  assert.match(done.result.message, /ready on the Squad Board/);

  // A plan replaced after the person read it: the seal does not fit, and nothing is done.
  a.squad.plan = { id: 'plan-2', jobs: [{ role: 'Implement', brief: 'Add a probe.', profile: 'a', kind: 'claude', repo: '.' }], preflight: [] };
  await a.as(() => a.squad.observe.push());
  const second = (await offers()).find(offer => offer.kind === 'plan');
  assert.equal(second.plan, 'plan-2');
  a.squad.plan.jobs[0].brief = 'Delete the database.';
  const stale = await linh('/api/decide', { offer: second.id, seal: second.seal });
  assert.equal(stale.status, 200, 'the server has not heard of the change yet');
  assert.equal(await refusal(stale.data.decision.id, 'the refusal of a replaced plan'), 'What was approved changed on this computer after it was shown. Nothing was done.');
  assert.equal(calls.filter(call => call[0] === 'approve').length, 1);
  await until(async () => (await linh('/api/state')).data.decisions.find(item => item.id === stale.data.decision.id)?.state === 'refused', 'the site to show the refusal');

  // The next step: started once. The same yes handed over again, and one older than ten minutes, do nothing.
  const step = (await offers()).find(offer => offer.kind === 'step');
  const started = await linh('/api/decide', { offer: step.id, seal: step.seal });
  await until(async () => (await linh('/api/state')).data.decisions.find(item => item.id === started.data.decision.id)?.state === 'done', 'the step started');
  assert.deepEqual(calls.filter(call => call[0] === 'runStep'), [['runStep', 'run-1']]);
  handOut = [{ ...decision('0', step), id: started.data.decision.id }];
  await until(() => a.audited.filter(item => item[3]?.decision === started.data.decision.id).length === 2, 'the refusal of a repeat');
  assert.equal(a.audited.findLast(item => item[3]?.decision === started.data.decision.id)[3].refused, 'This yes was carried out before.');
  handOut = [decision('a', step, { age: 600_001 })];
  assert.equal(await refusal('a'.repeat(16), 'the refusal of an old yes'), 'The yes is older than ten minutes. Nothing was done.');
  assert.equal(calls.filter(call => call[0] === 'runStep').length, 1);

  // A merge of a run that nothing checked needs the person to go ahead anyway, on the site and on the machine.
  const merge = (await offers()).find(offer => offer.kind === 'merge');
  assert.deepEqual([merge.unchecked, merge.check.state], [true, 'unchecked']);
  assert.equal((await linh('/api/decide', { offer: merge.id, seal: merge.seal })).status, 400);
  handOut = [decision('b', merge)];
  assert.equal(await refusal('b'.repeat(16), 'the refusal of a merge without the go-ahead'), 'This run is not checked, and the yes did not say to go ahead anyway.');
  // A kind taken out of xdevAi.observe.approvalKinds: no more offers of it, and a yes that waits is not carried out.
  a.settings['xdevAi.observe.approvalKinds'] = ['plan', 'step', 'stage'];
  handOut = [decision('c', merge, { unchecked: true })];
  assert.equal(await refusal('c'.repeat(16), 'the refusal of a kind that is off'), 'This computer does not take a yes for “merge” from the web.');
  await until(async () => !(await offers()).some(offer => offer.kind === 'merge'), 'no merge offered');
  assert.ok(!calls.some(call => call[0] === 'merge'));

  a.settings['xdevAi.observe.approvalKinds'] = ['plan', 'step', 'stage', 'merge'];
  const back = await until(async () => (await offers()).find(offer => offer.kind === 'merge'), 'the merge offered again');
  const merging = await linh('/api/decide', { offer: back.id, seal: back.seal, unchecked: true });
  assert.equal(merging.status, 200);
  await until(() => calls.some(call => call[0] === 'merge'), 'the merge');
  assert.deepEqual(calls.find(call => call[0] === 'merge'), ['merge', 'run-2', 'LINH'], 'the merge is told who said yes on the web');
  assert.deepEqual(a.squad.runs.find(item => item.id === 'run-2').override.actions, ['merge'], 'the run is recorded as overridden, as in VS Code');
  assert.ok(a.audited.some(item => item[0] === 'web' && item[1] === 'squad_merge_unchecked' && item[2] === true));
  assert.equal(a.audited.find(item => item[1] === 'web_merge' && item[2])[3].unchecked, true);
  await until(async () => !(await offers()).some(offer => offer.kind === 'merge'), 'a merged run offered no more');

  // Approvals turned off: nothing is offered.
  a.settings['xdevAi.observe.approvals'] = false;
  await until(async () => (await offers()).length === 0, 'no offers');
  assert.deepEqual((await a.as(() => a.squad.observe.status())).approvals, { on: false, kinds: [] });

  // An operations web from before approvals has no decisions: the machine keeps sending, and asks again ten minutes later.
  a.settings['xdevAi.observe.approvals'] = true;
  let asked = 0;
  answerWith((request, response) => {
    if (!request.url.startsWith('/api/machine/decisions')) return false;
    asked++;
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'Not found.' }));
    return true;
  });
  await until(() => asked === 1, 'the first ask');
  for (let look = 0; look < 10; look++) {
    t.mock.timers.tick(1_000);
    await wait(10);
  }
  assert.equal(asked, 1);
  assert.equal((await a.as(() => a.squad.observe.push())).lastError, undefined);
});

test('approvals turned on in the settings, but not agreed to on this computer, offer nothing', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { machine, person } = await site(t);
  const b = await machine('khoa');
  approvable(b);
  await b.connect(['activity']);
  Object.assign(b.settings, { 'xdevAi.observe.approvals': true, 'xdevAi.observe.approvalKinds': ['plan', 'step', 'stage', 'merge', 'push', 'deploy'] });
  const status = await b.as(() => b.squad.observe.status());
  assert.deepEqual(status.approvals, { on: false, kinds: [] });
  assert.deepEqual(status.notAgreed, ['xdevAi.observe.approvals']);
  await b.as(() => b.squad.observe.push());
  assert.deepEqual((await (await person('khoa'))('/api/state')).data.offers, []);
});

test('a server that does not take the knowledge list, or fails on it, does not fail the library sync; the status says what it answered', { timeout: 60_000 }, async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { page, machine, answerWith } = await site(t);
  const a = await machine('linh');
  const head = 'c'.repeat(40);
  a.knowledge = { index: {
    remote: 'https://gitlab.example.com/team/kb', branch: 'main', head, headDate: '2026-12-09T10:00:00+07:00', recent: [head], entry: 'AGENTS.md', total: 1,
    entries: [{ path: 'AGENTS.md', title: 'Rules', size: 10, hash: '0abcdef0', commit: head.slice(0, 12), date: '2026-12-09T10:00:00+07:00' }]
  } };
  const asked = [];
  /** Answers the knowledge list as another server would; everything else goes to the real one. */
  const answer = (status, body) => answerWith((request, response) => {
    if (request.url !== '/api/machine/knowledge') return false;
    asked.push(status);
    request.resume();
    response.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/html' : 'application/json' });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
    return true;
  });
  const sync = () => a.as(() => a.squad.observe.syncLibrary());
  const status = () => a.as(() => a.squad.observe.status());

  // An operations web from before the knowledge list: it has no such address.
  answer(404, { error: 'Not found' });
  await a.connect();
  await a.squad.memory.add(['Note of linh'], 'You');
  const first = await sync();
  assert.equal(typeof first.summary, 'string');
  assert.equal(first.sent, 1, 'the note went up');
  assert.ok(asked.includes(404), 'the list was offered');
  let now = await status();
  assert.equal(now.library.error, undefined);
  assert.equal(now.library.summary, first.summary);
  assert.deepEqual([now.knowledge.head, now.knowledge.documents, now.knowledge.error, now.knowledge.state], [head, 1, 'This operations web does not take a knowledge list yet. Update the server.', undefined]);
  assert.match(now.knowledge.sentAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal((await page('/api/library')).projects[0].memory.length, 1, 'the web has the note');
  assert.equal((await page('/api/library')).knowledge, undefined);

  // A server that fails on it: its own words, with or without a reason it can read.
  asked.length = 0;
  answer(500, { error: 'disk is full' });
  await a.squad.memory.add(['Second note'], 'You');
  const second = await sync();
  assert.deepEqual([typeof second.summary, second.sent, asked], ['string', 1, [500]]);
  now = await status();
  assert.deepEqual([now.library.error, now.knowledge.head, now.knowledge.error, now.knowledge.state], [undefined, head, 'The operations web answered 500: disk is full', undefined]);
  answer(500, '<html>Bad gateway</html>');
  assert.equal(typeof (await sync()).summary, 'string');
  now = await status();
  assert.deepEqual([now.library.error, now.knowledge.error], [undefined, 'The operations web answered 500']);

  // A list that was not taken is offered again at the next sync, and then shown.
  answerWith(undefined);
  assert.equal(typeof (await sync()).summary, 'string');
  now = await status();
  assert.deepEqual([now.knowledge.head, now.knowledge.error, now.knowledge.state], [head, undefined, 'The web shows this list.']);
  assert.deepEqual((await page('/api/library')).knowledge.entries.map(item => item.title), ['Rules']);
});

test('the operations web works out the same figures of each change from what a machine sends as xdev_workflow_metrics does from its runs', { timeout: 60_000 }, async t => {
  const { changeFigures } = require('../dist/value.js');
  const { page, machine } = await site(t);
  const a = await machine('linh');
  const now = Date.now(), hour = 3_600_000, minute = 60_000;
  const step = (minutes, attempts, costUsd, extra = {}) => ({
    role: 'Implement', profile: 'a', brief: 'private brief', status: 'done', tests: '12 passed', model: 'opus', effort: 'high', ms: minutes * minute, attempts, costUsd, tokens: 100, ...extra
  });
  const tree = (extra = {}) => ({ target: '.', branch: 'xdev/squad/x', commit: 'c0ffee', ...extra });
  const passed = ended => ({ started: ended + minute, time: ended + 2 * minute, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 1, output: '' }] });
  const done = (id, started, finished, steps, extra = {}) => ({
    id, request: 'r', prompt: `Prompt of ${id}`, time: now - started * hour, finished: now - finished * hour, status: 'done', sessions: [],
    costUsd: steps.reduce((sum, item) => sum + item.costUsd, 0), steps: steps.map(item => ({ ...item, ended: now - finished * hour })), ...extra
  });
  // A workflow with two runs, three tasks of one plan, a run pushed unchecked, a run pushed before its last commit,
  // a run that still works, and a run that only wrote text.
  const runs = [
    done('a1', 8, 6, [step(30, 2, 1.2), step(10, 1, 0.3, { role: 'Review' })], { costUsd: 1.75, trees: [tree({ pushed: { time: now - 5 * hour, url: 'https://git.example.com/mr/1' } })], verify: passed(now - 6 * hour) }),
    done('a2', 7, 4, [step(50, 1, 2)], { costUsd: 1.5, trees: [tree({ merged: now - 3 * hour })], verify: passed(now - 4 * hour) }),
    done('b1', 30, 28, [step(20, 1, 0.4)], { title: 'Task one', batch: 'plan-9', trees: [tree({ pushed: { time: now - 27 * hour } })], verify: passed(now - 28 * hour) }),
    done('b2', 30, 29, [step(45, 3, 0.9)], { title: 'Task two', batch: 'plan-9', trees: [tree({ pushed: { time: now - 26 * hour } })] }),
    done('b3', 30, 29, [step(5, 1, 0.1)], { title: 'Task three', batch: 'plan-9', combinedInto: 'b1', trees: [tree()] }),
    done('c1', 2, 1, [step(15, 1, 0, { tokens: 5000 })], {
      trees: [tree({ pushed: { time: now - 30 * minute } })], override: { time: now - 31 * minute, action: 'push', state: 'unchecked', reasons: ['No verify command ran on this run.'] }
    }),
    done('l1', 4, 2, [step(10, 1, 0.2)], { trees: [tree({ pushed: { time: now - 3 * hour, url: 'https://git.example.com/mr/2' } })], verify: passed(now - 2 * hour) }),
    { id: 'd1', request: 'r', prompt: 'Still working', time: now - 20 * minute, status: 'active', sessions: [], costUsd: 0, steps: [step(0, 1, 0, { status: 'running', tokens: 0 })], trees: [tree()] },
    done('e1', 50, 49, [step(3, 1, 0.05)])
  ];
  const workflow = { id: 'wf-1', brief: 'Readiness probe', approved: [], version: 2, time: now - 10 * hour, runs: ['a1', 'a2', 'gone'] };
  a.squad.runs = runs;
  a.squad.snapshot = () => ({ runs, busyRuns: [], workflow, plan: undefined });
  await a.connect([]);

  const fields = ['kind', 'id', 'runs', 'requestedAt', 'requestedFrom', 'deliveredAt', 'leadMs', 'workerMs', 'waitMs', 'costUsd', 'costMissing', 'tries', 'steps', 'check', 'counted', 'reason'];
  const measured = rows => Object.fromEntries(rows.map(row => [row.id, Object.fromEntries(fields.map(field => [field, row[field]]))]));
  const here = changeFigures(runs, workflow), web = (await page('/api/value?days=30')).rows;
  assert.deepEqual(here.map(row => [row.id, row.reason]), [['d1', 'active'], ['c1', 'overridden'], ['l1', 'unknownDelivery'], ['wf-1', null], ['b1', 'unchecked'], ['e1', 'notDelivered']]);
  assert.deepEqual(measured(web), measured(here));
  assert.deepEqual(web.map(row => row.id), here.map(row => row.id), 'in the same order');
  const flow = web.find(row => row.id === 'wf-1');
  assert.deepEqual([flow.leadMs, flow.workerMs, flow.waitMs, flow.costUsd, flow.tries], [7 * hour, 50 * minute, 7 * hour - 50 * minute, 3.75, 4]);
});

test('with stage documents on, the evidence file goes beside the report as the document Evidence; with them off, it is not built or sent', { timeout: 60_000 }, async t => {
  const { page, machine } = await site(t);
  const workflow = { id: 'wf-1', brief: 'Readiness probe', approved: ['REQ-1: health'], version: 2, time: Date.now() - 60_000 };
  const evidence = '# Evidence file · Draft: not released\n\nSHA-256 of the JSON form: `abc`\n';
  const withWorkflow = member => {
    member.built = 0;
    member.squad.snapshot = () => ({ runs: [], busyRuns: [], workflow, plan: undefined });
    member.squad.evidenceFile = () => { member.built++; return { markdown: evidence, json: '{}\n', sha256: 'abc' }; };
  };
  const a = await machine('linh');
  withWorkflow(a);
  await a.connect(['documents']);
  const b = await machine('minh');
  withWorkflow(b);
  await b.connect(['activity']);

  const state = await page('/api/state');
  // The web keeps a workflow per member who sent it.
  const kept = member => state.workflows.find(item => item.id === 'wf-1' && item.m === member.name);
  const sent = kept(a);
  assert.deepEqual(sent.docs.map(doc => doc.name).sort(), ['Evidence', 'Report', 'Requirements']);
  assert.equal((await page(`/api/document?workflow=${encodeURIComponent(sent.key)}&name=Evidence`)).text, evidence);
  assert.ok(a.built > 0);
  assert.deepEqual(kept(b).docs, [], 'documents off: no document');
  assert.equal(b.built, 0, 'documents off: the file is not even built');
});
