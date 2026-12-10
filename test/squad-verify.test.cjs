const assert = require('node:assert/strict');
const { test } = require('node:test');
const { allowedFor, inOtherFolder, listFor, repositoryLists, verifyFor, verifyPlanFor } = require('../dist/squad-verify.js');

const verify = (own, workspace, allowed = []) => verifyFor({ own, workspace, allowed });

test('a workspace with one folder keeps the workspace list, else the allowed commands that look like checks', () => {
  assert.deepEqual(verify(undefined, ['npm test']), { commands: ['npm test'], source: 'workspace' });
  assert.deepEqual(verify(undefined, [], ['git log', 'npm run lint', 'npm start']), { commands: ['npm run lint'], source: 'allowed' });
  assert.deepEqual(verify(undefined, [], []), { commands: [], source: 'none' });
  assert.deepEqual(verify(undefined, ['*', 'npm test']).commands, ['npm test'], 'never "*"');
});

test('the own list of a repository replaces the workspace list', () => {
  assert.deepEqual(verify(['pytest'], ['npm test'], ['npm run lint']), { commands: ['pytest'], source: 'own' });
  assert.deepEqual(verify([{ cwd: 'api', command: 'dotnet test' }], ['npm test']).commands, ['cd api && dotnet test']);
});

test('an empty own list means the repository has no checks, with no fallback', () => {
  assert.deepEqual(verify([], ['npm test'], ['npm run lint']), { commands: [], source: 'own' });
});

test('an own list that holds only unusable commands is ignored, with the reasons, and is not read as "no checks"', () => {
  const result = verify(['npm test && npm run lint'], ['npm test']);
  assert.equal(result.source, 'workspace');
  assert.deepEqual(result.commands, ['npm test']);
  assert.equal(result.ignored.length, 1);
  assert.equal(result.ignored[0].entry, 'npm test && npm run lint');
  assert.match(result.ignored[0].reason, /chained commands/);
  assert.deepEqual(verify(['a | b', '*'], [], ['npm run lint']).source, 'allowed');
  assert.deepEqual(verify(['*'], []).ignored.map(item => item.entry), ['*'], '"*" is not a check');
  assert.deepEqual(verify(['a | b'], []), { commands: [], source: 'none', ignored: verify(['a | b'], []).ignored });
});

test('an own list with one unusable entry among good ones is ignored as a whole', () => {
  const result = verify(['pytest', 'ruff check . | tee log', 7], ['npm test']);
  assert.deepEqual(result.commands, ['npm test']);
  assert.equal(result.source, 'workspace');
  assert.deepEqual(result.ignored.map(item => item.entry), ['ruff check . | tee log', '7']);
});

test('an own list with an entry without a command is ignored', () => {
  const result = verify([{ command: 5 }], ['npm test']);
  assert.equal(result.source, 'workspace');
  assert.match(result.ignored[0].reason, /no "command"/);
  assert.equal(verify([null], ['npm test']).source, 'workspace');
});

test('the lists are found by path, by folder name, and by "." for the first folder', () => {
  const found = repositoryLists({ 'services/api/': ['a'], web: ['b'], '.': ['c'], ' ': ['x'], broken: 'npm test' });
  assert.deepEqual(Object.keys(found).sort(), ['.', 'services/api', 'web']);
  assert.deepEqual(listFor(found, 'services/api'), ['a']);
  assert.deepEqual(listFor(found, 'apps/web'), ['b'], 'by the folder name');
  assert.deepEqual(listFor(found, 'web'), ['b']);
  assert.deepEqual(listFor(found, undefined), ['c']);
  assert.deepEqual(listFor(found, '.'), ['c']);
  assert.equal(listFor(found, 'other'), undefined);
  assert.equal(listFor(found, 'constructor'), undefined);
});

test('a backslash in a key or in a repository reads as a slash, for both settings', () => {
  const found = repositoryLists({ 'services\\api': ['a'] });
  assert.deepEqual(Object.keys(found), ['services/api']);
  assert.deepEqual(listFor(found, 'services\\api'), ['a']);
  assert.deepEqual(allowedFor(['git log'], { 'services\\api': ['npm test'] }, 'services/api'), ['git log', 'npm test']);
});

test('a setting that is not an object gives no lists', () => {
  for (const value of [undefined, null, 'npm test', ['npm test'], 5]) assert.deepEqual(repositoryLists(value), {});
});

test('a repository is in another folder when its first part is the label of a folder after the first', () => {
  assert.equal(inOtherFolder(undefined, ['b']), false);
  assert.equal(inOtherFolder('.', ['b']), false);
  assert.equal(inOtherFolder('api', ['b']), false);
  assert.equal(inOtherFolder('b', ['b']), true);
  assert.equal(inOtherFolder('b/api', ['b']), true);
  assert.equal(inOtherFolder('b\\api', ['b']), true);
});

/** The settings of the three-folder workspace: ai-studio is the first folder, then vscode-ai-sdlc and the knowledge base. */
const threeFolders = (extra = {}) => ({
  trusted: true, otherLabels: ['vscode-ai-sdlc', 'ai-sdlc-knowledge-base'],
  verifyCommands: [], repositoryVerifyCommands: {},
  workerAllowedCommands: ['git log', 'make test'],
  repositoryAllowedCommands: { 'vscode-ai-sdlc': ['npm test', 'npm run build', 'node --test'] },
  ...extra
});

test('an untrusted workspace has no checks', () => {
  const plan = verifyPlanFor({ ...threeFolders({ verifyCommands: ['npm test'], repositoryVerifyCommands: { '.': ['pytest'] } }), trusted: false, repo: '.' });
  assert.deepEqual(plan, { commands: [], source: 'none', shared: false });
});

test('the first folder as undefined and as "." has the same checks', () => {
  for (const settings of [
    threeFolders(),
    threeFolders({ verifyCommands: ['npm test'] }),
    threeFolders({ repositoryVerifyCommands: { '.': ['pytest -q'] } }),
    threeFolders({ workerAllowedCommands: ['git log'], repositoryAllowedCommands: { '.': ['npm run lint'] } })
  ]) {
    assert.deepEqual(verifyPlanFor({ ...settings, repo: undefined }), verifyPlanFor({ ...settings, repo: '.' }));
  }
  // The allowed commands of the first folder are read through "." for its checks too.
  assert.deepEqual(verifyPlanFor({ ...threeFolders({ workerAllowedCommands: [], repositoryAllowedCommands: { '.': ['npm run lint'] } }), repo: undefined }).commands, ['npm run lint']);
});

test('a one-folder workspace uses the workspace list, else the allowed commands that look like checks', () => {
  const one = { trusted: true, otherLabels: [], repo: '.', repositoryVerifyCommands: {}, repositoryAllowedCommands: {}, workerAllowedCommands: ['git log', 'npm test'], verifyCommands: [] };
  assert.deepEqual(verifyPlanFor(one), { commands: ['npm test'], source: 'allowed', shared: false });
  assert.deepEqual(verifyPlanFor({ ...one, verifyCommands: ['npm run lint'] }), { commands: ['npm run lint'], source: 'workspace', shared: false });
});

test('the three-folder workspace: each folder gets its own checks and none of the first folder\'s', () => {
  const settings = threeFolders();
  const first = verifyPlanFor({ ...settings, repo: '.' });
  const second = verifyPlanFor({ ...settings, repo: 'vscode-ai-sdlc' });
  const third = verifyPlanFor({ ...settings, repo: 'ai-sdlc-knowledge-base' });
  assert.deepEqual(first.commands, ['make test'], 'the first folder keeps the workspace allowed commands');
  assert.deepEqual(second.commands, ['npm test', 'npm run build', 'node --test']);
  assert.equal(second.source, 'allowed');
  assert.deepEqual(third, { commands: [], source: 'none', shared: false });
});

test('a folder after the first without an own list uses the workspace list when it is set, and says it is shared', () => {
  const plan = verifyPlanFor({ ...threeFolders({ verifyCommands: ['make check'] }), repo: 'ai-sdlc-knowledge-base' });
  assert.deepEqual(plan, { commands: ['make check'], source: 'workspace', shared: true });
});

test('a folder after the first with its own list does not use the workspace list, and an empty list gives no checks', () => {
  const settings = threeFolders({ verifyCommands: ['make check'], repositoryVerifyCommands: { 'vscode-ai-sdlc': ['npm test'], 'ai-sdlc-knowledge-base': [] } });
  assert.deepEqual(verifyPlanFor({ ...settings, repo: 'vscode-ai-sdlc' }), { commands: ['npm test'], source: 'own', shared: false });
  assert.deepEqual(verifyPlanFor({ ...settings, repo: 'ai-sdlc-knowledge-base' }), { commands: [], source: 'own', shared: false });
  assert.deepEqual(verifyPlanFor({ ...settings, repo: '.' }).commands, ['make check']);
});

test('a repository in the first folder named like a folder after it is told apart by its path', () => {
  // "vscode-ai-sdlc/api" is below the second folder; "services/api" is below the first and keeps the workspace allowed commands.
  const settings = threeFolders({ workerAllowedCommands: ['make test'] });
  assert.deepEqual(verifyPlanFor({ ...settings, repo: 'services/api' }).commands, ['make test']);
  assert.deepEqual(verifyPlanFor({ ...settings, repo: 'ai-sdlc-knowledge-base/docs' }).commands, []);
});

test('the new setting is declared like the allowed commands of a repository and is not locked for MCP clients', t => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? { window: {} } : originalLoad.call(this, name, ...args);
  });
  const properties = require('../package.json').contributes.configuration.properties;
  const own = properties['xdevAi.sdlc.repositoryVerifyCommands'];
  const reference = properties['xdevAi.squad.repositoryAllowedCommands'];
  assert.equal(own.type, 'object');
  assert.deepEqual(own.additionalProperties, reference.additionalProperties);
  assert.deepEqual(own.default, {});
  assert.match(own.markdownDescription, /replaces/);
  assert.match(own.markdownDescription, /not checked/);
  assert.match(own.markdownDescription, /first folder/);
  const { checkSettingValue } = require('../dist/mcp.js');
  assert.deepEqual(checkSettingValue(properties, 'xdevAi.sdlc.repositoryVerifyCommands', { web: ['npm test'] }), { web: ['npm test'] });
});
