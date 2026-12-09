import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { gitProgram } from './git-program';

/** Runs git with arguments; `input` goes to stdin. Rejects with git's message on a non-zero exit. */
export type Git = (args: string[], options?: { input?: string; env?: NodeJS.ProcessEnv }) => Promise<string>;

/**
 * Git for Windows starts sh.exe for a credential helper or askpass. On some machines that start fails now and then
 * ("fatal error - add_item"), and git then ends without credentials, before it sent anything.
 */
export const shellCrashed = (text: string): boolean => /\*\*\* fatal error - add_item \(/.test(text);

/** An error of a git command that keeps everything git wrote to standard error, for `retryShell`. */
export const gitError = (message: string, stderr: string): Error => Object.assign(new Error(message), { stderr });

/** Runs a git command again, a few times, when it failed only because sh.exe did not start. */
export async function retryShell<T>(run: () => Promise<T>, attempts = 4, delayMs = 400): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const stderr = (error as { stderr?: unknown } | undefined)?.stderr;
      if (attempt >= attempts || typeof stderr !== 'string' || !shellCrashed(stderr)) throw error;
      await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
    }
  }
}

/** `gitProgram()` for a runner that rejects with `gitError`: a machine without git fails as a git that did not start does, with nothing on standard error. */
export function gitToStart(): string {
  try {
    return gitProgram();
  } catch (error) {
    throw gitError(error instanceof Error ? error.message : String(error), '');
  }
}

export function gitIn(cwd: string, timeoutMs = 60_000): Git {
  return (args, options = {}) => retryShell(() => new Promise((resolve, reject) => {
    // Thrown inside the promise, a missing git rejects it.
    const child = execFile(gitToStart(), args, {
      cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env }
    }, (error, stdout, stderr) => {
      // git's "hint:" lines are advice, and can push the actual error out of a short message.
      if (error) reject(gitError((stderr || error.message).split('\n').filter(line => line.trim() && !line.startsWith('hint:')).slice(-3).join(' ').trim() || error.message, stderr));
      else resolve(stdout);
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
  }));
}

/** A git error from pushing to a branch that moved since it was fetched. */
const rejected = (message: string) => /non-fast-forward|fetch first|rejected|stale info|failed to update ref|cannot lock ref/i.test(message);
const missing = (message: string) => /couldn't find remote ref|could not find remote ref|no such ref|not found/i.test(message);

/**
 * A data-only branch on a remote, read and written with git plumbing: a private index file and `commit-tree`, so the
 * user's working tree, index, and current branch are never touched. Works with any git host the user can push to.
 * The commit message carries "[skip ci]", which GitHub Actions and GitLab CI read as "do not run a pipeline".
 */
export class TeamBranch {
  readonly tracking: string;

  constructor(private readonly git: Git, private readonly indexFile: string, readonly remote = 'origin', readonly branch = 'xdev-squad') {
    if (!/^[\w.-]+$/.test(remote) || !/^[\w./-]+$/.test(branch) || branch.includes('..')) throw new Error('Invalid remote or branch name.');
    this.tracking = `refs/xdev-squad/${remote}/${branch}`;
  }

  /** Fetches the branch; returns its commit, or undefined when the remote has no such branch yet. */
  async fetch(): Promise<string | undefined> {
    try {
      await this.git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', this.remote, `+refs/heads/${this.branch}:${this.tracking}`]);
    } catch (error) {
      if (!missing(String(error instanceof Error ? error.message : error))) throw error;
      await this.git(['update-ref', '-d', this.tracking]).catch(() => undefined);
      return undefined;
    }
    return this.head();
  }

  /** The last fetched commit, without fetching. */
  async head(): Promise<string | undefined> {
    return (await this.git(['rev-parse', '--verify', '--quiet', `${this.tracking}^{commit}`]).catch(() => '')).trim() || undefined;
  }

  /** Every file under `prefixes` at the last fetched commit, as text. */
  async read(prefixes: string[]): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    const head = await this.head();
    if (!head) return files;
    const listing = await this.git(['ls-tree', '-r', '-z', '--full-tree', head, '--', ...prefixes]);
    const entries = listing.split('\0').filter(Boolean).flatMap(line => {
      const match = /^100644 blob ([0-9a-f]+)\t(.+)$/.exec(line);
      return match ? [{ blob: match[1], path: match[2] }] : [];
    });
    if (!entries.length) return files;
    // One `cat-file --batch` for every blob: "<sha> blob <size>\n<content>\n" per object.
    const out = Buffer.from(await this.git(['cat-file', '--batch'], { input: entries.map(entry => entry.blob).join('\n') + '\n' }), 'utf8');
    let offset = 0;
    for (const entry of entries) {
      const end = out.indexOf(0x0a, offset);
      const header = out.subarray(offset, end).toString('utf8').split(' ');
      const size = Number(header[2]);
      if (header[1] !== 'blob' || !Number.isFinite(size)) break;
      files.set(entry.path, out.subarray(end + 1, end + 1 + size).toString('utf8'));
      offset = end + 1 + size + 1;
    }
    return files;
  }

  /**
   * Writes `files` (null deletes) on top of the remote branch and pushes. When someone pushed in between, it fetches
   * and writes again on their commit: each file has one writer, so nothing of theirs is lost.
   * Returns the new commit, or the current one when nothing changed.
   */
  async write(files: Record<string, string | null>, message: string, attempts = 3): Promise<string | undefined> {
    for (let attempt = 1; ; attempt++) {
      const base = await this.fetch();
      const commit = await this.commit(base, files, message);
      if (!commit || commit === base) return base;
      try {
        await this.git(['push', '--quiet', '--no-verify', this.remote, `${commit}:refs/heads/${this.branch}`]);
        await this.git(['update-ref', this.tracking, commit]);
        return commit;
      } catch (error) {
        if (attempt >= attempts || !rejected(error instanceof Error ? error.message : String(error))) throw error;
      }
    }
  }

  private async commit(base: string | undefined, files: Record<string, string | null>, message: string): Promise<string | undefined> {
    const env = { GIT_INDEX_FILE: this.indexFile };
    try {
      await this.git(base ? ['read-tree', base] : ['read-tree', '--empty'], { env });
      for (const [path, content] of Object.entries(files)) {
        if (!/^[\w.-]+(\/[\w.:-]+)*$/.test(path) || path.split('/').includes('..')) throw new Error(`Invalid path on the team branch: ${path}`);
        if (content === null) {
          await this.git(['update-index', '--force-remove', '--', path], { env });
        } else {
          const blob = (await this.git(['hash-object', '-w', '--stdin'], { input: content })).trim();
          await this.git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env });
        }
      }
      const tree = (await this.git(['write-tree'], { env })).trim();
      if (base && (await this.git(['rev-parse', `${base}^{tree}`])).trim() === tree) return base;
      return (await this.git(['commit-tree', tree, ...(base ? ['-p', base] : []), '-m', `${message} [skip ci]`])).trim();
    } finally {
      await rm(this.indexFile, { force: true }).catch(() => undefined);
    }
  }
}
