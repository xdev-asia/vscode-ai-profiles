// Renders the real Squad webview page and scripts in jsdom, feeds it state, and checks what the user sees and sends.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { after, test } = require('node:test');
const { JSDOM } = require('jsdom');
const { squadPage } = require('../dist/squad-html.js');

const media = join(__dirname, '..', 'media');
const windows = [];
after(() => { for (const window of windows) window.close(); });

function mount() {
  const html = squadPage({ cspSource: 'test:', nonce: 'n', script: 'squad.js', chatScript: 'squad-chat.js', workspaceScript: 'squad-workspace.js', style: 'squad.css' })
    .replace(/<script[^>]*><\/script>/g, '').replace(/<link[^>]*>/g, '');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  windows.push(window);
  const sent = [];
  let saved;
  window.acquireVsCodeApi = () => ({ postMessage: message => sent.push(JSON.parse(JSON.stringify(message))), getState: () => saved, setState: value => { saved = value; } });
  for (const file of ['squad-chat.js', 'squad-workspace.js', 'squad.js']) window.eval(readFileSync(join(media, file), 'utf8'));
  const post = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const $ = selector => window.document.querySelector(selector);
  const $$ = selector => [...window.document.querySelectorAll(selector)];
  const click = node => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const last = action => sent.filter(message => message.action === action || message.type === action).at(-1);
  return { window, sent, post, $, $$, click, last };
}

const accounts = [
  { id: 'claude:1', kind: 'terminal', name: 'alex', detail: 'Claude Code' },
  { id: 'api:2', kind: 'api', name: 'router', detail: 'OpenAI compatible' }
];
const assigned = Object.fromEntries(['Lead', 'Implement', 'Review', 'Tests'].map(role => [role, { account: 'claude:1', brief: '', status: 'Ready', blocker: '' }]));

function state(teamChat, extra = {}) {
  return {
    type: 'state', seats: assigned, activity: [], accounts, running: [], errors: {}, nativeChatTools: [],
    customizations: { skills: [], disabledTools: [] }, memory: [],
    sync: { folder: '', profiles: true, approver: 'human', workers: { budgetUsd: 1, allowedCommands: ['npm test'], models: {}, repositoryCommands: {} } },
    teamChat: { entries: [], runs: [], workers: true, busy: false, status: '', ...teamChat },
    ...extra
  };
}

const job = (role, repo, brief = `${role} task`) => ({ role, brief, profile: 'alex', kind: 'claude', ...(repo ? { repo } : {}) });

test('each Claude Code task gets a repository picker, and Approve waits until every task has one', () => {
  const ui = mount();
  ui.post(state({ plan: { id: 'p1', repos: ['api', 'web'], jobs: [job('Implement', 'api'), job('Implement', 'web'), job('Review')] } }));
  const pickers = ui.$$('#chat-jobs select');
  assert.equal(pickers.length, 3);
  assert.deepEqual(pickers.map(select => select.value), ['api', 'web', '']);
  assert.equal(ui.$$('#chat-jobs .job-repo small')[0].textContent, 'suggested');
  assert.equal(ui.$('#approve-plan').disabled, true, 'Review has no repository yet');
  pickers[2].value = 'web';
  pickers[2].dispatchEvent(new ui.window.Event('change'));
  assert.equal(ui.$('#approve-plan').disabled, false);
  ui.click(ui.$('#approve-plan'));
  assert.deepEqual(ui.last('approve').repos, ['api', 'web', 'web']);
});

test('a run across repositories shows each repository, push state, and grouped changes with review feedback', () => {
  const ui = mount();
  const tree = (target, extra) => ({ target, repo: `/w/${target}`, path: `/t/${target}`, branch: 'xdev/squad/abcd1234', base: 'b', commit: 'c', files: 2, stat: `${target} | 2 +-`, ...extra });
  const run = {
    id: 'r1', prompt: 'Bills end to end', request: 'Bills end to end', time: 0, finished: 7 * 60_000, status: 'done', approver: 'human', costUsd: 0.42, sessions: [],
    steps: [
      { ...job('Implement', 'api'), status: 'done', ms: 120_000, attempts: 1, costUsd: 0.2 },
      { ...job('Implement', 'web'), status: 'done', ms: 200_000, attempts: 2, costUsd: 0.22 }
    ],
    trees: [tree('api'), tree('web', { pushed: { remote: 'origin', target: 'dev', mergeRequest: true, url: 'https://gitlab.example/w/-/merge_requests/9', time: 1 } })]
  };
  const metrics = { runs: 3, medianMs: 9 * 60_000, costUsd: 1.5, firstPass: 0.75, files: 12 };
  ui.post(state({ runs: [run], metrics }));
  const card = ui.$('#run-list li.run');
  assert.match(card.querySelector('small').textContent, /^api \+ web · xdev\/squad\/abcd1234 · done · you approve · 4 files · 7m · \$0\.42$/);
  assert.match(card.querySelectorAll('.step')[1].textContent, /Implement · web · alex · done · 3m · 2 tries · \$0\.22/);
  assert.match(card.querySelector('.pushed').textContent, /web: pushed to origin · MR into dev/);
  assert.equal(card.querySelector('.pushed button').textContent, 'Open MR');
  const buttons = Object.fromEntries([...card.querySelectorAll(':scope > .actions button')].map(button => [button.textContent, button]));
  assert.ok(buttons['Push again'] && !buttons['Push again'].disabled);
  assert.equal(buttons.Merge.disabled, false);
  assert.equal(ui.$('#runs-metrics').textContent, 'Last 30 days: 3 runs · median 9m to commit · 75% of steps passed first time · 12 files · $1.50');

  ui.click(card.querySelector('.pushed button'));
  assert.deepEqual(ui.last('runLink'), { type: 'squadChat', action: 'runLink', id: 'r1', repo: 'web' });
  ui.click(buttons.Changes);
  ui.post({
    type: 'chatSettled', action: 'runChanges', data: {
      id: 'r1', files: [
        { repo: 'api', path: 'src/bills.ts', status: 'added', added: 10, removed: 0, binary: false, patch: '@@ -0,0 +1 @@\n+x' },
        { repo: 'web', path: 'src/Bills.tsx', status: 'modified', added: 3, removed: 1, binary: false, patch: '@@ -1 +1 @@\n-a\n+b' }
      ]
    }
  });
  assert.deepEqual(ui.$$('.changes .repo-head').map(node => node.textContent), ['api', 'web']);
  const files = ui.$$('.changes details.file');
  const comment = [...files[1].querySelectorAll('button')].find(button => button.textContent === 'Comment');
  ui.click(comment);
  const box = ui.$('.feedback textarea');
  assert.equal(box.value, 'src/Bills.tsx: ');
  assert.equal(ui.$('.feedback select').value, 'web');
  box.value += 'sort by date';
  box.dispatchEvent(new ui.window.Event('input'));
  const submit = [...ui.$$('.feedback button')].find(button => button.textContent === 'Request changes');
  assert.equal(submit.disabled, false);
  ui.click(submit);
  assert.deepEqual(ui.last('runRequestChanges'), { type: 'squadChat', action: 'runRequestChanges', id: 'r1', text: 'src/Bills.tsx: sort by date', repo: 'web' });
  ui.click([...files[0].querySelectorAll('button')].find(button => button.textContent === 'Discard'));
  assert.equal(ui.last('runDiscard'), undefined, 'one action at a time');
});

test('a first run offers one account for every role, and another window\'s run hides Stop', () => {
  const ui = mount();
  ui.post(state({}, { seats: {} }));
  const button = ui.$('#chat-assign-all');
  assert.equal(button.hidden, false);
  assert.equal(button.textContent, 'Use alex for all roles');
  ui.click(button);
  assert.deepEqual(ui.last('assignAll'), { type: 'squadChat', action: 'assignAll', account: 'claude:1' });

  const other = mount();
  other.post(state({ busy: true, remote: true, status: 'Another window is running: Implement is working…' }));
  assert.equal(other.$('#chat-assign-all').hidden, true);
  assert.equal(other.$('#stop-chat').hidden, true);
  assert.match(other.$('#chat-status').textContent, /Another window/);
  assert.equal(other.$('#send-chat').disabled, true);
});

test('the board shows the current step when a role has several', () => {
  const ui = mount();
  const run = {
    id: 'r2', prompt: 'p', request: 'p', time: 0, status: 'active', approver: 'human', costUsd: 0, sessions: [], trees: [],
    steps: [{ ...job('Implement', 'api'), status: 'done' }, { ...job('Implement', 'web'), status: 'pending' }, { ...job('Review', 'web'), status: 'pending' }]
  };
  ui.post(state({ runs: [run] }));
  const states = Object.fromEntries(ui.$$('#squad-board .member').map(node => [node.dataset.role, node.dataset.state]));
  assert.deepEqual(states, { lead: 'idle', implement: 'pending', review: 'queued', tests: 'idle' });
});

test('the Project tab shows where settings come from, the workers\' MCP servers, and storage', () => {
  const ui = mount();
  const project = {
    name: 'clinic-suite', folder: '/w', trusted: true, repositories: ['services/billing-api', 'apps/web-portal'],
    settings: {
      baseBranch: 'origin/dev', mergeRequests: 'auto', mergeRequestTarget: 'dev', budgetUsd: 1, timeoutMinutes: 20, allowedCommands: [],
      repositoryCommands: { 'apps/web-portal': ['npx vitest run'] }, worktreeLinks: ['node_modules'], codegraph: false, cleanupAfterDays: 7, minFreeDiskGb: 2
    },
    scopes: { baseBranch: 'project', mergeRequestTarget: 'project', workerBudgetUsd: 'project', repositoryAllowedCommands: 'project', codegraph: 'project', cleanupAfterDays: 'default' },
    mcp: [
      { name: 'postgres', source: '.mcp.json', tools: ['query'], roles: ['Lead', 'Implement'], server: 'stdio · pg-mcp' },
      { name: 'jira', source: '.mcp.json', tools: ['x'], roles: ['Lead'], problem: 'No server with this name in .mcp.json.', server: '' }
    ],
    mcpFile: true, mcpAvailable: ['codegraph'],
    disk: { free: 1024 ** 3, minimum: 2 * 1024 ** 3 }, runs: { count: 3, limit: 10 }, memory: { notes: 12, limit: 200 },
    storage: {
      time: 0, partial: false, stateBytes: 25_000, leftovers: [{ path: '/wt/9c8d7e6f/1-api', bytes: 60_000 }],
      transcripts: { paths: ['/c/projects/x'], bytes: 2 * 1024 ** 2, keptBytes: 1024 ** 2 },
      runs: [{ id: 'r1', title: 'test: add date parser tests', bytes: 285 * 1024 ** 2, disposable: true, settled: 0 }]
    },
    storageBusy: false
  };
  ui.post(state({}, { project }));
  ui.click(ui.$('#show-project'));
  assert.equal(ui.$('#project-panel').hidden, false);
  assert.equal(ui.$('#project-name').textContent, 'clinic-suite');
  const settings = ui.$$('#project-settings dt').map((term, index) => [term.textContent, ui.$$('#project-settings dd')[index].textContent]);
  assert.deepEqual(settings.find(([label]) => label === 'Worktrees start from'), ['Worktrees start from', 'origin/dev project']);
  assert.deepEqual(settings.find(([label]) => label.trim() === 'apps/web-portal'), ['  apps/web-portal', 'adds npx vitest run project'], 'a repository list adds to workerAllowedCommands');
  assert.deepEqual(settings.find(([label]) => label.startsWith('Clean up')), ['Clean up merged or pushed runs', 'after 7 days']);

  const servers = ui.$$('#project-mcp li');
  assert.match(servers[0].textContent, /postgres · stdio · pg-mcpquery · Lead, Implement · from \.mcp\.json/);
  assert.match(servers[1].querySelector('small.problem').textContent, /No server with this name/);
  assert.equal(ui.$('#project-mcp-file').hidden, false);
  ui.click(servers[0].querySelector('button'));
  assert.deepEqual(ui.last('removeMcp'), { type: 'project', action: 'removeMcp', name: 'postgres' });
  ui.post({ type: 'workspaceSettled' });

  assert.match(ui.$('#project-disk').textContent, /^1\.0 GB free — below the 2\.0 GB Squad needs; new runs and steps are refused · 3\/10 runs · 12\/200 memory notes$/);
  assert.ok(ui.$('#project-disk').classList.contains('problem'));
  const storage = ui.$$('#project-storage li').map(item => item.textContent);
  assert.match(storage[0], /^Total 288 MB/);
  assert.equal(storage[1], 'test: add date parser tests285 MB · merged or pushed, can be cleaned up');
  assert.match(storage.join('\n'), /Unused worktree folders: 1 · 59 KB/);
  assert.match(storage.join('\n'), /Worker transcripts: 1\.0 MB for current runs, 2\.0 MB from removed runs/);
  ui.click(ui.$('#project-clean'));
  assert.deepEqual(ui.last('cleanStorage'), { type: 'project', action: 'cleanStorage' });
  ui.post({ type: 'workspaceSettled' });
  ui.click(ui.$('#project-add-mcp'));
  assert.deepEqual(ui.last('addMcp'), { type: 'project', action: 'addMcp' });

  ui.post({ type: 'workspaceSettled' });
  const many = Array.from({ length: 10 }, (_, index) => `repo-${index}`);
  ui.post(state({}, { project: { ...project, repositories: many, trusted: false, mcp: [], storage: undefined, storageBusy: true } }));
  assert.equal(ui.$('#project-settings dd').textContent, '10: repo-0, repo-1, repo-2, repo-3, and 6 more');
  assert.equal(ui.$('#project-settings dd').title, many.join('\n'));
  assert.match(ui.$('#project-mcp').textContent, /Trust this workspace/);
  assert.equal(ui.$('#project-add-mcp').disabled, true);
  assert.equal(ui.$('#project-storage').textContent, 'Measuring…');
});

test('a pushed run offers Deploy for repositories with a deploy target, and shows deploy MRs and health', () => {
  const ui = mount();
  const tree = (target, extra) => ({ target, repo: `/w/${target}`, path: `/t/${target}`, branch: 'xdev/squad/abcd1234', base: 'b', commit: 'c', files: 1, ...extra });
  const pushed = { remote: 'origin', target: 'dev', mergeRequest: true, url: 'https://gitlab.example.com/a/-/merge_requests/3', time: 1 };
  const run = {
    id: 'r1', prompt: 'p', request: 'p', time: 0, finished: 1, status: 'done', approver: 'human', costUsd: 0, sessions: [],
    steps: [{ ...job('Implement', 'services/api'), status: 'done' }],
    trees: [tree('services/api', { pushed }), tree('docs', { pushed })]
  };
  const deploy = { 'services/api': { from: 'dev', to: 'build-dev', health: 'https://api.example.com/healthz' } };
  const base = state({ runs: [run] });
  ui.post({ ...base, sync: { ...base.sync, deploy } });
  const deployButton = ui.$$('#run-list li.run .actions button').find(node => node.textContent === 'Deploy');
  assert.ok(deployButton, 'Deploy shows for a pushed repository with a target');
  assert.equal(deployButton.title, 'services/api: dev → build-dev');
  assert.ok(ui.$$('#run-list li.run .actions button').some(node => node.textContent === 'Check health'));
  ui.click(deployButton);
  assert.deepEqual(ui.last('runDeploy'), { type: 'squadChat', action: 'runDeploy', id: 'r1' });
  ui.post({ type: 'chatSettled' });

  run.trees[0].deploy = { from: 'dev', to: 'build-dev', url: 'https://gitlab.example.com/a/-/merge_requests/4', time: 2, health: { url: 'https://api.example.com/healthz', status: 503, time: 3 } };
  ui.post({ ...base, teamChat: { ...base.teamChat, runs: [run] }, sync: { ...base.sync, deploy } });
  const row = ui.$('#run-list .deployed li');
  assert.match(row.textContent, /^services\/api: deploy MR dev → build-dev · health 503 at .+Open deploy MR$/);
  assert.ok(row.classList.contains('unhealthy'));
  ui.click(row.querySelector('button'));
  assert.deepEqual(ui.last('runDeployLink'), { type: 'squadChat', action: 'runDeployLink', id: 'r1', repo: 'services/api' });
  assert.ok(ui.$$('#run-list li.run .actions button').some(node => node.textContent === 'Deploy again'));

  ui.post({ ...base, sync: { ...base.sync, deploy: {} } });
  assert.ok(!ui.$$('#run-list li.run .actions button').some(node => /Deploy/.test(node.textContent)), 'no target, no Deploy');
});

test('the Project tab lists worker .env files by variable name only, and deploy targets', () => {
  const ui = mount();
  const project = {
    name: 'p', folder: '/w', trusted: true, repositories: ['services/api'],
    settings: { baseBranch: '', mergeRequests: 'auto', mergeRequestTarget: '', budgetUsd: 1, timeoutMinutes: 20, allowedCommands: [], repositoryCommands: {}, worktreeLinks: [], codegraph: true, cleanupAfterDays: 7, minFreeDiskGb: 2 },
    scopes: { workerEnvFiles: 'project', deployTargets: 'project' }, mcp: [], mcpFile: false, mcpAvailable: [],
    envFiles: [
      { repo: 'services/api', file: '.env', names: ['DB_URL', 'REDIS_URL'], skipped: ['ANTHROPIC_API_KEY'] },
      { repo: 'web', file: '.env', names: [], skipped: [], problem: 'File not found in your checkout.' }
    ],
    deploy: {
      'services/api': { from: 'dev', to: 'build-dev', health: 'https://api.example.com/healthz', open: 'https://shop.dev.example.com' }, studio: { from: 'main' }, web: { from: 'main' }
    },
    // An address to open that is not a plain http or https address is ignored, and the tab says why without repeating it.
    deployOpenIgnored: { web: 'Carries a user name or a password.' },
    disk: { free: 10 * 1024 ** 3, minimum: 2 * 1024 ** 3 }, runs: { count: 0, limit: 10 }, memory: { notes: 0, limit: 200 }, storageBusy: false
  };
  ui.post(state({}, { project }));
  const rows = Object.fromEntries(ui.$$('#project-settings dt').map((term, index) => [term.textContent, ui.$$('#project-settings dd')[index]]));
  assert.equal(rows['Env · services/api'].textContent, '.env: 2 variables, 1 skipped project');
  assert.equal(rows['Env · services/api'].title, 'DB_URL\nREDIS_URL\nANTHROPIC_API_KEY (skipped: would change the worker)');
  assert.ok(rows['Env · web'].classList.contains('problem'));
  assert.equal(rows['Deploy · services/api'].textContent, 'dev → build-dev · health https://api.example.com/healthz · open https://shop.dev.example.com project');
  assert.ok(!rows['Deploy · services/api'].classList.contains('problem'));
  assert.equal(rows['Deploy · studio'].textContent, 'on main project');
  assert.equal(rows['Deploy · web'].textContent, 'on main · "open" is ignored: Carries a user name or a password. project');
  assert.ok(rows['Deploy · web'].classList.contains('problem'));
});

test('runs that work at the same time each show their feed and lock only themselves', () => {
  const ui = mount();
  const tree = id => ({ target: '.', repo: '/w', path: `/t/${id}`, branch: `xdev/squad/${id}`, base: 'b' });
  const run = (id, status) => ({
    id, prompt: `Implement: task ${id}`, request: 'Three endpoints', time: 0, status: 'active', approver: 'human', costUsd: 0, sessions: [],
    steps: [{ ...job('Implement', undefined, `task ${id}`), status }], trees: [tree(id)]
  });
  const live = profile => ({ role: 'Implement', profile, since: Date.now() - 5_000, items: [{ kind: 'edit', text: `src/${profile}.ts`, time: 1 }], reads: 0, edits: 1, commands: 0 });
  const runs = [run('aaaa1111', 'running'), run('bbbb2222', 'running'), run('cccc3333', 'pending')];
  ui.post(state({
    runs, busy: true, chatBusy: false, maxParallel: 3, busyRuns: ['aaaa1111', 'bbbb2222'], live: live('dev-1'), status: '2 are working: Implement is working · Implement is working',
    working: [{ run: 'aaaa1111', status: 'Implement is working…', live: live('dev-1') }, { run: 'bbbb2222', status: 'Implement is working…', live: live('dev-2') }]
  }));

  const feeds = ui.$$('#chat-live .live-item');
  assert.equal(feeds.length, 2, 'one feed for each run that works');
  assert.deepEqual(feeds.map(feed => feed.querySelector('.live-head .subtle').textContent), ['dev-1', 'dev-2']);
  assert.deepEqual(feeds.map(feed => feed.querySelector('code').textContent), ['src/dev-1.ts', 'src/dev-2.ts']);
  assert.equal(ui.$('#stop-chat').textContent, 'Stop all');

  const cards = ui.$$('#run-list li.run');
  const buttons = card => [...card.querySelectorAll('.actions button')];
  const named = (card, text) => buttons(card).find(node => node.textContent === text);
  assert.deepEqual(cards.map(card => card.classList.contains('working')), [true, true, false]);
  assert.equal(named(cards[0], 'Finish run').disabled, true, 'a run that works is locked');
  assert.equal(named(cards[2], 'Finish run').disabled, false, 'the idle run is not');
  assert.equal(named(cards[2], 'Run headless').disabled, false, 'and its step can start while the others work');
  assert.equal(named(cards[2], 'Stop this run'), undefined);
  ui.click(named(cards[1], 'Stop this run'));
  assert.deepEqual([ui.last('stop').action, ui.last('stop').id], ['stop', 'bbbb2222'], 'one run is stopped by its id');

  // The chat stays usable while only steps of runs work.
  const message = ui.$('#chat-message');
  message.value = 'What is left?';
  message.dispatchEvent(new ui.window.Event('input'));
  assert.equal(ui.$('#send-chat').disabled, true, 'a request is on its way');
});

test('a parallel plan says that each task becomes its own run', () => {
  const ui = mount();
  ui.post(state({ maxParallel: 3, plan: { id: 'p1', parallel: true, jobs: [job('Implement', undefined, 'alpha'), job('Implement', undefined, 'beta')] } }));
  assert.match(ui.$('#plan-cost').textContent, /^Parallel plan: each task becomes its own run, with its own worktree and branch, and up to 3 work at the same time/);
  ui.post(state({ maxParallel: 3, plan: { id: 'p2', jobs: [job('Implement')] } }));
  assert.doesNotMatch(ui.$('#plan-cost').textContent, /Parallel plan/);

  // With one piece of work the feed keeps its single form, and the chat is free while a step works.
  const live = { role: 'Implement', profile: 'dev-1', since: Date.now(), items: [], reads: 0, edits: 0, commands: 0 };
  ui.post(state({ busy: true, chatBusy: false, busyRuns: ['r1'], live, working: [{ run: 'r1', status: 'Implement is working…', live }] }));
  assert.equal(ui.$$('#chat-live .live-item').length, 0);
  assert.equal(ui.$('#chat-live #live-time') !== null, true);
  assert.equal(ui.$('#stop-chat').textContent, 'Stop run');
  const message = ui.$('#chat-message');
  message.value = 'What is left?';
  message.dispatchEvent(new ui.window.Event('input'));
  assert.equal(ui.$('#send-chat').disabled, false, 'the chat is free while a step works');
  ui.post(state({ busy: true, chatBusy: true, busyRuns: [], status: 'Lead is planning…', working: [{ status: 'Lead is planning…' }] }));
  assert.equal(ui.$('#send-chat').disabled, true, 'and waits while Lead answers');
});

test('one run can be stopped on its own while a chat request is also in flight', () => {
  const ui = mount();
  const run = {
    id: 'aaaa1111', prompt: 'Rename', request: 'Rename', time: 0, status: 'active', approver: 'human', costUsd: 0, sessions: [],
    steps: [{ ...job('Implement'), status: 'running' }], trees: [{ target: '.', repo: '/w', path: '/t/a', branch: 'xdev/squad/aaaa1111', base: 'b' }]
  };
  const buttons = () => ui.$$('#run-list li.run .actions button').map(node => node.textContent);
  ui.post(state({ runs: [run], busy: true, chatBusy: true, busyRuns: ['aaaa1111'], working: [{ status: 'Lead is planning…' }, { run: 'aaaa1111', status: 'Implement is working…' }] }));
  assert.ok(buttons().includes('Stop this run'));
  assert.equal(ui.$('#stop-chat').textContent, 'Stop all');
  // Alone, the run is stopped with the one Stop button.
  ui.post(state({ runs: [run], busy: true, chatBusy: false, busyRuns: ['aaaa1111'], working: [{ run: 'aaaa1111', status: 'Implement is working…' }] }));
  assert.ok(!buttons().includes('Stop this run'));
  assert.equal(ui.$('#stop-chat').textContent, 'Stop run');
});

test('a blocked step shows the question and sends the answer; a session opens as a transcript', () => {
  const ui = mount();
  const run = {
    id: 'r1', prompt: 'Health endpoint', request: 'Health endpoint', time: 0, status: 'active', approver: 'human', costUsd: 0,
    sessions: [{ role: 'Implement', profileId: 'claude:1', profile: 'alex', sessionId: 'sess-1', repo: '.' }],
    steps: [{ ...job('Implement'), status: 'blocked', summary: 'Two routers exist', question: 'Which router: v1 or v2?' }],
    trees: [{ target: '.', repo: '/w', path: '/t/a', branch: 'xdev/squad/r1', base: 'b' }]
  };
  ui.post(state({ runs: [run], busyRuns: [], working: [] }));
  assert.equal(ui.$('#run-list .step-controls .question').textContent, 'Implement asks: Which router: v1 or v2?');
  const answer = ui.$('#run-list .step-controls textarea[aria-label="Answer to Implement"]');
  const button = ui.$$('#run-list .step-controls button').find(node => node.textContent === 'Send answer');
  assert.equal(button.disabled, true, 'an empty answer is not sent');
  answer.value = 'Use v2';
  answer.dispatchEvent(new ui.window.Event('input'));
  assert.equal(button.disabled, false);
  ui.click(button);
  assert.deepEqual([ui.last('stepAnswer').id, ui.last('stepAnswer').answer], ['r1', 'Use v2']);

  const second = mount();
  second.post(state({ runs: [run], busyRuns: [], working: [] }));
  second.click(second.$$('#run-list li.run .actions button').find(node => node.textContent === 'Transcript Implement'));
  assert.deepEqual([second.last('runTranscript').id, second.last('runTranscript').session], ['r1', 'sess-1']);

  // A step that is not blocked has no answer box.
  const third = mount();
  third.post(state({ runs: [{ ...run, steps: [{ ...job('Implement'), status: 'pending' }] }], busyRuns: [], working: [] }));
  assert.equal(third.$('#run-list .step-controls .question'), null);
  assert.ok(!third.$$('#run-list .step-controls button').some(node => node.textContent === 'Send answer'));
});

test('finished runs of one parallel plan offer to combine, and a combined run says what it merged', () => {
  const ui = mount();
  const tree = (id, extra) => ({ target: '.', repo: '/w', path: `/t/${id}`, branch: `xdev/squad/${id}`, base: 'b', commit: 'c', files: 1, ...extra });
  const part = (id, extra) => ({
    id, prompt: `Implement: task ${id}`, request: 'Three endpoints', title: `task ${id}`, batch: 'batch-1', time: 0, finished: 1, status: 'done', approver: 'human',
    costUsd: 0, sessions: [], steps: [{ ...job('Implement'), status: 'done' }], trees: [tree(id)], ...extra
  });
  const buttons = card => [...card.querySelectorAll('.actions button')].map(node => node.textContent);
  ui.post(state({ runs: [part('a'), part('b'), part('c', { status: 'active', trees: [tree('c', { commit: undefined })] })], busyRuns: [], working: [] }));
  let cards = ui.$$('#run-list li.run');
  assert.ok(buttons(cards[0]).includes('Combine 2 runs') && buttons(cards[1]).includes('Combine 2 runs'), 'the two finished runs can be combined');
  assert.ok(!buttons(cards[2]).some(text => /^Combine/.test(text)), 'a run that is still open is not part of it');
  ui.click([...cards[1].querySelectorAll('.actions button')].find(node => node.textContent === 'Combine 2 runs'));
  assert.deepEqual([ui.last('runCombine').action, ui.last('runCombine').id], ['runCombine', 'b']);

  const second = mount();
  const combined = {
    id: 'z', prompt: 'Combined: task a; task b', request: 'Combine: task a; task b; task c', title: 'Combine 2 changes', time: 2, status: 'active', approver: 'human',
    costUsd: 0, sessions: [], steps: [{ ...job('Review'), status: 'pending' }], trees: [tree('z', { commit: undefined })],
    combined: [
      { run: 'a', title: 'task a', branch: 'xdev/squad/a', merged: true }, { run: 'b', title: 'task b', branch: 'xdev/squad/b', merged: true },
      { run: 'c', title: 'task c', branch: 'xdev/squad/c', merged: false, conflicts: ['README.md'] }
    ]
  };
  second.post(state({ runs: [combined, part('a', { combinedInto: 'z' }), part('b', { combinedInto: 'z' }), part('c')], busyRuns: [], working: [] }));
  cards = second.$$('#run-list li.run');
  assert.deepEqual([...cards[0].querySelectorAll('.combined li')].map(row => [row.className, row.textContent]), [
    ['merged', 'Merged: task a'], ['merged', 'Merged: task b'], ['left-out', 'Left out: task c · conflicts in README.md']
  ]);
  assert.match(cards[1].textContent, /Merged into a combined run/);
  assert.ok(!cards.some(card => buttons(card).some(text => /^Combine/.test(text))), 'one run alone is not offered');
});

test('with several runs working each feed names its run, and a stopped step says why above its controls', () => {
  const ui = mount();
  const run = (id, title, step) => ({
    id, prompt: `Implement: ${title}`, request: 'Endpoints', title, time: 0, status: 'active', approver: 'human', costUsd: 0, sessions: [],
    steps: [{ ...job('Implement', undefined, title), ...step }], trees: [{ target: '.', repo: '/w', path: `/t/${id}`, branch: `xdev/squad/${id}`, base: 'b' }]
  });
  const live = profile => ({ role: 'Implement', profile, since: Date.now() - 5_000, items: [], reads: 0, edits: 0, commands: 0 });
  const runs = [run('a', 'Add orders', { status: 'running' }), run('b', 'Add invoices', { status: 'running' }),
    run('c', 'Add refunds', { status: 'failed', summary: 'The worker reached its budget limit.' }), run('d', 'Add carts', { status: 'pending', summary: 'An older note' })];
  const working = [{ run: 'a', status: 'Implement is working…', live: live('dev-1') }, { run: 'b', status: 'Implement is working…', live: live('dev-2') }];
  ui.post(state({ runs, busy: true, chatBusy: false, maxParallel: 3, busyRuns: ['a', 'b'], working }));
  assert.deepEqual(ui.$$('#chat-live .live-item .live-run').map(node => node.textContent), ['Add orders', 'Add invoices']);
  const cards = ui.$$('#run-list li.run');
  assert.equal(cards[2].querySelector('.step .why').textContent, 'The worker reached its budget limit.');
  assert.ok(cards[2].querySelector('.step .why').compareDocumentPosition(cards[2].querySelector('.step-controls')) & ui.window.Node.DOCUMENT_POSITION_FOLLOWING, 'the reason comes before the controls');
  assert.equal(cards[3].querySelector('.step .why'), null, 'a step that has not stopped shows no reason');

  // One run alone needs no name on its feed.
  ui.post(state({ runs, busy: true, chatBusy: false, busyRuns: ['a'], working: working.slice(0, 1) }));
  assert.equal(ui.$('#chat-live .live-run'), null);
});

test('a parallel plan under a limit of one says the runs work one at a time', () => {
  const ui = mount();
  ui.post(state({ maxParallel: 1, plan: { id: 'p1', parallel: true, repos: ['.'], jobs: [{ ...job('Implement'), repo: '.' }, { ...job('Implement'), repo: '.' }] } }));
  assert.match(ui.$('#plan-cost').textContent, /^Parallel plan: each task becomes its own run, with its own worktree and branch, and they work one at a time\. You review and merge each run on its own, or combine them when they are finished\./);
});

test('a combined run offers to resolve the conflicts of what it left out, and says what was resolved', () => {
  const tree = { target: '.', repo: '/w', path: '/t/z', branch: 'xdev/squad/z', base: 'b' };
  const combined = (steps, parts) => ({
    id: 'z', prompt: 'Combined: task a', request: 'Combine: task a; task b', title: 'Combine 1 changes', time: 2, status: 'active', approver: 'human', costUsd: 0, sessions: [], steps, trees: [tree],
    combined: [{ run: 'a', title: 'task a', branch: 'xdev/squad/a', merged: true }, ...parts]
  });
  const left = { run: 'b', title: 'task b', branch: 'xdev/squad/b', merged: false, conflicts: ['README.md'] };
  const actions = ui => ui.$$('#run-list li.run .actions button').map(node => node.textContent);

  const ui = mount();
  ui.post(state({ runs: [combined([{ ...job('Review'), status: 'pending' }], [left])], busyRuns: [], working: [] }));
  const button = ui.$$('#run-list li.run .actions button').find(node => node.textContent === 'Resolve conflicts');
  assert.match(button.title, /Implement step for each run that was left out/);
  ui.click(button);
  assert.deepEqual([ui.last('runResolve').action, ui.last('runResolve').id], ['runResolve', 'z']);

  // While a step merges the run, the offer is gone and the step is marked.
  const second = mount();
  second.post(state({ runs: [combined([{ ...job('Implement'), status: 'pending', resolves: 'b' }, { ...job('Review'), status: 'pending' }], [left])], busyRuns: [], working: [] }));
  assert.ok(!actions(second).includes('Resolve conflicts'));
  assert.match(second.$('#run-list .step').textContent, /^Implement \(merge\) · alex/);

  const third = mount();
  third.post(state({ runs: [combined([{ ...job('Implement'), status: 'done', resolves: 'b' }, { ...job('Review'), status: 'pending' }], [{ ...left, merged: true, conflicts: undefined, resolved: ['README.md'] }])], busyRuns: [], working: [] }));
  assert.ok(!actions(third).includes('Resolve conflicts'));
  assert.deepEqual(third.$$('#run-list .combined li').map(row => row.textContent), ['Merged: task a', 'Merged: task b · conflicts resolved in README.md']);
});

test('a step that merges a left-out run has no Open in terminal', () => {
  const ui = mount();
  const run = {
    id: 'z', prompt: 'Combined: task a', request: 'Combine', time: 2, status: 'active', approver: 'human', costUsd: 0, sessions: [],
    steps: [{ ...job('Implement'), status: 'pending', resolves: 'b' }], trees: [{ target: '.', repo: '/w', path: '/t/z', branch: 'xdev/squad/z', base: 'b' }],
    combined: [{ run: 'b', title: 'task b', branch: 'xdev/squad/b', merged: false, conflicts: ['README.md'] }]
  };
  ui.post(state({ runs: [run], busyRuns: [], working: [] }));
  assert.deepEqual(ui.$$('#run-list .step-controls button').map(node => node.textContent), ['Run headless', 'Skip step']);
});

test('a Codex task and step are named as Codex, without the terminal of Claude Code steps, and with tokens for a cost', () => {
  const codex = { id: 'codex:9', kind: 'terminal', name: 'gpt', detail: 'Codex' };
  const ui = mount();
  ui.post({ ...state({ plan: { id: 'p1', repos: ['.'], jobs: [{ ...job('Implement', '.'), profile: 'gpt', cli: 'codex' }, job('Review', '.')] } }), accounts: [...accounts, codex] });
  assert.deepEqual(ui.$$('#chat-jobs .badge').map(node => node.textContent), ['Codex · edits the worktree', 'Claude Code · reads the repo']);
  assert.match(ui.$('#plan-cost').textContent, /Codex steps run their commands in Codex's sandbox instead of the allowed list, without network access and without a budget cap\.$/);

  // Lead may be a Codex account.
  const lead = mount();
  lead.post({ ...state({}), accounts: [...accounts, codex], seats: { ...assigned, Lead: { ...assigned.Lead, account: 'codex:9' } } });
  assert.equal(lead.$('#chat-status').textContent, 'Lead uses gpt · Codex');

  const run = {
    id: 'r1', prompt: 'Health endpoint', request: 'Health endpoint', time: 0, status: 'active', approver: 'human', costUsd: 0,
    sessions: [{ role: 'Implement', profileId: 'codex:9', profile: 'gpt', sessionId: 'thread-1', repo: '.' }, { role: 'Review', profileId: 'claude:1', profile: 'alex', sessionId: 'sess-2', repo: '.' }],
    steps: [{ ...job('Implement'), profile: 'gpt', accountId: 'codex:9', status: 'blocked', question: 'v1 or v2?' }],
    trees: [{ target: '.', repo: '/w', path: '/t/a', branch: 'xdev/squad/r1', base: 'b' }]
  };
  const second = mount();
  second.post(state({ runs: [run], busyRuns: [], working: [] }));
  assert.deepEqual(second.$$('#run-list .step-controls button').map(node => node.textContent), ['Send answer', 'Run again', 'Skip step'], 'no Open in terminal for a Codex step');
  const actions = second.$$('#run-list li.run .actions button').map(node => node.textContent);
  assert.ok(actions.includes('Resume Implement') && actions.includes('Transcript Review') && actions.includes('Transcript Implement'));

  // A finished Codex step shows its tokens, and the run their sum beside the cost of its Claude Code steps.
  const third = mount();
  third.post({ ...state({ runs: [{
    ...run, status: 'done', finished: 60_000, costUsd: 0.2, tokens: 1_290_076,
    steps: [
      { ...job('Implement'), profile: 'gpt', accountId: 'codex:9', status: 'done', ms: 20_000, attempts: 1, tokens: 90_076, tookOver: ['alex', 'sam'] },
      { ...job('Review'), status: 'done', ms: 5_000, attempts: 1, costUsd: 0.2 }
    ]
  }], busyRuns: [], working: [], onLimit: 'switch' }) });
  const rows = third.$$('#run-list .step');
  assert.match(rows[0].querySelector('span').textContent, /^Implement · gpt · .*20s · 90\.1k tokens$/);
  assert.equal(rows[0].querySelector('.took-over').textContent, 'Took over from alex, sam, which reached its usage limit.');
  assert.equal(rows[1].querySelector('.took-over'), null);
  assert.match(rows[1].querySelector('span').textContent, /\$0\.20$/);
  assert.match(third.$('#run-list li.run > small').textContent, / · \$0\.20 · 1\.3M tokens$/);
  assert.match(third.$('#chat-mode').textContent, /switches account at a usage limit$/);
  assert.doesNotMatch(second.$('#chat-mode').textContent, /usage limit/);
});

test('Project setup edits each setting in place and offers the GitLab preset', () => {
  const ui = mount();
  const { setupFields } = require('../dist/project-setup.js');
  const values = {
    'xdevAi.sdlc.verifyCommands': ['npm run lint', 'npm test'], 'xdevAi.squad.mergeRequests': 'gitlab', 'xdevAi.squad.team.enabled': false,
    'xdevAi.squad.team.syncSeconds': 60, 'xdevAi.squad.baseBranch': 'origin/develop'
  };
  const setup = {
    host: 'gitlab', remote: 'git@gitlab.company.vn:clinic/suite.git', defaultBranch: 'develop', writable: true,
    detected: { source: 'package.json (pnpm)', build: ['pnpm build'], test: ['pnpm test'], lint: [] },
    fields: setupFields.map(field => ({ ...field, value: values[field.key], scope: field.key in values ? 'project' : 'default' }))
  };
  const project = {
    name: 'suite', folder: '/w', trusted: true, repositories: [], settings: { allowedCommands: [], worktreeLinks: [], repositoryCommands: {} },
    scopes: {}, mcp: [], mcpAvailable: [], disk: { minimum: 0 }, runs: { count: 0, limit: 10 }, memory: { notes: 0, limit: 200 }, setup
  };
  ui.post(state({}, { project }));
  ui.click(ui.$('#show-project'));
  assert.equal(ui.$('#setup-preset').textContent, 'Use GitLab preset…');
  assert.equal(ui.$('#setup-summary').textContent, 'GitLab remote git@gitlab.company.vn:clinic/suite.git · default branch develop · commands from package.json (pnpm): pnpm build, pnpm test');
  assert.deepEqual(ui.$$('#setup-form legend').map(legend => legend.textContent), ['SDLC checks', 'GitLab and GitHub', 'Approvals', 'Team board', 'Workers']);
  const control = key => ui.$(`#setup-form [data-key="${key}"]`);
  assert.equal(control('xdevAi.sdlc.verifyCommands').value, 'npm run lint\nnpm test');
  assert.equal(control('xdevAi.squad.mergeRequests').value, 'gitlab');
  assert.equal(control('xdevAi.squad.team.enabled').checked, false);
  assert.equal(control('xdevAi.squad.baseBranch').parentElement.querySelector('.setup-scope').textContent, 'project');

  const change = (node, value) => {
    if (typeof value === 'boolean') node.checked = value; else node.value = value;
    node.dispatchEvent(new ui.window.Event('change', { bubbles: true }));
  };
  change(control('xdevAi.squad.team.enabled'), true);
  assert.deepEqual(ui.last('saveSetting'), { type: 'project', action: 'saveSetting', key: 'xdevAi.squad.team.enabled', value: true });
  ui.post({ type: 'workspaceSettled' });
  change(control('xdevAi.sdlc.verifyCommands'), 'pnpm lint\npnpm test');
  assert.deepEqual(ui.last('saveSetting'), { type: 'project', action: 'saveSetting', key: 'xdevAi.sdlc.verifyCommands', value: 'pnpm lint\npnpm test' });
  ui.post({ type: 'workspaceSettled', error: 'Verify commands: at most 50 lines of 300 characters.' });
  assert.match(ui.$('#project-notice').textContent, /at most 50 lines/);

  // A refresh keeps what is being typed in the focused field, and updates the others.
  const branch = control('xdevAi.squad.baseBranch');
  branch.focus();
  branch.value = 'origin/rel';
  values['xdevAi.squad.mergeRequests'] = 'push';
  ui.post(state({}, { project: { ...project, setup: { ...setup, fields: setupFields.map(field => ({ ...field, value: values[field.key], scope: 'project' })) } } }));
  assert.equal(control('xdevAi.squad.baseBranch'), branch, 'the form is not rebuilt');
  assert.equal(branch.value, 'origin/rel');
  assert.equal(control('xdevAi.squad.mergeRequests').value, 'push');

  ui.click(ui.$('#setup-preset'));
  assert.deepEqual(ui.last('applyPreset'), { type: 'project', action: 'applyPreset' });
});

test('a finished run shows its check state with the reasons in a tooltip, an older run and an active run show none', () => {
  const ui = mount();
  const base = { prompt: 'Work', request: 'Work', time: 0, finished: 60_000, approver: 'human', costUsd: 0, sessions: [], steps: [], trees: [] };
  const check = { state: 'unchecked', reasons: ['No verify command ran on this run.', 'Tests step 2 reported that no tests ran.'] };
  ui.post(state({ runs: [
    { ...base, id: 'c', status: 'done', check },
    { ...base, id: 'o', status: 'done' },
    { ...base, id: 'a', status: 'active', check },
    { ...base, id: 'f', status: 'stopped', check: { state: 'failed', reasons: ['npm test failed with exit code 1.'] } },
    { ...base, id: 'p', status: 'done', check: { state: 'overridden', reasons: [], actions: ['push'] } },
    { ...base, id: 'm', status: 'done', check: { state: 'overridden', reasons: [], actions: ['merge'] } },
    { ...base, id: 'b', status: 'done', check: { state: 'overridden', reasons: [], actions: ['merge', 'push'] } },
    { ...base, id: 'n', status: 'done', check: { state: 'overridden', reasons: [], actions: [] } }
  ] }));
  const [checked, older, active, failed, pushed, merged, both, unnamed] = ui.$$('#run-list li.run');
  assert.match(both.querySelector('small').textContent, /· merged and pushed unchecked$/);
  assert.match(unnamed.querySelector('small').textContent, /· merged unchecked$/, 'an override that names no action keeps the older word');
  assert.match(checked.querySelector('small').textContent, /· not checked$/);
  assert.equal(checked.querySelector('small .check').title, 'No verify command ran on this run.\nTests step 2 reported that no tests ran.');
  assert.doesNotMatch(older.querySelector('small').textContent, /checked|checks/);
  assert.equal(older.querySelector('.check'), null);
  assert.equal(active.querySelector('.check'), null);
  assert.match(failed.querySelector('small').textContent, /· checks failed$/);
  assert.match(pushed.querySelector('small').textContent, /· pushed unchecked$/);
  assert.match(merged.querySelector('small').textContent, /· merged unchecked$/);
});

test('Run Checks is offered on a run with worktrees while no step works, and the run says when its checks are running', () => {
  const ui = mount();
  const tree = { target: '.', repo: '/w', path: '/t', branch: 'xdev/squad/abcd1234', base: 'b', commit: 'c', files: 1 };
  const base = { prompt: 'Work', request: 'Work', time: 0, finished: 60_000, approver: 'human', costUsd: 0, sessions: [], status: 'done', trees: [tree] };
  const step = status => ({ ...job('Implement'), status });
  const unchecked = { state: 'unchecked', reasons: ['No verify command ran on this run.'] };
  // The checks that run in this window are named in checkingRuns. A flag saved on the run is from a window that may be gone.
  const runs = [
    { ...base, id: 'd', steps: [step('done')], check: unchecked },
    { ...base, id: 'v', steps: [step('done')], check: unchecked },
    { ...base, id: 'p', status: 'active', finished: undefined, steps: [step('done'), step('pending')] },
    { ...base, id: 't', status: 'active', finished: undefined, steps: [step('terminal')] },
    { ...base, id: 'r', status: 'active', finished: undefined, steps: [step('running')] },
    { ...base, id: 'w', status: 'active', finished: undefined, steps: [step('pending')] },
    { ...base, id: 'n', steps: [step('done')], trees: [] },
    { ...base, id: 's', steps: [step('done')], check: unchecked, verify: { started: 1, time: 2, running: true, checks: [] } }
  ];
  ui.post(state({ busyRuns: ['w'], checkingRuns: ['v'], runs }));
  const [done, checking, waiting, terminal, running, working, text, left] = ui.$$('#run-list li.run');
  const button = (item, label) => [...item.querySelectorAll(':scope > .actions button')].find(control => control.textContent === label);
  const labels = item => [...item.querySelectorAll(':scope > .actions button')].map(control => control.textContent);

  assert.deepEqual(labels(done).slice(2, 5), ['Run Checks', 'Merge', 'Push & MR'], 'beside Merge and Push');
  assert.equal(button(done, 'Run Checks').disabled, false);
  assert.match(done.querySelector('small').textContent, /· not checked$/);

  assert.equal(button(checking, 'Run Checks').disabled, true, 'not twice at once');
  assert.match(checking.querySelector('small').textContent, /· checking…$/);
  assert.doesNotMatch(checking.querySelector('small').textContent, /not checked/);
  assert.equal(button(checking, 'Stop Checks').disabled, false, 'a command that does not end can be stopped');
  for (const item of [done, waiting, left]) assert.equal(button(item, 'Stop Checks'), undefined);

  assert.equal(button(left, 'Run Checks').disabled, false, 'a flag left on the run by a closed window does not hold the button');
  assert.match(left.querySelector('small').textContent, /· not checked$/);

  assert.equal(button(waiting, 'Run Checks').disabled, false, 'a run with a step still to run can be checked');
  for (const [name, item] of Object.entries({ terminal, running, working, text })) assert.equal(button(item, 'Run Checks'), undefined, name);

  // The checks ended: the same runs without the id show the button again.
  ui.post(state({ busyRuns: ['w'], checkingRuns: [], runs }));
  const after = ui.$$('#run-list li.run')[1];
  assert.equal(button(after, 'Run Checks').disabled, false);
  assert.match(after.querySelector('small').textContent, /· not checked$/);

  ui.click(button(ui.$$('#run-list li.run')[0], 'Run Checks'));
  assert.deepEqual(ui.last('runVerify'), { type: 'squadChat', action: 'runVerify', id: 'd' });

  // Stop Checks is the Stop of that run.
  const other = mount();
  other.post(state({ busyRuns: ['w'], checkingRuns: ['v'], runs }));
  other.click(button(other.$$('#run-list li.run')[1], 'Stop Checks'));
  assert.deepEqual(other.last('stop'), { type: 'squadChat', action: 'stop', id: 'v' });
});

test('the Project tab shows the checks and the allowed commands of each folder of a workspace', () => {
  const ui = mount();
  const project = {
    name: 'two', folder: '/w/ai-studio', trusted: true, repositories: ['.', 'vscode-ai-sdlc'],
    folders: [
      { name: 'ai-studio', repo: '.', verify: ['pytest'], verifySource: 'own', verifyShared: false, allowed: ['git log', 'pytest'], ownAllowed: ['pytest'] },
      { name: 'vscode-ai-sdlc', repo: 'vscode-ai-sdlc', verify: ['npm test'], verifySource: 'workspace', verifyShared: true, allowed: ['git log'], ownAllowed: [] },
      { name: 'docs', repo: 'docs', verify: [], verifySource: 'own', verifyShared: false, allowed: [], ownAllowed: [] },
      { name: 'infra', repo: 'infra', verify: [], verifySource: 'none', verifyShared: false, allowed: [], ownAllowed: [] }
    ],
    settings: { baseBranch: '', mergeRequests: 'auto', mergeRequestTarget: '', budgetUsd: 1, timeoutMinutes: 20, allowedCommands: ['git log'], repositoryCommands: {}, worktreeLinks: [], codegraph: true, cleanupAfterDays: 7, minFreeDiskGb: 2 },
    scopes: {}, mcp: [], mcpFile: false, mcpAvailable: [],
    disk: { free: 1024 ** 3, minimum: 0 }, runs: { count: 0, limit: 10 }, memory: { notes: 0, limit: 200 }, storageBusy: false
  };
  ui.post(state({}, { project }));
  ui.click(ui.$('#show-project'));
  const rows = Object.fromEntries(ui.$$('#project-settings dt').map((term, index) => [term.textContent, ui.$$('#project-settings dd')[index].textContent]));
  assert.equal(rows['Checks · .'], 'pytest (its own list)', 'the first folder is labelled by its key');
  assert.equal(rows['Checks · ai-studio'], undefined);
  assert.equal(rows['Checks · vscode-ai-sdlc'], 'npm test (the workspace list, shared with the other folders)');
  assert.equal(rows['Checks · docs'], 'none (its own list is empty: runs here are not checked)');
  assert.equal(rows['Checks · infra'], 'none set');
  assert.equal(rows['Allowed · .'], 'git log · its own: pytest');
  assert.equal(rows['Allowed · vscode-ai-sdlc'], 'git log');
  assert.equal(rows['Allowed · docs'], 'read-only git only');
});

const projectOf = folders => ({
  name: 'w', folder: '/w', trusted: true, repositories: [], folders,
  settings: { baseBranch: '', mergeRequests: 'auto', mergeRequestTarget: '', budgetUsd: 1, timeoutMinutes: 20, allowedCommands: [], repositoryCommands: {}, worktreeLinks: [], codegraph: true, cleanupAfterDays: 7, minFreeDiskGb: 2 },
  scopes: {}, mcp: [], mcpFile: false, mcpAvailable: [],
  disk: { free: 1024 ** 3, minimum: 0 }, runs: { count: 0, limit: 10 }, memory: { notes: 0, limit: 200 }, storageBusy: false
});
const folderOf = (repo, extra = {}) => ({ name: repo, repo, verify: [], verifySource: 'none', verifyShared: false, verifyIgnored: [], allowed: [], ownAllowed: [], ...extra });
const projectLabels = ui => ui.$$('#project-settings dt').map(term => term.textContent);

test('a workspace with one folder shows no checks or allowed rows of folders', () => {
  const ui = mount();
  ui.post(state({}, { project: projectOf([]) }));
  ui.click(ui.$('#show-project'));
  assert.deepEqual(projectLabels(ui).filter(label => /^((Checks|Allowed) · |More folders)/.test(label)), []);
});

test('two folders with the same name give distinct rows, labelled by the key of the setting', () => {
  const ui = mount();
  const folders = [folderOf('.', { name: 'app', verify: ['npm test'], verifySource: 'own' }), folderOf('app~2', { name: 'app', verify: ['pytest'], verifySource: 'own' })];
  ui.post(state({}, { project: projectOf(folders) }));
  ui.click(ui.$('#show-project'));
  const rows = Object.fromEntries(ui.$$('#project-settings dt').map((term, index) => [term.textContent, ui.$$('#project-settings dd')[index].textContent]));
  assert.equal(rows['Checks · .'], 'npm test (its own list)');
  assert.equal(rows['Checks · app~2'], 'pytest (its own list)');
});

test('the folders are capped at six with a "+n more" line', () => {
  const ui = mount();
  const folders = Array.from({ length: 9 }, (_, index) => folderOf(index ? `f${index}` : '.'));
  ui.post(state({}, { project: projectOf(folders) }));
  ui.click(ui.$('#show-project'));
  const labels = projectLabels(ui);
  assert.equal(labels.filter(label => label.startsWith('Checks · ')).length, 6);
  assert.equal(labels.filter(label => label.startsWith('Allowed · ')).length, 6);
  const more = ui.$$('#project-settings dt').findIndex(term => term.textContent === 'More folders');
  assert.equal(ui.$$('#project-settings dd')[more].textContent, '+3 more');
});

test('an own list that is ignored says which entry and why, instead of "empty"', () => {
  const ui = mount();
  const folders = [folderOf('.'), folderOf('api', { verify: ['npm test'], verifySource: 'workspace', verifyShared: true, verifyIgnored: [{ entry: 'npm test && npm run lint', reason: 'Pipes, redirects, and chained commands are not allowed.' }] })];
  ui.post(state({}, { project: projectOf(folders) }));
  ui.click(ui.$('#show-project'));
  const rows = Object.fromEntries(ui.$$('#project-settings dt').map((term, index) => [term.textContent, ui.$$('#project-settings dd')[index]]));
  assert.match(rows['Checks · api'].textContent, /its own list is ignored: npm test && npm run lint: Pipes, redirects/);
  assert.doesNotMatch(rows['Checks · api'].textContent, /empty/);
  assert.ok(rows['Checks · api'].classList.contains('problem'));
});

test('the plan card lists the setup findings under the tasks: stops first, as text, with the repository or task in front', () => {
  const ui = mount();
  const plan = { id: 'p1', jobs: [job('Implement', 'api'), job('Review', 'api')] };
  const finding = (level, code, text, extra = {}) => ({ level, code, text, ...extra });
  const findings = [
    finding('warn', 'dropped-command', 'xdevAi.squad.workerAllowedCommands: "rm -rf /" is not used: Only letters are allowed.'),
    finding('note', 'no-verify', 'Runs in api cannot be checked: no verify command is set in xdevAi.sdlc.verifyCommands or xdevAi.sdlc.repositoryVerifyCommands.', { repo: 'api' }),
    finding('warn', 'same-account', 'Review runs on the same account as Implement.', { task: 2 }),
    finding('warn', 'command-not-allowed', 'The brief names `make all`, which workers may not run in api.', { repo: 'api', task: 1 }),
    finding('warn', 'service', 'xdevAi.squad.services["api"] is not used: The entry has no "start" command.', { repo: 'api' }),
    finding('stop', 'shell', 'Git Bash could not start on this machine <b>now</b>.')
  ];
  ui.post(state({ plan: { ...plan, preflight: 'running' } }));
  assert.deepEqual(ui.$$('#plan-setup li').map(row => row.textContent), ['Checking the setup…']);
  ui.post(state({ plan: { ...plan, preflight: findings } }));
  const rows = ui.$$('#plan-setup li');
  assert.deepEqual(rows.map(row => row.className), ['stop', 'warn', 'warn', 'warn', 'warn', 'note']);
  assert.deepEqual(rows.map(row => row.textContent), [
    'Git Bash could not start on this machine <b>now</b>.',
    'xdevAi.squad.workerAllowedCommands: "rm -rf /" is not used: Only letters are allowed.',
    'Task 2: Review runs on the same account as Implement.',
    'Task 1: The brief names `make all`, which workers may not run in api.',
    'api: xdevAi.squad.services["api"] is not used: The entry has no "start" command.',
    'Runs in api cannot be checked: no verify command is set in xdevAi.sdlc.verifyCommands or xdevAi.sdlc.repositoryVerifyCommands.'
  ]);
  assert.equal(ui.$('#plan-setup b'), null, 'a finding is text, never HTML');
  ui.post(state({ plan: { ...plan, preflight: [] } }));
  assert.deepEqual(ui.$$('#plan-setup li').map(row => row.textContent), ['Setup checked.']);
  ui.post(state({ plan }));
  assert.deepEqual(ui.$$('#plan-setup li'), [], 'a host that cannot check shows nothing');
});

test('the workspace folder is named in front of a finding only when the plan has several repositories', () => {
  const ui = mount();
  const found = [{ level: 'warn', code: 'service', text: 'The service is not used.', repo: '.' }];
  ui.post(state({ plan: { id: 'p1', jobs: [job('Implement', '.')], preflight: found } }));
  assert.deepEqual(ui.$$('#plan-setup li').map(row => row.textContent), ['The service is not used.']);
  ui.post(state({ plan: { id: 'p1', repos: ['.', 'web'], jobs: [job('Implement', '.'), job('Review', 'web')], preflight: found } }));
  assert.deepEqual(ui.$$('#plan-setup li').map(row => row.textContent), ['.: The service is not used.']);
});

test('a knowledge repository that is behind, or not used any more, gets one line in the Chat tab with its command; otherwise nothing', () => {
  const ui = mount();
  const line = () => ui.$('#chat-knowledge');
  ui.post(state({}));
  assert.equal(line().hidden, true, 'quiet when nothing is wrong');

  const behind = 'The knowledge repository is 2 commits behind: run “xDev AI: Update Knowledge Repository”';
  ui.post(state({}, { knowledge: { text: behind, action: 'update' } }));
  assert.equal(line().hidden, false);
  assert.equal(line().querySelector('span').textContent, behind);
  assert.deepEqual(ui.$$('#chat-knowledge button').map(button => button.textContent), ['Update']);
  ui.click(ui.$('#chat-knowledge button'));
  assert.deepEqual(ui.last('knowledge'), { type: 'squadChat', action: 'knowledge', command: 'update' });
  ui.post({ type: 'chatSettled', action: 'knowledge' });

  // Behind with local changes: the line says so, and offers nothing.
  ui.post(state({}, { knowledge: { text: 'The knowledge repository is 2 commits behind and has local changes: update it by hand' } }));
  assert.match(line().textContent, /has local changes: update it by hand$/);
  assert.equal(ui.$('#chat-knowledge button'), null);

  const changed = 'The knowledge repository is not used: its include patterns or entry file differ from what was chosen.';
  ui.post(state({}, { knowledge: { text: changed, action: 'choose' } }));
  assert.equal(line().querySelector('span').textContent, changed);
  ui.click(ui.$('#chat-knowledge button'));
  assert.equal(ui.$('#chat-knowledge button').textContent, 'Choose Knowledge Repository');
  assert.deepEqual(ui.last('knowledge'), { type: 'squadChat', action: 'knowledge', command: 'choose' });
  ui.post({ type: 'chatSettled', action: 'knowledge' });

  // Text from the extension stays text.
  ui.post(state({}, { knowledge: { text: 'The knowledge repository <b>x</b>', action: 'nothing' } }));
  assert.equal(ui.$('#chat-knowledge b'), null);
  assert.equal(ui.$('#chat-knowledge button'), null, 'no button for an action it does not know');

  ui.post(state({}));
  assert.equal(line().hidden, true, 'gone once all is well again');
  assert.equal(line().textContent, '');
});
