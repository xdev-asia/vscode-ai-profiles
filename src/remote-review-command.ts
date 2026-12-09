import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import * as vscode from 'vscode';
import { pickWorkspaceFolder, type TerminalAccounts } from './ai-terminal';
import type { AuditLog } from './audit';
import { mcpControl } from './mcp-control';
import {
  approvalAskSettings, checkClaudeSettings, cliSupport, launchArguments, mcpChanges, mcpChangeValue, readRemoteReviews, remoteReviewsKey,
  resumeArguments, sessionName, type McpState, type RemoteReviewRecord, type SettingsFinding
} from './remote-review';
import { hasClaudeConversation } from './terminal-restore';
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
 * whose lead asks the reviewer before every approval. A review that was open when VS Code closed is remembered, and
 * the person can continue its conversation after the restart; it never starts again by itself.
 */
export function registerRemoteReview(
  context: vscode.ExtensionContext, profiles: TerminalProfiles, terminals: TerminalAccounts, audit?: AuditLog
): void {
  let session: { terminal: vscode.Terminal; name: string; folder: string } | undefined;
  let busy = false;
  /** The open review terminals of this window, each with the session id of its record. */
  const open = new Map<vscode.Terminal, string>();
  const remember = () => vscode.workspace.getConfiguration('xdevAi').get<boolean>('restoreTerminals', true);
  const records = () => readRemoteReviews(context.workspaceState.get(remoteReviewsKey));
  const saveRecords = (next: RemoteReviewRecord[]) => context.workspaceState.update(remoteReviewsKey, next.length ? readRemoteReviews(next) : undefined);
  const forget = (sessionId: string) => saveRecords(records().filter(record => record.sessionId !== sessionId));
  const terminalName = (name: string, bypass: boolean) => `Claude Code · ${name}${bypass ? ' · Bypass' : ''}`;
  const folderOf = (record: RemoteReviewRecord) => vscode.workspace.workspaceFolders
    ?.find(folder => folder.uri.scheme === 'file' && relative(folder.uri.fsPath, record.cwd) === '');
  /** Remembered reviews with no terminal in this window. */
  const closed = () => records().filter(record => ![...open.values()].includes(record.sessionId));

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

  async function start(bypass: boolean, resume?: RemoteReviewRecord): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await run(resume ? resume.bypass : bypass, resume);
    } finally {
      busy = false;
    }
  }

  async function run(bypass: boolean, resume?: RemoteReviewRecord): Promise<void> {
    const folder = resume ? folderOf(resume) : await pickWorkspaceFolder('Start Remote SDLC Review in which folder?');
    if (folder === null) return;
    if (resume && !folder) {
      await forget(resume.sessionId);
      void vscode.window.showErrorMessage(`The folder of the remote SDLC review “${resume.name}” is no longer in this workspace.`);
      return;
    }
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

    if (!resume) {
      // A review of this folder that was open before: continue its conversation, or start a new one in its place.
      const earlier = closed().filter(record => record.bypass === bypass && relative(folder.uri.fsPath, record.cwd) === '').at(-1);
      if (earlier) {
        const keep = 'Continue It';
        const fresh = 'Start New';
        const choice = await vscode.window.showInformationMessage(
          `A remote SDLC review of ${folder.name} was open before: “${earlier.name}”.`,
          { modal: true, detail: 'Continue it to keep the conversation with the lead. A new review starts without it.' }, keep, fresh);
        if (choice === keep) resume = earlier;
        else if (choice === fresh) await forget(earlier.sessionId);
        else return;
      }
    }

    const saved = resume;
    const profile = saved
      ? (await profiles.list('claude')).find(candidate => terminalProfileId(candidate) === saved.profileId && !candidate.disabled)
      : await pickAccount();
    if (!profile) {
      if (saved) {
        await forget(saved.sessionId);
        void vscode.window.showErrorMessage(`The account of the remote SDLC review “${saved.name}” is no longer available. Start a new review.`);
      }
      return;
    }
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
    const name = saved?.name ?? sessionName(folder.name);
    const sessionId = saved?.sessionId ?? randomUUID();
    // The saved conversation is continued when Claude Code kept one; a review closed before its first message starts again.
    const continued = Boolean(saved) && await hasClaudeConversation(profile.configDir, sessionId);
    const others = (vscode.workspace.workspaceFolders ?? []).filter(other => other !== folder && other.uri.scheme === 'file');
    const notes = [
      ...problems.filter(({ finding }) => finding.skipsPrompts).map(({ file, finding }) =>
        `• ${file} sets defaultMode ${finding.skipsPrompts}. This session starts in ${mode} mode instead.`),
      ...problems.filter(({ finding }) => finding.hooks).map(({ file }) =>
        `• ${file} has PreToolUse hooks that see xDev AI tools. Check that none of them approves on your behalf.`)
    ];
    const begin = continued ? (bypass ? 'Continue with Bypass' : 'Continue Review') : bypass ? 'Start with Bypass' : 'Start Review';
    const ask = (message: string, options: vscode.MessageOptions, item: string) => bypass
      ? vscode.window.showWarningMessage(message, options, item) : vscode.window.showInformationMessage(message, options, item);
    const choice = await ask(`${continued ? 'Continue the' : 'Start a'} remote SDLC review of ${folder.name}${bypass ? ' with bypass permissions' : ''}?`, {
      modal: true,
      detail: [
        `Claude Code opens with “${profile.name}” as Remote Control session “${name}”, in ${mode} permission mode. Open it from claude.ai/code or the Claude app and review from there.`,
        ...(continued ? ['The conversation with the lead continues where it stopped.'] : []),
        ...(bypass ? ['File edits and commands run on this machine without asking. Approving plans, stages, merges, pushes, and deploys still asks you: the session adds an ask rule for each xDev AI approval tool, which bypass mode keeps.'] : []),
        ...(others.length ? [`The session also works in the other folders of this workspace: ${others.map(other => other.name).join(', ')}.`] : []),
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
      const options = { sessionId, addDirs: others.map(other => other.uri.fsPath) };
      const terminal = await terminals.launch(id, {
        args: continued ? resumeArguments(name, mode, folder.name, bypass, options) : launchArguments(name, mode, folder.name, bypass, options),
        name: terminalName(name, bypass),
        cwd: folder.uri,
        ...(bypass ? { settings: approvalAskSettings() } : {})
      });
      if (!terminal) return;
      session = { terminal, name, folder: folder.name };
      open.set(terminal, sessionId);
      // Remembered while the terminal is open, so the review can be continued after VS Code restarts.
      if (remember()) {
        await saveRecords([...records().filter(record => record.sessionId !== sessionId), { sessionId, profileId: id, cwd: folder.uri.fsPath, bypass, name }]);
      } else if (saved) await forget(sessionId);
      void audit?.record('user', 'remote_review_start', true, { folder: folder.name, account: profile.name, port, bypass, continued, changes: changes.map(change => change.key) });
      const how = 'How to Connect';
      void vscode.window.showInformationMessage(
        `Remote SDLC review ${continued ? 'continued' : 'started'}: “${name}”. In the terminal, answer the first prompts (trust this folder, use the xdev_ai server). Then open the session in claude.ai/code or the Claude app.`, how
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
      const sessionId = open.get(terminal);
      if (!sessionId) return;
      open.delete(terminal);
      const reason = terminal.exitStatus?.reason;
      // A review that VS Code closes on shutdown stays remembered; one that the person or its CLI ended does not.
      if (reason === vscode.TerminalExitReason.User || reason === vscode.TerminalExitReason.Process
        || reason === vscode.TerminalExitReason.Extension) void forget(sessionId);
    })
  );

  // Reviews that were open when VS Code closed. Nothing starts by itself: the person chooses, and Continue runs
  // every check of a new review again, with the bypass warning for a bypass session.
  if (!remember()) void saveRecords([]);
  else {
    for (const record of records()) {
      // After an extension host restart the terminal is still there.
      const alive = vscode.window.terminals.find(terminal => terminal.name === terminalName(record.name, record.bypass) && terminal.exitStatus === undefined);
      if (alive) {
        open.set(alive, record.sessionId);
        session = { terminal: alive, name: record.name, folder: folderOf(record)?.name ?? record.name };
        continue;
      }
      const go = 'Continue';
      const drop = 'Forget';
      void vscode.window.showInformationMessage(
        `Remote SDLC review “${record.name}”${record.bypass ? ' (bypass permissions)' : ''} was open when VS Code closed. Continue it?`, go, drop
      ).then(choice => {
        if (choice === go) return start(record.bypass, record);
        if (choice === drop) return forget(record.sessionId);
      });
    }
  }
}
