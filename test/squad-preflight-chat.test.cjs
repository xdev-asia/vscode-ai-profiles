const assert = require('node:assert/strict');
const Module = require('node:module');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];
const idOf = index => `claude:0000000${index}-0000-0000-0000-000000000000`;

function memento() {
  const values = new Map();
  return { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

/** A Squad with an account per role, and a host that answers the check of the setup with `facts()`. */
async function setup(facts, { withCheck = true } = {}) {
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const store = new SquadStore(storage);
  const profiles = roleNames.map((role, index) => ({
    provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000`
  }));
  for (const [index, role] of roleNames.entries()) await store.save(role, { account: idOf(index), brief: '', status: 'Ready', blocker: '' });
  const asked = [];
  const host = {
    profiles: async () => profiles, executable: async () => '/bin/claude', folder: () => '/repo',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async () => '',
    worktrees: {
      async create(folder, id) { return { repo: folder, path: `${folder}/.wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
      async commit() { return { commit: 'c0ffee', stat: '', files: 0 }; }, async remove() {}, async changedFiles() { return []; }, async changes() { return []; }, async discard() {}
    },
    ...(withCheck ? { preflight: async (repos, signal) => { asked.push({ repos, signal }); return facts(repos); } } : {})
  };
  const chat = new SquadChat(storage, accounts, store, () => {}, host);
  return { chat, accounts, profiles, asked };
}

const plain = () => ({ repos: { '.': { verify: ['npm test'], allowed: ['npm test'] } } });
const tasks = [{ role: 'Implement', brief: 'Add GET /health. Run `npm test`.' }, { role: 'Review', brief: 'Review it' }];
const submit = chat => chat.submitPlan({ request: 'Add a health endpoint', summary: 'Two steps', tasks });
const settled = async chat => { for (let n = 0; n < 20 && chat.snapshot().plan?.preflight === 'running'; n++) await tick(); };

test('the findings are attached to the plan after it is saved, and the probe is asked once per submit', async () => {
  const { chat, asked } = await setup(() => ({ repos: { '.': { verify: [], allowed: ['npm test'] } } }));
  const plan = await submit(chat);
  assert.ok(chat.snapshot().plan, 'the plan is saved at once');
  assert.deepEqual(await chat.setupFor(plan.id, 1_000).then(found => found.map(finding => finding.code)), ['no-verify']);
  await settled(chat);
  assert.deepEqual(chat.snapshot().plan.preflight.map(finding => finding.code), ['no-verify']);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].repos, ['.']);
});

test('while the host works, the plan says running; an MCP client gets running after its wait, then the findings', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { chat } = await setup(async () => { await gate; return plain(); });
  const plan = await submit(chat);
  assert.equal(chat.snapshot().plan.preflight, 'running');
  assert.equal(await chat.setupFor(plan.id, 5), 'running');
  release();
  assert.deepEqual(await chat.setupFor(plan.id, 1_000), []);
  await settled(chat);
  assert.deepEqual(chat.snapshot().plan.preflight, []);
});

test('xdev_squad_submit_plan returns the findings as preflight', async t => {
  const original = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? { window: { showWarningMessage: async () => undefined } } : original.call(this, name, ...args);
  });
  const { xdevMcpTools } = require('../dist/mcp.js');
  const { chat, accounts, profiles } = await setup(() => ({ repos: { '.': { verify: [], allowed: ['npm test'] } } }));
  const host = { level: () => 'off', squadLevel: () => 'run', confirm: async () => false, audit: () => {} };
  const tool = xdevMcpTools(chat, accounts, { list: async () => profiles }, host).find(candidate => candidate.name === 'xdev_squad_submit_plan');
  const result = JSON.parse(JSON.stringify(await tool.run({ request: 'Add a health endpoint', summary: 'Two steps', tasks }, new AbortController().signal)));
  assert.ok(Array.isArray(result.preflight));
  assert.deepEqual(result.preflight.map(finding => [finding.level, finding.code]), [['warn', 'no-verify']]);
});

test('approval of a plan with a stop finding is refused and the plan stays; it goes through when the fault has passed', async () => {
  let stuck = true;
  const { chat, asked } = await setup(() => ({ shell: { stuck, repo: '.' }, ...plain() }));
  const plan = await submit(chat);
  assert.equal((await chat.setupFor(plan.id, 1_000))[0].code, 'shell');
  assert.equal(asked.length, 1);
  await assert.rejects(chat.approve(plan.id), /Git Bash could not start/);
  assert.equal(asked.length, 2, 'approving checks again');
  assert.equal(chat.snapshot().plan.id, plan.id, 'the plan stays pending');
  assert.equal(chat.snapshot().runs.length, 0);
  stuck = false;
  const started = await chat.approve(plan.id);
  await started.finished;
  assert.equal(asked.length, 3);
  assert.equal(chat.snapshot().plan, undefined);
  assert.equal(chat.snapshot().runs.length, 1);
});

test('warnings never block the approval', async () => {
  const { chat } = await setup(() => ({ repos: { '.': { verify: [], allowed: ['npm test'], service: 'xdevAi.squad.services["."] is not used: bad.' } } }));
  const plan = await submit(chat);
  assert.deepEqual((await chat.setupFor(plan.id, 1_000)).map(finding => finding.code), ['no-verify', 'service']);
  await (await chat.approve(plan.id)).finished;
  assert.equal(chat.snapshot().runs.length, 1);
});

test('a host without the check behaves as before', async () => {
  const { chat } = await setup(plain, { withCheck: false });
  const plan = await submit(chat);
  assert.equal(chat.setupOf(plan.id), undefined);
  assert.equal(await chat.setupFor(plan.id, 10), undefined);
  assert.equal(chat.snapshot().plan.preflight, undefined);
  await (await chat.approve(plan.id)).finished;
  assert.equal(chat.snapshot().runs.length, 1);
});

test('a check that throws gives no findings and blocks neither the submit nor the approval', async () => {
  const { chat } = await setup(() => { throw new Error('the probe broke'); });
  const plan = await submit(chat);
  assert.deepEqual(await chat.setupFor(plan.id, 1_000), []);
  await (await chat.approve(plan.id)).finished;
  assert.equal(chat.snapshot().runs.length, 1);
});

test('the check of the workspace lists every repository and compares the accounts of the roles', async () => {
  const { chat, asked } = await setup(repos => ({ repos: Object.fromEntries(repos.map(repo => [repo, { verify: [], allowed: [] }])) }));
  const { repositories, findings } = await chat.checkSetup();
  assert.deepEqual(repositories, ['.']);
  assert.deepEqual(findings.map(finding => finding.code), ['no-verify']);
  assert.equal(asked.length, 1);
});
