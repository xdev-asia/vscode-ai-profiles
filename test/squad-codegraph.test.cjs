const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { exploreCode, exploreQuery, findRepositories, labelRoots, resolveRepository, suggestRepository, workspaceRepositories } = require('../dist/squad-codegraph.js');

test('explore queries keep plain words only', () => {
  assert.equal(exploreQuery('--path /etc; rm -rf $(x) thêm màn monthly giống daily'), '--path /etc rm -rf x thêm màn monthly giống daily');
  assert.equal(exploreQuery('`$`'), '');
});

test('CodeGraph context is optional, bounded, and never blocks planning', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'xdev-cg-'));
  try {
    const calls = [];
    const run = async (file, args, options) => { calls.push({ file, args, options }); return '\u001b[1mdailyRules.ts\u001b[0m\n' + 'x'.repeat(7000); };
    assert.equal(await exploreCode(folder, 'daily', { run }), undefined, 'no index, no call');
    assert.equal(calls.length, 0);
    await mkdir(join(folder, '.codegraph'));
    const text = await exploreCode(folder, 'giống daily', { run });
    assert.match(text, /^dailyRules\.ts\n/);
    assert.match(text, /\[Truncated\]$/);
    assert.deepEqual(calls[0].args, ['explore', '--max-files', '6', '-p', folder, '--', 'giống daily']);
    assert.equal(calls[0].options.timeoutMs, 20000);
    assert.equal(await exploreCode(folder, 'x', { run: async () => { throw new Error('timeout'); } }), undefined);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(exploreCode(folder, 'x', { signal: controller.signal, run: async () => { throw new Error('aborted'); } }));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('nested repositories are found and the plan suggests one', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'xdev-repos-'));
  try {
    for (const path of ['apps/web-portal/.git', 'services/billing-api/.git', 'clinic/.git', 'clinic/clinic-web/.git', 'web/node_modules/pkg/.git']) {
      await mkdir(join(folder, path), { recursive: true });
    }
    const repos = await findRepositories(folder, async () => false);
    assert.deepEqual(repos, ['apps/web-portal', 'clinic', 'clinic/clinic-web', 'services/billing-api']);
    assert.deepEqual(await findRepositories(folder, async path => path === folder), ['.']);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  const repos = ['clinic', 'clinic/clinic-web', 'services/billing-api', 'apps/web-portal'];
  assert.equal(suggestRepository(repos, ['Implement in apps/web-portal: add src/pages/invoices/monthly']), 'apps/web-portal');
  assert.equal(suggestRepository(repos, ['Sửa clinic-web để hiển thị', 'clinic-web']), 'clinic/clinic-web');
  assert.equal(suggestRepository(repos, ['No repository here']), undefined);
  assert.equal(suggestRepository(['.'], ['anything']), '.');
});

test('a workspace with several folders lists the repositories of each one', async () => {
  const base = await mkdtemp(join(tmpdir(), 'xdev-roots-'));
  try {
    const first = join(base, 'studio');
    const second = join(base, 'tools');
    const third = join(base, 'other', 'tools');
    for (const path of ['studio/.git', 'studio/docs', 'tools/.git', 'other/tools/api/.git', 'other/tools/web/.git']) {
      await mkdir(join(base, path), { recursive: true });
    }
    const isRepository = async path => path === first || path === second;

    // One folder: the names of today.
    const single = labelRoots([{ name: 'studio', path: first }]);
    assert.deepEqual(await workspaceRepositories(single, isRepository), ['.']);
    assert.equal(resolveRepository(single, '.'), first);
    assert.equal(resolveRepository(single, 'services/api'), join(first, 'services', 'api'));

    // Several folders: the first keeps its names, the others are named after their folder.
    const roots = labelRoots([{ name: 'studio', path: first }, { name: 'tools', path: second }, { name: 'tools', path: third }]);
    assert.deepEqual(roots.map(root => root.label), ['', 'tools', 'tools~2']);
    assert.deepEqual(await workspaceRepositories(roots, isRepository), ['.', 'tools', 'tools~2/api', 'tools~2/web']);
    assert.equal(resolveRepository(roots, '.'), first);
    assert.equal(resolveRepository(roots, 'tools'), second);
    assert.equal(resolveRepository(roots, 'tools~2/api'), join(third, 'api'));
    assert.equal(resolveRepository(roots, 'docs'), join(first, 'docs'), 'a plain path stays in the first folder');

    // A folder named like an entry of the first folder gets another label, so no name means two places.
    const clash = labelRoots([{ name: 'studio', path: first }, { name: 'docs', path: second }], name => name === 'docs');
    assert.deepEqual(clash.map(root => root.label), ['', 'docs~2']);
    assert.equal(resolveRepository(clash, 'docs'), join(first, 'docs'));
    assert.equal(resolveRepository(clash, 'docs~2'), second);

    // Folder names from a .code-workspace file are free text.
    const odd = labelRoots([{ name: 'a', path: first }, { name: ' api/back end ', path: second }, { name: '..', path: third }]);
    assert.deepEqual(odd.map(root => root.label), ['', 'api-back end', 'folder']);

    // A name never leaves its folder.
    assert.equal(resolveRepository(roots, '../outside'), undefined);
    assert.equal(resolveRepository(roots, 'tools/../../outside'), undefined);
    assert.equal(resolveRepository(roots, join(base, 'studio')), undefined, 'absolute paths are refused');
    assert.equal(resolveRepository([], '.'), undefined);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  assert.equal(suggestRepository(['.', 'tools', 'tools~2/api'], ['Change tools~2/api/src/a.ts']), 'tools~2/api');
});
