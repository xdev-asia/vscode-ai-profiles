const assert = require('node:assert/strict');
const Module = require('node:module');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];
const idOf = index => `claude:0000000${index}-0000-0000-0000-000000000000`;
const claude = index => ({ provider: 'claude', name: `Account ${index}`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000` });

/**
 * A Squad whose host answers the check of the setup with `facts(repos)` and the probe of the shell with `stuck()`.
 * `profiles` are the accounts; `seats` the account index of each role (a role of its own by default).
 */
async function setup({ facts, stuck = () => false, withCheck = true, profiles, seats, options, repositories } = {}) {
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const store = new SquadStore(storage);
  profiles ??= roleNames.map((_, index) => claude(index));
  for (const [index, role] of roleNames.entries()) {
    await store.save(role, { account: profiles[seats ? seats[index] : index] ? `${profiles[seats ? seats[index] : index].provider}:${profiles[seats ? seats[index] : index].configDir.split('/').at(-1)}` : '', brief: '', status: 'Ready', blocker: '' });
  }
  const asked = [];
  const probes = [];
  const created = [];
  const host = {
    profiles: async () => profiles, executable: async () => '/bin/claude', folder: () => '/repo',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async () => '',
    ...(options ? { options: () => options } : {}),
    ...(repositories ? { repositories: async () => repositories } : {}),
    worktrees: {
      async create(folder, id) { created.push(folder); return { repo: folder, path: `${folder}/.wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
      async commit() { return { commit: 'c0ffee', stat: '', files: 0 }; }, async remove() {}, async changedFiles() { return []; }, async changes() { return []; }, async discard() {}
    },
    ...(withCheck ? {
      preflight: async repos => { asked.push(repos); return (facts ?? plain)(repos); },
      shellStuck: async (repo, signal) => { probes.push({ repo, signal }); return stuck(probes.length); }
    } : {})
  };
  const chat = new SquadChat(storage, accounts, store, () => {}, host);
  return { chat, accounts, profiles, asked, probes, created };
}

function memento() {
  const values = new Map();
  return { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

const plain = repos => ({ repos: Object.fromEntries(repos.map(repo => [repo, { verify: ['npm test'], allowed: ['npm test'] }])) });
const tasks = [{ role: 'Implement', brief: 'Add GET /health. Run `npm test`.' }, { role: 'Review', brief: 'Review it' }];
const submit = (chat, list = tasks, extra = {}) => chat.submitPlan({ request: 'Add a health endpoint', summary: 'Two steps', tasks: list, ...extra });
const settled = async chat => { for (let n = 0; n < 20 && chat.snapshot().plan?.preflight === 'running'; n++) await tick(); };
const codes = found => found.map(finding => finding.code);

test('the findings are attached to the plan after it is saved, and the facts and the probe are asked once per submit', async () => {
  const { chat, asked, probes } = await setup({ facts: () => ({ repos: { '.': { verify: [], allowed: ['npm test'] } } }) });
  const plan = await submit(chat);
  assert.ok(chat.snapshot().plan, 'the plan is saved at once');
  assert.deepEqual(codes(await chat.setupFor(plan.id, 1_000)), ['no-verify']);
  await settled(chat);
  assert.deepEqual(chat.snapshot().plan.preflight.map(finding => finding.code), ['no-verify']);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0], ['.']);
  assert.deepEqual(probes.map(probe => probe.repo), ['.']);
});

test('while the host works, the plan says running; an MCP client gets running after its wait, then the findings', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { chat } = await setup({ facts: async () => { await gate; return plain(['.']); } });
  const plan = await submit(chat);
  assert.equal(chat.snapshot().plan.preflight, 'running');
  assert.equal(await chat.setupFor(plan.id, 5), 'running');
  release();
  assert.deepEqual(await chat.setupFor(plan.id, 1_000), []);
  await settled(chat);
  assert.deepEqual(chat.snapshot().plan.preflight, []);
});

function mcpTool(t, { chat, accounts, profiles }, name) {
  const original = Module._load;
  t.mock.method(Module, '_load', function (request, ...args) {
    return request === 'vscode' ? { window: { showWarningMessage: async () => undefined } } : original.call(this, request, ...args);
  });
  const { xdevMcpTools } = require('../dist/mcp.js');
  const host = { level: () => 'off', squadLevel: () => 'run', confirm: async () => false, audit: () => {} };
  const tool = xdevMcpTools(chat, accounts, { list: async () => profiles }, host).find(candidate => candidate.name === name);
  return async args => JSON.parse(JSON.stringify(await tool.run(args, new AbortController().signal)));
}

test('xdev_squad_submit_plan returns the findings as preflight, and xdev_squad_status reads them later', async t => {
  const made = await setup({ facts: () => ({ repos: { '.': { verify: [], allowed: ['npm test'] } } }) });
  const submitPlan = mcpTool(t, made, 'xdev_squad_submit_plan');
  const status = mcpTool(t, made, 'xdev_squad_status');
  const result = await submitPlan({ request: 'Add a health endpoint', summary: 'Two steps', tasks });
  assert.ok(Array.isArray(result.preflight));
  assert.deepEqual(result.preflight.map(finding => [finding.level, finding.code]), [['note', 'no-verify']]);
  assert.equal('preflight' in result.plan, false, 'not said twice');
  assert.deepEqual((await status()).pendingPlan.preflight, result.preflight, 'the same findings, read later');
});

test('a check that is still running shows as running in xdev_squad_status, and the findings are there when it ends', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const made = await setup({ facts: async () => { await gate; return { repos: { '.': { verify: [], allowed: ['npm test'] } } }; } });
  const status = mcpTool(t, made, 'xdev_squad_status');
  await submit(made.chat);
  assert.equal((await status()).pendingPlan.preflight, 'running');
  release();
  await settled(made.chat);
  assert.deepEqual((await status()).pendingPlan.preflight.map(finding => finding.code), ['no-verify']);
});

test('a plan from a host that cannot check has no preflight in xdev_squad_status', async t => {
  const made = await setup({ withCheck: false });
  const plan = await submit(made.chat);
  const status = await mcpTool(t, made, 'xdev_squad_status')();
  assert.equal(status.pendingPlan.id, plan.id);
  assert.equal('preflight' in status.pendingPlan, false);
});

test('approval of a plan with a stop finding is refused and the plan stays; it goes through when the fault has passed', async () => {
  let fault = true;
  const { chat, asked, probes, created } = await setup({ stuck: () => fault });
  const plan = await submit(chat);
  assert.equal((await chat.setupFor(plan.id, 1_000))[0].code, 'shell');
  assert.equal(probes.length, 1);
  await assert.rejects(chat.approve(plan.id), /Git Bash could not start/);
  assert.equal(asked.length, 2, 'approving checks again');
  assert.equal(probes.length, 2);
  assert.equal(chat.snapshot().plan.id, plan.id, 'the plan stays pending');
  assert.equal(chat.snapshot().runs.length, 0);
  assert.deepEqual(created, [], 'no worktree was made');
  fault = false;
  const started = await chat.approve(plan.id);
  await started.finished;
  assert.equal(probes.length, 3);
  assert.equal(chat.snapshot().plan, undefined);
  assert.equal(chat.snapshot().runs.length, 1);
});

test('warnings and notes never block the approval', async () => {
  const { chat } = await setup({ facts: () => ({ repos: { '.': { verify: [], allowed: ['npm test'], service: 'xdevAi.squad.services["."] is not used: bad.' } } }) });
  const plan = await submit(chat);
  assert.deepEqual(codes(await chat.setupFor(plan.id, 1_000)), ['service', 'no-verify']);
  await (await chat.approve(plan.id)).finished;
  assert.equal(chat.snapshot().runs.length, 1);
});

test('a host without the check behaves as before', async () => {
  const { chat } = await setup({ withCheck: false });
  const plan = await submit(chat);
  assert.equal(chat.setupOf(plan.id), undefined);
  assert.equal(await chat.setupFor(plan.id, 10), undefined);
  assert.equal(chat.snapshot().plan.preflight, undefined);
  await (await chat.approve(plan.id)).finished;
  assert.equal(chat.snapshot().runs.length, 1);
});

test('a check or a probe that throws gives no findings and blocks neither the submit nor the approval', async () => {
  const broken = await setup({ facts: () => { throw new Error('the check broke'); } });
  const plan = await submit(broken.chat);
  assert.deepEqual(await broken.chat.setupFor(plan.id, 1_000), []);
  await (await broken.chat.approve(plan.id)).finished;
  assert.equal(broken.chat.snapshot().runs.length, 1);
  const probe = await setup({ stuck: () => { throw new Error('the probe broke'); } });
  const second = await submit(probe.chat);
  assert.deepEqual(await probe.chat.setupFor(second.id, 1_000), []);
  await (await probe.chat.approve(second.id)).finished;
  assert.equal(probe.chat.snapshot().runs.length, 1);
});

test('Review on the account of Implement is found whichever way the account was chosen; one account in all says nothing', async () => {
  const same = async (made, list = tasks) => {
    const plan = await submit(made.chat, list);
    return codes(await made.chat.setupFor(plan.id, 1_000));
  };
  // Two tasks that name the same account, no pool.
  const named = await setup();
  assert.deepEqual(await same(named, [{ role: 'Implement', brief: 'a', account: idOf(1) }, { role: 'Review', brief: 'b', account: idOf(1) }]), ['same-account']);
  // The roles' own seats, one account for both.
  assert.deepEqual(await same(await setup({ seats: [0, 1, 1, 3] })), ['same-account']);
  assert.deepEqual(await same(await setup()), []);
  // A pool of one account among several accounts.
  const pooled = await setup({ options: { accountPool: 'roundRobin', poolAccounts: [idOf(2)] } });
  assert.deepEqual(await same(pooled), ['same-account']);
  const jobs = pooled.chat.snapshot().plan.jobs;
  assert.equal(jobs[0].accountId, jobs[1].accountId);
  // A pool of two accounts with three tasks: the first and the third share one.
  const pair = await setup({ profiles: [claude(0), claude(1)], seats: [0, 1, 1, 1], options: { accountPool: 'roundRobin', poolAccounts: [] } });
  const three = [{ role: 'Implement', brief: 'a' }, { role: 'Tests', brief: 'b' }, { role: 'Review', brief: 'c' }];
  assert.deepEqual(await same(pair, three), ['same-account']);
  // One account in all: the person cannot change it.
  assert.deepEqual(await same(await setup({ profiles: [claude(0)], seats: [0, 0, 0, 0] })), []);
});

test('Codex tasks are not read as Claude Code tasks: no shell probe, no command check', async () => {
  const profiles = [claude(0), { provider: 'codex', name: 'Codex one', configDir: '/profiles/codex/11111111-0000-0000-0000-000000000000' }];
  const made = await setup({ profiles, seats: [0, 0, 0, 0], stuck: () => true });
  const plan = await submit(made.chat, [{ role: 'Implement', brief: 'Run `make all`.', account: 'Codex one' }]);
  assert.deepEqual(await made.chat.setupFor(plan.id, 1_000), []);
  assert.equal(made.probes.length, 0, 'the shell matters to Claude Code workers only');
  await (await made.chat.approve(plan.id)).finished;
  assert.equal(made.probes.length, 0);
  assert.equal(made.chat.snapshot().runs.length, 1, 'a Codex-only plan is not refused for the shell');
  // With a Claude Code task in the plan the probe is made, and the Codex brief is still not read.
  const mixed = await setup({ profiles, seats: [0, 0, 0, 0], stuck: () => true });
  const second = await submit(mixed.chat, [{ role: 'Implement', brief: 'Run `make all`.', account: 'Codex one' }, { role: 'Tests', brief: 'Run `make all`.', account: idOf(0) }]);
  const found = await mixed.chat.setupFor(second.id, 1_000);
  assert.deepEqual(codes(found), ['shell', 'command-not-allowed']);
  assert.equal(found[1].task, 2);
});

test('the findings are for the repository the person chose at approval, and nothing is made before a refusal', async () => {
  let fault = true;
  const { chat, asked, probes, created } = await setup({ repositories: ['api', 'web'], stuck: () => fault });
  const plan = await submit(chat, [{ role: 'Implement', brief: 'Tidy the code', repo: 'api' }]);
  await chat.setupFor(plan.id, 1_000);
  assert.deepEqual(asked, [['api']]);
  await assert.rejects(chat.approve(plan.id, undefined, 'human', ['web']), /Git Bash could not start/);
  assert.deepEqual(asked.at(-1), ['web'], 'asked about the repository that was picked');
  assert.deepEqual(probes.at(-1).repo, 'web');
  assert.deepEqual(created, []);
  assert.equal(chat.snapshot().runs.length, 0);
  fault = false;
  await (await chat.approve(plan.id, undefined, 'human', ['web'])).finished;
  assert.deepEqual(chat.snapshot().runs[0].trees.map(tree => tree.target), ['web']);
  assert.deepEqual(asked.at(-1), ['web']);
});

test('approving while the check of the submit still runs waits for it, probes once, and the card says running', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let fault = true;
  const { chat, probes } = await setup({ stuck: async () => { await gate; return fault; } });
  const plan = await submit(chat);
  assert.equal(chat.snapshot().plan.preflight, 'running');
  let outcome;
  const approving = chat.approve(plan.id).then(() => { outcome = 'approved'; }, error => { outcome = error.message; });
  await tick();
  await tick();
  assert.equal(outcome, undefined, 'approval waits for the probe');
  assert.equal(chat.snapshot().plan.preflight, 'running', 'the card says so while it waits');
  assert.equal(probes.length, 1, 'no second probe');
  release();
  await approving;
  assert.match(outcome, /Git Bash could not start/);
  assert.equal(probes.length, 1);
  assert.equal(chat.snapshot().plan.id, plan.id);
  // Once the check has ended, approving probes again.
  fault = false;
  await (await chat.approve(plan.id)).finished;
  assert.equal(probes.length, 2);
});

test('the check of the workspace lists every repository and compares the accounts of the roles', async () => {
  const facts = repos => ({ repos: Object.fromEntries(repos.map(repo => [repo, { verify: [], allowed: [] }])) });
  const apart = await setup({ facts });
  const first = await apart.chat.checkSetup();
  assert.deepEqual(first.repositories, ['.']);
  assert.deepEqual(codes(first.findings), ['no-verify']);
  assert.equal(apart.asked.length, 1);
  assert.equal(apart.probes.length, 1);
  // Review on the account of Implement is found; a pool leaves the roles' own accounts out.
  const same = await setup({ facts, seats: [0, 1, 1, 3] });
  assert.deepEqual(codes((await same.chat.checkSetup()).findings), ['same-account', 'no-verify']);
  const pooled = await setup({ facts, seats: [0, 1, 1, 3], options: { accountPool: 'roundRobin', poolAccounts: [] } });
  assert.deepEqual(codes((await pooled.chat.checkSetup()).findings), ['no-verify']);
  const one = await setup({ facts, profiles: [claude(0)], seats: [0, 0, 0, 0] });
  assert.deepEqual(codes((await one.chat.checkSetup()).findings), ['no-verify'], 'one account in all');
});
