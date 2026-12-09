// "Start Remote SDLC Review": the CLI check, the session name, the MCP changes, the permission rules that must stop the
// launch, and the instructions that leave every approval to the reviewer.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  allowsApproval, approvalTools, checkClaudeSettings, cliSupport, firstPrompt, launchArguments, mcpChanges, mcpChangeValue, readRemoteReviews,
  resumeArguments, reviewerPrompt, sessionName
} = require('../dist/remote-review.js');

const help = (modes) => `Usage: claude [options] [command] [prompt]
  --remote-control [name]               Start an interactive session with Remote
                                        Control enabled (optionally named)
  --permission-mode <mode>              Permission mode to use for the session
                                        (choices: ${modes})`;

test('the CLI must offer Remote Control and a permission mode that asks', () => {
  assert.deepEqual(cliSupport(help('"acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"')), { remoteControl: true, askMode: 'manual', bypassMode: 'bypassPermissions' });
  assert.equal(cliSupport(help('"acceptEdits", "bypassPermissions", "default", "plan"')).askMode, 'default', 'older CLIs call it default');
  assert.equal(cliSupport(help('"acceptEdits", "bypassPermissions", "dontAsk"')).askMode, undefined, 'no mode that asks');
  assert.equal(cliSupport('Usage: claude\n  --permission-mode <mode>  Permission mode').askMode, 'default');
  assert.equal(cliSupport('Usage: claude [options]\n  -p, --print').remoteControl, false);
  assert.equal(cliSupport('').askMode, undefined);
});

test('the session name is one short line with the project in it', () => {
  assert.equal(sessionName('shop-api'), 'SDLC · shop-api');
  assert.equal(sessionName('a\nb\t c\u0007'), 'SDLC · a b c');
  assert.equal(sessionName('  '), 'SDLC · project');
  assert.ok(sessionName('x'.repeat(200)).length <= 57);
});

test('MCP changes: Squad runs, confirmations go to the client, the server starts by itself on a fixed port', () => {
  const changes = mcpChanges({ level: 'off', squadLevel: 'read', confirmIn: 'vscode', autoStart: false, port: 0 });
  assert.deepEqual(changes.map(change => change.key), ['squadControl', 'confirmIn', 'accountControl', 'autoStart', 'port']);
  assert.deepEqual(changes.map(change => mcpChangeValue(change, 7788)), ['run', 'client', 'read', true, 7788]);
  assert.deepEqual(mcpChanges({ level: 'manage', squadLevel: 'run', confirmIn: 'client', autoStart: true, port: 7790 }), [], 'manage is kept');
  assert.deepEqual(mcpChanges({ level: 'read', squadLevel: 'run', confirmIn: 'client', autoStart: true, port: 7790 }), []);
});

test('rules that approve xDev AI requests without asking are found, other rules are not', () => {
  for (const rule of ['mcp__xdev_ai', 'mcp__xdev_ai__*', 'mcp__xdev_ai__xdev_confirm', 'mcp__xdev_ai__xdev_squad_approve_plan', 'mcp__*', 'mcp__xdev_ai__xdev_squad_*', ' mcp__xdev_ai ']) {
    assert.ok(allowsApproval(rule), rule);
  }
  for (const rule of ['mcp__xdev_ai__xdev_squad_status', 'mcp__xdev_ai__xdev_accounts_list', 'Bash(npm test)', 'mcp__docs', 'mcp__xdev_ai__xdev_squad_st*', 'Read(**)']) {
    assert.ok(!allowsApproval(rule), rule);
  }
  assert.ok(approvalTools.every(tool => tool.startsWith('xdev_')), 'the names the server really offers');
});

test('settings files: approving rules stop the launch, skipping modes and hooks are reported, bad JSON is reported', () => {
  assert.equal(checkClaudeSettings(undefined), undefined);
  assert.equal(checkClaudeSettings(''), undefined);
  assert.equal(checkClaudeSettings(JSON.stringify({ permissions: { allow: ['Bash(git status)'] }, hooks: { PreToolUse: [{ matcher: 'Bash' }] } })), undefined);
  assert.deepEqual(checkClaudeSettings(JSON.stringify({ permissions: { allow: ['mcp__xdev_ai', 'Bash(ls)', 3] } })), { allowRules: ['mcp__xdev_ai'], skipsPrompts: undefined, hooks: 0 });
  assert.equal(checkClaudeSettings(JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } })).skipsPrompts, 'bypassPermissions');
  assert.equal(checkClaudeSettings(JSON.stringify({ permissions: { defaultMode: 'plan' } })), undefined);
  assert.equal(checkClaudeSettings(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'mcp__xdev_ai__.*' }, { matcher: '' }, { matcher: 'Bash' }, { matcher: '(' }] } })).hooks, 2);
  assert.deepEqual(checkClaudeSettings('{ "permissions": '), { allowRules: [], hooks: 0, unreadable: true });
  assert.equal(checkClaudeSettings('[]'), undefined);
});

test('the lead is told to ask the reviewer before every approval and never to bypass', () => {
  const prompt = reviewerPrompt('shop-api');
  assert.ok(!prompt.includes('\n'), 'one line, so it passes through PowerShell and cmd intact');
  assert.ok(!prompt.includes('"'), 'no straight double quotes');
  assert.match(prompt, /shop-api/);
  for (const tool of approvalTools) assert.ok(prompt.includes(tool), tool);
  assert.match(prompt, /only after the reviewer said yes to that exact request/);
  assert.match(prompt, /never ask them to turn on bypass permissions/);
  assert.match(prompt, /xdev_skills_list/);
  assert.match(prompt, /plan the spec first, and plan the code only after the reviewer approved the spec/);
  const args = launchArguments('SDLC · shop-api', 'manual', 'shop-api');
  assert.deepEqual(args.slice(0, 5), ['--remote-control', 'SDLC · shop-api', '--permission-mode', 'manual', '--append-system-prompt']);
  assert.equal(args[5], prompt);
  assert.equal(args.at(-1), firstPrompt);
  assert.match(firstPrompt, /xdev_squad_status/);
  assert.ok(!args.some(arg => /dangerously|bypassPermissions/.test(arg)));
});

test('the command is contributed with the other workspace commands', () => {
  const manifest = require('../package.json');
  assert.ok(manifest.contributes.commands.some(command => command.command === 'xdevAi.startRemoteReview'));
  assert.ok(manifest.contributes.menus['view/title'].some(item => item.command === 'xdevAi.startRemoteReview'));
});

test('a bypass session needs the CLI’s bypassPermissions mode', () => {
  const { cliSupport: support } = require('../dist/remote-review.js');
  assert.equal(support(help('"acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"')).bypassMode, 'bypassPermissions');
  assert.equal(support(help('"acceptEdits", "manual", "plan"')).bypassMode, undefined);
  assert.equal(support('').bypassMode, undefined);
});

test('a bypass session still asks before every approval through ask rules, which bypassPermissions keeps', () => {
  const { approvalAskSettings } = require('../dist/remote-review.js');
  const settings = approvalAskSettings();
  assert.deepEqual(settings.permissions.ask, approvalTools.map(tool => `mcp__xdev_ai__${tool}`));
  assert.equal(Object.keys(settings.permissions).length, 1, 'no allow rules: they would do nothing in bypass mode');
});

test('the bypass lead skips prompts only for its own work and still asks the reviewer before approvals', () => {
  const prompt = reviewerPrompt('shop-api', true);
  assert.ok(!prompt.includes('\n') && !prompt.includes('"'));
  for (const tool of approvalTools) assert.ok(prompt.includes(tool), tool);
  assert.match(prompt, /only after the reviewer said yes to that exact request/);
  assert.match(prompt, /bypass permissions/i);
  assert.doesNotMatch(prompt, /never ask them to turn on bypass permissions/);
  const args = launchArguments('SDLC · shop-api', 'bypassPermissions', 'shop-api', true);
  assert.deepEqual(args.slice(0, 4), ['--remote-control', 'SDLC · shop-api', '--permission-mode', 'bypassPermissions']);
  assert.equal(args[5], prompt);
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});

test('a review starts under a session id and can read the other workspace folders', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const args = launchArguments('SDLC · shop-api', 'manual', 'shop-api', false, { sessionId: id, addDirs: ['/w/web', '/w/docs'] });
  assert.deepEqual(args.slice(0, 10), ['--add-dir', '/w/web', '--add-dir', '/w/docs', '--session-id', id, '--remote-control', 'SDLC · shop-api', '--permission-mode', 'manual']);
  assert.equal(args.at(-1), firstPrompt, 'the first prompt stays the only positional argument, after an option that takes one value');
  assert.equal(args.at(-3), '--append-system-prompt');
  assert.throws(() => launchArguments('n', 'manual', 'p', false, { sessionId: 'not-a-uuid' }), /session id/);
});

test('continuing a review resumes its conversation with Remote Control and sends no first prompt', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const args = resumeArguments('SDLC · shop-api', 'manual', 'shop-api', false, { sessionId: id, addDirs: ['/w/web'] });
  assert.deepEqual(args.slice(0, 8), ['--add-dir', '/w/web', '--resume', id, '--remote-control', 'SDLC · shop-api', '--permission-mode', 'manual']);
  assert.deepEqual(args.slice(8), ['--append-system-prompt', reviewerPrompt('shop-api')]);
  assert.ok(!args.includes(firstPrompt));
  assert.ok(!args.includes('--session-id'));
  assert.equal(resumeArguments('n', 'bypassPermissions', 'p', true, { sessionId: id }).at(-1), reviewerPrompt('p', true));
  assert.throws(() => resumeArguments('n', 'manual', 'p', false, { sessionId: '../x' }), /session id/);
});

test('remembered reviews are read strictly, newest last, and never more than five', () => {
  const id = n => `11111111-2222-4333-8444-55555555555${n}`;
  const cwd = process.platform === 'win32' ? 'C:\\w\\shop' : '/w/shop';
  const good = { sessionId: id(1), profileId: 'claude:3092df73-81d7-4f75-a7d8-cdc3a68d2d04', cwd, bypass: true, name: 'SDLC · shop' };
  assert.deepEqual(readRemoteReviews([good]), [good]);
  assert.deepEqual(readRemoteReviews([{ ...good, bypass: 'yes' }])[0].bypass, false, 'only true is a bypass session');
  assert.deepEqual(readRemoteReviews('x'), []);
  assert.deepEqual(readRemoteReviews([
    null, { ...good, sessionId: 'x' }, { ...good, profileId: 'codex:3092df73-81d7-4f75-a7d8-cdc3a68d2d04' }, { ...good, cwd: 'relative/path' },
    { ...good, name: '' }, { ...good, name: 'a\nb' }, { ...good, name: 'x'.repeat(81) }, good, good
  ]), [good], 'bad records and duplicates are dropped');
  const many = Array.from({ length: 7 }, (_, n) => ({ ...good, sessionId: id(n) }));
  assert.deepEqual(readRemoteReviews(many).map(record => record.sessionId), many.slice(-5).map(record => record.sessionId));
});

test('the bypass command is contributed next to the review command', () => {
  const manifest = require('../package.json');
  assert.ok(manifest.contributes.commands.some(command => command.command === 'xdevAi.startRemoteReviewBypass'));
  assert.ok(manifest.contributes.menus['view/title'].some(item => item.command === 'xdevAi.startRemoteReviewBypass'));
});
