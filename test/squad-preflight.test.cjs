const assert = require('node:assert/strict');
const test = require('node:test');
const { preflight } = require('../dist/squad-preflight.js');

const repo = (extra = {}) => ({ verify: ['npm test'], allowed: ['npm test', 'npm run build'], ...extra });
const codes = findings => findings.map(finding => finding.code);
const quoted = finding => finding.text.match(/`([^`]+)`/)[1];

test('a healthy setup has no finding', () => {
  assert.deepEqual(preflight({
    tasks: [{ role: 'Implement', repo: '.', account: 'a', task: 1 }, { role: 'Review', repo: '.', account: 'b', task: 2 }],
    repos: { '.': repo() }, shell: { stuck: false }
  }), []);
});

test('a worker shell that could not start is a stop', () => {
  const [finding, ...rest] = preflight({ tasks: [{ role: 'Implement', repo: '.' }], repos: { '.': repo() }, shell: { stuck: true, repo: '.' } });
  assert.equal(finding.level, 'stop');
  assert.equal(finding.code, 'shell');
  assert.match(finding.text, /Git Bash/);
  assert.deepEqual(rest, []);
});

test('each dropped entry is one warning with its reason and setting, once for a setting shared by repositories', () => {
  const shared = { entry: 'rm -rf /', reason: 'Only letters are allowed.', setting: 'workerAllowedCommands' };
  const own = { entry: '{"x":1}', reason: 'Give a command.', setting: 'repositoryAllowedCommands["api"]' };
  const findings = preflight({
    tasks: [{ role: 'Implement', repo: 'api' }, { role: 'Tests', repo: 'web' }],
    repos: { api: repo({ dropped: [shared, own] }), web: repo({ dropped: [shared] }) }
  });
  assert.deepEqual(codes(findings), ['dropped-command', 'dropped-command']);
  assert.equal(findings[0].level, 'warn');
  assert.match(findings[0].text, /xdevAi\.squad\.workerAllowedCommands.*rm -rf \/.*Only letters/);
  assert.equal(findings[0].repo, undefined);
  assert.equal(findings[1].repo, 'api');
  assert.match(findings[1].text, /repositoryAllowedCommands\["api"\]/);
});

test('a dropped entry of a repository the plan does not use is not reported', () => {
  assert.deepEqual(preflight({
    tasks: [{ role: 'Implement', repo: 'api' }],
    repos: { api: repo(), web: repo({ dropped: [{ entry: 'x', reason: 'y' }] }) }
  }), []);
});

test('a repository without a verify command is a warning naming the settings; unknown verify commands say nothing', () => {
  const [finding] = preflight({ tasks: [{ role: 'Implement', repo: 'api' }], repos: { api: repo({ verify: [] }) } });
  assert.equal(finding.code, 'no-verify');
  assert.equal(finding.level, 'warn');
  assert.equal(finding.repo, 'api');
  assert.match(finding.text, /xdevAi\.sdlc\.verifyCommands.*xdevAi\.sdlc\.repositoryVerifyCommands/);
  assert.deepEqual(preflight({ tasks: [{ role: 'Implement', repo: 'api' }], repos: { api: { allowed: [] } } }), []);
});

test('Review on the account of Implement is a warning on the Review task; the pool choosing says nothing', () => {
  const tasks = [{ role: 'Implement', repo: '.', account: 'a', task: 1 }, { role: 'Review', repo: '.', account: 'a', task: 2 }];
  const [finding] = preflight({ tasks, repos: { '.': repo() } });
  assert.equal(finding.code, 'same-account');
  assert.equal(finding.task, 2);
  assert.deepEqual(preflight({ tasks: tasks.map(task => ({ ...task, account: undefined })), repos: { '.': repo() } }), []);
});

test('a service that was refused is a warning with its reason', () => {
  const [finding] = preflight({
    tasks: [{ role: 'Tests', repo: 'api' }],
    repos: { api: repo({ service: 'xdevAi.squad.services["api"] is not used: The entry has no "start" command.' }) }
  });
  assert.equal(finding.code, 'service');
  assert.equal(finding.repo, 'api');
  assert.match(finding.text, /no "start" command/);
});

test('a brief that names a command that is not allowed is a warning; allowed commands and their arguments are not', () => {
  const brief = 'Run `npm test -- --grep a` and `npm run build`, then `cd api && npm run deploy`. Edit `src/a.ts` and `renderPlan` and `git status`.';
  const findings = preflight({ tasks: [{ role: 'Implement', repo: '.', brief, task: 1 }], repos: { '.': repo() } });
  assert.deepEqual(codes(findings), ['command-not-allowed']);
  assert.equal(findings[0].task, 1);
  assert.equal(quoted(findings[0]), 'npm run deploy');
  assert.match(findings[0].text, /workerAllowedCommands/);
});

test('an allowed command of a folder is matched by the command itself, and the first word of an allowed command counts as a command', () => {
  const found = preflight({
    tasks: [{ role: 'Implement', repo: '.', brief: 'Use `uv run pytest -q` and `uv sync`.', task: 1 }],
    repos: { '.': { verify: ['x'], allowed: ['cd api && uv run pytest'] } }
  });
  assert.deepEqual(found.map(quoted), ['uv sync']);
});

test('"*" as allowed commands silences command-not-allowed; Review and unknown allowed commands are not read', () => {
  const brief = 'Run `docker compose up`.';
  assert.deepEqual(preflight({ tasks: [{ role: 'Implement', repo: '.', brief }], repos: { '.': repo({ allowed: ['*'] }) } }), []);
  assert.deepEqual(preflight({ tasks: [{ role: 'Review', repo: '.', brief }], repos: { '.': repo() } }), []);
  assert.deepEqual(preflight({ tasks: [{ role: 'Implement', repo: '.', brief }], repos: { '.': { verify: ['x'] } } }), []);
});

test('text in backticks that is not a command gives nothing', () => {
  const brief = 'Change `src/app.ts`, the `Plan` type, `README.md`, `a && b` and `` and `npmish`.';
  assert.deepEqual(preflight({ tasks: [{ role: 'Implement', repo: '.', brief }], repos: { '.': repo() } }), []);
});

test('several findings come together with the stop first', () => {
  const findings = preflight({
    tasks: [{ role: 'Implement', repo: '.', account: 'a', brief: 'Run `make all`.', task: 1 }, { role: 'Review', repo: '.', account: 'a', task: 2 }],
    repos: { '.': repo({ verify: [], service: 'xdevAi.squad.services["."] is not used: bad.' }) },
    shell: { stuck: true, repo: '.' }
  });
  assert.deepEqual(codes(findings), ['shell', 'no-verify', 'service', 'same-account', 'command-not-allowed']);
  assert.deepEqual(findings.map(item => item.level), ['stop', 'warn', 'warn', 'warn', 'warn']);
});

test('for the workspace every repository is checked, and the accounts of the roles are compared', () => {
  const findings = preflight({
    workspace: true,
    tasks: [{ role: 'Implement', account: 'a' }, { role: 'Review', account: 'a' }],
    repos: { '.': repo({ verify: [] }), web: repo({ verify: [] }) }
  });
  assert.deepEqual(codes(findings), ['no-verify', 'no-verify', 'same-account']);
});
