import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Accounts } from './accounts';
import type { TerminalAccounts } from './ai-terminal';
import type { AuditLog } from './audit';
import type { GitBashHolder } from './git-bash-holder';
import { mcpControl, onMcpChanged } from './mcp-control';
import { knowledgeNotice } from './knowledge';
import { knowledgeBehind } from './knowledge-command';
import { overviewData, overviewPage, type Overview } from './overview';
import type { SquadChat } from './squad-chat';
import { terminalProfileId, type TerminalProfiles } from './terminal-profiles';

/** Commands a button of the overview may run, and whether each takes an account id. */
const commands: Record<string, boolean> = {
  'xdevAi.openTerminal': true, 'xdevAi.signInTerminal': true,
  'xdevAi.checkAccountHealth': false, 'xdevAi.addAiAccount': false, 'xdevAi.squad.board': false, 'xdevAi.squad.open': false,
  'xdevAi.squad.workflow': false, 'xdevAi.sdlc.report': false, 'xdevAi.squad.memory': false, 'xdevAi.squad.customizations': false,
  'xdevAi.squad.project': false, 'xdevAi.manageMcp': false, 'xdevAi.showAuditLog': false
};
const refreshMs = 5_000;

/**
 * The overview: one page for the accounts, AI terminals, workflow, runs, MCP, and recent changes of this window.
 * The same picture is what `xdev_overview` returns to an MCP client.
 */
export function registerOverview(
  context: vscode.ExtensionContext, squad: SquadChat, accounts: Accounts, profiles: TerminalProfiles, terminals: TerminalAccounts, audit: AuditLog,
  gitBash?: Pick<GitBashHolder, 'state' | 'since'>
): { data(): Promise<Overview> } {
  let panel: vscode.WebviewPanel | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  /** A per-role setting of Squad, such as the model of each role; only short plain names are shown. */
  const roleSetting = (key: string): Record<string, string | undefined> => {
    const value = vscode.workspace.getConfiguration('xdevAi.squad').get<Record<string, unknown>>(key, {});
    return Object.fromEntries(Object.entries(value ?? {}).filter(([, item]) => typeof item === 'string' && /^[\w.:[\]-]{1,80}$/.test(item))) as Record<string, string>;
  };

  async function data(): Promise<Overview> {
    const [list, api, roles, artifacts, entries] = await Promise.all([
      profiles.list(), accounts.read(), squad.roster(), squad.artifacts?.list().catch(() => []) ?? [], audit.read(20)
    ]);
    const snapshot = squad.snapshot();
    return overviewData({
      quotaAlertPercent: vscode.workspace.getConfiguration('xdevAi').get<number>('quotaAlertPercent', 90),
      accounts: list.map(profile => ({ profile, usage: terminals.usage.usage(terminalProfileId(profile)) })),
      apiProfiles: api.accounts.map(({ id, name, provider, model }) => ({ name, provider, model, active: id === api.activeId })),
      terminals: terminals.openTerminals(),
      runs: snapshot.runs, busyRuns: snapshot.busyRuns, currentStep: run => squad.currentStep(run),
      plan: snapshot.plan, workflow: snapshot.workflow, roles,
      notices: [knowledgeNotice(knowledgeBehind())].filter((notice): notice is string => Boolean(notice)),
      roleModels: roleSetting('workerModels'), roleEfforts: roleSetting('workerEfforts'),
      library: { memory: squad.memory.read().length, skills: squad.customizations.read().skills.length, artifacts: artifacts.length },
      mcp: mcpControl()?.state(), audit: entries,
      team: squad.teamRequests?.summary ? { ...squad.teamRequests.summary(), requests: squad.teamRequests.waiting().map(({ from, summary }) => ({ from, summary })) } : undefined,
      gitBash: gitBash && { holder: gitBash.state(), since: gitBash.since() }
    });
  }

  let posting = false;
  async function post(): Promise<void> {
    if (!panel?.visible || posting) return;
    posting = true;
    try {
      const overview = await data();
      void panel?.webview.postMessage({ type: 'overview', overview });
    } catch (error) {
      void panel?.webview.postMessage({ type: 'error', error: error instanceof Error ? error.message : 'Could not load the overview.' });
    } finally {
      posting = false;
    }
  }

  async function run(command: unknown, arg: unknown): Promise<void> {
    try {
      if (command === 'refresh') {
        await terminals.usage.refresh(true);
      } else if (command === 'reopenTerminals') {
        const opened = await terminals.reopenTerminals();
        if (!opened) void vscode.window.showInformationMessage('Every remembered AI terminal is open.');
      } else if (command === 'teamSync') {
        if (!squad.teamRequests?.sync) throw new Error('Turn on xdevAi.squad.team.enabled to share the board with your team.');
        await squad.teamRequests.sync();
      } else if (command === 'teamSettings') {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'xdevAi.squad.team');
      } else if (command === 'closeTerminal') {
        if (typeof arg === 'string') terminals.closeTerminal(arg);
      } else if (typeof command === 'string' && Object.hasOwn(commands, command)) {
        if (commands[command] && typeof arg !== 'string') return;
        await vscode.commands.executeCommand(command, ...(commands[command] ? [arg] : []));
      }
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'The overview could not do that.');
    }
    await post();
  }

  function open(): void {
    if (panel) {
      panel.reveal();
      return;
    }
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    const created = panel = vscode.window.createWebviewPanel('xdevAi.overview', 'xDev AI Overview', vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true
    });
    const uri = (file: string) => created.webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
    created.webview.html = overviewPage({
      cspSource: created.webview.cspSource, nonce: randomBytes(16).toString('base64'), script: uri('overview.js'), style: uri('overview.css')
    });
    created.webview.onDidReceiveMessage(message => {
      if (message?.type === 'ready') return post();
      if (message?.type === 'command') return run(message.command, message.arg);
    });
    created.onDidChangeViewState(() => void post());
    // Squad state has no change event across windows, so the page also refreshes on a timer while it is shown.
    timer = setInterval(() => void post(), refreshMs);
    created.onDidDispose(() => {
      clearInterval(timer);
      if (panel === created) panel = undefined;
    });
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('xdevAi.overview', open),
    terminals.onDidChange(() => void post()),
    terminals.usage.onDidChange(() => void post()),
    onMcpChanged(() => void post()),
    vscode.window.onDidOpenTerminal(() => void post()),
    vscode.window.onDidCloseTerminal(() => void post()),
    { dispose() { clearInterval(timer); panel?.dispose(); } }
  );
  return { data };
}
