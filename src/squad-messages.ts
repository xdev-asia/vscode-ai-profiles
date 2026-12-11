/** The messages the webviews of the Squad view and the Squad Board send, and what each does. */

import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import * as vscode from 'vscode';
import { terminalProfileId, type TerminalProfiles } from './terminal-profiles';
import { isRole, noteLimit, readTask, roles, type Role, type SquadStore } from './squad';
import { checksStopped, type RunRecord, type RunTree, type SquadChat, type TerminalKnowledge } from './squad-chat';
import { mcpControl } from './mcp-control';
import { artifactContentLimit, artifactKinds, artifactLink, type SquadArtifacts } from './squad-artifacts';
import type { TeamSync } from './team-sync';
import { memoryTextLimit } from './squad-memory';
import { approval, workspaceFolder } from './squad-settings';
import { repoName } from './run-check';
import { cannotStopText, leaveRunningLabel } from './command-agreement';

/** What the messages of the Squad view act on: SquadChat, the seats, and what the view does with a dialog first. */
export interface MessageView {
  readonly teamChat: SquadChat;
  readonly store: SquadStore;
  readonly profiles: TerminalProfiles;
  readonly running: ReadonlyMap<Role, AbortController>;
  readonly errors: Map<Role, string>;
  refresh(): Promise<void>;
  profilesForBoard(): Promise<{ id: string }[]>;
  startRequest(role: Role, profileId: string, brief: string): Promise<void>;
  saveSetupValue(key: unknown, raw: unknown): Promise<void>;
  applySetupPreset(): Promise<string>;
  addMcp(): Promise<void>;
  removeMcp(name: unknown): Promise<void>;
  checkStorage(): Promise<void>;
  cleanStorage(): Promise<void>;
  requireRun(id: unknown): RunRecord;
  pickTree(id: unknown, title: string): Promise<RunTree | undefined>;
  showRunDiff(id: unknown): Promise<void>;
  openRunFile(id: unknown, file: unknown, repo: unknown): Promise<void>;
  mergeRun(id: unknown): Promise<void>;
  pushRun(id: unknown): Promise<void>;
  deployRun(id: unknown): Promise<void>;
  checkHealth(id: unknown, report: boolean, required?: boolean): Promise<string[]>;
  terminalStep(id: unknown, brief: unknown): Promise<{ knowledge: TerminalKnowledge }>;
  resumeSession(id: unknown, sessionId: unknown): Promise<{ knowledge: TerminalKnowledge }>;
  showTranscript(id: unknown, sessionId: unknown): Promise<void>;
  openWorkflowReport(): Promise<void>;
  syncProfiles(): Promise<number>;
  syncFolder(): Promise<void>;
  requireArtifacts(): SquadArtifacts;
}

/** A message from the Squad view's webview. What it returns goes back to the webview with the settled message. */
export async function receiveViewMessage(view: MessageView, input: unknown): Promise<unknown> {
  if (!input || typeof input !== 'object') return;
  const message = input as Record<string, unknown>;
  if (message.type === 'workspace') return updateWorkflowOrCustomizations(view, message);
  if (message.type === 'mcp') {
    const mcp = mcpControl();
    if (!mcp) throw new Error('xDev AI MCP is not available in this window.');
    switch (message.action) {
      case 'setup': return mcp.setUpFolder(typeof message.folder === 'string' ? message.folder : undefined);
      case 'start': return mcp.start();
      case 'stop': return mcp.stop();
      case 'copy': return mcp.copyConfiguration();
      case 'set': return mcp.set(message.key, message.value);
      case 'rotate': return vscode.commands.executeCommand('xdevAi.rotateMcpToken');
      case 'audit': return vscode.commands.executeCommand('xdevAi.showAuditLog');
      case 'restart': return mcp.restart();
      default: return;
    }
  }
  if (message.type === 'project') {
    switch (message.action) {
      case 'editSettings': return vscode.commands.executeCommand('workbench.action.openWorkspaceSettingsFile');
      case 'saveSetting': return view.saveSetupValue(message.key, message.value);
      case 'applyPreset': {
        const text = await view.applySetupPreset();
        if (text) void vscode.window.showInformationMessage(text);
        return;
      }
      case 'openMcpFile': {
        const folder = workspaceFolder();
        if (!folder || !existsSync(join(folder, '.mcp.json'))) throw new Error('This project has no .mcp.json.');
        return vscode.window.showTextDocument(vscode.Uri.file(join(folder, '.mcp.json')));
      }
      case 'addMcp': return view.addMcp();
      case 'removeMcp': return view.removeMcp(message.name);
      case 'checkStorage':
        // Measuring can take a while on a large project; the tab updates when it finishes.
        void view.checkStorage();
        return;
      case 'cleanStorage': return view.cleanStorage();
    }
    return;
  }
  if (message.type === 'squadChat') {
    switch (message.action) {
      case 'send':
        await view.teamChat.send(message.text);
        return;
      case 'approve':
        await view.teamChat.approve(message.id, undefined, message.approver ?? approval().approver,message.repos ?? message.repo);
        return;
      case 'discard': return view.teamChat.discard(message.id);
      case 'stop': return view.teamChat.cancel(typeof message.id === 'string' && message.id ? message.id : undefined);
      case 'newChat': return view.teamChat.newChat();
      case 'openChat': return view.teamChat.openChat(message.id);
      case 'deleteChat': {
        const choice = await vscode.window.showWarningMessage('Delete this chat? Its worker runs are kept.', { modal: true }, 'Delete');
        return choice === 'Delete' ? view.teamChat.deleteChat(message.id) : undefined;
      }
      case 'runDiff': return view.showRunDiff(message.id);
      case 'runChanges': return { id: message.id, files: await view.teamChat.changes(message.id) };
      case 'runOpenFile': return view.openRunFile(message.id, message.file, message.repo);
      case 'runDiscard': {
        const { record, tree } = view.teamChat.runTree(message.id, message.repo);
        if (typeof message.file !== 'string') return;
        const discard = 'Discard changes';
        if (await vscode.window.showWarningMessage(`Discard the changes to ${message.file}?`, {
          modal: true, detail: `The file goes back to how it was before the run on ${tree.branch}.${record.status === 'active' ? '' : ' A new local commit records view.'}`
        }, discard) !== discard) return;
        await view.teamChat.discardFile(record.id, message.file, tree.target);
        return { id: record.id, files: await view.teamChat.changes(record.id) };
      }
      case 'runRequestChanges':
        await view.teamChat.requestChanges(message.id, message.text, message.repo);
        return;
      case 'runPush': return view.pushRun(message.id);
      case 'runDeploy': return view.deployRun(message.id);
      case 'runHealth': return view.checkHealth(message.id, true);
      case 'runDeployLink': {
        const tree = view.teamChat.runTree(message.id, message.repo).tree;
        if (!tree.deploy?.url) throw new Error('This deploy has no merge request link.');
        await vscode.env.openExternal(vscode.Uri.parse(tree.deploy.url));
        return;
      }
      case 'runLink': {
        const tree = view.teamChat.runTree(message.id, message.repo).tree;
        if (!tree.pushed?.url) throw new Error('This branch has no merge request link yet.');
        await vscode.env.openExternal(vscode.Uri.parse(tree.pushed.url));
        return;
      }
      case 'runOpen': {
        const tree = await view.pickTree(message.id, 'Open which repository of this run?');
        if (tree) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(tree.path), { forceNewWindow: true });
        return;
      }
      case 'runResume': return view.resumeSession(message.id, message.session);
      case 'runTranscript': return view.showTranscript(message.id, message.session);
      case 'stepAnswer':
        await view.teamChat.runStep(message.id, undefined, undefined, message.answer ?? '');
        return;
      case 'runMerge': return view.mergeRun(message.id);
      case 'runVerify':
        // The verify commands can take minutes, so the view is not held until they end; the run shows that they run.
        void view.teamChat.verifyRun(message.id).then(() => undefined, error => {
          // The person stopped them; the run shows that it is not checked.
          if (error instanceof Error && error.message === checksStopped) return;
          void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'The checks could not run.');
        }).then(() => view.refresh());
        return;
      case 'runCombine':
        await view.teamChat.combine(message.id);
        return;
      case 'runResolve':
        await view.teamChat.resolveConflicts(message.id);
        return;
      case 'stepRun':
        await view.teamChat.runStep(message.id, message.brief);
        return;
      case 'stepTerminal': return view.terminalStep(message.id, message.brief);
      case 'stepDone': return view.teamChat.completeStep(message.id, message.summary);
      case 'stepSkip': return view.teamChat.skipStep(message.id);
      case 'runFinish': return view.teamChat.finish(message.id);
      case 'runRemove': {
        const run = view.requireRun(message.id);
        const trees = run.trees ?? [];
        const branch = trees[0]?.branch;
        const remove = branch ? (trees.length > 1 ? 'Remove worktrees' : 'Remove worktree') : 'Remove run';
        const pushed = trees.filter(tree => tree.pushed).map(tree => tree.target);
        // A service that nothing may stop: Remove is refused, and leaving it running is a second, explicit choice.
        const cannotStop = await view.teamChat.servicesThatCannotStop(run.id);
        const left = cannotStop.map(repoName);
        const answer = await vscode.window.showWarningMessage(branch ? `Remove the ${trees.length > 1 ? `${trees.length} worktrees` : 'worktree'} and local branch ${branch}?` : 'Remove this run?', {
          modal: true,
          detail: `${branch ? `Unmerged local changes on this branch are deleted.${pushed.length ? ' Branches already pushed stay on the remote.' : ''}` : 'Its replies stay in the chat.'}${left.length ? `\n\n${cannotStopText(left)}` : ''}`
        }, remove, ...(left.length ? [leaveRunningLabel] : []));
        if (answer === remove) await view.teamChat.removeRun(run.id);
        // Only the services the question named are left running.
        else if (answer === leaveRunningLabel && left.length) await view.teamChat.removeRun(run.id, { leaveServices: cannotStop });
        return;
      }
      case 'settings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'xdevAi.squad');
        return;
      case 'terminal': return receiveViewMessage(view, { type: 'terminal', role: message.role });
      case 'addProfile':
        await vscode.commands.executeCommand('xdevAi.addAiAccount');
        return;
      case 'knowledge':
        // The button of the knowledge line runs the command it stands for, which asks or shows progress and errors itself.
        // The chat is not held while Choose waits for its pick; the line is drawn again when the state changes.
        if (message.command === 'update' || message.command === 'choose') {
          void Promise.resolve(vscode.commands.executeCommand(`xdevAi.knowledge.${message.command}`)).then(undefined, () => undefined);
        }
        return;
      case 'assignAll': return receiveViewMessage(view, { type: 'assignAll', account: message.account });
    }
    return;
  }
  if (message.type === 'assignAll') {
    if (typeof message.account !== 'string' || !(await view.profilesForBoard()).some(profile => profile.id === message.account)) {
      throw new Error('That profile is no longer available.');
    }
    if (view.running.size) throw new Error('Wait for the API responses or cancel them.');
    await view.store.assignAll(message.account, roles);
    return;
  }
  if (!isRole(message.role)) return;
  const role = message.role;
  const seat = view.store.seat(role);

  switch (message.type) {
    case 'save': {
      if (view.running.has(role)) throw new Error('Wait for the API response or cancel the request.');
      const task = readTask(message);
      if (task.account && task.account !== seat.account) {
        const profiles = await view.profilesForBoard();
        if (!profiles.some(profile => profile.id === task.account)) throw new Error('That profile is no longer available.');
      }
      await view.store.save(role, task);
      view.errors.delete(role);
      break;
    }
    case 'handoff': {
      const { to, note } = message;
      if (!isRole(to) || to === role || typeof note !== 'string' || !note.trim() || note.length > noteLimit) {
        throw new Error('Choose a recipient and enter a handoff note.');
      }
      await view.store.handoff(role, to, note.trim());
      break;
    }
    case 'copy':
      if (seat.brief) await vscode.env.clipboard.writeText(seat.brief);
      break;
    case 'terminal':
    case 'usage': {
      const profile = (await view.profiles.list()).find(candidate => terminalProfileId(candidate) === seat.account);
      if (!profile) throw new Error('Assign an AI terminal profile first.');
      await vscode.commands.executeCommand(message.type === 'usage' ? 'xdevAi.checkUsage' : 'xdevAi.openTerminal', seat.account);
      break;
    }
    case 'run':
      if (!seat.brief || view.running.has(role)) return;
      await view.startRequest(role, seat.account, seat.brief);
      break;
    case 'stop':
      view.running.get(role)?.abort();
      break;
  }
}

async function updateWorkflowOrCustomizations(view: MessageView, message: Record<string, unknown>): Promise<void> {
  const squad = view.teamChat;
  const { id, step } = message;
  switch (message.action) {
    case 'start': return squad.startWorkflow(message.brief, message.issue);
    case 'approve': return squad.approveStage(id, step, message.output);
    case 'override': {
      const checks = squad.snapshot().workflow?.checks ?? [];
      const failed = checks.filter(check => !check.ok).length;
      const approve = 'Approve with Failing Checks';
      if (await vscode.window.showWarningMessage(checks.length ? `${failed} of ${checks.length} checks failed. Approve Verify anyway?` : 'No checks ran. Approve Verify anyway?', {
        modal: true, detail: 'The workflow records that this stage was approved with failing checks. Release can still ship the branch.'
      }, approve) === approve) await squad.approveStage(id, step, message.output, undefined, { override: true });
      return;
    }
    case 'draft':
    case 'plan':
    case 'verify':
      await squad.draftStage(id, step);
      return;
    case 'report': return view.openWorkflowReport();
    case 'stop': return squad.cancel();
    case 'copy': {
      const { instruction, brief, approved, skills } = squad.stageRequest(id, step);
      const text = [instruction, `Project brief\n${brief}`,
        ...approved.map(result => `${result.stage} · approved\n${result.result}`),
        ...skills.map(skill => `${skill.name}\n${skill.instructions}`)].join('\n\n');
      return vscode.env.clipboard.writeText(text);
    }
    case 'reset': {
      const reset = 'Reset Workflow';
      if (await vscode.window.showWarningMessage('Reset the current SDLC workflow?', {
        modal: true,
        detail: 'The brief and stage results will be removed. Messages already in Squad Chat remain there.'
      }, reset) === reset) await squad.resetWorkflow(id);
      return;
    }
    case 'saveSkill':
      await squad.customizations.saveSkill(message);
      await view.syncProfiles();
      return;
    case 'removeSkill': {
      const skill = squad.customizations.read().skills.find(candidate => candidate.id === id);
      const remove = 'Delete Skill';
      if (skill && await vscode.window.showWarningMessage(`Delete the skill “${skill.name}”?`, { modal: true }, remove) === remove) {
        await squad.customizations.removeSkill(id);
        await view.syncProfiles();
      }
      return;
    }
    case 'syncFolder': return view.syncFolder();
    case 'syncProfiles': {
      const count = await view.syncProfiles();
      void vscode.window.showInformationMessage(count
        ? `Enabled skills are available to ${count} Claude Code account${count === 1 ? '' : 's'}.`
        : 'Turn on xdevAi.squad.syncSkillsToProfiles and add a Claude Code account to share skills with workers.');
      return;
    }
    case 'addMemory': {
      const added = typeof message.text === 'string' ? await squad.memory.add([message.text], 'You') : 0;
      if (!added) throw new Error(`Enter a new memory note up to ${memoryTextLimit} characters.`);
      return;
    }
    case 'pinMemory':
      await squad.memory.edit(id, { pinned: message.pinned });
      return;
    case 'editMemory':
      await squad.memory.edit(id, { text: message.text });
      return;
    case 'removeMemory':
      await squad.memory.remove(id);
      return;
    case 'openArtifact': {
      const artifact = await view.requireArtifacts().read(id);
      await vscode.window.showTextDocument(vscode.Uri.file(view.requireArtifacts().file(artifact)), { preview: true });
      return;
    }
    case 'openArtifactLink': {
      const link = artifactLink((await view.requireArtifacts().read(id)).link);
      if (!link) throw new Error('This artifact has no claude.ai link.');
      await vscode.env.openExternal(vscode.Uri.parse(link));
      return;
    }
    case 'removeArtifact': {
      const artifact = await view.requireArtifacts().read(id);
      const remove = 'Remove Artifact';
      if (await vscode.window.showWarningMessage(`Remove “${artifact.name}”?`, {
        modal: true, detail: `Every account of this project loses it. Saved last by ${artifact.author}.${artifact.link ? ' The page on claude.ai is not changed.' : ''}`
      }, remove) === remove) await view.requireArtifacts().remove(artifact.id);
      return;
    }
    case 'addArtifact': {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false, openLabel: 'Add as Artifact', title: 'Share a file with every account of this project',
        filters: { Documents: ['md', 'markdown', 'html', 'htm', 'txt', 'json'], 'All files': ['*'] }
      });
      if (!picked?.length) return;
      const bytes = await vscode.workspace.fs.readFile(picked[0]);
      if (bytes.byteLength > artifactContentLimit * 4) throw new Error('This file is too large to share as an artifact.');
      const file = basename(picked[0].fsPath);
      const extension = file.includes('.') ? file.slice(file.lastIndexOf('.') + 1).toLowerCase() : '';
      const kind = ({ md: 'markdown', markdown: 'markdown', html: 'html', htm: 'html', json: 'json' } as Record<string, typeof artifactKinds[number]>)[extension] ?? 'text';
      await view.requireArtifacts().save({ name: file, kind, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }, 'You');
      return;
    }
    case 'setTool': return squad.customizations.setTool(id, message.enabled);
    case 'manageMcp': return vscode.commands.executeCommand('xdevAi.manageMcp');
    case 'nativeTools':
    case 'nativeSkills': {
      const page = message.action === 'nativeTools' ? 'tools' : 'skills';
      const uri = vscode.Uri.parse(`${vscode.env.uriScheme}://chat-customizations/open?page=${page}`);
      if (!await vscode.env.openExternal(uri)) {
        throw new Error('Open Chat: Open Customizations in a supported VS Code session.');
      }
      return;
    }
  }
}

/** What the messages of the Squad Board act on: the board, the task watched on it, and the team board. */
export interface BoardView {
  readonly team?: TeamSync;
  watching?: string;
  watchTimer?: ReturnType<typeof setInterval>;
  open(tab: 'chat'): Promise<void>;
  postBoard(): void;
  postWatch(): Promise<void>;
  moveCard(id: unknown, to: unknown): Promise<string>;
  requestFromTeamCard(id: unknown): Promise<string>;
  approveTeamStage(member: unknown): Promise<string>;
}

/** A message from the Squad Board's webview, in `panel`. */
export async function receiveBoardMessage(view: BoardView, panel: vscode.WebviewPanel, message: any): Promise<unknown> {
  if (message?.type === 'ready') return view.postBoard();
  if (message?.type === 'open') return view.open('chat');
  if (message?.type === 'watch' || message?.type === 'unwatch') {
    // The live view of one task: sent again every second while it is open.
    clearInterval(view.watchTimer);
    view.watching = message.type === 'watch' && typeof message.id === 'string' ? message.id : undefined;
    if (view.watching) view.watchTimer = setInterval(() => void view.postWatch(), 1_000);
    return view.postWatch();
  }
  if (message?.type === 'teamSettings') return vscode.commands.executeCommand('workbench.action.openSettings', 'xdevAi.squad.team');
  if (!['move', 'teamRequest', 'teamStage', 'teamSync'].includes(message?.type)) return;
  let reply: { error?: string; text?: string };
  try {
    if (message.type === 'teamSync') {
      if (!view.team) throw new Error('Turn on xdevAi.squad.team.enabled to share the board.');
      await view.team.sync();
      reply = { text: 'Team board synced.' };
    } else if (message.type === 'teamRequest') reply = { text: await view.requestFromTeamCard(message.id) };
    else if (message.type === 'teamStage') reply = { text: await view.approveTeamStage(message.member) };
    else reply = { text: await view.moveCard(message.id, message.to) };
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : 'Could not move the task.' };
  }
  view.postBoard();
  void panel.webview.postMessage({ type: 'moved', ...reply });
}
