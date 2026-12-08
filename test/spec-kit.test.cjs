// GitHub Spec Kit: setting a folder up with the specify CLI, and starting an SDLC workflow from a spec it wrote.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { parseSpec, specBrief, specifyArguments, specPathOf, specRequirementsDraft } = require('../dist/spec-kit.js');

const spec = [
  '# Feature Specification: Health endpoint',
  '',
  '**Feature Branch**: `001-health`',
  '**Status**: Draft',
  '',
  '## User Scenarios & Testing *(mandatory)*',
  '',
  '### User Story 1 - Load balancer checks the API (Priority: P1)',
  '',
  '1. **Given** the API is up, **When** GET /health, **Then** 200',
  '',
  '---',
  '',
  '### User Story 2 - Operator reads the version (Priority: P2)',
  '',
  '## Requirements *(mandatory)*',
  '',
  '### Functional Requirements',
  '',
  '- **FR-001**: System MUST answer GET /health with 200',
  '- **FR-002**: System MUST report its version via [NEEDS CLARIFICATION: header or body?]',
  '',
  '## Success Criteria *(mandatory)*',
  '',
  '### Measurable Outcomes',
  '',
  '- **SC-001**: The check answers in under 100 ms',
  ''
].join('\r\n');

test('a spec gives its title, user stories, FR and SC items, and open clarifications', () => {
  const parsed = parseSpec(spec, 'specs/001-health/spec.md');
  assert.equal(parsed.title, 'Health endpoint');
  assert.deepEqual(parsed.stories, ['P1 Load balancer checks the API', 'P2 Operator reads the version']);
  assert.deepEqual(parsed.requirements.map(item => item.id), ['FR-001', 'FR-002', 'SC-001']);
  assert.equal(parsed.requirements[0].text, 'System MUST answer GET /health with 200');
  assert.equal(parsed.clarifications, 1);
  assert.equal(parseSpec('no heading', 'specs/002-login/spec.md').title, '002-login', 'falls back to the feature folder');
  assert.equal(parseSpec('# Login page\n', 'specs/002-login/spec.md').title, 'Login page');
});

test('the Requirements draft numbers FR and SC items as REQ-n and keeps their spec ids', () => {
  const draft = specRequirementsDraft(parseSpec(spec, 'specs/001-health/spec.md'), 'specs/001-health/spec.md');
  const lines = draft.split('\n');
  assert.equal(lines[0], 'Requirements from specs/001-health/spec.md:');
  assert.ok(lines.includes('REQ-1: FR-001 System MUST answer GET /health with 200'));
  assert.ok(lines.includes('REQ-3: SC-001 The check answers in under 100 ms'));
  assert.match(draft, /1 \[NEEDS CLARIFICATION\] marker/);
  assert.match(draft, /\/speckit\.clarify/);
  assert.equal(specRequirementsDraft(parseSpec('# Empty\n', 'specs/003-x/spec.md'), 'specs/003-x/spec.md'), undefined);
  const { parseRequirements } = require('../dist/workflow.js');
  assert.deepEqual(parseRequirements(draft).map(item => item.id), ['REQ-1', 'REQ-2', 'REQ-3'], 'the workflow reads the draft');
});

test('the brief names the spec and the plan and tasks next to it, within the limit', () => {
  const parsed = parseSpec(spec, 'specs/001-health/spec.md');
  const brief = specBrief(parsed, 'specs/001-health/spec.md', spec, ['plan.md', 'tasks.md'], 4000);
  assert.match(brief, /^Health endpoint\n\nSpec: specs\/001-health\/spec\.md\nAlso in the feature folder: plan\.md, tasks\.md\n\n# Feature Specification/);
  assert.ok(!brief.includes('\r'));
  const short = specBrief(parsed, 'specs/001-health/spec.md', spec, [], 200);
  assert.ok(short.length <= 200);
  assert.ok(short.endsWith('…'));
});

test('specify init runs here for a new folder, and integration install for one already set up', () => {
  assert.deepEqual(specifyArguments('claude', 'win32', false), ['init', '--here', '--integration', 'claude', '--script', 'ps']);
  assert.deepEqual(specifyArguments('codex', 'linux', false), ['init', '--here', '--integration', 'codex', '--script', 'sh']);
  assert.deepEqual(specifyArguments('gemini', 'darwin', true), ['integration', 'install', 'gemini']);
});

test('a Spec Kit request names a folder of the workspace, or uses the only one', () => {
  const { specKitFolder } = require('../dist/spec-kit.js');
  const app = { name: 'app' };
  const web = { name: 'web' };
  assert.equal(specKitFolder([app]), app);
  assert.equal(specKitFolder([app], '  '), app);
  assert.equal(specKitFolder([app, web], ' web '), web);
  assert.throws(() => specKitFolder([]), /Open a local folder/);
  assert.throws(() => specKitFolder([app, web]), /Name one of them: app, web/);
  for (const outside of ['../other', 'C:\\Windows', '/etc', 'App']) assert.throws(() => specKitFolder([app, web], outside), /not a folder of this workspace/);
});

test('spec paths from an AI client stay inside specs/',() => {
  assert.equal(specPathOf('specs/001-health/spec.md'), 'specs/001-health/spec.md');
  assert.equal(specPathOf('specs\\001-health'), 'specs/001-health/spec.md');
  assert.equal(specPathOf('001-health'), 'specs/001-health/spec.md');
  assert.equal(specPathOf(' ./specs/001-health/ '), 'specs/001-health/spec.md');
  for (const bad of ['', '../x', 'specs/../../etc', '/etc/passwd', 'C:/x/spec.md', 'specs/a/b/spec.md', 'specs/a/plan.md', 3]) {
    assert.throws(() => specPathOf(bad), /spec/i, String(bad));
  }
});

test('a workflow started from a spec drafts its requirements and records the spec', async () => {
  const { Accounts } = require('../dist/accounts.js');
  const { SquadChat } = require('../dist/squad-chat.js');
  const { SquadStore } = require('../dist/squad.js');
  const memento = () => { const data = new Map(); return { get: (key, fallback) => data.has(key) ? data.get(key) : fallback, update: async (key, value) => { data.set(key, value); }, keys: () => [...data.keys()] }; };
  const accounts = new Accounts({ get: async () => undefined, store: async () => undefined });
  const squad = new SquadStore(memento());
  const chat = new SquadChat(memento(), accounts, squad, () => {});
  await chat.startWorkflowFromSpec({ path: 'specs/001-health/spec.md', text: spec, files: ['plan.md'] }, 'Ship it this week');
  for (let i = 0; i < 100 && chat.snapshot().busy; i++) await tick();
  const { workflow, entries } = chat.snapshot();
  assert.deepEqual(workflow.spec, { path: 'specs/001-health/spec.md', title: 'Health endpoint' });
  assert.match(workflow.brief, /^Ship it this week\n\nHealth endpoint\n\nSpec: specs\/001-health\/spec\.md/);
  assert.match(workflow.draft, /^Requirements from specs\/001-health\/spec\.md:/);
  assert.equal(entries.at(-1).text, 'SDLC workflow started from specs/001-health/spec.md · Health endpoint');
  await assert.rejects(chat.startWorkflowFromSpec({ path: 'specs/002-x/spec.md', text: '# X' }), /already open/);
  const { workflowReport } = require('../dist/workflow.js');
  assert.match(workflowReport(workflow, []), /Spec: specs\/001-health\/spec\.md · Health endpoint/);
});

test('the Spec Kit commands are contributed', () => {
  const manifest = require('../package.json');
  for (const id of ['xdevAi.specKit.setUp', 'xdevAi.specKit.startWorkflow']) {
    assert.ok(manifest.contributes.commands.some(command => command.command === id), id);
  }
});

test('specs are listed, read with the files next to them, and found by a workflow from a path', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { hasSpecKit, listSpecs, readSpecFile } = require('../dist/spec-kit.js');
  const root = await mkdtemp(join(tmpdir(), 'xdev-spec-'));
  try {
    assert.deepEqual(await listSpecs(root), []);
    assert.equal(await hasSpecKit(root), false);
    await mkdir(join(root, '.specify'));
    for (const name of ['010-search', '002-login', '001-health']) await mkdir(join(root, 'specs', name), { recursive: true });
    await writeFile(join(root, 'specs', '001-health', 'spec.md'), spec);
    await writeFile(join(root, 'specs', '001-health', 'plan.md'), '# Plan');
    await writeFile(join(root, 'specs', '001-health', 'tasks.md'), '- [ ] T001 Do it');
    await writeFile(join(root, 'specs', '010-search', 'spec.md'), '# Search');
    assert.equal(await hasSpecKit(root), true);
    assert.deepEqual(await listSpecs(root), ['specs/001-health/spec.md', 'specs/010-search/spec.md'], '002-login has no spec.md');
    const read = await readSpecFile(root, '001-health');
    assert.deepEqual([read.path, read.files], ['specs/001-health/spec.md', ['plan.md', 'tasks.md']]);
    await assert.rejects(readSpecFile(root, '002-login'), /specs\/002-login\/spec\.md was not found/);
    await assert.rejects(readSpecFile(root, '../etc'), /Enter a spec/);

    const { Accounts } = require('../dist/accounts.js');
    const { SquadChat } = require('../dist/squad-chat.js');
    const { SquadStore } = require('../dist/squad.js');
    const values = new Map();
    const storage = { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
    const chat = new SquadChat(storage, new Accounts({ get: async () => undefined, store: async () => undefined }), new SquadStore(storage), () => {},
      { readSpec: path => readSpecFile(root, path) });
    await chat.startWorkflowFromSpec('specs/001-health/spec.md');
    for (let i = 0; i < 100 && chat.snapshot().busy; i++) await tick();
    assert.match(chat.snapshot().workflow.brief, /Also in the feature folder: plan\.md, tasks\.md/);
    const bare = new SquadChat(storage, new Accounts({ get: async () => undefined, store: async () => undefined }), new SquadStore({ get: () => undefined, update: async () => {} }), () => {});
    await assert.rejects(bare.startWorkflowFromSpec('specs/001-health/spec.md'), /already open|workspace folder/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
