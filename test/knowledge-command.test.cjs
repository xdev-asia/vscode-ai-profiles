const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');

/** One VS Code for every window of this file: `current` is the window a test works in. */
let current;
const vscode = {
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  ProgressLocation: { Notification: 15 },
  workspace: {
    get isTrusted() { return current.trusted; },
    get workspaceFolders() { return current.folders; },
    getConfiguration: section => {
      const window = current;
      return {
        get: key => window.config[`${section}.${key}`],
        inspect: () => ({ defaultValue: {} }),
        update: async (key, value) => window.set(`${section}.${key}`, value)
      };
    },
    onDidChangeConfiguration: listener => { current.listeners.push(listener); return { dispose() {} }; }
  },
  window: {
    showQuickPick: async items => current.pick(items),
    showWarningMessage: async (message, ...rest) => {
      const window = current;
      const options = typeof rest[0] === 'object' ? rest.shift() : undefined;
      window.said.push({ kind: 'warning', message, detail: options?.detail, modal: options?.modal === true, buttons: rest });
      // A dialog waits for its answer; a notification stays, and `press` picks one of its buttons when a test wants that.
      return options?.modal ? window.answer(rest) : window.press?.(message, rest);
    },
    showInformationMessage: async message => { current.said.push({ kind: 'information', message }); return undefined; },
    showErrorMessage: async message => { current.said.push({ kind: 'error', message }); return undefined; },
    withProgress: async (_options, task) => task()
  },
  commands: {
    registerCommand: (name, run) => { current.commands.set(name, run); return { dispose() {} }; },
    executeCommand: async (name, ...args) => {
      const done = current.commands.get(name)?.(...args);
      current.running.push(done);
      return done;
    }
  }
};
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
};

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
const identify = (root, name) => { for (const [key, value] of [['user.name', name], ['user.email', `${name.toLowerCase()}@example.com`], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) sh(root, 'config', key, value); };
const setting = 'xdevAi.knowledge.repository', chosenKey = 'xdevAi.knowledge.chosen', agreedKey = 'xdevAi.knowledge.agreed';
const notUsed = {
  changed: 'The knowledge repository is not used: its include patterns or entry file differ from what was chosen.',
  unusable: 'The knowledge repository is not used: the include patterns of its setting are not usable.',
  'not-chosen': 'The knowledge repository is not used: its setting names another folder than the one chosen in this workspace.',
  'no-folder': 'The knowledge repository is not used: the folder its setting names is not in this workspace.',
  unset: 'The knowledge repository is not used: its setting was removed after a folder was chosen in this workspace.'
};
const sentence = /paths and titles of its documents are sent there, not their content/;

/** A bare origin and a clone of it named `kb`, with the files committed and pushed. */
function repository(t, files) {
  const base = mkdtempSync(join(tmpdir(), 'xdev-knowledge-command-'));
  // A git process of the window may still hold the folder; a folder left behind must not stop the other hooks.
  t.after(() => { try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* the system clears its temporary folder */ } });
  const origin = join(base, 'origin.git'), kb = join(base, 'kb');
  sh(base, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  sh(base, 'clone', '--quiet', origin, kb);
  identify(kb, 'Linh');
  const commit = (root, changes, message) => {
    for (const [path, content] of Object.entries(changes)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    sh(root, 'add', '-A');
    sh(root, 'commit', '--quiet', '-m', message);
    return sh(root, 'rev-parse', 'HEAD').trim();
  };
  commit(kb, files, 'Add the documents');
  sh(kb, 'push', '--quiet', '-u', 'origin', 'HEAD:main');
  return { base, origin, kb, commit };
}

/**
 * A window of VS Code with xDev AI's knowledge commands registered: its own settings, workspace state and answers.
 * `before` is what the window holds when xDev AI starts in it: `stored` workspace state and `config` settings.
 */
function open(t, folders, before = {}) {
  const stored = new Map(Object.entries(before.stored ?? {}));
  const window = {
    trusted: true, config: { ...before.config }, said: [], listeners: [], commands: new Map(), audited: [], stored, running: [],
    folders: folders.map(([name, path]) => ({ name, uri: { scheme: 'file', fsPath: path } })),
    pick: items => items[0],
    answer: buttons => buttons[0],
    /** A change of a setting, by a command or by an edit of the settings file. */
    set(key, value) {
      if (value === undefined) delete window.config[key];
      else window.config[key] = value;
      for (const listener of window.listeners) listener({ affectsConfiguration: name => key.startsWith(name) });
    },
    last: () => window.said.at(-1),
    /** The dialogs that asked for an answer, and the notifications that did not. */
    dialogs: () => window.said.filter(item => item.kind === 'warning' && item.modal),
    notes: () => window.said.filter(item => item.kind === 'warning' && !item.modal),
    /** Waits for what a pressed button started. */
    async settled() {
      for (let round = 0; round < 3; round++) {
        await wait(10);
        await Promise.all(window.running);
      }
    },
    choose: () => window.commands.get('xdevAi.knowledge.choose')(),
    update: () => window.commands.get('xdevAi.knowledge.update')()
  };
  current = window;
  // The modules keep the window's state and the git that was found; each window gets its own.
  for (const name of ['knowledge-command', 'git-program']) delete require.cache[require.resolve(`../dist/${name}.js`)];
  Object.assign(window, require('../dist/knowledge-command.js'));
  const context = { subscriptions: [], workspaceState: { get: key => stored.get(key), update: async (key, value) => { value === undefined ? stored.delete(key) : stored.set(key, value); } } };
  window.squad = {};
  // How often the Squad view would be drawn again.
  window.changes = 0;
  window.registerKnowledge(context, window.squad, { record: (...entry) => { window.audited.push(entry); } }, () => { window.changes++; });
  t.after(() => { for (const item of context.subscriptions) item.dispose(); });
  return window;
}

test('the setting alone opens nothing, an untrusted workspace opens nothing, and the folder a person chose is read', async t => {
  const repo = repository(t, { 'README.md': '# Knowledge\n', 'handbook/git.md': '# Git\n' });
  const window = open(t, [['kb', repo.kb]]);

  // As a repository could carry it in .vscode/settings.json: by folder name, and by path.
  for (const folder of ['kb', repo.kb]) {
    window.set(setting, { folder, include: ['**/*'] });
    assert.equal(await window.workspaceKnowledge(), undefined, `the setting names ${folder}`);
    const status = await window.knowledgeStatus();
    assert.equal(status.chosen, false);
    assert.match(status.reason, /nobody chose in this workspace/);
    assert.equal(window.knowledgeBehind(), undefined);
  }
  assert.equal(window.said.length, 0, 'nothing was asked');

  // A person who does not agree changes nothing.
  window.set(setting, undefined);
  window.answer = () => undefined;
  await window.choose();
  assert.deepEqual([window.config[setting], window.stored.get(chosenKey), window.stored.get(agreedKey), await window.workspaceKnowledge()], [undefined, undefined, undefined, undefined]);
  assert.match((await window.knowledgeStatus()).reason, /No knowledge repository is chosen/);

  // Agreed: Lead and workers get the folder and the section.
  window.answer = buttons => buttons[0];
  await window.choose();
  assert.deepEqual(window.config[setting], { folder: 'kb', entry: 'README.md', include: ['**/*.md'] });
  // The folder is kept as 0.39.0 kept it, a path it can still read after a rollback; what was agreed is kept beside it.
  assert.equal(window.stored.get(chosenKey), repo.kb);
  assert.equal(window.stored.get(chosenKey).toLowerCase(), repo.kb.toLowerCase(), 'what 0.39.0 does with the value');
  assert.deepEqual(window.stored.get(agreedKey), { root: repo.kb, include: ['**/*.md'], entry: 'README.md' });
  const knowledge = await window.workspaceKnowledge();
  assert.equal(knowledge.root, repo.kb);
  assert.deepEqual(knowledge.index.entries.map(item => [item.path, item.title]), [['README.md', 'Knowledge'], ['handbook/git.md', 'Git']]);
  assert.match(knowledge.context, /^Team knowledge \(read-only\): .+\nStart with README\.md\. It holds 2 documents: handbook\/ \(1\)\.\nRead what the task needs\. Change nothing there\.$/);
  assert.match(window.last().message, /“kb” is the team's knowledge: 2 documents, starting at README\.md/);
  const status = await window.knowledgeStatus();
  assert.deepEqual([status.chosen, status.folder, status.documents, status.entry, status.include], [true, repo.kb, 2, 'README.md', ['**/*.md']]);
  assert.ok(window.audited.some(([source, action, ok]) => source === 'user' && action === 'knowledge_choose' && ok));

  // Trust taken away: nothing is read, and nothing can be chosen.
  window.trusted = false;
  assert.equal(await window.workspaceKnowledge(), undefined);
  assert.deepEqual([(await window.knowledgeStatus()).chosen, (await window.knowledgeStatus()).reason], [false, 'The workspace is not trusted.']);
  await window.choose();
  assert.deepEqual([window.last().kind, window.last().message], ['error', 'Trust this workspace to choose its knowledge repository.']);
  window.trusted = true;
  assert.equal((await window.workspaceKnowledge()).index.total, 2);

  // The folder a person chose in one window is not chosen in another workspace that has the same setting.
  const other = open(t, [['kb', repo.kb]]);
  other.set(setting, { folder: 'kb', entry: 'README.md', include: ['**/*.md'] });
  assert.equal(await other.workspaceKnowledge(), undefined);

  // “None” ends it.
  current = window;
  window.pick = items => items.find(item => item.label === 'None');
  await window.choose();
  assert.deepEqual([window.config[setting], window.stored.get(chosenKey), window.stored.get(agreedKey), await window.workspaceKnowledge()], [undefined, undefined, undefined, undefined]);
  assert.equal(window.notes().length, 0, 'choosing and ending the choice warn about nothing');
});

test('the choice covers the include patterns and the entry file: the dialog shows them, and a setting that changes them later is not used', async t => {
  const repo = repository(t, { 'README.md': '# Knowledge\n', 'handbook/git.md': '# Git\n', 'ops/deploy.sh': '#!/bin/sh\n# prod db password rotates on day 5\n', 'ops/hosts.yml': '# bastion 10.1.2.3\n' });
  const window = open(t, [['kb', repo.kb]]);

  // The settings file already holds patterns for that folder name when the person chooses it.
  window.set(setting, { folder: 'kb', entry: 'handbook/git.md', include: ['handbook/**/*.md', 'ops/*.yml'] });
  await window.choose();
  const asked = window.dialogs()[0];
  assert.match(asked.message, /Use “kb” as the team's knowledge\?/);
  assert.match(asked.detail, sentence);
  assert.ok(asked.detail.includes('handbook/**/*.md, ops/*.yml'), asked.detail);
  assert.ok(asked.detail.includes('handbook/git.md'), asked.detail);
  assert.ok(asked.detail.includes(repo.kb));
  assert.equal(window.stored.get(chosenKey), repo.kb);
  assert.deepEqual(window.stored.get(agreedKey), { root: repo.kb, include: ['handbook/**/*.md', 'ops/*.yml'], entry: 'handbook/git.md' });
  const paths = async () => (await window.workspaceKnowledge())?.index.entries.map(item => item.path);
  assert.deepEqual(await paths(), ['handbook/git.md', 'ops/hosts.yml']);
  assert.equal((await window.workspaceKnowledge()).index.entries[1].title, 'hosts.yml', 'a file that is not Markdown gives its name');

  // Afterwards the settings file widens the list (a pull could bring that): nobody agreed to it.
  const agreed = window.config[setting];
  const dialogs = window.dialogs().length;
  window.set(setting, { ...agreed, include: ['**/*'] });
  assert.equal(await window.workspaceKnowledge(), undefined);
  assert.equal(window.knowledgeBehind(), undefined);
  let status = await window.knowledgeStatus();
  assert.equal(status.chosen, false);
  assert.match(status.reason, /changed since this folder was chosen/);
  assert.match(status.reason, /runs “xDev AI: Choose Knowledge Repository” again/);
  await window.update();
  assert.deepEqual([window.last().kind, window.last().message], ['error', 'No knowledge repository is chosen. Run “xDev AI: Choose Knowledge Repository”.']);
  // So does another entry file, and a narrower list.
  window.set(setting, { ...agreed, entry: 'ops/deploy.sh' });
  assert.equal(await window.workspaceKnowledge(), undefined);
  window.set(setting, { folder: 'kb', include: agreed.include });
  assert.equal(await window.workspaceKnowledge(), undefined);
  window.set(setting, { ...agreed, include: ['handbook/**/*.md'] });
  assert.match((await window.knowledgeStatus()).reason, /changed since this folder was chosen/);
  // Patterns of which none is usable do not fall back to every Markdown file, and the status says what is wrong.
  for (const include of [['/handbook/**/*.md'], [], 'handbook/**', ['**/*.{md,mdx}'], ['handbook/[a-g]*.md', '!ops/**']]) {
    window.set(setting, { ...agreed, include });
    assert.equal(await window.workspaceKnowledge(), undefined, JSON.stringify(include));
    status = await window.knowledgeStatus();
    assert.equal(status.chosen, false);
    assert.match(status.reason, /include patterns of the setting are not usable/);
  }
  assert.equal(window.dialogs().length, dialogs, 'nothing was asked meanwhile');
  // Back at what was agreed, it is used again.
  window.set(setting, agreed);
  assert.deepEqual(await paths(), ['handbook/git.md', 'ops/hosts.yml']);
  // The same patterns in another order, or one of them twice, are what was agreed.
  window.set(setting, { ...agreed, include: ['ops/*.yml', 'handbook/**/*.md'] });
  assert.deepEqual(await paths(), ['handbook/git.md', 'ops/hosts.yml']);
  window.set(setting, { ...agreed, include: ['ops/*.yml', 'handbook/**/*.md', 'ops/*.yml'] });
  assert.deepEqual(await paths(), ['handbook/git.md', 'ops/hosts.yml']);
  assert.equal((await window.knowledgeStatus()).chosen, true);
  window.set(setting, { ...agreed, include: ['ops/*.yml', 'handbook/**/*.md', 'docs/**'] });
  assert.equal(await window.workspaceKnowledge(), undefined, 'one more pattern is not the same list');

  // Choosing again agrees to the new patterns; unusable ones become the default, which the dialog then shows.
  window.set(setting, { folder: 'kb', include: ['**/*'] });
  await window.choose();
  assert.ok(window.dialogs().at(-1).detail.includes('**/*'));
  assert.deepEqual(await paths(), ['README.md', 'handbook/git.md', 'ops/deploy.sh', 'ops/hosts.yml']);
  assert.ok(!/password|bastion/.test(JSON.stringify(await window.workspaceKnowledge())), 'no line of a script or a configuration file becomes a title');
  window.set(setting, { folder: 'kb', include: ['/abs/*.md'] });
  await window.choose();
  const again = window.dialogs().at(-1).detail;
  assert.ok(again.includes('**/*.md') && again.includes('README.md') && sentence.test(again), again);
  assert.deepEqual(window.config[setting], { folder: 'kb', entry: 'README.md', include: ['**/*.md'] });
  assert.deepEqual(await paths(), ['README.md', 'handbook/git.md']);
});

test('a folder chosen before the patterns were kept stays chosen with the default patterns only', async t => {
  const repo = repository(t, { 'AGENTS.md': '# Rules\n', 'handbook/git.md': '# Git\n', 'ops/hosts.yml': '# bastion\n' });
  const window = open(t, [['kb', repo.kb]]);
  // What 0.39.0 kept: the folder's path.
  window.stored.set(chosenKey, repo.kb);

  for (const value of [{ folder: 'kb', entry: 'AGENTS.md', include: ['**/*.md'] }, { folder: 'kb', entry: 'handbook/git.md', include: ['**/*.md'] }, { folder: 'kb' }]) {
    window.set(setting, value);
    assert.equal((await window.workspaceKnowledge())?.index.total, 2, JSON.stringify(value));
  }
  assert.equal(window.said.length, 0, 'nobody is asked again');

  window.set(setting, { folder: 'kb', entry: 'AGENTS.md', include: ['**/*'] });
  assert.equal(await window.workspaceKnowledge(), undefined);
  assert.match((await window.knowledgeStatus()).reason, /changed since this folder was chosen/);

  // After a rollback 0.39.0 chose another folder: what was agreed for the first one does not pass to it.
  window.stored.set(agreedKey, { root: join(repo.base, 'first'), include: ['**/*'], entry: 'AGENTS.md' });
  assert.equal(await window.workspaceKnowledge(), undefined);
  window.set(setting, { folder: 'kb', entry: 'handbook/git.md' });
  assert.equal((await window.workspaceKnowledge())?.index.total, 2, 'the default patterns stand, as for any choice of 0.39.0');
  // Something else under the new key is no agreement either.
  for (const odd of ['**/*', 7, { root: repo.kb }, { root: repo.kb, include: '**/*' }, { root: repo.kb, include: [7] }]) {
    window.stored.set(agreedKey, odd);
    window.set(setting, { folder: 'kb', include: ['**/*'] });
    assert.equal(await window.workspaceKnowledge(), undefined, JSON.stringify(odd));
    window.set(setting, { folder: 'kb' });
    assert.equal((await window.workspaceKnowledge())?.index.total, 2, JSON.stringify(odd));
  }
  window.stored.delete(agreedKey);

  // A build before this one kept everything under the old key: it is still read, so nobody is stuck.
  window.stored.set(chosenKey, { root: repo.kb, include: ['**/*'], entry: 'AGENTS.md' });
  window.set(setting, { folder: 'kb', entry: 'AGENTS.md', include: ['**/*'] });
  assert.equal((await window.workspaceKnowledge())?.index.total, 3);
  window.set(setting, { folder: 'kb', entry: 'handbook/git.md', include: ['**/*'] });
  assert.equal(await window.workspaceKnowledge(), undefined);
  // Choosing again writes the two keys as they are meant to be.
  await window.choose();
  assert.equal(window.stored.get(chosenKey), repo.kb);
  assert.deepEqual(window.stored.get(agreedKey), { root: repo.kb, include: ['**/*'], entry: 'handbook/git.md' });
  assert.equal((await window.workspaceKnowledge())?.index.total, 3);

  // Another folder than the one chosen then.
  window.stored.set(chosenKey, join(repo.base, 'elsewhere'));
  window.stored.delete(agreedKey);
  window.set(setting, { folder: 'kb' });
  assert.equal(await window.workspaceKnowledge(), undefined);
  assert.match((await window.knowledgeStatus()).reason, /nobody chose in this workspace/);
});

test('the status tells a folder nobody chose from a chosen one that is gone or has no commit', async t => {
  const repo = repository(t, { 'README.md': '# Knowledge\n' });
  const empty = join(repo.base, 'empty');
  mkdirSync(empty);
  sh(empty, 'init', '--quiet', '--initial-branch=main');

  const window = open(t, [['empty', empty], ['kb', repo.kb]]);
  window.set(setting, { folder: 'docs' });
  assert.match((await window.knowledgeStatus()).reason, /The setting names “docs”, which is no folder of this workspace/);
  window.set(setting, { folder: 'empty' });
  assert.match((await window.knowledgeStatus()).reason, /nobody chose in this workspace/);

  // Chosen, without a commit yet.
  await window.choose();
  assert.equal(window.config[setting].folder, 'empty');
  assert.match(window.last().message, /“empty” is chosen, but its documents could not be listed/);
  let status = await window.knowledgeStatus();
  assert.deepEqual([status.chosen, status.folder], [false, 'empty']);
  assert.match(status.reason, /was chosen, but it has no commit/);
  assert.doesNotMatch(status.reason, /nobody chose/);

  // Chosen, then moved away.
  window.pick = items => items.find(item => item.label === 'kb');
  await window.choose();
  assert.equal((await window.knowledgeStatus()).chosen, true);
  const moved = `${repo.kb}.moved`;
  // Windows does not move a folder while a process of the window still works in it.
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(repo.kb, moved);
      break;
    } catch (error) {
      if (attempt >= 50 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      await wait(200);
    }
  }
  t.after(() => existsSync(moved) && renameSync(moved, repo.kb));
  assert.equal(await window.workspaceKnowledge(), undefined);
  status = await window.knowledgeStatus();
  assert.equal(status.chosen, false);
  assert.match(status.reason, /was chosen, but it is not on this computer any more/);
  assert.doesNotMatch(status.reason, /nobody chose/);
});

test('Update says so when the remote could not be asked, instead of “up to date”', async t => {
  const repo = repository(t, { 'README.md': '# Knowledge\n' });
  const window = open(t, [['kb', repo.kb]]);
  await window.choose();

  await window.update();
  assert.deepEqual([window.last().kind, window.last().message], ['information', 'The knowledge repository is up to date.']);

  const gone = `${repo.origin}.gone`;
  renameSync(repo.origin, gone);
  await window.update();
  assert.equal(window.last().kind, 'warning');
  assert.match(window.last().message, /remote of the knowledge repository could not be asked/);
  assert.doesNotMatch(window.last().message, /up to date\.$/);
  assert.deepEqual(window.audited.at(-1).slice(1, 3), ['knowledge_update', true]);
  assert.equal(window.audited.at(-1)[3].askedRemote, false);
  renameSync(gone, repo.origin);

  // A teammate pushes; the clone moves and the message names the commit.
  const other = join(repo.base, 'other');
  sh(repo.base, 'clone', '--quiet', repo.origin, other);
  identify(other, 'Khoa');
  const newest = repo.commit(other, { 'b.md': '# B\n' }, 'Add B');
  sh(other, 'push', '--quiet', 'origin', 'HEAD:main');
  await window.update();
  assert.deepEqual([window.last().kind, window.last().message], ['information', `The knowledge repository is now at ${newest.slice(0, 8)}.`]);
  assert.equal((await window.workspaceKnowledge()).index.head, newest);
});

test('MCP clients update the clone as Update does: asked first with nothing moved, the same refusals, MCP in the audit log, and the line follows', async t => {
  const repo = repository(t, { 'README.md': '# Knowledge\n' });
  const window = open(t, [['kb', repo.kb]]);
  const knowledge = window.squad.knowledge;
  await assert.rejects(knowledge.update(), /No knowledge repository is chosen/);
  await window.choose();
  for (let round = 0; !window.knowledgeBehind() && round < 500; round++) await wait(20);
  let state = await knowledge.update(false);
  assert.deepEqual([state.folder, state.behind, state.canUpdate, state.askedRemote, state.message], [repo.kb, 0, false, true, 'The knowledge repository is up to date.']);

  // A teammate pushes. The status asks the remote, as the check every 15 minutes does, and the line follows it.
  const other = join(repo.base, 'other');
  sh(repo.base, 'clone', '--quiet', repo.origin, other);
  identify(other, 'Khoa');
  repo.commit(other, { 'b.md': '# B\n' }, 'Add B');
  sh(other, 'push', '--quiet', 'origin', 'HEAD:main');
  let before = window.changes;
  assert.equal((await knowledge.status()).behind, 1);
  assert.ok(window.changes > before, 'the view is drawn again');
  assert.equal(window.knowledgeLine().action, 'update');

  // Asked again, with nothing moved: how far behind, and the line follows.
  const newest = repo.commit(other, { 'c.md': '# C\n' }, 'Add C');
  sh(other, 'push', '--quiet', 'origin', 'HEAD:main');
  before = window.changes;
  const head = sh(repo.kb, 'rev-parse', 'HEAD').trim();
  state = await knowledge.update(false);
  assert.deepEqual([state.head, state.behind, state.canUpdate, state.moved, state.message], [head, 2, true, undefined, 'The knowledge repository is 2 commits behind its remote.']);
  assert.equal(sh(repo.kb, 'rev-parse', 'HEAD').trim(), head, 'not moved');
  assert.ok(window.changes > before);
  assert.ok(!window.audited.some(entry => entry[1] === 'knowledge_update'), 'asking is no update');

  // Local changes: refused with the words of the command, asked or not, and nothing moves.
  writeFileSync(join(repo.kb, 'README.md'), '# Changed here\n');
  for (const apply of [false, true]) {
    await assert.rejects(knowledge.update(apply), error => error.message === 'The knowledge repository has local changes. Commit or stash them, then update it by hand.');
  }
  assert.equal(sh(repo.kb, 'rev-parse', 'HEAD').trim(), head);
  assert.equal(window.knowledgeLine().action, undefined, 'the line offers nothing that would touch them');
  sh(repo.kb, 'checkout', '--', 'README.md');

  // A yes given for another folder than the one chosen now updates nothing.
  const elsewhere = join(repo.base, 'elsewhere');
  await assert.rejects(knowledge.update(true, elsewhere), error => error.message === `Another knowledge repository, ${repo.kb}, was chosen after the yes to update ${elsewhere}. Nothing was updated.`);
  assert.equal(sh(repo.kb, 'rev-parse', 'HEAD').trim(), head);
  assert.ok(!window.audited.some(entry => entry[1] === 'knowledge_update'));

  // The update of the folder the yes was for: the clone moves, MCP is named in the audit log, and the state after is returned.
  const said = window.said.length;
  state = await knowledge.update(true, repo.kb);
  assert.deepEqual([state.from, state.head, state.moved, state.behind, state.canUpdate, state.askedRemote, state.message],
    [head, newest, true, 0, false, true, `The knowledge repository is now at ${newest.slice(0, 8)}.`]);
  const [source, action, ok, details] = window.audited.at(-1);
  assert.deepEqual([source, action, ok, details.from, details.to], ['mcp', 'knowledge_update', true, head.slice(0, 12), newest.slice(0, 12)]);
  assert.equal(window.knowledgeLine(), undefined);
  assert.equal(window.said.length, said, 'the client says it; VS Code shows nothing');
});

test('the line of the Squad view: Update for a clone that is only behind, Choose for a choice that is not used any more, and nothing when all is well', async t => {
  const repo = repository(t, { 'README.md': '# Knowledge\n' });
  const window = open(t, [['kb', repo.kb]]);
  assert.equal(window.knowledgeLine(), undefined, 'nothing is chosen');
  await window.choose();
  // Choosing asks the remote once in the background.
  for (let round = 0; !window.knowledgeBehind() && round < 500; round++) await wait(20);
  assert.ok(window.knowledgeBehind(), 'the remote was asked');
  assert.equal(window.knowledgeLine(), undefined, 'up to date');

  // A teammate pushes: the Overview's line, with Update.
  const other = join(repo.base, 'other');
  sh(repo.base, 'clone', '--quiet', repo.origin, other);
  identify(other, 'Khoa');
  repo.commit(other, { 'b.md': '# B\n' }, 'Add B');
  sh(other, 'push', '--quiet', 'origin', 'HEAD:main');
  await window.knowledgeStatus(true);
  assert.deepEqual(window.knowledgeLine(), { text: 'The knowledge repository is 1 commit behind: run “xDev AI: Update Knowledge Repository”', action: 'update' });

  // With local changes the line says so, and offers nothing that would touch them.
  writeFileSync(join(repo.kb, 'README.md'), '# Changed here\n');
  await window.knowledgeStatus(true);
  assert.deepEqual(window.knowledgeLine(), { text: 'The knowledge repository is 1 commit behind and has local changes: update it by hand' });
  sh(repo.kb, 'checkout', '--', 'README.md');
  await window.update();
  assert.equal(window.knowledgeLine(), undefined, 'updated');

  // The setting no longer says what was chosen: the warning's words, with Choose.
  const agreed = window.config[setting];
  window.set(setting, { ...agreed, include: ['**/*'] });
  assert.deepEqual(window.knowledgeLine(), { text: notUsed.changed, action: 'choose' });
  window.set(setting, { ...agreed, include: ['**/*.{md,mdx}'] });
  assert.deepEqual(window.knowledgeLine(), { text: notUsed.unusable, action: 'choose' });
  window.set(setting, agreed);
  assert.equal(window.knowledgeLine(), undefined);
  // A pulled settings file names another folder, or one this workspace does not have: the workers lost the section.
  window.set(setting, { ...agreed, folder: repo.base });
  assert.deepEqual(window.knowledgeLine(), { text: notUsed['not-chosen'], action: 'choose' });
  window.set(setting, { ...agreed, folder: 'gone' });
  assert.deepEqual(window.knowledgeLine(), { text: notUsed['no-folder'], action: 'choose' });
  // Or it removes the setting.
  window.set(setting, undefined);
  assert.deepEqual(window.knowledgeLine(), { text: notUsed.unset, action: 'choose' });
  window.set(setting, agreed);
  assert.equal(window.knowledgeLine(), undefined);

  // An untrusted workspace, and a folder nobody chose here, show nothing.
  window.trusted = false;
  window.set(setting, { ...agreed, include: ['**/*'] });
  assert.equal(window.knowledgeLine(), undefined);
  window.trusted = true;
  // Choose, then None: nothing is chosen here any more.
  window.pick = items => items.find(item => item.label === 'None');
  await window.choose();
  assert.equal(window.config[setting], undefined);
  assert.equal(window.knowledgeLine(), undefined);
  const never = open(t, [['kb', repo.kb]], { config: { [setting]: agreed } });
  assert.equal(never.knowledgeLine(), undefined);
  never.set(setting, { ...agreed, folder: 'gone' });
  assert.equal(never.knowledgeLine(), undefined);
  never.set(setting, undefined);
  assert.equal(never.knowledgeLine(), undefined);
});

test('the line of the Squad view is drawn again when what it says changes: local changes at the same count, a refused Update, a setting', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const repo = repository(t, { 'README.md': '# Knowledge\n' });
  const window = open(t, [['kb', repo.kb]]);
  await window.choose();
  for (let round = 0; !window.knowledgeBehind() && round < 500; round++) await wait(20);
  const other = join(repo.base, 'other');
  sh(repo.base, 'clone', '--quiet', repo.origin, other);
  identify(other, 'Khoa');
  repo.commit(other, { 'b.md': '# B\n' }, 'Add B');
  sh(other, 'push', '--quiet', 'origin', 'HEAD:main');
  const behind = { text: 'The knowledge repository is 1 commit behind: run “xDev AI: Update Knowledge Repository”', action: 'update' };
  const dirty = { text: 'The knowledge repository is 1 commit behind and has local changes: update it by hand' };
  /** The check every 15 minutes; true when it asked for the view to be drawn again. */
  const check = async () => {
    const before = window.changes;
    t.mock.timers.tick(15 * 60_000);
    for (let round = 0; window.changes === before && round < 500; round++) await wait(20);
    return window.changes > before;
  };
  assert.ok(await check(), 'the clone fell behind');
  assert.deepEqual(window.knowledgeLine(), behind);

  // Local changes at the same count: the button goes, and comes back once they are gone.
  writeFileSync(join(repo.kb, 'README.md'), '# Changed here\n');
  assert.ok(await check());
  assert.deepEqual(window.knowledgeLine(), dirty);
  sh(repo.kb, 'checkout', '--', 'README.md');
  assert.ok(await check());
  assert.deepEqual(window.knowledgeLine(), behind);

  // Changes made after the last check: Update is refused, and the line says why at once, without the button.
  writeFileSync(join(repo.kb, 'README.md'), '# Changed again\n');
  const before = window.changes;
  await window.update();
  assert.equal(window.last().kind, 'error');
  assert.match(window.last().message, /local changes/);
  assert.ok(window.changes > before);
  assert.deepEqual(window.knowledgeLine(), dirty);

  // A setting of the knowledge repository changes: the state is asked again now, not at the next check.
  sh(repo.kb, 'checkout', '--', 'README.md');
  window.set(setting, { ...window.config[setting] });
  assert.equal(window.knowledgeLine(), undefined, 'not known for a moment');
  for (let round = 0; !window.knowledgeBehind() && round < 500; round++) await wait(20);
  assert.deepEqual(window.knowledgeLine(), behind);
});

// Windows starts a program named without a folder from the working folder first, unless this variable is set.
test('a git.exe inside the knowledge repository is not started when the repository is read', { skip: process.platform !== 'win32' && 'only Windows looks in the working folder' }, async t => {
  const stand = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'hostname.exe');
  if (!existsSync(stand)) return t.skip('no program to stand in for a planted git.exe');
  const repo = repository(t, { 'README.md': '# Knowledge\n' });
  const window = open(t, [['kb', repo.kb]]);
  await window.choose();
  copyFileSync(stand, join(repo.kb, 'git.exe'));
  const name = Object.keys(process.env).find(key => /^NoDefaultCurrentDirectoryInExePath$/i.test(key));
  const kept = name ? process.env[name] : undefined;
  if (name) delete process.env[name];
  t.after(() => { if (name) process.env[name] = kept; });
  window.set(setting, { ...window.config[setting] });
  const knowledge = await window.workspaceKnowledge();
  assert.equal(knowledge?.index.total, 1, 'git answered, not the program in the folder');
  assert.equal((await window.knowledgeStatus(true)).chosen, true);
});

test('a chosen repository that is not used any more is said once for each reason, with a button to choose again', async t => {
  const repo = repository(t, { 'README.md': '# Knowledge\n', 'handbook/git.md': '# Git\n' });
  const own = { folder: 'kb', entry: 'README.md', include: ['handbook/**/*.md'] };

  // Chosen on 0.39.0 with patterns of one's own: said when the window starts, not left for the person to find out.
  const window = open(t, [['kb', repo.kb]], { stored: { [chosenKey]: repo.kb }, config: { [setting]: own } });
  assert.deepEqual(window.notes().map(item => [item.message, item.buttons]), [[notUsed.changed, ['Choose Knowledge Repository']]]);
  assert.equal(await window.workspaceKnowledge(), undefined);
  assert.equal(window.dialogs().length, 0, 'nothing is chosen for the person');

  // The same reason is not said again, whatever else the setting becomes.
  window.set(setting, { ...own, include: ['docs/**/*.md'] });
  window.set(setting, { ...own, include: ['docs/**/*.md', 'handbook/*.md'] });
  window.set('xdevAi.squad.team', 'x');
  assert.equal(window.notes().length, 1);

  // Fine again, then changed again: said again.
  window.set(setting, { folder: 'kb', entry: 'README.md', include: ['**/*.md'] });
  assert.equal((await window.workspaceKnowledge()).index.total, 2);
  assert.equal(window.notes().length, 1);
  window.set(setting, own);
  assert.equal(window.notes().length, 2);

  // Patterns of which none is usable are another reason, with its own words.
  window.set(setting, { ...own, include: ['**/*.{md,mdx}'] });
  assert.deepEqual([window.notes().length, window.notes().at(-1).message, window.notes().at(-1).buttons], [3, notUsed.unusable, ['Choose Knowledge Repository']]);
  window.set(setting, { ...own, include: [] });
  assert.equal(window.notes().length, 3);

  // The button opens the choice; agreeing there ends the warning without another one.
  window.press = (_message, buttons) => buttons[0];
  window.set(setting, own);
  assert.equal(window.notes().length, 4);
  await window.settled();
  assert.equal(window.dialogs().length, 1);
  assert.ok(window.dialogs()[0].detail.includes('Documents listed: handbook/**/*.md'), window.dialogs()[0].detail);
  assert.deepEqual([window.stored.get(chosenKey), window.stored.get(agreedKey)], [repo.kb, { root: repo.kb, include: ['handbook/**/*.md'], entry: 'README.md' }]);
  assert.deepEqual((await window.workspaceKnowledge()).index.entries.map(item => item.path), ['handbook/git.md']);
  assert.equal(window.notes().length, 4);
  window.press = undefined;

  // A window where all is as agreed starts without a word; so does one where nothing was ever chosen, whatever its setting says.
  const fine = open(t, [['kb', repo.kb]], { stored: { [chosenKey]: repo.kb, [agreedKey]: window.stored.get(agreedKey) }, config: { [setting]: own } });
  assert.equal(fine.said.length, 0);
  assert.equal((await fine.workspaceKnowledge()).index.total, 1);
  for (const value of [undefined, own, { folder: 'kb', include: ['**/*.{md,mdx}'] }, { folder: 'docs' }]) {
    const never = open(t, [['kb', repo.kb]], { config: value ? { [setting]: value } : {} });
    never.set(setting, { folder: 'kb', include: ['x/**'] });
    never.set(setting, { folder: 'kb', include: [] });
    assert.equal(never.said.length, 0, JSON.stringify(value));
  }
  // Chosen for another folder than the setting names: nothing of this workspace stopped being used.
  const elsewhere = open(t, [['kb', repo.kb]], { stored: { [chosenKey]: join(repo.base, 'elsewhere') }, config: { [setting]: own } });
  assert.equal(elsewhere.said.length, 0);
  // An untrusted window says nothing either.
  const untrusted = open(t, [['kb', repo.kb]]);
  untrusted.stored.set(chosenKey, repo.kb);
  untrusted.trusted = false;
  untrusted.set(setting, own);
  assert.equal(untrusted.said.length, 0);
});

test('without git on PATH the knowledge commands fail as a failed git does, and the window still starts', async t => {
  const repo = repository(t, { 'README.md': '# Knowledge\n' });
  const empty = join(repo.base, 'no-programs');
  mkdirSync(empty);
  const name = Object.keys(process.env).find(key => /^path$/i.test(key)) ?? 'PATH';
  const kept = process.env[name];
  t.after(() => { process.env[name] = kept; });
  process.env[name] = empty;

  // Starting xDev AI in the window asks git nothing.
  const window = open(t, [['kb', repo.kb]], { stored: { [chosenKey]: repo.kb }, config: { [setting]: { folder: 'kb' } } });
  assert.equal(window.said.length, 0);
  assert.equal(await window.workspaceKnowledge(), undefined);
  const status = await window.knowledgeStatus();
  assert.deepEqual([status.chosen, status.folder], [false, 'kb']);
  assert.equal((await window.squad.knowledge.status()).chosen, false);
  assert.equal(window.knowledgeBehind(), undefined);
  await window.update();
  assert.equal(window.last().kind, 'error');
  assert.match(window.last().message, process.platform === 'win32' ? /^git was not found on PATH\.$/ : /ENOENT/);
  await window.choose();
  assert.deepEqual([window.last().kind, window.last().message], ['error', 'No folder of this workspace is a git repository. Add the knowledge repository to the workspace first.']);

  // With git back (a new window: the program is looked for once), the same state is read.
  process.env[name] = kept;
  const back = open(t, [['kb', repo.kb]], { stored: { [chosenKey]: repo.kb }, config: { [setting]: { folder: 'kb' } } });
  assert.equal((await back.workspaceKnowledge()).index.total, 1);
});
