import { execFile } from 'node:child_process';
import { access, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

export const codeContextLimit = 6_000;
const exploreTimeoutMs = 20_000;

type Exec = (file: string, args: readonly string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal }) => Promise<string>;

const exec: Exec = (file, args, { cwd, timeoutMs, signal }) => new Promise((resolve, reject) => {
  execFile(file, [...args], {
    cwd, timeout: timeoutMs, killSignal: 'SIGTERM', maxBuffer: 4_000_000, windowsHide: true, signal,
    env: { ...process.env, NO_COLOR: '1' }
  }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** True when the folder holds a CodeGraph index. */
export async function hasCodegraph(folder: string): Promise<boolean> {
  return access(join(folder, '.codegraph')).then(() => true, () => false);
}

/** Keeps the query to plain words so it cannot be read as options. */
export function exploreQuery(request: string): string {
  return request.replace(/[^\p{L}\p{N}_./ -]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/**
 * Asks CodeGraph for the symbols and call paths relevant to a request. Returns undefined when the index
 * is missing, busy, or slow, so planning never waits on it for long.
 */
export async function exploreCode(
  folder: string, request: string, options: { signal?: AbortSignal; timeoutMs?: number; executable?: string; run?: Exec } = {}
): Promise<string | undefined> {
  const query = exploreQuery(request);
  if (!query || !(await hasCodegraph(folder))) return undefined;
  try {
    const output = await (options.run ?? exec)(options.executable ?? 'codegraph', ['explore', '--max-files', '6', '-p', folder, '--', query], {
      cwd: folder, timeoutMs: options.timeoutMs ?? exploreTimeoutMs, signal: options.signal
    });
    // eslint-disable-next-line no-control-regex
    const text = output.replace(/\u001b\[[0-9;]*m/g, '').trim();
    if (!text) return undefined;
    return text.length <= codeContextLimit ? text : `${text.slice(0, codeContextLimit)}\n[Truncated]`;
  } catch {
    options.signal?.throwIfAborted();
    return undefined;
  }
}

const skipped = new Set(['node_modules', 'bin', 'obj', 'dist', 'build', 'out', 'target', 'vendor', 'packages']);

/**
 * Git repositories a run can target: the folder itself when it is a repository, otherwise repositories
 * nested up to `depth` levels below it, as paths relative to the folder.
 */
export async function findRepositories(folder: string, isRepository: (path: string) => Promise<boolean>, depth = 4, limit = 100): Promise<string[]> {
  if (await isRepository(folder)) return ['.'];
  const found: string[] = [];
  const walk = async (path: string, level: number): Promise<void> => {
    if (found.length >= limit || level > depth) return;
    const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
    if (entries.some(entry => entry.name === '.git')) found.push(relative(folder, path).split(sep).join('/'));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || skipped.has(entry.name)) continue;
      await walk(join(path, entry.name), level + 1);
    }
  };
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && !skipped.has(entry.name)) await walk(join(folder, entry.name), 1);
  }
  return found.sort();
}

/** A folder of the VS Code workspace: its name as the workspace shows it, and its path on disk. */
export interface WorkspaceRoot {
  name: string;
  path: string;
}

/** A workspace folder with the first part of its repositories' names; '' for the first folder. */
export interface LabeledRoot extends WorkspaceRoot {
  label: string;
}

/**
 * Gives every workspace folder after the first a label that names its repositories. The first folder keeps the
 * names of a one-folder workspace ('.' and paths below it), so its settings and kept runs stay valid. A label that
 * another folder has, or that is an entry of the first folder (`taken`), gets "~2", "~3": no name means two places.
 */
export function labelRoots(roots: readonly WorkspaceRoot[], taken: (name: string) => boolean = () => false): LabeledRoot[] {
  const used = new Set<string>();
  return roots.map((root, index) => {
    if (!index) return { ...root, label: '' };
    const clean = root.name.replace(/[\\/\u0000-\u001f]+/g, '-').trim().slice(0, 80).trim();
    const base = !clean || /^\.+$/.test(clean) ? 'folder' : clean;
    let label = base;
    for (let count = 2; used.has(label) || taken(label); count++) label = `${base}~${count}`;
    used.add(label);
    return { ...root, label };
  });
}

/**
 * Git repositories a run can target in a workspace: those of the first folder by their names of today, then those
 * of every other folder as "<label>" (the folder is the repository) or "<label>/<path below it>".
 */
export async function workspaceRepositories(
  roots: readonly LabeledRoot[], isRepository: (path: string) => Promise<boolean>, depth = 4, limit = 100
): Promise<string[]> {
  const names: string[] = [];
  for (const root of roots) {
    if (names.length >= limit) break;
    const found = await findRepositories(root.path, isRepository, depth, limit - names.length);
    names.push(...found.map(name => !root.label ? name : name === '.' ? root.label : `${root.label}/${name}`));
  }
  return names;
}

/** The folder on disk of a repository name from workspaceRepositories(); undefined for a name that leaves its folder. */
export function resolveRepository(roots: readonly LabeledRoot[], name: string): string | undefined {
  const first = roots[0];
  const parts = name.replace(/\\/g, '/').split('/').filter(part => part && part !== '.');
  if (!first || isAbsolute(name) || /^[A-Za-z]:/.test(name) || parts.includes('..')) return undefined;
  const other = roots.slice(1).find(root => root.label === parts[0]);
  return other ? join(other.path, ...parts.slice(1)) : join(first.path, ...parts);
}

/**
 * The folder whose CodeGraph index serves a repository: the repository's own folder when it has an index; for a
 * repository inside the first folder also the first folder, as a one-folder workspace always used it. Undefined
 * when there is no index, so a folder without CodeGraph gets none.
 */
export async function codegraphFolder(
  roots: readonly LabeledRoot[], repo: string, has: (folder: string) => Promise<boolean> = hasCodegraph
): Promise<string | undefined> {
  const own = resolveRepository(roots, repo);
  if (!own) return undefined;
  if (await has(own)) return own;
  const first = roots[0];
  const parts = repo.replace(/\\/g, '/').split('/').filter(part => part && part !== '.');
  const inFirst = first && !roots.slice(1).some(root => root.label === parts[0]);
  return inFirst && own !== first.path && await has(first.path) ? first.path : undefined;
}

/** CodeGraph pauses after a timeout, kept per folder so one slow index does not switch it off for the others. */
export class CodegraphPauses {
  private readonly until = new Map<string, number>();
  paused(folder: string, now = Date.now()): boolean {
    return (this.until.get(folder) ?? 0) > now;
  }
  pause(folder: string, ms: number, now = Date.now()): void {
    this.until.set(folder, now + ms);
  }
}

export const codegraphPauseMs = 10 * 60_000;

/**
 * Explores the repositories a plan is about, each in the folder that has its CodeGraph index, one after the other.
 * `totalMs` is shared by all of them. A folder that answers nothing for most of its share is paused alone.
 * One excerpt is returned as it is; several are headed by their repository.
 */
export async function exploreRepositories(
  roots: readonly LabeledRoot[], repositories: readonly string[], request: string,
  options: {
    signal?: AbortSignal; totalMs: number; pauses: CodegraphPauses; now?: () => number;
    explore?: (folder: string, request: string, options: { signal?: AbortSignal; timeoutMs: number }) => Promise<string | undefined>;
    has?: (folder: string) => Promise<boolean>;
  }
): Promise<{ text?: string; slow: { folder: string; ms: number }[] }> {
  const now = options.now ?? Date.now;
  const explore = options.explore ?? ((folder, text, opts) => exploreCode(folder, text, opts));
  const begin = now();
  const done = new Set<string>();
  const parts: { repo: string; text: string }[] = [];
  const slow: { folder: string; ms: number }[] = [];
  for (const repo of repositories) {
    const folder = await codegraphFolder(roots, repo, options.has);
    if (!folder || done.has(folder) || options.pauses.paused(folder, now())) continue;
    done.add(folder);
    const budget = options.totalMs - (now() - begin);
    if (budget <= 0) break;
    const started = now();
    const text = await explore(folder, request, { signal: options.signal, timeoutMs: budget });
    if (text) parts.push({ repo, text });
    // Only a folder that had at least half of the total time to itself is slow; one that got the leftover is not.
    else if (!options.signal?.aborted && budget >= options.totalMs / 2 && now() - started > budget * 0.75) {
      options.pauses.pause(folder, codegraphPauseMs, now());
      slow.push({ folder, ms: budget });
    }
  }
  if (parts.length < 2) return { text: parts[0]?.text, slow };
  // The limit is shared by the parts, their headings included.
  const heads = parts.map(part => `[${part.repo}]\n`);
  const room = Math.floor((codeContextLimit - heads.reduce((sum, head) => sum + head.length, 0) - 2 * (parts.length - 1)) / parts.length);
  const text = parts.map((part, index) => `${heads[index]}${part.text.length > room ? part.text.slice(0, Math.max(0, room)) : part.text}`).join('\n\n');
  return { text, slow };
}

/**
 * The repositories in the order to explore them: those a request names (whole words, any case, by path or by
 * last name) first, then the others in their order. Names order the list; none is left out.
 */
export function namedFirst(repositories: readonly string[], texts: readonly string[]): string[] {
  const text = texts.join('\n').replace(/\\/g, '/');
  const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = (repo: string) => repo !== '.' && [repo, repo.split('/').at(-1)!].some(name =>
    new RegExp(`(^|[^\\w-])${escaped(name)}(?![\\w-])`, 'i').test(text));
  return [...repositories.filter(named), ...repositories.filter(repo => !named(repo))];
}

/** Picks the repository a plan most likely targets from the paths its text mentions. */
export function suggestRepository(repositories: readonly string[], texts: readonly string[]): string | undefined {
  if (repositories.length === 1) return repositories[0];
  const text = texts.join('\n').replace(/\\/g, '/');
  let best: { repo: string; score: number } | undefined;
  for (const repo of repositories) {
    if (repo === '.') continue;
    const name = repo.split('/').at(-1)!;
    const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const score = (text.match(new RegExp(`(^|[^\\w-])${escaped(repo)}(?![\\w-])`, 'g'))?.length ?? 0) * 3
      + (text.match(new RegExp(`(^|[^\\w-])${escaped(name)}(?![\\w-])`, 'g'))?.length ?? 0);
    if (score > 0 && (!best || score > best.score || (score === best.score && repo.length > best.repo.length))) best = { repo, score };
  }
  return best?.repo;
}
