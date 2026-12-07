// The @xdev chat participant's text: /start input, the /status summary, and Squad's replies as Markdown.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { escapeMarkdown, parseStart, planMarkdown, repliesMarkdown, statusMarkdown, xdevChatCommands } = require('../dist/xdev-chat.js');

test('/start reads an issue reference first, and anything else as a brief', () => {
  assert.deepEqual(parseStart('#12'), { issue: '#12', brief: '' });
  assert.deepEqual(parseStart('acme/trial#42 ship it first'), { issue: 'acme/trial#42', brief: 'ship it first' });
  assert.deepEqual(parseStart('https://github.com/acme/trial/issues/42'), { issue: 'https://github.com/acme/trial/issues/42', brief: '' });
  assert.deepEqual(parseStart('https://gitlab.com/group/sub/app/-/issues/7 '), { issue: 'https://gitlab.com/group/sub/app/-/issues/7', brief: '' });
  assert.deepEqual(parseStart('Add a health check endpoint'), { brief: 'Add a health check endpoint' });
  // A pull request or a number inside the brief is not an issue.
  assert.deepEqual(parseStart('https://github.com/acme/trial/pull/3'), { brief: 'https://github.com/acme/trial/pull/3' });
  assert.deepEqual(parseStart('Fix #12 later'), { brief: 'Fix #12 later' });
  assert.deepEqual(parseStart('  '), { brief: '' });
});

const step = (role, status, extra = {}) => ({ role, brief: `${role} brief`, profile: 'alex', kind: 'claude', accountId: 'claude:1', revision: 'r', status, ...extra });
const run = (id, steps) => ({ id, request: `Request ${id}`, prompt: '', time: 1, status: 'active', steps, costUsd: 0, sessions: [] });

test('/status shows the stage, the pending plan, the board counts, and what needs an answer', () => {
  const text = statusMarkdown({
    workflow: {
      id: 'w', brief: '', approved: ['a', 'b', 'c', 'd'], version: 2, draft: 'x',
      issue: { provider: 'github', host: 'github.com', repo: 'acme/trial', number: 42, url: '', title: 'Ship *it*' },
      checks: [{ ok: true }, { ok: false }]
    },
    plan: { id: 'p', parallel: true, jobs: [{ role: 'Implement', brief: 'Build it\nin detail', profile: 'alex' }] },
    busyRuns: [],
    runs: [run('r1', [step('Implement', 'done'), step('Review', 'pending')]), run('r2', [step('Implement', 'blocked', { question: 'Which file?' })])]
  });
  assert.match(text, /\*\*SDLC workflow\*\* · Verify \(Tests\), 4 of 6 stages approved · issue acme\/trial\\#42: Ship \\\*it\\\* · a draft is waiting for review · checks 1\/2 passed/);
  assert.match(text, /\*\*Plan waiting for approval\*\* \(tasks run in parallel\)\n\n1\. \*\*Implement\*\* · alex: Build it$/m);
  assert.match(text, /\*\*Squad board\*\* · Backlog 2 · Blocked 1 · Review 1/);
  assert.match(text, /- \*\*Implement\*\* on Request r2: asks “Which file\?”/);
});

test('/status without a workflow or tasks says how to begin', () => {
  const text = statusMarkdown({ busyRuns: [], runs: [] });
  assert.match(text, /No SDLC workflow is open/);
  assert.match(text, /No tasks yet/);
});

test('replies keep their Markdown, leave out the user\'s own message, and escape the profile', () => {
  assert.equal(repliesMarkdown([
    { author: 'You', text: 'hi' },
    { author: 'Lead', profile: 'alex_1', text: 'Plan:\n- **one**' },
    { author: 'Squad', text: 'Done.' }
  ]), '**Lead** · alex\\_1\n\nPlan:\n- **one**\n\n---\n\n**Squad**\n\nDone.');
  assert.equal(escapeMarkdown('[x](y)'), '\\[x\\]\\(y\\)');
  assert.match(planMarkdown({ id: 'p', jobs: [{ role: 'Tests', brief: 'Run *all*', profile: 'p' }] }), /Run \\\*all\\\*/);
});

test('package.json contributes the participant with every command it handles', () => {
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
  const participant = manifest.contributes.chatParticipants.find(item => item.id === 'xdev-ai.xdev');
  assert.equal(participant.name, 'xdev');
  assert.deepEqual(participant.commands.map(command => command.name), [...xdevChatCommands]);
  assert.ok(manifest.contributes.commands.some(command => command.command === 'xdevAi.squad.approvePlan'));
});
