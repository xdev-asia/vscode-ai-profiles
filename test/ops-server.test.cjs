const assert = require('node:assert/strict');
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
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
  assert.deepEqual(made.data.user, { username: 'admin', name: 'Quản trị', role: 'Admin' });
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
  assert.deepEqual((await pc.send('/api/ingest')).data, { ok: true, service: 'xdev-ops', user: 'Quản trị', machine: 'PC-1' });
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
  assert.deepEqual(state.me, { username: 'admin', name: 'Quản trị', role: 'Admin', details: true });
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
