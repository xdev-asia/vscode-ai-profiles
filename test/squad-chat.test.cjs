const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

async function setup(t, answerTask) {
  const persisted = new Map();
  const storage = { get: key => persisted.get(key), update: async (key, value) => persisted.set(key, value) };
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  for (const role of ['Lead', 'Implement', 'Review', 'Tests']) {
    await accounts.add({
      name: role + ' profile', provider: 'compatible', baseUrl: 'http://localhost:3000/v1',
      model: role.toLowerCase(), apiKey: role + '-key'
    });
  }

  const { accounts: profiles } = await accounts.read();
  for (const profile of profiles) {
    await squad.save(profile.name.split(' ')[0], { account: 'api:' + profile.id, brief: '', status: 'Ready', blocker: '' });
  }
  const requests = [];
  t.mock.method(global, 'fetch', async (_url, options) => {
    const { model, messages } = JSON.parse(options.body);
    const request = JSON.parse(messages.at(-1).content);
    requests.push({ model, auth: new Headers(options.headers).get('authorization'), request });
    const content = model === 'lead' && !request.instruction
      ? JSON.stringify({
        reply: 'Proposed release validation',
        tasks: [{ role: 'Tests', brief: 'Draft smoke cases' }, { role: 'Review', brief: 'Review compatibility' },
          { role: 'Implement', brief: 'Propose a schema change' }]
      })
      : await (answerTask ? answerTask(model, options.signal) : model + ' result');
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const openChat = () => new SquadChat(storage, accounts, squad, () => {});
  return { openChat, accounts, profiles, requests, storage };
}

async function until(condition) {
  const end = Date.now() + 1_000;
  while (!condition()) {
    assert.ok(Date.now() < end, 'Chat did not reach expected state');
    await tick();
  }
}

test('a persisted plan only dispatches when approved and uses each assigned account', async t => {
  const { openChat, requests } = await setup(t);
  let chat = openChat();
  await chat.send('Plan a migration');
  await until(() => !chat.snapshot().busy);
  assert.deepEqual(requests.map(request => request.model), ['lead']);

  chat = openChat();
  const plan = chat.snapshot().plan;
  assert.deepEqual(plan.jobs, [
    { role: 'Implement', brief: 'Propose a schema change', profile: 'Implement profile', kind: 'api' },
    { role: 'Review', brief: 'Review compatibility', profile: 'Review profile', kind: 'api' },
    { role: 'Tests', brief: 'Draft smoke cases', profile: 'Tests profile', kind: 'api' }
  ]);
  await assert.rejects(chat.approve('another-plan'), /no longer available/);
  assert.equal(requests.length, 1);
  const approved = await chat.approve(plan.id);
  await approved.finished;
  assert.equal(requests.length, 1, 'approving a plan runs nothing');
  const [run] = chat.snapshot().runs;
  assert.equal(run.status, 'active');
  assert.equal(run.branch, undefined, 'text-only runs need no worktree');
  assert.deepEqual(run.steps.map(step => step.status), ['pending', 'pending', 'pending']);
  await assert.rejects(openChat().approve('x'), /no longer available/);
  for (let step = 0; step < 3; step++) {
    chat = openChat();
    const started = await chat.runStep(run.id);
    await started.finished;
    assert.equal(requests.length, 2 + step, 'each step runs only when the user starts it');
  }
  assert.equal(openChat().snapshot().runs[0].status, 'done');
  await assert.rejects(openChat().runStep(run.id), /no longer active/);
  assert.deepEqual(requests.slice(1), [
    { model: 'implement', auth: 'Bearer Implement-key',
      request: { request: 'Plan a migration', task: 'Propose a schema change' } },
    { model: 'review', auth: 'Bearer Review-key',
      request: { request: 'Plan a migration', task: 'Review compatibility', implementation: 'implement result' } },
    { model: 'tests', auth: 'Bearer Tests-key',
      request: { request: 'Plan a migration', task: 'Draft smoke cases', implementation: 'implement result' } }
  ]);
  chat = openChat();
  assert.deepEqual(chat.snapshot().entries.map(entry => entry.author),
    ['You', 'Lead', 'Squad', 'Squad', 'You', 'Implement', 'You', 'Review', 'You', 'Tests', 'Squad']);
  await chat.send('@review Summarize the risks');
  await until(() => !chat.snapshot().busy);
  assert.deepEqual(requests.at(-1).request, {
    history: [{ author: 'You', text: 'Review compatibility' }, { author: 'Review', text: 'review result' }],
    request: 'Summarize the risks'
  });
  assert.equal(requests.at(-1).model, 'review');
  assert.equal(chat.snapshot().plan, undefined);
});

test('changing an API key invalidates approval and discarding the plan makes no calls', async t => {
  const { openChat, accounts, profiles, requests } = await setup(t);
  const chat = openChat();
  await chat.send('Plan this');
  await until(() => !chat.snapshot().busy);
  const { id } = chat.snapshot().plan;
  const profile = profiles.find(profile => profile.model === 'review');
  await accounts.edit(profile.id, { name: profile.name, model: profile.model, apiKey: 'replaced-key' });
  await assert.rejects(chat.approve(id), /profile for Review changed/);
  await chat.discard(id);
  assert.equal(chat.snapshot().plan, undefined);
  assert.equal(requests.length, 1);
});

test('stopping a step marks it failed so the user can run, skip, or finish', async t => {
  const { openChat, requests } = await setup(t, (_model, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const chat = openChat();
  await chat.send('Plan this');
  await until(() => !chat.snapshot().busy);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const [run] = chat.snapshot().runs;
  await chat.runStep(run.id, 'Propose only the index change');
  await until(() => requests.length === 2);
  assert.equal(requests[1].request.task, 'Propose only the index change', 'the edited brief is sent');
  chat.cancel();
  await until(() => !chat.snapshot().busy);
  assert.deepEqual(requests.map(request => request.model), ['lead', 'implement']);
  let saved = openChat().snapshot().runs[0];
  assert.deepEqual(saved.steps.map(step => step.status), ['failed', 'pending', 'pending']);
  assert.match(openChat().snapshot().entries.at(-1).text, /stopped/);
  await chat.skipStep(run.id);
  saved = openChat().snapshot().runs[0];
  assert.deepEqual(saved.steps.map(step => step.status), ['skipped', 'pending', 'pending']);
  await chat.finish(run.id);
  saved = openChat().snapshot().runs[0];
  assert.equal(saved.status, 'stopped');
  assert.deepEqual(saved.steps.map(step => step.status), ['skipped', 'skipped', 'skipped']);
  assert.equal(requests.length, 2);
  await chat.removeRun(run.id);
  assert.deepEqual(openChat().snapshot().runs, []);
});

test('cancelling a tool invocation stops its step without affecting the shared chat', async t => {
  const { openChat, requests } = await setup(t, (_model, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const chat = openChat();
  await (await chat.send('Plan this')).finished;
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const controller = new AbortController();
  const running = await chat.runStep(chat.snapshot().runs[0].id, undefined, controller.signal);
  await until(() => requests.length === 2);
  controller.abort();
  assert.match((await running.finished).at(-1).text, /stopped/);
  assert.equal(chat.snapshot().busy, false);
  assert.equal(requests.length, 2);
});

test('SDLC drafts use approved results and enabled skills without advancing the workflow', async t => {
  const { openChat, requests } = await setup(t);
  let chat = openChat();
  await chat.customizations.saveSkill({ name: 'API compatibility', instructions: 'Keep v1 clients working.', enabled: true });
  await chat.customizations.saveSkill({ name: 'Timing', instructions: 'Include a timeline.', enabled: false });
  await chat.startWorkflow('Add a paging cursor');
  const { id, time } = chat.snapshot().workflow;
  assert.deepEqual(chat.snapshot().workflowStages.map(stage => stage.name), ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release']);
  await assert.rejects(chat.startWorkflow('Another project'), /already open/);
  await assert.rejects(chat.approveStage('old-workflow', 0, 'Stale plan'), /no longer current/);

  await (await chat.draftStage(id, 0)).finished;
  assert.deepEqual(chat.snapshot().workflow, { id, brief: 'Add a paging cursor', approved: [], draft: 'lead result', version: 2, time });
  await chat.approveStage(id, 0, 'REQ-1: Clients page with a cursor\nREQ-2: Offset paging keeps working');
  assert.deepEqual(chat.snapshot().workflow.requirements, [
    { id: 'REQ-1', text: 'Clients page with a cursor' }, { id: 'REQ-2', text: 'Offset paging keeps working' }
  ]);
  await assert.rejects(chat.approveStage(id, 0, 'Duplicate approval'), /no longer current/);
  chat = openChat();
  await (await chat.draftStage(id, 1)).finished;
  assert.equal(requests.at(-1).model, 'lead');
  assert.deepEqual(requests.at(-1).request.approved, [{ stage: 'Requirements', result: 'REQ-1: Clients page with a cursor\nREQ-2: Offset paging keeps working' }]);
  assert.deepEqual(requests.at(-1).request.requirements.map(item => item.id), ['REQ-1', 'REQ-2']);
  assert.deepEqual(requests.at(-1).request.skills, [{ name: 'API compatibility', instructions: 'Keep v1 clients working.' }]);
  await chat.approveStage(id, 1, 'Add a cursor parameter and next cursor');
  await assert.rejects(chat.submitStageDraft(id, 2, 'A plan'), /completes in Squad/);
  await chat.approveStage(id, 2, 'Planned outside Squad');
  await chat.approveStage(id, 3, 'Built outside Squad');
  await assert.rejects(chat.approveStage(id, 4, 'Looks fine'), /Run the checks first/);
  await chat.approveStage(id, 4, 'Checked by hand', undefined, { override: true });
  assert.equal(chat.snapshot().workflow.log[4].override, true);
  await chat.approveStage(id, 5, '## 1.1.0\n- Cursor paging');
  chat = openChat();
  assert.equal(chat.snapshot().workflow.approved.length, 6);
  assert.equal(chat.snapshot().entries.at(-1).text, 'SDLC stage approved · Release');
  await assert.rejects(chat.draftStage(id, 6), /no longer current/);
  const report = chat.workflowReport();
  assert.match(report, /\| REQ-1: Clients page with a cursor \| — \| Not covered \|/);
  assert.match(report, /\| Verify \| Approved with failing checks \|/);
  await chat.resetWorkflow(id);
  assert.equal(openChat().snapshot().workflow, undefined);
});

test('a workflow started before version 2 keeps its five text stages', async t => {
  const { openChat, storage } = await setup(t);
  await storage.update('squadChat.v1', { entries: [], workflow: { id: 'old', brief: 'Legacy', approved: ['Plan result'] } });
  const chat = openChat();
  assert.deepEqual(chat.snapshot().workflowStages.map(stage => stage.name), ['Plan', 'Implement', 'Review', 'Test', 'Release']);
  await (await chat.draftStage('old', 1)).finished;
  assert.equal(chat.snapshot().workflow.draft, 'implement result');
  for (const [index, result] of ['Implemented', 'Reviewed', 'Tested', 'Released'].entries()) await chat.approveStage('old', index + 1, result);
  assert.equal(chat.snapshot().workflow.approved.length, 5);
  assert.equal(chat.snapshot().workflow.requirements, undefined);
});

test('workspace customizations persist across sessions and disable tool use', async t => {
  const { openChat } = await setup(t);
  const { customizations } = openChat();
  await customizations.saveSkill({ name: 'Review', instructions: 'Check compatibility.', enabled: true });
  const [{ id }] = customizations.read().skills;
  await customizations.saveSkill({ id, name: 'Review changes', instructions: 'Check migrations.', enabled: false });
  await customizations.setTool('xdev_sdlc', false);

  const { customizations: restored } = openChat();
  assert.deepEqual(restored.read().skills, [{ id, name: 'Review changes', description: '', instructions: 'Check migrations.', enabled: false }]);
  assert.throws(() => restored.requireTool('xdev_sdlc'), /disabled in this workspace/);
  await restored.setTool('xdev_sdlc', true);
  assert.doesNotThrow(() => restored.requireTool('xdev_sdlc'));
  await restored.removeSkill(id);
  assert.deepEqual(openChat().customizations.read().skills, []);
});

test('the snapshot gives a finished run its check state, and an active run none, without saving it', async t => {
  const { openChat, storage } = await setup(t);
  const trees = [{ target: '.', repo: '/w', path: '/t', branch: 'xdev/squad/1', base: 'b0', commit: 'c1' }];
  const base = { request: 'r', prompt: 'p', time: 1, steps: [], costUsd: 0, sessions: [], trees };
  await storage.update('squadChat.v1', { entries: [], runs: [
    { ...base, id: 'a', status: 'active' }, { ...base, id: 'd', status: 'done' }, { ...base, id: 's', status: 'stopped' },
    { ...base, id: 't', status: 'done', trees: undefined }, { ...base, id: 'e', status: 'done', trees: [] }
  ] });
  const { runs } = openChat().snapshot();
  assert.equal(runs.find(run => run.id === 'a').check, undefined);
  assert.equal(runs.find(run => run.id === 'd').check.state, 'unchecked');
  assert.deepEqual(runs.find(run => run.id === 's').check.reasons, ['No verify command ran on this run.']);
  assert.equal(storage.get('squadChat.v1').runs[1].check, undefined);
  // A run that only wrote text has no worktree: nothing to merge, so it does not read "not checked" for ever.
  assert.equal(runs.find(run => run.id === 't').check, undefined);
  assert.equal(runs.find(run => run.id === 'e').check, undefined);
});

test('recordOverride saves nothing on a passed run, saves once on an unchecked run, and the override survives a reload', async t => {
  const { openChat, storage } = await setup(t);
  const base = { request: 'r', prompt: 'p', time: 1, steps: [], costUsd: 0, sessions: [], status: 'done', trees: [{ target: '.', repo: '/w', path: '/t', branch: 'xdev/squad/1', base: 'b0' }] };
  const passed = { ...base, id: 'p', verify: { time: 100, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 1, output: '' }] } };
  await storage.update('squadChat.v1', { entries: [], runs: [passed, { ...base, id: 'u' }] });
  const saves = t.mock.method(storage, 'update');
  const chat = openChat();
  assert.equal(await chat.recordOverride('p', 'merge'), undefined);
  assert.equal(saves.mock.callCount(), 0, 'a passed run saves nothing');
  assert.equal(storage.get('squadChat.v1').runs[0].override, undefined);

  const check = await chat.recordOverride('u', 'push');
  assert.deepEqual(check, { state: 'unchecked', reasons: ['No verify command ran on this run.'] });
  assert.equal(saves.mock.callCount(), 1, 'an unchecked run saves once');
  const saved = storage.get('squadChat.v1').runs.find(run => run.id === 'u').override;
  assert.equal(saved.action, 'push');
  assert.equal(saved.state, 'unchecked');
  assert.deepEqual(saved.reasons, check.reasons);
  assert.equal(typeof saved.time, 'number');

  const reloaded = openChat();
  assert.equal(reloaded.run('u').override.action, 'push');
  assert.equal(reloaded.snapshot().runs.find(run => run.id === 'u').check.state, 'overridden');
  assert.equal(await reloaded.recordOverride('u', 'push'), undefined, 'the action that was confirmed needs no second override');
  assert.equal(saves.mock.callCount(), 1);

  // A yes covers one action: the merge is recorded too. The override keeps both, and which was the latest.
  assert.deepEqual(storage.get('squadChat.v1').runs.find(run => run.id === 'u').override.actions, ['push']);
  assert.deepEqual(await reloaded.recordOverride('u', 'merge'), { state: 'unchecked', reasons: ['No verify command ran on this run.'] });
  assert.equal(saves.mock.callCount(), 2);
  const both = storage.get('squadChat.v1').runs.find(run => run.id === 'u').override;
  assert.equal(both.action, 'merge');
  assert.deepEqual(both.actions, ['push', 'merge']);
  assert.deepEqual(reloaded.snapshot().runs.find(run => run.id === 'u').check, { state: 'overridden', reasons: ['No verify command ran on this run.'], actions: ['merge', 'push'] });
  // Merge, push, and merge again: neither is recorded a second time for the same work.
  for (const action of ['merge', 'push', 'merge']) assert.equal(await reloaded.recordOverride('u', action), undefined, action);
  assert.equal(saves.mock.callCount(), 2);
});

test('a yes after later work starts a new override, and one after checks that failed does too', async t => {
  const { openChat, storage } = await setup(t);
  const tree = { target: '.', repo: '/w', path: '/t', branch: 'xdev/squad/1', base: 'b0' };
  const step = ended => ({ role: 'Implement', brief: 'b', profile: 'a', kind: 'claude', accountId: 'claude:1', revision: 'r', status: 'done', tests: '3 passed', ended });
  const base = { request: 'r', prompt: 'p', time: 1, costUsd: 0, sessions: [], status: 'done', trees: [tree] };
  // The override is a minute old, and what came after it half a minute.
  const far = Date.now() - 30_000;
  const override = { time: Date.now() - 60_000, action: 'merge', actions: ['merge'], state: 'unchecked', reasons: ['No verify command ran on this run.'] };
  const failed = { started: far, time: far, checks: [{ repo: '.', command: 'npm test', ok: false, code: 1, ms: 1, output: '' }] };
  await storage.update('squadChat.v1', { entries: [], runs: [
    // A step ended after the merge was confirmed.
    { ...base, id: 'w', steps: [step(1), step(far)], override },
    // A file was discarded after the merge was confirmed.
    { ...base, id: 't', steps: [step(1)], touched: far, override },
    // The checks ran after the merge was confirmed, and failed.
    { ...base, id: 'f', steps: [step(1)], verify: failed, override },
    // An override from before the list was kept.
    { ...base, id: 'o', steps: [step(1)], override: { time: override.time, action: 'merge', state: 'unchecked', reasons: override.reasons } }
  ] });
  const chat = openChat();
  const saved = id => storage.get('squadChat.v1').runs.find(run => run.id === id).override;
  for (const id of ['w', 't']) {
    assert.equal((await chat.recordOverride(id, 'push')).state, 'unchecked', id);
    assert.deepEqual(saved(id).actions, ['push'], `${id}: the merge was confirmed for older files`);
    assert.equal((await chat.recordOverride(id, 'merge')).state, 'unchecked', `${id}: so the merge is asked about again`);
    assert.deepEqual(saved(id).actions, ['push', 'merge']);
  }
  assert.deepEqual(await chat.recordOverride('f', 'push'), { state: 'failed', reasons: ['npm test failed with exit code 1.'] });
  assert.deepEqual(saved('f').actions, ['push'], 'the merge was confirmed before the checks failed');
  assert.equal(saved('f').state, 'failed');
  assert.equal((await chat.recordOverride('f', 'merge')).state, 'failed');
  assert.deepEqual(saved('f').actions, ['push', 'merge']);

  assert.equal(await chat.recordOverride('o', 'merge'), undefined, 'the one action of an older override is still covered');
  assert.equal((await chat.recordOverride('o', 'push')).state, 'unchecked');
  assert.deepEqual(saved('o').actions, ['merge', 'push']);
});
