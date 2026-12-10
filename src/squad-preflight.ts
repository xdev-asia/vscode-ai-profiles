import { splitCommand } from './squad-worker';

/**
 * The check of the setup before a plan is approved (and for the workspace without a plan). Plain facts in, findings
 * out; nothing here reads a setting or starts a process. A `stop` finding refuses the approval of a plan, a `warn` one only says.
 */
export interface PreflightFinding {
  level: 'stop' | 'warn';
  code: 'shell' | 'dropped-command' | 'no-verify' | 'same-account' | 'command-not-allowed' | 'service';
  /** One plain sentence a person can act on. */
  text: string;
  repo?: string;
  task?: number;
}

export interface PreflightTask {
  role: string;
  /** The repository the task works in ('.' for the workspace folder); undefined for a task that runs no Claude Code worker. */
  repo?: string;
  /** The account that does the task; undefined when the account pool chooses it, or when it is not known. */
  account?: string;
  /** The brief, when there is one to read. */
  brief?: string;
  /** The task's number in the plan, from 1. */
  task?: number;
}

export interface PreflightRepo {
  /** Allowed-command entries that workers do not get, each with the reason and the setting it is in. */
  dropped?: readonly { entry: string; reason: string; setting?: string }[];
  /** The verify commands of the repository; undefined when they are not known. */
  verify?: readonly string[];
  /** The commands an Implement or Tests worker may run here; '*' allows every command. Undefined when not known. */
  allowed?: readonly string[];
  /** Why the repository's entry of xdevAi.squad.services is not used. */
  service?: string;
}

export interface PreflightInput {
  tasks: readonly PreflightTask[];
  /** True for the workspace without a plan: every repository is checked, and the tasks stand for the roles' accounts. */
  workspace?: boolean;
  repos: Readonly<Record<string, PreflightRepo>>;
  /** The result of the one probe of the worker's shell, when it was made. */
  shell?: { stuck: boolean; repo?: string };
}

/** What the host found out about the setup of some repositories. */
export interface PreflightFacts {
  shell?: { stuck: boolean; repo?: string };
  repos: Record<string, PreflightRepo>;
}

export const shellFindingText = 'Git Bash could not start on this machine (its shared state is stuck: "add_item … errno 1"), so a worker could run no command. '
  + 'Close other Git Bash windows and programs that use it, or wait a few minutes, then approve again.';

/** The first words that make text in backticks look like a command. The first words of the allowed commands come on top. */
const commandWords = ['npm', 'npx', 'pnpm', 'yarn', 'node', 'python', 'pytest', 'go', 'cargo', 'dotnet', 'mvn', 'gradle', 'make', 'docker', 'git'];
/** Claude Code lets a worker run these in every role (see gitRead in squad-worker.ts). */
const alwaysAllowed = ['git status', 'git diff', 'git log', 'git show'];

const firstWord = (text: string) => text.trim().split(/\s+/, 1)[0].toLowerCase();

/** Whether the command is covered by `Bash(<allowed>:*)`: the same words, or the allowed words followed by more. */
function covered(command: string, allowed: readonly string[]): boolean {
  const text = command.trim().replace(/\s+/g, ' ');
  return [...alwaysAllowed, ...allowed.map(entry => splitCommand(entry).command.trim().replace(/\s+/g, ' '))]
    .some(rule => text === rule || text.startsWith(`${rule} `));
}

/** The commands a brief names in backticks, each as the parts a shell would run one after the other, `cd` left out. */
function briefCommands(brief: string, words: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const match of brief.matchAll(/`([^`\n]{1,200})`/g)) {
    for (const part of match[1].split(/\s*(?:&&|\|\||;|\|)\s*/)) {
      const text = part.trim();
      if (!text || /^cd(\s|$)/.test(text)) continue;
      if (words.has(firstWord(text))) found.push(text);
    }
  }
  return [...new Set(found)];
}

const settingName = (setting: string) => setting.startsWith('xdevAi.') ? setting : `xdevAi.squad.${setting}`;

export function preflight(input: PreflightInput): PreflightFinding[] {
  const found: PreflightFinding[] = [];
  const stops: PreflightFinding[] = [];
  const tasks = input.tasks;
  if (input.shell?.stuck) {
    stops.push({ level: 'stop', code: 'shell', text: shellFindingText, ...(input.shell.repo ? { repo: input.shell.repo } : {}) });
  }
  // The repositories the tasks work in; for the workspace, every repository given.
  const used = input.workspace ? Object.keys(input.repos) : [...new Set(tasks.flatMap(task => task.repo ? [task.repo] : []))].filter(repo => Object.hasOwn(input.repos, repo));
  const seen = new Set<string>();
  for (const repo of used) {
    const facts = input.repos[repo];
    for (const item of facts.dropped ?? []) {
      const key = `${item.setting ?? ''}\n${item.entry}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const own = item.setting?.includes('[');
      found.push({
        level: 'warn', code: 'dropped-command', ...(own ? { repo } : {}),
        text: `${item.setting ? `${settingName(item.setting)}: ` : ''}"${item.entry}" is not used: ${item.reason}`
      });
    }
    if (facts.verify && !facts.verify.length) {
      found.push({
        level: 'warn', code: 'no-verify', repo,
        text: 'No verify command, so its runs can never be checked: set xdevAi.sdlc.verifyCommands or xdevAi.sdlc.repositoryVerifyCommands.'
      });
    }
    if (facts.service) found.push({ level: 'warn', code: 'service', repo, text: facts.service });
  }
  const accounts = new Set(tasks.filter(task => task.role === 'Implement' && task.account).map(task => task.account));
  for (const task of tasks) {
    if (task.role === 'Review' && task.account && accounts.has(task.account)) {
      found.push({
        level: 'warn', code: 'same-account', ...(task.task ? { task: task.task } : {}),
        text: 'Review runs on the same account as Implement, so it is not an independent look: give it another account under Roles, or the task an "account".'
      });
    }
  }
  for (const task of tasks) {
    if (!task.brief || !task.repo || (task.role !== 'Implement' && task.role !== 'Tests')) continue;
    const repo = task.repo;
    const allowed = input.repos[repo]?.allowed;
    if (!allowed || allowed.includes('*')) continue;
    const words = new Set([...commandWords, ...allowed.map(entry => firstWord(splitCommand(entry).command))]);
    for (const command of briefCommands(task.brief, words)) {
      if (covered(command, allowed)) continue;
      found.push({
        level: 'warn', code: 'command-not-allowed', repo, ...(task.task ? { task: task.task } : {}),
        text: `The brief asks for \`${command.length > 80 ? `${command.slice(0, 79)}…` : command}\`, which ${task.role} may not run in this repository: add it to xdevAi.squad.workerAllowedCommands or xdevAi.squad.repositoryAllowedCommands.`
      });
    }
  }
  return [...stops, ...found];
}
