import { readCommands, type DroppedCommand } from './squad-worker';

/** A key of a setting that maps repositories to command lists, as it is read: forward slashes, no slash at the end. */
const repositoryKeyOf = (repo: string) => repo.trim().replace(/\\/g, '/').replace(/\/+$/, '') || '.';

/**
 * The lists of a setting that maps repositories to command lists: by key, with blank keys and non-lists left out.
 * A key is a path with forward slashes ("\" is read as "/"); "." is the first folder, and its own name never matches it.
 */
export function repositoryLists(configured: unknown): Record<string, unknown[]> {
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return {};
  return Object.fromEntries(Object.entries(configured as Record<string, unknown>).flatMap(([repo, commands]) =>
    Array.isArray(commands) && repo.trim() ? [[repositoryKeyOf(repo), commands]] : []));
}

/**
 * Every key of such a setting, read as repositoryLists() reads it, whatever it holds. VS Code joins an object setting
 * of the user and the workspace key by key, so a key of a workspace value replaces the person's list of that key even
 * when it holds no list (null, a string, {}): it decides the repository's list as much as a list would.
 */
export function repositoryKeys(configured: unknown): Record<string, true> {
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return {};
  return Object.fromEntries(Object.keys(configured).filter(repo => repo.trim()).map(repo => [repositoryKeyOf(repo), true]));
}

/** The key of a repository's list: its path in the workspace, else its folder name; '.' (the default) is the first folder. */
export function listKey(lists: Readonly<Record<string, unknown>>, repo: string | undefined): string | undefined {
  const name = (repo || '.').replace(/\\/g, '/');
  const last = name.split('/').at(-1)!;
  return Object.hasOwn(lists, name) ? name : Object.hasOwn(lists, last) ? last : undefined;
}

/** The list of a repository, by its path in the workspace or by its folder name; '.' (the default) is the first folder. */
export function listFor(lists: Record<string, unknown[]>, repo: string | undefined): unknown[] | undefined {
  const key = listKey(lists, repo);
  return key === undefined ? undefined : lists[key];
}

/** True when the repository is in a workspace folder after the first one, by the labels of those folders. */
export function inOtherFolder(repo: string | undefined, otherLabels: readonly string[]): boolean {
  const first = (repo ?? '.').replace(/\\/g, '/').split('/').find(part => part && part !== '.');
  return first !== undefined && otherLabels.includes(first);
}

export type VerifySource = 'own' | 'workspace' | 'allowed' | 'none';

export interface VerifyInput {
  /** The repository's own list in xdevAi.sdlc.repositoryVerifyCommands; undefined when it has none. */
  own?: unknown[];
  /** xdevAi.sdlc.verifyCommands. */
  workspace: unknown;
  /** The commands workers may run in this repository. */
  allowed: readonly string[];
}

export interface VerifyResult {
  commands: string[];
  source: VerifySource;
  /** Entries of an own list that made the whole list unusable, so that it was not used. */
  ignored?: DroppedCommand[];
}

const checkLike = /\b(test|lint|build|check|typecheck|tsc|vet)\b/i;

/**
 * The Verify commands of a repository. Its own list replaces the workspace list, and an empty own list `[]` means no
 * checks. An own list with any entry that is not a usable command (or is "*") is ignored as a whole, as if it was not
 * set, and the entries are returned with their reasons. Without a usable own list: the workspace list, else the allowed
 * commands that look like checks. Never "*".
 */
export function verifyFor({ own, workspace, allowed }: VerifyInput): VerifyResult {
  const finish = (commands: readonly string[]) => [...new Set(commands.filter(command => command !== '*'))].slice(0, 12);
  let ignored: DroppedCommand[] | undefined;
  if (Array.isArray(own)) {
    const read = readCommands(own);
    const star = own.filter(entry => entry === '*').map(entry => ({ entry: entry as string, reason: '"*" is not a check: write the commands.' }));
    const problems = [...read.dropped, ...star];
    if (!problems.length) return { commands: finish(read.commands), source: 'own' };
    ignored = problems;
  }
  const shared = finish(readCommands(workspace).commands);
  const rest = ignored ? { ignored } : {};
  if (shared.length) return { commands: shared, source: 'workspace', ...rest };
  const fallback = finish(allowed.filter(command => checkLike.test(command)));
  return { commands: fallback, source: fallback.length ? 'allowed' : 'none', ...rest };
}

/** The commands workers may run in a repository: the workspace list plus the repository's own list, which adds. */
export function allowedFor(workerAllowed: unknown, repositoryAllowed: unknown, repo: string | undefined): string[] {
  const own = repo ? listFor(repositoryLists(repositoryAllowed), repo) ?? [] : [];
  return [...new Set([...readCommands(workerAllowed).commands, ...readCommands(own).commands])];
}

export interface VerifyPlanInput {
  trusted: boolean;
  /** The labels of the workspace folders after the first. */
  otherLabels: readonly string[];
  /** The repository; undefined and '.' are the first folder. */
  repo?: string;
  /** xdevAi.sdlc.verifyCommands, xdevAi.sdlc.repositoryVerifyCommands. */
  verifyCommands: unknown;
  repositoryVerifyCommands: unknown;
  /** xdevAi.squad.workerAllowedCommands, xdevAi.squad.repositoryAllowedCommands. */
  workerAllowedCommands: unknown;
  repositoryAllowedCommands: unknown;
}

/**
 * What a repository runs as checks, from the settings values. The first folder is read through the key "." for both
 * of its lists. A folder after the first, without an own list and without a workspace list, falls back to its own
 * allowed commands only: the workspace's allowed commands are the first folder's.
 */
export function verifyPlanFor(input: VerifyPlanInput): VerifyResult & { shared: boolean } {
  if (!input.trusted) return { commands: [], source: 'none', shared: false };
  const repo = input.repo || '.';
  const own = listFor(repositoryLists(input.repositoryVerifyCommands), repo);
  const allowed = inOtherFolder(repo, input.otherLabels)
    ? allowedFor([], input.repositoryAllowedCommands, repo)
    : allowedFor(input.workerAllowedCommands, input.repositoryAllowedCommands, repo);
  const plan = verifyFor({ own, workspace: input.verifyCommands, allowed });
  return { ...plan, shared: plan.source === 'workspace' && input.otherLabels.length > 0 };
}
