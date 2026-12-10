const assert = require('node:assert/strict');
const Module = require('node:module');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { defaultSkills } = require('../dist/default-skills.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];

function memento() {
  const values = new Map();
  return { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

function report(output) {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, session_id: 's' });
}

async function squad() {
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const store = new SquadStore(storage);
  const profiles = roleNames.map((role, index) => ({ provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000` }));
  for (const [index, role] of roleNames.entries()) await store.save(role, { account: `claude:0000000${index}-0000-0000-0000-000000000000`, brief: '', status: 'Ready', blocker: '' });
  const runs = [];
  const host = {
    profiles: async () => profiles, executable: async () => '/bin/claude', folder: () => '/repo',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async request => {
      runs.push(request);
      return request.mode === 'plan'
        ? report({ reply: 'Planned with Tasks: Superpowers plan', tasks: [{ role: 'Implement', brief: '1. Write the failing test' }] })
        : report({ status: 'done', summary: 'Done', files_changed: [], tests: '', memory: [] });
    },
    worktrees: {
      async create(folder, id) { return { repo: folder, path: `${folder}/.wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
      async commit() { return { commit: 'c0ffee', stat: '', files: 0 }; },
      async remove() {}, async changedFiles() { return []; }, async changes() { return []; }, async discard() {}
    }
  };
  return { chat: new SquadChat(storage, accounts, store, () => {}, host), accounts, profiles, runs };
}

async function settle(chat) {
  const end = Date.now() + 2_000;
  while (chat.snapshot().busy) {
    assert.ok(Date.now() < end, 'Chat did not settle');
    await tick();
  }
}

test('Lead receives the enabled task skills and is told to pick one; workers do not', async () => {
  const { chat, runs } = await squad();
  await chat.send('Fix the login redirect');
  await settle(chat);
  assert.equal(JSON.parse(runs[0].prompt).task_skills, undefined, 'a workspace without task skills plans as before');
  assert.doesNotMatch(runs[0].system, /task_skills/);

  await chat.customizations.addDefaults(defaultSkills);
  const [, specKit] = chat.customizations.read().skills;
  await chat.customizations.saveSkill({ ...specKit, enabled: false });
  await chat.customizations.saveSkill({ name: 'Review checklist', instructions: 'Check status codes.', enabled: true });
  await chat.discard(chat.snapshot().plan.id);
  runs.length = 0;
  await chat.send('Fix the logout redirect');
  await settle(chat);

  const lead = runs.find(request => request.mode === 'plan');
  const given = JSON.parse(lead.prompt).task_skills;
  assert.deepEqual(given.map(item => item.name), ['Tasks: Superpowers plan'], 'only enabled skills named "Tasks:"');
  assert.match(given[0].when, /bug fix, a refactor/);
  assert.match(given[0].how, /failing test/);
  assert.match(given[0].how, /Spec first\. .*docs\/specs\/<YYYY-MM-DD>-<topic>-design\.md/);
  assert.ok(!('replaces' in chat.customizations.read().skills[0]), 'the upgrade hashes stay out of the stored skill');
  assert.match(lead.system, /"task_skills" are this project's ways of writing tasks\. Choose the one whose "when" fits the request best/);

  await (await chat.approve(chat.snapshot().plan.id)).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  const worker = runs.find(request => request.mode !== 'plan');
  assert.equal(worker.role, 'Implement');
  assert.equal(JSON.parse(worker.prompt).task_skills, undefined, 'a worker gets its brief, not the planning skills');
  assert.doesNotMatch(worker.system, /task_skills/);
});

test('an MCP client adds the default skills, sees which skills write tasks, and reaches the operations web', async t => {
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? { window: { showWarningMessage: async () => undefined } } : originalLoad.call(this, name, ...args);
  });
  const { xdevMcpTools, lockedSetting } = require('../dist/mcp.js');
  const { chat, accounts, profiles } = await squad();
  let refreshed = 0;
  chat.delivery = { skillsChanged: async () => { refreshed++; }, refresh: async () => {} };
  const audited = [];
  const tools = xdevMcpTools(chat, accounts, { list: async () => profiles }, { level: () => 'off', squadLevel: () => 'run', confirm: async () => false, audit: (action, ok) => audited.push([action, ok]) });
  const signal = new AbortController().signal;
  const call = async (name, args = {}) => {
    const tool = tools.find(candidate => candidate.name === `xdev_${name}`);
    assert.ok(tool, `xdev_${name} is not offered`);
    return JSON.parse(JSON.stringify(await tool.run(args, signal)));
  };

  assert.deepEqual((await call('skills_add_defaults')).added, ['Tasks: Superpowers plan', 'Tasks: Spec Kit']);
  assert.deepEqual((await call('skills_add_defaults')).added, []);
  assert.equal(refreshed, 1);
  await call('skill_save', { name: 'Style', instructions: 'Two spaces.' });
  assert.deepEqual((await call('skills_list')).skills.map(item => [item.name, item.taskSkill === true]), [['Tasks: Superpowers plan', true], ['Tasks: Spec Kit', true], ['Style', false]]);

  // Without the extension's part in this window the tools say so instead of failing oddly.
  assert.deepEqual(await call('observe_status'), { connected: false, note: 'The operations web is not available in this window.' });
  await assert.rejects(call('observe_push'), /not available in this window/);
  const calls = [];
  chat.observe = {
    status: async () => ({ connected: true, url: 'https://ops.example.com', sends: { liveLog: true, stageDocuments: false, library: true } }),
    push: async () => { calls.push('push'); return { result: 'sent' }; },
    syncLibrary: async () => { calls.push('library'); return { sent: 1, received: 2, removed: 0, summary: '1 sent · 2 received' }; }
  };
  assert.equal((await call('observe_status')).sends.library, true);
  assert.equal((await call('observe_push')).result, 'sent');
  assert.equal((await call('observe_sync_library')).received, 2);
  assert.deepEqual(calls, ['push', 'library']);
  assert.ok(audited.some(([action, ok]) => /observe_push/.test(action) && ok), 'sending is written to the audit log');

  // What leaves the machine, and where instructions come from, is for the user to decide.
  for (const key of ['xdevAi.observe.enabled', 'xdevAi.observe.url', 'xdevAi.observe.activity', 'xdevAi.observe.documents', 'xdevAi.observe.library']) assert.equal(lockedSetting(key), true, key);
  // And who may say yes from the web to what waits on this computer.
  for (const key of ['xdevAi.observe.approvals', 'xdevAi.observe.approvalKinds']) assert.equal(lockedSetting(key), true, key);
  // So is the folder every worker may read: an agent must not name it for itself.
  assert.equal(lockedSetting('xdevAi.knowledge.repository'), true);
  assert.equal(lockedSetting('xdevAi.squad.team'), false);

  const off = xdevMcpTools(chat, accounts, { list: async () => profiles }, { level: () => 'off', squadLevel: () => 'read', confirm: async () => false });
  assert.ok(off.some(tool => tool.name === 'xdev_observe_status'));
  for (const name of ['xdev_observe_push', 'xdev_observe_sync_library', 'xdev_skills_add_defaults']) assert.ok(!off.some(tool => tool.name === name), `${name} needs the run level`);
});

test('a default skill the user never changed gets the new text; one the user edited is kept', async () => {
  const { createHash } = require('node:crypto');
  const { SquadCustomizations } = require('../dist/squad-customizations.js');
  const [superpowers, specKit] = defaultSkills;
  const hash = text => createHash('sha256').update(text.trim()).digest('hex');
  const older = { ...superpowers, replaces: [hash('Old Superpowers text.')] };
  const customizations = new SquadCustomizations(memento());
  await customizations.addDefaults([{ name: superpowers.name, description: 'old', instructions: 'Old Superpowers text.' }, { name: specKit.name, description: 'old', instructions: 'Old Spec Kit text.' }]);
  const edited = customizations.read().skills[1];
  await customizations.saveSkill({ ...edited, instructions: 'Our own Spec Kit way.' });

  assert.deepEqual(await customizations.addDefaults([older, { ...specKit, replaces: [hash('Old Spec Kit text.')] }]), { added: 0, updated: 1 });
  const [upgraded, kept] = customizations.read().skills;
  assert.equal(upgraded.instructions, superpowers.instructions);
  assert.equal(upgraded.description, superpowers.description);
  assert.equal(upgraded.enabled, true);
  assert.equal(kept.instructions, 'Our own Spec Kit way.', 'an edited skill is the user’s');
  assert.deepEqual(await customizations.addDefaults([older]), { added: 0, updated: 0 }, 'only once');
});

test('the default task skills fit what Lead receives, and each plans the spec first', () => {
  const { taskSkills } = require('../dist/default-skills.js');
  const given = taskSkills(defaultSkills.map((skill, index) => ({ id: String(index), ...skill, enabled: true })));
  assert.deepEqual(given.map(item => item.name), defaultSkills.map(skill => skill.name), 'both fit the instruction budget');
  for (const skill of defaultSkills) {
    assert.match(skill.instructions, /^0\. Spec first\./m, skill.name);
    assert.ok(skill.description.length <= 200, skill.name);
    for (const old of skill.replaces) assert.match(old, /^[0-9a-f]{64}$/);
  }
});
