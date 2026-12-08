// Runs the extension in a real VS Code window with its own profile and a throwaway folder, then drives it
// from the extension host (suite.cjs or suite-busy.cjs). Build first: `npm run build`.
//
//   node e2e/run.cjs          the main suite
//   node e2e/run.cjs busy     the fixed MCP port is held by another program
//   node e2e/run.cjs sdlc     an SDLC workflow from requirements to a release commit, in a fresh project
//   node e2e/run.cjs commands what Squad workers get in a monorepo: folder commands, worktree setup, commits, checks
const { execFileSync } = require('node:child_process');
const { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { runTests } = require('@vscode/test-electron');

const root = join(__dirname, '..');
const busy = process.argv[2] === 'busy';
const sdlc = process.argv[2] === 'sdlc';
const commands = process.argv[2] === 'commands';

// A window started from a VS Code terminal or a Claude Code session must not inherit either.
for (const key of Object.keys(process.env)) if (/^(VSCODE_|ELECTRON_|CLAUDE|ANTHROPIC)/i.test(key)) delete process.env[key];

(async () => {
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-e2e-')));
  const userData = join(work, 'user-data');
  const folder = join(work, 'project');
  for (const directory of [join(userData, 'User'), folder, join(work, 'extensions')]) mkdirSync(directory, { recursive: true });

  const git = (...args) => execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
  git('init', '-b', 'main');
  writeFileSync(join(folder, 'README.md'), '# Trial\n');
  writeFileSync(join(folder, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://mcp.example.com/mcp' } } }, null, 2));
  if (commands) {
    // A folder of a monorepo: its scripts show where a command ran, and one fails, for the worker-commands steps.
    mkdirSync(join(folder, 'api'));
    writeFileSync(join(folder, 'api', 'setup.cjs'), "require('node:fs').writeFileSync('.setup-ran', process.cwd());\nconsole.log('set up in ' + process.cwd());\n");
    writeFileSync(join(folder, 'api', 'check.cjs'), "console.log('checked in ' + process.cwd());\n");
    writeFileSync(join(folder, 'api', 'broken.cjs'), "console.error('the setup is broken');\nprocess.exit(3);\n");
    writeFileSync(join(folder, '.gitignore'), '.setup-ran\n');
  }
  git('add', '.');
  git('config', 'user.name', 'xDev e2e');
  git('config', 'user.email', 'e2e@example.invalid');
  git('commit', '-m', 'Initial commit');
  // The SDLC suite shares its Squad Board with a teammate through a branch of this remote.
  const remote = join(work, 'remote.git');
  if (sdlc) {
    execFileSync('git', ['init', '--bare', '-b', 'main', remote], { stdio: 'ignore' });
    git('remote', 'add', 'origin', remote);
    git('push', '-q', 'origin', 'main');
  }

  // Stands in for Claude Code (fake-claude.cjs), so the suite needs no AI account: terminals open, and headless
  // steps create the file their task names.
  const windows = process.platform === 'win32';
  const claude = join(work, windows ? 'claude.cmd' : 'claude');
  const fake = join(__dirname, 'fake-claude.cjs');
  // Each headless run of the stand-in adds what it was given (arguments, folder, prompt) to this file.
  const workerLog = join(work, 'worker-log.jsonl');
  writeFileSync(claude, windows
    ? `@echo off\r\nset "XDEV_E2E_WORKER_LOG=${workerLog}"\r\nnode "${fake}" %*\r\n`
    : `#!/bin/sh\nXDEV_E2E_WORKER_LOG='${workerLog}' exec node "${fake}" "$@"\n`);
  if (!windows) chmodSync(claude, 0o755);
  // Stands in for the GitHub CLI (fake-gh.cjs) in the SDLC suite: it serves one issue and logs the comments.
  const gh = join(work, windows ? 'gh.cmd' : 'gh');
  const fakeGh = join(__dirname, 'fake-gh.cjs');
  writeFileSync(gh, windows ? `@echo off\r\nnode "${fakeGh}" %*\r\n` : `#!/bin/sh\nexec node "${fakeGh}" "$@"\n`);
  if (!windows) chmodSync(gh, 0o755);
  const ghLog = join(work, 'gh-comments.jsonl');

  const holder = busy ? createServer().listen(0, '127.0.0.1') : undefined;
  if (holder) await new Promise(resolve => holder.once('listening', resolve));
  const busyPort = holder?.address().port;
  writeFileSync(join(userData, 'User', 'settings.json'), JSON.stringify({
    ...(busy ? { 'xdevAi.mcp.port': busyPort, 'xdevAi.mcp.autoStart': true } : {}),
    ...(sdlc ? {
      'xdevAi.mcp.autoStart': true, 'xdevAi.mcp.accountControl': 'read', 'xdevAi.mcp.squadControl': 'run', 'xdevAi.mcp.confirmIn': 'client',
      'xdevAi.sdlc.verifyCommands': ['git --version', 'git status --short'], 'xdevAi.sdlc.githubCli': gh
    } : {}),
    'xdevAi.claudeExecutable': claude,
    'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'workbench.startupEditor': 'none', 'workbench.tips.enabled': false
  }));

  const { TerminalProfiles, terminalProfileId } = require(join(root, 'dist', 'terminal-profiles.js'));
  const profiles = new TerminalProfiles(join(userData, 'User', 'globalStorage', 'xdev-asia.xdev-ai'));
  const profile = await profiles.add('claude', 'e2e-worker');
  // A second account, which takes a step over when the first has no usage left.
  await profiles.add('claude', 'e2e-spare');

  let failed = false;
  try {
    await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: join(__dirname, busy ? 'suite-busy.cjs' : sdlc ? 'suite-sdlc.cjs' : 'suite.cjs'),
      launchArgs: [
        folder, `--user-data-dir=${userData}`, `--extensions-dir=${join(work, 'extensions')}`,
        '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-gpu'
      ],
      extensionTestsEnv: {
        XDEV_E2E_ROOT: root, XDEV_E2E_ACCOUNT: terminalProfileId(profile), XDEV_E2E_WORKER_LOG: workerLog,
        ...(commands ? { XDEV_E2E_PART: 'commands' } : {}),
        ...(busy ? { XDEV_E2E_BUSY_PORT: String(busyPort) } : {}),
        ...(sdlc ? { XDEV_E2E_GH_LOG: ghLog, XDEV_E2E_REMOTE: remote, XDEV_E2E_WORK: work } : {})
      }
    });
  } catch (error) {
    failed = true;
    console.error(String(error?.message ?? error));
  } finally {
    holder?.close();
    // VS Code's helper processes hold files for some seconds after the window closes.
    for (let attempt = 1; ; attempt++) {
      try {
        rmSync(work, { recursive: true, force: true });
        break;
      } catch {
        if (attempt === 30) {
          console.warn(`Could not remove ${work}; delete it by hand.`);
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 1_000));
      }
    }
  }
  process.exit(failed ? 1 : 0);
})();
