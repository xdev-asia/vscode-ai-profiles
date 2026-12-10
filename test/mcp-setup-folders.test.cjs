const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { after, test } = require('node:test');

/** Set up for a folder with a stubbed VS Code that holds the workspace folders the test gives it. */
let window;
class EventEmitter { constructor() { this.listeners = []; this.event = listener => { this.listeners.push(listener); return { dispose() {} }; }; } fire(value) { for (const listener of this.listeners) listener(value); } dispose() {} }
const never = () => ({ dispose() {} });
const vscode = {
  EventEmitter,
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  StatusBarAlignment: { Right: 2 },
  ThemeColor: class {},
  QuickPickItemKind: { Separator: -1 },
  ProgressLocation: { Notification: 15 },
  Uri: { file: path => ({ scheme: 'file', fsPath: path }), parse: text => ({ scheme: 'https', toString: () => text }) },
  workspace: {
    get isTrusted() { return true; },
    get workspaceFolders() { return window.folders; },
    getConfiguration: section => ({
      get: (key, fallback) => window.config[`${section}.${key}`] ?? fallback,
      update: async (key, value) => { window.config[`${section}.${key}`] = value; }
    }),
    onDidGrantWorkspaceTrust: never,
    onDidChangeWorkspaceFolders: never,
    onDidChangeConfiguration: never
  },
  window: {
    createStatusBarItem: () => ({ dispose() {}, show() {}, hide() {} }),
    showQuickPick: async (items, options) => window.ask(items, options),
    showInformationMessage: async message => { window.said.push(message); return undefined; },
    showWarningMessage: async () => undefined,
    showErrorMessage: async message => { window.said.push(`error: ${message}`); return undefined; }
  },
  commands: {
    registerCommand: (name, run) => { window.commands.set(name, run); return never(); },
    executeCommand: async (name, ...args) => window.commands.get(name)?.(...args)
  }
};
const originalLoad = Module._load;
Module._load = function (name, ...args) { return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args); };
const { registerXdevMcp } = require('../dist/mcp.js');
const { mcpControl } = require('../dist/mcp-control.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

const roots = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** A window with the named folders; `ask` answers each pick from the list of the test. */
async function open(t, names, answers = []) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-mcp-folders-'));
  roots.push(root);
  const folders = names.map(name => { const path = join(root, name); mkdirSync(path); return { name, index: 0, uri: { scheme: 'file', fsPath: path } }; });
  const asked = [];
  window = {
    folders, config: { 'xdevAi.mcp.autoStart': false }, said: [], commands: new Map(),
    ask: async (items, options) => {
      asked.push({ items: JSON.parse(JSON.stringify(items)), options });
      const answer = answers.shift();
      if (typeof answer === 'function') return answer(items);
      return answer === undefined ? undefined : items[answer];
    }
  };
  const storage = { get: () => undefined, update: async () => undefined };
  const accountsHost = { read: async () => ({ accounts: [] }) };
  const squad = new SquadChat(storage, accountsHost, new SquadStore(storage), () => {});
  const secrets = new Map();
  const context = {
    subscriptions: [], extension: { packageJSON: { version: '0.0.0' } },
    secrets: { get: async key => secrets.get(key), store: async (key, value) => { secrets.set(key, value); } }
  };
  registerXdevMcp(context, squad, accountsHost, { list: async () => [] });
  t.after(() => { for (const item of context.subscriptions) item.dispose?.(); });
  const command = (...args) => window.commands.get('xdevAi.initMcp')(...args);
  return { folders, asked, command, window, file: index => join(folders[index].uri.fsPath, '.mcp.json') };
}

const keep = items => items.find(item => item.label === 'Keep current settings');

test('a workspace with several folders asks which folder to set up, first folder first, with whether each is set up', async t => {
  const answers = [items => items[1], items => items[items.length - 1]];
  const { asked, command, file, folders } = await open(t, ['ai-studio', 'vscode-ai-sdlc', 'kb'], answers);
  // The second folder is set up already.
  writeFileSync(file(1), JSON.stringify({ mcpServers: { xdev_ai: { type: 'http', url: 'http://127.0.0.1:1/mcp' }, docs: { type: 'http', url: 'https://x.example/mcp' } } }));
  await command();
  assert.deepEqual(asked[0].items.map(item => [item.label, item.description, item.detail]), [
    ['ai-studio', folders[0].uri.fsPath, 'Not set up'],
    ['vscode-ai-sdlc', folders[1].uri.fsPath, 'Set up'],
    ['kb', folders[2].uri.fsPath, 'Not set up']
  ]);
  assert.equal(existsSync(file(0)), false);
  assert.equal(existsSync(file(2)), false);
  const written = JSON.parse(readFileSync(file(1), 'utf8'));
  assert.match(written.mcpServers.xdev_ai.url, /XDEV_AI_MCP_URL/, 'the chosen folder is the one written');
  assert.ok(written.mcpServers.docs, 'its other servers stay');
  assert.match(asked[1].options.title, /vscode-ai-sdlc/, 'the preset is asked for the chosen folder');
});

test('cancelling the folder pick changes nothing', async t => {
  const { asked, command, file, window } = await open(t, ['a', 'b'], [undefined]);
  await command();
  assert.equal(asked.length, 1, 'no preset is asked');
  assert.equal(existsSync(file(0)) || existsSync(file(1)), false);
  assert.deepEqual(Object.keys(window.config), ['xdevAi.mcp.autoStart']);
});

test('a folder given as an argument skips the pick, by path or by name', async t => {
  const { asked, command, file, folders } = await open(t, ['a', 'b'], [keep, keep]);
  await command(folders[1].uri.fsPath);
  assert.equal(asked.length, 1, 'only the preset is asked');
  assert.ok(existsSync(file(1)));
  assert.equal(existsSync(file(0)), false);
  asked.length = 0;
  await command('a');
  assert.equal(asked.length, 1);
  assert.ok(existsSync(file(0)));
});

test('an argument that is not a workspace folder is refused and writes nothing', async t => {
  const { asked, command, file, window } = await open(t, ['a', 'b'], []);
  await command(join(tmpdir(), 'elsewhere'));
  await command('nope');
  assert.equal(asked.length, 0);
  assert.equal(existsSync(file(0)) || existsSync(file(1)), false);
  assert.equal(window.said.filter(message => /error: xDev AI MCP could not be set up\. .*is not a folder of this workspace/.test(message)).length, 2);
});

test('a workspace with one folder shows no folder pick', async t => {
  const { asked, command, file } = await open(t, ['only'], [keep]);
  await command();
  assert.equal(asked.length, 1);
  assert.ok(asked[0].items.some(item => item.label === 'Keep current settings'), 'the first pick is the preset');
  assert.ok(existsSync(file(0)));
});

test('the panel state lists the folders and whether each is set up', async t => {
  const { file } = await open(t, ['a', 'b']);
  writeFileSync(file(1), JSON.stringify({ mcpServers: { xdev_ai: { type: 'http', url: 'http://127.0.0.1:1/mcp' } } }));
  const state = mcpControl().state();
  assert.equal(state.folder, 'a');
  assert.equal(state.folderSetUp, false, 'the first folder, as before');
  assert.deepEqual(state.folders, [{ name: 'a', setUp: false }, { name: 'b', setUp: true }]);
});
