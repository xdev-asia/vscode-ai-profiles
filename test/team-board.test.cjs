// The shared team board: what a member publishes, what is read back from teammates, and how requests are checked.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  checkTeamAction, draftHash, memberId, parseTeamAction, parseTeamDoc, pendingTeamActions, teamAction, teamBoard,
  teamCardRequest, teamDoc, teamDocKey, teamPaths
} = require('../dist/team-board.js');

const step = (role, status, extra = {}) => ({ role, brief: `${role} brief\nsecret detail`, profile: 'alex', kind: 'claude', accountId: 'claude:1', revision: 'r', status, ...extra });
const run = (id, steps, extra = {}) => ({ id, request: `Request ${id}`, prompt: 'the whole prompt', time: 1, status: 'active', steps, costUsd: 0, sessions: [], ...extra });
const alex = { id: memberId('Alex@Example.com '), name: 'Alex' };
const kim = { id: memberId('kim@example.com'), name: 'Kim' };
const source = () => ({
  runs: [
    run('r1', [step('Implement', 'done'), step('Review', 'blocked', { question: 'Which file?' })]),
    run('r2', [step('Implement', 'pending')], { combinedInto: 'r3' })
  ],
  plan: { id: 'p1', jobs: [{ role: 'Tests', brief: 'Write tests\nin detail', profile: 'alex' }] },
  busyRuns: [],
  workflow: { id: 'w1', brief: '', approved: ['req'], version: 2, draft: 'Design text', issue: { repo: 'acme/app', number: 7, title: 'Health check' } }
});

test('a member id hashes the email, so the address is not published', () => {
  assert.match(alex.id, /^[0-9a-f]{12}$/);
  assert.equal(alex.id, memberId('alex@example.com'));
  assert.notEqual(alex.id, kim.id);
});

test('the published board keeps first lines and statuses only: no prompts, profiles, or accounts', () => {
  const doc = teamDoc(source(), alex, [], 5);
  const text = JSON.stringify(doc);
  for (const secret of ['the whole prompt', 'secret detail', 'claude:1', '"profile"', 'in detail']) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(doc.runs.map(item => item.id), ['r1'], 'a run merged into another is left out');
  assert.deepEqual(doc.runs[0].steps[1], { role: 'Review', brief: 'Review brief', status: 'blocked', question: 'Which file?' });
  assert.deepEqual(doc.plan, { id: 'p1', tasks: [{ role: 'Tests', brief: 'Write tests' }] });
  assert.deepEqual(doc.workflow, { id: 'w1', stage: 'Design', step: 1, stages: 6, issue: 'acme/app#7: Health check', draft: 'Design text', draftHash: draftHash('Design text') });
  assert.equal(teamDocKey(doc), teamDocKey(teamDoc(source(), alex, [], 9)), 'only the time differs');
});

test('a teammate\'s board is parsed strictly: wrong ids, unknown statuses, and oversized text are dropped', () => {
  const doc = teamDoc(source(), alex, [{ id: 'a1', result: 'applied', at: 3 }], 5);
  assert.deepEqual(parseTeamDoc(JSON.stringify(doc), alex.id), doc);
  assert.equal(parseTeamDoc(JSON.stringify(doc), kim.id), undefined, 'the file name must match the member');
  assert.equal(parseTeamDoc('{not json', alex.id), undefined);
  assert.equal(parseTeamDoc(JSON.stringify({ ...doc, format: 2 }), alex.id), undefined);
  const hostile = parseTeamDoc(JSON.stringify({
    ...doc,
    member: { id: alex.id, name: 'x'.repeat(500) },
    runs: [{ id: '../../etc', status: 'active', steps: [] }, { id: 'ok', status: 'active', steps: [{ role: 'Review', status: 'hacked' }, { role: '<b>Tests</b>', status: 'pending', brief: 'y'.repeat(5000) }] }],
    handled: [{ id: 'h', result: 'whatever' }]
  }), alex.id);
  assert.equal(hostile.member.name.length, 80);
  assert.deepEqual(hostile.runs.map(item => item.id), ['ok']);
  assert.deepEqual(hostile.runs[0].steps.map(item => [item.role, item.status, item.brief.length]), [['<b>Tests</b>', 'pending', 200]]);
  assert.deepEqual(hostile.handled, []);
});

test('requests are parsed only when the path, owner, and sender agree', () => {
  const action = teamAction({ kind: 'approvePlan', planId: 'p1' }, alex.id, kim, 10);
  const raw = JSON.stringify(action);
  assert.deepEqual(parseTeamAction(raw, alex.id, action.id), action);
  assert.equal(parseTeamAction(raw, kim.id, action.id), undefined, 'another owner');
  assert.equal(parseTeamAction(raw, alex.id, 'other'), undefined, 'another file');
  assert.equal(parseTeamAction(JSON.stringify({ ...action, by: alex }), alex.id, action.id), undefined, 'a request to oneself');
  assert.equal(parseTeamAction(JSON.stringify({ ...action, kind: 'removeRun' }), alex.id, action.id), undefined, 'an unknown request');
  const answer = teamAction({ kind: 'answer', runId: 'r1', step: 1, answer: '  src/app.ts  ' }, alex.id, kim, 11);
  assert.equal(answer.answer, 'src/app.ts');
  assert.equal(parseTeamAction(JSON.stringify({ ...answer, answer: 'z'.repeat(2001) }), alex.id, answer.id), undefined);
  assert.throws(() => teamAction({ kind: 'answer', runId: 'r1', step: 1, answer: ' ' }, alex.id, kim));
  assert.deepEqual(teamPaths.actionOf(teamPaths.action(alex.id, answer.id)), { owner: alex.id, id: answer.id });
  assert.equal(teamPaths.memberOf(teamPaths.member(kim.id)), kim.id);
  assert.equal(teamPaths.memberOf('members/../x.json'), undefined);
});

test('the owner checks each request against its current board', () => {
  const now = source();
  assert.equal(checkTeamAction(teamAction({ kind: 'approvePlan', planId: 'p1' }, alex.id, kim), now).ok, true);
  assert.deepEqual(checkTeamAction(teamAction({ kind: 'approvePlan', planId: 'old' }, alex.id, kim), now), { ok: false, reason: 'The plan is no longer waiting for approval.' });
  const stage = { kind: 'approveStage', workflowId: 'w1', step: 1, draftHash: draftHash('Design text') };
  assert.match(checkTeamAction(teamAction(stage, alex.id, kim), now).summary, /Kim approves Design/);
  assert.match(checkTeamAction(teamAction({ ...stage, draftHash: draftHash('older') }, alex.id, kim), now).reason, /draft has changed/);
  assert.match(checkTeamAction(teamAction({ ...stage, step: 0 }, alex.id, kim), now).reason, /moved on/);
  const answer = teamAction({ kind: 'answer', runId: 'r1', step: 1, answer: 'src/app.ts' }, alex.id, kim);
  assert.match(checkTeamAction(answer, now).summary, /Kim answers Review .*“src\/app\.ts”/);
  assert.match(checkTeamAction(answer, { ...now, busyRuns: ['r1'] }).reason, /working/);
  assert.match(checkTeamAction({ ...answer, step: 0 }, now).reason, /no longer waits/);
  const handled = [{ id: answer.id, result: 'applied', at: 1 }];
  assert.deepEqual(pendingTeamActions([answer], handled), []);
});

test('teammates\' cards sit in the same columns; only a plan and a question can be moved, and only to Running', () => {
  const docs = [teamDoc(source(), alex, [], 5), teamDoc({ runs: [], busyRuns: [] }, kim, [], 5)];
  const sent = [teamAction({ kind: 'approvePlan', planId: 'p1' }, alex.id, kim)];
  const board = teamBoard(docs, kim.id, sent);
  assert.deepEqual(board.members.map(item => [item.name, item.requested]), [['Alex', 1]], 'my own board is not repeated');
  const cards = Object.fromEntries(board.columns.map(column => [column.id, column.cards.map(card => `${card.role}:${card.request ?? '-'}`)]));
  assert.deepEqual(cards, { backlog: ['Tests:approvePlan'], running: [], blocked: ['Review:answer'], review: ['Implement:-'], done: [] });
  const question = board.columns.find(column => column.id === 'blocked').cards[0];
  assert.deepEqual(teamCardRequest(docs, question.id, 'src/app.ts'), { owner: alex.id, request: { kind: 'answer', runId: 'r1', step: 1, answer: 'src/app.ts' } });
  assert.match(teamCardRequest(docs, question.id, '').error, /answer/);
  assert.match(teamCardRequest(docs, `team:${alex.id}:step:r1:0`).error, /Only Alex/);
  assert.deepEqual(teamCardRequest(docs, `team:${alex.id}:plan:p1:0`), { owner: alex.id, request: { kind: 'approvePlan', planId: 'p1' } });
  assert.match(teamCardRequest(docs, 'team:zzz').error, /changed/);
});
