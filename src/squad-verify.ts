import { readCommands } from './squad-worker';

/** The lists of a setting that maps repositories to command lists: by key, with blank keys and non-lists left out. */
export function repositoryLists(configured: unknown): Record<string, unknown[]> {
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return {};
  return Object.fromEntries(Object.entries(configured as Record<string, unknown>).flatMap(([repo, commands]) =>
    Array.isArray(commands) && repo.trim() ? [[repo.trim().replace(/\/+$/, '') || '.', commands]] : []));
}

/** The list of a repository, by its path in the workspace or by its folder name; '.' (the default) is the first folder. */
export function listFor(lists: Record<string, unknown[]>, repo: string | undefined): unknown[] | undefined {
  const name = repo || '.';
  const last = name.split('/').at(-1)!;
  return Object.hasOwn(lists, name) ? lists[name] : Object.hasOwn(lists, last) ? lists[last] : undefined;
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

const checkLike = /\b(test|lint|build|check|typecheck|tsc|vet)\b/i;

/**
 * The Verify commands of a repository. Its own list replaces the workspace list, and an empty own list means no checks.
 * Without one: the workspace list, else the allowed commands that look like checks. A list that holds anything but
 * strings and { command } objects is not used, as if it was not set. Never "*".
 */
export function verifyFor({ own, workspace, allowed }: VerifyInput): { commands: string[]; source: VerifySource } {
  const usable = (list: unknown[] | undefined): list is unknown[] =>
    Array.isArray(list) && list.every(item => typeof item === 'string' || (item !== null && typeof item === 'object' && !Array.isArray(item)));
  const finish = (commands: readonly string[]) => [...new Set(commands.filter(command => command !== '*'))].slice(0, 12);
  if (usable(own)) return { commands: finish(readCommands(own).commands), source: 'own' };
  const shared = finish(readCommands(workspace).commands);
  if (shared.length) return { commands: shared, source: 'workspace' };
  const fallback = finish(allowed.filter(command => checkLike.test(command)));
  return { commands: fallback, source: fallback.length ? 'allowed' : 'none' };
}
