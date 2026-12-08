import * as vscode from 'vscode';
import { pickWorkspaceFolder } from './ai-terminal';
import type { AuditLog } from './audit';
import type { SquadChat } from './squad-chat';
import { terminalProviderIds, terminalProviders } from './terminal-profiles';
import {
  findSpecify, hasSpecKit, listSpecs, specifyArguments, specKitFolder, specKitInstallCommand, specKitInstallUrl, specKitIntegrations
} from './spec-kit';
import type { TerminalProvider } from './terminal-profiles';

/**
 * GitHub Spec Kit commands: set a folder up with the specify CLI in a terminal the user can answer, and start an SDLC
 * workflow from a spec Spec Kit wrote.
 */
export function registerSpecKit(context: vscode.ExtensionContext, squad: SquadChat, audit?: AuditLog): void {
  /** Runs specify in a visible terminal: it asks before it writes into a folder that has files, and the user answers there. */
  function openTerminal(folder: vscode.WorkspaceFolder, executable: string, args: string[], provider: TerminalProvider, source: 'user' | 'mcp'): void {
    const windowsScript = process.platform === 'win32' && /\.cmd$/i.test(executable);
    const terminal = vscode.window.createTerminal({
      name: `Spec Kit · ${folder.name}`,
      cwd: folder.uri,
      shellPath: windowsScript ? process.env.ComSpec || 'cmd.exe' : executable,
      shellArgs: windowsScript ? ['/d', '/c', executable, ...args] : args
    });
    terminal.show();
    void audit?.record(source, 'spec_kit_setup', true, { folder: folder.name, integration: specKitIntegrations[provider], command: args[0] });
  }

  // For MCP clients: the same setup, without pickers or dialogs. The tool asks the user first.
  const localFolders = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
  squad.specKit = {
    async status(name) {
      const folders = localFolders();
      const folder = specKitFolder(folders, name);
      const [installed, specs] = await Promise.all([hasSpecKit(folder.uri.fsPath), listSpecs(folder.uri.fsPath)]);
      return { folder: folder.name, installed, specs: specs.map(path => ({ name: path.split('/')[1], path })), folders: folders.map(item => item.name) };
    },
    async setUp(agent, name) {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to set up GitHub Spec Kit.');
      if (!terminalProviderIds.includes(agent)) throw new Error(`Set Spec Kit up for one of: ${terminalProviderIds.join(', ')}.`);
      const folder = specKitFolder(localFolders(), name);
      const executable = await findSpecify();
      if (!executable) {
        return `The specify CLI of GitHub Spec Kit was not found. The user installs it with “${specKitInstallCommand}” (${specKitInstallUrl}); then call this again.`;
      }
      const installed = await hasSpecKit(folder.uri.fsPath);
      const args = specifyArguments(agent, process.platform, installed);
      return {
        folder: folder.name, path: folder.uri.fsPath, installed,
        command: [executable, ...args].map(part => /\s/.test(part) ? `"${part}"` : part).join(' '),
        open: () => openTerminal(folder, executable, args, agent, 'mcp')
      };
    }
  };

  async function setUp(): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showErrorMessage('Trust this workspace to set up GitHub Spec Kit.');
      return;
    }
    const folder = await pickWorkspaceFolder('Set up GitHub Spec Kit in which folder?');
    if (folder === null) return;
    if (!folder || folder.uri.scheme !== 'file') {
      void vscode.window.showErrorMessage('Open a local folder to set up GitHub Spec Kit.');
      return;
    }
    const agent = await vscode.window.showQuickPick(terminalProviderIds.map(provider => ({
      label: terminalProviders[provider].name, description: `--integration ${specKitIntegrations[provider]}`, provider
    })), { title: 'Add the Spec Kit commands for which agent?', ignoreFocusOut: true });
    if (!agent) return;
    const executable = await findSpecify();
    if (!executable) {
      const choice = await vscode.window.showWarningMessage(
        'The specify CLI of GitHub Spec Kit was not found. Install it with uv, then run this command again.',
        'Install with uv', 'Open Install Guide');
      if (choice === 'Install with uv') {
        const terminal = vscode.window.createTerminal({ name: 'Spec Kit · install', cwd: folder.uri });
        terminal.show();
        terminal.sendText(specKitInstallCommand);
      } else if (choice === 'Open Install Guide') {
        void vscode.env.openExternal(vscode.Uri.parse(specKitInstallUrl));
      }
      return;
    }
    const installed = await hasSpecKit(folder.uri.fsPath);
    const args = specifyArguments(agent.provider, process.platform, installed);
    openTerminal(folder, executable, args, agent.provider, 'user');
    void vscode.window.showInformationMessage(
      `Spec Kit is ${installed ? 'adding the commands for' : 'setting up'} ${terminalProviders[agent.provider].name} in ${folder.name}. ` +
      'In the agent, write the spec with /speckit.specify, then run “Start SDLC Workflow from Spec”.');
  }

  async function startWorkflow(): Promise<void> {
    // The Squad workflow belongs to the first workspace folder, so its specs are the ones it can start from.
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || folder.uri.scheme !== 'file') {
      void vscode.window.showErrorMessage('Open a local folder to start a workflow from a spec.');
      return;
    }
    const specs = await listSpecs(folder.uri.fsPath);
    if (!specs.length) {
      const choice = await vscode.window.showInformationMessage(
        `${folder.name} has no specs/<feature>/spec.md yet. Set up GitHub Spec Kit, then write a spec with /speckit.specify.`,
        'Set Up Spec Kit');
      if (choice) void vscode.commands.executeCommand('xdevAi.specKit.setUp');
      return;
    }
    const pick = await vscode.window.showQuickPick([...specs].reverse().map(path => ({ label: path.split('/')[1], detail: path, path })), {
      title: `Start an SDLC workflow from which spec in ${folder.name}?`, ignoreFocusOut: true
    });
    if (!pick) return;
    const brief = await vscode.window.showInputBox({
      title: 'Add to the brief (optional)',
      prompt: 'Anything the spec does not say, such as a deadline or a constraint. Leave empty to use the spec alone.',
      ignoreFocusOut: true
    });
    if (brief === undefined) return;
    try {
      await squad.startWorkflowFromSpec(pick.path, brief);
      void audit?.record('user', 'workflow_start_spec', true, { folder: folder.name, spec: pick.path });
      void vscode.commands.executeCommand('xdevAi.squad.focus').then(undefined, () => undefined);
      void vscode.window.showInformationMessage(`SDLC workflow started from ${pick.path}. Review the Requirements draft in Squad.`);
    } catch (error) {
      void audit?.record('user', 'workflow_start_spec', false, { folder: folder.name, spec: pick.path }, error);
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('xdevAi.specKit.setUp', setUp),
    vscode.commands.registerCommand('xdevAi.specKit.startWorkflow', startWorkflow)
  );
}
