// The team branch on real git: a bare remote and two clones, written with plumbing and never touching the working tree.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { TeamBranch, gitIn } = require('../dist/team-git.js');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'xdev-team-'));
  const remote = join(root, 'remote.git');
  git(root, 'init', '--quiet', '--bare', '-b', 'main', remote);
  const clone = (name) => {
    const dir = join(root, name);
    git(root, 'clone', '--quiet', remote, dir);
    git(dir, 'config', 'user.email', `${name}@example.com`);
    git(dir, 'config', 'user.name', name);
    return dir;
  };
  const a = clone('a');
  writeFileSync(join(a, 'app.txt'), 'v1\n');
  git(a, 'add', '.');
  git(a, 'commit', '--quiet', '-m', 'app');
  git(a, 'push', '--quiet', 'origin', 'main');
  const b = clone('b');
  const branch = (dir) => new TeamBranch(gitIn(dir), join(root, `${dir.slice(-1)}.index`));
  return { root, remote, a, b, branchA: branch(a), branchB: branch(b), done: () => rmSync(root, { recursive: true, force: true }) };
}

test('a member publishes, a teammate reads it, and the working tree, index, and branch stay as they were', async (t) => {
  const s = setup();
  t.after(s.done);
  writeFileSync(join(s.a, 'app.txt'), 'edited, not staged\n');
  writeFileSync(join(s.a, 'new.txt'), 'staged\n');
  git(s.a, 'add', 'new.txt');
  const before = { status: git(s.a, 'status', '--porcelain'), head: git(s.a, 'rev-parse', 'HEAD'), branch: git(s.a, 'branch', '--show-current') };

  assert.equal(await s.branchB.fetch(), undefined, 'no branch yet');
  assert.deepEqual([...(await s.branchB.read(['members/'])).entries()], []);
  const first = await s.branchA.write({ 'members/aaaaaaaaaaaa.json': '{"name":"A"}\n' }, 'Squad board of A');
  assert.match(first, /^[0-9a-f]{40}$/);
  assert.deepEqual({ status: git(s.a, 'status', '--porcelain'), head: git(s.a, 'rev-parse', 'HEAD'), branch: git(s.a, 'branch', '--show-current') }, before);
  assert.equal(readFileSync(join(s.a, 'app.txt'), 'utf8'), 'edited, not staged\n');

  await s.branchB.fetch();
  assert.deepEqual(Object.fromEntries(await s.branchB.read(['members/'])), { 'members/aaaaaaaaaaaa.json': '{"name":"A"}\n' });
  assert.match(git(s.remote, 'log', '-1', '--format=%s', 'xdev-squad'), /^Squad board of A \[skip ci\]$/);
  assert.equal(git(s.remote, 'rev-list', '--max-parents=0', 'xdev-squad'), first, 'the branch has its own history, not main\'s');
  assert.equal(await s.branchA.write({ 'members/aaaaaaaaaaaa.json': '{"name":"A"}\n' }, 'same'), first, 'nothing changed, nothing pushed');
});

test('writes from two members in turn keep each other\'s files, and a push that lost the race is written again', async (t) => {
  const s = setup();
  t.after(s.done);
  await s.branchA.write({ 'members/aaaaaaaaaaaa.json': 'A1' }, 'A');
  await s.branchB.fetch(); // B's view is now behind once A writes again.
  await s.branchA.write({ 'members/aaaaaaaaaaaa.json': 'A2', 'actions/bbbbbbbbbbbb/1-x.json': 'req' }, 'A again');
  // B commits on its old view; the push is rejected, so B fetches and writes on A's commit.
  await s.branchB.write({ 'members/bbbbbbbbbbbb.json': 'B1', 'actions/bbbbbbbbbbbb/1-x.json': null }, 'B');
  await s.branchA.fetch();
  assert.deepEqual(Object.fromEntries(await s.branchA.read(['members/', 'actions/'])), { 'members/aaaaaaaaaaaa.json': 'A2', 'members/bbbbbbbbbbbb.json': 'B1' });
  assert.deepEqual(Object.fromEntries(await s.branchA.read(['actions/bbbbbbbbbbbb/'])), {}, 'B removed the request it handled');
  assert.equal(git(s.remote, 'rev-list', '--count', 'xdev-squad'), '3');
});

test('two members writing at the same moment both land', async (t) => {
  const s = setup();
  t.after(s.done);
  await s.branchA.write({ 'members/aaaaaaaaaaaa.json': 'A0' }, 'A');
  await Promise.all([
    s.branchA.write({ 'members/aaaaaaaaaaaa.json': 'A1' }, 'A'),
    s.branchB.write({ 'members/bbbbbbbbbbbb.json': 'B1' }, 'B')
  ]);
  await s.branchA.fetch();
  assert.deepEqual(Object.fromEntries(await s.branchA.read(['members/'])), { 'members/aaaaaaaaaaaa.json': 'A1', 'members/bbbbbbbbbbbb.json': 'B1' });
});

test('a rejected push is recognised even when git adds its advice', async (t) => {
  const s = setup();
  t.after(s.done);
  git(s.b, 'config', 'advice.pushUpdateRejected', 'true');
  git(s.b, 'config', 'advice.pushNonFFCurrent', 'true');
  git(s.b, 'config', 'advice.pushFetchFirst', 'true');
  await s.branchA.write({ 'members/aaaaaaaaaaaa.json': 'A0' }, 'A');
  await s.branchB.fetch();
  // Each push of B races a write of A that lands first.
  let raced = 0;
  const racing = new TeamBranch(async (args, options) => {
    if (args[0] === 'push' && raced++ === 0) await s.branchA.write({ 'members/aaaaaaaaaaaa.json': 'A1' }, 'A');
    return gitIn(s.b)(args, options);
  }, join(s.root, 'race.index'));
  await racing.write({ 'members/bbbbbbbbbbbb.json': 'B1' }, 'B');
  await s.branchA.fetch();
  assert.deepEqual(Object.fromEntries(await s.branchA.read(['members/'])), { 'members/aaaaaaaaaaaa.json': 'A1', 'members/bbbbbbbbbbbb.json': 'B1' });
  await assert.rejects(gitIn(s.b)(['push', 'origin', 'refs/heads/nope:refs/heads/x']), error => !/^hint:/.test(error.message));
});

test('bad paths and names are refused before git runs', async (t) => {
  const s = setup();
  t.after(s.done);
  await assert.rejects(s.branchA.write({ '../escape.json': 'x' }, 'bad'), /Invalid path/);
  await assert.rejects(s.branchA.write({ 'members/../x.json': 'x' }, 'bad'), /Invalid path/);
  assert.throws(() => new TeamBranch(gitIn(s.a), 'i', 'origin; rm', 'xdev-squad'), /Invalid/);
  assert.throws(() => new TeamBranch(gitIn(s.a), 'i', 'origin', '../main'), /Invalid/);
});
