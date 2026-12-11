const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  agreementFacts, agreementState, agreementText, changedParts, ownEntry, samePath, serviceAgreement, serviceTerms, servicesShownWhole, storedSetting, valueHash
} = require('../dist/command-agreement.js');

const key = Buffer.alloc(32, 7);
const otherKey = Buffer.alloc(32, 9);
const root = process.platform === 'win32' ? 'C:\\work\\app' : '/work/app';
const api = { start: 'docker compose -p xdev-${runId} up -d db', ready: 'docker compose -p xdev-${runId} exec -T db pg_isready', stop: 'docker compose -p xdev-${runId} rm -sf db', env: { DATABASE_URL: 'postgres://u:hunter2@db/app_${runId}', REDIS_URL: 'redis://cache' } };
const store = (repo, terms) => ({ 'xdevAi.squad.services': { [repo]: terms } });
const agreement = (setting, { inspected = [{ workspaceValue: setting }], repo = '.', at = root, kept, platform } = {}) =>
  serviceAgreement({ setting, inspected, repo, root: at, store: kept, key, platform });

test('an entry no workspace value names is the person\'s own, also next to a team entry; a repository in both sources is not', () => {
  const team = { web: { start: 'make web' } };
  const user = { api: { start: 'make db' } };
  const both = { ...user, ...team };
  // The user settings hold "api", the workspace settings "web": the effective value has both.
  assert.equal(agreement(both, { repo: 'api', inspected: [{ workspaceValue: team }] }).state.state, 'own');
  assert.equal(agreement(both, { repo: 'web', inspected: [{ workspaceValue: team }] }).state.state, 'needed');
  // A repository both name is the workspace's, by path or by folder name, and from a folder's own settings too.
  assert.equal(ownEntry({ workspaceValue: { api: { start: 'make x' } } }, 'services/api'), false);
  assert.equal(ownEntry({ workspaceFolderValue: { 'services/api': { start: 'make x' } } }, 'services/api'), false);
  assert.equal(agreement(user, { repo: 'api', inspected: [{ workspaceValue: user }] }).state.state, 'needed');
  assert.equal(agreement(user, { repo: 'api', inspected: [{}, { workspaceFolderValue: { api: {} } }] }).state.state, 'needed');
  assert.equal(ownEntry(undefined, 'api'), true);
});

test('no record is needed; the same terms are agreed; each changed part is named', () => {
  const setting = { '.': api };
  const now = agreement(setting);
  assert.deepEqual(now.state, { state: 'needed' });
  assert.equal(now.key, '.');
  const kept = store('.', now.terms);
  assert.deepEqual(agreement(setting, { kept }).state, { state: 'agreed' });
  const changed = (entry, extra = {}) => agreement({ '.': entry }, { kept, ...extra }).state;
  assert.deepEqual(changed({ ...api, start: `${api.start} cache` }), { state: 'changed', changed: ['start'] });
  assert.deepEqual(changed({ ...api, ready: 'pg_isready' }), { state: 'changed', changed: ['ready'] });
  const { ready: _ready, ...noReady } = api;
  assert.deepEqual(changed(noReady), { state: 'changed', changed: ['ready'] });
  assert.deepEqual(changed({ ...api, stop: 'docker compose down' }), { state: 'changed', changed: ['stop'] });
  assert.deepEqual(changed({ ...api, env: { ...api.env, DATABASE_URL: 'postgres://other/app' } }), { state: 'changed', changed: ['variables'] });
  assert.deepEqual(changed({ ...api, env: { DATABASE_URL: api.env.DATABASE_URL, CACHE_URL: 'redis://cache' } }), { state: 'changed', changed: ['variables'] });
  assert.deepEqual(changed({ ...api, env: { DATABASE_URL: api.env.DATABASE_URL } }), { state: 'changed', changed: ['variables'] });
  assert.deepEqual(changed(api, { at: process.platform === 'win32' ? 'C:\\work\\other' : '/work/other' }), { state: 'changed', changed: ['folder'] });
  assert.deepEqual(changed({ ...api, start: 'make db', stop: 'make down' }), { state: 'changed', changed: ['start', 'stop'] });
});

test('readySeconds, the order of the variables, spaces around a command and the case of a Windows drive letter change nothing', () => {
  const kept = store('.', agreement({ '.': api }).terms);
  const reordered = { readySeconds: 120, env: { REDIS_URL: api.env.REDIS_URL, DATABASE_URL: api.env.DATABASE_URL }, stop: ` ${api.stop}  `, ready: api.ready, start: `${api.start} ` };
  assert.deepEqual(agreement({ '.': reordered }, { kept }).state, { state: 'agreed' });
  const terms = serviceTerms(api, 'C:\\Work\\App', key);
  assert.deepEqual(changedParts({ ...terms, root: 'c:\\work\\app' }, terms, 'win32'), []);
  assert.deepEqual(changedParts({ ...terms, root: 'c:/work/app/' }, terms, 'win32'), []);
  assert.deepEqual(changedParts({ ...terms, root: '/Work/App' }, { ...terms, root: '/work/app' }, 'linux'), ['folder']);
  assert.equal(samePath('D:\\x', 'd:\\X', 'win32'), true);
  assert.equal(samePath('D:\\x', 'E:\\x', 'win32'), false);
});

test('a refused entry, and a repository the setting does not name, have no state', () => {
  assert.equal(agreement({ '.': { start: 'make db', env: { PATH: '/x' } } }), undefined);
  assert.equal(agreement({ '.': { start: 'npm test | tee log' } }), undefined);
  assert.equal(agreement({ '.': { start: 'x'.repeat(300) } }), undefined, 'a command longer than any that can run');
  assert.equal(agreement({ '.': { stop: 'make down' } }), undefined);
  assert.equal(agreement({ other: api }), undefined);
  assert.deepEqual(agreementFacts(undefined), {});
  assert.deepEqual(agreementFacts({ state: 'own' }), {});
  assert.deepEqual(agreementFacts({ state: 'agreed' }), {});
  assert.deepEqual(agreementFacts({ state: 'needed' }), { serviceAgreement: 'needed' });
  assert.deepEqual(agreementFacts({ state: 'changed', changed: ['start'] }), { serviceAgreement: 'changed', serviceChanged: ['start'] });
});

test('a value is kept only as a hash under the secret key; another key makes it look changed', () => {
  const terms = serviceTerms(api, root, key);
  assert.doesNotMatch(JSON.stringify(terms), /hunter2|redis:\/\/cache/);
  assert.deepEqual(Object.keys(terms.env), ['DATABASE_URL', 'REDIS_URL']);
  assert.equal(terms.env.DATABASE_URL, valueHash(api.env.DATABASE_URL, key));
  assert.notEqual(terms.env.DATABASE_URL, valueHash(api.env.DATABASE_URL, otherKey));
  assert.equal(terms.start, api.start, 'the command as written, before ${runId} is replaced');
  // The key was lost: what was kept no longer matches, and the person is asked again.
  const lost = serviceAgreement({ setting: { '.': api }, inspected: [{ workspaceValue: { '.': api } }], repo: '.', root, store: store('.', terms), key: otherKey });
  assert.deepEqual(lost.state, { state: 'changed', changed: ['variables'] });
  // A stored value that is not an agreement is none.
  for (const odd of [7, 'x', { root, start: 'x' }, { root, start: 'x', env: { A: 1 } }, { start: 'x', env: {} }]) {
    assert.deepEqual(storedSetting(store('.', odd)), {}, JSON.stringify(odd));
  }
  assert.deepEqual(agreementState(terms, undefined, false), { state: 'needed' });
  assert.deepEqual(agreementState(terms, undefined, true), { state: 'own' });
});

test('agreementText holds every command whole, the old line under a changed one, the names of the variables and never a value', () => {
  const long = `node ${'scripts/'.repeat(18)}start12.cjs`;
  assert.equal(long.length, 160);
  const terms = serviceTerms({ ...api, start: long }, root, key);
  const first = agreementText('services/api', terms, undefined, 'the workspace settings (.vscode/settings.json)');
  assert.equal(first.title, 'Let xDev AI run the service commands of “services/api”?');
  assert.ok(first.detail.includes(`start:  ${long}\n`), first.detail);
  assert.ok(first.detail.includes(`ready:  ${api.ready}\n`));
  assert.ok(first.detail.includes(`stop:   ${api.stop}\n`));
  assert.ok(first.detail.includes('env:    DATABASE_URL, REDIS_URL\n'));
  assert.ok(first.detail.includes(`folder: ${root}\n`));
  assert.match(first.detail, /^They come from the workspace settings \(\.vscode\/settings\.json\), which the repository can carry\./);
  assert.match(first.detail, /runs these commands on this computer at each step of a run and for its checks, and again without a question until they change\.$/);
  assert.doesNotMatch(first.detail, /was:|…/);
  assert.doesNotMatch(first.detail, /hunter2|redis:\/\/cache/);

  const agreed = serviceTerms({ ...api, env: { DATABASE_URL: 'postgres://old/app', OLD_URL: 'x' } }, root, key);
  const changed = agreementText('services/api', serviceTerms(api, root, key), { ...agreed, start: 'docker compose up -d db' }).detail;
  assert.ok(changed.includes(`start:  ${api.start}\n  was:  docker compose up -d db\n`), changed);
  assert.ok(changed.includes('env:    DATABASE_URL (value changed), REDIS_URL (new)\n  was:  DATABASE_URL, OLD_URL\n'), changed);
  assert.doesNotMatch(changed, /ready:.*\n  was:/, 'an unchanged line has no old line');
  assert.doesNotMatch(changed, /hunter2|postgres:\/\/old/);
  assert.equal(agreementText('.', terms, undefined).title, 'Let xDev AI run the service commands of the workspace folder?');
});

test('the confirmation of xdev_settings_set shows a value whole only when no line of it is cut', () => {
  assert.equal(servicesShownWhole({ api, web: { start: 'make web' } }), true);
  assert.equal(servicesShownWhole({ api: { start: 'x'.repeat(300) } }), false);
  assert.equal(servicesShownWhole({ ['k'.repeat(250)]: { start: 'make db' } }), false);
  assert.equal(servicesShownWhole({ api: { start: 'make db', env: { ['bad name'.repeat(30)]: 'x' } } }), false);
  assert.equal(servicesShownWhole(null), false);
  assert.equal(servicesShownWhole([]), false);
});
