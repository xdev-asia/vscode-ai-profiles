const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { JSDOM, VirtualConsole } = require('jsdom');
const { createOps } = require('../server/ops-server.cjs');

const publicDir = join(__dirname, '..', 'server', 'public');
const password = 'correct horse 1';
const project = { id: 'c'.repeat(16), name: 'shop <b>api</b>' };
/** Text a machine could send to try to run a script in a teammate's browser. */
const hostile = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script>';

/** The real server with an admin, a viewer, and one machine that sent a picture full of markup. */
async function site(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'xdev-ops-web-'));
  const ops = createOps({ dataDir, scryptN: 1024, log: () => {} });
  const server = http.createServer(ops.handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const windows = [];
  t.after(async () => {
    for (const window of windows) window.close();
    ops.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  await ops.createUser({ username: 'admin', name: `Admin ${hostile}`, role: 'Admin', password });
  await ops.createUser({ username: 'guest', name: 'Guest', role: 'Viewer', password });

  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-Requested-With': 'xdev-ops', 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const made = await (await fetch(`${base}/api/admin/machines`, {
    method: 'POST', headers: { 'X-Requested-With': 'xdev-ops', 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ label: 'PC <i>1</i>', owner: 'admin' })
  })).json();
  const send = (path, body) => fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${made.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const now = Date.now();
  assert.equal((await send('/api/ingest', {
    v: 1, extension: '0.38.0', project, planTasks: 1,
    runs: [
      { id: 'run-1', title: `Working ${hostile}`, status: 'active', state: 'working', step: 0, startedAt: new Date(now - 600_000).toISOString(), branch: `b${hostile}`, mergeRequest: 'javascript:window.pwned=3',
        steps: [{ role: 'Implement', model: `m${hostile}`, effort: 'high', status: 'running', attempts: 1, costUsd: 1.5, tokens: 1000, ms: 60_000, account: `Acc ${hostile}` }, { role: 'Review', status: 'pending' }] },
      { id: 'run-2', title: 'Asks', status: 'active', state: 'blocked', step: 0, startedAt: new Date(now - 900_000).toISOString(), note: `Which? ${hostile}`,
        steps: [{ role: 'Review', model: 'opus', effort: 'high', status: 'blocked', attempts: 1, costUsd: 0.5, tokens: 500, ms: 30_000 }] }
    ],
    workflow: { id: 'wf-1', title: `Flow ${hostile}`, stages: ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release'], stage: 2, runs: ['run-1'], startedAt: new Date(now - 3_600_000).toISOString() },
    accounts: [{ name: `Acc ${hostile}`, provider: 'Claude Code', plan: 'max', state: 'nearLimit', windows: [{ label: '5h', usedPercent: 95 }] }],
    audit: [{ at: new Date(now - 5000).toISOString(), source: 'mcp', action: 'squad_run_step', ok: false, error: `No ${hostile}` }],
    live: [{ run: 'run-1', step: 0, role: 'Implement', since: now - 60_000, counts: { reads: 1, edits: 0, commands: 1, problems: 0 }, items: [
      { n: 1, kind: 'read', text: `src/${hostile}.ts`, time: now - 5000 }, { n: 2, kind: 'run', text: 'npm test', time: now - 1000 }
    ] }],
    documents: [{ workflow: 'wf-1', name: 'Requirements', text: `# Req ${hostile}` }]
  })).status, 200);
  assert.equal((await send('/api/machine/library', {
    v: 1, project, skills: { upsert: [{ name: `Skill ${hostile}`, description: `When ${hostile}`, instructions: `Do ${hostile}` }] },
    memory: { upsert: [{ id: 'n-1', text: `Note ${hostile}`, source: 'You', pinned: true }] },
    artifacts: { upsert: [{ name: 'Design doc', kind: 'html', description: `About ${hostile}`, content: hostile }] }
  })).status, 200);

  /** One browser window on the site. Scripts run as in a browser; requests go to the real server with the window's cookie. `setup` adds what a phone's browser has. */
  const open = async (query = '', setup) => {
    const problems = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', error => problems.push(error.detail?.stack ?? error.message));
    virtualConsole.on('error', (...args) => problems.push(args.join(' ')));
    let jar = '';
    const dom = new JSDOM(readFileSync(join(publicDir, 'index.html'), 'utf8').replace('<script src="/qr.js"></script>', '').replace('<script src="/app.js"></script>', ''), {
      url: `${base}/${query}`, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole,
      beforeParse(window) {
        // jsdom lays nothing out, so it has nowhere to scroll to.
        window.scrollTo = () => {};
        window.fetch = async (path, init = {}) => {
          const response = await fetch(new URL(path, base), { ...init, headers: { ...init.headers, ...(jar ? { Cookie: jar } : {}) } });
          jar = response.headers.get('set-cookie')?.split(';')[0] ?? jar;
          return response;
        };
        setup?.(window);
      }
    });
    windows.push(dom.window);
    // In the order of the page's own script tags: the QR encoder, then the page.
    dom.window.eval(readFileSync(join(publicDir, 'qr.js'), 'utf8'));
    dom.window.eval(readFileSync(join(publicDir, 'app.js'), 'utf8'));
    const { document } = dom.window;
    const until = async (check, what) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (check()) return;
        await wait(20);
      }
      assert.fail(`${what} did not happen. Page errors: ${problems.join(' | ') || 'none'}`);
    };
    const signIn = async username => {
      await until(() => !document.getElementById('login').hidden, 'the sign-in form');
      document.getElementById('user').value = username;
      document.getElementById('pass').value = password;
      document.getElementById('login-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await until(() => !document.getElementById('app').hidden, 'signing in');
    };
    const go = async label => {
      const button = [...document.querySelectorAll('#nav button')].find(item => item.firstChild.textContent === label);
      assert.ok(button, `no view named ${label}`);
      button.click();
      await until(() => document.getElementById('title').textContent === label, `opening ${label}`);
      await wait(60);
    };
    return { window: dom.window, document, problems, until, signIn, go, text: () => document.getElementById('main').textContent };
  };
  return { base, open, send, ops };
}

test('the page shows every view, and text a machine sent is never read as markup', { timeout: 60_000 }, async t => {
  const { open } = await site(t);
  const page = await open();
  await page.until(() => !page.document.getElementById('login').hidden, 'the sign-in form');
  assert.equal(page.document.getElementById('login-form').hidden, false);
  assert.equal(page.document.getElementById('setup-form').hidden, true, 'a server with an admin offers no setup');

  // A wrong password says so and stays on the form.
  page.document.getElementById('user').value = 'admin';
  page.document.getElementById('pass').value = 'not the password';
  page.document.getElementById('login-form').dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
  await page.until(() => page.document.getElementById('login-msg').textContent, 'the sign-in error');
  assert.equal(page.document.getElementById('app').hidden, true);

  await page.signIn('admin');
  assert.equal(page.document.getElementById('title').textContent, 'Điều hành');
  assert.match(page.document.getElementById('who-name').textContent, /^Admin <img/, 'the name is shown as it was typed');
  const labels = [...page.document.querySelectorAll('#nav button')].map(item => item.firstChild.textContent);
  assert.deepEqual(labels, ['Điều hành', 'Giám sát', 'Run', 'Chi phí', 'Giá trị', 'Thư viện', 'Lưu trữ', 'Audit', 'Quản trị']);
  assert.match(page.text(), /2 run đang mở/);
  assert.match(page.text(), /Which\? <img/);

  const seen = {};
  for (const label of labels) {
    await page.go(label);
    if (label === 'Thư viện') await page.until(() => /Skill <img/.test(page.text()), 'the library');
    if (label === 'Giá trị') await page.until(() => /Cách tính/.test(page.text()), 'the value page');
    if (label === 'Quản trị') await page.until(() => /PC <i>1<\/i>/.test(page.text()), 'the admin lists');
    seen[label] = page.text();
    assert.ok(seen[label].length > 40, `${label} is empty`);
  }
  assert.match(seen['Giám sát'], /Working <img/);
  assert.match(seen['Giám sát'], /src\/<img.*\.ts/, 'the live log of the working step');
  assert.match(seen['Giám sát'], /npm test/);
  assert.match(seen.Run, /Asks/);
  assert.match(seen['Chi phí'], /\$2\.00/);
  assert.match(seen['Chi phí'], /Tổng token1\.5K/, 'the total of the tokens');
  assert.match(seen['Chi phí'], /Token theo tài khoản AI.*Acc <img.*1\.0K.*67%/s, 'the tokens of each account');
  assert.match(seen['Điều hành'], /Acc <img[^·]*· max · Admin <img[^·]*· 1\.0K token/, 'the quota of an account names its tokens');
  assert.match(seen['Thư viện'], /Note <img/);
  assert.match(seen['Thư viện'], /Design doc/);
  assert.match(seen['Giá trị'], /Flow <img/, 'a change is named by its workflow, as text');
  assert.match(seen['Lưu trữ'], /Flow <img/);
  assert.match(seen.Audit, /squad_run_step/);
  assert.match(seen['Quản trị'], /guest/);

  // The log of a run, a kept stage document, and an artifact of kind html open as text.
  await page.go('Giám sát');
  [...page.document.querySelectorAll('.watch .btn')].at(-1).click();
  const drawer = page.document.getElementById('drawer');
  await page.until(() => !drawer.hidden && drawer.querySelectorAll('.log li').length >= 3, 'the run log');
  assert.match(drawer.textContent, /src\/<img/);
  assert.equal(drawer.querySelector('a[href^="javascript"]'), null, 'a link that is not http is not a link');
  await page.go('Thư viện');
  [...page.document.querySelectorAll('#main tr')].find(row => /Design doc/.test(row.textContent)).click();
  await page.until(() => !drawer.hidden && /<script>window\.pwned=2/.test(drawer.textContent), 'the artifact');

  for (const selector of ['img', 'script:not([src])', 'i', 'b:not(#who-name)']) {
    const planted = [...page.document.querySelectorAll(`#main ${selector}, #drawer ${selector}, header ${selector}`)].filter(node => /pwned|^1$|^api$/.test(node.outerHTML + node.textContent) && node.tagName !== 'B');
    assert.deepEqual(planted.map(node => node.outerHTML), [], selector);
  }
  assert.equal(page.document.querySelector('[onerror]'), null);
  assert.equal(page.window.pwned, undefined);
  assert.deepEqual(page.problems, []);

  // Signing out goes back to the form and forgets what was shown.
  page.document.getElementById('logout').click();
  await page.until(() => !page.document.getElementById('login').hidden && page.document.getElementById('app').hidden, 'signing out');
});

test('the owner of a machine approves on the page what it offers, read as text; a merge of an unchecked run says so; a viewer sees no button', { timeout: 60_000 }, async t => {
  const { open, send } = await site(t);
  const now = Date.now();
  const offers = [
    { id: '1'.repeat(16), kind: 'plan', plan: 'plan-1', title: `Plan ${hostile}`, seal: '1'.repeat(64), shown: {
      tasks: [{ role: 'Implement', title: `Task ${hostile}`, repo: '.', model: 'opus' }], findings: [{ level: 'warn', text: `Warn ${hostile}` }], approver: 'human' } },
    { id: '2'.repeat(16), kind: 'stage', workflow: 'wf-1', title: `Flow ${hostile}`, seal: '2'.repeat(64), shown: { stage: { name: 'Plan', index: 2, draft: `# Draft ${hostile}` } } },
    { id: '3'.repeat(16), kind: 'merge', run: 'run-1', title: `Working ${hostile}`, seal: '3'.repeat(64), check: { state: 'unchecked', reasons: [`No verify ${hostile}`] },
      shown: { trees: [{ repo: '.', branch: `b${hostile}`, files: 2 }] } }
  ];
  assert.equal((await send('/api/ingest', {
    v: 1, extension: '0.39.0', project, planTasks: 1, offers,
    runs: [{ id: 'run-1', title: `Working ${hostile}`, status: 'active', state: 'waiting', step: 0, startedAt: new Date(now - 600_000).toISOString(), steps: [{ role: 'Implement', status: 'pending' }] }]
  })).status, 200);

  const page = await open();
  await page.signIn('admin');
  const { document } = page, drawer = document.getElementById('drawer');
  await page.until(() => document.querySelectorAll('#offers .decide').length === 3, 'the buttons of the offers');
  assert.match(page.text(), /Chờ bạn duyệt · 3/);
  assert.match(page.text(), /Duyệt plan: Plan <img/);
  assert.deepEqual([...document.querySelectorAll('#offers .decide')].map(button => button.textContent), ['Duyệt', 'Duyệt', 'Merge']);

  // A plan: its tasks and the findings of the check of the setup, as text; one press says yes.
  document.querySelector(`#offers .decide[data-offer="${'1'.repeat(16)}"]`).click();
  await page.until(() => !drawer.hidden && document.getElementById('offer-yes'), 'the plan to approve');
  assert.match(drawer.textContent, /Task <img/);
  assert.match(drawer.textContent, /Lưu ý: Warn <img/);
  assert.match(drawer.textContent, /Brief đầy đủ/);
  assert.equal(document.getElementById('offer-password'), null, 'a plan needs no password');
  document.getElementById('offer-yes').click();
  await page.until(() => /Chờ máy nhận/.test(document.getElementById('offer-state').textContent), 'the decision waiting for the machine');
  assert.equal(document.getElementById('offer-yes'), null, 'a yes is sent once');

  // A stage: its draft, as text.
  page.document.querySelector('#drawer header .btn').click();
  await page.until(() => document.querySelectorAll('#offers .decide').length === 2, 'the plan offer is decided');
  document.querySelector(`#offers .decide[data-offer="${'2'.repeat(16)}"]`).click();
  await page.until(() => !drawer.hidden && /# Draft <img/.test(drawer.textContent), 'the stage draft');
  page.document.querySelector('#drawer header .btn').click();

  // A merge of a run that nothing checked: the warning of VS Code, a button to go ahead, and the password when the server asks for it again.
  document.querySelector(`#offers .decide[data-offer="${'3'.repeat(16)}"]`).click();
  await page.until(() => !drawer.hidden && document.getElementById('offer-unchecked'), 'the warning of an unchecked run');
  assert.match(document.getElementById('offer-unchecked').textContent, /Run này chưa được kiểm tra\.No verify <img/);
  assert.equal(document.getElementById('offer-yes').textContent, 'Vẫn merge');
  assert.ok(document.getElementById('offer-password'), 'a merge has a password field');
  const real = page.window.fetch;
  const bodies = [];
  page.window.fetch = async (path, init = {}) => {
    if (String(path).startsWith('/api/decide')) {
      bodies.push(JSON.parse(init.body));
      if (!bodies.at(-1).password) return { status: 401, ok: false, text: async () => JSON.stringify({ error: 'Nhập lại mật khẩu để duyệt việc này.', again: true }) };
    }
    return real(path, init);
  };
  document.getElementById('offer-yes').click();
  await page.until(() => /Nhập lại mật khẩu/.test(drawer.textContent), 'the password asked again');
  assert.equal(document.getElementById('app').hidden, false, 'asking for the password again does not sign out');
  document.getElementById('offer-password').value = password;
  document.getElementById('offer-yes').click();
  await page.until(() => /Chờ máy nhận/.test(document.getElementById('offer-state').textContent), 'the merge waiting for the machine');
  assert.deepEqual(bodies.map(body => [body.offer, body.unchecked, Boolean(body.password)]), [['3'.repeat(16), true, false], ['3'.repeat(16), true, true]]);
  page.window.fetch = real;

  // The audit view of an admin records both decisions, and from which address.
  await page.go('Audit');
  await page.until(() => /Quyết định trên web · 2/.test(page.text()), 'the record of decisions');
  assert.match(page.text(), /Merge run · khi chưa kiểm/);
  assert.match(page.text(), /127\.0\.0\.1/);
  for (const selector of ['img', 'script:not([src])', 'i']) {
    assert.deepEqual([...document.querySelectorAll(`#main ${selector}, #drawer ${selector}`)].filter(node => /pwned/.test(node.outerHTML)).map(node => node.outerHTML), [], selector);
  }
  assert.equal(page.window.pwned, undefined);
  assert.deepEqual(page.problems, []);

  // A viewer sees no button and no record.
  const guest = await open();
  await guest.signIn('guest');
  await guest.until(() => /run đang mở/.test(guest.text()), 'the overview');
  assert.equal(guest.document.querySelectorAll('.decide').length, 0);
  assert.doesNotMatch(guest.text(), /Chờ bạn duyệt/);
});

/** What a phone's browser has for notifications: it counts the times the page asks for permission. */
function phone(state) {
  return window => {
    window.Notification = { permission: 'default', requestPermission: async () => { state.asked++; window.Notification.permission = 'granted'; return 'granted'; } };
    window.PushManager = function PushManager() {};
    const endpoint = 'https://fcm.googleapis.com/fcm/send/phone-1';
    const registration = { pushManager: {
      getSubscription: async () => state.current,
      subscribe: async options => {
        state.options = options;
        state.current = { endpoint, toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } }), unsubscribe: async () => { state.current = null; return true; } };
        return state.current;
      }
    } };
    Object.defineProperty(window.navigator, 'serviceWorker', { configurable: true, value: { register: async path => { state.registered = path; return registration; }, ready: Promise.resolve(registration), addEventListener: () => {} } });
  };
}

test('a link from a notification opens its run or workflow and leaves the address; the menu asks to notify only on a tap', { timeout: 60_000 }, async t => {
  const { open } = await site(t);
  const state = { asked: 0, current: null };
  const page = await open('?open=run/run-2', phone(state));
  await page.signIn('admin');
  const { document } = page, drawer = document.getElementById('drawer');
  await page.until(() => !drawer.hidden && /^Asks/.test(drawer.querySelector('h2')?.textContent ?? ''), 'the run the link names');
  assert.equal(page.window.location.search, '', 'the link leaves the address bar');
  assert.equal(state.registered, '/sw.js');
  assert.equal(state.asked, 0, 'loading the page asks nothing');

  document.getElementById('notify').click();
  await page.until(() => document.getElementById('push-on'), 'the menu');
  assert.equal(state.asked, 0, 'opening the menu asks nothing');
  assert.equal(document.querySelectorAll('#push-kinds input[type=checkbox]:checked').length, 8);
  assert.equal(document.getElementById('install'), null, 'no install button until the browser offers one');
  document.getElementById('push-on').click();
  await page.until(() => document.getElementById('push-off'), 'notifications turned on');
  assert.equal(state.asked, 1);
  assert.equal(state.options.userVisibleOnly, true);
  assert.equal(state.options.applicationServerKey.length, 65, 'the server key as bytes');
  const key = async () => (await (await page.window.fetch('/api/push/key')).json());
  assert.equal((await key()).devices, 1);
  const merge = [...document.querySelectorAll('#push-kinds input')].find(input => input.value === 'merge');
  merge.click();
  await page.until(() => document.getElementById('push-msg')?.textContent === 'Đã lưu.', 'the kinds saved');
  assert.deepEqual((await key()).kinds, ['plan', 'stage', 'question', 'step', 'failed', 'push', 'deploy']);
  document.getElementById('push-off').click();
  await page.until(() => document.getElementById('push-on'), 'notifications turned off');
  assert.equal((await key()).devices, 0);
  assert.equal(state.asked, 1);

  // The browser offers to install: the menu has the button, and it asks the browser.
  let prompted = 0;
  page.window.dispatchEvent(Object.assign(new page.window.Event('beforeinstallprompt', { cancelable: true }), { prompt: async () => { prompted++; }, userChoice: Promise.resolve({ outcome: 'accepted' }) }));
  document.getElementById('notify').click();
  await page.until(() => document.getElementById('install'), 'the install button');
  assert.equal(document.getElementById('install').textContent, 'Cài ứng dụng');
  document.getElementById('install').click();
  await page.until(() => prompted === 1, 'the browser asked to install');

  // A workflow opens with its title as text; an id that is not there says so.
  const flow = await open('?open=flow/wf-1');
  await flow.signIn('admin');
  await flow.until(() => /^Flow <img/.test(flow.document.querySelector('#drawer h2')?.textContent ?? ''), 'the workflow the link names');
  const lost = await open('?open=run/nope');
  await lost.signIn('admin');
  await lost.until(() => /Không còn việc này, hoặc bạn không được xem\./.test(lost.document.getElementById('drawer').textContent), 'the item that is not there');
  assert.equal(lost.window.location.search, '');
  for (const opened of [page, flow, lost]) {
    assert.equal(opened.window.pwned, undefined);
    assert.deepEqual(opened.problems, []);
  }
});

test('on an iPhone that has not added the app, the menu says once how to add it', { timeout: 60_000 }, async t => {
  const { open } = await site(t);
  const page = await open('', window => Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' }));
  await page.signIn('admin');
  const drawer = page.document.getElementById('drawer');
  page.document.getElementById('notify').click();
  await page.until(() => !drawer.hidden && /Chia sẻ → Thêm vào MH chính/.test(drawer.textContent), 'the hint');
  assert.equal(page.document.getElementById('push-on'), null, 'Safari outside the home screen cannot notify');
  page.document.querySelector('#drawer header .btn').click();
  page.document.getElementById('notify').click();
  await page.until(() => !drawer.hidden && /Thông báo/.test(drawer.textContent), 'the menu again');
  assert.doesNotMatch(drawer.textContent, /Chia sẻ → Thêm vào MH chính/);
});

test('a machine that asks to connect is allowed by its code on the page, and a viewer cannot allow one', { timeout: 60_000 }, async t => {
  const { base, open } = await site(t);
  const ask = async (path, body) => (await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const asked = await ask('/api/connect', { label: `LAPTOP ${hostile}` });
  assert.match(asked.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  // The link VS Code opens: the person signs in first, then sees the machine and its code.
  const page = await open(`?connect=${asked.code}`);
  await page.signIn('admin');
  const drawer = page.document.getElementById('drawer');
  await page.until(() => !drawer.hidden && page.document.getElementById('connect-code'), 'the request to connect');
  assert.equal(page.document.getElementById('connect-code').textContent, asked.code);
  assert.match(drawer.textContent, /LAPTOP <img/, 'the machine names itself, as text');
  assert.equal(page.window.location.search, '', 'the code leaves the address bar');
  assert.deepEqual(await ask('/api/connect/poll', { secret: asked.secret }), { state: 'waiting' });
  page.document.getElementById('connect-allow').click();
  assert.match(drawer.textContent, /Vào workspaceWorkspace/, 'the page says which workspace the machine sends into');
  await page.until(() => /Đã cho phép máy này/.test(drawer.textContent), 'allowing the machine');
  assert.match(drawer.textContent, /vào workspace Workspace/);
  const allowed = await ask('/api/connect/poll', { secret: asked.secret });
  assert.equal(allowed.state, 'allowed');
  assert.match(allowed.token, /^xdo_[A-Za-z0-9_-]{43}$/);
  assert.equal(page.window.pwned, undefined);
  assert.deepEqual(page.problems, []);

  const second = await ask('/api/connect', { label: 'PC-2' });
  const guest = await open(`?connect=${second.code}`);
  await guest.signIn('guest');
  await guest.until(() => /Viewer chỉ xem/.test(guest.document.getElementById('drawer').textContent), 'the refusal for a viewer');
  assert.deepEqual(await ask('/api/connect/poll', { secret: second.secret }), { state: 'waiting' });
});

test('the page works in one workspace at a time: an owner makes one, shares to the library, and switches', { timeout: 60_000 }, async t => {
  const { open } = await site(t);
  const page = await open();
  await page.signIn('admin');
  page.window.confirm = () => true;
  const { document } = page, drawer = document.getElementById('drawer'), spaces = document.getElementById('f-space');
  const submit = async fields => {
    for (const [name, value] of Object.entries(fields)) drawer.querySelector(`[name="${name}"]`).value = value;
    drawer.querySelector('form').dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
  };
  assert.deepEqual([...spaces.options].map(option => option.textContent), ['Workspace']);
  assert.equal(document.getElementById('who-role').textContent, 'Chủ máy chủ');

  // The library of the first workspace: an item of a project is shared, and a document is added for every project.
  await page.go('Thư viện');
  await page.until(() => /Skill <img/.test(page.text()), 'the library');
  assert.doesNotMatch(page.text(), /Cả workspace Workspace/);
  [...document.querySelectorAll('#main tr')].find(row => /Skill <img/.test(row.textContent)).querySelector('.acts button').click();
  await page.until(() => document.querySelectorAll('#main .tag[title^="Mọi dự án"]').length === 1, 'the shared skill');
  assert.equal(drawer.hidden, true, 'the button shares and does not open the row');
  document.getElementById('shared-add').click();
  await submit({ name: 'Conventions', description: `For all ${hostile}`, content: `# Rules ${hostile}` });
  await page.until(() => /Conventions/.test(page.text()) && drawer.hidden, 'the shared document');
  [...document.querySelectorAll('#main tr')].find(row => /Conventions/.test(row.textContent)).click();
  await page.until(() => !drawer.hidden && /# Rules <img/.test(drawer.textContent), 'the shared document opens as text');
  assert.match(drawer.textContent, /Cả workspace Workspace/);

  // A second workspace starts empty; the page shows what it holds and nothing of the first.
  await page.go('Quản trị');
  await page.until(() => document.getElementById('space-add'), 'the admin view');
  assert.match(page.text(), /Workspace · Workspace/);
  document.getElementById('space-add').click();
  await submit({ name: `Team ${hostile}`.slice(0, 40) });
  await page.until(() => spaces.options.length === 2, 'the new workspace');
  assert.match(spaces.options[1].textContent, /^Team <img/, 'its name is shown as it was typed');
  spaces.value = spaces.options[1].value;
  spaces.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await page.until(() => /Workspace · Team <img/.test(page.text()) && /Chưa cấp token cho máy nào/.test(page.text()), 'the second workspace');
  assert.doesNotMatch(page.text(), /PC <i>1|guest/, 'the people and machines of the first workspace are not listed');
  await page.go('Thư viện');
  await page.until(() => /Chưa có skill nào/.test(page.text()), 'the empty library');
  assert.doesNotMatch(page.text(), /Conventions|Skill <img/);
  await page.go('Run');
  assert.doesNotMatch(page.text(), /Asks/);

  // Back in the first, the shared document is taken back.
  spaces.value = spaces.options[0].value;
  spaces.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await page.until(() => /Asks/.test(page.text()), 'the first workspace again');
  await page.go('Thư viện');
  await page.until(() => /Conventions/.test(page.text()), 'its library');
  [...document.querySelectorAll('#main tr')].find(row => /Conventions/.test(row.textContent)).querySelector('.acts .danger').click();
  await page.until(() => !/Conventions/.test(page.text()), 'taking the document back');

  for (const selector of ['img', 'script:not([src])', 'i']) assert.deepEqual([...document.querySelectorAll(`#main ${selector}, #drawer ${selector}, header ${selector}, select ${selector}`)].map(node => node.outerHTML), [], selector);
  assert.equal(page.window.pwned, undefined);
  assert.deepEqual(page.problems, []);
});

test('a viewer gets no admin view, no logs, and nothing to open in the library', { timeout: 60_000 }, async t => {
  const { open } = await site(t);
  const page = await open('?view=admin&theme=light');
  await page.signIn('guest');
  assert.equal(page.document.documentElement.dataset.theme, 'light');
  assert.equal(page.document.getElementById('title').textContent, 'Điều hành', 'the admin view is not opened by its address');
  assert.ok(![...page.document.querySelectorAll('#nav button')].some(item => /Quản trị/.test(item.textContent)));
  await page.go('Giám sát');
  assert.match(page.text(), /Vai trò Viewer không xem log/);
  assert.equal(page.document.querySelectorAll('.log.act li').length, 0);
  await page.go('Thư viện');
  await page.until(() => /Skill <img/.test(page.text()), 'the library');
  assert.doesNotMatch(page.text(), /Do <img/, 'what a skill says is not sent to a viewer');
  assert.equal(page.document.querySelector('#main .acts, #shared-add'), null, 'and nothing of the shared library is theirs to change');
  assert.deepEqual(page.problems, []);
});

test('the library lists the knowledge repository with links to git for a member, not for a viewer, and an admin removes the list', { timeout: 60_000 }, async t => {
  const { open, send, ops } = await site(t);
  await ops.createUser({ username: 'linh', name: 'Linh', role: 'Member', password });
  const head = 'b'.repeat(40), date = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const knowledge = {
    remote: 'https://gitlab.example.com/team/kb', branch: 'main', head, headDate: date, recent: [head, 'a'.repeat(40)], entry: 'AGENTS.md', total: 3,
    entries: [
      { path: 'AGENTS.md', title: `Rules ${hostile}`, size: 120, hash: 'abcdef01', commit: head.slice(0, 12), date },
      { path: 'handbook/git flow.md', title: 'Git conventions', size: 2048, hash: 'abcdef02', commit: head.slice(0, 12), date },
      { path: 'handbook/mr.md', title: 'Merge requests', size: 10, hash: 'abcdef03' },
      { path: '../outside.md', title: 'Not in the repository', size: 1, hash: 'abcdef04' },
      { path: 'C:/Users/x/secret.md', title: 'Not in the repository either', size: 1, hash: 'abcdef05' }
    ]
  };
  const sent = await send('/api/machine/knowledge', { v: 1, project, knowledge });
  assert.deepEqual([sent.status, await sent.json()], [200, { ok: true, kept: true, head }]);
  // A list that names no commit, or a remote with sign-in data, is not taken as sent.
  assert.equal((await send('/api/machine/knowledge', { v: 1, project, knowledge: { entries: [] } })).status, 400);
  assert.equal((await send('/api/machine/knowledge', { v: 2, project, knowledge })).status, 400);

  const page = await open();
  await page.signIn('linh');
  await page.go('Thư viện');
  await page.until(() => /Tri thức · 3 tài liệu/.test(page.text()), 'the knowledge list');
  assert.match(page.text(), /Rules <img/, 'a title is shown as text');
  assert.equal(page.window.pwned, undefined);
  assert.doesNotMatch(page.text(), /Not in the repository/);
  assert.match(page.document.getElementById('knowledge-note').textContent, /bắt đầu từ AGENTS\.md/);
  assert.match(page.document.getElementById('knowledge-machines').textContent, /PC <i>1<\/i> ở bbbbbbbb/);
  const links = [...page.document.querySelectorAll('#main details.fold a')].map(link => [link.getAttribute('href'), link.getAttribute('rel')]);
  assert.deepEqual(links.sort(), [
    [`https://gitlab.example.com/team/kb/-/blob/${head}/AGENTS.md`, 'noopener noreferrer'],
    [`https://gitlab.example.com/team/kb/-/blob/${head}/handbook/git%20flow.md`, 'noopener noreferrer'],
    [`https://gitlab.example.com/team/kb/-/blob/${head}/handbook/mr.md`, 'noopener noreferrer']
  ]);
  assert.deepEqual([...page.document.querySelectorAll('#main details.fold > summary .t')].map(item => item.textContent), ['handbook/', 'Thư mục gốc']);
  assert.equal(page.document.getElementById('knowledge-forget'), null, 'a member does not remove the list');
  assert.deepEqual(page.problems, []);

  const guest = await open();
  await guest.signIn('guest');
  await guest.go('Thư viện');
  await guest.until(() => /Skill <img/.test(guest.text()), 'the library');
  assert.doesNotMatch(guest.text(), /Tri thức|Git conventions/, 'a viewer gets no list of documents');
  assert.deepEqual(guest.problems, []);

  // A remote with sign-in data is dropped, so no link is made from it; a GitHub address gets GitHub's form.
  await send('/api/machine/knowledge', { v: 1, project, knowledge: { ...knowledge, remote: 'https://linh:token@gitlab.example.com/team/kb' } });
  const admin = await open();
  admin.window.confirm = () => true;
  await admin.signIn('admin');
  await admin.go('Thư viện');
  await admin.until(() => /Tri thức · 3 tài liệu/.test(admin.text()), 'the knowledge list');
  assert.equal(admin.document.querySelectorAll('#main details.fold a').length, 0);
  assert.doesNotMatch(admin.document.getElementById('main').innerHTML, /token/);
  await send('/api/machine/knowledge', { v: 1, project, knowledge: { ...knowledge, remote: 'https://github.com/team/kb' } });
  await admin.go('Run');
  await admin.go('Thư viện');
  await admin.until(() => admin.document.querySelector('#main details.fold a')?.getAttribute('href') === `https://github.com/team/kb/blob/${head}/handbook/git%20flow.md`, 'the GitHub links');

  admin.document.getElementById('knowledge-forget').click();
  await admin.until(() => !/Tri thức ·/.test(admin.text()), 'the list going away');
  assert.deepEqual(admin.problems, []);
});

/** A list of documents as a machine sends it: two in `handbook/`, one at the top. `before` are the commits under its head. */
const knowledgeList = (remote, head = 'b'.repeat(40), before = []) => ({
  remote, branch: 'main', head, headDate: new Date(Date.now() - 3_600_000).toISOString(), recent: [head, ...before], total: 3,
  entries: [{ path: 'AGENTS.md', title: 'Rules', size: 120 }, { path: 'handbook/git flow.md', title: 'Git conventions', size: 2048 }, { path: 'handbook/mr.md', title: 'Merge requests', size: 10 }]
});

test('a folder of the knowledge list that someone opened stays open when the page is drawn again', { timeout: 60_000 }, async t => {
  const { open, send } = await site(t);
  assert.equal((await send('/api/machine/knowledge', { v: 1, project, knowledge: knowledgeList('https://gitlab.example.com/team/kb') })).status, 200);
  const page = await open();
  await page.signIn('admin');
  await page.go('Thư viện');
  await page.until(() => /Tri thức · 3 tài liệu/.test(page.text()), 'the knowledge list');
  const fold = name => [...page.document.querySelectorAll('#main details.fold')].find(item => item.querySelector('summary .t').textContent === name);
  assert.deepEqual([fold('handbook/').open, fold('Thư mục gốc').open], [false, false], 'folders start closed');

  const opened = fold('handbook/');
  opened.querySelector('summary').click();
  await page.until(() => opened.open, 'the folder opening');
  await wait(60);
  // Another view and back draws the library again, as every change of a run does.
  await page.go('Run');
  await page.go('Thư viện');
  await page.until(() => fold('handbook/') && fold('handbook/') !== opened, 'the list being drawn again');
  assert.deepEqual([fold('handbook/').open, fold('Thư mục gốc').open], [true, false], 'the opened folder is still open, the other still closed');

  // The list itself changing (another commit) draws it again too.
  assert.equal((await send('/api/machine/knowledge', { v: 1, project, knowledge: knowledgeList('https://gitlab.example.com/team/kb', 'c'.repeat(40), ['b'.repeat(40)]) })).status, 200);
  await page.go('Run');
  await page.go('Thư viện');
  await page.until(() => /cccccccc/.test(page.text()), 'the new commit');
  assert.equal(fold('handbook/').open, true);

  // A folder someone closed stays closed.
  const shut = fold('handbook/');
  shut.querySelector('summary').click();
  await page.until(() => !shut.open, 'the folder closing');
  await wait(60);
  await page.go('Run');
  await page.go('Thư viện');
  await page.until(() => fold('handbook/') && fold('handbook/') !== shut, 'the list being drawn again');
  assert.equal(fold('handbook/').open, false);
  assert.deepEqual(page.problems, []);
});

test('the knowledge card names no machine once the machine that sent the list was removed', { timeout: 60_000 }, async t => {
  const { open, send } = await site(t);
  assert.equal((await send('/api/machine/knowledge', { v: 1, project, knowledge: knowledgeList('https://gitlab.example.com/team/kb') })).status, 200);
  const page = await open();
  await page.signIn('admin');
  await page.go('Thư viện');
  await page.until(() => /Tri thức · 3 tài liệu/.test(page.text()), 'the knowledge list');
  assert.match(page.document.getElementById('knowledge-machines').textContent, /^Máy: PC <i>1<\/i> ở bbbbbbbb$/);

  const call = async (path, method) => (await page.window.fetch(path, { method, headers: { 'X-Requested-With': 'xdev-ops' } })).json();
  const { machines } = await call('/api/admin');
  assert.deepEqual(await call(`/api/admin/machines/${machines[0].id}`, 'DELETE'), { ok: true });
  await page.go('Run');
  await page.go('Thư viện');
  await page.until(() => !page.document.getElementById('knowledge-machines'), 'the line of machines going away');
  assert.match(page.text(), /Tri thức · 3 tài liệu/, 'the documents stay');
  assert.equal(page.document.querySelectorAll('#main details.fold').length, 2);
  assert.deepEqual(page.problems, []);
});

test('the knowledge card says which host its button opens, and links files only on a GitHub or a GitLab host', { timeout: 60_000 }, async t => {
  const { open, send } = await site(t);
  const page = await open();
  await page.signIn('admin');
  const heads = [];
  /** The card after a machine sent the list of a next commit with this remote: the button and the links of the files. */
  const shown = async remote => {
    const head = (heads.length + 1).toString(16).repeat(40);
    assert.equal((await send('/api/machine/knowledge', { v: 1, project, knowledge: knowledgeList(remote, head, heads) })).status, 200);
    heads.unshift(head);
    await page.go('Run');
    await page.go('Thư viện');
    const card = () => [...page.document.querySelectorAll('#main section.card')].find(item => /^Tri thức/.test(item.querySelector('h2').textContent));
    await page.until(() => card()?.querySelector('header').textContent.includes(head.slice(0, 8)), `the list of commit ${head.slice(0, 8)}`);
    const button = card().querySelector('header a');
    return { button: button && [button.textContent, button.getAttribute('href'), button.getAttribute('rel')], files: [...card().querySelectorAll('details.fold a')].map(link => link.getAttribute('href')).sort() };
  };

  // A host that only has "gitlab" somewhere in its name is not GitLab: no address is made up for its files.
  assert.deepEqual(await shown('https://notgitlab-phish.example/a/b'), { button: ['Mở kho · notgitlab-phish.example', 'https://notgitlab-phish.example/a/b', 'noopener noreferrer'], files: [] });
  // The address a clone has ends in `.git`; the links do not.
  assert.deepEqual(await shown('https://gitlab.example.com/team/kb.git'), {
    button: ['Mở kho · gitlab.example.com', 'https://gitlab.example.com/team/kb', 'noopener noreferrer'],
    files: [`https://gitlab.example.com/team/kb/-/blob/${heads[0]}/AGENTS.md`, `https://gitlab.example.com/team/kb/-/blob/${heads[0]}/handbook/git%20flow.md`, `https://gitlab.example.com/team/kb/-/blob/${heads[0]}/handbook/mr.md`]
  });
  assert.deepEqual((await shown('https://github.com/team/kb.git/')).button, ['Mở kho · github.com', 'https://github.com/team/kb', 'noopener noreferrer']);
  assert.equal((await shown('https://github.com/team/kb')).files[0], `https://github.com/team/kb/blob/${heads[0]}/AGENTS.md`);
  assert.deepEqual((await shown('https://code.gitlab.company.example:8443/team/kb')).button.slice(0, 2), ['Mở kho · code.gitlab.company.example:8443', 'https://code.gitlab.company.example:8443/team/kb']);
  // An address the server did not take leaves the list without a button and without links.
  assert.deepEqual(await shown('http://gitlab.example.com/team/kb'), { button: null, files: [] });

  // The page checks the address itself: whatever a server answers, only an https address becomes a link.
  const answer = page.window.fetch;
  let planted;
  page.window.fetch = async (path, init) => {
    const response = await answer(path, init);
    if (!String(path).startsWith('/api/library')) return response;
    const data = await response.json();
    return new Response(JSON.stringify({ ...data, knowledge: { ...data.knowledge, remote: planted } }), { status: response.status });
  };
  for (planted of ['javascript:alert(1)', 'http://gitlab.example.com/team/kb', 'gitlab.example.com/team/kb', 'https://gitlab.example.com/team/kb']) {
    assert.deepEqual(await shown('https://github.com/team/kb'), planted.startsWith('https:')
      ? { button: ['Mở kho · gitlab.example.com', planted, 'noopener noreferrer'], files: ['AGENTS.md', 'handbook/git%20flow.md', 'handbook/mr.md'].map(file => `${planted}/-/blob/${heads[0]}/${file}`) }
      : { button: null, files: [] }, planted);
  }
  assert.deepEqual(page.problems, []);
});

test('a run shows its check state in words with its reasons as text, and a run without one shows no row', { timeout: 60_000 }, async t => {
  const { open, send } = await site(t);
  const now = Date.now();
  const run = (id, title, check) => ({
    id, title, status: 'done', state: 'done', step: 0, startedAt: new Date(now - 900_000).toISOString(), finishedAt: new Date(now - 60_000).toISOString(),
    steps: [{ role: 'Implement', model: 'opus', effort: 'high', status: 'done', attempts: 1, costUsd: 1, tokens: 100, ms: 60_000 }], ...(check ? { check } : {})
  });
  const reasons = ['npm test failed with exit code 1.', '<img src=x onerror=alert(1)>'];
  assert.equal((await send('/api/ingest', {
    v: 1, extension: '0.40.0', project, planTasks: 0,
    runs: [run('chk-failed', 'Has failed', { state: 'failed', reasons }), run('chk-over', 'Was overridden', { state: 'overridden', reasons: [] }),
      run('chk-merge', 'Went ahead merging', { state: 'overridden', reasons: [], actions: ['merge'] }), run('chk-push', 'Went ahead pushing', { state: 'overridden', reasons: [], actions: ['push'] }),
      run('chk-both', 'Went ahead with both', { state: 'overridden', reasons: [], actions: ['merge', 'push'] }),
      run('chk-un', 'Unchecked one', { state: 'unchecked', reasons: [] }), run('chk-ok', 'Passed one', { state: 'passed', reasons: [] }), run('chk-none', 'Old extension', undefined)]
  })).status, 200);
  const page = await open();
  await page.signIn('admin');
  const drawer = page.document.getElementById('drawer');
  const show = async title => {
    await page.go('Run');
    const row = [...page.document.querySelectorAll('#main tr')].find(item => item.textContent.includes(title));
    assert.ok(row, `no row for ${title}`);
    row.click();
    await page.until(() => !drawer.hidden && drawer.textContent.includes(title), `the drawer of ${title}`);
    return [...drawer.querySelectorAll('dt')].find(item => item.textContent === 'Kiểm tra')?.nextElementSibling;
  };
  const failed = await show('Has failed');
  assert.ok(failed, 'the row Kiểm tra');
  assert.match(failed.textContent, /^Hỏng/);
  assert.match(failed.textContent, /npm test failed with exit code 1\./);
  assert.ok(failed.textContent.includes('<img src=x onerror=alert(1)>'), 'a reason is shown as text');
  assert.equal(drawer.querySelector('img'), null, 'a reason creates no element');
  assert.equal(page.document.querySelector('[onerror]'), null);
  assert.match((await show('Was overridden')).textContent, /^Đã merge khi chưa kiểm/, 'an older extension does not say which, and it was a merge more often');
  assert.match((await show('Went ahead merging')).textContent, /^Đã merge khi chưa kiểm/);
  assert.match((await show('Went ahead pushing')).textContent, /^Đã push khi chưa kiểm/);
  assert.match((await show('Went ahead with both')).textContent, /^Đã merge và push khi chưa kiểm/);
  assert.match((await show('Unchecked one')).textContent, /^Chưa kiểm/);
  assert.match((await show('Passed one')).textContent, /^Đạt/);
  assert.equal(await show('Old extension'), undefined, 'a run without a check has no row');
  assert.deepEqual(page.problems, []);
});

test('the value page shows what each change took as text, a saving once a project has a baseline, and only an admin or a lead sets it', { timeout: 60_000 }, async t => {
  const { open, send } = await site(t);
  const now = Date.now(), hour = 3_600_000, ago = hours => new Date(now - hours * hour).toISOString();
  const run = (id, title, extra) => ({
    id, title, status: 'done', state: 'done', step: 0, startedAt: ago(5), finishedAt: ago(4), branch: `xdev/squad/${id}`,
    steps: [{ role: 'Implement', model: 'opus', effort: 'high', status: 'done', attempts: 1, costUsd: 1, tokens: 100, ms: hour }], ...extra
  });
  assert.equal((await send('/api/ingest', {
    v: 1, extension: '0.41.0', project, planTasks: 0,
    runs: [run('val-ok', `Delivered ${hostile}`, { deliveredAt: ago(3), costUsd: 1, check: { state: 'passed', reasons: [] } }), run('val-open', 'Not pushed yet', { check: { state: 'passed', reasons: [] } })]
  })).status, 200);
  const page = await open();
  page.window.confirm = () => true;
  await page.signIn('admin');
  const { document } = page, drawer = document.getElementById('drawer'), projects = document.getElementById('f-project');
  await page.go('Giá trị');
  await page.until(() => /Delivered <img/.test(page.text()), 'the value page');
  const tiles = () => [...document.querySelectorAll('#main .tile .label')].map(item => item.textContent);
  assert.deepEqual(tiles(), ['Thay đổi được tính', 'Yêu cầu → MR (trung vị)', 'Chi phí AI', 'Chờ người (tối đa)', 'Giao khi chưa kiểm']);
  assert.match(page.text(), /Not pushed yet/);
  assert.match(page.text(), /Cách tính/);
  assert.match(page.text(), /Chọn một dự án để xem tiết kiệm so với baseline\./, 'every project at once: no saving');
  assert.equal(document.getElementById('value-baseline'), null);
  const csv = document.getElementById('value-csv');
  assert.equal(csv.textContent, 'Tải CSV');
  assert.match(csv.getAttribute('href'), /^\/api\/value\.csv\?w=[^&]+&days=7&project=all&member=all$/);

  // One project: an admin enters its baseline, and the saving of the delivered change shows.
  projects.value = project.id;
  projects.dispatchEvent(new page.window.Event('change', { bubbles: true }));
  await page.until(() => /Chưa có baseline/.test(page.text()) && document.getElementById('value-baseline'), 'the project without a baseline');
  document.getElementById('value-baseline').click();
  await page.until(() => !drawer.hidden && drawer.querySelector('[name="hours"]'), 'the baseline form');
  for (const [name, value] of Object.entries({ hours: '8', leadHours: '24', rate: '500000', currency: 'vnd', usdRate: '25000' })) drawer.querySelector(`[name="${name}"]`).value = value;
  drawer.querySelector('form').dispatchEvent(new page.window.Event('submit', { bubbles: true, cancelable: true }));
  await page.until(() => drawer.hidden && tiles().includes('Giờ tiết kiệm (tối thiểu, theo số đo)'), 'the saving');
  assert.deepEqual(tiles().slice(5), ['Nhanh hơn baseline (trung vị)', 'Giờ tiết kiệm (tối thiểu, theo số đo)', 'Tiền tiết kiệm (theo số đo)']);
  const text = page.text();
  // Two hours from the plan to the push for one hour of work: 22 hours faster, 7 hours and 7 × 500,000 − 25,000 saved.
  assert.match(text, /22\.0 giờ/);
  assert.match(text, /7\.0 giờ/);
  assert.match(text, /3,475,000 VND/);
  assert.match(text, /Chưa gồm chi phí các lượt của Lead\./);
  assert.match(text, /Chưa giao/, 'the change not pushed says why it has no saving');
  assert.match(text, /Một baseline cho mọi thay đổi của dự án\./);
  assert.match(text, /Người đặtAdmin <img/, 'who set it is shown as text');
  assert.ok(document.getElementById('value-clear'));

  // A viewer sees every figure, the rate included, and no button to change the baseline.
  const guest = await open();
  await guest.signIn('guest');
  await guest.go('Giá trị');
  const choose = guest.document.getElementById('f-project');
  choose.value = project.id;
  choose.dispatchEvent(new guest.window.Event('change', { bubbles: true }));
  await guest.until(() => /3,475,000 VND/.test(guest.text()), 'the saving for a viewer');
  assert.match(guest.text(), /500,000 VND/);
  assert.equal(guest.document.getElementById('value-baseline'), null);
  assert.equal(guest.document.getElementById('value-clear'), null);

  for (const selector of ['img', 'script:not([src])', 'i']) assert.deepEqual([...document.querySelectorAll(`#main ${selector}, #drawer ${selector}`)].map(node => node.outerHTML), [], selector);
  assert.equal(page.window.pwned, undefined);
  assert.equal(guest.window.pwned, undefined);
  assert.deepEqual([...page.problems, ...guest.problems], []);
});

test('a deployed run shows where to open it and what GitLab says of the deploy, and its QR code only once this run\'s version is live and answers 2xx', { timeout: 60_000 }, async t => {
  const { open, send } = await site(t);
  const now = Date.now(), iso = time => new Date(time).toISOString();
  const deployed = now - 600_000, address = 'https://shop.dev.example.com/orders?tab=open';
  const request = 'https://gitlab.example.com/shop/api/-/merge_requests/4', pipeline = 'https://gitlab.example.com/shop/api/-/pipelines/9';
  const live = { mergedAt: iso(now - 420_000), liveAt: iso(now - 300_000), pipeline: { status: 'success', url: pipeline } };
  const answered = status => ({ health: { status, time: iso(now - 120_000) } });
  const deploy = extra => ({ repo: 'services/api', from: 'dev', to: 'build-dev', mergeRequest: request, open: address, time: iso(deployed), ...extra });
  const run = (id, title, deploys) => ({
    id, title, status: 'done', state: 'done', step: 0, startedAt: iso(now - 900_000), finishedAt: iso(now - 800_000), mergeRequest: 'https://gitlab.example.com/shop/api/-/merge_requests/3',
    steps: [{ role: 'Implement', model: 'opus', effort: 'high', status: 'done', attempts: 1, costUsd: 1, tokens: 100, ms: 60_000 }], ...(deploys ? { deploys } : {})
  });
  const long = `https://shop.dev.example.com/${'a'.repeat(200)}`;
  assert.equal((await send('/api/ingest', {
    v: 1, extension: '0.40.0', project, planTasks: 0,
    runs: [
      run('dep-wait', 'Waits for its merge', [deploy({ state: 'waiting' })]),
      // What this guards against: while the pipeline runs, the environment still runs the version before, and it answers 200.
      run('dep-before', 'Still the version before', [deploy({ state: 'deploying', mergedAt: live.mergedAt, pipeline: { status: 'running', url: pipeline }, ...answered(200) })]),
      run('dep-up', 'Answers', [deploy({ state: 'up', ...live, ...answered(200) })]),
      run('dep-down', 'Does not answer', [deploy({ state: 'down', ...live, ...answered(503) })]),
      run('dep-long', 'Too long for a code', [deploy({ open: long, state: 'up', ...live, ...answered(204) })]),
      run('dep-merge', 'Deployed by its merge', [deploy({ state: 'up', mergedAt: live.mergedAt, liveAt: live.mergedAt, ...answered(200) })]),
      run('dep-failed', 'Pipeline failed', [deploy({ state: 'pipelineFailed', mergedAt: live.mergedAt, pipeline: { status: 'failed', url: pipeline } })]),
      run('dep-closed', 'Closed request', [deploy({ state: 'closed' })]),
      run('dep-deployed', 'No health address', [deploy({ state: 'deployed', ...live })]),
      run('dep-unknown', 'Not known', [deploy({ state: 'unknown', ...answered(200) })]),
      // An older extension sends no state: its 2xx can come from the version before.
      run('dep-old', 'Older extension', [deploy(answered(200))]),
      run('dep-forged', 'Up without live', [deploy({ state: 'up', mergedAt: live.mergedAt, ...answered(200) })]),
      run('dep-two', 'Two repositories', [
        deploy({ repo: `api ${hostile}`, from: `dev${hostile}`, to: undefined, mergeRequest: 'javascript:window.pwned=4', state: 'down', ...live, health: { status: 0, time: iso(now - 60_000) } }),
        deploy({ repo: 'web', open: 'https://deploy:hunter2@web.dev.example.com', state: 'up', ...live, health: { status: 200, time: iso(now - 60_000) } })
      ]),
      run('dep-none', 'Never deployed')
    ]
  })).status, 200);

  for (const username of ['admin', 'guest']) {
    const page = await open();
    await page.signIn(username);
    const drawer = page.document.getElementById('drawer');
    const show = async title => {
      await page.go('Run');
      const row = [...page.document.querySelectorAll('#main tr')].find(item => item.textContent.includes(title));
      assert.ok(row, `no row for ${title}`);
      row.click();
      await page.until(() => !drawer.hidden && drawer.textContent.includes(title), `the drawer of ${title}`);
      const term = [...drawer.querySelectorAll('dt')].find(item => item.textContent === 'Bản đã deploy');
      return term && { term, part: term.nextElementSibling, entries: [...term.nextElementSibling.querySelectorAll('.deploy')] };
    };
    const links = entry => [...entry.querySelectorAll('a')].map(link => [link.textContent, link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')]);
    const sentence = 'Địa chỉ của môi trường build-dev: có cả các thay đổi khác đã merge vào đó.';

    const waiting = await show('Waits for its merge');
    assert.ok(waiting, `${username} sees what the run deployed`);
    assert.equal(waiting.term.previousElementSibling.previousElementSibling.textContent, 'Merge request', 'the part is under the merge request');
    assert.equal(waiting.entries.length, 1);
    const [first] = waiting.entries;
    assert.match(first.textContent, /services\/api · dev → build-dev/);
    assert.deepEqual(links(first), [[address, address, '_blank', 'noopener noreferrer'], ['yêu cầu deploy', request, '_blank', 'noopener noreferrer']]);
    assert.equal(first.querySelector('.deploy-state').textContent, 'Chờ merge yêu cầu deploy');
    assert.ok(first.textContent.includes(sentence));
    assert.equal(first.querySelector('svg'), null, 'no code before the request is merged');

    const before = (await show('Still the version before')).entries[0];
    assert.equal(before.querySelector('.deploy-state').textContent, 'Đang deploy · pipeline running', 'a 2xx while the pipeline runs is the version before');
    assert.deepEqual(links(before), [[address, address, '_blank', 'noopener noreferrer'], ['pipeline running', pipeline, '_blank', 'noopener noreferrer']]);
    assert.equal(before.querySelector('svg'), null);

    const states = {
      'Pipeline failed': ['Pipeline lỗi · failed', [['Pipeline lỗi', pipeline]]],
      'Closed request': ['Yêu cầu deploy đã đóng, không merge', [['Yêu cầu deploy', request]]],
      'No health address': ['Đã deploy · 5 phút trước', []],
      'Not known': ['Chưa biết bản nào đang chạy trên môi trường', []],
      'Older extension': ['Chưa biết bản nào đang chạy trên môi trường', []],
      'Up without live': ['Chưa biết bản nào đang chạy trên môi trường', []]
    };
    for (const [title, [words, more]] of Object.entries(states)) {
      const entry = (await show(title)).entries[0];
      assert.equal(entry.querySelector('.deploy-state').textContent, words, title);
      assert.deepEqual(links(entry).map(([text, href]) => [text, href]), [[address, address], ...more], `${title}: the address to open, without a code`);
      assert.equal(entry.querySelector('svg'), null, title);
    }

    const merge = (await show('Deployed by its merge')).entries[0];
    assert.equal(merge.querySelector('.deploy-state').textContent, 'Đang chạy · 200 · 2 phút trước');
    assert.ok(merge.textContent.includes('Không thấy pipeline: tính từ lúc merge'));
    assert.ok(merge.querySelector('svg.qr'));

    const up = (await show('Answers')).entries[0];
    assert.ok(!up.textContent.includes('Không thấy pipeline'));
    assert.equal(up.querySelector('.deploy-state').textContent, 'Đang chạy · 200 · 2 phút trước');
    assert.deepEqual(links(up), [[address, address, '_blank', 'noopener noreferrer']]);
    assert.ok(up.textContent.includes(sentence));
    const code = up.querySelector('svg.qr');
    assert.ok(code, 'the code once the version is live and answers 2xx');
    assert.equal(code.getAttribute('aria-label'), `Mã QR của ${address}`);
    // The code drawn is the code of the address, module by module, inside the light border of four modules a reader needs.
    const expected = page.window.QR.matrix(address);
    assert.equal(code.getAttribute('viewBox'), `0 0 ${expected.size + 8} ${expected.size + 8}`);
    const drawn = new Array(expected.size ** 2).fill(0);
    for (const [, x, y, width] of code.querySelector('path').getAttribute('d').matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
      for (let at = 0; at < Number(width); at++) drawn[(Number(y) - 4) * expected.size + Number(x) - 4 + at] = 1;
    }
    assert.deepEqual(drawn, [...expected.modules]);

    const down = (await show('Does not answer')).entries[0];
    assert.equal(down.querySelector('.deploy-state').textContent, 'Không trả lời · 503 · 2 phút trước');
    assert.equal(down.querySelector('svg'), null);

    const tooLong = (await show('Too long for a code')).entries[0];
    assert.equal(tooLong.querySelector('.deploy-state').textContent, 'Đang chạy · 204 · 2 phút trước');
    assert.deepEqual(links(tooLong).map(([text]) => text), [long], 'an address longer than a code holds gets the link only');
    assert.equal(tooLong.querySelector('svg'), null);

    const [hostileEntry, web] = (await show('Two repositories')).entries;
    assert.ok(hostileEntry.textContent.includes(`api ${hostile}`), 'a repository name is text');
    assert.equal(hostileEntry.querySelector('.deploy-state').textContent, 'Không trả lời · 1 phút trước', 'no answer at all has no status');
    assert.ok(hostileEntry.textContent.includes('Địa chỉ của môi trường dev'), 'without "to", the environment is "from"');
    assert.deepEqual(links(web), [], 'the server dropped the address with a password, and a request that is not http is no link');
    assert.equal(web.querySelector('.deploy-state').textContent, 'Đang chạy · 200 · 1 phút trước');
    assert.equal(web.querySelector('svg'), null, 'no address, no code');
    assert.equal(page.document.querySelector('#drawer img, #drawer [onerror], #drawer a[href^="javascript"]'), null);
    assert.ok(!drawer.textContent.includes('hunter2'));

    assert.equal(await show('Never deployed'), undefined, 'a run without a deploy has no part');
    assert.equal(page.window.pwned, undefined);
    assert.deepEqual(page.problems, []);
  }
});
