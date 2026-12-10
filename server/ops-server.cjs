#!/usr/bin/env node
'use strict';
/**
 * The shared operations web of xDev AI: people sign in with a user name and a password and see the runs, workflows,
 * cost and kept documents of the whole team. Each machine sends its data with a token that an admin issues here.
 * The web shows, and says yes only to what a machine with approvals turned on offers; that machine carries it out.
 * On a phone it installs as an app, and push notifications without a payload say that something waits.
 * No dependencies; Node 20 or newer.
 *
 *   node server/ops-server.cjs [--port 8787] [--host 127.0.0.1] [--data ops-data] [--cert file --key file] [--trust-proxy] [--push-subject mailto:…]
 *   node server/ops-server.cjs reset-password <username> [--data ops-data]
 */
const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { join, resolve } = require('node:path');
const { Library } = require('./library.cjs');
const { PayloadError, Store, readPayload } = require('./store.cjs');
const { readBaseline, valueCsv, valueRows } = require('./value.cjs');
const { isHex, mayDecide, staleMs } = require('./store.cjs');
const { Push, PUSH_KINDS, OWNER_KINDS, PUSH_HOSTS, limits: pushLimits, endpointOf, readSubscription, subjectOf } = require('./push.cjs');
/** A merge, a push, and a deploy need the password typed this recently; they use the git sign-in of the machine's owner. */
const strongKinds = ['merge', 'push', 'deploy'];
const freshPasswordMs = 10 * 60_000;
/** A machine with offers asks for decisions this often, in seconds; more slowly when many machines send. */
const asking = { seconds: 3, busySeconds: 5, busyMachines: 50 };

const roles = ['Admin', 'Lead', 'Member', 'Viewer'];
const usernamePattern = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const tokenPattern = /^xdo_[A-Za-z0-9_-]{43}$/;
const projectPattern = /^[0-9a-f]{16}$/;
const cookieName = 'xdev_ops';
/** A session ends after this long without a request, and at the latest a week after sign-in. */
const sessionIdleMs = 12 * 3_600_000;
const sessionMaxMs = 7 * 86_400_000;
const minPassword = 10;
const bodyLimit = { form: 64 * 1024, ingest: 2 * 1024 * 1024, library: 8 * 1024 * 1024 };
/** Wrong passwords, setup codes and tokens allowed in a quarter of an hour, per user name and per address. */
const throttle = { windowMs: 15 * 60_000, user: 5, address: 30 };
/** A machine that asks to be let in waits this long for a person to allow it on the web. */
const connect = { ms: 10 * 60_000, waiting: 200, perAddress: 20, perOwner: 30, alphabet: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' };
/** Browsers that wait for changes: how many at once, and how often a silent line keeps a connection open. */
const streaming = { all: 400, perUser: 8, beatMs: 20_000 };
const files = {
  '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'], '/icon.svg': ['icon.svg', 'image/svg+xml'], '/qr.js': ['qr.js', 'text/javascript; charset=utf-8'],
  // The site as an app on a phone: its manifest and icons, and the service worker with the one page it keeps.
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/offline.html': ['offline.html', 'text/html; charset=utf-8'], '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'],
  '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'], '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png']
};
const headers = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer'
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const plain = (value, max) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

function send(res, status, body, extra = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store', ...extra });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((done, fail) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return fail(new HttpError(415, 'Send JSON.'));
    const chunks = [];
    let size = 0, over = false;
    req.on('data', chunk => {
      if (over) return;
      size += chunk.length;
      if (size > limit) {
        over = true;
        fail(new HttpError(413, 'The request is too large.'));
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) return;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
        done(value);
      } catch {
        fail(new HttpError(400, 'The body is not a JSON object.'));
      }
    });
    req.on('error', fail);
  });
}

function createOps({
  dataDir, now = Date.now, log = () => {}, scryptN = 32768, secureCookies = false, trustProxy = false,
  publicDir = join(__dirname, 'public'), keepEventsDays, keepAuditDays,
  // Who sends the pushes. `pushHosts` and `pushHttp` let a stand-in push service on this machine in: for tests only.
  pushSubject, pushHosts = PUSH_HOSTS, pushHttp = false
} = {}) {
  if (!dataDir) throw new Error('Name the data folder.');
  const subject = subjectOf(pushSubject);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(dataDir, { now, keepEventsDays, keepAuditDays });
  const library = new Library(dataDir, now);
  const usersFile = join(dataDir, 'users.json');
  const saved = existsSync(usersFile) ? JSON.parse(readFileSync(usersFile, 'utf8')) : {};
  const users = new Map((saved.users ?? []).map(user => [user.username, user]));
  const machines = new Map((saved.machines ?? []).map(machine => [machine.id, machine]));
  const byToken = new Map([...machines.values()].map(machine => [machine.hash, machine]));
  /**
   * Workspaces: each is one team with its own admins, members, machines, projects, and a library that all of its
   * projects share. A person's role is per workspace. The owners of the server are Admin in every workspace.
   */
  const spaces = new Map((saved.workspaces ?? []).map(space => [space.id, space]));
  function newSpace(name) {
    const space = { id: randomBytes(4).toString('hex'), name, created: now() };
    spaces.set(space.id, space);
    return space;
  }
  /** The workspace that holds what was kept before workspaces, and where an account made without one goes. */
  const firstSpace = () => spaces.values().next().value ?? newSpace('Workspace');
  /**
   * The library a workspace shares with all of its projects is kept like a project's, under this id. It is not the
   * shape of a project's id, so no machine can name it as a project and write to it: it changes on the web only.
   */
  const shelfOf = w => `w-${w}`;
  // Data from before workspaces: one workspace holds all of it, and the admins of then own the server.
  for (const user of users.values()) {
    if (user.spaces) continue;
    user.spaces = { [firstSpace().id]: { role: user.role, projects: user.projects } };
    user.owner = user.role === 'Admin';
    delete user.role;
    delete user.projects;
  }
  for (const machine of machines.values()) machine.w ??= firstSpace().id;
  if ([...store.projects.values(), ...store.accounts.values(), ...store.audit].some(item => !item.w)) {
    for (const item of [...store.projects.values(), ...store.accounts.values(), ...store.audit]) item.w ??= firstSpace().id;
    store.save();
  }
  // The workspace this made has to be the same one after a restart.
  if (spaces.size && !saved.workspaces) saveUsers();
  /** Sessions by the hash of their cookie, so a copy of this map does not sign anyone in. */
  const sessions = new Map();
  const failures = new Map();
  /** Typed with the first admin account, so the first visitor of a new server cannot take it over. */
  let setupCode = users.size ? undefined : randomBytes(6).toString('hex').replace(/(.{4})(?=.)/g, '$1-');
  const dummySalt = randomBytes(16).toString('hex');
  /** Machines that ask to be let in, by their code. In memory only: a restart ends the requests that wait. */
  const requests = new Map();
  /** Browsers that are told when something they may see changed. */
  const streams = new Set();
  /** Push notifications. A person's phones are kept with the person (`user.push.subs`), with the kinds that notify them. */
  const push = new Push(dataDir, {
    now, log, subject, hosts: pushHosts, insecure: pushHttp,
    subscriptionsOf: username => {
      const user = users.get(username);
      return user && !user.disabled ? user.push?.subs ?? [] : [];
    },
    gone: (username, endpoint) => {
      const user = users.get(username);
      if (!user?.push?.subs) return;
      user.push.subs = user.push.subs.filter(item => item.endpoint !== endpoint);
      saveUsers();
    }
  });
  const kindsOf = user => user.push?.kinds ?? PUSH_KINDS;

  function saveUsers() {
    writeFileSync(`${usersFile}.tmp`, JSON.stringify({ users: [...users.values()], machines: [...machines.values()], workspaces: [...spaces.values()] }, null, 1), { mode: 0o600 });
    renameSync(`${usersFile}.tmp`, usersFile);
  }

  const derive = (password, salt) => new Promise((done, fail) =>
    scrypt(password.normalize('NFKC'), salt, 64, { N: scryptN, r: 8, p: 1, maxmem: 256 * scryptN * 8 }, (error, key) => error ? fail(error) : done(key)));
  async function setPassword(user, password) {
    user.salt = randomBytes(16).toString('hex');
    user.hash = (await derive(password, user.salt)).toString('hex');
  }
  /** Takes as long for a user name that does not exist as for one that does. */
  async function passwordFits(user, password) {
    const key = await derive(password, user?.salt ?? dummySalt);
    const kept = user?.hash ? Buffer.from(user.hash, 'hex') : Buffer.alloc(64);
    return kept.length === key.length && timingSafeEqual(kept, key) && Boolean(user?.hash);
  }
  function password(value) {
    if (typeof value !== 'string' || value.length < minPassword || value.length > 200) throw new HttpError(400, `Mật khẩu cần từ ${minPassword} ký tự.`);
    return value;
  }

  function blocked(key) {
    const item = failures.get(key);
    if (!item) return false;
    if (now() - item.first > throttle.windowMs) return failures.delete(key) && false;
    return item.count >= item.max;
  }
  function failed(key, max) {
    const item = failures.get(key);
    if (item && now() - item.first <= throttle.windowMs) item.count++;
    else failures.set(key, { first: now(), count: 1, max });
    if (failures.size > 10_000) for (const old of [...failures.keys()].slice(0, 5_000)) failures.delete(old);
  }
  const address = req => (trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';

  function openSession(res, req, user) {
    const token = randomBytes(32).toString('base64url');
    for (const [key, session] of sessions) if (now() - session.seen > sessionIdleMs || now() - session.created > sessionMaxMs) sessions.delete(key);
    sessions.set(sha256(token), { username: user.username, created: now(), seen: now() });
    const secure = secureCookies || Boolean(req.socket.encrypted) || (trustProxy && req.headers['x-forwarded-proto'] === 'https');
    res.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionMaxMs / 1000}${secure ? '; Secure' : ''}`);
  }
  function cookie(req) {
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const [name, value] = part.trim().split('=');
      if (name === cookieName && value) return sha256(value);
    }
    return undefined;
  }
  function sessionOf(req) {
    const key = cookie(req), session = key && sessions.get(key);
    if (!session) return undefined;
    const user = users.get(session.username);
    if (!user || user.disabled || now() - session.seen > sessionIdleMs || now() - session.created > sessionMaxMs) return sessions.delete(key) && undefined;
    session.seen = now();
    return user;
  }
  function endSessions(username) {
    for (const [key, session] of sessions) if (session.username === username) sessions.delete(key);
  }

  /** A change comes from this site's own page: a header a form of another site cannot send, and the same origin. */
  function ownPage(req) {
    if (req.headers['x-requested-with'] !== 'xdev-ops') throw new HttpError(403, 'Yêu cầu không đến từ trang điều hành.');
    const origin = req.headers.origin;
    if (!origin) return;
    let host;
    try { host = new URL(origin).host; } catch { host = undefined; }
    const expected = (trustProxy && req.headers['x-forwarded-host']) || req.headers.host;
    if (host !== expected) throw new HttpError(403, 'Yêu cầu không đến từ trang điều hành.');
  }

  const roleIn = (user, w) => user.owner ? 'Admin' : user.spaces?.[w]?.role;
  /** The workspaces a person may open, with the role in each. */
  const spacesOf = user => [...spaces.values()].filter(space => roleIn(user, space.id)).map(space => ({ id: space.id, name: space.name, role: roleIn(user, space.id) }));
  /** A person as one workspace sees them: the role and the projects there. Without a workspace named, the first one. */
  function actorIn(user, wanted) {
    const mine = spacesOf(user), space = mine.find(item => item.id === wanted) ?? mine[0];
    if (!space) throw new HttpError(403, 'Tài khoản này chưa thuộc workspace nào. Nhờ Admin của một workspace thêm bạn vào.');
    return {
      username: user.username, name: user.name, owner: user.owner === true, role: space.role, w: space.id, space: space.name,
      projects: space.role === 'Admin' ? 'all' : user.spaces?.[space.id]?.projects ?? 'all'
    };
  }
  /** Who signed in, and the workspaces to choose from. `role` is the role in the first of them. */
  const identity = user => ({ user: { username: user.username, name: user.name, role: spacesOf(user)[0]?.role ?? 'Viewer', owner: user.owner === true }, workspaces: spacesOf(user) });
  const view = (user, w) => ({
    username: user.username, name: user.name, role: roleIn(user, w), projects: user.owner ? 'all' : user.spaces[w].projects, owner: user.owner === true,
    elsewhere: Object.keys(user.spaces).some(id => id !== w && spaces.has(id)), disabled: user.disabled === true, created: user.created, lastLogin: user.lastLogin
  });
  /** The names a workspace shows: its members, the owners of its machines, and those machines. */
  const directory = w => {
    const own = [...machines.values()].filter(machine => machine.w === w);
    return {
      users: [...users.values()].filter(user => user.spaces?.[w] || own.some(machine => machine.owner === user.username)).map(({ username, name }) => ({ username, name })),
      machines: own.map(({ id, label, owner }) => ({ id, label, owner }))
    };
  };
  const owners = except => [...users.values()].filter(user => user.owner && !user.disabled && user.username !== except).length;

  /** A person's role and projects in one workspace. */
  function memberFields(input, current) {
    const role = input.role === undefined ? current?.role : input.role;
    if (!roles.includes(role)) throw new HttpError(400, 'Chọn một vai trò.');
    let projects = input.projects === undefined ? current?.projects ?? (role === 'Member' ? [] : 'all') : input.projects;
    if (role === 'Admin') projects = 'all';
    if (projects !== 'all' && !(Array.isArray(projects) && projects.length <= 200 && projects.every(id => typeof id === 'string' && projectPattern.test(id)))) {
      throw new HttpError(400, 'Danh sách dự án không hợp lệ.');
    }
    return { role, projects };
  }

  /**
   * Makes an account in one workspace. Without a workspace named (the first admin, the command line), the account
   * goes to the first workspace, and an Admin made that way owns the server.
   */
  async function createUser({ username, name, role, password: typed, projects, w, owner }) {
    const id = plain(username, 40).toLowerCase(), shown = plain(name, 60);
    if (!usernamePattern.test(id)) throw new HttpError(400, 'Tên đăng nhập gồm 2 đến 32 chữ thường, số, dấu chấm, gạch nối hoặc gạch dưới.');
    if (users.has(id)) throw new HttpError(409, 'Tên đăng nhập này đã có.');
    if (!shown) throw new HttpError(400, 'Nhập tên hiển thị.');
    const member = memberFields({ role, projects });
    const user = { username: id, name: shown, created: now(), spaces: { [(spaces.get(w) ?? firstSpace()).id]: member }, owner: owner ?? (w === undefined && member.role === 'Admin') };
    await setPassword(user, password(typed));
    users.set(id, user);
    saveUsers();
    return user;
  }

  async function resetPassword(username) {
    const user = users.get(username);
    if (!user) throw new Error(`No user is named ${username}.`);
    const fresh = randomBytes(12).toString('base64url');
    await setPassword(user, fresh);
    user.disabled = false;
    endSessions(username);
    saveUsers();
    return fresh;
  }

  /** The machine a request's token belongs to, and its user. */
  function machineOf(req) {
    const from = `i:${address(req)}`;
    if (blocked(from)) throw new HttpError(429, 'Too many requests with a token that is not accepted. Try again later.');
    const header = String(req.headers.authorization ?? '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const machine = tokenPattern.test(token) ? byToken.get(sha256(token)) : undefined;
    const owner = machine && users.get(machine.owner);
    if (!machine || !owner || owner.disabled) {
      failed(from, throttle.address);
      throw new HttpError(401, 'This token is not accepted. Ask an admin of the operations web for a new one.');
    }
    return { machine, owner };
  }

  /** Gives a machine a token. The token is returned once: only its hash is kept. */
  function issueMachine(label, owner, w) {
    const token = `xdo_${randomBytes(32).toString('base64url')}`;
    const machine = { id: randomBytes(6).toString('hex'), label, owner: owner.username, w, hash: sha256(token), created: now() };
    machines.set(machine.id, machine);
    byToken.set(machine.hash, machine);
    saveUsers();
    return { token, machine };
  }

  /** Withdraws a machine's token. What it sent stays; the knowledge list no longer names it as a clone of the team. */
  function dropMachine(machine) {
    machines.delete(machine.id);
    byToken.delete(machine.hash);
    store.forgetMachine(machine.id);
    push.forgetMachine(machine.id);
    if (library.forgetMachine(machine.id)) announce(undefined, 'library', machine.w);
  }

  /**
   * Who is told that an item of `kind` started to wait on the machine of `owner` in project `p` of workspace `w`: the
   * owner, and the Leads and Admins of the workspace; of a merge, a push, or a deploy the owner only. Each of them may
   * see the project, is not a Viewer, has a phone that takes notifications, and keeps that kind on.
   */
  function audience(w, p, owner, kind) {
    return [...users.values()].filter(user => {
      if (user.disabled || !user.push?.subs?.length || !kindsOf(user).includes(kind)) return false;
      const role = roleIn(user, w);
      if (!role || role === 'Viewer') return false;
      if (user.username !== owner && (OWNER_KINDS.includes(kind) || (role !== 'Admin' && role !== 'Lead'))) return false;
      return store.scope(actorIn(user, w)).project(p);
    }).map(user => user.username);
  }

  /** A phone of the person signed in: the server's key, subscribing and unsubscribing, the kinds that notify, and what waits. */
  async function pushRoute(req, res, route, account) {
    if (route === 'GET /api/push/key') return send(res, 200, { key: push.publicKey, kinds: kindsOf(account), devices: account.push?.subs?.length ?? 0 });
    if (route === 'GET /api/push/pending') {
      // Only what the person may still see, in a workspace where they still are more than a Viewer.
      const may = event => {
        const role = roleIn(account, event.w);
        return Boolean(role) && role !== 'Viewer' && store.scope(actorIn(account, event.w)).project(event.p);
      };
      return send(res, 200, { events: push.pending(account.username, may) });
    }
    if (route === 'POST /api/push/subscribe') {
      const subscription = readSubscription(await readBody(req, bodyLimit.form), pushHosts, pushHttp);
      if (!subscription) throw new HttpError(400, 'Địa chỉ nhận thông báo không hợp lệ: chỉ nhận địa chỉ https của dịch vụ đẩy của Google, Mozilla, Apple hoặc Microsoft.');
      // A phone belongs to the person signed in on it: whoever had it before no longer gets its pushes.
      for (const other of users.values()) {
        if (other !== account && other.push?.subs?.some(item => item.endpoint === subscription.endpoint)) other.push.subs = other.push.subs.filter(item => item.endpoint !== subscription.endpoint);
      }
      const mine = (account.push ??= {}), rest = (mine.subs ?? []).filter(item => item.endpoint !== subscription.endpoint);
      if (rest.length >= pushLimits.subscriptions) throw new HttpError(400, `Đã có ${pushLimits.subscriptions} máy nhận thông báo của bạn. Tắt thông báo trên một máy cũ trước.`);
      mine.subs = [...rest, { ...subscription, at: now() }];
      saveUsers();
      return send(res, 200, { ok: true, devices: mine.subs.length });
    }
    if (route === 'DELETE /api/push/subscribe') {
      const input = await readBody(req, bodyLimit.form), endpoint = endpointOf(input.endpoint, pushHosts, pushHttp);
      if (!endpoint) throw new HttpError(400, 'Yêu cầu không nêu máy nào.');
      if (account.push?.subs?.some(item => item.endpoint === endpoint)) {
        account.push.subs = account.push.subs.filter(item => item.endpoint !== endpoint);
        saveUsers();
      }
      return send(res, 200, { ok: true, devices: account.push?.subs?.length ?? 0 });
    }
    if (route === 'POST /api/push/kinds') {
      const input = await readBody(req, bodyLimit.form);
      if (!Array.isArray(input.kinds) || input.kinds.length > PUSH_KINDS.length || !input.kinds.every(kind => PUSH_KINDS.includes(kind))) throw new HttpError(400, 'Danh sách loại thông báo không hợp lệ.');
      (account.push ??= {}).kinds = PUSH_KINDS.filter(kind => input.kinds.includes(kind));
      saveUsers();
      return send(res, 200, { ok: true, kinds: account.push.kinds });
    }
    throw new HttpError(404, 'Not found.');
  }

  /**
   * Tells the browsers that wait that a project changed, or with no project, the library its workspace shares.
   * A browser hears only of what its user may see in the workspace it has open.
   */
  function announce(project, kind, w) {
    for (const stream of streams) {
      const user = users.get(stream.username), role = user && !user.disabled && sessions.has(stream.session) ? roleIn(user, stream.w) : undefined;
      if (!role) {
        streams.delete(stream);
        stream.res.end();
      } else if (project ? store.scope(actorIn(user, stream.w)).project(project) : stream.w === w) stream.res.write(`data: ${JSON.stringify({ kind, project })}\n\n`);
    }
  }

  /** What the machines of a project receive: the project's library, and what its workspace shares with every project. */
  function shelves(project, w) {
    const own = library.index(project), shared = library.index(shelfOf(w));
    const fill = (mine, theirs, key) => [...mine, ...theirs.filter(item => !mine.some(other => key(other) === key(item)))];
    return {
      rev: own.rev + shared.rev, skills: fill(own.skills, shared.skills, item => item.name.toLowerCase()), memory: fill(own.memory, shared.memory, item => item.id),
      artifacts: fill(own.artifacts, shared.artifacts, item => item.name.toLowerCase())
    };
  }

  /** A project belongs to the workspace whose machine sent it first. */
  function ownProject(id, machine) {
    const known = store.projects.get(id);
    if (known && known.w !== machine.w) throw new HttpError(409, 'This project is already sent to another workspace of this operations web. A project belongs to one workspace.');
  }

  /** Keeps a browser's request open and writes a line to it on every change (server-sent events). */
  function events(req, res, user) {
    if (streams.size >= streaming.all || [...streams].filter(stream => stream.username === user.username).length >= streaming.perUser) {
      throw new HttpError(429, 'Quá nhiều trang đang mở. Trang này tự hỏi lại máy chủ theo chu kỳ.');
    }
    res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n: connected\n\n');
    const stream = { res, username: user.username, session: cookie(req), w: user.w };
    streams.add(stream);
    req.on('close', () => streams.delete(stream));
  }

  function waitingRequest(code) {
    for (const [key, request] of requests) if (now() - request.created > connect.ms) requests.delete(key);
    return requests.get(plain(code, 20).toUpperCase());
  }

  /**
   * A machine asks to be let in without a token typed by hand: it gets a code to show and a secret to ask with.
   * A person who is signed in to the web allows the request by its code, and the machine then receives its token once.
   */
  async function connectMachine(req, res, path) {
    if (req.method !== 'POST') throw new HttpError(405, 'Send the request with POST.');
    const input = await readBody(req, bodyLimit.form);
    if (path === '/api/connect') {
      const from = `c:${address(req)}`;
      waitingRequest('');
      if (blocked(from) || requests.size >= connect.waiting) throw new HttpError(429, 'Too many machines are waiting to be let in. Try again in a few minutes.');
      failed(from, connect.perAddress);
      let code;
      do {
        code = [...randomBytes(8)].map(byte => connect.alphabet[byte & 31]).join('').replace(/^(.{4})/, '$1-');
      } while (requests.has(code));
      const secret = randomBytes(32).toString('base64url');
      requests.set(code, { code, hash: sha256(secret), label: plain(input.label, 40) || 'VS Code', created: now(), state: 'waiting' });
      return send(res, 200, { ok: true, service: 'xdev-ops', code, secret, expiresIn: connect.ms / 1000 });
    }
    waitingRequest('');
    const hash = sha256(typeof input.secret === 'string' ? input.secret.slice(0, 100) : '');
    const request = [...requests.values()].find(item => item.hash === hash);
    if (!request) throw new HttpError(404, 'This request to connect ended. Start again in VS Code.');
    if (request.state === 'waiting') return send(res, 200, { state: 'waiting' });
    // The answer is given once: the token is not kept after the machine has it.
    requests.delete(request.code);
    return send(res, 200, request.state === 'allowed' ? { state: 'allowed', token: request.token, user: request.user, machine: request.label } : { state: 'refused' });
  }

  /** The signed-in person looks at a machine's request by the code VS Code shows, and allows or refuses it. */
  async function answerMachine(req, res, url, user, account) {
    // Looking at a request needs a workspace where the person may send; allowing it needs that role in the workspace chosen.
    if (req.method === 'GET' ? spacesOf(account).every(space => space.role === 'Viewer') : user.role === 'Viewer') {
      throw new HttpError(403, 'Vai trò Viewer chỉ xem, không kết nối máy. Nhờ Admin đổi vai trò.');
    }
    const byUser = `k:${user.username}`;
    if (blocked(byUser)) throw new HttpError(429, 'Nhập sai mã quá nhiều lần. Thử lại sau ít phút.');
    const input = req.method === 'POST' ? await readBody(req, bodyLimit.form) : { code: url.searchParams.get('code') };
    const request = waitingRequest(input.code);
    if (!request || request.state !== 'waiting') {
      failed(byUser, throttle.address);
      throw new HttpError(404, 'Không có yêu cầu kết nối nào với mã này, hoặc mã đã hết hạn. Chạy lại “Connect Operations Web” trong VS Code.');
    }
    if (req.method === 'GET') return send(res, 200, { code: request.code, label: request.label, created: request.created });
    if (input.allow !== true) {
      request.state = 'refused';
      return send(res, 200, { ok: true });
    }
    if ([...machines.values()].filter(machine => machine.owner === user.username).length >= connect.perOwner) {
      throw new HttpError(400, `Bạn đã có ${connect.perOwner} máy. Nhờ Admin thu hồi máy không còn dùng.`);
    }
    const { token, machine } = issueMachine(request.label, user, user.w);
    Object.assign(request, { state: 'allowed', token, user: user.name });
    log(`machine ${machine.label} (${machine.id}) connected by ${user.username} to workspace ${user.w}`);
    return send(res, 200, { ok: true, machine: { id: machine.id, label: machine.label }, workspace: user.space });
  }

  async function ingest(req, res) {
    const { machine, owner } = machineOf(req);
    if (req.method === 'GET') return send(res, 200, { ok: true, service: 'xdev-ops', user: owner.name, machine: machine.label, workspace: spaces.get(machine.w)?.name });
    if (req.method !== 'POST') throw new HttpError(405, 'Send the data with POST.');
    const payload = readPayload(await readBody(req, bodyLimit.ingest), now());
    ownProject(payload.project.id, machine);
    const kept = store.ingest({ id: machine.id, owner: machine.owner, w: machine.w }, payload);
    // What started to wait is told to the people who decide it, but not to whoever's yes on the web this picture answers.
    const actors = new Set(payload.decided.map(item => store.decisions.find(decision => decision.id === item.id && decision.machine === machine.id)?.by).filter(Boolean));
    try {
      push.picture({ machine: machine.id, w: machine.w, p: payload.project.id, m: machine.owner, project: payload.project.name, payload, actors },
        kind => audience(machine.w, payload.project.id, machine.owner, kind));
    } catch (error) {
      log(`push: ${error?.stack ?? error}`);
    }
    announce(payload.project.id, 'state');
    return send(res, 200, { ok: true, ...kept });
  }

  /** A machine sends the list of documents of the workspace's knowledge repository, as its clone has it. */
  async function machineKnowledge(req, res) {
    const { machine, owner } = machineOf(req);
    if (req.method !== 'POST') throw new HttpError(400, 'Send the list of documents with POST.');
    const input = await readBody(req, bodyLimit.library), project = input.project;
    if (input.v !== 1) throw new HttpError(400, 'This server reads a knowledge list of version 1. Update xDev AI or the server.');
    if (!project || typeof project !== 'object' || typeof project.id !== 'string' || !projectPattern.test(project.id)) throw new HttpError(400, 'The request names no project.');
    ownProject(project.id, machine);
    const result = library.setKnowledge(shelfOf(machine.w), { id: machine.id, label: machine.label }, owner.name, input.knowledge);
    if (!result) throw new HttpError(400, 'The list of documents is not usable: it names no commit.');
    if (result.changed) announce(undefined, 'library', machine.w);
    return send(res, 200, { ok: true, kept: result.kept, head: result.head });
  }

  /** The library as machines use it: read a project's shelf, read one document, or send changes. */
  async function machineLibrary(req, res, url) {
    const { machine, owner } = machineOf(req);
    if (req.method === 'POST' && url.pathname === '/api/machine/library') {
      const input = await readBody(req, bodyLimit.library), project = input.project;
      if (input.v !== 1) throw new HttpError(400, 'This server reads library changes of version 1. Update xDev AI or the server.');
      if (!project || typeof project !== 'object' || typeof project.id !== 'string' || !projectPattern.test(project.id)) throw new HttpError(400, 'The request names no project.');
      ownProject(project.id, machine);
      store.touchProject(project.id, plain(project.name, 80) || project.id, owner.username, machine.w);
      const { applied, skipped } = library.apply(project.id, owner.name, input);
      announce(project.id, 'library');
      return send(res, 200, { ok: true, applied, skipped, ...shelves(project.id, machine.w) });
    }
    const project = url.searchParams.get('project') ?? '';
    if (req.method !== 'GET' || !projectPattern.test(project)) throw new HttpError(400, 'Name the project.');
    ownProject(project, machine);
    if (url.pathname === '/api/machine/library') return send(res, 200, { ok: true, ...shelves(project, machine.w) });
    const artifact = library.artifact(project, url.searchParams.get('name') ?? '') ?? library.artifact(shelfOf(machine.w), url.searchParams.get('name') ?? '');
    if (!artifact) throw new HttpError(404, 'The library has no document of that name.');
    return send(res, 200, { ok: true, artifact });
  }

  /** A machine fetches the decisions people made on what it offered, and is told when to ask again. */
  function machineDecisions(req, res, url) {
    const { machine } = machineOf(req);
    const project = url.searchParams.get('project') ?? '';
    if (req.method !== 'GET' || !projectPattern.test(project)) throw new HttpError(400, 'Name the project.');
    ownProject(project, machine);
    const fresh = store.decisions.some(decision => decision.machine === machine.id && decision.p === project && decision.state === 'waiting');
    const decisions = store.decisionsFor(machine.id, project);
    if (fresh) announce(project, 'state');
    return send(res, 200, { ok: true, decisions, next: store.sending() > asking.busyMachines ? asking.busySeconds : asking.seconds });
  }

  /**
   * A person says yes to something a machine offers. The offer is looked for among the newest offers of the machines
   * this person may see in the workspace open; then the right to press it, its seal, the machine still sending, one
   * decision per offer, a password typed in the last ten minutes for a merge, a push, or a deploy, and the person's
   * yes to go ahead with a run that is not checked. The machine that made the offer fetches the decision and checks it again.
   */
  async function decide(req, res, user, account) {
    const input = await readBody(req, bodyLimit.form);
    if (!isHex(input.offer, 16) || !isHex(input.seal, 64)) throw new HttpError(400, 'Yêu cầu không nêu việc cần duyệt.');
    const found = store.findOffer(user, input.offer);
    if (!found) throw new HttpError(404, 'Không có việc chờ duyệt này, hoặc bạn không được xem.');
    const kind = found.offer?.kind ?? found.gone.kind;
    if (!mayDecide(user, found.entry.m, kind)) {
      throw new HttpError(403, user.role === 'Viewer' ? 'Vai trò Viewer chỉ xem, không duyệt.'
        : strongKinds.includes(kind) && found.entry.m !== user.username ? 'Merge, push và deploy dùng tài khoản git của chủ máy: chỉ chủ máy duyệt được.' : 'Bạn chỉ duyệt được việc trên máy của mình.');
    }
    if (!found.offer || found.offer.seal !== input.seal) throw new HttpError(409, 'Việc này đã đổi trên máy sau khi bạn mở nó. Xem lại bản mới rồi duyệt.');
    if (now() - found.last > staleMs) throw new HttpError(409, 'Máy này không gửi dữ liệu đã hơn 15 phút, nên không nhận được quyết định.');
    if (store.decided(input.offer)) throw new HttpError(409, 'Việc này đã có người duyệt.');
    if (strongKinds.includes(kind)) {
      const session = sessions.get(cookie(req)), byUser = `u:${account.username}`;
      if (now() - (session.typed ?? session.created) > freshPasswordMs) {
        if (typeof input.password !== 'string' || !input.password) return send(res, 401, { error: 'Nhập lại mật khẩu để duyệt việc này.', again: true });
        if (blocked(byUser)) throw new HttpError(429, 'Sai quá nhiều lần. Thử lại sau ít phút.');
        if (!await passwordFits(account, input.password.slice(0, 200))) {
          failed(byUser, throttle.user);
          return send(res, 401, { error: 'Mật khẩu không đúng.', again: true });
        }
        failures.delete(byUser);
        session.typed = now();
      }
    }
    if (found.offer.unchecked && input.unchecked !== true) {
      throw new HttpError(400, 'Run này chưa được kiểm tra, hoặc kiểm tra thất bại. Xác nhận vẫn tiếp tục thì mới gửi được.');
    }
    const decision = store.decide(randomBytes(8).toString('hex'), user, found, { from: address(req), unchecked: input.unchecked === true });
    log(`decision ${decision.id}: ${user.username} said yes to ${kind} on machine ${found.entry.machine}`);
    announce(found.entry.p, 'state');
    return send(res, 200, { ok: true, decision: { id: decision.id, state: decision.state } });
  }

  /** The administration of one workspace. `me` is an Admin of it; the owners of the server also make and remove workspaces. */
  async function admin(req, res, path, me) {
    const [kind, id] = path.split('/').slice(3).map(part => decodeURIComponent(part));
    const w = me.w, member = user => Boolean(user?.spaces?.[w]);
    /** An account that other workspaces know too is theirs as well: only an owner of the server renames it, locks it, or sets its password. */
    const wholly = user => me.owner || (!user.owner && !Object.keys(user.spaces).some(key => key !== w && spaces.has(key)));
    if (!kind && req.method === 'GET') {
      const count = (list, space) => list.filter(item => item.w === space).length;
      return send(res, 200, {
        workspace: { id: w, name: me.space }, owner: me.owner,
        workspaces: me.owner ? [...spaces.values()].map(space => ({
          id: space.id, name: space.name, created: space.created, members: [...users.values()].filter(user => user.spaces?.[space.id]).length,
          machines: count([...machines.values()], space.id), projects: count([...store.projects.values()], space.id)
        })) : undefined,
        users: [...users.values()].filter(member).map(user => view(user, w)).sort((a, b) => a.username.localeCompare(b.username)),
        machines: [...machines.values()].filter(machine => machine.w === w).map(({ id: machineId, label, owner, created }) => ({ id: machineId, label, owner, created, ...store.machines.get(machineId) })),
        projects: [...store.projects.values()].filter(project => project.w === w).map(({ id: projectId, name }) => ({ id: projectId, name }))
      });
    }
    if (kind === 'users' && !id && req.method === 'POST') {
      const input = await readBody(req, bodyLimit.form);
      if (input.existing !== true) return send(res, 200, { user: view(await createUser({ ...input, w, owner: me.owner && input.owner === true }), w) });
      // A person who has an account in another workspace joins this one with a role of its own.
      const user = users.get(plain(input.username, 40).toLowerCase());
      if (!user) throw new HttpError(404, 'Máy chủ này không có tài khoản nào tên như vậy.');
      if (member(user)) throw new HttpError(409, 'Người này đã ở trong workspace.');
      user.spaces[w] = memberFields(input);
      saveUsers();
      return send(res, 200, { user: view(user, w) });
    }
    if (kind === 'users' && id) {
      const user = users.get(id);
      if (!member(user)) throw new HttpError(404, 'Không có người dùng này.');
      if (req.method === 'DELETE') {
        if (user.username === me.username) throw new HttpError(400, 'Không xoá được chính mình.');
        delete user.spaces[w];
        // The person's machines in this workspace lose their tokens; what they sent stays.
        for (const machine of [...machines.values()].filter(item => item.owner === id && item.w === w)) dropMachine(machine);
        // An account that no workspace knows any more is removed. An owner of the server stays.
        if (!user.owner && !Object.keys(user.spaces).some(key => spaces.has(key))) {
          users.delete(id);
          endSessions(id);
          for (const machine of [...machines.values()].filter(item => item.owner === id)) dropMachine(machine);
        }
        saveUsers();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'PUT') {
        const input = await readBody(req, bodyLimit.form), next = memberFields(input, { role: roleIn(user, w), projects: user.spaces[w].projects });
        const name = input.name === undefined ? user.name : plain(input.name, 60), disabled = input.disabled === undefined ? user.disabled === true : input.disabled === true;
        const owner = input.owner === undefined ? user.owner === true : input.owner === true;
        if (!name) throw new HttpError(400, 'Nhập tên hiển thị.');
        if ((name !== user.name || disabled !== (user.disabled === true) || input.password !== undefined) && !wholly(user)) {
          throw new HttpError(403, 'Tài khoản này còn thuộc workspace khác. Ở đây bạn đổi được vai trò và dự án; tên, mật khẩu và khoá tài khoản do chủ máy chủ đổi.');
        }
        if (owner !== (user.owner === true) && !me.owner) throw new HttpError(403, 'Chỉ chủ máy chủ trao hoặc bỏ quyền chủ máy chủ.');
        if (user.owner && (next.role !== 'Admin' || !owner || disabled) && !owners(user.username)) throw new HttpError(400, 'Phải còn ít nhất một Admin.');
        if (owner && next.role !== 'Admin') throw new HttpError(400, 'Chủ máy chủ là Admin ở mọi workspace. Bỏ quyền chủ máy chủ của người này trước.');
        if (disabled && user.username === me.username) throw new HttpError(400, 'Không khoá được chính mình.');
        if (input.password !== undefined) {
          await setPassword(user, password(input.password));
          if (user.username !== me.username) endSessions(id);
        }
        Object.assign(user, { name, disabled, owner });
        user.spaces[w] = next;
        if (disabled) endSessions(id);
        // A locked person's phones stop getting pushes; they turn notifications on again after the lock.
        if (disabled && user.push?.subs) user.push.subs = [];
        saveUsers();
        return send(res, 200, { user: view(user, w) });
      }
    }
    if (kind === 'machines' && !id && req.method === 'POST') {
      const input = await readBody(req, bodyLimit.form), label = plain(input.label, 40), owner = users.get(plain(input.owner, 40));
      if (!label) throw new HttpError(400, 'Đặt tên cho máy.');
      if (!owner || !roleIn(owner, w)) throw new HttpError(400, 'Chọn chủ máy.');
      const { token, machine } = issueMachine(label, owner, w);
      return send(res, 200, { token, machine: { id: machine.id, label, owner: owner.username } });
    }
    if (kind === 'machines' && id && req.method === 'DELETE') {
      const machine = machines.get(id);
      if (!machine || machine.w !== w) throw new HttpError(404, 'Không có máy này.');
      dropMachine(machine);
      saveUsers();
      return send(res, 200, { ok: true });
    }
    if (kind === 'projects' && id && req.method === 'DELETE') {
      if (store.projects.get(id)?.w !== w) throw new HttpError(404, 'Không có dự án này.');
      store.forgetProject(id);
      push.forgetProject(id);
      library.forget(id);
      for (const user of users.values()) {
        const mine = user.spaces?.[w]?.projects;
        if (Array.isArray(mine)) user.spaces[w].projects = mine.filter(project => project !== id);
      }
      saveUsers();
      log(`project ${id} removed by ${me.username}`);
      announce(undefined, 'state', w);
      return send(res, 200, { ok: true });
    }
    if (kind === 'workspaces') {
      const input = req.method === 'DELETE' ? {} : await readBody(req, bodyLimit.form), name = plain(input.name, 40);
      const taken = [...spaces.values()].some(space => space.id !== id && space.name.toLowerCase() === name.toLowerCase());
      if (req.method !== 'DELETE' && (!name || taken)) throw new HttpError(400, name ? 'Đã có workspace tên này.' : 'Đặt tên cho workspace.');
      // An Admin renames the workspace it runs; making and removing workspaces is for the owners of the server.
      if (id && req.method === 'PUT' && spaces.has(id) && (me.owner || id === w)) {
        spaces.get(id).name = name;
        saveUsers();
        return send(res, 200, { workspace: spaces.get(id) });
      }
      if (!me.owner) throw new HttpError(403, 'Chỉ chủ máy chủ tạo hoặc xoá workspace.');
      if (!id && req.method === 'POST') {
        const space = newSpace(name);
        saveUsers();
        return send(res, 200, { workspace: space });
      }
      if (id && req.method === 'DELETE' && spaces.has(id)) {
        if (spaces.size === 1) throw new HttpError(400, 'Phải còn ít nhất một workspace.');
        if ([...machines.values(), ...store.projects.values()].some(item => item.w === id)) throw new HttpError(400, 'Workspace này còn máy hoặc dự án. Chỉ xoá được workspace trống.');
        spaces.delete(id);
        for (const user of [...users.values()]) {
          delete user.spaces[id];
          if (!user.owner && !Object.keys(user.spaces).some(key => spaces.has(key))) {
            users.delete(user.username);
            endSessions(user.username);
          }
        }
        saveUsers();
        return send(res, 200, { ok: true });
      }
    }
    throw new HttpError(404, 'Not found.');
  }

  /** What a workspace shares with all of its projects: an Admin or a Lead adds a document, shares an item of a project, or takes one back. */
  async function shareLibrary(req, res, me) {
    if (me.role !== 'Admin' && me.role !== 'Lead') throw new HttpError(403, 'Chỉ Admin và Lead đổi được thư viện dùng chung của workspace.');
    const input = await readBody(req, bodyLimit.library), shelf = shelfOf(me.w), changes = {};
    const text = value => typeof value === 'string' ? value : '';
    if (input.document && typeof input.document === 'object') {
      const { name, kind, description, content } = input.document;
      changes.artifacts = { upsert: [{ name: text(name).trim(), kind: text(kind) || 'markdown', description: text(description).trim(), content: text(content) }] };
    } else if (input.add && typeof input.add === 'object') {
      const { project, kind, key } = input.add, from = store.scope(me).project(project) ? library.index(project) : undefined;
      const skill = kind === 'skill' && from?.skills.find(item => item.name === key), note = kind === 'note' && from?.memory.find(item => item.id === key);
      const artifact = kind === 'artifact' && from ? library.artifact(project, text(key)) : undefined;
      if (skill) changes.skills = { upsert: [skill] };
      else if (note) changes.memory = { upsert: [note] };
      else if (artifact) changes.artifacts = { upsert: [artifact] };
      else throw new HttpError(404, 'Không có mục này trong thư viện của dự án, hoặc bạn không được xem.');
    } else if (input.remove && typeof input.remove === 'object') {
      const part = { skill: 'skills', note: 'memory', artifact: 'artifacts' }[input.remove.kind];
      if (!part) throw new HttpError(400, 'Không rõ loại mục cần bỏ.');
      changes[part] = { remove: [text(input.remove.key)] };
    } else throw new HttpError(400, 'Không rõ thay đổi nào.');
    const { applied, skipped } = library.apply(shelf, me.name, changes);
    if (skipped.length) throw new HttpError(400, 'Mục này không hợp lệ: tên quá dài, nội dung trống hoặc quá lớn, hoặc thư viện đã đầy.');
    if (applied) announce(undefined, 'library', me.w);
    return send(res, 200, { ok: true, applied });
  }

  /**
   * The value page: the changes of the projects a user may see, with their measured figures and the saving against the
   * project's baseline, as JSON or as CSV. Every role reads it, the money and the rate included: a figure whose inputs
   * are hidden cannot be checked. Only an Admin, or a Lead who may see the project, sets or clears the baseline.
   */
  async function value(req, res, url, user) {
    const scope = store.scope(user), unknown = () => new HttpError(404, 'Không có dự án này, hoặc bạn không được xem.');
    if (url.pathname === '/api/value/baseline') {
      if (user.role !== 'Admin' && user.role !== 'Lead') throw new HttpError(403, 'Chỉ Admin và Lead đặt được baseline.');
      const input = await readBody(req, bodyLimit.form), project = typeof input.project === 'string' ? input.project : '';
      if (!projectPattern.test(project) || !scope.project(project)) throw unknown();
      const read = input.clear === true ? { baseline: undefined } : readBaseline(input);
      if (read.error) throw new HttpError(400, read.error);
      store.setBaseline(project, read.baseline, user);
      log(`baseline of project ${project} ${read.baseline ? 'set' : 'cleared'} by ${user.username}`);
      announce(project, 'state');
      return send(res, 200, { ok: true, baseline: store.projects.get(project)?.baseline ?? null });
    }
    const project = url.searchParams.get('project') || 'all', member = url.searchParams.get('member') || 'all';
    if (project !== 'all' && !scope.project(project)) throw unknown();
    const days = Math.min(730, Math.max(1, Math.floor(Number(url.searchParams.get('days'))) || 7));
    const visible = [...store.projects.values()].filter(item => scope.project(item.id));
    const result = valueRows(
      [...store.runs.values()].filter(run => scope.project(run.p)), [...store.workflows.values()].filter(workflow => scope.project(workflow.p)),
      new Map(visible.filter(item => item.baseline).map(item => [item.id, item.baseline])), { days, project, member }, now()
    );
    if (url.pathname === '/api/value') return send(res, 200, { ...result, canSet: user.role === 'Admin' || user.role === 'Lead' });
    const names = new Map(directory(user.w).users.map(item => [item.username, item.name])), projects = new Map(visible.map(item => [item.id, item.name]));
    const data = Buffer.from(valueCsv(result.rows.map(row => ({ ...row, project: projects.get(row.p) ?? row.p, member: names.get(row.m) ?? row.m })), result.baseline));
    res.writeHead(200, {
      ...headers, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="xdev-value-${new Date(now()).toISOString().slice(0, 10)}.csv"`,
      'Content-Length': data.length, 'Cache-Control': 'no-store'
    });
    res.end(data);
  }

  async function api(req, res, url) {
    const path = url.pathname, route = `${req.method} ${path}`;
    if (path === '/api/ingest') return ingest(req, res);
    if (path === '/api/machine/library' || path === '/api/machine/artifact') return machineLibrary(req, res, url);
    if (path === '/api/machine/knowledge') return machineKnowledge(req, res);
    if (path === '/api/machine/decisions') return machineDecisions(req, res, url);
    if (path === '/api/connect' || path === '/api/connect/poll') return connectMachine(req, res, path);
    if (req.method !== 'GET') ownPage(req);
    if (route === 'GET /api/session') {
      const user = sessionOf(req);
      return send(res, 200, user ? { ...identity(user), setup: false } : { user: null, setup: users.size === 0 });
    }
    if (route === 'POST /api/setup') {
      const from = `i:${address(req)}`;
      if (users.size || !setupCode) throw new HttpError(409, 'Máy chủ này đã có tài khoản quản trị.');
      if (blocked(from)) throw new HttpError(429, 'Sai quá nhiều lần. Thử lại sau ít phút.');
      const input = await readBody(req, bodyLimit.form), typed = Buffer.from(sha256(plain(input.code, 40).toLowerCase())), expected = Buffer.from(sha256(setupCode));
      if (!timingSafeEqual(typed, expected)) {
        failed(from, throttle.address);
        throw new HttpError(403, 'Mã thiết lập không đúng. Mã được in ra khi máy chủ khởi động.');
      }
      // The code is used up before the account is made, so two requests at once cannot both make an admin.
      const code = setupCode;
      setupCode = undefined;
      const user = await createUser({ username: input.username, name: input.name, password: input.password, role: 'Admin' }).catch(error => {
        setupCode = code;
        throw error;
      });
      user.lastLogin = now();
      saveUsers();
      openSession(res, req, user);
      return send(res, 200, identity(user));
    }
    if (route === 'POST /api/login') {
      const input = await readBody(req, bodyLimit.form), username = plain(input.username, 40).toLowerCase(), byUser = `u:${username}`, from = `i:${address(req)}`;
      if (blocked(byUser) || blocked(from)) throw new HttpError(429, 'Sai quá nhiều lần. Thử lại sau ít phút.');
      const user = users.get(username);
      if (!await passwordFits(user, typeof input.password === 'string' ? input.password.slice(0, 200) : '') || user.disabled) {
        failed(byUser, throttle.user);
        failed(from, throttle.address);
        throw new HttpError(401, 'Sai tên đăng nhập hoặc mật khẩu.');
      }
      failures.delete(byUser);
      user.lastLogin = now();
      saveUsers();
      openSession(res, req, user);
      return send(res, 200, identity(user));
    }
    if (route === 'POST /api/logout') {
      const key = cookie(req);
      if (key) sessions.delete(key);
      res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      return send(res, 200, { ok: true });
    }
    const account = sessionOf(req);
    if (!account) throw new HttpError(401, 'Hãy đăng nhập.');
    if (route === 'POST /api/password') {
      const input = await readBody(req, bodyLimit.form), byUser = `u:${account.username}`;
      if (blocked(byUser)) throw new HttpError(429, 'Sai quá nhiều lần. Thử lại sau ít phút.');
      if (!await passwordFits(account, typeof input.current === 'string' ? input.current.slice(0, 200) : '')) {
        failed(byUser, throttle.user);
        throw new HttpError(403, 'Mật khẩu hiện tại không đúng.');
      }
      await setPassword(account, password(input.next));
      // Every other place this user is signed in has to sign in again.
      const mine = cookie(req);
      for (const [key, session] of sessions) if (session.username === account.username && key !== mine) sessions.delete(key);
      saveUsers();
      return send(res, 200, { ok: true });
    }
    if (path.startsWith('/api/push/')) return pushRoute(req, res, route, account);
    // Everything below is seen from one workspace: the one the page names with `w`, else the person's first.
    const user = actorIn(account, url.searchParams.get('w') ?? undefined);
    if (route === 'GET /api/events') return events(req, res, user);
    if (route === 'GET /api/connect/request' || route === 'POST /api/connect/answer') return answerMachine(req, res, url, user, account);
    if (route === 'GET /api/state') {
      const state = store.state(user, directory(user.w));
      state.me.workspace = { id: user.w, name: user.space };
      state.storage.library = library.totals(id => id === shelfOf(user.w) || store.projects.get(id)?.w === user.w);
      return send(res, 200, state);
    }
    if (route === 'GET /api/log') {
      const log = store.log(user, url.searchParams.get('run') ?? '', Math.max(0, Number(url.searchParams.get('after')) || 0));
      if (!log) throw new HttpError(404, 'Không có log của run này, hoặc bạn không được xem.');
      return send(res, 200, log);
    }
    if (route === 'GET /api/library') {
      const scope = store.scope(user), full = user.role !== 'Viewer';
      // A viewer sees what the library holds, not what the skills say.
      const shown = id => (shelf => ({ ...shelf, skills: shelf.skills.map(({ instructions, ...skill }) => ({ ...skill, size: instructions.length, ...(full ? { instructions } : {}) })) }))(library.index(id));
      return send(res, 200, {
        projects: [...store.projects.values()].filter(project => scope.project(project.id)).map(({ id, name }) => ({ id, name, ...shown(id) })),
        // What the workspace shares with all of its projects, and whether this person may change it.
        shared: { id: shelfOf(user.w), name: user.space, ...shown(shelfOf(user.w)) }, canShare: user.role === 'Admin' || user.role === 'Lead',
        // The team's knowledge repository: paths and titles only, for members and above.
        ...(full && library.knowledgeOf(shelfOf(user.w)) ? { knowledge: library.knowledgeOf(shelfOf(user.w)) } : {})
      });
    }
    if (route === 'POST /api/library/shared') return shareLibrary(req, res, user);
    if (route === 'POST /api/decide') return decide(req, res, user, account);
    if (route === 'POST /api/library/knowledge/forget') {
      if (user.role !== 'Admin' && user.role !== 'Lead') throw new HttpError(403, 'Chỉ Admin hoặc Lead bỏ được danh mục tri thức.');
      library.forgetKnowledge(shelfOf(user.w));
      announce(undefined, 'library', user.w);
      return send(res, 200, { ok: true });
    }
    if (route === 'GET /api/artifact') {
      const project = url.searchParams.get('project') ?? '';
      const artifact = user.role !== 'Viewer' && (project === shelfOf(user.w) || store.scope(user).project(project)) ? library.artifact(project, url.searchParams.get('name') ?? '') : undefined;
      if (!artifact) throw new HttpError(404, 'Không có tài liệu này, hoặc bạn không được xem.');
      return send(res, 200, { artifact });
    }
    if (route === 'GET /api/value' || route === 'GET /api/value.csv' || route === 'PUT /api/value/baseline') return value(req, res, url, user);
    if (route === 'GET /api/document') {
      const content = store.document(user, url.searchParams.get('workflow') ?? '', url.searchParams.get('name') ?? '');
      if (content === undefined) throw new HttpError(404, 'Không có tài liệu này, hoặc bạn không được xem.');
      return send(res, 200, { text: content });
    }
    if (path === '/api/admin' || path.startsWith('/api/admin/')) {
      if (user.role !== 'Admin') throw new HttpError(403, 'Chỉ Admin làm được việc này.');
      return admin(req, res, path, user);
    }
    throw new HttpError(404, 'Not found.');
  }

  async function handle(req, res) {
    try {
      let url;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        throw new HttpError(400, 'Bad request.');
      }
      // For a load balancer or a Kubernetes probe: says only that the server answers.
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      const file = Object.hasOwn(files, url.pathname) ? files[url.pathname] : undefined;
      if (!file || (req.method !== 'GET' && req.method !== 'HEAD')) throw new HttpError(404, 'Not found.');
      const data = readFileSync(join(publicDir, file[0]));
      res.writeHead(200, { ...headers, 'Content-Type': file[1], 'Content-Length': data.length, 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof PayloadError ? 400 : error instanceof URIError ? 400 : 500;
      if (status === 500) log(`error: ${error?.stack ?? error}`);
      if (res.headersSent) return void res.destroy();
      if (status === 413) res.on('finish', () => req.destroy());
      send(res, status, { error: status === 500 ? 'Server error.' : error.message }, status === 413 ? { Connection: 'close' } : {});
    }
  }

  const pruning = setInterval(() => store.prune(), 6 * 3_600_000);
  pruning.unref?.();
  // A line that says nothing, so a proxy does not close a quiet connection; a browser whose session ended is let go.
  const beating = setInterval(() => {
    for (const stream of streams) {
      const user = users.get(stream.username);
      if (user && !user.disabled && sessions.has(stream.session)) stream.res.write(': beat\n\n');
      else {
        streams.delete(stream);
        stream.res.end();
      }
    }
  }, streaming.beatMs);
  beating.unref?.();
  return {
    handle, store, library, push, createUser, resetPassword,
    setupCode: () => setupCode,
    close() {
      clearInterval(pruning);
      clearInterval(beating);
      for (const stream of streams) stream.res.end();
      streams.clear();
      store.close();
      push.close();
    }
  };
}

function options(args) {
  const read = { port: Number(process.env.XDEV_OPS_PORT) || 8787, host: process.env.XDEV_OPS_HOST || '127.0.0.1', data: process.env.XDEV_OPS_DATA || 'ops-data', rest: [] };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--trust-proxy') read.trustProxy = true;
    else if (['--port', '--host', '--data', '--cert', '--key'].includes(arg)) read[arg.slice(2)] = args[++index];
    else if (arg === '--push-subject') read.pushSubject = args[++index];
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}.`);
    else read.rest.push(arg);
  }
  read.port = Number(read.port);
  if (!Number.isInteger(read.port) || read.port < 0 || read.port > 65535) throw new Error('--port takes a port number.');
  if (Boolean(read.cert) !== Boolean(read.key)) throw new Error('Give --cert and --key together.');
  return read;
}

async function main(args) {
  const read = options(args), dataDir = resolve(read.data);
  const ops = createOps({ dataDir, log: console.error, trustProxy: read.trustProxy, pushSubject: read.pushSubject ?? (process.env.XDEV_OPS_PUSH_SUBJECT || undefined) });
  if (read.rest[0] === 'reset-password') {
    const fresh = await ops.resetPassword(String(read.rest[1] ?? '').toLowerCase());
    ops.close();
    console.log(`New password for ${read.rest[1]}: ${fresh}\nChange it after signing in.`);
    return;
  }
  if (read.rest.length && read.rest[0] !== 'serve') throw new Error(`Unknown command ${read.rest[0]}.`);
  const tls = read.cert ? { cert: readFileSync(read.cert), key: readFileSync(read.key) } : undefined;
  const server = tls ? https.createServer(tls, ops.handle) : http.createServer(ops.handle);
  server.requestTimeout = 30_000;
  const stop = () => {
    ops.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  server.listen(read.port, read.host, () => {
    const { port } = server.address();
    const shown = read.host === '0.0.0.0' || read.host === '::' ? 'localhost' : read.host;
    console.log(`xDev AI operations web: ${tls ? 'https' : 'http'}://${shown}:${port}\nData folder: ${dataDir}`);
    if (!tls && read.host !== '127.0.0.1' && read.host !== 'localhost' && !read.trustProxy) {
      console.log('Passwords and tokens travel unencrypted over http. Use --cert and --key, or a proxy that adds HTTPS, outside a trusted network.');
    }
    if (ops.setupCode()) console.log(`No account yet. Open the address above and create the first admin with this setup code: ${ops.setupCode()}`);
  });
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { createOps };
