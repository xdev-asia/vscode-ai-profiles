import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

/**
 * The team's knowledge repository: one git repository of shared documents that Lead and every worker may read,
 * and whose list of documents the operations web shows. Documents are edited only in git; nothing here writes
 * to the repository except `updateKnowledge`, a fast-forward the user asks for.
 * See docs/specs/2026-12-09-knowledge-repository-design.md.
 */

export type KnowledgeGit = (args: readonly string[], cwd: string) => Promise<string>;

export interface KnowledgeSetting {
  /** A workspace folder by name, or an absolute path. */
  folder: string;
  /** The file an agent reads first; chosen from the defaults when unset. */
  entry?: string;
  /** Globs of the documents that are listed, relative to the repository. Empty when the setting gives `include` without a usable glob: nothing is listed then. */
  include: string[];
}

export interface KnowledgeEntry {
  path: string;
  /** The first heading of the document, or its file name. */
  title: string;
  size: number;
  /** The git blob id: it changes when the content does. */
  hash: string;
  /** The commit that changed the document last, and its date. */
  commit?: string;
  date?: string;
}

export interface KnowledgeIndex {
  /** The address of `origin` without sign-in data, the branch, and the commit the index was read at. */
  remote?: string;
  branch?: string;
  head: string;
  headDate?: string;
  /** The newest commits of the branch, newest first: the server uses them to tell an older clone from a newer one. */
  recent: string[];
  entry?: string;
  /** Documents the include globs matched; `entries` holds at most `knowledgeLimits.entries` of them. */
  total: number;
  entries: KnowledgeEntry[];
}

export interface KnowledgeState {
  head: string;
  branch?: string;
  /** Commits the remote branch has that this clone does not, and the other way round. */
  behind: number;
  ahead: number;
  /** The working tree has changes, so a fast-forward is not offered. */
  dirty: boolean;
  /** False when the remote could not be asked; `behind` is then as of the last fetch. */
  fetched: boolean;
}

export const knowledgeLimits = { entries: 2_000, title: 200, path: 300, include: 20, context: 1_200, recent: 200, folders: 8 };
export const defaultKnowledgeInclude = ['**/*.md'];
export const knowledgeEntryFiles = ['AGENTS.md', 'CLAUDE.md', 'README.md'];

const clean = (value: unknown, max: number) => typeof value === 'string' && value.trim() && value.length <= max && !/[\r\n\u0000]/.test(value) ? value.trim() : undefined;
/** A glob the matcher can read: it knows `**`, `*` and `?`. Braces, brackets and `!` would match nothing without a word. */
const readable = (glob: string) => !/[{}[\]!]/.test(glob);
/** A path inside the repository, with forward slashes: no drive, no leading slash, no `..`. */
const inside = (value: string) => !isAbsolute(value) && !/^[A-Za-z]:/.test(value) && !value.replace(/\\/g, '/').split('/').includes('..');

/** Reads `xdevAi.knowledge.repository`. Undefined when no repository is named or the value is not usable. */
export function readKnowledgeSetting(value: unknown): KnowledgeSetting | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { folder, entry, include } = value as Record<string, unknown>;
  const named = clean(folder, 400);
  if (!named) return undefined;
  const first = clean(entry, knowledgeLimits.path);
  // Only a setting without `include` means the default. One that names patterns of which none is usable lists nothing:
  // a pattern meant to narrow the list must not widen it to every Markdown file.
  const globs = include === undefined ? [...defaultKnowledgeInclude]
    : Array.isArray(include) ? include.map(item => clean(item, knowledgeLimits.path)).filter((item): item is string => Boolean(item) && inside(item!) && readable(item!)).slice(0, knowledgeLimits.include)
      : [];
  return { folder: named, ...(first && inside(first) ? { entry: first.replace(/\\/g, '/') } : {}), include: globs };
}

/** The repository's folder on disk: a workspace folder of that name, else an absolute path that exists. */
export function knowledgeRoot(setting: KnowledgeSetting | undefined, roots: readonly { name: string; path: string }[], exists: (path: string) => boolean = existsSync): string | undefined {
  if (!setting) return undefined;
  const folder = roots.find(root => root.name === setting.folder) ?? roots.find(root => root.name.toLowerCase() === setting.folder.toLowerCase());
  if (folder) return folder.path;
  return isAbsolute(setting.folder) && exists(setting.folder) ? setting.folder : undefined;
}

/** A glob with `**`, `*` and `?` as a pattern over paths with forward slashes. */
export function globPattern(glob: string): RegExp {
  let source = '';
  // `**/**/` says what `**/` says, and each repeat would multiply the ways to try a path that does not match.
  const text = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\*{3,}/g, '**').replace(/(?:\*\*\/)+/g, '**/');
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === '*' && text[at + 1] === '*') {
      // `**/` also matches no folder at all, so `docs/**/*.md` takes `docs/a.md`.
      if (text[at + 2] === '/') {
        source += '(?:.*/)?';
        at += 2;
      } else {
        source += '.*';
        at += 1;
      }
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, process.platform === 'win32' ? 'i' : '');
}

/** The address of a remote as it may be shown and sent: without a user name, a password or a token. */
export function publicRemote(address: string): string | undefined {
  const text = address.trim();
  if (!text) return undefined;
  // `user@host:path`: everything up to the last @ is sign-in data, so the host holds none.
  const scp = /^(?:[^/\s]*@)?([^@:/\s]+):(?!\/)(\S+)$/.exec(text);
  if (scp && !/^[A-Za-z]$/.test(scp[1])) return signedOut(`https://${scp[1]}/${scp[2].replace(/\.git$/, '')}`);
  try {
    const url = new URL(text);
    if (!/^(https?|ssh|git):$/.test(url.protocol)) return undefined;
    return signedOut(`https://${url.hostname}${url.port && url.protocol !== 'ssh:' ? `:${url.port}` : ''}${url.pathname.replace(/\.git$/, '').replace(/\/$/, '')}`);
  } catch {
    return undefined;
  }
}

/** The address when it is an https address that holds no sign-in data; undefined for one that may still hold some. */
function signedOut(address: string): string | undefined {
  if (/[@\s?#]/.test(address)) return undefined;
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? address : undefined;
  } catch {
    return undefined;
  }
}

/** Text of the repository as a title: one line without control characters, at most `knowledgeLimits.title` characters. */
const tidy = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, knowledgeLimits.title).trim();

/** The title of a document that gives no heading: its file name. */
const nameOf = (path: string) => tidy(path.split('/').at(-1) ?? path) || 'Untitled';

/** The first heading of a Markdown text: after a byte order mark and front matter, and not inside fenced code. */
function markdownHeading(text: string): string | undefined {
  const body = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  let fence: string | undefined;
  for (const line of body.split(/\r\n|[\r\n\p{Zl}\p{Zp}]/u)) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      // A block ends at a fence of the same character, at least as long, with nothing after it.
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = undefined;
      continue;
    }
    if (mark) {
      fence = mark[1];
      continue;
    }
    let heading = /^ {0,3}#{1,6}[ \t]+(\S.*)$/.exec(line)?.[1].trimEnd();
    if (!heading) continue;
    // A closing run of `#` belongs to the mark-up when a space stands before it.
    let end = heading.length;
    while (end > 0 && heading[end - 1] === '#') end--;
    if (end < heading.length && (end === 0 || heading[end - 1] === ' ' || heading[end - 1] === '\t')) heading = heading.slice(0, end);
    const title = tidy(heading);
    if (title) return title;
  }
  return undefined;
}

/**
 * The first heading of a Markdown document, read from the start of its file; its file name without one.
 * `committed` is false when the file in the folder is not known to be the one of the commit: it is then not read,
 * so text nobody committed gives no title. A link is not read through either.
 */
async function titleOf(root: string, path: string, committed: boolean): Promise<string> {
  const name = nameOf(path);
  if (!committed || !/\.(?:md|markdown)$/i.test(path)) return name;
  try {
    if (!(await lstat(join(root, path))).isFile()) return name;
    const file = await open(join(root, path), 'r');
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(4_096), 0, 4_096, 0);
      const text = buffer.subarray(0, bytesRead).toString('utf8');
      if (text.includes('\u0000')) return name;
      return markdownHeading(text) ?? name;
    } finally {
      await file.close();
    }
  } catch {
    return name;
  }
}

/** A path as git writes one on every system: no backslash, which Windows reads as a folder, and no `.` or `..` segment. */
const plainPath = (path: string) => !path.includes('\\') && !path.split('/').some(part => part === '.' || part === '..');

const quiet = <T>(task: Promise<T>): Promise<T | undefined> => task.catch(() => undefined);

/**
 * Lists the documents of the repository at its checked-out commit: what git tracks and the include globs match.
 * It reads no content beyond the start of each file, for the title.
 */
export async function knowledgeIndex(root: string, setting: KnowledgeSetting, git: KnowledgeGit): Promise<KnowledgeIndex> {
  const head = (await git(['rev-parse', 'HEAD'], root)).trim();
  const [tree, branch, remote, recent, headDate, log, differs] = await Promise.all([
    git(['-c', 'core.quotepath=off', 'ls-tree', '-r', '-l', '-z', 'HEAD'], root),
    quiet(git(['rev-parse', '--abbrev-ref', 'HEAD'], root)),
    quiet(git(['remote', 'get-url', 'origin'], root)),
    quiet(git(['rev-list', '-n', String(knowledgeLimits.recent), 'HEAD'], root)),
    quiet(git(['log', '-1', '--format=%cI', 'HEAD'], root)),
    // One pass over the history: the first time a path shows is the commit that changed it last.
    quiet(git(['-c', 'core.quotepath=off', 'log', '-n', '3000', '--format=%x01%H%x09%cI', '--name-only', 'HEAD'], root)),
    // The files of the folder that are not as the commit has them: changed, staged, or gone. It writes nothing.
    quiet(git(['--no-optional-locks', 'diff', '--name-only', '--no-renames', '--no-ext-diff', '--ignore-submodules=all', '--relative', '-z', 'HEAD'], root))
  ]);
  const patterns = setting.include.map(globPattern);
  const files: { path: string; size: number; hash: string }[] = [];
  for (const line of tree.split('\0')) {
    // Regular files only: a symbolic link (120000) would be read through to wherever it points, a submodule is no document.
    const match = /^(?:100644|100755) blob ([0-9a-f]+)\s+(\d+)\t(.+)$/s.exec(line);
    if (!match || match[3].length > knowledgeLimits.path || !plainPath(match[3]) || !patterns.some(pattern => pattern.test(match[3]))) continue;
    files.push({ path: match[3], size: Number(match[2]), hash: match[1].slice(0, 16) });
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const last = new Map<string, { commit: string; date: string }>();
  let commit: { commit: string; date: string } | undefined;
  for (const line of (log ?? '').split('\n')) {
    if (line.startsWith('\u0001')) {
      const [id, date] = line.slice(1).split('\t');
      commit = { commit: id.slice(0, 12), date };
    } else if (line && commit && !last.has(line)) last.set(line, commit);
  }
  const listed = files.slice(0, knowledgeLimits.entries);
  // When git could not say what differs, no file counts as committed.
  const changed = differs === undefined ? undefined : new Set(differs.split('\0'));
  const entries: KnowledgeEntry[] = [];
  for (let at = 0; at < listed.length; at += 32) {
    entries.push(...await Promise.all(listed.slice(at, at + 32).map(async file => ({ ...file, title: await titleOf(root, file.path, changed !== undefined && !changed.has(file.path)), ...last.get(file.path) }))));
  }
  const tracked = new Set(tree.split('\0').map(line => line.slice(line.indexOf('\t') + 1)));
  const entry = setting.entry && tracked.has(setting.entry) ? setting.entry : setting.entry ? undefined : knowledgeEntryFiles.find(name => tracked.has(name));
  const named = branch?.trim();
  return {
    ...(remote && publicRemote(remote) ? { remote: publicRemote(remote) } : {}), ...(named && named !== 'HEAD' ? { branch: named.slice(0, 200) } : {}),
    head, ...(headDate?.trim() ? { headDate: headDate.trim() } : {}), recent: (recent ?? head).split('\n').map(item => item.trim()).filter(Boolean),
    ...(entry ? { entry } : {}), total: files.length, entries
  };
}

/** A hash of what the index says, to send it only when it changed. */
export function knowledgeHash(index: KnowledgeIndex): string {
  return createHash('sha256').update(JSON.stringify([index.remote, index.branch, index.head, index.entry, index.entries.map(item => [item.path, item.hash, item.title])])).digest('hex').slice(0, 16);
}

/**
 * What git sees of a folder now, as one short text to compare with a later look: the commit that is checked out, and
 * every file of the folder that is changed, staged, gone or new. Two looks that differ mean that something changed
 * in between; they do not say who changed it. Looking takes no lock and writes nothing.
 *
 * Undefined when the folder is in no git repository or git did not answer: then there is nothing to compare. A file
 * that already had changes and is changed again looks the same, and so does a file git ignores.
 */
export async function knowledgeFingerprint(root: string, git: KnowledgeGit): Promise<string | undefined> {
  try {
    const head = (await git(['--no-optional-locks', 'rev-parse', 'HEAD'], root)).trim();
    const status = await git(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], root);
    return createHash('sha256').update(`${head}\0${status}`).digest('hex');
  } catch {
    return undefined;
  }
}

/** A folder name that may stand in the section: letters, digits, space, dot, dash and underscore, at most 40 characters. */
const plainFolder = /^[\p{L}\p{M}\p{N} ._-]{1,40}$/u;

/**
 * The section Lead and each worker get: where the knowledge is, where to start, and what its top folders hold.
 * It holds no document content, so it stays short however large the repository grows. Folder names and headings
 * are text of the repository in a system prompt: only short, plain names are listed, and the list is what gives
 * way to `knowledgeLimits.context`, never the lines around it.
 */
export function knowledgeContext(root: string, index: KnowledgeIndex): string {
  const folders = new Map<string, { count: number; title?: string }>();
  let rest = 0;
  for (const item of index.entries) {
    const top = item.path.includes('/') ? item.path.slice(0, item.path.indexOf('/')) : '';
    if (!top) continue;
    const folder = folders.get(top) ?? { count: 0 };
    folder.count++;
    rest++;
    if (item.path.toLowerCase() === `${top.toLowerCase()}/readme.md`) folder.title = tidy(item.title).slice(0, 60);
    folders.set(top, folder);
  }
  const section = (parts: string[]) => [
    `Team knowledge (read-only): ${root}`,
    `${index.entry ? `Start with ${index.entry}. ` : ''}It holds ${index.total} document${index.total === 1 ? '' : 's'}${parts.length ? `: ${parts.join(', ')}` : ''}.`,
    'Read what the task needs. Change nothing there.'
  ].join('\n');
  /** The documents of the folders that are not named: too many, too long for the section, or not a plain name. */
  const others = (count: number) => count ? [`other folders (${count})`] : [];
  const named: string[] = [];
  for (const [name, folder] of [...folders].filter(([name]) => plainFolder.test(name)).sort((a, b) => b[1].count - a[1].count).slice(0, knowledgeLimits.folders)) {
    const part = `${name}/ (${folder.count}${folder.title && folder.title.toLowerCase() !== name.toLowerCase() ? `: ${folder.title}` : ''})`;
    if (section([...named, part, ...others(rest - folder.count)]).length > knowledgeLimits.context) continue;
    named.push(part);
    rest -= folder.count;
  }
  return section([...named, ...others(rest)]);
}

/** Whether the clone is behind its remote branch. With `fetch`, asks the remote first; a remote that does not answer is not an error. */
export async function knowledgeState(root: string, git: KnowledgeGit, fetch = true): Promise<KnowledgeState> {
  const head = (await git(['rev-parse', 'HEAD'], root)).trim();
  const branch = (await quiet(git(['rev-parse', '--abbrev-ref', 'HEAD'], root)))?.trim();
  const fetched = fetch ? await git(['fetch', '--quiet', '--no-tags', 'origin'], root).then(() => true, () => false) : false;
  // When git cannot say whether the folder has changes, it counts as changed: nothing is fast-forwarded over work it could not see.
  const status = await quiet(git(['status', '--porcelain', '--untracked-files=no'], root));
  const dirty = status === undefined || Boolean(status.trim());
  const counts = /^(\d+)\s+(\d+)$/.exec((await quiet(git(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], root)))?.trim() ?? '');
  return {
    head, ...(branch && branch !== 'HEAD' ? { branch } : {}), ahead: counts ? Number(counts[1]) : 0, behind: counts ? Number(counts[2]) : 0, dirty, fetched
  };
}

/** Whether **Update** may be offered: the clone is only behind, and nothing of the user's would be touched. */
export const canUpdateKnowledge = (state: KnowledgeState) => state.behind > 0 && state.ahead === 0 && !state.dirty && Boolean(state.branch);

/** What the Overview says about a clone that is not at its remote's commit; undefined when there is nothing to say. */
export function knowledgeNotice(state: KnowledgeState | undefined): string | undefined {
  if (!state?.behind) return undefined;
  const commits = `${state.behind} commit${state.behind === 1 ? '' : 's'}`;
  if (canUpdateKnowledge(state)) return `The knowledge repository is ${commits} behind: run “xDev AI: Update Knowledge Repository”`;
  return `The knowledge repository is ${commits} behind and ${state.dirty ? 'has local changes' : state.ahead ? `${state.ahead} ahead` : 'not on a branch'}: update it by hand`;
}

/**
 * Fast-forwards the clone to its remote branch. It refuses when that would touch the user's work. With `apply` false it
 * asks the remote and refuses alike, and returns the state without moving the clone.
 */
export async function updateKnowledge(root: string, git: KnowledgeGit, apply = true): Promise<KnowledgeState> {
  const state = await knowledgeState(root, git, true);
  if (!state.behind) return state;
  if (!canUpdateKnowledge(state)) throw new Error(state.dirty ? 'The knowledge repository has local changes. Commit or stash them, then update it by hand.' : 'The knowledge repository has commits of its own. Update it by hand.');
  if (!apply) return state;
  await git(['merge', '--ff-only', '@{upstream}'], root);
  // `fetched` stays what this update found: false when the clone moved only to what an earlier fetch had brought.
  return { ...await knowledgeState(root, git, false), fetched: state.fetched };
}
