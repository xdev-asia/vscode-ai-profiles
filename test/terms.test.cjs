// Guardrails for Anthropic's terms: when pooling Claude Code accounts needs the user's word, and what they are told.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { claudeTerms, openAiTerms, poolTermsMessage, poolTermsWarning, transferTermsNote } = require('../dist/terms.js');

const profile = (provider, name, id, extra = {}) => ({ provider, name, configDir: `/s/${provider}/${id}`, ...extra });
const profiles = [
  profile('claude', 'alex', 'a1'), profile('claude', 'alex-work', 'a2'), profile('claude', 'old', 'a3', { disabled: true }), profile('codex', 'cx', 'c1')
];
const settings = (accountPool, onUsageLimit, poolAccounts = []) => ({ accountPool, onUsageLimit, poolAccounts });

test('nothing to ask when steps stay on their role\'s account, or fewer than two accounts of one CLI can take part', () => {
  assert.equal(poolTermsWarning(settings('role', 'stop'), profiles), undefined);
  assert.equal(poolTermsWarning(settings('roundRobin', 'stop'), [profiles[0], profiles[3]]), undefined, 'one Claude Code and one Codex account');
  assert.equal(poolTermsWarning(settings('quota', 'switch', ['claude:a1', 'codex:c1']), profiles), undefined, 'one named Claude Code account');
  assert.equal(poolTermsWarning(settings('roundRobin', 'stop', ['claude:a1', 'old']), profiles), undefined, 'a disabled account does not count');
});

test('a pool or a switch over two or more Claude Code accounts asks, and asks again only when something changes', () => {
  const warning = poolTermsWarning(settings('role', 'switch'), profiles);
  assert.deepEqual(warning.accounts, ['alex (Claude Code)', 'alex-work (Claude Code)']);
  assert.deepEqual(warning.modes, ['a step moves to another account at a usage limit (xdevAi.squad.onUsageLimit: switch)']);
  const named = poolTermsWarning(settings('quota', 'switch', ['claude:a1', 'alex-work']), profiles);
  assert.equal(named.modes.length, 2);
  assert.deepEqual(named.accounts, ['alex (Claude Code)', 'alex-work (Claude Code)']);
  assert.equal(poolTermsWarning(settings('role', 'switch'), [...profiles].reverse()).key, warning.key, 'order does not matter');
  assert.notEqual(named.key, warning.key);
  const renamed = profiles.map(item => item.name === 'alex' ? { ...item, name: 'alex-2' } : item);
  assert.equal(poolTermsWarning(settings('role', 'switch'), renamed).key, warning.key, 'a rename is the same account');
  assert.notEqual(poolTermsWarning(settings('role', 'switch'), [...profiles, profile('claude', 'kim', 'k1')]).key, warning.key);
});

test('the question quotes the terms and names what is allowed', () => {
  const { message, detail } = poolTermsMessage(poolTermsWarning(settings('roundRobin', 'stop'), profiles));
  assert.match(message, /between 2 Claude Code accounts/);
  assert.ok(!detail.includes('OpenAI'), 'only the terms of the CLIs that are pooled');
  assert.ok(detail.includes(claudeTerms.ordinaryUse) && detail.includes(claudeTerms.noSharing));
  assert.match(detail, /Accounts: alex \(Claude Code\), alex-work \(Claude Code\)\./);
  assert.match(detail, /Do not pool personal subscriptions to get more usage, or other people's accounts/);
  assert.match(detail, /code\.claude\.com\/docs\/en\/legal-and-compliance/);
  assert.match(transferTermsNote, /only your own accounts between your own machines/);
  assert.ok(transferTermsNote.includes(claudeTerms.noSharing) && transferTermsNote.includes(openAiTerms.noSharing));
});

test('the pool settings and the README point to the terms', () => {
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
  const properties = Object.assign({}, ...[].concat(manifest.contributes.configuration).map(section => section.properties));
  for (const key of ['xdevAi.squad.accountPool', 'xdevAi.squad.poolAccounts', 'xdevAi.squad.onUsageLimit']) {
    assert.match(properties[key].markdownDescription, /legal-and-compliance/, key);
  }
  const readme = readFileSync(join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(readme, /## Use AI accounts within their terms/);
  assert.ok(readme.includes(claudeTerms.legal) && readme.includes(claudeTerms.consumer));
});

test('Codex accounts count too: when named in a pool, or at a usage limit with no names', () => {
  const codex = [profile('codex', 'cx1', 'c1'), profile('codex', 'cx2', 'c2'), profile('claude', 'alex', 'a1')];
  assert.equal(poolTermsWarning(settings('roundRobin', 'stop'), codex), undefined, 'an unnamed pool has only Claude Code accounts');
  const pooled = poolTermsWarning(settings('roundRobin', 'stop', ['codex:c1', 'cx2']), codex);
  assert.deepEqual(pooled.providers, ['codex']);
  assert.deepEqual(pooled.accounts, ['cx1 (Codex)', 'cx2 (Codex)']);
  const switched = poolTermsWarning(settings('role', 'switch'), codex);
  assert.deepEqual(switched.providers, ['codex'], 'a step at its limit moves to another Codex account');
  const { message, detail } = poolTermsMessage(switched);
  assert.match(message, /between 2 Codex accounts/);
  assert.ok(detail.includes(openAiTerms.noSharing) && detail.includes(openAiTerms.terms));
  assert.match(detail, /OpenAI API keys or a ChatGPT Business or Enterprise plan/);
  assert.ok(!detail.includes('Anthropic'));
  const both = poolTermsMessage(poolTermsWarning(settings('role', 'switch'), [...codex, profile('claude', 'kim', 'k1')]));
  assert.match(both.message, /between 4 Claude Code and Codex accounts/);
  assert.ok(both.detail.includes('Anthropic') && both.detail.includes('OpenAI'));
});
