import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { TerminalProfile } from './terminal-profiles';

/** An AI terminal that was open in this workspace, kept so the next window can open it again. */
export interface OpenTerminal {
  /** Identifies the terminal; also set in its environment as `XDEV_AI_TERMINAL_ID`. */
  id: string;
  /** `terminalProfileId` of its account. */
  profileId: string;
  bypass: boolean;
  /** The folder it started in, as a URI string. */
  cwd?: string;
  /** The Claude Code session id it was started with. */
  sessionId?: string;
}

/** An AI terminal of this workspace as other features, such as MCP, see it. */
export interface OpenTerminalInfo {
  id: string;
  /** Account id, as in `xdev_accounts_list`. */
  account: string;
  folder?: string;
  bypass: boolean;
  /** The Claude Code session the terminal started with. */
  sessionId?: string;
  /** False when the terminal is remembered but not open in this window. */
  open: boolean;
}

export const openTerminalsKey = 'xdevAi.openTerminals';
export const terminalIdVariable = 'XDEV_AI_TERMINAL_ID';
export const maxOpenTerminals = 20;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The valid records of a stored value, without duplicates, newest last. */
export function readOpenTerminals(value: unknown): OpenTerminal[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: OpenTerminal[] = [];
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const { id, profileId, bypass, cwd, sessionId } = item as Record<string, unknown>;
    if (typeof id !== 'string' || !uuid.test(id) || seen.has(id)) continue;
    if (typeof profileId !== 'string' || !/^(claude|codex|gemini):[a-f0-9-]{36}$/.test(profileId)) continue;
    if (cwd !== undefined && (typeof cwd !== 'string' || !cwd || cwd.length > 4096)) continue;
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !uuid.test(sessionId))) continue;
    seen.add(id);
    result.push({ id, profileId, bypass: bypass === true, ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}) });
  }
  return result.slice(-maxOpenTerminals);
}

/** The file Claude Code keeps the conversation of this session id in, in the account's folder; undefined before the first message. */
export async function claudeConversationFile(configDir: string, sessionId: string): Promise<string | undefined> {
  if (!uuid.test(sessionId)) return undefined;
  const root = join(configDir, 'projects');
  const folders = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const file = join(root, folder.name, `${sessionId}.jsonl`);
    if (await stat(file).then(found => found.isFile(), () => false)) return file;
  }
  return undefined;
}

/** True when Claude Code saved a conversation under this session id in the account's folder. */
export async function hasClaudeConversation(configDir: string, sessionId: string): Promise<boolean> {
  return await claudeConversationFile(configDir, sessionId) !== undefined;
}

async function hasCodexSessions(configDir: string): Promise<boolean> {
  return (await readdir(join(configDir, 'sessions')).catch(() => [])).length > 0;
}

/**
 * The CLI arguments that start or continue the session of a terminal.
 * - Claude Code starts under the record's session id, and resumes it once a conversation was saved.
 * - Codex has no id to start under: a reopened terminal continues the most recent session of its folder. `latest`
 *   is false for the second terminal of the same account and folder, which starts a new session instead.
 * - Gemini CLI starts a new session.
 */
export async function sessionArguments(profile: TerminalProfile, record: OpenTerminal, reopen: boolean, latest = true): Promise<string[]> {
  if (profile.provider === 'claude' && record.sessionId) {
    return reopen && await hasClaudeConversation(profile.configDir, record.sessionId)
      ? ['--resume', record.sessionId] : ['--session-id', record.sessionId];
  }
  if (profile.provider === 'codex' && reopen && latest && await hasCodexSessions(profile.configDir)) return ['resume', '--last'];
  return [];
}
