import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkOutput, insertChangelog } from './workflow';

export interface CheckResult {
  /** Exit code, or null when the command was stopped or timed out. */
  code: number | null;
  output: string;
  ms: number;
}

const outputCap = 256 * 1024;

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
    const child = spawn(command, {
      cwd, shell: true, env: { ...env, CI: env.CI ?? '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32'
    });
    const stop = () => {
      if (child.exitCode !== null || child.killed) return;
      try {
        // The shell starts its own children; stop the whole group where the platform has one.
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
        else child.kill();
      } catch {
        child.kill();
      }
    };
    const timer = setTimeout(() => {
      output += `\n[xDev] Stopped after ${Math.round(timeoutMs / 1000)} seconds.`;
      stop();
    }, timeoutMs);
    const abort = () => {
      output += '\n[xDev] Stopped.';
      stop();
    };
    signal.addEventListener('abort', abort, { once: true });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve({ code, output: checkOutput(output), ms: Date.now() - started });
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', error => {
      output += `\n${error.message}`;
      finish(null);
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
