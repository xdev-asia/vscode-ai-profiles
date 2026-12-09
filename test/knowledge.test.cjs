const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const {
  canUpdateKnowledge, globPattern, knowledgeContext, knowledgeHash, knowledgeIndex, knowledgeLimits, knowledgeNotice, knowledgeRoot, knowledgeState,
  publicRemote, readKnowledgeSetting, updateKnowledge
} = require('../dist/knowledge.js');

const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
const git = async (args, cwd) => run(cwd, ...args);

function repository(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-knowledge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git'), clone = join(root, 'clone');
  run(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  run(root, 'clone', '--quiet', origin, clone);
  for (const [key, value] of [['user.name', 'Linh'], ['user.email', 'linh@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) run(clone, 'config', key, value);
  const commit = (changes, message) => {
    for (const [path, content] of Object.entries(changes)) {
      mkdirSync(dirname(join(clone, path)), { recursive: true });
      writeFileSync(join(clone, path), content);
    }
    run(clone, 'add', '-A');
    run(clone, 'commit', '--quiet', '-m', message);
    return run(clone, 'rev-parse', 'HEAD').trim();
  };
  const first = commit(files, 'Add the documents');
  run(clone, 'push', '--quiet', '-u', 'origin', 'HEAD:main');
  return { root, origin, clone, commit, first };
}

test('the setting names a folder, an entry file and globs, and leaves out what points outside the repository', () => {
  assert.equal(readKnowledgeSetting(undefined), undefined);
  assert.equal(readKnowledgeSetting({ folder: '  ' }), undefined);
  assert.equal(readKnowledgeSetting('kb'), undefined);
  assert.deepEqual(readKnowledgeSetting({ folder: 'kb' }), { folder: 'kb', include: ['**/*.md'] });
  assert.deepEqual(readKnowledgeSetting({ folder: 'kb', entry: 'AGENTS.md', include: ['handbook/**/*.md', '../secrets/*', 'C:/x/*.md', 7] }),
    { folder: 'kb', entry: 'AGENTS.md', include: ['handbook/**/*.md'] });
  assert.deepEqual(readKnowledgeSetting({ folder: 'kb', entry: '../outside.md' }), { folder: 'kb', include: ['**/*.md'] });
});

test('the repository is a workspace folder by name, or an absolute path that exists', () => {
  const roots = [{ name: 'app', path: '/work/app' }, { name: 'Knowledge', path: '/work/kb' }];
  assert.equal(knowledgeRoot(undefined, roots), undefined);
  assert.equal(knowledgeRoot({ folder: 'Knowledge', include: [] }, roots), '/work/kb');
  assert.equal(knowledgeRoot({ folder: 'knowledge', include: [] }, roots), '/work/kb');
  assert.equal(knowledgeRoot({ folder: 'gone', include: [] }, roots, () => true), undefined, 'a name that is no folder and no absolute path');
  const elsewhere = process.platform === 'win32' ? 'D:\\docs\\kb' : '/docs/kb';
  assert.equal(knowledgeRoot({ folder: elsewhere, include: [] }, roots, path => path === elsewhere), elsewhere);
  assert.equal(knowledgeRoot({ folder: elsewhere, include: [] }, roots, () => false), undefined);
});

test('globs match paths: ** crosses folders, * stays in one', () => {
  assert.ok(globPattern('**/*.md').test('README.md'));
  assert.ok(globPattern('**/*.md').test('docs/srs/OPD/README.md'));
  assert.ok(!globPattern('**/*.md').test('docs/a.png'));
  assert.ok(globPattern('docs/**/*.md').test('docs/a.md'));
  assert.ok(globPattern('docs/**/*.md').test('docs/x/y/a.md'));
  assert.ok(!globPattern('docs/**/*.md').test('handbook/a.md'));
  assert.ok(!globPattern('docs/*.md').test('docs/x/a.md'));
  assert.ok(!globPattern('a.md').test('aXmd'), 'a dot is a dot');
});

test('a remote address is shown without sign-in data', () => {
  assert.equal(publicRemote('https://linh:glpat-SECRET@gitlab.example.com/team/kb.git'), 'https://gitlab.example.com/team/kb');
  assert.equal(publicRemote('git@github.com:team/kb.git'), 'https://github.com/team/kb');
  assert.equal(publicRemote('ssh://git@gitlab.example.com:2222/team/kb.git'), 'https://gitlab.example.com/team/kb');
  assert.equal(publicRemote('https://gitlab.example.com:8443/team/kb/'), 'https://gitlab.example.com:8443/team/kb');
  assert.equal(publicRemote('C:\\repos\\kb'), undefined);
  assert.equal(publicRemote('../kb'), undefined);
  assert.equal(publicRemote(''), undefined);
});

test('the index lists tracked documents the globs match, with title, blob id and last commit, and no content', async t => {
  const repo = repository(t, {
    'AGENTS.md': '# Rules for agents\n\nRead the handbook.\n',
    'handbook/README.md': '---\ntitle: x\n---\n\nIntro line\n\n## Team handbook ##\n',
    'handbook/git.md': 'No heading here, the text is PRIVATE-BODY.\n',
    'docs/srs/OPD/README.md': '# Khám ngoại trú <b>OPD</b>\n',
    'docs/srs/OPD/assets/flow.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]),
    'tools/install.ps1': 'Write-Host hi\n'
  });
  const second = repo.commit({ 'handbook/git.md': '# Git conventions\n\nPRIVATE-BODY\n' }, 'Name the git page');
  writeFileSync(join(repo.clone, 'untracked.md'), '# Not committed\n');

  const index = await knowledgeIndex(repo.clone, readKnowledgeSetting({ folder: 'kb' }), git);
  assert.deepEqual(index.entries.map(item => item.path), ['AGENTS.md', 'docs/srs/OPD/README.md', 'handbook/README.md', 'handbook/git.md']);
  assert.deepEqual(index.entries.map(item => item.title), ['Rules for agents', 'Khám ngoại trú <b>OPD</b>', 'Team handbook', 'Git conventions']);
  assert.equal(index.total, 4);
  assert.equal(index.entry, 'AGENTS.md');
  assert.equal(index.head, second);
  assert.equal(index.branch, 'main');
  assert.deepEqual(index.recent, [second, repo.first]);
  assert.equal(index.remote, undefined, 'a remote that is a folder on this machine is not an address to show');
  const byPath = Object.fromEntries(index.entries.map(item => [item.path, item]));
  assert.equal(byPath['handbook/git.md'].commit, second.slice(0, 12));
  assert.equal(byPath['AGENTS.md'].commit, repo.first.slice(0, 12));
  assert.match(byPath['AGENTS.md'].date, /^\d{4}-\d\d-\d\dT/);
  assert.match(byPath['AGENTS.md'].hash, /^[0-9a-f]{16}$/);
  assert.equal(byPath['AGENTS.md'].size, Buffer.byteLength('# Rules for agents\n\nRead the handbook.\n'));
  assert.ok(!JSON.stringify(index).includes('PRIVATE-BODY'), 'the index carries no document content');

  const narrow = await knowledgeIndex(repo.clone, readKnowledgeSetting({ folder: 'kb', entry: 'handbook/README.md', include: ['handbook/**/*.md'] }), git);
  assert.deepEqual(narrow.entries.map(item => item.path), ['handbook/README.md', 'handbook/git.md']);
  assert.equal(narrow.entry, 'handbook/README.md');
  assert.equal((await knowledgeIndex(repo.clone, readKnowledgeSetting({ folder: 'kb', entry: 'missing.md' }), git)).entry, undefined);

  assert.equal(knowledgeHash(index), knowledgeHash(await knowledgeIndex(repo.clone, readKnowledgeSetting({ folder: 'kb' }), git)));
  assert.notEqual(knowledgeHash(index), knowledgeHash(narrow));
});

test('the section for agents names the path, the entry and the top folders, and stays short', async t => {
  const repo = repository(t, {
    'AGENTS.md': '# Rules\n', 'handbook/README.md': '# Process and conventions\n', 'handbook/git.md': '# Git\n', 'handbook/mr.md': '# MR\n',
    'specs/001-login/spec.md': '# Login\n'
  });
  const index = await knowledgeIndex(repo.clone, readKnowledgeSetting({ folder: 'kb' }), git);
  const text = knowledgeContext(repo.clone, index);
  assert.equal(text, [
    `Team knowledge (read-only): ${repo.clone}`,
    'Start with AGENTS.md. It holds 5 documents: handbook/ (3: Process and conventions), specs/ (1).',
    'Read what the task needs. Change nothing there.'
  ].join('\n'));

  const many = { ...index, total: 5_000, entries: Array.from({ length: 2_000 }, (_, at) => ({ path: `folder-${'x'.repeat(200)}-${at % 40}/doc-${at}.md`, title: 'T', size: 1, hash: 'a' })) };
  assert.ok(knowledgeContext(repo.clone, many).length <= knowledgeLimits.context);
});

test('a clone that is behind and clean is fast-forwarded on request; one with local changes is left alone', async t => {
  const repo = repository(t, { 'README.md': '# Knowledge\n', 'a.md': '# A\n' });
  const other = join(repo.root, 'other');
  run(repo.root, 'clone', '--quiet', repo.origin, other);
  for (const [key, value] of [['user.name', 'Khoa'], ['user.email', 'khoa@example.com'], ['commit.gpgsign', 'false']]) run(other, 'config', key, value);
  writeFileSync(join(other, 'b.md'), '# B\n');
  run(other, 'add', '-A');
  run(other, 'commit', '--quiet', '-m', 'Add B');
  run(other, 'push', '--quiet', 'origin', 'HEAD:main');
  const newest = run(other, 'rev-parse', 'HEAD').trim();

  const stale = await knowledgeState(repo.clone, git, false);
  assert.deepEqual({ behind: stale.behind, fetched: stale.fetched }, { behind: 0, fetched: false }, 'without asking the remote the clone knows nothing new');
  const state = await knowledgeState(repo.clone, git);
  assert.deepEqual({ behind: state.behind, ahead: state.ahead, dirty: state.dirty, fetched: state.fetched, branch: state.branch }, { behind: 1, ahead: 0, dirty: false, fetched: true, branch: 'main' });
  assert.equal(state.head, repo.first);
  assert.ok(canUpdateKnowledge(state));
  assert.match(knowledgeNotice(state), /1 commit behind: run “xDev AI: Update Knowledge Repository”/);
  assert.equal(knowledgeNotice({ ...state, behind: 0 }), undefined);
  assert.equal(knowledgeNotice(undefined), undefined);

  // Local changes: nothing is touched.
  writeFileSync(join(repo.clone, 'a.md'), '# A, edited here\n');
  const dirty = await knowledgeState(repo.clone, git);
  assert.equal(dirty.dirty, true);
  assert.ok(!canUpdateKnowledge(dirty));
  assert.match(knowledgeNotice(dirty), /has local changes: update it by hand/);
  await assert.rejects(updateKnowledge(repo.clone, git), /local changes/);
  assert.equal(run(repo.clone, 'rev-parse', 'HEAD').trim(), repo.first);

  run(repo.clone, 'checkout', '--quiet', '--', 'a.md');
  const updated = await updateKnowledge(repo.clone, git);
  assert.deepEqual({ head: updated.head, behind: updated.behind }, { head: newest, behind: 0 });
  assert.equal((await updateKnowledge(repo.clone, git)).head, newest, 'updating a clone that is up to date changes nothing');

  // Commits of its own: no fast-forward.
  repo.commit({ 'c.md': '# C\n' }, 'Local work');
  writeFileSync(join(other, 'd.md'), '# D\n');
  run(other, 'add', '-A');
  run(other, 'commit', '--quiet', '-m', 'Add D');
  run(other, 'push', '--quiet', 'origin', 'HEAD:main');
  const split = await knowledgeState(repo.clone, git);
  assert.deepEqual({ behind: split.behind, ahead: split.ahead }, { behind: 1, ahead: 1 });
  assert.match(knowledgeNotice(split), /1 ahead: update it by hand/);
  await assert.rejects(updateKnowledge(repo.clone, git), /commits of its own/);
});
