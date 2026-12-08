/**
 * Notion for shared project documents: Markdown turned into Notion blocks, a small client of the Notion REST API,
 * and the hosted Notion MCP server for the project's .mcp.json. Nothing here touches VS Code, so it is tested alone.
 */

export const notionApiUrl = 'https://api.notion.com/v1';
export const notionVersion = '2022-06-28';
export const notionMcpName = 'notion';
export const notionMcpUrl = 'https://mcp.notion.com/mcp';
export const notionIntegrationsUrl = 'https://www.notion.so/profile/integrations';

/** Notion refuses a rich text item longer than this, and more than this many blocks in one request. */
export const richTextLimit = 2000;
export const blockBatch = 100;
const richItemsPerBlock = 100;
const titleLimit = 200;

export interface RichText {
  type: 'text';
  text: { content: string; link?: { url: string } };
  annotations?: { bold?: boolean; italic?: boolean; code?: boolean; strikethrough?: boolean };
}

export interface NotionBlock {
  object: 'block';
  type: string;
  [key: string]: unknown;
}

const codeLanguages: Record<string, string> = {
  js: 'javascript', javascript: 'javascript', jsx: 'javascript', ts: 'typescript', typescript: 'typescript', tsx: 'typescript',
  py: 'python', python: 'python', json: 'json', sh: 'shell', bash: 'bash', shell: 'shell', zsh: 'shell', ps1: 'powershell',
  powershell: 'powershell', yaml: 'yaml', yml: 'yaml', html: 'html', xml: 'xml', css: 'css', scss: 'scss', sql: 'sql',
  md: 'markdown', markdown: 'markdown', java: 'java', go: 'go', rust: 'rust', rs: 'rust', c: 'c', cpp: 'c++', 'c++': 'c++',
  cs: 'c#', csharp: 'c#', php: 'php', rb: 'ruby', ruby: 'ruby', kotlin: 'kotlin', kt: 'kotlin', swift: 'swift', diff: 'diff',
  dockerfile: 'docker', docker: 'docker', graphql: 'graphql', mermaid: 'mermaid', toml: 'toml'
};

/** A Notion code language for a Markdown fence's info string; unknown ones become plain text. */
export function codeLanguage(info: string): string {
  return codeLanguages[info.trim().split(/\s+/)[0]?.toLowerCase() ?? ''] ?? 'plain text';
}

function chunks(text: string, size = richTextLimit): string[] {
  const parts: string[] = [];
  for (let index = 0; index < text.length; index += size) parts.push(text.slice(index, index + size));
  return parts;
}

function item(content: string, annotations?: RichText['annotations'], url?: string): RichText[] {
  return chunks(content).map(part => ({
    type: 'text', text: { content: part, ...(url ? { link: { url } } : {}) }, ...(annotations ? { annotations } : {})
  }));
}

function safeUrl(input: string): string | undefined {
  try {
    const url = new URL(input);
    return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rich text for one line of Markdown: **bold**, *italic* or _italic_, `code`, ~~strike~~ and [links](https://…).
 * Only http, https and mailto links are kept as links; other targets stay as text. Long text is split into items
 * Notion accepts.
 */
export function richText(text: string): RichText[] {
  const result: RichText[] = [];
  const pattern = /`([^`]+)`|\*\*(.+?)\*\*|~~(.+?)~~|\[([^\]]+)\]\(([^)\s]+)\)|(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])|(?<![\w_])_([^_\s][^_]*?)_(?![\w_])/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) result.push(...item(text.slice(last, match.index)));
    const [whole, code, bold, strike, label, href, star, underscore] = match;
    if (code !== undefined) result.push(...item(code, { code: true }));
    else if (bold !== undefined) result.push(...item(bold, { bold: true }));
    else if (strike !== undefined) result.push(...item(strike, { strikethrough: true }));
    else if (label !== undefined) {
      const url = safeUrl(href);
      result.push(...item(url ? label : whole, undefined, url));
    } else result.push(...item(star ?? underscore, { italic: true }));
    last = match.index + whole.length;
  }
  if (last < text.length) result.push(...item(text.slice(last)));
  return result;
}

function textBlock(type: string, rich: RichText[], extra: Record<string, unknown> = {}): NotionBlock[] {
  // A block holds at most 100 rich text items; longer text continues in another block of the same type.
  const blocks: NotionBlock[] = [];
  for (let index = 0; index < Math.max(rich.length, 1); index += richItemsPerBlock) {
    blocks.push({ object: 'block', type, [type]: { rich_text: rich.slice(index, index + richItemsPerBlock), ...extra } });
  }
  return blocks;
}

function code(content: string, language: string): NotionBlock[] {
  return textBlock('code', item(content || ' '), { language });
}

/**
 * Notion blocks for a Markdown document: headings, bulleted, numbered and to-do lists, quotes, code fences,
 * dividers, tables (kept as text in a code block) and paragraphs. Nested lists are flattened.
 */
export function markdownToBlocks(markdown: string): NotionBlock[] {
  const blocks: NotionBlock[] = [];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push(...textBlock('paragraph', richText(paragraph.join(' '))));
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = /^\s*(```+|~~~+)\s*(.*)$/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      for (index++; index < lines.length && !lines[index].trimStart().startsWith(fence[1]); index++) body.push(lines[index]);
      blocks.push(...code(body.join('\n'), codeLanguage(fence[2])));
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      const table: string[] = [];
      for (; index < lines.length && /^\s*\|.*\|\s*$/.test(lines[index]); index++) table.push(lines[index].trim());
      index--;
      blocks.push(...code(table.join('\n'), 'plain text'));
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(heading[1].length, 3);
      blocks.push(...textBlock(`heading_${level}`, richText(heading[2])));
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      blocks.push({ object: 'block', type: 'divider', divider: {} });
      continue;
    }
    const todo = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (todo) {
      flush();
      blocks.push(...textBlock('to_do', richText(todo[2]), { checked: todo[1] !== ' ' }));
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flush();
      blocks.push(...textBlock('bulleted_list_item', richText(bullet[1])));
      continue;
    }
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (numbered) {
      flush();
      blocks.push(...textBlock('numbered_list_item', richText(numbered[1])));
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const body = [quote[1]];
      for (; index + 1 < lines.length && /^\s*>/.test(lines[index + 1]); index++) body.push(lines[index + 1].replace(/^\s*>\s?/, ''));
      blocks.push(...textBlock('quote', richText(body.join(' ').trim())));
      continue;
    }
    paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

/** Blocks for a document of a given kind: Markdown is converted, other kinds are kept as code. */
export function documentBlocks(content: string, kind: 'markdown' | 'html' | 'text' | 'json' = 'markdown'): NotionBlock[] {
  if (kind === 'markdown') return markdownToBlocks(content);
  if (kind === 'text') return content.split(/\n{2,}/).filter(part => part.trim()).flatMap(part => textBlock('paragraph', item(part.trim())));
  return code(content, kind);
}

/** The id of a Notion page from its link or its id, with dashes. */
export function notionPageId(input: unknown): string {
  const text = typeof input === 'string' ? input.trim() : '';
  let candidate = text;
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new Error('Enter a Notion page link or id.');
    }
    if (url.protocol !== 'https:' || !/(^|\.)notion\.(so|site)$/i.test(url.hostname)) throw new Error('Enter a link to a page on notion.so.');
    // A link to a block inside a page carries the page's id in the path and the block's after "#".
    candidate = url.pathname.split('/').pop() ?? '';
  }
  const hex = /([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(candidate)?.[1]?.replace(/-/g, '').toLowerCase();
  if (!hex) throw new Error('Enter a Notion page link or id.');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A page title Notion accepts: one line, at most 200 characters. */
export function notionTitle(input: string): string {
  const title = input.replace(/\s+/g, ' ').trim().slice(0, titleLimit);
  if (!title) throw new Error('Give the Notion page a title.');
  return title;
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

export interface NotionPage {
  id: string;
  url: string;
  title: string;
}

interface RawPage {
  id: string;
  url?: string;
  archived?: boolean;
  in_trash?: boolean;
  properties?: Record<string, { type?: string; title?: { plain_text?: string }[] }>;
}

function pageOf(raw: RawPage): NotionPage {
  const title = Object.values(raw.properties ?? {}).find(property => property?.type === 'title')?.title?.map(part => part.plain_text ?? '').join('') ?? '';
  return { id: raw.id, url: raw.url ?? `https://www.notion.so/${raw.id.replace(/-/g, '')}`, title };
}

export class NotionError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

/**
 * The Notion REST API with an integration token. A page is shared by title under one parent page: publishing a
 * document again finds the child page with its title and replaces its content, so its link stays the same and
 * every teammate who publishes updates the same page.
 */
export class NotionClient {
  constructor(private readonly token: string, private readonly fetcher: Fetch = fetch as unknown as Fetch,
    private readonly wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))) {
    if (!/^\S{20,300}$/.test(token)) throw new Error('Enter the Notion integration secret.');
  }

  async request<T>(method: string, path: string, body?: unknown, attempt = 0): Promise<T> {
    const response = await this.fetcher(`${notionApiUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, 'Notion-Version': notionVersion, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000)
    });
    // Notion answers 429 past about three requests a second, and tells how long to wait.
    if (response.status === 429 && attempt < 3) {
      const seconds = Number(response.headers.get('retry-after'));
      await this.wait(Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 30) * 1000 : 1000 * (attempt + 1));
      return this.request<T>(method, path, body, attempt + 1);
    }
    const data = await response.json().catch(() => ({})) as { message?: unknown; code?: unknown };
    if (!response.ok) {
      const code = typeof data.code === 'string' ? data.code : undefined;
      const detail = typeof data.message === 'string' ? data.message.slice(0, 300) : `HTTP ${response.status}`;
      const hint = response.status === 401 ? ' Check the integration secret.'
        : response.status === 404 ? ' Share the page with the integration: open the page in Notion, then ••• › Connections.' : '';
      throw new NotionError(`Notion: ${detail}${hint}`, response.status, code);
    }
    return data as T;
  }

  async page(id: string): Promise<NotionPage & { archived: boolean }> {
    const raw = await this.request<RawPage>('GET', `/pages/${id}`);
    return { ...pageOf(raw), archived: Boolean(raw.archived || raw.in_trash) };
  }

  /** The child pages of a page, by title. */
  async childPages(parent: string): Promise<{ id: string; title: string }[]> {
    const pages: { id: string; title: string }[] = [];
    let cursor: string | undefined;
    do {
      const list = await this.request<{ results: { id: string; type: string; child_page?: { title?: string } }[]; has_more?: boolean; next_cursor?: string | null }>(
        'GET', `/blocks/${parent}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`);
      for (const block of list.results ?? []) {
        if (block.type === 'child_page') pages.push({ id: block.id, title: block.child_page?.title ?? '' });
      }
      cursor = list.has_more && list.next_cursor ? list.next_cursor : undefined;
    } while (cursor);
    return pages;
  }

  private async append(id: string, blocks: readonly NotionBlock[]): Promise<void> {
    for (let index = 0; index < blocks.length; index += blockBatch) {
      await this.request('PATCH', `/blocks/${id}/children`, { children: blocks.slice(index, index + blockBatch) });
    }
  }

  /** Removes the content of a page. Child pages are documents of their own, published under it by someone; they are kept. */
  private async clear(id: string): Promise<void> {
    const blocks: string[] = [];
    let cursor: string | undefined;
    do {
      const list = await this.request<{ results: { id: string; type: string }[]; has_more?: boolean; next_cursor?: string | null }>(
        'GET', `/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`);
      blocks.push(...(list.results ?? []).filter(block => block.type !== 'child_page' && block.type !== 'child_database').map(block => block.id));
      cursor = list.has_more && list.next_cursor ? list.next_cursor : undefined;
    } while (cursor);
    for (const block of blocks) await this.request('DELETE', `/blocks/${block}`);
  }

  /** Creates the child page with this title under the parent, or replaces the content of the one that has it. */
  async publish(parent: string, title: string, blocks: readonly NotionBlock[]): Promise<NotionPage & { created: boolean }> {
    const name = notionTitle(title);
    const existing = (await this.childPages(parent)).find(page => page.title.trim().toLowerCase() === name.toLowerCase());
    if (existing) {
      await this.clear(existing.id);
      await this.append(existing.id, blocks);
      const page = await this.page(existing.id);
      return { ...page, title: name, created: false };
    }
    const raw = await this.request<RawPage>('POST', '/pages', {
      parent: { page_id: parent },
      properties: { title: { title: [{ type: 'text', text: { content: name } }] } },
      children: blocks.slice(0, blockBatch)
    });
    await this.append(raw.id, blocks.slice(blockBatch));
    return { ...pageOf(raw), title: name, created: true };
  }
}

/**
 * The folder's `.mcp.json` with the hosted Notion MCP server added; other servers and keys are kept. The server
 * signs in with OAuth in the agent, so the file holds no secret and is safe to keep in the project.
 */
export function withNotionServer(text: string | undefined): string {
  let data: Record<string, unknown> = {};
  if (text?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('.mcp.json is not valid JSON. Fix it, then add Notion again.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('.mcp.json must hold a JSON object.');
    data = parsed as Record<string, unknown>;
  }
  const existing = data.mcpServers;
  if (existing !== undefined && (!existing || typeof existing !== 'object' || Array.isArray(existing))) {
    throw new Error('"mcpServers" in .mcp.json must be an object.');
  }
  const servers = { ...(existing as Record<string, unknown> | undefined), [notionMcpName]: { type: 'http', url: notionMcpUrl } };
  return `${JSON.stringify({ ...data, mcpServers: servers }, null, 2)}\n`;
}

/** True when the `.mcp.json` text has a server named notion. */
export function hasNotionServer(text: string | undefined): boolean {
  try {
    const servers = (JSON.parse(text ?? '') as { mcpServers?: unknown })?.mcpServers;
    return Boolean(servers && typeof servers === 'object' && Object.hasOwn(servers, notionMcpName));
  } catch {
    return false;
  }
}

/** A page title for an SDLC report: what the workflow started from, so each workflow gets its own page. */
export function reportTitle(report: string): string {
  const lines = report.replace(/\r\n?/g, '\n').split('\n');
  const from = lines.find(line => /^(Spec|Issue): /.test(line))?.split(' · ').slice(1).join(' · ').trim();
  const brief = lines[lines.indexOf('## Brief') + 2]?.trim();
  const subject = (from || (lines.includes('## Brief') ? brief : '') || '').replace(/\s+/g, ' ').slice(0, 80).trim();
  return notionTitle(subject ? `SDLC report · ${subject}` : 'SDLC report');
}
