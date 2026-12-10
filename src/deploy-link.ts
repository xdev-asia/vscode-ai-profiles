/**
 * What a person opens for the result of a deploy, and the watch that follows a deploy in GitLab until this run's version
 * is live on the environment and answers. Kept free of the VS Code API so tests can run it.
 */

/**
 * Where a deploy stands. `waiting`: its merge request is not merged. `closed`: closed without a merge. `deploying`:
 * merged, the pipeline has not passed. `pipelineFailed`: the pipeline failed, was canceled or skipped. `deployed`: live,
 * with no health address to call. `up` and `down`: live, and the health address answered 2xx or not. `unknown`: which
 * version runs on the environment cannot be known.
 */
export type DeployState = 'waiting' | 'closed' | 'deploying' | 'pipelineFailed' | 'deployed' | 'up' | 'down' | 'unknown';

/**
 * The window looks once a minute, for 2 hours. A merge with no pipeline 15 minutes later counts as the deploy, since some
 * environments deploy without one. Three errors from GitLab in a row make the version unknown.
 */
export const deployWatch = { everyMs: 60_000, forMs: 2 * 3_600_000, noPipelineMs: 15 * 60_000, errors: 3 };

/** The GitLab statuses of a pipeline that ends without a deploy. */
const pipelineStopped = ['failed', 'canceled', 'skipped'];

/**
 * The `open` of a deploy target: an http or https address that names a host, without a user name or a password, of
 * at most 300 characters. The operations web checks it the same way and drops anything else. A value that is set but
 * is not such an address is ignored, with the reason; the reason never repeats the value, which may hold a password.
 */
export function readOpen(value: unknown): { open?: string; problem?: string } {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return {};
  const invalid = { problem: 'Not an http or https address.' };
  if (typeof value !== 'string') return invalid;
  // The scheme is written in lower case, as the operations web reads it.
  const text = value.trim().replace(/^https?:/i, scheme => scheme.toLowerCase());
  if (text.length > 300) return { problem: 'Longer than 300 characters.' };
  if (!/^https?:\/\/[^\s<>"']+$/.test(text)) return invalid;
  // An "@" before the path is a user name or a password, or a host dressed up as another one.
  if (/^https?:\/\/[^/?#]*@/.test(text)) return { problem: 'Carries a user name or a password.' };
  try {
    const url = new URL(text);
    return url.hostname && !url.username && !url.password ? { open: text } : invalid;
  } catch {
    return invalid;
  }
}

/** A 2xx answer: the deployed app is up. */
export const healthy = (status: number | undefined): boolean => status !== undefined && status >= 200 && status < 300;

export interface WatchTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const nodeTimers: WatchTimers = {
  set: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    // A watch alone does not keep the extension host alive.
    handle.unref?.();
    return handle;
  },
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

export interface MergeRequestRef {
  /** The web host, with its port when it has one. */
  host: string;
  /** group/…/project */
  project: string;
  iid: number;
}

/** The host, project and number of a GitLab merge request link (`…/group/project/-/merge_requests/12`); undefined for anything else. */
export function mergeRequestRef(link: unknown): MergeRequestRef | undefined {
  if (typeof link !== 'string' || link.length > 500) return undefined;
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return undefined;
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return undefined;
  const parts = url.pathname.split('/').filter(Boolean);
  const at = parts.indexOf('merge_requests');
  const project = parts.slice(0, at);
  if (project.at(-1) === '-') project.pop();
  const iid = /^\d{1,9}$/.test(parts[at + 1] ?? '') ? Number(parts[at + 1]) : 0;
  if (at < 0 || !iid || project.length < 2 || !project.every(part => /^[\w.-]+$/.test(part) && part !== '-')) return undefined;
  return { host: url.host, project: project.join('/'), iid };
}

/** What the watch learned of a deploy, kept with the run. */
export interface DeployProgress {
  state: DeployState;
  /** When GitLab merged the merge request. */
  mergedAt?: number;
  /** When this run's version went live: its pipeline passed, or, without a pipeline, the merge. */
  liveAt?: number;
  /** The newest pipeline of the merged commit on the branch. None before there is one, or when the merge counted as the deploy. */
  pipeline?: { status: string; url?: string };
  /** What the health address answered, called once the version is live. */
  health?: { url: string; status: number };
  /** Why the state is unknown. */
  reason?: string;
}

/** glab could not be run: it is not installed, or not here. Asking again would not help. */
export class GlabMissing extends Error {}

export interface DeployWatchOptions {
  /** The merge request that carries the run to the environment. */
  request?: string;
  /** Whether that request is on GitLab. */
  gitlab: boolean;
  /** The branch the request goes into, whose pipeline deploys: `to` of the deploy target, else `from`. */
  branch: string;
  /** What an earlier watch of this deploy learned. */
  known?: { mergedAt?: number; liveAt?: number; pipeline?: { status: string; url?: string } };
  /** Look first a minute from now, not at once. */
  wait?: boolean;
  /** `glab api <endpoint>` on the host: the answer, or a GlabMissing when glab cannot run. */
  api(host: string, endpoint: string): Promise<string>;
  /** Calls the health address once: undefined when the deploy target has none. */
  health(): Promise<{ url: string; status: number } | undefined>;
  /** Keeps the progress with the run: false when the deploy is gone (the run removed, or deployed again). */
  save(progress: DeployProgress): Promise<boolean>;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 200);
const timeOf = (value: unknown) => {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : undefined;
};

/**
 * Follows deploys in GitLab, so a page that shows one knows when this run's version is on the environment: the merge
 * request that carries it, then the pipeline of the commit the merge left on the branch, then the health address. The
 * health address is not called before: until then it answers for the version before this run. One watch per key (a run
 * and a repository): watching a key again replaces its watch. The watches live in the window that started them.
 */
export class DeployWatches {
  private readonly watches = new Map<string, { handle?: unknown }>();

  constructor(private readonly timers: WatchTimers = nodeTimers, private readonly now: () => number = Date.now) {}

  watch(key: string, options: DeployWatchOptions): void {
    this.stop(key);
    const watch: { handle?: unknown } = {};
    this.watches.set(key, watch);
    const end = this.now() + deployWatch.forMs;
    const step = this.follow(options);
    const look = async () => {
      watch.handle = undefined;
      const { progress, again } = await step().catch(error => ({ progress: { state: 'unknown', reason: errorText(error) } as DeployProgress, again: false }));
      // Stopped, or replaced by a newer deploy, while GitLab or the health address was asked.
      if (this.watches.get(key) !== watch) return;
      const kept = progress ? await options.save(progress).catch(() => false) : true;
      if (this.watches.get(key) !== watch) return;
      if (!kept || !again || this.now() + deployWatch.everyMs > end) this.watches.delete(key);
      else watch.handle = this.timers.set(() => void look(), deployWatch.everyMs);
    };
    if (options.wait) watch.handle = this.timers.set(() => void look(), deployWatch.everyMs);
    else void look();
  }

  /** One look at the deploy: what to keep, if anything changed, and whether to look again a minute later. */
  private follow(options: DeployWatchOptions): () => Promise<{ progress?: DeployProgress; again: boolean }> {
    const ref = mergeRequestRef(options.request);
    const known = { ...options.known };
    let commit: string | undefined;
    let errors = 0;
    const unknown = (reason: string) => ({ progress: { state: 'unknown' as const, reason }, again: false });
    const read = async (endpoint: string): Promise<unknown> => JSON.parse(await options.api(ref!.host, endpoint));
    const project = ref && `projects/${encodeURIComponent(ref.project)}`;
    // Where the merge request and its pipeline stand; nothing once this run's version is live.
    const gitlab = async (): Promise<{ progress: DeployProgress; again: boolean } | undefined> => {
      if (!commit) {
        const answer = await read(`${project}/merge_requests/${ref!.iid}`);
        if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('GitLab did not answer with a merge request.');
        const request = answer as Record<string, unknown>;
        if (typeof request.target_branch === 'string' && request.target_branch !== options.branch) {
          return unknown(`The merge request goes into ${request.target_branch.slice(0, 100)}, not ${options.branch}.`);
        }
        if (request.state === 'closed') return { progress: { state: 'closed' }, again: false };
        if (request.state !== 'merged') return { progress: { state: 'waiting' }, again: true };
        // The commit the branch got: the merge commit, else (a fast-forward) the squashed commit, else the request's last one.
        commit = [request.merge_commit_sha, request.squash_commit_sha, request.sha].find((sha): sha is string => typeof sha === 'string' && /^[0-9a-f]{7,64}$/i.test(sha));
        if (!commit) throw new Error('GitLab did not say which commit the merge left on the branch.');
        known.mergedAt = timeOf(request.merged_at) ?? known.mergedAt ?? this.now();
      }
      const mergedAt = known.mergedAt!;
      const pipelines = await read(`${project}/pipelines?sha=${commit}&ref=${encodeURIComponent(options.branch)}`);
      if (!Array.isArray(pipelines)) throw new Error('GitLab did not answer with a list of pipelines.');
      // GitLab lists the newest first.
      const newest = pipelines.find(item => item && typeof item === 'object') as Record<string, unknown> | undefined;
      if (!newest) {
        if (this.now() - mergedAt < deployWatch.noPipelineMs) return { progress: { state: 'deploying', mergedAt }, again: true };
        // No pipeline at all: some environments deploy on the merge itself.
        known.liveAt = mergedAt;
        delete known.pipeline;
        return undefined;
      }
      const pipeline = { status: typeof newest.status === 'string' ? newest.status.slice(0, 40) : 'unknown', ...(typeof newest.web_url === 'string' ? { url: newest.web_url } : {}) };
      if (pipelineStopped.includes(pipeline.status)) return { progress: { state: 'pipelineFailed', mergedAt, pipeline }, again: false };
      if (pipeline.status !== 'success') return { progress: { state: 'deploying', mergedAt, pipeline }, again: true };
      known.liveAt = timeOf(newest.updated_at) ?? this.now();
      known.pipeline = pipeline;
      return undefined;
    };
    return async () => {
      if (!options.gitlab) return unknown('The merge request is not on GitLab.');
      if (!ref) return unknown('The link of the merge request cannot be read.');
      if (known.liveAt === undefined) {
        try {
          const stand = await gitlab();
          errors = 0;
          if (stand) return stand;
        } catch (error) {
          if (error instanceof GlabMissing) return unknown(errorText(error));
          // The state stays as it was until the third error in a row.
          if (++errors >= deployWatch.errors) return unknown(`GitLab answered with an error ${errors} times in a row: ${errorText(error)}`);
          return { again: true };
        }
      }
      const live = { ...(known.mergedAt !== undefined ? { mergedAt: known.mergedAt } : {}), liveAt: known.liveAt!, ...(known.pipeline ? { pipeline: known.pipeline } : {}) };
      const health = await options.health();
      if (!health) return { progress: { state: 'deployed', ...live }, again: false };
      const up = healthy(health.status);
      return { progress: { state: up ? 'up' : 'down', ...live, health }, again: !up };
    };
  }

  /** Whether a watch runs for the key. */
  watching(key: string): boolean {
    return this.watches.has(key);
  }

  stop(key: string): void {
    const watch = this.watches.get(key);
    if (!watch) return;
    if (watch.handle !== undefined) this.timers.clear(watch.handle);
    this.watches.delete(key);
  }

  /** The keys that are being watched. */
  keys(): string[] {
    return [...this.watches.keys()];
  }

  dispose(): void {
    for (const key of this.keys()) this.stop(key);
  }
}
