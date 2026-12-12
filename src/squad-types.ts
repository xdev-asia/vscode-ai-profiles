/** The shared types, constants, and small helpers of Squad's chat (squad-chat.ts) and the modules that hold its methods. */
import { randomUUID } from 'node:crypto';
import type { TeamBoard, TeamMemberSummary } from './team-board';
import type { Account } from './accounts';
import type { HolderState } from './git-bash-holder';
import type { Role } from './squad';
import type { DeployState } from './deploy-link';
import { runCheckState } from './run-check';
import type { PreflightFacts } from './squad-preflight';
import type { ActivityKind, WorkerEffort, WorkerRequest, WorkerSettings } from './squad-worker';
import type { FileChange, PushResult, RunWorktree, Worktrees } from './squad-worktree';
import { terminalProfileId, type TerminalProfile, type TerminalProvider } from './terminal-profiles';
import type { Issue, IssueRef } from './sdlc-issues';
import type { SpecSource } from './spec-kit';
import type { GateFrom, RunGate, VerifyCheck, Workflow } from './workflow';
import type { AgreementState } from './command-agreement';

export const storageKey = 'squadChat.v1';
/** What the checks of a run end with when Stop ended them. */
export const checksStopped = 'The checks were stopped.';
export const workerRoles = ['Implement', 'Review', 'Tests'] as const satisfies readonly Role[];
export type WorkerRole = typeof workerRoles[number];
export const chatPromptLimit = 8_000;
export const responseLimit = 16_000;
export const runLimit = 10;
const chatLimit = 20;

export interface SquadChatEntry {
  author: Role | 'You' | 'Squad';
  text: string;
  profile?: string;
  to?: Role;
  run?: string;
}

export type AgentKind = 'api' | 'claude';

export interface Job {
  role: WorkerRole;
  brief: string;
  profile: string;
  kind?: AgentKind;
  accountId: string;
  revision: string;
  /** The repository a Claude Code step works in, relative to the workspace folder ('.' for the folder itself). */
  repo?: string;
  /** The account comes from the account pool, not from the role's seat. */
  pooled?: boolean;
  /** A worker session this step continues (`--resume`), such as Implement applying review feedback. */
  resume?: string;
  /** The model the lead chose for this Claude Code step, instead of the role's configured one. */
  model?: string;
  /** The effort the lead chose for this step, instead of the role's configured one. */
  effort?: WorkerEffort;
}

export interface Plan {
  id: string;
  prompt: string;
  jobs: Job[];
  /** Repositories in the workspace when there is more than one. */
  repos?: string[];
  /** Every task is independent: approving makes one run per task, each with its own worktree and branch. */
  parallel?: boolean;
}

export interface RunSession {
  role: Role;
  profileId: string;
  profile: string;
  sessionId: string;
  repo?: string;
  /** Tokens the session had used when this run of it ended, for a CLI that reports them. */
  tokens?: number;
  /**
   * The index of the step whose worker ran this part of the session; it moves with the step when steps are put before
   * it (`insertSteps`). Absent in runs kept by earlier versions.
   */
  step?: number;
  /**
   * The knowledge repository its worker was given in this part of the session, which its instructions name. Absent when
   * none was, and in runs kept by earlier versions.
   */
  knowledge?: string;
}

/**
 * A worker session resumed in a terminal of this window that was given the knowledge repository: the folder, and what
 * git saw of it when the terminal opened, or when a step of the session was compared since (`resumeKnowledge`).
 */
export interface ResumedSession {
  run: string;
  sessionId: string;
  root: string;
  look: string;
  /**
   * Set when the terminal closed while a step of the session waited in a terminal, which then compares for both: when
   * it closed, in the order in which looks are taken, so that a look taken before is known not to cover the session.
   */
  closed?: number;
}

export type StepStatus = 'pending' | 'running' | 'terminal' | 'done' | 'blocked' | 'failed' | 'skipped';

export const approvers = ['human', 'ai+human', 'ai'] as const;
export type Approver = typeof approvers[number];
export const poolModes = ['role', 'roundRobin', 'quota'] as const;
export type PoolMode = typeof poolModes[number];
export const limitActions = ['stop', 'switch'] as const;
export type LimitAction = typeof limitActions[number];

/** Squad behaviour the user configures. Without a host, Squad keeps its original behaviour. */
export interface SquadOptions {
  /** Lead turns that resume one Claude Code session per chat; 0 starts every Lead turn fresh. */
  leadSessionTurns: number;
  /** 'auto' approves Lead's plan and runs its first step; later steps follow `approver`. */
  planApproval: 'manual' | 'auto';
  approver: Approver;
  /** 'role' uses each role's account; the others spread worker steps over the account pool. */
  accountPool: PoolMode;
  /** Account names or ids in the pool; empty uses every Claude Code account. A Codex account is in the pool only when named. */
  poolAccounts: readonly string[];
  /** 'switch' runs a worker step again under another account when its account has no usage left. */
  onLimit: LimitAction;
  /** Request changes continues Implement's earlier session instead of starting a new one. */
  resumeFeedback: boolean;
  /** How many runs may have a step working at the same time. 1 runs one step at a time. */
  maxParallel: number;
}

export const defaultSquadOptions: SquadOptions = {
  leadSessionTurns: 0, planApproval: 'manual', approver: 'human', accountPool: 'role', poolAccounts: [], onLimit: 'stop', resumeFeedback: false, maxParallel: 3
};

/** How long an account that reached its usage limit is not asked to take over another account's step. */
export const limitMemoryMs = 30 * 60_000;

/** The most runs that may work at the same time, whatever the setting says. */
export const parallelLimit = 8;

/**
 * Reads the two settings that let a run go on without the user. Automation is opt-in: a value that is
 * unset or unknown means the user approves each plan and starts each step.
 */
export function approvalSettings(read: (key: 'planApproval' | 'approver') => unknown): Pick<SquadOptions, 'planApproval' | 'approver'> {
  const approver = read('approver');
  return {
    planApproval: read('planApproval') === 'auto' ? 'auto' : 'manual',
    approver: approvers.find(candidate => candidate === approver) ?? 'human'
  };
}

export type GateVerdict = 'pass' | 'changes';

export interface StepGate {
  verdict: GateVerdict;
  reason: string;
  by: string;
}

export interface RunStep extends Job {
  status: StepStatus;
  summary?: string;
  files?: string[];
  gate?: StepGate;
  /** Total time spent running the step, in milliseconds. */
  ms?: number;
  attempts?: number;
  costUsd?: number;
  /** Tokens used: input, with prompt-cache reads and writes, and output. */
  tokens?: number;
  /** Accounts that reached their usage limit on this step, before the step's account took it over. */
  tookOver?: string[];
  /** Commands the allowed list blocked, over all attempts. */
  problems?: number;
  /** Commands that did not run because Git Bash could not start, over all attempts. */
  shellCrashed?: number;
  /** The step was added from review feedback on the changes. */
  feedback?: boolean;
  /** What a blocked worker asked, until the step runs again. */
  question?: string;
  /** The answer to that question, sent into the worker's session when the step continues. */
  answer?: string;
  /** In a combined run: the left-out run whose branch this step merges, resolving its conflicts. */
  resolves?: string;
  /** The commit message an Implement worker wrote for its change, without trailers. */
  commitMessage?: string;
  /** What the worker reported about the tests it ran, as it wrote it; empty when it ran none. */
  tests?: string;
  /**
   * When the step's work last stopped, in milliseconds since the epoch: it became done, failed, or blocked, or its worker
   * was lost, or it was skipped or closed while someone worked in it. It tells whether files could have changed after the
   * verify commands started, so a step that never started has none.
   */
  ended?: number;
  /**
   * While the step is continued in a terminal that was given the knowledge repository: its folder, and what git saw of it
   * when the terminal started (`WorkerHost.fingerprint`). Mark step done compares the two.
   */
  knowledge?: { root: string; look: string };
}

/** One repository's worktree in a run. */
export interface RunTree extends RunWorktree {
  /** The repository as WorkerHost.repositories() names it: '.' for the first workspace folder itself. */
  target: string;
  commit?: string;
  stat?: string;
  files?: number;
  pushed?: PushResult & { time: number };
  merged?: number;
  /**
   * xdevAi.squad.worktreeSetupCommands run in this worktree before its first worker. "done" once every command passed;
   * a failed command stops the step, and the next attempt runs the commands that have not passed.
   */
  setup?: { done: boolean; checks: VerifyCheck[] };
  /**
   * The deploy merge request opened for this repository, the address a person opens for what it deployed (`open` of its
   * deploy target when the deploy was recorded), and the last health check. `state`, `mergedAt`, `liveAt`, `pipeline` and
   * `reason` are what the window that follows the deploy learned from GitLab (DeployWatches); a new deploy starts them again.
   */
  deploy?: {
    from: string; to?: string; url?: string; open?: string; time: number; health?: { url: string; status: number; time: number };
    state?: DeployState; mergedAt?: number; liveAt?: number; pipeline?: { status: string; url?: string }; reason?: string;
  };
}

/** One run merged, or not, into a combining run. */
export interface CombinedRun {
  run: string;
  title: string;
  branch: string;
  merged: boolean;
  /** Files changed by this run and by one merged before it; the merge was undone. */
  conflicts?: string[];
  /** Files whose conflicts a worker resolved to merge this run after all. */
  resolved?: string[];
}

export interface RunRecord {
  id: string;
  request: string;
  /** What this run alone does, when it is one task of a parallel plan. Names its commit and merge request. */
  title?: string;
  /** The parallel plan this run is one task of; its runs can be combined when they are finished. */
  batch?: string;
  /** For a run that combines others: each run it was asked to merge, and the files that kept one out. */
  combined?: CombinedRun[];
  /** The run this one was merged into. */
  combinedInto?: string;
  prompt: string;
  time: number;
  status: 'active' | 'done' | 'stopped';
  approver?: Approver;
  steps: RunStep[];
  trees?: RunTree[];
  /** When the run was committed. */
  finished?: number;
  costUsd: number;
  /** Tokens used by the steps and the checks of the run. */
  tokens?: number;
  sessions: RunSession[];
  /**
   * The last time the quality-gate commands ran in the run's worktrees. `started` is when they began and `time` when
   * they ended; a verify saved by an older version has no `started`.
   */
  verify?: { started?: number; time: number; running?: boolean; checks: VerifyCheck[] };
  /**
   * The person merged or pushed the run while it was unchecked or failed; a verify that finishes later replaces this.
   * `action` is the newest yes and `actions` every action confirmed for this work; one saved before the list was kept has only `action`.
   */
  override?: { time: number; action: 'merge' | 'push'; actions?: ('merge' | 'push')[]; state: 'unchecked' | 'failed'; reasons: string[] };
  /**
   * Every yes on the run, oldest first: the approval of its plan, and each merge, push, and deploy, with who said it
   * and where. The evidence file is written from these. A run from before they were kept has none.
   */
  gates?: RunGate[];
  /** When the files last changed outside a step: a file was discarded. A verify from before is old. The release notes xDev AI writes itself do not count. */
  touched?: number;
  /**
   * The services of xdevAi.squad.services this run started, one per repository. A service with `started` and no
   * `stopped` is still running: Finish and Remove run its stop command, also after a window reload.
   */
  services?: RunService[];
}

/**
 * Where a yes to a gate comes from, as its caller knows it. Without `by`, the person is the one git names in the
 * repository. `auto` is a plan that the setting approved, with no person.
 */
export interface GateOrigin {
  from: GateFrom;
  client?: string;
  by?: string;
  auto?: boolean;
}

/** A yes that nothing else is said about was given in VS Code, at this computer. */
export const inVsCode: GateOrigin = { from: 'vscode' };

/** How a person who said yes on the operations web is named on a gate or a stage, as a teammate on the board is `team: <name>`. */
export function webBy(name: string): string {
  return `web: ${name.replace(/\s+/g, ' ').trim().slice(0, 80)}`;
}
/** The most gates a run keeps; the oldest go first. */
const gateLimit = 50;
/** How long a gate or a stage approval waits for git to name the person. After that it names no one and goes on. */
const gitNameMs = 3_000;

/** The name git gives within gitNameMs; nothing when git fails or is slower, so that git never holds an approval. */
export function gitAnswer(read: () => Promise<string | undefined>): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), gitNameMs); });
  return Promise.race([Promise.resolve().then(read).catch(() => undefined), late]).finally(() => clearTimeout(timer));
}

/** Adds a gate to a run. A merge, push, or deploy of a run that is not checked keeps the state and the reasons, as `override` does. */
export function addGate(saved: RunRecord, kind: RunGate['kind'], who: Pick<RunGate, 'by' | 'from' | 'client' | 'auto'>, repo?: string): void {
  // What the run is without the person's earlier yes: that yes is why the gate went ahead, not a check.
  const check = kind === 'plan' ? undefined : runCheckState({ ...saved, override: undefined });
  saved.gates = [...(saved.gates ?? []), {
    kind, ...(repo ? { repo } : {}), time: Date.now(), ...who,
    ...(check?.state === 'unchecked' || check?.state === 'failed' ? { override: { state: check.state, reasons: check.reasons } } : {})
  }].slice(-gateLimit);
}

export interface RunService {
  repo: string;
  started?: number;
  ready?: boolean;
  stopped?: number;
  /** Why the service is not in use or failed: the person reads it on the run. */
  problem?: string;
  /**
   * The stop command of the entry the service was started from, agreed to or the person's own then, with `${runId}`
   * replaced; '' when that entry had none. It stops this service whatever the setting says later. A service started
   * by a version before the agreement to service commands has none (command-agreement.ts).
   */
  stop?: string;
  /**
   * A fingerprint of the variables of that entry, with no value in it (command-agreement.ts): the kept stop gets the
   * variables of the entry in effect only while they are these. Absent where the host keeps none.
   */
  variables?: string;
}

/** xdevAi.squad.services from one read, with the agreement to each repository's entry (command-agreement.ts). */
export interface ServicesConfig {
  trusted: boolean;
  setting: unknown;
  /** The state of a repository's entry; a host without it runs every entry as the person's own. */
  agreement?(repo: string): AgreementState | undefined;
  /** A fingerprint of the variables of a repository's entry, with no value in it; a host without it keeps none. */
  variables?(repo: string): string | undefined;
}

/**
 * The worktree set-up or check commands of a repository with the agreement to them, from one read
 * (command-agreement-lists.ts): what runs is the list whose state was worked out.
 */
export interface CommandList {
  commands: readonly string[];
  /** The state of the agreement to the list; a host without it runs the list as the person's own. */
  agreement?: AgreementState;
  /** Where the list is written, such as `xdevAi.sdlc.verifyCommands`: the check that fails in its place is named after it. */
  from?: string;
}

/** A finished run, kept after the run itself is removed so the panel can show trends. */
export interface RunMetric {
  time: number;
  ms: number;
  costUsd: number;
  steps: number;
  attempts: number;
  blocked: number;
  files: number;
  repos: number;
}

export interface SquadMetrics {
  runs: number;
  medianMs: number;
  costUsd: number;
  /** Share of steps that finished on their first attempt. */
  firstPass: number;
  files: number;
}

export interface InFlight {
  owner: string;
  beat: number;
  status?: string;
}

/** Lead's Claude Code session for one chat. */
export interface LeadSession {
  sessionId: string;
  profileId: string;
  revision: string;
  turns: number;
  /** Hash of the standing context (memory, commands, repositories) Lead last received. */
  context: string;
  /** Tokens the session had used after its last turn, for a CLI that reports them. */
  tokens?: number;
}

/** A chat session that is not shown. */
interface ChatSession {
  id: string;
  title: string;
  time: number;
  entries: SquadChatEntry[];
  lead?: LeadSession;
}

export interface Thread {
  entries: SquadChatEntry[];
  /** The chat session shown; its entries are `entries`. */
  chatId?: string;
  chatTitle?: string;
  chatTime?: number;
  lead?: LeadSession;
  /** The other chat sessions, most recent first. */
  chats?: ChatSession[];
  /** The pool account the next round-robin step starts from. */
  poolCursor?: number;
  plan?: Plan;
  workflow?: Workflow;
  inFlight?: boolean | InFlight;
  runs?: RunRecord[];
  history?: RunMetric[];
}

export interface LiveActivity {
  role: Role;
  profile: string;
  since: number;
  items: { kind: ActivityKind; text: string; time: number }[];
  reads: number;
  edits: number;
  commands: number;
  problems?: number;
  /** Commands the allowed list blocked; counted against the step's first-pass rate. */
  denied?: number;
  /** Commands that did not run because Git Bash could not start. */
  shellCrashed?: number;
}

export interface ActiveRun {
  /** The run a step works on, or '' for a chat request, a plan approval, or a workflow draft. */
  key: string;
  /** Runs whose steps this work changes; no other work may touch them meanwhile. */
  claims: Set<string>;
  controller: AbortController;
  signal: AbortSignal;
  entries: SquadChatEntry[];
  status: string;
  live?: LiveActivity;
  /** Everything the worker did in this piece of work, newest last, for watching it; `n` counts from 1. */
  log?: StepActivityItem[];
  logged?: number;
}

/** One thing a worker did or said, as shown when a step is watched. */
export interface StepActivityItem {
  /** Counts up from 1 within one source, so a watcher can ask for what came after the last one it has. */
  n: number;
  kind: string;
  text: string;
  time?: number;
}

/** What a step of a run is doing, or did. */
export interface StepActivity {
  runId: string;
  step: number;
  title: string;
  role: Role;
  account: string;
  status: StepStatus;
  /** The step works now, in this window. */
  working: boolean;
  brief: string;
  summary?: string;
  question?: string;
  /** live: the tool calls of the step that works now. session: the transcript of the step's last session. none: nothing recorded yet. */
  source: 'live' | 'session' | 'none';
  since?: number;
  counts?: { reads: number; edits: number; commands: number; problems: number };
  sessionId?: string;
  /** How many items the source has had; `items` holds the newest of them. */
  total: number;
  items: StepActivityItem[];
  note?: string;
}

export const stepLogLimit = 300;

export interface StartedRun {
  finished: Promise<SquadChatEntry[]>;
}

export type Agent =
  | { kind: 'api'; id: string; name: string; revision: string; account: Account }
  | { kind: 'claude'; id: string; name: string; revision: string; profile: TerminalProfile };
/** An agent that runs a CLI under a terminal account. */
export type CliAgent = Extract<Agent, { kind: 'claude' }>;

/** The CLIs that can work headless in a worktree. A step of kind 'claude' runs one of them, by its account's provider. */
export const workerProviders: readonly TerminalProvider[] = ['claude', 'codex'];

/** How many accounts a person can use in all: the API profiles and the enabled Claude Code and Codex accounts. */
export function usableAccounts(directory: { accounts: readonly unknown[]; terminals: readonly TerminalProfile[] }): number {
  return directory.accounts.length + directory.terminals.filter(profile => !profile.disabled).length;
}

/** The CLI behind a job or a step, read from its account id. */
export function workerCli(job: { kind?: AgentKind; accountId: string }): TerminalProvider | undefined {
  return job.kind !== 'claude' ? undefined : workerProviders.find(provider => job.accountId.startsWith(`${provider}:`)) ?? 'claude';
}

/**
 * A Python virtual environment linked from the checkout runs the checkout's code: an editable install points at the
 * checkout's folders. Says so for each linked venv.
 */
export function venvNotes(linked: readonly string[]): string[] {
  return linked.filter(path => /(^|\/)\.?venv$/.test(path)).map(path =>
    `${path} is linked from your checkout, so tests in the worktree may import your checkout's code instead of the worktree's. Remove it from xdevAi.squad.worktreeLinks and create it with xdevAi.squad.worktreeSetupCommands, such as { "cwd": "api", "command": "uv sync" }`);
}

/** What SquadChat needs from VS Code to run Claude Code and Codex workers. Absent in text-only setups and in tests. */
export interface WorkerHost {
  /** The terminal accounts of every provider. Their folders are what no worker may read. */
  profiles(): Promise<TerminalProfile[]>;
  /** The CLI to start for an account of this provider; Claude Code when none is given. */
  executable(provider?: TerminalProvider): Promise<string>;
  folder(): string | undefined;
  /** Worker settings for a role, with the allowed commands of the repository the step works in. */
  settings(role: Role, repo?: string): WorkerSettings;
  run(request: WorkerRequest): Promise<string>;
  worktrees: Pick<Worktrees, 'create' | 'commit' | 'remove' | 'changes' | 'changedFiles' | 'discard'> & Partial<Pick<Worktrees, 'setup' | 'mergeBranch' | 'mergedInto' | 'startMerge' | 'finishMerge' | 'abortMerge'>>;
  /** Paths, such as node_modules, linked from the main checkout into each new worktree. */
  worktreeLinks?(): readonly string[];
  /**
   * Commands that prepare a new worktree of a repository, such as "cd api && uv sync", with the agreement to them, from
   * one read; run through check(). Nothing of a list from a workspace file that a person here has not agreed to runs.
   */
  setupList?(repo: string): CommandList | Promise<CommandList>;
  /**
   * xdevAi.squad.services as written, whether the workspace is trusted, and the state of the agreement to each entry,
   * from one read. The commands run through check(); nothing runs in an untrusted workspace, and nothing of an entry
   * from a workspace file that a person here has not agreed to.
   */
  services?(): ServicesConfig | Promise<ServicesConfig>;
  /** Trailers added to every commit of a run, and the convention Implement workers write commit messages in. */
  commitOptions?(): { trailers: readonly string[]; convention?: string };
  /**
   * What the check of the setup needs to know about these repositories, from the settings: for each its dropped command
   * entries, verify commands, allowed commands, and the reason its service is not used. Starts no process.
   */
  preflight?(repos: readonly string[]): Promise<PreflightFacts>;
  /**
   * One probe of the worker's shell in a repository, for the check of the setup: true when Git Bash hit the known
   * fault. False when there is nothing to probe (not Windows), when the probe says nothing, and after its own time limit.
   */
  shellStuck?(repo: string, signal: AbortSignal): Promise<boolean>;
  /** The state of the window's Git Bash holder (git-bash-holder.ts). The check of the setup has a note while it is `stuck`. */
  gitBashHolder?(): HolderState;
  /** The branch new worktrees start from, such as origin/dev; HEAD when undefined. */
  baseBranch?(repo?: string): string | undefined;
  /** Allowed commands per repository that differ from the workspace default. */
  repositoryCommands?(): Record<string, readonly string[]>;
  prepare?(): Promise<void>;
  /**
   * Git repositories a run can target. In the first workspace folder: '.' when the folder is one, else paths below
   * it. In every other workspace folder: the folder's label, or the label and a path below it.
   */
  repositories?(): Promise<string[]>;
  /** The folder on disk of a name from repositories(). Without it, names are paths below folder(). */
  repositoryPath?(repo: string): string | undefined;
  /** The workspace folders besides folder(). Lead reads them to write briefs for their repositories; workers do not. */
  otherFolders?(): readonly string[];
  /** The team's knowledge repository, when one is chosen: its folder, which Lead and every worker may read, and the section that tells them so. */
  knowledge?(): Promise<{ root: string; context: string } | undefined>;
  /**
   * What git sees of a folder now, as a short text: Squad compares the knowledge repository before and after each
   * worker. Undefined when the folder is no git repository or git did not answer.
   */
  fingerprint?(folder: string): Promise<string | undefined>;
  /**
   * A CodeGraph excerpt relevant to the request, or undefined when unavailable. `repositories` are all of them, the
   * ones the request names first: each that has CodeGraph is explored in its own folder, within one time limit.
   */
  codeContext?(request: string, signal: AbortSignal, repositories?: readonly string[]): Promise<string | undefined>;
  /** The folder holding a CodeGraph index workers may query, if enabled: that of `repo` when given, else the first folder's. */
  codegraphRoot?(repo?: string): Promise<string | undefined>;
  /** Throws when the disk holding the worktrees is too full to start more work. */
  checkDisk?(): Promise<void>;
  /** Deletes what workers left in the accounts' folders: Claude Code transcripts for these worktree paths, and the files of these Codex sessions. */
  forgetSessions?(paths: readonly string[], sessions?: readonly RunSession[]): Promise<void>;
  /** The user's Squad options; missing ones keep the defaults. */
  options?(): Partial<SquadOptions>;
  /** The highest share used, in percent, of an account's rate limits, or undefined when unknown. */
  quota?(profile: TerminalProfile): Promise<number | undefined>;
  /** The quality-gate commands the SDLC Verify stage runs in a repository's worktree. */
  verifyCommands?(repo?: string): readonly string[];
  /**
   * The same with the agreement to them, from one read, when the checks of one repository run: what runs is this list.
   * A host without it runs verifyCommands as the person's own.
   */
  verifyList?(repo?: string): CommandList | Promise<CommandList>;
  /** Runs one quality-gate command through the shell in a folder. */
  check?(cwd: string, command: string, signal: AbortSignal, env?: Readonly<Record<string, string>>): Promise<{ code: number | null; output: string; ms: number }>;
  /** Adds an approved changelog entry to CHANGELOG.md in a folder. */
  writeChangelog?(folder: string, entry: string): Promise<void>;
  /** Reads a GitHub or GitLab issue from a URL, "owner/repo#12", or "#12" for the workspace's origin. */
  issue?(reference: string): Promise<Issue>;
  /** Writes a comment on an issue. */
  commentIssue?(issue: IssueRef, body: string): Promise<void>;
  /** Reads a GitHub Spec Kit spec, specs/<feature>/spec.md, from the workspace folder. */
  readSpec?(path: string): Promise<SpecSource>;
  /** How the workflow writes back to its issue; both on unless the user turns them off. */
  issueSettings?(): { comments: boolean; closeOnMerge: boolean };
  /** The name git has for the person in a repository's folder (`git config user.name`); undefined when it has none. */
  gitUser?(folder: string): Promise<string | undefined>;
  /** Writes one entry to the audit log for something xDev AI did by itself, such as keeping the evidence file. */
  audit?(action: string, ok: boolean, details: Record<string, unknown>, error?: unknown): void;
}

/**
 * A finished run whose work is safe elsewhere: every worktree is merged, or pushed with nothing committed
 * since. Removing such a run loses nothing but its local worktrees.
 */
export function disposableRun(record: RunRecord): boolean {
  if (record.status === 'active') return false;
  return (record.trees ?? []).every(tree => tree.merged || (tree.pushed && tree.pushed.time >= (record.finished ?? 0)));
}

/**
 * The runs to keep after new ones were put in front: at most `runLimit`, except that a run is cut only when its work is
 * merged or pushed and no service of it is running. Cutting a run removes no worktree and runs no stop, so any other
 * run stays, and the list is longer than `runLimit` until the next approval makes room. The check of room before an
 * action reads the runs before the action claims the work, so another window may have added runs meanwhile.
 */
export function keptRuns(runs: readonly RunRecord[]): RunRecord[] {
  return runs.filter((record, index) => index < runLimit || !disposableRun(record) || (record.services ?? []).some(item => item.started && !item.stopped));
}

/** When a disposable run last changed: its last merge or push, else when it finished or started. */
export function settledAt(record: RunRecord): number {
  return Math.max(record.finished ?? record.time, ...(record.trees ?? []).map(tree => Math.max(tree.merged ?? 0, tree.pushed?.time ?? 0)));
}
const gatePatchLimit = 60_000;
const gateFileLimit = 200;

/** The uncommitted changes of a worktree as sent to an AI review: patches cut to `limit` characters in total. */
export function gateChanges(changes: readonly FileChange[], limit = gatePatchLimit): { files: FileChange[]; truncated: boolean } {
  let left = limit;
  let truncated = changes.length > gateFileLimit;
  const files = changes.slice(0, gateFileLimit).map(change => {
    const patch = change.patch.slice(0, left);
    left -= patch.length;
    if (patch.length < change.patch.length) truncated = true;
    return { ...change, patch };
  });
  return { files, truncated };
}

export const claudeAlias = /^(?:haiku|sonnet|opus)\b/i;

export function shorten(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit) + '\n[Truncated]';
}

export function formatCost(cost: number): string {
  return cost > 0 ? `$${cost.toFixed(cost < 0.1 ? 3 : 2)}` : '';
}

/**
 * The tokens one run of a session used. A CLI reports what the session used so far, so a run that resumed a
 * session used the difference to the total `before` it.
 */
export function tokensUsed(total: number, before = 0): number {
  return total >= before ? total - before : total;
}

/** A token count as people read it: 950 tokens, 12.3k tokens, 1.2M tokens. */
export function formatTokens(tokens: number): string {
  if (!(tokens > 0)) return '';
  if (tokens < 1_000) return `${Math.round(tokens)} tokens`;
  return tokens < 999_500 ? `${(tokens / 1_000).toFixed(tokens < 99_950 ? 1 : 0)}k tokens` : `${(tokens / 1_000_000).toFixed(1)}M tokens`;
}

export const liveItems = 8;
export const historyLimit = 200;
export const heartbeatMs = 20_000;
export const staleMs = 70_000;
const metricsWindowMs = 30 * 86_400_000;

export type LegacyRun = RunRecord & Partial<RunWorktree> & { target?: string; commit?: string; stat?: string; files?: number };

/** Runs saved before multi-repository support kept one worktree on the record itself. */
export function normalizeRun(run: RunRecord): RunRecord {
  const legacy = run as LegacyRun;
  if (run.trees || !legacy.repo || !legacy.path || !legacy.branch || !legacy.base) return run;
  const { repo, path, branch, base, target = '.', commit, stat, files, ...rest } = legacy;
  return {
    ...rest,
    trees: [{ target, repo, path, branch, base, commit, stat, files }],
    steps: run.steps.map(step => step.kind === 'claude' && !step.repo ? { ...step, repo: target } : step)
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

export function squadMetrics(history: readonly RunMetric[], now = Date.now()): SquadMetrics | undefined {
  const recent = history.filter(item => now - item.time < metricsWindowMs);
  if (!recent.length) return undefined;
  const steps = recent.reduce((sum, item) => sum + item.steps, 0);
  const retries = recent.reduce((sum, item) => sum + Math.max(0, item.attempts - item.steps) + item.blocked, 0);
  return {
    runs: recent.length,
    medianMs: median(recent.map(item => item.ms)),
    costUsd: recent.reduce((sum, item) => sum + item.costUsd, 0),
    firstPass: steps ? Math.max(0, Math.min(1, (steps - retries) / steps)) : 1,
    files: recent.reduce((sum, item) => sum + item.files, 0)
  };
}

/** A service that did not start or get ready: the command that failed and what it printed. */
export class ServiceFailure extends Error {
  constructor(message: string, readonly command: string, readonly result: { code: number | null; output: string; ms: number }) {
    super(message);
  }
}

/** A short title for a run's commits and merge requests: the request's first sentence, at most 72 characters. */
/** The title of a run's commit and merge request: its own task for a run of a parallel plan, else the request. */
export function runName(record: Pick<RunRecord, 'request' | 'title'>): string {
  return runTitle(record.title ?? record.request);
}

export function runTitle(request: string): string {
  const line = request.trim().split('\n', 1)[0].trim();
  const sentence = line.split(/(?<=[.!?:;])\s+|\s+\((?=\d+\))/u, 1)[0].replace(/[.:;]+$/, '').trim() || line;
  return sentence.length <= 72 ? sentence : `${sentence.slice(0, 71).trimEnd()}…`;
}

export function claudeAgent(profile: TerminalProfile): CliAgent {
  return { kind: 'claude', id: terminalProfileId(profile), name: profile.name, revision: profile.configDir, profile };
}

/**
 * What a resumed Lead has not seen: entries after the user's last message to Lead, without Lead's own replies
 * (already in its session) and Squad notices. AI reviews, written as Lead from another session, stay in.
 */
export function sinceLead(entries: readonly SquadChatEntry[]): Pick<SquadChatEntry, 'author' | 'text'>[] {
  let last = -1;
  entries.forEach((entry, index) => { if (entry.author === 'You' && entry.to === 'Lead') last = index; });
  return entries.slice(last + 1)
    .filter(entry => entry.author !== 'Squad' && !(entry.author === 'Lead' && !entry.profile?.includes('AI review')))
    .slice(-8)
    .map(entry => ({ author: entry.author, text: shorten(entry.text, 1_500) }));
}

/** Moves the chat shown into the session list, unless it is empty. */
export function archiveChat(state: Thread): void {
  if (!state.entries.length) return;
  const title = state.chatTitle ?? runTitle(state.entries.find(entry => entry.author === 'You')?.text ?? 'Chat');
  state.chats = [
    { id: state.chatId ?? randomUUID(), title, time: state.chatTime ?? Date.now(), entries: state.entries, ...(state.lead ? { lead: state.lead } : {}) },
    ...(state.chats ?? [])
  ].slice(0, chatLimit);
}

/** Puts steps into a run at `at`, and moves the step index each worker session keeps with the steps that move. */
export function insertSteps(saved: RunRecord, at: number, steps: readonly RunStep[]): void {
  saved.steps.splice(at, 0, ...steps);
  for (const session of saved.sessions) if (session.step !== undefined && session.step >= at) session.step += steps.length;
}

/**
 * The end time of a step that is skipped or closed while someone worked in it, in a terminal or as a worker: they may
 * have changed files. A step that never started changed none and gets no end time.
 */
export function stoppedWork(step: RunStep): { ended?: number } {
  return step.status === 'terminal' || step.status === 'running' ? { ended: Date.now() } : {};
}

/** A merge, push, or deploy worked out and shown to the user before it is made. */
export interface DeliveryPlan {
  title: string;
  detail: string;
  /** The button that makes the change. */
  label: string;
  /** Makes the change and returns what happened, in one line, with links. */
  apply(): Promise<{ summary: string; links: string[] }>;
}

/** Merging, pushing, and deploying a run, set by the Squad view so that MCP clients can ask for them too. */
/** A Squad worktree that no run uses: its repository in the workspace, and when its branch last changed. */
export interface SquadLeftover {
  repo: string;
  branch: string;
  path: string;
  /** Whether the branch is merged into the repository's checkout. A branch that is not merged is kept when the worktree goes. */
  merged: boolean;
  /** Time of the last commit on the branch, in milliseconds; 0 when unknown. */
  changed: number;
}

/** What Squad keeps on disk for the project. Sizes are in bytes. Transcript folders are counted, never named. */
export interface SquadStorage {
  time: number;
  /** True when measuring stopped after a minute, so the sizes are a lower bound. */
  partial: boolean;
  freeBytes?: number;
  minimumFreeBytes: number;
  cleanupAfterDays: number;
  stateBytes: number;
  /**
   * `disposable`: the run's work is merged or pushed, so cleaning may remove its worktrees. `reason`: why a run whose
   * work is merged or pushed is not, such as a service that nothing may stop.
   */
  runs: { id: string; title: string; bytes: number; disposable: boolean; reason?: string; settled: number }[];
  /** Folders under the project's worktree folder that no run uses, named from that folder. */
  folders: { name: string; bytes: number }[];
  /** Worker transcripts: `bytes` in `folders` of removed runs, `keptBytes` for current runs. */
  transcripts: { folders: number; bytes: number; keptBytes: number };
}

/** Whether a step continued in a terminal was given the knowledge repository to read, and why not when it was not. */
export type TerminalKnowledge = { given: true; folder: string } | { given: false; reason: string };

export interface SquadDelivery {
  merge(runId: string): Promise<DeliveryPlan>;
  push(runId: string, options: { target?: string; title?: string }): Promise<DeliveryPlan>;
  /** A string when there is nothing to deploy. */
  deploy(runId: string): Promise<DeliveryPlan | string>;
  /** Calls each deployed repository's health address, records the status, and returns one line per repository. */
  health?(runId: string): Promise<string[]>;
  /** Opens the current step of a run in an interactive Claude Code terminal at VS Code, and says whether it got the knowledge repository. */
  openStep?(runId: string, brief?: string): Promise<{ knowledge?: TerminalKnowledge } | undefined>;
  /** Opens a worker session of a run in a terminal at VS Code, and says whether it got the knowledge repository. */
  resumeSession?(runId: string, sessionId: string): Promise<{ knowledge?: TerminalKnowledge } | void>;
  /** Gives a role, or every role with `all`, an account; an empty account takes it away from one role. */
  assignRole?(role: Role | 'all', account: string): Promise<void>;
  /** Squad worktrees of this workspace's repositories that no run in this window uses. */
  leftoverWorktrees?(): Promise<SquadLeftover[]>;
  /** Removes the leftover worktrees at these paths. A branch that is not merged is kept and returned. */
  cleanWorktrees?(paths: string[]): Promise<{ removed: SquadLeftover[]; keptBranches: string[] }>;
  /** Measures what Squad keeps on disk for this project, as the Project tab shows it. */
  storage?(): Promise<SquadStorage>;
  /** Deletes the picked parts of a fresh measurement: runs by id, unused worktree folders by name, and old transcripts. */
  cleanStorage?(pick: { runs: string[]; folders: string[]; transcripts: boolean }): Promise<{
    freedBytes: number; runs: string[]; folders: string[]; transcriptFolders: number; keptBranches: string[];
    /** Runs that were refused when they were cleaned, and why; the rest was cleaned. */
    skipped?: { runId: string; reason: string }[];
  }>;
  /** After skills changed: shares them with the Claude Code accounts when that is turned on. */
  skillsChanged?(): Promise<void>;
  /** Shows a change made outside the view. */
  refresh?(): Promise<void>;
  /** The recommended project settings against the current ones: what they are for and what would change. Nothing is saved. */
  projectPreset?(): Promise<{ intro: string; changes: { key: string; label: string; from: unknown; to: unknown }[] }>;
  /** Saves preset changes to the project settings and returns how many were saved. */
  applyProjectPreset?(changes: readonly { key: string; to: unknown }[]): Promise<number>;
  /** The MCP servers workers are given and those of .mcp.json they could be given. Never the values of env or headers. */
  mcpServers?(): SquadMcpServers;
  /** Stops giving workers a server that is granted in the project settings. */
  removeMcpServer?(name: string): Promise<void>;
  /** Syncs skills and memory with the sync folder when one is set, and shares enabled skills with the Claude Code accounts. Never pushes. */
  syncSkills?(): Promise<SkillSyncResult>;
  /** Merging, pushing, and deploying for a yes on the operations web: the plans the buttons confirm, recorded with source web. */
  web?: SquadWebDelivery;
}

/** What a yes on the operations web merges, pushes, or deploys with, and what it is shown first. Nothing here opens a dialog. */
export interface SquadWebDelivery {
  /** `by` is the name of the person who said yes on the web; the gate on the run names them. */
  merge(runId: string, by: string): Promise<DeliveryPlan>;
  push(runId: string, options: { target?: string; title?: string }, by: string): Promise<DeliveryPlan>;
  /** A string when there is nothing to deploy. */
  deploy(runId: string, by: string): Promise<DeliveryPlan | string>;
  /** What the push button proposes: the target branch when the repositories share one, and the title. */
  pushTarget(runId: string): Promise<{ target?: string; title: string }>;
  /** The deploy targets (`from → to`) of the repositories this run pushed. */
  deployTargets(runId: string): { repo: string; from: string; to?: string }[];
}

export interface SquadMcpServers {
  servers: {
    name: string; source: string; tools: string[]; roles: string[]; problem?: string;
    /** Set in this project's settings, so it can be removed there. */
    removable: boolean;
    server?: { type?: string; command?: string; arguments?: number; host?: string; env?: string[]; headers?: string[] };
  }[];
  /** Servers in the project's .mcp.json that workers are not given. */
  available: string[];
  mcpFile: boolean;
}

export interface SkillSyncResult {
  /** Absent when xdevAi.squad.syncFolder is not set. */
  folder?: { path: string; summary: string; committed: boolean };
  /** Claude Code accounts the enabled skills were copied to. */
  accounts: number;
}

/** The operations web, in a window where it is registered. */
export interface SquadObserve {
  /** Whether this project is sent to an operations web, what is sent, and how the last send went. Never the token. */
  status(): Promise<Record<string, unknown>>;
  /** Sends the picture of this window now and, when the library is shared, syncs it. Throws when not connected. */
  push(): Promise<Record<string, unknown>>;
  /** Syncs skills, Squad memory and shared artifacts with the operations web now. Throws when the library is not shared. */
  syncLibrary(): Promise<Record<string, unknown>>;
}

/** Notion for shared documents, in a window where it is registered. */
export interface SquadNotion {
  status(): Promise<{ connected: boolean; parentPage?: string; syncArtifacts: boolean; publishReportOnRelease: boolean }>;
  /** Publishes the SDLC report, one shared artifact, or a document of the workspace, and returns its page. */
  publish(what: 'report' | 'artifact' | 'file', name?: string): Promise<{ title: string; url: string; created: boolean }>;
}

/** GitHub Spec Kit in the workspace, in a window where it is registered. */
export interface SquadSpecKit {
  /** Whether a workspace folder is set up, and its specs. `folder` names one folder of a multi-root workspace. */
  status(folder?: string): Promise<{ folder: string; installed: boolean; specs: { name: string; path: string }[]; folders: string[] }>;
  /**
   * Works out the `specify` command that sets a workspace folder up for an agent, without running it. A string
   * when it cannot run, such as when the specify CLI is not installed.
   */
  setUp(agent: TerminalProvider, folder?: string): Promise<SpecKitSetup | string>;
}

export interface SpecKitSetup {
  /** The workspace folder's name and its path, where the command runs. */
  folder: string;
  path: string;
  /** The command as the terminal runs it. */
  command: string;
  /** True when the folder already has Spec Kit and the command only adds the agent. */
  installed: boolean;
  /** Opens the terminal that runs the command; the user answers its questions there. */
  open(): void;
}

/** Teammates' requests on the shared board that wait for this member's answer. */
export interface SquadTeamRequests {
  waiting(): { id: string; kind: string; from: string; summary: string; at: number }[];
  answer(id: string, choice: 'apply' | 'decline'): Promise<{ result: string; note?: string }>;
  /** Every member's published board in a line, this member first. */
  summary?(): { members: TeamMemberSummary[]; synced?: number; error?: string };
  /** Fetches the team branch and publishes this member's board now. */
  sync?(): Promise<void>;
  /** Teammates' cards and workflows, with this member's name and the last sync. */
  board?(): TeamBoard & { me?: string; synced?: number; error?: string };
  /** Sends a request to a teammate: for one of their cards (with the answer for a blocked step), or for their stage draft. */
  request?(target: { card: string; answer?: string } | { member: string }): Promise<string>;
}
