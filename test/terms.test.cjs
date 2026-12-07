// Guardrails for Anthropic's terms: when pooling Claude Code accounts needs the user's word, and what they are told.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { claudeTerms, poolTermsMessage, poolTermsWarning, transferTermsNote } = require('../dist/terms.js');

const profile = (provider, name, id, extra = {}) => ({ provider, name, configDir: `/s/${provider}/${id}`, ...extra });
const profiles = [
  profile('claude', 'alex', 'a1'), profile('claude', 'alex-work', 'a2'), profile('claude', 'old', 'a3', { disabled: true }), profile('codex', 'cx', 'c1')
];
const settings = (accountPool, onUsageLimit, poolAccounts = []) => ({ accountPool, onUsageLimit, poolAccounts });

test('nothing to ask when steps stay on their role\'s account, or fewer than two Claude Code accounts can take part', () => {
  assert.equal(poolTermsWarning(settings('role', 'stop'), profiles), undefined);
  assert.equal(poolTermsWarning(settings('roundRobin', 'stop'), [profiles[0], profiles[3]]), undefined, 'Codex accounts are not counted');
  assert.equal(poolTermsWarning(settings('quota', 'switch', ['claude:a1', 'codex:c1']), profiles), undefined, 'one named Claude Code account');
  assert.equal(poolTermsWarning(settings('roundRobin', 'stop', ['claude:a1', 'old']), profiles), undefined, 'a disabled account does not count');
});

test('a pool or a switch over two or more Claude Code accounts asks, and asks again only when something changes', () => {
  const warning = poolTermsWarning(settings('role', 'switch'), profiles);
  assert.deepEqual(warning.accounts, ['alex', 'alex-work']);
  assert.deepEqual(warning.modes, ['a step moves to another account at a usage limit (xdevAi.squad.onUsageLimit: switch)']);
  const named = poolTermsWarning(settings('quota', 'switch', ['claude:a1', 'alex-work']), profiles);
  assert.equal(named.modes.length, 2);
  assert.deepEqual(named.accounts, ['alex', 'alex-work']);
  assert.equal(poolTermsWarning(settings('role', 'switch'), [...profiles].reverse()).key, warning.key, 'order does not matter');
  assert.notEqual(named.key, warning.key);
  const renamed = profiles.map(item => item.name === 'alex' ? { ...item, name: 'alex-2' } : item);
  assert.equal(poolTermsWarning(settings('role', 'switch'), renamed).key, warning.key, 'a rename is the same account');
  assert.notEqual(poolTermsWarning(settings('role', 'switch'), [...profiles, profile('claude', 'kim', 'k1')]).key, warning.key);
});

test('the question quotes the terms and names what is allowed', () => {
  const { message, detail } = poolTermsMessage(poolTermsWarning(settings('roundRobin', 'stop'), profiles));
  assert.match(message, /between 2 Claude Code accounts/);
  assert.ok(detail.includes(claudeTerms.ordinaryUse) && detail.includes(claudeTerms.noSharing));
  assert.match(detail, /Accounts: alex, alex-work\./);
  assert.match(detail, /Do not pool personal Pro, Max, or Ultra subscriptions, or other people's accounts/);
  assert.match(detail, /code\.claude\.com\/docs\/en\/legal-and-compliance/);
  assert.match(transferTermsNote, /only your own accounts between your own machines/);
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
