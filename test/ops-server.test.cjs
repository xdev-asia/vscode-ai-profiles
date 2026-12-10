const assert = require('node:assert/strict');
const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const { Library } = require('../server/library.cjs');
const { createOps } = require('../server/ops-server.cjs');
const { readPayload, PayloadError } = require('../server/store.cjs');

const projectA = 'a'.repeat(16), projectB = 'b'.repeat(16);
const password = 'correct horse 1';

/** A server on a free port with its own data folder, and a clock the test moves. */
async function serve(t, dataDir = mkdtempSync(join(tmpdir(), 'xdev-ops-'))) {
  const clock = { now: Date.parse('2026-12-09T08:00:00Z') };
  const ops = createOps({ dataDir, scryptN: 1024, log: () => {}, now: () => clock.now });
  const server = http.createServer(ops.handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    ops.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  };
  t.after(async () => {
    await stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  /** One browser: keeps its cookie and sends the header the page sends. */
  const browser = () => {
    const jar = { cookie: '' };
    const call = async (path, body, method, headers = {}) => {
      const response = await fetch(base + path, {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: { 'X-Requested-With': 'xdev-ops', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(jar.cookie ? { Cookie: jar.cookie } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined
      });
      const set = response.headers.get('set-cookie');
      if (set) jar.cookie = set.split(';')[0];
      return { status: response.status, data: await response.json().catch(() => null), headers: response.headers };
    };
    call.jar = jar;
    return call;
  };
  /** One machine: sends with its token. */
  const machine = token => async (path, body) => {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };
  return { ops, base, clock, dataDir, browser, machine, stop };
}

async function withAdmin(t, dataDir) {
  const site = await serve(t, dataDir);
  const admin = site.browser();
  const made = await admin('/api/setup', { code: site.ops.setupCode(), username: 'admin', name: 'Quản trị', password });
  assert.equal(made.status, 200);
  const addUser = async (username, role, projects) => {
    assert.equal((await admin('/api/admin/users', { username, name: username.toUpperCase(), role, password, ...(projects ? { projects } : {}) })).status, 200);
    const page = site.browser();
    assert.equal((await page('/api/login', { username, password })).status, 200);
    return page;
  };
  const addMachine = async (owner, label = `${owner}-pc`) => {
    const { data } = await admin('/api/admin/machines', { label, owner });
    assert.match(data.token, /^xdo_[A-Za-z0-9_-]{43}$/);
    return { id: data.machine.id, token: data.token, send: site.machine(data.token) };
  };
  return { ...site, admin, addUser, addMachine };
}

function picture(now, project, extra = {}) {
  return {
    v: 1, extension: '0.38.0', project: { id: project, name: project === projectA ? 'shop-api' : 'billing' }, planTasks: 0,
    runs: [{
      id: 'run-1', title: 'Add /healthz', status: 'active', state: 'working', step: 0, startedAt: new Date(now - 600_000).toISOString(), branch: 'xdev/squad/run-1',
      steps: [
        { role: 'Implement', model: 'opus', effort: 'high', status: 'running', attempts: 1, costUsd: 1.25, tokens: 12_000, ms: 300_000 },
        { role: 'Review', model: 'sonnet', effort: 'default', status: 'pending', attempts: 0, costUsd: 0, tokens: 0, ms: 0 }
      ]
    }],
    workflow: { id: 'wf-1', title: 'Readiness', stages: ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release'], stage: 1, draft: false, planWaiting: false, runs: ['run-1'], startedAt: new Date(now - 9_000_000).toISOString() },
    accounts: [{ name: 'Claude Max', provider: 'Claude Code', plan: 'max', state: 'ok', windows: [{ label: '5h', usedPercent: 42.5 }] }],
    audit: [{ at: new Date(now - 1000).toISOString(), source: 'mcp', action: 'squad_run_step', ok: true }],
    ...extra
  };
}
const live = (now, count) => [{
  run: 'run-1', step: 0, role: 'Implement', since: now - 300_000, counts: { reads: count, edits: 0, commands: 0, problems: 0 },
  items: Array.from({ length: count }, (_, index) => ({ n: index + 1, kind: index % 2 ? 'edit' : 'read', text: `src/file-${index + 1}.ts`, time: now - 1000 }))
}];

test('the first admin needs the setup code, and the pages need a session', async t => {
  const { ops, base, browser, clock } = await serve(t);
  const page = browser();
  assert.deepEqual((await page('/api/session')).data, { user: null, setup: true });
  assert.equal((await page('/api/state')).status, 401);
  assert.equal((await page('/api/setup', { code: 'wrong', username: 'admin', name: 'A', password })).status, 403);
  assert.equal((await page('/api/setup', { code: ops.setupCode(), username: 'admin', name: 'A', password: 'short' })).status, 400, 'a short password is refused');
  assert.equal((await page('/api/setup', { code: ops.setupCode(), username: 'Bad Name', name: 'A', password })).status, 400);

  const made = await page('/api/setup', { code: ops.setupCode(), username: 'admin', name: 'Quản trị', password });
  assert.deepEqual(made.data.user, { username: 'admin', name: 'Quản trị', role: 'Admin', owner: true }, 'the first admin owns the server');
  assert.deepEqual(made.data.workspaces.map(space => [space.name, space.role]), [['Workspace', 'Admin']], 'and gets a first workspace');
  const cookie = made.headers.get('set-cookie');
  assert.match(cookie, /^xdev_ops=[^;]+; /);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.equal(ops.setupCode(), undefined, 'the code works once');
  assert.equal((await browser()('/api/setup', { code: 'anything', username: 'second', name: 'B', password })).status, 409);
  assert.equal((await page('/api/state')).status, 200);

  // A change must come from the site's own page.
  assert.equal((await page('/api/logout', {}, 'POST', { 'X-Requested-With': 'other' })).status, 403);
  assert.equal((await page('/api/logout', {}, 'POST', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await page('/api/state')).status, 200, 'still signed in');

  assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true }, 'a probe needs no session');
  // Static files: only the page's own, with the headers that keep scripts of others out.
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
  assert.match((await fetch(`${base}/app.js`)).headers.get('content-type'), /javascript/);
  for (const path of ['/store.cjs', '/../store.cjs', '/%2e%2e/store.cjs', '/users.json', '/app.js/..%2f..%2fstore.cjs']) assert.equal((await fetch(base + path)).status, 404, path);

  // A session ends after twelve idle hours, and after signing out.
  clock.now += 13 * 3_600_000;
  assert.equal((await page('/api/state')).status, 401);
  assert.equal((await page('/api/login', { username: 'admin', password })).status, 200);
  assert.equal((await page('/api/logout', {})).status, 200);
  assert.equal((await page('/api/state')).status, 401);
});

test('wrong passwords are slowed down, and one message covers an unknown user and a wrong password', async t => {
  const { browser, clock, admin, addUser } = await withAdmin(t);
  await addUser('linh', 'Member');
  const page = browser();
  const unknown = await page('/api/login', { username: 'nobody', password });
  const wrong = await page('/api/login', { username: 'linh', password: 'not the password' });
  assert.equal(unknown.status, 401);
  assert.deepEqual(unknown.data, wrong.data);
  for (let attempt = 0; attempt < 4; attempt++) assert.equal((await page('/api/login', { username: 'linh', password: 'nope nope nope' })).status, 401);
  assert.equal((await page('/api/login', { username: 'linh', password })).status, 429, 'the right password waits too');
  clock.now += 16 * 60_000;
  assert.equal((await page('/api/login', { username: 'linh', password })).status, 200);

  // Changing the password needs the current one and signs the other browsers out.
  const other = browser();
  await other('/api/login', { username: 'linh', password });
  assert.equal((await page('/api/password', { current: 'wrong wrong wrong', next: 'a brand new pass' })).status, 403);
  assert.equal((await page('/api/password', { current: password, next: 'a brand new pass' })).status, 200);
  assert.equal((await page('/api/state')).status, 200);
  assert.equal((await other('/api/state')).status, 401);
  assert.equal((await browser()('/api/login', { username: 'linh', password })).status, 401);

  // Only an admin manages users and machines.
  assert.equal((await page('/api/admin')).status, 403);
  assert.equal((await page('/api/admin/machines', { label: 'x', owner: 'linh' })).status, 403);
  assert.equal((await admin('/api/admin/users/admin', undefined, 'DELETE')).status, 400, 'not oneself');
  assert.equal((await admin('/api/admin/users/admin', { role: 'Member' }, 'PUT')).status, 400, 'one admin must remain');
  assert.equal((await admin('/api/admin/users/linh', { disabled: true }, 'PUT')).status, 200);
  assert.equal((await page('/api/state')).status, 401, 'a locked user is signed out');
});

test('a machine sends its picture: runs, cost by day, the workflow, documents, and the live log', async t => {
  const { clock, admin, addMachine, machine, dataDir } = await withAdmin(t);
  const pc = await addMachine('admin', 'PC-1');
  assert.equal((await machine('xdo_' + 'x'.repeat(43))('/api/ingest')).status, 401);
  assert.equal((await machine('not-a-token')('/api/ingest', picture(clock.now, projectA))).status, 401);
  assert.deepEqual((await pc.send('/api/ingest')).data, { ok: true, service: 'xdev-ops', user: 'Quản trị', machine: 'PC-1', workspace: 'Workspace' });
  assert.equal((await pc.send('/api/ingest', { v: 2 })).status, 400);
  assert.equal((await pc.send('/api/ingest', { ...picture(clock.now, projectA), project: { id: '../etc', name: 'x' } })).status, 400);

  const documents = [{ workflow: 'wf-1', name: 'Requirements', text: 'REQ-1: the service answers /healthz' }];
  const first = await pc.send('/api/ingest', picture(clock.now, projectA, { live: live(clock.now, 2), documents }));
  assert.equal(first.status, 200);
  assert.deepEqual([first.data.runs, first.data.documents, first.data.log], [1, 1, 2]);

  // The same picture again adds nothing; more cost and one more line add only the difference.
  clock.now += 30_000;
  const again = picture(clock.now - 30_000, projectA, { live: live(clock.now - 30_000, 3), documents });
  again.runs[0].steps[0].costUsd = 2;
  again.runs[0].steps[0].tokens = 20_000;
  const second = await pc.send('/api/ingest', again);
  assert.deepEqual([second.data.documents, second.data.log], [0, 1]);

  const { data: state } = await admin('/api/state');
  assert.deepEqual({ ...state.me, workspace: state.me.workspace.name }, { username: 'admin', name: 'Quản trị', role: 'Admin', details: true, workspace: 'Workspace' });
  assert.deepEqual(state.projects, [{ id: projectA, name: 'shop-api' }]);
  assert.equal(state.runs.length, 1);
  const [run] = state.runs;
  assert.equal(run.title, 'Add /healthz');
  assert.equal(run.state, 'working');
  assert.equal(run.machine, 'PC-1');
  assert.equal(run.cost, 2);
  assert.equal(run.lines, 4, 'three lines and the line that says which step they belong to');
  assert.deepEqual(run.live.tail.filter(item => item.k !== 'step').map(item => item.x), ['src/file-1.ts', 'src/file-2.ts', 'src/file-3.ts']);
  assert.deepEqual(run.live.tail.filter(item => item.k === 'step').map(item => item.x), ['Implement · bước 1']);
  assert.equal(state.daily.length, 1);
  assert.deepEqual(state.daily[0].g, [['Implement', 'opus', 'high', 2, 20_000, 1]], 'cost is counted once, however often it is sent');
  assert.deepEqual(state.workflows.map(item => [item.title, item.stage, item.docs.map(doc => doc.name)]), [['Readiness', 1, ['Requirements']]]);
  assert.deepEqual(state.accounts.map(item => [item.name, item.windows[0].used]), [['Claude Max', 42.5]]);
  assert.deepEqual(state.audit.map(item => item.action), ['squad_run_step'], 'an entry sent twice is kept once');

  // A page that has the first two lines (the step's heading and one call) asks for what came after them.
  const log = await admin(`/api/log?run=${encodeURIComponent(run.key)}&after=2`);
  assert.equal(log.data.next, 4);
  assert.deepEqual(log.data.lines.filter(item => item.k !== 'step').map(item => [item.k, item.x]), [['edit', 'src/file-2.ts'], ['read', 'src/file-3.ts']]);
  assert.equal(log.data.working, true);
  assert.equal((await admin('/api/log?run=nope')).status, 404);
  assert.equal((await admin(`/api/document?workflow=${encodeURIComponent(state.workflows[0].key)}&name=Requirements`)).data.text, 'REQ-1: the service answers /healthz');
  assert.equal((await admin(`/api/document?workflow=${encodeURIComponent(state.workflows[0].key)}&name=..%2Fusers`)).status, 404);

  // A run the machine no longer lists is over; a machine that went quiet shows as stale.
  clock.now += 60_000;
  await pc.send('/api/ingest', picture(clock.now, projectA, { runs: [] }));
  assert.equal((await admin('/api/state')).data.runs[0].status, 'stopped');

  // Tokens are kept as hashes only, and passwords are never stored in the clear.
  const stored = readdirSync(dataDir).filter(name => name.endsWith('.json')).map(name => readFileSync(join(dataDir, name), 'utf8')).join('\n');
  assert.ok(!stored.includes(pc.token));
  assert.ok(!stored.includes(password));
});

test('what was received survives a restart, and a revoked machine is refused', async t => {
  const first = await withAdmin(t);
  const pc = await first.addMachine('admin', 'PC-1');
  await pc.send('/api/ingest', picture(first.clock.now, projectA, { live: live(first.clock.now, 2) }));
  await pc.send('/api/machine/library', { v: 1, project: { id: projectA, name: 'shop-api' }, skills: { upsert: [{ name: 'Tasks: Ours', description: 'When', instructions: 'How' }] } });
  await first.stop();

  const again = await serve(t, first.dataDir);
  const page = again.browser();
  assert.deepEqual((await page('/api/session')).data, { user: null, setup: false });
  assert.equal(again.ops.setupCode(), undefined, 'a server with an admin prints no setup code');
  assert.equal((await page('/api/login', { username: 'admin', password })).status, 200);
  const { data: state } = await page('/api/state');
  assert.equal(state.runs[0].lines, 3);
  assert.equal(state.runs[0].cost, 1.25);
  assert.equal((await page('/api/library')).data.projects[0].skills[0].name, 'Tasks: Ours');
  const send = again.machine(pc.token);
  assert.equal((await send('/api/ingest')).status, 200);

  assert.equal((await page(`/api/admin/machines/${pc.id}`, undefined, 'DELETE')).status, 200);
  assert.equal((await send('/api/ingest')).status, 401);
  assert.equal((await send(`/api/machine/library?project=${projectA}`)).status, 401);
  assert.equal((await page('/api/state')).data.runs[0].machine, 'Máy đã thu hồi');

  const fresh = await again.ops.resetPassword('admin');
  assert.equal((await page('/api/state')).status, 401, 'a reset signs the user out');
  assert.equal((await again.browser()('/api/login', { username: 'admin', password: fresh })).status, 200);
  // The folder is shared with the first server, whose clean-up removes it.
  await again.stop();
});

test('a member sees the projects they work on, their own accounts, and a viewer sees no logs or documents', async t => {
  const { clock, admin, addUser, addMachine } = await withAdmin(t);
  const linh = await addUser('linh', 'Member'), khoa = await addUser('khoa', 'Member'), guest = await addUser('guest', 'Viewer');
  const lead = await addUser('lead', 'Lead');
  const linhPc = await addMachine('linh'), khoaPc = await addMachine('khoa');
  const documents = [{ workflow: 'wf-1', name: 'Requirements', text: 'REQ-1' }];
  await linhPc.send('/api/ingest', picture(clock.now, projectA, { live: live(clock.now, 2), documents }));
  await khoaPc.send('/api/ingest', picture(clock.now, projectB, { accounts: [{ name: 'Khoa Pro', provider: 'Claude Code', state: 'ok', windows: [] }] }));
  await linhPc.send('/api/machine/library', {
    v: 1, project: { id: projectA, name: 'shop-api' }, skills: { upsert: [{ name: 'Style', description: 'Always', instructions: 'Two spaces.' }] },
    artifacts: { upsert: [{ name: 'Design', kind: 'markdown', description: '', content: '# Design' }] }
  });

  const see = async page => {
    const { data } = await page('/api/state');
    return { projects: data.projects.map(item => item.name), runs: data.runs.length, accounts: data.accounts.map(item => item.name), members: data.members.map(item => item.id), audit: data.audit.length, runKey: data.runs[0]?.key, workflow: data.workflows[0]?.key, lines: data.runs[0]?.lines };
  };
  assert.deepEqual(await see(admin), { ...(await see(admin)), projects: ['billing', 'shop-api'], runs: 2, accounts: ['Claude Max', 'Khoa Pro'], members: ['khoa', 'linh'] });
  const mine = await see(linh);
  assert.deepEqual([mine.projects, mine.runs, mine.accounts, mine.members, mine.audit], [['shop-api'], 1, ['Claude Max'], ['linh'], 1]);
  const theirs = await see(khoa);
  assert.deepEqual([theirs.projects, theirs.accounts], [['billing'], ['Khoa Pro']]);
  assert.equal((await khoa(`/api/log?run=${encodeURIComponent(mine.runKey)}`)).status, 404, 'no log of a project one is not in');
  assert.equal((await khoa(`/api/document?workflow=${encodeURIComponent(mine.workflow)}&name=Requirements`)).status, 404);
  assert.equal((await khoa(`/api/artifact?project=${projectA}&name=Design`)).status, 404);
  assert.deepEqual((await khoa('/api/library')).data.projects.map(item => item.name), ['billing']);

  // A lead sees every project and its accounts.
  assert.deepEqual((await see(lead)).projects, ['billing', 'shop-api']);
  // A member added to a project by an admin sees it, but still only their own accounts.
  assert.equal((await admin('/api/admin/users/khoa', { projects: [projectA] }, 'PUT')).status, 200);
  const shared = await see(khoa);
  assert.deepEqual([shared.projects, shared.runs, shared.accounts], [['billing', 'shop-api'], 2, ['Khoa Pro']]);
  assert.equal((await khoa(`/api/log?run=${encodeURIComponent(mine.runKey)}`)).status, 200);

  // A viewer sees the figures but opens nothing.
  const viewer = await see(guest);
  assert.deepEqual([viewer.projects, viewer.runs, viewer.lines], [['billing', 'shop-api'], 2, 0]);
  assert.equal((await guest('/api/state')).data.me.details, false);
  assert.equal((await guest('/api/state')).data.runs.some(run => run.live), false);
  assert.equal((await guest(`/api/log?run=${encodeURIComponent(mine.runKey)}`)).status, 404);
  assert.equal((await guest(`/api/document?workflow=${encodeURIComponent(mine.workflow)}&name=Requirements`)).status, 404);
  assert.equal((await guest(`/api/artifact?project=${projectA}&name=Design`)).status, 404);
  const shelf = (await guest('/api/library')).data.projects.find(item => item.id === projectA);
  assert.deepEqual(shelf.skills.map(({ name, size, instructions }) => [name, size, instructions]), [['Style', 11, undefined]]);
  assert.equal((await linh(`/api/artifact?project=${projectA}&name=design`)).data.artifact.content, '# Design');
  assert.equal((await linh('/api/library')).data.projects[0].skills[0].instructions, 'Two spaces.');

  // Removing a user ends their machines' tokens.
  assert.equal((await admin('/api/admin/users/linh', undefined, 'DELETE')).status, 200);
  assert.equal((await linhPc.send('/api/ingest')).status, 401);
  assert.equal((await linh('/api/state')).status, 401);
});

test('the library keeps skills, notes, and artifacts per project and says what it did not take', async t => {
  const { addMachine, addUser } = await withAdmin(t);
  await addUser('linh', 'Member');
  const pc = await addMachine('linh');
  const project = { id: projectA, name: 'shop-api' };
  assert.deepEqual((await pc.send(`/api/machine/library?project=${projectA}`)).data, { ok: true, rev: 0, skills: [], memory: [], artifacts: [] });
  assert.equal((await pc.send('/api/machine/library?project=nope')).status, 400);
  assert.equal((await pc.send('/api/machine/library', { v: 1, project: { id: '__proto__', name: 'x' } })).status, 400);

  const sent = await pc.send('/api/machine/library', {
    v: 1, project,
    skills: { upsert: [{ name: 'Tasks: Ours', description: 'When it fits', instructions: 'Do it this way.' }, { name: 'Bad\nname', instructions: 'x' }, { name: 'Empty', instructions: '   ' }] },
    memory: { upsert: [{ id: 'n-1', text: 'Use pnpm', source: 'You', pinned: true, time: 5 }, { id: '../x', text: 'Bad id' }, { id: 'n-2', text: 'x'.repeat(301) }] },
    artifacts: { upsert: [{ name: 'Design', kind: 'markdown', description: 'The design', content: '# Design' }, { name: 'Tool', kind: 'exe', content: 'MZ' }] }
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.applied, 3);
  assert.deepEqual(sent.data.skipped.map(item => item.split(' ')[0]), ['skill', 'skill', 'note', 'note', 'document']);
  assert.equal(sent.data.rev, 1);
  assert.deepEqual(sent.data.skills.map(({ name, by }) => [name, by]), [['Tasks: Ours', 'LINH']]);
  assert.deepEqual(sent.data.memory.map(({ id, text, pinned, time }) => [id, text, pinned, time]), [['n-1', 'Use pnpm', true, 5]]);
  assert.equal(sent.data.artifacts[0].content, undefined, 'the index lists a document without its content');
  assert.match(sent.data.artifacts[0].hash, /^[0-9a-f]{16}$/);

  assert.equal((await pc.send(`/api/machine/artifact?project=${projectA}&name=DESIGN`)).data.artifact.content, '# Design');
  assert.equal((await pc.send(`/api/machine/artifact?project=${projectA}&name=..%2F..%2Fusers`)).status, 404);
  assert.equal((await pc.send(`/api/machine/artifact?project=${projectB}&name=Design`)).status, 404, 'another project has its own shelf');

  // The same content again changes nothing but who saved it; a removal takes the file too.
  const same = await pc.send('/api/machine/library', { v: 1, project, artifacts: { upsert: [{ name: 'design', kind: 'markdown', description: 'The design', content: '# Design' }] } });
  assert.equal(same.data.artifacts.length, 1);
  assert.equal(same.data.artifacts[0].hash, sent.data.artifacts[0].hash);
  const removed = await pc.send('/api/machine/library', { v: 1, project, skills: { remove: ['tasks: ours'] }, memory: { remove: ['n-1'] }, artifacts: { remove: ['Design'] } });
  assert.deepEqual([removed.data.skills, removed.data.memory, removed.data.artifacts], [[], [], []]);
  assert.equal((await pc.send(`/api/machine/artifact?project=${projectA}&name=Design`)).status, 404);
  assert.ok(removed.data.rev > same.data.rev);
});

test('a machine signs in through the web: a person allows it by its code, and it gets its token once', async t => {
  const site = await withAdmin(t), linh = await site.addUser('linh', 'Member'), guest = await site.addUser('guest', 'Viewer');
  const ask = async (path, body) => {
    const response = await fetch(site.base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
  };
  const asked = (await ask('/api/connect', { label: 'LINH-LAPTOP' })).data;
  assert.match(asked.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(asked.service, 'xdev-ops');
  assert.deepEqual((await ask('/api/connect/poll', { secret: asked.secret })).data, { state: 'waiting' });
  assert.equal((await ask('/api/connect/poll', { secret: 'not-the-secret' })).status, 404);

  // Only a signed-in person who may send data sees the request, and only by its code.
  assert.equal((await site.browser()(`/api/connect/request?code=${asked.code}`)).status, 401);
  assert.equal((await guest(`/api/connect/request?code=${asked.code}`)).status, 403);
  assert.equal((await guest('/api/connect/answer', { code: asked.code, allow: true })).status, 403);
  assert.equal((await linh('/api/connect/request?code=AAAA-AAAA')).status, 404);
  const shown = await linh(`/api/connect/request?code=${asked.code.toLowerCase()}`);
  assert.deepEqual([shown.status, shown.data.label, shown.data.code], [200, 'LINH-LAPTOP', asked.code]);
  assert.ok(!JSON.stringify(shown.data).includes(asked.secret));
  // A page of another site cannot answer for the person: the answer needs the page's own header.
  const forged = await fetch(`${site.base}/api/connect/answer`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: linh.jar.cookie }, body: JSON.stringify({ code: asked.code, allow: true }) });
  assert.equal(forged.status, 403);

  assert.equal((await linh('/api/connect/answer', { code: asked.code, allow: true })).status, 200);
  assert.equal((await linh('/api/connect/answer', { code: asked.code, allow: true })).status, 404, 'a request is answered once');
  const allowed = (await ask('/api/connect/poll', { secret: asked.secret })).data;
  assert.deepEqual([allowed.state, allowed.user, allowed.machine], ['allowed', 'LINH', 'LINH-LAPTOP']);
  assert.match(allowed.token, /^xdo_[A-Za-z0-9_-]{43}$/);
  assert.equal((await ask('/api/connect/poll', { secret: asked.secret })).status, 404, 'the token is handed over once');
  const ping = await site.machine(allowed.token)('/api/ingest');
  assert.deepEqual([ping.status, ping.data.user, ping.data.machine], [200, 'LINH', 'LINH-LAPTOP']);
  const listed = (await site.admin('/api/admin')).data.machines.find(machine => machine.label === 'LINH-LAPTOP');
  assert.equal(listed.owner, 'linh', 'the machine belongs to the person who allowed it, and the admin can revoke it');
  assert.ok(!readFileSync(join(site.dataDir, 'users.json'), 'utf8').includes(allowed.token), 'only the hash of the token is kept');

  // A refusal reaches the machine; a request nobody answers ends after ten minutes.
  const refused = (await ask('/api/connect', { label: 'OTHER' })).data;
  assert.equal((await linh('/api/connect/answer', { code: refused.code, allow: false })).status, 200);
  assert.deepEqual((await ask('/api/connect/poll', { secret: refused.secret })).data, { state: 'refused' });
  const late = (await ask('/api/connect', { label: 'LATE' })).data;
  site.clock.now += 10 * 60_000 + 1;
  assert.equal((await linh(`/api/connect/request?code=${late.code}`)).status, 404);
  assert.equal((await ask('/api/connect/poll', { secret: late.secret })).status, 404);

  // One address cannot fill the server with requests.
  let last;
  for (let count = 0; count < 25; count++) last = await ask('/api/connect', { label: `PC-${count}` });
  assert.equal(last.status, 429);
});

test('a browser that listens is told at once when a project it may see changes', async t => {
  const site = await withAdmin(t), linh = await site.addUser('linh', 'Member'), khoa = await site.addUser('khoa', 'Member');
  const pc = await site.addMachine('linh');
  assert.equal((await fetch(`${site.base}/api/events`)).status, 401);

  /** Opens the stream of changes as one browser and collects what it is told. */
  const listen = async page => {
    const stop = new AbortController(), response = await fetch(`${site.base}/api/events`, { headers: { Cookie: page.jar.cookie }, signal: stop.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const told = [], reader = response.body.getReader(), decoder = new TextDecoder();
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        for (const line of decoder.decode(value).split('\n')) if (line.startsWith('data: ')) told.push(JSON.parse(line.slice(6)));
      }
    })().catch(() => undefined);
    t.after(() => stop.abort());
    return { told, stop: () => stop.abort() };
  };
  const forAdmin = await listen(site.admin), forLinh = await listen(linh), forKhoa = await listen(khoa);
  const until = async (check, what) => {
    for (let attempt = 0; attempt < 200 && !check(); attempt++) await wait(10);
    assert.ok(check(), what);
  };

  assert.equal((await pc.send('/api/ingest', picture(site.clock.now, projectA))).status, 200);
  await until(() => forAdmin.told.length === 1 && forLinh.told.length === 1, 'the admin and the owner are told');
  assert.deepEqual(forLinh.told, [{ kind: 'state', project: projectA }]);
  assert.equal((await pc.send('/api/machine/library', { v: 1, project: { id: projectA, name: 'shop-api' }, memory: { upsert: [{ id: 'n-1', text: 'Use pnpm.', source: 'You' }] } })).status, 200);
  await until(() => forLinh.told.length === 2, 'a change of the library is told too');
  assert.equal(forLinh.told[1].kind, 'library');
  assert.deepEqual(forKhoa.told, [], 'a member who does not work on the project hears nothing of it');

  // A browser that signs out is let go with the next line.
  assert.equal((await linh('/api/logout', {})).status, 200);
  await pc.send('/api/ingest', picture(site.clock.now, projectA, { planTasks: 2 }));
  await until(() => forAdmin.told.length === 3, 'the admin still listens');
  assert.equal(forLinh.told.length, 2);
});

test('tokens are counted per AI account, and a member sees only the accounts of their own machines', async t => {
  const site = await withAdmin(t), linh = await site.addUser('linh', 'Member'), khoa = await site.addUser('khoa', 'Member');
  const pcLinh = await site.addMachine('linh'), pcKhoa = await site.addMachine('khoa'), max = 'Claude Max (l…@example.com)';
  const steps = (first, second) => [
    { role: 'Implement', model: 'opus', effort: 'high', status: 'done', attempts: 1, costUsd: 1, tokens: first, ms: 1000, account: max },
    { role: 'Review', model: 'gpt-5.2-codex', effort: 'default', status: 'running', attempts: 1, costUsd: 0, tokens: second, ms: 1000, account: 'Codex Team' },
    { role: 'Tests', model: 'haiku', effort: 'low', status: 'pending', attempts: 0, costUsd: 0, tokens: 0, ms: 0, account: 'Never ran' }
  ];
  const send = (pc, first, second) => pc.send('/api/ingest', picture(site.clock.now, projectA, { runs: [{ ...picture(site.clock.now, projectA).runs[0], steps: steps(first, second) }] }));
  assert.equal((await send(pcLinh, 1000, 200)).status, 200);
  // The same run again with more use: only the difference is added.
  assert.equal((await send(pcLinh, 1500, 200)).status, 200);
  assert.equal((await send(pcKhoa, 50, 7)).status, 200);
  const rows = state => state.daily.flatMap(row => row.a.map(([name, cost, tokens, count]) => [row.m, name, cost, tokens, count])).sort();
  const all = (await site.admin('/api/state')).data;
  assert.deepEqual(rows(all), [['khoa', max, 1, 50, 1], ['khoa', 'Codex Team', 0, 7, 1], ['linh', max, 1, 1500, 1], ['linh', 'Codex Team', 0, 200, 1]]);
  assert.equal(all.daily.reduce((sum, row) => sum + row.g.reduce((part, group) => part + group[4], 0), 0), 1757, 'the total of the tokens');
  assert.equal(all.runs.find(run => run.m === 'khoa').steps[0].account, max);

  // Teammates in one project see each other's runs and totals, not which account each step ran on.
  const mine = (await linh('/api/state')).data;
  assert.deepEqual(rows(mine), [['linh', max, 1, 1500, 1], ['linh', 'Codex Team', 0, 200, 1]]);
  assert.equal(mine.runs.find(run => run.m === 'khoa').steps[0].account, undefined);
  assert.equal(mine.runs.find(run => run.m === 'linh').steps[0].account, max);
  assert.ok(!JSON.stringify((await khoa('/api/state')).data.runs.filter(run => run.m === 'linh')).includes('Codex Team'));

  // A run kept by a server that did not count accounts yet starts from what it has: its past is not counted as today's.
  const kept = site.ops.store.runs.get(`${projectA}/linh/run-1`);
  kept.acct = undefined;
  for (const row of site.ops.store.daily.values()) if (row.m === 'linh') row.acct.clear();
  assert.equal((await send(pcLinh, 1600, 200)).status, 200);
  assert.deepEqual(rows((await linh('/api/state')).data), []);
  assert.equal((await send(pcLinh, 1700, 200)).status, 200);
  assert.deepEqual(rows((await linh('/api/state')).data), [['linh', max, 0, 100, 0]]);

  // The counts survive a restart.
  await site.stop();
  const again = await withAdmin2(t, site.dataDir);
  assert.deepEqual(rows((await again('/api/state')).data).filter(row => row[0] === 'khoa'), [['khoa', max, 1, 50, 1], ['khoa', 'Codex Team', 0, 7, 1]]);
});

test('workspaces keep their people, machines, projects and figures apart, each with admins of its own', async t => {
  const site = await withAdmin(t), { admin, clock } = site;
  const first = (await admin('/api/session')).data.workspaces[0].id;
  assert.equal((await admin('/api/admin/workspaces', { name: 'workspace' })).status, 400, 'a name is used once');
  const made = await admin('/api/admin/workspaces', { name: 'Team B' });
  assert.equal(made.status, 200);
  const second = made.data.workspace.id;
  assert.deepEqual((await admin('/api/session')).data.workspaces.map(space => [space.name, space.role]), [['Workspace', 'Admin'], ['Team B', 'Admin']], 'an owner of the server is admin of every workspace');

  // An admin of one workspace runs that workspace and sees no other.
  assert.equal((await admin(`/api/admin/users?w=${second}`, { username: 'bao', name: 'Bảo', role: 'Admin', password })).status, 200);
  const bao = site.browser();
  const signed = await bao('/api/login', { username: 'bao', password });
  assert.deepEqual([signed.data.user.owner, signed.data.workspaces], [false, [{ id: second, name: 'Team B', role: 'Admin' }]]);
  const board = (await bao('/api/admin')).data;
  assert.deepEqual([board.workspace.name, board.owner, board.workspaces, board.users.map(user => user.username)], ['Team B', false, undefined, ['bao']]);
  assert.equal((await bao(`/api/state?w=${first}`)).data.me.workspace.id, second, 'a workspace one is not in is never served');
  assert.equal((await bao('/api/admin/workspaces', { name: 'Team C' })).status, 403);
  assert.equal((await bao(`/api/admin/workspaces/${first}`, { name: 'Mine now' }, 'PUT')).status, 403);
  assert.equal((await bao(`/api/admin/workspaces/${first}`, undefined, 'DELETE')).status, 403);
  assert.equal((await bao(`/api/admin/workspaces/${second}`, { name: 'Team Bảo' }, 'PUT')).status, 200, 'an admin renames its own workspace');
  assert.equal((await bao('/api/admin/users/admin', { role: 'Viewer' }, 'PUT')).status, 404, 'the people of another workspace are not there to change');
  assert.equal((await bao('/api/admin/users', { username: 'chi', name: 'Chi', role: 'Member', password, owner: true })).status, 200);
  assert.equal((await site.browser()('/api/login', { username: 'chi', password })).data.user.owner, false, 'only an owner of the server names another');

  // Each machine sends into the workspace it was let into, and a project belongs to one workspace.
  const linh = await site.addUser('linh', 'Member'), linhPc = await site.addMachine('linh');
  const issued = await bao('/api/admin/machines', { label: 'BAO-PC', owner: 'bao' });
  const baoPc = site.machine(issued.data.token);
  assert.equal((await bao('/api/admin/machines', { label: 'X', owner: 'linh' })).status, 400, 'the owner of a machine is a member of the workspace');
  assert.equal((await linhPc.send('/api/ingest', picture(clock.now, projectA, { live: live(clock.now, 2) }))).status, 200);
  assert.equal((await baoPc('/api/ingest')).data.workspace, 'Team Bảo');
  assert.equal((await baoPc('/api/ingest', picture(clock.now, projectB))).status, 200);
  assert.equal((await baoPc('/api/ingest', picture(clock.now, projectA))).status, 409, 'a project of another workspace is refused');
  assert.equal((await baoPc(`/api/machine/library?project=${projectA}`)).status, 409);
  assert.equal((await baoPc('/api/machine/library', { v: 1, project: { id: projectA, name: 'x' }, memory: { upsert: [{ id: 'n-1', text: 'Mine.' }] } })).status, 409);

  const seen = async (page, w = '') => (({ data }) => [data.me.workspace.name, data.projects.map(item => item.name), data.runs.length, data.accounts.length, data.audit.length, data.storage.runs])(await page(`/api/state${w && `?w=${w}`}`));
  assert.deepEqual(await seen(bao), ['Team Bảo', ['billing'], 1, 1, 1, 1]);
  assert.deepEqual(await seen(admin, first), ['Workspace', ['shop-api'], 1, 1, 1, 1]);
  assert.deepEqual(await seen(admin, second), ['Team Bảo', ['billing'], 1, 1, 1, 1]);
  assert.ok((await admin('/api/state')).data.storage.bytes >= 0 && (await bao('/api/state')).data.storage.bytes === 0, 'the size of the whole store is for the owners of the server');
  const run = (await admin(`/api/state?w=${first}`)).data.runs[0].key;
  assert.equal((await bao(`/api/log?run=${encodeURIComponent(run)}`)).status, 404);
  assert.equal((await admin(`/api/log?run=${encodeURIComponent(run)}&w=${second}`)).status, 404, 'even an owner reads a run in its own workspace');
  assert.equal((await admin(`/api/log?run=${encodeURIComponent(run)}&w=${first}`)).status, 200);
  assert.deepEqual((await admin(`/api/admin?w=${first}`)).data.workspaces.map(space => [space.name, space.members, space.machines, space.projects]), [['Workspace', 2, 1, 1], ['Team Bảo', 2, 1, 1]]);

  // A person with an account joins another workspace with a role of its own there.
  assert.equal((await bao('/api/admin/users', { existing: true, username: 'nobody', role: 'Member' })).status, 404);
  assert.equal((await bao('/api/admin/users', { existing: true, username: 'linh', role: 'Viewer' })).status, 200);
  assert.equal((await bao('/api/admin/users', { existing: true, username: 'linh', role: 'Viewer' })).status, 409);
  assert.deepEqual((await linh('/api/session')).data.workspaces.map(space => [space.name, space.role]), [['Workspace', 'Member'], ['Team Bảo', 'Viewer']]);
  assert.deepEqual([(await linh(`/api/state?w=${second}`)).data.me.role, (await linh(`/api/state?w=${first}`)).data.me.role], ['Viewer', 'Member']);
  assert.equal((await bao('/api/admin/users/linh', { password: 'another password 1' }, 'PUT')).status, 403, 'an account of two workspaces keeps its password');
  assert.equal((await bao('/api/admin/users/linh', { disabled: true }, 'PUT')).status, 403);
  assert.equal((await bao('/api/admin/users/linh', { role: 'Lead' }, 'PUT')).status, 200);
  assert.equal((await linh(`/api/state?w=${second}`)).data.me.role, 'Lead');
  assert.equal((await bao('/api/admin/users/linh', undefined, 'DELETE')).status, 200);
  assert.deepEqual((await linh('/api/session')).data.workspaces.map(space => space.name), ['Workspace'], 'leaving a workspace keeps the account of the other');
  assert.equal((await linhPc.send('/api/ingest')).status, 200);

  // An admin removes a project with what was kept of it; an empty workspace can be removed, and its people with it.
  assert.equal((await admin(`/api/admin/workspaces/${second}`, undefined, 'DELETE')).status, 400, 'a workspace with machines or projects stays');
  assert.equal((await bao(`/api/admin/projects/${projectA}`, undefined, 'DELETE')).status, 404);
  assert.equal((await bao(`/api/admin/projects/${projectB}`, undefined, 'DELETE')).status, 200);
  assert.deepEqual((await seen(bao)).slice(1, 3), [[], 0]);
  const machineId = (await bao('/api/admin')).data.machines[0].id;
  assert.equal((await bao(`/api/admin/machines/${machineId}`, undefined, 'DELETE')).status, 200);

  // What a workspace is survives a restart.
  await site.stop();
  const again = await withAdmin2(t, site.dataDir);
  assert.deepEqual((await again('/api/session')).data.workspaces.map(space => [space.id, space.name]), [[first, 'Workspace'], [second, 'Team Bảo']]);
  assert.deepEqual(await seen(again, first), ['Workspace', ['shop-api'], 1, 1, 1, 1]);
  assert.equal((await again(`/api/admin/workspaces/${second}`, undefined, 'DELETE')).status, 200);
  assert.equal((await again.site.browser()('/api/login', { username: 'bao', password })).status, 401, 'an account of no workspace is gone');
  assert.equal((await again(`/api/admin/workspaces/${first}`, undefined, 'DELETE')).status, 400, 'one workspace always stays');
  await again.site.stop();
});

test('a workspace shares a library with all of its projects, kept by its admins and leads', async t => {
  const site = await withAdmin(t), { admin } = site;
  const lead = await site.addUser('lead', 'Lead'), linh = await site.addUser('linh', 'Member'), guest = await site.addUser('guest', 'Viewer');
  const pc = await site.addMachine('linh'), projectOf = id => ({ id, name: id === projectA ? 'shop-api' : 'billing' });
  await pc.send('/api/machine/library', {
    v: 1, project: projectOf(projectA), skills: { upsert: [{ name: 'Style', description: 'Always', instructions: 'Two spaces.' }] }, memory: { upsert: [{ id: 'n-1', text: 'Use pnpm.', source: 'You' }] }
  });
  const rules = { name: 'Conventions', kind: 'markdown', description: 'For every project', content: '# Rules' };
  assert.equal((await linh('/api/library/shared', { document: rules })).status, 403, 'a member reads what is shared and does not change it');
  assert.equal((await guest('/api/library/shared', { document: rules })).status, 403);
  assert.equal((await lead('/api/library/shared', { document: { ...rules, content: '   ' } })).status, 400);
  assert.equal((await lead('/api/library/shared', { document: { ...rules, kind: 'exe' } })).status, 400);
  assert.equal((await lead('/api/library/shared', { nothing: true })).status, 400);
  assert.equal((await lead('/api/library/shared', { document: rules })).status, 200);
  assert.equal((await admin('/api/library/shared', { add: { project: projectA, kind: 'skill', key: 'Style' } })).status, 200);
  assert.equal((await admin('/api/library/shared', { add: { project: projectA, kind: 'note', key: 'n-1' } })).status, 200);
  assert.equal((await admin('/api/library/shared', { add: { project: projectA, kind: 'skill', key: 'Missing' } })).status, 404);

  // A machine of any project of the workspace receives it, also for a project it sends for the first time.
  const other = (await pc.send(`/api/machine/library?project=${projectB}`)).data;
  assert.deepEqual([other.skills.map(item => item.name), other.memory.map(item => item.id), other.artifacts.map(item => [item.name, item.by])], [['Style'], ['n-1'], [['Conventions', 'LEAD']]]);
  assert.equal((await pc.send(`/api/machine/artifact?project=${projectB}&name=conventions`)).data.artifact.content, '# Rules');
  assert.equal((await pc.send(`/api/machine/library?project=${projectA}`)).data.skills.length, 1, 'an item that the project and the workspace both hold is listed once');

  // A project's own item of the same name wins in that project.
  const ours = await pc.send('/api/machine/library', { v: 1, project: projectOf(projectA), artifacts: { upsert: [{ ...rules, content: '# Ours' }] } });
  assert.deepEqual(ours.data.artifacts.map(item => [item.name, item.by]), [['Conventions', 'LINH']]);
  assert.equal((await pc.send(`/api/machine/artifact?project=${projectA}&name=Conventions`)).data.artifact.content, '# Ours');
  assert.equal((await pc.send(`/api/machine/artifact?project=${projectB}&name=Conventions`)).data.artifact.content, '# Rules');

  // The web shows the shelf of the workspace next to those of the projects.
  const shown = (await linh('/api/library')).data;
  assert.deepEqual([shown.canShare, shown.shared.name, shown.shared.skills.map(item => item.instructions), shown.shared.artifacts.map(item => [item.name, item.version])], [false, 'Workspace', ['Two spaces.'], [['Conventions', 1]]]);
  assert.equal((await lead('/api/library')).data.canShare, true);
  // The shelf of the workspace is not a project: a machine cannot write to it by naming it as one.
  assert.equal((await pc.send('/api/machine/library', { v: 1, project: { id: shown.shared.id, name: 'x' }, artifacts: { upsert: [{ ...rules, content: '# Planted' }] } })).status, 400);
  assert.equal((await pc.send(`/api/machine/library?project=${shown.shared.id}`)).status, 400);
  assert.equal((await pc.send('/api/ingest', picture(site.clock.now, shown.shared.id))).status, 400);
  assert.equal((await linh(`/api/artifact?project=${shown.shared.id}&name=Conventions`)).data.artifact.content, '# Rules');
  const forGuest = (await guest('/api/library')).data;
  assert.deepEqual(forGuest.shared.skills.map(({ name, instructions }) => [name, instructions]), [['Style', undefined]]);
  assert.equal((await guest(`/api/artifact?project=${shown.shared.id}&name=Conventions`)).status, 404);
  assert.equal((await lead('/api/library/shared', { document: { ...rules, content: '# Rules 2' } })).status, 200);
  assert.equal((await lead('/api/library')).data.shared.artifacts[0].version, 2, 'saving a document again makes its next version');

  // Another workspace has a shelf of its own.
  const second = (await admin('/api/admin/workspaces', { name: 'Team B' })).data.workspace.id;
  const theirs = site.machine((await admin(`/api/admin/machines?w=${second}`, { label: 'B-PC', owner: 'admin' })).data.token);
  assert.deepEqual((await theirs(`/api/machine/library?project=${'c'.repeat(16)}`)).data, { ok: true, rev: 0, skills: [], memory: [], artifacts: [] });
  assert.deepEqual((await admin(`/api/library?w=${second}`)).data.shared.artifacts, []);
  assert.equal((await admin(`/api/artifact?project=${shown.shared.id}&name=Conventions&w=${second}`)).status, 404);

  // Taking an item back ends it for every project that has no copy of its own.
  assert.equal((await lead('/api/library/shared', { remove: { kind: 'artifact', key: 'conventions' } })).status, 200);
  assert.equal((await lead('/api/library/shared', { remove: { kind: 'skill', key: 'Style' } })).status, 200);
  const after = (await pc.send(`/api/machine/library?project=${projectB}`)).data;
  assert.deepEqual([after.skills, after.artifacts, after.memory.length], [[], [], 1]);
  assert.equal((await pc.send(`/api/machine/artifact?project=${projectA}&name=Conventions`)).data.artifact.content, '# Ours');
});

/** Signs in as the admin of a server started again on a data folder that already has one. */
async function withAdmin2(t, dataDir) {
  const site = await serve(t, dataDir), admin = site.browser();
  assert.equal((await admin('/api/login', { username: 'admin', password })).status, 200);
  admin.site = site;
  return admin;
}

test('data kept before workspaces opens as one workspace, owned by the admins of then', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'xdev-ops-'));
  // What a server before workspaces wrote: a role and projects on the account, and nothing that names a workspace.
  const first = await withAdmin(t, dataDir), linh = await first.addUser('linh', 'Member', [projectB]), pc = await first.addMachine('linh');
  await pc.send('/api/ingest', picture(first.clock.now, projectA));
  assert.equal((await linh('/api/state')).data.projects.length, 1);
  await first.stop();
  const usersFile = join(dataDir, 'users.json'), storeFile = join(dataDir, 'store.json');
  const kept = JSON.parse(readFileSync(usersFile, 'utf8')), store = readFileSync(storeFile, 'utf8');
  const old = {
    users: kept.users.map(({ spaces, owner, ...user }) => ({ ...user, ...Object.values(spaces)[0] })),
    machines: kept.machines.map(({ w, ...machine }) => machine)
  };
  writeFileSync(usersFile, JSON.stringify(old));
  writeFileSync(storeFile, store.replace(/"w":"[0-9a-f]{8}",?/g, '').replace(/,\}/g, '}'));
  assert.ok(!readFileSync(storeFile, 'utf8').includes('"w":'));

  const admin = await withAdmin2(t, dataDir);
  const session = (await admin('/api/session')).data;
  assert.deepEqual([session.user.owner, session.workspaces.map(space => [space.name, space.role])], [true, [['Workspace', 'Admin']]]);
  const state = (await admin('/api/state')).data;
  assert.deepEqual([state.projects.map(item => item.name), state.runs.length, state.accounts.length, state.audit.length], [['shop-api'], 1, 1, 1]);
  const member = (await admin('/api/admin')).data.users.find(user => user.username === 'linh');
  assert.deepEqual([member.role, member.projects, member.owner], ['Member', [projectB], false]);
  assert.equal((await admin.site.machine(pc.token)('/api/ingest', picture(admin.site.clock.now, projectA))).status, 200, 'a machine of then still sends');
  const id = session.workspaces[0].id;
  await admin.site.stop();
  const again = await withAdmin2(t, dataDir);
  assert.equal((await again('/api/session')).data.workspaces[0].id, id, 'the workspace is the same one after a restart');
  await again.site.stop();
});

test('a payload is read field by field: unknown and oversized values never reach the store', () => {
  const now = Date.parse('2026-12-09T08:00:00Z');
  assert.throws(() => readPayload(null, now), PayloadError);
  assert.throws(() => readPayload({ v: 1, project: { id: 'A'.repeat(16), name: 'x' } }, now), PayloadError);
  const read = readPayload({
    ...picture(now, projectA), __proto__: { polluted: true }, extra: 'dropped',
    runs: [{
      id: 'run-1', title: `${'t'.repeat(500)}`, status: 'weird', state: 'working', step: 99, startedAt: 'not a date', prompt: 'never kept',
      steps: Array.from({ length: 60 }, () => ({ role: 'Implement', model: 'opus', effort: 'high', status: 'done', attempts: -3, costUsd: 1e12, tokens: 'many', ms: 5, brief: 'never kept' }))
    }],
    live: [{ run: 'run-1', step: 0, role: 'Implement', since: now, counts: {}, items: [{ n: 1, kind: '<script>', text: 'x'.repeat(2_000), time: now }] }],
    documents: [{ workflow: 'wf-1', name: '../../etc/passwd', text: 'x' }, { workflow: 'wf-1', name: 'Design', text: 'ok' }]
  }, now);
  const text = JSON.stringify(read);
  assert.ok(!text.includes('never kept') && !text.includes('dropped') && !text.includes('polluted'));
  assert.ok(read.runs[0].title.length <= 200);
  assert.ok(read.runs[0].steps.length <= 40);
  assert.ok(read.runs[0].steps.every(step => step.tries === 0 && step.cost <= 1e6 && step.tokens === 0), JSON.stringify(read.runs[0].steps[0]));
  assert.equal(read.runs[0].status, 'active', 'an unknown state falls back to a known one');
  assert.deepEqual(read.documents.map(item => item.name), ['Design']);
  assert.ok(read.live[0].items[0].x.length <= 300);
  assert.equal(read.live[0].items[0].k, 'tool', 'an unknown kind of line becomes a plain tool call');
});

test('the check state of a run is read strictly: a good one is kept, a wrong one is left out, and the payload still stands', async t => {
  const now = Date.parse('2026-12-09T08:00:00Z');
  const checkOf = check => readPayload({ ...picture(now, projectA), runs: [{ ...picture(now, projectA).runs[0], check }] }, now).runs[0].check;
  assert.deepEqual(checkOf({ state: 'failed', reasons: ['npm test failed with exit code 1.'], extra: 'dropped' }), { state: 'failed', reasons: ['npm test failed with exit code 1.'] });
  for (const state of ['unchecked', 'passed', 'overridden']) assert.equal(checkOf({ state, reasons: [] }).state, state);
  assert.equal(checkOf({ state: 'great', reasons: [] }), undefined, 'a wrong state drops the check');
  assert.equal(checkOf({ state: 'passed', reasons: 'text' }), undefined, 'reasons that are not a list drop the check');
  for (const bad of [null, 'passed', ['passed'], 7]) assert.equal(checkOf(bad), undefined);
  assert.deepEqual(checkOf({ state: 'failed', reasons: ['a', 7, null, {}, '  ', ' b\r\n c '] }).reasons, ['a', 'b c'], 'what is not a string or is empty is dropped, and line breaks become a space');
  assert.deepEqual(checkOf({ state: 'unchecked', reasons: ['1', '2', '3', '4', '5', '6', '7'] }).reasons, ['1', '2', '3', '4', '5'], 'a sixth reason is cut');
  assert.equal(checkOf({ state: 'failed', reasons: ['x'.repeat(300)] }).reasons[0].length, 200);
  // What an overridden run went ahead with: a list of merge, push, or both, and only that, and only for an overridden run.
  const overridden = actions => checkOf({ state: 'overridden', reasons: ['r'], actions });
  for (const actions of [['merge'], ['push'], ['merge', 'push']]) assert.deepEqual(overridden(actions), { state: 'overridden', reasons: ['r'], actions });
  assert.deepEqual(overridden(['push', 'merge']).actions, ['merge', 'push'], 'merge is named first');
  const wrong = [
    'push', 'merge', 7, null, true, { 0: 'push', length: 1 }, [], ['deploy'], ['push', 'deploy'], ['Merge'], ['PUSH'], [' push'], [''], [7], [null], [['push']],
    ['push', 'push'], ['merge', 'push', 'merge'], ['merge', 'push', 'deploy']
  ];
  for (const actions of wrong) assert.deepEqual(overridden(actions), { state: 'overridden', reasons: ['r'] }, `${JSON.stringify(actions)} is dropped and the check is kept`);
  for (const state of ['unchecked', 'passed', 'failed']) assert.deepEqual(checkOf({ state, reasons: [], actions: ['push'] }), { state, reasons: [] }, `${state} has no actions`);
  assert.deepEqual(checkOf({ state: 'overridden', reasons: [] }), { state: 'overridden', reasons: [] }, 'an older extension sends no actions');
  assert.deepEqual(checkOf({ state: 'overridden', reasons: [], action: 'push' }), { state: 'overridden', reasons: [] }, 'one action as a word was never released, and is not read');
  assert.ok(!('check' in readPayload(picture(now, projectA), now).runs[0]) || readPayload(picture(now, projectA), now).runs[0].check === undefined, 'an older extension sends none');

  const { clock, admin, addMachine } = await withAdmin(t);
  const pc = await addMachine('admin', 'PC-1');
  const sent = picture(clock.now, projectA);
  assert.equal((await pc.send('/api/ingest', sent)).status, 200);
  assert.equal((await admin('/api/state')).data.runs[0].check, undefined, 'a run without a check is stored as before');
  sent.runs[0].check = { state: 'failed', reasons: ['npm test failed with exit code 1.'] };
  assert.equal((await pc.send('/api/ingest', sent)).status, 200);
  assert.deepEqual((await admin('/api/state')).data.runs[0].check, { state: 'failed', reasons: ['npm test failed with exit code 1.'] }, 'the page route returns it');
  sent.runs[0].check = { state: 'passed', reasons: [] };
  await pc.send('/api/ingest', sent);
  assert.equal((await admin('/api/state')).data.runs[0].check.state, 'passed', 'the newer payload replaces it');
  delete sent.runs[0].check;
  await pc.send('/api/ingest', sent);
  assert.equal((await admin('/api/state')).data.runs[0].check, undefined, 'as verify does, a newer payload without it removes it');
});

/* ---------- The knowledge repository ---------- */
const commit = letter => letter.repeat(40);
/** The list of documents of a knowledge repository as a machine sends it. */
const knowledge = (head, extra = {}) => ({
  head, recent: [head], remote: 'https://github.com/team/kb', branch: 'main', headDate: '2026-12-09T10:00:00+07:00', total: 1,
  entries: [{ path: 'A.md', title: `Doc of ${head.slice(0, 4)}`, size: 1 }], ...extra
});
const listOf = async (page, w = '') => (await page(`/api/library${w && `?w=${w}`}`)).data.knowledge;
/** A library of its own, with a clock that stands still on 2026-12-11. */
function shelfOnly(t, now = Date.parse('2026-12-11T00:00:00Z')) {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-lib-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, library: new Library(dir, () => now) };
}
const pc = name => ({ id: name, label: name });

test('the knowledge list is removed by a lead, not by a member or a viewer', async t => {
  const site = await withAdmin(t);
  const lead = await site.addUser('lan', 'Lead'), member = await site.addUser('linh', 'Member'), viewer = await site.addUser('khach', 'Viewer');
  const linhPc = await site.addMachine('linh');
  const sent = await linhPc.send('/api/machine/knowledge', { v: 1, project: { id: projectA, name: 'shop-api' }, knowledge: knowledge(commit('a')) });
  assert.deepEqual([sent.status, sent.data], [200, { ok: true, kept: true, head: commit('a') }]);
  assert.equal((await listOf(member)).head, commit('a'));

  const forget = page => page('/api/library/knowledge/forget', {});
  assert.equal((await forget(member)).status, 403);
  assert.equal((await forget(viewer)).status, 403);
  assert.equal((await forget(site.browser())).status, 401, 'and not without a session');
  assert.equal((await listOf(lead)).head, commit('a'), 'a refused request removes nothing');
  assert.deepEqual([(await forget(lead)).status, await listOf(lead), await listOf(site.admin)], [200, undefined, undefined]);
});

test('each workspace has a knowledge list of its own, and a viewer gets none', async t => {
  const site = await withAdmin(t), { admin, clock } = site;
  const first = (await admin('/api/session')).data.workspaces[0].id, second = (await admin('/api/admin/workspaces', { name: 'Team B' })).data.workspace.id;
  const linh = await site.addUser('linh', 'Member'), viewer = await site.addUser('khach', 'Viewer'), linhPc = await site.addMachine('linh');
  const signIn = async (username, role) => {
    assert.equal((await admin(`/api/admin/users?w=${second}`, { username, name: username, role, password })).status, 200);
    const page = site.browser();
    assert.equal((await page('/api/login', { username, password })).status, 200);
    return page;
  };
  const bao = await signIn('bao', 'Member'), binh = await signIn('binh', 'Lead'), bich = await signIn('bich', 'Viewer');
  const baoPc = site.machine((await admin(`/api/admin/machines?w=${second}`, { label: 'BAO-PC', owner: 'bao' })).data.token);

  assert.equal((await linhPc.send('/api/ingest', picture(clock.now, projectA))).status, 200);
  assert.equal((await linhPc.send('/api/machine/knowledge', { v: 1, project: { id: projectA }, knowledge: knowledge(commit('a')) })).status, 200);
  assert.equal(await listOf(bao, first), undefined, 'a member of another workspace does not get the list by naming the workspace');
  assert.equal(await listOf(bao), undefined);

  // A machine sends into its own workspace, whatever project it names.
  assert.equal((await baoPc('/api/machine/knowledge', { v: 1, project: { id: projectA }, knowledge: knowledge(commit('c'), { headDate: '2026-12-09T14:00:00+07:00' }) })).status, 409, 'a project of another workspace is refused');
  const sent = await baoPc('/api/machine/knowledge', { v: 1, project: { id: projectB }, knowledge: knowledge(commit('b'), { headDate: '2026-12-09T14:00:00+07:00' }) });
  assert.deepEqual([sent.status, sent.data], [200, { ok: true, kept: true, head: commit('b') }]);
  const seen = list => list && [list.head, list.entries.map(entry => entry.title), list.machines.map(machine => machine.label)];
  assert.deepEqual(seen(await listOf(linh)), [commit('a'), ['Doc of aaaa'], ['linh-pc']], 'the list of the first workspace is as it was');
  assert.deepEqual(seen(await listOf(admin, first)), [commit('a'), ['Doc of aaaa'], ['linh-pc']]);
  assert.deepEqual(seen(await listOf(admin, second)), [commit('b'), ['Doc of bbbb'], ['BAO-PC']]);
  assert.deepEqual(seen(await listOf(bao, first)), [commit('b'), ['Doc of bbbb'], ['BAO-PC']], 'a member is served the workspace they are in');

  // A viewer gets no list, in the workspace they are in or by naming another.
  for (const [page, w] of [[viewer, ''], [viewer, second], [bich, ''], [bich, first]]) {
    const { status, data } = await page(`/api/library${w && `?w=${w}`}`);
    assert.deepEqual([status, 'knowledge' in data], [200, false]);
  }

  // A lead removes the list of the workspace they lead, not that of another.
  assert.equal((await binh(`/api/library/knowledge/forget?w=${first}`, {})).status, 200);
  assert.deepEqual([(await listOf(admin, first))?.head, await listOf(admin, second)], [commit('a'), undefined]);
});

test('a knowledge list is kept without an address that is not plain https, and within its limits', async t => {
  const site = await withAdmin(t), linhPc = (await site.addUser('linh', 'Member'), await site.addMachine('linh'));
  const send = list => linhPc.send('/api/machine/knowledge', { v: 1, project: { id: projectA }, knowledge: list });
  for (const remote of ['javascript:alert(1)', 'http://github.com/team/kb', 'https://linh:token@github.com/team/kb', 'https://linh@github.com/team/kb', 'https://github.com/team/kb?private_token=x']) {
    assert.equal((await site.admin('/api/library/knowledge/forget', {})).status, 200);
    assert.equal((await send(knowledge(commit('a'), { remote }))).status, 200, remote);
    const list = await listOf(site.admin);
    assert.deepEqual([list.head, 'remote' in list, list.entries.length], [commit('a'), false, 1], remote);
    assert.doesNotMatch(readFileSync(join(site.dataDir, 'library.json'), 'utf8'), /alert|token|linh@/, remote);
  }
  assert.equal((await send(knowledge(commit('a'), { remote: 'https://github.com/team/kb' }))).status, 200);
  assert.equal((await listOf(site.admin)).remote, 'https://github.com/team/kb');

  // 2,000 entries and 200 characters a title.
  const entries = Array.from({ length: 2_001 }, (_, index) => ({ path: `docs/${index}.md`, title: index === 0 ? 'T'.repeat(201) : `Doc ${index}`, size: 1 }));
  assert.equal((await send(knowledge(commit('a'), { entries, total: 2_001 }))).status, 200);
  const list = await listOf(site.admin);
  assert.deepEqual([list.entries.length, list.total, list.entries[0].title, list.entries.at(-1).path], [2_000, 2_001, 'T'.repeat(200), 'docs/1999.md']);
});

test('of two clones on different commits the list of the later commit is kept, by time and not by how the date is written', t => {
  const { library } = shelfOnly(t), at = date => ({ headDate: date });
  const head = () => library.knowledgeOf('w-1').head;
  // 09:00 at +07:00 is 02:00 UTC: a commit of 03:00 UTC is an hour later.
  assert.equal(library.setKnowledge('w-1', pc('m1'), 'Linh', knowledge(commit('a'), at('2026-12-09T09:00:00+07:00'))).kept, true);
  assert.equal(library.setKnowledge('w-1', pc('m2'), 'Bảo', knowledge(commit('b'), at('2026-12-09T03:00:00Z'))).kept, true);
  assert.equal(head(), commit('b'));

  // 23:30 at -08:00 is 07:30 UTC of the next day: a commit of 01:00 at +07:00 on that next day is 18:00 UTC of the day before.
  library.forgetKnowledge('w-1');
  assert.equal(library.setKnowledge('w-1', pc('m1'), 'Linh', knowledge(commit('a'), at('2026-12-09T23:30:00-08:00'))).kept, true);
  assert.equal(library.setKnowledge('w-1', pc('m2'), 'Bảo', knowledge(commit('b'), at('2026-12-10T01:00:00+07:00'))).kept, false);
  assert.equal(head(), commit('a'));

  // A commit the kept list has under its head never replaces it, whatever its date says.
  library.forgetKnowledge('w-1');
  library.setKnowledge('w-1', pc('m1'), 'Linh', knowledge(commit('a'), at('2026-12-01T10:00:00+07:00')));
  assert.equal(library.setKnowledge('w-1', pc('m2'), 'Bảo', knowledge(commit('b'), { recent: [commit('b'), commit('a')], headDate: '2026-12-02T10:00:00+07:00' })).kept, true);
  assert.equal(library.setKnowledge('w-1', pc('m1'), 'Linh', knowledge(commit('a'), at('2026-12-10T10:00:00+07:00'))).kept, false);
  assert.equal(head(), commit('b'));
  assert.deepEqual(library.knowledgeOf('w-1').machines.map(machine => [machine.label, machine.state]).sort(), [['m1', 'behind'], ['m2', 'current']]);
  // A list without a date does not replace one of another line of commits; one with a date replaces one without.
  assert.equal(library.setKnowledge('w-1', pc('m3'), 'Chi', knowledge(commit('c'), { headDate: undefined })).kept, false);
  library.forgetKnowledge('w-1');
  library.setKnowledge('w-1', pc('m3'), 'Chi', knowledge(commit('c'), { headDate: undefined }));
  assert.equal(library.setKnowledge('w-1', pc('m1'), 'Linh', knowledge(commit('a'), at('2026-12-01T10:00:00+07:00'))).kept, true);
});

test('a date that is no date, or lies in the future, is not kept and does not hold the list', t => {
  const { dir, library } = shelfOnly(t);
  const real = '2026-12-10T10:00:00+07:00';
  for (const wrong of ['9999-99-99T99:99', '2036-12-09T10:00:00+07:00', '2026-12-12T00:00:01Z']) {
    library.forgetKnowledge('w-1');
    // The list is taken, without the date.
    const first = library.setKnowledge('w-1', pc('m1'), 'Linh', knowledge(commit('f'), { headDate: wrong, entries: [{ path: 'A.md', title: 'A', date: wrong }, { path: 'B.md', title: 'B', date: real }] }));
    assert.deepEqual([first.kept, first.head], [true, commit('f')], wrong);
    const kept = library.knowledgeOf('w-1');
    assert.deepEqual(['headDate' in kept, kept.entries.map(entry => entry.date)], [false, [undefined, real]], wrong);
    // A real commit of the repository replaces it.
    assert.equal(library.setKnowledge('w-1', pc('m2'), 'Bảo', knowledge(commit('b'), { headDate: real })).kept, true, wrong);
    assert.equal(library.knowledgeOf('w-1').headDate, real);
    // And such a date does not win over a real one.
    assert.equal(library.setKnowledge('w-1', pc('m1'), 'Linh', knowledge(commit('f'), { headDate: wrong })).kept, false, wrong);
    assert.equal(library.knowledgeOf('w-1').head, commit('b'));
  }
  // A day ahead is a clock that is off, not a wrong date.
  library.forgetKnowledge('w-1');
  library.setKnowledge('w-1', pc('m1'), 'Linh', knowledge(commit('a'), { headDate: '2026-12-11T20:00:00Z' }));
  assert.equal(library.knowledgeOf('w-1').headDate, '2026-12-11T20:00:00Z');

  // A list that was kept with such a date before this rule gives way to a real commit too.
  for (const wrong of ['9999-99-99T99:99', '2036-12-09T10:00:00+07:00']) {
    writeFileSync(join(dir, 'library.json'), JSON.stringify({ v: 1, projects: [], knowledge: [['w-1', { ...knowledge(commit('f'), { headDate: wrong }), by: 'Linh', updated: 1, machines: {} }]] }));
    const loaded = new Library(dir, () => Date.parse('2026-12-11T00:00:00Z'));
    assert.equal(loaded.setKnowledge('w-1', pc('m2'), 'Bảo', knowledge(commit('b'), { headDate: real })).kept, true, wrong);
  }
});

test('a machine that was removed is no longer named with the knowledge list', async t => {
  const site = await withAdmin(t), { admin } = site;
  await site.addUser('linh', 'Member');
  const one = await site.addMachine('linh', 'PC-1'), two = await site.addMachine('linh', 'PC-2');
  for (const machine of [one, two]) assert.equal((await machine.send('/api/machine/knowledge', { v: 1, project: { id: projectA }, knowledge: knowledge(commit('a')) })).status, 200);
  const machines = async () => (await listOf(admin))?.machines.map(machine => machine.label).sort();
  assert.deepEqual(await machines(), ['PC-1', 'PC-2']);

  assert.equal((await admin(`/api/admin/machines/${one.id}`, undefined, 'DELETE')).status, 200);
  assert.deepEqual(await machines(), ['PC-2']);
  assert.ok(!readFileSync(join(site.dataDir, 'library.json'), 'utf8').includes(one.id), 'and it is gone from what is kept');
  assert.equal((await one.send('/api/machine/knowledge', { v: 1, project: { id: projectA }, knowledge: knowledge(commit('a')) })).status, 401);
  assert.deepEqual(await machines(), ['PC-2']);

  // Removing a person removes their machines; the list of documents stays.
  assert.equal((await admin('/api/admin/users/linh', undefined, 'DELETE')).status, 200);
  assert.deepEqual([await machines(), (await listOf(admin)).head], [[], commit('a')]);
});

test('a project is named by a string: a list of ids is refused', async t => {
  const site = await withAdmin(t), { admin, clock } = site;
  const first = (await admin('/api/session')).data.workspaces[0].id, second = (await admin('/api/admin/workspaces', { name: 'Team B' })).data.workspace.id;
  const mine = await site.addMachine('admin', 'PC-A');
  const other = site.machine((await admin(`/api/admin/machines?w=${second}`, { label: 'PC-B', owner: 'admin' })).data.token);
  assert.equal((await mine.send('/api/ingest', picture(clock.now, projectA))).status, 200);
  assert.equal((await mine.send('/api/machine/library', { v: 1, project: { id: projectA, name: 'shop-api' }, memory: { upsert: [{ id: 'n-1', text: 'Note of A.' }] } })).status, 200);

  // The project is of the first workspace: a machine of the second may not name it, as a string or wrapped in a list.
  assert.equal((await other('/api/machine/knowledge', { v: 1, project: { id: projectA }, knowledge: knowledge(commit('b')) })).status, 409);
  assert.equal((await other('/api/machine/knowledge', { v: 1, project: { id: [projectA] }, knowledge: knowledge(commit('b')) })).status, 400);
  assert.equal((await other('/api/machine/library', { v: 1, project: { id: [projectA], name: 'x' }, memory: { upsert: [{ id: 'n-2', text: 'Note of B.' }] } })).status, 400);
  assert.equal((await mine.send('/api/machine/knowledge', { v: 1, project: { id: [projectA] }, knowledge: knowledge(commit('a')) })).status, 400);
  assert.deepEqual([await listOf(admin, first), await listOf(admin, second)], [undefined, undefined]);
  const notes = async w => (await admin(`/api/library?w=${w}`)).data.projects.map(project => [project.id, project.memory.map(note => note.text)]);
  assert.deepEqual([await notes(first), await notes(second)], [[[projectA, ['Note of A.']]], []]);
});

test('a document is listed once however its path is written, and the count of documents stays a sane number', t => {
  const { library } = shelfOnly(t);
  const sent = (extra = {}) => (library.setKnowledge('w-1', pc('m1'), 'Linh', knowledge(commit('a'), extra)), library.knowledgeOf('w-1'));
  const twice = sent({ entries: [{ path: 'a/b.md', title: 'One' }, { path: 'a\\b.md', title: 'Two' }, { path: 'a\\c.md', title: 'Three' }, { path: 'a/c.md', title: 'Four' }] });
  assert.deepEqual(twice.entries.map(entry => [entry.path, entry.title]), [['a/b.md', 'One'], ['a/c.md', 'Three']]);

  const two = [{ path: 'a.md' }, { path: 'b.md' }];
  assert.equal(sent({ entries: two, total: 468 }).total, 468);
  assert.equal(sent({ entries: two, total: Number.MAX_SAFE_INTEGER }).total, 1_000_000);
  assert.equal(sent({ entries: two, total: 1 }).total, 2, 'never less than the documents listed');
  for (const total of [-5, 1.5, '468', null, undefined, Infinity]) assert.equal(sent({ entries: two, total }).total, 2, String(total));
});

test('a picture names its project by a string: a list of ids is refused, and the workspace that has the project keeps its runs', async t => {
  const site = await withAdmin(t), { admin, clock } = site;
  const first = (await admin('/api/session')).data.workspaces[0].id, second = (await admin('/api/admin/workspaces', { name: 'Team B' })).data.workspace.id;
  // One person with a machine in each workspace: what the two machines send is kept under the same owner.
  const mine = await site.addMachine('admin', 'PC-A');
  const other = site.machine((await admin(`/api/admin/machines?w=${second}`, { label: 'PC-B', owner: 'admin' })).data.token);
  assert.equal((await mine.send('/api/ingest', picture(clock.now, projectA, { live: live(clock.now, 2) }))).status, 200);
  const stateOf = async w => (await admin(`/api/state?w=${w}`)).data;
  const before = { first: await stateOf(first), second: await stateOf(second) };
  assert.deepEqual([before.first.projects.map(project => project.id), before.first.runs.map(run => [run.id, run.p, run.title]), before.second.runs], [[projectA], [['run-1', projectA, 'Add /healthz']], []]);

  const taken = { ...picture(clock.now, projectA), project: { id: [projectA], name: 'taken' } };
  taken.runs[0].title = 'Not of this workspace';
  const malformed = await other('/api/ingest', { ...taken, project: { id: 'not-a-project', name: 'taken' } });
  assert.equal(malformed.status, 400);
  assert.equal((await other('/api/ingest', { ...taken, project: { id: projectA, name: 'taken' } })).status, 409, 'named as it is, the project of another workspace is refused');
  const refused = await other('/api/ingest', taken);
  assert.deepEqual([refused.status, refused.data], [malformed.status, malformed.data], 'wrapped in a list, it is no project at all');
  assert.equal((await mine.send('/api/ingest', { ...taken, project: { id: [projectA, projectA], name: 'taken' } })).status, 400);
  assert.deepEqual({ first: await stateOf(first), second: await stateOf(second) }, before);
  assert.equal((await admin(`/api/log?run=${encodeURIComponent(before.first.runs[0].key)}&w=${first}`)).status, 200, 'and the log of its run is still read');
});

test('every id of a picture is a string: a run, a workflow, a log or a document named otherwise is left out', () => {
  const now = Date.parse('2026-12-09T08:00:00Z'), base = picture(now, projectA);
  for (const id of [[projectA], [[projectA]], { toString: 1 }, 5, null, undefined]) assert.throws(() => readPayload({ ...base, project: { id, name: 'x' } }, now), PayloadError, JSON.stringify(id));

  const run = id => ({ ...base.runs[0], id }), stages = base.workflow.stages;
  const read = readPayload({
    ...base,
    runs: [run(['run-2']), run(5), run(null), run(undefined), run(true), run({ id: 'run-3' }), run('run-1')],
    workflow: { ...base.workflow, runs: [['run-2'], 5, null, undefined, 'run-1'] },
    live: [{ ...live(now, 1)[0], run: ['run-1'] }, { ...live(now, 1)[0], run: 5 }, { ...live(now, 1)[0], run: undefined }, live(now, 1)[0]],
    documents: [{ workflow: ['wf-1'], name: 'Design', text: 'a' }, { workflow: 7, name: 'Design', text: 'b' }, { name: 'Design', text: 'c' }, { workflow: 'wf-1', name: 'Design', text: 'ok' }]
  }, now);
  assert.deepEqual(read.runs.map(item => item.id), ['run-1']);
  assert.deepEqual([read.workflow.id, read.workflow.runs], ['wf-1', ['run-1']]);
  assert.deepEqual(read.live.map(item => item.run), ['run-1']);
  assert.deepEqual(read.documents.map(item => [item.workflow, item.text]), [['wf-1', 'ok']]);
  for (const id of [['wf-1'], 5, null, undefined]) assert.equal(readPayload({ ...base, workflow: { id, title: 'x', stages, stage: 1 } }, now).workflow, undefined, JSON.stringify(id));
  assert.equal(readPayload({ ...base, workflow: [{ id: 'wf-1', stages }] }, now).workflow, undefined);
});

test('a hostile check is dropped or cut, never an error, and a state is matched exactly', async t => {
  const now = Date.parse('2026-12-09T08:00:00Z');
  const checkOf = check => readPayload({ ...picture(now, projectA), runs: [{ ...picture(now, projectA).runs[0], check }] }, now).runs[0].check;
  const huge = checkOf({ state: 'failed', reasons: Array.from({ length: 10_000 }, (_, index) => `reason ${index}`) });
  assert.ok(!huge || huge.reasons.length <= 5, 'a list of 10,000 reasons is cut and does not fail the payload');
  for (const bad of [[], ['passed'], [{ state: 'passed', reasons: [] }], 'passed', null, 0, 7, true]) assert.equal(checkOf(bad), undefined, JSON.stringify(bad));
  for (const state of ['Passed', 'PASSED', 'Failed', 'Unchecked', ' passed', 'passed ']) assert.equal(checkOf({ state, reasons: [] }), undefined, state);

  const { clock, admin, addMachine } = await withAdmin(t);
  const pc = await addMachine('admin', 'PC-1');
  for (const check of [{ state: 'Passed', reasons: [] }, ['passed'], 'passed', null, 7, { state: 'failed', reasons: Array.from({ length: 10_000 }, () => 'x') }]) {
    const sent = picture(clock.now, projectA);
    sent.runs[0].check = check;
    assert.equal((await pc.send('/api/ingest', sent)).status, 200, JSON.stringify(check).slice(0, 40));
    const stored = (await admin('/api/state')).data.runs[0].check;
    assert.ok(stored === undefined || stored.reasons.length <= 5);
  }
  const sent = picture(clock.now, projectA);
  sent.runs[0].check = { state: 'Passed', reasons: [] };
  await pc.send('/api/ingest', sent);
  assert.equal((await admin('/api/state')).data.runs[0].check, undefined, 'a state in another letter case is dropped');
});

const hour = 3_600_000, minute = 60_000;
/** A time `hours` before `now`, as a machine sends it. */
const hoursAgo = (now, hours) => new Date(now - hours * hour).toISOString();
const passedCheck = { state: 'passed', reasons: [] };
/** A run of the value page as a machine sends it: started and finished hours ago, steps as [minutes, attempts, cost, tokens]. */
const valueRun = (now, id, started, finished, steps, extra = {}) => ({
  id, title: `Title of ${id}`, status: 'done', state: 'done', step: 0, startedAt: hoursAgo(now, started), finishedAt: hoursAgo(now, finished), branch: `xdev/squad/${id}`,
  steps: steps.map(([minutes, attempts, costUsd, tokens = 100]) => ({ role: 'Implement', model: 'opus', effort: 'high', status: 'done', attempts, costUsd, tokens, ms: minutes * minute })),
  ...extra
});
const valuePicture = (project, runs, workflow) => ({
  v: 1, extension: '0.41.0', project: { id: project, name: project === projectA ? 'shop-api' : 'billing' }, planTasks: 0, runs, workflow: workflow ?? null, accounts: [], audit: []
});
const stagesSent = ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release'];

test('a run carries when it was delivered, its plan, the run it went into and its cost; a wrong value is left out and the run stays', () => {
  const now = Date.parse('2026-12-09T08:00:00Z'), base = picture(now, projectA), sent = base.runs[0];
  const read = extra => readPayload({ ...base, runs: [{ ...sent, ...extra }] }, now).runs[0];
  const good = read({ deliveredAt: hoursAgo(now, 1), batch: 'plan-1', combinedInto: 'run-0', costUsd: 1.2346 });
  assert.deepEqual([good.delivered, good.batch, good.combinedInto, good.runCost], [now - hour, 'plan-1', 'run-0', 1.2346]);
  assert.equal(read({ costUsd: 0 }).runCost, 0, 'a run that cost nothing says so');
  assert.equal(read({ costUsd: 5e9 }).runCost, 1e6, 'a cost is cut to size');

  // An older extension sends none of them: the run is read as before.
  const older = read({});
  const keys = Object.keys(older).sort();
  for (const key of ['delivered', 'batch', 'combinedInto', 'runCost']) assert.ok(!(key in older), key);
  const wrong = [
    ['deliveredAt', 'yesterday'], ['deliveredAt', 5], ['deliveredAt', `${hoursAgo(now, 1)}${' '.repeat(40)}`], ['deliveredAt', hoursAgo(now, -48)], ['deliveredAt', ['2026-12-09T07:00:00Z']],
    ['batch', ['plan-1']], ['batch', 5], ['batch', 'has a space'], ['batch', 'x'.repeat(81)], ['batch', ''],
    ['combinedInto', { id: 'run-0' }], ['combinedInto', null], ['combinedInto', '../run-0'],
    ['costUsd', -1], ['costUsd', '1.5'], ['costUsd', Number.NaN], ['costUsd', Infinity], ['costUsd', null], ['costUsd', [1]]
  ];
  for (const [field, value] of wrong) {
    const kept = read({ [field]: value });
    assert.deepEqual([kept.id, Object.keys(kept).sort()], ['run-1', keys], `${field}: ${String(value).slice(0, 30)}`);
  }
});

test('the value page has one row per change: a workflow with its runs, the tasks of one plan, a run alone, each worked out by hand', async t => {
  const { clock, admin, addMachine } = await withAdmin(t);
  const now = clock.now, pc = await addMachine('admin', 'PC-1');
  const runs = [
    // The workflow, asked 10 hours ago: runs of 40 and 50 minutes, the last merged 3 hours ago.
    valueRun(now, 'w1', 8, 6, [[30, 2, 1.2], [10, 1, 0.3]], { deliveredAt: hoursAgo(now, 5), costUsd: 1.75, check: passedCheck, mergeRequest: 'https://git.example.com/mr/1' }),
    valueRun(now, 'w2', 7, 4, [[50, 1, 2]], { deliveredAt: hoursAgo(now, 3), costUsd: 1.5, check: passedCheck }),
    // Three tasks of a plan approved 30 hours ago; the third was merged into the first and failed its own check.
    valueRun(now, 'b1', 30, 28, [[20, 1, 0.5]], { batch: 'plan-9', deliveredAt: hoursAgo(now, 27), costUsd: 0.5, check: passedCheck }),
    valueRun(now, 'b2', 30, 27, [[45, 3, 0.9]], { batch: 'plan-9', deliveredAt: hoursAgo(now, 26), costUsd: 0.9, check: passedCheck }),
    valueRun(now, 'b3', 30, 29, [[5, 1, 0.1]], { batch: 'plan-9', combinedInto: 'b1', costUsd: 0.1, check: { state: 'failed', reasons: [] } }),
    valueRun(now, 'r1', 2, 1, [[15, 1, 0.25]], { deliveredAt: hoursAgo(now, 0.5), costUsd: 0.25, check: passedCheck })
  ];
  const workflow = { id: 'wf-1', title: 'Readiness', stages: stagesSent, stage: 4, runs: ['w1', 'w2'], startedAt: hoursAgo(now, 10) };
  assert.equal((await pc.send('/api/ingest', valuePicture(projectA, runs, workflow))).status, 200);
  const { status, data } = await admin('/api/value');
  assert.equal(status, 200);
  assert.deepEqual([data.days, data.project, data.member, data.baseline, data.canSet], [7, 'all', 'all', null, true]);
  assert.deepEqual(data.rows.map(row => [row.kind, row.id, row.title, row.runs]), [
    ['run', 'r1', 'Title of r1', ['r1']], ['workflow', 'wf-1', 'Readiness', ['w1', 'w2']], ['run', 'b1', 'Title of b1', ['b1', 'b2', 'b3']]
  ], 'the newest request first');
  const figures = row => [row.requestedFrom, row.requestedAt, row.deliveredAt, row.leadMs, row.workerMs, row.waitMs, row.costUsd, row.tries, row.steps, row.check, row.counted, row.reason];
  const [alone, flow, plan] = data.rows;
  // Only the longer of the two runs is taken off the lead time; each run costs the larger of its own cost and its steps'.
  assert.deepEqual(figures(flow), ['workflow', hoursAgo(now, 10), hoursAgo(now, 3), 7 * hour, 50 * minute, 7 * hour - 50 * minute, 3.75, 4, 3, 'passed', true, null]);
  assert.deepEqual(figures(plan), ['plan', hoursAgo(now, 30), hoursAgo(now, 26), 4 * hour, 45 * minute, 4 * hour - 45 * minute, 1.5, 5, 3, 'passed', true, null]);
  assert.deepEqual(figures(alone), ['plan', hoursAgo(now, 2), hoursAgo(now, 0.5), 90 * minute, 15 * minute, 75 * minute, 0.25, 1, 1, 'passed', true, null]);
  assert.deepEqual([data.totals.changes, data.totals.counted, data.totals.leadMedianMs, data.totals.costUsd, data.totals.waitMs], [3, 3, 4 * hour, 5.5, 10 * hour + 40 * minute]);
  assert.deepEqual((await admin('/api/value?days=1')).data.rows.map(row => row.id), ['r1', 'wf-1'], 'a change is in the period by its delivery');

  // A workflow sent without its start is timed from the approval of the plan, never from when the server first saw it.
  clock.now += 5 * minute;
  const late = { id: 'wf-2', title: 'Old window', stages: stagesSent, stage: 3, runs: ['x1'] };
  assert.equal((await pc.send('/api/ingest', valuePicture(projectB, [valueRun(now, 'x1', 3, 2, [[30, 1, 1]], { deliveredAt: hoursAgo(now, 1), check: passedCheck })], late))).status, 200);
  const old = (await admin(`/api/value?project=${projectB}`)).data.rows;
  assert.deepEqual(old.map(row => [row.kind, row.id, row.requestedFrom, row.requestedAt, row.leadMs]), [['workflow', 'wf-2', 'plan', hoursAgo(now, 3), 2 * hour]]);
});

test('only a delivered change whose check passed is set against the baseline; the others say why, and a saving below zero is kept', async t => {
  const { clock, admin, addMachine } = await withAdmin(t);
  const now = clock.now, pc = await addMachine('admin', 'PC-1');
  const runs = [
    valueRun(now, 'ok', 5, 4, [[60, 1, 1]], { deliveredAt: hoursAgo(now, 3), costUsd: 1, check: passedCheck }),
    // It waited a night: 28 hours from the plan to the push, for 30 minutes of work.
    valueRun(now, 'night', 30, 29, [[30, 1, 0.5]], { deliveredAt: hoursAgo(now, 2), costUsd: 0.5, check: passedCheck }),
    // A step that reports tokens and no cost: its hours count, its money cannot be known.
    valueRun(now, 'nocost', 3, 2, [[30, 1, 0, 1000]], { deliveredAt: hoursAgo(now, 1), check: passedCheck }),
    { ...valueRun(now, 'active', 1, 0, [[5, 1, 0.1]]), status: 'active', state: 'working', finishedAt: undefined },
    valueRun(now, 'open', 6, 5, [[10, 1, 0.1]], { check: passedCheck }),
    // An older extension: a link and no time.
    valueRun(now, 'linked', 7, 6, [[10, 1, 0.1]], { check: passedCheck, mergeRequest: 'https://git.example.com/mr/7' }),
    valueRun(now, 'failed', 8, 7, [[10, 1, 0.1]], { deliveredAt: hoursAgo(now, 6), check: { state: 'failed', reasons: ['1 verify command failed.'] } }),
    valueRun(now, 'unchecked', 9, 8, [[10, 1, 0.1]], { deliveredAt: hoursAgo(now, 7) }),
    valueRun(now, 'overridden', 10, 9, [[10, 1, 0.1]], { deliveredAt: hoursAgo(now, 8), check: { state: 'overridden', reasons: [], actions: ['push'] } })
  ];
  assert.equal((await pc.send('/api/ingest', valuePicture(projectA, runs))).status, 200);
  const value = async (query = `project=${projectA}`) => (await admin(`/api/value?${query}`)).data;
  const byId = (rows, pick) => Object.fromEntries(rows.map(row => [row.id, pick(row)]));

  const before = await value();
  assert.equal(before.baseline, null);
  assert.deepEqual(byId(before.rows, row => row.reason), {
    active: 'active', nocost: null, ok: null, open: 'notDelivered', linked: 'unknownDelivery', failed: 'failed', unchecked: 'unchecked', overridden: 'overridden', night: null
  });
  assert.ok(before.rows.every(row => row.fasterHours === null && row.savedHours === null && row.savedMoney === null && row.saving === 'noBaseline'), 'no saving without a baseline');
  assert.deepEqual(before.rows.find(row => row.id === 'overridden').actions, ['push']);
  assert.deepEqual([before.totals.counted, before.totals.overridden, before.totals.savedHours, before.totals.savedMoney], [3, 1, null, null]);

  const set = await admin('/api/value/baseline', { project: projectA, hours: 8, leadHours: 24, rate: 500_000, currency: 'VND', usdRate: 25_000 }, 'PUT');
  assert.deepEqual([set.status, set.data.baseline], [200, { hours: 8, leadHours: 24, rate: 500_000, currency: 'VND', usdRate: 25_000, by: 'Quản trị', at: now }]);
  const priced = await value();
  assert.deepEqual(priced.baseline, set.data.baseline);
  const none = why => [null, null, null, why];
  assert.deepEqual(byId(priced.rows, row => [row.fasterHours, row.savedHours, row.savedMoney, row.saving]), {
    // 24 − 2 hours faster; 8 − 1 hours saved; 7 × 500,000 − 1 × 25,000.
    ok: [22, 7, 3_475_000, null],
    // 24 − 28; 8 − 27.5; −19.5 × 500,000 − 0.5 × 25,000.
    night: [-4, -19.5, -9_762_500, null],
    nocost: [22, 6.5, null, null],
    active: none('active'), open: none('notDelivered'), linked: none('unknownDelivery'), failed: none('failed'), unchecked: none('unchecked'), overridden: none('overridden')
  });
  const { totals } = priced;
  assert.deepEqual([totals.counted, totals.leadMedianMs, totals.fasterMedianHours, totals.savedHours, totals.savedMoney, totals.moneyLeftOut], [3, 2 * hour, 22, -6, -6_287_500, 1], 'plain sums, a value below zero included');

  // Every project at once: the measured figures, no saving.
  const all = await value('project=all');
  assert.ok(all.rows.length === 9 && all.rows.every(row => row.saving === 'allProjects' && row.savedHours === null));
  assert.deepEqual([all.baseline, all.totals.savedHours, all.totals.savedMoney], [null, null, null]);

  // Without the hours on the clock no change is faster or slower, and the rest stands.
  assert.equal((await admin('/api/value/baseline', { project: projectA, hours: 8, rate: 500_000, currency: 'VND', usdRate: 25_000 }, 'PUT')).status, 200);
  const plain = await value();
  assert.equal('leadHours' in plain.baseline, false);
  assert.deepEqual(byId(plain.rows.filter(row => row.counted), row => [row.fasterHours, row.savedHours]), { ok: [null, 7], nocost: [null, 6.5], night: [null, -19.5] });
  assert.deepEqual([plain.totals.fasterMedianHours, plain.totals.savedHours], [null, -6]);

  assert.equal((await admin('/api/value/baseline', { project: projectA, clear: true }, 'PUT')).status, 200);
  assert.equal((await value()).baseline, null, 'a cleared baseline is gone');
});

test('every role reads the value page of the projects it may see; only an admin or a lead sets a baseline, and the CSV quotes a formula', async t => {
  const site = await withAdmin(t), { clock, admin, addUser, addMachine, base } = site;
  const now = clock.now, pc = await addMachine('admin', 'PC-1');
  const runs = [
    valueRun(now, 'f1', 3, 2, [[30, 2, 1.5]], { title: '=1+1', deliveredAt: hoursAgo(now, 1), costUsd: 1.5, check: passedCheck }),
    valueRun(now, 'f2', 4, 3, [[20, 1, 0.5]], { title: '@SUM(A1)', check: passedCheck })
  ];
  assert.equal((await pc.send('/api/ingest', valuePicture(projectA, runs))).status, 200);
  assert.equal((await pc.send('/api/ingest', valuePicture(projectB, [valueRun(now, 'g1', 3, 2, [[30, 1, 1]], { deliveredAt: hoursAgo(now, 1), check: passedCheck })]))).status, 200);
  const member = await addUser('minh', 'Member'), viewer = await addUser('vy', 'Viewer'), other = await addUser('lan', 'Lead', [projectB]), lead = await addUser('long', 'Lead', [projectA]);
  const baseline = { project: projectA, hours: 8, rate: 40, currency: 'USD', usdRate: 1 };

  assert.equal((await member('/api/value/baseline', baseline, 'PUT')).status, 403);
  assert.equal((await viewer('/api/value/baseline', baseline, 'PUT')).status, 403);
  assert.equal((await other('/api/value/baseline', baseline, 'PUT')).status, 404, 'a lead of another project');
  assert.equal((await other(`/api/value?project=${projectA}`)).status, 404);
  assert.deepEqual((await other('/api/value')).data.rows.map(row => row.id), ['g1'], 'a lead sees the rows of its own projects');
  const wrong = [
    { hours: 0 }, { hours: -1 }, { hours: '8' }, { hours: 10_001 }, { hours: null }, { leadHours: 0 }, { leadHours: 'x' }, { leadHours: 100_001 },
    { rate: -1 }, { rate: 2e9 }, { rate: undefined }, { currency: 'usd' }, { currency: 'US' }, { currency: ['USD'] }, { currency: 'VND', usdRate: 0 }, { usdRate: 2 }, { currency: 'VND', usdRate: 2e6 }
  ];
  for (const change of wrong) assert.equal((await lead('/api/value/baseline', { ...baseline, ...change }, 'PUT')).status, 400, JSON.stringify(change));
  assert.equal((await lead('/api/value/baseline', { ...baseline, project: 'not-a-project' }, 'PUT')).status, 404);
  assert.equal((await lead('/api/value/baseline', baseline, 'PUT', { 'X-Requested-With': 'other' })).status, 403, 'only from the page');
  assert.equal((await lead(`/api/value?project=${projectA}`)).data.baseline, null, 'nothing was kept');
  const set = await lead('/api/value/baseline', baseline, 'PUT');
  assert.deepEqual([set.status, set.data.baseline.by], [200, 'LONG']);

  // A viewer reads every figure, the rate and the money included, and sets nothing.
  const seen = await viewer(`/api/value?project=${projectA}`);
  assert.deepEqual([seen.status, seen.data.baseline.rate, seen.data.canSet], [200, 40, false]);
  const counted = seen.data.rows.find(row => row.id === 'f1');
  // 8 − 1.5 hours waited; 6.5 × 40 − 1.5 × 1.
  assert.deepEqual([counted.leadMs, counted.workerMs, counted.waitMs, counted.savedHours, counted.savedMoney], [2 * hour, 30 * minute, 90 * minute, 6.5, 258.5]);

  // A person of another workspace sees none of it.
  const second = (await admin('/api/admin/workspaces', { name: 'Team B' })).data.workspace.id;
  assert.equal((await admin(`/api/admin/users?w=${second}`, { username: 'bao', name: 'Bảo', role: 'Admin', password })).status, 200);
  const bao = site.browser();
  assert.equal((await bao('/api/login', { username: 'bao', password })).status, 200);
  assert.deepEqual((await bao('/api/value')).data.rows, []);
  assert.equal((await bao(`/api/value?project=${projectA}`)).status, 404);
  assert.equal((await bao('/api/value/baseline', baseline, 'PUT')).status, 404);

  // The CSV has the same numbers, one line per change, and a title that starts like a formula is quoted.
  const response = await fetch(`${base}/api/value.csv?project=${projectA}&days=730`, { headers: { Cookie: viewer.jar.cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/csv; charset=utf-8$/);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="xdev-value-2026-12-09.csv"');
  const lines = (await response.text()).replace(/^﻿/, '').split('\r\n');
  assert.equal(lines[0], 'project,member,kind,id,title,requested_at,delivered_at,lead_minutes,worker_minutes,wait_minutes_max,cost_usd,tries,steps,check,counted,reason,'
    + 'baseline_lead_hours,faster_hours,baseline_hours,rate,currency,usd_rate,saved_hours,saved_money');
  assert.deepEqual(lines.slice(1), [
    `shop-api,Quản trị,run,f1,'=1+1,${hoursAgo(now, 3)},${hoursAgo(now, 1)},120,30,90,1.5,2,1,passed,yes,,,,8,40,USD,1,6.5,258.5`,
    `shop-api,Quản trị,run,f2,'@SUM(A1),${hoursAgo(now, 4)},,,20,,0.5,1,1,passed,no,notDelivered,,,8,40,USD,1,,`,
    ''
  ]);
  assert.equal((await fetch(`${base}/api/value.csv`)).status, 401, 'the CSV needs a session');
});

/* ---------- What a run deployed ---------- */
test('the deploys of a run are read field by field: an address to open that is not a plain http address is dropped, and the rest is kept', async t => {
  const now = Date.parse('2026-12-09T08:00:00Z'), iso = time => new Date(time).toISOString();
  const deploy = {
    repo: 'services/api', from: 'dev', to: 'build-dev', mergeRequest: 'https://gitlab.example.com/shop/api/-/merge_requests/4', open: 'https://shop.dev.example.com/orders?tab=open',
    time: iso(now - 300_000), health: { status: 200, time: iso(now - 60_000), url: 'https://10.0.0.7/internal/healthz' }, secret: 'never kept'
  };
  const kept = {
    repo: 'services/api', from: 'dev', to: 'build-dev', mr: 'https://gitlab.example.com/shop/api/-/merge_requests/4', open: 'https://shop.dev.example.com/orders?tab=open',
    time: now - 300_000, health: { status: 200, time: now - 60_000 }
  };
  const read = deploys => readPayload({ ...picture(now, projectA), runs: [{ ...picture(now, projectA).runs[0], deploys }] }, now).runs[0];
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(read([deploy]).deploys), [kept]);
  assert.ok(!JSON.stringify(read([deploy])).includes('10.0.0.7') && !JSON.stringify(read([deploy])).includes('never kept'), 'the address of the health check is not kept, whoever sends it');
  assert.equal(plain(read([{ ...deploy, open: 'http://shop.dev.example.com:8080/' }]).deploys)[0].open, 'http://shop.dev.example.com:8080/', 'http is an address too');

  const { open: _open, ...withoutOpen } = kept;
  const bad = [
    'javascript:alert(1)', 'ftp://shop.dev.example.com', 'data:text/html,<script>alert(1)</script>', 'shop.dev.example.com', '//shop.dev.example.com', 'https://',
    'https://deploy:hunter2@shop.dev.example.com', 'https://deploy@shop.dev.example.com/', 'https://:hunter2@shop.dev.example.com', 'https://@shop.dev.example.com', 'HTTPS://deploy:hunter2@shop.dev.example.com', 'https://shop.dev.example.com\\@evil.example.com/',
    `https://shop.dev.example.com/${'a'.repeat(272)}`, 'https://shop.dev.example.com/a b', 'https://shop.dev.example.com/"onclick="x', ' https://shop.dev.example.com', 7, null, true, ['https://shop.dev.example.com'], { href: 'https://shop.dev.example.com' }
  ];
  for (const open of bad) {
    const run = read([{ ...deploy, open }]);
    assert.deepEqual(plain(run.deploys), [withoutOpen], `${JSON.stringify(open).slice(0, 60)} is dropped and the deploy is kept`);
    assert.deepEqual([run.id, run.title, run.branch, run.steps.length], ['run-1', 'Add /healthz', 'xdev/squad/run-1', 2], 'and so is the run');
  }
  assert.equal(plain(read([{ ...deploy, open: `https://shop.dev.example.com/${'a'.repeat(271)}` }]).deploys)[0].open.length, 300, '300 characters are kept, 301 are not');

  // The other fields: cut to size, a wrong one left out, and an entry that names no repository or no branch dropped.
  assert.deepEqual(plain(read([{ repo: 'web', from: 'main' }]).deploys), [{ repo: 'web', from: 'main' }], 'a deploy without a request, an address, or a health result');
  const odd = plain(read([{ ...deploy, repo: `r${'x'.repeat(500)}`, from: ' dev\r\n', to: 7, mergeRequest: 'javascript:alert(1)', time: 'yesterday', health: { status: '200', time: iso(now) } }]).deploys)[0];
  assert.deepEqual([odd.repo.length, odd.from, odd.to, odd.mr, odd.time, odd.health], [120, 'dev', undefined, undefined, undefined, { status: 0, time: now }]);
  for (const health of [null, 'up', 200, [], { status: 200 }, { status: 200, time: 'now' }]) assert.equal(plain(read([{ ...deploy, health }]).deploys)[0].health, undefined, JSON.stringify(health));
  assert.equal(plain(read([{ ...deploy, health: { status: 99_999, time: iso(now) } }]).deploys)[0].health.status, 999);
  assert.deepEqual(plain(read([{ ...deploy, repo: '' }, { ...deploy, from: undefined }, null, 'deploy', [deploy], { ...deploy, repo: 'web' }]).deploys).map(item => item.repo), ['web']);
  assert.equal(read(Array.from({ length: 500 }, (_, index) => ({ ...deploy, repo: `repo-${index}` }))).deploys.length, 20, 'a list of 500 is cut');
  for (const none of [undefined, null, [], 'deploys', 7, { 0: deploy, length: 1 }, [{ open: 'https://shop.dev.example.com' }]]) assert.equal(read(none).deploys, undefined, `${JSON.stringify(none)} leaves the run without deploys`);

  // Through the server: everyone who sees the run sees what it deployed, a viewer too, and a newer picture replaces it.
  const { clock, admin, addUser, addMachine } = await withAdmin(t);
  const guest = await addUser('guest', 'Viewer');
  const pc = await addMachine('admin', 'PC-1');
  const sent = picture(clock.now, projectA);
  assert.equal((await pc.send('/api/ingest', sent)).status, 200);
  assert.equal((await admin('/api/state')).data.runs[0].deploys, undefined, 'an older extension sends none, and the run is kept as before');
  sent.runs[0].deploys = [deploy, { ...deploy, repo: 'web', open: 'https://deploy:hunter2@shop.dev.example.com' }];
  assert.equal((await pc.send('/api/ingest', sent)).status, 200);
  for (const page of [admin, guest]) {
    const { data } = await page('/api/state');
    assert.deepEqual(data.runs[0].deploys, [kept, { ...withoutOpen, repo: 'web' }]);
    assert.ok(!JSON.stringify(data).includes('hunter2') && !JSON.stringify(data).includes('10.0.0.7'));
    assert.equal(data.runs[0].title, 'Add /healthz');
  }
  delete sent.runs[0].deploys;
  await pc.send('/api/ingest', sent);
  assert.equal((await admin('/api/state')).data.runs[0].deploys, undefined, 'a newer picture without them removes them');
});

test('what GitLab says of a deploy is read from a fixed list of states, times, and a pipeline link, and anything else is left out', async t => {
  const now = Date.parse('2026-12-10T08:00:00Z'), iso = time => new Date(time).toISOString();
  const pipeline = 'https://gitlab.example.com/shop/api/-/pipelines/9';
  const deploy = {
    repo: 'services/api', from: 'dev', to: 'build-dev', time: iso(now - 600_000), state: 'up', mergedAt: iso(now - 420_000), liveAt: iso(now - 300_000),
    pipeline: { status: 'success', url: pipeline, ref: 'never kept' }, reason: 'never kept', health: { status: 200, time: iso(now - 60_000) }
  };
  const read = deploys => JSON.parse(JSON.stringify(readPayload({ ...picture(now, projectA), runs: [{ ...picture(now, projectA).runs[0], deploys }] }, now).runs[0].deploys));
  assert.deepEqual(read([deploy]), [{
    repo: 'services/api', from: 'dev', to: 'build-dev', time: now - 600_000, state: 'up', mergedAt: now - 420_000, liveAt: now - 300_000,
    pipeline: { status: 'success', url: pipeline }, health: { status: 200, time: now - 60_000 }
  }]);
  for (const state of ['waiting', 'closed', 'deploying', 'pipelineFailed', 'deployed', 'up', 'down', 'unknown']) assert.equal(read([{ ...deploy, state }])[0].state, state);
  for (const state of ['Up', 'live', '<b>up</b>', 7, null, ['up'], { up: true }]) assert.equal(read([{ ...deploy, state }])[0].state, undefined, JSON.stringify(state));
  for (const time of ['yesterday', 7, '', `${iso(now)}${' '.repeat(40)}`]) {
    const [kept] = read([{ ...deploy, mergedAt: time, liveAt: time }]);
    assert.deepEqual([kept.mergedAt, kept.liveAt, kept.repo], [undefined, undefined, 'services/api'], JSON.stringify(time));
  }
  // A pipeline keeps a GitLab status and an http link; with neither it is none.
  for (const status of ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'success', 'failed', 'canceled', 'skipped', 'manual', 'scheduled']) {
    assert.deepEqual(read([{ ...deploy, pipeline: { status } }])[0].pipeline, { status });
  }
  assert.deepEqual(read([{ ...deploy, pipeline: { status: `running${'<img src=x onerror=alert(1)>'}`, url: 'javascript:alert(1)' } }])[0].pipeline, undefined);
  assert.deepEqual(read([{ ...deploy, pipeline: { status: 'nope', url: pipeline } }])[0].pipeline, { url: pipeline });
  for (const odd of [null, 'success', [pipeline], 7]) assert.equal(read([{ ...deploy, pipeline: odd }])[0].pipeline, undefined, JSON.stringify(odd));
  // From an older extension: no state, and the rest as before.
  const { state: _state, mergedAt: _merged, liveAt: _live, pipeline: _pipeline, ...older } = deploy;
  assert.deepEqual(Object.keys(read([older])[0]).sort(), ['from', 'health', 'repo', 'time', 'to']);
});

test('the page gets its QR encoder from the server, under the same rule for scripts', async t => {
  const { base } = await serve(t);
  const script = await fetch(`${base}/qr.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /javascript/);
  assert.equal(script.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await script.text(), readFileSync(join(__dirname, '..', 'server', 'public', 'qr.js'), 'utf8'));
  const index = await fetch(`${base}/`);
  assert.match(index.headers.get('content-security-policy'), /^default-src 'none'; script-src 'self'; /, 'scripts still come from the server only');
  const html = await index.text();
  assert.ok(html.indexOf('<script src="/qr.js"></script>') > 0 && html.indexOf('<script src="/qr.js"></script>') < html.indexOf('<script src="/app.js"></script>'), 'the page loads the encoder before the script that uses it');
  assert.match(readFileSync(join(__dirname, '..', 'server', 'kustomization.yaml'), 'utf8'), /^\s+- public\/qr\.js$/m, 'and the Kubernetes deploy carries the file');
});

/** What a machine with approvals on offers: one of each kind, each with an id of 16 and a seal of 64 hex digits. */
function offerOf(digit, kind, extra = {}) {
  const subject = kind === 'plan' ? { plan: 'plan-1', shown: { tasks: [{ role: 'Implement', title: 'Add <b>the</b> endpoint', repo: '.', model: 'opus' }], approver: 'human' } }
    : kind === 'stage' ? { workflow: 'wf-1', shown: { stage: { name: 'Design', index: 1, draft: '# Design <script>x</script>' } } }
      : kind === 'step' ? { run: 'run-1', shown: { step: { role: 'Review', title: 'Review it', index: 1, count: 2 } } }
        : kind === 'deploy' ? { run: 'run-1', shown: { deploys: [{ repo: '.', from: 'main', to: 'production' }] } }
          : { run: 'run-1', shown: { trees: [{ repo: '.', branch: 'xdev/squad/run-1', files: 2 }], ...(kind === 'push' ? { target: 'main', title: 'Add /healthz' } : {}) } };
  return { id: digit.repeat(16), kind, title: 'Add /healthz', seal: digit.repeat(64), ...subject, ...extra };
}
const offered = () => [
  offerOf('1', 'plan'), offerOf('2', 'step'), offerOf('3', 'stage'),
  offerOf('4', 'merge', { check: { state: 'unchecked', reasons: ['No verify command ran on this run.'] } }),
  offerOf('5', 'push', { check: { state: 'passed', reasons: [] } }), offerOf('6', 'deploy')
];

test('an offer is read strictly: a wrong id, seal, kind, or subject leaves it out, and the payload still stands', () => {
  const now = Date.parse('2026-12-09T08:00:00Z');
  const read = offers => readPayload({ ...picture(now, projectA), offers }, now).offers;
  assert.deepEqual(read(undefined), [], 'a machine from before approvals offers nothing');
  assert.deepEqual(read('everything'), []);
  const good = read(offered());
  assert.deepEqual(good.map(offer => offer.kind), ['plan', 'step', 'stage', 'merge', 'push', 'deploy']);
  assert.equal(good[3].unchecked, true, 'a merge of a run that is not checked needs the person to go ahead');
  assert.equal(good[4].unchecked, false);
  assert.equal(good[2].shown.stage.draft, '# Design <script>x</script>', 'a draft is kept as text');
  const bad = [
    { ...offerOf('1', 'plan'), id: 'G'.repeat(16) }, { ...offerOf('1', 'plan'), id: ['1'.repeat(16)] }, { ...offerOf('1', 'plan'), seal: 'short' },
    { ...offerOf('1', 'plan'), kind: 'delete' }, { ...offerOf('1', 'plan'), kind: 'Plan' }, { ...offerOf('1', 'plan'), plan: undefined },
    { ...offerOf('2', 'step'), run: ['run-1'] }, { ...offerOf('3', 'stage'), workflow: 7 }, null, 'offer', 7
  ];
  assert.deepEqual(read(bad), []);
  const huge = read([{ ...offerOf('1', 'plan'), title: 'x'.repeat(5000), shown: { tasks: Array.from({ length: 500 }, () => ({ role: 'Implement', title: 't'.repeat(900), brief: 'never kept' })), findings: 'x' } }]);
  assert.ok(huge[0].title.length <= 200 && huge[0].shown.tasks.length <= 20 && huge[0].shown.tasks.every(task => task.title.length <= 200));
  assert.ok(!JSON.stringify(huge).includes('never kept'));
  const decided = readPayload({ ...picture(now, projectA), decided: [{ id: 'a'.repeat(16), ok: true, message: 'm'.repeat(900) }, { id: 'nope', ok: true }, { id: ['a'.repeat(16)] }] }, now).decided;
  assert.deepEqual(decided.map(item => [item.id, item.ok, item.message.length <= 200]), [['a'.repeat(16), true, true]]);
});

test('a person who may decide says yes once on the web, and the machine that offered it fetches the decision and answers', async t => {
  const site = await withAdmin(t), { clock, admin, addUser, addMachine } = site;
  const linh = await addUser('linh', 'Member'), khoa = await addUser('khoa', 'Member'), lead = await addUser('lan', 'Lead'), guest = await addUser('guest', 'Viewer');
  const mine = await addMachine('linh'), theirs = await addMachine('khoa');
  const offers = offered();
  assert.equal((await mine.send('/api/ingest', picture(clock.now, projectA, { offers }))).status, 200);
  assert.equal((await theirs.send('/api/ingest', picture(clock.now, projectA))).status, 200);

  const kinds = async page => ((await page('/api/state')).data.offers ?? []).map(item => item.kind);
  assert.deepEqual(await kinds(linh), ['plan', 'step', 'stage', 'merge', 'push', 'deploy'], 'the owner of the machine may press every kind');
  assert.deepEqual(await kinds(lead), ['plan', 'step', 'stage'], 'a lead presses plan, step, and stage for any machine of the workspace');
  assert.deepEqual(await kinds(admin), ['plan', 'step', 'stage']);
  assert.deepEqual(await kinds(khoa), [], 'a member sees the buttons of their own machines only');
  assert.deepEqual(await kinds(guest), [], 'a viewer sees none');
  const shown = (await linh('/api/state')).data.offers[0];
  assert.deepEqual([shown.machine, shown.m, shown.p, shown.key], ['linh-pc', 'linh', projectA, `${projectA}/linh/plan-1`]);

  const decide = (page, index, body = {}) => page('/api/decide', { offer: offers[index].id, seal: offers[index].seal, ...body });
  assert.equal((await decide(guest, 0)).status, 403);
  assert.equal((await decide(khoa, 0)).status, 403);
  assert.equal((await decide(lead, 3, { unchecked: true })).status, 403, 'a merge uses the owner\'s git sign-in and stays with the owner');
  for (const index of [4, 5]) assert.equal((await decide(lead, index)).status, 403);
  // As every change: the page's own header and the same origin.
  assert.equal((await linh('/api/decide', { offer: offers[0].id, seal: offers[0].seal }, 'POST', { 'X-Requested-With': 'other' })).status, 403);
  assert.equal((await linh('/api/decide', { offer: offers[0].id, seal: offers[0].seal }, 'POST', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await site.browser()('/api/decide', { offer: offers[0].id, seal: offers[0].seal })).status, 401, 'a session is needed');
  for (const body of [{ offer: 'x', seal: offers[0].seal }, { offer: [offers[0].id], seal: offers[0].seal }, { offer: offers[0].id, seal: [offers[0].seal] }, {}]) {
    assert.equal((await linh('/api/decide', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await linh('/api/decide', { offer: 'f'.repeat(16), seal: 'f'.repeat(64) })).status, 404, 'an offer the machine never made');
  assert.equal((await linh('/api/decide', { offer: offers[0].id, seal: 'f'.repeat(64) })).status, 409, 'a seal that is not the one the machine sent');

  // The first yes wins.
  const yes = await decide(lead, 0);
  assert.equal(yes.status, 200);
  assert.match(yes.data.decision.id, /^[0-9a-f]{16}$/);
  assert.equal((await decide(linh, 0)).status, 409);

  // The machine that offered it fetches it, with its age by the server's clock; another machine gets nothing.
  clock.now += 2000;
  const asked = await mine.send(`/api/machine/decisions?project=${projectA}`);
  assert.equal(asked.status, 200);
  assert.equal(asked.data.next, 3, 'a machine asks every three seconds');
  assert.deepEqual(asked.data.decisions, [{ id: yes.data.decision.id, offer: offers[0].id, kind: 'plan', seal: offers[0].seal, unchecked: false, by: 'LAN', user: 'lan', age: 2000 }]);
  assert.deepEqual((await theirs.send(`/api/machine/decisions?project=${projectA}`)).data.decisions, []);
  assert.equal((await mine.send('/api/machine/decisions?project=nope')).status, 400);
  assert.equal((await mine.send('/api/machine/decisions')).status, 400);

  // The machine answers with its next picture; the plan no longer waits, so its offer is gone.
  assert.equal((await mine.send('/api/ingest', picture(clock.now, projectA, { offers: offers.slice(1), decided: [{ id: yes.data.decision.id, ok: true, message: 'Plan approved.' }] }))).status, 200);
  const record = (await lead('/api/state')).data.decisions;
  assert.deepEqual(record.map(item => [item.kind, item.by, item.byName, item.state, item.result.message, item.machine, item.title]), [['plan', 'lan', 'LAN', 'done', 'Plan approved.', 'linh-pc', 'Add /healthz']]);
  assert.match(record[0].from, /127\.0\.0\.1/, 'a lead and an admin see from which address');
  assert.deepEqual(await kinds(lead), ['step', 'stage']);
  assert.equal((await decide(linh, 0)).status, 409, 'an offer that is no longer the newest one is refused');
  assert.deepEqual((await mine.send(`/api/machine/decisions?project=${projectA}`)).data.decisions, [], 'a decision is answered once');
  // A member sees the decisions on their own machines, without the address; a viewer sees none.
  const own = (await linh('/api/state')).data.decisions;
  assert.deepEqual([own.length, own[0].from], [1, undefined]);
  assert.deepEqual((await guest('/api/state')).data.decisions, []);
  assert.deepEqual((await khoa('/api/state')).data.decisions, []);

  // A machine that a revoked token belonged to offers nothing any more.
  assert.equal((await admin(`/api/admin/machines/${mine.id}`, undefined, 'DELETE')).status, 200);
  assert.deepEqual(await kinds(linh), []);
  assert.equal((await decide(linh, 1)).status, 404);
});

test('merge, push, and deploy need a password typed in the last ten minutes, and a run that is not checked needs a yes to go ahead', async t => {
  const { clock, addUser, addMachine } = await withAdmin(t);
  const linh = await addUser('linh', 'Member'), pc = await addMachine('linh');
  const offers = offered();
  await pc.send('/api/ingest', picture(clock.now, projectA, { offers }));
  const decide = (index, body = {}) => linh('/api/decide', { offer: offers[index].id, seal: offers[index].seal, ...body });

  // Ten minutes after signing in, a merge asks for the password again; a step does not.
  clock.now += 11 * 60_000;
  await pc.send('/api/ingest', picture(clock.now, projectA, { offers }));
  for (const index of [3, 4, 5]) {
    const asked = await decide(index, { unchecked: true });
    assert.equal(asked.status, 401, offers[index].kind);
    assert.equal(asked.data.again, true, 'the page asks for the password; the session stays');
  }
  assert.equal((await linh('/api/state')).status, 200, 'still signed in');
  assert.equal((await decide(3, { unchecked: true, password: 'not the password' })).status, 401);
  assert.equal((await decide(3, { unchecked: true, password: ['x'] })).status, 401);

  // With the password, a run that is not checked still needs the person to say they go ahead.
  assert.equal((await decide(3, { password })).status, 400);
  const merged = await decide(3, { unchecked: true });
  assert.equal(merged.status, 200, 'the password was typed a moment ago');
  assert.equal((await decide(4)).status, 200, 'a checked run needs no more');
  assert.equal((await decide(1)).status, 200);
  const record = (await linh('/api/state')).data.decisions;
  assert.deepEqual(record.map(item => [item.kind, item.unchecked]), [['step', false], ['push', false], ['merge', true]]);
  const asked = (await pc.send(`/api/machine/decisions?project=${projectA}`)).data.decisions;
  assert.deepEqual(asked.map(item => [item.kind, item.unchecked]), [['merge', true], ['push', false], ['step', false]]);

  // Five wrong passwords lock it for a quarter of an hour, as at sign-in.
  clock.now += 11 * 60_000;
  await pc.send('/api/ingest', picture(clock.now, projectA, { offers: offers.map(offer => ({ ...offer, id: offer.id.replace(/./, 'a'), seal: offer.seal.replace(/./, 'a') })) }));
  const fresh = (await linh('/api/state')).data.offers.find(offer => offer.kind === 'deploy');
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await linh('/api/decide', { offer: fresh.id, seal: fresh.seal, password: 'wrong wrong' })).status, 401);
  assert.equal((await linh('/api/decide', { offer: fresh.id, seal: fresh.seal, password })).status, 429);
});

test('a decision waits ten minutes; the record of decisions is kept with the audit and survives a restart', async t => {
  const site = await withAdmin(t), { clock, addUser, addMachine } = site;
  const linh = await addUser('linh', 'Member'), pc = await addMachine('linh');
  const offers = offered();
  await pc.send('/api/ingest', picture(clock.now, projectA, { offers }));
  const yes = await linh('/api/decide', { offer: offers[1].id, seal: offers[1].seal });
  assert.equal(yes.status, 200);
  clock.now += 10 * 60_000 + 1000;
  assert.deepEqual((await pc.send(`/api/machine/decisions?project=${projectA}`)).data.decisions, [], 'a yes does not fire the next morning');
  assert.equal((await linh('/api/state')).data.decisions[0].state, 'expired');
  // An answer that comes anyway is kept: the machine knows what it did.
  await pc.send('/api/ingest', picture(clock.now, projectA, { offers, decided: [{ id: yes.data.decision.id, ok: false, message: 'Older than ten minutes.' }] }));
  assert.equal((await linh('/api/state')).data.decisions[0].state, 'refused');
  // A decision that expired does not hold the offer: the person may say yes again.
  assert.equal((await linh('/api/decide', { offer: offers[1].id, seal: offers[1].seal })).status, 200);
  await site.stop();
  const again = await withAdmin2(t, site.dataDir);
  assert.deepEqual((await again('/api/state')).data.decisions.map(item => [item.kind, item.state]), [['step', 'waiting'], ['step', 'refused']]);
  await again.site.stop();
});

test('a user of another workspace sees no offer and cannot decide one', async t => {
  const site = await withAdmin(t), { admin, clock } = site;
  const second = (await admin('/api/admin/workspaces', { name: 'Team B' })).data.workspace.id;
  assert.equal((await admin(`/api/admin/users?w=${second}`, { username: 'bao', name: 'Bảo', role: 'Admin', password })).status, 200);
  const bao = site.browser();
  await bao('/api/login', { username: 'bao', password });
  const pc = await site.addMachine('admin');
  const offers = offered();
  await pc.send('/api/ingest', picture(clock.now, projectA, { offers }));
  assert.equal((await admin('/api/state')).data.offers.length, 6, 'the owner of the machine');
  assert.deepEqual((await bao('/api/state')).data.offers, []);
  assert.equal((await bao('/api/decide', { offer: offers[0].id, seal: offers[0].seal })).status, 404);
  assert.deepEqual((await admin(`/api/state?w=${second}`)).data.offers, [], 'even an owner of the server decides in the workspace it has open');
  assert.equal((await admin(`/api/decide?w=${second}`, { offer: offers[0].id, seal: offers[0].seal })).status, 404);
});

test('a machine is told to ask every five seconds when more than fifty machines send', async t => {
  const { clock, addMachine } = await withAdmin(t);
  const pcs = [];
  for (let index = 0; index < 51; index++) pcs.push(await addMachine('admin', `PC-${index}`));
  for (const pc of pcs.slice(0, 50)) await pc.send('/api/ingest', picture(clock.now, projectA));
  assert.equal((await pcs[0].send(`/api/machine/decisions?project=${projectA}`)).data.next, 3);
  await pcs[50].send('/api/ingest', picture(clock.now, projectA));
  assert.equal((await pcs[0].send(`/api/machine/decisions?project=${projectA}`)).data.next, 5);
});

test('the site installs as an app: the manifest, the worker, and the icons are served with their types, and the policy lets only those in', async t => {
  const { base } = await serve(t);
  const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  const sizes = { '/icon-192.png': 192, '/icon-512.png': 512, '/icon-maskable-512.png': 512, '/apple-touch-icon.png': 180 };
  for (const [path, type] of [
    ['/', 'text/html; charset=utf-8'], ['/manifest.webmanifest', 'application/manifest+json'], ['/sw.js', 'text/javascript; charset=utf-8'], ['/offline.html', 'text/html; charset=utf-8'],
    ['/icon-192.png', 'image/png'], ['/icon-512.png', 'image/png'], ['/icon-maskable-512.png', 'image/png'], ['/apple-touch-icon.png', 'image/png']
  ]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('content-type'), type, path);
    assert.equal(response.headers.get('cache-control'), 'no-cache', path);
    assert.equal(response.headers.get('content-security-policy'), policy, path);
    const body = Buffer.from(await response.arrayBuffer());
    if (sizes[path]) {
      assert.equal(body.subarray(1, 4).toString(), 'PNG', path);
      assert.deepEqual([body.readUInt32BE(16), body.readUInt32BE(20)], [sizes[path], sizes[path]], path);
    }
  }
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  assert.equal(manifest.name, 'xDev AI');
  assert.equal(manifest.short_name, 'xDev AI');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.background_color, '#03103a');
  assert.equal(manifest.theme_color, '#03103a');
  assert.deepEqual(manifest.icons.map(icon => [icon.src, icon.purpose ?? 'any']), [['/icon.svg', 'any'], ['/icon-192.png', 'any'], ['/icon-512.png', 'any'], ['/icon-maskable-512.png', 'maskable']]);
  const index = await (await fetch(`${base}/`)).text();
  for (const tag of ['<link rel="manifest" href="/manifest.webmanifest">', '<meta name="theme-color" content="#03103a">', '<meta name="apple-mobile-web-app-capable" content="yes">', '<link rel="apple-touch-icon" href="/apple-touch-icon.png">']) {
    assert.ok(index.includes(tag), tag);
  }
  // The worker keeps one page and asks the server for nothing but what waits.
  const worker = await (await fetch(`${base}/sw.js`)).text();
  assert.doesNotMatch(worker, /\.put\(/);
  assert.match(worker, /cache\.add\(OFFLINE\)/);

  // Kubernetes gets every file the site serves, and the server's push module.
  const kustomization = readFileSync(join(__dirname, '..', 'server', 'kustomization.yaml'), 'utf8');
  // A checkout on Windows may end the lines with \r\n.
  for (const name of readdirSync(join(__dirname, '..', 'server', 'public'))) assert.match(kustomization, new RegExp(`- public/${name.replace('.', '\\.')}\\r?\\n`), name);
  assert.match(kustomization, /- push\.cjs\r?\n/);
});
