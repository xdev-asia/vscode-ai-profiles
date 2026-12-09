const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { resolveGit } = require('../dist/git-program.js');

test('on Windows git is the first git.exe or git.com in an absolute folder of PATH; a relative or empty entry is never searched', () => {
  const files = new Set(['C:\\Program Files\\Git\\cmd\\git.exe', 'D:\\tools\\git.com', 'D:\\tools\\git.exe', '.\\git.exe', 'bin\\git.exe', '\\git.exe', 'C:git.exe', 'E:\\late\\git.exe']);
  const asked = [];
  const exists = path => { asked.push(path); return files.has(path); };

  assert.equal(resolveGit('win32', 'C:\\Windows;C:\\Program Files\\Git\\cmd;E:\\late', exists), 'C:\\Program Files\\Git\\cmd\\git.exe', 'the first folder that holds it wins');
  assert.equal(resolveGit('win32', 'D:\\tools;C:\\Program Files\\Git\\cmd', exists), 'D:\\tools\\git.exe', 'git.exe before git.com in one folder');
  assert.equal(resolveGit('win32', 'D:\\only-com;E:\\late', path => path === 'D:\\only-com\\git.com' || files.has(path)), 'D:\\only-com\\git.com');
  assert.equal(resolveGit('win32', '"C:\\Program Files\\Git\\cmd"', exists), 'C:\\Program Files\\Git\\cmd\\git.exe', 'quotes around an entry are not part of the folder');
  assert.equal(resolveGit('win32', 'E:\\late\\', exists), 'E:\\late\\git.exe', 'a folder that ends in a separator');

  asked.length = 0;
  assert.equal(resolveGit('win32', ';.;bin;;\\;C:;..\\x; ;E:\\late', exists), 'E:\\late\\git.exe', 'empty, relative and drive-relative entries are skipped');
  assert.deepEqual(asked, ['E:\\late\\git.exe'], 'nothing outside an absolute folder is even looked at');

  // Nothing found: no name to fall back on, because Windows would look for a bare name in the working folder again.
  assert.equal(resolveGit('win32', '.;bin', exists), undefined);
  assert.equal(resolveGit('win32', '', exists), undefined);
  assert.equal(resolveGit('win32', undefined, exists), undefined);
  assert.equal(resolveGit('win32', 'C:\\Windows;D:\\empty', () => false), undefined);
  assert.equal(resolveGit('win32', '\\\\server\\share\\git', path => path === '\\\\server\\share\\git\\git.exe'), '\\\\server\\share\\git\\git.exe', 'a network folder is absolute');
});

test('on other systems git stays a name looked up in PATH', () => {
  const never = () => { throw new Error('nothing is looked at'); };
  assert.equal(resolveGit('linux', '/usr/bin:/usr/local/bin', never), 'git');
  assert.equal(resolveGit('darwin', '', never), 'git');
});

// A repository can hold a file named git.exe. Windows starts a program by a bare name from the working folder
// before PATH unless NoDefaultCurrentDirectoryInExePath is set, so each runner is tried in a process without it.
test('a git.exe in the working folder is not started in place of git', { skip: process.platform !== 'win32' && 'only Windows looks in the working folder' }, t => {
  const stand = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'hostname.exe');
  if (!existsSync(stand)) return t.skip('no program to stand in for a planted git.exe');
  const folder = mkdtempSync(join(tmpdir(), 'xdev-git-program-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  copyFileSync(stand, join(folder, 'git.exe'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(key)));
  const script = `
    const Module = require('node:module'); const load = Module._load;
    Module._load = function (name, ...rest) { return name === 'vscode' ? {} : load.call(this, name, ...rest); };
    const [dist, folder] = process.argv.slice(1);
    const worktree = require(dist + '/squad-worktree.js'), team = require(dist + '/team-git.js');
    (async () => {
      const out = {};
      out.git = await worktree.git(['--version'], folder).catch(error => 'failed: ' + error.message);
      out.gitAll = await worktree.gitAll(['--version'], folder).catch(error => 'failed: ' + error.message);
      out.gitIn = await team.gitIn(folder)(['--version']).catch(error => 'failed: ' + error.message);
      console.log(JSON.stringify(out));
    })();`;
  const ran = spawnSync(process.execPath, ['-e', script, join(__dirname, '..', 'dist'), folder], { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  const out = JSON.parse(ran.stdout);
  for (const name of ['git', 'gitAll', 'gitIn']) assert.match(out[name], /^git version /, `${name} ran: ${out[name]}`);
});

// Without git on PATH nothing is started, not even a git.exe of the working folder, and each runner fails as a failed git does.
test('a machine without git on PATH gets a failed command from each runner, not a crash and not a program of the folder', t => {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-git-program-none-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const work = join(folder, 'work'), empty = join(folder, 'empty');
  mkdirSync(work);
  mkdirSync(empty);
  const stand = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'hostname.exe');
  if (process.platform === 'win32' && existsSync(stand)) copyFileSync(stand, join(work, 'git.exe'));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NoDefaultCurrentDirectoryInExePath|path)$/i.test(key))), PATH: empty };
  const script = `
    const Module = require('node:module'); const load = Module._load;
    Module._load = function (name, ...rest) { return name === 'vscode' ? {} : load.call(this, name, ...rest); };
    const [dist, folder] = process.argv.slice(1);
    process.on('unhandledRejection', error => { console.error('unhandled', error); process.exit(3); });
    const { gitProgram } = require(dist + '/git-program.js');
    const worktree = require(dist + '/squad-worktree.js'), team = require(dist + '/team-git.js');
    const said = error => ({ failed: true, error: error instanceof Error, message: error.message, stderr: error.stderr });
    (async () => {
      const out = {};
      try { out.program = gitProgram(); } catch (error) { out.thrown = error.message; }
      out.git = await worktree.git(['--version'], folder).catch(said);
      out.gitAll = await worktree.gitAll(['--version'], folder).catch(said);
      out.gitIn = await team.gitIn(folder)(['--version']).catch(said);
      out.gitInInput = await team.gitIn(folder)(['hash-object', '--stdin'], { input: 'x' }).catch(said);
      console.log(JSON.stringify(out));
    })();`;
  const ran = spawnSync(process.execPath, ['-e', script, join(__dirname, '..', 'dist'), work], { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  const out = JSON.parse(ran.stdout);
  if (process.platform === 'win32') assert.deepEqual([out.program, out.thrown], [undefined, 'git was not found on PATH.']);
  else assert.equal(out.program, 'git');
  for (const name of ['git', 'gitAll', 'gitIn', 'gitInInput']) {
    assert.deepEqual([out[name].failed, out[name].error, out[name].stderr], [true, true, ''], `${name}: ${JSON.stringify(out[name])}`);
    assert.match(out[name].message, process.platform === 'win32' ? /^git was not found on PATH\.$/ : /ENOENT/, name);
  }
});
