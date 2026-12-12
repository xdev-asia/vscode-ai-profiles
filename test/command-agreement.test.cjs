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

// The worktree set-up and check commands (command-agreement-lists.ts): an entry is the list of one repository.
const {
  listAgreement, listAgreementText, listChanges, setupCommandsOf, setupLists, storedLists, writtenList
} = require('../dist/command-agreement-lists.js');
const { listShownWhole } = require('../dist/command-agreement.js');

/** The settings as get() gives them: none set unless given. */
const settingsOf = (given = {}) => ({
  worktreeSetupCommands: [], verifyCommands: [], repositoryVerifyCommands: {}, workerAllowedCommands: [], repositoryAllowedCommands: {}, ...given
});
/** The workspace levels: `workspace` holds the values of the workspace settings, `folder` those of the first folder's own. */
const levelsOf = (workspace = {}, folder = {}) => Object.fromEntries(Object.keys(settingsOf()).map(name =>
  [name, [{ workspaceValue: workspace[name] }, { workspaceFolderValue: folder[name] }]]));
const list = (kind, { repo = '.', settings = {}, workspace = settings, folder = {}, kept, at = root, otherLabels = [], trusted = true, platform } = {}) =>
  listAgreement({ kind, repo, root: at, trusted, otherLabels, settings: settingsOf(settings), levels: levelsOf(workspace, folder), store: kept, platform });
const keptList = (kind, repo, terms) => ({ [kind === 'setup' ? 'xdevAi.squad.worktreeSetupCommands' : 'xdevAi.sdlc.verifyCommands']: { [repo]: terms } });

test('the checks from a workspace file need the agreement, whichever setting supplies them; the person\'s own do not, also next to a workspace list for another repository', () => {
  // xdevAi.sdlc.verifyCommands from the workspace settings.
  const shared = list('checks', { settings: { verifyCommands: ['npm test', { cwd: 'api', command: 'pytest' }] } });
  assert.deepEqual([shared.state.state, shared.from, shared.source, shared.terms], ['needed', 'xdevAi.sdlc.verifyCommands', 'workspace', { root, commands: ['npm test', 'cd api && pytest'] }]);
  // The same in the user settings only: the person's own.
  assert.equal(list('checks', { settings: { verifyCommands: ['npm test'] }, workspace: {} }).state.state, 'own');
  // A repository's own list from the workspace replaces the user's verify commands, and is the workspace's.
  const own = list('checks', { repo: 'api', settings: { verifyCommands: ['npm test'], repositoryVerifyCommands: { api: ['pytest'] } }, workspace: { repositoryVerifyCommands: { api: ['pytest'] } } });
  assert.deepEqual([own.state.state, own.from, own.terms.commands], ['needed', 'xdevAi.sdlc.repositoryVerifyCommands["api"]', ['pytest']]);
  // A workspace list for another repository leaves the user's verify commands of this one the person's own.
  assert.equal(list('checks', { repo: 'web', settings: { verifyCommands: ['npm test'], repositoryVerifyCommands: { api: ['pytest'] } }, workspace: { repositoryVerifyCommands: { api: ['pytest'] } } }).state.state, 'own');
  // A user list of its own stands next to workspace verify commands, and a folder's own settings count as the workspace.
  assert.equal(list('checks', { repo: 'api', settings: { verifyCommands: ['npm test'], repositoryVerifyCommands: { api: ['pytest'] } }, workspace: { verifyCommands: ['npm test'] } }).state.state, 'own');
  assert.equal(list('checks', { settings: { verifyCommands: ['npm test'] }, workspace: {}, folder: { verifyCommands: ['npm test'] } }).state.state, 'needed');
  // No command, or an untrusted workspace: no state, as nothing runs.
  assert.equal(list('checks', {}), undefined);
  assert.equal(list('checks', { settings: { repositoryVerifyCommands: { '.': [] }, verifyCommands: ['npm test'] } }), undefined);
  assert.equal(list('checks', { settings: { verifyCommands: ['npm test'] }, trusted: false }), undefined);
});

test('while the verify commands are empty, the allowed commands that look like checks are the checks: a new one of that kind asks again, another command does not', () => {
  const allowed = ['git log', 'npm test'];
  const first = list('checks', { settings: { workerAllowedCommands: allowed } });
  assert.deepEqual([first.state.state, first.source, first.from, first.terms.commands], ['needed', 'allowed', 'xdevAi.squad.workerAllowedCommands', ['npm test']]);
  const kept = keptList('checks', '.', first.terms);
  assert.equal(list('checks', { settings: { workerAllowedCommands: allowed }, kept }).state.state, 'agreed');
  assert.equal(list('checks', { settings: { workerAllowedCommands: [...allowed, 'npm run dev'] }, kept }).state.state, 'agreed', 'not a check');
  assert.deepEqual(list('checks', { settings: { workerAllowedCommands: [...allowed, 'npm run lint'] }, kept }).state, { state: 'changed', changed: ['commands'] });
  // The user's allowed commands with an empty verify list in the workspace: the workspace chose them, so they ask.
  assert.equal(list('checks', { settings: { workerAllowedCommands: allowed }, workspace: { verifyCommands: [] } }).state.state, 'needed');
  assert.equal(list('checks', { settings: { workerAllowedCommands: allowed }, workspace: {} }).state.state, 'own');
  // Once the verify commands are set, they are the checks, and the allowed commands of the workspace decide nothing.
  assert.equal(list('checks', { settings: { workerAllowedCommands: allowed, verifyCommands: ['npm test'] }, workspace: { workerAllowedCommands: allowed } }).state.state, 'own');
});

test('a workspace key that holds no list still decides: VS Code joins the user and the workspace key by key, so it replaces the person\'s list of that key', () => {
  const defaults = ['npm test', 'npm run build', 'npm run lint'];
  for (const odd of [null, 'x', {}]) {
    const named = JSON.stringify(odd);
    // The person's own: no checks in the workspace folder. The workspace file's key replaces that list, and the
    // allowed commands by default become the checks: the workspace decided them.
    const checks = list('checks', { settings: { repositoryVerifyCommands: { '.': odd }, workerAllowedCommands: defaults }, workspace: { repositoryVerifyCommands: { '.': odd } } });
    assert.deepEqual([checks.source, checks.terms.commands, checks.state.state], ['allowed', defaults, 'needed'], named);
    // In a folder's own settings too, and under a key written with a trailing slash.
    assert.equal(list('checks', { settings: { repositoryVerifyCommands: { './': odd }, workerAllowedCommands: defaults }, workspace: {}, folder: { repositoryVerifyCommands: { './': odd } } }).state.state, 'needed', named);
    // The repository's own allowed commands, in a folder after the first.
    assert.equal(list('checks', { repo: 'docs', settings: { repositoryAllowedCommands: { docs: ['make lint'] } }, workspace: { repositoryAllowedCommands: { 'docs\\': odd } }, otherLabels: ['docs'] }).state.state, 'needed', named);
    // The set-up: a key "*" that holds no list makes the person's list of the repository run in place of their list for all.
    const setup = list('setup', { repo: 'api', settings: { worktreeSetupCommands: { '*': odd, api: ['uv sync'] } }, workspace: { worktreeSetupCommands: { '*': odd } } });
    assert.deepEqual([setup.from, setup.state.state], ['xdevAi.squad.worktreeSetupCommands["api"]', 'needed'], named);
    assert.equal(list('setup', { repo: 'services/api', settings: { worktreeSetupCommands: { api: ['uv sync'] } }, workspace: { worktreeSetupCommands: { 'services/api/': odd } } }).state.state, 'needed', named);
  }
  // A value that is not an object replaces every list of the person; an empty object replaces none.
  for (const whole of [null, 'x', []]) {
    assert.equal(list('checks', { settings: { repositoryVerifyCommands: whole, workerAllowedCommands: defaults }, workspace: { repositoryVerifyCommands: whole } }).state.state, 'needed', JSON.stringify(whole));
    assert.equal(list('setup', { repo: 'api', settings: { worktreeSetupCommands: { api: ['uv sync'] } }, workspace: { worktreeSetupCommands: whole } }).state.state, 'needed', JSON.stringify(whole));
  }
  assert.equal(list('checks', { settings: { workerAllowedCommands: defaults }, workspace: { repositoryVerifyCommands: {} } }).state.state, 'own');
  assert.equal(list('setup', { repo: 'api', settings: { worktreeSetupCommands: { api: ['uv sync'] } }, workspace: { worktreeSetupCommands: {} } }).state.state, 'own');
  // A key of another repository decides nothing.
  assert.equal(list('checks', { settings: { workerAllowedCommands: defaults }, workspace: { repositoryVerifyCommands: { web: null } } }).state.state, 'own');
  assert.equal(list('setup', { repo: 'api', settings: { worktreeSetupCommands: { api: ['uv sync'] } }, workspace: { worktreeSetupCommands: { web: null } } }).state.state, 'own');
});

test('a folder after the first without its own list gets the verify commands, and is agreed to on its own, in its own folder', () => {
  const settings = { verifyCommands: ['make check'], repositoryVerifyCommands: { '.': ['npm test'] } };
  const docs = process.platform === 'win32' ? 'C:\\work\\docs' : '/work/docs';
  const first = list('checks', { settings, otherLabels: ['docs'] });
  const other = list('checks', { repo: 'docs', settings, otherLabels: ['docs'], at: docs });
  assert.deepEqual([first.terms.commands, first.from], [['npm test'], 'xdevAi.sdlc.repositoryVerifyCommands["."]']);
  assert.deepEqual([other.terms.commands, other.from, other.state.state], [['make check'], 'xdevAi.sdlc.verifyCommands', 'needed']);
  // Agreeing to the first folder's checks agrees to nothing of the other; the same commands in another folder ask again.
  assert.equal(list('checks', { repo: 'docs', settings, otherLabels: ['docs'], at: docs, kept: keptList('checks', '.', first.terms) }).state.state, 'needed');
  assert.deepEqual(list('checks', { repo: 'docs', settings, otherLabels: ['docs'], at: docs, kept: keptList('checks', 'docs', { ...other.terms, root }) }).state, { state: 'changed', changed: ['folder'] });
  // Without a verify list, it falls back to its own allowed commands only.
  const fallback = list('checks', { repo: 'docs', settings: { workerAllowedCommands: ['npm test'], repositoryAllowedCommands: { docs: ['make lint'] } }, otherLabels: ['docs'] });
  assert.deepEqual([fallback.terms.commands, fallback.from], [['make lint'], 'xdevAi.squad.repositoryAllowedCommands["docs"]']);
});

test('the worktree set-up commands are one list for every repository or a list per repository; each is agreed to as it runs, in its order', () => {
  assert.deepEqual(setupLists([{ cwd: 'api', command: 'uv sync' }]), { '*': [{ cwd: 'api', command: 'uv sync' }] });
  assert.deepEqual(setupLists({ 'services/api/': ['uv sync'], ' ': ['x'], web: 'npm ci' }), { 'services/api': ['uv sync'] });
  assert.deepEqual(setupCommandsOf({ api: ['uv sync', '*'] }, 'services/api'), ['uv sync'], 'by folder name, never "*"');
  assert.equal(setupCommandsOf(Array.from({ length: 14 }, (_, index) => `make s${index}`), 'api').length, 12);
  const one = list('setup', { repo: 'api', settings: { worktreeSetupCommands: [{ cwd: 'api', command: 'uv sync' }, 'npm ci'] } });
  assert.deepEqual([one.state.state, one.from, one.terms.commands], ['needed', 'xdevAi.squad.worktreeSetupCommands', ['cd api && uv sync', 'npm ci']]);
  const each = list('setup', { repo: 'api', settings: { worktreeSetupCommands: { api: ['uv sync'] } } });
  assert.equal(each.from, 'xdevAi.squad.worktreeSetupCommands["api"]');
  // The user's list, next to a workspace list for another repository, is the person's own.
  assert.equal(list('setup', { repo: 'api', settings: { worktreeSetupCommands: { api: ['uv sync'], web: ['npm ci'] } }, workspace: { worktreeSetupCommands: { web: ['npm ci'] } } }).state.state, 'own');
  // The order is part of it; the case of a Windows drive letter is not.
  const kept = keptList('setup', 'api', one.terms);
  assert.deepEqual(list('setup', { repo: 'api', settings: { worktreeSetupCommands: ['npm ci', { cwd: 'api', command: 'uv sync' }] }, kept }).state, { state: 'changed', changed: ['commands'] });
  assert.deepEqual(listChanges({ root: 'C:\\work\\app', commands: ['a'] }, { root: 'c:\\WORK\\app', commands: ['a'] }, 'win32'), []);
  assert.deepEqual(storedLists({ 'xdevAi.squad.worktreeSetupCommands': { api: { root, commands: ['a', 1] }, web: { root, commands: ['b'] } } }, 'setup'), { web: { root, commands: ['b'] } });
  assert.deepEqual(agreementFacts({ state: 'changed', changed: ['commands'] }, 'setup'), { setupAgreement: 'changed', setupChanged: ['commands'] });
  assert.deepEqual(agreementFacts({ state: 'needed' }, 'checks'), { checksAgreement: 'needed' });
});

test('the question of a list shows every command whole, on its own line in its order, with the agreed ones under them when they changed', () => {
  const long = `node ${'scripts/'.repeat(18)}start12.cjs`;
  const terms = { root, commands: [long, 'npm run lint'] };
  const first = listAgreementText('checks', 'services/api', terms, undefined, 'xdevAi.sdlc.verifyCommands in the workspace settings (.vscode/settings.json)');
  assert.equal(first.title, 'Let xDev AI run the check commands of “services/api”?');
  assert.ok(first.detail.includes(`folder: ${root}\nrun:    ${long}\n        npm run lint\n\n`), first.detail);
  assert.match(first.detail, /^They come from xdevAi\.sdlc\.verifyCommands in the workspace settings \(\.vscode\/settings\.json\), which the repository can carry\./);
  assert.doesNotMatch(first.detail, /was:|…/);
  const changed = listAgreementText('setup', '.', terms, { root, commands: ['npm ci'] }, 'xdevAi.squad.worktreeSetupCommands in the workspace settings (.vscode/settings.json)');
  assert.equal(changed.title, 'Let xDev AI run the worktree set-up commands of the workspace folder?');
  assert.ok(changed.detail.includes(`run:    ${long}\n        npm run lint\n  was:  npm ci\n\n`), changed.detail);
  assert.match(changed.detail, /once in each new worktree of a run, before its first worker, and again without a question until they change\.$/);
});

test('xdev_settings_set agrees to what the written value gives each repository, and shows a list whole only when no line of it is cut', () => {
  const settings = settingsOf({ repositoryVerifyCommands: { api: ['pytest'] } });
  assert.deepEqual(writtenList('xdevAi.sdlc.verifyCommands', ['npm test'], '.', settings, []), ['npm test']);
  assert.deepEqual(writtenList('xdevAi.sdlc.verifyCommands', ['npm test'], 'api', settings, []), [], 'its own list supplies api');
  assert.deepEqual(writtenList('xdevAi.sdlc.verifyCommands', [], '.', settingsOf({ workerAllowedCommands: ['npm test'] }), []), [], 'an empty list supplies nothing');
  assert.deepEqual(writtenList('xdevAi.sdlc.repositoryVerifyCommands', { web: ['npm test'] }, 'web', settings, []), ['npm test']);
  assert.deepEqual(writtenList('xdevAi.squad.worktreeSetupCommands', { api: ['uv sync'] }, 'api', settings, []), ['uv sync']);
  assert.deepEqual(writtenList('xdevAi.squad.workerAllowedCommands', ['npm test'], '.', settings, []), []);
  assert.equal(listShownWhole(['npm test', { cwd: 'api', command: 'pytest' }]), true);
  assert.equal(listShownWhole([`make ${'x'.repeat(295)}`]), false);
  assert.equal(listShownWhole({ api: ['pytest'], [`k${'k'.repeat(250)}`]: ['x'] }), false);
  assert.equal(listShownWhole(null), false);
});
