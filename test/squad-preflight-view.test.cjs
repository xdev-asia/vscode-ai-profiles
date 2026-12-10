const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join, sep } = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');

/** The Squad view in a window with no folder: which commands it registers, and what the command of the check shows. */
function registerWith(t, shown = []) {
  const handlers = new Map();
  const registered = [];
  const disposable = { dispose() {} };
  const api = {
    commands: { registerCommand(id, handler) { registered.push(id); handlers.set(id, handler); return disposable; }, async executeCommand() {} },
    window: {
      registerWebviewViewProvider: () => disposable, onDidChangeWindowState: () => disposable,
      withProgress: async (_options, task) => task({}, { onCancellationRequested: () => disposable }),
      showWarningMessage: async text => { shown.push(['warning', text]); },
      showInformationMessage: async text => { shown.push(['information', text]); },
      showErrorMessage: async text => { shown.push(['error', text]); },
      showQuickPick: async (items, options) => { shown.push(['pick', items, options]); }
    },
    workspace: {
      isTrusted: true, onDidChangeConfiguration: () => disposable, onDidGrantWorkspaceTrust: () => disposable,
      getConfiguration: () => ({ get: (_key, fallback) => fallback, inspect: () => undefined })
    },
    ProgressLocation: { Notification: 15 },
    lm: { registerTool: () => disposable }
  };
  const original = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? api : original.call(this, name, ...args);
  });
  // The compiled modules keep the `vscode` they were loaded with, so each test loads them again.
  for (const key of Object.keys(require.cache)) if (key.includes(`${sep}dist${sep}`)) delete require.cache[key];
  const view = require('../dist/squad-view.js');
  view.registerSquad({
    subscriptions: [], workspaceState: { get() {} }, globalStorageUri: { fsPath: '/tmp/xdev-test' },
    secrets: { onDidChange() { return disposable; } }
  }, {}, {}, () => disposable);
  return { handlers, registered, view };
}

test('xdevAi.checkSetup is declared in package.json and registered once', t => {
  const { contributes } = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
  const declared = contributes.commands.filter(command => command.command === 'xdevAi.checkSetup');
  assert.equal(declared.length, 1);
  assert.deepEqual([declared[0].category, declared[0].title], ['xDev AI', 'Check Setup']);
  const { registered } = registerWith(t);
  assert.equal(registered.filter(id => id === 'xdevAi.checkSetup').length, 1);
});

test('Check Setup in a window without a repository says so', async t => {
  const shown = [];
  const { handlers } = registerWith(t, shown);
  await handlers.get('xdevAi.checkSetup')();
  assert.equal(shown.length, 1);
  assert.equal(shown[0][0], 'warning');
  assert.match(shown[0][1], /git repository/);
});

test('the list of Check Setup has a short label, the repository as description, and the whole sentence as detail', t => {
  const { view } = registerWith(t);
  const text = 'Runs in api cannot be checked: no verify command is set in xdevAi.sdlc.verifyCommands or xdevAi.sdlc.repositoryVerifyCommands.';
  const items = view.quickPickItems([
    { level: 'stop', code: 'shell', text: 'Git Bash could not start.' },
    { level: 'note', code: 'no-verify', text, repo: 'api' },
    { level: 'warn', code: 'same-account', text: 'Review runs on the same account.', task: 2 },
    { level: 'warn', code: 'service', text: 'The service is not used.', repo: '.' },
    { level: 'note', code: 'git-bash-holder', text: 'The Git Bash process could not start.' }
  ]);
  assert.deepEqual(items.map(item => item.label), ['$(error) Shell cannot start', '$(info) No checks', '$(warning) Same account', '$(warning) Service', '$(info) Git Bash holder']);
  assert.deepEqual(items.map(item => item.description), [undefined, 'api', 'Task 2', 'workspace folder', undefined]);
  assert.equal(items[1].detail, text, 'the part that says what to set is not cut');
});
