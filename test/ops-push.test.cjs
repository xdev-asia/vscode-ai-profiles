const assert = require('node:assert/strict');
const { createPublicKey, randomBytes, verify } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { createOps } = require('../server/ops-server.cjs');

const password = 'correct horse 1';
const project = { id: 'd'.repeat(16), name: 'shop-api' };
const keys = () => ({ p256dh: randomBytes(65).toString('base64url'), auth: randomBytes(16).toString('base64url') });

/** A stand-in for a push service on this machine: keeps what each request carried, and answers 410 for an endpoint that is gone. */
async function pushService(t) {
  const got = [], gone = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      got.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(gone.has(req.url) ? 410 : 201).end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { got, gone, origin: `http://127.0.0.1:${server.address().port}` };
}

/** A server with a clock the test moves. With a stand-in push service, its host is let in: in tests only. */
async function serve(t, { service, dataDir = mkdtempSync(join(tmpdir(), 'xdev-push-')), subject = 'mailto:ops@example.com', keep = false } = {}) {
  const clock = { now: Date.parse('2026-12-10T08:00:00Z') };
  const ops = createOps({
    dataDir, scryptN: 1024, log: () => {}, now: () => clock.now, ...(subject ? { pushSubject: subject } : {}),
    ...(service ? { pushHosts: ['127.0.0.1'], pushHttp: true } : {})
  });
  const server = http.createServer(ops.handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const stop = async () => {
    ops.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  };
  t.after(async () => {
    if (server.listening) await stop();
    if (!keep) rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = () => {
    let cookie = '';
    return async (path, body, method) => {
      const response = await fetch(base + path, {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: { 'X-Requested-With': 'xdev-ops', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return { status: response.status, data: await response.json().catch(() => null) };
    };
  };
  return { ops, base, clock, dataDir, browser, stop };
}

/**
 * A team: the owner of the server, linh whose machine sends, khoa a Member who sees the project, a Lead, a Viewer, and
 * the Admin of another workspace. Each has turned on notifications on one phone.
 */
async function team(t, service) {
  const site = await serve(t, { service });
  const admin = site.browser();
  assert.equal((await admin('/api/setup', { code: site.ops.setupCode(), username: 'admin', name: 'Admin', password })).status, 200);
  const people = { admin };
  const join_ = async (username, role, extra = {}, w = '') => {
    assert.equal((await admin(`/api/admin/users${w}`, { username, name: username.toUpperCase(), role, password, ...extra })).status, 200);
    people[username] = site.browser();
    assert.equal((await people[username]('/api/login', { username, password })).status, 200);
  };
  await join_('linh', 'Member');
  await join_('khoa', 'Member', { projects: [project.id] });
  await join_('lead', 'Lead');
  await join_('guest', 'Viewer');
  const space = (await admin('/api/admin/workspaces', { name: 'Other' })).data.workspace;
  await join_('other', 'Admin', {}, `?w=${space.id}`);
  for (const [username, page] of Object.entries(people)) {
    assert.equal((await page('/api/push/subscribe', { endpoint: `${service.origin}/send/${username}`, keys: keys() })).status, 200, username);
  }
  const token = (await admin('/api/admin/machines', { label: 'linh-pc', owner: 'linh' })).data.token;
  const send = async body => {
    const response = await fetch(`${site.base}/api/ingest`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.text());
    await site.ops.push.idle();
  };
  const machine = async path => (await fetch(site.base + path, { headers: { Authorization: `Bearer ${token}` } })).json();
  const pending = async username => {
    const answer = await people[username]('/api/push/pending');
    assert.equal(answer.status, 200);
    return answer.data.events;
  };
  return { ...site, people, send, machine, pending };
}

const run = (id, state, extra = {}) => ({
  id, title: `Run ${id}`, status: 'active', state, step: 0, startedAt: '2026-12-10T07:00:00Z',
  steps: [{ role: 'Implement', status: { working: 'running', waiting: 'pending' }[state] ?? state, attempts: state === 'waiting' ? 0 : 1 }], ...extra
});
const flow = extra => ({ id: 'wf-1', title: 'Readiness', stages: ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release'], stage: 2, draft: false, planWaiting: false, runs: ['run-1'], ...extra });
const picture = (runs, extra = {}) => ({ v: 1, extension: '0.40.0', project, planTasks: 0, runs, ...extra });
const offer = (digit, kind, extra) => ({ id: digit.repeat(16), kind, seal: digit.repeat(64), title: `Offer ${digit}`, ...extra });

test('the key signs a JWT for the push service that verifies, names the endpoint, and lasts twelve hours; the key stays after a restart', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'xdev-push-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const site = await serve(t, { dataDir, keep: true });
  const page = site.browser();
  assert.equal((await page('/api/push/key')).status, 401, 'a page that is not signed in gets no key');
  await page('/api/setup', { code: site.ops.setupCode(), username: 'admin', name: 'Admin', password });
  const { data } = await page('/api/push/key');
  assert.match(data.key, /^[A-Za-z0-9_-]{87}$/, 'an uncompressed P-256 point, 65 bytes in base64url');
  const raw = Buffer.from(data.key, 'base64url');
  assert.equal(raw[0], 4);
  const publicKey = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });

  const token = site.ops.push.jwt('https://fcm.googleapis.com');
  const [head, body, signature] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url')), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(Buffer.from(body, 'base64url')), { aud: 'https://fcm.googleapis.com', exp: site.clock.now / 1000 + 12 * 3600, sub: 'mailto:ops@example.com' });
  assert.equal(Buffer.from(signature, 'base64url').length, 64, 'the signature is in IEEE P1363 form');
  assert.ok(verify('sha256', Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));

  await site.stop();
  const again = await serve(t, { dataDir, keep: true, subject: null });
  assert.equal(again.ops.push.publicKey, data.key, 'the key pair is kept in the data folder');
  assert.equal(JSON.parse(Buffer.from(again.ops.push.jwt('https://web.push.apple.com').split('.')[1], 'base64url')).sub, 'https://github.com/xdev-asia/vscode-ai-sdlc', 'the default subject names the repository');
  assert.throws(() => createOps({ dataDir, scryptN: 1024, pushSubject: 'ops@example.com' }), /push-subject/);
});

test('a phone subscribes only with an https endpoint of a known push service, at most ten per person; a viewer may subscribe', async t => {
  const site = await serve(t);
  const admin = site.browser();
  await admin('/api/setup', { code: site.ops.setupCode(), username: 'admin', name: 'Admin', password });
  await admin('/api/admin/users', { username: 'guest', name: 'Guest', role: 'Viewer', password });
  const subscribe = (page, endpoint, extra = {}) => page('/api/push/subscribe', { endpoint, keys: keys(), ...extra });
  for (const endpoint of [
    'http://fcm.googleapis.com/fcm/send/a', 'https://evil.example.com/fcm.googleapis.com', 'https://fcm.googleapis.com.evil.example.com/x', 'https://notfcm.googleapis.com/x',
    'https://user:pw@fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://127.0.0.1/x', 'ftp://push.apple.com/x', 'not a url', 42, `https://fcm.googleapis.com/${'x'.repeat(2000)}`
  ]) assert.equal((await subscribe(admin, endpoint)).status, 400, String(endpoint).slice(0, 60));
  assert.equal((await subscribe(admin, 'https://fcm.googleapis.com/fcm/send/a', { keys: { p256dh: '<b>', auth: 'x' } })).status, 400, 'keys of another shape');
  assert.equal((await admin('/api/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: keys() }, 'POST')).status, 200);
  const fresh = await fetch(`${site.base}/api/push/subscribe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/x', keys: keys() }) });
  assert.equal(fresh.status, 403, 'a form of another site cannot subscribe');

  for (const endpoint of ['https://updates.push.services.mozilla.com/wpush/v2/a', 'https://web.push.apple.com/a', 'https://wns2-par02p.notify.windows.com/w/?token=a']) {
    assert.equal((await subscribe(admin, endpoint)).status, 200, endpoint);
  }
  assert.equal((await subscribe(admin, 'https://fcm.googleapis.com/fcm/send/a')).status, 200, 'the same phone again is not a second one');
  for (let index = 0; index < 6; index++) assert.equal((await subscribe(admin, `https://fcm.googleapis.com/fcm/send/b${index}`)).status, 200);
  assert.equal((await admin('/api/push/key')).data.devices, 10);
  assert.equal((await subscribe(admin, 'https://fcm.googleapis.com/fcm/send/eleven')).status, 400, 'an eleventh is refused');
  assert.equal((await admin('/api/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/b0' }, 'DELETE')).status, 200);
  assert.equal((await admin('/api/push/key')).data.devices, 9);

  const guest = site.browser();
  await guest('/api/login', { username: 'guest', password });
  assert.equal((await subscribe(guest, 'https://fcm.googleapis.com/fcm/send/guest')).status, 200, 'a viewer may subscribe');
  // A phone that someone else signs in on goes to that person.
  assert.equal((await subscribe(guest, 'https://fcm.googleapis.com/fcm/send/a')).status, 200);
  assert.equal((await admin('/api/push/key')).data.devices, 8);

  assert.deepEqual((await guest('/api/push/key')).data.kinds, ['plan', 'stage', 'question', 'step', 'failed', 'merge', 'push', 'deploy']);
  assert.equal((await guest('/api/push/kinds', { kinds: ['plan', 'nope'] })).status, 400);
  assert.equal((await guest('/api/push/kinds', { kinds: ['plan', 'failed'] })).status, 200);
  assert.deepEqual((await guest('/api/push/key')).data.kinds, ['plan', 'failed']);

  // Locking a person ends their subscriptions.
  const users = (await admin('/api/admin')).data.users;
  assert.ok(users.some(user => user.username === 'guest'));
  assert.equal((await admin('/api/admin/users/guest', { disabled: true }, 'PUT')).status, 200);
  assert.equal((await admin('/api/admin/users/guest', { disabled: false }, 'PUT')).status, 200);
  await guest('/api/login', { username: 'guest', password });
  assert.equal((await guest('/api/push/key')).data.devices, 0);
});

test('pictures in order notify the owner and the leads of what starts to wait, a merge only the owner, and no viewer, member, or other workspace', { timeout: 60_000 }, async t => {
  const service = await pushService(t);
  const site = await team(t, service);
  const { send, pending, clock, ops } = site;

  // The first picture of a machine is what already waits: nothing starts to wait in it.
  await send(picture([run('run-1', 'working')], { planTasks: 0 }));
  assert.equal(service.got.length, 0);

  await send(picture([run('run-1', 'working')], { planTasks: 2, workflow: flow({ planWaiting: true }) }));
  assert.deepEqual(service.got.map(item => item.path).sort(), ['/send/admin', '/send/lead', '/send/linh']);
  const sent = service.got[0];
  assert.equal(sent.method, 'POST');
  assert.equal(sent.body.length, 0, 'a push carries nothing');
  assert.equal(sent.headers.ttl, '3600');
  assert.equal(sent.headers.urgency, 'high');
  assert.equal(sent.headers['content-length'], '0');
  const [, jwt, key] = sent.headers.authorization.match(/^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/);
  assert.equal(key, ops.push.publicKey);
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
  assert.equal(claims.aud, service.origin);
  assert.equal(claims.sub, 'mailto:ops@example.com');

  // Within thirty seconds a person gets no second push; the event waits for the phone to ask.
  await send(picture([run('run-1', 'blocked', { note: 'Which port?' })], { planTasks: 2, workflow: flow({ planWaiting: true }) }));
  assert.equal(service.got.length, 3);
  clock.now += 31_000;
  await send(picture([run('run-1', 'failed')], { planTasks: 2, workflow: flow({ planWaiting: true }) }));
  assert.equal(service.got.length, 6);
  clock.now += 31_000;
  await send(picture([run('run-1', 'failed'), run('run-2', 'done', { status: 'done' })], {
    planTasks: 2, workflow: flow({ planWaiting: true }), offers: [offer('7', 'merge', { run: 'run-2', check: { state: 'passed', reasons: [] } })]
  }));
  assert.deepEqual(service.got.slice(6).map(item => item.path), ['/send/linh'], 'a merge notifies the owner only');

  const linh = await pending('linh');
  assert.deepEqual(linh.map(item => item.kind), ['merge', 'failed', 'question', 'plan'], 'newest first, and an item that keeps waiting is one event');
  assert.equal(linh[0].title, 'xDev AI · shop-api');
  assert.equal(linh[0].body, 'Run “Offer 7” chờ merge');
  assert.equal(linh[0].url, `/?open=run/run-2&w=${linh[0].url.split('&w=')[1]}`);
  assert.match(linh[2].body, /^Run “Run run-1” đang hỏi$/);
  assert.equal(linh[3].body, 'Plan “Readiness” chờ duyệt');
  assert.match(linh[3].url, /^\/\?open=flow\/wf-1&w=[0-9a-f]{8}$/);
  assert.deepEqual(await pending('linh'), [], 'each event is returned once');
  assert.deepEqual((await pending('lead')).map(item => item.kind), ['failed', 'question', 'plan']);
  assert.deepEqual((await pending('admin')).map(item => item.kind), ['failed', 'question', 'plan']);
  for (const username of ['khoa', 'guest', 'other']) assert.deepEqual(await pending(username), [], username);
  assert.equal(service.got.filter(item => ['/send/khoa', '/send/guest', '/send/other'].includes(item.path)).length, 0);

  // A stage that gets a draft, and a run that waits for its next step.
  clock.now += 31_000;
  await send(picture([run('run-1', 'failed'), run('run-3', 'waiting')], { workflow: flow({ draft: true }) }));
  assert.deepEqual((await pending('lead')).map(item => [item.kind, item.body]), [['step', 'Run “Run run-3” chờ chạy bước kế'], ['stage', 'Plan của “Readiness” có bản nháp chờ duyệt']]);

  // A person who turned a kind off is not told of it.
  assert.equal((await site.people.admin('/api/push/kinds', { kinds: ['plan'] })).status, 200);
  clock.now += 31_000;
  const before = service.got.length;
  await send(picture([run('run-1', 'failed'), run('run-3', 'waiting'), run('run-4', 'blocked')], { workflow: flow({ draft: true }) }));
  assert.deepEqual(service.got.slice(before).map(item => item.path).sort(), ['/send/lead', '/send/linh']);

  // An answer 410 from the push service ends that subscription.
  service.gone.add('/send/lead');
  clock.now += 31_000;
  await send(picture([run('run-1', 'failed'), run('run-3', 'waiting'), run('run-4', 'blocked'), run('run-5', 'blocked')], { workflow: flow({ draft: true }) }));
  assert.equal((await site.people.lead('/api/push/key')).data.devices, 0);
  assert.equal((await site.people.linh('/api/push/key')).data.devices, 1);
});

test('a person is not told of what their own yes on the web started', { timeout: 60_000 }, async t => {
  const service = await pushService(t);
  const site = await team(t, service);
  const { send, pending, machine, people } = site;
  const plan = offer('3', 'plan', { plan: 'plan-1', shown: { tasks: [{ role: 'Implement', title: 'Add /healthz' }] } });
  await send(picture([], { planTasks: 1, offers: [plan] }));
  await send(picture([], { planTasks: 1, offers: [plan] }));
  for (const username of ['linh', 'lead', 'admin']) await pending(username);
  const decided = await people.lead('/api/decide', { offer: plan.id, seal: plan.seal });
  assert.equal(decided.status, 200);
  const { decisions } = await machine(`/api/machine/decisions?project=${project.id}`);
  assert.equal(decisions.length, 1);
  // The machine carried it out: the plan no longer waits, and its run waits for its first step.
  await send(picture([run('run-9', 'waiting')], { planTasks: 0, decided: [{ id: decisions[0].id, ok: true, message: 'Started 1 run.' }] }));
  assert.deepEqual(await pending('lead'), []);
  assert.deepEqual((await pending('linh')).map(item => item.kind), ['step']);
  assert.deepEqual((await pending('admin')).map(item => item.kind), ['step']);
});

test('the phone asks what waits: at most five, newest first, each once, only its own person', { timeout: 60_000 }, async t => {
  const service = await pushService(t);
  const site = await team(t, service);
  const { send, pending } = site;
  await send(picture([]));
  await send(picture(Array.from({ length: 7 }, (_, index) => run(`run-${index}`, 'blocked'))));
  const first = await pending('linh');
  assert.equal(first.length, 5);
  assert.deepEqual(first.map(item => item.body), [6, 5, 4, 3, 2].map(index => `Run “Run run-${index}” đang hỏi`));
  assert.equal(new Set(first.map(item => item.id)).size, 5);
  assert.deepEqual((await pending('linh')).map(item => item.body), [1, 0].map(index => `Run “Run run-${index}” đang hỏi`));
  assert.deepEqual(await pending('linh'), []);
  assert.equal((await pending('lead')).length, 5, 'what one person was given stays for another');
  assert.equal((await fetch(`${site.base}/api/push/pending`)).status, 401, 'a phone that is signed out gets nothing');

  // Events are kept seven days.
  site.clock.now += 8 * 86_400_000;
  site.ops.push.prune();
  assert.equal((await site.people.admin('/api/login', { username: 'admin', password })).status, 200);
  assert.deepEqual(await pending('admin'), []);
});

test('the service worker keeps only the offline page, never /api/, and shows what the server says waits', async () => {
  const source = readFileSync(join(__dirname, '..', 'server', 'public', 'sw.js'), 'utf8');
  const listeners = {}, cached = [], shown = [], opened = [], posted = [], asked = [];
  let answer = async () => ({ ok: true, json: async () => ({ events: [{ id: 'e1', title: 'xDev AI · shop-api', body: 'Plan “A” chờ duyệt', url: '/?open=flow/wf-1&w=abcd1234' }] }) });
  let windows = [];
  const self = {
    location: { origin: 'https://ops.example.com' },
    addEventListener: (type, listener) => { listeners[type] = listener; },
    skipWaiting: async () => {},
    clients: { claim: async () => {}, matchAll: async () => windows, openWindow: async url => opened.push(url) },
    registration: { showNotification: async (title, options) => shown.push({ title, ...options }) }
  };
  const cache = { add: async url => cached.push(url), addAll: async urls => cached.push(...urls), put: async request => cached.push(request.url ?? request) };
  const caches = { open: async () => cache, match: async url => ({ offline: url }), keys: async () => ['xdev-ops-old'], delete: async () => true };
  const context = vm.createContext({ self, caches, URL, fetch: async (request, init) => { asked.push([typeof request === 'string' ? request : request.url, init]); return answer(request); } });
  vm.runInContext(source, context, { filename: 'sw.js' });
  const run_ = async (type, event) => {
    let waited;
    listeners[type]({ ...event, waitUntil: promise => { waited = promise; } });
    await waited;
  };

  await run_('install', {});
  await run_('activate', {});
  assert.deepEqual(cached, ['/offline.html']);

  // A request of the page to the server is not touched; a page that fails on the network gets the offline page.
  let responded;
  listeners.fetch({ request: { url: 'https://ops.example.com/api/state', mode: 'cors', method: 'GET' }, respondWith: value => { responded = value; } });
  assert.equal(responded, undefined, '/api/ is left to the network');
  answer = async () => { throw new TypeError('offline'); };
  listeners.fetch({ request: { url: 'https://ops.example.com/', mode: 'navigate', method: 'GET' }, respondWith: value => { responded = value; } });
  assert.deepEqual(await responded, { offline: '/offline.html' });
  assert.deepEqual(cached, ['/offline.html'], 'nothing else was cached');

  // A push without a payload: the worker asks the server, with the cookie, and shows each event.
  answer = async () => ({ ok: true, json: async () => ({ events: [{ id: 'e1', title: 'xDev AI · shop-api', body: 'Plan “A” chờ duyệt', url: '/?open=flow/wf-1&w=abcd1234' }] }) });
  await run_('push', {});
  assert.equal(asked.at(-1)[0], '/api/push/pending');
  assert.equal(asked.at(-1)[1].credentials, 'same-origin');
  assert.deepEqual(shown.map(item => [item.title, item.body, item.tag, item.data.url]), [['xDev AI · shop-api', 'Plan “A” chờ duyệt', 'e1', '/?open=flow/wf-1&w=abcd1234']]);
  // Signed out, or no network: one notification that says only that something waits.
  for (const failure of [async () => ({ ok: false, status: 401, json: async () => ({}) }), async () => { throw new TypeError('offline'); }, async () => ({ ok: true, json: async () => ({ events: [] }) })]) {
    answer = failure;
    await run_('push', {});
    assert.equal(shown.at(-1).body, 'Có việc chờ bạn trên xDev AI');
  }
  assert.deepEqual(cached, ['/offline.html']);

  // A tap opens the app at the item, or brings the open app there.
  const close = () => {};
  await run_('notificationclick', { notification: { close, data: { url: '/?open=run/run-1&w=abcd1234' } } });
  assert.deepEqual(opened, ['https://ops.example.com/?open=run/run-1&w=abcd1234']);
  await run_('notificationclick', { notification: { close, data: { url: 'https://evil.example.com/' } } });
  assert.equal(opened.at(-1), 'https://ops.example.com/', 'an address of another site is not opened');
  let focused = false;
  windows = [{ url: 'https://ops.example.com/', focus: async () => { focused = true; return windows[0]; }, postMessage: message => posted.push(message) }];
  await run_('notificationclick', { notification: { close, data: { url: '/?open=run/run-2&w=abcd1234' } } });
  assert.ok(focused);
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ open: '/?open=run/run-2&w=abcd1234' }]);
  assert.equal(opened.length, 2);
});
