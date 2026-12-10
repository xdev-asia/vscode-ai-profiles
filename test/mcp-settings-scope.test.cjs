const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const packageJson = require('../package.json');

/** xdev_settings_set in a window with a folder open, with a stubbed VS Code that records where each setting is written. */
let window;
class EventEmitter { constructor() { this.listeners = []; this.event = listener => { this.listeners.push(listener); return { dispose() {} }; }; } fire(value) { for (const listener of this.listeners) listener(value); } dispose() {} }
const never = () => ({ dispose() {} });
const targets = { Global: 1, Workspace: 2 };
const vscode = {
  EventEmitter,
  ConfigurationTarget: targets,
  StatusBarAlignment: { Right: 2 },
  ThemeColor: class {},
  Uri: { file: path => ({ scheme: 'file', fsPath: path }), parse: text => ({ scheme: 'https', toString: () => text }) },
  workspace: {
    get isTrusted() { return true; },
    get workspaceFolders() { return window.folders; },
    getConfiguration: section => {
      const full = key => section ? `${section}.${key}` : key;
      return {
        get: (key, fallback) => window.config[full(key)] ?? fallback,
        update: async (key, value, target) => { window.written.push({ key: full(key), value, target }); window.config[full(key)] = value; }
      };
    },
    onDidGrantWorkspaceTrust: never,
    onDidChangeWorkspaceFolders: never,
    onDidChangeConfiguration: never
  },
  window: {
    createStatusBarItem: () => ({ dispose() {}, show() {}, hide() {} }),
    // The person says yes to every confirmation.
    showWarningMessage: async (_title, _options, label) => label,
    showInformationMessage: async () => undefined,
    showErrorMessage: async () => undefined
  },
  commands: { registerCommand: () => never(), executeCommand: async () => undefined }
};
const originalLoad = Module._load;
Module._load = function (name, ...args) { return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args); };
const { registerXdevMcp, settingTarget } = require('../dist/mcp.js');
const { mcpControl } = require('../dist/mcp-control.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

const properties = packageJson.contributes.configuration.properties;

/** A window whose MCP server runs with account control "manage", and a client connected to it. */
async function open(t, folders) {
  window = { folders, written: [], config: { 'xdevAi.mcp.accountControl': 'manage', 'xdevAi.gitBashHolder': true, 'xdevAi.squad.maxParallelRuns': 2 } };
  const storage = { get: () => undefined, update: async () => undefined };
  const accounts = { read: async () => ({ accounts: [] }) };
  const squad = new SquadChat(storage, accounts, new SquadStore(storage), () => {});
  const secrets = new Map();
  const context = {
    subscriptions: [], extension: { packageJSON: packageJson },
    secrets: { get: async key => secrets.get(key), store: async (key, value) => { secrets.set(key, value); } }
  };
  registerXdevMcp(context, squad, accounts, { list: async () => [] });
  t.after(() => { for (const item of context.subscriptions) item.dispose?.(); });
  await mcpControl().start();
  const client = new Client({ name: 'xdev-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpControl().state().url), {
    requestInit: { headers: { Authorization: `Bearer ${[...secrets.values()][0]}` } }
  }));
  t.after(() => client.close());
  return async (key, value) => {
    const result = await client.callTool({ name: 'xdev_settings_set', arguments: { key, value } });
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
}

test('xdevAi.gitBashHolder is a boolean of application scope, on by default, that a client may change', () => {
  const own = properties['xdevAi.gitBashHolder'];
  assert.equal(own.type, 'boolean');
  assert.equal(own.default, true);
  assert.equal(own.scope, 'application', 'a workspace file cannot turn the holder on or off');
  const { checkSettingValue, lockedSetting } = require('../dist/mcp.js');
  assert.equal(lockedSetting('xdevAi.gitBashHolder'), false);
  assert.equal(checkSettingValue(properties, 'xdevAi.gitBashHolder', false), false);
  assert.throws(() => checkSettingValue(properties, 'xdevAi.gitBashHolder', 'off'), /boolean/);
});

test('a setting of application scope goes to the user\'s settings; any other to the workspace when a folder is open', () => {
  assert.equal(settingTarget(properties['xdevAi.gitBashHolder'], true), 'user');
  assert.equal(settingTarget(properties['xdevAi.gitBashHolder'], false), 'user');
  assert.equal(settingTarget(properties['xdevAi.squad.maxParallelRuns'], true), 'workspace');
  assert.equal(settingTarget(properties['xdevAi.squad.maxParallelRuns'], false), 'user');
  assert.equal(settingTarget(undefined, true), 'workspace');
});

test('xdev_settings_set writes xdevAi.gitBashHolder to the user\'s settings in a window with a folder, after the person\'s yes', { timeout: 20_000 }, async t => {
  const set = await open(t, [{ name: 'app', index: 0, uri: { scheme: 'file', fsPath: '/work/app' } }]);
  assert.deepEqual(await set('xdevAi.gitBashHolder', false), { done: true });
  assert.deepEqual(window.written, [{ key: 'xdevAi.gitBashHolder', value: false, target: targets.Global }]);
  // null puts the default back, in the same place.
  await set('xdevAi.gitBashHolder', null);
  assert.deepEqual(window.written[1], { key: 'xdevAi.gitBashHolder', value: undefined, target: targets.Global });
  // Every other setting is written to the workspace, as before.
  await set('xdevAi.squad.maxParallelRuns', 4);
  assert.deepEqual(window.written[2], { key: 'xdevAi.squad.maxParallelRuns', value: 4, target: targets.Workspace });
});
