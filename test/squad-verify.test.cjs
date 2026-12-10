const assert = require('node:assert/strict');
const { test } = require('node:test');
const { inOtherFolder, listFor, repositoryLists, verifyFor } = require('../dist/squad-verify.js');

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

test('a list that holds non-commands is ignored and the workspace behaviour stays', () => {
  assert.deepEqual(verify(['pytest', 7], ['npm test']), { commands: ['npm test'], source: 'workspace' });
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
  const { checkSettingValue } = require('../dist/mcp.js');
  assert.deepEqual(checkSettingValue(properties, 'xdevAi.sdlc.repositoryVerifyCommands', { web: ['npm test'] }), { web: ['npm test'] });
});
