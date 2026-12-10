const assert = require('node:assert/strict');
const { test } = require('node:test');
const { envNameProblem, expandRunId, readService, serviceEntry, shortRunId, waitReady } = require('../dist/squad-services.js');

const runId = 'ABCDEF12-3456-7890-abcd-ef1234567890';

test('${runId} is the first 8 characters of the run id in lower case, and nothing else is expanded', () => {
  assert.equal(shortRunId(runId), 'abcdef12');
  assert.equal(expandRunId('createdb app_${runId} && ${runId}', runId), 'createdb app_abcdef12 && abcdef12');
  assert.equal(expandRunId('${HOME} ${runid} $runId ${ runId }', runId), '${HOME} ${runid} $runId ${ runId }');
});

test('a service is read by the repository path or folder name, with "." for the workspace folder', () => {
  const setting = { 'services/api/': { start: 'docker compose up -d db' }, web: { start: 'npm run db' }, '.': { start: 'make db' } };
  assert.equal(serviceEntry(setting, 'services/api').key, 'services/api');
  assert.equal(serviceEntry(setting, 'other/api'), undefined);
  assert.equal(readService(setting, 'services/api', runId).service.start, 'docker compose up -d db');
  assert.equal(readService(setting, 'apps/web', runId).service.start, 'npm run db');
  assert.equal(readService(setting, '.', runId).service.start, 'make db');
  assert.deepEqual(readService(setting, 'docs', runId), {}, 'a repository without an entry has no service');
  assert.deepEqual(readService(undefined, 'web', runId), {});
  assert.deepEqual(readService([], 'web', runId), {});
});

test('a full entry gets the defaults, ${runId} in every command and value, and the ready limit', () => {
  const { service, problem } = readService({
    api: {
      start: 'docker compose up -d db-${runId}', ready: 'docker compose exec db-${runId} pg_isready', stop: 'docker compose rm -sf db-${runId}',
      env: { DATABASE_URL: 'postgres://db/app_${runId}', PLAIN: 'x' }
    }
  }, 'api', runId);
  assert.equal(problem, undefined);
  assert.deepEqual(service, {
    start: 'docker compose up -d db-abcdef12', ready: 'docker compose exec db-abcdef12 pg_isready', stop: 'docker compose rm -sf db-abcdef12',
    env: { DATABASE_URL: 'postgres://db/app_abcdef12', PLAIN: 'x' }, readySeconds: 60
  });
  assert.equal(readService({ api: { start: 'x', readySeconds: 600 } }, 'api', runId).service.readySeconds, 600);
  assert.match(readService({ api: { start: 'x', readySeconds: 601 } }, 'api', runId).problem, /readySeconds/);
  assert.match(readService({ api: { start: 'x', readySeconds: 0 } }, 'api', runId).problem, /readySeconds/);
  assert.match(readService({ api: { start: 'x', readySeconds: '9' } }, 'api', runId).problem, /readySeconds/);
});

test('names that would hand a worker another identity or path are refused, and the whole service is left unused', () => {
  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'PATH', 'Path', 'HOME', 'USERPROFILE', 'NODE_OPTIONS']) {
    assert.ok(envNameProblem(name), `${name} is refused`);
    const read = readService({ api: { start: 'make db', env: { OK: '1', [name]: 'x' } } }, 'api', runId);
    assert.equal(read.service, undefined);
    assert.match(read.problem, new RegExp(`xdevAi\\.squad\\.services\\["api"\\] is not used: .*${name}`, 'i'));
  }
  assert.equal(envNameProblem('DATABASE_URL'), undefined);
  assert.match(envNameProblem('1ABC'), /not a variable name/);
  assert.match(envNameProblem('A-B'), /not a variable name/);
  assert.match(readService({ api: { start: 'x', env: { A: 5 } } }, 'api', runId).problem, /value of "A"/);
  assert.match(readService({ api: { start: 'x', env: ['A'] } }, 'api', runId).problem, /"env" must be an object/);
});

test('commands follow the allowed-command rules, and a malformed entry is left unused with a reason', () => {
  const problem = setting => readService({ api: setting }, 'api', runId).problem;
  assert.match(problem({ start: 'docker compose up -d && make' }), /"start".*Pipes, redirects, and chained commands/);
  assert.match(problem({ start: 'make', ready: 'psql | grep 1' }), /"ready"/);
  assert.match(problem({ start: 'make', stop: 'rm "x"' }), /"stop".*Quotes/);
  assert.match(problem({ start: '*' }), /not a command/);
  assert.match(problem({ start: 'x'.repeat(200) }), /160 characters/);
  assert.match(problem({ start: 7 }), /"start" must be a command written as text/);
  assert.match(problem({ ready: 'make' }), /no "start"/);
  assert.match(problem({ start: 'make', color: 'red' }), /Unknown field "color"/);
  assert.match(problem('make db'), /must be an object/);
  assert.equal(problem({ start: 'cd api && docker compose up -d db' }), undefined, 'a folder command is a command');
});

test('the ready command runs again every 2 seconds until it exits 0, with an injected clock', async () => {
  let clock = 0;
  const waits = [];
  const answers = [1, 1, 0];
  const result = await waitReady(async () => ({ code: answers.shift(), output: 'x', ms: 1 }), {
    timeoutMs: 60_000, now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; }
  });
  assert.equal(result.ok, true);
  assert.equal(result.tries, 3);
  assert.deepEqual(waits, [2_000, 2_000]);
});

test('a ready command that never passes gives up when readySeconds have passed, with its last output', async () => {
  let clock = 0;
  let calls = 0;
  const result = await waitReady(async () => ({ code: 1, output: `try ${++calls}`, ms: 1 }), {
    timeoutMs: 10_000, now: () => clock, sleep: async ms => { clock += ms; }
  });
  assert.equal(result.ok, false);
  assert.equal(result.tries, 6, 'one try at 0, 2, 4, 6, 8 and 10 seconds');
  assert.equal(result.last.output, 'try 6');
  const aborted = new AbortController();
  aborted.abort(new Error('Stopped.'));
  await assert.rejects(waitReady(async () => ({ code: 1, output: '', ms: 1 }), { timeoutMs: 10_000, signal: aborted.signal }), /Stopped/);
});
