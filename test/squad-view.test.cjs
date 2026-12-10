const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');

test('a rejected Copilot tool registration leaves Squad commands available', async t => {
  const handlers = new Map();
  const attempted = [];
  const executed = [];
  const disposable = { dispose() {} };
  let provider;
  const api = {
    commands: {
      registerCommand(id, handler) {
        handlers.set(id, handler);
        return disposable;
      },
      async executeCommand(id) { executed.push(id); }
    },
    window: {
      registerWebviewViewProvider(_id, view) { provider = view; return disposable; },
      onDidChangeWindowState() { return disposable; }
    },
    workspace: {
      onDidChangeConfiguration() { return disposable; },
      onDidGrantWorkspaceTrust() { return disposable; },
      getConfiguration() { return { get: (_key, fallback) => fallback, inspect: () => undefined }; }
    },
    lm: {
      registerTool(name) {
        attempted.push(name);
        if (name === 'xdev_sdlc') throw new Error('Tool was rejected by this host');
        return disposable;
      }
    }
  };
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? api : originalLoad.call(this, name, ...args);
  });
  const warn = t.mock.method(console, 'warn', () => {});
  const { registerSquad } = require('../dist/squad-view.js');
  registerSquad({
    subscriptions: [], workspaceState: { get() {} }, globalStorageUri: { fsPath: '/tmp/xdev-test' },
    secrets: { onDidChange() { return disposable; } }
  }, {}, {}, () => disposable);

  assert.ok(provider);
  assert.deepEqual(attempted, ['xdev_squad_ask', 'xdev_squad_plan', 'xdev_sdlc']);
  assert.match(warn.mock.calls[0].arguments[0], /xdev_sdlc/);
  await handlers.get('xdevAi.squad.workflow')();
  await handlers.get('xdevAi.squad.customizations')();
  assert.deepEqual(executed, ['xdevAi.squad.focus', 'xdevAi.squad.focus']);
});

/* ---------- Merge and Push of a run that nothing checked ---------- */
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');

/**
 * The Squad view in a window with no folder, with one finished run whose branch is committed in a real repository
 * that has a remote. Nothing checked the run. `answer` is what the person clicks in the dialog.
 */
function squadWithRun(t, answer = () => undefined, settings = {}, treeFields = {}) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-squad-view-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  sh(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  sh(root, 'init', '--quiet', '--initial-branch=main', repo);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) sh(repo, 'config', key, value);
  writeFileSync(join(repo, 'README.md'), 'one\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '--quiet', '-m', 'first');
  sh(repo, 'remote', 'add', 'origin', origin);
  sh(repo, 'push', '--quiet', 'origin', 'main');
  const base = sh(repo, 'rev-parse', 'HEAD');
  sh(repo, 'checkout', '--quiet', '-b', 'xdev/squad/1');
  writeFileSync(join(repo, 'NEW.md'), 'new\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '--quiet', '-m', 'work of the run');
  const commit = sh(repo, 'rev-parse', 'HEAD');
  sh(repo, 'checkout', '--quiet', 'main');

  const saved = { 'squadChat.v1': { entries: [], runs: [{
    id: 'r1', request: 'Add a file', prompt: 'Add a file', time: 1, finished: 2, status: 'done', costUsd: 0, sessions: [],
    steps: [{ role: 'Implement', brief: 'Add NEW.md', profile: 'alex', kind: 'claude', accountId: 'claude:1', revision: 'r', status: 'done', tests: '', ended: 2 }],
    trees: [{ target: '.', repo, path: repo, branch: 'xdev/squad/1', base, source: 'main', commit, files: 1, stat: ' NEW.md | 1 +', ...treeFields }]
  }] } };
  const disposable = { dispose() {} };
  const dialogs = [];
  const errors = [];
  const api = {
    commands: { registerCommand: () => disposable, async executeCommand() {} },
    window: {
      registerWebviewViewProvider(_id, view) { api.provider = view; return disposable; },
      onDidChangeWindowState: () => disposable,
      async showWarningMessage(title, options, ...labels) { dialogs.push({ title, detail: options?.detail, labels }); return answer({ title, labels }); },
      async showInformationMessage() {}, async showErrorMessage(text) { errors.push(text); }
    },
    workspace: {
      isTrusted: true, onDidChangeConfiguration: () => disposable, onDidGrantWorkspaceTrust: () => disposable,
      getConfiguration() { return { get: (key, fallback) => key in settings ? settings[key] : fallback, inspect: () => undefined }; }
    },
    lm: { registerTool: () => disposable },
    Uri: { joinPath: (...parts) => ({ path: parts.join('/') }) }
  };
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? api : originalLoad.call(this, name, ...args);
  });
  // The compiled modules keep the `vscode` they were loaded with, so each test loads them again.
  for (const key of Object.keys(require.cache)) if (key.includes(`${sep}dist${sep}`)) delete require.cache[key];
  const { registerSquad } = require('../dist/squad-view.js');
  const audit = [];
  const chat = registerSquad({
    subscriptions: [], extensionUri: { path: '/extension' }, globalStorageUri: { fsPath: join(root, 'storage') },
    workspaceState: { get: key => saved[key], update: async (key, value) => { saved[key] = value; }, keys: () => Object.keys(saved) },
    secrets: { onDidChange: () => disposable }
  }, {}, { list: async () => [] }, () => disposable, undefined, { record: async (source, action, ok, details, error) => { audit.push({ source, action, ok, details, error }); } });
  /** Sends what a button of the Squad view sends, and resolves with what the view answers. */
  const press = message => new Promise(resolve => {
    let receive;
    api.provider.resolveWebviewView({
      visible: false, onDidChangeVisibility: () => disposable, onDidDispose: () => disposable,
      webview: {
        options: {}, cspSource: 'test', asWebviewUri: uri => uri, postMessage: async answer => { if (/Settled$/i.test(answer.type)) resolve(answer); return true; },
        onDidReceiveMessage(handler) { receive = handler; return disposable; }
      }
    });
    receive(message);
  });
  return { chat, audit, dialogs, errors, press, repo, sh };
}

test('a merge or push asked through MCP goes through the guard: it warns, and the audit log names MCP', { timeout: 60_000 }, async t => {
  const { chat, audit, repo, sh } = squadWithRun(t);
  const merge = await chat.delivery.merge('r1');
  assert.match(merge.title, /^This run is not checked\. Merge xdev\/squad\/1 into main\?$/);
  assert.match(merge.detail, /^Not checked:\n- No verify command ran on this run\.\n/);
  const push = await chat.delivery.push('r1', {});
  assert.match(push.title, /^This run is not checked\. Push xdev\/squad\/1\?$/);
  assert.deepEqual(audit.map(entry => [entry.source, entry.action, entry.ok, entry.details.runId]), [['mcp', 'squad_merge_warned', true, 'r1'], ['mcp', 'squad_push_warned', true, 'r1']]);

  // The yes: the merge is made in the repository, then the run and the audit log say what was confirmed.
  const result = await merge.apply();
  assert.match(result.summary, /^Merged xdev\/squad\/1 into main\./);
  assert.match(sh(repo, 'log', '--oneline', '-1', 'main'), /Merge branch 'xdev\/squad\/1'/);
  assert.equal(chat.run('r1').override.action, 'merge');
  assert.deepEqual(audit.slice(2).map(entry => [entry.source, entry.action, entry.ok]), [['mcp', 'squad_merge_unchecked', true]]);

  // A yes covers one action: the push is still warned about, and its own yes is recorded when it is given.
  const later = await chat.delivery.push('r1', {});
  assert.match(later.title, /^This run is not checked\. Push xdev\/squad\/1\?$/);
  assert.equal(later.label, 'Push Anyway');
  await later.apply();
  assert.equal(chat.run('r1').trees[0].pushed.remote, 'origin');
  assert.equal(chat.run('r1').override.action, 'push');
  assert.deepEqual(chat.run('r1').override.actions, ['merge', 'push'], 'both were confirmed for this work');
  assert.deepEqual(chat.snapshot().runs[0].check.actions, ['merge', 'push']);
  assert.deepEqual(audit.slice(3).map(entry => [entry.source, entry.action, entry.ok]), [['mcp', 'squad_push_warned', true], ['mcp', 'squad_push_unchecked', true]]);
});

test('a merge that fails leaves the run unchecked and an audit entry that is not ok', { timeout: 60_000 }, async t => {
  const { chat, audit, repo, sh } = squadWithRun(t);
  const merge = await chat.delivery.merge('r1');
  // The checkout moves while the confirmation waits, so the merge is refused.
  sh(repo, 'checkout', '--quiet', '-b', 'elsewhere');
  await assert.rejects(merge.apply(), /the checkout moved from main to elsewhere/);
  assert.equal(chat.run('r1').override, undefined);
  assert.equal(chat.run('r1').trees[0].merged, undefined);
  assert.deepEqual(audit.map(entry => [entry.source, entry.action, entry.ok]), [['mcp', 'squad_merge_warned', true], ['mcp', 'squad_merge_unchecked', false]]);
  assert.match(String(audit[1].error?.message ?? audit[1].error), /the checkout moved/);
});

test('the Merge button of the Squad view asks with the warning, and the audit log names the user', { timeout: 60_000 }, async t => {
  const { chat, audit, dialogs, press, repo, sh } = squadWithRun(t, ({ labels }) => labels[0]);
  const settled = await press({ type: 'squadChat', action: 'runMerge', id: 'r1' });
  assert.equal(settled.error, undefined);
  assert.equal(dialogs.length, 1);
  assert.deepEqual(dialogs[0].labels, ['Merge Anyway']);
  assert.match(dialogs[0].title, /^This run is not checked\. Merge xdev\/squad\/1 into main\?$/);
  assert.match(sh(repo, 'log', '--oneline', '-1', 'main'), /Merge branch 'xdev\/squad\/1'/);
  assert.equal(chat.run('r1').override.action, 'merge');
  assert.deepEqual(audit.map(entry => [entry.source, entry.action, entry.ok]), [['user', 'squad_merge_warned', true], ['user', 'squad_merge_unchecked', true]]);
});

test('declining the dialog of the Squad view merges nothing and records no yes', { timeout: 60_000 }, async t => {
  const { chat, audit, dialogs, press, repo, sh } = squadWithRun(t, () => undefined);
  await press({ type: 'squadChat', action: 'runMerge', id: 'r1' });
  assert.equal(dialogs.length, 1);
  assert.doesNotMatch(sh(repo, 'log', '--oneline', '-1', 'main'), /Merge branch/);
  assert.equal(chat.run('r1').override, undefined);
  assert.deepEqual(audit.map(entry => entry.action), ['squad_merge_warned']);
});

const waitFor = async (found, what) => {
  const end = Date.now() + 20_000;
  while (!found()) {
    assert.ok(Date.now() < end, `${what} did not happen`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

test('Run Checks of the Squad view runs the verify commands in the worktree, and the run is then checked and merges without a warning', { timeout: 60_000 }, async t => {
  // A command that passes only in the repository of the run.
  const command = 'git rev-parse --verify --quiet xdev/squad/1';
  const { chat, audit, dialogs, errors, press } = squadWithRun(t, ({ labels }) => labels[0], { verifyCommands: [command] });
  const settled = await press({ type: 'squadChat', action: 'runVerify', id: 'r1' });
  assert.equal(settled.error, undefined);
  await waitFor(() => errors.length || (chat.run('r1').verify && !chat.run('r1').verify.running), 'the checks ending');
  assert.deepEqual(errors, []);
  assert.deepEqual(chat.run('r1').verify.checks.map(check => [check.repo, check.command, check.ok]), [['.', command, true]]);
  assert.equal(chat.snapshot().runs[0].check.state, 'passed');

  await press({ type: 'squadChat', action: 'runMerge', id: 'r1' });
  assert.equal(dialogs.at(-1).title, 'Merge xdev/squad/1 into main?', 'a checked run is not warned about');
  assert.deepEqual(audit, [], 'and nothing about a warning is recorded');
});

test('Run Checks says why the checks cannot run', { timeout: 60_000 }, async t => {
  const { chat, errors, press } = squadWithRun(t);
  await press({ type: 'squadChat', action: 'runVerify', id: 'r1' });
  await waitFor(() => errors.length, 'the error message');
  assert.match(errors[0], /Set the checks to run in xdevAi\.sdlc\.verifyCommands/);
  assert.equal(chat.run('r1').verify, undefined);
});

test('Stop of the Squad view ends the checks of a run with their command, and reports no error', { timeout: 60_000 }, async t => {
  // A command that would take a minute.
  const command = process.platform === 'win32' ? 'ping -n 60 127.0.0.1' : 'sleep 60';
  const { chat, errors, press } = squadWithRun(t, undefined, { verifyCommands: [command] });
  await press({ type: 'squadChat', action: 'runVerify', id: 'r1' });
  await waitFor(() => errors.length || chat.snapshot().checkingRuns.includes('r1'), 'the checks starting');
  assert.deepEqual(errors, []);
  await new Promise(resolve => setTimeout(resolve, 300));
  const began = Date.now();
  await press({ type: 'squadChat', action: 'stop', id: 'r1' });
  await waitFor(() => !chat.snapshot().checkingRuns.length, 'the checks ending');
  assert.ok(Date.now() - began < 4_000, `the checks ended ${Date.now() - began} ms after Stop`);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(errors, [], 'the person stopped them: that is not an error');
  assert.equal(chat.run('r1').verify, undefined);
  assert.equal(chat.snapshot().runs[0].check.state, 'unchecked');
});

test('a deploy with an address to open keeps the address, and the window calls the health address each minute until it answers 2xx', { timeout: 60_000 }, async t => {
  const http = require('node:http');
  let status = 503, calls = 0;
  const server = http.createServer((_request, response) => { calls++; response.writeHead(status).end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const health = `http://127.0.0.1:${server.address().port}/healthz`;
  const deployTargets = { '.': { from: 'main', health, open: 'https://shop.dev.example.com/' } };
  const { chat, repo, sh } = squadWithRun(t, undefined, { deployTargets }, { pushed: { remote: 'origin', target: 'main', time: 3 } });
  // The run's work is on main, and merging into main is this repository's deploy.
  sh(repo, 'push', '--quiet', 'origin', 'xdev/squad/1:main');
  const plan = await chat.delivery.deploy('r1');
  assert.equal(plan.label, 'Check health');

  // A minute passes when the test says so. setImmediate is left as it is, for waiting on what a call does.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async done => {
    const end = Date.now() + 10_000;
    while (!done() && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
  };
  await plan.apply();
  const deploy = () => chat.run('r1').trees[0].deploy;
  assert.equal(deploy().open, 'https://shop.dev.example.com/');
  assert.deepEqual([calls, deploy().health.status, deploy().health.url], [1, 503, health], 'the check right after the deploy');

  // A minute passes once the watch waits for it: after it recorded what the call before answered.
  const minute = async () => {
    const recorded = deploy().health.time;
    t.mock.timers.tick(60_000);
    await settle(() => deploy().health.time !== recorded);
    const end = Date.now() + 200;
    await settle(() => Date.now() > end);
  };
  await minute();
  assert.deepEqual([calls, deploy().health.status], [2, 503], 'a minute later');
  status = 200;
  await minute();
  assert.equal(deploy().health.status, 200);
  assert.ok(deploy().health.time >= deploy().time, 'the answer is from after the deploy');
  for (let count = 0; count < 5; count++) {
    t.mock.timers.tick(60_000);
    const end = Date.now() + 200;
    await settle(() => Date.now() > end);
  }
  assert.equal(calls, 3, 'no call after the first 2xx');
  t.mock.timers.reset();
});
