import { spawn as spawnProcess, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep, win32 } from 'node:path';
import { gitProgram } from './git-program';
import type { Role } from './squad';
import { envDenyRules, rulePath } from './squad-env';
import type { WorkerMcp } from './squad-mcp';
import { shellCrashed } from './team-git';
import { terminalProfileEnv, type TerminalProfile } from './terminal-profiles';

export const workerStatuses = ['done', 'blocked'] as const;
export type WorkerStatus = typeof workerStatuses[number];
export type WorkerMode = 'plan' | 'ask' | 'work' | 'gate';

export interface WorkerReport {
  status: WorkerStatus;
  summary: string;
  /** What a blocked worker needs to know to continue. */
  question?: string;
  filesChanged: string[];
  tests: string;
  memory: string[];
  /** Documents for the project's shared artifacts; checked when they are saved. */
  artifacts: Record<string, unknown>[];
  /** The commit message an Implement worker wrote for its change, without trailers. */
  commitMessage?: string;
}

export interface WorkerResult extends WorkerReport {
  sessionId?: string;
  costUsd: number;
  /**
   * Input and output tokens the session used so far, when the CLI reports them instead of a cost. A resumed
   * session reports its total again, so one run used the difference to the total before it.
   */
  tokens: number;
  /** Tokens this run alone used, when the CLI reports that (Claude Code). It then counts in place of `tokens`. */
  usedTokens?: number;
  turns: number;
  denied: string[];
}

/** Words that name a limit of an account or its plan, between "your" and "limit". */
const planWords = '(?:(?:session|weekly|monthly|daily|hourly|5-hour|usage|spend|spending|rate|plan|plan\'s|workspace|credit|fable|opus|sonnet|haiku|individual|org|organization\'s|channel\'s|team) ){0,3}';

/**
 * How Claude Code and Codex say that an account has no usage left: a plan's session, weekly or monthly limit, a
 * spend limit, or used-up credits. The text of a failure can also hold a line a command printed, so the wording
 * is narrow: a full disk, another service's 429, and the limits of one run (budget, turns, context, output
 * tokens) are not among them.
 */
const limitPattern = new RegExp([
  'your (?:[\\w-]+ )?usage limit', 'usage limit reached', 'usage_limit_reached', 'rate_limit_error', 'insufficient_quota',
  `(?:hit|reached) your ${planWords}(?:limit|spend cap)`,
  '(?:session|weekly|monthly|daily|hour) limit reached', 'out of (?:extra )?(?:usage|credits)',
  'quota exceeded\\. check your plan', 'exceeded your current quota', 'credit balance is too low',
  'API Error: 429', 'last status: 429'
].join('|'), 'i');

/** Whether a worker failed because its account has no usage left, so that another account could do the work. */
export function limitReached(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return limitPattern.test(message);
}

/** The effort levels of the Claude Code CLI (`--effort`), lowest first. */
export const workerEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type WorkerEffort = typeof workerEfforts[number];

export interface PlanReport {
  reply: string;
  /** Every task is independent and gets its own run. */
  parallel?: boolean;
  tasks: { role: string; brief: string; repo?: string; model?: string; effort?: WorkerEffort }[];
  sessionId?: string;
}

export interface WorkerSettings {
  model?: string;
  /** How much the model thinks before it answers; the CLI's default when absent. Less effort uses fewer tokens. */
  effort?: WorkerEffort;
  budgetUsd: number;
  allowedCommands: readonly string[];
  /** Entries of the allowed-commands settings that were left out, and why. Shown to the user, never to workers. */
  droppedCommands?: readonly DroppedCommand[];
  timeoutMs: number;
  /** Lets workers query a CodeGraph index with `codegraph explore|node|query`. */
  codegraph?: boolean;
  /** MCP servers this project grants the role, and the rules for the tools it may call. Never used by AI gates. */
  mcp?: WorkerMcp;
  /** Variables from the project's .env files, set for the worker's commands. Never in the prompt. */
  env?: Record<string, string>;
  /** Absolute paths of the project's .env files, which no role may read. */
  denyRead?: readonly string[];
  /** The model for Codex workers; Codex's own default when empty. `model` is for Claude Code. */
  codexModel?: string;
  /** The sandbox Codex confines a worker's commands with on Windows. */
  codexWindowsSandbox?: 'mxc' | 'elevated';
}

/**
 * The worker settings the Squad view displays. Everything else stays in the extension host: MCP server
 * definitions can hold tokens in `env` or `headers`, and `env`/`denyRead` describe the project's .env files.
 */
export function workerSummary(settings: WorkerSettings): Pick<WorkerSettings, 'budgetUsd' | 'allowedCommands'> {
  return { budgetUsd: settings.budgetUsd, allowedCommands: [...settings.allowedCommands] };
}

export type ActivityKind ='read' | 'search' | 'edit' | 'run' | 'tool' | 'denied' | 'failed';

export interface WorkerActivity {
  kind: ActivityKind;
  text: string;
  /** On a failed command: it did not run, because Git Bash could not start (`shellCrashed`). */
  shell?: true;
}

export interface WorkerRequest {
  executable: string;
  profile: TerminalProfile;
  cwd: string;
  role: Role;
  mode: WorkerMode;
  prompt: string;
  system: string;
  settings: WorkerSettings;
  signal?: AbortSignal;
  /** A Claude Code session to continue (`--resume`); it must belong to `profile` and `cwd`. */
  resume?: string;
  /** Keep the session of a plan, ask, or gate run so a later run can resume it. Work runs always keep theirs. */
  persist?: boolean;
  /**
   * Folders outside `cwd` the worker may read, such as the main checkout its worktree links to. It edits none of
   * them: each is passed on with rules that say so (`readOnlyRules`), except one whose path no rule can express.
   */
  readDirs?: readonly string[];
  /** The folder of every account. No worker reads another account's folder, or the sign-in files of its own. */
  accounts?: readonly string[];
  /** Called for each tool the worker uses, while it runs. */
  onActivity?: (activity: WorkerActivity) => void;
}

export type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export const summaryLimit = 2_000;
export const memoryNoteLimit = 300;
const outputLimit = 4_000_000;
/** How long a stopped CLI gets to end before its run is reported as stopped anyway. */
const stopGraceMs = 5_000;
/** How long a CLI that has given its whole answer gets to exit by itself. */
const exitGraceMs = 10_000;

const reportSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: workerStatuses },
    summary: { type: 'string', description: 'What you did or found, for the Lead. Short.' },
    question: { type: 'string', description: 'Only with status "blocked": the one question whose answer lets you continue. The answer comes back into this session.' },
    files_changed: { type: 'array', items: { type: 'string' } },
    tests: { type: 'string', description: 'Commands run and their outcome, or empty.' },
    commit_message: {
      type: 'string',
      description: 'Only when you changed files: the commit message for your change. Follow commit_convention when the task gives one, else the convention in CLAUDE.md, CONTRIBUTING or "git log". A subject line of at most 72 characters, a blank line, then a body when the change needs one. No trailers such as Co-Authored-By: Squad adds them.'
    },
    memory: {
      type: 'array', maxItems: 5, items: { type: 'string' },
      description: 'Durable facts teammates need later (conventions, decisions, pitfalls). Empty if none.'
    },
    artifacts: {
      type: 'array', maxItems: 3,
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'A short title. Saving under an existing name replaces that artifact.' },
          kind: { type: 'string', enum: ['markdown', 'html', 'text', 'json'] },
          description: { type: 'string', description: 'One line on what it is.' },
          content: { type: 'string', description: 'The full document.' },
          link: { type: 'string', description: 'The claude.ai address when you also published it there.' }
        },
        required: ['name', 'content']
      },
      description: 'Documents teammates under other accounts should read later: a design, a report, a spec. Not code that is already in the worktree. Omit when there are none.'
    }
  },
  required: ['status', 'summary', 'files_changed', 'tests', 'memory']
} as const;

const planSchema = {
  type: 'object',
  properties: {
    reply: { type: 'string', description: 'A short summary of the plan for the user, at most 80 words, without labels or disclaimers.' },
    parallel: { type: 'boolean', description: 'True only when every task is an independent piece of work: each then runs in its own worktree and branch, at the same time.' },
    tasks: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          role: { type: 'string' },
          brief: { type: 'string' },
          repo: { type: 'string', description: 'The repository from "repositories" this task works in. Empty when there is only one.' },
          model: { type: 'string', description: 'Optional, for Claude Code workers: "haiku" for simple mechanical work, "sonnet" for most coding, "opus" for the hardest tasks. Omit to use the configured default.' },
          effort: { type: 'string', enum: [...workerEfforts], description: 'Optional: how much the worker thinks. "low" for simple mechanical work, "medium" for most coding, "high" only for hard problems. Omit to use the configured default.' }
        },
        required: ['role', 'brief']
      }
    }
  },
  required: ['reply', 'tasks']
} as const;

const gateSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['pass', 'changes'] },
    reason: { type: 'string', description: 'Short reason. For changes, what is missing or wrong.' }
  },
  required: ['verdict', 'reason']
} as const;

/** The shape of the answer a run must give: a plan, a verdict, or a worker's report. */
export function workerSchema(mode: WorkerMode): object {
  return mode === 'plan' ? planSchema : mode === 'gate' ? gateSchema : reportSchema;
}

const readTools = ['Read', 'Glob', 'Grep'];
/** Lets Edit and Write change files in the working directory only. A bare "Edit" would allow any path on the machine. */
const editHere = 'Edit(./**)';
/** Files in an account's folder that hold its sign-in. */
export const signInFiles = ['.credentials.json', '.claude.json', 'auth.json', 'oauth_creds.json'];
const gitRead = ['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)'];
const codegraphRead = ['Bash(codegraph explore:*)', 'Bash(codegraph node:*)', 'Bash(codegraph query:*)'];

/** Whether a run may change files in its working directory: Implement and Tests at work. Every other run only reads. */
export const editsFiles = (role: Role, mode: WorkerMode): boolean => mode === 'work' && (role === 'Implement' || role === 'Tests');

/**
 * Tools each role may use. Built-in tools outside `tools` are not loaded at all, which keeps
 * tool schemas out of the context. In print mode Claude Code denies anything not allowed
 * instead of prompting, and reports the denial in the result.
 *
 * Read, Glob and Grep are loaded but not in `allowed`: Claude Code then lets them read the working directory
 * and the folders added with `--add-dir`, and denies every other path. Allowing them by name would open the
 * whole machine, including the sign-in files of the other accounts.
 */
export function workerTools(
  role: Role, mode: WorkerMode, allowedCommands: readonly string[], codegraph = false
): { tools: string[]; allowed: string[] } {
  const reads = [...gitRead, ...(codegraph ? codegraphRead : [])];
  // Lead plans and answers questions with read-only access, so it can check files instead of guessing.
  if (!editsFiles(role, mode)) return { tools: [...readTools, 'Bash'], allowed: reads };
  // "*" lets Implement and Tests run any shell command without asking.
  // Claude Code checks each part of `cd api && uv run pytest` on its own and lets `cd` into a folder of the working
  // directory pass, so a command for a folder is allowed by the rule for the command itself.
  const commands = allowedCommands.includes('*') ? ['Bash'] : [...new Set(allowedCommands.map(command => `Bash(${splitCommand(command).command}:*)`))];
  return {
    tools: [...readTools, 'Edit', 'Write', 'Bash'],
    allowed: [...reads, editHere, ...commands]
  };
}

/**
 * Rules that keep a worker out of account folders: all of another account's folder, and the sign-in files of its
 * own, which Claude Code itself reads without the worker's tools.
 */
export function accountDenyRules(accounts: readonly string[], own?: string, platform: NodeJS.Platform = process.platform): string[] {
  const key = (path: string) => rulePath(path, platform).replace(/\/+$/, '');
  const mine = own ? key(own) : undefined;
  return [...new Set(accounts.map(key))]
    // A rule cannot hold a comma or a parenthesis; such a folder is still outside every folder the worker may read.
    .filter(path => !/[,()]/.test(path))
    .flatMap(path => path === mine ? signInFiles.map(file => `Read(${path}/${file})`) : [`Read(${path}/**)`]);
}

/**
 * The read-only git commands print what they find. None may write it to a file instead: the file could be anywhere,
 * and the roles that edit nothing run these commands too.
 */
const gitPrintsOnly = 'Bash(git *--output*)';

/** What the path of a rule may not hold: a comma ends the rule, a parenthesis ends its path, and the others are read as a pattern. */
const notInRule = /[,()*?[\]\\]/;

/**
 * How a command may write the path of a folder: as it is, and on Windows also with the other slash, the other case
 * of the drive letter, and the way Git Bash names a drive.
 */
function written(dir: string, platform: NodeJS.Platform): string[] {
  const plain = dir.replace(/[\\/]+$/, '');
  if (platform !== 'win32') return [plain];
  const drives = (path: string) => [path, path.replace(/^[A-Za-z](?=:)/, letter => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase())];
  const forward = plain.replace(/\\/g, '/');
  return [...new Set([...drives(forward), rulePath(plain, platform).slice(1), ...drives(forward.replace(/\//g, '\\'))])];
}

/** A folder as a rule names it, without a slash at the end. */
const ruleFolder = (path: string, platform: NodeJS.Platform) => rulePath(path, platform).replace(/\/+$/, '');

/** One text for a folder however its path is written: Windows ignores case and takes either slash. */
const folderKey = (path: string, platform: NodeJS.Platform) => platform === 'win32' ? ruleFolder(path, platform).toLowerCase() : ruleFolder(path, platform);

/** Whether two paths name one folder. */
export const sameFolder = (a: string, b: string, platform: NodeJS.Platform = process.platform): boolean => folderKey(a, platform) === folderKey(b, platform);

/**
 * Why no rule can close a folder to a worker's edits; nothing when the rules of `readOnlyRules` close it.
 * 'path': the path holds a character a rule cannot express. 'holds-work': the folder is, or holds, `editsIn`, the
 * working directory of a worker that changes files there, so the rule would stop the worker's own edits. A worker
 * that only reads has no `editsIn`.
 */
export function cannotClose(dir: string, editsIn?: string, platform: NodeJS.Platform = process.platform): 'path' | 'holds-work' | undefined {
  const path = ruleFolder(dir, platform);
  if (!path.replace(/^\/+/, '') || notInRule.test(path)) return 'path';
  if (!editsIn) return undefined;
  const [here, folder] = [folderKey(editsIn, platform), folderKey(dir, platform)];
  return here === folder || here.startsWith(`${folder}/`) ? 'holds-work' : undefined;
}

/**
 * Rules that keep a worker from changing the folders it may read besides its working directory: no tool edits a
 * file there (an Edit rule covers every built-in tool that changes files), and none of its commands starts there.
 * A folder that `cannotClose` names gets no rule and stays as it was before these rules: whoever must not hand a
 * worker a folder it could change, as Squad must not for the knowledge repository, asks `cannotClose` first.
 *
 * These rules bind the worker's tools and the commands it writes. A program that an allowed command starts is not
 * bound by them, which is why Squad also compares the knowledge repository before and after a run.
 */
export function readOnlyRules(dirs: readonly string[], editsIn?: string, platform: NodeJS.Platform = process.platform): string[] {
  return [...new Set(dirs)].filter(dir => !cannotClose(dir, editsIn, platform))
    .flatMap(dir => [`Edit(${ruleFolder(dir, platform)}/**)`, ...written(dir, platform).map(text => `Bash(cd *${text}*)`)]);
}

/** A Claude Code model alias (haiku, sonnet, opus) or model id for one task, or nothing when the text is not one. */
export function workerModel(input: unknown): string | undefined {
  const model = typeof input === 'string' ? input.trim() : '';
  return /^[\w.:[\]-]{1,80}$/.test(model) ? model : undefined;
}

/** The effort a task asks for, or nothing when the text is not a level. */
export function workerEffort(input: unknown): WorkerEffort | undefined {
  const effort = typeof input === 'string' ? input.trim().toLowerCase() : '';
  return workerEfforts.find(level => level === effort);
}

const plainCommand = /^[\w./@:+=-]+(?: [\w./@:+=-]+)*$/;
/** A command that runs in a folder of the repository: `cd api && python -m uv run pytest`. */
const folderCommand = /^cd (\S+) && (.+)$/;

/** A folder inside the repository, written with forward slashes: api, packages/web. */
function validFolder(folder: string): boolean {
  return /^[\w.@+-]+(?:\/[\w.@+-]+)*$/.test(folder) && !folder.split('/').some(part => part === '..' || part === '.');
}

/**
 * Why an entry of an allowed-commands setting cannot be used, or nothing when it can. An entry is a command prefix
 * such as `npm test`, `{ "cwd": "api", "command": "uv run pytest" }`, or the same as `cd api && uv run pytest`.
 */
export function commandProblem(entry: unknown): string | undefined {
  if (entry === '*') return undefined;
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const { cwd, command, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length) return `Unknown field ${Object.keys(rest)[0]}: an entry has "command" and optionally "cwd".`;
    if (typeof command !== 'string' || !command.trim()) return 'The entry has no "command".';
    if (cwd !== undefined && typeof cwd !== 'string') return '"cwd" must be a folder name such as "api".';
    const folder = typeof cwd === 'string' ? cwd.trim().replace(/\/+$/, '') : '';
    return folder && folder !== '.' ? commandProblem(`cd ${folder} && ${command.trim()}`) : commandProblem(command.trim());
  }
  if (typeof entry !== 'string') return 'Not a command: write it as text, or as { "cwd": "api", "command": "..." }.';
  if (!entry.trim()) return 'The command is empty.';
  if (entry.length > 160) return 'The command is longer than 160 characters.';
  const folder = folderCommand.exec(entry);
  if (folder) {
    if (!validFolder(folder[1])) return `"${folder[1]}" is not a folder inside the repository: use a relative path with forward slashes and no "..".`;
    if (folderCommand.test(folder[2])) return 'Only one "cd FOLDER &&" can start a command.';
    if (folder[2] === '*') return '"*" allows every command everywhere; it cannot be limited to a folder.';
    return commandProblem(folder[2]);
  }
  if (/^& |\$env:|\$\(|^\$/.test(entry)) return 'PowerShell syntax: workers run commands in bash. Write the program and its arguments, such as python -m uv run pytest.';
  if (/^cd( |$)/.test(entry) || /&&|\|\||[;|&<>]/.test(entry)) {
    return 'Pipes, redirects, and chained commands are not allowed. For a command in a folder, write { "cwd": "api", "command": "..." } or "cd api && ...".';
  }
  if (/\\/.test(entry)) return 'Use forward slashes in paths.';
  if (/["'`]/.test(entry)) return 'Quotes are not allowed: write a path without spaces, or put the program on PATH.';
  if (!plainCommand.test(entry)) return 'Only letters, digits, spaces between words, and . / @ : + = - are allowed.';
  return undefined;
}

/** The text of a usable allowed-commands entry: an object becomes `cd FOLDER && COMMAND`. */
export function commandText(entry: unknown): string | undefined {
  if (commandProblem(entry)) return undefined;
  if (typeof entry === 'string') return entry;
  const { cwd, command } = entry as { cwd?: string; command: string };
  const folder = (cwd ?? '').trim().replace(/\/+$/, '');
  return folder && folder !== '.' ? `cd ${folder} && ${command.trim()}` : command.trim();
}

/** The folder a command runs in, relative to the repository, and the command itself. */
export function splitCommand(command: string): { cwd?: string; command: string } {
  const folder = folderCommand.exec(command);
  return folder ? { cwd: folder[1], command: folder[2] } : { command };
}

/** An entry of an allowed-commands setting that workers do not get. */
export interface DroppedCommand {
  entry: string;
  reason: string;
  /** The setting it is in, such as workerAllowedCommands. */
  setting?: string;
}

/** The usable commands of an allowed-commands setting, and each entry that was left out with the reason. */
export function readCommands(entries: unknown): { commands: string[]; dropped: DroppedCommand[] } {
  const list = Array.isArray(entries) ? entries : [];
  const commands: string[] = [];
  const dropped: DroppedCommand[] = [];
  for (const entry of list) {
    const text = commandText(entry);
    if (text !== undefined) commands.push(text);
    else dropped.push({ entry: (typeof entry === 'string' ? entry : JSON.stringify(entry) ?? String(entry)).slice(0, 200), reason: commandProblem(entry)! });
  }
  return { commands: [...new Set(commands)], dropped };
}

export function validCommand(command: unknown): command is string {
  return typeof command === 'string' && !commandProblem(command);
}

/** The MCP servers a run starts: none for AI gates, which judge the work only from what they are given. */
export function runMcp(mode: WorkerMode, settings: WorkerSettings): WorkerMcp | undefined {
  return mode !== 'gate' && settings.mcp && Object.keys(settings.mcp.servers).length ? settings.mcp : undefined;
}

/** Files a run reads at start: the system text, and the MCP servers when the run has any. */
export interface WorkerFiles {
  system: string;
  mcp?: string;
}

/**
 * Claude Code arguments for one run. The prompt is not among them: it is written to the CLI's standard input, and
 * the system text is read from `files.system`, so neither is ever parsed by a shell. `--strict-mcp-config` always
 * applies, so the user's and the project's own MCP servers are not loaded; only the servers in `files.mcp` start,
 * and only their listed tools are allowed.
 *
 * Every role gets the deny rules: the .env files and the account folders it may not read, the folders of `readDirs`
 * it may read and not change, and git's option to write to a file. Every folder of `readDirs` is passed on, as
 * before these rules; one that no rule can close (`cannotClose`) has none, so a caller that must keep a folder
 * unchanged does not list it then. `cwd` tells which folder a rule must not close for a role that edits files.
 */
export function workerArguments(
  request: Omit<WorkerRequest, 'executable' | 'profile' | 'cwd' | 'signal'> & { profile?: Pick<TerminalProfile, 'configDir'>; cwd?: string }, files: WorkerFiles
): string[] {
  const { role, mode, settings, resume, persist } = request;
  const denied = [
    ...envDenyRules(settings.denyRead ?? []), ...accountDenyRules(request.accounts ?? [], request.profile?.configDir),
    ...readOnlyRules(request.readDirs ?? [], editsFiles(role, mode) ? request.cwd : undefined), gitPrintsOnly
  ];
  const { tools, allowed } = workerTools(role, mode, settings.allowedCommands.filter(validCommand), settings.codegraph);
  const mcp = files.mcp ? runMcp(mode, settings) : undefined;
  if (mcp) allowed.push(...mcp.allowed);
  const args = [
    '-p',
    '--output-format', 'stream-json', '--verbose',
    '--json-schema', JSON.stringify(workerSchema(mode)),
    '--append-system-prompt-file', files.system,
    '--tools', tools.join(','),
    '--permission-mode', 'default',
    '--strict-mcp-config'
  ];
  if (mcp) args.push('--mcp-config', files.mcp!);
  if (allowed.length) args.push('--allowedTools', allowed.join(','));
  for (const dir of request.readDirs ?? []) args.push('--add-dir', dir);
  args.push('--disallowedTools', denied.join(','));
  if (settings.budgetUsd > 0) args.push('--max-budget-usd', String(settings.budgetUsd));
  if (settings.model) args.push('--model', settings.model);
  if (workerEffort(settings.effort)) args.push('--effort', workerEffort(settings.effort)!);
  if (resume) args.push('--resume', resume);
  if (mode !== 'work' && !persist) args.push('--no-session-persistence');
  return args;
}

/** The characters `launch` refuses to hand a `.cmd` install, because cmd.exe would read them. */
export const cmdRefuses = /[%&|<>^\r\n]/;

/**
 * How to start the CLI. On Windows a `.cmd` install only runs through cmd.exe, which reads the whole command line
 * again: `&`, `|`, `<`, `>` and `^` start or redirect commands, `%NAME%` expands, and a line break ends the command.
 * An argument holding any of them is refused rather than handed to cmd.exe.
 */
export function launch(
  executable: string, args: readonly string[], platform: NodeJS.Platform = process.platform, comSpec: string | undefined = process.env.ComSpec,
  product: { name: string; setting: string } = { name: 'Claude Code', setting: 'xdevAi.claudeExecutable' }
): { command: string; args: string[] } {
  if (platform !== 'win32' || !/\.cmd$/i.test(executable)) return { command: executable, args: [...args] };
  const unsafe = [executable, ...args].find(value => cmdRefuses.test(value));
  if (unsafe !== undefined) {
    throw new Error(`${product.name} is installed as a .cmd script, and Windows cannot pass this value to it safely: ${unsafe.slice(0, 80)}. `
      + `Set ${product.setting} to the .exe instead.`);
  }
  // Without "call", cmd.exe drops the first and the last quote of the line when the script's path is quoted,
  // which it is when the path holds a space, and then looks for a program named by the text up to that space.
  return { command: comSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', 'call', executable, ...args] };
}

/**
 * Arguments for an interactive Claude Code terminal that works on one step. The system text is read from
 * `systemFile`. Through cmd.exe (`script`) the task cannot be an argument either, so it joins the file and a
 * fixed sentence starts the session. Returns the arguments and the text to write to `systemFile`.
 *
 * `readDirs` are folders the session may read and not change, with the rules a headless worker gets (`readOnlyRules`
 * and `gitPrintsOnly`). The person can have any role edit, so the rules leave `cwd` open. A folder no rule can close
 * (`cannotClose`) is left out: the session does not get it. In the terminal the person approves commands, and may have
 * allowed some for good, so no command may name such a folder at all: the session reads it with its read tools. With
 * such a folder the permission mode is `default`, whatever the person's settings choose, so that no mode approves
 * commands or edits there without asking. `--add-dir` and `--disallowedTools` take several values each, so they come
 * after the option that takes one and before the option that ends with the task.
 */
export function terminalArguments(
  step: { system: string; prompt: string; cwd?: string; readDirs?: readonly string[] }, systemFile: string, script: boolean
): { args: string[]; system: string } {
  const read = terminalReads(step.readDirs ?? [], step.cwd);
  return script
    ? { args: [...read, '--append-system-prompt-file', systemFile, 'Start the task described in your instructions.'], system: `${step.system}\n\nYour task:\n${step.prompt}` }
    : { args: [...read, '--append-system-prompt-file', systemFile, step.prompt], system: step.system };
}

/**
 * What lets an interactive Claude Code session read `readDirs` and change nothing there: the permission mode, `--add-dir`
 * and the rules, as `terminalArguments` describes. `closedDirs` get the permission mode and the rules without
 * `--add-dir`: folders the session is not given but may know of. Empty when no folder can be closed. Both options that
 * take several values are last, so the next option ends them.
 */
export function terminalReads(readDirs: readonly string[], cwd: string | undefined, closedDirs: readonly string[] = []): string[] {
  const dirs = [...new Set(readDirs)].filter(dir => !cannotClose(dir, cwd));
  const closed = [...new Set([...dirs, ...closedDirs])].filter(dir => !cannotClose(dir, cwd));
  const named = closed.flatMap(dir => written(dir, process.platform).map(text => `Bash(*${text}*)`));
  const rules = [...readOnlyRules(closed, cwd), ...named, gitPrintsOnly];
  return closed.length ? ['--permission-mode', 'default', ...dirs.flatMap(dir => ['--add-dir', dir]), '--disallowedTools', rules.join(',')] : [];
}

/**
 * Arguments that resume a worker's Claude Code session in an interactive terminal, with `readDirs` to read and
 * `closedDirs` closed as a step continued in a terminal gets them (`terminalReads`). No instructions are passed: Claude
 * Code sends again the ones the session started with, and takes no new ones on a resume. Nothing follows the rules, so
 * no task is read as one of them.
 */
export function resumeArguments(sessionId: string, readDirs: readonly string[], cwd: string, closedDirs: readonly string[] = []): string[] {
  return ['--resume', sessionId, ...terminalReads(readDirs, cwd, closedDirs)];
}

export function workerEnvironment(profile: TerminalProfile, base: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  // Windows reads a name without regard to case, so "anthropic_base_url" is the same variable as "ANTHROPIC_BASE_URL"; elsewhere it is another one.
  const drop = (name: string) => {
    for (const key of Object.keys(env)) if (platform === 'win32' ? key.toUpperCase() === name.toUpperCase() : key === name) delete env[key];
  };
  for (const [key, value] of Object.entries(terminalProfileEnv(profile))) {
    drop(key);
    if (value !== null) env[key] = value;
  }
  drop('CLAUDECODE');
  drop('CLAUDE_CODE_ENTRYPOINT');
  return env;
}

function strings(value: unknown, limit: number, count: number): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      .slice(0, count).map(item => item.trim().slice(0, limit))
    : [];
}

interface ResultMessage {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  session_id?: unknown;
  total_cost_usd?: unknown;
  num_turns?: unknown;
  permission_denials?: unknown;
  /** Written for a Codex run, which reports the tokens of its session so far and no cost. */
  tokens?: unknown;
  /** Written by Claude Code: the tokens of this run alone, by kind. */
  usage?: unknown;
}

const tokenCount = (message: ResultMessage) => typeof message.tokens === 'number' && message.tokens > 0 ? Math.round(message.tokens) : 0;

/**
 * The tokens of one Claude Code run: what the model read, with what it read from and wrote to the prompt cache,
 * and what it wrote. Unlike `tokens`, this is not a session's total, so nothing is taken off for a resumed session.
 */
function usedTokens(message: ResultMessage): { usedTokens?: number } {
  const usage = message.usage && typeof message.usage === 'object' ? message.usage as Record<string, unknown> : {};
  const sum = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']
    .reduce((total, key) => total + (typeof usage[key] === 'number' && Number.isFinite(usage[key]) && (usage[key] as number) > 0 ? usage[key] as number : 0), 0);
  return sum > 0 ? { usedTokens: Math.round(sum) } : {};
}

const activityText = 160;

export function shortPath(value: unknown, cwd: string): string {
  if (typeof value !== 'string') return '';
  const path = isAbsolute(value) ? relative(cwd, value) : value;
  // Shown with forward slashes on every platform.
  return (path.startsWith('..') ? value : path.split(sep).join('/') || '.').slice(-activityText);
}

/** Describes one tool call from the stream for the live activity feed. */
export function describeTool(name: unknown, input: unknown, cwd: string): WorkerActivity | undefined {
  if (typeof name !== 'string' || name === 'StructuredOutput') return undefined;
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  switch (name) {
    case 'Read': return { kind: 'read', text: shortPath(args.file_path, cwd) };
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit':
      return { kind: 'edit', text: shortPath(args.file_path ?? args.notebook_path, cwd) };
    case 'Glob': case 'Grep': {
      const pattern = typeof args.pattern === 'string' ? args.pattern : '';
      const where = typeof args.path === 'string' ? ` in ${shortPath(args.path, cwd)}` : '';
      return { kind: 'search', text: `${pattern}${where}`.slice(0, activityText) };
    }
    case 'Bash': {
      const command = typeof args.command === 'string' ? args.command.replace(/\s+/g, ' ').trim() : '';
      return { kind: 'run', text: command.slice(0, activityText) };
    }
    default: {
      const mcp = /^mcp__([^_].*?)__(.+)$/.exec(name);
      return { kind: 'tool', text: (mcp ? `${mcp[1]} · ${mcp[2]}` : name).slice(0, 80) };
    }
  }
}

/**
 * Reads tool calls from one stream-json event. `calls` remembers each call by id so a tool result that
 * failed or was denied can be reported against the call it belongs to.
 */
export function streamActivities(event: unknown, cwd: string, calls = new Map<string, WorkerActivity>()): WorkerActivity[] {
  const message = event as { type?: unknown; message?: { content?: unknown } };
  if (!Array.isArray(message?.message?.content)) return [];
  if (message.type === 'assistant') {
    return message.message.content.flatMap(block => {
      const item = block as { type?: unknown; id?: unknown; name?: unknown; input?: unknown };
      const activity = item?.type === 'tool_use' ? describeTool(item.name, item.input, cwd) : undefined;
      if (activity && typeof item.id === 'string') calls.set(item.id, activity);
      return activity ? [activity] : [];
    });
  }
  if (message.type !== 'user') return [];
  return message.message.content.flatMap(block => {
    const item = block as { type?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown };
    if (item?.type !== 'tool_result' || item.is_error !== true || typeof item.tool_use_id !== 'string') return [];
    const call = calls.get(item.tool_use_id);
    if (!call) return [];
    const detail = typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? '');
    const denied = /permission|not allowed|denied|haven't granted|requires approval/i.test(detail);
    // Only a command starts Git Bash; a file or a search result that quotes the text is not this fault.
    const shell = !denied && call.kind === 'run' && shellCrashed(detail);
    return [{ kind: denied ? 'denied' : 'failed', text: call.text, ...(shell ? { shell: true } : {}) } satisfies WorkerActivity];
  });
}

/**
 * One line for a step some of whose commands did not run because Git Bash could not start; '' when none.
 * `commands` is how many commands the worker tried.
 */
export function shellProblem(crashed: number | undefined, commands: number): string {
  if (!crashed || crashed < 0) return '';
  const tried = Math.max(commands, crashed);
  return `Git Bash could not start for ${crashed} of the worker's ${tried} command${tried === 1 ? '' : 's'}, so ${crashed === 1 ? 'it' : 'they'} did not run.`;
}

function readResult(stdout: string): ResultMessage {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim());
  } catch {
    throw new Error('Claude Code did not return a JSON result. Update Claude Code and try again.');
  }
  if (!value || typeof value !== 'object' || (value as ResultMessage).type !== 'result') {
    throw new Error('Claude Code returned an unexpected result.');
  }
  return value as ResultMessage;
}

function failure(message: ResultMessage): string | undefined {
  if (message.subtype === 'error_max_budget_usd') return 'The worker reached its budget limit. Raise xdevAi.squad.workerBudgetUsd or narrow the task.';
  if (message.subtype === 'error_max_turns') return 'The worker reached its turn limit before finishing.';
  if (message.is_error || message.subtype !== 'success') {
    const detail = typeof message.result === 'string' && message.result.trim() ? message.result.trim().slice(0, 300) : message.subtype;
    return `Claude Code stopped: ${detail ?? 'unknown error'}.`;
  }
  return undefined;
}

function deniedTools(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.flatMap(item => {
    const name = (item as { tool_name?: unknown })?.tool_name;
    const command = (item as { tool_input?: { command?: unknown } })?.tool_input?.command;
    if (typeof name !== 'string') return [];
    return [typeof command === 'string' ? `${name}: ${command.slice(0, 80)}` : name];
  }))].slice(0, 10);
}

/**
 * A commit message as a worker wrote it: control characters other than line breaks and tabs are removed, lines lose
 * trailing spaces, the subject is at most 100 characters and the whole message at most 4000. Undefined when the
 * subject is empty.
 */
export function cleanCommitMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const lines = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .split('\n').map(line => line.trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();
  const subject = (lines.shift() ?? '').trim().slice(0, 100);
  if (!subject) return undefined;
  const body = lines.join('\n').trim();
  return (body ? `${subject}\n\n${body}` : subject).slice(0, 4_000).trimEnd();
}

const trailerLine = /^[A-Za-z][\w-]*: \S/;

/** Trailers such as "Co-Authored-By: Name <mail>" put after a commit message, each once. */
export function withTrailers(message: string, trailers: readonly string[]): string {
  const text = message.trimEnd();
  const present = new Set(text.split('\n').map(line => line.trim().toLowerCase()));
  const added = [...new Set(trailers.map(line => line.trim()).filter(line => trailerLine.test(line)))]
    .filter(line => !present.has(line.toLowerCase()));
  if (!added.length) return text;
  const paragraphs = text.split(/\n\s*\n/);
  const endsInTrailers = paragraphs.length > 1 && paragraphs[paragraphs.length - 1].split('\n').every(line => trailerLine.test(line.trim()));
  return `${text}${endsInTrailers ? '\n' : '\n\n'}${added.join('\n')}`;
}

export function parseWorkerOutput(stdout: string): WorkerResult {
  const message = readResult(stdout);
  const error = failure(message);
  if (error) throw new Error(error);
  const report = (message.structured_output ?? {}) as Record<string, unknown>;
  const status = workerStatuses.find(candidate => candidate === report.status);
  const summary = typeof report.summary === 'string' ? report.summary.trim().slice(0, summaryLimit) : '';
  if (!status || !summary) throw new Error('The worker did not return a structured report.');
  const question = status === 'blocked' && typeof report.question === 'string' ? report.question.trim().slice(0, 1_000) : '';
  const commitMessage = cleanCommitMessage(report.commit_message);
  return {
    status,
    summary,
    ...(question ? { question } : {}),
    filesChanged: strings(report.files_changed, 300, 100),
    tests: typeof report.tests === 'string' ? report.tests.trim().slice(0, 1_000) : '',
    ...(commitMessage ? { commitMessage } : {}),
    memory: strings(report.memory, memoryNoteLimit, 5),
    artifacts: Array.isArray(report.artifacts)
      ? report.artifacts.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item)).slice(0, 3) : [],
    sessionId: typeof message.session_id === 'string' ? message.session_id : undefined,
    costUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : 0,
    tokens: tokenCount(message),
    ...usedTokens(message),
    turns: typeof message.num_turns === 'number' ? message.num_turns : 0,
    denied: deniedTools(message.permission_denials)
  };
}

export function parsePlanOutput(stdout: string): PlanReport & { costUsd: number; tokens: number; usedTokens?: number } {
  const message = readResult(stdout);
  const error = failure(message);
  if (error) throw new Error(error);
  const plan = (message.structured_output ?? {}) as Record<string, unknown>;
  if (typeof plan.reply !== 'string' || !Array.isArray(plan.tasks)) throw new Error('Lead did not return a structured plan.');
  return {
    reply: plan.reply,
    ...(plan.parallel === true ? { parallel: true } : {}),
    tasks: plan.tasks.map(task => ({
      role: typeof task?.role === 'string' ? task.role : '',
      brief: typeof task?.brief === 'string' ? task.brief : '',
      ...(typeof task?.repo === 'string' && task.repo.trim() ? { repo: task.repo.trim() } : {}),
      ...(workerModel(task?.model) ? { model: workerModel(task?.model) } : {}),
      ...(workerEffort(task?.effort) ? { effort: workerEffort(task?.effort) } : {})
    })),
    costUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : 0,
    tokens: tokenCount(message),
    ...usedTokens(message),
    ...(typeof message.session_id === 'string' ? { sessionId: message.session_id } : {})
  };
}

export function parseGateOutput(stdout: string): { verdict: 'pass' | 'changes'; reason: string; costUsd: number; tokens: number; usedTokens?: number } {
  const message = readResult(stdout);
  const error = failure(message);
  if (error) throw new Error(error);
  const gate = (message.structured_output ?? {}) as Record<string, unknown>;
  if ((gate.verdict !== 'pass' && gate.verdict !== 'changes') || typeof gate.reason !== 'string') {
    throw new Error('The reviewer did not return a verdict.');
  }
  return {
    verdict: gate.verdict, reason: gate.reason.trim().slice(0, 1_000),
    costUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : 0, tokens: tokenCount(message), ...usedTokens(message)
  };
}

/** One run of a CLI that reads its input once and prints JSON lines. */
export interface ProcessRun {
  /** The CLI's name, for messages. */
  name: string;
  start: { command: string; args: string[] };
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: string;
  signal?: AbortSignal;
  timeoutMs: number;
  spawn?: Spawn;
  /** What to try when the CLI exits with an error and no answer. */
  hint: string;
  /** Called with each JSON object the CLI prints, and the line it came from. */
  line(event: Record<string, unknown>, text: string): void;
  /** Whether the output holds the answer already; a failing exit code then does not matter. */
  done(): boolean;
  /**
   * Whether the CLI has printed its whole answer and only has to exit. A CLI that then stays open is ended after
   * `exitGraceMs` and its run counts as finished; without this, it is waited for until `timeoutMs`.
   */
  answered?(): boolean;
  /** How long an answered CLI gets to exit by itself; ten seconds when not given. */
  exitGraceMs?: number;
}

/**
 * Starts a CLI, writes `input` to its standard input, and feeds each JSON line it prints to `line`. Rejects when
 * it cannot start, is stopped through `signal`, runs longer than `timeoutMs`, prints too much on one line, or
 * exits with an error before `done`.
 */
export function runProcess(run: ProcessRun): Promise<void> {
  const { name, start, signal } = run;
  return new Promise<void>((resolve, reject) => {
    const child = (run.spawn ?? spawnProcess)(start.command, start.args, { cwd: run.cwd, env: run.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    // A CLI that exits before reading its input closes the pipe; the close handler reports that failure.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(run.input);
    let buffer = '';
    let stderr = '';
    let settled = false;
    let ending: Error | undefined;
    let grace: NodeJS.Timeout | undefined;
    /** Runs once the answer is complete, in case the CLI does not exit. */
    let lingering: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(lingering);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    /**
     * Ends the CLI and, on Windows, every process under it: a CLI installed as a .cmd script runs under cmd.exe,
     * and ending only that shell would leave the CLI working in the worktree.
     */
    const stop = () => {
      if (child.exitCode !== null) return;
      if (process.platform === 'win32' && child.pid) {
        spawnProcess('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true })
          .on('error', () => child.kill('SIGTERM'));
      } else if (!child.killed) child.kill('SIGTERM');
    };
    /** Stops the CLI and reports `error` once it has ended, so nothing still writes to the worktree; after a few seconds at the latest. */
    const end = (error: Error) => {
      if (ending || settled) return;
      ending = error;
      stop();
      if (child.exitCode !== null) finish(error);
      else grace = setTimeout(() => finish(error), stopGraceMs);
    };
    /** Ends a CLI that has answered but stays open, and reports the run as finished once it has ended. */
    const leave = () => {
      if (ending || settled) return;
      stop();
      if (child.exitCode !== null) finish();
      else grace = setTimeout(() => finish(), stopGraceMs);
    };
    const abort = () => end(signal?.reason instanceof Error ? signal.reason : new Error('The worker was stopped.'));
    const timer = setTimeout(() => end(new Error(`The worker did not finish within ${Math.round(run.timeoutMs / 60_000)} minutes.`)), run.timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const line = (text: string) => {
      const trimmed = text.trim();
      if (!trimmed.startsWith('{')) return;
      let event: unknown;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;
      run.line(event as Record<string, unknown>, trimmed);
      const answered = run.answered?.();
      if (!lingering && !settled && answered) lingering = setTimeout(leave, run.exitGraceMs ?? exitGraceMs);
      else if (lingering && answered === false) {
        // The CLI went on working after an answer; wait for the next one.
        clearTimeout(lingering);
        lingering = undefined;
      }
    };
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const text of lines) line(text);
      if (buffer.length > outputLimit) end(new Error('The worker output was too large.'));
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2_000);
    });
    child.on('error', error => finish(new Error(`Could not start ${name}: ${error.message}`)));
    child.on('close', code => {
      line(buffer);
      buffer = '';
      if (ending) return finish(ending);
      if (code === 0 || run.done()) return finish();
      const detail = stderr.trim().split('\n').at(-1)?.slice(0, 300);
      finish(new Error(`${name} exited with code ${code}${detail ? `: ${detail}` : ''}. ${run.hint}`));
    });
  });
}

const isFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * The bash Claude Code starts for a worker's commands on Windows: the one CLAUDE_CODE_GIT_BASH_PATH names, else
 * `bin\bash.exe` of the Git for Windows that `git` belongs to. Undefined on other systems and when no such file is
 * found; a variable that names no file is not replaced by a guess.
 */
export function workerBash(
  env: NodeJS.ProcessEnv, git: () => string = gitProgram, exists: (file: string) => boolean = isFile, platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform !== 'win32') return undefined;
  const named = Object.entries(env).find(([name, value]) => name.toUpperCase() === 'CLAUDE_CODE_GIT_BASH_PATH' && value)?.[1];
  if (named) return exists(named) ? named : undefined;
  let program: string;
  try {
    program = git();
  } catch {
    return undefined;
  }
  // git.exe is in <Git>\cmd or <Git>\bin, or in <Git>\mingw64\bin and its like.
  const folder = win32.dirname(program);
  const beside = win32.join(folder, '..', 'bin', 'bash.exe');
  if (exists(beside)) return beside;
  const above = win32.join(folder, '..', '..', 'bin', 'bash.exe');
  return /^(mingw|clang|ucrt)/i.test(win32.basename(win32.dirname(folder))) && exists(above) ? above : undefined;
}

/** What one start of the worker's bash gave. `crashed`: it ended with the "add_item" fault and ran nothing. */
export interface ShellProbe {
  ok: boolean;
  crashed: boolean;
  code: number | null;
  /** The end of what bash wrote to standard error. */
  stderr: string;
}

/**
 * Starts bash once, as a worker's command would: in `cwd`, with `env`. Resolves with undefined when bash did not
 * start at all, which says nothing about the fault. The process gets no time limit and is never ended from here:
 * Git Bash keeps one table for all its processes, and a bash ended while it sets that table up leaves it stuck for
 * every other one. In the fault, bash ends by itself after about 15 seconds.
 */
export function probeShell(
  bash: string, cwd: string, env: NodeJS.ProcessEnv, spawn: Spawn = spawnProcess, started?: (child: ChildProcess) => void
): Promise<ShellProbe | undefined> {
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = spawn(bash, ['-c', 'echo xdev-shell-ok'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      return resolve(undefined);
    }
    started?.(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('error', () => undefined).setEncoding('utf8').on('data', (chunk: string) => { stdout = (stdout + chunk).slice(-2_000); });
    child.stderr?.on('error', () => undefined).setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2_000); });
    child.on('error', () => resolve(undefined));
    child.on('close', code => resolve({ ok: code === 0 && stdout.includes('xdev-shell-ok'), crashed: shellCrashed(stderr), code, stderr }));
  });
}

/** The parts of the check of a worker's shell; a test supplies its own. */
export interface ShellCheck {
  platform?: NodeJS.Platform;
  /** The bash to probe for a worker with this environment; undefined when there is none to probe. */
  bash?: (env: NodeJS.ProcessEnv) => string | undefined;
  spawn?: Spawn;
  /** Waits between two probes, and rejects when `signal` stops the run. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** How long one probe is waited for. After that it is left running and the worker starts without its answer. */
  patienceMs?: number;
}

/** How often the worker's shell is probed before the step is refused, and the wait between two probes. */
const shellProbes = 4;
const shellProbeWaitMs = 15_000;
/** The fault ends a probe after about 15 seconds. One that takes this long shows something else, which is not looked for here. */
const shellPatienceMs = 60_000;

export const shellStuckMessage = 'Git Bash could not start on this machine (its shared state is stuck: "add_item … errno 1"), so the worker could run no command. '
  + 'Close other Git Bash windows and programs that use it, or wait a few minutes, then run the step again.';

/** Whether a worker was refused because its shell could not start. Starting it again at once would only probe again. */
export function shellStuck(error: unknown): boolean {
  return error instanceof Error && error.message === shellStuckMessage;
}

const stopReason = (signal?: AbortSignal): Error => signal?.reason instanceof Error ? signal.reason : new Error('The worker was stopped.');

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(stopReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
}

/** One probe, waited for until it ends, the run is stopped, or `patienceMs` have passed. The process is left alone in each case. */
function probeOnce(bash: string, cwd: string, env: NodeJS.ProcessEnv, check: ShellCheck, signal?: AbortSignal): Promise<ShellProbe | undefined> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess | undefined;
    const leave = (act: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      act();
    };
    // Not waited for any longer: it must not keep the extension host from closing either.
    const stop = () => leave(() => {
      child?.unref?.();
      reject(stopReason(signal));
    });
    const timer = setTimeout(() => leave(() => {
      child?.unref?.();
      resolve(undefined);
    }), check.patienceMs ?? shellPatienceMs);
    signal?.addEventListener('abort', stop, { once: true });
    void probeShell(bash, cwd, env, check.spawn ?? spawnProcess, made => { child = made; }).then(result => leave(() => resolve(result)));
  });
}

/**
 * Before a work step on Windows: starts the worker's bash where the worker will run, with the worker's environment.
 * Git Bash sometimes cannot start for a while on a machine ("fatal error - add_item … errno 1"); a worker started
 * then can run no command, and still costs its tokens. On that fault the probe is repeated after a wait, and the
 * step is refused when the last probe still shows it. Anything else, such as no bash to probe or a probe that
 * failed in another way, starts the worker as before: the check looks for this one fault only.
 */
async function shellReady(request: WorkerRequest, env: NodeJS.ProcessEnv, check: ShellCheck): Promise<void> {
  if ((check.platform ?? process.platform) !== 'win32' || request.mode !== 'work') return;
  let bash: string | undefined;
  try {
    bash = (check.bash ?? (worker => workerBash(worker)))(env);
  } catch {
    return;
  }
  if (!bash) return;
  for (let probe = 1; ; probe++) {
    request.signal?.throwIfAborted();
    const result = await probeOnce(bash, request.cwd, env, check, request.signal);
    if (!result?.crashed) return;
    if (probe >= shellProbes) throw new Error(shellStuckMessage);
    try {
      request.onActivity?.({ kind: 'tool', text: `Git Bash did not start (add_item). Trying again in ${shellProbeWaitMs / 1_000} seconds: probe ${probe + 1} of ${shellProbes}.` });
    } catch {
      // The activity feed is informational; never let it break the run.
    }
    await (check.wait ?? pause)(shellProbeWaitMs, request.signal);
  }
}

/** How long the check of the setup waits for its one probe; a worker step waits longer (shellPatienceMs) and tries again. */
export const preflightShellPatienceMs = 20_000;

/**
 * One probe of the worker's shell, for the check of the setup: whether Git Bash hit the known fault now. No wait, no
 * second probe. False when there is nothing to probe (not Windows, no bash), when the probe ended in any other way,
 * when it took longer than `preflightShellPatienceMs` (the process is left alone), and when `signal` stopped it.
 */
export async function shellStuckNow(cwd: string, env: NodeJS.ProcessEnv, check: ShellCheck = {}, signal?: AbortSignal): Promise<boolean> {
  if ((check.platform ?? process.platform) !== 'win32') return false;
  try {
    const bash = (check.bash ?? (worker => workerBash(worker)))(env);
    return bash ? Boolean((await probeOnce(bash, cwd, env, { ...check, patienceMs: check.patienceMs ?? preflightShellPatienceMs }, signal))?.crashed) : false;
  } catch {
    return false;
  }
}

/**
 * Runs Claude Code once in print mode under the given terminal profile. Events stream as JSON lines:
 * tool calls feed `onActivity`, and the final result line is returned for the parse functions.
 *
 * Before a work step on Windows the worker's shell is probed (`shellReady`). A caller that gives its own `spawn`
 * gets no probe unless it gives `shell` too, so a stand-in for the CLI never starts the machine's real Git Bash.
 */
export function runClaude(request: WorkerRequest, spawn: Spawn = spawnProcess, shell: ShellCheck | undefined = spawn === spawnProcess ? {} : undefined): Promise<string> {
  const { executable, profile, cwd, settings, signal } = request;
  if (profile.provider !== 'claude') return Promise.reject(new Error('Headless workers need a Claude Code terminal account.'));
  signal?.throwIfAborted();
  // The system text and the server definitions (which may hold tokens) go in private files, and the prompt goes
  // to standard input, so none of them is on the command line.
  const mcp = runMcp(request.mode, settings);
  const folder = mkdtempSync(join(tmpdir(), 'xdev-squad-run-'));
  let result = '';
  const calls = new Map<string, WorkerActivity>();
  // One environment for the probe and for the CLI.
  const env = workerEnvironment(profile, { ...process.env, ...settings.env });
  return Promise.resolve().then(() => shell ? shellReady(request, env, shell) : undefined).then(() => {
    const files: WorkerFiles = { system: join(folder, 'system.md'), ...(mcp ? { mcp: join(folder, 'mcp.json') } : {}) };
    writeFileSync(files.system, request.system, { mode: 0o600 });
    if (files.mcp) writeFileSync(files.mcp, JSON.stringify({ mcpServers: mcp!.servers }), { mode: 0o600 });
    return runProcess({
      name: 'Claude Code', start: launch(executable, workerArguments(request, files)), cwd,
      env, input: request.prompt, signal, timeoutMs: settings.timeoutMs, spawn,
      hint: 'Sign in to the terminal account again if its session expired.',
      line: (event, text) => {
        if (event.type === 'result') result = text;
        else if (request.onActivity) {
          for (const activity of streamActivities(event, cwd, calls)) {
            try {
              request.onActivity(activity);
            } catch {
              // The activity feed is informational; never let it break the run.
            }
          }
        }
      },
      done: () => Boolean(result)
    });
  }).then(() => result).finally(() => rmSync(folder, { recursive: true, force: true }));
}
