// Runs the extension in a real VS Code window with its own profile and a throwaway folder, then drives it
// from the extension host (suite.cjs or suite-busy.cjs). Build first: `npm run build`.
//
//   node e2e/run.cjs          the main suite
//   node e2e/run.cjs busy     the fixed MCP port is held by another program
//   node e2e/run.cjs sdlc     an SDLC workflow from requirements to a release commit, in a fresh project
//   node e2e/run.cjs commands what Squad workers get in a monorepo: folder commands, worktree setup, commits, checks
//   node e2e/run.cjs views    the Project Overview, and a step watched while its worker works
//   node e2e/run.cjs restore  VS Code is quit and started again: the AI terminal opens again; one closed on purpose
//                             does not. These windows are not under test (see restart-helper/extension.cjs).
const { execFileSync, spawn } = require('node:child_process');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { downloadAndUnzipVSCode, runTests } = require('@vscode/test-electron');

const root = join(__dirname, '..');
const busy = process.argv[2] === 'busy';
const sdlc = process.argv[2] === 'sdlc';
const commands = process.argv[2] === 'commands';
const restore = process.argv[2] === 'restore';
const views = process.argv[2] === 'views';
// In these two a terminal session stays open, and each start of one is logged.
const stays = restore || views;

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
    // A stand-in service: `start` leaves a marker in its folder, `ready` passes while the marker is there, `verify` passes while it is there and the service variable is set, `stop` appends a line to the file it is given.
    writeFileSync(join(folder, 'api', 'service.cjs'), [
      "const { appendFileSync, existsSync, writeFileSync } = require('node:fs');",
      "const [action, target] = process.argv.slice(2);",
      "if (action === 'start') writeFileSync('.service-up', process.cwd());",
      "else if (action === 'ready') process.exit(existsSync('.service-up') ? 0 : 1);",
      "else if (action === 'verify') process.exit(process.env.E2E_SERVICE_URL && existsSync('.service-up') ? 0 : 1);",
      "else if (action === 'stop') appendFileSync(target, 'stopped from ' + process.cwd() + '\\n');",
      "else process.exit(2);",
      ''].join('\n'));
    writeFileSync(join(folder, '.gitignore'), '.setup-ran\n.service-up\n');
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
  const terminalLog = join(work, 'terminal-log.jsonl');
  writeFileSync(claude, windows
    ? `@echo off\r\nset "XDEV_E2E_WORKER_LOG=${workerLog}"\r\n${stays ? `set "XDEV_E2E_TERMINAL_LOG=${terminalLog}"\r\nset "XDEV_E2E_STAY=1"\r\n` : ''}node "${fake}" %*\r\n`
    : `#!/bin/sh\n${stays ? `export XDEV_E2E_TERMINAL_LOG='${terminalLog}' XDEV_E2E_STAY=1\n` : ''}XDEV_E2E_WORKER_LOG='${workerLog}' exec node "${fake}" "$@"\n`);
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
    ...(views ? { 'xdevAi.mcp.autoStart': true, 'xdevAi.mcp.accountControl': 'read', 'xdevAi.mcp.squadControl': 'run', 'xdevAi.mcp.confirmIn': 'client' } : {}),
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
    const launchArgs = [
      folder, `--user-data-dir=${userData}`, `--extensions-dir=${join(work, 'extensions')}`,
      '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-gpu'
    ];
    if (restore) {
      // VS Code starts three times on the same folder and profile; the helper extension does one part each time.
      const code = await downloadAndUnzipVSCode();
      const names = {
        open: 'an AI terminal opens, and VS Code is quit while it is open',
        reopened: 'after VS Code starts again, the AI terminal is open again with its account, folder, and session',
        closed: 'a terminal that was closed on purpose stays closed at the next start'
      };
      for (const [part, name] of Object.entries(names)) {
        // The sandbox flags are the ones runTests starts a window with; a CI machine cannot start Chromium's sandbox.
        const child = spawn(code, [...launchArgs, '--no-sandbox', '--disable-gpu-sandbox', `--extensionDevelopmentPath=${root}`, `--extensionDevelopmentPath=${join(__dirname, 'restart-helper')}`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, XDEV_E2E_PART: part, XDEV_E2E_WORK: work, XDEV_E2E_ACCOUNT: terminalProfileId(profile), XDEV_E2E_TERMINAL_LOG: terminalLog }
        });
        // What the window printed, to show when it reports nothing.
        let printed = '';
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { printed = `${printed}${chunk}`.slice(-4_000); });
        const quit = await new Promise(resolve => {
          const timer = setTimeout(() => { child.kill(); resolve(false); }, 150_000);
          child.once('exit', () => { clearTimeout(timer); resolve(true); });
        });
        const file = join(work, `restart-${part}.json`);
        const result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8'))
          : { ok: false, detail: `the window reported nothing${printed.trim() ? `; it printed:\n${printed.trim()}` : ''}` };
        const ok = result.ok && quit;
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}\n      ${result.detail}${quit ? '' : ' (VS Code did not quit in 150 s)'}`);
        if (!ok) throw new Error(`1 step(s) failed: ${name}`);
      }
    } else await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: join(__dirname, busy ? 'suite-busy.cjs' : sdlc ? 'suite-sdlc.cjs' : views ? 'suite-views.cjs' : 'suite.cjs'),
      launchArgs,
      extensionTestsEnv: {
        XDEV_E2E_ROOT: root, XDEV_E2E_ACCOUNT: terminalProfileId(profile), XDEV_E2E_WORKER_LOG: workerLog,
        ...(commands ? { XDEV_E2E_PART: 'commands' } : {}),
        ...(views ? { XDEV_E2E_TERMINAL_LOG: terminalLog } : {}),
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
    // XDEV_E2E_KEEP=1 keeps the folder, with the logs of the window under user-data/logs, to look into a failure.
    if (process.env.XDEV_E2E_KEEP) console.log(`Kept ${work}`);
    else for (let attempt = 1; ; attempt++) {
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
