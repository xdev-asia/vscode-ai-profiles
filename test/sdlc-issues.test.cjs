const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { execCli } = require('../dist/sdlc-check.js');
const {
  closingReference, commentIssue, fetchIssue, issueBrief, issueRequirements, parseIssueRef, parseRemote, requirementsDraft
} = require('../dist/sdlc-issues.js');

const clis = { github: 'gh', gitlab: 'glab' };

test('issue references: URLs, owner/repo#n, and #n against the origin remote', () => {
  assert.deepEqual(parseIssueRef('https://github.com/acme/api/issues/12'),
    { provider: 'github', host: 'github.com', repo: 'acme/api', number: 12, url: 'https://github.com/acme/api/issues/12' });
  assert.deepEqual(parseIssueRef('https://gitlab.example.com/group/sub/proj/-/issues/7#note_1'),
    { provider: 'gitlab', host: 'gitlab.example.com', repo: 'group/sub/proj', number: 7, url: 'https://gitlab.example.com/group/sub/proj/-/issues/7' });
  assert.equal(parseIssueRef('https://git.corp.dev/team/app/-/issues/3').provider, 'gitlab', 'a self-managed GitLab is known by /-/issues/');
  assert.equal(parseIssueRef('#5', 'git@github.com:acme/api.git').url, 'https://github.com/acme/api/issues/5');
  assert.equal(parseIssueRef('5', 'https://gitlab.com/g/p.git').url, 'https://gitlab.com/g/p/-/issues/5');
  assert.equal(parseIssueRef('other/repo#9', 'https://github.com/acme/api').repo, 'other/repo');
  assert.deepEqual(parseRemote('ssh://git@gitlab.example.com:2222/g/p.git'), { host: 'gitlab.example.com', repo: 'g/p' });
  assert.throws(() => parseIssueRef('#5'), /no GitHub or GitLab remote/);
  assert.throws(() => parseIssueRef('#5', 'https://bitbucket.org/a/b.git'), /not GitHub or GitLab/);
  assert.throws(() => parseIssueRef('https://github.com/acme/api/pull/3'), /pull request/);
  assert.throws(() => parseIssueRef('https://example.com/a/b/c/issues/1'), /not a GitHub or GitLab host/);
  assert.equal(parseIssueRef('https://ghe.acme.io/acme/api/issues/1').provider, 'github');
  assert.throws(() => parseIssueRef('hello'), /Enter an issue URL/);
});

test('gh and glab are called with the right arguments, and their JSON is read', async () => {
  const calls = [];
  const exec = async (command, args, input) => {
    calls.push({ command, args, input });
    if (command === 'gh') return JSON.stringify({ number: 12, title: 'Add health', body: '- [ ] Returns 200\r\n- [x] Has a test', state: 'OPEN', labels: [{ name: 'api' }], url: 'https://github.com/acme/api/issues/12' });
    return JSON.stringify({ iid: 7, title: 'Fix login', description: '## Acceptance criteria\n1. Wrong password shows an error\n2. Lockout after 5 tries\n\n## Notes\n- not a criterion', state: 'opened', labels: ['bug'], web_url: 'https://gitlab.example.com/g/p/-/issues/7' });
  };
  const github = await fetchIssue(parseIssueRef('https://github.com/acme/api/issues/12'), exec, clis);
  assert.deepEqual(calls[0].args, ['issue', 'view', '12', '--repo', 'acme/api', '--json', 'number,title,body,state,labels,url']);
  assert.equal(github.state, 'open');
  assert.deepEqual(github.labels, ['api']);
  assert.deepEqual(issueRequirements(github.body), ['Returns 200', 'Has a test']);
  await fetchIssue(parseIssueRef('https://ghe.acme.io/acme/api/issues/1'), exec, clis);
  assert.equal(calls[1].args[4], 'ghe.acme.io/acme/api', 'GitHub Enterprise names its host');

  const gitlab = await fetchIssue(parseIssueRef('https://gitlab.example.com/g/p/-/issues/7'), exec, clis);
  assert.deepEqual(calls[2], { command: 'glab', args: ['issue', 'view', '7', '--repo', 'https://gitlab.example.com/g/p', '--output', 'json'], input: undefined });
  assert.equal(requirementsDraft(gitlab), 'Requirements from g/p#7:\n\nREQ-1: Wrong password shows an error\nREQ-2: Lockout after 5 tries');
  assert.match(issueBrief(gitlab, 4000), /^Fix login\n\nIssue: https:\/\/gitlab\.example\.com\/g\/p\/-\/issues\/7\nLabels: bug\n\n## Acceptance/);
  assert.ok(issueBrief({ ...gitlab, body: 'x'.repeat(10_000) }, 4000).length <= 4000);
  assert.equal(requirementsDraft({ ...gitlab, body: 'Just prose.' }), undefined);

  await commentIssue(github, 'Hello', exec, clis);
  assert.deepEqual(calls.at(-1), { command: 'gh', args: ['issue', 'comment', '12', '--repo', 'acme/api', '--body-file', '-'], input: 'Hello' });
  await commentIssue(gitlab, 'Hi', exec, clis);
  assert.deepEqual(calls.at(-1).args, ['issue', 'note', '7', '--repo', 'https://gitlab.example.com/g/p', '--message', 'Hi']);
  assert.equal(closingReference(gitlab), 'Closes g/p#7');
  await assert.rejects(fetchIssue(github, async () => 'not json', clis), /did not return the issue as JSON/);
});

test('execCli passes standard input, reports failures, and names a missing CLI', async () => {
  const node = process.execPath;
  assert.equal(await execCli(node, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'body text' }), 'body text');
  await assert.rejects(execCli(node, ['-e', 'console.error("HTTP 401: Bad credentials"); process.exit(1)']), /HTTP 401: Bad credentials/);
  await assert.rejects(execCli('xdev-no-such-cli', []), /xdev-no-such-cli was not found/);
});

function memento() {
  const values = new Map();
  return { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

async function setup(extraHost = {}) {
  const storage = memento();
  const accounts = new Accounts({ get: async () => undefined, store: async () => undefined });
  const squad = new SquadStore(storage);
  const profile = { provider: 'claude', name: 'worker', configDir: '/profiles/claude/00000000-0000-0000-0000-000000000000' };
  for (const role of ['Lead', 'Implement', 'Review', 'Tests']) await squad.save(role, { account: 'claude:00000000-0000-0000-0000-000000000000', brief: '', status: 'Ready', blocker: '' });
  const committed = [];
  const comments = [];
  const host = {
    profiles: async () => [profile], executable: async () => '/bin/claude', folder: () => '/repo',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async request => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0, num_turns: 1,
      structured_output: { status: 'done', summary: `${request.role} done`, files_changed: ['a.ts'], tests: '', memory: [] } }),
    worktrees: {
      async create(folder, id) { return { repo: folder, path: `/wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'b' }; },
      async commit(tree, message) { committed.push(message); return { commit: `abc${committed.length}`, stat: '', files: 1 }; },
      async remove() {}, async changedFiles() { return []; }, async changes() { return []; }, async discard() {}
    },
    verifyCommands: () => ['npm test'],
    check: async () => ({ code: 0, output: 'ok', ms: 1 }),
    writeChangelog: async () => {},
    issue: async reference => {
      const ref = parseIssueRef(reference, 'git@github.com:acme/api.git');
      return { ...ref, title: 'Add a health endpoint', body: 'Needed by the load balancer.\n\n- [ ] GET /health returns 200\n- [ ] It is documented', state: 'open', labels: ['api'] };
    },
    commentIssue: async (issue, body) => {
      if (host.failComment) throw new Error('HTTP 403: Resource not accessible');
      comments.push({ issue: `${issue.repo}#${issue.number}`, body });
    },
    issueSettings: () => ({ comments: true, closeOnMerge: true }),
    ...extraHost
  };
  return { open: () => new SquadChat(storage, accounts, squad, () => {}, host), committed, comments, host };
}

async function settle(chat) {
  for (let i = 0; i < 1000 && chat.snapshot().busy; i++) await tick();
}

test('a workflow started from an issue drafts its requirements, closes the issue from the release commit, and comments back', async () => {
  const { open, committed, comments, host } = await setup();
  const chat = open();
  await assert.rejects(chat.startWorkflow('', ''), /Enter a project brief/);
  await chat.startWorkflow('', '#42');
  const { workflow, entries } = chat.snapshot();
  assert.deepEqual(workflow.issue, { provider: 'github', host: 'github.com', repo: 'acme/api', number: 42, url: 'https://github.com/acme/api/issues/42', title: 'Add a health endpoint' });
  assert.match(workflow.brief, /^Add a health endpoint\n\nIssue: https:\/\/github\.com\/acme\/api\/issues\/42\nLabels: api\n\nNeeded by the load balancer\./);
  assert.equal(workflow.draft, 'Requirements from acme/api#42:\n\nREQ-1: GET /health returns 200\nREQ-2: It is documented');
  assert.equal(entries.at(-1).text, 'SDLC workflow started from acme/api#42 · Add a health endpoint');
  await assert.rejects(open().startWorkflow('x', '#1'), /already open/);

  const id = workflow.id;
  await chat.approveStage(id, 0, workflow.draft);
  await chat.approveStage(id, 1, 'Design');
  await chat.submitPlan({ request: 'Build it', summary: 'One task', workflow: true, tasks: [{ role: 'Implement', brief: 'REQ-1, REQ-2: add and document /health' }] });
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  await settle(chat);
  assert.equal(chat.snapshot().workflow.approved.length, 4);
  await (await chat.verifyStage(id, 4)).finished;
  await chat.approveStage(id, 4, chat.snapshot().workflow.draft);

  host.failComment = true;
  await chat.approveStage(id, 5, '## 1.0.0\n- /health');
  assert.match(committed.at(-1), /^Release notes: .+\n\nCloses acme\/api#42$/);
  assert.ok(committed.at(-1).length <= 200);
  const failed = chat.snapshot().workflow.issueComments.at(-1);
  assert.equal(failed.kind, 'release');
  assert.match(failed.error, /HTTP 403/);
  assert.match(chat.snapshot().entries.at(-1).text, /^Could not comment on acme\/api#42: HTTP 403/);
  assert.equal(chat.snapshot().workflow.approved.length, 6, 'a failed comment does not undo the release');

  host.failComment = false;
  await chat.recordPush(runId, '.', { remote: 'origin', target: 'main', url: 'https://github.com/acme/api/pull/43', mergeRequest: true });
  assert.deepEqual(comments, [{ issue: 'acme/api#42', body: `**xDev SDLC** · Merge request for \`${chat.snapshot().runs[0].trees[0].branch}\`: https://github.com/acme/api/pull/43` }]);
  assert.match(chat.workflowReport(), /Issue: \[acme\/api#42\]\(https:\/\/github\.com\/acme\/api\/issues\/42\)/);
});

test('the release comment summarises coverage and checks, and the settings turn write-back off', async () => {
  const { open, committed, comments } = await setup({ issueSettings: () => ({ comments: false, closeOnMerge: false }) });
  const chat = open();
  await chat.startWorkflow('Context from the user', 'https://github.com/acme/api/issues/42');
  const { id, brief } = chat.snapshot().workflow;
  assert.match(brief, /^Context from the user\n\nAdd a health endpoint/);
  await chat.approveStage(id, 0, 'REQ-1: a\nREQ-2: b');
  await chat.approveStage(id, 1, 'Design');
  await chat.submitPlan({ request: 'Build', summary: 'One', workflow: true, tasks: [{ role: 'Implement', brief: 'REQ-1: a' }] });
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  await settle(chat);
  await chat.approveStage(id, 4, 'no checks', undefined, { override: true });
  await chat.approveStage(id, 5, '## 1.0.0');
  assert.doesNotMatch(committed.at(-1), /Closes/);
  assert.deepEqual(comments, []);
  assert.equal(chat.snapshot().workflow.issueComments, undefined);

  const { releaseComment } = require('../dist/workflow.js');
  const text = releaseComment(chat.snapshot().workflow, [{ id: 'r', title: 't', status: 'done', costUsd: 0,
    steps: [{ role: 'Implement', brief: 'REQ-1: a', status: 'done' }], branches: [{ repo: '.', branch: 'xdev/squad/x', commit: 'abcdef1234567' }] }]);
  assert.match(text, /- Branch `xdev\/squad\/x` · abcdef1234/);
  assert.match(text, /- Requirements: 1 of 2 covered by finished tasks \(open: REQ-2\)/);
  assert.match(text, /- Verify approved without passing checks/);
});
