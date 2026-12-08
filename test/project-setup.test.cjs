// The Project tab's setup form: every field is a real setting, values are checked, commands are detected, and the
// GitLab preset holds what a GitLab project needs.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { detectCommands, gitHost, parseSetupValue, presetChanges, setupField, setupFields, setupGroups, setupPreset, showSetupValue } = require('../dist/project-setup.js');

const manifest = require('../package.json');
const properties = Object.assign({}, ...[].concat(manifest.contributes.configuration).map(section => section.properties));

test('every field is a contributed setting of the same type, with the same choices', () => {
  for (const field of setupFields) {
    const setting = properties[field.key];
    assert.ok(setting, `${field.key} is not contributed`);
    assert.ok(setupGroups.includes(field.group), field.group);
    const expected = { text: 'string', enum: 'string', list: 'array', boolean: 'boolean', number: 'number', pairs: 'object' }[field.type];
    assert.equal(setting.type, expected, field.key);
    if (field.type === 'pairs') {
      // The names are the setting's properties, and the values its choices when it has any.
      assert.deepEqual(Object.keys(setting.properties), [...field.options], field.key);
      for (const property of Object.values(setting.properties)) assert.deepEqual(property.enum, field.values ? [...field.values] : undefined, field.key);
    } else if (field.options) assert.deepEqual(setting.enum, [...field.options], field.key);
  }
  assert.equal(new Set(setupFields.map(field => field.key)).size, setupFields.length);
});

test('values from the form are checked and normalised before they are saved', () => {
  const field = key => setupField(key);
  assert.deepEqual(parseSetupValue(field('xdevAi.sdlc.verifyCommands'), ' npm run lint \n\nnpm test\nnpm test\n'), ['npm run lint', 'npm test']);
  assert.equal(parseSetupValue(field('xdevAi.squad.team.syncSeconds'), '30'), 30);
  assert.throws(() => parseSetupValue(field('xdevAi.squad.team.syncSeconds'), '5'), /from 15 to 3600/);
  assert.throws(() => parseSetupValue(field('xdevAi.squad.team.syncSeconds'), ''), /enter a number/);
  assert.throws(() => parseSetupValue(field('xdevAi.squad.mergeRequests'), 'github'), /auto, gitlab, push/);
  assert.throws(() => parseSetupValue(field('xdevAi.squad.team.enabled'), 'yes'), /on or off/);
  assert.throws(() => parseSetupValue(field('xdevAi.squad.team.branch'), '../main'), /letters/);
  assert.throws(() => parseSetupValue(field('xdevAi.squad.baseBranch'), 'a\nb'), /one line/);
  assert.equal(parseSetupValue(field('xdevAi.squad.baseBranch'), ' origin/develop '), 'origin/develop');
  assert.equal(setupField('xdevAi.squad.accountPool'), undefined, 'settings outside the form cannot be written from it');
  assert.equal(setupField({}), undefined);
});

test('build, test, and lint commands are read from the manifest the repository has', t => {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-setup-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  assert.equal(detectCommands(folder), undefined);
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ scripts: { build: 'tsc', test: 'vitest', lint: 'eslint .', 'test:unit': 'vitest unit' } }));
  assert.deepEqual(detectCommands(folder), { source: 'package.json (npm)', build: ['npm run build'], test: ['npm test', 'npm run test:unit'], lint: ['npm run lint'] });
  writeFileSync(join(folder, 'pnpm-lock.yaml'), '');
  assert.deepEqual(detectCommands(folder).test, ['pnpm test', 'pnpm test:unit']);
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
  assert.deepEqual(detectCommands(folder).test, [], 'npm init\'s placeholder test is not a check');
  writeFileSync(join(folder, 'package.json'), '{broken');
  assert.deepEqual(detectCommands(folder).build, []);

  const java = mkdtempSync(join(tmpdir(), 'xdev-setup-'));
  t.after(() => rmSync(java, { recursive: true, force: true }));
  writeFileSync(join(java, 'pom.xml'), '<project/>');
  assert.deepEqual(detectCommands(java).test, ['mvn -B test']);
  const dotnet = mkdtempSync(join(tmpdir(), 'xdev-setup-'));
  t.after(() => rmSync(dotnet, { recursive: true, force: true }));
  writeFileSync(join(dotnet, 'App.sln'), '');
  assert.equal(detectCommands(dotnet).source, '.NET solution');
  const make = mkdtempSync(join(tmpdir(), 'xdev-setup-'));
  t.after(() => rmSync(make, { recursive: true, force: true }));
  writeFileSync(join(make, 'Makefile'), 'build:\n\tcc\ntest: build\n\t./run\n');
  assert.deepEqual(detectCommands(make), { source: 'Makefile', build: ['make build'], test: ['make test'], lint: [] });
});

test('the host comes from the remote URL', () => {
  assert.equal(gitHost('git@gitlab.com:group/app.git'), 'gitlab');
  assert.equal(gitHost('https://user:token@gitlab.company.vn/group/sub/app.git'), 'gitlab');
  assert.equal(gitHost('ssh://git@gitlab.internal:2222/group/app.git'), 'gitlab');
  assert.equal(gitHost('https://github.com/acme/app.git'), 'github');
  assert.equal(gitHost('git@github.com:acme/app.git'), 'github');
  assert.equal(gitHost('https://git.company.vn/group/app.git'), 'other');
  assert.equal(gitHost(undefined), 'other');
});

test('the GitLab preset uses the detected checks, GitLab merge requests, approvals by a person, and the team board', () => {
  const preset = setupPreset('gitlab', { source: 'package.json (npm)', build: ['npm run build'], test: ['npm test'], lint: ['npm run lint'] }, 'develop');
  assert.deepEqual(preset, {
    'xdevAi.sdlc.verifyCommands': ['npm run lint', 'npm test'],
    'xdevAi.squad.workerAllowedCommands': ['npm run build', 'npm test', 'npm run lint'],
    'xdevAi.squad.baseBranch': 'origin/develop',
    'xdevAi.squad.mergeRequests': 'gitlab',
    'xdevAi.sdlc.gitlabCli': 'glab',
    'xdevAi.sdlc.issueComments': true,
    'xdevAi.sdlc.closeIssueOnMerge': true,
    'xdevAi.squad.planApproval': 'manual',
    'xdevAi.squad.approver': 'human',
    'xdevAi.squad.onUsageLimit': 'stop',
    'xdevAi.squad.team.enabled': true,
    'xdevAi.squad.team.teammateApprovals': 'ask',
    'xdevAi.squad.workerModels': { Review: 'sonnet', Tests: 'haiku' },
    'xdevAi.squad.workerEfforts': { Review: 'medium', Tests: 'low' }
  });
  for (const [key, value] of Object.entries(preset)) assert.deepEqual(parseSetupValue(setupField(key), value), value, key);
  assert.equal(setupPreset('github', undefined)['xdevAi.squad.mergeRequests'], 'auto');
  assert.equal(setupPreset('github', undefined)['xdevAi.sdlc.verifyCommands'], undefined, 'no checks are made up');
  const current = { 'xdevAi.squad.mergeRequests': 'gitlab', 'xdevAi.squad.approver': 'ai' };
  const changes = presetChanges({ 'xdevAi.squad.mergeRequests': 'gitlab', 'xdevAi.squad.approver': 'human' }, key => current[key]);
  assert.deepEqual(changes, [{ key: 'xdevAi.squad.approver', label: 'Steps approved by', from: 'ai', to: 'human' }]);
});

test('the preset makes Review and Tests cheaper, and keeps the model or effort a project already chose', () => {
  const current = { 'xdevAi.squad.workerModels': { Tests: 'sonnet', Implement: 'opus' }, 'xdevAi.squad.workerEfforts': { Tests: 'low', Review: 'medium' } };
  const preset = setupPreset('github', undefined, undefined, key => current[key]);
  assert.deepEqual(preset['xdevAi.squad.workerModels'], { Implement: 'opus', Review: 'sonnet', Tests: 'sonnet' });
  const changes = presetChanges(preset, key => current[key]).filter(change => /worker(Models|Efforts)$/.test(change.key));
  // The effort is already as recommended, in another order: no change is shown for it.
  assert.deepEqual(changes.map(change => [change.label, showSetupValue(change.from), showSetupValue(change.to)]),
    [['Model per role', 'Tests: sonnet, Implement: opus', 'Implement: opus, Review: sonnet, Tests: sonnet']]);

  // The form edits pairs as "Role: value" lines.
  const models = setupField('xdevAi.squad.workerModels');
  const efforts = setupField('xdevAi.squad.workerEfforts');
  assert.deepEqual(parseSetupValue(models, 'tests: haiku\n Review = claude-sonnet-5-5 \n'), { Review: 'claude-sonnet-5-5', Tests: 'haiku' });
  assert.deepEqual(parseSetupValue(efforts, 'Tests: LOW'), { Tests: 'low' });
  assert.deepEqual(parseSetupValue(models, ''), {});
  assert.throws(() => parseSetupValue(models, 'Deploy: haiku'), /a role from Lead, Implement, Review, Tests/);
  assert.throws(() => parseSetupValue(models, 'Tests: haiku --dangerously-skip-permissions'), /Tests needs a model name/);
  assert.throws(() => parseSetupValue(efforts, 'Tests: tiny'), /Tests needs one of low, medium, high, xhigh, max/);
  assert.equal(showSetupValue({}), 'none');
});
