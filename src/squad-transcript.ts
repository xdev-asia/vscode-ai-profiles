import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describeTool, shortPath } from './squad-worker';

export type TranscriptKind = 'prompt' | 'text' | 'tool' | 'result' | 'error';

/** One thing a worker was told, said, or did in a Claude Code or Codex session. */
export interface TranscriptItem {
  kind: TranscriptKind;
  text: string;
  time?: number;
}

const textLimit = 6_000;
const resultLimit = 2_000;
/** A session file larger than this is not read into memory. */
const fileLimit = 40 * 1024 * 1024;

const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}\n… (${(text.length - limit).toLocaleString('en-US')} more characters)` : text;

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' ? String((part as { text?: unknown }).text ?? '') : '').filter(Boolean).join('\n');
}

/**
 * Reads the lines of a Claude Code session file (JSON Lines) as a transcript: what the worker was asked, what
 * it said, each tool it called, and what failed. Thinking, bookkeeping lines, and the work of sub-agents are
 * left out. File paths are shown relative to `cwd`, the worktree.
 */
export function parseTranscript(text: string, cwd: string): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  /** Tool calls that are not listed, so their results are not listed either. */
  const unlisted = new Set<string>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!entry || (entry.type !== 'user' && entry.type !== 'assistant') || entry.isSidechain || entry.isMeta) continue;
    const stamp = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    const time = Number.isFinite(stamp) ? { time: stamp } : {};
    const content = (entry.message as { content?: unknown } | undefined)?.content;
    const add = (kind: TranscriptKind, value: string, limit: number) => {
      const trimmed = value.trim();
      if (trimmed) items.push({ kind, text: clip(trimmed, limit), ...time });
    };
    if (typeof content === 'string') {
      add(entry.type === 'user' ? 'prompt' : 'text', content, textLimit);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content as Record<string, unknown>[]) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') {
        // Claude Code writes this line itself after a report; it says nothing about the work.
        if (String(block.text ?? '').trim() !== 'No response requested.') add(entry.type === 'user' ? 'prompt' : 'text', String(block.text ?? ''), textLimit);
      } else if (block.type === 'tool_use') {
        const call = describeTool(block.name, block.input, cwd);
        if (call) add('tool', `${call.kind}: ${call.text}`, 600);
        // The report itself is a tool call; its content is the step's summary, shown elsewhere.
        else if (typeof block.id === 'string') unlisted.add(block.id);
      } else if (block.type === 'tool_result' && !unlisted.has(String(block.tool_use_id))) {
        add(block.is_error ? 'error' : 'result', blockText(block.content), resultLimit);
      }
    }
  }
  return items;
}

/** The command of a Codex item: the last argument of the shell Codex starts, or the words of the command itself. */
function codexItemCommand(command: unknown): string {
  if (typeof command === 'string') return command;
  if (!Array.isArray(command)) return '';
  const words = command.filter((word): word is string => typeof word === 'string');
  return /(?:powershell|pwsh|bash|zsh|sh)(?:\.exe)?$/i.test(words[0] ?? '') && words.length > 2 ? words[words.length - 1] : words.join(' ');
}

/**
 * Reads the lines of a Codex session file (a "rollout", JSON Lines) as a transcript: what the worker was asked,
 * what it said, each command it ran with its output, and each file it changed. The file also holds Codex's own
 * instructions, tool definitions and token counts; those are left out. File paths are shown relative to `cwd`.
 */
export function parseCodexTranscript(text: string, cwd: string): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let entry: { timestamp?: unknown; type?: unknown; payload?: { type?: unknown; item?: Record<string, unknown> } };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue;
    }
    const item = entry?.type === 'event_msg' && entry.payload?.type === 'item_completed' ? entry.payload.item : undefined;
    if (!item || typeof item !== 'object') continue;
    const stamp = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
    const time = Number.isFinite(stamp) ? { time: stamp } : {};
    const add = (kind: TranscriptKind, value: string, limit: number) => {
      const trimmed = value.trim();
      if (trimmed) items.push({ kind, text: clip(trimmed, limit), ...time });
    };
    const said = () => Array.isArray(item.content)
      ? item.content.map(part => String((part as { text?: unknown })?.text ?? '')).filter(Boolean).join('\n') : '';
    switch (item.type) {
      case 'UserMessage': add('prompt', said(), textLimit); break;
      case 'AgentMessage': add('text', said(), textLimit); break;
      case 'CommandExecution': {
        add('tool', `run: ${codexItemCommand(item.command).replace(/\s+/g, ' ').slice(0, 400)}`, 600);
        const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
        const failed = item.status === 'declined' || item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0);
        if (item.status === 'declined') add('error', output || 'The sandbox refused this command.', resultLimit);
        else if (output.trim() || failed) add(failed ? 'error' : 'result', output || `Exit code ${String(item.exit_code ?? 'unknown')}`, resultLimit);
        break;
      }
      case 'FileChange': {
        const changes = item.changes && typeof item.changes === 'object' ? Object.keys(item.changes) : [];
        for (const path of changes) add('tool', `edit: ${shortPath(path, cwd)}`, 600);
        if (item.status === 'failed') add('error', String(item.stderr ?? item.stdout ?? 'The change was not applied.'), resultLimit);
        break;
      }
      default:
    }
  }
  return items;
}

/**
 * The file Codex keeps for one session: `sessions/<year>/<month>/<day>/rollout-<time>-<session id>.jsonl` in the
 * account's folder. Only names are read to find it.
 */
export async function codexSessionFile(configDir: string, sessionId: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9][\w-]{0,79}$/.test(sessionId)) return undefined;
  // The whole name: an id that is the end of another session's id must not find that session's file.
  const wanted = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${sessionId}\\.jsonl$`);
  const numbered = async (folder: string) => (await readdir(folder).catch(() => [] as string[])).filter(name => /^\d{1,4}$/.test(name)).sort().reverse();
  const root = join(configDir, 'sessions');
  // The newest days first: a session that is asked for is usually a recent one.
  for (const year of await numbered(root)) {
    for (const month of await numbered(join(root, year))) {
      for (const day of await numbered(join(root, year, month))) {
        const names = await readdir(join(root, year, month, day)).catch(() => [] as string[]);
        const name = names.find(candidate => wanted.test(candidate));
        if (name) return join(root, year, month, day, name);
      }
    }
  }
  return undefined;
}

/** Deletes the session files of these Codex sessions in one account's folder. Sessions already gone are skipped. */
export async function removeCodexSessions(configDir: string, sessionIds: readonly string[]): Promise<void> {
  for (const id of new Set(sessionIds)) {
    const file = await codexSessionFile(configDir, id);
    if (file) await rm(file, { force: true }).catch(() => undefined);
  }
}

async function sessionText(file: string | undefined): Promise<string> {
  const info = file ? await stat(file).catch(() => undefined) : undefined;
  if (!file || !info) throw new Error('The transcript of this session is no longer on disk.');
  if (info.size > fileLimit) throw new Error('The transcript of this session is too large to show. Resume the session in a terminal instead.');
  return readFile(file, 'utf8');
}

export async function readTranscript(file: string, cwd: string): Promise<TranscriptItem[]> {
  return parseTranscript(await sessionText(file), cwd);
}

/** The transcript of one Codex session of the account whose folder is `configDir`. */
export async function readCodexTranscript(configDir: string, sessionId: string, cwd: string): Promise<TranscriptItem[]> {
  return parseCodexTranscript(await sessionText(await codexSessionFile(configDir, sessionId)), cwd);
}

const headings: Record<TranscriptKind, string> = { prompt: 'Asked', text: 'Worker', tool: 'Tool', result: 'Result', error: 'Failed' };

/** The transcript as a Markdown document for the editor. Tool results are folded into code blocks. */
export function transcriptMarkdown(title: string, items: readonly TranscriptItem[]): string {
  const fence = (text: string) => {
    // A fence longer than any run of backticks inside the text, so the text cannot close it.
    const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(match => match[0].length));
    const marks = '`'.repeat(longest + 1);
    return `${marks}text\n${text}\n${marks}`;
  };
  const parts = items.map(item => {
    if (item.kind === 'tool') return `- \`${item.text.replace(/`/g, '\'')}\``;
    if (item.kind === 'result' || item.kind === 'error') return `**${headings[item.kind]}**\n\n${fence(item.text)}`;
    return `### ${headings[item.kind]}\n\n${item.kind === 'prompt' ? fence(item.text) : item.text}`;
  });
  return `# ${title}\n\n${items.length ? parts.join('\n\n') : 'This session has no messages.'}\n`;
}
