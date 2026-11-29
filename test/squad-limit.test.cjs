// A usage limit moves a worker step to another account; Codex accounts in the pool; Codex tokens and transcripts.
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { formatTokens, SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { CodexOutcome, codexGitReadOnly } = require('../dist/squad-codex.js');
const { codexSessionFile, parseCodexTranscript, removeCodexSessions, transcriptMarkdown } = require('../dist/squad-transcript.js');
const { limitReached, parsePlanOutput, parseWorkerOutput } = require('../dist/squad-worker.js');

const uuid = index => `0000000${index}-0000-0000-0000-000000000000`;
const idOf = profile => `${profile.provider}:${profile.configDir.split(/[\\/]/).at(-1)}`;
const report = (output, extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, ...extra });
const done = (summary = 'Done', extra = {}) => report({ status: 'done', summary, files_changed: [], tests: '', memory: [] }, extra);
const claudeLimit = 'Claude Code stopped: You\'ve hit your session limit · resets 3pm (Asia/Saigon).';
const codexLimit = 'Codex stopped: You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), or try again at 3:14 PM.';

/**
 * A Squad with Lead and Implement seats and spare accounts of both CLIs. `respond` answers each worker request;
 * a plan request gets one Implement task unless `tasks` says otherwise.
 */
async function setup(options, respond, extra = {}) {
  const values = new Map();
  const storage = { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const seats = new SquadStore(storage);
  const profiles = extra.profiles ?? [
    { provider: 'claude', name: 'lead', configDir: `/profiles/claude/${uuid(0)}` },
    { provider: 'claude', name: 'main', configDir: `/profiles/claude/${uuid(1)}` },
    { provider: 'claude', name: 'spare', configDir: `/profiles/claude/${uuid(2)}` },
    { provider: 'codex', name: 'gpt', configDir: `/profiles/codex/${uuid(3)}` },
    { provider: 'claude', name: 'off', configDir: `/profiles/claude/${uuid(4)}`, disabled: true },
    { provider: 'gemini', name: 'gem', configDir: `/profiles/gemini/${uuid(5)}` }
  ];
  await seats.save('Lead', { account: idOf(profiles[0]), brief: '', status: 'Ready', blocker: '' });
  await seats.save('Implement', { account: idOf(profiles[1]), brief: '', status: 'Ready', blocker: '' });
  for (const [role, profile] of Object.entries(extra.seats ?? {})) await seats.save(role, { account: idOf(profile), brief: '', status: 'Ready', blocker: '' });
  const requests = [];
  const forgotten = [];
  const tree = { repo: '/repo', path: extra.treePath ?? '/trees/a', branch: 'xdev/squad/a', base: 'b' };
  const host = {
    profiles: async () => profiles, folder: () => '/repo',
    executable: async provider => `/bin/${provider}`,
    settings: () => ({ model: 'sonnet', codexModel: 'gpt-default', budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async request => {
      requests.push(request);
      if (request.mode === 'plan') return report({ reply: 'Go', ...(extra.plan ?? { tasks: [{ role: 'Implement', brief: 'Build it', model: 'haiku' }] }) });
      return respond(request, requests.filter(item => item.mode !== 'plan').length);
    },
    options: () => options,
    quota: extra.quota,
    forgetSessions: async (paths, sessions) => { forgotten.push({ paths, sessions }); },
    worktrees: { create: async () => tree, commit: async () => ({ commit: 'c1', stat: 'a.ts | 1 +', files: 1 }), remove: async () => undefined, changes: async () => extra.changes ?? [], changedFiles: async () => [], discard: async () => undefined },
    repositories: async () => ['.']
  };
  const chat = new SquadChat(storage, accounts, seats, () => {}, host);
  const settle = async () => {
    const end = Date.now() + 2_000;
    while (chat.snapshot().busy) {
      assert.ok(Date.now() < end, 'Chat did not settle');
      await tick();
    }
  };
  const start = async () => {
    await chat.send('Build a feature');
    await settle();
    await (await chat.approve(chat.snapshot().plan.id)).finished;
    return chat.snapshot().runs[0].id;
  };
  return { chat, accounts, host, profiles, requests, forgotten, start, settle, work: () => requests.filter(item => item.mode !== 'plan') };
}

test('a usage limit is told apart from the limits of one run and from other failures', () => {
  for (const message of [
    claudeLimit, codexLimit,
    'Claude Code stopped: You\'ve hit your limit · resets 5pm.',
    'Claude Code stopped: Claude AI usage limit reached|1764500000.',
    'Claude Code stopped: You\'re out of extra usage · resets 9pm.',
    'Claude Code stopped: You\'re out of usage credits. See Usage in Settings.',
    'Claude Code stopped: You\'ve reached your Fable limit for this week. Switch models.',
    'Claude Code stopped: API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}.',
    'Codex stopped: Quota exceeded. Check your plan and billing details.',
    'Codex stopped: exceeded retry limit, last status: 429 Too Many Requests',
    'Codex stopped: You hit your spend cap set by the owner of your workspace.',
    'Codex stopped: Your workspace is out of credits. Add credits to continue.'
  ]) {
    assert.equal(limitReached(new Error(message)), true, message);
    assert.equal(limitReached(message), true, message);
  }
  for (const message of [
    'The worker reached its budget limit. Raise xdevAi.squad.workerBudgetUsd or narrow the task.',
    'The worker reached its turn limit before finishing.',
    'Claude Code stopped: Context limit reached.',
    'Claude Code exited with code 1. Sign in to the terminal account again if its session expired.',
    'The worker did not finish within 20 minutes.',
    'The worker was stopped.',
    'Codex stopped: stream disconnected before completion'
  ]) assert.equal(limitReached(new Error(message)), false, message);
  assert.equal(limitReached(undefined), false);
});

test('without the setting a usage limit fails the step and says how to switch', async () => {
  const { chat, start, work } = await setup({}, () => { throw new Error(claudeLimit); });
  const runId = await start();
  const entries = await (await chat.runStep(runId)).finished;
  assert.equal(work().length, 1, 'no other account was tried');
  const [step] = chat.run(runId).steps;
  assert.deepEqual([step.status, step.profile, step.tookOver ?? null], ['failed', 'main', null]);
  assert.match(step.summary, /You've hit your session limit.*Set xdevAi\.squad\.onUsageLimit to "switch" to continue such a step under another account\.$/);
  assert.ok(entries.some(entry => /^Implement: Claude Code stopped: You've hit your session limit/.test(entry.text)));
  assert.equal(chat.snapshot().onLimit, 'stop');
});

test('with "switch" another account of the same CLI takes the step over and the run says so', async t => {
  const { chat, accounts, start, work, profiles } = await setup({ onLimit: 'switch' }, request => {
    if (request.profile.name === 'main') throw new Error(claudeLimit);
    return done(`Finished by ${request.profile.name}`, { session_id: `session-${request.profile.name}` });
  });
  const runId = await start();
  const entries = await (await chat.runStep(runId)).finished;
  // Not the disabled account, not Gemini, not Codex (not named), and Lead's account only after the others.
  assert.deepEqual(work().map(request => request.profile.name), ['main', 'spare']);
  const [first, second] = work().map(request => JSON.parse(request.prompt));
  assert.equal(first.taken_over, undefined);
  assert.match(second.taken_over, /had no usage left.*"git status" and "git diff" first/);
  assert.equal(second.task, 'Build it');
  assert.equal(work()[1].settings.model, 'haiku', 'the task keeps its model under the same CLI');

  const run = chat.run(runId);
  const [step] = run.steps;
  assert.deepEqual([step.status, step.profile, step.accountId, step.pooled, step.tookOver, step.attempts], ['done', 'spare', idOf(profiles[2]), true, ['main'], 1]);
  assert.deepEqual(run.sessions.map(session => [session.profile, session.sessionId]), [['spare', 'session-spare']]);
  assert.ok(entries.some(entry => entry.author === 'Squad' && entry.text === 'main reached its usage limit. Implement continues under spare (Claude Code).'));
  assert.match(entries.find(entry => entry.author === 'Implement').profile, /^spare · Claude Code/);
  assert.equal(chat.snapshot().onLimit, 'switch');

  // An MCP client sees which account took over from which.
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? { window: { showWarningMessage: async () => undefined } } : originalLoad.call(this, name, ...args);
  });
  const { xdevMcpTools } = require('../dist/mcp.js');
  const tools = xdevMcpTools(chat, accounts, { list: async () => profiles }, { level: () => 'off', squadLevel: () => 'run', confirm: async () => false });
  const status = JSON.parse(JSON.stringify(await tools.find(tool => tool.name === 'xdev_squad_status').run({}, new AbortController().signal)));
  assert.equal(status.onUsageLimit, 'switch');
  assert.deepEqual(status.runs[0].steps.map(item => [item.account, item.tookOverFrom]), [['spare', ['main']]]);
});

test('a resumed session is not carried to the account that takes over', async () => {
  let asked = false;
  const { chat, start, work } = await setup({ onLimit: 'switch' }, request => {
    if (!asked) {
      asked = true;
      return report({ status: 'blocked', summary: 'Which version?', question: 'v1 or v2?', files_changed: [], tests: '', memory: [] }, { session_id: 'session-main' });
    }
    if (request.profile.name === 'main') throw new Error(claudeLimit);
    return done('Used v2', { session_id: 'session-spare' });
  });
  const runId = await start();
  await (await chat.runStep(runId)).finished;
  await (await chat.runStep(runId, undefined, undefined, 'v2')).finished;
  // The answer goes into main's session, which is at its limit; main is asked afresh, then spare takes over.
  assert.deepEqual(work().map(request => [request.profile.name, request.resume ?? null]), [['main', null], ['main', 'session-main'], ['main', null], ['spare', null]]);
  const last = JSON.parse(work().at(-1).prompt);
  assert.deepEqual([last.your_question, last.answer], ['v1 or v2?', 'v2'], 'the account that takes over gets the question and its answer');
  const [step] = chat.run(runId).steps;
  assert.deepEqual([step.status, step.profile, step.resume ?? null], ['done', 'spare', null]);
});

test('named accounts take over across CLIs, the most quota first, and the step fails when none is left', async () => {
  const used = { spare: 80, lead: 10, gpt: 5 };
  const limited = new Set(['main']);
  const { chat, start, work, profiles } = await setup({ onLimit: 'switch', poolAccounts: ['lead', 'spare', 'gpt', 'off', 'gem'] }, request => {
    if (limited.has(request.profile.name)) throw new Error(request.profile.provider === 'codex' ? codexLimit : claudeLimit);
    return done(`Finished by ${request.profile.name}`);
  }, { quota: async profile => used[profile.name] });
  const runId = await start();

  // Claude Code accounts come before Codex, and Lead's account after the other one, whatever the quota says.
  limited.add('spare');
  limited.add('lead');
  let entries = await (await chat.runStep(runId)).finished;
  assert.deepEqual(work().map(request => request.profile.name), ['main', 'spare', 'lead', 'gpt']);
  const codex = work().at(-1);
  assert.deepEqual([codex.executable, codex.settings.codexModel, codex.settings.model], ['/bin/codex', 'gpt-default', 'sonnet'], 'a Claude Code model does not follow the step to Codex');
  assert.match(codex.system, /^You are a headless Codex worker/);
  assert.equal(JSON.parse(codex.prompt).allowed_commands, undefined);
  const [step] = chat.run(runId).steps;
  assert.deepEqual([step.status, step.profile, step.accountId, step.model ?? null, step.tookOver], ['done', 'gpt', idOf(profiles[3]), null, ['main', 'spare', 'lead']]);
  assert.ok(entries.some(entry => entry.text === 'lead reached its usage limit. Implement continues under gpt (Codex).'));

  // A second run: every account reached its limit a moment ago, so nobody is asked again but the step's own account.
  limited.add('gpt');
  const before = work().length;
  await chat.send('Another feature');
  await (async () => { while (chat.snapshot().busy) await tick(); })();
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const second = chat.snapshot().runs.find(run => run.id !== runId).id;
  entries = await (await chat.runStep(second)).finished;
  assert.deepEqual(work().slice(before).map(request => request.profile.name), ['main', 'gpt'], 'gpt had not reached its limit yet; the others had');
  const failed = chat.run(second).steps[0];
  assert.deepEqual([failed.status, failed.profile, failed.tookOver], ['failed', 'gpt', ['main']]);
  assert.match(failed.summary, /You’ve hit your usage limit.*No other account is free to take the step over \(xdevAi\.squad\.poolAccounts\)\.$/);
});

test('an account whose quota reads 100% is not asked, and the one with the most quota left is', async () => {
  const profiles = ['lead', 'main', 'full', 'busy', 'free'].map((name, index) => ({ provider: 'claude', name, configDir: `/profiles/claude/${uuid(index)}` }));
  const used = { full: 100, busy: 70, free: 20 };
  const { chat, start, work } = await setup({ onLimit: 'switch' }, request => {
    if (request.profile.name === 'main') throw new Error(claudeLimit);
    return done();
  }, { profiles, quota: async profile => used[profile.name] });
  await (await chat.runStep(await start())).finished;
  assert.deepEqual(work().map(request => request.profile.name), ['main', 'free']);
});

test('a Codex account named in the pool takes tasks, without a Claude Code model', async () => {
  const { chat, requests, settle } = await setup({ accountPool: 'roundRobin', poolAccounts: ['gpt', 'spare'] }, () => done(), {
    plan: { parallel: true, tasks: [{ role: 'Implement', brief: 'One', model: 'haiku' }, { role: 'Implement', brief: 'Two', model: 'haiku' }, { role: 'Implement', brief: 'Three', model: 'gpt-6.2-sol' }] }
  });
  await chat.send('Three things');
  await settle();
  assert.match(requests[0].system, /Implement \(Claude Code worker:.*The account pool may give a task to a Codex worker instead/s);
  // Claude Code accounts come first in the pool; the model Lead chose stays with them only.
  assert.deepEqual(chat.snapshot().plan.jobs.map(job => [job.profile, job.cli ?? 'claude', job.model ?? null]),
    [['spare', 'claude', 'haiku'], ['gpt', 'codex', null], ['spare', 'claude', 'gpt-6.2-sol']]);

  // Without names the pool is every Claude Code account, as before: Codex is never added on its own.
  const plain = await setup({ accountPool: 'roundRobin' }, () => done(), { plan: { parallel: true, tasks: [1, 2, 3, 4].map(n => ({ role: 'Implement', brief: `Task ${n}` })) } });
  await plain.chat.send('Four things');
  await plain.settle();
  assert.deepEqual(plain.chat.snapshot().plan.jobs.map(job => job.profile), ['main', 'spare', 'lead', 'main'], 'every Claude Code account in turn, Lead\'s last, and no Codex account');
  assert.doesNotMatch(plain.requests[0].system, /The account pool may give a task to a Codex worker/);
});

const rollout = cwd => [
  { timestamp: '2026-11-28T10:11:46.039Z', type: 'session_meta', payload: { id: 'thread-9', cwd, base_instructions: { text: 'You are Codex' } } },
  { timestamp: '2026-11-28T10:11:47.728Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are a headless Codex worker' }] } },
  { timestamp: '2026-11-28T10:11:47.729Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>secret layout</environment_context>' }] } },
  { timestamp: '2026-11-28T10:11:47.753Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '{"task":"Fix sum"}' }] } } },
  { timestamp: '2026-11-28T10:11:50.203Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'I will check the sum function.' }], phase: 'commentary' } } },
  { timestamp: '2026-11-28T10:11:50.208Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I will check the sum function.' }] } },
  { timestamp: '2026-11-28T10:11:51.596Z', type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: 'tools.exec_command({cmd:"node test.js"})' } },
  { timestamp: '2026-11-28T10:11:52.228Z', type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'CommandExecution', command: ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-Command', 'Get-Content   src/sum.js'], status: 'completed', aggregated_output: 'return a - b;\n', exit_code: 0
  } } },
  { timestamp: '2026-11-28T10:11:52.389Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['/bin/bash', '-lc', 'node test.js'], status: 'failed', aggregated_output: '', exit_code: 1 } } },
  { timestamp: '2026-11-28T10:11:52.400Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: 'curl example.com', status: 'declined', aggregated_output: '' } } },
  { timestamp: '2026-11-28T10:11:52.401Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 22136 } }, rate_limits: { primary: { used_percent: 3 } } } },
  { timestamp: '2026-11-28T10:11:58.907Z', type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'FileChange', changes: { [join(cwd, 'src', 'sum.js')]: { type: 'update', unified_diff: '@@' }, [join(cwd, 'README.md')]: { type: 'update' } }, status: 'completed', stdout: 'Success.'
  } } },
  { timestamp: '2026-11-28T10:12:05.600Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: '{"status":"done","summary":"Fixed sum."}' }] } } },
  { timestamp: '2026-11-28T10:12:05.648Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '{"status":"done"}' } }
].map(entry => JSON.stringify(entry)).join('\n') + '\nnot json\n';

test('a Codex session file reads as a transcript, is found by its id, and is deleted with its run', async t => {
  const cwd = join(tmpdir(), 'tree');
  const items = parseCodexTranscript(rollout(cwd), cwd);
  assert.deepEqual(items.map(item => [item.kind, item.text]), [
    ['prompt', '{"task":"Fix sum"}'],
    ['text', 'I will check the sum function.'],
    ['tool', 'run: Get-Content src/sum.js'], ['result', 'return a - b;'],
    ['tool', 'run: node test.js'], ['error', 'Exit code 1'],
    ['tool', 'run: curl example.com'], ['error', 'The sandbox refused this command.'],
    ['tool', 'edit: src/sum.js'], ['tool', 'edit: README.md'],
    ['text', '{"status":"done","summary":"Fixed sum."}']
  ]);
  assert.equal(items[0].time, Date.parse('2026-11-28T10:11:47.753Z'));
  const markdown = transcriptMarkdown('Implement · gpt', items);
  assert.doesNotMatch(markdown, /secret layout|You are Codex|headless Codex worker|token/);
  assert.match(markdown, /- `run: node test\.js`/);

  // On disk: sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl in the account's folder.
  const account = await mkdtemp(join(tmpdir(), 'xdev-codex-account-'));
  t.after(() => rm(account, { recursive: true, force: true }));
  const day = join(account, 'sessions', '2026', '11', '28');
  await mkdir(day, { recursive: true });
  await mkdir(join(account, 'sessions', '2026', '10', '02'), { recursive: true });
  const file = join(day, 'rollout-2026-11-28T17-11-43-thread-9.jsonl');
  const other = join(account, 'sessions', '2026', '10', '02', 'rollout-2026-10-02T09-00-00-thread-1.jsonl');
  const similar = join(day, 'rollout-2026-11-28T18-00-00-other-thread-99.jsonl');
  await writeFile(file, rollout(cwd));
  await writeFile(other, '{}\n');
  await writeFile(similar, '{}\n');
  await writeFile(join(account, 'auth.json'), '{"token":"secret"}');
  assert.equal(await codexSessionFile(account, 'thread-9'), file);
  assert.equal(await codexSessionFile(account, 'thread-1'), other);
  assert.equal(await codexSessionFile(account, 'thread-2'), undefined);
  assert.equal(await codexSessionFile(account, '../auth'), undefined, 'an id is never a path');
  assert.equal(await codexSessionFile(join(account, 'missing'), 'thread-9'), undefined);

  // Through the Squad: a Codex step's session opens as a transcript, and removing the run names its sessions.
  const profiles = [
    { provider: 'claude', name: 'lead', configDir: join(account, '..', 'no-claude-lead') },
    { provider: 'codex', name: 'gpt', configDir: account }
  ];
  const { chat, start, forgotten } = await setup({}, () => done('Fixed sum.', { session_id: 'thread-9', total_cost_usd: 0, tokens: 90_076 }), { profiles, treePath: cwd });
  const runId = await start();
  await (await chat.runStep(runId)).finished;
  const shown = await chat.transcript(runId);
  assert.deepEqual([shown.session.sessionId, shown.items.length, shown.items[2].text], ['thread-9', 11, 'run: Get-Content src/sum.js']);

  // Tokens stand where a cost would: on the step, on the run, and beside the account in chat.
  const run = chat.run(runId);
  assert.deepEqual([run.tokens, run.steps[0].tokens, run.costUsd], [90_076, 90_076, 0]);
  assert.match(chat.snapshot().entries.find(entry => entry.author === 'Implement').profile, /^gpt · Codex · 90\.1k tokens$/);
  // The run closed itself after its only step.
  assert.ok(chat.snapshot().entries.some(entry => entry.author === 'Squad' && /· 90\.1k tokens\./.test(entry.text)));

  await chat.removeRun(runId);
  assert.deepEqual(forgotten.map(item => [item.paths, item.sessions.map(session => [session.profileId, session.sessionId])]), [[[cwd], [[idOf(profiles[1]), 'thread-9']]]]);
  await removeCodexSessions(account, ['thread-9', 'thread-9', 'gone', '../auth']);
  assert.deepEqual([existsSync(file), existsSync(other), existsSync(similar), existsSync(join(account, 'auth.json'))], [false, true, true, true], 'only that session\'s file is deleted');
  await assert.rejects(chat.transcript(runId), /no longer available/);
});

test('Codex reports the tokens of its session so far, and a resumed session counts only what it added', async () => {
  const outcome = new CodexOutcome();
  const answer = { status: 'done', summary: 'ok', question: null, files_changed: [], tests: '', memory: [], artifacts: null };
  for (const event of [
    { type: 'thread.started', thread_id: 't' },
    { type: 'turn.completed', usage: { input_tokens: 22_136, cached_input_tokens: 21_888, output_tokens: 105 } },
    { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } },
    { type: 'turn.completed', usage: { input_tokens: 44_546, cached_input_tokens: 21_888, output_tokens: 176, reasoning_output_tokens: 7 } },
    { type: 'turn.completed', usage: { input_tokens: 'many', output_tokens: -5 } },
    { type: 'turn.completed' }
  ]) outcome.read(event);
  assert.equal(parseWorkerOutput(outcome.result()).tokens, 44_722, 'the last total, not the sum of totals');
  assert.equal(parseWorkerOutput(done()).tokens, 0, 'Claude Code reports a cost instead');
  assert.equal(parsePlanOutput(report({ reply: 'Plan', tasks: [] }, { tokens: 1_234.4 })).tokens, 1_234);
  assert.deepEqual([0, -1, 950, 1_000, 12_345, 99_949, 99_950, 250_000, 999_499, 999_500, 1_234_567].map(formatTokens),
    ['', '', '950 tokens', '1.0k tokens', '12.3k tokens', '99.9k tokens', '100k tokens', '250k tokens', '999k tokens', '1.0M tokens', '1.2M tokens']);

  // A blocked Codex step is answered in its session: the session's total grows from 104,309 to 147,194.
  const profiles = [
    { provider: 'claude', name: 'lead', configDir: `/profiles/claude/${uuid(0)}` },
    { provider: 'codex', name: 'gpt', configDir: `/profiles/codex/${uuid(1)}` }
  ];
  const { chat, start, work } = await setup({}, (request, count) => count === 1
    ? report({ status: 'blocked', summary: 'Which owner?', question: 'Which owner?', files_changed: [], tests: '', memory: [] }, { session_id: 'thread-1', total_cost_usd: 0, tokens: 104_309 })
    : done('Added the owner.', { session_id: 'thread-1', total_cost_usd: 0, tokens: 147_194 }), { profiles });
  const runId = await start();
  await (await chat.runStep(runId)).finished;
  await (await chat.runStep(runId, undefined, undefined, 'team-a')).finished;
  assert.deepEqual(work().map(request => request.resume ?? null), [null, 'thread-1']);
  const run = chat.run(runId);
  assert.deepEqual([run.steps[0].tokens, run.tokens], [147_194, 147_194], 'not 104,309 + 147,194');
  assert.deepEqual(run.sessions.map(session => session.tokens), [104_309, 147_194]);
  assert.deepEqual(chat.snapshot().entries.filter(entry => entry.author === 'Implement').map(entry => entry.profile), ['gpt · Codex · 104k tokens', 'gpt · Codex · 42.9k tokens']);
});

test('a Codex reviewer gets the measured changes where git cannot diff in its sandbox', async () => {
  const profiles = [
    { provider: 'claude', name: 'lead', configDir: `/profiles/claude/${uuid(0)}` },
    { provider: 'claude', name: 'main', configDir: `/profiles/claude/${uuid(1)}` },
    { provider: 'codex', name: 'gpt', configDir: `/profiles/codex/${uuid(2)}` }
  ];
  const patch = { path: 'src/sum.js', status: 'modified', added: 1, removed: 1, binary: false, patch: '@@ -2 +2 @@\n-  return a - b;\n+  return a + b;' };
  const { chat, start, work } = await setup({}, () => done(), {
    profiles, seats: { Review: profiles[2] }, changes: [patch],
    plan: { tasks: [{ role: 'Implement', brief: 'Fix sum' }, { role: 'Review', brief: 'Review the fix' }] }
  });
  const runId = await start();
  await (await chat.runStep(runId)).finished;
  await (await chat.runStep(runId)).finished;
  const [implement, review] = work();
  assert.deepEqual([implement.profile.name, review.profile.name, review.role], ['main', 'gpt', 'Review']);
  // A Claude Code worker, and a Codex worker that may write, run git as usual.
  assert.equal(JSON.parse(implement.prompt).changes, undefined);
  assert.doesNotMatch(implement.system, /must be run in a work tree/);
  const prompt = JSON.parse(review.prompt);
  if (codexGitReadOnly()) {
    assert.deepEqual(prompt.changes, { files: [patch], truncated: false });
    assert.match(review.system, /"git status" and "git diff" fail with "this operation must be run in a work tree"\. That is expected.*"changes" holds the uncommitted changes of this worktree as measured with git\. Reply/s);
  } else {
    assert.equal(prompt.changes, undefined);
    assert.doesNotMatch(review.system, /must be run in a work tree/);
  }
  assert.deepEqual([codexGitReadOnly('win32'), codexGitReadOnly('linux'), codexGitReadOnly('darwin')], [true, false, false]);
});
