const assert = require('node:assert/strict');
const { test } = require('node:test');
const { existsSync } = require('node:fs');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { commandBlock, commandLines, envNameProblem, expandRunId, limited, maskServicesSetting, maskValues, readService, serviceEntry, shortRunId, waitReady } = require('../dist/squad-services.js');
const { runCheck, stopGraceMs } = require('../dist/sdlc-check.js');
const { isBlockedName, loadEnv } = require('../dist/squad-env.js');
const { workerEnvironment } = require('../dist/squad-worker.js');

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
  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'PATH', 'HOME', 'USERPROFILE', 'NODE_OPTIONS']) {
    assert.ok(envNameProblem(name), `${name} is refused`);
    const read = readService({ api: { start: 'make db', env: { OK: '1', [name]: 'x' } } }, 'api', runId);
    assert.equal(read.service, undefined);
    assert.match(read.problem, new RegExp(`xdevAi\\.squad\\.services\\["api"\\] is not used: .*${name}`, 'i'));
  }
  // Another case of a name is the same variable on Windows only.
  assert.ok(envNameProblem('Path', 'win32'), 'Path is refused on Windows');
  assert.equal(envNameProblem('Path', 'linux'), undefined);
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
  assert.equal(result.tries, 5, 'a try at 0, 2, 4, 6 and 8 seconds; one that would get less than a second is not started');
  assert.equal(result.last.output, 'try 5', 'the failure carries the output of the last real try');
  const aborted = new AbortController();
  aborted.abort(new Error('Stopped.'));
  await assert.rejects(waitReady(async () => ({ code: 1, output: '', ms: 1 }), { timeoutMs: 10_000, signal: aborted.signal }), /Stopped/);
});

test('on Windows names of variables are compared without regard to case, elsewhere exactly', async t => {
  for (const name of ['anthropic_base_url', 'Anthropic_Auth_Token', 'claude_config_dir', 'claude_code_git_bash_path', 'openai_api_key', 'codex_home', 'path', 'Home', 'userprofile', 'node_options', 'user', 'shell']) {
    assert.ok(envNameProblem(name, 'win32'), `${name} is refused on Windows`);
    assert.ok(isBlockedName(name, 'win32') || name.toLowerCase() === 'userprofile', name);
  }
  for (const name of ['path', 'home', 'user', 'shell', 'anthropic_base_url', 'userprofile']) {
    assert.equal(envNameProblem(name, 'linux'), undefined, `${name} is another variable on Linux`);
    assert.equal(isBlockedName(name, 'darwin'), false);
  }
  for (const name of ['PATH', 'HOME', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR', 'USERPROFILE']) assert.ok(envNameProblem(name, 'linux'), `${name} is refused on Linux`);
  const base = { anthropic_base_url: 'x', Anthropic_Auth_Token: 'y', claude_config_dir: 'old', claudecode: '1', Claude_Code_Entrypoint: 'cli', ANTHROPIC_API_KEY: 'k', KEEP: '1', path: '/p' };
  const profile = { provider: 'claude', name: 'x', configDir: '/profiles/a' };
  assert.deepEqual(workerEnvironment(profile, base, 'win32'), { CLAUDE_CONFIG_DIR: '/profiles/a', KEEP: '1', path: '/p' });
  assert.deepEqual(workerEnvironment(profile, base, 'linux'), { anthropic_base_url: 'x', Anthropic_Auth_Token: 'y', claude_config_dir: 'old', claudecode: '1', Claude_Code_Entrypoint: 'cli', KEEP: '1', path: '/p', CLAUDE_CONFIG_DIR: '/profiles/a' });
  const folder = await mkdtemp(join(tmpdir(), 'xdev-env-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(join(folder, '.env'), 'ANTHROPIC_BASE_URL=x\nKEEP=1\n');
  assert.deepEqual(loadEnv([{ repo: '.', file: '.env', path: join(folder, '.env'), names: [], skipped: [] }]), { KEEP: '1' });
});

test('readySeconds below 1, above 600 or not in whole milliseconds is refused, and one try gets what is left', async () => {
  const read = seconds => readService({ api: { start: 'make', readySeconds: seconds } }, 'api', runId);
  for (const seconds of [0.001, 0.5, 601, 1.0005, NaN]) assert.match(read(seconds).problem, /readySeconds/, String(seconds));
  assert.equal(read(1.5).service.readySeconds, 1.5);
  assert.equal(read(1.001).service.readySeconds, 1.001);
  const given = [];
  let clock = 0;
  await waitReady(async remaining => { given.push(remaining); return { code: 1, output: '', ms: 1 }; }, { timeoutMs: 6_000, now: () => clock, sleep: async ms => { clock += ms; } });
  assert.deepEqual(given, [6_000, 4_000, 2_000], 'no try with a few milliseconds');
  const signal = limited(new AbortController().signal, 20);
  await new Promise(resolve => signal.signal.addEventListener('abort', resolve));
  signal.done();
});

test('the values of a service\'s variables are masked, the names kept, only where they are not part of a longer word', () => {
  const env = { DATABASE_URL: 'postgres://db/app_ab12cd34', SHORT: 'abc', PORT: '5432' };
  assert.equal(maskValues('ready at postgres://db/app_ab12cd34 on 5432 abc', env), 'ready at <DATABASE_URL> on <PORT> abc', 'a value of 3 characters is left');
  assert.equal(maskValues('x', undefined), 'x');
  assert.equal(maskValues('12 tests passed, test run, tested, mode=test', { MODE: 'test' }), '12 tests passed, <MODE> run, tested, mode=<MODE>', 'not inside a longer word');
  assert.equal(maskValues('port 54321 and _5432 and 5432_ and (5432)', { PORT: '5432' }), 'port 54321 and _5432 and 5432_ and (<PORT>)');
  assert.equal(maskValues('see abcd-efgh now', { LONG: 'abcd-efgh', PART: 'abcd' }), 'see <LONG> now', 'the longest value is replaced first');
  assert.equal(maskValues('abcd and abcd-efgh', { PART: 'abcd', LONG: 'abcd-efgh' }), '<PART> and <LONG>');
  assert.equal(maskValues('DATABASE then <DATABASE_URL>', { URL: 'postgres://u@h/db', X: 'DATABASE' }), '<X> then <DATABASE_URL>');
  const masked = maskServicesSetting({ api: { start: 'make db', env: { DATABASE_URL: 'postgres://secret' } }, web: { start: 'make' }, odd: 5 });
  assert.deepEqual(masked, { api: { start: 'make db', env: { DATABASE_URL: '<DATABASE_URL>' } }, web: { start: 'make' }, odd: 5 });
});

test('the commands of a setting are listed, each on one line, quoted and cut, with the names of the variables', () => {
  assert.deepEqual(commandLines('xdevAi.squad.services', { api: { start: 'make db', stop: 'make stop', env: { DATABASE_URL: 'x', PORT: '1' } }, '.': { start: 'x', ready: 'y' } }),
    ['"api" start: "make db"', '"api" stop: "make stop"', '"api" env: DATABASE_URL, PORT', '"." start: "x"', '"." ready: "y"']);
  assert.deepEqual(commandLines('xdevAi.sdlc.verifyCommands', ['npm test', { cwd: 'api', command: 'pytest' }]), ['"npm test"', '"cd api && pytest"']);
  assert.deepEqual(commandLines('xdevAi.sdlc.repositoryVerifyCommands', { api: ['pytest'] }), ['"api": "pytest"']);
  assert.deepEqual(commandLines('xdevAi.squad.worktreeSetupCommands', { api: [{ cwd: 'api', command: 'uv sync' }] }), ['"api": "cd api && uv sync"']);
  assert.deepEqual(commandLines('xdevAi.squad.mcpServers', { db: { command: 'npx', args: ['-y', 'pg-mcp'], env: { TOKEN: 'x' } }, web: { url: 'https://x.example/mcp' } }),
    ['"db" command: "npx -y pg-mcp"', '"db" env: TOKEN']);
  assert.deepEqual(commandLines('xdevAi.squad.approver', ['x']), []);
  // A newline or a sentence in a key or a command cannot draw a block of its own.
  const lines = commandLines('xdevAi.squad.services', { 'api\n\nxDev AI runs nothing here.': { start: 'make\nTrusted: yes' } });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('\n'));
  assert.equal(commandLines('xdevAi.sdlc.verifyCommands', ['x'.repeat(500)])[0].length, 200);
  assert.ok(commandLines('xdevAi.sdlc.verifyCommands', ['x'.repeat(500)])[0].endsWith('…'));
  // A value that is not text does not throw.
  assert.deepEqual(commandLines('xdevAi.squad.services', { api: { start: { toString: 1 }, stop: ['a'] } }), ['"api" start: (not a command)', '"api" stop: (not a command)']);
  assert.deepEqual(commandLines('xdevAi.sdlc.verifyCommands', [{ toString: 1 }, null, 7]), ['(not a command)', '(not a command)', '"7"']);
  const block = commandBlock('xdevAi.squad.services', { api: { start: 'make db' } });
  assert.equal(block.text, '"api" start: "make db"\n\nxDev AI runs these commands on this computer when a run starts.\n\n');
  assert.equal(block.tooMany, false);
  // Lines of its own, such as the folder of an entry, come after the commands and count with them.
  assert.equal(commandBlock('xdevAi.squad.services', { api: { start: 'make db' } }, ['"api" folder: /work/api']).text,
    '"api" start: "make db"\n"api" folder: /work/api\n\nxDev AI runs these commands on this computer when a run starts.\n\n');
  assert.equal(commandBlock('xdevAi.squad.services', { api: { start: 'make db' } }, Array.from({ length: 60 }, () => 'x')).tooMany, true);
  assert.equal(commandBlock('xdevAi.sdlc.verifyCommands', Array.from({ length: 61 }, (_, at) => `c${at}`)).tooMany, true, 'more lines than are shown');
  assert.equal(commandBlock('xdevAi.sdlc.verifyCommands', Array.from({ length: 20 }, () => 'x'.repeat(190))).tooMany, true, 'more text than is shown');
  assert.equal(commandBlock('xdevAi.squad.approver', 'ai').text, '');
});

// A check whose command left a process that holds its output: its own end is its result, within the grace time.
async function script(t, body) {
  const folder = await mkdtemp(join(tmpdir(), 'xdev-check-'));
  t.after(() => rm(folder, { recursive: true, force: true }).catch(() => undefined));
  await writeFile(join(folder, 'run.cjs'), body);
  return folder;
}
const holder = "const { spawn } = require('node:child_process');\nspawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { detached: true, stdio: ['ignore', 1, 2] }).unref();\n";
/** The last statement of a script that ends by itself: the marker says it has exited, whatever the load of the machine. */
const marker = "require('node:fs').writeFileSync('done.txt', 'x');\n";
const until = async (condition, what) => {
  const end = Date.now() + 15_000;
  while (!condition()) {
    assert.ok(Date.now() < end, `${what} did not happen`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

test('a command that exits while a process it left holds its output resolves with its exit code within the grace time', async t => {
  const folder = await script(t, `${holder}console.log('service started');\n${marker}`);
  const work = runCheck(folder, 'node run.cjs', new AbortController().signal, 60_000);
  await until(() => existsSync(join(folder, 'done.txt')), 'the script ending');
  const exited = Date.now();
  const result = await work;
  assert.equal(result.code, 0);
  assert.match(result.output, /service started/);
  assert.ok(Date.now() - exited < stopGraceMs + 3_000, `took ${Date.now() - exited} ms after the command ended`);
  const failing = await script(t, `${holder}console.log('no luck');\nprocess.exit(3);\n`);
  assert.equal((await runCheck(failing, 'node run.cjs', new AbortController().signal, 60_000)).code, 3);
});

test('the time limit and Stop still end a command that is running, even when it holds the output', async t => {
  const folder = await script(t, `${holder}console.log('begin');\nsetTimeout(() => {}, 20000);\n`);
  const limit = Date.now();
  const timed = await runCheck(folder, 'node run.cjs', new AbortController().signal, 1_500);
  assert.equal(timed.code, null);
  assert.match(timed.output, /Stopped after/);
  assert.ok(Date.now() - limit < 1_500 + stopGraceMs + 5_000, `took ${Date.now() - limit} ms`);
  const controller = new AbortController();
  const work = runCheck(folder, 'node run.cjs', controller.signal, 60_000);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  controller.abort();
  const result = await work;
  assert.equal(result.code, null);
  assert.match(result.output, /Stopped\./);
});

test('Stop and the time limit after the command ended by itself finish with its code, and say nothing of stopping it', async t => {
  const folder = await script(t, `${holder}console.log('up');\n${marker}`);
  const controller = new AbortController();
  const work = runCheck(folder, 'node run.cjs', controller.signal, 60_000);
  await until(() => existsSync(join(folder, 'done.txt')), 'the script ending');
  // The marker is the script's last statement; the process itself ends a moment later, and the grace time is 2 seconds.
  await new Promise(resolve => setTimeout(resolve, 700));
  controller.abort();
  const result = await work;
  assert.equal(result.code, 0);
  assert.doesNotMatch(result.output, /Stopped/);
  // The time limit is shorter than the grace time, so it runs out while the result waits for the pipes.
  const second = await script(t, `${holder}console.log('up');\n${marker}`);
  const limited = await runCheck(second, 'node run.cjs', new AbortController().signal, 1_500);
  assert.equal(limited.code, 0);
  assert.doesNotMatch(limited.output, /Stopped/);
});
