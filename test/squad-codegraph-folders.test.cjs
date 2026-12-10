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
    assert.deepEqual(first.slow, [{ folder: roots[1].path, ms: 20_000 }]);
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

test('a repository that only got the leftover of the shared time is not paused', async () => {
  const { base, roots } = await folders([['a', true], ['b', true]]);
  try {
    let clock = 0;
    const pauses = new cg.CodegraphPauses();
    const explore = async (folder, request, options) => {
      if (folder === roots[0].path) { clock += 18_000; return 'ok'; }
      clock += options.timeoutMs;
      return undefined;
    };
    const result = await cg.exploreRepositories(roots, ['.', 'b'], 'req', { explore, totalMs: 20_000, pauses, now: () => clock });
    assert.deepEqual(result.slow, [], 'b had 2 s of 20 s');
    assert.equal(pauses.paused(roots[1].path, clock), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('the joined excerpt stays within the limit, each part present', async () => {
  const { base, roots } = await folders([['a', true], ['b', true], ['c', true]]);
  try {
    const explore = async () => 'x'.repeat(6_000);
    const { text } = await cg.exploreRepositories(roots, ['.', 'b', 'c'], 'req', { explore, totalMs: 20_000, pauses: new cg.CodegraphPauses() });
    assert.ok(text.length <= cg.codeContextLimit, `${text.length}`);
    for (const head of ['[.]', '[b]', '[c]']) assert.ok(text.includes(head), head);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('naming a repository puts it first and drops none', () => {
  const repos = ['.', 'api', 'web', 'docs'];
  assert.deepEqual(cg.namedFirst(repos, ['add a web form and update the docs']), ['web', 'docs', '.', 'api']);
  assert.deepEqual(cg.namedFirst(repos, ['the API client']), ['api', '.', 'web', 'docs']);
  assert.deepEqual(cg.namedFirst(repos, ['something']), repos);
  assert.deepEqual(cg.namedFirst(['.'], ['web']), ['.']);
  assert.deepEqual(cg.namedFirst(['x/web-app', 'web'], ['change web/app and x/web-app']), ['x/web-app', 'web']);
});

test('a named repository without an index still leaves the excerpt of the others', async () => {
  const { base, roots } = await folders([['a', true], ['plain', false], ['c', true]]);
  try {
    const asked = [];
    const explore = async folder => { asked.push(folder); return `map ${folder.length}`; };
    const repos = cg.namedFirst(['.', 'plain', 'c'], ['fix plain']);
    const { text } = await cg.exploreRepositories(roots, repos, 'req', { explore, totalMs: 20_000, pauses: new cg.CodegraphPauses() });
    assert.deepEqual(asked, [roots[0].path, roots[2].path]);
    assert.match(text, /\[\.\]/);
    assert.match(text, /\[c\]/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('one folder makes one explore call', async () => {
  const { base, roots } = await folders([['a', true]]);
  try {
    let calls = 0;
    const { text } = await cg.exploreRepositories(roots, cg.namedFirst(['.'], ['anything']), 'req', { explore: async () => { calls++; return 'map'; }, totalMs: 20_000, pauses: new cg.CodegraphPauses() });
    assert.equal(calls, 1);
    assert.equal(text, 'map');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
