/**
 * What a person opens for the result of a deploy, and the health calls that follow a deploy until it answers.
 * Kept free of the VS Code API so tests can run it.
 */

/** The machine calls the health address once a minute, at most this many times, after a deploy with an address to open. */
export const healthWatch = { everyMs: 60_000, calls: 30 };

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

/**
 * Calls the health address of deployed repositories after a deploy: once a minute, 30 times at most, and no more after
 * the first 2xx answer, so a page that shows the deploy learns that it is up without anyone asking. One watch per key
 * (a run and a repository): watching a key again replaces its watch. The watches live in the window that started them.
 */
export class HealthWatches {
  private readonly watches = new Map<string, { handle: unknown }>();

  constructor(private readonly timers: WatchTimers = nodeTimers) {}

  /**
   * `check` calls the address once and records what it answered. It returns the status, or undefined when there is
   * nothing to watch any more (the run was removed or deployed again); a check that throws ends the watch too.
   */
  watch(key: string, check: () => Promise<number | undefined>): void {
    this.stop(key);
    const watch = { handle: undefined as unknown };
    let left = healthWatch.calls;
    const next = () => {
      watch.handle = this.timers.set(() => void (async () => {
        left--;
        const status = await check().catch(() => undefined);
        // Stopped, or replaced by a newer deploy, while the call was out.
        if (this.watches.get(key) !== watch) return;
        if (status === undefined || healthy(status) || left <= 0) this.watches.delete(key);
        else next();
      })(), healthWatch.everyMs);
    };
    this.watches.set(key, watch);
    next();
  }

  stop(key: string): void {
    const watch = this.watches.get(key);
    if (!watch) return;
    this.timers.clear(watch.handle);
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
