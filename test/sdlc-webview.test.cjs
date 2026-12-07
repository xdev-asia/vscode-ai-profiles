// Renders the real Squad page in jsdom and walks the SDLC Workflow tab through each stage kind.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { after, test } = require('node:test');
const { JSDOM } = require('jsdom');
const { squadPage } = require('../dist/squad-html.js');
const { workflowStages, legacyWorkflowStages } = require('../dist/workflow.js');

const media = join(__dirname, '..', 'media');
const windows = [];
after(() => { for (const window of windows) window.close(); });

function mount() {
  const html = squadPage({ cspSource: 'test:', nonce: 'n', script: 'squad.js', chatScript: 'squad-chat.js', workspaceScript: 'squad-workspace.js', style: 'squad.css' })
    .replace(/<script[^>]*><\/script>/g, '').replace(/<link[^>]*>/g, '');
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  windows.push(window);
  const sent = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => sent.push(JSON.parse(JSON.stringify(message))), getState: () => undefined, setState() {} });
  for (const file of ['squad-chat.js', 'squad-workspace.js', 'squad.js']) window.eval(readFileSync(join(media, file), 'utf8'));
  const post = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const $ = selector => window.document.querySelector(selector);
  const $$ = selector => [...window.document.querySelectorAll(selector)];
  const click = node => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const text = selector => $(selector).textContent;
  return { window, sent, post, $, $$, click, text };
}

const accounts = [
  { id: 'claude:1', kind: 'terminal', name: 'alex', detail: 'Claude Code' },
  { id: 'api:2', kind: 'api', name: 'router', detail: 'OpenAI compatible' }
];
const seats = account => Object.fromEntries(['Lead', 'Implement', 'Review', 'Tests'].map(role => [role, { account, brief: '', status: 'Ready', blocker: '' }]));

function state(teamChat, account = 'claude:1') {
  return {
    type: 'state', seats: seats(account), activity: [], accounts, running: [], errors: {}, nativeChatTools: [],
    customizations: { skills: [], disabledTools: [] }, memory: [],
    sync: { folder: '', profiles: true, approver: 'human', workers: { budgetUsd: 1, allowedCommands: ['npm test'], models: {}, repositoryCommands: {} } },
    teamChat: { entries: [], runs: [], workers: true, busy: false, status: '', workflowStages, ...teamChat }
  };
}

const base = { id: 'w1', brief: 'Add a health endpoint', version: 2, time: 1 };
const requirements = [{ id: 'REQ-1', text: 'GET /health returns 200' }, { id: 'REQ-2', text: 'It is tested' }];
const run = {
  id: 'r1', prompt: 'Health', title: 'Health endpoint', status: 'done', costUsd: 0.2, sessions: [], time: 1,
  steps: [{ role: 'Implement', brief: 'REQ-1: add', status: 'done' }, { role: 'Tests', brief: 'REQ-2: test', status: 'done' }],
  trees: [{ target: '.', branch: 'xdev/squad/abc', path: '/wt', repo: '/repo', base: 'b' }]
};
const visible = (ui, id) => !ui.$(id).hidden;

test('the stage bar shows six stages, and the start form posts the brief', () => {
  const ui = mount();
  ui.post(state({}));
  assert.deepEqual(ui.$$('#workflow-stages li').map(item => item.dataset.stage), ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release']);
  assert.ok(visible(ui, '#workflow-start'));
  ui.$('#workflow-brief').value = 'Add a health endpoint';
  ui.$('#workflow-start').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'start', brief: 'Add a health endpoint' });
});

test('Requirements drafts with a Claude Code Lead, and approved requirements are listed', () => {
  const ui = mount();
  ui.post(state({ workflow: { ...base, approved: [] } }));
  assert.equal(ui.text('#workflow-title'), 'Requirements · Lead');
  assert.equal(ui.$('#workflow-draft').textContent, 'Draft with AI');
  assert.equal(ui.$('#workflow-draft').disabled, false, 'a Claude Code account can draft');
  assert.ok(!visible(ui, '#workflow-chat'));
  ui.click(ui.$('#workflow-draft'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'draft', id: 'w1', step: 0 });
  ui.post({ type: 'workspaceSettled' });

  ui.post(state({ workflow: { ...base, approved: ['REQ-1: …'], requirements, log: [{ stage: 'Requirements', time: 1, by: 'human' }] } }));
  assert.equal(ui.text('#workflow-title'), 'Design · Lead');
  assert.ok(ui.$$('#workflow-stages li')[0].classList.contains('approved'));
  assert.equal(ui.$$('#workflow-stages li')[1].getAttribute('aria-current'), 'step');
  assert.ok(visible(ui, '#workflow-requirements'));
  assert.deepEqual(ui.$$('#workflow-requirement-list li').map(item => item.textContent), ['REQ-1: GET /health returns 200', 'REQ-2: It is tested']);
  assert.ok(visible(ui, '#workflow-results'));
});

test('Plan asks Lead, then waits for the plan in Chat; Open Chat switches tabs', () => {
  const ui = mount();
  const workflow = { ...base, approved: ['r', 'd'], requirements };
  ui.post(state({ workflow }));
  assert.equal(ui.$('#workflow-draft').textContent, 'Plan with Lead');
  assert.ok(visible(ui, '#workflow-chat'));
  assert.equal(ui.$('#workflow-approve-button').textContent, 'Approve result made outside Squad');
  ui.click(ui.$('#workflow-draft'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'plan', id: 'w1', step: 2 });
  ui.post({ type: 'workspaceSettled' });

  ui.post(state({ workflow: { ...workflow, planId: 'p1' }, plan: { id: 'p1', jobs: [] } }));
  assert.equal(ui.$('#workflow-draft').disabled, true);
  assert.ok(!visible(ui, '#workflow-approve'), 'the plan is approved in Chat, not here');
  assert.match(ui.text('#workflow-status'), /waiting in Chat/);
  ui.click(ui.$('#workflow-chat'));
  assert.equal(ui.$('#show-chat').getAttribute('aria-pressed'), 'true');
});

test('Build lists the linked run and has no draft button', () => {
  const ui = mount();
  ui.post(state({ workflow: { ...base, approved: ['r', 'd', 'p'], runs: ['r1'] }, runs: [{ ...run, status: 'active', steps: [{ ...run.steps[0], status: 'done' }, { ...run.steps[1], status: 'pending' }] }] }));
  assert.equal(ui.text('#workflow-title'), 'Build · Implement');
  assert.ok(!visible(ui, '#workflow-draft'));
  assert.ok(!visible(ui, '#workflow-copy'));
  assert.ok(visible(ui, '#workflow-runs'));
  assert.equal(ui.text('#workflow-runs li'), 'Health endpoint · active · 1/2 steps · xdev/squad/abc');
  assert.match(ui.text('#workflow-status'), /Worker runs/);
});

test('Verify runs checks, shows failures with output, and only allows an override until they pass', () => {
  const ui = mount();
  const workflow = { ...base, approved: ['r', 'd', 'p', 'b'], runs: ['r1'] };
  ui.post(state({ workflow, runs: [run] }));
  assert.equal(ui.$('#workflow-draft').textContent, 'Run checks');
  ui.click(ui.$('#workflow-draft'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'verify', id: 'w1', step: 4 });
  ui.post({ type: 'workspaceSettled' });

  const checks = [
    { repo: '.', command: 'npm test', ok: true, code: 0, ms: 1200, output: 'ok' },
    { repo: '.', command: 'npm run lint', ok: false, code: 1, ms: 300, output: 'lint: 2 problems' }
  ];
  ui.post(state({ workflow: { ...workflow, checks, draft: '1 of 2 checks failed.' }, runs: [run] }));
  assert.equal(ui.$('#workflow-draft').textContent, 'Run checks again');
  assert.deepEqual(ui.$$('#workflow-checks li > span').map(item => [item.className, item.textContent]), [
    ['pass', '✓ npm test · exit 0 · 1.2s'], ['fail', '✗ npm run lint · exit 1 · 0.3s']
  ]);
  assert.equal(ui.$('#workflow-checks pre').textContent, 'lint: 2 problems');
  assert.equal(ui.$('#workflow-approve-button').disabled, true);
  assert.ok(visible(ui, '#workflow-override'));
  ui.click(ui.$('#workflow-override'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'override', id: 'w1', step: 4, output: '1 of 2 checks failed.' });
  ui.post({ type: 'workspaceSettled' });

  ui.post(state({ workflow: { ...workflow, checks: checks.map(check => ({ ...check, ok: true, code: 0 })), draft: 'All 2 checks passed.' }, runs: [run] }));
  assert.equal(ui.$('#workflow-approve-button').disabled, false);
  assert.ok(!visible(ui, '#workflow-override'));
});

test('Release commits the changelog, drafts from results without an account, and the report opens when complete', () => {
  const ui = mount();
  const workflow = { ...base, approved: ['r', 'd', 'p', 'b', 'v'], runs: ['r1'], log: [{}, {}, {}, {}, { stage: 'Verify', time: 1, override: true }] };
  ui.post(state({ workflow, runs: [run] }, ''));
  assert.equal(ui.$('#workflow-draft').textContent, 'Draft from results');
  assert.equal(ui.$('#workflow-draft').disabled, false);
  assert.equal(ui.$('#workflow-approve-button').textContent, 'Approve and commit changelog');
  assert.ok(ui.$$('#workflow-stages li')[4].classList.contains('override'));
  assert.match(ui.$$('#workflow-artifacts summary')[4].textContent, /failing checks/);
  ui.$('#workflow-output').value = '## 1.0.0';
  ui.$('#workflow-output').dispatchEvent(new ui.window.Event('input'));
  ui.$('#workflow-approve').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'approve', id: 'w1', step: 5, output: '## 1.0.0' });
  ui.post({ type: 'workspaceSettled' });

  ui.post(state({ workflow: { ...workflow, approved: [...workflow.approved, '## 1.0.0'] }, runs: [run] }));
  assert.equal(ui.text('#workflow-title'), 'Workflow complete');
  assert.ok(!visible(ui, '#workflow-actions'));
  ui.click(ui.$('#workflow-report'));
  assert.equal(ui.sent.at(-1).action, 'report');
});

test('an older workflow shows its five text stages', () => {
  const ui = mount();
  ui.post(state({ workflow: { id: 'old', brief: 'Legacy', approved: ['p'] }, workflowStages: legacyWorkflowStages }));
  assert.deepEqual(ui.$$('#workflow-stages li').map(item => item.dataset.stage), ['Plan', 'Implement', 'Review', 'Test', 'Release']);
  assert.equal(ui.text('#workflow-title'), 'Implement · Implement');
  assert.equal(ui.$('#workflow-draft').textContent, 'Draft with AI');
});

test('a workflow starts from an issue alone, and its issue is shown with the comment state', () => {
  const ui = mount();
  ui.post(state({}));
  ui.$('#workflow-start').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
  assert.equal(ui.text('#workflow-notice'), 'Enter a project brief or an issue.');
  assert.equal(ui.sent.filter(message => message.action === 'start').length, 0);
  ui.$('#workflow-issue').value = ' #42 ';
  ui.$('#workflow-start').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'start', brief: '', issue: '#42' });
  ui.post({ type: 'workspaceSettled' });
  assert.equal(ui.$('#workflow-issue').value, '');

  const issue = { provider: 'github', host: 'github.com', repo: 'acme/api', number: 42, url: 'u', title: 'Add health' };
  ui.post(state({ workflow: { ...base, approved: [], issue, draft: 'REQ-1: x' } }));
  assert.ok(visible(ui, '#workflow-issue-link'));
  assert.equal(ui.text('#workflow-issue-link'), 'Issue acme/api#42 · Add health');
  assert.equal(ui.$('#workflow-output').value, 'REQ-1: x');
  ui.post(state({ workflow: { ...base, approved: [], issue, issueComments: [{ time: 1, kind: 'release', error: 'HTTP 403' }] } }));
  assert.equal(ui.text('#workflow-issue-link'), 'Issue acme/api#42 · Add health · last comment failed: HTTP 403');
});
