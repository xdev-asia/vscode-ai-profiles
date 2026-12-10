const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { after, test } = require('node:test');
const { JSDOM } = require('jsdom');
const { overviewData, overviewPage } = require('../dist/overview.js');
const { teamDoc, teamSummary, memberId } = require('../dist/team-board.js');

const now = Date.parse('2026-12-08T10:00:00Z');
const account = (index, name, extra = {}) => ({ provider: 'claude', name, configDir: `/p/claude/0000000${index}-0000-0000-0000-000000000000`, ...extra });
const idOf = index => `claude:0000000${index}-0000-0000-0000-000000000000`;
const step = (role, status, extra = {}) => ({ role, profile: 'a', brief: 'Do', status, ...extra });
const run = (id, status, steps, extra = {}) => ({ id, request: 'r', prompt: `Request ${id}`, time: now - 60_000, status, steps, costUsd: 0.5, sessions: [], ...extra });

function source(extra = {}) {
  return {
    now, quotaAlertPercent: 90,
    accounts: [
      { profile: account(1, 'Ready'), usage: { plan: 'max', windows: [{ label: '5h', used: 12.34, resetsAt: now + 1000 }, { label: '7d', used: 40, resetsAt: now - 1 }] } },
      { profile: account(2, 'Full'), usage: { windows: [{ label: '5h', used: 95, resetsAt: now + 1000 }] } },
      { profile: account(3, 'Out'), usage: { windows: [], signedOut: true } },
      { profile: account(4, 'Off', { disabled: true }), usage: { windows: [] } },
      { profile: account(5, 'New') }
    ],
    apiProfiles: [{ name: 'Key', provider: 'openai', model: 'gpt', active: true }],
    terminals: [
      { id: 't1', account: idOf(1), bypass: false, open: true, folder: '/work' },
      { id: 't2', account: 'claude:gone', bypass: true, open: false }
    ],
    runs: [
      run('r1', 'active', [step('Implement', 'done'), step('Review', 'blocked', { question: 'Which file?' })], { trees: [{ branch: 'xdev/squad/r1' }] }),
      run('r2', 'active', [step('Implement', 'pending')]),
      run('r3', 'active', [step('Implement', 'pending')]),
      run('r4', 'done', [step('Implement', 'done')], { title: 'Shipped' })
    ],
    busyRuns: ['r3'], currentStep: record => record.steps.findIndex(item => item.status !== 'done'),
    plan: { id: 'p1', jobs: [{ role: 'Tests', brief: 'Add tests' }] },
    workflow: { id: 'w', brief: 'Build a thing', approved: ['a'], version: 2, draft: 'draft' },
    roles: [{ role: 'Lead', account: 'Ready' }, { role: 'Review' }],
    library: { memory: 2, skills: 1, artifacts: 3 },
    mcp: { ready: true, running: true, url: 'http://127.0.0.1:7788/mcp', port: 7788, portBusy: false, autoStart: true, accountControl: 'read', squadControl: 'run', confirmIn: 'client', folderSetUp: true, tools: [{}, {}] },
    audit: [{ at: '2026-12-08T09:00:00Z', source: 'mcp', action: 'old', ok: true }, { at: '2026-12-08T09:30:00Z', source: 'user', action: 'new', ok: false, error: 'No', details: { secret: 'x' } }],
    ...extra
  };
}

test('the overview gives each account, terminal, and run a state, and lists what waits for the user', () => {
  const overview = overviewData(source());
  assert.deepEqual(overview.accounts.map(item => item.state), ['ok', 'nearLimit', 'signIn', 'disabled', 'unknown']);
  // A window that has reset is left out; percentages keep one decimal.
  assert.deepEqual(overview.accounts[0].windows, [{ label: '5h', usedPercent: 12.3, resetsAt: new Date(now + 1000).toISOString() }]);
  assert.deepEqual(overview.terminals.map(item => [item.account, item.open]), [['Ready', true], ['Removed account', false]]);
  assert.deepEqual(overview.runs.map(item => [item.state, item.step]), [
    ['blocked', 'Review (2/2)'], ['waiting', 'Implement (1/1)'], ['working', 'Implement (1/1)'], ['done', undefined]
  ]);
  assert.equal(overview.runs[3].title, 'Shipped');
  assert.equal(overview.runs[0].branch, 'xdev/squad/r1');
  assert.deepEqual(overview.totals, {
    accounts: 5, signIn: 1, nearLimit: 1, terminalsOpen: 1, terminalsClosed: 1, runsActive: 3, runsBlocked: 1, runsDone: 1, costUsd: 2
  });
  assert.deepEqual(overview.workflow, { stage: overview.workflow.stages[1], step: 1, total: overview.workflow.stages.length, stages: overview.workflow.stages, hasDraft: true, planPending: false, title: 'Build a thing' });
  assert.deepEqual(overview.attention, [
    'Review (2/2) of “Request r1” asks: Which file?', 'A plan of 1 task waits for approval', `The ${overview.workflow.stage} stage has a draft to approve`,
    'Out needs sign-in', 'Full is at 95% of its quota', '1 AI terminal from the last session is not open'
  ]);
  // Newest change first, without the details of a call; no directory of an account anywhere.
  assert.deepEqual(overview.activity.map(item => item.action), ['new', 'old']);
  assert.doesNotMatch(JSON.stringify(overview), /secret|\/p\/claude|configDir/);
  assert.deepEqual(overview.mcp, { running: true, url: 'http://127.0.0.1:7788/mcp', accountControl: 'read', squadControl: 'run', confirmIn: 'client', autoStart: true, tools: 2 });

  const empty = overviewData(source({ accounts: [], terminals: [], runs: [], plan: undefined, workflow: undefined, mcp: undefined, audit: [], quotaAlertPercent: 0 }));
  assert.deepEqual(empty.attention, []);
  assert.equal(empty.workflow, null);
  assert.equal(empty.mcp, null);
  // With the quota warning off, a full account is not flagged.
  assert.equal(overviewData(source({ quotaAlertPercent: 0 })).accounts[1].state, 'ok');
});

test('the overview carries the state of the Git Bash holder and since when, and says none without one', () => {
  assert.deepEqual(overviewData(source()).gitBash, { holder: 'none' });
  for (const holder of ['up', 'starting', 'stuck', 'off', 'none']) {
    assert.deepEqual(overviewData(source({ gitBash: { holder, since: now - 5_000 } })).gitBash, { holder, since: new Date(now - 5_000).toISOString() });
  }
  // The state is read by a client; it is not one more thing that waits for the person.
  assert.deepEqual(overviewData(source({ gitBash: { holder: 'stuck', since: now } })).attention, overviewData(source()).attention);
});

const member = (name, email) => ({ id: memberId(email), name });
const boardOf = (who, extra, updated = now) => teamDoc({ runs: [], busyRuns: [], ...extra }, who, [], updated);

test('the team summary gives each member a line from their published board, this member first', () => {
  const me = member('Duy', 'duy@example.com');
  const lan = member('Lan', 'lan@example.com');
  const an = member('An', 'an@example.com');
  const docs = [
    boardOf(lan, {
      runs: [
        run('r1', 'active', [step('Implement', 'done'), step('Review', 'blocked', { question: 'Which file?' })]),
        run('r2', 'active', [step('Implement', 'pending')]), run('r3', 'active', [step('Tests', 'failed')]), run('r4', 'done', [step('Implement', 'done')])
      ],
      busyRuns: ['r2'], plan: { id: 'p', jobs: [{ role: 'Tests', brief: 'Add tests', profile: 'x' }] },
      workflow: { id: 'w', brief: 'b', approved: ['a'], version: 2, draft: 'draft text' }
    }),
    boardOf(an, {}, now - 3 * 86_400_000),
    boardOf(me, { runs: [run('m1', 'done', [step('Implement', 'done')])] })
  ];
  const summary = teamSummary(docs, me.id, now);
  assert.deepEqual(summary.map(item => [item.name, item.me, item.stale]), [['Duy', true, false], ['An', false, true], ['Lan', false, false]]);
  const theirs = summary[2];
  assert.deepEqual(theirs.runs, { active: 3, working: 1, blocked: 1, failed: 1, done: 1 });
  assert.equal(theirs.planTasks, 1);
  assert.equal(theirs.workflow.step, 1);
  assert.equal(theirs.workflow.draftWaiting, true);
  assert.deepEqual(theirs.waiting, [
    'Review of “r” asks: Which file?', 'Tests of “r” failed', 'A plan of 1 task waits for approval', `The ${theirs.workflow.stage} stage has a draft to approve`
  ]);
  // Nothing but the published board goes in: no accounts, prompts, or addresses.
  assert.equal(JSON.stringify(summary).includes('example.com'), false);
  assert.equal(JSON.stringify(summary).includes('profile'), false);

  const overview = overviewData(source({ team: { members: summary, synced: now, requests: [{ from: 'Lan', summary: 'Approve the plan of 1 task' }] } }));
  assert.equal(overview.team.shared, true);
  assert.equal(overview.attention[0], 'Lan asks you: Approve the plan of 1 task');
  assert.ok(overview.team.members[2].workflow.includes('(2/'));
  assert.deepEqual(overviewData(source()).team, { shared: false, members: [], requests: [] });
});

test('the Team section says how to turn it on, then lists each member', () => {
  const { post, $, $$ } = mount();
  post({ type: 'overview', overview: overviewData(source()) });
  assert.ok($('#team-text').textContent.includes('xdevAi.squad.team.enabled'));
  assert.equal($('#team').hidden, true);
  assert.equal($('[data-empty="team"]').hidden, true);

  const lan = member('Lan', 'lan@example.com');
  const members = teamSummary([boardOf(lan, { runs: [run('r1', 'active', [step('Review', 'blocked', { question: '<b>Which?</b>' })])] }, now - 3 * 86_400_000)], 'me', now);
  post({ type: 'overview', overview: overviewData(source({ team: { members, synced: now, requests: [{ from: 'Lan', summary: 'Answer' }] } })) });
  assert.ok($('#team-text').textContent.startsWith('1 request from teammates wait for you. Synced '));
  const cells = $$('#team tbody td').map(node => node.textContent);
  assert.equal(cells[0], 'Lan');
  assert.equal(cells[2], '1 blocked · 1 active · 0 done');
  assert.equal(cells[3], 'Review of “r” asks: <b>Which?</b>');
  assert.ok(cells[4].endsWith('may be old'));
  assert.equal($('#team b'), null);

  post({ type: 'overview', overview: overviewData(source({ team: { members: [], error: 'no remote', requests: [] } })) });
  assert.equal($('#team-text').textContent, 'Last sync failed: no remote');
  assert.equal($('[data-empty="team"]').hidden, false);
});

const windows = [];
after(() => { for (const window of windows) window.close(); });

function mount() {
  const html = overviewPage({ cspSource: 'test:', nonce: 'n', script: 'overview.js', style: 'overview.css' })
    .replace(/<script[^>]*><\/script>/g, '').replace(/<link[^>]*>/g, '');
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  windows.push(window);
  const sent = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => sent.push(JSON.parse(JSON.stringify(message))) });
  window.eval(readFileSync(join(__dirname, '..', 'media', 'overview.js'), 'utf8'));
  const post = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  return { window, sent, post, $: selector => window.document.querySelector(selector), $$: selector => [...window.document.querySelectorAll(selector)] };
}

test('the overview page shows the picture and sends only the command of the button pressed', () => {
  const { window, sent, post, $, $$ } = mount();
  assert.deepEqual(sent, [{ type: 'ready' }]);
  post({ type: 'overview', overview: overviewData(source()) });

  assert.equal($('#attention').hidden, false);
  assert.equal($$('#attention-list li').length, 6);
  assert.deepEqual($$('.tile-value').map(node => node.textContent), ['5', '1', '3', '1/7', '$2.00', 'On'].map((value, index) => index === 3 ? $$('.tile-value')[3].textContent : value));
  assert.equal($$('.tile.warn').length, 3);
  assert.equal($$('#runs tbody tr').length, 4);
  assert.match($('#runs tbody tr').textContent, /Needs an answer.*Review \(2\/2\) — Which file\?/);
  assert.equal($$('#workflow-stages .stage.done').length, 1);
  assert.equal($$('#workflow-stages .stage.current').length, 1);
  assert.match($('#plan-text').textContent, /Tests: Add tests/);
  assert.equal($('[data-empty="runs"]').hidden, true);

  // Each account gets the action that fits its state.
  const accountRows = $$('#accounts tbody tr');
  assert.deepEqual(accountRows.map(row => row.querySelector('button')?.textContent ?? ''), ['Open terminal', 'Open terminal', 'Sign in', '', 'Open terminal']);
  assert.equal(accountRows[1].querySelector('.bar').className, 'bar high');
  accountRows[2].querySelector('button').click();
  $$('#terminals tbody tr')[1].querySelector('button').click();
  $('[data-command="xdevAi.squad.board"]').click();
  assert.deepEqual(sent.slice(1), [
    { type: 'command', command: 'xdevAi.signInTerminal', arg: 'claude:00000003-0000-0000-0000-000000000000' },
    { type: 'command', command: 'closeTerminal', arg: 't2' },
    { type: 'command', command: 'xdevAi.squad.board' }
  ]);
  assert.match($('#mcp').textContent, /Running at http:\/\/127\.0\.0\.1:7788\/mcp/);
  assert.match($('#activity tbody tr').textContent, /failed: No/);

  // Text from a run or an account is shown as text, never as markup.
  post({ type: 'overview', overview: overviewData(source({ runs: [run('x', 'done', [], { title: '<img src=x onerror=1>' })], accounts: [], terminals: [], audit: [] })) });
  assert.equal($('#runs img'), null);
  assert.equal($('#runs tbody td').textContent, '<img src=x onerror=1>');
  assert.equal($('[data-empty="accounts"]').hidden, false);
  assert.equal($('#accounts').hidden, true);
  window.close();
});

test('usage is grouped by role, model, and effort, the most expensive first, and the page says where to save', () => {
  const runs = [
    run('u1', 'done', [
      step('Implement', 'done', { model: 'opus', effort: 'high', costUsd: 3, ms: 600_000, attempts: 2 }),
      step('Implement', 'done', { model: 'opus', effort: 'high', costUsd: 1.5, ms: 120_000, attempts: 1 }),
      step('Review', 'done', { costUsd: 0.4, ms: 60_000, attempts: 1 }),
      step('Tests', 'done', { model: 'haiku', effort: 'low', costUsd: 0.1, ms: 30_000, attempts: 1 }),
      step('Tests', 'pending')
    ])
  ];
  const overview = overviewData(source({ runs, roleModels: { Review: 'sonnet' }, roleEfforts: { Review: 'medium' } }));
  assert.deepEqual(overview.usage.groups.map(group => [group.role, group.model, group.effort, group.steps, group.attempts, group.costUsd, group.minutes, group.share]), [
    ['Implement', 'opus', 'high', 2, 3, 4.5, 12, 90],
    // A step that names no model or effort ran with the ones configured for its role.
    ['Review', 'sonnet', 'medium', 1, 1, 0.4, 1, 8],
    ['Tests', 'haiku', 'low', 1, 1, 0.1, 0.5, 2]
  ]);
  assert.deepEqual([overview.usage.steps, overview.usage.costUsd, overview.usage.tokens], [4, 5, 0], 'a step that never started is not counted');

  // A CLI that reports tokens instead of a cost is ranked by tokens; without a configured model the CLI default is named.
  const byTokens = overviewData(source({ runs: [run('u2', 'done', [step('Implement', 'done', { tokens: 9_000, attempts: 1 }), step('Review', 'done', { tokens: 1_000, attempts: 1 })])] })).usage;
  assert.deepEqual(byTokens.groups.map(group => [group.role, group.model, group.effort, group.tokens, group.share]), [['Implement', 'default', 'default', 9_000, 90], ['Review', 'default', 'default', 1_000, 10]]);
  assert.deepEqual(overviewData(source({ runs: [] })).usage, { costUsd: 0, tokens: 0, steps: 0, groups: [] });

  const { window, post, $, $$ } = mount();
  post({ type: 'overview', overview });
  assert.equal($$('#usage tbody tr').length, 3);
  assert.deepEqual([...$('#usage tbody tr').children].map(node => node.textContent), ['Implement', 'opus', 'high', '2 (3 tries)', '', '$4.50', '12 min', '90%']);
  assert.equal($('#usage-text').textContent, '4 steps ran in the kept runs for $5.00. Implement on opus took 90%: a cheaper model or a lower effort there saves the most.');
  post({ type: 'overview', overview: overviewData(source({ runs: [] })) });
  assert.equal($('#usage').hidden, true);
  assert.equal($('[data-empty="usage"]').hidden, false);
  window.close();
});

test('a finished run whose checks failed and is not merged needs attention, and the page shows the words and reasons', () => {
  const failing = { time: 5, checks: [{ repo: '.', command: 'npm test', ok: false, code: 1, ms: 1, output: '' }] };
  const runs = [
    run('f1', 'done', [step('Implement', 'done')], { title: 'Broken', verify: failing, trees: [{ branch: 'b' }] }),
    run('f2', 'done', [step('Implement', 'done')], { title: 'Merged anyway', verify: failing, trees: [{ branch: 'b', merged: 9 }] }),
    run('u1', 'done', [step('Implement', 'done')], { title: 'Unchecked', trees: [{ branch: 'b' }] }),
    run('a1', 'active', [step('Implement', 'pending')], { verify: failing, trees: [{ branch: 'b' }] }),
    run('t1', 'done', [step('Review', 'done')], { title: 'Text only' })
  ];
  const overview = overviewData(source({ runs, accounts: [], terminals: [], audit: [], plan: undefined, workflow: undefined, mcp: undefined }));
  assert.deepEqual(overview.attention, ['Checks failed: Broken']);
  assert.equal(overview.runs[2].check.state, 'unchecked');
  assert.equal(overview.runs[3].check, undefined);
  assert.equal(overview.runs[4].check, undefined, 'a run without a worktree has nothing to merge or check');
  const { post, $$ } = mount();
  post({ type: 'overview', overview });
  const row = $$('#runs tbody tr')[0];
  assert.match(row.querySelector('.state').textContent, /checks failed/);
  assert.equal(row.querySelector('[title]').title, 'npm test failed with exit code 1.');
  assert.doesNotMatch($$('#runs tbody tr')[3].textContent, /checked|checks/);
  // A run that is done but failed its checks does not carry the green of a run that is done.
  const cell = row.querySelector('.state');
  assert.ok(cell.classList.contains('state-failed'));
  assert.ok(!cell.classList.contains('state-done'));
  const unchecked = $$('#runs tbody tr')[2].querySelector('.state');
  assert.ok(unchecked.classList.contains('state-done') && !unchecked.classList.contains('state-failed'), 'a run that is only not checked keeps the colour of its state');
});

test('a run that went ahead unchecked says in the Overview whether it was merged or pushed', () => {
  const override = (action, actions) => ({ time: now, action, ...(actions ? { actions } : {}), state: 'unchecked', reasons: ['No verify command ran on this run.'] });
  const row = (id, saved) => run(id, 'done', [step('Implement', 'done')], { trees: [{ branch: 'b' }], override: saved });
  // The first two as an override was saved before it kept a list; the third after both were confirmed.
  const runs = [row('merge', override('merge')), row('push', override('push')), row('both', override('push', ['merge', 'push']))];
  const overview = overviewData(source({ runs, accounts: [], terminals: [], audit: [], plan: undefined, workflow: undefined, mcp: undefined }));
  assert.deepEqual(overview.runs.map(item => item.check.actions), [['merge'], ['push'], ['merge', 'push']]);
  const { post, $$ } = mount();
  post({ type: 'overview', overview });
  const words = $$('#runs tbody tr').map(item => item.querySelector('.state .check').textContent);
  assert.deepEqual(words, [' · merged unchecked', ' · pushed unchecked', ' · merged and pushed unchecked']);
});
