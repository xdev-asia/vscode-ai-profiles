import { execFile } from 'node:child_process';
import { gitError, gitToStart, retryShell } from './team-git';
import { realpathSync } from 'node:fs';
import { access, lstat, mkdir, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

export interface RunWorktree {
  repo: string;
  path: string;
  branch: string;
  base: string;
  /** The branch the repository's checkout was on when the run started, if any. */
  source?: string;
  /** Paths linked from the main checkout; never staged or committed. */
  linked?: string[];
  /** Set when the configured base branch did not exist and the run started from the remote's default branch. */
  fallbackFrom?: string;
}

export type MergeRequestMode = 'auto' | 'gitlab' | 'push';

export interface RemoteInfo {
  name: string;
  /** The remote URL without any user name or password. */
  url: string;
  host: 'gitlab' | 'github' | 'other';
}

export interface PushResult {
  remote: string;
  target: string;
  /** The merge request or pull request link the remote printed, if any. */
  url?: string;
  mergeRequest: boolean;
}

export interface WorktreeChanges {
  commit?: string;
  stat: string;
  files: number;
}

export interface FileChange {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  added: number;
  removed: number;
  binary: boolean;
  patch: string;
}

export interface LeftoverWorktree {
  repo: string;
  path: string;
  branch: string;
  merged: boolean;
  /** Last commit time on the branch, in milliseconds. */
  changed: number;
}

export type Git = (args: readonly string[], cwd: string) => Promise<string>;
/** Runs git and returns stdout and stderr together, for commands such as push that report on stderr. */
export type GitAll = (args: readonly string[], cwd: string) => Promise<string>;

const patchLimit = 12_000;
const changeLimit = 60;

/** Splits a unified diff into one entry per file. */
export function parseDiff(diff: string): FileChange[] {
  const files: FileChange[] = [];
  for (const chunk of diff.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith('diff --git ')) continue;
    const lines = chunk.split('\n');
    const target = lines.find(line => line.startsWith('+++ b/'))?.slice(6)
      ?? lines.find(line => line.startsWith('rename to '))?.slice(10)
      ?? lines.find(line => line.startsWith('--- a/'))?.slice(6)
      ?? /^diff --git a\/.+ b\/(.+)$/.exec(lines[0])?.[1] ?? '';
    const status = lines.some(line => line.startsWith('new file mode')) ? 'added'
      : lines.some(line => line.startsWith('deleted file mode')) ? 'deleted'
        : lines.some(line => line.startsWith('rename from')) ? 'renamed' : 'modified';
    let added = 0;
    let removed = 0;
    const start = lines.findIndex(line => line.startsWith('@@'));
    for (const line of start < 0 ? [] : lines.slice(start)) {
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
    }
    const body = start < 0 ? '' : lines.slice(start).join('\n').trimEnd();
    files.push({
      path: target, status, added, removed, binary: lines.some(line => /^Binary files /.test(line)),
      patch: body.length <= patchLimit ? body : `${body.slice(0, patchLimit)}\n[Truncated]`
    });
    if (files.length >= changeLimit) break;
  }
  return files;
}

export const git: Git = (args, cwd) => retryShell(() => new Promise((resolve, reject) => {
  execFile(gitToStart(), [...args], { cwd, maxBuffer: 8_000_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    (error, stdout, stderr) => {
      if (error) reject(gitError(stderr.trim().split('\n').at(-1) || error.message, stderr));
      else resolve(stdout);
    });
}));

export const gitAll: GitAll = (args, cwd) => retryShell(() => new Promise((resolve, reject) => {
  execFile(gitToStart(), [...args], { cwd, maxBuffer: 8_000_000, windowsHide: true, timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    (error, stdout, stderr) => {
      if (error) reject(gitError(stderr.trim().split('\n').filter(line => !/^remote:\s*$/.test(line)).slice(-3).join('\n') || error.message, stderr));
      else resolve(`${stdout}\n${stderr}`);
    });
}));

/** Removes credentials from a remote URL so it can be shown. */
export function safeRemoteUrl(url: string): string {
  return url.trim().replace(/^([a-z][\w+.-]*:\/\/)[^@/]*@/i, '$1');
}

/** The merge request or pull request link in git push output, preferring an existing request over a "new" link. */
export function mergeRequestUrl(output: string): string | undefined {
  const links = [...output.matchAll(/https?:\/\/[^\s'"<>]+/g)].map(match => match[0].replace(/[.,;)]+$/, ''));
  const requests = links.filter(link => /\/(merge_requests|pull)(\/|$)|\/compare\//.test(link));
  return requests.find(link => /\/(merge_requests|pull)\/\d+/.test(link)) ?? requests[0];
}

/**
 * A path as one key, so the same folder compares equal however it is written. git prints the real path with
 * forward slashes: C:/Users/someone/x where Node may hold C:\Users\SOMEON~1\x, or /private/tmp/x for /tmp/x.
 */
export function pathKey(path: string, platform: NodeJS.Platform = process.platform): string {
  let full = resolve(path);
  try {
    full = realpathSync.native(full);
  } catch {
    // The folder is gone; compare the path as written.
  }
  return platform === 'win32' ? full.toLowerCase() : full;
}

/** A branch name safe to pass to git as a value. */
/** Whether a file looks binary: a zero byte in its first 8,000 bytes, which is how git decides too. */
async function binary(file: string): Promise<boolean> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return false;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8_000), 0, 8_000, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

export function validBranch(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 200 && /^[\w./-]+$/.test(name) && !name.startsWith('-') && !name.includes('..') && !name.endsWith('/') && !name.endsWith('.lock');
}

/**
 * Each approved Squad run works in its own git worktree on a new local branch, so headless workers
 * never touch the user's checkout. Nothing is pushed; merging stays with the user.
 */
export class Worktrees {
  constructor(private readonly root: string, private readonly run: Git = git, private readonly runAll: GitAll = gitAll) {}

  async repository(folder: string): Promise<string> {
    try {
      return (await this.run(['rev-parse', '--show-toplevel'], folder)).trim();
    } catch {
      throw new Error('Headless workers need a git repository. Open a folder that is a git repository.');
    }
  }

  /**
   * Creates the run's worktree from `start` (for example `origin/dev`, fetched first) or from HEAD.
   * A run across several repositories passes a label so each gets its own folder.
   */
  async create(folder: string, id: string, label?: string, start?: string): Promise<RunWorktree> {
    const repo = await this.repository(folder);
    let base: string;
    let source: string;
    let fallback: string | undefined;
    if (start) {
      if (!validBranch(start)) throw new Error(`"${start}" is not a valid base branch. Check xdevAi.squad.baseBranch.`);
      const remotes = (await this.run(['remote'], repo).catch(() => '')).split('\n').map(name => name.trim()).filter(Boolean);
      const remote = remotes.find(name => start.startsWith(`${name}/`));
      // Fetch so the run starts from the remote branch as it is now; work offline from the last fetch if this fails.
      if (remote) await this.runAll(['fetch', '-q', remote, start.slice(remote.length + 1)], repo).catch(() => undefined);
      let from = start;
      let found = (await this.run(['rev-parse', '--verify', `${start}^{commit}`], repo).catch(() => '')).trim();
      if (!found && remote) {
        // A workspace often mixes repositories whose main line differs (dev here, main there): fall back to the
        // remote's default branch instead of failing, and say so.
        const head = (await this.run(['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`], repo).catch(() => '')).trim();
        found = head ? (await this.run(['rev-parse', '--verify', `${head}^{commit}`], repo).catch(() => '')).trim() : '';
        if (found) from = head;
      }
      if (!found) throw new Error(`The base branch ${start} does not exist in ${repo}. Check xdevAi.squad.baseBranch.`);
      base = found;
      source = remote ? from.slice(remote.length + 1) : from;
      if (from !== start) fallback = start;
    } else {
      base = (await this.run(['rev-parse', 'HEAD'], repo).catch(() => {
        throw new Error('The repository has no commits yet. Make a first commit before running workers.');
      })).trim();
      source = (await this.run(['rev-parse', '--abbrev-ref', 'HEAD'], repo).catch(() => '')).trim();
    }
    const name = id.slice(0, 8);
    const branch = `xdev/squad/${name}`;
    const path = label ? join(this.root, name, label.replace(/[^\w.-]+/g, '-').slice(0, 60)) : join(this.root, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await this.run(['worktree', 'add', '-b', branch, path, base], repo);
    return { repo, path, branch, base, ...(source && source !== 'HEAD' ? { source } : {}), ...(fallback ? { fallbackFrom: fallback } : {}) };
  }

  /**
   * Makes a fresh worktree usable for builds and tests: initializes submodules and links folders such as
   * node_modules from the main checkout, which a new checkout lacks. Returns notes for anything that failed.
   */
  async setup(worktree: RunWorktree, links: readonly string[]): Promise<{ notes: string[]; linked: string[] }> {
    const notes: string[] = [];
    const linked: string[] = [];
    const modules = await access(join(worktree.path, '.gitmodules')).then(() => true, () => false);
    if (modules) {
      await this.runAll(['submodule', 'update', '--init', '--recursive', '--quiet'], worktree.path)
        .catch((error: Error) => notes.push(`Submodules were not initialized: ${error.message}`));
    }
    for (const link of links) {
      const relative = normalize(link.trim()).replace(/[\\/]+$/, '');
      if (!relative || relative === '.' || isAbsolute(relative) || relative.split(sep).includes('..')) continue;
      const source = join(worktree.repo, relative);
      const target = join(worktree.path, relative);
      if (!(await access(source).then(() => true, () => false))) continue;
      if (await lstat(target).then(() => true, () => false)) continue;
      try {
        await mkdir(dirname(target), { recursive: true });
        await symlink(source, target, process.platform === 'win32' ? 'junction' : undefined);
        linked.push(relative.split(sep).join('/'));
      } catch (error) {
        notes.push(`Could not link ${relative}: ${error instanceof Error ? error.message : 'unknown error'}`);
      }
    }
    return { notes, linked };
  }

  /** The remote a run's branch is pushed to: origin, or the only remote. */
  async remote(worktree: Pick<RunWorktree, 'repo'>): Promise<RemoteInfo> {
    const names = (await this.run(['remote'], worktree.repo)).split('\n').map(name => name.trim()).filter(Boolean);
    const name = names.includes('origin') ? 'origin' : names[0];
    if (!name) throw new Error('This repository has no git remote to push to.');
    const url = safeRemoteUrl(await this.run(['remote', 'get-url', name], worktree.repo));
    return { name, url, host: /gitlab/i.test(url) ? 'gitlab' : /github\.com/i.test(url) ? 'github' : 'other' };
  }

  /** The branch a merge request should target by default: the remote's default branch, else the run's source branch. */
  async defaultTarget(worktree: RunWorktree, remote: string): Promise<string> {
    const head = (await this.run(['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`], worktree.repo).catch(() => '')).trim();
    const fromRemote = head.startsWith(`${remote}/`) ? head.slice(remote.length + 1) : '';
    return fromRemote || worktree.source || 'main';
  }

  /** Whether the remote branch is known locally (after a fetch). */
  async hasRemoteBranch(repo: string, remote: string, branch: string): Promise<boolean> {
    if (!validBranch(branch)) return false;
    return this.run(['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${branch}`], repo).then(() => true, () => false);
  }

  /** Commits on the run's branch that the remote target branch does not have yet, when the remote branch is known locally. */
  async ahead(worktree: RunWorktree, remote: string, target: string): Promise<number | undefined> {
    const count = await this.run(['rev-list', '--count', `refs/remotes/${remote}/${target}..${worktree.branch}`], worktree.repo).catch(() => '');
    return count.trim() ? Number(count.trim()) : undefined;
  }

  /**
   * Pushes the run's branch. On GitLab, push options ask the server to open (or update) a merge request into
   * `target`, so no API token is needed; other hosts print a link to open a pull request.
   */
  async push(worktree: RunWorktree, options: { target: string; title: string; mode: MergeRequestMode }): Promise<PushResult> {
    if (!validBranch(options.target)) throw new Error('Enter a valid target branch.');
    const remote = await this.remote(worktree);
    const mergeRequest = options.mode === 'gitlab' || (options.mode === 'auto' && remote.host === 'gitlab');
    const title = options.title.replace(/\s+/g, ' ').trim().slice(0, 120) || 'xDev Squad changes';
    const pushOptions = mergeRequest ? [
      '-o', 'merge_request.create', '-o', `merge_request.target=${options.target}`, '-o', `merge_request.title=${title}`,
      '-o', 'merge_request.remove_source_branch'
    ] : [];
    const output = await this.runAll(['push', '-u', ...pushOptions, remote.name, `${worktree.branch}:refs/heads/${worktree.branch}`], worktree.path);
    return { remote: remote.name, target: options.target, url: mergeRequestUrl(output), mergeRequest };
  }

  /** Fetches one branch from the remote. False when the remote has no such branch. */
  async fetchBranch(repo: string, remote: string, branch: string): Promise<boolean> {
    if (!validBranch(branch)) return false;
    return this.runAll(['fetch', '-q', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], repo).then(() => true, () => false);
  }

  /** Whether a commit is on the fetched remote branch (merged with a merge commit or fast-forward; not after a squash). */
  async contains(repo: string, remote: string, branch: string, commit: string): Promise<boolean> {
    return this.run(['merge-base', '--is-ancestor', commit, `refs/remotes/${remote}/${branch}`], repo).then(() => true, () => false);
  }

  /** Commits on remote/from that remote/to does not have: what a deploy would bring. */
  async behind(repo: string, remote: string, from: string, to: string): Promise<number | undefined> {
    const count = await this.run(['rev-list', '--count', `refs/remotes/${remote}/${to}..refs/remotes/${remote}/${from}`], repo).catch(() => '');
    return count.trim() ? Number(count.trim()) : undefined;
  }

  /**
   * Asks for a deploy: pushes the fetched remote/from to a new branch and, on GitLab, opens a merge request from it
   * into `to` with push options. Nothing is merged; merging the request starts the deploy pipeline.
   */
  async deploy(repo: string, options: { from: string; to: string; branch: string; title: string; mode: MergeRequestMode }): Promise<PushResult> {
    if (![options.from, options.to, options.branch].every(validBranch)) throw new Error('Enter valid branch names for the deploy.');
    const remote = await this.remote({ repo });
    const mergeRequest = options.mode === 'gitlab' || (options.mode === 'auto' && remote.host === 'gitlab');
    if (!mergeRequest) throw new Error('Deploy merge requests need a GitLab remote (xdevAi.squad.mergeRequests).');
    const title = options.title.replace(/\s+/g, ' ').trim().slice(0, 120) || `Deploy ${options.from} to ${options.to}`;
    const output = await this.runAll(['push', '-o', 'merge_request.create', '-o', `merge_request.target=${options.to}`, '-o', `merge_request.title=${title}`,
      '-o', 'merge_request.remove_source_branch', remote.name, `refs/remotes/${remote.name}/${options.from}:refs/heads/${options.branch}`], repo);
    return { remote: remote.name, target: options.to, url: mergeRequestUrl(output), mergeRequest };
  }

  /** Commits whatever the workers left in the worktree to its branch, locally. */
  async commit(worktree: RunWorktree, message: string): Promise<WorktreeChanges> {
    await this.stageAll(worktree);
    const staged = (await this.run(['diff', '--cached', '--name-only'], worktree.path)).split('\n').filter(Boolean);
    if (staged.length) {
      const email = (await this.run(['config', 'user.email'], worktree.path).catch(() => '')).trim();
      const identity = email ? [] : ['-c', 'user.name=xDev Squad', '-c', 'user.email=squad@xdev.invalid'];
      await this.run([...identity, 'commit', '--no-verify', '-q', '-m', message.slice(0, 8_000)], worktree.path);
    }
    const stat = (await this.run(['diff', '--stat', worktree.base, 'HEAD'], worktree.path)).trim();
    const files = (await this.run(['diff', '--name-only', worktree.base, 'HEAD'], worktree.path)).split('\n').filter(Boolean).length;
    const head = (await this.run(['rev-parse', 'HEAD'], worktree.path)).trim();
    return { commit: head === worktree.base ? undefined : head, stat: stat.slice(-4_000), files };
  }

  /** Stages everything so new files show up, then lists the run's changes against its base commit. */
  async changes(worktree: RunWorktree): Promise<FileChange[]> {
    if (!(await this.merging(worktree))) await this.stageAll(worktree);
    return parseDiff(await this.run(['diff', '--cached', '--no-renames', '--no-color', worktree.base], worktree.path));
  }

  async changedFiles(worktree: RunWorktree): Promise<string[]> {
    if (!(await this.merging(worktree))) await this.stageAll(worktree);
    return (await this.run(['diff', '--cached', '--no-renames', '--name-only', worktree.base], worktree.path)).split('\n').filter(Boolean).slice(0, 200);
  }

  /**
   * Stages every change in a worktree except the folders linked from the main checkout. A linked folder that
   * git already ignores is left out of the command: git skips it anyway, and refuses a command that names an
   * ignored path. That is the usual case on Windows, where a linked node_modules is a folder that
   * "node_modules/" in .gitignore matches.
   */
  private async stageAll(worktree: Pick<RunWorktree, 'path' | 'linked'>): Promise<void> {
    const excluded: string[] = [];
    for (const path of worktree.linked ?? []) {
      const ignored = await this.run(['check-ignore', '-q', '--', path], worktree.path).then(() => true, () => false);
      if (!ignored) excluded.push(`:(exclude)${path}`);
    }
    await this.run(['add', '-A', '--', '.', ...excluded], worktree.path);
  }

  /**
   * Merges a local branch into a worktree, as its own merge commit. When the two conflict, the merge is undone
   * and the conflicting files are returned, so the worktree stays as it was.
   */
  async mergeBranch(worktree: Pick<RunWorktree, 'path'>, branch: string, message: string): Promise<{ merged: boolean; conflicts: string[] }> {
    if (!validBranch(branch)) throw new Error(`"${branch}" is not a valid branch name.`);
    const email = (await this.run(['config', 'user.email'], worktree.path).catch(() => '')).trim();
    const identity = email ? [] : ['-c', 'user.name=xDev Squad', '-c', 'user.email=squad@xdev.invalid'];
    try {
      await this.run([...identity, 'merge', '--no-ff', '--no-edit', '--no-verify', '-q', '-m', message.slice(0, 200), branch], worktree.path);
      return { merged: true, conflicts: [] };
    } catch (error) {
      const conflicts = (await this.run(['diff', '--name-only', '-z', '--diff-filter=U'], worktree.path).catch(() => '')).split('\0').filter(Boolean);
      await this.run(['merge', '--abort'], worktree.path).catch(() => undefined);
      if (!conflicts.length) throw error;
      return { merged: false, conflicts: conflicts.slice(0, 50) };
    }
  }

  /** Whether a branch is already part of what the worktree has checked out. */
  async mergedInto(worktree: Pick<RunWorktree, 'path'>, branch: string): Promise<boolean> {
    if (!validBranch(branch)) return false;
    return this.run(['merge-base', '--is-ancestor', branch, 'HEAD'], worktree.path).then(() => true, () => false);
  }

  /**
   * Starts merging a local branch into a worktree for a worker to finish. A merge that an interrupted step left
   * behind is undone first, and what earlier steps left uncommitted becomes its own commit, so undoing this merge
   * loses nothing. Returns `before`, the commit the worktree goes back to, and the files that conflict; none when
   * the merge was committed without a conflict. A conflict that editing text cannot settle, such as a file one
   * side deleted or a binary file, undoes the merge and is an error.
   *
   * While the merge is the step's, the commit before it is kept in a file in the worktree's git folder. That file
   * is how `abortMerge` tells this merge from one the user opened by hand.
   */
  async startMerge(worktree: RunWorktree, branch: string, message: string, keepMessage: string): Promise<{ before: string; conflicts: string[] }> {
    if (!validBranch(branch)) throw new Error(`"${branch}" is not a valid branch name.`);
    await this.abortMerge(worktree);
    await this.commit(worktree, keepMessage);
    const before = (await this.run(['rev-parse', 'HEAD'], worktree.path)).trim();
    const marker = await this.mergeMarker(worktree);
    await writeFile(marker, before);
    try {
      await this.run([...await this.identity(worktree), 'merge', '--no-ff', '--no-edit', '--no-verify', '-q', '-m', message.slice(0, 200), branch], worktree.path);
      await rm(marker, { force: true });
      return { before, conflicts: [] };
    } catch (error) {
      const unmerged = await this.unmerged(worktree).catch(() => []);
      let problem = unmerged.find(entry => entry.code !== 'UU' && entry.code !== 'AA');
      let reason = 'was deleted or renamed by one of the two changes';
      if (!problem) {
        for (const entry of unmerged) {
          if (!(await binary(join(worktree.path, entry.path)))) continue;
          problem = entry;
          reason = 'is a binary file';
          break;
        }
      }
      if (!unmerged.length || problem) {
        await this.abortMerge(worktree);
        if (!problem) throw error;
        throw new Error(`A worker cannot resolve this merge: ${problem.path} ${reason}. Merge ${branch} by hand in the worktree, or ask for the change again with Request changes.`);
      }
      return { before, conflicts: unmerged.map(entry => entry.path) };
    }
  }

  /**
   * Commits the merge that `startMerge` left open, once none of its conflicting files still holds a conflict
   * marker. Returns the files that still do; the merge then stays as it is, for `abortMerge`. A worker that
   * committed the merge itself is held to the same check.
   */
  async finishMerge(worktree: RunWorktree, merge: { branch: string; conflicts: readonly string[] }): Promise<string[]> {
    const marker = await this.mergeMarker(worktree);
    const open = await this.merging(worktree);
    if (!open && !(await this.mergedInto(worktree, merge.branch))) {
      throw new Error('The merge is no longer open in this worktree; it was ended from outside the step.');
    }
    const remaining: string[] = [];
    for (const file of merge.conflicts) {
      const content = await readFile(join(worktree.path, file), 'utf8').catch(() => '');
      if (/^(?:<{7}|>{7})(?: |\r?$)/m.test(content)) remaining.push(file);
    }
    if (remaining.length) return remaining;
    if (open) {
      await this.stageAll(worktree);
      await this.run([...await this.identity(worktree), 'commit', '--no-edit', '--cleanup=strip', '--no-verify', '-q'], worktree.path);
    }
    await rm(marker, { force: true });
    return [];
  }

  /**
   * Undoes the merge a step opened with `startMerge`, in whatever state it is: the worktree goes back to the
   * commit before the merge, and files created since are removed. Everything older is in that commit, so nothing
   * else is lost. Does nothing, and returns false, when no step has a merge open here; a merge the user opened by
   * hand is not touched.
   */
  async abortMerge(worktree: Pick<RunWorktree, 'path' | 'linked'>): Promise<boolean> {
    const marker = await this.mergeMarker(worktree);
    const before = (await readFile(marker, 'utf8').catch(() => '')).trim();
    if (!/^[0-9a-f]{40,64}$/.test(before)) return false;
    if (await this.merging(worktree)) await this.run(['merge', '--abort'], worktree.path).catch(() => undefined);
    await this.run(['reset', '--hard', '-q', before], worktree.path);
    // Files the worker created are not part of any commit. Ignored files and linked folders are not listed.
    const excluded = (worktree.linked ?? []).map(path => `:(exclude)${path}`);
    const created = (await this.run(['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ...excluded], worktree.path)).split('\0').filter(Boolean);
    for (const file of created) await rm(join(worktree.path, file), { force: true }).catch(() => undefined);
    await rm(marker, { force: true });
    return true;
  }

  private merging(worktree: Pick<RunWorktree, 'path'>): Promise<boolean> {
    return this.run(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], worktree.path).then(() => true, () => false);
  }

  /** Where the commit before a step's open merge is kept: in the git folder of the worktree, outside the checkout. */
  private async mergeMarker(worktree: Pick<RunWorktree, 'path'>): Promise<string> {
    return join((await this.run(['rev-parse', '--absolute-git-dir'], worktree.path)).trim(), 'XDEV_SQUAD_MERGE');
  }

  /** The files of an open merge that are not merged yet, each with git's two-letter state (UU, AA, DU, …). */
  private async unmerged(worktree: Pick<RunWorktree, 'path'>): Promise<{ code: string; path: string }[]> {
    const fields = (await this.run(['status', '--porcelain', '-z'], worktree.path)).split('\0');
    const entries: { code: string; path: string }[] = [];
    for (let index = 0; index < fields.length; index++) {
      const field = fields[index];
      if (field.length < 4) continue;
      const code = field.slice(0, 2);
      // A rename or copy is followed by the name it came from.
      if (code[0] === 'R' || code[0] === 'C') index++;
      if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(code)) entries.push({ code, path: field.slice(3) });
    }
    return entries;
  }

  /** A committer for a repository whose git has none configured. */
  private async identity(worktree: Pick<RunWorktree, 'path'>): Promise<string[]> {
    const email = (await this.run(['config', 'user.email'], worktree.path).catch(() => '')).trim();
    return email ? [] : ['-c', 'user.name=xDev Squad', '-c', 'user.email=squad@xdev.invalid'];
  }

  /** Restores one file to the base commit, or deletes it when the run added it. */
  async discard(worktree: RunWorktree, file: string): Promise<void> {
    const changed = await this.changedFiles(worktree);
    if (!changed.includes(file)) throw new Error('That file has no changes in this run.');
    const existed = await this.run(['cat-file', '-e', `${worktree.base}:${file}`], worktree.path).then(() => true, () => false);
    if (existed) await this.run(['checkout', worktree.base, '--', file], worktree.path);
    else await this.run(['rm', '-f', '-q', '--', file], worktree.path);
  }

  /**
   * Squad worktrees of a repository that no run in this window knows about, for example from another
   * window or a cleared workspace state. Each entry says whether its branch is merged into HEAD.
   */
  async leftovers(repo: string, known: ReadonlySet<string>): Promise<LeftoverWorktree[]> {
    const listing = await this.run(['worktree', 'list', '--porcelain'], repo).catch(() => '');
    const tracked = new Set([...known].map(path => pathKey(path)));
    const found: LeftoverWorktree[] = [];
    for (const block of listing.split(/\n\n+/)) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      const branch = /^branch refs\/heads\/(xdev\/squad\/[\w-]+)$/m.exec(block)?.[1];
      if (!path || !branch || tracked.has(pathKey(path))) continue;
      const merged = await this.run(['merge-base', '--is-ancestor', branch, 'HEAD'], repo).then(() => true, () => false);
      const changed = Number((await this.run(['log', '-1', '--format=%ct', branch], repo).catch(() => '0')).trim()) * 1000;
      found.push({ repo, path, branch, merged, changed });
    }
    return found;
  }

  /** Removes a leftover worktree. Its branch is deleted only when merged; otherwise it is kept and reported. */
  async clean(worktree: LeftoverWorktree): Promise<{ branchKept: boolean }> {
    await this.run(['worktree', 'remove', '--force', worktree.path], worktree.repo).catch(() => undefined);
    await this.run(['worktree', 'prune'], worktree.repo).catch(() => undefined);
    const deleted = await this.run(['branch', '-d', worktree.branch], worktree.repo).then(() => true, () => false);
    return { branchKept: !deleted };
  }

  async remove(worktree: Pick<RunWorktree, 'repo' | 'path' | 'branch'>): Promise<void> {
    await this.run(['worktree', 'remove', '--force', worktree.path], worktree.repo).catch(() => undefined);
    await this.run(['worktree', 'prune'], worktree.repo).catch(() => undefined);
    await this.run(['branch', '-D', worktree.branch], worktree.repo).catch(() => undefined);
  }
}
