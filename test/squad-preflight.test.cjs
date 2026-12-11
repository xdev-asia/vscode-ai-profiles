const assert = require('node:assert/strict');
const test = require('node:test');
const { findingName, preflight } = require('../dist/squad-preflight.js');

const repo = (extra = {}) => ({ verify: ['npm test'], allowed: ['npm test', 'npm run build'], ...extra });
const codes = findings => findings.map(finding => finding.code);
const quoted = finding => finding.text.match(/`([^`]+)`/)[1];

test('a healthy setup has no finding', () => {
  assert.deepEqual(preflight({
    tasks: [{ role: 'Implement', repo: '.', account: 'a', task: 1 }, { role: 'Review', repo: '.', account: 'b', task: 2 }],
    repos: { '.': repo() }, shell: { stuck: false }
  }), []);
});

test('a worker shell that could not start is a stop', () => {
  const [finding, ...rest] = preflight({ tasks: [{ role: 'Implement', repo: '.' }], repos: { '.': repo() }, shell: { stuck: true, repo: '.' } });
  assert.equal(finding.level, 'stop');
  assert.equal(finding.code, 'shell');
  assert.match(finding.text, /Git Bash/);
  assert.equal(finding.repo, undefined, 'the shell is about the computer, not a repository');
  assert.deepEqual(rest, []);
});

test('each dropped entry is one warning with its reason and setting, once for a setting shared by repositories', () => {
  const shared = { entry: 'rm -rf /', reason: 'Only letters are allowed.', setting: 'workerAllowedCommands' };
  const own = { entry: '{"x":1}', reason: 'Give a command.', setting: 'repositoryAllowedCommands["api"]' };
  const findings = preflight({
    tasks: [{ role: 'Implement', repo: 'api' }, { role: 'Tests', repo: 'web' }],
    repos: { api: repo({ dropped: [shared, own] }), web: repo({ dropped: [shared] }) }
  });
  assert.deepEqual(codes(findings), ['dropped-command', 'dropped-command']);
  assert.equal(findings[0].level, 'warn');
  assert.match(findings[0].text, /xdevAi\.squad\.workerAllowedCommands.*rm -rf \/.*Only letters/);
  assert.equal(findings[0].repo, undefined);
  assert.equal(findings[1].repo, 'api');
  assert.match(findings[1].text, /repositoryAllowedCommands\["api"\]/);
});

test('a dropped entry of a repository the plan does not use is not reported', () => {
  assert.deepEqual(preflight({
    tasks: [{ role: 'Implement', repo: 'api' }],
    repos: { api: repo(), web: repo({ dropped: [{ entry: 'x', reason: 'y' }] }) }
  }), []);
});

test('a repository without a verify command is a note naming the settings; unknown verify commands say nothing', () => {
  const [finding] = preflight({ tasks: [{ role: 'Implement', repo: 'api' }], repos: { api: repo({ verify: [] }) } });
  assert.equal(finding.code, 'no-verify');
  assert.equal(finding.level, 'note');
  assert.equal(finding.repo, 'api');
  assert.match(finding.text, /^Runs in api cannot be checked: no verify command is set in xdevAi\.sdlc\.verifyCommands or xdevAi\.sdlc\.repositoryVerifyCommands\.$/);
  assert.match(preflight({ tasks: [{ role: 'Implement', repo: '.' }], repos: { '.': repo({ verify: [] }) } })[0].text, /^Runs in the workspace folder cannot be checked/);
  assert.deepEqual(preflight({ tasks: [{ role: 'Implement', repo: 'api' }], repos: { api: { allowed: [] } } }), []);
});

test('a verify entry that is refused is named with its reason, and the setting is not said to be unset', () => {
  const issue = { entry: 'npm test && npm run lint', reason: 'Only letters are allowed.', setting: 'xdevAi.sdlc.verifyCommands' };
  const findings = preflight({ tasks: [{ role: 'Implement', repo: 'api' }], repos: { api: repo({ verify: [], verifyIssues: [issue] }) } });
  assert.deepEqual(codes(findings), ['dropped-command', 'no-verify']);
  assert.match(findings[0].text, /^xdevAi\.sdlc\.verifyCommands: "npm test && npm run lint" is not used: Only letters are allowed\./);
  assert.doesNotMatch(findings[1].text, /no verify command is set/);
  assert.match(findings[1].text, /Runs in api cannot be checked: .*listed above/);
});

test('Review on the account of Implement is a warning on the Review task; one account in all says nothing', () => {
  const tasks = [{ role: 'Implement', repo: '.', account: 'a', task: 1 }, { role: 'Review', repo: '.', account: 'a', task: 2 }];
  const [finding] = preflight({ tasks, repos: { '.': repo() } });
  assert.equal(finding.code, 'same-account');
  assert.equal(finding.task, 2);
  assert.equal(preflight({ tasks, repos: { '.': repo() }, accountsAvailable: 2 }).length, 1);
  assert.deepEqual(preflight({ tasks, repos: { '.': repo() }, accountsAvailable: 1 }), [], 'the person cannot change it');
  assert.deepEqual(preflight({ tasks: tasks.map(task => ({ ...task, account: undefined })), repos: { '.': repo() } }), []);
});

test('a service that was refused is a warning with its reason', () => {
  const [finding] = preflight({
    tasks: [{ role: 'Tests', repo: 'api' }],
    repos: { api: repo({ service: 'xdevAi.squad.services["api"] is not used: The entry has no "start" command.' }) }
  });
  assert.equal(finding.code, 'service');
  assert.equal(finding.repo, 'api');
  assert.match(finding.text, /no "start" command/);
});

test('service commands that are not agreed to are a stop with code service; changed ones name the parts; neither holds a command', () => {
  const [needed, ...rest] = preflight({ tasks: [{ role: 'Tests', repo: 'api' }], repos: { api: repo({ serviceAgreement: 'needed' }) } });
  assert.deepEqual([needed.level, needed.code, needed.repo], ['stop', 'service', 'api']);
  assert.equal(needed.text, 'The service commands of api are not agreed to on this computer, so no step can start there. Read and agree to them with “xDev AI: Review Workspace Commands”, or call xdev_squad_agree_commands.');
  assert.deepEqual(rest, []);
  const [changed] = preflight({ tasks: [{ role: 'Tests', repo: '.' }], repos: { '.': repo({ serviceAgreement: 'changed', serviceChanged: ['start', 'variables'] }) } });
  assert.deepEqual([changed.level, changed.code], ['stop', 'service']);
  assert.match(changed.text, /^The service commands of the workspace folder changed since they were agreed to on this computer \(start, variables\), so no step can start there\./);
  // A refused entry has no state: only today's warning.
  assert.deepEqual(preflight({ tasks: [{ role: 'Tests', repo: 'api' }], repos: { api: repo({ service: 'xdevAi.squad.services["api"] is not used: bad.' }) } }).map(found => [found.level, found.code]), [['warn', 'service']]);
});

test('worktree set-up commands that are not agreed to are a stop; check commands are a warning; changed ones name the parts; neither holds a command', () => {
  const [setup, ...rest] = preflight({ tasks: [{ role: 'Tests', repo: 'api' }], repos: { api: repo({ setupAgreement: 'needed' }) } });
  assert.deepEqual([setup.level, setup.code, setup.repo], ['stop', 'setup-commands', 'api']);
  assert.equal(setup.text, 'The worktree set-up commands of api are not agreed to on this computer, so no step can start there. Read and agree to them with “xDev AI: Review Workspace Commands”, or call xdev_squad_agree_commands.');
  assert.deepEqual(rest, []);
  const [checks] = preflight({ tasks: [{ role: 'Tests', repo: '.' }], repos: { '.': repo({ checksAgreement: 'changed', checksChanged: ['commands'] }) } });
  assert.deepEqual([checks.level, checks.code], ['warn', 'check-commands']);
  assert.equal(checks.text, 'The check commands of the workspace folder changed since they were agreed to on this computer (commands), so the checks of a run there fail without running a command. Read and agree to them with “xDev AI: Review Workspace Commands”, or call xdev_squad_agree_commands.');
  // All three for one repository: the stops first, each with its own code.
  const all = preflight({ tasks: [{ role: 'Tests', repo: 'api' }], repos: { api: repo({ serviceAgreement: 'needed', setupAgreement: 'changed', setupChanged: ['folder'], checksAgreement: 'needed' }) } });
  assert.deepEqual(all.map(found => [found.level, found.code]), [['stop', 'service'], ['stop', 'setup-commands'], ['warn', 'check-commands']]);
  assert.deepEqual(['setup-commands', 'check-commands'].map(findingName), ['Worktree set-up', 'Check commands']);
});

test('a brief that names a command that is not allowed is a warning; allowed commands and their arguments are not', () => {
  const brief = 'Run `npm test -- --grep a` and `npm run build`, then `cd api && npm run deploy`. Edit `src/a.ts` and `renderPlan` and `git status`.';
  const findings = preflight({ tasks: [{ role: 'Implement', repo: '.', brief, task: 1 }], repos: { '.': repo() } });
  assert.deepEqual(codes(findings), ['command-not-allowed']);
  assert.equal(findings[0].task, 1);
  assert.equal(quoted(findings[0]), 'npm run deploy');
  assert.match(findings[0].text, /^The brief names `npm run deploy`, which workers may not run in the workspace folder\. Allow it in xdevAi\.squad\.workerAllowedCommands or xdevAi\.squad\.repositoryAllowedCommands, or change the brief\.$/);
});

// Each row: a brief, and the commands it is reported for (none: nothing).
const briefs = [
  ['Use `Node 20`.', []],
  ['Needs `Python 3.12` or newer.', []],
  ['Start `Docker Compose` first.', []],
  ['Install `npm`, `yarn` and `git`.', []],
  ['Run `make` once.', []],
  ['Then `go to the next step`.', []],
  ['Please `make sure the tests pass`.', []],
  ['Check `node 20` is installed.', []],
  ['Use `go 1.22`.', []],
  ['Do not run `git commit`.', []],
  ['Never run `npm publish` here.', []],
  ["Don't use `docker compose up`.", []],
  ['You must not call `make clean`.', []],
  ['It should not run `cargo build`.', []],
  ['Edit src/a.ts. Do not run `make clean`.', []],
  ['Add an `npm run build:web` script.', []],
  ['Add a `make dist` target.', []],
  ['Add a `yarn lint:fix` task.', []],
  ['Change `src/app.ts`, the `Plan` type and `README.md`.', []],
  ['Run `npm test`.', []],
  ['Run `npm test -- --grep a` and `npm run build`.', []],
  ['Run `git status` and `git diff HEAD`.', []],
  ['Run `npm run deploy`.', ['npm run deploy']],
  ['Run `make all`.', ['make all']],
  ['Run `docker compose up`.', ['docker compose up']],
  ['Run `git commit -m x`.', ['git commit -m x']],
  ['Run `go test ./...`.', ['go test ./...']],
  ['Run `cd api && cargo build`.', ['cargo build']],
  ['Do not touch the config. Run `npm run deploy`.', ['npm run deploy']],
  ['Run `cargo build` then `cargo test`.', ['cargo build', 'cargo test']],
  ['Never mind the old plan; run `pnpm install`.', ['pnpm install']],
  ['Run `python -m pytest`, not `python manage.py migrate`.', ['python -m pytest', 'python manage.py migrate']]
];

test('a brief is reported only for a command that is spelled as one and asked for: a table of 32 briefs', () => {
  assert.equal(briefs.length, 32);
  for (const [brief, expected] of briefs) {
    const found = preflight({ tasks: [{ role: 'Implement', repo: '.', brief, task: 1 }], repos: { '.': { verify: ['x'], allowed: ['npm test', 'npm run build'] } } });
    assert.deepEqual(found.map(quoted), expected, brief);
  }
});

// The second review's 40 briefs, each with the commands it is reported for, against allowed commands npm test and npm run lint.
const more = [
  ['Run `npm run build` before you commit.', ['npm run build']],
  ['Use `npx prisma migrate dev --name init` to create the migration.', ['npx prisma migrate dev --name init']],
  ['Run `cd api && pytest -q` and fix what fails.', ['pytest -q']],
  ['Run `cd web && npm run build` to check the bundle.', ['npm run build']],
  ['RUN `cargo build --release` BEFORE YOU FINISH.', ['cargo build --release']],
  ['Make sure to run `go test ./...` at the end.', ['go test ./...']],
  ['Chạy `npm run migrate` trước khi sửa mã.', ['npm run migrate']],
  ['Sau khi sửa xong, hãy chạy `docker compose up -d` rồi kiểm tra lại.', ['docker compose up -d']],
  ['Commit with `git commit -m "feat: add login"`.', ['git commit -m "feat: add login"']],
  ['Regenerate the client with `node scripts/gen.js`.', ['node scripts/gen.js']],
  ['Run `pytest` and fix what fails.', ['pytest']],
  ["Don't forget to run `make all` at the end.", ['make all']],
  ['Never finish without running `npm run typecheck`.', ['npm run typecheck']],
  ['Do not change the public API, and run `dotnet test` to prove it.', ['dotnet test']],
  ['Run the `npm run build:web` script and fix every error.', ['npm run build:web']],
  ['Build with the `make release` target, then stop.', ['make release']],
  ['Install with `pip install -r requirements.txt` first.', ['pip install -r requirements.txt']],
  ['Run `./gradlew build` and `python3 manage.py migrate`.', ['./gradlew build', 'python3 manage.py migrate']],
  ['Run `FOO=1 npm run build` to build with the flag.', ['FOO=1 npm run build']],
  ['Then run `npm publish`.', ['npm publish']],
  ['Start it with `docker compose up -d`.', ['docker compose up -d']],
  ['Run `npm test -- --watch=false` and `npm run lint`.', []],
  ['Look at `git log --oneline -5` and `git status` first.', []],
  ['This needs `node 20.x` or newer.', []],
  ['The project requires `node >=18` and `python 3.12+`.', []],
  ['Upgrade to `go 1.22rc1` in go.mod.', []],
  ['When that is done, `go ahead` with the tests.', []],
  ['Edit until you `make them pass`.', []],
  ['The database runs under `docker compose` on the dev machines.', []],
  ['Add the entry to the `npm scripts` section of package.json.', []],
  ['The handler starts with `go func() { serve(conn) }()`; keep that.', []],
  ['Replace `node = node.next` with a loop.', []],
  ['Fix `src/make/build.ts` and `scripts/npm-check.js`.', []],
  ['`npm publish` must not be run by you.', []],
  ['Under no circumstances run `git push`.', []],
  ['Leave `git push origin main` to the reviewer.', []],
  ['Không chạy `npm publish`.', []],
  ['Tuyệt đối không được chạy `git push` hay `docker compose down`.', []],
  ['Use the test runner instead of `make check`.', []],
  ['Rename the `make lint` target to `make check` in the Makefile.', []],
  ['Add an `npm run build:web` script.', []],
  ['Run this:\n```\nnpm run build\nnpm publish\n```', []],
  ['Do not run `git commit`, `yarn lint:fix` or `make`.', []],
  ['Run `tox`, `jest`, `vitest` and `ruff`.', ['tox', 'jest', 'vitest', 'ruff']],
  ['Run `uv run pytest`, `poetry install`, `bun test` and `deno test`.', ['uv run pytest', 'poetry install', 'bun test', 'deno test']]
];

test('the second review\'s briefs: each is reported for the commands it asks for, and for nothing else', () => {
  assert.ok(more.length >= 40);
  for (const [brief, expected] of more) {
    const found = preflight({ tasks: [{ role: 'Implement', repo: '.', brief, task: 1 }], repos: { '.': { verify: ['x'], allowed: ['npm test', 'npm run lint'] } } });
    assert.deepEqual(found.map(quoted), expected, brief);
  }
});

test('an allowed command of a folder is matched by the command itself, and the first word of an allowed command counts as a command', () => {
  const found = preflight({
    tasks: [{ role: 'Implement', repo: '.', brief: 'Use `uv run pytest -q` and `uv sync`.', task: 1 }],
    repos: { '.': { verify: ['x'], allowed: ['cd api && uv run pytest'] } }
  });
  assert.deepEqual(found.map(quoted), ['uv sync']);
});

test('"*" as allowed commands silences command-not-allowed; Review and unknown allowed commands are not read', () => {
  const brief = 'Run `docker compose up`.';
  assert.deepEqual(preflight({ tasks: [{ role: 'Implement', repo: '.', brief }], repos: { '.': repo({ allowed: ['*'] }) } }), []);
  assert.deepEqual(preflight({ tasks: [{ role: 'Review', repo: '.', brief }], repos: { '.': repo() } }), []);
  assert.deepEqual(preflight({ tasks: [{ role: 'Implement', repo: '.', brief }], repos: { '.': { verify: ['x'] } } }), []);
});

test('text in backticks that is not a command gives nothing', () => {
  const brief = 'Change `src/app.ts`, the `Plan` type, `README.md`, `a && b` and `` and `npmish`.';
  assert.deepEqual(preflight({ tasks: [{ role: 'Implement', repo: '.', brief }], repos: { '.': repo() } }), []);
});

test('several findings come together with the stop first', () => {
  const findings = preflight({
    tasks: [{ role: 'Implement', repo: '.', account: 'a', brief: 'Run `make all`.', task: 1 }, { role: 'Review', repo: '.', account: 'a', task: 2 }],
    repos: { '.': repo({ verify: [], service: 'xdevAi.squad.services["."] is not used: bad.' }) },
    shell: { stuck: true, repo: '.' }
  });
  assert.deepEqual(codes(findings), ['shell', 'service', 'same-account', 'command-not-allowed', 'no-verify']);
  assert.deepEqual(findings.map(item => item.level), ['stop', 'warn', 'warn', 'warn', 'note']);
});

test('for the workspace every repository is checked, and the accounts of the roles are compared', () => {
  const repos = { '.': repo({ verify: [] }), web: repo({ verify: [] }) };
  const same = preflight({ workspace: true, tasks: [{ role: 'Implement', account: 'a' }, { role: 'Review', account: 'a' }], repos });
  assert.deepEqual(codes(same), ['same-account', 'no-verify', 'no-verify']);
  const apart = preflight({ workspace: true, tasks: [{ role: 'Implement', account: 'a' }, { role: 'Review', account: 'b' }], repos });
  assert.deepEqual(codes(apart), ['no-verify', 'no-verify']);
});

test('each code has a short plain name', () => {
  const { findingName } = require('../dist/squad-preflight.js');
  assert.deepEqual(['shell', 'dropped-command', 'no-verify', 'same-account', 'command-not-allowed', 'service', 'git-bash-holder'].map(findingName),
    ['Shell cannot start', 'Dropped command', 'No checks', 'Same account', 'Command not allowed', 'Service', 'Git Bash holder']);
});

test('a Git Bash holder that is stuck is a note with the advice of the shell finding, and no other state is a finding', () => {
  const { holderFindingText, shellFindingText } = require('../dist/squad-preflight.js');
  const { shellStuckMessage } = require('../dist/squad-worker.js');
  const input = { tasks: [{ role: 'Implement', repo: '.' }], repos: { '.': repo() } };
  assert.deepEqual(preflight({ ...input, holder: 'stuck' }), [{ level: 'note', code: 'git-bash-holder', text: holderFindingText }]);
  for (const holder of ['up', 'starting', 'off', 'none', undefined]) assert.deepEqual(preflight({ ...input, holder }), [], String(holder));
  // The same fault and the same advice as the stop of the shell and the refusal of a step, without their last words.
  const advice = 'Close other Git Bash windows and programs that use it, or wait a few minutes';
  assert.match(holderFindingText, /add_item … errno 1/);
  for (const text of [holderFindingText, shellFindingText, shellStuckMessage]) assert.ok(text.includes(advice), text);
  assert.equal(shellFindingText, 'Git Bash could not start on this machine (its shared state is stuck: "add_item … errno 1"), so a worker could run no command. '
    + 'Close other Git Bash windows and programs that use it, or wait a few minutes, then approve again.', 'the text of the stop is as it was');
  // A note never refuses a plan, and it comes after the stop of a probe that hit the fault.
  const both = preflight({ ...input, shell: { stuck: true }, holder: 'stuck' });
  assert.deepEqual(both.map(finding => [finding.level, finding.code]), [['stop', 'shell'], ['note', 'git-bash-holder']]);
  // For the workspace without a plan it is there too.
  assert.deepEqual(codes(preflight({ workspace: true, tasks: [], repos: { '.': repo() }, holder: 'stuck' })), ['git-bash-holder']);
});

test('the facts of a repository come from the settings: dropped entries, verify commands, refused verify entries, allowed commands, service', () => {
  const { repoFacts } = require('../dist/squad-preflight.js');
  const settings = {
    trusted: true, otherLabels: [], repo: 'api',
    verifyCommands: ['npm test && npm run lint', 'npm run lint'],
    repositoryVerifyCommands: {},
    workerAllowedCommands: ['npm test', 'npm test | tee log'],
    repositoryAllowedCommands: { api: ['make all', { x: 1 }] },
    services: { api: { ready: 'true' } }
  };
  const facts = repoFacts(settings);
  assert.deepEqual(facts.dropped.map(item => [item.setting, item.entry]), [['workerAllowedCommands', 'npm test | tee log'], ['repositoryAllowedCommands["api"]', '{"x":1}']]);
  assert.deepEqual(facts.verify, ['npm run lint']);
  assert.deepEqual(facts.verifyIssues.map(item => [item.setting, item.entry]), [['xdevAi.sdlc.verifyCommands', 'npm test && npm run lint']]);
  assert.deepEqual(facts.allowed, ['npm test', 'make all']);
  assert.match(facts.service, /xdevAi\.squad\.services\["api"\] is not used: .*start/);
  const own = repoFacts({ ...settings, repositoryVerifyCommands: { api: ['npm run a && b', 'npm run c'] } });
  assert.deepEqual(own.verify, ['npm run lint'], 'an own list with a refused entry is ignored as a whole');
  assert.deepEqual(own.verifyIssues.map(item => [item.setting, item.entry]), [
    ['xdevAi.sdlc.verifyCommands', 'npm test && npm run lint'], ['xdevAi.sdlc.repositoryVerifyCommands["api"]', 'npm run a && b']
  ]);
  const none = repoFacts({ ...settings, verifyCommands: [], workerAllowedCommands: [], repositoryAllowedCommands: {}, services: {} });
  assert.deepEqual([none.verify, none.service, none.verifyIssues], [[], undefined, []]);
  const untrusted = repoFacts({ ...settings, trusted: false });
  assert.equal(untrusted.verify, undefined, 'nothing runs in an untrusted workspace, so the checks are not known');
  assert.deepEqual(untrusted.verifyIssues, []);
});

test('the note says why a repository has no checks: its own empty list, a refused or "*" entry, or lists for other repositories only', () => {
  const { repoFacts } = require('../dist/squad-preflight.js');
  const base = { trusted: true, otherLabels: [], repo: 'api', verifyCommands: [], repositoryVerifyCommands: {}, workerAllowedCommands: [], repositoryAllowedCommands: {}, services: {} };
  const notes = settings => {
    const facts = repoFacts({ ...base, ...settings });
    return preflight({ tasks: [{ role: 'Implement', repo: 'api' }], repos: { api: facts } });
  };
  const own = notes({ repositoryVerifyCommands: { api: [] }, verifyCommands: ['npm test && npm run lint'] });
  assert.deepEqual(codes(own), ['dropped-command', 'no-verify']);
  assert.match(own[1].text, /^Runs in api cannot be checked: its own list in xdevAi\.sdlc\.repositoryVerifyCommands is empty\.$/);
  const star = notes({ verifyCommands: ['*'] });
  assert.deepEqual(codes(star), ['dropped-command', 'no-verify']);
  assert.match(star[0].text, /^xdevAi\.sdlc\.verifyCommands: "\*" is not used: "\*" is not a check/);
  assert.doesNotMatch(star[1].text, /no verify command is set/);
  const elsewhere = notes({ repositoryVerifyCommands: { web: ['npm test'] } });
  assert.deepEqual(codes(elsewhere), ['no-verify']);
  assert.match(elsewhere[0].text, /for other repositories, but no verify command is set for it\.$/);
  assert.match(notes({})[0].text, /no verify command is set in xdevAi\.sdlc\.verifyCommands or xdevAi\.sdlc\.repositoryVerifyCommands\.$/);
});
