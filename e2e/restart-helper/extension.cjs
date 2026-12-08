// Loaded next to xDev AI by `node e2e/run.cjs restore`, in a VS Code window that is not in extension test mode:
// a window under test keeps workspace state in memory, so it cannot show what is remembered after a restart.
// Each start does one part, writes its outcome to restart-<part>.json in the work folder, and quits VS Code the way
// a user does, so terminals close with the shutdown reason:
// - "open":     an AI terminal opens;
// - "reopened": the terminal is open again with its account, folder, and session, and is then closed on purpose;
// - "closed":   the terminal that was closed on purpose stays closed.
const vscode = require('vscode');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { sleep, until, within } = require('../steps.cjs');

exports.activate = async () => {
  const { XDEV_E2E_PART: part, XDEV_E2E_WORK: work, XDEV_E2E_ACCOUNT: account, XDEV_E2E_TERMINAL_LOG: terminalLog } = process.env;
  if (!part || !work) return;
  const stateFile = join(work, 'restart-state.json');
  const terminalId = terminal => terminal.creationOptions.env?.XDEV_AI_TERMINAL_ID;
  const starts = () => existsSync(terminalLog) ? readFileSync(terminalLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const sessionOf = argv => argv[argv.indexOf('--session-id') + 1];
  const activate = () => vscode.extensions.getExtension('xdev-asia.xdev-ai').activate();

  const parts = {
    async open() {
      await activate();
      const opened = new Promise(resolve => {
        const listener = vscode.window.onDidOpenTerminal(item => { if (terminalId(item)) { listener.dispose(); resolve(item); } });
      });
      void vscode.commands.executeCommand('xdevAi.openTerminal', account);
      const terminal = await within(opened, 30_000, 'Opening the terminal');
      const [started] = await until(() => starts().length && starts(), 30_000, 'The CLI starting in the terminal');
      if (!started.argv.includes('--session-id')) throw new Error(`started with ${JSON.stringify(started.argv)}`);
      const state = { id: terminalId(terminal), sessionId: sessionOf(started.argv), cwd: started.cwd };
      writeFileSync(stateFile, JSON.stringify(state));
      return `terminal ${state.id.slice(0, 8)}, session ${state.sessionId.slice(0, 8)}`;
    },
    async reopened() {
      const { id, sessionId, cwd } = JSON.parse(readFileSync(stateFile, 'utf8'));
      await activate();
      const terminal = await until(() => vscode.window.terminals.find(item => terminalId(item) === id), 30_000, 'The terminal opening again');
      if (!terminal.creationOptions.env?.CLAUDE_CONFIG_DIR) throw new Error('the terminal has no account folder');
      // The stand-in saved no conversation, so the CLI starts under the same session id again instead of resuming it.
      const all = await until(() => starts().length >= 2 && starts(), 30_000, 'The CLI starting again');
      await sleep(2_000);
      if (starts().length !== 2) throw new Error(`the CLI started ${starts().length} times`);
      if (sessionOf(all[1].argv) !== sessionId) throw new Error(`started with ${JSON.stringify(all[1].argv)}, expected session ${sessionId}`);
      if (all[1].cwd !== cwd) throw new Error(`started in ${all[1].cwd}, before in ${cwd}`);
      const ai = vscode.window.terminals.filter(terminalId);
      if (ai.length !== 1) throw new Error(`${ai.length} AI terminals are open`);
      terminal.dispose();
      await until(() => !vscode.window.terminals.some(item => terminalId(item) === id), 15_000, 'Closing the terminal');
      return `terminal ${id.slice(0, 8)} is open again under session ${sessionId.slice(0, 8)}, in the same folder`;
    },
    async closed() {
      await activate();
      await sleep(10_000);
      const ai = vscode.window.terminals.filter(terminalId);
      if (ai.length) throw new Error(`${ai.length} AI terminal(s) opened again`);
      if (starts().length !== 2) throw new Error(`the CLI started ${starts().length} times`);
      return 'no AI terminal opened';
    }
  };

  let result;
  try {
    result = { ok: true, detail: await parts[part]() };
  } catch (error) {
    result = { ok: false, detail: String(error?.message ?? error) };
  }
  writeFileSync(join(work, `restart-${part}.json`), JSON.stringify(result));
  // What xDev AI stored a moment ago is written before the window closes.
  await sleep(1_500);
  await vscode.commands.executeCommand('workbench.action.quit');
};
