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
  /** Who approved it: 'human', 'auto' for a stage completed by Squad, or an MCP client. */
  by?: string;
  /** The stage was approved although a check failed. */
  override?: boolean;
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

export interface TraceRun {
  id: string;
  title: string;
  status: string;
  steps: { role: string; brief: string; status: string; summary?: string }[];
  branches: { repo: string; branch: string; commit?: string; pushed?: string; mergeRequest?: string }[];
  costUsd: number;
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
