/**
 * "Start Remote SDLC Review": one command that opens a Claude Code session with Remote Control, connected to xDev AI
 * MCP, whose lead runs the SDLC while the person only reviews and approves. This file holds the decisions that do not
 * need VS Code, so they can be tested.
 */

import { isAbsolute } from 'node:path';

export const mcpServer = 'xdev_ai';

/** Tools whose call is an approval the reviewer must give in person. None of them may be allowed without asking. */
export const approvalTools = [
  'xdev_confirm', 'xdev_squad_approve_plan', 'xdev_squad_discard_plan', 'xdev_squad_answer', 'xdev_squad_resolve',
  'xdev_squad_request_changes', 'xdev_squad_finish_run', 'xdev_squad_set_pool', 'xdev_squad_merge', 'xdev_squad_push', 'xdev_squad_deploy', 'xdev_squad_team_answer'
] as const;

export interface CliSupport {
  remoteControl: boolean;
  /** The permission mode that asks before each tool, as this CLI names it, or undefined when it has none. */
  askMode?: string;
  /** The mode that skips permission prompts, when this CLI offers it. Explicit ask rules still prompt in it. */
  bypassMode?: string;
}

/** Reads `claude --help`: Remote Control and the asking permission mode (`manual`, or `default` in older CLIs). */
export function cliSupport(help: string): CliSupport {
  const remoteControl = /--remote-control\b/.test(help);
  const choices = /--permission-mode\b[^]*?\(choices:([^)]*)\)/.exec(help)?.[1] ?? '';
  const listed = new Set([...choices.matchAll(/"([A-Za-z]+)"/g)].map(match => match[1]));
  const askMode = ['manual', 'default'].find(mode => listed.has(mode))
    // A CLI that names no choices still takes the long-standing `default`.
    ?? (/--permission-mode\b/.test(help) && !listed.size ? 'default' : undefined);
  const bypassMode = listed.has('bypassPermissions') ? 'bypassPermissions' : undefined;
  return { remoteControl, askMode, ...(bypassMode ? { bypassMode } : {}) };
}

/** The Remote Control session name: one line, at most 60 characters, so it can be found in the Claude app. */
export function sessionName(project: string): string {
  const clean = project.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 50).trim();
  return `SDLC · ${clean || 'project'}`;
}

export interface McpState {
  level: string;
  squadLevel: string;
  confirmIn: string;
  autoStart: boolean;
  port: number;
}

export interface McpChange {
  key: 'accountControl' | 'squadControl' | 'confirmIn' | 'autoStart' | 'port';
  label: string;
  from: string;
  to: string;
}

/**
 * What xDev AI MCP needs for a remote review: Squad tools that run work, confirmations answered in the AI client
 * (the reviewer is away from VS Code), and a server that starts by itself on a fixed port. Account management stays as
 * it is, except that `off` becomes `read` so the lead can see quota.
 */
export function mcpChanges(state: McpState): McpChange[] {
  const changes: McpChange[] = [];
  if (state.squadLevel !== 'run') changes.push({ key: 'squadControl', label: 'Squad tools', from: state.squadLevel, to: 'run' });
  if (state.confirmIn !== 'client') changes.push({ key: 'confirmIn', label: 'Confirm changes in', from: state.confirmIn, to: 'client' });
  if (state.level === 'off') changes.push({ key: 'accountControl', label: 'Account tools', from: 'off', to: 'read' });
  if (!state.autoStart) changes.push({ key: 'autoStart', label: 'Start with VS Code', from: 'off', to: 'on' });
  if (!state.port) changes.push({ key: 'port', label: 'Port', from: 'any free port', to: 'a fixed port' });
  return changes;
}

/** The value each change writes; the port is chosen by the caller. */
export function mcpChangeValue(change: McpChange, port: number): string | boolean | number {
  return change.key === 'autoStart' ? true : change.key === 'port' ? port : change.to;
}

const toolName = (tool: string) => `mcp__${mcpServer}__${tool}`;

/**
 * Settings for a bypass session: an ask rule for every approval tool. Claude Code prompts on explicit ask rules even in
 * bypassPermissions mode, and Remote Control forwards the prompt, so approvals stay with the reviewer.
 */
export function approvalAskSettings(): { permissions: { ask: string[] } } {
  return { permissions: { ask: approvalTools.map(toolName) } };
}

function globMatches(pattern: string, name: string): boolean {
  const source = pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(name);
}

/** A permission rule that would let an approval tool run without asking: the whole server, a wildcard, or the tool. */
export function allowsApproval(rule: string): boolean {
  const trimmed = rule.trim();
  if (trimmed === `mcp__${mcpServer}` || trimmed === `mcp__${mcpServer}__*`) return true;
  return approvalTools.some(tool => globMatches(trimmed, toolName(tool)));
}

/** A PreToolUse hook matcher (a regular expression; empty or `*` is every tool) that sees an approval tool. */
function hookSeesApproval(matcher: unknown): boolean {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  if (typeof matcher !== 'string') return false;
  try {
    const pattern = new RegExp(`^(?:${matcher})$`);
    return approvalTools.some(tool => pattern.test(toolName(tool)));
  } catch {
    return false;
  }
}

export interface SettingsFinding {
  /** Rules in permissions.allow that approve without asking. The launch stops on these. */
  allowRules: string[];
  /** The file sets a default mode that skips prompts; the launch passes the asking mode, which takes its place. */
  skipsPrompts?: string;
  /** PreToolUse hooks that see approval tools and could answer for the reviewer. The person is told to check them. */
  hooks: number;
  /** The file is not valid JSON, so Claude Code may ignore it or stop. */
  unreadable?: boolean;
}

/** Checks one Claude Code settings file's text. Undefined when the file is fine or missing. */
export function checkClaudeSettings(text: string | undefined): SettingsFinding | undefined {
  if (text === undefined || !text.trim()) return undefined;
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return { allowRules: [], hooks: 0, unreadable: true };
  }
  if (!settings || typeof settings !== 'object') return undefined;
  const { permissions, hooks } = settings as { permissions?: { allow?: unknown; defaultMode?: unknown }; hooks?: { PreToolUse?: unknown } };
  const allow = Array.isArray(permissions?.allow) ? permissions.allow.filter((rule): rule is string => typeof rule === 'string') : [];
  const allowRules = allow.filter(allowsApproval);
  const mode = permissions?.defaultMode;
  const skipsPrompts = typeof mode === 'string' && ['bypassPermissions', 'dontAsk', 'auto', 'acceptEdits'].includes(mode) ? mode : undefined;
  const hookCount = Array.isArray(hooks?.PreToolUse) ? hooks.PreToolUse.filter(entry =>
    entry && typeof entry === 'object' && hookSeesApproval((entry as { matcher?: unknown }).matcher)).length : 0;
  if (!allowRules.length && !skipsPrompts && !hookCount) return undefined;
  return { allowRules, skipsPrompts, hooks: hookCount };
}

/** What the lead is told: run the SDLC through xDev AI tools and leave every approval to the reviewer. */
export function reviewerPrompt(project: string, bypass = false): string {
  return [
    `You are the SDLC lead for the project “${project}”. The person talking to you through Remote Control is the reviewer: they decide, you do the work.`,
    `Use the ${mcpServer} MCP tools (xdev_squad_* and xdev_*) to read the Squad board, plan work, run steps, and report progress. Do not change xDev AI settings unless the reviewer asks.`,
    'Every task goes through you: read the project’s task skills with xdev_skills_list, write the tasks the way the one that fits says, and submit them with xdev_squad_submit_plan. When a request adds behaviour whose design is not settled and has no spec, plan the spec first, and plan the code only after the reviewer approved the spec.',
    'Before every approval, stop and ask the reviewer in this conversation, with a short summary of what they approve and what changed: approving or discarding a plan (xdev_squad_approve_plan, xdev_squad_discard_plan), answering a step or resolving a stage (xdev_squad_answer, xdev_squad_resolve, xdev_squad_request_changes), finishing a run (xdev_squad_finish_run), merging, pushing, and deploying (xdev_squad_merge, xdev_squad_push, xdev_squad_deploy), requests from teammates on the shared board (xdev_squad_team_answer; list them with xdev_squad_team_requests), account pools (xdev_squad_set_pool), and any needsConfirmation result (xdev_confirm).',
    'Call xdev_confirm with approve true, or an approval tool, only after the reviewer said yes to that exact request. When the answer is unclear, ask again.',
    bypass
      ? 'This session runs with bypass permissions: file edits and commands run without prompts, so keep them to the work the reviewer asked for. Approval tools still prompt; never approve on the reviewer\'s behalf.'
      : 'Never approve on the reviewer\'s behalf, and never ask them to turn on bypass permissions.',
    'Keep messages short: they are read on a phone. Lead with what needs the reviewer, then status.'
  ].join(' ');
}

/** The first message: report where the work stands, then wait. */
export const firstPrompt = 'Read the Squad board with xdev_squad_status and give me a short summary: what is running, what waits for my review, and what you suggest next. Then wait for me.';

/** What a session is started or continued with besides its name and mode. */
export interface SessionOptions {
  /** The Claude Code session id, so the conversation can be continued after VS Code restarts. */
  sessionId?: string;
  /** Folders besides the working directory that the session may read: the other folders of the workspace. */
  addDirs?: readonly string[];
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `--add-dir` takes several values, so each folder gets its own flag and an option with one value follows. */
function sessionStart(flag: '--session-id' | '--resume', options: SessionOptions): string[] {
  if (options.sessionId !== undefined && !uuid.test(options.sessionId)) throw new Error('The session id is not a UUID.');
  return [...(options.addDirs ?? []).flatMap(dir => ['--add-dir', dir]), ...(options.sessionId ? [flag, options.sessionId] : [])];
}

/** The CLI arguments, as an array so no shell quoting is involved. */
export function launchArguments(name: string, mode: string, project: string, bypass = false, options: SessionOptions = {}): string[] {
  return [...sessionStart('--session-id', options),
    '--remote-control', name, '--permission-mode', mode, '--append-system-prompt', reviewerPrompt(project, bypass), firstPrompt];
}

/**
 * The CLI arguments that continue a review after VS Code restarted: the saved conversation, with Remote Control and
 * the reviewer's rules again, and no first prompt, because the lead already reported.
 */
export function resumeArguments(name: string, mode: string, project: string, bypass: boolean, options: SessionOptions & { sessionId: string }): string[] {
  return [...sessionStart('--resume', options),
    '--remote-control', name, '--permission-mode', mode, '--append-system-prompt', reviewerPrompt(project, bypass)];
}

/** A Remote SDLC Review session that was open in this workspace, kept so the person can continue it after a restart. */
export interface RemoteReviewRecord {
  /** The Claude Code session id the review started under. */
  sessionId: string;
  /** `terminalProfileId` of the Claude Code account. */
  profileId: string;
  /** The folder the session started in, as a path on disk. */
  cwd: string;
  bypass: boolean;
  /** The Remote Control session name. */
  name: string;
}

export const remoteReviewsKey = 'xdevAi.remoteReviews';
const maxRemoteReviews = 5;

/** The valid records of a stored value, without duplicates, newest last. */
export function readRemoteReviews(value: unknown): RemoteReviewRecord[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: RemoteReviewRecord[] = [];
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const { sessionId, profileId, cwd, bypass, name } = item as Record<string, unknown>;
    if (typeof sessionId !== 'string' || !uuid.test(sessionId) || seen.has(sessionId)) continue;
    if (typeof profileId !== 'string' || !/^claude:[a-f0-9-]{36}$/.test(profileId)) continue;
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.length > 4096) continue;
    if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) continue;
    seen.add(sessionId);
    result.push({ sessionId, profileId, cwd, bypass: bypass === true, name });
  }
  return result.slice(-maxRemoteReviews);
}
