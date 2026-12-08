/**
 * GitHub Spec Kit (https://github.com/github/spec-kit): the `specify` CLI sets a folder up with spec-driven commands
 * for an AI agent, and each feature gets specs/<feature>/spec.md. A spec starts an SDLC workflow: its text becomes the
 * brief, and its functional requirements and success criteria the first Requirements draft.
 */
import { constants } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import type { TerminalProvider } from './terminal-profiles';

/** The --integration key `specify` uses for each agent xDev AI launches. */
export const specKitIntegrations: Record<TerminalProvider, string> = { claude: 'claude', codex: 'codex', gemini: 'gemini' };

/** Where to install the `specify` CLI and how. */
export const specKitInstallUrl = 'https://github.github.io/spec-kit/installation.html';
export const specKitInstallCommand = 'uv tool install specify-cli';

/** The spec-driven commands, in the order Spec Kit documents them. */
export const specKitCommands = ['constitution', 'specify', 'clarify', 'plan', 'tasks', 'analyze', 'implement'] as const;

export interface SpecRequirement {
  /** FR-001, SC-001, and the like, as the spec writes them. */
  id: string;
  text: string;
}

export interface ParsedSpec {
  title: string;
  /** "P1 Title" for each user story. */
  stories: string[];
  requirements: SpecRequirement[];
  /** [NEEDS CLARIFICATION: …] markers left in the spec. */
  clarifications: number;
}

/** A spec read from a workspace: its path from the folder root, its text, and the other Markdown files next to it. */
export interface SpecSource {
  path: string;
  text: string;
  files?: readonly string[];
}

const requirementLimit = 50;
const requirementTextLimit = 500;

/**
 * The arguments for `specify`: `init --here` for a folder without Spec Kit, and `integration install` to add an
 * agent to a folder that already has a .specify folder.
 */
export function specifyArguments(provider: TerminalProvider, platform: NodeJS.Platform, installed: boolean): string[] {
  const key = specKitIntegrations[provider];
  return installed
    ? ['integration', 'install', key]
    : ['init', '--here', '--integration', key, '--script', platform === 'win32' ? 'ps' : 'sh'];
}

/**
 * A spec path from the folder root, as specs/<feature>/spec.md. Accepts the feature folder alone, with or without
 * specs/, and backslashes. Throws for anything that leaves specs/<feature>/.
 */
export function specPathOf(input: unknown): string {
  const invalid = () => new Error('Enter a spec as specs/<feature>/spec.md or the feature folder name.');
  if (typeof input !== 'string') throw invalid();
  let text = input.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!text || text.length > 300) throw invalid();
  if (!text.startsWith('specs/')) text = `specs/${text}`;
  if (!text.endsWith('/spec.md')) text = `${text}/spec.md`;
  const match = /^specs\/([\w.-]+)\/spec\.md$/.exec(text);
  if (!match || match[1] === '.' || match[1] === '..') throw invalid();
  return text;
}

/** Reads a Spec Kit spec.md: title, user stories, FR and SC items, and open clarification markers. */
export function parseSpec(text: string, path: string): ParsedSpec {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const heading = lines.map(line => /^#\s+(.+?)\s*#*\s*$/.exec(line)?.[1]).find(Boolean);
  const folder = path.split('/').at(-2) ?? path;
  const title = (heading?.replace(/^Feature Specification:\s*/i, '').trim() || folder).slice(0, 300);
  const stories: string[] = [];
  const requirements: SpecRequirement[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const story = /^#{2,4}\s+User Story\s+\d+\s*[-–—:]\s*(.+?)\s*(?:\((?:Priority:\s*)?(P\d+)\))?\s*$/i.exec(line);
    if (story) stories.push(story[2] ? `${story[2].toUpperCase()} ${story[1]}` : story[1]);
    const item = /^\s*[-*+]\s+\*\*([A-Z]{2,4}-\d{1,4}):?\*\*:?\s*(.+)$/.exec(line);
    if (item && !seen.has(item[1]) && requirements.length < requirementLimit) {
      seen.add(item[1]);
      requirements.push({ id: item[1], text: item[2].trim().slice(0, requirementTextLimit) });
    }
  }
  return { title, stories: stories.slice(0, 20), requirements, clarifications: (text.match(/\[NEEDS CLARIFICATION\b/gi) ?? []).length };
}

/** A first Requirements draft from a spec, in the REQ-n form the workflow reads; each line keeps its spec id. */
export function specRequirementsDraft(spec: ParsedSpec, path: string): string | undefined {
  if (!spec.requirements.length) return undefined;
  const open = spec.clarifications
    ? ['', `Note: the spec still has ${spec.clarifications} [NEEDS CLARIFICATION] marker${spec.clarifications === 1 ? '' : 's'}. Resolve them (Spec Kit: /speckit.clarify) before approving Requirements.`]
    : [];
  return [`Requirements from ${path}:`, '', ...spec.requirements.map((item, index) => `REQ-${index + 1}: ${item.id} ${item.text}`), ...open].join('\n');
}

/** The brief of a workflow started from a spec: title, path, the files next to it, then the spec, cut to `limit`. */
export function specBrief(spec: ParsedSpec, path: string, text: string, files: readonly string[], limit: number): string {
  const head = `${spec.title}\n\nSpec: ${path}${files.length ? `\nAlso in the feature folder: ${files.join(', ')}` : ''}`;
  const body = text.replace(/\r\n?/g, '\n').trim();
  const room = Math.max(0, limit - head.length - 2);
  if (!body || room < 2) return head.slice(0, limit);
  return `${head}\n\n${body.length > room ? `${body.slice(0, room - 1)}…` : body}`;
}

/**
 * The workspace folder a Spec Kit request is for: the one named, or the only one. A workspace with several folders
 * needs the name, and a name that is not one of them is refused, so a request never leaves the workspace.
 */
export function specKitFolder<T extends { name: string }>(folders: readonly T[], name?: string): T {
  if (!folders.length) throw new Error('Open a local folder to use GitHub Spec Kit.');
  const wanted = typeof name === 'string' ? name.trim() : '';
  const names = folders.map(folder => folder.name).join(', ');
  if (!wanted) {
    if (folders.length > 1) throw new Error(`This workspace has several folders. Name one of them: ${names}.`);
    return folders[0];
  }
  const found = folders.find(folder => folder.name === wanted);
  if (!found) throw new Error(`“${wanted.slice(0, 100)}” is not a folder of this workspace. Its folders: ${names}.`);
  return found;
}

const specFileLimit = 1024 * 1024;

const missing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** Whether `specify init` already ran in a folder: it writes a .specify folder there. */
export async function hasSpecKit(folder: string): Promise<boolean> {
  try {
    return (await stat(join(folder, '.specify'))).isDirectory();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/** The specs of a folder, specs/<feature>/spec.md, newest feature number last. */
export async function listSpecs(folder: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(folder, 'specs'), { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[\w.-]+$/.test(entry.name)) continue;
    try {
      if ((await stat(join(folder, 'specs', entry.name, 'spec.md'))).isFile()) found.push(`specs/${entry.name}/spec.md`);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return found.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}

/** Reads specs/<feature>/spec.md from a folder, with the names of the other Markdown files next to it. */
export async function readSpecFile(folder: string, input: unknown): Promise<SpecSource> {
  const path = specPathOf(input);
  const file = join(folder, ...path.split('/'));
  let text: string;
  try {
    const info = await stat(file);
    if (!info.isFile()) throw Object.assign(new Error(), { code: 'ENOENT' });
    if (info.size > specFileLimit) throw new Error(`${path} is larger than 1 MB.`);
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) throw new Error(`${path} was not found. Write it with Spec Kit (/speckit.specify) first.`);
    throw error;
  }
  const files = (await readdir(dirname(file), { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name !== 'spec.md' && /\.md$/i.test(entry.name))
    .map(entry => entry.name)
    .sort()
    .slice(0, 20);
  return { path, text, files };
}

/** The specify CLI on PATH or where `uv tool install` puts it (~/.local/bin). */
export async function findSpecify(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const names = platform === 'win32' ? ['specify.exe', 'specify.cmd'] : ['specify'];
  const folders = [join(homedir(), '.local', 'bin'), ...(env.PATH ?? env.Path ?? '').split(delimiter)
    .map(folder => folder.replace(/^"(.*)"$/, '$1')).filter(isAbsolute)];
  for (const candidate of new Set(folders.flatMap(folder => names.map(name => join(folder, name))))) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return undefined;
}
