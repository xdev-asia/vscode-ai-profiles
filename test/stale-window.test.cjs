const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

let current;
const vscode = {
  workspace: { getConfiguration: () => ({ inspect: key => ({ defaultValue: current.known.has(key) ? 1 : undefined }) }) },
  window: {
    onDidChangeWindowState: listener => { if (current.noEvents) throw new Error('no events'); current.focusChanged = listener; return { dispose() { current.disposed++; } }; },
    showWarningMessage: async (message, ...rest) => {
      const options = typeof rest[0] === 'object' ? rest.shift() : undefined;
      current.said.push({ message, detail: options?.detail, modal: options?.modal === true, buttons: rest });
      return current.choose;
    }
  },
  extensions: { onDidChange: listener => { if (current.noEvents) throw new Error('no events'); current.extensionsChanged = listener; return { dispose() { current.disposed++; } }; } },
  commands: { executeCommand: async name => { current.ran.push(name); } }
};
const originalLoad = Module._load;
Module._load = function (name, ...args) { return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args); };
const { watchStaleWindow, checkStaleWindow, missingSettings, newerInstalled, staleWindow, resetStaleWindowForTest } = require('../dist/stale-window.js');

const id = 'xdev-asia.xdev-ai';
const all = () => true;

test('missingSettings: none missing, some missing, empty list', () => {
  assert.deepEqual(missingSettings(['a', 'b'], all), []);
  assert.deepEqual(missingSettings(['a', 'b', 'c'], key => key === 'b'), ['a', 'c']);
  assert.deepEqual(missingSettings([], () => false), []);
});

test('newerInstalled: highest newer version, ignoring equal, older and other extensions', () => {
  const folders = ['xdev-asia.xdev-ai-0.39.1', 'xdev-asia.xdev-ai-0.37.0', 'xdev-asia.xdev-ai-0.38.0', 'xdev-asia.xdev-ai-0.40.2', 'other.ext-9.0.0'];
  assert.equal(newerInstalled('0.38.0', folders, id), '0.40.2');
  assert.equal(newerInstalled('0.40.2', folders, id), undefined);
  assert.equal(newerInstalled('0.38.0', ['xdev-asia.xdev-ai-0.38.0', 'xdev-asia.xdev-ai-0.37.0', 'other.ext-9.0.0'], id), undefined);
});

test('newerInstalled: another id with the same start does not count', () => {
  assert.equal(newerInstalled('0.1.0', ['xdev-asia.xdev-ai-tools-1.0.0'], id), undefined);
});

test('newerInstalled: compares numeric parts, so 0.39.10 is newer than 0.39.9', () => {
  assert.equal(newerInstalled('0.39.9', ['xdev-asia.xdev-ai-0.39.10'], id), '0.39.10');
  assert.equal(newerInstalled('0.39.10', ['xdev-asia.xdev-ai-0.39.9'], id), undefined);
});

test('newerInstalled: a platform suffix counts as its version', () => {
  assert.equal(newerInstalled('0.39.1', ['xdev-asia.xdev-ai-0.40.0-win32-x64'], id), '0.40.0');
});

test('newerInstalled: garbage names do not throw', () => {
  assert.equal(newerInstalled('0.1.0', ['', '.', 'xdev-asia.xdev-ai-', 'xdev-asia.xdev-ai-x.y', '\0', 'xdev-asia.xdev-ai-1..2'], id), undefined);
  assert.equal(newerInstalled('garbage', ['xdev-asia.xdev-ai-1.0.0'], id), undefined);
});

test('staleWindow: nothing wrong, each cause alone, both', () => {
  const base = { running: '0.39.1', folders: ['xdev-asia.xdev-ai-0.39.1'], id, declared: ['a'], hasDefault: all };
  assert.equal(staleWindow(base), undefined);
  assert.deepEqual(staleWindow({ ...base, folders: ['xdev-asia.xdev-ai-0.40.0'] }), { newer: '0.40.0', missing: [] });
  assert.deepEqual(staleWindow({ ...base, hasDefault: () => false }), { missing: ['a'] });
  assert.deepEqual(staleWindow({ ...base, folders: ['xdev-asia.xdev-ai-0.40.0'], hasDefault: () => false }), { newer: '0.40.0', missing: ['a'] });
});

/** An extensions folder with the running version's folder, and a context pointing at it. */
const install = (configuration, folders = [], raw) => {
  const root = mkdtempSync(join(tmpdir(), 'xdev-stale-'));
  const own = join(root, 'xdev-asia.xdev-ai-0.38.0');
  mkdirSync(own);
  for (const folder of folders) mkdirSync(join(root, folder));
  if (raw !== undefined) writeFileSync(join(own, 'package.json'), raw);
  else if (configuration !== undefined) writeFileSync(join(own, 'package.json'), JSON.stringify({ contributes: { configuration } }));
  return { root, context: { extensionPath: own, extension: { id: 'xdev-asia.xdev-ai', packageJSON: { version: '0.38.0' } } } };
};
const window = (known, choose) => { current = { known: new Set(known), said: [], ran: [], disposed: 0, choose }; resetStaleWindowForTest(); return current; };

test('checkStaleWindow: a stale registry shows one warning, the button reloads, a second call is silent', async () => {
  const { root, context } = install([{ properties: { 'x.a': {} } }, { properties: { 'x.b': {}, 'x.c': {} } }]);
  try {
    const win = window(['x.a'], 'Reload Window');
    await checkStaleWindow(context);
    assert.equal(win.said.length, 1);
    assert.match(win.said[0].message, /Reload this window to finish updating xDev AI\./);
    assert.match(win.said[0].message, /does not know 2 of xDev AI's settings/);
    assert.deepEqual(win.said[0].buttons, ['Reload Window']);
    assert.equal(win.said[0].detail, undefined);
    assert.equal(win.said[0].modal, false);
    assert.deepEqual(win.ran, ['workbench.action.reloadWindow']);
    await checkStaleWindow(context);
    assert.equal(win.said.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('checkStaleWindow: a newer installed version is named; an object of properties is read too', async () => {
  const { root, context } = install({ properties: { 'x.a': {} } }, ['xdev-asia.xdev-ai-0.39.1']);
  try {
    const win = window(['x.a']);
    await checkStaleWindow(context);
    assert.equal(win.said.length, 1);
    assert.match(win.said[0].message, /xDev AI 0\.39\.1 was installed after this window opened\./);
    assert.deepEqual(win.ran, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('checkStaleWindow: a healthy window shows nothing', async () => {
  const { root, context } = install({ properties: { 'x.a': {} } });
  try {
    const win = window(['x.a']);
    await checkStaleWindow(context);
    assert.equal(win.said.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('checkStaleWindow: a development host (folder not named id-version) shows nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xdev-stale-'));
  try {
    const own = join(root, 'vscode-ai-sdlc');
    mkdirSync(own);
    mkdirSync(join(root, 'xdev-asia.xdev-ai-9.9.9'));
    writeFileSync(join(own, 'package.json'), JSON.stringify({ contributes: { configuration: { properties: { 'x.a': {} } } } }));
    const win = window([]);
    await checkStaleWindow({ extensionPath: own, extension: { id: 'xdev-asia.xdev-ai', packageJSON: { version: '0.38.0' } } });
    assert.equal(win.said.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('checkStaleWindow: an unreadable package.json shows nothing and does not throw', async () => {
  for (const raw of ['{ not json', undefined]) {
    const { root, context } = install(undefined, [], raw);
    try {
      const win = window([]);
      await checkStaleWindow(context);
      assert.equal(win.said.length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  const win = window([]);
  await checkStaleWindow({});
  assert.equal(win.said.length, 0);
});

test('checkStaleWindow: a healthy first call does not use up the warning; a newer folder later warns once', async () => {
  const { root, context } = install({ properties: { 'x.a': {} } });
  try {
    const win = window(['x.a']);
    await checkStaleWindow(context);
    assert.equal(win.said.length, 0);
    mkdirSync(join(root, 'xdev-asia.xdev-ai-0.39.1'));
    await checkStaleWindow(context);
    assert.equal(win.said.length, 1);
    assert.match(win.said[0].message, /0\.39\.1/);
    await checkStaleWindow(context);
    assert.equal(win.said.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const watched = () => {
  const { root, context } = install({ properties: { 'x.a': {} } });
  context.subscriptions = [];
  const win = window(['x.a']);
  let time = 1_000_000;
  watchStaleWindow(context, () => time);
  return { root, context, win, advance: ms => { time += ms; } };
};
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('watchStaleWindow: the extensions event after a newer folder appeared warns once', async () => {
  const { root, win, context } = watched();
  try {
    await settle();
    assert.equal(win.said.length, 0);
    assert.equal(context.subscriptions.length, 2);
    mkdirSync(join(root, 'xdev-asia.xdev-ai-0.39.1'));
    win.extensionsChanged();
    await settle();
    win.extensionsChanged();
    win.focusChanged({ focused: true });
    await settle();
    assert.equal(win.said.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('watchStaleWindow: focus runs the check at most once per 60 seconds; losing focus does nothing', async () => {
  const { root, win, advance } = watched();
  try {
    await settle();
    mkdirSync(join(root, 'xdev-asia.xdev-ai-0.39.1'));
    win.focusChanged({ focused: false });
    await settle();
    assert.equal(win.said.length, 0);
    win.focusChanged({ focused: true });
    await settle();
    assert.equal(win.said.length, 0, 'within 60 s of the run at start');
    advance(61_000);
    win.focusChanged({ focused: true });
    await settle();
    assert.equal(win.said.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('watchStaleWindow: a vscode without the events does not throw', () => {
  const { root, context } = install({ properties: { 'x.a': {} } });
  try {
    window(['x.a']);
    current.noEvents = true;
    context.subscriptions = [];
    assert.doesNotThrow(() => watchStaleWindow(context));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
