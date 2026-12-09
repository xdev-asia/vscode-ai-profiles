import { statSync } from 'node:fs';

/**
 * The program to start for git. On Windows a program named without a folder is looked for in the working folder
 * before PATH (unless NoDefaultCurrentDirectoryInExePath is set), so a `git.exe` committed to a repository would
 * run in place of git. There git is found once, in the absolute folders of PATH only.
 */

/** A folder with a drive or a network share: not relative to the working folder or to its drive. */
const absolute = (folder: string) => /^[A-Za-z]:[\\/]/.test(folder) || /^[\\/]{2}[^\\/]/.test(folder);

/**
 * Where git is, from the value of PATH. 'git' on other systems. On Windows, undefined when no absolute folder of
 * PATH holds it: the bare name is no answer there, because it would be looked for in the working folder again.
 */
export function resolveGit(platform: string, path: string | undefined, exists: (file: string) => boolean): string | undefined {
  if (platform !== 'win32') return 'git';
  for (const entry of (path ?? '').split(';')) {
    const folder = entry.trim().replace(/^"(.*)"$/, '$1').trim();
    if (!folder || !absolute(folder)) continue;
    for (const name of ['git.exe', 'git.com']) {
      const file = `${folder.replace(/[\\/]+$/, '')}\\${name}`;
      if (exists(file)) return file;
    }
  }
  return undefined;
}

const isFile = (file: string) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

let found: string | undefined;

/**
 * The git to start: resolved the first time it is found, then kept. It throws on a Windows machine without git on
 * PATH, so a caller starts nothing; each runner turns that into the failure a git that did not start gives.
 */
export function gitProgram(): string {
  found ??= resolveGit(process.platform, process.env.PATH, isFile);
  if (!found) throw new Error('git was not found on PATH.');
  return found;
}
