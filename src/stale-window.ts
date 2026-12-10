import * as vscode from 'vscode';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** The declared setting keys that VS Code does not know: no default value is registered for them. */
export function missingSettings(declared: readonly string[], hasDefault: (key: string) => boolean): string[] {
  return declared.filter(key => !hasDefault(key));
}

/** The numeric parts of a version; what follows them (a platform or pre-release suffix) is ignored. */
function parts(version: string): number[] | undefined {
  const match = /^(\d+(?:\.\d+)*)(?![\d.])/.exec(version);
  return match ? match[1].split('.').map(Number) : undefined;
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** The highest version among the folders beside this extension's own that is newer than the running one. */
export function newerInstalled(running: string, folders: readonly string[], id: string): string | undefined {
  const current = parts(running);
  if (!current) return undefined;
  const prefix = `${id.toLowerCase()}-`;
  let best: { numbers: number[]; text: string } | undefined;
  for (const folder of folders) {
    if (typeof folder !== 'string' || !folder.toLowerCase().startsWith(prefix)) continue;
    const rest = folder.slice(prefix.length);
    const numbers = parts(rest);
    if (!numbers || compare(numbers, current) <= 0) continue;
    if (!best || compare(numbers, best.numbers) > 0) best = { numbers, text: numbers.join('.') };
  }
  return best?.text;
}

export function staleWindow(input: {
  running: string;
  folders: readonly string[];
  id: string;
  declared: readonly string[];
  hasDefault: (key: string) => boolean;
}): { newer?: string; missing: string[] } | undefined {
  const newer = newerInstalled(input.running, input.folders, input.id);
  const missing = missingSettings(input.declared, input.hasDefault);
  if (!newer && missing.length === 0) return undefined;
  return newer ? { newer, missing } : { missing };
}

let shown = false;
let lastRun = Number.NEGATIVE_INFINITY;
const focusInterval = 60_000;

/** For tests: a new window. */
export function resetStaleWindowForTest(): void {
  shown = false;
  lastRun = Number.NEGATIVE_INFINITY;
}

function declaredSettings(extensionPath: string): string[] {
  const manifest = JSON.parse(readFileSync(join(extensionPath, 'package.json'), 'utf8'));
  const configuration = manifest?.contributes?.configuration;
  const blocks: unknown[] = Array.isArray(configuration) ? configuration : configuration ? [configuration] : [];
  return blocks.flatMap(block => {
    const properties = (block as { properties?: unknown } | undefined)?.properties;
    return properties && typeof properties === 'object' ? Object.keys(properties) : [];
  });
}

/**
 * Tells the user once when this window is older than the installed xDev AI. Never throws: when the folders
 * or the manifest cannot be read there is nothing to say. A development host runs from a folder that is not
 * named `<id>-<version>`; it has no sibling versions and VS Code registered the same package.json, so it is skipped.
 */
export async function checkStaleWindow(context: vscode.ExtensionContext): Promise<void> {
  try {
    if (shown) return;
    const id = context.extension.id.toLowerCase();
    const running = String(context.extension.packageJSON?.version ?? '');
    if (!basename(context.extensionPath).toLowerCase().startsWith(`${id}-`)) return;
    const folders = readdirSync(dirname(context.extensionPath));
    const declared = declaredSettings(context.extensionPath);
    const problem = staleWindow({
      running, folders, id, declared,
      hasDefault: key => vscode.workspace.getConfiguration().inspect(key)?.defaultValue !== undefined
    });
    if (!problem) return;
    shown = true;
    const reasons = [
      problem.newer ? `xDev AI ${problem.newer} was installed after this window opened.` : '',
      problem.missing.length ? `This window does not know ${problem.missing.length} of xDev AI's settings yet, so they cannot be saved.` : ''
    ].filter(Boolean);
    // A notification shows no detail, so the reason is part of the message.
    const choice = await vscode.window.showWarningMessage(['Reload this window to finish updating xDev AI.', ...reasons].join(' '), 'Reload Window');
    if (choice === 'Reload Window') await vscode.commands.executeCommand('workbench.action.reloadWindow');
  } catch {
    // Nothing to say.
  }
}

/**
 * Runs the check now, again when the installed extensions change, and when the window gets focus (at most once
 * per minute). A window that activated on a healthy version can be left behind hours later. Never throws.
 */
export function watchStaleWindow(context: vscode.ExtensionContext, now: () => number = Date.now): void {
  const run = () => { lastRun = now(); void checkStaleWindow(context); };
  try {
    run();
    context.subscriptions.push(
      vscode.extensions.onDidChange(() => { if (!shown) run(); }),
      vscode.window.onDidChangeWindowState(state => { if (state.focused && !shown && now() - lastRun >= focusInterval) run(); })
    );
  } catch {
    // Nothing to watch.
  }
}
