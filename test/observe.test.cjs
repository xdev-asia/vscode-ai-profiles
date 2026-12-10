const assert = require('node:assert/strict');
const { test } = require('node:test');
const { observeAddress, observeConsent, observeDocuments, observePayload, observeProject, ObserveSender, observeTokenPattern, redactSecrets } = require('../dist/observe.js');
const { artifactHash, emptyLibraryBase, libraryBase, noteHash, planCounts, planLibrarySync, syncAction } = require('../dist/observe-library.js');
const { defaultSkills, taskSkills } = require('../dist/default-skills.js');
const { skillHash } = require('../dist/skill-sync.js');
const { SquadCustomizations } = require('../dist/squad-customizations.js');
const serverLibrary = require('../server/library.cjs');

const now = Date.parse('2026-12-09T08:00:00Z');

test('every clone of a repository is one project, and credentials in a remote never name it', () => {
  const https = observeProject('https://user:secret@GitLab.example.com/Team/Shop-API.git', 'folder');
  assert.equal(https.id, observeProject('git@gitlab.example.com:team/shop-api.git', 'other').id);
  assert.equal(https.id, observeProject('ssh://git@gitlab.example.com/team/shop-api', 'other').id);
  assert.match(https.id, /^[0-9a-f]{16}$/);
  assert.equal(https.name, 'Shop-API');
  assert.notEqual(observeProject('https://gitlab.example.com/team/other.git', 'x').id, https.id);
  const local = observeProject(undefined, 'Sandbox');
  assert.equal(local.name, 'Sandbox');
  assert.equal(local.id, observeProject('not a remote', 'sandbox').id);
  assert.notEqual(local.id, https.id);
});

test('the address is http or https without credentials, and plain http off this machine is marked', () => {
  assert.deepEqual(observeAddress(' https://ops.example.com/ '), { base: 'https://ops.example.com', insecure: false });
  assert.deepEqual(observeAddress('http://ops.lan:8787/team/'), { base: 'http://ops.lan:8787/team', insecure: true });
  assert.equal(observeAddress('http://127.0.0.1:8787').insecure, false);
  for (const bad of ['', 'ops', 'ftp://ops.example.com', 'https://me:pw@ops.example.com', 'https://ops.example.com/?a=1', 'https://ops.example.com/#x', 5]) {
    assert.throws(() => observeAddress(bad), /address/, String(bad));
  }
  assert.ok(observeTokenPattern.test(`xdo_${'a'.repeat(43)}`));
  assert.ok(!observeTokenPattern.test('xdo_short'));
});

test('common secret shapes are hidden in a line that leaves the machine', () => {
  const cases = {
    'git clone https://bot:hunter2@gitlab.example.com/a/b.git': 'git clone https://***@gitlab.example.com/a/b.git',
    'curl -H "Authorization: Bearer abcdef0123456789" https://x': /Authorization: \*\*\*|Bearer \*\*\*/,
    'API_KEY=sk-abcdefghijklmnopqrstuv npm test': 'API_KEY=*** npm test',
    'deploy --password "p w" --token=abc': /--password \*\*\* --token=\*\*\*/,
    'echo ghp_abcdefghijklmnopqrstuvwxyz0123': 'echo ***',
    'npm test': 'npm test'
  };
  for (const [input, expected] of Object.entries(cases)) {
    const output = redactSecrets(input);
    if (typeof expected === 'string') assert.equal(output, expected);
    else assert.match(output, expected);
    assert.doesNotMatch(output, /hunter2|abcdef0123456789|sk-abc|p w|ghp_/);
  }
});

function source(extra = {}) {
  const runs = [
    {
      id: 'r1', prompt: 'Add /healthz with token=abc123', time: now - 600_000, status: 'active', trees: [{ branch: 'xdev/squad/r1', pushed: { url: 'https://git.example.com/mr/7' } }],
      steps: [
        { role: 'Implement', status: 'done', model: 'opus', effort: 'high', attempts: 2, costUsd: 1.23456, tokens: 9000, ms: 120_000, brief: 'secret brief', summary: 'Done' },
        { role: 'Review', status: 'blocked', question: 'Which file?', brief: 'secret brief' }
      ],
      verify: { time: now - 1000, checks: [{ ok: true }, { ok: false }] }
    },
    { id: 'r2', prompt: 'Old', title: 'Shipped', time: now - 9_000_000, finished: now - 8_000_000, status: 'done', steps: [{ role: 'Implement', status: 'done', costUsd: 0.5, profile: 'Max (jane.doe@example.com)' }] }
  ];
  return {
    now, extension: '0.38.0', project: { id: 'a'.repeat(16), name: 'shop' }, runs, currentStep: () => 1, planTasks: 2,
    overview: {
      accounts: [{ name: 'Max (jane.doe@example.com)', provider: 'Claude Code', plan: 'max', state: 'ok', windows: [{ label: '5h', usedPercent: 42.5, resetsAt: 'x' }] }],
      runs: [{ id: 'r1', title: 'Add /healthz', state: 'blocked', question: 'Which file?' }]
    },
    workflow: { id: 'w1', brief: 'Readiness probe', approved: ['REQ-1: health', 'Design text'], version: 2, draft: 'draft', runs: ['r1'], time: now - 10_000_000, issue: { number: 12, title: 'Probe' } },
    roleModels: { Review: 'sonnet' }, roleEfforts: {},
    audit: [{ at: '2026-12-09T07:00:00Z', source: 'mcp', action: 'squad_send', ok: false, error: 'Bearer abcdef0123456789 refused', details: { prompt: 'private text' } }],
    ...extra
  };
}

test('a finished run carries its check state with at most five reasons of 200 characters, and an active run carries none', () => {
  const many = Array.from({ length: 8 }, (_, index) => ({ role: 'Implement', status: 'done', tests: '', costUsd: index }));
  const payload = observePayload(source({ runs: [
    { id: 'r1', prompt: 'A', time: now - 9_000, status: 'active', steps: [{ role: 'Implement', status: 'running' }] },
    { id: 'r2', prompt: 'B', time: now - 9_000, finished: now - 1000, status: 'done', steps: many, trees: [{ target: '.', branch: 'b', commit: 'c' }] },
    { id: 'r3', prompt: 'C', time: now - 9_000, finished: now - 1000, status: 'done', steps: [{ role: 'Implement', status: 'done', tests: 'ok' }], trees: [{ target: '.', branch: 'b', commit: 'c' }],
      verify: { time: now, checks: [{ repo: '.', ok: false, command: `npm test ${'x'.repeat(400)}`, code: 1 }] } },
    { id: 'r4', prompt: 'D', time: now - 9_000, finished: now - 1000, status: 'done', steps: [{ role: 'Review', status: 'done' }] }
  ] }));
  assert.equal(payload.runs[0].check, undefined, 'an active run carries no check');
  assert.equal(payload.runs[3].check, undefined, 'a run without a worktree has nothing to check');
  assert.equal(payload.runs[1].check.state, 'unchecked');
  assert.equal(payload.runs[1].check.reasons.length, 5, 'more than five reasons are cut to five');
  for (const reason of payload.runs[1].check.reasons) assert.ok(reason.length <= 200);
  assert.deepEqual(payload.runs[2].check, { state: 'failed', reasons: ['1 verify command failed.'] }, 'only the state and the reasons, and no command');
});

test('failed checks leave the machine as a count, never as the text of a command, and an overridden run says which actions', () => {
  const trees = [{ target: '.', branch: 'b', commit: 'c' }];
  const base = { prompt: 'P', time: now - 9_000, finished: now - 1000, status: 'done', steps: [{ role: 'Implement', status: 'done', tests: 'ok' }], trees };
  // A shape of secret that the redaction does not know: only leaving the command out keeps it on the machine.
  const failed = command => ({ repo: '.', ok: false, command, code: 1 });
  const commands = ['DB_PASSWORD=hunter2 npm test', 'npm run lint -- --key hunter2'];
  const lines = commands.map(command => `${command} failed with exit code 1.`);
  const payload = observePayload(source({ runs: [
    { ...base, id: 'f1', verify: { time: now, checks: [failed(commands[0])] } },
    { ...base, id: 'f2', verify: { time: now, checks: [failed(commands[0]), { repo: '.', ok: true, command: 'npm run build', code: 0 }, failed(commands[1])] } },
    { ...base, id: 'o1', override: { time: now, action: 'merge', state: 'failed', reasons: lines } },
    { ...base, id: 'o2', override: { time: now, action: 'push', state: 'unchecked', reasons: ['No verify command ran on this run.'] } },
    { ...base, id: 'o3', override: { time: now, action: 'merge', actions: ['push', 'merge'], state: 'unchecked', reasons: ['No verify command ran on this run.'] } },
    { ...base, id: 'u1' }
  ] }));
  assert.deepEqual(payload.runs.map(run => run.check), [
    { state: 'failed', reasons: ['1 verify command failed.'] },
    { state: 'failed', reasons: ['2 verify commands failed.'] },
    { state: 'overridden', reasons: ['2 verify commands failed.'], actions: ['merge'] },
    { state: 'overridden', reasons: ['No verify command ran on this run.'], actions: ['push'] },
    { state: 'overridden', reasons: ['No verify command ran on this run.'], actions: ['merge', 'push'] },
    { state: 'unchecked', reasons: ['No verify command ran on this run.'] }
  ]);
  assert.ok(!JSON.stringify(payload).includes('hunter2'));
});

test('a run that was merged or pushed after it finished carries when it was delivered, its plan, the run it went into, and its cost', () => {
  const base = { prompt: 'P', time: now - 9_000_000, finished: now - 60_000, status: 'done', sessions: [], costUsd: 0.75, steps: [{ role: 'Implement', status: 'done', costUsd: 0.5 }] };
  const tree = (extra = {}) => ({ target: '.', branch: 'b', commit: 'c', ...extra });
  const runs = [
    { ...base, id: 'pushed', batch: 'plan-1', combinedInto: 'whole', costUsd: 1.23456, trees: [tree({ pushed: { url: 'https://git.example.com/mr/7', time: now - 30_000 } })] },
    { ...base, id: 'merged', trees: [tree({ merged: now - 20_000 })] },
    { ...base, id: 'two', trees: [tree({ merged: now - 50_000 }), tree({ target: 'api', pushed: { time: now - 10_000 } })] },
    { ...base, id: 'half', trees: [tree({ merged: now - 50_000 }), tree({ target: 'api' })] },
    { ...base, id: 'active', status: 'active', trees: [tree({ pushed: { time: now - 30_000 } })] },
    { ...base, id: 'text' },
    { ...base, id: 'again', finished: now - 10_000, trees: [tree({ pushed: { time: now - 30_000 } })] },
    { ...base, id: 'released', finished: now - 10_000, trees: [tree({ merged: now - 30_000 })] },
    { ...base, id: 'open', trees: [tree()] }
  ];
  const sent = Object.fromEntries(observePayload(source({ runs })).runs.map(run => [run.id, run]));
  const at = time => new Date(time).toISOString();
  assert.deepEqual([sent.pushed.deliveredAt, sent.pushed.batch, sent.pushed.combinedInto, sent.pushed.costUsd], [at(now - 30_000), 'plan-1', 'whole', 1.2346]);
  assert.equal(sent.merged.deliveredAt, at(now - 20_000), 'a local merge delivers too');
  assert.equal(sent.two.deliveredAt, at(now - 10_000), 'with several repositories, the last one that was merged or pushed');
  assert.equal(sent.merged.costUsd, 0.75, 'the cost of the run as the machine counts it, with the reviews of an AI approver');
  for (const id of ['merged', 'open']) assert.ok(!('batch' in sent[id]) && !('combinedInto' in sent[id]), `${id} is a run alone`);
  for (const [id, why] of [['half', 'one repository is not delivered'], ['active', 'an active run'], ['text', 'a run without a worktree'],
    ['again', 'a run that finished again after its push'], ['released', 'a run that was committed to after its merge'], ['open', 'a run that was neither merged nor pushed']]) {
    assert.ok(!('deliveredAt' in sent[id]), why);
  }
  // Only two ids, one time and one number are added.
  const { deliveredAt, batch, combinedInto, costUsd, ...rest } = sent.pushed;
  assert.deepEqual(Object.keys(rest).sort(), Object.keys(sent.open).filter(key => key !== 'costUsd').sort());
});

test('the payload carries runs, steps, the workflow, quotas, and audit actions, and nothing a worker was told', () => {
  const payload = observePayload(source());
  assert.equal(payload.v, 1);
  assert.equal(payload.sentAt, '2026-12-09T08:00:00.000Z');
  assert.deepEqual(payload.runs[0], {
    id: 'r1', title: 'Add /healthz', status: 'active', state: 'blocked', step: 1, startedAt: new Date(now - 600_000).toISOString(), finishedAt: undefined,
    branch: 'xdev/squad/r1', note: 'Which file?', mergeRequest: 'https://git.example.com/mr/7', verify: { at: new Date(now - 1000).toISOString(), passed: 1, failed: 1 },
    steps: [
      { role: 'Implement', model: 'opus', effort: 'high', status: 'done', attempts: 2, costUsd: 1.2346, tokens: 9000, ms: 120_000 },
      { role: 'Review', model: 'sonnet', effort: 'default', status: 'blocked', attempts: 0, costUsd: 0, tokens: 0, ms: 0 }
    ]
  });
  assert.equal(payload.runs[1].title, 'Shipped');
  assert.equal(payload.runs[1].steps[0].attempts, 1, 'a step that cost something ran once');
  assert.equal(payload.runs[1].steps[0].account, 'Max (j…@example.com)', 'a step names its account, with the email address shortened');
  assert.ok(!JSON.stringify(payload).includes('jane.doe'));
  assert.deepEqual(payload.workflow, {
    id: 'w1', title: 'Probe', stages: payload.workflow.stages, stage: 2, draft: true, planWaiting: false, startedAt: new Date(now - 10_000_000).toISOString(), issue: '#12', runs: ['r1']
  });
  assert.ok(payload.workflow.stages.length >= 4);
  assert.deepEqual(payload.accounts, [{ name: 'Max (j…@example.com)', provider: 'Claude Code', plan: 'max', state: 'ok', windows: [{ label: '5h', usedPercent: 42.5 }] }]);
  assert.deepEqual(payload.audit, [{ at: '2026-12-09T07:00:00Z', source: 'mcp', action: 'squad_send', ok: false, error: 'Bearer *** refused' }]);
  assert.equal(payload.live, undefined);
  assert.equal(payload.documents, undefined);
  const text = JSON.stringify(payload);
  for (const secret of ['secret brief', 'private text', 'jane.doe', 'abcdef0123456789', 'abc123']) assert.ok(!text.includes(secret), secret);
});

test('a run with a deploy sends what it deployed and where to open it, never the health address, and a run without one sends none', () => {
  const deployTime = now - 300_000, healthTime = now - 60_000;
  const tree = (target, deploy) => ({ target, repo: `/w/${target}`, path: `/t/${target}`, branch: 'xdev/squad/d1', base: 'b', commit: 'c', ...(deploy ? { deploy } : {}) });
  const health = { url: 'https://10.0.0.7/internal/healthz?token=hunter2', status: 200, time: healthTime };
  const base = { prompt: 'Deploy it', time: now - 900_000, finished: now - 600_000, status: 'done', steps: [{ role: 'Implement', status: 'done', tests: 'ok' }] };
  const mergedAt = now - 240_000, liveAt = now - 120_000, pipeline = 'https://gitlab.example.com/shop/api/-/pipelines/9';
  const payload = observePayload(source({ runs: [
    { ...base, id: 'd1', trees: [
      tree('services/api', {
        from: 'dev', to: 'build-dev', url: 'https://gitlab.example.com/shop/api/-/merge_requests/4', open: 'https://shop.dev.example.com', time: deployTime, health,
        state: 'up', mergedAt, liveAt, pipeline: { status: 'success', url: pipeline }, reason: 'glab was not found at /home/jane.doe/bin/glab'
      }),
      tree('.', { from: 'main', time: deployTime, state: 'deploying', mergedAt, pipeline: { status: 'running', url: 'javascript:alert(1)' } }),
      // A health check on a repository that was not deployed records no branch: it is no deploy.
      tree('docs', { from: '', time: now, health: { ...health, status: 503 } }),
      tree('web')
    ] },
    { ...base, id: 'd2', trees: [tree('services/api')] },
    { ...base, id: 'd3' },
    // A record kept by hand, or by an older version, with an address that is not one a person may open.
    { ...base, id: 'd4', trees: [tree('services/api', { from: 'dev', open: 'https://deploy:hunter2@shop.dev.example.com', time: deployTime })] }
  ] }));
  assert.deepEqual(payload.runs[0].deploys, [
    {
      repo: 'services/api', from: 'dev', to: 'build-dev', mergeRequest: 'https://gitlab.example.com/shop/api/-/merge_requests/4', open: 'https://shop.dev.example.com',
      time: new Date(deployTime).toISOString(), health: { status: 200, time: new Date(healthTime).toISOString() },
      state: 'up', mergedAt: new Date(mergedAt).toISOString(), liveAt: new Date(liveAt).toISOString(), pipeline: { status: 'success', url: pipeline }
    },
    { repo: 'shop', from: 'main', time: new Date(deployTime).toISOString(), state: 'deploying', mergedAt: new Date(mergedAt).toISOString(), pipeline: { status: 'running' } }
  ], 'the first folder is named by the project; a pipeline link that is not http is left out, and so is why a state is unknown');
  assert.ok(!('deploys' in payload.runs[1]), 'a run without a deploy sends none');
  assert.ok(!('deploys' in payload.runs[2]));
  assert.deepEqual(payload.runs[3].deploys, [{ repo: 'services/api', from: 'dev', time: new Date(deployTime).toISOString() }]);
  const text = JSON.stringify(payload);
  for (const secret of ['10.0.0.7', 'healthz', 'hunter2', 'jane.doe', 'javascript']) assert.ok(!text.includes(secret), secret);
  // The field is new and optional: the payload keeps its version, so a server from before this change reads the rest.
  assert.equal(payload.v, 1);
});

test('the live log and stage documents go only when given, with secrets hidden in log lines', () => {
  const workflow = source().workflow;
  const documents = observeDocuments(workflow, '# Report');
  assert.deepEqual(documents.map(item => item.name), [...observePayload(source()).workflow.stages.slice(0, 2), 'Report']);
  assert.deepEqual(observeDocuments(undefined, 'x'), []);
  // The evidence file goes beside the report, as the document Evidence, and only when it is given.
  const withEvidence = observeDocuments(workflow, '# Report', '# Evidence file');
  assert.deepEqual(withEvidence.map(item => item.name), [...documents.map(item => item.name), 'Evidence']);
  assert.deepEqual(withEvidence.at(-1), { workflow: 'w1', name: 'Evidence', text: '# Evidence file' });
  assert.deepEqual(observeDocuments(workflow, undefined, ' ').map(item => item.name), documents.slice(0, 2).map(item => item.name));
  assert.deepEqual(observeDocuments(undefined, 'x', 'y'), []);
  const payload = observePayload(source({
    documents,
    live: [{ run: 'r1', step: 0, role: 'Implement', since: now - 5000, counts: { reads: 1, edits: 0, commands: 1, problems: 0 }, items: [
      { n: 1, kind: 'read', text: 'src/a.ts', time: now - 4000 }, { n: 2, kind: 'run', text: `curl -H "X: 1" https://bot:pw@host/x ${'y'.repeat(400)}`, time: now - 3000 }
    ] }]
  }));
  assert.equal(payload.documents.length, 3);
  assert.equal(payload.live[0].items[0].text, 'src/a.ts');
  assert.match(payload.live[0].items[1].text, /https:\/\/\*\*\*@host/);
  assert.ok(payload.live[0].items[1].text.length <= 240);
});

test('the sender skips an unchanged picture, sends only new log lines and documents, and waits longer after each failure', async () => {
  let time = now;
  const posts = [];
  let answer = { status: 200 };
  const sender = new ObserveSender(async body => { posts.push(body); return answer; }, () => time);
  const live = n => [{ run: 'r1', step: 0, role: 'Implement', since: now - 5000, counts: { reads: n, edits: 0, commands: 0, problems: 0 }, items: Array.from({ length: n }, (_, index) => ({ n: index + 1, kind: 'read', text: `f${index}`, time: now })) }];
  const documents = [{ workflow: 'w1', name: 'Requirements', text: 'REQ-1' }];
  const picture = n => observePayload(source({ now: time, live: live(n), documents }));

  assert.equal(await sender.send(picture(2)), 'sent');
  assert.equal(posts[0].live[0].items.length, 2);
  assert.equal(posts[0].documents.length, 1);
  time += 5000;
  assert.equal(await sender.send(picture(2)), 'unchanged', 'only the time of sending changed');
  time += 5000;
  assert.equal(await sender.send(picture(3)), 'sent');
  assert.deepEqual(posts[1].live[0].items.map(item => item.n), [3], 'lines the server has are left out');
  assert.equal(posts[1].documents, undefined, 'a document the server has is not sent again');
  time += 6 * 60_000;
  assert.equal(await sender.send(picture(3)), 'sent', 'a heartbeat after five minutes');
  assert.deepEqual(posts[2].live[0].items, []);

  // A step that starts again counts from 1: all of its lines are new.
  const restarted = picture(3);
  restarted.live[0].since = now;
  time += 1000;
  assert.equal(await sender.send(restarted), 'sent');
  assert.equal(posts[3].live[0].items.length, 3);

  answer = { status: 500, error: 'boom' };
  time += 1000;
  assert.equal(await sender.send(picture(4)), 'failed');
  assert.match(sender.lastError, /500: boom/);
  time += 10_000;
  assert.equal(await sender.send(picture(4)), 'waiting');
  time += 25_000;
  assert.equal(await sender.send(picture(4)), 'failed');
  time += 45_000;
  assert.equal(await sender.send(picture(4)), 'waiting', 'the wait doubled');
  answer = { status: 200 };
  assert.equal(await sender.send(picture(4), true), 'sent', 'a forced send does not wait');
  assert.equal(posts.at(-1).live[0].items.at(-1).n, 4);
  assert.equal(sender.lastError, undefined);

  answer = { status: 401, error: 'Unknown token' };
  time += 6 * 60_000;
  assert.equal(await sender.send(picture(4)), 'rejected');
  const count = posts.length;
  assert.equal(await sender.send(picture(5), true), 'rejected');
  assert.equal(posts.length, count, 'a refused token is not sent again');

  const offline = new ObserveSender(async () => { throw new Error('ECONNREFUSED'); }, () => time);
  assert.equal(await offline.send(picture(1)), 'failed');
  assert.match(offline.lastError, /could not be reached: ECONNREFUSED/);
});

test('the consent text says what goes and what never goes', () => {
  const plain = observeConsent({ activity: false, documents: false, library: false });
  assert.match(plain, /Never sent: API keys, sign-in data, source code, diffs, prompts, or chat text/);
  assert.match(plain, /when it was merged or pushed after its last commit, the id of its parallel plan and of the run it was merged into, and its whole cost/, 'the fields of the value page are named');
  assert.doesNotMatch(plain, /live log|Squad memory/);
  assert.match(plain, /the address of a deployed result, what GitLab says of the deploy with the link of its pipeline, and the status of its last health check, not the health address/);
  const all = observeConsent({ activity: true, documents: true, library: true });
  assert.match(all, /live log of working steps/);
  assert.match(all, /SDLC report/);
  assert.match(all, /evidence file/);
  assert.doesNotMatch(plain, /evidence file/);
  assert.match(all, /your agents receive those skills and notes as instructions/);
});

test('the consent text names approvals from the web, what they allow, and what the site then gets', () => {
  const off = observeConsent({ activity: false, documents: false, library: false });
  assert.doesNotMatch(off, /approve/i);
  const on = observeConsent({ activity: false, documents: false, library: false, approvals: true, approvalKinds: ['plan', 'step', 'stage'] });
  assert.ok(on.includes('People who may approve on that site can then start work on this computer, and, for the kinds you add, merge, push with your git sign-in, and ask for a deploy. So can someone who takes over that site.'));
  assert.match(on, /plan, step, stage/);
  assert.match(on, /not its brief/);
  assert.match(on, /draft of a stage/);
  assert.match(on, /VS Code or in the Lead session/);
});

/** A Squad picture with one of each thing a person can say yes to. */
function approvable(extra = {}) {
  const trees = [{ target: '.', repo: '/r', path: '/w', base: 'b0', branch: 'xdev/squad/r2', commit: 'c2', files: 3 }];
  return {
    kinds: ['plan', 'step', 'stage', 'merge', 'push', 'deploy'],
    runs: [
      { id: 'r1', prompt: 'Add /healthz', time: now - 9_000, status: 'active', steps: [
        { role: 'Implement', status: 'done', brief: 'secret brief one' }, { role: 'Review', status: 'pending', brief: 'Review the change. Read secret brief two', model: 'sonnet', accountId: 'a2' }
      ] },
      { id: 'r2', prompt: 'Ship the probe', time: now - 9_000, finished: now - 1000, status: 'done', steps: [{ role: 'Implement', status: 'done', tests: '' }], trees },
      { id: 'r3', prompt: 'Pushed', time: now - 9_000, finished: now - 1000, status: 'done', steps: [{ role: 'Implement', status: 'done', tests: '' }],
        trees: [{ ...trees[0], branch: 'xdev/squad/r3', merged: now - 500, pushed: { remote: 'origin', target: 'main', mergeRequest: true, time: now - 400 } }] }
    ],
    busyRuns: [], currentStep: run => run.steps.findIndex(step => step.status !== 'done' && step.status !== 'skipped'),
    workflow: { id: 'w1', brief: 'Readiness', approved: ['REQ-1: health'], version: 2, draft: 'Design: add a probe. token=abc123' },
    plan: { id: 'p1', jobs: [
      { role: 'Implement', brief: 'Add the health endpoint. Then secret brief three with token=abc123', repo: '.', model: 'opus', accountId: 'a1', profile: 'Max' },
      { role: 'Review', brief: 'Review the change\nsecret brief four', model: 'sonnet', accountId: 'a2' }
    ], preflight: [{ level: 'warn', code: 'no-verify', text: 'No verify command ran in api.' }] },
    approver: 'human', pushes: { r2: { target: 'main', title: 'Ship the probe' } }, deploys: { r3: [{ repo: '.', from: 'main', to: 'production' }] },
    ...extra
  };
}

test('offers name what a person may say yes to on the web, sealed by what the yes depends on, and never carry a brief', () => {
  const { observeOffers, offerSubject } = require('../dist/observe.js');
  const offers = observeOffers(approvable());
  assert.deepEqual(offers.map(offer => [offer.kind, offerSubject(offer)]), [['plan', 'p1'], ['stage', 'w1'], ['step', 'r1'], ['merge', 'r2'], ['push', 'r2'], ['deploy', 'r3']]);
  for (const offer of offers) {
    assert.match(offer.id, /^[0-9a-f]{16}$/);
    assert.match(offer.seal, /^[0-9a-f]{64}$/);
  }
  const [plan, stage, step, merge, push, deploy] = offers;
  assert.deepEqual(plan.shown.tasks, [{ role: 'Implement', title: 'Add the health endpoint', repo: '.', model: 'opus' }, { role: 'Review', title: 'Review the change', model: 'sonnet' }]);
  assert.deepEqual(plan.shown.findings, [{ level: 'warn', text: 'No verify command ran in api.' }]);
  assert.equal(plan.shown.approver, 'human');
  assert.deepEqual(stage.shown.stage, { name: 'Design', index: 1, draft: 'Design: add a probe. token=***' });
  assert.deepEqual(step.shown.step, { role: 'Review', title: 'Review the change', index: 1, count: 2, model: 'sonnet' });
  assert.equal(merge.check.state, 'unchecked', 'a run that nothing checked says so');
  assert.deepEqual(merge.shown.trees, [{ repo: '.', branch: 'xdev/squad/r2', files: 3 }]);
  assert.equal(push.shown.target, 'main');
  assert.equal(push.shown.title, 'Ship the probe');
  assert.deepEqual(deploy.shown.deploys, [{ repo: '.', from: 'main', to: 'production' }]);
  const text = JSON.stringify(offers);
  for (const secret of ['secret brief', 'abc123']) assert.ok(!text.includes(secret), secret);

  // The same state is the same offer; what the yes depends on changes its seal, and so its id.
  assert.deepEqual(observeOffers(approvable()), offers);
  const replaced = approvable();
  replaced.plan.jobs[1].brief = 'Review the change\nand the tests';
  const again = observeOffers(replaced)[0];
  assert.notEqual(again.seal, plan.seal);
  assert.notEqual(again.id, plan.id);
  const edited = approvable({ workflow: { ...approvable().workflow, draft: 'Design: another probe.' } });
  assert.notEqual(observeOffers(edited)[1].seal, stage.seal);

  // Only the kinds this computer allows; a working run waits for no one; a run that is pushed is not offered for a push.
  assert.deepEqual(observeOffers(approvable({ kinds: ['plan'] })).map(offer => offer.kind), ['plan']);
  assert.deepEqual(observeOffers(approvable({ kinds: [] })), []);
  assert.ok(!observeOffers(approvable({ busyRuns: ['r1'] })).some(offer => offer.kind === 'step'));
  assert.ok(!observeOffers(approvable({ pushes: {} })).some(offer => offer.kind === 'push'), 'no push without the target the Squad view proposes');
  assert.ok(!observeOffers(approvable()).some(offer => offer.kind === 'push' && offer.run === 'r3'));
});

test('the payload carries offers and the answers to decisions only when there are some', () => {
  const { observeOffers } = require('../dist/observe.js');
  const offers = observeOffers(approvable());
  const decided = [{ id: 'd'.repeat(16), ok: false, message: 'The chat is busy.' }];
  const payload = observePayload(source({ offers, decided }));
  assert.deepEqual(payload.offers, offers);
  assert.deepEqual(payload.decided, decided);
  const plain = observePayload(source());
  assert.equal(plain.offers, undefined);
  assert.equal(plain.decided, undefined);
});

test('one item syncs by what changed since both sides agreed', () => {
  assert.equal(syncAction('a', 'a', undefined), 'same');
  assert.equal(syncAction(undefined, undefined, 'a'), 'same');
  assert.equal(syncAction('a', undefined, undefined), 'push');
  assert.equal(syncAction(undefined, 'a', undefined), 'pull');
  assert.equal(syncAction('b', 'a', 'a'), 'push');
  assert.equal(syncAction('a', 'b', 'a'), 'pull');
  assert.equal(syncAction('b', 'c', 'a'), 'push', 'both changed: this machine wins');
  assert.equal(syncAction(undefined, 'a', 'a'), 'removeRemote', 'deleted here');
  assert.equal(syncAction('a', undefined, 'a'), 'removeLocal', 'deleted by a teammate');
  assert.equal(syncAction(undefined, 'b', 'a'), 'pull', 'deleted here but changed there: it comes back');
  assert.equal(syncAction('b', undefined, 'a'), 'push', 'deleted there but changed here: it goes back');
});

const skill = (name, instructions, extra = {}) => ({ id: name, name, description: '', instructions, enabled: true, ...extra });
const note = (id, text, pinned = false) => ({ id, text, source: 'You', pinned, time: now });
const remoteOf = (skills = [], memory = [], artifacts = []) => ({ rev: 1, skills: skills.map(({ name, description, instructions }) => ({ name, description, instructions })), memory, artifacts });

test('a library sync sends, takes, and removes skills, notes, and artifacts, and keeps both sides of a conflict', () => {
  const local = {
    skills: [skill('Mine', 'new here'), skill('Shared', 'same'), skill('Edited here', 'v2'), skill('Edited there', 'v1'), skill('Both', 'mine'), skill('Gone there', 'old')],
    memory: [note('n-local', 'Use pnpm'), note('n-same', 'Node 24'), note('n-pin', 'Pinned there'), note('n-gone', 'Removed there'), note('n-dup', 'Said twice')],
    artifacts: [{ name: 'Design', hash: 'h-local-2' }, { name: 'Plan', hash: 'h-plan' }, { name: 'Dropped', hash: 'h-drop' }]
  };
  const remote = remoteOf(
    [skill('Shared', 'same'), skill('Edited here', 'v1'), skill('Edited there', 'v2'), skill('Both', 'theirs'), skill('Theirs', 'new there'), skill('Gone here', 'old')],
    [note('n-same', 'Node 24'), note('n-pin', 'Pinned there', true), note('n-new', 'From a teammate'), note('n-dup-2', 'said  TWICE'), note('n-deleted-here', 'Deleted here')],
    [{ name: 'design', kind: 'markdown', description: '', hash: 'h-old' }, { name: 'Spec', kind: 'markdown', description: 'd', hash: 'h-spec' }, { name: 'Removed here', kind: 'text', description: '', hash: 'h-rm' }]
  );
  const base = {
    skills: { 'Edited here': skillHash(skill('Edited here', 'v1')), 'Edited there': skillHash(skill('Edited there', 'v1')), Both: skillHash(skill('Both', 'base')), 'Gone there': skillHash(skill('Gone there', 'old')), 'Gone here': skillHash(skill('Gone here', 'old')), Shared: skillHash(skill('Shared', 'same')) },
    memory: { 'n-same': noteHash(note('n-same', 'Node 24')), 'n-pin': noteHash(note('n-pin', 'Pinned there')), 'n-gone': noteHash(note('n-gone', 'Removed there')), 'n-deleted-here': noteHash(note('n-deleted-here', 'Deleted here')) },
    artifacts: { design: 'h-old', dropped: 'h-drop', 'removed here': 'h-rm' }
  };
  const plan = planLibrarySync(local, remote, base);

  assert.deepEqual(plan.skills.upsert.map(item => item.name).sort(), ['Both', 'Edited here', 'Mine']);
  assert.deepEqual(plan.skills.remove, ['Gone here']);
  assert.deepEqual(plan.skills.merged.map(item => [item.name, item.instructions, item.enabled]), [
    ['Mine', 'new here', true], ['Shared', 'same', true], ['Edited here', 'v2', true], ['Edited there', 'v2', true], ['Both', 'mine', true], ['Both (sync copy)', 'theirs', false], ['Theirs', 'new there', true]
  ]);
  assert.equal(plan.skills.changed, true);
  assert.deepEqual([plan.skills.pulled, plan.skills.conflicts], [2, 1]);
  assert.ok(!plan.skills.upsert.some(item => 'id' in item || 'enabled' in item), 'only the name, description, and instructions go');

  assert.deepEqual(plan.memory.upsert.map(item => item.id), ['n-local'], 'a note a teammate wrote by themselves is not sent twice');
  assert.deepEqual(plan.memory.pull.map(item => [item.id, item.pinned]), [['n-pin', true], ['n-new', false]]);
  assert.deepEqual(plan.memory.removeLocal, ['n-gone']);
  assert.deepEqual(plan.memory.remove, ['n-deleted-here']);

  assert.deepEqual(plan.artifacts.upsert, ['Design', 'Plan']);
  assert.deepEqual(plan.artifacts.pull.map(item => item.name), ['Spec']);
  assert.deepEqual(plan.artifacts.removeLocal, ['Dropped']);
  assert.deepEqual(plan.artifacts.remove, ['Removed here']);
  assert.deepEqual(planCounts(plan), { sent: 6, received: 6, removed: 6 });
});

test('with nothing agreed before, nothing is removed on either side, and a second sync is quiet', () => {
  const local = { skills: [skill('A', 'a')], memory: [note('n1', 'One')], artifacts: [{ name: 'Doc', hash: 'h1' }] };
  const remote = remoteOf([skill('B', 'b')], [note('n2', 'Two')], [{ name: 'Other', kind: 'text', description: '', hash: 'h2' }]);
  const plan = planLibrarySync(local, remote, emptyLibraryBase());
  assert.deepEqual(planCounts(plan), { sent: 3, received: 3, removed: 0 });

  const after = {
    skills: plan.skills.merged, memory: [...local.memory, ...plan.memory.pull],
    artifacts: [...local.artifacts, ...plan.artifacts.pull.map(({ name, hash }) => ({ name, hash }))]
  };
  const server = remoteOf(after.skills, after.memory, [...remote.artifacts, { name: 'Doc', kind: 'text', description: '', hash: 'h1' }]);
  const base = libraryBase(after, server);
  assert.deepEqual(Object.keys(base.skills).sort(), ['A', 'B']);
  assert.deepEqual(Object.keys(base.memory).sort(), ['n1', 'n2']);
  assert.deepEqual(Object.keys(base.artifacts).sort(), ['doc', 'other']);
  assert.deepEqual(planCounts(planLibrarySync(after, server, base)), { sent: 0, received: 0, removed: 0 });

  // An item the server did not take is not in the base, so it is sent again instead of being read as deleted.
  const partial = libraryBase(after, remoteOf(after.skills, [note('n2', 'Two')], server.artifacts));
  assert.deepEqual(Object.keys(partial.memory), ['n2']);
  assert.deepEqual(planLibrarySync(after, remoteOf(after.skills, [note('n2', 'Two')], server.artifacts), partial).memory.upsert.map(item => item.id), ['n1']);
});

test('this machine and the server give a document the same hash', () => {
  assert.equal(artifactHash('markdown', 'Design', '# D'), serverLibrary.artifactHash('markdown', 'Design', '# D'));
  assert.notEqual(artifactHash('markdown', 'Design', '# D'), artifactHash('text', 'Design', '# D'));
});

function memento() {
  const values = new Map();
  return { get: key => values.get(key), update: async (key, value) => { values.set(key, value); } };
}

test('a workspace gets the default task skills once, and one the user deleted stays deleted', async () => {
  assert.deepEqual(defaultSkills.map(item => item.name), ['Tasks: Superpowers plan', 'Tasks: Spec Kit']);
  const storage = memento();
  const customizations = new SquadCustomizations(storage);
  assert.equal(customizations.read().skills.length, 0, 'nothing is added until the extension asks');
  assert.equal((await customizations.addDefaults(defaultSkills)).added, 2);
  assert.equal((await customizations.addDefaults(defaultSkills)).added, 0);
  const [superpowers, specKit] = customizations.read().skills;
  assert.equal(superpowers.enabled, true);
  assert.match(superpowers.instructions, /failing test/);
  assert.match(specKit.instructions, /T001/);

  await customizations.removeSkill(specKit.id);
  assert.equal((await new SquadCustomizations(storage).addDefaults(defaultSkills)).added, 0, 'a reload does not bring it back');
  await customizations.saveSkill({ id: superpowers.id, name: superpowers.name, instructions: 'Our own way', enabled: true });
  assert.equal((await customizations.addDefaults(defaultSkills, true)).added, 1, 'asked for again, the missing one returns');
  assert.deepEqual(customizations.read().skills.map(item => [item.name, item.instructions.slice(0, 11)]), [['Tasks: Superpowers plan', 'Our own way'], ['Tasks: Spec Kit', 'The spec is']]);
});

test('Lead is given the enabled task skills, within a budget', () => {
  const skills = [
    skill('Tasks: A', 'How A', { description: 'When A' }), skill('Review checklist', 'Not for planning'), skill('Tasks: Off', 'x', { enabled: false }),
    skill('Tasks: Huge', 'x'.repeat(6_000)), skill('Tasks: B', 'How B')
  ];
  assert.deepEqual(taskSkills(skills), [{ name: 'Tasks: A', when: 'When A', how: 'How A' }, { name: 'Tasks: B', when: 'When it fits the request.', how: 'How B' }]);
  assert.deepEqual(taskSkills([]), []);
  assert.equal(taskSkills(defaultSkills.map(item => ({ ...item, id: item.name, enabled: true }))).length, 2, 'both defaults fit the budget');
});
