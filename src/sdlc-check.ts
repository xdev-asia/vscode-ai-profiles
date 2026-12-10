import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { launch, splitCommand } from './squad-worker';
import { checkOutput, insertChangelog } from './workflow';

export interface CheckResult {
  /** Exit code, or null when the command was stopped or timed out. */
  code: number | null;
  output: string;
  ms: number;
}

const outputCap = 256 * 1024;
/** How long a stopped command gets to end before its result is given without it. */
export const stopGraceMs = 2_000;

/**
 * Runs one quality-gate command through the shell in a folder and keeps the end of its output.
 * The command comes from the user's settings (xdevAi.sdlc.verifyCommands or the allowed worker commands).
 */
export function runCheck(cwd: string, command: string, signal: AbortSignal, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<CheckResult> {
  return new Promise(resolve => {
    const started = Date.now();
    let output = '';
    let settled = false;
    const keep = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > outputCap) output = output.slice(-outputCap);
    };
    // "cd api && pytest" runs pytest in api: the folder becomes the working directory, so cmd.exe and bash agree.
    const folder = splitCommand(command);
    const child = spawn(folder.command, {
      cwd: folder.cwd ? join(cwd, folder.cwd) : cwd, shell: true, env: { ...env, CI: env.CI ?? '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32'
    });
    let grace: ReturnType<typeof setTimeout> | undefined;
    /** Set when the command itself ended; a process it left behind may still hold the pipes, and `close` waits for them. */
    let exited: { code: number | null } | undefined;
    let afterExit: ReturnType<typeof setTimeout> | undefined;
    /**
     * Ends the shell and every process under it. The shell starts its own children: ending only cmd.exe leaves the
     * command running, and `close` waits for the pipes that command holds. So the result does not wait for `close`
     * longer than the grace period: a command that will not end must not keep the run busy.
     */
    const stop = () => {
      if (grace) return;
      // The command ended by itself, such as a start command that left a service running: that is its result, and what it left is not ours to end.
      if (exited) return finish(exited.code);
      grace = setTimeout(() => finish(null), stopGraceMs);
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill());
        } else if (child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill();
      } catch {
        child.kill();
      }
    };
    const timer = setTimeout(() => {
      if (exited) return;
      output += `\n[xDev] Stopped after ${Math.round(timeoutMs / 1000)} seconds.`;
      stop();
    }, timeoutMs);
    const abort = () => {
      if (!exited) output += '\n[xDev] Stopped.';
      stop();
    };
    signal.addEventListener('abort', abort, { once: true });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(afterExit);
      signal.removeEventListener('abort', abort);
      // A command that was stopped has no exit code of its own, whatever the way it was ended left behind.
      resolve({ code: grace ? null : code, output: checkOutput(output), ms: Date.now() - started });
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', error => {
      output += `\n${error.message}`;
      finish(null);
    });
    // The result does not wait for pipes that a process left behind holds, longer than the grace period.
    child.on('exit', (code, killedBy) => {
      if (grace || settled) return;
      exited = { code: killedBy ? null : code };
      afterExit = setTimeout(() => finish(exited!.code), stopGraceMs);
    });
    child.on('close', (code, killedBy) => finish(killedBy ? null : code));
    if (signal.aborted) abort();
  });
}

/** Adds a changelog entry to CHANGELOG.md in a folder, creating the file when there is none. */
export async function writeChangelog(folder: string, entry: string): Promise<void> {
  const file = join(folder, 'CHANGELOG.md');
  const existing = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  await writeFile(file, insertChangelog(existing, entry), 'utf8');
}

/**
 * Runs a CLI such as gh or glab without a shell, with optional standard input, and resolves with its output.
 * A missing CLI is reported by name so the user knows what to install or set.
 */
export function execCli(
  command: string, args: readonly string[],
  options: { cwd?: string; input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; product?: { name: string; setting: string } } = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    // A CLI installed as a .cmd script on Windows runs through cmd.exe, which refuses values it cannot pass safely.
    let start: { command: string; args: string[] };
    try {
      start = launch(command, args, process.platform, process.env.ComSpec, options.product ?? { name: command, setting: 'its setting' });
    } catch (error) {
      reject(error);
      return;
    }
    const child = spawn(start.command, start.args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 30_000);
    child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < outputCap * 4) stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < outputCap) stderr += chunk.toString('utf8'); });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === 'ENOENT' ? new Error(`${command} was not found.`) : error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(checkOutput(stderr || stdout).split('\n').filter(Boolean).slice(-3).join(' ') || `${command} exited with ${code ?? 'a signal'}.`));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}
