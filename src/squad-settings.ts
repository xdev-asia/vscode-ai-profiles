/** What the Squad view and its workers read from the settings and the workspace, read again each time they ask. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { Role } from './squad';
import { approvalSettings, limitActions, poolModes, type SquadOptions } from './squad-chat';
import { allEnvFiles, envFilesFor, loadEnv } from './squad-env';
import { readMcpGrants, readProjectMcp, workerMcp, type McpGrant } from './squad-mcp';
import { labelRoots, resolveRepository, type LabeledRoot } from './squad-codegraph';
import { codexWindowsSandboxes } from './squad-codex';
import { allowedFor, listFor, repositoryLists, verifyPlanFor } from './squad-verify';
import { readCommands, shellStuckNow, type DroppedCommand, type WorkerSettings, workerEffort } from './squad-worker';
import { repoFacts, type PreflightFacts } from './squad-preflight';
import { validBranch } from './squad-worktree';
import { execCli } from './sdlc-check';
import type { IssueClis, IssueRef } from './sdlc-issues';
import { GlabMissing, readOpen } from './deploy-link';
import { serviceCommands } from './command-agreement-command';
import { agreementFacts } from './command-agreement';

export function squadSetting<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration('xdevAi.squad').get<T>(key) ?? fallback;
}

/** `xdevAi.squad.planApproval` and `xdevAi.squad.approver`; unset or unknown values leave every decision to the user. */
export function approval(): Pick<SquadOptions, 'planApproval' | 'approver'> {
  const config = vscode.workspace.getConfiguration('xdevAi.squad');
  return approvalSettings(key => config.get(key));
}

export function squadOptions(): SquadOptions {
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

export function workspaceFolder(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  return folder?.scheme === 'file' ? folder.fsPath : undefined;
}

/**
 * The folders of the workspace that hold repositories: the first one, which names its repositories as a one-folder
 * workspace does, then every other folder on disk under a label of its own. Empty when the first folder is not on disk.
 */
export function workspaceRoots(): LabeledRoot[] {
  const first = workspaceFolder();
  if (!first) return [];
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
  return labelRoots(folders.map(folder => ({ name: folder.name, path: folder.uri.fsPath })), name => existsSync(join(first, name)));
}

/** The folder on disk of a repository a run can target, in any workspace folder. */
export function repositoryPath(repo: string): string | undefined {
  return resolveRepository(workspaceRoots(), repo);
}

/** Extra allowed commands per repository, keyed by its path in the workspace or by its folder name. */
export function repositoryCommands(): Record<string, string[]> {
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
export function commandsFor(repo: string | undefined): string[] {
  return allowedFor(squadSetting<unknown[]>('workerAllowedCommands', []), squadSetting<unknown>('repositoryAllowedCommands', {}), repo);
}

/** xdevAi.squad.commitTrailers, lines such as "Co-Authored-By: Name <mail>", and xdevAi.squad.commitConvention. */
export function commitOptions(): { trailers: string[]; convention?: string } {
  const trailers = squadSetting<unknown[]>('commitTrailers', []);
  const convention = squadSetting<unknown>('commitConvention', '');
  return {
    trailers: (Array.isArray(trailers) ? trailers : []).filter((item): item is string => typeof item === 'string' && /^[A-Za-z][\w-]*: \S/.test(item.trim()))
      .map(item => item.trim().slice(0, 300)).slice(0, 10),
    ...(typeof convention === 'string' && convention.trim() ? { convention: convention.trim().slice(0, 2_000) } : {})
  };
}

/** The entries of both settings that workers do not get, each with its setting and the reason. */
export function droppedCommands(repo?: string): DroppedCommand[] {
  const base = readCommands(squadSetting<unknown[]>('workerAllowedCommands', [])).dropped.map(item => ({ ...item, setting: 'workerAllowedCommands' }));
  const lists = repo === undefined ? Object.entries(repositoryEntries()) : [[repo, ownEntries(repo)] as const];
  return [...base, ...lists.flatMap(([name, entries]) => readCommands(entries).dropped
    .map(item => ({ ...item, setting: `repositoryAllowedCommands["${name}"]` })))];
}

/**
 * The entries of xdevAi.squad.worktreeSetupCommands for a repository: the list itself when the setting is a list, else
 * the list keyed by the repository's path ('.' for the workspace folder) or folder name. Undefined repo: every list, by key.
 */
export function setupEntries(): Record<string, unknown[]> {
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
export function setupCommandsFor(repo: string): string[] {
  if (!vscode.workspace.isTrusted) return [];
  return readCommands(ownSetupEntries(repo)).commands.filter(command => command !== '*').slice(0, 12);
}

/** The setup entries that are not run, with the reason. */
export function droppedSetupCommands(): DroppedCommand[] {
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
export function mcpGrants(): McpGrant[] {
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
export function readDeployTargets(): { targets: Record<string, DeployTarget>; openIgnored: Record<string, string> } {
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

export function deployTargets(): Record<string, DeployTarget> {
  return readDeployTargets().targets;
}

export function deployFor(repo: string): DeployTarget | undefined {
  const targets = deployTargets();
  return targets[repo] ?? targets[repo.split('/').at(-1)!];
}

/** Base branches per repository (xdevAi.squad.repositoryBaseBranches), keyed by path or folder name. */
export function repositoryBases(): Record<string, string> {
  const configured = squadSetting<Record<string, unknown>>('repositoryBaseBranches', {});
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return {};
  return Object.fromEntries(Object.entries(configured).flatMap(([repo, branch]) =>
    typeof branch === 'string' && validBranch(branch.trim()) && repo.trim() ? [[repo.trim().replace(/\/+$/, ''), branch.trim()]] : []));
}

export function ownBase(repo: string | undefined): string | undefined {
  if (!repo) return undefined;
  const bases = repositoryBases();
  return bases[repo] ?? bases[repo.split('/').at(-1)!];
}

/** The branch a repository's worktrees start from: its own base branch, else xdevAi.squad.baseBranch, else HEAD. */
export function baseBranchFor(repo?: string): string | undefined {
  return ownBase(repo) ?? (squadSetting<string>('baseBranch', '').trim() || undefined);
}

export function cleanupDays(): number {
  const days = Number(squadSetting<number>('cleanupAfterDays', 7));
  return Number.isFinite(days) ? Math.min(Math.max(Math.round(days), 0), 365) : 7;
}

export function minFreeBytes(): number {
  const gb = Number(squadSetting<number>('minFreeDiskGb', 2));
  return (Number.isFinite(gb) ? Math.min(Math.max(gb, 0), 1000) : 2) * 1024 ** 3;
}

export function workerSettings(role: Role, repo?: string): WorkerSettings {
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
export function workerEnv(role: Role, repo?: string): Pick<WorkerSettings, 'env' | 'denyRead'> {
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
export function verifyCommandsFor(repo?: string): string[] {
  return verifyPlan(repo).commands;
}

/** Every workspace folder with its Verify and allowed commands, for the Project tab. */
export function folderCommands() {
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
export async function preflightFacts(repos: readonly string[]): Promise<PreflightFacts> {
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
export function probeShell(repo: string, signal: AbortSignal): Promise<boolean> {
  const cwd = repositoryPath(repo) ?? workspaceFolder();
  return cwd ? shellStuckNow(cwd, { ...process.env, ...workerSettings('Implement', repo).env }, {}, signal) : Promise.resolve(false);
}

export function issueClis(): IssueClis {
  const config = vscode.workspace.getConfiguration('xdevAi.sdlc');
  return { github: config.get<string>('githubCli', 'gh').trim() || 'gh', gitlab: config.get<string>('gitlabCli', 'glab').trim() || 'glab' };
}

/** Runs gh or glab in a folder (the workspace folder by default), and says how to fix a missing CLI or a missing sign-in. */
export function issueExec(provider: IssueRef['provider'], folder?: string) {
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
export async function glabApi(folder: string, host: string, endpoint: string): Promise<string> {
  try {
    return await issueExec('gitlab', folder)(issueClis().gitlab, ['api', '--hostname', host, endpoint]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/was not found|\.cmd script|Trust this workspace/.test(message)) throw new GlabMissing(message);
    throw error;
  }
}

export function checkTimeoutMs(): number {
  const minutes = Number(vscode.workspace.getConfiguration('xdevAi.sdlc').get<number>('checkTimeoutMinutes', 15));
  return (Number.isFinite(minutes) ? Math.min(Math.max(minutes, 1), 120) : 15) * 60_000;
}

export function codegraphTimeoutMs(): number {
  const seconds = Number(squadSetting<number>('codegraphTimeoutSeconds', 20));
  return (Number.isFinite(seconds) ? Math.min(Math.max(seconds, 5), 300) : 20) * 1000;
}

/** The workspace's identity across windows: its .code-workspace file, else its first folder. */
export function workspaceIdentity(): string | undefined {
  return vscode.workspace.workspaceFile?.scheme === 'file' ? vscode.workspace.workspaceFile.toString()
    : vscode.workspace.workspaceFolders?.[0]?.uri.toString();
}
