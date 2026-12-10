const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { allEnvFiles, envDenyRules, envFilesFor, loadEnv, parseDotenv, validEnvFile } = require('../dist/squad-env.js');
const { workerArguments } = require('../dist/squad-worker.js');
const { Worktrees } = require('../dist/squad-worktree.js');

test('.env files are parsed, kept inside the repository, and never change the worker itself', async t => {
  assert.deepEqual(parseDotenv([
    '# comment', 'export DB_URL="postgres://u:p@db/app"', "TOKEN='a b # c'", 'PLAIN=value # note', 'MULTI="one\\ntwo"', 'bad line', '  SPACED = x  '
  ].join('\n')), { DB_URL: 'postgres://u:p@db/app', TOKEN: 'a b # c', PLAIN: 'value', MULTI: 'one\ntwo', SPACED: 'x' });
  assert.equal(validEnvFile('.env'), true);
  assert.equal(validEnvFile('api/.env.local'), true);
  assert.equal(validEnvFile('../other/.env'), false);
  assert.equal(validEnvFile('/etc/passwd'), false);

  const folder = await mkdtemp(join(tmpdir(), 'squad-env-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, 'services', 'api'), { recursive: true });
  await writeFile(join(folder, 'services', 'api', '.env'), 'DB_URL=postgres://x\nANTHROPIC_API_KEY=k\nCLAUDE_CONFIG_DIR=/x\nCODEX_HOME=/y\nPATH=/evil\nFLAG=1\n');
  await writeFile(join(folder, 'services', 'api', '.env.test'), 'FLAG=2\n');
  const setting = { 'services/api': ['.env', '.env.test', '../escape'], web: ['.env'] };
  const files = envFilesFor(setting, folder, 'services/api');
  assert.deepEqual(files.map(file => [file.file, file.names, file.skipped]), [
    ['.env', ['DB_URL', 'FLAG'], ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PATH']],
    ['.env.test', ['FLAG'], []]
  ]);
  assert.deepEqual(loadEnv(files), { DB_URL: 'postgres://x', FLAG: '2' }, 'later files win; blocked names are left out');
  assert.equal(envFilesFor({ api: ['.env'] }, folder, 'services/api').length, 1, 'a repository can be keyed by its folder name');
  assert.match(allEnvFiles(setting, folder).find(file => file.repo === 'web').problem, /not found/);
  assert.deepEqual(envDenyRules(['/home/u/app/.env']), ['Read(//home/u/app/.env)']);

  // A repository of another workspace folder is read from that folder, not from the first one.
  const other = await mkdtemp(join(tmpdir(), 'squad-env-other-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  await writeFile(join(other, '.env'), 'TOOL=1\n');
  const rootOf = repo => repo === 'tools' ? other : repo === 'gone' ? undefined : join(folder, repo);
  assert.deepEqual(loadEnv(envFilesFor({ tools: ['.env'] }, folder, 'tools', rootOf)), { TOOL: '1' });
  assert.equal(envFilesFor({ tools: ['.env'] }, folder, 'tools', rootOf)[0].path, join(other, '.env'));
  assert.match(envFilesFor({ gone: ['.env'] }, folder, 'gone', rootOf)[0].problem, /not in this workspace/);
  assert.deepEqual(allEnvFiles({ tools: ['.env'], 'services/api': ['.env'] }, folder, rootOf).map(file => file.path),
    [join(other, '.env'), join(folder, 'services', 'api', '.env')]);

  const base = { role: 'Tests', mode: 'work', prompt: 'p', system: 's' };
  const args = workerArguments({ ...base, settings: { budgetUsd: 1, allowedCommands: [], timeoutMs: 1, env: { DB_URL: 'postgres://x' }, denyRead: ['/home/u/app/.env'] } }, { system: '/tmp/x/system.md' });
  assert.ok(args[args.indexOf('--disallowedTools') + 1].split(',').includes('Read(//home/u/app/.env)'));
  assert.ok(!args.join(' ').includes('postgres://x'), 'values never reach the command line');
});

test('a deploy pushes the remote source branch to a new branch and asks GitLab for a merge request into the deploy branch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-deploy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'dev', remote]);
  run(remote, 'config', 'receive.advertisePushOptions', 'true');
  execFileSync('git', ['init', '-q', '-b', 'dev', repo]);
  run(repo, 'config', 'user.email', 'dev@example.com');
  run(repo, 'config', 'user.name', 'Dev');
  await writeFile(join(repo, 'a.txt'), 'one\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-q', '-m', 'init');
  run(repo, 'remote', 'add', 'origin', remote);
  run(repo, 'push', '-q', 'origin', 'dev', 'dev:build-dev');
  await writeFile(join(repo, 'a.txt'), 'two\n');
  run(repo, 'commit', '-q', '-am', 'feature');
  const feature = run(repo, 'rev-parse', 'HEAD');
  run(repo, 'push', '-q', 'origin', 'dev');

  const worktrees = new Worktrees(join(root, 'trees'));
  assert.equal(await worktrees.fetchBranch(repo, 'origin', 'build-dev'), true);
  assert.equal(await worktrees.fetchBranch(repo, 'origin', 'missing'), false);
  assert.equal(await worktrees.fetchBranch(repo, 'origin', '--upload-pack=x'), false);
  await worktrees.fetchBranch(repo, 'origin', 'dev');
  assert.equal(await worktrees.contains(repo, 'origin', 'dev', feature), true);
  assert.equal(await worktrees.contains(repo, 'origin', 'build-dev', feature), false);
  assert.equal(await worktrees.behind(repo, 'origin', 'dev', 'build-dev'), 1);

  await assert.rejects(worktrees.deploy(repo, { from: 'dev', to: 'build-dev', branch: 'xdev/deploy/1', title: 't', mode: 'push' }), /GitLab remote/);
  const result = await worktrees.deploy(repo, { from: 'dev', to: 'build-dev', branch: 'xdev/deploy/12345678', title: 'Deploy dev → build-dev', mode: 'gitlab' });
  assert.deepEqual(result, { remote: 'origin', target: 'build-dev', url: undefined, mergeRequest: true });
  assert.equal(run(remote, 'rev-parse', 'xdev/deploy/12345678'), feature, 'the deploy branch is the remote dev, not the local checkout');
  assert.notEqual(run(remote, 'rev-parse', 'build-dev'), feature, 'nothing is merged');
});

test('the address to open of a deploy target is a plain http or https address, and another value is ignored with the reason', () => {
  const { readOpen } = require('../dist/deploy-link.js');
  assert.deepEqual(readOpen('https://shop.dev.example.com'), { open: 'https://shop.dev.example.com' });
  assert.deepEqual(readOpen(' HTTP://shop.dev.example.com:8080/orders?tab=open#top '), { open: 'http://shop.dev.example.com:8080/orders?tab=open#top' }, 'trimmed, the scheme in lower case');
  assert.equal(readOpen(`https://shop.dev.example.com/${'a'.repeat(271)}`).open.length, 300);
  for (const unset of [undefined, null, '', '   ']) assert.deepEqual(readOpen(unset), {}, `${JSON.stringify(unset)} is not set`);
  const reasons = {
    'Not an http or https address.': ['ftp://shop.dev.example.com', 'javascript:alert(1)', 'shop.dev.example.com', '//shop.dev.example.com', 'https://', 'https://shop.dev.example.com/a b',
      'https://shop.dev.example.com/"x', 'http://shop.dev.example.com:99999/', 7, true, ['https://shop.dev.example.com'], { href: 'https://shop.dev.example.com' }],
    'Carries a user name or a password.': ['https://deploy:hunter2@shop.dev.example.com', 'https://deploy@shop.dev.example.com/', 'https://:hunter2@shop.dev.example.com', 'https://@shop.dev.example.com',
      'https://shop.dev.example.com\\@evil.example.com/'],
    'Longer than 300 characters.': [`https://shop.dev.example.com/${'a'.repeat(272)}`]
  };
  for (const [problem, values] of Object.entries(reasons)) {
    for (const value of values) {
      const read = readOpen(value);
      assert.deepEqual(read, { problem }, JSON.stringify(value));
      assert.ok(!read.problem.includes('hunter2'), 'the reason never repeats the value');
    }
  }
});

/* ---------- Which version runs on the environment: GitLab's record of the deploy, then the health address ---------- */
const request = 'https://gitlab.example.com/shop/api/-/merge_requests/4';
const at = time => new Date(time).toISOString();

/**
 * DeployWatches with stand-ins: `glab api` answers from `gitlab` (an Error is thrown), the health address answers
 * `statuses` in turn (the last one again and again; undefined for no health address), and a clock and timers move
 * only when the test says a minute passed.
 */
function deployHarness() {
  const { DeployWatches } = require('../dist/deploy-link.js');
  const { setImmediate: tick } = require('node:timers/promises');
  const pending = new Map();
  let made = 0, clock = Date.parse('2026-12-10T08:00:00Z');
  const watches = new DeployWatches({
    set: (callback, ms) => { assert.equal(ms, 60_000); pending.set(++made, callback); return made; },
    clear: handle => pending.delete(handle)
  }, () => clock);
  const h = {
    watches, pending, api: [], healthCalls: 0, saved: [], current: true, statuses: [503],
    gitlab: { request: { state: 'opened', target_branch: 'build-dev' }, pipelines: [] },
    get now() { return clock; },
    get last() { return h.saved.at(-1); },
    async settle() { for (let round = 0; round < 5; round++) await tick(); },
    async minute() {
      clock += 60_000;
      const due = [...pending.values()];
      pending.clear();
      for (const callback of due) callback();
      await h.settle();
    },
    async minutes(count) { for (let index = 0; index < count; index++) await h.minute(); },
    async start(options = {}, key = 'r1\nservices/api') {
      watches.watch(key, {
        request, gitlab: true, branch: 'build-dev', ...options,
        api: async (host, endpoint) => {
          h.api.push([host, endpoint]);
          const answer = endpoint.includes('/pipelines?') ? h.gitlab.pipelines : h.gitlab.request;
          if (answer instanceof Error) throw answer;
          return typeof answer === 'string' ? answer : JSON.stringify(answer);
        },
        health: async () => {
          h.healthCalls++;
          const status = h.statuses.length > 1 ? h.statuses.shift() : h.statuses[0];
          return status === undefined ? undefined : { url: 'https://10.0.0.7/healthz', status };
        },
        save: async progress => { h.saved.push(progress); return h.current; }
      });
      await h.settle();
    }
  };
  return h;
}

test('the QR code waits for GitLab: the deploy merge request merged, its pipeline passed, and then a 2xx from the health address', async () => {
  const { deployWatch } = require('../dist/deploy-link.js');
  assert.deepEqual(deployWatch, { everyMs: 60_000, forMs: 2 * 3_600_000, noPipelineMs: 15 * 60_000, errors: 3 });
  const h = deployHarness();
  const merge = 'a'.repeat(40);
  await h.start();
  assert.deepEqual(h.api, [['gitlab.example.com', 'projects/shop%2Fapi/merge_requests/4']], 'the first look is right after the deploy, on the host of the request');
  assert.deepEqual(h.saved, [{ state: 'waiting' }]);
  await h.minute();
  assert.deepEqual([h.api.length, h.last], [2, { state: 'waiting' }], 'once a minute');

  const mergedAt = h.now + 30_000;
  h.gitlab.request = { state: 'merged', target_branch: 'build-dev', merged_at: at(mergedAt), merge_commit_sha: merge, squash_commit_sha: null, sha: 'b'.repeat(40) };
  await h.minute();
  assert.deepEqual(h.api.slice(2), [['gitlab.example.com', 'projects/shop%2Fapi/merge_requests/4'], ['gitlab.example.com', `projects/shop%2Fapi/pipelines?sha=${merge}&ref=build-dev`]]);
  assert.deepEqual(h.last, { state: 'deploying', mergedAt }, 'merged, and no pipeline yet');

  const pipeline = { id: 9, status: 'running', web_url: 'https://gitlab.example.com/shop/api/-/pipelines/9', updated_at: at(h.now) };
  h.gitlab.pipelines = [pipeline, { id: 8, status: 'failed', web_url: 'https://gitlab.example.com/shop/api/-/pipelines/8' }];
  await h.minute();
  assert.deepEqual(h.last, { state: 'deploying', mergedAt, pipeline: { status: 'running', url: pipeline.web_url } }, 'GitLab lists the newest pipeline first');
  assert.deepEqual(h.api.slice(4).map(([, endpoint]) => endpoint), [`projects/shop%2Fapi/pipelines?sha=${merge}&ref=build-dev`], 'the merge request is not asked again');
  assert.equal(h.healthCalls, 0, 'the health address is not called before this run\'s version is live: it would answer for the version before');

  const liveAt = h.now + 20_000;
  h.gitlab.pipelines = [{ ...pipeline, status: 'success', updated_at: at(liveAt) }];
  await h.minute();
  const live = { mergedAt, liveAt, pipeline: { status: 'success', url: pipeline.web_url } };
  assert.deepEqual(h.last, { state: 'down', ...live, health: { url: 'https://10.0.0.7/healthz', status: 503 } });
  const asked = h.api.length;
  h.statuses = [0, 200];
  await h.minute();
  assert.deepEqual(h.last, { state: 'down', ...live, health: { url: 'https://10.0.0.7/healthz', status: 0 } }, 'no answer at all is not up either');
  await h.minute();
  assert.deepEqual(h.last, { state: 'up', ...live, health: { url: 'https://10.0.0.7/healthz', status: 200 } });
  assert.equal(h.api.length, asked, 'once live, only the health address is called');
  await h.minutes(5);
  assert.deepEqual([h.saved.length, h.healthCalls, h.watches.keys(), h.pending.size], [7, 3, [], 0], 'nothing after the first 2xx');
  assert.ok(h.saved.every(progress => progress.state !== 'up' || progress.liveAt), 'never up without live');
});

test('a closed request or a failed pipeline ends the watch, and so does an unknown version: no glab, no GitLab, a link it cannot read, or three errors in a row', async () => {
  const { GlabMissing } = require('../dist/deploy-link.js');
  const merged = { state: 'merged', target_branch: 'build-dev', merged_at: '2026-12-10T07:58:00Z', merge_commit_sha: 'c'.repeat(40) };
  const ends = async (h, expected, message) => {
    assert.deepEqual(h.last, expected, message);
    assert.deepEqual([h.watches.keys(), h.pending.size, h.healthCalls], [[], 0, 0], `${message}: the watch ends, and the health address is not called`);
  };

  const closed = deployHarness();
  closed.gitlab.request = { state: 'closed', target_branch: 'build-dev' };
  await closed.start();
  await ends(closed, { state: 'closed' }, 'closed without a merge');

  for (const status of ['failed', 'canceled', 'skipped']) {
    const failed = deployHarness();
    failed.gitlab.request = merged;
    failed.gitlab.pipelines = [{ id: 3, status, web_url: 'https://gitlab.example.com/shop/api/-/pipelines/3' }];
    await failed.start();
    await ends(failed, { state: 'pipelineFailed', mergedAt: Date.parse(merged.merged_at), pipeline: { status, url: 'https://gitlab.example.com/shop/api/-/pipelines/3' } }, `a ${status} pipeline`);
  }

  const missing = deployHarness();
  missing.gitlab.request = new GlabMissing('glab was not found. Install the GitLab CLI (glab) on the workspace host, or set xdevAi.sdlc.gitlabCli to its path.');
  await missing.start();
  await ends(missing, { state: 'unknown', reason: missing.gitlab.request.message }, 'without glab');
  assert.equal(missing.api.length, 1, 'no second try without glab');

  for (const [options, reason] of [
    [{ gitlab: false, request: 'https://github.com/shop/api/pull/4' }, 'The merge request is not on GitLab.'],
    [{ request: undefined }, 'The link of the merge request cannot be read.'],
    [{ request: 'https://gitlab.example.com/shop/api/-/merge_requests/new?merge_request%5Bsource_branch%5D=xdev%2Fdeploy%2F1' }, 'The link of the merge request cannot be read.']
  ]) {
    const unread = deployHarness();
    await unread.start(options);
    await ends(unread, { state: 'unknown', reason }, reason);
    assert.deepEqual(unread.api, [], 'GitLab is not asked');
  }

  const elsewhere = deployHarness();
  elsewhere.gitlab.request = { ...merged, target_branch: 'main' };
  await elsewhere.start();
  await ends(elsewhere, { state: 'unknown', reason: 'The merge request goes into main, not build-dev.' }, 'a request into another branch');

  // Errors: the state stays as it was; three in a row make it unknown, and an answer between them starts the count again.
  const errors = deployHarness();
  errors.gitlab.request = new Error('500 Internal Server Error');
  await errors.start();
  await errors.minute();
  assert.deepEqual([errors.saved, errors.watches.keys().length], [[], 1], 'two errors: nothing is known yet, and the watch goes on');
  errors.gitlab.request = { state: 'opened', target_branch: 'build-dev' };
  await errors.minute();
  errors.gitlab.request = 'not JSON';
  await errors.minutes(2);
  assert.deepEqual([errors.last, errors.watches.keys().length], [{ state: 'waiting' }, 1]);
  await errors.minute();
  assert.equal(errors.last.state, 'unknown');
  assert.match(errors.last.reason, /^GitLab answered with an error 3 times in a row: /);
  await ends(errors, errors.last, 'three errors in a row');
});

test('a merge without a pipeline counts as the deploy after 15 minutes, and the commit whose pipeline is read is the one the merge left on the branch', async () => {
  const h = deployHarness();
  const mergedAt = h.now;
  h.gitlab.request = { state: 'merged', target_branch: 'build-dev', merged_at: at(mergedAt), merge_commit_sha: 'd'.repeat(40) };
  h.statuses = [200];
  await h.start();
  await h.minutes(14);
  assert.deepEqual([h.last, h.healthCalls], [{ state: 'deploying', mergedAt }, 0], '14 minutes after the merge, still no pipeline');
  await h.minute();
  assert.deepEqual(h.last, { state: 'up', mergedAt, liveAt: mergedAt, health: { url: 'https://10.0.0.7/healthz', status: 200 } }, 'live from the merge, and no pipeline');

  // A merge commit when there is one (with a squash too); the squashed commit after a fast-forward; else the request's last commit.
  for (const [fields, commit] of [
    [{ merge_commit_sha: 'e'.repeat(40), squash_commit_sha: 'f'.repeat(40), sha: '1'.repeat(40) }, 'e'.repeat(40)],
    [{ merge_commit_sha: null, squash_commit_sha: 'f'.repeat(40), sha: '1'.repeat(40) }, 'f'.repeat(40)],
    [{ merge_commit_sha: null, squash_commit_sha: null, sha: '1'.repeat(40) }, '1'.repeat(40)]
  ]) {
    const squash = deployHarness();
    squash.gitlab.request = { state: 'merged', target_branch: 'build-dev', merged_at: at(squash.now), ...fields };
    await squash.start();
    assert.equal(squash.api[1][1], `projects/shop%2Fapi/pipelines?sha=${commit}&ref=build-dev`, JSON.stringify(fields));
  }
  const none = deployHarness();
  none.gitlab.request = { state: 'merged', target_branch: 'build-dev', merged_at: at(none.now), merge_commit_sha: null };
  await none.start();
  assert.deepEqual([none.saved, none.watches.keys().length], [[], 1], 'a merge without a commit is an error, not a deploy');
});

test('the watch lasts 2 hours, starts again a minute later when the version is already live, ends when the deploy is gone, and a newer deploy replaces it', async () => {
  const live = { mergedAt: Date.parse('2026-12-10T07:00:00Z'), liveAt: Date.parse('2026-12-10T07:05:00Z'), pipeline: { status: 'success', url: 'https://gitlab.example.com/shop/api/-/pipelines/9' } };
  const down = deployHarness();
  await down.start({ known: live });
  await down.minutes(119);
  assert.deepEqual([down.healthCalls, down.watches.keys().length, down.api.length], [120, 1, 0], 'what an earlier watch learned is not asked again');
  await down.minute();
  await down.minutes(10);
  assert.deepEqual([down.healthCalls, down.watches.keys(), down.last.state], [121, [], 'down'], 'once a minute for 2 hours, then no more');

  const again = deployHarness();
  again.statuses = [200];
  await again.start({ known: live, wait: true });
  assert.deepEqual([again.healthCalls, again.pending.size], [0, 1], 'the health check that started it again was just made');
  await again.minute();
  assert.deepEqual([again.last, again.watches.keys()], [{ state: 'up', ...live, health: { url: 'https://10.0.0.7/healthz', status: 200 } }, []]);

  const without = deployHarness();
  without.statuses = [undefined];
  await without.start({ known: live });
  assert.deepEqual([without.last, without.watches.keys()], [{ state: 'deployed', ...live }, []], 'without a health address: deployed, and nothing says it answers');

  // The run was removed, or deployed again since: the record says so and the watch ends.
  const gone = deployHarness();
  gone.current = false;
  await gone.start();
  assert.deepEqual([gone.saved.length, gone.watches.keys(), gone.pending.size], [1, [], 0]);

  // A newer deploy of the same run and repository replaces the watch; another repository keeps its own.
  const h = deployHarness();
  await h.start({}, 'r3\n.');
  await h.start({}, 'r3\nweb');
  await h.start({ request: 'https://gitlab.example.com/shop/web/-/merge_requests/8' }, 'r3\n.');
  assert.deepEqual([h.watches.keys().sort(), h.pending.size, h.watches.watching('r3\n.'), h.watches.watching('r9\n.')], [['r3\n.', 'r3\nweb'], 2, true, false]);
  await h.minute();
  assert.deepEqual(h.api.slice(3).map(([, endpoint]) => endpoint).sort(), ['projects/shop%2Fapi/merge_requests/4', 'projects/shop%2Fweb/merge_requests/8']);

  // A look that is out while the watch is stopped starts no other.
  let release;
  h.watches.watch('r4\n.', { request, gitlab: true, branch: 'build-dev', api: () => new Promise(resolve => { release = resolve; }), health: async () => undefined, save: async () => true });
  h.watches.stop('r4\n.');
  release(JSON.stringify({ state: 'opened', target_branch: 'build-dev' }));
  await h.settle();
  assert.equal(h.watches.watching('r4\n.'), false);
  h.watches.dispose();
  assert.deepEqual([h.watches.keys(), h.pending.size], [[], 0]);
});

test('the link of a GitLab merge request gives its host, project and number, and anything else gives nothing', () => {
  const { mergeRequestRef } = require('../dist/deploy-link.js');
  assert.deepEqual(mergeRequestRef(request), { host: 'gitlab.example.com', project: 'shop/api', iid: 4 });
  assert.deepEqual(mergeRequestRef('https://GitLab.Example.com:8443/group/sub/project.x/-/merge_requests/12/diffs?view=inline#note_1'), { host: 'gitlab.example.com:8443', project: 'group/sub/project.x', iid: 12 });
  assert.deepEqual(mergeRequestRef('http://gitlab.local/a/b_c/merge_requests/3'), { host: 'gitlab.local', project: 'a/b_c', iid: 3 }, 'the older form, without "-"');
  for (const bad of [undefined, '', 7, 'https://gitlab.example.com/shop/api/-/merge_requests/new?merge_request%5Bsource_branch%5D=x', 'https://github.com/shop/api/pull/4',
    'https://gitlab.example.com/api/-/merge_requests/4', 'https://gitlab.example.com/shop/api/-/merge_requests/0', 'https://gitlab.example.com/shop/api/-/merge_requests/',
    'ftp://gitlab.example.com/shop/api/-/merge_requests/4', 'https://deploy:hunter2@gitlab.example.com/shop/api/-/merge_requests/4', 'https://gitlab.example.com/shop/a%20pi/-/merge_requests/4',
    'https://gitlab.example.com/shop/../api/-/merge_requests/4', `https://gitlab.example.com/shop/api/-/merge_requests/4${'0'.repeat(10)}`]) {
    assert.equal(mergeRequestRef(bad), undefined, JSON.stringify(bad));
  }
});

test('a worker step is told which variables are set, never their values', async () => {
  const { setImmediate: tick } = require('node:timers/promises');
  const { Accounts } = require('../dist/accounts.js');
  const { SquadChat } = require('../dist/squad-chat.js');
  const { SquadStore } = require('../dist/squad.js');
  const values = new Map();
  const storage = { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  const roles = ['Lead', 'Implement', 'Review', 'Tests'];
  const profiles = roles.map((role, index) => ({ provider: 'claude', name: role, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000` }));
  for (const [index, role] of roles.entries()) await squad.save(role, { account: `claude:0000000${index}-0000-0000-0000-000000000000`, brief: '', status: 'Ready', blocker: '' });
  const requests = [];
  const ok = output => JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0, structured_output: output });
  const host = {
    profiles: async () => profiles, executable: async () => '/bin/claude', folder: () => '/repo',
    settings: role => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, ...(role === 'Implement' ? { env: { DB_URL: 'postgres://secret' } } : {}) }),
    run: async request => {
      requests.push(request);
      return request.mode === 'plan' ? ok({ reply: 'One step', tasks: [{ role: 'Implement', brief: 'Do it' }] })
        : ok({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
    },
    worktrees: {
      async create(folder, id) { return { repo: folder, path: `/wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'b' }; },
      async remove() {}, async commit() { return { commit: 'c', stat: '', files: 0 }; },
      async changes() { return []; }, async changedFiles() { return []; }, async discard() {}
    }
  };
  const chat = new SquadChat(storage, accounts, squad, () => {}, host);
  await chat.send('Do something');
  while (chat.snapshot().busy) await tick();
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  const step = requests.find(request => request.mode === 'work');
  assert.deepEqual(JSON.parse(step.prompt).environment_variables.names, ['DB_URL']);
  assert.ok(!step.prompt.includes('postgres://secret'));
  assert.equal(step.settings.env.DB_URL, 'postgres://secret', 'the value reaches the process environment through settings');
});

test('a repository without the configured base branch starts from its remote default branch and says so', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-base-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'ops');
  const remote = join(root, 'ops.git');
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, repo], { stdio: 'ignore' });
  run(repo, 'config', 'user.email', 'dev@example.com');
  run(repo, 'config', 'user.name', 'Dev');
  await writeFile(join(repo, 'a.txt'), 'one\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-q', '-m', 'init');
  run(repo, 'push', '-q', 'origin', 'main');
  run(repo, 'remote', 'set-head', 'origin', 'main');
  run(repo, 'checkout', '-q', '-b', 'feature');

  const worktrees = new Worktrees(join(root, 'trees'));
  const tree = await worktrees.create(repo, 'abcdef12-0000', undefined, 'origin/dev');
  assert.equal(tree.source, 'main');
  assert.equal(tree.fallbackFrom, 'origin/dev');
  assert.equal(tree.base, run(repo, 'rev-parse', 'origin/main'));
  const exact = await worktrees.create(repo, 'abcdef13-0000', undefined, 'origin/main');
  assert.equal(exact.fallbackFrom, undefined);
  assert.equal(await worktrees.hasRemoteBranch(repo, 'origin', 'main'), true);
  assert.equal(await worktrees.hasRemoteBranch(repo, 'origin', 'dev'), false);
  run(repo, 'remote', 'remove', 'origin');
  await assert.rejects(worktrees.create(repo, 'abcdef14-0000', undefined, 'origin/dev'), /not a valid base branch|does not exist/);
});
