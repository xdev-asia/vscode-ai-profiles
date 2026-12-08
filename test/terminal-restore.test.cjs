const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { readOpenTerminals, sessionArguments, hasClaudeConversation, maxOpenTerminals } = require('../dist/terminal-restore.js');

const id = '11111111-2222-4333-8444-555555555555';
const session = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const account = '99999999-8888-4777-8666-555555555555';

test('stored terminals are validated and de-duplicated', () => {
  const record = { id, profileId: `claude:${account}`, bypass: false, cwd: 'file:///work', sessionId: session };
  assert.deepEqual(readOpenTerminals([record, record, null, 'x', { ...record, id: 'nope' },
    { ...record, id: session, profileId: 'other:1' }, { ...record, id: session, sessionId: '../x' }]), [record]);
  assert.deepEqual(readOpenTerminals([{ id, profileId: `codex:${account}`, bypass: 1 }]), [{ id, profileId: `codex:${account}`, bypass: false }]);
  assert.deepEqual(readOpenTerminals(undefined), []);
  const many = Array.from({ length: maxOpenTerminals + 5 }, (_, index) =>
    ({ id: `${String(index).padStart(8, '0')}-2222-4333-8444-555555555555`, profileId: `claude:${account}`, bypass: false }));
  assert.equal(readOpenTerminals(many).length, maxOpenTerminals);
  assert.equal(readOpenTerminals(many).at(-1).id, many.at(-1).id);
});

test('a session starts under its id and is resumed once it has a conversation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-restore-'));
  try {
    const claude = { provider: 'claude', name: 'A', configDir: join(root, 'claude') };
    const record = { id, profileId: `claude:${account}`, bypass: false, sessionId: session };
    assert.deepEqual(await sessionArguments(claude, record, false), ['--session-id', session]);
    assert.deepEqual(await sessionArguments(claude, record, true), ['--session-id', session]);
    await mkdir(join(claude.configDir, 'projects', 'E--work'), { recursive: true });
    await writeFile(join(claude.configDir, 'projects', 'E--work', `${session}.jsonl`), '{}\n');
    assert.equal(await hasClaudeConversation(claude.configDir, session), true);
    assert.equal(await hasClaudeConversation(claude.configDir, '../../x'), false);
    assert.deepEqual(await sessionArguments(claude, record, true), ['--resume', session]);
    assert.deepEqual(await sessionArguments(claude, record, false), ['--session-id', session]);

    const codex = { provider: 'codex', name: 'B', configDir: join(root, 'codex') };
    const other = { id, profileId: `codex:${account}`, bypass: false };
    assert.deepEqual(await sessionArguments(codex, other, true), []);
    await mkdir(join(codex.configDir, 'sessions', '2026'), { recursive: true });
    assert.deepEqual(await sessionArguments(codex, other, false), []);
    assert.deepEqual(await sessionArguments(codex, other, true), ['resume', '--last']);
    assert.deepEqual(await sessionArguments(codex, other, true, false), []);
    assert.deepEqual(await sessionArguments({ provider: 'gemini', name: 'C', configDir: root }, other, true), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
