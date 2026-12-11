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
async function setup({ facts, stuck = () => false, withCheck = true, profiles, seats, options, repositories, holder } = {}) {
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
    ...(holder ? { gitBashHolder: holder } : {}),
    worktrees: {
      async create(folder, id) { created.push(folder); return { repo: folder, path: `${folder}/.wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
      async commit() { return { commit: 'c0ffee', stat: '', files: 0 }; }, async remove() {}, async changedFiles() { return []; }, async changes() { return []; }, async discard() {}
    },
    ...(withCheck ? {
      preflight: async repos => { asked.push(repos); return (facts ?? plain)(repos); },
      shellStuck: async (repo, signal) => { probes.push({ repo, signal }); return stuck(probes.length, signal); }
    } : {})
  };
  const chat = new SquadChat(storage, accounts, store, () => {}, host);
  return { chat, accounts, profiles, asked, probes, created, storage, store, host };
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

function mcpTool(t, { chat, accounts, profiles }, name, level = 'run') {
  const original = Module._load;
  t.mock.method(Module, '_load', function (request, ...args) {
    return request === 'vscode' ? { window: { showWarningMessage: async () => undefined } } : original.call(this, request, ...args);
  });
  const { xdevMcpTools } = require('../dist/mcp.js');
  const host = { level: () => 'off', squadLevel: () => level, confirm: async () => false, audit: () => {} };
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

test('a plan whose service commands are not agreed to is refused and stays; the changed ones are named; after the agreement the same plan is approved', async t => {
  let agreement = 'needed';
  const made = await setup({
    facts: repos => ({ repos: Object.fromEntries(repos.map(repo => [repo, { verify: ['npm test'], allowed: ['npm test'], ...(agreement ? { serviceAgreement: agreement, serviceChanged: agreement === 'changed' ? ['stop'] : undefined } : {}) }])) })
  });
  const result = await mcpTool(t, made, 'xdev_squad_submit_plan')({ request: 'Add a health endpoint', summary: 'Two steps', tasks });
  assert.deepEqual(result.preflight.map(finding => [finding.level, finding.code]), [['stop', 'service']], 'in the result of xdev_squad_submit_plan');
  await assert.rejects(made.chat.approve(result.plan.id), /are not agreed to on this computer, so no step can start there/);
  assert.equal(made.chat.snapshot().plan.id, result.plan.id, 'the plan stays pending');
  assert.equal(made.chat.snapshot().runs.length, 0);
  assert.deepEqual(made.created, [], 'no worktree was made');
  // Check Setup lists it too.
  assert.deepEqual((await made.chat.checkSetup()).findings.filter(finding => finding.code === 'service').map(finding => finding.level), ['stop']);
  // A change while the plan waits: the agreement drops the kept findings, and the card reads them again.
  agreement = 'changed';
  assert.equal((await made.chat.setupFor(result.plan.id, 1_000))[0].code, 'service', 'kept until dropped');
  made.chat.forgetSetup();
  assert.match((await made.chat.setupFor(result.plan.id, 1_000))[0].text, /changed since they were agreed to on this computer \(stop\)/);
  agreement = undefined;
  made.chat.forgetSetup();
  assert.deepEqual(await made.chat.setupFor(result.plan.id, 1_000), []);
  await (await made.chat.approve(result.plan.id)).finished;
  assert.equal(made.chat.snapshot().runs.length, 1);
});

test('a plan whose worktree set-up commands are not agreed to is refused; check commands that are not agreed to are a warning and the plan is approved', async t => {
  let facts = { setupAgreement: 'needed' };
  const made = await setup({ facts: repos => ({ repos: Object.fromEntries(repos.map(repo => [repo, { verify: ['npm test'], allowed: ['npm test'], ...facts }])) }) });
  const result = await mcpTool(t, made, 'xdev_squad_submit_plan')({ request: 'Add a health endpoint', summary: 'Two steps', tasks });
  assert.deepEqual(result.preflight.map(finding => [finding.level, finding.code]), [['stop', 'setup-commands']]);
  await assert.rejects(made.chat.approve(result.plan.id), /The worktree set-up commands of the workspace folder are not agreed to on this computer, so no step can start there/);
  assert.equal(made.chat.snapshot().plan.id, result.plan.id, 'the plan stays pending');
  assert.deepEqual(made.created, [], 'no worktree was made');
  facts = { checksAgreement: 'needed' };
  made.chat.forgetSetup();
  assert.deepEqual((await made.chat.setupFor(result.plan.id, 1_000)).map(finding => [finding.level, finding.code]), [['warn', 'check-commands']]);
  await (await made.chat.approve(result.plan.id)).finished;
  assert.equal(made.chat.snapshot().runs.length, 1);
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

test('a plan whose tasks all run on Codex still gets the findings of its repository, without the shell probe', async () => {
  const profiles = [claude(0), { provider: 'codex', name: 'Codex one', configDir: '/profiles/codex/11111111-0000-0000-0000-000000000000' }];
  const made = await setup({ profiles, seats: [0, 0, 0, 0], stuck: () => true, facts: () => ({ repos: { '.': { verify: [], allowed: ['npm test'], service: 'xdevAi.squad.services["..."] is not used: bad.' } } }) });
  const plan = await submit(made.chat, [{ role: 'Implement', brief: 'Run \`make all\`.', account: 'Codex one' }]);
  assert.deepEqual(codes(await made.chat.setupFor(plan.id, 1_000)), ['service', 'no-verify']);
  assert.deepEqual(made.asked, [['.']]);
  assert.equal(made.probes.length, 0);
});

test('a repository that only Codex tasks touch gets its findings in a mixed plan; the probe and the brief are for Claude Code only', async () => {
  const profiles = [claude(0), { provider: 'codex', name: 'Codex one', configDir: '/profiles/codex/11111111-0000-0000-0000-000000000000' }];
  const facts = repos => ({ repos: Object.fromEntries(repos.map(repo => [repo, { verify: ['npm test'], allowed: ['npm test'], ...(repo === 'web' ? { service: 'xdevAi.squad.services["web"] is not used: bad.' } : {}) }])) });
  const made = await setup({ profiles, seats: [0, 0, 0, 0], repositories: ['api', 'web'], facts });
  const plan = await submit(made.chat, [
    { role: 'Implement', brief: 'Tidy.', repo: 'api', account: idOf(0) }, { role: 'Tests', brief: 'Run \`make all\`.', repo: 'web', account: 'Codex one' }
  ]);
  const found = await made.chat.setupFor(plan.id, 1_000);
  assert.deepEqual(found.map(finding => [finding.code, finding.repo]), [['service', 'web']]);
  assert.deepEqual(made.asked, [['api', 'web']]);
  assert.deepEqual(made.probes.map(probe => probe.repo), ['api'], 'probed in the Claude Code task\'s repository');
});

test('stopping one approval does not end the probe that another approval shares', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  // The first probe (of the submit) answers at once; later ones wait, and answer "not stuck" when their signal was stopped.
  const { chat, probes } = await setup({ stuck: async (n, signal) => { if (n === 1) return false; await gate; return !signal.aborted; } });
  const plan = await submit(chat);
  await settled(chat);
  const first = new AbortController();
  const one = chat.approve(plan.id, first.signal).then(() => 'approved', error => error.message);
  const two = chat.approve(plan.id).then(() => 'approved', error => error.message);
  await tick();
  await tick();
  assert.equal(probes.length, 2, 'the second approval took over the probe of the first');
  first.abort(new Error('The approval was stopped.'));
  release();
  assert.equal(await one, 'The approval was stopped.');
  assert.match(await two, /Git Bash could not start/);
  assert.equal(chat.snapshot().plan.id, plan.id);
});

test('disabled accounts are not counted as accounts the person can use; API profiles are', async () => {
  const sameSeat = [{ role: 'Implement', brief: 'a' }, { role: 'Review', brief: 'b' }];
  const disabled = await setup({ profiles: [claude(0), { ...claude(1), disabled: true }], seats: [0, 0, 0, 0] });
  const plan = await submit(disabled.chat, sameSeat);
  assert.deepEqual(codes(await disabled.chat.setupFor(plan.id, 1_000)), [], 'one usable account: the person cannot change it');
  const enabled = await setup({ profiles: [claude(0), claude(1)], seats: [0, 0, 0, 0] });
  assert.deepEqual(codes(await enabled.chat.setupFor((await submit(enabled.chat, sameSeat)).id, 1_000)), ['same-account']);
  const api = await setup({ profiles: [claude(0)], seats: [0, 0, 0, 0] });
  await api.accounts.add({ name: 'API', provider: 'compatible', baseUrl: 'http://localhost:3000/v1', model: 'm', apiKey: 'k' });
  assert.deepEqual(codes(await api.chat.setupFor((await submit(api.chat, sameSeat)).id, 1_000)), ['same-account'], 'an API profile is an account too');
});

test('the check of the workspace does not probe the shell when no role works on Claude Code', async () => {
  const codex = index => ({ provider: 'codex', name: `Codex ${index}`, configDir: `/profiles/codex/0000000${index}-0000-0000-0000-000000000000` });
  const made = await setup({ profiles: roleNames.map((_, index) => codex(index)) });
  await made.chat.checkSetup();
  assert.equal(made.probes.length, 0);
  assert.equal(made.asked.length, 1);
  const claudeRoles = await setup();
  await claudeRoles.chat.checkSetup();
  assert.equal(claudeRoles.probes.length, 1);
});

test('the check has a note while the Git Bash holder of the window is stuck, for the workspace and for a plan, and none in any other state', async () => {
  let state = 'stuck';
  const made = await setup({ holder: () => state });
  assert.deepEqual((await made.chat.checkSetup()).findings.map(finding => [finding.level, finding.code]), [['note', 'git-bash-holder']]);
  const plan = await submit(made.chat);
  assert.deepEqual(codes(await made.chat.setupFor(plan.id, 1_000)), ['git-bash-holder']);
  // A note does not refuse the approval.
  await (await made.chat.approve(plan.id)).finished;
  for (state of ['up', 'starting', 'off', 'none']) assert.deepEqual((await made.chat.checkSetup()).findings, [], state);
  // A host that cannot say, or that throws, gives no note.
  assert.deepEqual((await (await setup()).chat.checkSetup()).findings, []);
  assert.deepEqual((await (await setup({ holder: () => { throw new Error('no'); } })).chat.checkSetup()).findings, []);
});

test('reading the plan starts no check and no probe: xdev_squad_status at read level shows what is in memory', async t => {
  const made = await setup();
  await submit(made.chat);
  await settled(made.chat);
  assert.equal(made.asked.length, 1);
  // Another window's plan: this window has no check for it yet.
  const { SquadChat: Chat } = require('../dist/squad-chat.js');
  const other = new Chat(made.storage, made.accounts, made.store, () => {}, made.host);
  assert.equal(other.snapshot().plan.preflight, undefined);
  const status = await mcpTool(t, { ...made, chat: other }, 'xdev_squad_status', 'read')();
  assert.equal('preflight' in status.pendingPlan, false);
  assert.equal(made.asked.length, 1, 'no check was started');
  assert.equal(made.probes.length, 1, 'no probe was started');
  // The Squad view starts it, before it draws the card.
  other.watchSetup();
  assert.equal(other.snapshot().plan.preflight, 'running');
  await settled(other);
  assert.equal(made.asked.length, 2);
});
