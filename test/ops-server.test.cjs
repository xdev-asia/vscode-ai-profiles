const assert = require('node:assert/strict');
const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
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
