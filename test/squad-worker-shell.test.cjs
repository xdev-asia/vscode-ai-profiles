const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const {
  limitReached, parseWorkerOutput, probeShell, runClaude, shellProblem, shellStuck, shellStuckMessage, streamActivities, workerBash
} = require('../dist/squad-worker.js');

const settings = { budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 };
const profile = { provider: 'claude', name: 'Work', configDir: '/profiles/claude/11111111-1111-1111-1111-111111111111' };
const request = { executable: '/bin/claude', profile, cwd: '/repo/wt', role: 'Tests', mode: 'work', prompt: 'p', system: 's', settings };
const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
const crash = '      0 [main] bash (3500) C:\\Program Files\\Git\\bin\\..\\usr\\bin\\bash.exe: *** fatal error - add_item ("\\??\\C:\\Program Files\\Git", "/", ...) failed, errno 1\n';
const answer = JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 1,
  structured_output: { status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] }
});

function child() {
  const made = new EventEmitter();
  made.stdin = new PassThrough();
  made.stdout = new PassThrough();
  made.stderr = new PassThrough();
  made.exitCode = null;
  made.killed = false;
  made.kills = 0;
  made.kill = signal => { made.kills++; made.killed = signal; setImmediate(() => made.emit('close', null)); return true; };
  made.unref = () => { made.unreferenced = true; };
  return made;
}

/** A stand-in for the CLI that answers at once. */
function cli() {
  const calls = [];
  const spawn = (command, args, options) => {
    const made = child();
    calls.push({ command, args, options, child: made });
    setImmediate(() => { made.stdout.end(answer); made.emit('close', 0); });
    return made;
  };
  return { spawn, calls };
}

/** A stand-in for bash: each start takes the next outcome, and the last outcome repeats. */
function shell(...outcomes) {
  const calls = [];
  const spawn = (command, args, options) => {
    const outcome = outcomes[Math.min(calls.length, outcomes.length - 1)];
    if (outcome === 'throws') { calls.push({ command, args, options }); throw new Error('spawn EPERM'); }
    const made = child();
    calls.push({ command, args, options, child: made });
    setImmediate(() => {
      if (outcome === 'hangs') return;
      if (outcome === 'error') return made.emit('error', new Error('spawn bash.exe ENOENT'));
      if (outcome === 'ok') made.stdout.write('xdev-shell-ok\n');
      else if (outcome === 'crash') made.stderr.write(crash);
      else made.stderr.write('bash: something else went wrong\n');
      made.stdout.end();
      made.stderr.end();
      setImmediate(() => made.emit('close', outcome === 'ok' ? 0 : outcome === 'crash' ? 5 : 1));
    });
    return made;
  };
  return { spawn, calls };
}

/** Waits for something the code under test must do, and fails instead of waiting for ever. */
async function until(condition, what) {
  const end = Date.now() + 2_000;
  while (!condition()) {
    assert.ok(Date.now() < end, what);
    await new Promise(resolve => setImmediate(resolve));
  }
}

/** The parts of the check a test supplies: Windows, a bash that is there, and a wait that does not sleep. */
function check(probe, extra = {}) {
  const waits = [];
  return { waits, platform: 'win32', bash: () => bash, spawn: probe.spawn, wait: async ms => { waits.push(ms); }, ...extra };
}

test('the worker\'s bash is the one CLAUDE_CODE_GIT_BASH_PATH names, else the one beside git', () => {
  const files = new Set([bash, 'D:\\tools\\bash.exe']);
  const exists = file => files.has(file);
  const git = where => () => where;
  assert.equal(workerBash({ CLAUDE_CODE_GIT_BASH_PATH: 'D:\\tools\\bash.exe' }, git('C:\\Program Files\\Git\\cmd\\git.exe'), exists, 'win32'), 'D:\\tools\\bash.exe');
  assert.equal(workerBash({ claude_code_git_bash_path: 'D:\\tools\\bash.exe' }, git('C:\\Program Files\\Git\\cmd\\git.exe'), exists, 'win32'), 'D:\\tools\\bash.exe',
    'Windows reads the name of a variable in any case');
  assert.equal(workerBash({ CLAUDE_CODE_GIT_BASH_PATH: 'D:\\gone\\bash.exe' }, git('C:\\Program Files\\Git\\cmd\\git.exe'), exists, 'win32'), undefined,
    'a variable that names no file is not replaced by a guess');
  for (const where of ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\bin\\git.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\git.exe']) {
    assert.equal(workerBash({}, git(where), exists, 'win32'), bash, where);
  }
  assert.equal(workerBash({ CLAUDE_CODE_GIT_BASH_PATH: '' }, git('C:\\Program Files\\Git\\cmd\\git.exe'), exists, 'win32'), bash, 'an empty variable is no variable');
  assert.equal(workerBash({}, git('C:\\Tools\\PortableGit\\cmd\\git.exe'), exists, 'win32'), undefined, 'git without a bash beside it');
  assert.equal(workerBash({}, () => { throw new Error('git was not found on PATH.'); }, exists, 'win32'), undefined);
  assert.equal(workerBash({ CLAUDE_CODE_GIT_BASH_PATH: 'D:\\tools\\bash.exe' }, git('/usr/bin/git'), () => true, 'linux'), undefined, 'only Windows has this bash');
});

test('a probe starts bash in the worker\'s folder with its environment, and is never ended from outside', async () => {
  const fine = shell('ok');
  const env = { PATH: 'C:\\x', CLAUDE_CONFIG_DIR: profile.configDir };
  assert.deepEqual(await probeShell(bash, 'C:\\wt', env, fine.spawn), { ok: true, crashed: false, code: 0, stderr: '' });
  assert.equal(fine.calls[0].command, bash);
  assert.deepEqual(fine.calls[0].args, ['-c', 'echo xdev-shell-ok']);
  assert.equal(fine.calls[0].options.cwd, 'C:\\wt');
  assert.equal(fine.calls[0].options.env, env);
  assert.equal(fine.calls[0].options.windowsHide, true);
  assert.equal(fine.calls[0].options.timeout, undefined, 'no time limit: a bash ended while it starts is one way into the fault');
  assert.equal(fine.calls[0].options.signal, undefined);

  const stuck = await probeShell(bash, 'C:\\wt', env, shell('crash').spawn);
  assert.equal(stuck.crashed, true);
  assert.equal(stuck.ok, false);
  assert.match(stuck.stderr, /add_item/);
  assert.deepEqual(await probeShell(bash, 'C:\\wt', env, shell('other').spawn), { ok: false, crashed: false, code: 1, stderr: 'bash: something else went wrong\n' });
  assert.equal(await probeShell(bash, 'C:\\wt', env, shell('error').spawn), undefined, 'a bash that did not start says nothing about the fault');
  assert.equal(await probeShell(bash, 'C:\\wt', env, shell('throws').spawn), undefined);
});

test('without a bash to probe, or when the probe fails in another way, the worker starts as it does today', async () => {
  for (const [name, probe, extra] of [
    ['no bash', shell('crash'), { bash: () => undefined }],
    ['bash lookup throws', shell('crash'), { bash: () => { throw new Error('no'); } }],
    ['spawn throws', shell('throws'), {}],
    ['spawn error', shell('error'), {}],
    ['another failure', shell('other'), {}],
    ['bash runs', shell('ok'), {}]
  ]) {
    const worker = cli();
    const parts = check(probe, extra);
    const stdout = await runClaude(request, worker.spawn, parts);
    assert.equal(parseWorkerOutput(stdout).summary, 'ok', name);
    assert.equal(worker.calls.length, 1, name);
    assert.equal(worker.calls[0].command, '/bin/claude', name);
    assert.deepEqual(parts.waits, [], name);
    assert.equal(probe.calls.length, name.startsWith('no bash') || name.startsWith('bash lookup') ? 0 : 1, name);
    assert.equal(worker.calls[0].options.env.CLAUDE_CODE_GIT_BASH_PATH, undefined, 'the worker\'s environment is not changed');
  }
});

test('the probe runs where the worker will: same folder, same environment', async () => {
  const worker = cli();
  const probe = shell('ok');
  let asked;
  await runClaude({ ...request, settings: { ...settings, env: { FROM_DOTENV: '1' } } }, worker.spawn, check(probe, { bash: env => { asked = env; return bash; } }));
  assert.equal(probe.calls[0].options.cwd, '/repo/wt');
  assert.equal(probe.calls[0].options.cwd, worker.calls[0].options.cwd);
  assert.equal(probe.calls[0].options.env, worker.calls[0].options.env, 'one environment for both');
  assert.equal(probe.calls[0].options.env.FROM_DOTENV, '1');
  assert.equal(probe.calls[0].options.env.CLAUDE_CONFIG_DIR, profile.configDir);
  assert.equal(asked, worker.calls[0].options.env, 'the bash is looked for with the worker\'s environment');
});

test('one crash, then a bash that runs: the worker starts after one wait', async () => {
  const worker = cli();
  const probe = shell('crash', 'ok');
  const parts = check(probe);
  const seen = [];
  const stdout = await runClaude({ ...request, onActivity: item => seen.push(item) }, worker.spawn, parts);
  assert.equal(parseWorkerOutput(stdout).summary, 'ok');
  assert.equal(probe.calls.length, 2);
  assert.deepEqual(parts.waits, [15_000]);
  assert.equal(worker.calls.length, 1);
  assert.deepEqual(seen, [{ kind: 'tool', text: 'Git Bash did not start (add_item). Trying again in 15 seconds: probe 2 of 4.' }], 'the wait shows in the step\'s activity');
  assert.ok(probe.calls.every(call => call.child.kills === 0));

  // An activity feed that throws does not break the check.
  const again = cli();
  await runClaude({ ...request, onActivity: () => { throw new Error('feed'); } }, again.spawn, check(shell('crash', 'ok')));
  assert.equal(again.calls.length, 1);
});

test('four crashes: the step is refused with what to do, and the CLI never starts', async () => {
  const worker = cli();
  const probe = shell('crash');
  const parts = check(probe);
  const error = await runClaude(request, worker.spawn, parts).then(() => undefined, failure => failure);
  assert.ok(error instanceof Error);
  assert.equal(error.message, 'Git Bash could not start on this machine (its shared state is stuck: "add_item … errno 1"), so the worker could run no command. '
    + 'Close other Git Bash windows and programs that use it, or wait a few minutes, then run the step again.');
  assert.equal(error.message, shellStuckMessage);
  assert.ok(error.message.length <= 600, 'a failed step keeps 600 characters of the reason');
  assert.equal(shellStuck(error), true);
  assert.equal(shellStuck(new Error('Claude Code exited with code 1')), false);
  assert.equal(limitReached(error), false, 'not taken for an account without usage');
  assert.equal(probe.calls.length, 4);
  assert.deepEqual(parts.waits, [15_000, 15_000, 15_000]);
  assert.equal(worker.calls.length, 0);
  assert.ok(probe.calls.every(call => call.child.kills === 0), 'no probe is ended from outside');
});

test('a stop during the wait between probes ends the run, and the CLI never starts', async () => {
  const worker = cli();
  const probe = shell('crash');
  const controller = new AbortController();
  let waiting = false;
  const wait = (ms, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    waiting = true;
  });
  const pending = runClaude({ ...request, signal: controller.signal }, worker.spawn, check(probe, { wait }));
  await until(() => waiting, 'the run waits between probes');
  controller.abort();
  await assert.rejects(pending, /abort/i);
  assert.equal(probe.calls.length, 1);
  assert.equal(worker.calls.length, 0);
  assert.equal(probe.calls[0].child.kills, 0);
});

test('a stop while a probe runs ends the run and leaves the probe alone', async () => {
  const worker = cli();
  const probe = shell('hangs');
  const controller = new AbortController();
  const pending = runClaude({ ...request, signal: controller.signal }, worker.spawn, check(probe));
  await until(() => probe.calls.length, 'a probe starts');
  controller.abort();
  await assert.rejects(pending, /abort/i);
  assert.equal(worker.calls.length, 0);
  assert.equal(probe.calls[0].child.kills, 0, 'it ends by itself');
});

test('a probe that does not end is left running, and the worker starts without its answer', async () => {
  const worker = cli();
  const probe = shell('hangs');
  const stdout = await runClaude(request, worker.spawn, check(probe, { patienceMs: 20 }));
  assert.equal(parseWorkerOutput(stdout).summary, 'ok');
  assert.equal(probe.calls.length, 1);
  assert.equal(probe.calls[0].child.kills, 0);
  assert.equal(worker.calls.length, 1);
});

test('nothing is probed outside Windows, for a run that is not a work step, or when only the CLI\'s spawn is given', async () => {
  const probe = shell('crash');
  const worker = cli();
  for (const platform of ['linux', 'darwin']) await runClaude(request, worker.spawn, check(probe, { platform }));
  for (const mode of ['plan', 'ask', 'gate']) await runClaude({ ...request, role: 'Lead', mode }, worker.spawn, check(probe));
  // The tests of the CLI give only its stand-in; they must not start the real Git Bash of the machine.
  await runClaude(request, worker.spawn);
  assert.equal(probe.calls.length, 0);
  assert.equal(worker.calls.length, 6);
});

test('a command that did not run because Git Bash could not start is marked, and counted in one line', () => {
  const calls = new Map();
  streamActivities({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cd web && npx vitest run' } },
    { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'echo hi' } },
    { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'npm test' } },
    { type: 'tool_use', id: 't4', name: 'Read', input: { file_path: '/repo/wt/add_item.md' } }
  ] } }, '/repo/wt', calls);
  const results = streamActivities({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 't1', is_error: true, content: `Exit code 5\n${crash}` },
    { type: 'tool_result', tool_use_id: 't2', is_error: true, content: [{ type: 'text', text: `Exit code 5\n${crash}` }] },
    { type: 'tool_result', tool_use_id: 't3', is_error: true, content: 'Exit code 1\n1 test failed' },
    { type: 'tool_result', tool_use_id: 't4', is_error: true, content: `File does not exist. ${crash}` }
  ] } }, '/repo/wt', calls);
  assert.deepEqual(results, [
    { kind: 'failed', text: 'cd web && npx vitest run', shell: true },
    { kind: 'failed', text: 'echo hi', shell: true },
    { kind: 'failed', text: 'npm test' },
    { kind: 'failed', text: 'add_item.md' }
  ], 'only a command can fail this way; a file that quotes the text is not one');
  // A command that ran and printed the text, such as a search for it, did not fail and is not counted.
  streamActivities({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't5', name: 'Bash', input: { command: 'grep -r add_item .' } }] } }, '/repo/wt', calls);
  assert.deepEqual(streamActivities({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't5', content: crash }] } }, '/repo/wt', calls), []);

  assert.equal(shellProblem(2, 3), 'Git Bash could not start for 2 of the worker\'s 3 commands, so they did not run.');
  assert.equal(shellProblem(3, 3), 'Git Bash could not start for 3 of the worker\'s 3 commands, so they did not run.');
  assert.equal(shellProblem(1, 1), 'Git Bash could not start for 1 of the worker\'s 1 command, so it did not run.');
  assert.equal(shellProblem(1, 4), 'Git Bash could not start for 1 of the worker\'s 4 commands, so it did not run.');
  assert.equal(shellProblem(0, 3), '');
  assert.equal(shellProblem(undefined, 3), '');
  assert.equal(shellProblem(2, 0), 'Git Bash could not start for 2 of the worker\'s 2 commands, so they did not run.', 'never fewer commands than those that failed');
});

test('the probe of the check of the setup waits at most 20 seconds, and a probe that did not answer is no finding', { timeout: 5_000 }, async t => {
  const { shellStuckNow, preflightShellPatienceMs } = require('../dist/squad-worker.js');
  assert.equal(preflightShellPatienceMs, 20_000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const probe = shell('hangs');
  let result;
  const pending = shellStuckNow('/repo', {}, check(probe)).then(value => { result = value; });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(19_999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result, undefined, 'still waiting just before the limit');
  t.mock.timers.tick(1);
  await pending;
  assert.equal(result, false, 'no finding, and never a stop');
  assert.equal(probe.calls.length, 1);
  assert.equal(probe.calls[0].child.unreferenced, true, 'the process is left alone');
});

test('the check of the setup probes once: only the known fault counts, and only on Windows', async () => {
  const { shellStuckNow } = require('../dist/squad-worker.js');
  for (const [outcome, stuck] of [['crash', true], ['ok', false], ['other', false], ['error', false], ['throws', false]]) {
    const probe = shell(outcome);
    assert.equal(await shellStuckNow('/repo', {}, check(probe)), stuck, outcome);
    assert.equal(probe.calls.length, 1, `${outcome}: one probe, no retry`);
  }
  const elsewhere = shell('crash');
  assert.equal(await shellStuckNow('/repo', {}, check(elsewhere, { platform: 'linux' })), false);
  assert.equal(elsewhere.calls.length, 0);
  assert.equal(await shellStuckNow('/repo', {}, check(shell('crash'), { bash: () => undefined })), false, 'no bash to probe');
  assert.equal(await shellStuckNow('/repo', {}, check(shell('hangs'), { patienceMs: 10 })), false, 'a probe that takes too long says nothing');
});
