// Notion for shared project documents: Markdown to Notion blocks, the REST client, and the hosted MCP server.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  NotionClient, codeLanguage, documentBlocks, hasNotionServer, markdownToBlocks, notionPageId, reportTitle, richText, withNotionServer
} = require('../dist/notion.js');

const token = 'ntn_' + 'a'.repeat(40);
const parent = '0123456789abcdef0123456789abcdef';
const parentId = '01234567-89ab-cdef-0123-456789abcdef';

function plain(block) {
  return block[block.type].rich_text.map(item => item.text.content).join('');
}

test('Markdown becomes headings, lists, to-dos, quotes, code, dividers and paragraphs', () => {
  const blocks = markdownToBlocks([
    '# Title', '## Section', '#### Deep', '', 'First line', 'continues here.', '',
    '- one', '* two', '1. first', '2) second', '- [ ] open', '- [x] done', '', '> quoted', '> more', '', '---', '',
    '```ts', 'const a = 1;', '', 'const b = 2;', '```', '', '| a | b |', '|---|---|', '| 1 | 2 |'
  ].join('\r\n'));
  assert.deepEqual(blocks.map(block => block.type), [
    'heading_1', 'heading_2', 'heading_3', 'paragraph', 'bulleted_list_item', 'bulleted_list_item', 'numbered_list_item',
    'numbered_list_item', 'to_do', 'to_do', 'quote', 'divider', 'code', 'code'
  ]);
  assert.equal(plain(blocks[3]), 'First line continues here.');
  assert.equal(blocks[8].to_do.checked, false);
  assert.equal(blocks[9].to_do.checked, true);
  assert.equal(plain(blocks[10]), 'quoted more');
  assert.equal(blocks[12].code.language, 'typescript');
  assert.equal(plain(blocks[12]), 'const a = 1;\n\nconst b = 2;');
  assert.equal(blocks[13].code.language, 'plain text');
  assert.match(plain(blocks[13]), /^\| a \| b \|\n/);
  assert.ok(blocks.every(block => block.object === 'block'));
});

test('inline Markdown keeps bold, italic, code, strike and safe links only', () => {
  const items = richText('Use **bold**, *it*, _em_, `x()`, ~~old~~, [docs](https://example.com/a) and [bad](javascript:alert(1)).');
  const by = text => items.find(item => item.text.content === text);
  assert.equal(by('bold').annotations.bold, true);
  assert.equal(by('it').annotations.italic, true);
  assert.equal(by('em').annotations.italic, true);
  assert.equal(by('x()').annotations.code, true);
  assert.equal(by('old').annotations.strikethrough, true);
  assert.equal(by('docs').text.link.url, 'https://example.com/a');
  assert.ok(items.every(item => !item.text.link || item.text.link.url.startsWith('https:')));
  assert.equal(richText('snake_case_name and 2*3*4').map(item => item.text.content).join(''), 'snake_case_name and 2*3*4');
});

test('long text is split into the sizes Notion accepts', () => {
  const items = richText('x'.repeat(4500));
  assert.deepEqual(items.map(item => item.text.content.length), [2000, 2000, 500]);
  const code = documentBlocks('y'.repeat(250_000), 'json');
  assert.ok(code.length > 1);
  assert.ok(code.every(block => block.code.rich_text.length <= 100 && block.code.rich_text.every(item => item.text.content.length <= 2000)));
  assert.equal(code[0].code.language, 'json');
  assert.deepEqual(documentBlocks('a\n\nb', 'text').map(plain), ['a', 'b']);
});

test('code fence languages map to Notion names', () => {
  assert.equal(codeLanguage('sh'), 'shell');
  assert.equal(codeLanguage('C++ {.x}'), 'c++');
  assert.equal(codeLanguage('brainfuck'), 'plain text');
  assert.equal(codeLanguage(''), 'plain text');
});

test('a page id comes from a Notion link or an id', () => {
  assert.equal(notionPageId(parent), parentId);
  assert.equal(notionPageId(parentId.toUpperCase()), parentId);
  assert.equal(notionPageId(`https://www.notion.so/team/Project-Docs-${parent}?pvs=4`), parentId);
  assert.equal(notionPageId(`https://team.notion.site/Docs-${parent}#abc`), parentId);
  assert.throws(() => notionPageId(`https://evil.example/Docs-${parent}`), /notion\.so/);
  assert.throws(() => notionPageId(`http://www.notion.so/${parent}`), /notion\.so/);
  assert.throws(() => notionPageId('not a page'), /Notion page link or id/);
  assert.throws(() => notionPageId(undefined), /Notion page link or id/);
});

test('the SDLC report title names what the workflow started from', () => {
  assert.equal(reportTitle('# SDLC report\n\nGenerated x\n\nSpec: specs/001-health/spec.md · Health endpoint\n\n## Brief\n\nAdd it'), 'SDLC report · Health endpoint');
  assert.equal(reportTitle('# SDLC report\n\n## Brief\n\nAdd a   health endpoint\n'), 'SDLC report · Add a health endpoint');
  assert.equal(reportTitle(''), 'SDLC report');
});

function fakeNotion(children = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const path = url.replace('https://api.notion.com/v1', '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body, headers: init.headers });
    const reply = (status, data, headers = {}) => ({ ok: status < 400, status, headers: { get: name => headers[name] ?? null }, json: async () => data });
    if (init.method === 'GET' && path.startsWith('/blocks/')) {
      const id = path.split('/')[2];
      const all = children[id] ?? [];
      const cursor = new URL(`https://x${path}`).searchParams.get('start_cursor');
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + 100);
      return reply(200, { results: page, has_more: start + 100 < all.length, next_cursor: start + 100 < all.length ? String(start + 100) : null });
    }
    if (init.method === 'GET' && path.startsWith('/pages/')) {
      return reply(200, { id: path.split('/')[2], url: 'https://www.notion.so/page', properties: { title: { type: 'title', title: [{ plain_text: 'Docs' }] } } });
    }
    if (init.method === 'POST' && path === '/pages') return reply(200, { id: 'new-page', url: 'https://www.notion.so/new', properties: {} });
    return reply(200, {});
  };
  return { calls, fetch };
}

test('publishing a new document creates a child page and appends the rest in batches of 100', async () => {
  const { calls, fetch } = fakeNotion();
  const client = new NotionClient(token, fetch);
  const blocks = Array.from({ length: 250 }, (_, index) => markdownToBlocks(`- item ${index}`)[0]);
  const page = await client.publish(parentId, '  specs/001/spec.md ', blocks);
  assert.equal(page.created, true);
  assert.equal(page.title, 'specs/001/spec.md');
  const create = calls.find(call => call.method === 'POST');
  assert.deepEqual(create.body.parent, { page_id: parentId });
  assert.equal(create.body.properties.title.title[0].text.content, 'specs/001/spec.md');
  assert.equal(create.body.children.length, 100);
  assert.deepEqual(calls.filter(call => call.method === 'PATCH').map(call => [call.path, call.body.children.length]),
    [['/blocks/new-page/children', 100], ['/blocks/new-page/children', 50]]);
  assert.equal(calls[0].headers.Authorization, `Bearer ${token}`);
  assert.equal(calls[0].headers['Notion-Version'], '2022-06-28');
});

test('publishing again finds the page by title and replaces its content, keeping child pages', async () => {
  const content = Array.from({ length: 120 }, (_, index) => ({ id: `b${index}`, type: 'paragraph' }));
  const { calls, fetch } = fakeNotion({
    [parentId]: [{ id: 'other', type: 'child_page', child_page: { title: 'Other' } }, { id: 'p1', type: 'child_page', child_page: { title: 'Design' } }],
    p1: [...content, { id: 'kept', type: 'child_page', child_page: { title: 'Sub page' } }]
  });
  const page = await new NotionClient(token, fetch).publish(parentId, 'design', markdownToBlocks('# New'));
  assert.equal(page.created, false);
  assert.equal(page.id, 'p1');
  assert.equal(calls.some(call => call.method === 'POST'), false);
  const deleted = calls.filter(call => call.method === 'DELETE').map(call => call.path);
  assert.equal(deleted.length, 120);
  assert.ok(!deleted.includes('/blocks/kept'));
  const appended = calls.filter(call => call.method === 'PATCH');
  assert.deepEqual(appended.map(call => call.path), ['/blocks/p1/children']);
  assert.equal(appended[0].body.children[0].type, 'heading_1');
});

test('the client waits and retries when Notion limits the rate, and explains errors', async () => {
  let attempts = 0;
  const waits = [];
  const fetch = async () => {
    attempts++;
    if (attempts === 1) return { ok: false, status: 429, headers: { get: name => name === 'retry-after' ? '2' : null }, json: async () => ({}) };
    return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({ code: 'object_not_found', message: 'Could not find page.' }) };
  };
  const client = new NotionClient(token, fetch, async ms => { waits.push(ms); });
  await assert.rejects(client.page(parentId), error => error.status === 404 && /Could not find page\..*Connections/.test(error.message));
  assert.deepEqual(waits, [2000]);
  assert.throws(() => new NotionClient('short'), /integration secret/);
});

test('the Notion MCP server is added to .mcp.json and keeps other servers', () => {
  const text = withNotionServer(JSON.stringify({ mcpServers: { xdev_ai: { type: 'http', url: 'x' } }, other: 1 }));
  const data = JSON.parse(text);
  assert.deepEqual(data.mcpServers.notion, { type: 'http', url: 'https://mcp.notion.com/mcp' });
  assert.equal(data.mcpServers.xdev_ai.url, 'x');
  assert.equal(data.other, 1);
  assert.ok(text.endsWith('}\n'));
  assert.equal(hasNotionServer(text), true);
  assert.equal(hasNotionServer('{}'), false);
  assert.equal(hasNotionServer('nope'), false);
  assert.deepEqual(JSON.parse(withNotionServer(undefined)).mcpServers, { notion: { type: 'http', url: 'https://mcp.notion.com/mcp' } });
  assert.throws(() => withNotionServer('{'), /not valid JSON/);
  assert.throws(() => withNotionServer('{"mcpServers": []}'), /must be an object/);
});
