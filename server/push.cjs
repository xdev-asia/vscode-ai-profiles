'use strict';
/**
 * Push notifications of the operations web, without a payload. A push says only that something waits, so nothing of
 * a run passes through Google, Apple, Mozilla, or Microsoft, and nothing has to be encrypted (RFC 8291 is for a
 * payload). The phone's service worker then asks this server what waits, with the person's cookie.
 *
 * This module keeps the VAPID key pair (vapid.json), signs the JWT that tells a push service who sends, makes an
 * event for each thing that starts to wait in a machine's picture, keeps the events seven days (push.json), and sends
 * at most one push to a person every thirty seconds. The subscriptions are kept with each person, in users.json.
 */
const { createPrivateKey, generateKeyPairSync, randomBytes, sign } = require('node:crypto');
const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { join } = require('node:path');

/** What can notify, in the order the page lists them. */
const PUSH_KINDS = ['plan', 'stage', 'question', 'step', 'failed', 'merge', 'push', 'deploy'];
/** What only the owner of the machine is told of: a merge, a push, and a deploy use that person's git sign-in. */
const OWNER_KINDS = ['merge', 'push', 'deploy'];
/** The push services a subscription may name. Anything else is refused, so the server cannot be made to call an address inside the network. */
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
/** Who sends, for the push services: the repository, unless the server is started with --push-subject. */
const defaultSubject = 'https://github.com/xdev-asia/vscode-ai-sdlc';
const limits = {
  subscriptions: 10, endpoint: 1000, keepMs: 7 * 86_400_000, everyMs: 30_000, pending: 5, waitMs: 10_000,
  events: 20_000, title: 120, project: 80, ttl: 3600, jwtMs: 12 * 3_600_000
};

/** The subject of the VAPID key: a mailto: or an https address. Throws for anything else. */
function subjectOf(value = defaultSubject) {
  if (typeof value !== 'string' || value.length > 200 || !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(value)) {
    throw new Error('--push-subject takes a mailto: address or an https address.');
  }
  return value;
}

/**
 * The endpoint of a subscription when it is an https address of a known push service on its usual port, without a
 * user name or a password; else undefined. `hosts` and `insecure` let a stand-in service on this machine in, in tests only.
 */
function endpointOf(value, hosts = PUSH_HOSTS, insecure = false) {
  if (typeof value !== 'string' || value.length > limits.endpoint) return undefined;
  let url;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const known = hosts.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`));
  const scheme = url.protocol === 'https:' || (insecure && url.protocol === 'http:');
  if (!known || !scheme || url.username || url.password || (url.port && !insecure)) return undefined;
  return url.href;
}

const base64url = (value, min, max) => typeof value === 'string' && value.length >= min && value.length <= max && /^[A-Za-z0-9_-]+={0,2}$/.test(value);

/** A subscription as a browser sends it (`endpoint`, `keys`), read strictly; undefined when anything does not fit. */
function readSubscription(input, hosts, insecure) {
  const endpoint = endpointOf(input?.endpoint, hosts, insecure), keys = input?.keys;
  if (!endpoint || !keys || typeof keys !== 'object' || !base64url(keys.p256dh, 40, 200) || !base64url(keys.auth, 8, 100)) return undefined;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** What waits for a person in one picture, by a key that stays the same while it waits. */
function waiting(payload) {
  const items = new Map(), flow = payload.workflow;
  if (payload.planTasks > 0 || flow?.planWaiting) {
    items.set(`plan:${flow?.id ?? ''}`, { kind: 'plan', ...(flow ? { workflow: flow.id } : {}), title: flow?.title ?? `${payload.planTasks} task` });
  }
  if (flow?.draft && flow.stages[flow.stage]) items.set(`stage:${flow.id}:${flow.stage}`, { kind: 'stage', workflow: flow.id, title: flow.title, stage: flow.stages[flow.stage] });
  for (const run of payload.runs) {
    if (run.status !== 'active') continue;
    const kind = run.state === 'blocked' ? 'question' : run.state === 'failed' ? 'failed'
      : run.state === 'waiting' && run.steps[run.at]?.status === 'pending' ? 'step' : undefined;
    if (kind) items.set(`${kind}:${run.id}:${run.at}`, { kind, run: run.id, title: run.title });
  }
  for (const offer of payload.offers ?? []) {
    if (OWNER_KINDS.includes(offer.kind) && offer.run) items.set(`${offer.kind}:${offer.run}`, { kind: offer.kind, run: offer.run, title: offer.title });
  }
  return items;
}

/** The line a phone shows for an event. */
const WORDS = {
  plan: event => `Plan “${event.title}” chờ duyệt`,
  stage: event => `${event.stage} của “${event.title}” có bản nháp chờ duyệt`,
  question: event => `Run “${event.title}” đang hỏi`,
  step: event => `Run “${event.title}” chờ chạy bước kế`,
  failed: event => `Run “${event.title}” lỗi`,
  merge: event => `Run “${event.title}” chờ merge`,
  push: event => `Run “${event.title}” chờ push`,
  deploy: event => `Run “${event.title}” chờ deploy`
};
/** Where a tap opens the app: the run, the workflow, or the workspace. */
const addressOf = event => event.run ? `/?open=run/${encodeURIComponent(event.run)}&w=${event.w}`
  : event.workflow ? `/?open=flow/${encodeURIComponent(event.workflow)}&w=${event.w}` : `/?w=${event.w}`;

class Push {
  /**
   * `subscriptionsOf(username)` lists the phones of a person and `gone(username, endpoint)` removes one that its push
   * service no longer knows: the server keeps them with the person.
   */
  constructor(dir, { now = Date.now, log = () => {}, subject, hosts = PUSH_HOSTS, insecure = false, subscriptionsOf = () => [], gone = () => {} } = {}) {
    this.subject = subjectOf(subject);
    Object.assign(this, { dir, now, log, hosts, insecure, subscriptionsOf, gone });
    this.file = join(dir, 'push.json');
    this.keyFile = join(dir, 'vapid.json');
    /** Events, oldest first; `to` names who is told, `got` those whose phone was given it. */
    this.events = [];
    /** What waited in the last picture of each machine for each project, by `${machine}/${project}`. */
    this.last = new Map();
    this.pushed = new Map();
    this.later = new Map();
    this.sending = new Set();
    this.loadKeys();
    this.load();
  }

  /** The key pair is made at the first start and kept, readable by the server's user only: phones subscribed with its public half. */
  loadKeys() {
    let jwk;
    if (existsSync(this.keyFile)) {
      try {
        jwk = JSON.parse(readFileSync(this.keyFile, 'utf8')).privateKey;
        this.privateKey = createPrivateKey({ key: jwk, format: 'jwk' });
      } catch (error) {
        throw new Error(`Cannot read ${this.keyFile}: ${error.message}. Move the file away to make a new key; every phone then has to turn notifications on again.`);
      }
    } else {
      jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
      writeFileSync(`${this.keyFile}.tmp`, JSON.stringify({ v: 1, made: this.now(), privateKey: jwk }), { mode: 0o600 });
      renameSync(`${this.keyFile}.tmp`, this.keyFile);
      this.privateKey = createPrivateKey({ key: jwk, format: 'jwk' });
    }
    /** The public key as an uncompressed P-256 point, which the browser subscribes with. */
    this.publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  }

  /** The VAPID JWT for one push service: ES256, the signature in IEEE P1363 form, good for twelve hours. */
  jwt(audience) {
    const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: audience, exp: Math.floor((this.now() + limits.jwtMs) / 1000), sub: this.subject })}`;
    return `${unsigned}.${sign('sha256', Buffer.from(unsigned), { key: this.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  }

  load() {
    if (!existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      this.events = Array.isArray(saved.events) ? saved.events : [];
      this.last = new Map(Array.isArray(saved.last) ? saved.last : []);
    } catch (error) {
      throw new Error(`Cannot read ${this.file}: ${error.message}. Move the file away to start without events.`);
    }
  }

  save() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 1000);
    this.timer.unref?.();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty) return;
    this.dirty = false;
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ v: 1, events: this.events, last: [...this.last] }), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /**
   * Compares what waits in a machine's picture with what waited in its last one, and makes an event for each item
   * that started to wait. `audience(kind)` names who is told of an item of that kind; `actors` made the decisions on
   * the web that this picture answers, and are not told of what their own yes started. The first picture of a machine
   * is what already waits: it makes no event. Returns the events made.
   */
  picture({ machine, w, p, m, project, payload, actors = new Set() }, audience) {
    const key = `${machine}/${p}`, items = waiting(payload), before = this.last.get(key);
    this.last.set(key, [...items.keys()]);
    this.save();
    if (!before) return [];
    const known = new Set(before), now = this.now(), made = [];
    for (const [id, item] of items) {
      if (known.has(id)) continue;
      const to = audience(item.kind).filter(username => !actors.has(username));
      if (!to.length) continue;
      made.push({ ...item, id: randomBytes(8).toString('hex'), w, p, m, project: String(project).slice(0, limits.project), title: String(item.title).slice(0, limits.title), at: now, to, got: [] });
    }
    if (!made.length) return made;
    this.events.push(...made);
    this.prune();
    this.notify(new Set(made.flatMap(event => event.to)));
    return made;
  }

  /**
   * A person's events that were not yet given, newest first, at most five, as the phone shows them; each is given once.
   * `may(event)` says whether the person may still see it.
   */
  pending(username, may) {
    this.prune();
    const found = [];
    for (let index = this.events.length - 1; index >= 0 && found.length < limits.pending; index--) {
      const event = this.events[index];
      if (event.to.includes(username) && !event.got.includes(username) && may(event)) found.push(event);
    }
    for (const event of found) event.got.push(username);
    if (found.length) this.save();
    return found.map(event => ({ id: event.id, kind: event.kind, title: `xDev AI · ${event.project}`, body: WORDS[event.kind](event), url: addressOf(event), at: event.at }));
  }

  unread(username) {
    return this.events.some(event => event.to.includes(username) && !event.got.includes(username));
  }

  /**
   * Pushes to each phone of these people, at most once to a person every thirty seconds. A person pushed to in the
   * last thirty seconds is pushed to when they have passed, if a phone of theirs has not yet asked for what waits.
   */
  notify(usernames) {
    for (const username of usernames) {
      const wait = (this.pushed.get(username) ?? -Infinity) + limits.everyMs - this.now();
      if (wait <= 0) {
        this.pushNow(username);
        continue;
      }
      if (this.later.has(username)) continue;
      const timer = setTimeout(() => {
        this.later.delete(username);
        if (this.unread(username)) this.pushNow(username);
      }, wait);
      timer.unref?.();
      this.later.set(username, timer);
    }
  }

  pushNow(username) {
    clearTimeout(this.later.get(username));
    this.later.delete(username);
    const subscriptions = this.subscriptionsOf(username);
    if (!subscriptions.length) return;
    this.pushed.set(username, this.now());
    for (const subscription of subscriptions) {
      const sent = this.send(username, subscription);
      this.sending.add(sent);
      void sent.finally(() => this.sending.delete(sent));
    }
  }

  /** One push: an empty POST to the endpoint, signed for its origin, waiting at most ten seconds. 404 or 410 means the phone is gone. */
  send(username, { endpoint }) {
    return new Promise(resolve => {
      const checked = endpointOf(endpoint, this.hosts, this.insecure);
      if (!checked) return resolve(0);
      const url = new URL(checked), client = url.protocol === 'https:' ? https : http;
      let timer;
      const request = client.request(url, {
        method: 'POST',
        headers: { TTL: String(limits.ttl), Urgency: 'high', 'Content-Length': '0', Authorization: `vapid t=${this.jwt(url.origin)}, k=${this.publicKey}` }
      }, response => {
        clearTimeout(timer);
        response.resume();
        const status = response.statusCode ?? 0;
        if (status === 404 || status === 410) this.gone(username, endpoint);
        else if (status >= 300) this.log(`push to ${url.host} answered ${status}`);
        resolve(status);
      });
      timer = setTimeout(() => request.destroy(new Error('no answer in 10 seconds')), limits.waitMs);
      timer.unref?.();
      request.on('error', error => {
        clearTimeout(timer);
        this.log(`push to ${url.host} failed: ${error.message}`);
        resolve(0);
      });
      request.end();
    });
  }

  /** Resolves when the pushes that were sent have been answered. */
  async idle() {
    while (this.sending.size) await Promise.all([...this.sending]);
  }

  /** Events are kept seven days. */
  prune() {
    const old = this.now() - limits.keepMs, kept = this.events.filter(event => event.at >= old).slice(-limits.events);
    if (kept.length === this.events.length) return;
    this.events = kept;
    this.save();
  }

  /** A machine whose token was withdrawn: its next picture, if it ever comes back, is a first one. */
  forgetMachine(id) {
    for (const key of [...this.last.keys()]) if (key.startsWith(`${id}/`)) this.last.delete(key);
    this.save();
  }

  /** A project that was removed: its events go with it. */
  forgetProject(p) {
    this.events = this.events.filter(event => event.p !== p);
    for (const key of [...this.last.keys()]) if (key.endsWith(`/${p}`)) this.last.delete(key);
    this.save();
  }

  close() {
    for (const timer of this.later.values()) clearTimeout(timer);
    this.later.clear();
    this.flush();
  }
}

module.exports = { Push, PUSH_KINDS, OWNER_KINDS, PUSH_HOSTS, limits, subjectOf, endpointOf, readSubscription };
