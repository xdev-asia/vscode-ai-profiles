import { spawn as spawnProcess, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { workerBash, type Spawn } from './squad-worker';
import { shellCrashed } from './team-git';

/**
 * One idle Git Bash process for a window, on Windows. Every Git Bash program of a Windows user (bash.exe, sh.exe, and
 * the others in <Git>\usr\bin) shares one table. The first to start builds it, and it lasts while one of them runs.
 * A program that is ended while it builds the table leaves it half built: every later start then waits 15 seconds
 * and ends with "fatal error - add_item … errno 1" (git-for-windows/git#6368). With one program already running the
 * table is complete, and a start that is ended does no harm. The holder is that one program.
 *
 * Free of the VS Code API. See docs/specs/2026-12-10-git-bash-holder-design.md.
 */

/**
 * `up`: the holder runs. `starting`: a start runs, or is due after a holder ended. `stuck`: the last start ended with
 * the fault. `off`: the setting. `none`: not Windows, an untrusted workspace, no bash found, or a bash that did not
 * start for another reason.
 */
export const holderStates = ['up', 'starting', 'stuck', 'off', 'none'] as const;
export type HolderState = typeof holderStates[number];

/** The line the holder prints once bash runs. */
const marker = 'xdev-holder';
/** `read` waits on standard input and uses no processor time. It ends when the pipe closes, so bash ends with the window. */
const holderCommand = `echo ${marker}; read -r _`;
/** The waits before the next start after a start that did not get through; the last one repeats. A start in the fault keeps the broken table alive, so they are long. */
const failedWaitsMs = [60_000, 120_000, 240_000, 300_000];
/** The wait before the next start after a holder that was up has ended. */
const lostWaitMs = 5_000;

/** A timer a test can replace. */
export interface HolderTimer {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** The parts of the holder; a test supplies its own. */
export interface HolderParts {
  platform?: NodeJS.Platform;
  /** The bash to hold; undefined when there is none. The one a worker's commands and the status line use, so the holder shares their table. */
  bash?: (env: NodeJS.ProcessEnv) => string | undefined;
  spawn?: Spawn;
  timer?: HolderTimer;
  /** Whether the workspace is trusted. Nothing is started in one that is not. */
  trusted?: () => boolean;
  /** The setting xdevAi.gitBashHolder. */
  enabled?: () => boolean;
  now?: () => number;
}

const systemTimer: HolderTimer = { set: (run, ms) => setTimeout(run, ms), clear: handle => clearTimeout(handle as NodeJS.Timeout) };

export class GitBashHolder {
  private current: HolderState = 'none';
  private changed: number;
  /** Whether a holder is to run: set by start(), unset by stop() and by a start() that is refused. */
  private wanted = false;
  /** The process that runs now, until it has ended. `released`: its standard input was closed, and it is on its way out. */
  private running?: { child: ChildProcess; released: boolean };
  /** The wait for the next start. */
  private waiting?: unknown;
  /** How many starts in a row did not get through. */
  private failed = 0;

  constructor(private readonly parts: HolderParts = {}) {
    this.changed = this.now();
  }

  state(): HolderState {
    return this.current;
  }

  /** Since when the state is what it is, in milliseconds. */
  since(): number {
    return this.changed;
  }

  /**
   * Starts the holder where one may run, and stops it where not: call it at activation, when trust is granted, and
   * when the setting changes. It never starts a second process: one that runs stays, a wait for the next start goes
   * on, and a process that was stopped is waited for until it has ended.
   */
  start(): void {
    const refused = this.refused();
    if (refused) return this.leave(refused);
    this.wanted = true;
    if (this.waiting !== undefined) return;
    if (!this.running) return this.launch(true);
    if (this.running.released) this.set('starting');
  }

  /**
   * Stops the holder by closing its standard input: `read` then ends, and bash with it. The process is never ended
   * from here, because a Git Bash program that is ended while it starts is what breaks the table.
   */
  stop(): void {
    this.leave(this.refused() ?? 'off');
  }

  /** Why no holder may run, as a state; undefined when one may. The bash is looked for only after these. */
  private refused(): HolderState | undefined {
    if ((this.parts.platform ?? process.platform) !== 'win32' || this.parts.trusted?.() === false) return 'none';
    return this.parts.enabled?.() === false ? 'off' : undefined;
  }

  private now(): number {
    return (this.parts.now ?? Date.now)();
  }

  private set(state: HolderState): void {
    if (state === this.current) return;
    this.current = state;
    this.changed = this.now();
  }

  private leave(state: HolderState): void {
    this.wanted = false;
    this.failed = 0;
    if (this.waiting !== undefined) (this.parts.timer ?? systemTimer).clear(this.waiting);
    this.waiting = undefined;
    if (this.running && !this.running.released) {
      this.running.released = true;
      try {
        this.running.child.stdin?.end();
      } catch {
        // A pipe that is closed already is what was asked for.
      }
    }
    this.set(state);
  }

  /** Starts the next process after `ms`, when a holder is still wanted then. */
  private wait(ms: number): void {
    this.waiting = (this.parts.timer ?? systemTimer).set(() => {
      this.waiting = undefined;
      if (this.wanted) this.launch(false);
    }, ms);
  }

  /** A start that did not get through: `crashed` when it ended with the fault. */
  private missed(crashed: boolean): void {
    this.failed++;
    this.set(crashed ? 'stuck' : 'none');
    this.wait(failedWaitsMs[Math.min(this.failed, failedWaitsMs.length) - 1]);
  }

  /**
   * One process. `fresh`: the first start, or the first after a stop; a start after a wait keeps the state it follows,
   * so `stuck` lasts until a start gets through. Nothing of the workspace reaches the process: its folder is the
   * user's home folder and its environment that of the window.
   */
  private launch(fresh: boolean): void {
    let bash: string | undefined;
    try {
      bash = (this.parts.bash ?? (env => workerBash(env)))(process.env);
    } catch {
      bash = undefined;
    }
    if (!bash) return this.set('none');
    if (fresh) this.set('starting');
    let child: ChildProcess;
    try {
      child = (this.parts.spawn ?? spawnProcess)(bash, ['-c', holderCommand], { cwd: homedir(), env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      return this.missed(false);
    }
    const run = { child, released: false };
    this.running = run;
    let up = false;
    let ended = false;
    let stdout = '';
    let stderr = '';
    // A bash that ends closes the pipe; its end is reported below.
    child.stdin?.on('error', () => undefined);
    child.stdout?.on('error', () => undefined).setEncoding('utf8').on('data', (chunk: string) => {
      if (up) return;
      stdout = (stdout + chunk).slice(-200);
      if (!stdout.includes(marker)) return;
      up = true;
      this.failed = 0;
      if (!run.released) this.set('up');
    });
    child.stderr?.on('error', () => undefined).setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2_000); });
    // A bash that could not be started reports an error and may report no end.
    const end = () => {
      if (ended) return;
      ended = true;
      if (this.running === run) this.running = undefined;
      if (!this.wanted) return;
      // Stopped, and wanted again before it had ended: the next one starts now.
      if (run.released) return this.launch(true);
      if (!up) return this.missed(shellCrashed(stderr));
      this.set('starting');
      this.wait(lostWaitMs);
    };
    child.on('error', end);
    child.on('close', end);
  }
}
