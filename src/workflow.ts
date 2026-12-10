import { createHash } from 'node:crypto';
import type { Role } from './squad';
import type { IssueRef } from './sdlc-issues';

/**
 * What a stage produces and how it completes:
 * - text: a document drafted by AI or written by the user, then approved.
 * - plan: Lead proposes a Squad plan; approving that plan in Chat links its runs and completes the stage.
 * - build: the linked Squad runs execute on git worktrees; the stage completes when every linked run is finished.
 * - verify: quality-gate commands run in each linked worktree; approving with a failing check needs an override.
 * - release: a changelog entry is approved, written to CHANGELOG.md in each linked worktree, and committed.
 */
export type StageKind = 'text' | 'plan' | 'build' | 'verify' | 'release';

export interface WorkflowStage {
  name: string;
  role: Role;
  kind: StageKind;
  instruction: string;
}

export const workflowStages = [
  { name: 'Requirements', role: 'Lead', kind: 'text', instruction: 'List the requirements as numbered lines "REQ-1: …", each with testable acceptance criteria. Add non-functional requirements, constraints, and what is out of scope.' },
  { name: 'Design', role: 'Lead', kind: 'text', instruction: 'Describe the technical design that meets the approved requirements: components and files to change, data and API contracts, risks, and the test strategy. Reference requirement ids such as REQ-1.' },
  { name: 'Plan', role: 'Lead', kind: 'plan', instruction: 'Lead turns the requirements and design into Squad tasks for the workers. Approve the plan in Chat to prepare the run; the plan becomes this stage\'s result.' },
  { name: 'Build', role: 'Implement', kind: 'build', instruction: 'Workers implement, review, and test on a git worktree. Run each step under Chat → Worker runs. The stage completes when the run finishes and is committed.' },
  { name: 'Verify', role: 'Tests', kind: 'verify', instruction: 'Run the quality-gate commands (xdevAi.sdlc.verifyCommands, or the allowed test commands) on the committed worktree. Every check must pass to approve.' },
  { name: 'Release', role: 'Lead', kind: 'release', instruction: 'Draft a Markdown changelog entry from the approved results, grouped under Added, Changed, and Fixed. Approving writes it to CHANGELOG.md on the run branch and commits it; then use Push & MR.' }
] as const satisfies ReadonlyArray<WorkflowStage>;

/** The stages of a workflow started before version 2: every stage is a text result. */
export const legacyWorkflowStages = [
  { name: 'Plan', role: 'Lead', kind: 'text', instruction: 'Define scope, acceptance criteria, dependencies, and delivery risks.' },
  { name: 'Implement', role: 'Implement', kind: 'text', instruction: 'Describe the changes needed to implement the approved plan, with concrete examples where helpful.' },
  { name: 'Review', role: 'Review', kind: 'text', instruction: 'Review the implementation for correctness and regressions. List findings and open questions.' },
  { name: 'Test', role: 'Tests', kind: 'text', instruction: 'Describe test cases, expected results, and what still needs verification.' },
  { name: 'Release', role: 'Lead', kind: 'text', instruction: 'Draft a Markdown changelog entry from the approved results. Group user-facing changes under Added, Changed, and Fixed as applicable. Include a release checklist, rollback steps, and any remaining blockers after the entry.' }
] as const satisfies ReadonlyArray<WorkflowStage>;

/** The most stages any workflow has, for tools that validate a step number before reading the workflow. */
export const workflowMaxStages = Math.max(workflowStages.length, legacyWorkflowStages.length);

export const workflowBriefLimit = 4_000;
export const workflowOutputLimit = 8_000;
const checkOutputLimit = 4_000;
const requirementLimit = 50;

export interface Requirement {
  id: string;
  text: string;
}

export interface VerifyCheck {
  /** The repository relative to the workspace folder, '.' for the folder itself. */
  repo: string;
  command: string;
  ok: boolean;
  /** Exit code, or null when the command was stopped or timed out. */
  code: number | null;
  ms: number;
  /** The end of the command's output. */
  output: string;
}

export interface StageRecord {
  stage: string;
  /** When the stage was approved. */
  time: number;
  /** Who approved it: 'human', 'auto' for a stage completed by Squad, or `team: <name>` for a teammate's yes. */
  by?: string;
  /** The stage was approved although a check failed. */
  override?: boolean;
  /**
   * The person who said yes, as for a gate of a run: the teammate's `team: <name>`, else `git config user.name` of
   * the workspace's first folder when the stage was approved. Absent when git gave no name, for a stage that Squad
   * completed, and for a stage approved before stages kept it.
   */
  person?: string;
  /** Where the yes was given. Absent for a stage that Squad completed and for one approved before stages kept it. */
  from?: GateFrom;
}

export interface Workflow {
  id: string;
  brief: string;
  approved: string[];
  draft?: string;
  /** 2 for workflows with Requirements → Design → Plan → Build → Verify → Release; absent for older text-only workflows. */
  version?: 2;
  /** When the workflow started. */
  time?: number;
  /** Requirements parsed from the approved Requirements stage, for traceability. */
  requirements?: Requirement[];
  /** Lead was asked to plan for this workflow; the next plan it proposes is linked. */
  planning?: boolean;
  /** The Squad plan proposed for this workflow and waiting in Chat. */
  planId?: string;
  /** The Squad runs that build this workflow. */
  runs?: string[];
  /** The latest results of the Verify stage. */
  checks?: VerifyCheck[];
  /** One entry per approved stage, in order. */
  log?: StageRecord[];
  /** Commits the Release stage made, per repository. */
  released?: { repo: string; commit?: string; error?: string }[];
  /** The GitHub or GitLab issue the workflow started from. */
  issue?: IssueRef & { title: string };
  /** The GitHub Spec Kit spec the workflow started from, as specs/<feature>/spec.md. */
  spec?: { path: string; title: string };
  /** Comments written back to the issue, newest last. */
  issueComments?: { time: number; kind: 'release' | 'mergeRequest'; error?: string }[];
}

export function stagesOf(workflow: Pick<Workflow, 'version'> | undefined): readonly WorkflowStage[] {
  return workflow && workflow.version !== 2 ? legacyWorkflowStages : workflowStages;
}

export function workflowStage(workflow: Workflow | undefined): WorkflowStage | undefined {
  return workflow && stagesOf(workflow).at(workflow.approved.length);
}

export function workflowText(value: unknown, limit: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error(`Enter ${label} up to ${limit.toLocaleString('en')} characters.`);
  }
  return value.trim();
}

/**
 * Reads requirement lines such as "REQ-1: Users can reset a password" or "- **REQ-2** — …".
 * Lines without an id are numbered in order when no line has one.
 */
export function parseRequirements(text: string): Requirement[] {
  const found = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^[\s>*#\-+\d.)]*\**\s*(REQ-\d{1,4})\b\**\s*[:.\-–—)]?\s*(.*)$/i.exec(line);
    if (!match) continue;
    const id = match[1].toUpperCase();
    const body = match[2].replace(/\*\*/g, '').trim();
    if (body && !found.has(id)) found.set(id, body.slice(0, 500));
    if (found.size >= requirementLimit) break;
  }
  if (found.size) return [...found].map(([id, text]) => ({ id, text }));
  return text.split(/\r?\n/)
    .map(line => /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line)?.[1].trim())
    .filter((line): line is string => Boolean(line))
    .slice(0, requirementLimit)
    .map((line, index) => ({ id: `REQ-${index + 1}`, text: line.slice(0, 500) }));
}

/** Requirement ids a text mentions, such as a task brief or a step summary. */
export function mentionedRequirements(text: string, requirements: readonly Requirement[]): string[] {
  const ids = new Set((text.match(/REQ-\d{1,4}/gi) ?? []).map(id => id.toUpperCase()));
  return requirements.filter(requirement => ids.has(requirement.id)).map(requirement => requirement.id);
}

/** Keeps the end of a command's output, where test runners print their summary. */
export function checkOutput(output: string): string {
  const text = output.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trimEnd();
  return text.length > checkOutputLimit ? `…${text.slice(-checkOutputLimit)}` : text;
}

/** A short report of the Verify checks, used as the stage's draft. */
export function verifyReport(checks: readonly VerifyCheck[]): string {
  if (!checks.length) return 'No checks ran.';
  const failed = checks.filter(check => !check.ok);
  const repos = new Set(checks.map(check => check.repo)).size > 1;
  return [
    failed.length ? `${failed.length} of ${checks.length} checks failed.` : `All ${checks.length} checks passed.`,
    ...checks.map(check => `- ${check.ok ? 'PASS' : 'FAIL'} \`${check.command}\`${repos ? ` (${check.repo})` : ''} · ${check.code === null ? 'stopped' : `exit ${check.code}`} · ${(check.ms / 1000).toFixed(1)}s`),
    ...failed.map(check => `\n### ${check.command}${repos ? ` (${check.repo})` : ''}\n\`\`\`\n${check.output.slice(-1_500)}\n\`\`\``)
  ].join('\n').slice(0, workflowOutputLimit);
}

/**
 * Inserts a changelog entry into a CHANGELOG.md text: after the title and its introduction, before the first
 * release heading, so the newest release comes first. Creates the file's title when the text is empty.
 */
export function insertChangelog(existing: string, entry: string): string {
  const block = entry.trim();
  if (!existing.trim()) return `# Changelog\n\n${block}\n`;
  const lines = existing.split('\n');
  const first = lines.findIndex((line, index) => index > 0 && /^##\s/.test(line));
  if (first < 0) return `${existing.trimEnd()}\n\n${block}\n`;
  return [...lines.slice(0, first), block, '', ...lines.slice(first)].join('\n');
}

/** Where the yes to a gate was given: VS Code at this computer, an MCP client, or the operations web. */
export type GateFrom = 'vscode' | 'mcp' | 'web';

/** One yes on a run: its plan was approved, or one of its repositories was merged, pushed, or deployed. */
export interface RunGate {
  kind: 'plan' | 'merge' | 'push' | 'deploy';
  /** The repository as the run names it. Absent for the plan, which is approved for the whole run. */
  repo?: string;
  time: number;
  /**
   * The person who said yes: the name the caller gave, else `git config user.name` of the repository when the gate
   * was recorded. Absent when git has no name, and for a plan that the setting approved.
   */
  by?: string;
  from: GateFrom;
  /** The name of the MCP client, when the server knows it. */
  client?: string;
  /** The plan was approved by xdevAi.squad.planApproval: no person said yes. */
  auto?: boolean;
  /** The gate went ahead on a run that was not checked, or whose checks failed. */
  override?: { state: 'unchecked' | 'failed'; reasons: string[] };
}

export interface TraceRun {
  id: string;
  title: string;
  status: string;
  steps: { role: string; brief: string; status: string; summary?: string }[];
  branches: { repo: string; branch: string; commit?: string; pushed?: string; mergeRequest?: string }[];
  costUsd: number;
  /** For the evidence file: how many times the steps of the run ran. */
  attempts?: number;
  /**
   * For the evidence file: the gates of the run. One without `from` was read from a time that a run from before
   * gates keeps: who said yes, and where, were not recorded.
   */
  gates?: (Omit<RunGate, 'from'> & { from?: GateFrom })[];
  /** For the evidence file: the check state of the run. Absent while it is active, and for a run without a worktree. */
  check?: { state: 'unchecked' | 'passed' | 'failed' | 'overridden'; reasons: string[] };
}

/** Markdown report of a workflow: stages, requirement traceability, runs, checks, and release commits. */
export function workflowReport(workflow: Workflow, runs: readonly TraceRun[], now = Date.now()): string {
  const stages = stagesOf(workflow);
  const requirements = workflow.requirements ?? [];
  const steps = runs.flatMap(run => run.steps.map(step => ({ ...step, run: run.title })));
  const lines: string[] = [
    '# SDLC report',
    '',
    `Generated ${new Date(now).toISOString()} · workflow ${workflow.id}`,
    ...(workflow.issue ? ['', `Issue: [${workflow.issue.repo}#${workflow.issue.number}](${workflow.issue.url}) · ${workflow.issue.title}`] : []),
    ...(workflow.spec ? ['', `Spec: ${workflow.spec.path} · ${workflow.spec.title}`] : []),
    '',
    '## Brief',
    '',
    workflow.brief,
    '',
    '## Stages',
    '',
    '| Stage | Status | Approved |',
    '| --- | --- | --- |',
    ...stages.map((stage, index) => {
      const record = workflow.log?.[index];
      const status = index < workflow.approved.length ? (record?.override ? 'Approved with failing checks' : 'Approved')
        : index === workflow.approved.length ? 'Current' : 'Pending';
      return `| ${stage.name} | ${status} | ${record ? `${new Date(record.time).toISOString()}${record.by ? ` · ${record.by}` : ''}` : ''} |`;
    })
  ];
  if (requirements.length) {
    lines.push('', '## Traceability', '', '| Requirement | Tasks | Status |', '| --- | --- | --- |');
    for (const requirement of requirements) {
      const linked = steps.filter(step => mentionedRequirements(`${step.brief}\n${step.summary ?? ''}`, [requirement]).length);
      const status = !linked.length ? 'Not covered' : linked.every(step => step.status === 'done') ? 'Done' : 'In progress';
      lines.push(`| ${requirement.id}: ${cell(requirement.text)} | ${linked.map(step => `${step.role} (${step.status})`).join(', ') || '—'} | ${status} |`);
    }
  }
  if (runs.length) {
    lines.push('', '## Runs');
    for (const run of runs) {
      lines.push('', `### ${run.title} · ${run.status}${run.costUsd ? ` · $${run.costUsd.toFixed(2)}` : ''}`, '');
      for (const step of run.steps) lines.push(`- **${step.role}** (${step.status}): ${oneLine(step.summary || step.brief)}`);
      for (const branch of run.branches) {
        lines.push(`- Branch \`${branch.branch}\`${branch.repo !== '.' ? ` in ${branch.repo}` : ''}${branch.commit ? ` · commit ${branch.commit.slice(0, 10)}` : ''}${branch.pushed ? ` · pushed to ${branch.pushed}` : ''}${branch.mergeRequest ? ` · ${branch.mergeRequest}` : ''}`);
      }
    }
  }
  if (workflow.checks?.length) lines.push('', '## Verification', '', verifyReport(workflow.checks));
  if (workflow.released?.length) {
    lines.push('', '## Release', '');
    for (const item of workflow.released) lines.push(`- ${item.repo}: ${item.commit ? `commit ${item.commit.slice(0, 10)}` : `not committed (${item.error ?? 'unknown'})`}`);
  }
  for (const [index, result] of workflow.approved.entries()) {
    lines.push('', `## ${stages[index]?.name ?? `Stage ${index + 1}`} result`, '', result);
  }
  return `${lines.join('\n')}\n`;
}

/** A short name for a workflow: the title of its issue or its spec, else the first line of its brief. */
export function workflowTitle(workflow: Pick<Workflow, 'brief' | 'issue' | 'spec'>): string {
  const line = (workflow.issue?.title ?? workflow.spec?.title ?? workflow.brief.trim().split('\n', 1)[0]).replace(/\s+/g, ' ').trim();
  return (line.length > 80 ? `${line.slice(0, 79)}…` : line) || 'Workflow';
}

/** One row of the Gates part of the evidence file: a stage approval, or a gate of a run. */
export interface EvidenceGate {
  what: 'stage' | RunGate['kind'];
  stage?: string;
  /** The id and the title of the run, for a gate of a run. */
  run?: string;
  runTitle?: string;
  repo?: string;
  at: string;
  by?: string;
  from?: GateFrom;
  client?: string;
  auto?: true;
  /** The gate went ahead although checks failed, or on a run that was not checked. */
  note?: 'with failing checks' | 'not checked';
  reasons?: string[];
  /** Why no person is recorded for the gate. Such a gate is listed under what is not covered. */
  noPerson?: string;
}

/** The evidence file as data: what the JSON form holds, and what the Markdown form is written from. */
export interface Evidence {
  v: 1;
  /** False for a draft: the Release stage is not approved. */
  released: boolean;
  workflow: {
    id: string; title: string; startedAt?: string; releasedAt?: string;
    issue?: { repo: string; number: number; url: string; title: string }; spec?: { path: string; title: string };
  };
  releaseCommits: { repo: string; commit?: string; error?: string }[];
  costUsd: number;
  /** How many times the steps of the runs ran. */
  tries: number;
  requirements: {
    id: string; text: string; state: 'done' | 'in progress' | 'not covered';
    tasks: { run: string; role: string; status: string }[];
    /** The runs that hold those tasks, with their branches, commits, and check state. */
    runs: { id: string; title: string; status: string; branches: { repo: string; branch: string; commit?: string }[]; check?: TraceRun['check'] }[];
  }[];
  /** In order of time. */
  gates: EvidenceGate[];
  checks: { repo: string; command: string; ok: boolean; code: number | null; ms: number; output?: string }[];
  notCovered: {
    /** Requirements without a finished task. */
    requirements: string[];
    /** Runs that are still active, not checked, failed their checks, or went ahead without them. */
    runs: { id: string; title: string; state: string; reasons: string[] }[];
    /** Gates without a recorded person. */
    gates: { what: EvidenceGate['what']; stage?: string; run?: string; repo?: string; at: string; why: string }[];
  };
}

export interface EvidenceFile {
  /** For a person. It ends with the SHA-256 of `json`. */
  markdown: string;
  /** For a tool: the same content. */
  json: string;
  /** The SHA-256 of `json` as UTF-8, in hex. */
  sha256: string;
}

const noStagePerson = 'The stage records that a person approved it, not who or where.';
const noOldGate = 'The run is from before gates were recorded: who said yes, and where, are not known.';
const noAutoPerson = 'The plan was approved by the setting xdevAi.squad.planApproval, not by a person.';
const noGitName = 'No person is recorded: git gave no user.name for the repository.';

/**
 * The evidence file of a workflow, for a person outside the team: every requirement with the tasks, commits, and
 * checks that cover it, and every gate with who said yes, when, and where. It is put together from the records
 * alone, and the same records give the same file, so it holds no time of its own. What the records do not cover
 * is always said, at the end.
 */
export function evidenceFile(workflow: Workflow, runs: readonly TraceRun[]): EvidenceFile {
  const stages = stagesOf(workflow);
  const released = workflow.approved.length >= stages.length;
  const releasedAt = released ? workflow.log?.[stages.length - 1]?.time : undefined;
  const time = (value: number) => new Date(value).toISOString();

  const requirements: Evidence['requirements'] = (workflow.requirements ?? []).map(requirement => {
    const covers = (step: TraceRun['steps'][number]) => mentionedRequirements(`${step.brief}\n${step.summary ?? ''}`, [requirement]).length > 0;
    const holding = runs.filter(run => run.steps.some(covers));
    const tasks = holding.flatMap(run => run.steps.filter(covers).map(step => ({ run: run.id, role: step.role, status: step.status })));
    return {
      id: requirement.id, text: requirement.text,
      state: !tasks.length ? 'not covered' : tasks.every(task => task.status === 'done') ? 'done' : 'in progress',
      tasks,
      runs: holding.map(run => ({
        id: run.id, title: run.title, status: run.status,
        branches: run.branches.map(({ repo, branch, commit }) => ({ repo, branch, ...(commit ? { commit } : {}) })),
        ...(run.check ? { check: run.check } : {})
      }))
    };
  });

  const timed: { time: number; gate: EvidenceGate }[] = [];
  (workflow.log ?? []).forEach((record, index) => {
    if (!record) return;
    const stage = stages[index]?.name ?? record.stage;
    const note = record.override ? { note: 'with failing checks' as const } : {};
    if (record.from && record.by !== 'auto') {
      // Approved since stages keep who and where, as the gates of a run do.
      timed.push({ time: record.time, gate: {
        what: 'stage', stage, at: time(record.time), ...(record.person ? { by: record.person } : {}), from: record.from, ...note,
        ...(record.person ? {} : { noPerson: noGitName })
      } });
      return;
    }
    // 'auto' is a stage that Squad completed from the runs; a name such as "team: Linh" is a person.
    const person = record.by !== undefined && record.by !== 'human';
    timed.push({ time: record.time, gate: {
      what: 'stage', stage, at: time(record.time), ...(record.by ? { by: record.by } : {}),
      ...note, ...(person ? {} : { noPerson: noStagePerson })
    } });
  });
  for (const run of runs) {
    for (const gate of run.gates ?? []) {
      const noPerson = !gate.from ? noOldGate : gate.auto ? noAutoPerson : gate.by ? undefined : noGitName;
      timed.push({ time: gate.time, gate: {
        what: gate.kind, run: run.id, runTitle: run.title, ...(gate.repo ? { repo: gate.repo } : {}), at: time(gate.time),
        ...(gate.by ? { by: gate.by } : {}), ...(gate.from ? { from: gate.from } : {}), ...(gate.client ? { client: gate.client } : {}),
        ...(gate.auto ? { auto: true } : {}),
        ...(gate.override ? { note: gate.override.state === 'failed' ? 'with failing checks' : 'not checked', reasons: gate.override.reasons } : {}),
        ...(noPerson ? { noPerson } : {})
      } });
    }
  }
  // Gates of the same millisecond keep the order they were read in: the stages in the order of the log, then the runs.
  // The gates of the runs go before the first stage of that millisecond that Squad completed, because approving a plan
  // completes the Plan stage, not the other way round. Two stages are never swapped.
  const auto = (gate: EvidenceGate) => gate.what === 'stage' && !gate.from && gate.by === 'auto';
  const ordered = timed.map((item, index) => ({ ...item, index })).sort((a, b) => a.time - b.time || a.index - b.index);
  const gates: EvidenceGate[] = [];
  for (let start = 0; start < ordered.length;) {
    let end = start;
    while (end < ordered.length && ordered[end].time === ordered[start].time) end++;
    const group = ordered.slice(start, end).map(item => item.gate);
    const stages = group.filter(gate => gate.what === 'stage'), others = group.filter(gate => gate.what !== 'stage');
    const at = stages.findIndex(auto);
    gates.push(...(at < 0 ? [...stages, ...others] : [...stages.slice(0, at), ...others, ...stages.slice(at)]));
    start = end;
  }

  const data: Evidence = {
    v: 1,
    released,
    workflow: {
      id: workflow.id, title: workflowTitle(workflow),
      ...(workflow.time ? { startedAt: time(workflow.time) } : {}), ...(releasedAt ? { releasedAt: time(releasedAt) } : {}),
      ...(workflow.issue ? { issue: { repo: workflow.issue.repo, number: workflow.issue.number, url: workflow.issue.url, title: workflow.issue.title } } : {}),
      ...(workflow.spec ? { spec: { path: workflow.spec.path, title: workflow.spec.title } } : {})
    },
    releaseCommits: (workflow.released ?? []).map(({ repo, commit, error }) => ({ repo, ...(commit ? { commit } : {}), ...(error ? { error } : {}) })),
    costUsd: Number(runs.reduce((sum, run) => sum + run.costUsd, 0).toFixed(4)),
    tries: runs.reduce((sum, run) => sum + (run.attempts ?? 0), 0),
    requirements,
    gates,
    checks: (workflow.checks ?? []).map(({ repo, command, ok, code, ms, output }) => ({ repo, command, ok, code, ms, ...(ok ? {} : { output: output.slice(-1_500) }) })),
    notCovered: {
      requirements: requirements.filter(item => !item.tasks.some(task => task.status === 'done')).map(item => item.id),
      runs: runs.flatMap((run): Evidence['notCovered']['runs'] => run.status === 'active' ? [{ id: run.id, title: run.title, state: 'active', reasons: [] }]
        : run.check && run.check.state !== 'passed' ? [{ id: run.id, title: run.title, state: run.check.state, reasons: run.check.reasons }] : []),
      gates: gates.flatMap(gate => gate.noPerson ? [{
        what: gate.what, ...(gate.stage ? { stage: gate.stage } : {}), ...(gate.run ? { run: gate.run } : {}), ...(gate.repo ? { repo: gate.repo } : {}),
        at: gate.at, why: gate.noPerson
      }] : [])
    }
  };
  const json = `${JSON.stringify(data, null, 2)}\n`;
  const sha256 = createHash('sha256').update(json, 'utf8').digest('hex');
  return { markdown: evidenceMarkdown(data, workflow, sha256), json, sha256 };
}

const checkWords: Record<string, string> = {
  passed: 'checked', unchecked: 'not checked', failed: 'checks failed', overridden: 'went ahead without passing checks', active: 'still active'
};

/** The Markdown form of the evidence file. The Checks part is the one the SDLC report has. */
function evidenceMarkdown(data: Evidence, workflow: Workflow, sha256: string): string {
  const inRepo = (repo: string | undefined) => repo && repo !== '.' ? ` (${cell(repo)})` : '';
  /** A stage that Squad completed from the runs. A stage approved since stages keep where has `from`, and its `by` is a person. */
  const automatic = (gate: EvidenceGate) => gate.what === 'stage' && !gate.from && gate.by === 'auto';
  const what = (gate: EvidenceGate) => gate.what === 'stage' ? `Stage ${cell(gate.stage ?? '')} ${automatic(gate) ? 'completed' : 'approved'}`
    : `${{ plan: 'Plan approved', merge: 'Merge', push: 'Push', deploy: 'Deploy' }[gate.what]} · ${cell(gate.runTitle ?? '')}${inRepo(gate.repo)}`;
  const who = (gate: EvidenceGate) => automatic(gate) ? 'Squad (automatic)'
    : gate.what === 'stage' && !gate.from ? gate.noPerson ? 'a person, name not recorded' : cell(gate.by ?? '')
      : !gate.from ? 'not recorded' : gate.auto ? 'automatic (setting)' : gate.by ? cell(gate.by) : 'no name in git';
  const where = (gate: EvidenceGate) => gate.from === 'vscode' ? 'VS Code' : gate.from === 'web' ? 'Operations web'
    : gate.from === 'mcp' ? `MCP${gate.client ? ` (${cell(gate.client)})` : ''}` : automatic(gate) ? '—' : 'not recorded';
  const lines: string[] = [
    `# Evidence file${data.released ? '' : ' · Draft: not released'}`,
    '',
    `Workflow ${data.workflow.id}`,
    '',
    '## Summary',
    '',
    `- Title: ${oneLine(data.workflow.title)}`,
    ...(data.workflow.issue ? [`- Issue: [${data.workflow.issue.repo}#${data.workflow.issue.number}](${data.workflow.issue.url}) · ${oneLine(data.workflow.issue.title)}`] : []),
    ...(data.workflow.spec ? [`- Spec: ${data.workflow.spec.path} · ${oneLine(data.workflow.spec.title)}`] : []),
    `- Started: ${data.workflow.startedAt ?? 'not recorded'}`,
    `- Released: ${data.workflow.releasedAt ?? (data.released ? 'not recorded' : 'not released')}`,
    `- Release commits: ${data.releaseCommits.map(item => `${item.repo}: ${item.commit ? item.commit.slice(0, 10) : `not committed (${oneLine(item.error ?? 'unknown')})`}`).join('; ') || 'none'}`,
    `- Cost: $${data.costUsd.toFixed(2)} · Tries: ${data.tries}`,
    '',
    '## Requirements',
    ''
  ];
  if (data.requirements.length) {
    lines.push('| Requirement | Tasks | State | Branches and commits | Checks |', '| --- | --- | --- | --- | --- |');
    for (const requirement of data.requirements) {
      const several = requirement.runs.length > 1;
      const branches = requirement.runs.flatMap(run => run.branches.map(branch =>
        `\`${branch.branch}\`${branch.repo !== '.' ? ` in ${cell(branch.repo)}` : ''} · ${branch.commit ? `commit ${branch.commit.slice(0, 10)}` : 'no commit'}`));
      const checks = requirement.runs.map(run => `${several ? `${cell(run.title)}: ` : ''}${checkWords[run.status === 'active' ? 'active' : run.check?.state ?? ''] ?? 'no worktree to check'}`);
      lines.push(`| ${requirement.id}: ${cell(requirement.text)} | ${requirement.tasks.map(task => `${task.role} (${task.status})`).join(', ') || '—'} | ${{ done: 'Done', 'in progress': 'In progress', 'not covered': 'Not covered' }[requirement.state]} | ${branches.join('; ') || '—'} | ${checks.join('; ') || '—'} |`);
    }
  } else lines.push('The workflow has no requirements.');
  lines.push('', '## Gates', '');
  if (data.gates.length) {
    lines.push('| When | What | Who | Where | Checks |', '| --- | --- | --- | --- | --- |');
    for (const gate of data.gates) lines.push(`| ${gate.at} | ${what(gate)} | ${who(gate)} | ${where(gate)} | ${gate.note ?? ''} |`);
  } else lines.push('No gate is recorded yet.');
  lines.push('', '## Checks', '', verifyReport(workflow.checks ?? []), '', '## What is not covered', '');
  // Stages approved before stages kept who and where are named on one line; every other gate without a person on its own.
  const stagesWithoutPerson = data.notCovered.gates.filter(gate => gate.what === 'stage' && gate.why === noStagePerson).map(gate => gate.stage);
  const open = [
    ...data.notCovered.requirements.map(id => `- ${id} has no finished task.`),
    ...data.notCovered.runs.map(run => `- Run “${oneLine(run.title)}”: ${checkWords[run.state] ?? run.state}.${run.reasons.length ? ` ${run.reasons.map(oneLine).join(' ')}` : ''}`),
    ...(stagesWithoutPerson.length ? [`- Stage approvals record that a person approved, not who or where: ${stagesWithoutPerson.join(', ')}.`] : []),
    ...data.gates.filter(gate => gate.noPerson && gate.noPerson !== noStagePerson).map(gate => `- ${what(gate)} (${gate.at}): ${gate.noPerson}`)
  ];
  lines.push(...(open.length ? open : ['Nothing.']), '', `SHA-256 of the JSON form: \`${sha256}\``);
  return `${lines.join('\n')}\n`;
}

/** The comment written back to the issue when Release is approved. */
export function releaseComment(workflow: Workflow, runs: readonly TraceRun[]): string {
  const requirements = workflow.requirements ?? [];
  const steps = runs.flatMap(run => run.steps);
  const covered = requirements.filter(requirement => steps.some(step => step.status === 'done' && mentionedRequirements(`${step.brief}\n${step.summary ?? ''}`, [requirement]).length));
  const checks = workflow.checks ?? [];
  const branches = runs.flatMap(run => run.branches);
  const override = workflow.log?.some(record => record?.override);
  return [
    '**xDev SDLC · Release approved**',
    '',
    ...branches.map(branch => `- Branch \`${branch.branch}\`${branch.repo !== '.' ? ` (${branch.repo})` : ''}${branch.commit ? ` · ${branch.commit.slice(0, 10)}` : ''}${branch.mergeRequest ? ` · ${branch.mergeRequest}` : ''}`),
    ...(requirements.length ? [`- Requirements: ${covered.length} of ${requirements.length} covered by finished tasks${covered.length < requirements.length ? ` (open: ${requirements.filter(item => !covered.includes(item)).map(item => item.id).join(', ')})` : ''}`] : []),
    ...(checks.length ? [`- Checks: ${checks.filter(check => check.ok).length} of ${checks.length} passed${override ? ' · approved with failing checks' : ''}`] : override ? ['- Verify approved without passing checks'] : []),
    '',
    'The branch is pushed with Push & MR in xDev AI; merging it closes this issue.'
  ].join('\n');
}

function cell(text: string): string {
  return oneLine(text).replace(/\|/g, '\\|').slice(0, 200);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}
