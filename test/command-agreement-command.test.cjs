const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

/** One VS Code for every window of this file: `current` is the window a test works in. */
let current;
const vscode = {
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  workspace: {
    get isTrusted() { return current.trusted; },
    get workspaceFolders() { return current.folders; },
    get workspaceFile() { return undefined; },
    getConfiguration: (section, scope) => {
      const window = current;
      return {
        // VS Code joins an object setting of the user and the workspace key by key; the workspace wins.
        get: key => window.effective(`${section}.${key}`),
        inspect: key => {
          const name = `${section}.${key}`;
          return { globalValue: window.user[name], workspaceValue: window.workspace[name], workspaceFolderValue: scope ? window.folder[name] : undefined };
        }
      };
    },
    onDidChangeConfiguration: listener => { current.listeners.push(listener); return { dispose() {} }; },
    onDidChangeWorkspaceFolders: listener => { current.folderListeners.push(listener); return { dispose() {} }; },
    onDidGrantWorkspaceTrust: listener => { current.trustListeners.push(listener); return { dispose() {} }; }
  },
  window: {
    showWarningMessage: async (message, ...rest) => {
      const window = current;
      const options = typeof rest[0] === 'object' ? rest.shift() : undefined;
      window.said.push({ kind: 'warning', message, detail: options?.detail, modal: options?.modal === true, buttons: rest });
      return options?.modal ? window.answer(message, rest, options.detail) : window.press?.(message, rest);
    },
    showInformationMessage: async message => { current.said.push({ kind: 'information', message }); return undefined; },
    showErrorMessage: async message => { current.said.push({ kind: 'error', message }); return undefined; }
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

const setting = 'xdevAi.squad.services';
const agreedKey = 'xdevAi.commands.agreed';
const secretKey = 'xdevAi.commands.hashKey';
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
const api = { start: 'docker compose -p xdev-${runId} up -d db', ready: 'docker compose -p xdev-${runId} exec -T db pg_isready', stop: 'docker compose -p xdev-${runId} rm -sf db', env: { DATABASE_URL: 'postgres://u:hunter2@db/app_${runId}' } };
const web = { start: 'npm run serve', env: { WEB_URL: 'http://localhost:4173/secret-path' } };
const values = /hunter2|secret-path|other-secret/;

/** A folder with two git repositories, api and web: the repositories of a one-folder workspace. */
function workspace(t) {
  const base = mkdtempSync(join(tmpdir(), 'xdev-command-agreement-'));
  t.after(() => { try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* the system clears its temporary folder */ } });
  for (const name of ['api', 'web']) {
    mkdirSync(join(base, name));
    sh(join(base, name), 'init', '--quiet');
  }
  return base;
}

/**
 * A window of VS Code with the agreement registered: its own user and workspace settings, workspace state, secret
 * storage, answers, and runs of Squad. `before` is what the window holds when xDev AI starts in it.
 */
function open(t, base, before = {}) {
  const window = {
    trusted: true, user: { ...before.user }, workspace: { ...before.workspace }, folder: {}, said: [], listeners: [], trustListeners: [], folderListeners: [],
    commands: new Map(), audited: [], stored: new Map(Object.entries(before.stored ?? {})), secrets: before.secrets ?? new Map(), runs: before.runs ?? [], forgot: 0,
    folders: [{ name: 'app', uri: { scheme: 'file', fsPath: base } }],
    answer: () => undefined,
    effective(name) {
      const user = window.user[name], own = window.workspace[name];
      // A list is not joined: the workspace's replaces the user's.
      return user && own && !Array.isArray(user) && !Array.isArray(own) ? { ...user, ...own } : own ?? user;
    },
    /** A change of the user or the workspace settings, as an edit of the file or a pull does it. */
    set(where, value, key = setting) {
      if (value === undefined) delete window[where][key];
      else window[where][key] = value;
      for (const listener of window.listeners) listener({ affectsConfiguration: name => key.startsWith(name) });
    },
    /** A folder added to the workspace, or removed from it, as the .code-workspace file or Add Folder does it. */
    addFolder(name, fsPath) {
      const added = { name, uri: { scheme: 'file', fsPath } };
      window.folders = [...window.folders, added];
      for (const listener of window.folderListeners) listener({ added: [added], removed: [] });
    },
    removeFolder(fsPath) {
      const removed = window.folders.filter(folder => folder.uri.fsPath === fsPath);
      window.folders = window.folders.filter(folder => folder.uri.fsPath !== fsPath);
      for (const listener of window.folderListeners) listener({ added: [], removed });
    },
    dialogs: () => window.said.filter(item => item.kind === 'warning' && item.modal),
    notes: () => window.said.filter(item => item.kind === 'warning' && !item.modal),
    agreed: () => window.stored.get(agreedKey)?.[setting] ?? {},
    review: () => window.commands.get('xdevAi.squad.reviewCommands')(),
    withdraw: () => window.commands.get('xdevAi.squad.withdrawCommands')(),
    state: async repo => (await window.serviceCommands()).agreement(repo)?.state,
    settled: () => window.warningsSettled()
  };
  current = window;
  // The module keeps the window's state and the key it loaded; each window gets its own.
  delete require.cache[require.resolve('../dist/command-agreement-command.js')];
  Object.assign(window, require('../dist/command-agreement-command.js'));
  const context = {
    subscriptions: [],
    workspaceState: { get: key => window.stored.get(key), update: async (key, value) => { value === undefined ? window.stored.delete(key) : window.stored.set(key, value); } },
    secrets: { get: async key => window.secrets.get(key), store: async (key, value) => { window.secrets.set(key, value); } }
  };
  window.squad = { snapshot: () => ({ runs: window.runs }), forgetSetup: () => { window.forgot++; } };
  window.registerCommandAgreement(context, window.squad, { record: (...entry) => { window.audited.push(entry); } });
  window.agreement = window.squad.commandAgreement;
  // A warning still being worked out would be said in the next test's window.
  t.after(async () => { await window.warningsSettled(); for (const item of context.subscriptions) item.dispose(); });
  return window;
}

test('the setting alone records nothing; one dialog per repository shows every command whole; Agree keeps that entry and closing keeps nothing', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const window = open(t, base, { workspace: { [setting]: { api, web } } });
  await window.settled();
  assert.equal(window.stored.get(agreedKey), undefined, 'nothing is agreed by the setting');
  assert.deepEqual([await window.state('api'), await window.state('web')], ['needed', 'needed']);
  // One warning at the start for both, with the button that opens the question.
  assert.equal(window.notes().length, 1);
  assert.match(window.notes()[0].message, /“api” come from the workspace settings and are not agreed to on this computer\. The service commands of “web” come/);
  assert.deepEqual(window.notes()[0].buttons, ['Review Workspace Commands']);
  assert.equal(window.dialogs().length, 0, 'nothing is asked by itself');

  // Closed: nothing is kept, and each repository was asked on its own.
  await window.review();
  assert.deepEqual(window.dialogs().map(item => item.message), ['Let xDev AI run the service commands of “api”?', 'Let xDev AI run the service commands of “web”?']);
  assert.equal(window.stored.get(agreedKey), undefined);
  const asked = window.dialogs()[0];
  assert.deepEqual(asked.buttons, ['Agree']);
  for (const line of [`start:  ${api.start}`, `ready:  ${api.ready}`, `stop:   ${api.stop}`, 'env:    DATABASE_URL', `folder: ${join(base, 'api')}`]) assert.ok(asked.detail.includes(line), `${line}\n${asked.detail}`);
  assert.match(asked.detail, /^They come from the workspace settings \(\.vscode\/settings\.json\), which the repository can carry\./);

  // Agree to the first only: the second is not agreed to by it.
  window.answer = (message, buttons) => message.includes('“api”') ? buttons[0] : undefined;
  await window.review();
  assert.deepEqual(Object.keys(window.agreed()), ['api']);
  assert.deepEqual([await window.state('api'), await window.state('web')], ['agreed', 'needed']);
  const kept = window.agreed().api;
  assert.deepEqual([kept.start, kept.ready, kept.stop, kept.root, Object.keys(kept.env)], [api.start, api.ready, api.stop, join(base, 'api'), ['DATABASE_URL']]);
  assert.deepEqual(window.audited.map(([source, action, ok, details]) => [source, action, ok, details.repo]), [['user', 'commands_agree', true, 'api']]);
  assert.deepEqual(window.audited[0][3].variables, ['DATABASE_URL']);
  assert.ok(window.forgot > 0, 'the kept findings of a pending plan are dropped');
  assert.doesNotMatch(JSON.stringify([[...window.stored], window.audited, window.said]), values);

  // A change of the second leaves the first agreed.
  window.set('workspace', { api, web: { ...web, start: 'npm run preview' } });
  await window.settled();
  assert.deepEqual([await window.state('api'), await window.state('web')], ['agreed', 'needed']);
});

test('a change of one character gives one warning and no second one; the question shows the old line under the new; a removed entry is forgotten', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const window = open(t, base, { workspace: { [setting]: { api } } });
  await window.settled();
  window.answer = (_message, buttons) => buttons[0];
  await window.review();
  await window.settled();
  const notes = window.notes().length;
  assert.equal(await window.state('api'), 'agreed');

  const changed = { ...api, start: api.start.replace('-d db', '-d dc') };
  window.set('workspace', { api: changed });
  await window.settled();
  assert.equal(window.notes().length, notes + 1);
  assert.match(window.notes().at(-1).message, /“api” changed since they were agreed to on this computer \(start\)\. No step can start there until you read and agree to them\./);
  // Further changes while it waits say nothing more.
  window.set('workspace', { api: { ...changed, ready: 'pg_isready' } });
  window.set('user', { other: { start: 'make x' } });
  await window.settled();
  assert.equal(window.notes().length, notes + 1);

  window.answer = () => undefined;
  await window.review();
  const detail = window.dialogs().at(-1).detail;
  assert.ok(detail.includes(`start:  ${changed.start}\n  was:  ${api.start}\n`), detail);
  assert.ok(detail.includes('ready:  pg_isready\n  was:  '), detail);
  assert.equal(await window.state('api'), 'changed');

  // Agreed again: no warning is said for it; a new change is said again.
  window.answer = (_message, buttons) => buttons[0];
  await window.review();
  await window.settled();
  window.set('workspace', { api });
  await window.settled();
  assert.equal(window.notes().length, notes + 2);

  // A removed entry is forgotten: back again with the same text, it asks again.
  window.set('workspace', {});
  await window.settled();
  assert.deepEqual(window.agreed(), {});
  window.set('workspace', { api: changed });
  await window.settled();
  assert.equal(await window.state('api'), 'needed');
});

test('a changed value of a variable asks again and is in no question, warning, audit entry or stored state; the key of the hashes is made once', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const window = open(t, base, { workspace: { [setting]: { api } } });
  await window.settled();
  window.answer = (_message, buttons) => buttons[0];
  await window.review();
  const key = window.secrets.get(secretKey);
  assert.equal(Buffer.from(key, 'base64').length, 32);
  const kept = window.agreed().api.env.DATABASE_URL;
  assert.match(kept, /^[A-Za-z0-9+/]+=*$/);

  window.set('workspace', { api: { ...api, env: { DATABASE_URL: 'postgres://u:other-secret@db/app' } } });
  await window.settled();
  assert.equal(await window.state('api'), 'changed');
  assert.match(window.notes().at(-1).message, /\(variables\)/);
  window.answer = () => undefined;
  await window.review();
  assert.ok(window.dialogs().at(-1).detail.includes('env:    DATABASE_URL (value changed)\n'), window.dialogs().at(-1).detail);
  assert.doesNotMatch(JSON.stringify([[...window.stored], window.audited, window.said]), values);

  // The next window of this workspace reads the same key and the same agreement: nothing is asked after a restart.
  window.set('workspace', { api });
  const again = open(t, base, { workspace: { [setting]: { api } }, stored: Object.fromEntries(window.stored), secrets: window.secrets });
  await again.settled();
  assert.equal(await again.state('api'), 'agreed');
  assert.equal(again.notes().length, 0);
  assert.equal(again.secrets.get(secretKey), key);
  // With the key lost, every value looks changed, and the person is asked again.
  const lost = open(t, base, { workspace: { [setting]: { api } }, stored: Object.fromEntries(window.stored) });
  await lost.settled();
  assert.equal(await lost.state('api'), 'changed');
});

test('an entry of the user settings runs without a question, also next to a workspace entry; moved to the workspace file it asks once', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const window = open(t, base, { user: { [setting]: { api } }, workspace: { [setting]: { web } } });
  await window.settled();
  assert.deepEqual([await window.state('api'), await window.state('web')], ['own', 'needed']);
  assert.equal(window.notes().length, 1);
  assert.doesNotMatch(window.notes()[0].message, /“api”/);
  window.answer = (message, buttons) => { assert.doesNotMatch(message, /“api”/, 'the own entry is not asked'); return buttons[0]; };
  await window.review();
  assert.deepEqual(Object.keys(window.agreed()), ['web']);

  // The same text, now from the workspace settings: asked once, then not again.
  window.set('user', undefined);
  window.set('workspace', { api, web });
  await window.settled();
  assert.equal(await window.state('api'), 'needed');
  assert.equal(window.notes().length, 2);
  window.answer = (_message, buttons) => buttons[0];
  await window.review();
  window.set('workspace', { web, api });
  await window.settled();
  assert.equal(await window.state('api'), 'agreed');
  assert.equal(window.notes().length, 2);
  // A folder's own settings count as the workspace too.
  const folder = open(t, base, { user: { [setting]: { api } } });
  folder.folder[setting] = { api };
  assert.equal(await folder.state('api'), 'needed');
});

test('withdrawing names the running services, those without a kept stop apart, clears the store and writes the audit entry; every entry is needed again', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  // The second run's service was started by an older xDev AI: no stop was kept for it.
  const runs = [{ services: [{ repo: 'api', started: 1, stop: 'docker compose rm -sf db' }, { repo: 'web', started: 1, stopped: 2 }] }, { services: [{ repo: 'api', started: 3 }] }];
  const window = open(t, base, { workspace: { [setting]: { api, web } }, runs });
  await window.settled();
  window.answer = (_message, buttons) => buttons[0];
  await window.review();
  assert.deepEqual(Object.keys(window.agreed()).sort(), ['api', 'web']);

  window.answer = () => undefined;
  await window.withdraw();
  const asked = window.dialogs().at(-1);
  assert.equal(asked.message, 'Withdraw the agreement to the commands of this workspace?');
  assert.match(asked.detail, /^Agreed to now on this computer: the service commands of “api”, the service commands of “web”\. /);
  assert.match(asked.detail, /Running now: the service of “api”\. Each keeps the stop command it was started with, which still runs/);
  assert.match(asked.detail, /\n\nRunning now, started by an earlier version of xDev AI that kept no stop command: the service of “api”\. After withdrawing, xDev AI cannot stop it until a person here agrees to its commands again; removing its run then asks to leave it running\.$/);
  assert.doesNotMatch(asked.detail, /service of “web”/, 'a stopped service is not running');
  assert.deepEqual(Object.keys(window.agreed()).sort(), ['api', 'web'], 'closing withdraws nothing');

  window.answer = (_message, buttons) => buttons[0];
  await window.withdraw();
  assert.equal(window.stored.get(agreedKey), undefined);
  assert.deepEqual([await window.state('api'), await window.state('web')], ['needed', 'needed']);
  assert.deepEqual(window.audited.map(([, action]) => action), ['commands_agree', 'commands_agree', 'commands_withdraw']);
  assert.deepEqual(window.audited.at(-1)[3].repos.sort(), ['api', 'web']);
  await window.settled();
  await window.withdraw();
  assert.match(window.said.at(-1).message, /No command is agreed to/);
});

test('for MCP: the text agreed to is read again before it is kept, and a written value is agreed only where it is in effect as shown', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const window = open(t, base, { workspace: { [setting]: { api } } });
  await window.settled();
  const [item] = await window.agreement.pending();
  assert.deepEqual([item.repo, item.key, item.state, item.title], ['api', 'api', 'needed', 'Let xDev AI run the service commands of “api”?']);
  assert.equal(window.stored.get(agreedKey), undefined, 'asking keeps nothing');
  // The entry changes while the question waits: nothing is kept.
  window.set('workspace', { api: { ...api, stop: 'docker compose down' } });
  assert.equal(await window.agreement.agree('services', 'api', item.terms, 'mcp'), false);
  assert.equal(window.stored.get(agreedKey), undefined);
  window.set('workspace', { api });
  assert.equal(await window.agreement.agree('checks', 'api', item.terms, 'mcp'), false, 'the terms of a service are no list');
  assert.equal(await window.agreement.agree('services', 'api', item.terms, 'mcp'), true);
  assert.deepEqual(window.audited.at(-1).slice(0, 3), ['mcp', 'commands_agree', true]);
  assert.deepEqual(await window.agreement.list(), [{ commands: 'services', repo: 'api', from: 'xdevAi.squad.services["api"]', key: 'api', state: 'agreed' }]);

  // xdev_settings_set wrote a value: only the entries now in effect as written are agreed.
  const written = { api, web };
  // The confirmation shows the folder of each repository, which is part of what is agreed to.
  const shown = await window.agreement.folders(setting, written);
  assert.deepEqual(shown.map(item => [item.repo, item.key, item.folder]).sort(), [['api', 'api', join(base, 'api')], ['web', 'web', join(base, 'web')]]);
  assert.deepEqual(await window.agreement.folders(setting, { elsewhere: web }), [], 'an entry of no repository here has no folder');
  assert.deepEqual(await window.agreement.folders('xdevAi.squad.workerAllowedCommands', ['npm test']), [], 'a setting nobody agrees to has none');
  window.set('workspace', { api, web: { ...web, start: 'npm run other' } });
  assert.deepEqual(await window.agreement.agreeWritten(setting, written, shown, 'mcp'), [], 'web is not in effect as it was shown');
  window.set('workspace', written);
  assert.deepEqual(await window.agreement.agreeWritten(setting, written, [], 'mcp'), [], 'no folder was shown');
  assert.deepEqual(await window.agreement.agreeWritten(setting, written, shown.map(item => ({ ...item, folder: join(base, 'other') })), 'mcp'), [], 'another folder was shown');
  assert.equal(await window.state('web'), 'needed');
  assert.deepEqual(await window.agreement.agreeWritten(setting, written, shown, 'mcp'), ['web']);
  assert.equal(await window.state('web'), 'agreed');
  // An own entry needs nothing, and a refused one is never agreed to.
  window.set('workspace', { web: { start: 'npm run serve', env: { PATH: '/x' } } });
  const refused = { web: { start: 'npm run serve', env: { PATH: '/x' } } };
  assert.deepEqual(await window.agreement.agreeWritten(setting, refused, await window.agreement.folders(setting, refused), 'mcp'), []);
  assert.deepEqual(await window.agreement.list(), [], 'a refused entry has no state');
});

test('one read is of one moment: an entry removed from the workspace file while the key loads is not read as the person\'s own', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  let release;
  const loading = new Promise(resolve => { release = resolve; });
  // The secret storage answers only when the test says so, as a slow keychain does at the first read of a window.
  const window = open(t, base, { workspace: { [setting]: { api } }, secrets: { get: () => loading, set: () => undefined } });
  const reading = window.serviceCommands();
  window.set('workspace', undefined);
  release(undefined);
  const now = await reading;
  assert.deepEqual(now.setting, {}, 'the setting is read after the key, with its levels');
  assert.equal(now.agreement('api'), undefined);
  await window.settled();
});

test('the fingerprint of an entry\'s variables holds no value, and changes with a value, not with a command', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const window = open(t, base, { workspace: { [setting]: { api } } });
  await window.settled();
  const first = (await window.serviceCommands()).variables('api');
  assert.match(first, /^[A-Za-z0-9+/]{43}=$/);
  window.set('workspace', { api: { ...api, stop: 'docker compose down' } });
  assert.equal((await window.serviceCommands()).variables('api'), first);
  window.set('workspace', { api: { ...api, env: { DATABASE_URL: 'postgres://u:other-secret@db/app' } } });
  assert.notEqual((await window.serviceCommands()).variables('api'), first);
  assert.equal((await window.serviceCommands()).variables('web'), undefined, 'no entry, no fingerprint');
  await window.settled();
});

const verify = 'xdevAi.sdlc.verifyCommands';
const allowed = 'xdevAi.squad.workerAllowedCommands';
const setup = 'xdevAi.squad.worktreeSetupCommands';

test('check commands from the workspace settings are asked per repository with the folder and every command; Agree keeps that list; a change asks again', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const window = open(t, base, { workspace: { [verify]: ['npm test'] } });
  await window.settled();
  // The workspace folder is checked by the Verify stage without a run, so it is asked too, with each repository.
  assert.deepEqual((await window.agreement.list()).map(item => [item.commands, item.repo, item.from, item.state]),
    [['checks', '.', verify, 'needed'], ['checks', 'api', verify, 'needed'], ['checks', 'web', verify, 'needed']]);
  assert.equal(window.notes().length, 1);
  assert.match(window.notes()[0].message, /^The check commands of the workspace folder come from the workspace settings and are not agreed to on this computer. The check commands of “api” come .* The checks of a run there fail until you read and agree to them.$/);
  assert.deepEqual(window.notes()[0].buttons, ['Review Workspace Commands']);
  // What the host runs, from one read: the list with its state and where it is written.
  assert.deepEqual(await window.commandList('checks', 'api'), { commands: ['npm test'], agreement: { state: 'needed' }, from: verify });
  assert.deepEqual(await window.commandList('setup', 'api'), { commands: [] });

  window.answer = (message, buttons) => message.includes('“api”') ? buttons[0] : undefined;
  await window.review();
  assert.deepEqual(window.dialogs().map(item => item.message), [
    'Let xDev AI run the check commands of the workspace folder?', 'Let xDev AI run the check commands of “api”?', 'Let xDev AI run the check commands of “web”?'
  ]);
  const asked = window.dialogs()[1].detail;
  assert.ok(asked.startsWith(`They come from ${verify} in the workspace settings (.vscode/settings.json), which the repository can carry.\n\nfolder: ${join(base, 'api')}\nrun:    npm test\n\n`), asked);
  assert.deepEqual(window.stored.get(agreedKey), { [verify]: { api: { root: join(base, 'api'), commands: ['npm test'] } } });
  assert.deepEqual(window.audited.at(-1), ['user', 'commands_agree', true, { setting: verify, repo: 'api', folder: join(base, 'api'), commands: ['npm test'] }]);
  assert.equal((await window.commandList('checks', 'api')).agreement.state, 'agreed');
  assert.equal((await window.commandList('checks', 'web')).agreement.state, 'needed', 'one repository is not agreed to by another');

  // One more check: one warning for the list that changed, and the question shows the old list under the new.
  const notes = window.notes().length;
  window.set('workspace', ['npm test', 'npm run lint'], verify);
  await window.settled();
  assert.equal(window.notes().length, notes + 1);
  assert.match(window.notes().at(-1).message, /^The check commands of “api” changed since they were agreed to on this computer \(commands\)\. The checks of a run there fail until you read and agree to them\.$/);
  window.answer = () => undefined;
  await window.review();
  assert.ok(window.dialogs().at(-2).detail.includes('run:    npm test\n        npm run lint\n  was:  npm test\n\n'), window.dialogs().at(-2).detail);

  // Withdrawing names the lists too, and clears them.
  const withdrawal = await window.agreement.withdrawal();
  assert.deepEqual(withdrawal.agreed, [{ commands: 'checks', repo: 'api' }]);
  assert.match(withdrawal.detail, /^Agreed to now on this computer: the check commands of “api”\. /);
  window.answer = (_message, buttons) => buttons[0];
  await window.withdraw();
  assert.equal(window.stored.get(agreedKey), undefined);
  assert.deepEqual(window.audited.at(-1), ['user', 'commands_withdraw', true, { setting: verify, repos: ['api'] }]);
});

test('while the verify commands are empty, a new allowed command that looks like a check asks again; another command does not; a list that runs nothing is forgotten', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const window = open(t, base, { workspace: { [allowed]: ['git log', 'npm test'] } });
  await window.settled();
  window.answer = (_message, buttons) => buttons[0];
  await window.review();
  const state = async repo => (await window.commandList('checks', repo)).agreement?.state;
  assert.deepEqual([await state('.'), await state('api')], ['agreed', 'agreed']);
  assert.match(window.dialogs()[0].detail, /^They come from the allowed commands that look like checks \(xdevAi\.squad\.workerAllowedCommands\), because no check is set in xdevAi\.sdlc\.verifyCommands, in the workspace settings/);
  const notes = window.notes().length;
  window.set('workspace', ['git log', 'npm test', 'npm run dev'], allowed);
  await window.settled();
  assert.equal(await state('.'), 'agreed', 'npm run dev is no check');
  assert.equal(window.notes().length, notes);
  window.set('workspace', ['git log', 'npm test', 'npm run lint'], allowed);
  await window.settled();
  assert.equal(await state('.'), 'changed');
  assert.equal(window.notes().length, notes + 1);
  // No check is left: nothing runs, and what was agreed is forgotten.
  window.set('workspace', ['git log'], allowed);
  await window.settled();
  assert.equal(window.stored.get(agreedKey)[verify] && Object.keys(window.stored.get(agreedKey)[verify]).length, 0);
});

test('worktree set-up and check commands of the user settings run without a question; xdev_settings_set agrees to what it wrote, in the folders it showed', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const own = open(t, base, { user: { [verify]: ['npm test'], [setup]: { api: ['uv sync'] } } });
  await own.settled();
  assert.equal(own.notes().length, 0);
  assert.deepEqual((await own.agreement.list()).map(item => [item.commands, item.repo, item.state]), [['setup', 'api', 'own'], ['checks', '.', 'own'], ['checks', 'api', 'own'], ['checks', 'web', 'own']]);

  const window = open(t, base, { workspace: { [setup]: { api: ['uv sync'] } } });
  await window.settled();
  assert.deepEqual((await window.agreement.list()).map(item => [item.commands, item.repo, item.from, item.state]), [['setup', 'api', `${setup}["api"]`, 'needed']]);
  // The confirmation of xdev_settings_set shows the folder of each repository the written value gives commands to.
  const written = ['npm test'];
  const shown = await window.agreement.folders(verify, written);
  assert.deepEqual(shown.map(item => [item.repo, item.folder]), [['.', base], ['api', join(base, 'api')], ['web', join(base, 'web')]]);
  window.set('workspace', written, verify);
  assert.deepEqual(await window.agreement.agreeWritten(verify, written, shown.filter(item => item.repo !== 'web'), 'mcp'), ['.', 'api'], 'only the folders shown');
  assert.equal((await window.commandList('checks', 'web')).agreement.state, 'needed');
  assert.deepEqual(await window.agreement.agreeWritten(verify, ['npm run other'], shown, 'mcp'), [], 'not what is in effect');
  const setupShown = await window.agreement.folders(setup, { api: ['uv sync'] });
  assert.deepEqual(await window.agreement.agreeWritten(setup, { api: ['uv sync'] }, setupShown, 'mcp'), ['api']);
  assert.equal((await window.commandList('setup', 'api')).agreement.state, 'agreed');
  assert.deepEqual(window.audited.at(-1).slice(0, 2), ['mcp', 'commands_agree']);
});

test('with no workspace value of a list setting, the start, a change and Review look for no repository; a list of every command still does', { timeout: 30_000 }, async t => {
  const codegraph = require('../dist/squad-codegraph.js');
  const original = codegraph.workspaceRepositories;
  let scans = 0;
  codegraph.workspaceRepositories = (...args) => { scans++; return original(...args); };
  t.after(() => { codegraph.workspaceRepositories = original; });
  const base = workspace(t);
  // The allowed commands by default and the person's own checks: every list is the person's, and none waits.
  const window = open(t, base, { user: { [allowed]: ['npm test', 'npm run build', 'npm run lint'], [verify]: ['npm test'] } });
  await window.settled();
  window.set('user', ['npm test', 'npm run lint'], verify);
  await window.settled();
  await window.review();
  assert.equal(scans, 0, 'no repository is looked for');
  assert.equal(window.notes().length, 0);
  assert.match(window.said.at(-1).message, /^No command of this workspace waits for your agreement/);
  // The services alone, as xdev_squad_service_commands asks for them: no entry, so nothing to look for.
  assert.deepEqual(await window.agreement.list(['services']), []);
  assert.equal(scans, 0);
  // Every command, as xdev_squad_workspace_commands asks for them: the person's own lists are listed too, so it looks.
  assert.deepEqual((await window.agreement.list()).map(item => [item.commands, item.repo, item.state]), [['checks', '.', 'own'], ['checks', 'api', 'own'], ['checks', 'web', 'own']]);
  assert.equal(scans, 1);
  // A value in the workspace settings: the change looks, and says what waits.
  window.set('workspace', ['npm test'], verify);
  await window.settled();
  assert.equal(scans, 2);
  assert.equal(window.notes().length, 1);
});

test('in an untrusted workspace, where no list runs, a list of every command looks for no repository for the lists', { timeout: 30_000 }, async t => {
  const codegraph = require('../dist/squad-codegraph.js');
  const original = codegraph.workspaceRepositories;
  let scans = 0;
  codegraph.workspaceRepositories = (...args) => { scans++; return original(...args); };
  t.after(() => { codegraph.workspaceRepositories = original; });
  const base = workspace(t);
  const window = open(t, base, { workspace: { [verify]: ['npm test'], [setup]: ['npm ci'] } });
  await window.settled();
  assert.deepEqual((await window.agreement.list()).map(item => `${item.commands} ${item.repo}`), ['setup api', 'setup web', 'checks .', 'checks api', 'checks web'], 'trusted');
  window.trusted = false;
  const before = scans;
  assert.deepEqual(await window.agreement.list(), []);
  assert.equal(scans, before);
});

test('a folder added to the workspace is looked at: what waits there is said, and the kept findings of a plan are dropped', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  // The settings of the .code-workspace file: the checks of every folder, and a service of the folder docs.
  const window = open(t, base, { workspace: { [verify]: ['npm test'], [setting]: { docs: { start: 'make docs' } } } });
  await window.settled();
  window.answer = (_message, buttons) => buttons[0];
  await window.review();
  await window.settled();
  assert.deepEqual((await window.agreement.list()).map(item => item.state), ['agreed', 'agreed', 'agreed']);
  const notes = window.notes().length;
  const forgot = window.forgot;

  const docs = mkdtempSync(join(tmpdir(), 'xdev-command-agreement-docs-'));
  t.after(() => { try { rmSync(docs, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* the system clears its temporary folder */ } });
  sh(docs, 'init', '--quiet');
  window.addFolder('docs', docs);
  await window.settled();
  assert.ok(window.forgot > forgot, 'the kept findings of a pending plan are dropped');
  assert.equal(window.notes().length, notes + 1);
  assert.equal(window.notes().at(-1).message, 'The service commands of “docs” come from the workspace settings and are not agreed to on this computer. '
    + 'The check commands of “docs” come from the workspace settings and are not agreed to on this computer. Nothing of them runs until you read and agree to them.');
  // The folder removed again: nothing waits, and nothing is said.
  window.removeFolder(docs);
  await window.settled();
  assert.equal(window.notes().length, notes + 1);
});

test('an untrusted workspace says nothing and cannot be reviewed', { timeout: 30_000 }, async t => {
  const base = workspace(t);
  const window = open(t, base, { workspace: { [setting]: { api } } });
  await window.settled();
  const before = window.said.length;
  window.trusted = false;
  window.set('workspace', { api: { ...api, start: 'make db' } });
  await window.settled();
  assert.equal(window.said.length, before);
  await window.review();
  assert.deepEqual([window.said.at(-1).kind, window.said.at(-1).message], ['error', 'Trust this workspace to review its commands. No command of its settings runs until then.']);
  await assert.rejects(window.agreement.pending(), /Trust this workspace first/);
  assert.equal((await window.serviceCommands()).trusted, false);
  // Trust given: the entry that waits is said.
  window.trusted = true;
  for (const listener of window.trustListeners) listener();
  await window.settled();
  assert.equal(window.notes().length, 2);
});
