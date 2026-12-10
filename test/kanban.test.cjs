// The Squad board: which column each task is in, which moves are possible, and the webview that drags them.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { after, test } = require('node:test');
const { JSDOM } = require('jsdom');
const { findCard, kanbanBoard, kanbanMove, kanbanPage, remainingSteps } = require('../dist/kanban.js');

const step = (role, status, extra = {}) => ({ role, brief: `${role} brief`, profile: 'alex', kind: 'claude', accountId: 'claude:1', revision: 'r', status, ...extra });
const run = (id, steps, extra = {}) => ({ id, request: `Request ${id}`, prompt: '', time: 1, status: 'active', steps, costUsd: 0, sessions: [], ...extra });
const column = (board, id) => board.columns.find(item => item.id === id).cards.map(card => card.id);

test('tasks go to the column of their status, and finished or combined runs are done or left out', () => {
  const board = kanbanBoard({
    plan: { id: 'p1', jobs: [{ role: 'Implement', brief: 'Build it', profile: 'alex' }] },
    busyRuns: ['r2'],
    runs: [
      run('r1', [step('Implement', 'done'), step('Review', 'pending'), step('Tests', 'pending')]),
      run('r2', [step('Implement', 'pending')]),
      run('r3', [step('Implement', 'blocked', { question: 'Which file?' })]),
      run('r4', [step('Implement', 'done')], { status: 'done', trees: [{ branch: 'xdev/squad/r4' }] }),
      run('r5', [step('Implement', 'done')], { status: 'done', combinedInto: 'r4' })
    ]
  });
  assert.deepEqual(column(board, 'backlog'), ['plan:p1:0', 'step:r1:1', 'step:r1:2']);
  assert.deepEqual(column(board, 'running'), ['step:r2:0']);
  assert.deepEqual(column(board, 'blocked'), ['step:r3:0']);
  assert.deepEqual(column(board, 'review'), ['step:r1:0']);
  assert.deepEqual(column(board, 'done'), ['step:r4:0']);
  assert.equal(findCard(board, 'step:r4:0').branch, 'xdev/squad/r4');
  assert.equal(remainingSteps(board, 'r1'), 2);
});

test('each move stands for one Squad action, and the rest are refused with a reason', () => {
  const board = kanbanBoard({
    plan: { id: 'p1', jobs: [{ role: 'Implement', brief: 'Build it', profile: 'alex' }] },
    busyRuns: ['r2'],
    runs: [
      run('r1', [step('Implement', 'done'), step('Review', 'pending'), step('Tests', 'pending')]),
      run('r2', [step('Implement', 'running')]),
      run('r3', [step('Implement', 'blocked', { question: 'Which file?' })]),
      run('r6', [step('Implement', 'failed')]),
      run('r4', [step('Implement', 'done')], { status: 'done' })
    ]
  });
  const card = id => findCard(board, id);
  assert.deepEqual(kanbanMove(card('plan:p1:0'), 'running'), { action: 'approvePlan', planId: 'p1' });
  assert.deepEqual(card('plan:p1:0').moves, ['running']);
  assert.deepEqual(kanbanMove(card('step:r1:1'), 'running'), { action: 'runStep', runId: 'r1' });
  assert.match(kanbanMove(card('step:r1:2'), 'running').error, /work in order/);
  assert.deepEqual(kanbanMove(card('step:r3:0'), 'running'), { action: 'answer', runId: 'r3', question: 'Which file?' });
  assert.deepEqual(kanbanMove(card('step:r6:0'), 'running'), { action: 'runStep', runId: 'r6' });
  assert.equal(kanbanMove(card('step:r2:0'), 'backlog').action, 'stop');
  assert.match(kanbanMove(card('step:r2:0'), 'done').error, /only be stopped/);
  assert.equal(kanbanMove(card('step:r1:1'), 'done').action, 'skip');
  const finish = kanbanMove(card('step:r1:0'), 'done', 2);
  assert.equal(finish.action, 'finish');
  assert.match(finish.confirm, /2 remaining steps are skipped/);
  assert.match(kanbanMove(card('step:r4:0'), 'running').error, /finished/);
  assert.match(kanbanMove(card('step:r1:1'), 'review').error, /by hand/);
  assert.deepEqual(card('step:r4:0').moves, []);
  assert.deepEqual(card('step:r1:0').moves, ['done']);
});

test('a step of a run that is working cannot start, be skipped, or be finished', () => {
  const board = kanbanBoard({ busyRuns: ['r1'], runs: [run('r1', [step('Implement', 'done'), step('Review', 'pending')])] });
  const done = findCard(board, 'step:r1:0');
  assert.match(kanbanMove(done, 'done').error, /Another step/);
  assert.deepEqual(done.moves, []);
  // The current step of a busy run is shown as working, and can be stopped.
  assert.deepEqual(findCard(board, 'step:r1:1').moves, ['backlog']);
});

const windows = [];
after(() => { for (const window of windows) window.close(); });

function mount() {
  const html = kanbanPage({ cspSource: 'test:', nonce: 'n', script: 'kanban.js', style: 'kanban.css' })
    .replace(/<script[^>]*><\/script>/g, '').replace(/<link[^>]*>/g, '');
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  windows.push(window);
  const sent = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => sent.push(JSON.parse(JSON.stringify(message))) });
  window.eval(readFileSync(join(__dirname, '..', 'media', 'kanban.js'), 'utf8'));
  const post = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  return { window, sent, post, $: selector => window.document.querySelector(selector), $$: selector => [...window.document.querySelectorAll(selector)] };
}

test('the board page shows the cards, and a drop or a move button asks the extension to move only where allowed', () => {
  const { window, sent, post, $, $$ } = mount();
  assert.deepEqual(sent, [{ type: 'ready' }]);
  const board = kanbanBoard({
    plan: { id: 'p1', jobs: [{ role: 'Implement', brief: 'Build it', profile: 'alex' }] }, busyRuns: [],
    runs: [run('r3', [step('Implement', 'blocked', { question: 'Which file?' })])],
    workflow: { id: 'w', brief: '', approved: ['a', 'b'], version: 2, issue: { provider: 'github', repo: 'acme/trial', number: 42, title: 'Ship it' } }
  });
  post({ type: 'board', board });
  assert.equal($('#workflow').textContent, 'SDLC: Plan · Ship it');
  assert.equal($('[data-count="backlog"]').textContent, '1');
  assert.match($('[data-cards="blocked"] .card').textContent, /Asks: Which file\?/);
  assert.match($('[data-cards="running"]').textContent, /No tasks/);

  // A drop on a column the card cannot go to is refused in the page.
  const drop = (id, target) => {
    const data = new Map();
    const transfer = { setData: (type, value) => data.set(type, value), getData: type => data.get(type) ?? '' };
    const card = $(`[data-id="${id}"]`);
    const start = new window.Event('dragstart', { bubbles: true });
    start.dataTransfer = transfer;
    card.dispatchEvent(start);
    assert.ok($(`[data-column="${target}"]`).classList.contains('can-drop') || target === 'review');
    const event = new window.Event('drop', { bubbles: true, cancelable: true });
    event.dataTransfer = transfer;
    $(`[data-column="${target}"] h2`).dispatchEvent(event);
  };
  drop('plan:p1:0', 'review');
  assert.equal(sent.length, 1);
  assert.match($('#status').textContent, /cannot move to Review/);
  drop('plan:p1:0', 'running');
  assert.deepEqual(sent.at(-1), { type: 'move', id: 'plan:p1:0', to: 'running' });

  $$('[data-id="step:r3:0"] button').find(button => button.dataset.move === 'running').click();
  assert.deepEqual(sent.at(-1), { type: 'move', id: 'step:r3:0', to: 'running' });
  $('[data-id="step:r3:0"] button.open').click();
  assert.deepEqual(sent.at(-1), { type: 'open', runId: 'r3' });

  post({ type: 'moved', error: 'This task has changed.' });
  assert.equal($('#status').textContent, 'This task has changed.');
  assert.ok($('#status').classList.contains('error'));
});

test('the Team section explains how to turn it on, then shows teammates\' cards and sends only their requests', () => {
  const { window, sent, post, $, $$ } = mount();
  const { memberId, teamBoard, teamDoc } = require('../dist/team-board.js');
  const empty = kanbanBoard({ busyRuns: [], runs: [] });
  post({ type: 'board', board: empty });
  assert.equal($('#team-off').hidden, false);
  assert.equal($('#team-board').hidden, true);
  $('#team-settings').click();
  assert.deepEqual(sent.at(-1), { type: 'teamSettings' });

  const alex = { id: memberId('alex@example.com'), name: 'Alex <b>' };
  const doc = teamDoc({
    busyRuns: [], plan: { id: 'p1', jobs: [{ role: 'Tests', brief: 'Write tests', profile: 'p' }] },
    runs: [run('r1', [step('Implement', 'done'), step('Review', 'blocked', { question: 'Which port?' })])],
    workflow: { id: 'w', brief: '', approved: ['req'], version: 2, draft: 'Design' }
  }, alex, [], Date.now());
  post({ type: 'board', board: empty, team: { ...teamBoard([doc], 'me'), me: 'Kim', synced: Date.now() } });
  assert.equal($('#team-off').hidden, true);
  assert.match($('#team-status').textContent, /You are Kim · synced just now/);
  assert.match($('#team-members').textContent, /Alex <b> · updated just now · SDLC: Design/);
  assert.equal($$('#team-members b').length, 0, 'names are text, not markup');
  assert.equal($('[data-team-count="backlog"]').textContent, '1');
  assert.match($('[data-team-cards="review"]').textContent, /Implement.*Alex <b>/);
  assert.equal($('[data-team-cards="review"] button'), null, 'a teammate\'s finished step cannot be moved');

  $('[data-team-cards="blocked"] button').click();
  assert.deepEqual(sent.at(-1), { type: 'teamRequest', id: `team:${alex.id}:step:r1:1` });
  $('[data-stage]').click();
  assert.deepEqual(sent.at(-1), { type: 'teamStage', member: alex.id });

  const transfer = new Map();
  const start = new window.Event('dragstart', { bubbles: true });
  start.dataTransfer = { setData: (type, value) => transfer.set(type, value), getData: type => transfer.get(type) ?? '' };
  $('[data-team-cards="backlog"] .card').dispatchEvent(start);
  const drop = new window.Event('drop', { bubbles: true, cancelable: true });
  drop.dataTransfer = start.dataTransfer;
  $('[data-team-column="running"] h2').dispatchEvent(drop);
  assert.deepEqual(sent.at(-1), { type: 'teamRequest', id: `team:${alex.id}:plan:p1:0` });
  const count = sent.length;
  $('[data-column="running"] h2').dispatchEvent(drop);
  assert.equal(sent.length, count, 'a teammate\'s card cannot land on my own board');

  post({ type: 'board', board: empty, team: { ...teamBoard([], 'me'), error: 'Permission denied (publickey).' } });
  assert.match($('#team-status').textContent, /Sync failed: Permission denied/);
  $('#team-sync').click();
  assert.deepEqual(sent.at(-1), { type: 'teamSync' });
});

test('clicking a task opens its live view, which follows what the worker does until it is closed', () => {
  const { window, sent, post, $, $$ } = mount();
  post({ type: 'board', board: kanbanBoard({ plan: undefined, busyRuns: ['r1'], runs: [run('r1', [step('Implement', 'running')])] }) });
  const card = $('.card[data-id]');
  const id = card.dataset.id;
  assert.equal($('#watch').hidden, true);

  // A button on the card keeps its own meaning; the rest of the card opens the view.
  card.querySelector('button')?.click();
  assert.equal(sent.some(message => message.type === 'watch'), false);
  card.querySelector('.brief').click();
  assert.deepEqual(sent.at(-1), { type: 'watch', id });
  assert.equal($('#watch').hidden, false);
  assert.equal($('#watch-state').textContent, 'Loading…');

  const activity = {
    title: 'Ship it', role: 'Implement', account: 'alex', status: 'running', working: true, brief: 'Build it', source: 'live', since: Date.now() - 5_000,
    counts: { reads: 1, edits: 1, commands: 0, problems: 0 }, total: 2,
    items: [{ n: 1, kind: 'read', text: 'src/a.ts', time: Date.now() }, { n: 2, kind: 'edit', text: '<img src=x onerror=1>' }]
  };
  post({ type: 'watch', id, activity });
  assert.equal($('#watch-title').textContent, 'Implement · working');
  assert.match($('#watch-state').textContent, /^Working for \d+ s · 1 reads · 1 edits · 0 commands$/);
  assert.equal($('#watch').classList.contains('live'), true);
  assert.deepEqual($$('#watch-log .line-kind').map(node => node.textContent), ['read', 'edit']);
  // What a worker wrote is shown as text, never as markup.
  assert.equal($$('#watch-log .line-text')[1].textContent, '<img src=x onerror=1>');
  assert.equal($('#watch-log img'), null);
  assert.equal(card.classList.contains('watched'), true);

  // An update for another task is ignored; the ended step shows its result.
  post({ type: 'watch', id: 'step:other:0', activity: { ...activity, role: 'Review' } });
  assert.equal($('#watch-title').textContent, 'Implement · working');
  post({ type: 'watch', id, activity: { ...activity, status: 'done', working: false, source: 'session', total: 7, items: [{ n: 7, kind: 'text', text: 'All done.' }], summary: 'Built it' } });
  assert.equal($('#watch-state').textContent, 'What the worker did in its last session (7 entries).');
  assert.equal($('#watch-note').textContent, 'Result: Built it');
  assert.equal($('#watch').classList.contains('live'), false);
  post({ type: 'watch', id, error: 'This run is no longer available.' });
  assert.equal($('#watch-state').textContent, 'This run is no longer available.');

  // Escape closes it and tells the extension to stop sending.
  window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal($('#watch').hidden, true);
  assert.deepEqual(sent.at(-1), { type: 'unwatch' });
  $('.card[data-id]').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.deepEqual(sent.at(-1), { type: 'watch', id });
  $('#watch-close').click();
  assert.deepEqual(sent.at(-1), { type: 'unwatch' });
});

test('the cards of a finished run carry its check state, those of an active run do not, and the page shows it', () => {
  const tree = { target: '.', repo: '/w', path: '/t', branch: 'xdev/squad/1', base: 'b', commit: 'c' };
  const finished = run('r1', [step('Implement', 'done')], { status: 'done', trees: [tree] });
  // A run without a worktree only wrote text: there is nothing to merge, so nothing to check.
  const text = run('r3', [step('Review', 'done')], { status: 'done' });
  const board = kanbanBoard({ busyRuns: [], runs: [finished, run('r2', [step('Implement', 'pending')], { trees: [tree] }), text] });
  assert.deepEqual(findCard(board, 'step:r1:0').check, { state: 'unchecked', reasons: ['No verify command ran on this run.', 'Implement step 1 reported that no tests ran.'] });
  assert.equal('check' in findCard(board, 'step:r2:0'), false);
  assert.equal('check' in findCard(board, 'step:r3:0'), false);

  const { post, $$ } = mount();
  post({ type: 'board', board });
  const badges = $$('[data-id="step:r1:0"] .badge');
  assert.equal(badges.length, 2);
  assert.equal(badges[1].textContent, 'not checked');
  assert.equal(badges[1].title, 'No verify command ran on this run.\nImplement step 1 reported that no tests ran.');
  assert.equal($$('[data-id="step:r2:0"] .badge').length, 1);
});

test('the card of a run that went ahead unchecked says whether it was merged or pushed', () => {
  const tree = { target: '.', repo: '/w', path: '/t', branch: 'xdev/squad/1', base: 'b', commit: 'c' };
  const override = (action, actions) => ({ time: 9, action, ...(actions ? { actions } : {}), state: 'unchecked', reasons: ['No verify command ran on this run.'] });
  const card = (id, saved) => run(id, [step('Implement', 'done')], { status: 'done', trees: [tree], override: saved });
  // The first two as an override was saved before it kept a list; the third after both were confirmed.
  const runs = [card('merge', override('merge')), card('push', override('push')), card('both', override('merge', ['push', 'merge']))];
  const board = kanbanBoard({ busyRuns: [], runs });
  assert.deepEqual(findCard(board, 'step:push:0').check, { state: 'overridden', reasons: ['No verify command ran on this run.'], actions: ['push'] });
  assert.deepEqual(findCard(board, 'step:both:0').check.actions, ['merge', 'push']);
  const { post, $$ } = mount();
  post({ type: 'board', board });
  assert.equal($$('[data-id="step:merge:0"] .badge')[1].textContent, 'merged unchecked');
  assert.equal($$('[data-id="step:push:0"] .badge')[1].textContent, 'pushed unchecked');
  assert.equal($$('[data-id="step:both:0"] .badge')[1].textContent, 'merged and pushed unchecked');
});
