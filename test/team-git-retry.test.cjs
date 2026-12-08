const assert = require('node:assert/strict');
const { test } = require('node:test');
const { gitError, retryShell, shellCrashed } = require('../dist/team-git.js');

const crash = '      0 [main] sh (26940) C:\\Program Files\\Git\\usr\\bin\\sh.exe: *** fatal error - add_item ("\\??\\C:\\Program Files\\Git", "/", ...) failed, errno 1\n'
  + "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled\n";

test('a git command that failed because sh.exe did not start runs again; any other failure does not', async () => {
  assert.equal(shellCrashed(crash), true);
  assert.equal(shellCrashed("fatal: could not read Username for 'https://git.example.com': terminal prompts disabled"), false);
  assert.equal(shellCrashed('error: unable to read askpass response'), false, 'a closed sign-in prompt is not asked again');

  let calls = 0;
  assert.equal(await retryShell(async () => {
    if (++calls < 3) throw gitError('could not read Username', crash);
    return 'done';
  }, 4, 1), 'done');
  assert.equal(calls, 3);

  // It gives up after the attempts, with git's own message.
  calls = 0;
  await assert.rejects(retryShell(async () => { calls++; throw gitError('could not read Username', crash); }, 3, 1), /could not read Username/);
  assert.equal(calls, 3);

  // A push that the remote refused, or an error without git's output, is not run again.
  calls = 0;
  await assert.rejects(retryShell(async () => { calls++; throw gitError('rejected', '! [rejected] main -> main (fetch first)'); }, 4, 1), /rejected/);
  await assert.rejects(retryShell(async () => { calls++; throw new Error('spawn git ENOENT'); }, 4, 1), /ENOENT/);
  assert.equal(calls, 2);
});
