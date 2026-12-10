const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { homedir } = require('node:os');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { GitBashHolder } = require('../dist/git-bash-holder.js');

const bash = 'C:\\Program Files\\Git\\bin\\bash.exe';
const crash = '      0 [main] bash (3500) C:\\Program Files\\Git\\bin\\..\\usr\\bin\\bash.exe: *** fatal error - add_item ("\\??\\C:\\Program Files\\Git", "/", ...) failed, errno 1\n';

const settle = () => new Promise(resolve => setImmediate(resolve));

function child() {
  const made = new EventEmitter();
  made.stdin = new PassThrough();
  made.stdout = new PassThrough();
  made.stderr = new PassThrough();
  made.exitCode = null;
  made.kills = 0;
  made.kill = () => { made.kills++; return true; };
  return made;
}

/**
 * A holder with stand-ins: Windows, a bash that is there, a trusted workspace, the setting on, a spawn that records
 * each start, and a timer that runs only when the test says so. `extra` replaces any of them.
 */
function make(extra = {}) {
  const calls = [];
  const timers = [];
  const asked = [];
  const facts = { trusted: true, enabled: true };
  const parts = {
    platform: 'win32',
    bash: env => { asked.push(env); return bash; },
    spawn: (command, args, options) => {
      const made = child();
      calls.push({ command, args, options, child: made });
      return made;
    },
    timer: {
      set: (run, ms) => { const item = { run, ms }; timers.push(item); return item; },
      clear: item => { const at = timers.indexOf(item); if (at >= 0) timers.splice(at, 1); }
    },
    trusted: () => facts.trusted,
    enabled: () => facts.enabled,
    ...extra
  };
  const holder = new GitBashHolder(parts);
  /** Runs the one wait that is due, and says how long it was. */
  const due = () => {
    assert.equal(timers.length, 1, 'one wait is due');
    const [item] = timers.splice(0, 1);
    item.run();
    return item.ms;
  };
  return { holder, calls, timers, asked, facts, due };
}

/** The holder's process prints its marker line. */
async function up(made) {
  made.stdout.write('xdev-holder\n');
  await settle();
}

/** The holder's process ends, with `stderr` as its last words. */
async function end(made, stderr = '', code = 0) {
  if (stderr) made.stderr.write(stderr);
  made.stdout.end();
  made.stderr.end();
  await settle();
  made.exitCode = code;
  made.emit('close', code);
  await settle();
}

test('nothing is started outside Windows, in an untrusted workspace, with the setting off, or without a bash, and the state says which', () => {
  for (const [name, extra, state] of [
    ['linux', { platform: 'linux' }, 'none'],
    ['macOS', { platform: 'darwin' }, 'none'],
    ['untrusted', { trusted: () => false }, 'none'],
    ['the setting is off', { enabled: () => false }, 'off'],
    ['no bash', { bash: () => undefined }, 'none'],
    ['the search for bash throws', { bash: () => { throw new Error('git was not found on PATH.'); } }, 'none']
  ]) {
    const made = make(extra);
    assert.equal(made.holder.state(), 'none', `${name}: nothing before the start`);
    made.holder.start();
    assert.equal(made.holder.state(), state, name);
    assert.equal(made.calls.length, 0, name);
    assert.equal(made.timers.length, 0, `${name}: nothing is tried again`);
    // Where the platform, the trust, or the setting says no, the bash is not even looked for.
    assert.equal(made.asked.length, 0, name);
  }
  // An untrusted workspace decides before the setting does, and the setting before the search for bash.
  const both = make({ trusted: () => false, enabled: () => false });
  both.holder.start();
  assert.equal(both.holder.state(), 'none');
});

test('the holder is one bash that waits on its standard input, started in the home folder with the window\'s environment', () => {
  const { holder, calls, asked } = make();
  holder.start();
  assert.equal(holder.state(), 'starting');
  assert.equal(calls.length, 1);
  const [{ command, args, options }] = calls;
  assert.equal(command, bash);
  assert.deepEqual(args, ['-c', 'echo xdev-holder; read -r _']);
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe'], 'standard input is a pipe: it closes with the window, and bash ends');
  assert.equal(options.windowsHide, true);
  // Nothing of the workspace reaches the process: its folder is the home folder and its environment the window's own.
  assert.equal(options.cwd, homedir());
  assert.equal(options.env, process.env);
  assert.deepEqual(Object.keys(options).sort(), ['cwd', 'env', 'stdio', 'windowsHide'], 'no time limit, no signal, not detached');
  assert.deepEqual(asked, [process.env], 'the bash is looked for with the window\'s environment');
  assert.equal(calls[0].child.stdin.writableEnded, false, 'the pipe stays open');
});

test('the marker line makes the state up, also when it arrives in pieces', async () => {
  let now = 1_000;
  const { holder, calls } = make({ now: () => now });
  holder.start();
  assert.equal(holder.since(), 1_000);
  now = 2_000;
  calls[0].child.stdout.write('xdev-ho');
  await settle();
  assert.equal(holder.state(), 'starting');
  calls[0].child.stdout.write('lder\n');
  await settle();
  assert.equal(holder.state(), 'up');
  assert.equal(holder.since(), 2_000, 'since when the state is what it is');
  now = 3_000;
  holder.start();
  assert.equal(calls.length, 1, 'a holder that is up is not started again');
  assert.equal(holder.since(), 2_000);
});

test('a start that ends with the add_item text makes the state stuck, and the next starts wait 60, 120, 240, then 300 seconds', async () => {
  const { holder, calls, timers, due } = make();
  holder.start();
  await end(calls[0].child, crash, 5);
  assert.equal(holder.state(), 'stuck');
  assert.equal(calls.length, 1);
  const waits = [];
  for (let start = 2; start <= 6; start++) {
    // While the wait runs, another start() neither starts a process nor adds a wait.
    holder.start();
    assert.equal(calls.length, start - 1);
    waits.push(due());
    assert.equal(calls.length, start, 'the wait starts one process');
    // While that process runs, no second one is made.
    holder.start();
    assert.equal(calls.length, start);
    assert.equal(timers.length, 0);
    assert.equal(holder.state(), 'stuck', 'stuck until a start gets through');
    await end(calls.at(-1).child, crash, 5);
  }
  assert.deepEqual(waits, [60_000, 120_000, 240_000, 300_000, 300_000]);
  // A start that gets through ends the count: after it, the waits begin at 60 seconds again.
  due();
  await up(calls.at(-1).child);
  assert.equal(holder.state(), 'up');
  await end(calls.at(-1).child);
  assert.equal(due(), 5_000);
  await end(calls.at(-1).child, crash, 5);
  assert.equal(holder.state(), 'stuck');
  assert.equal(due(), 60_000);
  assert.ok(calls.every(call => call.child.kills === 0), 'no start is ended from outside');
  assert.ok(calls.every(call => call.child.stdin.writableEnded === false), 'and no pipe is closed while the holder is wanted');
});

test('a holder that ends after it was up is started again after 5 seconds', async () => {
  const { holder, calls, timers, due } = make();
  holder.start();
  await up(calls[0].child);
  await end(calls[0].child);
  assert.equal(holder.state(), 'starting');
  assert.equal(calls.length, 1, 'not at once');
  assert.deepEqual(timers.map(item => item.ms), [5_000]);
  due();
  assert.equal(calls.length, 2);
  await up(calls[1].child);
  assert.equal(holder.state(), 'up');
  // Its last words do not count once it was up: the table was whole.
  await end(calls[1].child, crash, 5);
  assert.equal(holder.state(), 'starting');
  assert.equal(due(), 5_000);
});

test('a start that fails in another way is not the fault: the state is none, and it is tried again with the same waits', async () => {
  const exits = make();
  exits.holder.start();
  await end(exits.calls[0].child, 'bash: something else went wrong\n', 1);
  assert.equal(exits.holder.state(), 'none');
  assert.equal(exits.due(), 60_000);
  assert.equal(exits.calls.length, 2);

  // A bash that could not be started reports an error and no end.
  const errors = make();
  errors.holder.start();
  errors.calls[0].child.emit('error', new Error('spawn bash.exe ENOENT'));
  assert.equal(errors.holder.state(), 'none');
  assert.equal(errors.due(), 60_000);
  errors.calls[1].child.emit('error', new Error('spawn bash.exe ENOENT'));
  errors.calls[1].child.emit('close', -4058);
  assert.deepEqual(errors.timers.map(item => item.ms), [120_000], 'an error and an end of one process count once');

  let thrown = 0;
  const throws = make({ spawn: () => { thrown++; throw new Error('spawn EPERM'); } });
  throws.holder.start();
  assert.equal(throws.holder.state(), 'none');
  assert.equal(thrown, 1);
  assert.equal(throws.due(), 60_000);
  assert.equal(thrown, 2);
});

test('stop() closes standard input and never ends the process, up or still starting', async () => {
  const running = make();
  running.holder.start();
  await up(running.calls[0].child);
  running.holder.stop();
  assert.equal(running.calls[0].child.stdin.writableEnded, true, 'bash reads the end of its input and ends by itself');
  assert.equal(running.calls[0].child.kills, 0);
  assert.equal(running.holder.state(), 'off');
  await end(running.calls[0].child);
  assert.equal(running.timers.length, 0, 'a holder that was stopped is not started again');
  assert.equal(running.calls.length, 1);
  running.holder.stop();
  assert.equal(running.holder.state(), 'off', 'a second stop changes nothing');

  // A bash ended while it starts is the way into the fault, so a starting one only has its pipe closed too.
  const starting = make();
  starting.holder.start();
  starting.holder.stop();
  assert.equal(starting.calls[0].child.stdin.writableEnded, true);
  assert.equal(starting.calls[0].child.kills, 0);
  await up(starting.calls[0].child);
  assert.equal(starting.holder.state(), 'off', 'the marker of a holder that was stopped is not "up"');
  await end(starting.calls[0].child, crash, 5);
  assert.equal(starting.holder.state(), 'off');
  assert.equal(starting.timers.length, 0);

  // A stop during the wait for the next start ends the wait.
  const waiting = make();
  waiting.holder.start();
  await end(waiting.calls[0].child, crash, 5);
  assert.equal(waiting.timers.length, 1);
  waiting.holder.stop();
  assert.equal(waiting.timers.length, 0);
  assert.equal(waiting.calls.length, 1);
});

test('turning the setting off stops the holder, and turning it on starts it: start() follows the setting', async () => {
  const { holder, calls, timers, facts } = make();
  holder.start();
  await up(calls[0].child);
  facts.enabled = false;
  holder.start();
  assert.equal(holder.state(), 'off');
  assert.equal(calls[0].child.stdin.writableEnded, true);
  assert.equal(calls[0].child.kills, 0);

  // On again before the old holder has ended: the new one waits for that end, so that two never run at once.
  facts.enabled = true;
  holder.start();
  assert.equal(holder.state(), 'starting');
  assert.equal(calls.length, 1);
  await end(calls[0].child);
  assert.equal(calls.length, 2, 'started when the old one has ended, without a wait');
  assert.equal(timers.length, 0);
  await up(calls[1].child);
  assert.equal(holder.state(), 'up');
  assert.equal(calls[1].child.stdin.writableEnded, false);

  // Off and on with nothing running starts at once.
  facts.enabled = false;
  holder.start();
  await end(calls[1].child);
  facts.enabled = true;
  holder.start();
  assert.equal(calls.length, 3);

  // A workspace that becomes trusted starts the holder the same way.
  const later = make();
  later.facts.trusted = false;
  later.holder.start();
  assert.equal(later.calls.length, 0);
  later.facts.trusted = true;
  later.holder.start();
  assert.equal(later.calls.length, 1);
  assert.equal(later.holder.state(), 'starting');
});

test('turning the setting off and on again starts the waits anew', async () => {
  const { holder, calls, facts, due } = make();
  holder.start();
  await end(calls[0].child, crash, 5);
  assert.equal(due(), 60_000);
  await end(calls[1].child, crash, 5);
  facts.enabled = false;
  holder.start();
  facts.enabled = true;
  holder.start();
  assert.equal(calls.length, 3);
  await end(calls[2].child, crash, 5);
  assert.equal(due(), 60_000);
});
