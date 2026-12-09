#!/usr/bin/env node
'use strict';
/**
 * The shared operations web of xDev AI: people sign in with a user name and a password and see the runs, workflows,
 * cost and kept documents of the whole team. Each machine sends its data with a token that an admin issues here.
 * The web only shows: approving, merging and deploying stay in VS Code and MCP. No dependencies; Node 20 or newer.
 *
 *   node server/ops-server.cjs [--port 8787] [--host 127.0.0.1] [--data ops-data] [--cert file --key file] [--trust-proxy]
 *   node server/ops-server.cjs reset-password <username> [--data ops-data]
 */
const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { join, resolve } = require('node:path');
const { Library } = require('./library.cjs');
const { PayloadError, Store, readPayload } = require('./store.cjs');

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
  '/app.css': ['app.css', 'text/css; charset=utf-8'], '/icon.svg': ['icon.svg', 'image/svg+xml']
};
const headers = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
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
  publicDir = join(__dirname, 'public'), keepEventsDays, keepAuditDays
} = {}) {
  if (!dataDir) throw new Error('Name the data folder.');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(dataDir, { now, keepEventsDays, keepAuditDays });
  const library = new Library(dataDir, now);
  const usersFile = join(dataDir, 'users.json');
  const saved = existsSync(usersFile) ? JSON.parse(readFileSync(usersFile, 'utf8')) : {};
  const users = new Map((saved.users ?? []).map(user => [user.username, user]));
  const machines = new Map((saved.machines ?? []).map(machine => [machine.id, machine]));
  const byToken = new Map([...machines.values()].map(machine => [machine.hash, machine]));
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

  function saveUsers() {
    writeFileSync(`${usersFile}.tmp`, JSON.stringify({ users: [...users.values()], machines: [...machines.values()] }, null, 1), { mode: 0o600 });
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

  const view = user => ({ username: user.username, name: user.name, role: user.role, projects: user.projects, disabled: user.disabled === true, created: user.created, lastLogin: user.lastLogin });
  const directory = () => ({
    users: [...users.values()].map(({ username, name }) => ({ username, name })),
    machines: [...machines.values()].map(({ id, label, owner }) => ({ id, label, owner }))
  });
  const admins = except => [...users.values()].filter(user => user.role === 'Admin' && !user.disabled && user.username !== except).length;

  function userFields(input, current) {
    const role = input.role === undefined ? current?.role : input.role;
    if (!roles.includes(role)) throw new HttpError(400, 'Chọn một vai trò.');
    const name = input.name === undefined ? current?.name : plain(input.name, 60);
    if (!name) throw new HttpError(400, 'Nhập tên hiển thị.');
    let projects = input.projects === undefined ? current?.projects ?? (role === 'Member' ? [] : 'all') : input.projects;
    if (role === 'Admin') projects = 'all';
    if (projects !== 'all' && !(Array.isArray(projects) && projects.length <= 200 && projects.every(id => typeof id === 'string' && projectPattern.test(id)))) {
      throw new HttpError(400, 'Danh sách dự án không hợp lệ.');
    }
    return { name, role, projects };
  }

  async function createUser({ username, name, role, password: typed, projects }) {
    const id = plain(username, 40).toLowerCase();
    if (!usernamePattern.test(id)) throw new HttpError(400, 'Tên đăng nhập gồm 2 đến 32 chữ thường, số, dấu chấm, gạch nối hoặc gạch dưới.');
    if (users.has(id)) throw new HttpError(409, 'Tên đăng nhập này đã có.');
    const user = { username: id, ...userFields({ name, role, projects }), created: now() };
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
  function issueMachine(label, owner) {
    const token = `xdo_${randomBytes(32).toString('base64url')}`;
    const machine = { id: randomBytes(6).toString('hex'), label, owner: owner.username, hash: sha256(token), created: now() };
    machines.set(machine.id, machine);
    byToken.set(machine.hash, machine);
    saveUsers();
    return { token, machine };
  }

  /** Tells the browsers that wait that a project changed. A browser hears only of projects its user may see. */
  function announce(project, kind) {
    for (const stream of streams) {
      const user = users.get(stream.username);
      if (!user || user.disabled || !sessions.has(stream.session)) {
        streams.delete(stream);
        stream.res.end();
      } else if (store.scope(user).project(project)) stream.res.write(`data: ${JSON.stringify({ kind, project })}\n\n`);
    }
  }

  /** Keeps a browser's request open and writes a line to it on every change (server-sent events). */
  function events(req, res, user) {
    if (streams.size >= streaming.all || [...streams].filter(stream => stream.username === user.username).length >= streaming.perUser) {
      throw new HttpError(429, 'Quá nhiều trang đang mở. Trang này tự hỏi lại máy chủ theo chu kỳ.');
    }
    res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n: connected\n\n');
    const stream = { res, username: user.username, session: cookie(req) };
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
  async function answerMachine(req, res, url, user) {
    if (user.role === 'Viewer') throw new HttpError(403, 'Vai trò Viewer chỉ xem, không kết nối máy. Nhờ Admin đổi vai trò.');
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
    const { token, machine } = issueMachine(request.label, user);
    Object.assign(request, { state: 'allowed', token, user: user.name });
    log(`machine ${machine.label} (${machine.id}) connected by ${user.username}`);
    return send(res, 200, { ok: true, machine: { id: machine.id, label: machine.label } });
  }

  async function ingest(req, res) {
    const { machine, owner } = machineOf(req);
    if (req.method === 'GET') return send(res, 200, { ok: true, service: 'xdev-ops', user: owner.name, machine: machine.label });
    if (req.method !== 'POST') throw new HttpError(405, 'Send the data with POST.');
    const payload = readPayload(await readBody(req, bodyLimit.ingest), now());
    const kept = store.ingest({ id: machine.id, owner: machine.owner }, payload);
    announce(payload.project.id, 'state');
    return send(res, 200, { ok: true, ...kept });
  }

  /** The library as machines use it: read a project's shelf, read one document, or send changes. */
  async function machineLibrary(req, res, url) {
    const { owner } = machineOf(req);
    if (req.method === 'POST' && url.pathname === '/api/machine/library') {
      const input = await readBody(req, bodyLimit.library), project = input.project;
      if (input.v !== 1) throw new HttpError(400, 'This server reads library changes of version 1. Update xDev AI or the server.');
      if (!project || typeof project !== 'object' || !projectPattern.test(project.id)) throw new HttpError(400, 'The request names no project.');
      store.touchProject(project.id, plain(project.name, 80) || project.id, owner.username);
      const applied = library.apply(project.id, owner.name, input);
      announce(project.id, 'library');
      return send(res, 200, { ok: true, ...applied });
    }
    const project = url.searchParams.get('project') ?? '';
    if (req.method !== 'GET' || !projectPattern.test(project)) throw new HttpError(400, 'Name the project.');
    if (url.pathname === '/api/machine/library') return send(res, 200, { ok: true, ...library.index(project) });
    const artifact = library.artifact(project, url.searchParams.get('name') ?? '');
    if (!artifact) throw new HttpError(404, 'The library has no document of that name.');
    return send(res, 200, { ok: true, artifact });
  }

  async function admin(req, res, path, me) {
    const [kind, id] = path.split('/').slice(3).map(part => decodeURIComponent(part));
    if (!kind && req.method === 'GET') {
      return send(res, 200, {
        users: [...users.values()].map(view).sort((a, b) => a.username.localeCompare(b.username)),
        machines: [...machines.values()].map(({ id: machineId, label, owner, created }) => ({ id: machineId, label, owner, created, ...store.machines.get(machineId) })),
        projects: [...store.projects.values()].map(({ id: projectId, name }) => ({ id: projectId, name }))
      });
    }
    if (kind === 'users' && !id && req.method === 'POST') return send(res, 200, { user: view(await createUser(await readBody(req, bodyLimit.form))) });
    if (kind === 'users' && id) {
      const user = users.get(id);
      if (!user) throw new HttpError(404, 'Không có người dùng này.');
      if (req.method === 'DELETE') {
        if (user.username === me.username) throw new HttpError(400, 'Không xoá được chính mình.');
        if (!admins(user.username)) throw new HttpError(400, 'Phải còn ít nhất một Admin.');
        users.delete(id);
        endSessions(id);
        // The user's machines lose their tokens; what they sent stays.
        for (const machine of [...machines.values()].filter(item => item.owner === id)) {
          machines.delete(machine.id);
          byToken.delete(machine.hash);
          store.forgetMachine(machine.id);
        }
        saveUsers();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'PUT') {
        const input = await readBody(req, bodyLimit.form), next = userFields(input, user), disabled = input.disabled === undefined ? user.disabled === true : input.disabled === true;
        if ((next.role !== 'Admin' || disabled) && user.role === 'Admin' && !admins(user.username)) throw new HttpError(400, 'Phải còn ít nhất một Admin.');
        if (disabled && user.username === me.username) throw new HttpError(400, 'Không khoá được chính mình.');
        if (input.password !== undefined) {
          await setPassword(user, password(input.password));
          if (user.username !== me.username) endSessions(id);
        }
        Object.assign(user, next, { disabled });
        if (disabled) endSessions(id);
        saveUsers();
        return send(res, 200, { user: view(user) });
      }
    }
    if (kind === 'machines' && !id && req.method === 'POST') {
      const input = await readBody(req, bodyLimit.form), label = plain(input.label, 40), owner = users.get(plain(input.owner, 40));
      if (!label) throw new HttpError(400, 'Đặt tên cho máy.');
      if (!owner) throw new HttpError(400, 'Chọn chủ máy.');
      const { token, machine } = issueMachine(label, owner);
      return send(res, 200, { token, machine: { id: machine.id, label, owner: owner.username } });
    }
    if (kind === 'machines' && id && req.method === 'DELETE') {
      const machine = machines.get(id);
      if (!machine) throw new HttpError(404, 'Không có máy này.');
      machines.delete(id);
      byToken.delete(machine.hash);
      store.forgetMachine(id);
      saveUsers();
      return send(res, 200, { ok: true });
    }
    throw new HttpError(404, 'Not found.');
  }

  async function api(req, res, url) {
    const path = url.pathname, route = `${req.method} ${path}`;
    if (path === '/api/ingest') return ingest(req, res);
    if (path === '/api/machine/library' || path === '/api/machine/artifact') return machineLibrary(req, res, url);
    if (path === '/api/connect' || path === '/api/connect/poll') return connectMachine(req, res, path);
    if (req.method !== 'GET') ownPage(req);
    if (route === 'GET /api/session') {
      const user = sessionOf(req);
      return send(res, 200, { user: user ? { username: user.username, name: user.name, role: user.role } : null, setup: users.size === 0 });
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
      const user = await createUser({ ...input, role: 'Admin' }).catch(error => {
        setupCode = code;
        throw error;
      });
      user.lastLogin = now();
      saveUsers();
      openSession(res, req, user);
      return send(res, 200, { user: { username: user.username, name: user.name, role: user.role } });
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
      return send(res, 200, { user: { username: user.username, name: user.name, role: user.role } });
    }
    if (route === 'POST /api/logout') {
      const key = cookie(req);
      if (key) sessions.delete(key);
      res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      return send(res, 200, { ok: true });
    }
    const user = sessionOf(req);
    if (!user) throw new HttpError(401, 'Hãy đăng nhập.');
    if (route === 'GET /api/events') return events(req, res, user);
    if (route === 'GET /api/connect/request' || route === 'POST /api/connect/answer') return answerMachine(req, res, url, user);
    if (route === 'GET /api/state') {
      const state = store.state(user, directory());
      state.storage.library = library.totals();
      return send(res, 200, state);
    }
    if (route === 'GET /api/log') {
      const log = store.log(user, url.searchParams.get('run') ?? '', Math.max(0, Number(url.searchParams.get('after')) || 0));
      if (!log) throw new HttpError(404, 'Không có log của run này, hoặc bạn không được xem.');
      return send(res, 200, log);
    }
    if (route === 'GET /api/library') {
      const scope = store.scope(user), full = user.role !== 'Viewer';
      return send(res, 200, { projects: [...store.projects.values()].filter(project => scope.project(project.id)).map(({ id, name }) => {
        const shelf = library.index(id);
        // A viewer sees what the library holds, not what the skills say.
        return { id, name, ...shelf, skills: shelf.skills.map(({ instructions, ...skill }) => ({ ...skill, size: instructions.length, ...(full ? { instructions } : {}) })) };
      }) });
    }
    if (route === 'GET /api/artifact') {
      const project = url.searchParams.get('project') ?? '';
      const artifact = user.role !== 'Viewer' && store.scope(user).project(project) ? library.artifact(project, url.searchParams.get('name') ?? '') : undefined;
      if (!artifact) throw new HttpError(404, 'Không có tài liệu này, hoặc bạn không được xem.');
      return send(res, 200, { artifact });
    }
    if (route === 'GET /api/document') {
      const content = store.document(user, url.searchParams.get('workflow') ?? '', url.searchParams.get('name') ?? '');
      if (content === undefined) throw new HttpError(404, 'Không có tài liệu này, hoặc bạn không được xem.');
      return send(res, 200, { text: content });
    }
    if (route === 'POST /api/password') {
      const input = await readBody(req, bodyLimit.form), byUser = `u:${user.username}`;
      if (blocked(byUser)) throw new HttpError(429, 'Sai quá nhiều lần. Thử lại sau ít phút.');
      if (!await passwordFits(user, typeof input.current === 'string' ? input.current.slice(0, 200) : '')) {
        failed(byUser, throttle.user);
        throw new HttpError(403, 'Mật khẩu hiện tại không đúng.');
      }
      await setPassword(user, password(input.next));
      // Every other place this user is signed in has to sign in again.
      const mine = cookie(req);
      for (const [key, session] of sessions) if (session.username === user.username && key !== mine) sessions.delete(key);
      saveUsers();
      return send(res, 200, { ok: true });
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
    handle, store, library, createUser, resetPassword,
    setupCode: () => setupCode,
    close() {
      clearInterval(pruning);
      clearInterval(beating);
      for (const stream of streams) stream.res.end();
      streams.clear();
      store.close();
    }
  };
}

function options(args) {
  const read = { port: Number(process.env.XDEV_OPS_PORT) || 8787, host: process.env.XDEV_OPS_HOST || '127.0.0.1', data: process.env.XDEV_OPS_DATA || 'ops-data', rest: [] };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--trust-proxy') read.trustProxy = true;
    else if (['--port', '--host', '--data', '--cert', '--key'].includes(arg)) read[arg.slice(2)] = args[++index];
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
  const ops = createOps({ dataDir, log: console.error, trustProxy: read.trustProxy });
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
