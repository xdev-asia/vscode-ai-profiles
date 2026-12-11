import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import * as vscode from 'vscode';
import { Accounts, accountStorageKey } from './accounts';
import {
  findTerminalExecutable, terminalProfileEnv, terminalProfileId, terminalProviders, type TerminalProfile, type TerminalProfiles
} from './terminal-profiles';
import { chat, providers } from './core';
import { isRole, noteLimit, readTask, roles, SquadStore, type Role } from './squad';
import { guardDelivery, repoName, type DeliveryGuard } from './run-check';
import { approvalSettings, checksStopped, disposableRun, limitActions, poolModes, runName, settledAt, SquadChat, webBy, type DeliveryPlan, type GateOrigin, type RunRecord, type RunTree, type SquadDelivery, type SquadOptions, type SquadStorage, type WorkerHost, type SkillSyncResult, type SquadMcpServers } from './squad-chat';
import { readClaudeQuota } from './account-usage';
import { highestUse, type UsageStatus } from './usage-status';
import { allEnvFiles, envFilesFor, loadEnv } from './squad-env';
import { mcpControl, mcpServerName, onMcpChanged } from './mcp-control';
import { artifactContentLimit, artifactKinds, artifactLink, SquadArtifacts } from './squad-artifacts';
import { removeCodexSessions, transcriptMarkdown } from './squad-transcript';
import { readMcpGrants, readProjectMcp, workerMcp, type McpGrant } from './squad-mcp';
import { folderSize, formatBytes, freeBytes, removeFolders, sessionFolder, sessionFolders } from './squad-storage';
import { FileMemento, workspaceKey } from './squad-state';
import { registerSquadTools } from './squad-tools';
import { squadPage } from './squad-html';
import { registerXdevParticipant } from './xdev-participant';
import type { AuditLog } from './audit';
import type { GitBashHolder } from './git-bash-holder';
import { memberId, type TeamAction } from './team-board';
import { poolTermsMessage, poolTermsWarning } from './terms';
import { detectCommands, gitHost, parseSetupValue, presetChanges, setupField, setupFields, setupPreset, showSetupValue, type DetectedCommands, type GitHost, type PresetChange } from './project-setup';
import { gitIn, TeamBranch } from './team-git';
import { TeamSync, type TeammateApprovals } from './team-sync';
import { findCard, kanbanBoard, kanbanMove, kanbanPage, remainingSteps, type KanbanColumn } from './kanban';
import { memoryTextLimit } from './squad-memory';
import { CodegraphPauses, codegraphFolder, exploreRepositories, labelRoots, resolveRepository, workspaceRepositories, type LabeledRoot } from './squad-codegraph';
import { folderFingerprint, workspaceKnowledge } from './knowledge-command';
import { serviceCommands } from './command-agreement-command';
import { agreementFacts, cannotStopText, leaveRunningLabel } from './command-agreement';
import { codexWindowsSandboxes, runWorker, sessionIdPattern } from './squad-codex';
import { allowedFor, listFor, repositoryLists, verifyPlanFor } from './squad-verify';
import { commandText, launch, readCommands, shellStuckNow, terminalArguments, workerSummary, type DroppedCommand, type WorkerSettings, workerEffort } from './squad-worker';
import { findingName, repoFacts, type PreflightFacts, type PreflightFinding } from './squad-preflight';
import { git, validBranch, Worktrees, type LeftoverWorktree, type MergeRequestMode } from './squad-worktree';
import { mergeSkills, readSyncFolder, syncProfileSkills, writeSyncFolder } from './skill-sync';
import { defaultSkills } from './default-skills';
import { execCli, runCheck, writeChangelog } from './sdlc-check';
import { commentIssue, fetchIssue, parseIssueRef, type IssueClis, type IssueRef } from './sdlc-issues';
import { readSpecFile } from './spec-kit';
import { DeployWatches, GlabMissing, readOpen } from './deploy-link';

const viewId = 'xdevAi.squad';
type SquadTab = 'chat' | 'workflow' | 'customizations' | 'memory' | 'project' | 'mcp';

function squadSetting<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration('xdevAi.squad').get<T>(key) ?? fallback;
}

/** `xdevAi.squad.planApproval` and `xdevAi.squad.approver`; unset or unknown values leave every decision to the user. */
function approval(): Pick<SquadOptions, 'planApproval' | 'approver'> {
  const config = vscode.workspace.getConfiguration('xdevAi.squad');
  return approvalSettings(key => config.get(key));
}

function squadOptions(): SquadOptions {
  const pool = squadSetting<string>('accountPool', 'role');
  const onLimit = squadSetting<string>('onUsageLimit', 'stop');
  return {
    onLimit: limitActions.find(candidate => candidate === onLimit) ?? 'stop',
    leadSessionTurns: Number(squadSetting<number>('leadSessionTurns', 20)),
    ...approval(),
    accountPool: poolModes.find(candidate => candidate === pool) ?? 'role',
    poolAccounts: squadSetting<unknown[]>('poolAccounts', []).filter((item): item is string => typeof item === 'string'),
    resumeFeedback: squadSetting('resumeFeedback', true),
    maxParallel: Number(squadSetting<number>('maxParallelRuns', 3))
  };
}

function workspaceFolder(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  return folder?.scheme === 'file' ? folder.fsPath : undefined;
}

/**
 * Where the yes to a merge, push, or deploy is recorded as given: an MCP client asked for it, the person at this view,
 * or a person on the operations web, whose name is `by`. A yes from the web names that person, not the one git names
 * on this computer, because a Lead may say yes for another person's machine.
 */
function gateOrigin(source: DeliveryGuard['source'], by?: string): GateOrigin {
  if (source === 'web') return { from: 'web', ...(by ? { by: webBy(by) } : {}) };
  return { from: source === 'mcp' ? 'mcp' : 'vscode' };
}

/**
 * The folders of the workspace that hold repositories: the first one, which names its repositories as a one-folder
 * workspace does, then every other folder on disk under a label of its own. Empty when the first folder is not on disk.
 */
function workspaceRoots(): LabeledRoot[] {
  const first = workspaceFolder();
  if (!first) return [];
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
  return labelRoots(folders.map(folder => ({ name: folder.name, path: folder.uri.fsPath })), name => existsSync(join(first, name)));
}

/** The folder on disk of a repository a run can target, in any workspace folder. */
function repositoryPath(repo: string): string | undefined {
  return resolveRepository(workspaceRoots(), repo);
}

/** Extra allowed commands per repository, keyed by its path in the workspace or by its folder name. */
function repositoryCommands(): Record<string, string[]> {
  return Object.fromEntries(Object.entries(repositoryEntries()).map(([repo, entries]) => [repo, readCommands(entries).commands]));
}

function repositoryEntries(): Record<string, unknown[]> {
  return repositoryLists(squadSetting<unknown>('repositoryAllowedCommands', {}));
}

/** The entries of the repository's own list in xdevAi.squad.repositoryAllowedCommands, by its path or folder name. */
function ownEntries(repo: string | undefined): unknown[] {
  return repo ? listFor(repositoryEntries(), repo) ?? [] : [];
}

/**
 * The commands Implement and Tests workers may run in a repository: xdevAi.squad.workerAllowedCommands plus the
 * repository's own list in repositoryAllowedCommands, which adds to it and replaces nothing.
 */
function commandsFor(repo: string | undefined): string[] {
  return allowedFor(squadSetting<unknown[]>('workerAllowedCommands', []), squadSetting<unknown>('repositoryAllowedCommands', {}), repo);
}

/** xdevAi.squad.commitTrailers, lines such as "Co-Authored-By: Name <mail>", and xdevAi.squad.commitConvention. */
function commitOptions(): { trailers: string[]; convention?: string } {
  const trailers = squadSetting<unknown[]>('commitTrailers', []);
  const convention = squadSetting<unknown>('commitConvention', '');
  return {
    trailers: (Array.isArray(trailers) ? trailers : []).filter((item): item is string => typeof item === 'string' && /^[A-Za-z][\w-]*: \S/.test(item.trim()))
      .map(item => item.trim().slice(0, 300)).slice(0, 10),
    ...(typeof convention === 'string' && convention.trim() ? { convention: convention.trim().slice(0, 2_000) } : {})
  };
}

/** The entries of both settings that workers do not get, each with its setting and the reason. */
function droppedCommands(repo?: string): DroppedCommand[] {
  const base = readCommands(squadSetting<unknown[]>('workerAllowedCommands', [])).dropped.map(item => ({ ...item, setting: 'workerAllowedCommands' }));
  const lists = repo === undefined ? Object.entries(repositoryEntries()) : [[repo, ownEntries(repo)] as const];
  return [...base, ...lists.flatMap(([name, entries]) => readCommands(entries).dropped
    .map(item => ({ ...item, setting: `repositoryAllowedCommands["${name}"]` })))];
}

/**
 * The entries of xdevAi.squad.worktreeSetupCommands for a repository: the list itself when the setting is a list, else
 * the list keyed by the repository's path ('.' for the workspace folder) or folder name. Undefined repo: every list, by key.
 */
function setupEntries(): Record<string, unknown[]> {
  const configured = squadSetting<unknown>('worktreeSetupCommands', []);
  if (Array.isArray(configured)) return { '*': configured };
  if (!configured || typeof configured !== 'object') return {};
  return Object.fromEntries(Object.entries(configured as Record<string, unknown>).flatMap(([repo, commands]) =>
    Array.isArray(commands) && repo.trim() ? [[repo.trim().replace(/\/+$/, '') || '.', commands]] : []));
}

function ownSetupEntries(repo: string): unknown[] {
  const lists = setupEntries();
  return lists['*'] ?? lists[repo] ?? lists[repo.split('/').at(-1)!] ?? [];
}

/** Commands that prepare a new worktree of a repository before its first worker. Nothing in an untrusted workspace. */
function setupCommandsFor(repo: string): string[] {
  if (!vscode.workspace.isTrusted) return [];
  return readCommands(ownSetupEntries(repo)).commands.filter(command => command !== '*').slice(0, 12);
}

/** The setup entries that are not run, with the reason. */
function droppedSetupCommands(): DroppedCommand[] {
  return Object.entries(setupEntries()).flatMap(([name, entries]) => {
    const setting = name === '*' ? 'worktreeSetupCommands' : `worktreeSetupCommands["${name}"]`;
    const { dropped } = readCommands(entries);
    return [
      ...dropped.map(item => ({ ...item, setting })),
      ...entries.includes('*') ? [{ entry: '*', reason: 'Not a command: list the commands that prepare a worktree, such as "cd api && uv sync".', setting }] : []
    ];
  });
}

/**
 * MCP servers this project grants Squad workers (xdevAi.squad.mcpServers), with servers looked up in the
 * project's .mcp.json. Nothing is granted in an untrusted workspace, because the settings start programs.
 */
function mcpGrants(): McpGrant[] {
  const folder = workspaceFolder();
  if (!folder || !vscode.workspace.isTrusted) return [];
  return readMcpGrants(squadSetting<unknown>('mcpServers', {}), readProjectMcp(folder));
}

export interface DeployTarget {
  /** The branch merge requests land on, for example dev. */
  from: string;
  /** The branch whose changes start the deploy pipeline, for example build-dev. Without it, merging into `from` deploys. */
  to?: string;
  /** An https address that answers when the deployed app is up. */
  health?: string;
  /** The address a person opens for the deployed app, shown with a QR code on the operations web. */
  open?: string;
}

/**
 * xdevAi.squad.deployTargets, validated: { repo: { from, to?, health?, open? } }, and for each target whose `open` is
 * set but is not a plain http or https address, why it is ignored.
 */
function readDeployTargets(): { targets: Record<string, DeployTarget>; openIgnored: Record<string, string> } {
  const configured = squadSetting<Record<string, unknown>>('deployTargets', {});
  const targets: Record<string, DeployTarget> = {}, openIgnored: Record<string, string> = {};
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return { targets, openIgnored };
  for (const [repo, value] of Object.entries(configured)) {
    const entry = value as Record<string, unknown> | null;
    if (!entry || typeof entry !== 'object' || !repo.trim()) continue;
    const from = typeof entry.from === 'string' && validBranch(entry.from.trim()) ? entry.from.trim() : undefined;
    const to = typeof entry.to === 'string' && validBranch(entry.to.trim()) ? entry.to.trim() : undefined;
    const health = typeof entry.health === 'string' && /^https?:\/\/[^\s]+$/i.test(entry.health.trim()) ? entry.health.trim() : undefined;
    if (!from || from === to) continue;
    const key = repo.trim().replace(/\/+$/, '');
    const { open, problem } = readOpen(entry.open);
    targets[key] = { from, ...(to ? { to } : {}), ...(health ? { health } : {}), ...(open ? { open } : {}) };
    if (problem) openIgnored[key] = problem;
    else delete openIgnored[key];
  }
  return { targets, openIgnored };
}

function deployTargets(): Record<string, DeployTarget> {
  return readDeployTargets().targets;
}

function deployFor(repo: string): DeployTarget | undefined {
  const targets = deployTargets();
  return targets[repo] ?? targets[repo.split('/').at(-1)!];
}

/** Calls a health address from the extension host: the HTTP status, or 0 when it does not answer within 15 seconds. */
async function callHealth(url: string): Promise<number> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'manual' })).status;
  } catch {
    return 0;
  }
}

/** Base branches per repository (xdevAi.squad.repositoryBaseBranches), keyed by path or folder name. */
function repositoryBases(): Record<string, string> {
  const configured = squadSetting<Record<string, unknown>>('repositoryBaseBranches', {});
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return {};
  return Object.fromEntries(Object.entries(configured).flatMap(([repo, branch]) =>
    typeof branch === 'string' && validBranch(branch.trim()) && repo.trim() ? [[repo.trim().replace(/\/+$/, ''), branch.trim()]] : []));
}

function ownBase(repo: string | undefined): string | undefined {
  if (!repo) return undefined;
  const bases = repositoryBases();
  return bases[repo] ?? bases[repo.split('/').at(-1)!];
}

/** The branch a repository's worktrees start from: its own base branch, else xdevAi.squad.baseBranch, else HEAD. */
function baseBranchFor(repo?: string): string | undefined {
  return ownBase(repo) ?? (squadSetting<string>('baseBranch', '').trim() || undefined);
}

function cleanupDays(): number {
  const days = Number(squadSetting<number>('cleanupAfterDays', 7));
  return Number.isFinite(days) ? Math.min(Math.max(Math.round(days), 0), 365) : 7;
}

function minFreeBytes(): number {
  const gb = Number(squadSetting<number>('minFreeDiskGb', 2));
  return (Number.isFinite(gb) ? Math.min(Math.max(gb, 0), 1000) : 2) * 1024 ** 3;
}

function workerSettings(role: Role, repo?: string): WorkerSettings {
  const models = squadSetting<Record<string, unknown>>('workerModels', {});
  const model = typeof models[role] === 'string' && /^[\w.:[\]-]{1,80}$/.test(models[role] as string) ? models[role] as string : undefined;
  const effort = workerEffort(squadSetting<Record<string, unknown>>('workerEfforts', {})[role]);
  const budget = Number(squadSetting<number>('workerBudgetUsd', 1));
  const minutes = Number(squadSetting<number>('workerTimeoutMinutes', 20));
  const configured = squadSetting<unknown>('codexModel', '');
  const codexModel = typeof configured === 'string' ? configured.trim() : '';
  const sandbox = codexWindowsSandboxes.find(candidate => candidate === squadSetting<string>('codexWindowsSandbox', 'mxc'));
  return {
    model,
    ...(effort ? { effort } : {}),
    ...(/^[\w.:[\]-]{1,80}$/.test(codexModel) ? { codexModel } : {}),
    ...(sandbox ? { codexWindowsSandbox: sandbox } : {}),
    budgetUsd: Number.isFinite(budget) && budget >= 0 ? Math.min(budget, 50) : 1,
    allowedCommands: commandsFor(repo),
    droppedCommands: droppedCommands(repo),
    timeoutMs: (Number.isFinite(minutes) ? Math.min(Math.max(minutes, 1), 120) : 20) * 60_000,
    mcp: workerMcp(mcpGrants(), role),
    ...workerEnv(role, repo)
  };
}

/**
 * The project's .env values for the roles that run commands (Implement, Tests), read from the main checkout when
 * the step starts; and, for every role, the files no worker may read. Nothing in an untrusted workspace.
 */
function workerEnv(role: Role, repo?: string): Pick<WorkerSettings, 'env' | 'denyRead'> {
  const folder = workspaceFolder();
  if (!folder || !vscode.workspace.isTrusted) return {};
  const setting = squadSetting<unknown>('workerEnvFiles', {});
  const denyRead = allEnvFiles(setting, folder, repositoryPath).filter(file => !file.problem).map(file => file.path);
  const own = repo && (role === 'Implement' || role === 'Tests') ? envFilesFor(setting, folder, repo, repositoryPath) : [];
  const env = own.length ? loadEnv(own) : undefined;
  return { ...(env && Object.keys(env).length ? { env } : {}), ...(denyRead.length ? { denyRead } : {}) };
}

/** The Verify commands of a repository and where they come from. See verifyFor in squad-verify.ts. */
function verifyPlan(repo?: string) {
  const config = vscode.workspace.getConfiguration('xdevAi.sdlc');
  return verifyPlanFor({
    trusted: vscode.workspace.isTrusted, repo,
    otherLabels: workspaceRoots().slice(1).map(root => root.label),
    verifyCommands: config.get<unknown>('verifyCommands', []),
    repositoryVerifyCommands: config.get<unknown>('repositoryVerifyCommands', {}),
    workerAllowedCommands: squadSetting<unknown>('workerAllowedCommands', []),
    repositoryAllowedCommands: squadSetting<unknown>('repositoryAllowedCommands', {})
  });
}

/**
 * The SDLC Verify commands for a repository: its own list in xdevAi.sdlc.repositoryVerifyCommands, which replaces the
 * others, else xdevAi.sdlc.verifyCommands, else the allowed worker commands that look like checks (in a folder after
 * the first, only that folder's own allowed commands). Never "*", and nothing in an untrusted workspace.
 */
function verifyCommandsFor(repo?: string): string[] {
  return verifyPlan(repo).commands;
}

/** Every workspace folder with its Verify and allowed commands, for the Project tab. */
function folderCommands() {
  const roots = workspaceRoots();
  // One folder looks as before: the tab adds nothing for it.
  if (roots.length < 2) return [];
  return roots.map(root => {
    // The first folder is read through "." for both lists, the key a person writes in the settings.
    const repo = root.label || '.';
    const plan = verifyPlan(repo);
    return {
      name: root.name, repo,
      verify: plan.commands, verifySource: plan.source, verifyShared: plan.shared, verifyIgnored: plan.ignored ?? [],
      allowed: commandsFor(repo),
      ownAllowed: readCommands(ownEntries(repo)).commands
    };
  });
}

/** What the settings say about each repository, for the check of the setup. See repoFacts in squad-preflight.ts. */
async function preflightFacts(repos: readonly string[]): Promise<PreflightFacts> {
  const sdlc = vscode.workspace.getConfiguration('xdevAi.sdlc');
  const otherLabels = workspaceRoots().slice(1).map(root => root.label);
  // The services and the agreement to their commands from one read; an entry not agreed to here is a stop finding.
  const services = await serviceCommands();
  return {
    repos: Object.fromEntries(repos.map(repo => [repo, { ...repoFacts({
      trusted: vscode.workspace.isTrusted, otherLabels, repo,
      verifyCommands: sdlc.get<unknown>('verifyCommands', []), repositoryVerifyCommands: sdlc.get<unknown>('repositoryVerifyCommands', {}),
      workerAllowedCommands: squadSetting<unknown>('workerAllowedCommands', []), repositoryAllowedCommands: squadSetting<unknown>('repositoryAllowedCommands', {}),
      services: services.setting
    }), ...agreementFacts(services.trusted ? services.agreement(repo) : undefined) }]))
  };
}

/** One probe of the worker's shell where its worktree will be made (Windows only; no worktree exists yet), within its own time limit. */
function probeShell(repo: string, signal: AbortSignal): Promise<boolean> {
  const cwd = repositoryPath(repo) ?? workspaceFolder();
  return cwd ? shellStuckNow(cwd, { ...process.env, ...workerSettings('Implement', repo).env }, {}, signal) : Promise.resolve(false);
}

/** The quick pick of Check Setup: the short name as label, the repository or task as description, the sentence as detail. */
export function quickPickItems(findings: readonly PreflightFinding[]): vscode.QuickPickItem[] {
  const icon = { stop: '$(error)', warn: '$(warning)', note: '$(info)' };
  return findings.map(finding => ({
    label: `${icon[finding.level]} ${findingName(finding.code)}`,
    description: finding.task ? `Task ${finding.task}` : finding.repo === '.' ? 'workspace folder' : finding.repo,
    detail: finding.text
  }));
}

/** xDev AI: Check Setup. The same list as on a plan, for every repository of the workspace. */
async function checkSetupCommand(chat: SquadChat): Promise<void> {
  try {
    const { repositories, findings } = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Checking the setup for Squad…', cancellable: true },
      (_progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        return chat.checkSetup(controller.signal);
      });
    if (!repositories.length) {
      void vscode.window.showWarningMessage('Squad workers need a git repository in this workspace. Open one, then check again.');
    } else if (!findings.length) {
      void vscode.window.showInformationMessage('The setup of this workspace is ready for Squad.');
    } else {
      // One line each: the plain name of the finding, then where; the whole sentence, which says what to set, is the detail line.
      await vscode.window.showQuickPick(quickPickItems(findings), {
        title: `Setup check: ${findings.length} finding${findings.length === 1 ? '' : 's'}`, placeHolder: 'Fix these in settings; nothing here runs a worker.', matchOnDetail: true
      });
    }
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Could not check the setup.');
  }
}

function issueClis(): IssueClis {
  const config = vscode.workspace.getConfiguration('xdevAi.sdlc');
  return { github: config.get<string>('githubCli', 'gh').trim() || 'gh', gitlab: config.get<string>('gitlabCli', 'glab').trim() || 'glab' };
}

/** Runs gh or glab in a folder (the workspace folder by default), and says how to fix a missing CLI or a missing sign-in. */
function issueExec(provider: IssueRef['provider'], folder?: string) {
  const cli = provider === 'github' ? 'GitHub CLI (gh)' : 'GitLab CLI (glab)';
  const setting = provider === 'github' ? 'xdevAi.sdlc.githubCli' : 'xdevAi.sdlc.gitlabCli';
  return async (command: string, args: readonly string[], input?: string) => {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to read or comment on issues.');
    try {
      return await execCli(command, args, { cwd: folder ?? workspaceFolder(), input, timeoutMs: 30_000, product: { name: cli, setting } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/was not found/.test(message)) throw new Error(`${message} Install the ${cli} on the workspace host, or set ${setting} to its path.`);
      if (/auth|login|401|403|token/i.test(message)) throw new Error(`${message} Sign in with "${command} auth login".`);
      throw new Error(message);
    }
  };
}

/**
 * `glab api <endpoint>` on a GitLab host, with the glab and the sign-in that read issues (xdevAi.sdlc.gitlabCli), in the
 * repository's folder. A glab that cannot run here is a GlabMissing: asking again would not help.
 */
async function glabApi(folder: string, host: string, endpoint: string): Promise<string> {
  try {
    return await issueExec('gitlab', folder)(issueClis().gitlab, ['api', '--hostname', host, endpoint]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/was not found|\.cmd script|Trust this workspace/.test(message)) throw new GlabMissing(message);
    throw error;
  }
}

function checkTimeoutMs(): number {
  const minutes = Number(vscode.workspace.getConfiguration('xdevAi.sdlc').get<number>('checkTimeoutMinutes', 15));
  return (Number.isFinite(minutes) ? Math.min(Math.max(minutes, 1), 120) : 15) * 60_000;
}

function codegraphTimeoutMs(): number {
  const seconds = Number(squadSetting<number>('codegraphTimeoutSeconds', 20));
  return (Number.isFinite(seconds) ? Math.min(Math.max(seconds, 5), 300) : 20) * 1000;
}

/** The workspace's identity across windows: its .code-workspace file, else its first folder. */
function workspaceIdentity(): string | undefined {
  return vscode.workspace.workspaceFile?.scheme === 'file' ? vscode.workspace.workspaceFile.toString()
    : vscode.workspace.workspaceFolders?.[0]?.uri.toString();
}

export function registerSquad(
  context: vscode.ExtensionContext, accounts: Accounts, profiles: TerminalProfiles, onProfilesChanged: vscode.Event<void>,
  usage?: Pick<UsageStatus, 'usage'>, audit?: AuditLog, gitBash?: Pick<GitBashHolder, 'state'>
): SquadChat {
  const view = new SquadView(context, accounts, profiles, usage);
  view.audit = audit;
  view.gitBash = gitBash;
  context.subscriptions.push(
    view,
    vscode.window.registerWebviewViewProvider(viewId, view),
    vscode.commands.registerCommand('xdevAi.squad.open', () => vscode.commands.executeCommand(`${viewId}.focus`)),
    vscode.commands.registerCommand('xdevAi.squad.workflow', () => view.open('workflow')),
    vscode.commands.registerCommand('xdevAi.squad.board', () => view.openBoard()),
    vscode.commands.registerCommand('xdevAi.squad.approvePlan', (planId?: unknown) => view.approvePlan(planId)),
    vscode.commands.registerCommand('xdevAi.checkSetup', () => checkSetupCommand(view.teamChat)),
    vscode.commands.registerCommand('xdevAi.sdlc.report', () => view.openWorkflowReport()),
    vscode.commands.registerCommand('xdevAi.sdlc.exportEvidence', () => view.exportEvidence()),
    vscode.commands.registerCommand('xdevAi.squad.customizations', () => view.open('customizations')),
    vscode.commands.registerCommand('xdevAi.squad.memory', () => view.open('memory')),
    vscode.commands.registerCommand('xdevAi.squad.project', () => view.open('project')),
    vscode.commands.registerCommand('xdevAi.squad.mcp', () => view.open('mcp')),
    onMcpChanged(() => void view.refresh()),
    vscode.commands.registerCommand('xdevAi.squad.syncSkills', () => view.syncFolder()),
    vscode.commands.registerCommand('xdevAi.squad.cleanWorktrees', async () => {
      try {
        await view.cleanWorktrees();
      } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Could not clean up Squad worktrees.');
      }
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('xdevAi.squad.team')) void view.configureTeam();
      if (['accountPool', 'poolAccounts', 'onUsageLimit'].some(key => event.affectsConfiguration(`xdevAi.squad.${key}`))) void view.checkPoolTerms();
      if (event.affectsConfiguration('xdevAi.squad')) void view.refresh();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void view.configureTeam()),
    context.secrets.onDidChange(({ key }) => {
      if (key === accountStorageKey) void view.refresh();
    }),
    onProfilesChanged(() => void view.refresh()),
    vscode.window.onDidChangeWindowState(({ focused }) => {
      if (focused) void view.refresh();
    })
  );
  view.teamChat.delivery = view.delivery;
  // Every project starts with the ways of writing tasks, kept up to date unless the user edited them; one the user
  // deleted stays deleted.
  void view.teamChat.customizations.addDefaults(defaultSkills).then(({ added, updated }) => added || updated ? view.delivery.skillsChanged?.() : undefined, () => undefined);
  context.subscriptions.push(vscode.commands.registerCommand('xdevAi.squad.addDefaultSkills', async () => {
    try {
      const { added, updated } = await view.teamChat.customizations.addDefaults(defaultSkills, true);
      if (added || updated) await view.delivery.skillsChanged?.();
      const changed = [added && `added ${added}`, updated && `updated ${updated}`].filter(Boolean).join(' and ');
      void vscode.window.showInformationMessage(changed
        ? `Default skills: ${changed}. See them in xDev Squad → Skills & Tools.` : 'This workspace already has the default skills.');
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Could not add the default skills.');
    }
  }));
  view.registerChatTools();
  registerXdevParticipant(context, view.teamChat);
  void view.configureTeam();
  void view.checkPoolTerms();
  context.subscriptions.push(onProfilesChanged(() => void view.checkPoolTerms()));
  return view.teamChat;
}

interface StorageReport {
  time: number;
  runs: { id: string; title: string; bytes: number; disposable: boolean; settled: number }[];
  /** Folders under the project's worktree root that no run uses, such as runs dropped by older versions. */
  leftovers: { path: string; bytes: number }[];
  /** Worker transcripts for worktrees that no run uses any more. */
  transcripts: { paths: string[]; bytes: number; keptBytes: number };
  stateBytes: number;
  partial: boolean;
}

/** Where a setting's value comes from: this project's settings, the user's, or the default. */
function settingScope(key: string): 'project' | 'user' | 'default' {
  const value = vscode.workspace.getConfiguration('xdevAi.squad').inspect(key);
  if (value?.workspaceFolderValue !== undefined || value?.workspaceValue !== undefined) return 'project';
  return value?.globalValue !== undefined ? 'user' : 'default';
}

function describeServer(grant: McpGrant): string {
  const server = grant.server;
  if (server?.command) return `stdio · ${basename(server.command)}${server.args?.length ? ` ${server.args.join(' ')}`.slice(0, 60) : ''}`;
  if (server?.url) {
    try {
      return `${server.type ?? 'http'} · ${new URL(server.url).host}`;
    } catch {
      return server.type ?? 'http';
    }
  }
  return '';
}

class SquadView implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly store: SquadStore;
  readonly teamChat: SquadChat;
  private readonly running = new Map<Role, AbortController>();
  private readonly errors = new Map<Role, string>();
  private view?: vscode.WebviewView;
  private board?: vscode.WebviewPanel;
  audit?: AuditLog;
  /** The Git Bash holder of this window, whose state the check of the setup reads. */
  gitBash?: Pick<GitBashHolder, 'state'>;
  private team?: TeamSync;
  private teamConfig = '';
  private teamTimer?: ReturnType<typeof setInterval>;
  private teamConsentAsked = false;
  private requestedTab?: SquadTab;
  private chatTools: string[] = [];
  private ready = false;
  private refreshId = 0;
  private actions = Promise.resolve();
  /** The deploys this window follows in GitLab: the ones it recorded, and the ones Check health started again. */
  private readonly deployWatches = new DeployWatches();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly accounts: Accounts,
    private readonly profiles: TerminalProfiles,
    usage?: Pick<UsageStatus, 'usage'>
  ) {
    const identity = workspaceIdentity();
    const key = identity ? workspaceKey(identity) : undefined;
    // A file on the extension host shared by every window that opens this workspace; per-window state from older
    // versions is read until replaced. Extension global state is not used because each window caches its own copy.
    const shared = key ? new FileMemento(join(context.globalStorageUri.fsPath, 'squad-state', `${key}.json`), context.workspaceState) : undefined;
    const state = shared ?? context.workspaceState;
    this.stateWatch = shared?.watch(() => void this.refresh());
    this.store = new SquadStore(state);
    const worktreeRoot = this.worktreeRoot = key ? join(context.globalStorageUri.fsPath, 'squad-worktrees', key)
      : join((context.storageUri ?? context.globalStorageUri).fsPath, 'squad-worktrees');
    this.stateFile = key ? join(context.globalStorageUri.fsPath, 'squad-state', `${key}.json`) : undefined;
    const host: WorkerHost = {
      // Every provider's accounts: a worker is kept out of all their folders. Claude Code and Codex accounts can work.
      profiles: () => profiles.list(),
      executable: provider => this.cliExecutable(provider === 'codex' ? 'codex' : 'claude'),
      folder: workspaceFolder,
      settings: workerSettings,
      run: request => runWorker(request),
      worktrees: this.worktrees = new Worktrees(worktreeRoot),
      repositoryCommands,
      baseBranch: repo => baseBranchFor(repo),
      worktreeLinks: () => squadSetting<unknown[]>('worktreeLinks', ['node_modules']).filter((item): item is string => typeof item === 'string'),
      setupCommands: setupCommandsFor,
      commitOptions: commitOptions,
      prepare: async () => { await this.syncProfiles(); },
      repositories: () => this.repositories(),
      repositoryPath,
      otherFolders: () => workspaceRoots().slice(1).map(root => root.path),
      knowledge: async () => (knowledge => knowledge && { root: knowledge.root, context: knowledge.context })(await workspaceKnowledge()),
      fingerprint: folderFingerprint,
      codeContext: async (request, signal, repositories) => {
        const roots = workspaceRoots();
        if (!roots.length || !squadSetting('codegraph', true)) return undefined;
        const timeoutMs = codegraphTimeoutMs();
        // The repositories the plan may be about, each in its own folder, within one time limit.
        const { text, slow } = await exploreRepositories(roots, repositories?.length ? repositories : ['.'], request, { signal, totalMs: timeoutMs, pauses: this.codegraphPauses });
        for (const { folder, ms } of slow) {
          // A busy, locked, or very large index would otherwise delay every message by the full timeout; only its folder pauses.
          void vscode.window.showWarningMessage(`CodeGraph did not answer in ${basename(folder)} within ${Math.round(ms / 1000)} seconds. Squad plans without it there for the next 10 minutes. A large index may need a longer xdevAi.squad.codegraphTimeoutSeconds; a stale lock clears with "codegraph unlock".`);
        }
        return text;
      },
      codegraphRoot: async repo => {
        if (!squadSetting('codegraph', true)) return undefined;
        return codegraphFolder(workspaceRoots(), repo ?? '.');
      },
      checkDisk: async () => {
        const minimum = minFreeBytes();
        const free = minimum ? await freeBytes(worktreeRoot) : undefined;
        if (free !== undefined && free < minimum) {
          throw new Error(`Only ${formatBytes(free)} is free on the disk that holds Squad worktrees; Squad needs ${formatBytes(minimum)} (xdevAi.squad.minFreeDiskGb). Clean up under Squad → Project, or free disk space.`);
        }
      },
      options: squadOptions,
      verifyCommands: verifyCommandsFor,
      preflight: preflightFacts,
      shellStuck: probeShell,
      gitBashHolder: () => this.gitBash?.state() ?? 'none',
      // With the agreement to each entry from a workspace file, from one read (command-agreement-command.ts).
      services: serviceCommands,
      check: (cwd, command, signal, extra) => {
        if (!vscode.workspace.isTrusted) return Promise.reject(new Error('Trust this workspace to run checks.'));
        const repo = relative(workspaceFolder() ?? cwd, cwd);
        const env = workerEnv('Tests', repo && !repo.startsWith('..') ? repo : undefined).env;
        // The variables of a service win over the project's .env values.
        const merged = extra && Object.keys(extra).length ? { ...env, ...extra } : env;
        return runCheck(cwd, command, signal, checkTimeoutMs(), merged ? { ...process.env, ...merged } : process.env);
      },
      writeChangelog,
      issue: async reference => {
        const folder = workspaceFolder();
        const remote = folder ? await git(['remote', 'get-url', 'origin'], folder).catch(() => undefined) : undefined;
        const ref = parseIssueRef(reference, remote);
        return fetchIssue(ref, issueExec(ref.provider), issueClis());
      },
      commentIssue: (issue, body) => commentIssue(issue, body, issueExec(issue.provider), issueClis()),
      readSpec: path => {
        const folder = workspaceFolder();
        if (!folder) return Promise.reject(new Error('Open a folder to read a spec from it.'));
        return readSpecFile(folder, path);
      },
      issueSettings: () => {
        const config = vscode.workspace.getConfiguration('xdevAi.sdlc');
        return { comments: config.get<boolean>('issueComments', true), closeOnMerge: config.get<boolean>('closeIssueOnMerge', true) };
      },
      // git answers with an error when no name is set: the gate then has no person.
      gitUser: async folder => (await git(['config', 'user.name'], folder).catch(() => '')).trim() || undefined,
      audit: (action, ok, details, error) => void this.audit?.record('user', action, ok, details, error),
      quota: async profile => {
        // Codex: the rate-limit windows the account status last read. Claude Code: the newest sample of its status line.
        if (profile.provider !== 'claude') return highestUse(usage?.usage(terminalProfileId(profile)));
        const sample = await readClaudeQuota(profile.configDir);
        return sample.windows.length ? Math.max(...sample.windows.map(window => window.used)) : undefined;
      },
      forgetSessions: async (paths, sessions = []) => {
        const accounts = await profiles.list();
        await removeFolders(accounts.filter(account => account.provider === 'claude').flatMap(account => paths.map(path => sessionFolder(account.configDir, path))));
        // Codex keeps a session by its id, not by its folder: only the sessions of this run are deleted.
        for (const account of accounts.filter(candidate => candidate.provider === 'codex')) {
          const ids = sessions.filter(session => session.profileId === terminalProfileId(account)).map(session => session.sessionId);
          if (ids.length) await removeCodexSessions(account.configDir, ids);
        }
      }
    };
    const artifacts = new SquadArtifacts(key ? join(context.globalStorageUri.fsPath, 'squad-artifacts', key)
      : join((context.storageUri ?? context.globalStorageUri).fsPath, 'squad-artifacts'));
    this.teamChat = new SquadChat(state, accounts, this.store, () => void this.refresh(), host, artifacts);
    // Runs whose work is merged or pushed are cleaned up after xdevAi.squad.cleanupAfterDays.
    const prune = () => {
      try {
        void this.teamChat.pruneRuns(cleanupDays()).catch(() => undefined);
      } catch {
        // Cleanup is best effort; the Project tab offers it again.
      }
    };
    this.pruneTimer = setTimeout(() => {
      prune();
      this.pruneTimer = setInterval(prune, 6 * 3_600_000);
      this.pruneTimer.unref?.();
    }, 60_000);
    this.pruneTimer.unref?.();
  }

  private readonly worktreeRoot: string;
  private readonly stateFile?: string;
  private pruneTimer?: ReturnType<typeof setTimeout>;
  private storage?: StorageReport;
  private storageBusy = false;

  private repositoryCache?: { folder: string; time: number; list: Promise<string[]> };
  private remotePoll?: ReturnType<typeof setTimeout>;
  private readonly stateWatch?: { dispose(): void };
  private readonly codegraphPauses = new CodegraphPauses();
  private readonly worktrees: Worktrees;

  /**
   * Lists Squad worktrees in the workspace's repositories that no run in this window tracks, lets the user
   * pick which to remove, and deletes a branch only when it is merged.
   */
  /** The project's Squad configuration and storage, for the Project tab. */
  private setupCache?: { folder: string; time: number; value: Promise<{ host: GitHost; remote?: string; defaultBranch?: string; detected?: DetectedCommands }> };

  /** What the Project setup form needs: the remote's host and default branch, and the commands the repository declares. */
  private async projectSetup() {
    const folder = workspaceFolder();
    if (folder && (this.setupCache?.folder !== folder || Date.now() - this.setupCache.time > 60_000)) {
      this.setupCache = {
        folder, time: Date.now(),
        value: (async () => {
          const remote = (await git(['remote', 'get-url', 'origin'], folder).catch(() => '')).trim();
          const head = (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], folder).catch(() => '')).trim();
          return {
            host: gitHost(remote), ...(remote ? { remote: remote.replace(/\/\/[^/@]+@/, '//') } : {}),
            ...(head.startsWith('origin/') ? { defaultBranch: head.slice('origin/'.length) } : {}),
            ...(vscode.workspace.isTrusted ? { detected: detectCommands(folder) } : {})
          };
        })()
      };
    }
    const found = folder ? await this.setupCache!.value : { host: 'other' as GitHost };
    const config = vscode.workspace.getConfiguration();
    return {
      ...found,
      writable: Boolean(folder),
      fields: setupFields.map(field => {
        const inspected = config.inspect(field.key);
        const scope = inspected?.workspaceFolderValue !== undefined || inspected?.workspaceValue !== undefined ? 'project'
          : inspected?.globalValue !== undefined ? 'user' : 'default';
        const value = config.get(field.key);
        // A list is edited as lines of text: a { cwd, command } entry shows as "cd cwd && command", which means the same.
        const shown = field.type === 'list' && Array.isArray(value)
          ? value.map(item => typeof item === 'string' ? item : commandText(item) ?? JSON.stringify(item))
          // Pairs are edited as lines too: "Role: value".
          : field.type === 'pairs' ? Object.entries(value && typeof value === 'object' ? value : {}).map(([name, item]) => `${name}: ${String(item)}`) : value;
        return { ...field, value: shown, scope };
      })
    };
  }

  /** Saves one field of the Project setup form to the workspace settings. */
  private async saveSetupValue(key: unknown, raw: unknown): Promise<void> {
    const field = setupField(key);
    if (!field) throw new Error('This setting cannot be changed here.');
    if (!workspaceFolder()) throw new Error('Open a folder to save project settings.');
    await vscode.workspace.getConfiguration().update(field.key, parseSetupValue(field, raw), vscode.ConfigurationTarget.Workspace);
  }

  /** The recommended settings for this project against the current ones. Nothing is saved. */
  private async setupPresetChanges(): Promise<{ intro: string; changes: PresetChange[] }> {
    if (!workspaceFolder()) throw new Error('Open a folder to save project settings.');
    this.setupCache = undefined;
    const setup = await this.projectSetup();
    const config = vscode.workspace.getConfiguration();
    return {
      intro: `${setup.host === 'gitlab' ? 'For a GitLab project' : 'For this project'}${setup.detected ? `, with commands from ${setup.detected.source}` : ', no build or test commands were found'}`,
      changes: presetChanges(setupPreset(setup.host, setup.detected, setup.defaultBranch, key => config.get(key)), key => config.get(key))
    };
  }

  /** Saves preset changes to the workspace settings. Only fields of the Project setup form are written. */
  private async saveSetupPreset(changes: readonly { key: string; to: unknown }[]): Promise<number> {
    if (!workspaceFolder()) throw new Error('Open a folder to save project settings.');
    if (changes.some(change => !setupField(change.key))) throw new Error('This setting cannot be changed here.');
    const config = vscode.workspace.getConfiguration();
    for (const change of changes) await config.update(change.key, change.to, vscode.ConfigurationTarget.Workspace);
    return changes.length;
  }

  /** Shows what the recommended settings change, and saves them after a confirmation. */
  private async applySetupPreset(): Promise<string> {
    const { intro, changes } = await this.setupPresetChanges();
    if (!changes.length) return 'This project already uses the recommended settings.';
    const apply = 'Save settings';
    const detail = `${intro}:\n\n`
      + changes.map(change => `${change.label}: ${showSetupValue(change.from)} → ${showSetupValue(change.to)}`).join('\n')
      + '\n\nSaved to .vscode/settings.json.';
    if (await vscode.window.showInformationMessage(`Save ${changes.length} recommended setting${changes.length === 1 ? '' : 's'}?`, { modal: true, detail }, apply) !== apply) return '';
    await this.saveSetupPreset(changes);
    return `Saved ${changes.length} setting${changes.length === 1 ? '' : 's'}.`;
  }

  private async projectInfo() {
    const folder = workspaceFolder();
    const grants = mcpGrants();
    const projectServers = folder && vscode.workspace.isTrusted ? Object.keys(readProjectMcp(folder)).filter(name => name !== mcpServerName) : [];
    const keys = ['baseBranch', 'mergeRequests', 'mergeRequestTarget', 'workerBudgetUsd', 'workerTimeoutMinutes', 'workerAllowedCommands',
      'repositoryAllowedCommands', 'worktreeLinks', 'worktreeSetupCommands', 'commitTrailers', 'commitConvention', 'codegraph', 'mcpServers', 'cleanupAfterDays', 'minFreeDiskGb', 'workerEnvFiles', 'deployTargets', 'repositoryBaseBranches'];
    const free = await freeBytes(this.worktreeRoot).catch(() => undefined);
    const deploy = readDeployTargets();
    return {
      name: vscode.workspace.name ?? (folder ? basename(folder) : ''),
      folder: folder ?? '',
      trusted: vscode.workspace.isTrusted,
      repositories: await this.repositories().catch(() => [] as string[]),
      folders: folderCommands(),
      settings: {
        baseBranch: squadSetting<string>('baseBranch', '').trim(),
        repositoryBases: repositoryBases(),
        mergeRequests: squadSetting<string>('mergeRequests', 'auto'),
        mergeRequestTarget: squadSetting<string>('mergeRequestTarget', '').trim(),
        budgetUsd: workerSettings('Implement').budgetUsd,
        timeoutMinutes: Math.round(workerSettings('Implement').timeoutMs / 60_000),
        allowedCommands: commandsFor(undefined),
        repositoryCommands: repositoryCommands(),
        // Entries left out of the lists above, with the setting each is in and why.
        droppedCommands: [...droppedCommands(), ...droppedSetupCommands()],
        setupCommands: Object.fromEntries(Object.entries(setupEntries()).map(([repo, entries]) => [repo, readCommands(entries).commands.filter(command => command !== '*')])),
        commit: commitOptions(),
        worktreeLinks: squadSetting<unknown[]>('worktreeLinks', ['node_modules']).filter(item => typeof item === 'string'),
        codegraph: squadSetting('codegraph', true),
        cleanupAfterDays: cleanupDays(),
        minFreeDiskGb: minFreeBytes() / 1024 ** 3
      },
      scopes: Object.fromEntries(keys.map(key => [key, settingScope(key)])),
      mcp: grants.map(grant => ({
        name: grant.name, source: grant.source, tools: grant.tools, roles: grant.roles, problem: grant.problem, server: describeServer(grant)
      })),
      // Variable names only; values never leave the extension host.
      envFiles: folder && vscode.workspace.isTrusted ? allEnvFiles(squadSetting<unknown>('workerEnvFiles', {}), folder, repositoryPath)
        .map(({ repo, file, names, skipped, problem }) => ({ repo, file, names, skipped, problem })) : [],
      deploy: deploy.targets,
      // Why the address to open of a target is ignored; the value itself may hold a password and is not repeated.
      deployOpenIgnored: deploy.openIgnored,
      mcpFile: Boolean(folder && existsSync(join(folder, '.mcp.json'))),
      mcpAvailable: projectServers.filter(name => !grants.some(grant => grant.name === name)),
      disk: { free, minimum: minFreeBytes() },
      runs: { count: this.teamChat.snapshot().runs.length, limit: 10 },
      memory: { notes: this.teamChat.memory.read().length, limit: 200 },
      storage: this.storage,
      storageBusy: this.storageBusy,
      setup: await this.projectSetup()
    };
  }

  /** Measures what Squad keeps on disk for this project. */
  async checkStorage(): Promise<void> {
    if (this.storageBusy) return;
    this.storageBusy = true;
    void this.refresh();
    try {
      const deadline = Date.now() + 60_000;
      const runs = this.teamChat.snapshot().runs;
      const used = new Set(runs.flatMap(run => (run.trees ?? []).map(tree => tree.path)));
      const sizes: StorageReport['runs'] = [];
      let partial = false;
      for (const run of runs) {
        let bytes = 0;
        for (const tree of run.trees ?? []) {
          const size = await folderSize(tree.path, deadline);
          bytes += size.bytes;
          partial ||= size.partial;
        }
        sizes.push({ id: run.id, title: runName(run), bytes, disposable: Boolean(run.trees?.length) && disposableRun(run), settled: settledAt(run) });
      }
      const leftovers: StorageReport['leftovers'] = [];
      for (const runFolder of this.subfolders(this.worktreeRoot)) {
        const inner = this.subfolders(runFolder);
        for (const path of inner.length ? inner : [runFolder]) {
          if (used.has(path)) continue;
          const size = await folderSize(path, deadline);
          partial ||= size.partial;
          leftovers.push({ path, bytes: size.bytes });
        }
      }
      const keep = new Set([...used].map(path => basename(sessionFolder('', path))));
      const transcripts: StorageReport['transcripts'] = { paths: [], bytes: 0, keptBytes: 0 };
      for (const account of await this.profiles.list('claude')) {
        for (const path of await sessionFolders(account.configDir, this.worktreeRoot)) {
          const size = await folderSize(path, deadline);
          partial ||= size.partial;
          if (keep.has(basename(path))) transcripts.keptBytes += size.bytes;
          else {
            transcripts.paths.push(path);
            transcripts.bytes += size.bytes;
          }
        }
      }
      let stateBytes = 0;
      try {
        stateBytes = this.stateFile ? statSync(this.stateFile).size : 0;
      } catch {
        // No state file yet.
      }
      this.storage = { time: Date.now(), runs: sizes, leftovers, transcripts, stateBytes, partial };
    } finally {
      this.storageBusy = false;
      void this.refresh();
    }
  }

  private subfolders(path: string): string[] {
    try {
      return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(path, entry.name));
    } catch {
      return [];
    }
  }

  /** Lets the user pick what to delete: runs whose work is merged or pushed, unused worktree folders, and old transcripts. */
  async cleanStorage(): Promise<void> {
    const busy = () => this.requireIdleForCleanup();
    busy();
    await this.checkStorage();
    busy();
    const report = this.storage;
    if (!report) return;
    const day = 86_400_000;
    const days = cleanupDays();
    type Item = vscode.QuickPickItem & { run?: string; leftover?: string; transcripts?: boolean };
    const items: Item[] = [
      ...report.runs.filter(run => run.disposable).map(run => ({
        label: `$(git-merge) ${run.title}`,
        description: formatBytes(run.bytes),
        detail: `Run worktrees · merged or pushed ${Math.max(0, Math.round((Date.now() - run.settled) / day))} days ago; the branches stay on the remote`,
        picked: days > 0 && Date.now() - run.settled > days * day,
        run: run.id
      })),
      ...report.leftovers.map(item => ({
        label: `$(folder) ${relative(this.worktreeRoot, item.path)}`,
        description: formatBytes(item.bytes),
        detail: 'Worktree folder that no run uses; uncommitted files in it are deleted, unmerged branches are kept',
        picked: true,
        leftover: item.path
      })),
      ...(report.transcripts.paths.length ? [{
        label: '$(history) Worker transcripts of removed runs',
        description: formatBytes(report.transcripts.bytes),
        detail: `${report.transcripts.paths.length} folder${report.transcripts.paths.length === 1 ? '' : 's'} in Claude Code accounts`,
        picked: true,
        transcripts: true
      }] : [])
    ];
    if (!items.length) {
      void vscode.window.showInformationMessage('Nothing to clean up. Runs that are not merged or pushed are removed from their run card.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items, { canPickMany: true, title: 'Clean up Squad storage', placeHolder: 'Pick what to delete' });
    if (!picked?.length) return;
    busy();
    const { freed, kept } = await this.applyStorageClean(report, picked);
    void vscode.window.showInformationMessage(`Freed about ${formatBytes(freed)}.${kept.length ? ` Kept unmerged branch${kept.length === 1 ? '' : 'es'}: ${kept.join(', ')}.` : ''}`);
    void this.checkStorage();
  }

  /** While a run is being prepared its new worktrees are not recorded yet and would look unused. */
  private requireIdleForCleanup(): void {
    const chat = this.teamChat.snapshot();
    if (chat.busy || chat.remote) throw new Error('Wait until Squad finishes preparing the run or running the step, then clean up.');
  }

  /** Deletes the picked parts of a storage report. Returns the bytes freed and the unmerged branches that were kept. */
  private async applyStorageClean(report: StorageReport, picked: readonly { run?: string; leftover?: string; transcripts?: boolean }[]): Promise<{ freed: number; kept: string[] }> {
    let freed = 0;
    const kept: string[] = [];
    for (const item of picked) {
      if (item.run) {
        await this.teamChat.cleanRun(item.run);
        freed += report.runs.find(run => run.id === item.run)?.bytes ?? 0;
      } else if (item.leftover) {
        const branch = await this.removeLeftover(item.leftover);
        if (branch) kept.push(branch);
        freed += report.leftovers.find(entry => entry.path === item.leftover)?.bytes ?? 0;
      } else if (item.transcripts) {
        await removeFolders(report.transcripts.paths);
        freed += report.transcripts.bytes;
      }
    }
    await removeFolders(this.subfolders(this.worktreeRoot).filter(path => !this.subfolders(path).length && !readdirSync(path).length));
    this.storage = undefined;
    return { freed, kept };
  }

  /** A measurement made now, for MCP clients. Waits for one that is already running. */
  private async measureStorage(): Promise<StorageReport> {
    while (this.storageBusy) await new Promise(resolve => setTimeout(resolve, 200));
    await this.checkStorage();
    if (!this.storage) throw new Error('The storage could not be measured. Try again.');
    return this.storage;
  }

  /** The Project tab's storage numbers for MCP clients. Transcripts sit in account folders, so only their count and size leave. */
  private async storageView(): Promise<SquadStorage> {
    const report = await this.measureStorage();
    return {
      time: report.time, partial: report.partial,
      freeBytes: await freeBytes(this.worktreeRoot).catch(() => undefined), minimumFreeBytes: minFreeBytes(), cleanupAfterDays: cleanupDays(),
      stateBytes: report.stateBytes, runs: report.runs,
      folders: report.leftovers.map(item => ({ name: relative(this.worktreeRoot, item.path), bytes: item.bytes })),
      transcripts: { folders: report.transcripts.paths.length, bytes: report.transcripts.bytes, keptBytes: report.transcripts.keptBytes }
    };
  }

  /** Cleaning for MCP clients, which asked the user first: the same deleting as the Clean up button, without its picker. */
  private async cleanStoragePicked(pick: { runs: string[]; folders: string[]; transcripts: boolean }) {
    this.requireIdleForCleanup();
    const report = await this.measureStorage();
    this.requireIdleForCleanup();
    // Only what this measurement still offers: things may have changed while the request waited for the user.
    const runs = report.runs.filter(run => run.disposable && pick.runs.includes(run.id));
    const leftovers = report.leftovers.filter(item => pick.folders.includes(relative(this.worktreeRoot, item.path)));
    const transcripts = pick.transcripts && report.transcripts.paths.length > 0;
    const { freed, kept } = await this.applyStorageClean(report, [
      ...runs.map(run => ({ run: run.id })), ...leftovers.map(item => ({ leftover: item.path })), ...(transcripts ? [{ transcripts: true }] : [])
    ]);
    void this.checkStorage();
    return {
      freedBytes: freed, runs: runs.map(run => run.id), folders: leftovers.map(item => relative(this.worktreeRoot, item.path)),
      transcriptFolders: transcripts ? report.transcripts.paths.length : 0, keptBranches: kept
    };
  }

  /** Removes a worktree folder no run uses. Returns its branch when the branch is kept because it is not merged. */
  private async removeLeftover(path: string): Promise<string | undefined> {
    let gitFile = '';
    try {
      gitFile = readFileSync(join(path, '.git'), 'utf8');
    } catch {
      // Not a worktree (or already detached from its repository): just delete the folder.
    }
    const repo = /^gitdir: (.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(gitFile)?.[1];
    if (repo && existsSync(repo)) {
      const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], path).catch(() => '')).trim();
      if (validBranch(branch) && branch.startsWith('xdev/squad/')) {
        const merged = await git(['merge-base', '--is-ancestor', branch, 'HEAD'], repo).then(() => true, () => false);
        const { branchKept } = await this.worktrees.clean({ repo, path, branch, merged, changed: 0 });
        await removeFolders([path]);
        return branchKept ? branch : undefined;
      }
      await git(['worktree', 'remove', '--force', path], repo).catch(() => undefined);
      await git(['worktree', 'prune'], repo).catch(() => undefined);
    }
    await removeFolders([path]);
    return undefined;
  }

  /** Grants workers one more server from .mcp.json, asking which tools and roles. Saved in this project's settings. */
  async addMcp(): Promise<void> {
    const folder = workspaceFolder();
    if (!folder) throw new Error('Open a workspace folder first.');
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before giving workers MCP servers.');
    const available = Object.keys(readProjectMcp(folder)).filter(name => name !== mcpServerName && !mcpGrants().some(grant => grant.name === name));
    const custom = '$(edit) Define a server in settings…';
    const name = await vscode.window.showQuickPick([...available, custom], {
      title: 'Give Squad workers an MCP server', placeHolder: available.length ? 'Servers in this project\'s .mcp.json' : 'No unused servers in .mcp.json'
    });
    if (!name) return;
    if (name === custom) {
      await this.editMcpSettings();
      return;
    }
    const tools = await vscode.window.showInputBox({
      title: `Tools workers may call on ${name}`,
      prompt: 'Comma-separated tool names as the server lists them, for example query, list_tables. Use * only for read-only servers.',
      validateInput: value => value.split(',').map(item => item.trim()).filter(Boolean).every(item => item === '*' || /^[A-Za-z0-9_.-]{1,80}$/.test(item))
        && value.trim() ? undefined : 'Enter tool names separated by commas, or *.'
    });
    if (!tools) return;
    const picked = await vscode.window.showQuickPick(roles.map(role => ({ label: role, picked: role !== 'Review' })), {
      canPickMany: true, title: `Roles that may use ${name}`, placeHolder: 'AI reviews (gates) never get MCP servers'
    });
    if (!picked?.length) return;
    const config = vscode.workspace.getConfiguration('xdevAi.squad');
    const current = config.inspect<Record<string, unknown>>('mcpServers')?.workspaceValue ?? {};
    await config.update('mcpServers', {
      ...current, [name]: { tools: [...new Set(tools.split(',').map(item => item.trim()).filter(Boolean))], roles: picked.map(item => item.label) }
    }, vscode.ConfigurationTarget.Workspace);
  }

  /** The Squad grants set in this project's settings; throws when `name` is not one of them. */
  private projectMcpGrants(name: unknown): Record<string, unknown> {
    const current = { ...(vscode.workspace.getConfiguration('xdevAi.squad').inspect<Record<string, unknown>>('mcpServers')?.workspaceValue ?? {}) };
    if (typeof name !== 'string' || !Object.hasOwn(current, name)) {
      throw new Error('This server is not set in the project settings. Remove it where it is defined (user settings).');
    }
    return current;
  }

  /** Removes one Squad grant from this project's settings, without asking. */
  private async removeMcpGrant(name: string): Promise<void> {
    const current = this.projectMcpGrants(name);
    delete current[name];
    await vscode.workspace.getConfiguration('xdevAi.squad').update('mcpServers', Object.keys(current).length ? current : undefined, vscode.ConfigurationTarget.Workspace);
  }

  async removeMcp(name: unknown): Promise<void> {
    this.projectMcpGrants(name);
    const remove = 'Remove';
    if (await vscode.window.showWarningMessage(`Stop giving Squad workers the MCP server “${name}”?`, {
      modal: true, detail: 'The server stays in .mcp.json; only the Squad grant is removed from this project\'s settings.'
    }, remove) !== remove) return;
    await this.removeMcpGrant(name as string);
  }

  /** The MCP tab for MCP clients: grants and unused servers. Arguments, addresses, env, and headers may hold secrets, so only their shape is given. */
  private mcpServerList(): SquadMcpServers {
    const folder = workspaceFolder();
    const grants = mcpGrants();
    const project = vscode.workspace.getConfiguration('xdevAi.squad').inspect<Record<string, unknown>>('mcpServers')?.workspaceValue ?? {};
    const host = (url: string) => {
      try {
        return new URL(url).host;
      } catch {
        return undefined;
      }
    };
    return {
      servers: grants.map(({ name, source, tools, roles: granted, problem, server }) => ({
        name, source, tools, roles: granted, ...(problem ? { problem } : {}), removable: Object.hasOwn(project, name),
        ...(server ? {
          server: {
            type: server.type,
            ...(server.command ? { command: basename(server.command), arguments: server.args?.length ?? 0 } : {}),
            ...(server.url ? { host: host(server.url) } : {}),
            ...(server.env ? { env: Object.keys(server.env) } : {}),
            ...(server.headers ? { headers: Object.keys(server.headers) } : {})
          }
        } : {})
      })),
      available: folder && vscode.workspace.isTrusted
        ? Object.keys(readProjectMcp(folder)).filter(name => name !== mcpServerName && !grants.some(grant => grant.name === name)) : [],
      mcpFile: Boolean(folder && existsSync(join(folder, '.mcp.json')))
    };
  }

  private async editMcpSettings(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.openWorkspaceSettingsFile');
    void vscode.window.showInformationMessage('Add an entry under "xdevAi.squad.mcpServers": {"name": {"command": "…", "args": [], "tools": ["…"], "roles": ["Implement"]}}.');
  }

  /** Squad worktrees of the workspace's repositories that no run in this window uses. */
  private async leftoverWorktrees(): Promise<{ folder: string; leftovers: LeftoverWorktree[] }> {
    const folder = workspaceFolder();
    if (!folder) throw new Error('Open a workspace folder first.');
    const known = new Set(this.teamChat.snapshot().runs.flatMap(run => (run.trees ?? []).map(tree => tree.path)));
    const repos = [...new Set(await Promise.all((await this.repositories()).map(repo => git(['rev-parse', '--show-toplevel'], repositoryPath(repo) ?? folder).then(top => top.trim(), () => ''))))].filter(Boolean);
    return { folder, leftovers: (await Promise.all(repos.map(repo => this.worktrees.leftovers(repo, known)))).flat() };
  }

  /** Removes leftover worktrees. Returns the branches that were kept because they are not merged. */
  private async removeWorktrees(items: readonly LeftoverWorktree[]): Promise<string[]> {
    const kept: string[] = [];
    for (const item of items) if ((await this.worktrees.clean(item)).branchKept) kept.push(item.branch);
    return kept;
  }

  async cleanWorktrees(): Promise<void> {
    const { folder, leftovers } = await this.leftoverWorktrees();
    if (!leftovers.length) {
      void vscode.window.showInformationMessage('No leftover Squad worktrees in this workspace.');
      return;
    }
    const day = 86_400_000;
    const picked = await vscode.window.showQuickPick(leftovers.map(item => ({
      label: item.branch,
      description: relative(folder, item.repo) || '.',
      detail: `${item.merged ? 'Merged' : 'Not merged: the branch is kept'} · last commit ${item.changed ? `${Math.max(0, Math.round((Date.now() - item.changed) / day))} days ago` : 'unknown'} · ${item.path}`,
      picked: item.merged || Date.now() - item.changed > day,
      item
    })), {
      canPickMany: true, title: 'Remove leftover Squad worktrees',
      placeHolder: 'Uncommitted files in a removed worktree are deleted. Another window may still use a recent one.'
    });
    if (!picked?.length) return;
    const kept = await this.removeWorktrees(picked.map(({ item }) => item));
    void vscode.window.showInformationMessage(`Removed ${picked.length} worktree${picked.length === 1 ? '' : 's'}.${kept.length ? ` Kept unmerged branch${kept.length === 1 ? '' : 'es'}: ${kept.join(', ')}.` : ''}`);
  }

  /**
   * Git repositories in every folder of the workspace, cached for a minute because a large workspace is slow to scan.
   * Those of the first folder keep the names of a one-folder workspace; the others start with their folder's label.
   */
  repositories(): Promise<string[]> {
    const roots = workspaceRoots();
    if (!roots.length) return Promise.resolve([]);
    const folder = roots.map(root => `${root.label}\n${root.path}`).join('\n');
    const cached = this.repositoryCache;
    if (cached?.folder === folder && Date.now() - cached.time < 60_000) return cached.list;
    const tops = new Set(roots.map(root => root.path));
    // A workspace folder counts when it sits anywhere inside a repository; nested folders only when they are a repository root.
    const list = workspaceRepositories(roots, path => git(['rev-parse', '--show-toplevel'], path)
      .then(top => tops.has(path) || relative(top.trim(), path) === '', () => false));
    this.repositoryCache = { folder, time: Date.now(), list };
    return list;
  }

  /** Copies enabled skills into every Claude Code account so headless workers load them on demand. */
  async syncProfiles(): Promise<number> {
    if (!squadSetting('syncSkillsToProfiles', true)) return 0;
    return syncProfileSkills(await this.profiles.list('claude'), this.teamChat.customizations.enabledSkills());
  }

  private syncFolderPath(): string | undefined {
    const configured = squadSetting<string>('syncFolder', '').trim();
    if (!configured) return undefined;
    if (isAbsolute(configured)) return configured;
    const folder = workspaceFolder();
    return folder ? join(folder, configured) : undefined;
  }

  /**
   * Two-way sync of skills and Squad memory with a folder, normally a clone of the team's docs repository.
   * Git pull and a local commit happen automatically; pushing always asks first.
   */
  async syncFolder(): Promise<void> {
    let folder = this.syncFolderPath();
    if (!folder) {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
        openLabel: 'Use for skill sync', title: 'Choose a folder (for example a clone of your docs repository) to sync skills and memory'
      });
      if (!picked?.[0]) return;
      folder = picked[0].fsPath;
      await vscode.workspace.getConfiguration('xdevAi.squad').update('syncFolder', folder,
        vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
    }
    const { summary, committed, record } = await this.syncWithFolder(folder);
    if (committed) {
      const push = 'Push';
      const choice = await vscode.window.showInformationMessage('Skills and memory were committed in the sync folder. Push them to the remote?', {
        modal: true, detail: `${folder}\nTeammates receive the change on their next sync.`
      }, push);
      if (choice === push) {
        await git(['push', '-q'], folder);
        await record(`${summary} · pushed`);
      }
    }
  }

  /**
   * The sync itself, without a dialog: pulls, merges skills and memory both ways, commits locally, and shares
   * the skills with the Claude Code accounts. `record` saves a new summary, for example after a push.
   */
  private async syncWithFolder(folder: string): Promise<{ summary: string; committed: boolean; accounts: number; record(summary: string): Promise<void> }> {
    const repository = await git(['rev-parse', '--show-toplevel'], folder).then(() => true, () => false);
    const notes: string[] = [];
    if (repository) {
      const upstream = await git(['rev-parse', '--abbrev-ref', '@{u}'], folder).then(() => true, () => false);
      if (upstream) {
        await git(['pull', '--ff-only', '-q'], folder).catch((error: Error) => notes.push(`Pull skipped: ${error.message}`));
      }
    }
    const customizations = this.teamChat.customizations;
    const remote = await readSyncFolder(folder);
    const state = customizations.read();
    const merge = mergeSkills(state.skills, remote.skills, state.syncBase ?? {});
    const memoryAdded = await this.teamChat.memory.merge(remote.memory);
    await writeSyncFolder(folder, merge.skills.filter(skill => !skill.name.endsWith('(sync copy)')), this.teamChat.memory.read());
    let committed = false;
    if (repository) {
      await git(['add', '--', 'skills', 'memory'], folder);
      const staged = (await git(['diff', '--cached', '--name-only'], folder)).trim();
      if (staged) {
        await git(['commit', '-q', '-m', 'xDev: sync skills and memory'], folder)
          .then(() => { committed = true; }, (error: Error) => notes.push(`Commit failed: ${error.message}`));
      }
    }
    const summary = [
      `${merge.skills.length} skills`, merge.pulled ? `${merge.pulled} updated from folder` : '',
      merge.conflicts ? `${merge.conflicts} conflict${merge.conflicts === 1 ? '' : 's'} kept as “(sync copy)”` : '',
      memoryAdded ? `${memoryAdded} memory notes added` : '', committed ? 'committed locally' : '', ...notes
    ].filter(Boolean).join(' · ');
    const record = (text: string) => customizations.applySync(merge.skills, merge.base, { time: Date.now(), folder, summary: text });
    await record(summary);
    const accounts = await this.syncProfiles();
    return { summary, committed, accounts, record };
  }

  /** Skill sync for MCP clients: no folder picker and no push, which stay with the user at VS Code. */
  private async syncSkillsQuietly(): Promise<SkillSyncResult> {
    const folder = this.syncFolderPath();
    if (!folder) return { accounts: await this.syncProfiles() };
    const { summary, committed, accounts } = await this.syncWithFolder(folder);
    await this.refresh();
    return { folder: { path: folder, summary, committed }, accounts };
  }

  registerChatTools(): void {
    this.chatTools = registerSquadTools(this.context, this.teamChat);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const receiver = view.webview.onDidReceiveMessage(message => {
      if (message?.type === 'ready') {
        this.ready = true;
        this.showRequestedTab();
        void this.refresh();
        return;
      }
      this.actions = this.actions.then(async () => {
        if (this.view !== view) return;
        const type = message?.type === 'squadChat' ? 'chatSettled' :
          message?.type === 'workspace' || message?.type === 'project' || message?.type === 'mcp' ? 'workspaceSettled' : 'settled';
        try {
          const data = await this.receive(message);
          await this.refresh();
          void view.webview.postMessage({ type, action: message?.action, data });
        } catch (error) {
          void view.webview.postMessage({
            type,
            error: error instanceof Error ? error.message : 'Unable to update the squad.'
          });
        }
      });
    });
    const visibility = view.onDidChangeVisibility(() => {
      if (view.visible) void this.refresh();
    });
    view.onDidDispose(() => {
      receiver.dispose();
      visibility.dispose();
      if (this.view === view) this.view = undefined;
    });
    view.webview.html = squadHtml(view.webview, media);
  }

  /** Opens the SDLC report of the current workflow as an unsaved Markdown document. */
  async openWorkflowReport(): Promise<void> {
    try {
      const document = await vscode.workspace.openTextDocument({ language: 'markdown', content: this.teamChat.workflowReport() });
      await vscode.window.showTextDocument(document, { preview: false });
    } catch (error) {
      void vscode.window.showWarningMessage(error instanceof Error ? error.message : 'Could not build the SDLC report.');
    }
  }

  /**
   * Saves the evidence file of the current workflow to a folder the person picks, as Markdown and as JSON, at any
   * stage. It is built after the folder is picked, from the records as they are then; before Release it says it is a draft.
   */
  async exportEvidence(): Promise<void> {
    if (!this.teamChat.snapshot().workflow) {
      void vscode.window.showWarningMessage('Start a workflow in xDev Squad → Workflow.');
      return;
    }
    const picked = await vscode.window.showOpenDialog({
      title: 'Export Evidence File', openLabel: 'Save Here', canSelectFiles: false, canSelectFolders: true, canSelectMany: false
    });
    const folder = picked?.[0];
    if (!folder) return;
    try {
      const file = this.teamChat.evidenceFile();
      const { workflow } = JSON.parse(file.json) as { workflow: { id: string; releasedAt?: string } };
      const name = `evidence-${workflow.id.replace(/[^\w-]/g, '').slice(0, 8) || 'workflow'}-${workflow.releasedAt?.slice(0, 10) ?? 'draft'}`;
      const [markdown, json] = ['md', 'json'].map(extension => join(folder.fsPath, `${name}.${extension}`));
      const names = `${basename(markdown)} and ${basename(json)}`;
      if ((existsSync(markdown) || existsSync(json)) && await vscode.window.showWarningMessage(`Replace ${names}?`, {
        modal: true, detail: 'An evidence file of this workflow is already in that folder.'
      }, 'Replace') !== 'Replace') return;
      // The JSON is written as it was hashed, so the SHA-256 at the end of the Markdown matches the file.
      writeFileSync(markdown, file.markdown, 'utf8');
      writeFileSync(json, file.json, 'utf8');
      const open = 'Open';
      if (await vscode.window.showInformationMessage(`Evidence file saved: ${names}. SHA-256 of the JSON: ${file.sha256}`, open) === open) {
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(markdown), { preview: false });
      }
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Could not save the evidence file.');
    }
  }

  async open(tab: SquadTab): Promise<void> {
    this.requestedTab = tab;
    await vscode.commands.executeCommand(`${viewId}.focus`);
    this.showRequestedTab();
  }

  private showRequestedTab(): void {
    if (!this.ready || !this.view?.visible || !this.requestedTab) return;
    void this.view.webview.postMessage({ type: 'selectTab', tab: this.requestedTab });
    this.requestedTab = undefined;
  }

  dispose(): void {
    clearTimeout(this.remotePoll);
    clearTimeout(this.pruneTimer);
    clearInterval(this.pruneTimer);
    this.deployWatches.dispose();
    this.stateWatch?.dispose();
    this.view = undefined;
    this.board?.dispose();
    this.stopTeam();
    this.teamChat.cancel();
    for (const controller of this.running.values()) controller.abort();
  }

  /** Opens the Squad board: the tasks of the pending plan and of every run, in columns that dragging moves between. */
  openBoard(): void {
    if (this.board) {
      this.board.reveal();
      return;
    }
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const panel = this.board = vscode.window.createWebviewPanel('xdevAi.squadBoard', 'Squad Board', vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true
    });
    const uri = (file: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
    panel.webview.html = kanbanPage({ cspSource: panel.webview.cspSource, nonce: randomBytes(16).toString('base64'), script: uri('kanban.js'), style: uri('kanban.css') });
    panel.webview.onDidReceiveMessage(async message => {
      if (message?.type === 'ready') return this.postBoard();
      if (message?.type === 'open') return this.open('chat');
      if (message?.type === 'watch' || message?.type === 'unwatch') {
        // The live view of one task: sent again every second while it is open.
        clearInterval(this.watchTimer);
        this.watching = message.type === 'watch' && typeof message.id === 'string' ? message.id : undefined;
        if (this.watching) this.watchTimer = setInterval(() => void this.postWatch(), 1_000);
        return this.postWatch();
      }
      if (message?.type === 'teamSettings') return vscode.commands.executeCommand('workbench.action.openSettings', 'xdevAi.squad.team');
      if (!['move', 'teamRequest', 'teamStage', 'teamSync'].includes(message?.type)) return;
      let reply: { error?: string; text?: string };
      try {
        if (message.type === 'teamSync') {
          if (!this.team) throw new Error('Turn on xdevAi.squad.team.enabled to share the board.');
          await this.team.sync();
          reply = { text: 'Team board synced.' };
        } else if (message.type === 'teamRequest') reply = { text: await this.requestFromTeamCard(message.id) };
        else if (message.type === 'teamStage') reply = { text: await this.approveTeamStage(message.member) };
        else reply = { text: await this.moveCard(message.id, message.to) };
      } catch (error) {
        reply = { error: error instanceof Error ? error.message : 'Could not move the task.' };
      }
      this.postBoard();
      void panel.webview.postMessage({ type: 'moved', ...reply });
    });
    panel.onDidDispose(() => {
      if (this.board !== panel) return;
      this.board = undefined;
      this.watching = undefined;
      clearInterval(this.watchTimer);
    });
  }

  private watching?: string;
  private watchTimer?: ReturnType<typeof setInterval>;
  private watchBusy = false;

  /** Sends what the watched task is doing to the board. A task that is gone closes the view. */
  private async postWatch(): Promise<void> {
    const id = this.watching;
    if (!id || !this.board?.visible || this.watchBusy) return;
    this.watchBusy = true;
    try {
      const snapshot = this.teamChat.snapshot();
      const card = findCard(kanbanBoard({ runs: snapshot.runs, plan: snapshot.plan, busyRuns: snapshot.busyRuns, workflow: snapshot.workflow }), id);
      let activity: unknown;
      if (card?.kind === 'step' && card.runId) {
        const found = await this.teamChat.stepActivity(card.runId, card.index);
        activity = { ...found, items: found.items.map(item => ({ ...item, text: item.text.length > 2_000 ? `${item.text.slice(0, 1_999)}…` : item.text })) };
      } else if (card) {
        activity = {
          title: card.title, role: card.role, account: card.profile, status: 'planned', working: false, brief: card.brief, source: 'none', total: 0, items: [],
          note: 'This task starts after the plan is approved.'
        };
      }
      if (this.watching === id) void this.board?.webview.postMessage({ type: 'watch', id, activity });
    } catch (error) {
      if (this.watching === id) void this.board?.webview.postMessage({ type: 'watch', id, error: error instanceof Error ? error.message : 'Could not read this task.' });
    } finally {
      this.watchBusy = false;
    }
  }

  /** Approves the pending plan after the user confirms, as the Approve plan button in the @xdev chat asks. */
  async approvePlan(planId: unknown): Promise<void> {
    const plan = this.teamChat.pendingPlan();
    if (!plan || (planId !== undefined && planId !== plan.id)) {
      void vscode.window.showWarningMessage('This plan is no longer waiting for approval.');
      return;
    }
    const approve = 'Approve plan';
    const tasks = plan.jobs.map(job => `${job.role} · ${job.profile}: ${job.brief.length > 160 ? `${job.brief.slice(0, 159)}…` : job.brief}`).join('\n');
    if (await vscode.window.showWarningMessage('Approve this Squad plan?', {
      modal: true, detail: `Its tasks become runs; no step starts until you run it from the Squad Board or Chat.\n\n${tasks}`
    }, approve) !== approve) return;
    try {
      await (await this.teamChat.approve(plan.id, undefined, approval().approver)).finished;
      const open = 'Open Squad Board';
      if (await vscode.window.showInformationMessage('Plan approved. Start its tasks on the Squad Board.', open) === open) this.openBoard();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Could not approve the plan.');
    }
  }

  private postBoard(): void {
    if (!this.board) return;
    const snapshot = this.teamChat.snapshot();
    void this.board.webview.postMessage({
      type: 'board',
      board: kanbanBoard({ runs: snapshot.runs, plan: snapshot.plan, busyRuns: snapshot.busyRuns, workflow: snapshot.workflow }),
      team: this.team?.view()
    });
  }

  private poolTermsAsking = false;

  /**
   * Asks once per combination of settings and accounts before Squad moves worker steps between two or more Claude
   * Code or Codex accounts, as Anthropic's and OpenAI's terms limit pooling and sharing. "Turn off" puts both settings back to their defaults.
   */
  async checkPoolTerms(): Promise<void> {
    if (this.poolTermsAsking) return;
    const warning = poolTermsWarning({
      accountPool: squadSetting<string>('accountPool', 'role'),
      onUsageLimit: squadSetting<string>('onUsageLimit', 'stop'),
      poolAccounts: squadSetting<unknown[]>('poolAccounts', []).filter((item): item is string => typeof item === 'string')
    }, await Promise.resolve().then(() => this.profiles.list()).catch(() => []));
    const acknowledged = 'xdevAi.squad.poolTermsAcknowledged';
    if (!warning || this.context.globalState.get<string[]>(acknowledged, []).includes(warning.key)) return;
    this.poolTermsAsking = true;
    try {
      const { message, detail } = poolTermsMessage(warning);
      const allowed = 'They are allowed';
      const off = 'Turn off';
      const choice = await vscode.window.showWarningMessage(message, { modal: true, detail }, allowed, off);
      if (choice === allowed) {
        await this.context.globalState.update(acknowledged, [...this.context.globalState.get<string[]>(acknowledged, []), warning.key].slice(-20));
        void this.audit?.record('user', 'squad_pool_terms_acknowledged', true, { accounts: warning.accounts.length, modes: warning.modes.length });
        return;
      }
      if (choice !== off) return;
      const config = vscode.workspace.getConfiguration('xdevAi.squad');
      for (const key of ['accountPool', 'onUsageLimit']) {
        const value = config.inspect(key);
        if (value?.workspaceFolderValue !== undefined) await config.update(key, undefined, vscode.ConfigurationTarget.WorkspaceFolder);
        if (value?.workspaceValue !== undefined) await config.update(key, undefined, vscode.ConfigurationTarget.Workspace);
        if (value?.globalValue !== undefined) await config.update(key, undefined, vscode.ConfigurationTarget.Global);
      }
      void vscode.window.showInformationMessage('Squad keeps each worker step on its role\'s account and stops at a usage limit.');
    } finally {
      this.poolTermsAsking = false;
    }
  }

  /** Starts, restarts, or stops the shared team board from the xdevAi.squad.team settings. */
  async configureTeam(): Promise<void> {
    const config = vscode.workspace.getConfiguration('xdevAi.squad.team');
    const folder = workspaceFolder();
    const enabled = config.get<boolean>('enabled', false) && Boolean(folder) && vscode.workspace.isTrusted;
    const remote = config.get<string>('remote', 'origin') || 'origin';
    const branch = config.get<string>('branch', 'xdev-squad') || 'xdev-squad';
    const seconds = Math.max(15, Number(config.get<number>('syncSeconds', 60)) || 60);
    const signature = enabled ? JSON.stringify([folder, remote, branch, seconds]) : '';
    if (signature === this.teamConfig) return;
    this.stopTeam();
    this.teamConfig = signature;
    if (!enabled || !folder) {
      this.teamConsentAsked = false;
      this.postBoard();
      return;
    }
    const runGit = gitIn(folder);
    let store: TeamBranch;
    let url: string;
    try {
      store = new TeamBranch(runGit, join(this.context.globalStorageUri.fsPath, 'team', `${workspaceKey(folder)}.index`), remote, branch);
      url = (await runGit(['remote', 'get-url', remote])).trim().replace(/\/\/[^/@]+@/, '//');
    } catch (error) {
      this.teamConfig = '';
      void vscode.window.showWarningMessage(`The Squad team board needs a git remote "${remote}" in this folder: ${error instanceof Error ? error.message : error}`);
      return;
    }
    const consentKey = 'xdevAi.squad.team.consent';
    if (this.context.workspaceState.get<string>(consentKey) !== `${url}#${branch}`) {
      if (this.teamConsentAsked) {
        this.teamConfig = '';
        return;
      }
      this.teamConsentAsked = true;
      const share = 'Share the board';
      const choice = await vscode.window.showWarningMessage(`Share your Squad board on branch "${branch}" of ${url}?`, {
        modal: true,
        detail: 'Everyone who can read this repository sees your run titles, the first line of each task, questions from workers, '
          + 'and the draft of the workflow stage waiting for approval. Prompts, transcripts, diffs, and accounts stay on this machine. '
          + 'Everyone who can push can ask you to approve or answer; you are asked first unless xdevAi.squad.team.teammateApprovals is "apply".'
      }, share);
      if (choice !== share) {
        this.teamConfig = '';
        return;
      }
      await this.context.workspaceState.update(consentKey, `${url}#${branch}`);
      if (JSON.stringify([folder, remote, branch, seconds]) !== this.teamConfig) return;
    }
    mkdirSync(join(this.context.globalStorageUri.fsPath, 'team'), { recursive: true, mode: 0o700 });
    const team = this.team = new TeamSync(store, {
      member: async () => {
        const email = (await runGit(['config', 'user.email']).catch(() => '')).trim();
        if (!email) throw new Error('Set git user.email in this repository to share the Squad board.');
        return { id: memberId(email), name: (await runGit(['config', 'user.name']).catch(() => '')).trim() || 'Teammate' };
      },
      source: () => {
        const snapshot = this.teamChat.snapshot();
        return { runs: snapshot.runs, plan: snapshot.plan, busyRuns: snapshot.busyRuns, workflow: snapshot.workflow };
      },
      approvals: () => {
        const mode = vscode.workspace.getConfiguration('xdevAi.squad.team').get<string>('teammateApprovals');
        return (['ask', 'apply', 'ignore'] as const).find(value => value === mode) ?? 'ask' satisfies TeammateApprovals;
      },
      ask: async (_action, summary) => {
        const apply = 'Apply';
        const decline = 'Decline';
        const choice = await vscode.window.showInformationMessage(`Squad team: ${summary}`, apply, decline);
        return choice === apply ? 'apply' : choice === decline ? 'decline' : undefined;
      },
      apply: action => this.applyTeamAction(action),
      changed: () => this.postBoard(),
      record: (action, ok, details, error) => void this.audit?.record('team', action, ok, details, error)
    });
    this.teamChat.teamRequests = {
      waiting: () => team.waiting(), answer: (id, choice) => team.answer(id, choice), summary: () => team.summary(), sync: () => team.sync(),
      board: () => team.view(), request: target => team.request(target)
    };
    const tick = () => void team.sync().catch(() => undefined);
    tick();
    this.teamTimer = setInterval(tick, seconds * 1000);
    this.teamTimer.unref?.();
  }

  private stopTeam(): void {
    this.teamChat.teamRequests = undefined;
    clearInterval(this.teamTimer);
    this.team?.dispose();
    this.team = undefined;
  }

  /** Runs a teammate's request that the owner accepted. Checked against the current state by TeamSync first. */
  private async applyTeamAction(action: TeamAction): Promise<void> {
    if (action.kind === 'approvePlan') {
      // The yes is the teammate's, given on the team board; the gate of the plan names them, as a stage approval does.
      await (await this.teamChat.approve(action.planId, undefined, approval().approver, undefined, { from: 'vscode', by: `team: ${action.by.name}` })).finished;
      return;
    }
    if (action.kind === 'approveStage') {
      const draft = this.teamChat.snapshot().workflow?.draft;
      if (!draft) throw new Error('The stage has no draft.');
      await this.teamChat.approveStage(action.workflowId, action.step, draft, undefined, { by: `team: ${action.by.name}` });
      return;
    }
    const started = await this.teamChat.runStep(action.runId, undefined, undefined, action.answer);
    void started.finished.catch(error => void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'The step failed.'));
  }

  /** A teammate's card moved to Running, or its button pressed: asks for the answer or a confirmation, then sends the request. */
  private async requestFromTeamCard(id: unknown): Promise<string> {
    const card = this.team?.view().columns.flatMap(column => column.cards).find(item => item.id === id);
    if (!this.team || !card) throw new Error('This task has changed. The board is up to date now.');
    if (card.request === 'answer') {
      const answer = await vscode.window.showInputBox({
        title: `${card.owner}'s ${card.role} asks`, prompt: card.question, ignoreFocusOut: true,
        validateInput: value => value.length > 2_000 ? 'At most 2,000 characters.' : undefined
      });
      if (!answer?.trim()) return 'No answer sent.';
      return this.team.request({ card: card.id, answer });
    }
    if (card.request === 'approvePlan') {
      const tasks = this.team.docOf(card.member)?.plan?.tasks.map(task => `${task.role}: ${task.brief}`).join('\n') ?? '';
      const approve = 'Approve plan';
      if (await vscode.window.showWarningMessage(`Approve ${card.owner}'s plan?`, {
        modal: true, detail: `${tasks}\n\nThe tasks start on ${card.owner}'s machine once they accept your approval.`
      }, approve) !== approve) return '';
      return this.team.request({ card: card.id });
    }
    throw new Error(`Only ${card.owner} can move this task.`);
  }

  /** Shows a teammate's stage draft beside the board and sends the approval after a confirmation. */
  private async approveTeamStage(member: unknown): Promise<string> {
    const doc = typeof member === 'string' ? this.team?.docOf(member) : undefined;
    const workflow = doc?.workflow;
    if (!this.team || !doc || !workflow?.stage || !workflow.draft) throw new Error('This workflow has no draft waiting for approval.');
    const document = await vscode.workspace.openTextDocument({ language: 'markdown', content: `# ${doc.member.name}: ${workflow.stage}\n\n${workflow.draft}\n` });
    await vscode.window.showTextDocument(document, { preview: true, viewColumn: vscode.ViewColumn.Beside });
    const approve = `Approve ${workflow.stage}`;
    if (await vscode.window.showWarningMessage(`Approve ${workflow.stage} of ${doc.member.name}'s workflow?`, {
      modal: true, detail: `You approve the draft shown beside the board. If ${doc.member.name} changes it before accepting, the approval is not used.`
    }, approve) !== approve) return '';
    return this.team.request({ member: doc.member.id });
  }

  /** Runs the Squad action a move on the board stands for, after checking it against the current state. */
  private async moveCard(id: unknown, to: unknown): Promise<string> {
    const snapshot = this.teamChat.snapshot();
    const board = kanbanBoard({ runs: snapshot.runs, plan: snapshot.plan, busyRuns: snapshot.busyRuns, workflow: snapshot.workflow });
    const card = findCard(board, id);
    if (!card) throw new Error('This task has changed. The board is up to date now.');
    const move = kanbanMove(card, to as KanbanColumn, remainingSteps(board, card.runId));
    if ('error' in move) throw new Error(move.error);
    const watch = (started: { finished: Promise<unknown> }) => void started.finished.catch(error =>
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'The step failed.'));
    switch (move.action) {
      case 'approvePlan':
        watch(await this.teamChat.approve(move.planId, undefined, approval().approver));
        return 'Plan approved: its tasks are runs now. Move a task to Running to start it.';
      case 'runStep':
        watch(await this.teamChat.runStep(move.runId));
        return `${card.role} is working.`;
      case 'answer': {
        const answer = await vscode.window.showInputBox({ title: `${card.role} asks`, prompt: move.question, ignoreFocusOut: true });
        if (!answer?.trim()) return 'No answer: the step stays blocked.';
        watch(await this.teamChat.runStep(move.runId, undefined, undefined, answer));
        return `${card.role} continues with your answer.`;
      }
      case 'skip':
      case 'finish':
      case 'stop': {
        const label = { skip: 'Skip step', finish: 'Finish run', stop: 'Stop step' }[move.action];
        if (await vscode.window.showWarningMessage(move.confirm, { modal: true }, label) !== label) return '';
        if (move.action === 'skip') await this.teamChat.skipStep(move.runId);
        else if (move.action === 'finish') await this.teamChat.finish(move.runId);
        else this.teamChat.cancel(move.runId);
        return { skip: 'Step skipped.', finish: 'Run finished and committed.', stop: 'Step stopped.' }[move.action];
      }
    }
  }

  async refresh(): Promise<void> {
    this.team?.publishSoon();
    this.postBoard();
    const view = this.view;
    if (!view?.visible) return;
    const id = ++this.refreshId;
    try {
      const accounts = await this.profilesForBoard();
      if (view !== this.view || id !== this.refreshId) return;
      this.teamChat.watchSetup();
      const teamChat = this.teamChat.snapshot();
      // Another window's run does not notify this one; poll while it lasts.
      clearTimeout(this.remotePoll);
      if (teamChat.remote) this.remotePoll = setTimeout(() => void this.refresh(), 3_000);
      void view.webview.postMessage({
        type: 'state',
        ...this.store.read(),
        teamChat,
        customizations: this.teamChat.customizations.read(),
        mcp: mcpControl()?.state(),
        artifacts: await this.teamChat.artifacts?.list() ?? [],
        memory: this.teamChat.memory.read(),
        sync: {
          folder: this.syncFolderPath() ?? '',
          profiles: squadSetting('syncSkillsToProfiles', true),
          approver: approval().approver,
          workers: {
            ...workerSummary(workerSettings('Implement')), models: squadSetting('workerModels', {}), repositoryCommands: repositoryCommands(),
            baseBranch: squadSetting<string>('baseBranch', '').trim()
          },
          deploy: deployTargets()
        },
        nativeChatTools: this.chatTools,
        project: await this.projectInfo(),
        accounts,
        running: [...this.running.keys()],
        errors: Object.fromEntries(this.errors)
      });
    } catch {
      if (view === this.view && id === this.refreshId) {
        void view.webview.postMessage({ type: 'loadError', error: 'Unable to load squad profiles.' });
      }
    }
  }

  private async profilesForBoard() {
    const [api, terminals] = await Promise.all([this.accounts.read(), this.profiles.list()]);
    return [
      ...api.accounts.map(account => ({
        id: `api:${account.id}`, kind: 'api', name: account.name, detail: providers[account.provider].name
      })),
      ...terminals.map(profile => ({
        id: terminalProfileId(profile), kind: 'terminal', name: profile.name, detail: terminalProviders[profile.provider].name
      }))
    ];
  }

  private async receive(input: unknown): Promise<unknown> {
    if (!input || typeof input !== 'object') return;
    const message = input as Record<string, unknown>;
    if (message.type === 'workspace') return this.updateWorkflowOrCustomizations(message);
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
        case 'saveSetting': return this.saveSetupValue(message.key, message.value);
        case 'applyPreset': {
          const text = await this.applySetupPreset();
          if (text) void vscode.window.showInformationMessage(text);
          return;
        }
        case 'openMcpFile': {
          const folder = workspaceFolder();
          if (!folder || !existsSync(join(folder, '.mcp.json'))) throw new Error('This project has no .mcp.json.');
          return vscode.window.showTextDocument(vscode.Uri.file(join(folder, '.mcp.json')));
        }
        case 'addMcp': return this.addMcp();
        case 'removeMcp': return this.removeMcp(message.name);
        case 'checkStorage':
          // Measuring can take a while on a large project; the tab updates when it finishes.
          void this.checkStorage();
          return;
        case 'cleanStorage': return this.cleanStorage();
      }
      return;
    }
    if (message.type === 'squadChat') {
      switch (message.action) {
        case 'send':
          await this.teamChat.send(message.text);
          return;
        case 'approve':
          await this.teamChat.approve(message.id, undefined, message.approver ?? approval().approver,message.repos ?? message.repo);
          return;
        case 'discard': return this.teamChat.discard(message.id);
        case 'stop': return this.teamChat.cancel(typeof message.id === 'string' && message.id ? message.id : undefined);
        case 'newChat': return this.teamChat.newChat();
        case 'openChat': return this.teamChat.openChat(message.id);
        case 'deleteChat': {
          const choice = await vscode.window.showWarningMessage('Delete this chat? Its worker runs are kept.', { modal: true }, 'Delete');
          return choice === 'Delete' ? this.teamChat.deleteChat(message.id) : undefined;
        }
        case 'runDiff': return this.showRunDiff(message.id);
        case 'runChanges': return { id: message.id, files: await this.teamChat.changes(message.id) };
        case 'runOpenFile': return this.openRunFile(message.id, message.file, message.repo);
        case 'runDiscard': {
          const { record, tree } = this.teamChat.runTree(message.id, message.repo);
          if (typeof message.file !== 'string') return;
          const discard = 'Discard changes';
          if (await vscode.window.showWarningMessage(`Discard the changes to ${message.file}?`, {
            modal: true, detail: `The file goes back to how it was before the run on ${tree.branch}.${record.status === 'active' ? '' : ' A new local commit records this.'}`
          }, discard) !== discard) return;
          await this.teamChat.discardFile(record.id, message.file, tree.target);
          return { id: record.id, files: await this.teamChat.changes(record.id) };
        }
        case 'runRequestChanges':
          await this.teamChat.requestChanges(message.id, message.text, message.repo);
          return;
        case 'runPush': return this.pushRun(message.id);
        case 'runDeploy': return this.deployRun(message.id);
        case 'runHealth': return this.checkHealth(message.id, true);
        case 'runDeployLink': {
          const tree = this.teamChat.runTree(message.id, message.repo).tree;
          if (!tree.deploy?.url) throw new Error('This deploy has no merge request link.');
          await vscode.env.openExternal(vscode.Uri.parse(tree.deploy.url));
          return;
        }
        case 'runLink': {
          const tree = this.teamChat.runTree(message.id, message.repo).tree;
          if (!tree.pushed?.url) throw new Error('This branch has no merge request link yet.');
          await vscode.env.openExternal(vscode.Uri.parse(tree.pushed.url));
          return;
        }
        case 'runOpen': {
          const tree = await this.pickTree(message.id, 'Open which repository of this run?');
          if (tree) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(tree.path), { forceNewWindow: true });
          return;
        }
        case 'runResume': return this.resumeSession(message.id, message.session);
        case 'runTranscript': return this.showTranscript(message.id, message.session);
        case 'stepAnswer':
          await this.teamChat.runStep(message.id, undefined, undefined, message.answer ?? '');
          return;
        case 'runMerge': return this.mergeRun(message.id);
        case 'runVerify':
          // The verify commands can take minutes, so the view is not held until they end; the run shows that they run.
          void this.teamChat.verifyRun(message.id).then(() => undefined, error => {
            // The person stopped them; the run shows that it is not checked.
            if (error instanceof Error && error.message === checksStopped) return;
            void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'The checks could not run.');
          }).then(() => this.refresh());
          return;
        case 'runCombine':
          await this.teamChat.combine(message.id);
          return;
        case 'runResolve':
          await this.teamChat.resolveConflicts(message.id);
          return;
        case 'stepRun':
          await this.teamChat.runStep(message.id, message.brief);
          return;
        case 'stepTerminal': return this.terminalStep(message.id, message.brief);
        case 'stepDone': return this.teamChat.completeStep(message.id, message.summary);
        case 'stepSkip': return this.teamChat.skipStep(message.id);
        case 'runFinish': return this.teamChat.finish(message.id);
        case 'runRemove': {
          const run = this.requireRun(message.id);
          const trees = run.trees ?? [];
          const branch = trees[0]?.branch;
          const remove = branch ? (trees.length > 1 ? 'Remove worktrees' : 'Remove worktree') : 'Remove run';
          const pushed = trees.filter(tree => tree.pushed).map(tree => tree.target);
          // A service that nothing may stop: Remove is refused, and leaving it running is a second, explicit choice.
          const left = (await this.teamChat.servicesThatCannotStop(run.id)).map(repoName);
          const answer = await vscode.window.showWarningMessage(branch ? `Remove the ${trees.length > 1 ? `${trees.length} worktrees` : 'worktree'} and local branch ${branch}?` : 'Remove this run?', {
            modal: true,
            detail: `${branch ? `Unmerged local changes on this branch are deleted.${pushed.length ? ' Branches already pushed stay on the remote.' : ''}` : 'Its replies stay in the chat.'}${left.length ? `\n\n${cannotStopText(left)}` : ''}`
          }, remove, ...(left.length ? [leaveRunningLabel] : []));
          if (answer === remove) await this.teamChat.removeRun(run.id);
          else if (answer === leaveRunningLabel && left.length) await this.teamChat.removeRun(run.id, { leaveServices: true });
          return;
        }
        case 'settings':
          await vscode.commands.executeCommand('workbench.action.openSettings', 'xdevAi.squad');
          return;
        case 'terminal': return this.receive({ type: 'terminal', role: message.role });
        case 'addProfile':
          await vscode.commands.executeCommand('xdevAi.addAiAccount');
          return;
        case 'assignAll': return this.receive({ type: 'assignAll', account: message.account });
      }
      return;
    }
    if (message.type === 'assignAll') {
      if (typeof message.account !== 'string' || !(await this.profilesForBoard()).some(profile => profile.id === message.account)) {
        throw new Error('That profile is no longer available.');
      }
      if (this.running.size) throw new Error('Wait for the API responses or cancel them.');
      await this.store.assignAll(message.account, roles);
      return;
    }
    if (!isRole(message.role)) return;
    const role = message.role;
    const seat = this.store.seat(role);

    switch (message.type) {
      case 'save': {
        if (this.running.has(role)) throw new Error('Wait for the API response or cancel the request.');
        const task = readTask(message);
        if (task.account && task.account !== seat.account) {
          const profiles = await this.profilesForBoard();
          if (!profiles.some(profile => profile.id === task.account)) throw new Error('That profile is no longer available.');
        }
        await this.store.save(role, task);
        this.errors.delete(role);
        break;
      }
      case 'handoff': {
        const { to, note } = message;
        if (!isRole(to) || to === role || typeof note !== 'string' || !note.trim() || note.length > noteLimit) {
          throw new Error('Choose a recipient and enter a handoff note.');
        }
        await this.store.handoff(role, to, note.trim());
        break;
      }
      case 'copy':
        if (seat.brief) await vscode.env.clipboard.writeText(seat.brief);
        break;
      case 'terminal':
      case 'usage': {
        const profile = (await this.profiles.list()).find(candidate => terminalProfileId(candidate) === seat.account);
        if (!profile) throw new Error('Assign an AI terminal profile first.');
        await vscode.commands.executeCommand(message.type === 'usage' ? 'xdevAi.checkUsage' : 'xdevAi.openTerminal', seat.account);
        break;
      }
      case 'run':
        if (!seat.brief || this.running.has(role)) return;
        await this.startRequest(role, seat.account, seat.brief);
        break;
      case 'stop':
        this.running.get(role)?.abort();
        break;
    }
  }

  private async updateWorkflowOrCustomizations(message: Record<string, unknown>): Promise<void> {
    const squad = this.teamChat;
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
      case 'report': return this.openWorkflowReport();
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
        await this.syncProfiles();
        return;
      case 'removeSkill': {
        const skill = squad.customizations.read().skills.find(candidate => candidate.id === id);
        const remove = 'Delete Skill';
        if (skill && await vscode.window.showWarningMessage(`Delete the skill “${skill.name}”?`, { modal: true }, remove) === remove) {
          await squad.customizations.removeSkill(id);
          await this.syncProfiles();
        }
        return;
      }
      case 'syncFolder': return this.syncFolder();
      case 'syncProfiles': {
        const count = await this.syncProfiles();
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
        const artifact = await this.requireArtifacts().read(id);
        await vscode.window.showTextDocument(vscode.Uri.file(this.requireArtifacts().file(artifact)), { preview: true });
        return;
      }
      case 'openArtifactLink': {
        const link = artifactLink((await this.requireArtifacts().read(id)).link);
        if (!link) throw new Error('This artifact has no claude.ai link.');
        await vscode.env.openExternal(vscode.Uri.parse(link));
        return;
      }
      case 'removeArtifact': {
        const artifact = await this.requireArtifacts().read(id);
        const remove = 'Remove Artifact';
        if (await vscode.window.showWarningMessage(`Remove “${artifact.name}”?`, {
          modal: true, detail: `Every account of this project loses it. Saved last by ${artifact.author}.${artifact.link ? ' The page on claude.ai is not changed.' : ''}`
        }, remove) === remove) await this.requireArtifacts().remove(artifact.id);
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
        await this.requireArtifacts().save({ name: file, kind, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }, 'You');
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

  private requireRun(id: unknown) {
    const run = this.teamChat.run(id);
    if (!run) throw new Error('This run is no longer available.');
    return run;
  }

  /** The run's worktree to act on: the only one, or the one the user picks. */
  private async pickTree(id: unknown, title: string): Promise<RunTree | undefined> {
    const run = this.requireRun(id);
    const trees = run.trees ?? [];
    if (!trees.length) throw new Error('This run has no git worktree.');
    if (trees.length === 1) return trees[0];
    return (await vscode.window.showQuickPick(trees.map(tree => ({ label: tree.target, description: tree.path, tree })), { title }))?.tree;
  }

  private claudeExecutable(): Promise<string> {
    return this.cliExecutable('claude');
  }

  /** The CLI of a provider on the workspace host, from its setting or the usual install folders. */
  private async cliExecutable(provider: 'claude' | 'codex'): Promise<string> {
    const setting = `${provider}Executable`;
    const executable = await findTerminalExecutable(provider, vscode.workspace.getConfiguration('xdevAi').get<string>(setting) ?? '');
    if (!executable) throw new Error(`${terminalProviders[provider].name} was not found on the workspace host. Set xdevAi.${setting}.`);
    return executable;
  }

  /** Opens an interactive Claude Code terminal under a profile; the user drives it. */
  private openClaudeTerminal(name: string, profile: TerminalProfile, cwd: string, executable: string, args: string[]): vscode.Terminal {
    const start = launch(executable, args);
    const terminal = vscode.window.createTerminal({ name, shellPath: start.command, shellArgs: start.args, cwd, env: terminalProfileEnv(profile) });
    terminal.show();
    return terminal;
  }

  private async terminalStep(id: unknown, brief: unknown): Promise<void> {
    const executable = await this.claudeExecutable();
    const step = await this.teamChat.startTerminalStep(id, brief);
    // The system text is read from a private file, removed when the terminal closes.
    const folder = mkdtempSync(join(tmpdir(), 'xdev-squad-terminal-'));
    try {
      const file = join(folder, 'system.md');
      const { args, system } = terminalArguments(step, file, process.platform === 'win32' && /\.cmd$/i.test(executable));
      writeFileSync(file, system, { mode: 0o600 });
      const terminal = this.openClaudeTerminal(`${step.role} · ${step.name}`, step.profile, step.cwd, executable, args);
      const closed = vscode.window.onDidCloseTerminal(candidate => {
        if (candidate !== terminal) return;
        closed.dispose();
        rmSync(folder, { recursive: true, force: true });
      });
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  }

  /** Opens VS Code's diff editor for one file: the base commit on the left, the worktree on the right. */
  private async openRunFile(id: unknown, file: unknown, repo: unknown): Promise<void> {
    const { record, tree } = this.teamChat.runTree(id, repo);
    if (typeof file !== 'string' || !(await this.teamChat.changes(record.id)).some(change => change.path === file && change.repo === tree.target)) {
      throw new Error('That file has no changes in this run.');
    }
    const before = await git(['show', `${tree.base}:${file}`], tree.path).catch(() => '');
    const left = await vscode.workspace.openTextDocument({ content: before });
    const right = vscode.Uri.file(join(tree.path, file));
    const exists = await vscode.workspace.fs.stat(right).then(() => true, () => false);
    const target = exists ? right : (await vscode.workspace.openTextDocument({ content: '' })).uri;
    const where = (record.trees.length > 1 ? `${tree.target} · ` : '') + tree.branch;
    await vscode.commands.executeCommand('vscode.diff', left.uri, target, `${file} (${where})`, { preview: true });
  }

  private async showRunDiff(id: unknown): Promise<void> {
    const run = this.requireRun(id);
    const parts: string[] = [];
    for (const tree of run.trees ?? []) {
      const diff = await git(['diff', `${tree.base}..${tree.branch}`], tree.repo);
      parts.push((run.trees!.length > 1 ? `# ${tree.target}\n` : '') + (diff || `No changes on ${tree.branch}.`));
    }
    const document = await vscode.workspace.openTextDocument({ language: 'diff', content: parts.join('\n\n') || 'This run has no git worktree.' });
    await vscode.window.showTextDocument(document, { preview: true });
  }

  /** Shows a delivery plan in a VS Code dialog and makes the change after the user's yes. */
  private async confirmDelivery(plan: DeliveryPlan | string, open: string): Promise<void> {
    if (typeof plan === 'string') {
      void vscode.window.showInformationMessage(plan);
      return;
    }
    if (await vscode.window.showWarningMessage(plan.title, { modal: true, detail: plan.detail }, plan.label) !== plan.label) return;
    const { summary, links } = await plan.apply();
    if (!links.length) {
      void vscode.window.showInformationMessage(summary);
      return;
    }
    const label = links.length > 1 ? `${open}s` : open;
    if (await vscode.window.showInformationMessage(summary, label) === label) {
      for (const link of links) await vscode.env.openExternal(vscode.Uri.parse(link));
    }
  }

  /** Merging, pushing, and deploying for MCP clients: the same plans the buttons show. */
  readonly delivery: SquadDelivery = {
    merge: runId => this.mergePlan(runId, 'mcp'),
    push: (runId, options) => this.pushPlan(runId, options, 'mcp'),
    deploy: runId => this.deployPlan(runId, 'mcp'),
    health: runId => this.checkHealth(runId, false, true),
    openStep: (runId, brief) => this.terminalStep(runId, brief),
    resumeSession: (runId, sessionId) => this.resumeSession(runId, sessionId),
    assignRole: async (role, account) => {
      if (this.running.size) throw new Error('Wait for the API responses or cancel them.');
      const profile = account ? (await this.profilesForBoard()).find(candidate => candidate.id === account || candidate.id === `api:${account}`) : undefined;
      if (account && !profile) throw new Error('Unknown account id. Call xdev_accounts_list.');
      if (role === 'all') {
        if (!profile) throw new Error('Name the account every role gets.');
        await this.store.assignAll(profile.id, roles);
      } else {
        const seat = this.store.seat(role);
        await this.store.save(role, { account: profile?.id ?? '', brief: seat.brief, status: seat.status, blocker: seat.blocker });
      }
      await this.refresh();
    },
    leftoverWorktrees: async () => {
      const { folder, leftovers } = await this.leftoverWorktrees();
      return leftovers.map(item => ({ ...item, repo: relative(folder, item.repo) || '.' }));
    },
    cleanWorktrees: async paths => {
      // A worktree of a run that is being prepared is not recorded yet and would look leftover.
      this.requireIdleForCleanup();
      const { folder, leftovers } = await this.leftoverWorktrees();
      const picked = leftovers.filter(item => paths.includes(item.path));
      const keptBranches = await this.removeWorktrees(picked);
      return { removed: picked.map(item => ({ ...item, repo: relative(folder, item.repo) || '.' })), keptBranches };
    },
    storage: () => this.storageView(),
    cleanStorage: pick => this.cleanStoragePicked(pick),
    skillsChanged: async () => {
      await this.syncProfiles();
      await this.refresh();
    },
    refresh: () => this.refresh(),
    projectPreset: () => this.setupPresetChanges(),
    applyProjectPreset: async changes => {
      const saved = await this.saveSetupPreset(changes);
      await this.refresh();
      return saved;
    },
    mcpServers: () => this.mcpServerList(),
    removeMcpServer: async name => {
      await this.removeMcpGrant(name);
      await this.refresh();
    },
    syncSkills: () => this.syncSkillsQuietly(),
    // A yes on the operations web: the same plans as the buttons, without their dialogs; what the dialogs would ask is shown on the web.
    web: {
      merge: (runId, by) => this.mergePlan(runId, 'web', by),
      push: (runId, options, by) => this.pushPlan(runId, options, 'web', by),
      deploy: (runId, by) => this.deployPlan(runId, 'web', by),
      pushTarget: runId => this.pushProposal(runId),
      deployTargets: runId => this.deployTargetsOf(runId)
    }
  };

  /** What the push button proposes before its dialogs: the target branch when the repositories share one, and the title. */
  private async pushProposal(id: string): Promise<{ target?: string; title: string }> {
    const run = this.requireRun(id);
    const preview = await this.pushTargets(run);
    return { ...(preview.differ ? {} : { target: preview.plans[0].target }), title: runName(run) };
  }

  /** The deploy targets of the repositories this run pushed, as the deploy button reads them. */
  private deployTargetsOf(id: string): { repo: string; from: string; to?: string }[] {
    const run = this.requireRun(id);
    return (run.trees ?? []).flatMap(tree => {
      const target = deployFor(tree.target);
      return target && tree.pushed ? [{ repo: tree.target, from: target.from, ...(target.to ? { to: target.to } : {}) }] : [];
    });
  }

  private async mergeRun(id: unknown): Promise<void> {
    await this.confirmDelivery(await this.mergePlan(id, 'user'), 'Open');
  }

  /** Merges every committed repository of the run into the branch its checkout is on, locally. */
  private async mergePlan(id: unknown, source: DeliveryGuard['source'], by?: string): Promise<DeliveryPlan> {
    const run = this.requireRun(id);
    const trees = (run.trees ?? []).filter(tree => tree.commit && !tree.merged);
    if (!trees.length) throw new Error('This run has no committed changes to merge.');
    const targets = await Promise.all(trees.map(async tree => ({ tree, into: (await git(['rev-parse', '--abbrev-ref', 'HEAD'], tree.repo)).trim() })));
    const multiple = trees.length > 1;
    return this.guarded(run, 'merge', source, {
      title: multiple ? `Merge ${trees[0].branch} in ${trees.length} repositories?` : `Merge ${trees[0].branch} into ${targets[0].into}?`,
      detail: `${targets.map(({ tree, into }) => `${multiple ? `${tree.target}: into ${into} · ` : ''}${tree.files ?? 0} changed files`).join('\n')}\nNothing is pushed. Commit or stash local changes first.${multiple ? '' : `\n\n${trees[0].stat ?? ''}`}`,
      label: 'Merge',
      apply: async () => {
        const merged: string[] = [];
        for (const { tree, into } of targets) {
          // The checkout may have moved while the user read the dialog.
          const now = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], tree.repo)).trim();
          if (now !== into) throw new Error(`${multiple ? `${tree.target}: ` : ''}the checkout moved from ${into} to ${now}. Nothing more was merged.${merged.length ? ` Already merged: ${merged.join(', ')}.` : ''}`);
          try {
            await git(['merge', '--no-ff', '--no-edit', tree.branch], tree.repo);
          } catch (error) {
            throw new Error(`${multiple ? `${tree.target}: ` : ''}${error instanceof Error ? error.message : 'Merge failed.'}${merged.length ? ` Already merged: ${merged.join(', ')}.` : ''}`);
          }
          await this.teamChat.recordMerge(run.id, tree.target, into, gateOrigin(source, by));
          merged.push(multiple ? tree.target : into);
        }
        return { summary: `Merged ${trees[0].branch}${multiple ? ` in ${merged.join(', ')}` : ` into ${merged[0]}`}. Remove the run when you no longer need its worktree.`, links: [] };
      }
    });
  }

  /**
   * Pushes each committed repository's branch and, on GitLab, opens a merge request with push options.
   * The user confirms the target branch and the push first; nothing is pushed otherwise.
   */
  private async pushRun(id: unknown): Promise<void> {
    const run = this.requireRun(id);
    const preview = await this.pushTargets(run);
    // One target branch for all repositories keeps the dialogs short; when they differ, each keeps its own (shown before pushing).
    const target = preview.differ ? undefined : await vscode.window.showInputBox({
      title: preview.mergeRequests ? 'Target branch for the merge request' : 'Branch the pull request should target',
      value: preview.plans[0].target, prompt: preview.plans.length > 1 ? `Used for ${preview.plans.map(plan => plan.tree.target).join(', ')}.` : undefined,
      validateInput: value => validBranch(value.trim()) ? undefined : 'Enter a branch name.'
    });
    if (!preview.differ && !target) return;
    const title = await vscode.window.showInputBox({
      title: preview.mergeRequests ? 'Merge request title' : 'Title', value: runName(run),
      prompt: 'Teammates see this title. Follow your team\'s convention, for example "test(api): add date parser tests".',
      validateInput: value => value.trim() ? undefined : 'Enter a title.'
    });
    if (!title) return;
    await this.confirmDelivery(await this.pushPlan(run.id, { target, title }, 'user'), 'Open merge request');
  }

  private async pushTargets(run: RunRecord) {
    if (run.status === 'active') throw new Error('Finish the run before pushing it.');
    const trees = (run.trees ?? []).filter(tree => tree.commit);
    if (!trees.length) throw new Error('This run has no committed changes to push.');
    const mode = squadSetting<MergeRequestMode>('mergeRequests', 'auto');
    const configured = squadSetting<string>('mergeRequestTarget', '').trim();
    const plans = await Promise.all(trees.map(async tree => {
      const remote = await this.worktrees.remote(tree);
      // A repository with its own base branch targets it; otherwise the configured target, when the remote has it.
      const own = ownBase(tree.target) && tree.source;
      const shared = configured && (await this.worktrees.hasRemoteBranch(tree.repo, remote.name, configured)) ? configured : undefined;
      return { tree, remote, target: own || shared || tree.source || await this.worktrees.defaultTarget(tree, remote.name) };
    }));
    const mergeRequests = plans.some(plan => mode === 'gitlab' || (mode === 'auto' && plan.remote.host === 'gitlab'));
    return { mode, plans, mergeRequests, differ: new Set(plans.map(plan => plan.target)).size > 1 };
  }

  private async pushPlan(id: unknown, options: { target?: string; title?: string }, source: DeliveryGuard['source'], by?: string): Promise<DeliveryPlan> {
    const run = this.requireRun(id);
    const { mode, plans, mergeRequests, differ } = await this.pushTargets(run);
    const target = options.target?.trim();
    if (target !== undefined && !validBranch(target)) throw new Error('The target is not a valid branch name.');
    if (target && differ) throw new Error('The repositories of this run target different branches; leave the target out.');
    if (target) for (const plan of plans) plan.target = target;
    const title = (options.title ?? runName(run)).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!title) throw new Error('Give the merge request a title.');
    const multiple = plans.length > 1;
    const ahead = await Promise.all(plans.map(plan => this.worktrees.ahead(plan.tree, plan.remote.name, plan.target)));
    const lines = plans.map((plan, index) => `${multiple ? `${plan.tree.target}: ` : ''}${plan.tree.branch} → ${plan.remote.name} (${plan.remote.url}) · into ${plan.target}${ahead[index] !== undefined ? ` · ${ahead[index]} commit${ahead[index] === 1 ? '' : 's'} not on ${plan.target}` : ''}`);
    return this.guarded(run, 'push', source, {
      title: `Push ${plans[0].tree.branch}${multiple ? ` in ${plans.length} repositories` : ''}?`,
      detail: `${lines.join('\n')}\nTitle: ${title}\n${mergeRequests ? `GitLab opens a merge request into ${differ ? 'each repository\'s target' : plans[0].target} (or updates the open one).` : 'The remote may print a link to open a pull request.'} Teammates can see the branch once it is pushed.`,
      label: mergeRequests ? 'Push and open merge request' : 'Push',
      apply: async () => {
        for (const plan of plans) {
          const result = await this.worktrees.push(plan.tree, { target: plan.target, title, mode });
          await this.teamChat.recordPush(run.id, plan.tree.target, result, gateOrigin(source, by));
        }
        const links = this.teamChat.run(run.id)?.trees?.flatMap(tree => tree.pushed?.url ? [tree.pushed.url] : []) ?? [];
        return { summary: `Pushed ${plans[0].tree.branch}.`, links };
      }
    });
  }

  /**
   * Warns on a run that is not checked, and records the warning and the person's yes when they merge or push it anyway.
   * `source` is who asked: the person at the buttons of this view, or an MCP client.
   */
  private guarded(run: RunRecord, action: 'merge' | 'push', source: DeliveryGuard['source'], plan: DeliveryPlan): DeliveryPlan {
    return guardDelivery(plan, () => this.teamChat.run(run.id), action, {
      source,
      record: (...entry) => void this.audit?.record(...entry),
      override: done => this.teamChat.recordOverride(run.id, done)
    });
  }

  /**
   * Asks for a deploy of the repositories this run pushed: for each with a deploy target, fetches the branches,
   * shows what would be deployed, and after you confirm opens a GitLab merge request from → to. Merging stays with you.
   */
  private async deployRun(id: unknown): Promise<void> {
    await this.confirmDelivery(await this.deployPlan(id, 'user'), 'Open merge request');
  }

  private async deployPlan(id: unknown, source: DeliveryGuard['source'], by?: string): Promise<DeliveryPlan | string> {
    const run = this.requireRun(id);
    const items = (run.trees ?? []).flatMap(tree => {
      const target = deployFor(tree.target);
      return target && tree.pushed ? [{ tree, target }] : [];
    });
    if (!items.length) throw new Error('Push the run first, and set a deploy target for its repository in xdevAi.squad.deployTargets.');
    const check = async ({ tree, target }: (typeof items)[number]) => {
      const remote = await this.worktrees.remote(tree);
      const fetched = await this.worktrees.fetchBranch(tree.repo, remote.name, target.from);
      if (!fetched) throw new Error(`${remote.name}/${target.from} was not found for ${tree.target}.`);
      if (target.to && !(await this.worktrees.fetchBranch(tree.repo, remote.name, target.to))) {
        throw new Error(`${remote.name}/${target.to} was not found for ${tree.target}.`);
      }
      const merged = tree.commit ? await this.worktrees.contains(tree.repo, remote.name, target.from, tree.commit) : false;
      const behind = target.to ? await this.worktrees.behind(tree.repo, remote.name, target.from, target.to) : undefined;
      return { tree, target, remote, merged, behind };
    };
    const plans: Awaited<ReturnType<typeof check>>[] = [];
    // One repository at a time, so the fetches do not compete.
    for (const item of items) plans.push(await check(item));
    const multiple = plans.length > 1;
    const lines = plans.map(plan => `${multiple || plan.tree.target !== '.' ? `${plan.tree.target}: ` : ''}${plan.target.to
      ? `${plan.remote.name}/${plan.target.from} → ${plan.target.to} · ${plan.behind === undefined ? 'unknown number of' : plan.behind} commit${plan.behind === 1 ? '' : 's'} to deploy`
      : `deploys when ${plan.target.from} changes; only the health check runs`}${plan.merged ? '' : `\n  This run's commit is not on ${plan.target.from} yet: its merge request is not merged (or was squashed).`}`);
    const requests = plans.filter(plan => plan.target.to && plan.behind !== 0);
    if (!requests.length && !plans.some(plan => plan.target.health || (!plan.target.to && plan.merged))) {
      return `Nothing to deploy yet. ${lines.join(' ').replace(/\s+/g, ' ')}`;
    }
    return {
      title: requests.length ? 'Ask for a deploy?' : 'Nothing to merge for a deploy.',
      detail: `${lines.join('\n')}\n${requests.length ? 'GitLab opens a merge request for each; merging it starts the deploy pipeline. Teammates can see it.' : ''}`,
      label: requests.length ? (requests.length > 1 ? 'Open deploy merge requests' : 'Open deploy merge request') : 'Check health',
      apply: async () => {
        const mode = squadSetting<MergeRequestMode>('mergeRequests', 'auto');
        const recorded: string[] = [];
        for (const plan of plans) {
          const open = plan.target.open;
          if (plan.target.to && plan.behind !== 0) {
            const result = await this.worktrees.deploy(plan.tree.repo, {
              from: plan.target.from, to: plan.target.to, branch: `xdev/deploy/${run.id.slice(0, 8)}`,
              title: `Deploy ${plan.target.from} → ${plan.target.to}: ${runName(run)}`, mode
            });
            await this.teamChat.recordDeploy(run.id, plan.tree.target, { from: plan.target.from, to: plan.target.to, url: result.url, ...(open ? { open } : {}) }, gateOrigin(source, by));
            recorded.push(plan.tree.target);
          } else if (!plan.target.to && plan.merged) {
            // Merging into `from` is the deploy; until the run's merge request is merged there is nothing to record.
            await this.teamChat.recordDeploy(run.id, plan.tree.target, { from: plan.target.from, ...(open ? { open } : {}) }, gateOrigin(source, by));
            recorded.push(plan.tree.target);
          }
        }
        for (const repo of recorded) this.watchDeploy(run.id, repo);
        await this.checkHealth(run.id, false);
        const record = this.teamChat.run(run.id);
        const links = record?.trees?.flatMap(tree => tree.deploy?.url ? [tree.deploy.url] : []) ?? [];
        const health = record?.trees?.flatMap(tree => tree.deploy?.health ? [`${tree.target === '.' ? '' : `${tree.target}: `}health ${tree.deploy.health.status}`] : []) ?? [];
        return { summary: [links.length ? 'Deploy merge request ready. Merge it in GitLab to deploy.' : 'Deploy recorded.', ...health].join(' '), links };
      }
    };
  }

  /**
   * Calls each deployed repository's health address and records the HTTP status (0 when it does not answer). A deploy
   * whose watch had stopped is followed again.
   */
  private async checkHealth(id: unknown, report: boolean, required = report): Promise<string[]> {
    const run = this.requireRun(id);
    const checks = (run.trees ?? []).flatMap(tree => {
      const health = deployFor(tree.target)?.health;
      return health ? [{ tree, health }] : [];
    });
    for (const tree of run.trees ?? []) this.watchDeploy(run.id, tree.target, true);
    if (!checks.length) {
      if (required) throw new Error('Set a "health" address for this repository in xdevAi.squad.deployTargets.');
      return [];
    }
    const results: string[] = [];
    for (const { tree, health } of checks) {
      const status = await callHealth(health);
      await this.teamChat.recordHealth(run.id, tree.target, { url: health, status });
      results.push(`${tree.target}: ${status || 'no answer'}`);
    }
    if (report) void vscode.window.showInformationMessage(`Health: ${results.join(' · ')}`);
    return results;
  }

  /**
   * Follows a deploy of a repository in GitLab with glab, once a minute for 2 hours, so the operations web knows when this
   * run's version is live and answers (DeployWatches). The merge request that carries the run to the environment is the
   * deploy merge request with `to`, else the run's own merge request into `from`. Only this window watches: the one that
   * recorded the deploy, or where Check health started the watch again (`again`: only when none runs; a minute later
   * when the version is already live, since the check just called the health address). A newer deploy replaces it.
   */
  private watchDeploy(id: string, repo: string, again = false): void {
    const key = `${id}\n${repo}`;
    const tree = this.teamChat.run(id)?.trees?.find(candidate => candidate.target === repo);
    const deploy = tree?.deploy;
    if (!tree || !deploy?.from || (again && this.deployWatches.watching(key))) return;
    const since = deploy.time;
    this.deployWatches.watch(key, {
      request: deploy.to ? deploy.url : tree.pushed?.url,
      // A deploy merge request is always opened on GitLab; a run's own one only when its push opened it there.
      gitlab: deploy.to ? true : tree.pushed?.mergeRequest === true,
      branch: deploy.to ?? deploy.from,
      known: { mergedAt: deploy.mergedAt, liveAt: deploy.liveAt, pipeline: deploy.pipeline },
      wait: again && deploy.liveAt !== undefined && Boolean(deployFor(repo)?.health),
      api: (host, endpoint) => glabApi(tree.repo, host, endpoint),
      health: async () => {
        const health = deployFor(repo)?.health;
        return health ? { url: health, status: await callHealth(health) } : undefined;
      },
      save: progress => this.teamChat.recordDeployProgress(id, repo, since, progress)
    });
  }

  private requireArtifacts(): SquadArtifacts {
    const artifacts = this.teamChat.artifacts;
    if (!artifacts) throw new Error('Shared artifacts are not available in this window.');
    return artifacts;
  }

  /** Opens what a worker did in one session as a read-only Markdown document. */
  private async showTranscript(id: unknown, sessionId: unknown): Promise<void> {
    const { session, items } = await this.teamChat.transcript(id, sessionId);
    const title = `${session.role} · ${session.profile}${session.repo && session.repo !== '.' ? ` · ${session.repo}` : ''}`;
    const document = await vscode.workspace.openTextDocument({ language: 'markdown', content: transcriptMarkdown(title, items) });
    await vscode.window.showTextDocument(document, { preview: true });
  }

  private async resumeSession(id: unknown, sessionId: unknown): Promise<void> {
    const run = this.requireRun(id);
    const session = run.sessions.find(candidate => candidate.sessionId === sessionId);
    if (!session) throw new Error('This worker session is no longer available.');
    const tree = run.trees?.find(candidate => candidate.target === session.repo) ?? run.trees?.[0];
    if (!tree) throw new Error('This run has no git worktree.');
    const profile: TerminalProfile | undefined = (await this.profiles.list()).find(candidate => terminalProfileId(candidate) === session.profileId);
    if (!profile || (profile.provider !== 'claude' && profile.provider !== 'codex')) throw new Error('The account for this session was removed.');
    if (!sessionIdPattern.test(session.sessionId)) throw new Error('This session id cannot be resumed.');
    // Codex keeps the sign-in of an account from xDev AI in a file in the account's folder.
    const args = profile.provider === 'codex' ? ['-c', 'cli_auth_credentials_store=file', 'resume', session.sessionId] : ['--resume', session.sessionId];
    this.openClaudeTerminal(`${session.role} · ${session.profile}`, profile, tree.path, await this.cliExecutable(profile.provider), args);
  }

  private async startRequest(role: Role, profileId: string, brief: string): Promise<void> {
    const { accounts } = await this.accounts.read();
    const account = accounts.find(candidate => `api:${candidate.id}` === profileId);
    if (!account) throw new Error('Assign an API profile first.');
    const controller = new AbortController();
    this.errors.delete(role);
    this.running.set(role, controller);
    void (async () => {
      try {
        const response = await chat(account, [{ role: 'user', content: brief }], { signal: controller.signal });
        controller.signal.throwIfAborted();
        const limit = 32_000;
        await this.store.recordResponse(role, response.length <= limit ? response : response.slice(0, limit) + '\n[Response truncated]');
      } catch (error) {
        if (!controller.signal.aborted) {
          this.errors.set(role, error instanceof Error ? error.message : 'The API request failed.');
        }
      } finally {
        this.running.delete(role);
        await this.refresh();
      }
    })();
  }
}

function squadHtml(webview: vscode.Webview, media: vscode.Uri): string {
  const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
  return squadPage({
    cspSource: webview.cspSource, nonce: randomBytes(16).toString('base64'),
    script: uri('squad.js'), chatScript: uri('squad-chat.js'), workspaceScript: uri('squad-workspace.js'), style: uri('squad.css')
  });
}
