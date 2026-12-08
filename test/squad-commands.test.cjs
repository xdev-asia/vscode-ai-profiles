const assert = require('node:assert/strict');
const { test } = require('node:test');
const { commandProblem, commandText, readCommands, splitCommand, workerTools } = require('../dist/squad-worker.js');

test('a command for a folder of a monorepo is kept, as an object or as "cd FOLDER && COMMAND"', () => {
  const { commands, dropped } = readCommands([
    { cwd: 'api', command: 'python -m uv run --python 3.14 pytest' },
    'cd web && npm test',
    { cwd: 'web/', command: 'npm run lint' },
    { cwd: '.', command: 'npm run build' },
    'npm test'
  ]);
  assert.deepEqual(dropped, []);
  assert.deepEqual(commands, [
    'cd api && python -m uv run --python 3.14 pytest', 'cd web && npm test', 'cd web && npm run lint', 'npm run build', 'npm test'
  ]);
  assert.deepEqual(splitCommand('cd api && python -m uv run pytest'), { cwd: 'api', command: 'python -m uv run pytest' });
  assert.deepEqual(splitCommand('npm test'), { command: 'npm test' });
  assert.equal(commandText({ cwd: 'api', command: 'pytest' }), 'cd api && pytest');
});

test('the Bash rule is for the command; cd into the folder needs no rule', () => {
  const { allowed } = workerTools('Implement', 'work', ['cd api && python -m uv run pytest', 'npm test']);
  assert.ok(allowed.includes('Bash(python -m uv run pytest:*)'));
  assert.ok(allowed.includes('Bash(npm test:*)'));
  assert.ok(!allowed.some(rule => rule.includes('cd api')), 'no rule spells the cd');
});

test('every dropped entry says why', () => {
  const entries = [
    'cd api && python -m uv run pytest | tee log',
    '& E:/ai-studio/api/.venv/Scripts/python.exe -m pytest',
    '$env:PYTHONPATH=1 pytest',
    'E:\\ai-studio\\api\\.venv\\Scripts\\python.exe -m pytest',
    '"C:/Program Files/node" test',
    'cd ../other && npm test',
    'cd api && cd web && npm test',
    'cd api && *',
    { cwd: '/etc', command: 'ls' },
    { cwd: 'api', command: 'pytest', shell: 'pwsh' },
    { cwd: 'api' },
    42,
    'npm test; rm -rf /'
  ];
  const { commands, dropped } = readCommands(entries);
  assert.deepEqual(commands, []);
  assert.equal(dropped.length, entries.length);
  for (const item of dropped) assert.ok(item.reason.length > 10, `${item.entry}: ${item.reason}`);
  assert.match(dropped[1].reason, /PowerShell/);
  assert.match(dropped[3].reason, /forward slashes/);
  assert.match(dropped[5].reason, /not a folder inside the repository/);
  assert.match(dropped[7].reason, /cannot be limited to a folder/);
  assert.match(dropped[9].reason, /Unknown field shell/);
  assert.equal(commandProblem('*'), undefined);
  assert.equal(commandProblem('npx vitest run'), undefined);
  assert.equal(commandProblem('npm run test-cd'), undefined, '"cd" inside a word is not a cd');
});

test('a worker\'s commit message is kept without control characters, and trailers are added once', () => {
  const { cleanCommitMessage, withTrailers, parseWorkerOutput } = require('../dist/squad-worker.js');
  assert.equal(cleanCommitMessage('\r\n  feat(api): add health check  \r\n\r\nChecks the database.\u0007\r\n'), 'feat(api): add health check\n\nChecks the database.');
  assert.equal(cleanCommitMessage('   \n  '), undefined);
  assert.equal(cleanCommitMessage(42), undefined);
  assert.equal(cleanCommitMessage('x'.repeat(150)).length, 100);

  const trailers = ['Co-Authored-By: Claude <noreply@anthropic.com>', 'Co-Authored-By: Claude <noreply@anthropic.com>', 'not a trailer'];
  assert.equal(withTrailers('fix: typo', trailers), 'fix: typo\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
  assert.equal(withTrailers('fix: typo\n\nRefs: #12', trailers), 'fix: typo\n\nRefs: #12\nCo-Authored-By: Claude <noreply@anthropic.com>');
  assert.equal(withTrailers('fix: typo\n\nCo-Authored-By: Claude <noreply@anthropic.com>', trailers), 'fix: typo\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
  assert.equal(withTrailers('Refs: #12', trailers), 'Refs: #12\n\nCo-Authored-By: Claude <noreply@anthropic.com>', 'a one-line message is a subject, not trailers');

  const stdout = JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: '',
    structured_output: { status: 'done', summary: 'Added it.', files_changed: ['api/health.py'], tests: '', memory: [], commit_message: 'feat(api): add health check\n\nBody.' }
  });
  assert.equal(parseWorkerOutput(stdout).commitMessage, 'feat(api): add health check\n\nBody.');
});
