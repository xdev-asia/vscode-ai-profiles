const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const cg = require('../dist/squad-codegraph.js');

async function folders(names) {
  const base = await mkdtemp(join(tmpdir(), 'xdev-cgf-'));
  const roots = [];
  for (const [name, indexed] of names) {
    const path = join(base, name);
    await mkdir(indexed ? join(path, '.codegraph') : path, { recursive: true });
    roots.push({ name, path });
  }
  return { base, roots: cg.labelRoots(roots) };
}

test('CodeGraph is asked for the repository a plan is about, in its own folder', async () => {
  const { base, roots } = await folders([['ai-studio', true], ['vscode-ai-sdlc', true], ['kb', false]]);
  try {
    const asked = [];
    const explore = async folder => { asked.push(folder); return `map of ${folder}`; };
    const second = await cg.exploreRepositories(roots, ['vscode-ai-sdlc'], 'req', { explore, totalMs: 20_000, pauses: new cg.CodegraphPauses() });
    assert.deepEqual(asked, [roots[1].path]);
    assert.equal(second.text, `map of ${roots[1].path}`, 'one repository: the excerpt as it is');
    asked.length = 0;
    const both = await cg.exploreRepositories(roots, ['.', 'vscode-ai-sdlc', 'kb'], 'req', { explore, totalMs: 20_000, pauses: new cg.CodegraphPauses() });
    assert.deepEqual(asked, [roots[0].path, roots[1].path], 'each repository that has CodeGraph, none for kb');
    assert.match(both.text, /^\[\.\]\nmap of .*ai-studio\n\n\[vscode-ai-sdlc\]\nmap of .*vscode-ai-sdlc$/s);
    asked.length = 0;
    assert.equal((await cg.exploreRepositories(roots, ['kb'], 'req', { explore, totalMs: 20_000, pauses: new cg.CodegraphPauses() })).text, undefined);
    assert.deepEqual(asked, []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('a repository inside the first folder falls back to the first folder index, as one folder always did', async () => {
  const { base, roots } = await folders([['ai-studio', true], ['other', true]]);
  try {
    assert.equal(await cg.codegraphFolder(roots, 'apps/web'), roots[0].path);
    assert.equal(await cg.codegraphFolder(roots, 'other/apps/web'), undefined, 'a nested repository of another folder does not use the first folder');
    assert.equal(await cg.codegraphFolder(roots, 'other'), roots[1].path);
    assert.equal(await cg.codegraphFolder(roots, '../x'), undefined);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('a worker of a folder without CodeGraph gets none, and one of an indexed folder gets its own', async () => {
  const { base, roots } = await folders([['ai-studio', true], ['indexed', true], ['plain', false]]);
  try {
    assert.equal(await cg.codegraphFolder(roots, 'plain'), undefined);
    assert.equal(await cg.codegraphFolder(roots, 'indexed'), roots[1].path);
    assert.equal(await cg.codegraphFolder(roots, '.'), roots[0].path);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('repositories share one time limit', async () => {
  const { base, roots } = await folders([['a', true], ['b', true], ['c', true]]);
  try {
    let clock = 0;
    const budgets = [];
    const explore = async (folder, request, options) => { budgets.push(options.timeoutMs); clock += 12_000; return 'ok'; };
    const result = await cg.exploreRepositories(roots, ['.', 'b', 'c'], 'req', { explore, totalMs: 20_000, pauses: new cg.CodegraphPauses(), now: () => clock });
    assert.deepEqual(budgets, [20_000, 8_000], 'the second gets what is left, the third nothing');
    assert.match(result.text, /\[b\]/);
    assert.doesNotMatch(result.text, /\[c\]/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('a slow folder is paused alone', async () => {
  const { base, roots } = await folders([['a', true], ['b', true]]);
  try {
    let clock = 0;
    const pauses = new cg.CodegraphPauses();
    const calls = [];
    const explore = async (folder, request, options) => {
      calls.push(folder);
      if (folder === roots[1].path) { clock += options.timeoutMs; return undefined; }
      return 'fast';
    };
    const run = repos => cg.exploreRepositories(roots, repos, 'req', { explore, totalMs: 20_000, pauses, now: () => clock });
    const first = await run(['b']);
    assert.deepEqual(first.slow, [roots[1].path]);
    assert.equal(first.text, undefined);
    calls.length = 0;
    const next = await run(['.', 'b']);
    assert.deepEqual(calls, [roots[0].path], 'b is skipped while paused, a is still asked');
    assert.equal(next.text, 'fast');
    clock += 10 * 60_000 + 1;
    calls.length = 0;
    await run(['b']);
    assert.deepEqual(calls, [roots[1].path], 'the pause ends');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('the repositories a request names are told apart from those it does not', () => {
  const repos = ['.', 'api', 'web/app'];
  assert.deepEqual(cg.mentionedRepositories(repos, ['change web/app and api']), ['api', 'web/app']);
  assert.deepEqual(cg.mentionedRepositories(repos, ['something']), []);
});
