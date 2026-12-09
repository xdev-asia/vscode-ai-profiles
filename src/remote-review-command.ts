import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import * as vscode from 'vscode';
import { pickWorkspaceFolder, type TerminalAccounts } from './ai-terminal';
import type { AuditLog } from './audit';
import { mcpControl } from './mcp-control';
import {
  approvalAskSettings, checkClaudeSettings, cliSupport, launchArguments, mcpChanges, mcpChangeValue, sessionName, type McpState, type SettingsFinding
} from './remote-review';
import {
  findTerminalExecutable, terminalProfileEnv, terminalProfileId, type TerminalProfile, type TerminalProfiles
} from './terminal-profiles';

const readText = (file: string) => readFile(file, 'utf8').catch(() => undefined);

function claudeHelp(cli: string, profile: TerminalProfile): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(terminalProfileEnv(profile))) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  // A .cmd shim on Windows runs only through the shell; the path is quoted and the only argument is fixed.
  const shell = process.platform === 'win32' && extname(cli).toLowerCase() === '.cmd';
  return new Promise(resolve => execFile(shell ? `"${cli}"` : cli, ['--help'], { env, shell, timeout: 20_000, maxBuffer: 4 << 20 },
    (_error, stdout, stderr) => resolve(`${stdout}\n${stderr}`)));
}

/** The McpState from the current settings, read the way xDev AI MCP reads them. */
function mcpState(): McpState {
  const config = vscode.workspace.getConfiguration('xdevAi.mcp');
  return {
    level: config.get<string>('accountControl', 'read'),
    squadLevel: config.get<string>('squadControl', 'off'),
    confirmIn: config.get<string>('confirmIn', 'vscode'),
    autoStart: config.get<boolean>('autoStart', false),
    port: Math.trunc(config.get<number>('port', 0))
  };
}

/**
 * Registers "xDev AI: Start Remote SDLC Review". It checks the folder, the Claude Code CLI, the account, and the
 * permission rules, shows what it will change, sets up xDev AI MCP, and opens a Claude Code session with Remote Control
 * whose lead asks the reviewer before every approval.
 */
export function registerRemoteReview(
  context: vscode.ExtensionContext, profiles: TerminalProfiles, terminals: TerminalAccounts, audit?: AuditLog
): void {
  let session: { terminal: vscode.Terminal; name: string; folder: string } | undefined;
  let busy = false;

  async function pickAccount(): Promise<TerminalProfile | undefined> {
    const accounts = (await profiles.list('claude')).filter(profile => !profile.disabled);
    if (!accounts.length) {
      const add = 'Add Claude Code Account';
      if (await vscode.window.showWarningMessage('Remote SDLC review needs a Claude Code account signed in with claude.ai.', add) === add) {
        await vscode.commands.executeCommand('xdevAi.claude.addAccount');
      }
      return undefined;
    }
    if (accounts.length === 1) return accounts[0];
    const items = accounts.map(profile => {
      const usage = terminals.usage.usage(terminalProfileId(profile));
      return {
        label: profile.name,
        description: [usage?.signedOut ? 'Sign-in required' : usage?.plan, profile.tags?.map(tag => `#${tag}`).join(' ')].filter(Boolean).join(' · '),
        profile
      };
    });
    return (await vscode.window.showQuickPick(items, {
      title: 'Start Remote SDLC Review', placeHolder: 'Which Claude Code account opens the session? Use your own account.'
    }))?.profile;
  }

  async function settingsProblems(profile: TerminalProfile, folder: string) {
    const files = [
      join(profile.configDir, 'settings.json'),
      join(folder, '.claude', 'settings.json'),
      join(folder, '.claude', 'settings.local.json')
    ];
    const found: { file: string; finding: SettingsFinding }[] = [];
    for (const file of files) {
      const finding = checkClaudeSettings(await readText(file));
      if (finding) found.push({ file, finding });
    }
    return found;
  }

  async function start(bypass: boolean): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await run(bypass);
    } finally {
      busy = false;
    }
  }

  async function run(bypass: boolean): Promise<void> {
    const folder = await pickWorkspaceFolder('Start Remote SDLC Review in which folder?');
    if (folder === null) return;
    if (!folder) {
      void vscode.window.showErrorMessage('Open the project folder before starting a remote SDLC review.');
      return;
    }
    if (folder.uri.scheme !== 'file') {
      void vscode.window.showErrorMessage('Remote SDLC review needs a folder on disk.');
      return;
    }
    if (!vscode.workspace.isTrusted) {
      const trust = 'Manage Workspace Trust';
      if (await vscode.window.showErrorMessage('Trust this folder first: xDev AI MCP runs only in a trusted workspace.', trust) === trust) {
        await vscode.commands.executeCommand('workbench.trust.manage');
      }
      return;
    }
    const control = mcpControl();
    if (!control) {
      void vscode.window.showErrorMessage('xDev AI MCP is not available in this window. Reload the window and try again.');
      return;
    }

    if (session && vscode.window.terminals.includes(session.terminal) && session.terminal.exitStatus === undefined) {
      const show = 'Show Session';
      const another = 'Start Another';
      const choice = await vscode.window.showInformationMessage(
        `A remote SDLC review is already open: “${session.name}”.`, { modal: true, detail: 'A second session uses the same account and board. Usually you want the one that is open.' }, show, another);
      if (choice === show) {
        session.terminal.show();
        return;
      }
      if (choice !== another) return;
    }

    const profile = await pickAccount();
    if (!profile) return;
    const id = terminalProfileId(profile);
    if (terminals.usage.usage(id)?.signedOut) {
      const signIn = 'Sign In';
      if (await vscode.window.showWarningMessage(`“${profile.name}” is signed out. Sign in with claude.ai, then start the review again.`, signIn) === signIn) {
        await terminals.perform('signIn', id);
      }
      return;
    }

    const preferred = vscode.workspace.getConfiguration('xdevAi').get<string>('claudeExecutable', '').trim();
    const cli = await findTerminalExecutable('claude', preferred);
    if (!cli) {
      void vscode.window.showErrorMessage(preferred
        ? 'Set xdevAi.claudeExecutable to an absolute path of the Claude Code CLI.'
        : 'Claude Code CLI was not found. Install it, then start the review again.');
      return;
    }
    const support = cliSupport(await claudeHelp(cli, profile));
    if (!support.remoteControl || !support.askMode) {
      void vscode.window.showErrorMessage(
        `This Claude Code CLI has no ${support.remoteControl ? '--permission-mode' : '--remote-control'} option. Run “claude update” in a terminal, then try again.`);
      return;
    }
    if (bypass && !support.bypassMode) {
      void vscode.window.showErrorMessage('This Claude Code CLI has no bypassPermissions mode. Run “claude update” in a terminal, then try again.');
      return;
    }
    const mode = bypass ? support.bypassMode! : support.askMode;

    const problems = await settingsProblems(profile, folder.uri.fsPath);
    const blocking = problems.filter(({ finding }) => finding.allowRules.length || finding.unreadable);
    if (blocking.length) {
      const first = blocking[0];
      const open = 'Open File';
      const lines = blocking.map(({ file, finding }) => finding.unreadable
        ? `${file}: not valid JSON.`
        : `${file}: ${finding.allowRules.join(', ')}`);
      if (await vscode.window.showErrorMessage('Claude Code is set to approve xDev AI requests without asking you.', {
        modal: true,
        detail: `${lines.join('\n')}\n\nThese permission rules let the session approve plans and stages for you. Remove them from permissions.allow, then start the review again.`
      }, open) === open) await vscode.window.showTextDocument(vscode.Uri.file(first.file));
      return;
    }

    const changes = mcpChanges(mcpState());
    const name = sessionName(folder.name);
    const notes = [
      ...problems.filter(({ finding }) => finding.skipsPrompts).map(({ file, finding }) =>
        `• ${file} sets defaultMode ${finding.skipsPrompts}. This session starts in ${mode} mode instead.`),
      ...problems.filter(({ finding }) => finding.hooks).map(({ file }) =>
        `• ${file} has PreToolUse hooks that see xDev AI tools. Check that none of them approves on your behalf.`)
    ];
    const begin = bypass ? 'Start with Bypass' : 'Start Review';
    const ask = (message: string, options: vscode.MessageOptions, item: string) => bypass
      ? vscode.window.showWarningMessage(message, options, item) : vscode.window.showInformationMessage(message, options, item);
    const choice = await ask(`Start a remote SDLC review of ${folder.name}${bypass ? ' with bypass permissions' : ''}?`, {
      modal: true,
      detail: [
        `Claude Code opens with “${profile.name}” as Remote Control session “${name}”, in ${mode} permission mode. Open it from claude.ai/code or the Claude app and review from there.`,
        ...(bypass ? ['File edits and commands run on this machine without asking. Approving plans, stages, merges, pushes, and deploys still asks you: the session adds an ask rule for each xDev AI approval tool, which bypass mode keeps.'] : []),
        changes.length
          ? `xDev AI MCP settings that change:\n${changes.map(change => `• ${change.label}: ${change.from} → ${change.to}`).join('\n')}`
          : 'xDev AI MCP is already set up for this.',
        'The session asks you before every approval. Use your own account; Remote Control needs a claude.ai sign-in.',
        ...(notes.length ? [notes.join('\n')] : [])
      ].join('\n\n')
    }, begin);
    if (choice !== begin) return;

    try {
      const values: Record<string, unknown> = {};
      for (const change of changes) values[change.key] = mcpChangeValue(change, 0);
      const port = await control.configureFolder(values, 'Remote SDLC review', folder.uri.fsPath);
      const terminal = await terminals.launch(id, {
        args: launchArguments(name, mode, folder.name, bypass),
        name: `Claude Code · ${name}${bypass ? ' · Bypass' : ''}`,
        cwd: folder.uri,
        ...(bypass ? { settings: approvalAskSettings() } : {})
      });
      if (!terminal) return;
      session = { terminal, name, folder: folder.name };
      void audit?.record('user', 'remote_review_start', true, { folder: folder.name, account: profile.name, port, bypass, changes: changes.map(change => change.key) });
      const how = 'How to Connect';
      void vscode.window.showInformationMessage(
        `Remote SDLC review started: “${name}”. In the terminal, answer the first prompts (trust this folder, use the xdev_ai server). Then open the session in claude.ai/code or the Claude app.`, how
      ).then(picked => {
        if (picked === how) return vscode.env.openExternal(vscode.Uri.parse('https://code.claude.com/docs/en/remote-control'));
      });
    } catch (error) {
      void audit?.record('user', 'remote_review_start', false, { folder: folder.name, bypass }, error);
      void vscode.window.showErrorMessage(`The remote SDLC review did not start. ${error instanceof Error ? error.message : ''}`);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('xdevAi.startRemoteReview', () => start(false)),
    vscode.commands.registerCommand('xdevAi.startRemoteReviewBypass', () => start(true)),
    vscode.window.onDidCloseTerminal(terminal => {
      if (terminal === session?.terminal) session = undefined;
    })
  );
}
