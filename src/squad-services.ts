import { commandProblem } from './squad-worker';
import { isBlockedName } from './squad-env';

/**
 * A service a project declares for a repository (xdevAi.squad.services): the commands that start what the tests need,
 * such as a database, check that it answers, and stop it, and the variables the workers get to reach it.
 */
export interface ServiceSpec {
  start: string;
  ready?: string;
  stop?: string;
  env: Record<string, string>;
  readySeconds: number;
}

export interface ServiceRead {
  service?: ServiceSpec;
  /** Why the repository's entry cannot be used; its service is then not started at all. */
  problem?: string;
}

export const defaultReadySeconds = 60;
export const maxReadySeconds = 600;
export const readyIntervalMs = 2_000;
const namePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const valueLimit = 2_000;
const nameLimit = 30;
const fields = new Set(['start', 'ready', 'stop', 'env', 'readySeconds']);

/** The first 8 characters of a run's id, in lower case: what `${runId}` stands for. */
export function shortRunId(runId: string): string {
  return runId.slice(0, 8).toLowerCase();
}

/** Replaces `${runId}`, and nothing else, in a command or a value. */
export function expandRunId(text: string, runId: string): string {
  return text.split('${runId}').join(shortRunId(runId));
}

/** Why a variable of a service may not be set, or nothing. */
export function envNameProblem(name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!namePattern.test(name)) return `"${name}" is not a variable name: use letters, digits and "_", not starting with a digit.`;
  if (isBlockedName(name, platform) || (platform === 'win32' ? name.toUpperCase() : name) === 'USERPROFILE') return `"${name}" would change the worker's account, identity or paths, so a service may not set it.`;
  return undefined;
}

/** The entry of a repository in the setting: by its path, or by its folder name. Keys are trimmed, without a trailing "/". */
export function serviceEntry(setting: unknown, repo: string): { key: string; entry: unknown } | undefined {
  if (!setting || typeof setting !== 'object' || Array.isArray(setting)) return undefined;
  const keyed = new Map<string, [string, unknown]>();
  for (const [key, entry] of Object.entries(setting)) {
    const clean = key.trim().replace(/\/+$/, '') || '.';
    if (key.trim()) keyed.set(clean, [clean, entry]);
  }
  const found = keyed.get(repo) ?? keyed.get(repo.split('/').at(-1)!);
  return found && { key: found[0], entry: found[1] };
}

function commandOf(name: string, value: unknown, runId: string): string {
  if (typeof value !== 'string') throw new Error(`"${name}" must be a command written as text.`);
  const command = expandRunId(value, runId).trim();
  if (command === '*') throw new Error(`"${name}" is "*", which is not a command.`);
  const problem = commandProblem(command);
  if (problem) throw new Error(`"${name}" ("${value.slice(0, 80)}"): ${problem}`);
  return command;
}

/**
 * The service of a repository from the setting, with `${runId}` replaced. No entry: an empty result. A malformed
 * entry, a refused variable, or a command the allowed-command rules refuse leaves the whole service unused, with the reason.
 */
export function readService(setting: unknown, repo: string, runId: string): ServiceRead {
  const found = serviceEntry(setting, repo);
  if (!found) return {};
  const label = `xdevAi.squad.services["${found.key}"]`;
  try {
    const { entry } = found;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('The entry must be an object with "start".');
    const record = entry as Record<string, unknown>;
    const unknown = Object.keys(record).find(key => !fields.has(key));
    if (unknown) throw new Error(`Unknown field "${unknown}": an entry has start, ready, stop, env and readySeconds.`);
    if (record.start === undefined) throw new Error('The entry has no "start" command.');
    const start = commandOf('start', record.start, runId);
    const ready = record.ready === undefined ? undefined : commandOf('ready', record.ready, runId);
    const stop = record.stop === undefined ? undefined : commandOf('stop', record.stop, runId);
    let readySeconds = defaultReadySeconds;
    if (record.readySeconds !== undefined) {
      const seconds = record.readySeconds;
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 1 || seconds > maxReadySeconds || Math.abs(seconds * 1000 - Math.round(seconds * 1000)) > 1e-6) {
        throw new Error(`"readySeconds" must be a number of seconds from 1 to ${maxReadySeconds}, in whole milliseconds.`);
      }
      readySeconds = seconds;
    }
    const env: Record<string, string> = {};
    if (record.env !== undefined) {
      if (!record.env || typeof record.env !== 'object' || Array.isArray(record.env)) throw new Error('"env" must be an object of variable names and values.');
      const names = Object.keys(record.env);
      if (names.length > nameLimit) throw new Error(`"env" has more than ${nameLimit} variables.`);
      for (const name of names) {
        const problem = envNameProblem(name);
        if (problem) throw new Error(problem);
        const value = (record.env as Record<string, unknown>)[name];
        if (typeof value !== 'string' || value.length > valueLimit || value.includes('\0')) throw new Error(`The value of "${name}" must be text of at most ${valueLimit} characters.`);
        env[name] = expandRunId(value, runId);
      }
    }
    return { service: { start, ...(ready ? { ready } : {}), ...(stop ? { stop } : {}), env, readySeconds } };
  } catch (error) {
    return { problem: `${label} is not used: ${error instanceof Error ? error.message : 'it cannot be read.'}` };
  }
}

export interface CheckResult {
  code: number | null;
  output: string;
  ms: number;
}

/**
 * Runs the ready command until it exits 0, every `intervalMs`, or until `timeoutMs` have passed. The clock and the
 * wait are injected so that a test needs no real time. A stopped signal ends the wait with its reason.
 */
export async function waitReady(
  /** `remainingMs` is what is left of the time: one try must not run longer than that. */
  check: (remainingMs: number) => Promise<CheckResult>,
  options: { timeoutMs: number; intervalMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal }
): Promise<{ ok: boolean; last: CheckResult; tries: number }> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const interval = options.intervalMs ?? readyIntervalMs;
  const started = now();
  let tries = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const last = await check(Math.max(1, options.timeoutMs - (now() - started)));
    tries++;
    if (last.code === 0) return { ok: true, last, tries };
    // A try that would get less than a second is not started: the failure carries the output of the last real try.
    if (options.timeoutMs - (now() - started) - interval < 1_000) return { ok: false, last, tries };
    await sleep(interval);
  }
}

/** The end of a command's output, for a message. */
export function outputTail(output: string, length = 400): string {
  return output.trim().slice(-length);
}

/**
 * Replaces each value of `env` that is at least 4 characters long by `<NAME>`, the longest first, and only where it is
 * not part of a longer word: no letter, digit or underscore stands directly before or after it.
 */
export function maskValues(text: string, env: Readonly<Record<string, string>> | undefined): string {
  const word = /[A-Za-z0-9_]/;
  const taken: { from: number; to: number; name: string }[] = [];
  for (const [name, value] of Object.entries(env ?? {}).filter(([, value]) => value.length >= 4).sort((a, b) => b[1].length - a[1].length)) {
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
      const to = at + value.length;
      if ((at > 0 && word.test(text[at - 1])) || (to < text.length && word.test(text[to]))) continue;
      if (taken.some(range => at < range.to && to > range.from)) continue;
      taken.push({ from: at, to, name });
    }
  }
  let masked = '';
  let last = 0;
  for (const range of taken.sort((a, b) => a.from - b.from)) {
    masked += `${text.slice(last, range.from)}<${range.name}>`;
    last = range.to;
  }
  return masked + text.slice(last);
}

/** The setting xdevAi.squad.services with the values of every `env` masked and the names kept, for the audit log. */
export function maskServicesSetting(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([repo, entry]) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [repo, entry];
    const { env } = entry as { env?: unknown };
    if (!env || typeof env !== 'object' || Array.isArray(env)) return [repo, entry];
    return [repo, { ...entry, env: Object.fromEntries(Object.keys(env).map(name => [name, `<${name}>`])) }];
  }));
}

/** A signal that ends when `signal` does or after `ms`, and the way to let go of its timer. */
export function limited(signal: AbortSignal, ms: number): { signal: AbortSignal; done(): void } {
  const controller = new AbortController();
  const forward = () => controller.abort(signal.reason);
  if (signal.aborted) forward();
  else signal.addEventListener('abort', forward, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('The time for this command is over.')), ms);
  return { signal: controller.signal, done: () => { clearTimeout(timer); signal.removeEventListener('abort', forward); } };
}

/** The settings whose commands the person must read before they say yes, and what xDev AI does with them. */
export const commandSettings: Readonly<Record<string, string>> = {
  'xdevAi.squad.services': 'xDev AI runs these commands on this computer when a run starts.',
  'xdevAi.sdlc.verifyCommands': 'xDev AI runs these commands on this computer.',
  'xdevAi.sdlc.repositoryVerifyCommands': 'xDev AI runs these commands on this computer.',
  'xdevAi.squad.worktreeSetupCommands': 'xDev AI runs these commands on this computer.',
  'xdevAi.squad.mcpServers': 'xDev AI starts these programs on this computer.'
};

/** One line of text: JSON-quoted, so that a newline cannot draw a block of its own, and cut at 200 characters. */
function quoted(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '(not a command)';
  const text = JSON.stringify(String(value));
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** An entry of a command list as a confirmation shows it: a `{ cwd, command }` entry as "cd cwd && command". */
export function entryText(entry: unknown): unknown {
  if (entry && typeof entry === 'object' && !Array.isArray(entry) && 'command' in entry) {
    const { cwd, command } = entry as { cwd?: unknown; command: unknown };
    return typeof command === 'string' && typeof cwd === 'string' && cwd.trim() && cwd.trim() !== '.' ? `cd ${cwd.trim()} && ${command}` : command;
  }
  return entry;
}

const plainName = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * One line for each command of a setting from `commandSettings`, every command and every repository one line of its own:
 * `"repo" start: "command"` for a service, `"repo": "command"` for a list per repository, and for a service or a server the
 * names of its variables on a line `"repo" env: NAME, NAME` (names only).
 */
export function commandLines(key: string, value: unknown): string[] {
  if (!(key in commandSettings) || !value || typeof value !== 'object') return [];
  const lines: string[] = [];
  const envLine = (repo: string, env: unknown) => {
    if (env && typeof env === 'object' && !Array.isArray(env) && Object.keys(env).length) {
      lines.push(`${quoted(repo)} env: ${Object.keys(env).map(name => plainName.test(name) ? name : quoted(name)).join(', ')}`);
    }
  };
  if (Array.isArray(value)) {
    for (const entry of value) lines.push(quoted(entryText(entry)));
  } else {
    for (const [repo, entry] of Object.entries(value)) {
      const record = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : {};
      if (key === 'xdevAi.squad.services') {
        for (const part of ['start', 'ready', 'stop']) if (record[part] !== undefined) lines.push(`${quoted(repo)} ${part}: ${quoted(record[part])}`);
        envLine(repo, record.env);
      } else if (key === 'xdevAi.squad.mcpServers') {
        if (record.command !== undefined) {
          const args = Array.isArray(record.args) ? record.args.map(arg => String(arg)) : [];
          lines.push(`${quoted(repo)} command: ${typeof record.command === 'string' ? quoted([record.command, ...args].join(' ')) : quoted(record.command)}`);
        }
        envLine(repo, record.env);
      } else for (const item of Array.isArray(entry) ? entry : [entry]) lines.push(`${quoted(repo)}: ${quoted(entryText(item))}`);
    }
  }
  return lines;
}

/** The most command lines, and characters, a confirmation shows; a change with more is not confirmed through MCP. */
export const commandLineLimit = 60;
export const commandTextLimit = 2_500;

/** The part of a confirmation that lists commands and says that they run, and whether it is too long to show whole. */
export function commandBlock(key: string, value: unknown, extra: readonly string[] = []): { text: string; tooMany: boolean } {
  // `extra`: lines shown after the commands and counted with them, such as the folder each entry runs in.
  const lines = [...commandLines(key, value), ...extra];
  if (!lines.length) return { text: '', tooMany: false };
  const text = `${lines.join('\n')}\n\n${commandSettings[key]}\n\n`;
  return { text, tooMany: lines.length > commandLineLimit || text.length > commandTextLimit };
}
