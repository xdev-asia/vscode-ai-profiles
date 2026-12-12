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
const { createHash } = require('node:crypto');
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');

/**
 * The Squad view in a window with no folder, with one finished run whose branch is committed in a real repository
 * that has a remote. Nothing checked the run. `answer` is what the person clicks in the dialog. `workflow` is saved
 * as the workflow of the window, `pick` is what the folder dialog answers, and `profiles` are the terminal accounts. Any
 * other field goes on the run's worktree.
 */
function squadWithRun(t, answer = () => undefined, settings = {}, { workflow, pick, profiles = [], ...treeFields } = {}) {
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
  }], ...(workflow ? { workflow } : {}) } };
  const disposable = { dispose() {} };
  const dialogs = [];
  const errors = [];
  const infos = [];
  const handlers = new Map();
  const api = {
    commands: { registerCommand: (id, handler) => { handlers.set(id, handler); return disposable; }, async executeCommand() {} },
    window: {
      registerWebviewViewProvider(_id, view) { api.provider = view; return disposable; },
      onDidChangeWindowState: () => disposable,
      async showWarningMessage(title, options, ...labels) { dialogs.push({ title, detail: options?.detail, labels }); return answer({ title, labels }); },
      async showInformationMessage(text) { infos.push(text); }, async showErrorMessage(text) { errors.push(text); },
      async showOpenDialog(options) { dialogs.push({ title: options.title, open: options }); return pick; }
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
  }, {}, { list: async () => profiles }, () => disposable, undefined, { record: async (source, action, ok, details, error) => { audit.push({ source, action, ok, details, error }); } });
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
  return { chat, audit, dialogs, errors, infos, handlers, press, repo, root, sh, view: api.provider, api };
}

test('the button of the knowledge line runs its command, and the chat is not held while Choose waits for a pick', { timeout: 60_000 }, async t => {
  const { api, press } = squadWithRun(t);
  const ran = [];
  // Choose waits for a pick that stays open when the focus leaves it.
  api.commands.executeCommand = async id => { ran.push(id); if (String(id).startsWith('xdevAi.knowledge.')) await new Promise(() => {}); };
  for (const command of ['choose', 'update', 'remove']) {
    const settled = await press({ type: 'squadChat', action: 'knowledge', command });
    assert.equal(settled.error, undefined, command);
  }
  assert.deepEqual(ran.filter(id => id.startsWith('xdevAi.knowledge.')), ['xdevAi.knowledge.choose', 'xdevAi.knowledge.update'], 'only the two commands of the line');
});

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
  // The run keeps the gate: asked through MCP, by the person git names in the repository, on a run that was not checked.
  const gate = gate => [gate.kind, gate.repo, gate.from, gate.by, gate.override?.state];
  assert.deepEqual(chat.run('r1').gates.map(gate), [['merge', '.', 'mcp', 'Test', 'unchecked']]);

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
  assert.deepEqual(chat.run('r1').gates.map(gate), [['merge', '.', 'mcp', 'Test', 'unchecked'], ['push', '.', 'mcp', 'Test', 'unchecked']]);
});

test('a merge that fails leaves the run unchecked and an audit entry that is not ok', { timeout: 60_000 }, async t => {
  const { chat, audit, repo, sh } = squadWithRun(t);
  const merge = await chat.delivery.merge('r1');
  // The checkout moves while the confirmation waits, so the merge is refused.
  sh(repo, 'checkout', '--quiet', '-b', 'elsewhere');
  await assert.rejects(merge.apply(), /the checkout moved from main to elsewhere/);
  assert.equal(chat.run('r1').override, undefined);
  assert.equal(chat.run('r1').trees[0].merged, undefined);
  assert.equal(chat.run('r1').gates, undefined, 'a merge that was not made is no gate');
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
  assert.deepEqual(chat.run('r1').gates.map(gate => [gate.kind, gate.from, gate.by, gate.override?.state]), [['merge', 'vscode', 'Test', 'unchecked']]);
});

test('a merge for a yes on the operations web names the person on the web, not the one git names here, and opens no dialog', { timeout: 60_000 }, async t => {
  const { chat, audit, dialogs, repo, sh } = squadWithRun(t);
  const merge = await chat.delivery.web.merge('r1', 'Linh  Tran');
  await merge.apply();
  assert.match(sh(repo, 'log', '--oneline', '-1', 'main'), /Merge branch 'xdev\/squad\/1'/);
  assert.equal(dialogs.length, 0);
  assert.deepEqual(audit.map(entry => [entry.source, entry.action, entry.ok]), [['web', 'squad_merge_warned', true], ['web', 'squad_merge_unchecked', true]]);
  assert.deepEqual(chat.run('r1').gates.map(gate => [gate.kind, gate.from, gate.by, gate.override?.state]), [['merge', 'web', 'web: Linh Tran', 'unchecked']]);
});

test('declining the dialog of the Squad view merges nothing and records no yes', { timeout: 60_000 }, async t => {
  const { chat, audit, dialogs, press, repo, sh } = squadWithRun(t, () => undefined);
  await press({ type: 'squadChat', action: 'runMerge', id: 'r1' });
  assert.equal(dialogs.length, 1);
  assert.doesNotMatch(sh(repo, 'log', '--oneline', '-1', 'main'), /Merge branch/);
  assert.equal(chat.run('r1').override, undefined);
  assert.equal(chat.run('r1').gates, undefined);
  assert.deepEqual(audit.map(entry => entry.action), ['squad_merge_warned']);
});

const waitFor = async (found, what) => {
  const end = Date.now() + 20_000;
  while (!found()) {
    assert.ok(Date.now() < end, `${what} did not happen`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

test('Resume in terminal gives a Claude Code session the knowledge repository, and compares it when that terminal closes', { timeout: 60_000 }, async t => {
  const profile = { provider: 'claude', name: 'alex', configDir: join(tmpdir(), 'xdev-view-profiles', 'alex') };
  const { chat, api, repo, root } = squadWithRun(t, undefined, { claudeExecutable: process.execPath }, { profiles: [profile] });
  const { resumeArguments } = require('../dist/squad-worker.js');
  const kb = join(root, 'kb');
  mkdirSync(kb);
  let seen = 'first';
  chat.host.knowledge = async () => ({ root: kb, context: `Team knowledge (read-only): ${kb}` });
  chat.host.fingerprint = async () => seen;
  await chat.updateRun('r1', saved => { saved.sessions.push({ role: 'Implement', profileId: 'claude:alex', profile: 'alex', sessionId: 'impl-session', repo: '.' }); });
  const opened = [];
  const closers = new Set();
  api.window.createTerminal = options => { const terminal = { creationOptions: options, show() {} }; opened.push(terminal); return terminal; };
  api.window.onDidCloseTerminal = listener => { closers.add(listener); return { dispose: () => closers.delete(listener) }; };
  const close = terminal => { for (const listener of [...closers]) listener(terminal); };

  const resumed = await chat.delivery.resumeSession('r1', 'impl-session');
  assert.deepEqual(resumed.knowledge, { given: true, folder: kb });
  const [terminal] = opened;
  assert.equal(terminal.creationOptions.cwd, repo, 'in the worktree of the session');
  assert.deepEqual(terminal.creationOptions.shellArgs, resumeArguments('impl-session', [kb], repo));
  assert.deepEqual(terminal.creationOptions.shellArgs.slice(0, 4), ['--resume', 'impl-session', '--permission-mode', 'default']);

  // The step of the session is done, so the end of the terminal compares the folder; another terminal's end does not.
  seen = 'second';
  close({ name: 'another terminal' });
  assert.equal(closers.size, 1);
  close(terminal);
  const changed = `The knowledge repository changed while the Implement session resumed in a terminal was open. Workers must not change it: check kb with git status.`;
  await waitFor(() => chat.snapshot().entries.some(entry => entry.run === 'r1' && entry.text === changed), 'the comparison');
  assert.equal(closers.size, 0, 'compared once');
  assert.deepEqual(chat.resumed, []);

  // A terminal that cannot open keeps nothing for its end.
  const create = api.window.createTerminal;
  api.window.createTerminal = () => { throw new Error('No terminal here.'); };
  await assert.rejects(chat.delivery.resumeSession('r1', 'impl-session'), /No terminal here/);
  assert.deepEqual([chat.resumed, closers.size], [[], 0]);
  api.window.createTerminal = create;

  // Git cannot describe the folder: the session, kept by an earlier version, may have had it in its instructions, so
  // the rules still close it, without the folder to read and with nothing to compare.
  seen = undefined;
  const unchecked = await chat.delivery.resumeSession('r1', 'impl-session');
  assert.equal(unchecked.knowledge.given, false);
  const args = opened[1].creationOptions.shellArgs;
  assert.deepEqual(args, resumeArguments('impl-session', [], repo, [kb]));
  assert.deepEqual([args.slice(0, 4), args.includes('--add-dir'), args[4]], [['--resume', 'impl-session', '--permission-mode', 'default'], false, '--disallowedTools']);
  assert.equal(closers.size, 0);

  // Without a knowledge repository the session opens as it did before, and nothing waits for its end.
  chat.host.knowledge = async () => undefined;
  const plain = await chat.delivery.resumeSession('r1', 'impl-session');
  assert.deepEqual(plain.knowledge, { given: false, reason: 'No knowledge repository is in use in this window.' });
  assert.deepEqual(opened[2].creationOptions.shellArgs, ['--resume', 'impl-session']);
  assert.equal(closers.size, 0);
});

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

test('Export Evidence File without a workflow says so and asks for no folder', { timeout: 60_000 }, async t => {
  const manifest = require('../package.json');
  assert.ok(manifest.contributes.commands.some(command => command.command === 'xdevAi.sdlc.exportEvidence' && command.title === 'Export Evidence File' && command.category === 'xDev AI'));
  const { handlers, dialogs } = squadWithRun(t);
  await handlers.get('xdevAi.sdlc.exportEvidence')();
  assert.deepEqual(dialogs.map(dialog => dialog.title), ['Start a workflow in xDev Squad → Workflow.']);
});

test('Export Evidence File saves the Markdown and the JSON of the workflow to the folder the person picks, as a draft before Release', { timeout: 60_000 }, async t => {
  const workflow = {
    id: '1a2b3c4d-0000-4000-8000-000000000000', brief: 'Add a file', version: 2, time: 1, approved: ['REQ-1: NEW.md exists', 'Design', 'Plan', 'Build'],
    requirements: [{ id: 'REQ-1', text: 'NEW.md exists' }], runs: ['r1'],
    log: ['Requirements', 'Design', 'Plan', 'Build'].map((stage, index) => ({ stage, time: 1 + index, by: index < 2 ? 'human' : 'auto' }))
  };
  const root = mkdtempSync(join(tmpdir(), 'xdev-evidence-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const { handlers, dialogs, errors, infos } = squadWithRun(t, ({ labels }) => labels[0], {}, { workflow, pick: [{ fsPath: root, scheme: 'file' }] });
  await handlers.get('xdevAi.sdlc.exportEvidence')();
  assert.deepEqual(errors, []);
  assert.equal(dialogs[0].open.canSelectFolders, true);
  assert.deepEqual(readdirSync(root).sort(), ['evidence-1a2b3c4d-draft.json', 'evidence-1a2b3c4d-draft.md']);
  const markdown = readFileSync(join(root, 'evidence-1a2b3c4d-draft.md'), 'utf8');
  const json = readFileSync(join(root, 'evidence-1a2b3c4d-draft.json'), 'utf8');
  assert.match(markdown, /^# Evidence file · Draft: not released\n/);
  assert.match(markdown, /\| REQ-1: NEW\.md exists \| — \| Not covered \|/);
  assert.match(markdown, /\| Plan approved · Add a file \| not recorded \| not recorded \| +\|/, 'the run is from before gates were kept');
  assert.equal(JSON.parse(json).workflow.id, workflow.id);
  assert.ok(markdown.endsWith(`SHA-256 of the JSON form: \`${createHash('sha256').update(json, 'utf8').digest('hex')}\`\n`), 'the file on disk is the JSON that was hashed');
  assert.match(infos.at(-1), /^Evidence file saved: evidence-1a2b3c4d-draft\.md and evidence-1a2b3c4d-draft\.json\./);

  // Saving again asks before it replaces them.
  writeFileSync(join(root, 'evidence-1a2b3c4d-draft.md'), 'old');
  await handlers.get('xdevAi.sdlc.exportEvidence')();
  assert.match(dialogs.at(-1).title, /^Replace evidence-1a2b3c4d-draft\.md and evidence-1a2b3c4d-draft\.json\?$/);
  assert.equal(readFileSync(join(root, 'evidence-1a2b3c4d-draft.md'), 'utf8'), markdown);
});

test('a stage approved in the Workflow tab, with failing checks, or by a teammate on the team board records the person and VS Code', { timeout: 60_000 }, async t => {
  const workflow = { id: 'wf-1', brief: 'Add a file', version: 2, time: 1, approved: [], draft: 'REQ-1: NEW.md exists' };
  const { chat, press, repo, view } = squadWithRun(t, ({ labels }) => labels[0], {}, { workflow });
  // git names the person in the first folder of the workspace: here the repository, whose user.name is Test.
  chat.host.folder = () => repo;
  const approve = async (step, output, action = 'approve') => assert.equal((await press({ type: 'workspace', action, id: 'wf-1', step, output })).error, undefined);
  await approve(0, 'REQ-1: NEW.md exists');
  // A teammate's request to approve Design, accepted on this computer.
  await chat.submitStageDraft('wf-1', 1, 'Design text');
  await view.applyTeamAction({ kind: 'approveStage', workflowId: 'wf-1', step: 1, draftHash: 'h', by: { id: 'linh', name: 'Linh' } });
  // Plan and Build made outside Squad, then Verify with no check run, approved with the dialog's yes.
  await approve(2, 'Planned outside Squad');
  await approve(3, 'Built outside Squad');
  await approve(4, 'Checked by hand', 'override');
  assert.deepEqual(chat.snapshot().workflow.log.map(record => [record.stage, record.by, record.person, record.from, record.override]), [
    ['Requirements', 'human', 'Test', 'vscode', undefined],
    ['Design', 'team: Linh', 'team: Linh', 'vscode', undefined],
    ['Plan', 'human', 'Test', 'vscode', undefined],
    ['Build', 'human', 'Test', 'vscode', undefined],
    ['Verify', 'human', 'Test', 'vscode', true]
  ]);
});

/** Waits, without the timers a test may stand in for, until `done` holds; fails with `what` after 10 seconds. */
async function settle(done, what) {
  const end = Date.now() + 10_000;
  while (!done() && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
  assert.ok(done(), `waited 10 seconds for ${what}`);
}
const pause = () => settle((end => () => Date.now() > end)(Date.now() + 200), 'a pause');

test('after a deploy the window follows it with glab, in the repository, on the host of the run\'s merge request, until this run\'s version answers; Check health starts it again', { timeout: 60_000 }, async t => {
  const http = require('node:http');
  const { readFileSync } = require('node:fs');
  let status = 503, calls = 0;
  const server = http.createServer((_request, response) => { calls++; response.writeHead(status).end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const health = `http://127.0.0.1:${server.address().port}/healthz`;
  const deployTargets = { '.': { from: 'main', health, open: 'https://shop.dev.example.com/' } };
  const request = 'https://gitlab.example.com/shop/api/-/merge_requests/7';
  // glab is the setting xdevAi.sdlc.gitlabCli: here Node, which runs the file "api" of the folder it starts in.
  const { chat, repo, sh } = squadWithRun(t, undefined, { deployTargets, gitlabCli: process.execPath },
    { pushed: { remote: 'origin', target: 'main', url: request, mergeRequest: true, time: 3 } });
  // The run's work is on main, and merging into main is this repository's deploy.
  sh(repo, 'push', '--quiet', 'origin', 'xdev/squad/1:main');
  const merge = sh(repo, 'rev-parse', 'xdev/squad/1');
  const pipeline = { id: 5, status: 'running', web_url: 'https://gitlab.example.com/shop/api/-/pipelines/5', updated_at: '2026-12-10T08:00:00.000Z' };
  const gitlab = { request: { state: 'merged', target_branch: 'main', merged_at: new Date().toISOString(), merge_commit_sha: merge }, pipelines: [pipeline] };
  const answer = () => writeFileSync(join(repo, 'answers.json'), JSON.stringify(gitlab));
  answer();
  writeFileSync(join(repo, 'api'), [
    "const { appendFileSync, readFileSync } = require('node:fs');",
    "const { join } = require('node:path');",
    "appendFileSync(join(__dirname, 'calls.log'), JSON.stringify(process.argv.slice(2)) + '\\n');",
    "const answers = JSON.parse(readFileSync(join(__dirname, 'answers.json'), 'utf8'));",
    "process.stdout.write(JSON.stringify(process.argv.at(-1).includes('/pipelines?') ? answers.pipelines : answers.request));"
  ].join('\n'));
  const glab = () => readFileSync(join(repo, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const plan = await chat.delivery.deploy('r1');
  assert.equal(plan.label, 'Check health');

  // A minute passes when the test says so. setImmediate is left as it is, for waiting on what a call does.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const minute = async (done, what) => {
    t.mock.timers.tick(60_000);
    if (done) await settle(done, what);
    // The watch sets its next minute once it recorded this one.
    await pause();
  };
  await plan.apply();
  const deploy = () => chat.run('r1').trees[0].deploy;
  assert.equal(deploy().open, 'https://shop.dev.example.com/');
  await settle(() => deploy().state === 'deploying', 'the first look, right after the deploy');
  assert.deepEqual(glab(), [['--hostname', 'gitlab.example.com', 'projects/shop%2Fapi/merge_requests/7'], ['--hostname', 'gitlab.example.com', `projects/shop%2Fapi/pipelines?sha=${merge}&ref=main`]]);
  assert.deepEqual([deploy().pipeline, deploy().liveAt], [{ status: 'running', url: pipeline.web_url }, undefined]);
  assert.deepEqual([calls, deploy().health.status], [1, 503], 'the check right after the deploy is about the version before: it makes no state');
  await pause();

  pipeline.status = 'success';
  answer();
  await minute(() => deploy().state === 'down', 'the pipeline passing');
  assert.deepEqual([deploy().liveAt, deploy().pipeline.status, deploy().health.status, calls, glab().length], [Date.parse(pipeline.updated_at), 'success', 503, 2, 3]);
  status = 200;
  await minute(() => deploy().state === 'up', 'a 2xx');
  assert.deepEqual([deploy().health.status, calls], [200, 3]);
  for (let count = 0; count < 5; count++) await minute();
  assert.deepEqual([calls, glab().length], [3, 3], 'nothing after the first 2xx');

  // Check health calls the address and starts the watch again: the version is live, so its next look is a minute later, at the health address only.
  assert.deepEqual(await chat.delivery.health('r1'), ['.: 200']);
  assert.deepEqual([calls, deploy().state], [4, 'up']);
  await minute(() => calls === 5, 'the watch started again');
  for (let count = 0; count < 3; count++) await minute();
  assert.deepEqual([calls, glab().length, deploy().state], [5, 3, 'up']);
  t.mock.timers.reset();
});

test('with a deploy branch the deploy merge request is followed, not the run\'s own: one GitLab gave no link for makes the version unknown, and glab is not asked', { timeout: 60_000 }, async t => {
  const { existsSync } = require('node:fs');
  const deployTargets = { '.': { from: 'main', to: 'build', open: 'https://shop.dev.example.com/' } };
  const { chat, repo, sh } = squadWithRun(t, undefined, { deployTargets, mergeRequests: 'gitlab', gitlabCli: process.execPath },
    { pushed: { remote: 'origin', target: 'main', url: 'https://gitlab.example.com/shop/api/-/merge_requests/7', mergeRequest: true, time: 3 } });
  sh(sh(repo, 'remote', 'get-url', 'origin'), 'config', 'receive.advertisePushOptions', 'true');
  sh(repo, 'push', '--quiet', 'origin', 'main:build', 'xdev/squad/1:main');
  writeFileSync(join(repo, 'api'), "require('node:fs').appendFileSync(require('node:path').join(__dirname, 'calls.log'), 'called\\n');");
  const plan = await chat.delivery.deploy('r1');
  assert.equal(plan.label, 'Open deploy merge request');
  await plan.apply();
  const deploy = () => chat.run('r1').trees[0].deploy;
  await settle(() => deploy().state, 'the first look');
  // A local remote prints no merge request link; GitLab does.
  assert.deepEqual([deploy().to, deploy().url, deploy().state, deploy().reason], ['build', undefined, 'unknown', 'The link of the merge request cannot be read.']);
  await pause();
  assert.equal(existsSync(join(repo, 'calls.log')), false);
});

test('Clean up leaves out a run whose service cannot be stopped and says why, cleans the rest, and skips a run refused while it waited', { timeout: 60_000 }, async t => {
  const { existsSync, mkdirSync } = require('node:fs');
  // Pushed long ago: Clean up would take it once cleanupAfterDays are over.
  const { chat, view } = squadWithRun(t, undefined, { cleanupAfterDays: 1 }, { pushed: { remote: 'origin', target: 'main', time: 3 } });
  const state = { now: 'needed' };
  chat.host.services = async () => ({ trusted: true, setting: { '.': { start: 'make db', stop: 'make down' } }, agreement: () => ({ state: state.now }) });
  // As an older xDev AI left it: the service runs, and no stop was kept.
  await chat.write(saved => { saved.runs[0].services = [{ repo: '.', started: 1 }]; });
  const leftover = name => {
    const path = join(view.worktreeRoot, name, 'repo');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'a.txt'), 'x');
    return path;
  };
  const gone = leftover('gone');
  let flip;
  const { xdevMcpTools } = require('../dist/mcp.js');
  const tools = xdevMcpTools(chat, {}, { list: async () => [] }, {
    level: () => 'read', squadLevel: () => 'run', confirmIn: () => 'vscode', notify: () => new Promise(() => undefined), audit: () => {},
    confirm: async () => { if (flip) state.now = flip; return true; }
  });
  const call = async (name, args = {}) => JSON.parse(JSON.stringify(await tools.find(tool => tool.name === `xdev_${name}`).run(args, new AbortController().signal)));
  const reason = /^The service of workspace is still running and its commands are not agreed to on this computer, so xDev AI cannot stop it\./;

  // The report does not offer it, and says why.
  const [measured] = (await call('squad_storage')).runs;
  assert.deepEqual([measured.runId, measured.canClean, measured.settledDaysAgo], ['r1', false, undefined]);
  assert.match(measured.reason, reason);
  // Without runIds: what the button selects, which leaves the run out; the unused folder still goes.
  const cleaned = await call('squad_clean_storage');
  assert.deepEqual([cleaned.done, cleaned.removedRuns, cleaned.removedFolders.length, cleaned.skippedRuns], [true, [], 1, undefined]);
  assert.equal(existsSync(gone), false);
  assert.ok(chat.run('r1'));
  await assert.rejects(call('squad_clean_storage', { runIds: ['r1'] }), /cannot be cleaned up\. The service of workspace is still running/);

  // Offered while agreed, refused by the time of the yes: said as skipped, and nothing of it is removed.
  state.now = 'agreed';
  flip = 'needed';
  const late = await call('squad_clean_storage', { runIds: ['r1'], folders: false, transcripts: false });
  assert.deepEqual([late.done, late.removedRuns, late.skippedRuns.map(item => item.runId)], [true, [], ['r1']]);
  assert.match(late.skippedRuns[0].reason, reason);
  assert.ok(chat.run('r1'));

  // A refusal while cleaning skips that run, and the rest goes on.
  flip = undefined;
  state.now = 'agreed';
  // After the measurement the tool started in the background, as a person who opens Clean up later gets it.
  const report = await view.measureStorage();
  assert.equal(report.runs[0].disposable, true);
  state.now = 'needed';
  const other = leftover('other');
  const result = await view.applyStorageClean(report, [{ run: 'r1' }, { leftover: other }]);
  assert.deepEqual(result.skipped.map(item => [item.run, item.title]), [['r1', 'Add a file']]);
  assert.match(result.skipped[0].reason, reason);
  assert.equal(existsSync(other), false, 'the folder after the refused run was removed');
  assert.equal(view.storage, undefined, 'the report is measured again');
  assert.ok(chat.run('r1'));
});
