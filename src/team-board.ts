import { createHash, randomUUID } from 'node:crypto';
import { kanbanColumns, stepColumn, type KanbanColumn, type KanbanSource } from './kanban';
import { runName, type RunRecord, type StepStatus } from './squad-chat';
import { stagesOf, workflowStage } from './workflow';

/**
 * The shared Squad board: each member publishes a summary of their own board to `members/<id>.json` on a git branch,
 * and teammates ask for an approval or an answer in `actions/<owner>/<id>.json`. Every file has one writer, so pushes
 * do not conflict. The owner checks each request against its own state and runs it on its own machine.
 * Everything read from the branch was written by someone else: it is parsed here, never trusted.
 */
export const teamFormat = 1;
const limits = { name: 80, title: 200, brief: 200, question: 500, answer: 2_000, draft: 8_000, runs: 30, steps: 20, tasks: 20, handled: 100, note: 300 };

export interface TeamMember { id: string; name: string }
export interface TeamStep { role: string; brief: string; status: StepStatus; question?: string }
export interface TeamRun { id: string; title: string; status: RunRecord['status']; busy: boolean; steps: TeamStep[] }
export interface TeamPlan { id: string; tasks: { role: string; brief: string }[] }
export interface TeamWorkflow {
  id: string;
  /** The stage waiting for approval, or null when every stage is approved. */
  stage: string | null;
  step: number;
  stages: number;
  issue?: string;
  /** The draft of a text or release stage, so a teammate can read what they approve. */
  draft?: string;
  draftHash?: string;
}
export type TeamResult = 'applied' | 'declined' | 'stale' | 'failed';
export interface TeamHandled { id: string; result: TeamResult; at: number; note?: string }
export interface TeamDoc {
  format: typeof teamFormat;
  member: TeamMember;
  updated: number;
  workflow?: TeamWorkflow;
  plan?: TeamPlan;
  runs: TeamRun[];
  handled: TeamHandled[];
}

export type TeamRequest =
  | { kind: 'approvePlan'; planId: string }
  | { kind: 'approveStage'; workflowId: string; step: number; draftHash: string }
  | { kind: 'answer'; runId: string; step: number; answer: string };
export type TeamAction = TeamRequest & { format: typeof teamFormat; id: string; owner: string; by: TeamMember; at: number };

const statuses: readonly StepStatus[] = ['pending', 'running', 'terminal', 'done', 'blocked', 'failed', 'skipped'];
const runStatuses: readonly RunRecord['status'][] = ['active', 'done', 'stopped'];
const idPattern = /^[\w.:-]{1,80}$/;
export const memberIdPattern = /^[0-9a-f]{12}$/;

/** A member's id on the branch: a hash of their git email, so the address itself is not published. */
export function memberId(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 12);
}

export function draftHash(draft: string): string {
  return createHash('sha256').update(draft).digest('hex').slice(0, 16);
}

const firstLine = (text: string, length: number) => {
  const line = text.trim().split('\n', 1)[0] ?? '';
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
};
const clip = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;

/** This member's board as published: no prompts, transcripts, diffs, profiles, or accounts. */
export function teamDoc(source: KanbanSource, member: TeamMember, handled: TeamHandled[], now = Date.now()): TeamDoc {
  const busy = new Set(source.busyRuns);
  const runs = source.runs.filter(run => !run.combinedInto)
    .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.time - a.time)
    .slice(0, limits.runs)
    .map((run): TeamRun => ({
      id: run.id, title: firstLine(runName(run), limits.title), status: run.status, busy: busy.has(run.id),
      steps: run.steps.slice(0, limits.steps).map(step => ({
        role: step.role, brief: firstLine(step.brief, limits.brief), status: step.status,
        ...(step.status === 'blocked' && step.question ? { question: clip(step.question, limits.question) } : {})
      }))
    }));
  const workflow = source.workflow;
  const stage = workflowStage(workflow);
  return {
    format: teamFormat, member, updated: now, runs, handled: handled.slice(-limits.handled),
    ...(source.plan ? { plan: { id: source.plan.id, tasks: source.plan.jobs.slice(0, limits.tasks).map(job => ({ role: job.role, brief: firstLine(job.brief, limits.brief) })) } } : {}),
    ...(workflow ? {
      workflow: {
        id: workflow.id, stage: stage?.name ?? null, step: workflow.approved.length, stages: stagesOf(workflow).length,
        ...(workflow.issue ? { issue: firstLine(`${workflow.issue.repo}#${workflow.issue.number}: ${workflow.issue.title}`, limits.title) } : {}),
        ...(stage && workflow.draft && (stage.kind === 'text' || stage.kind === 'release')
          ? { draft: clip(workflow.draft, limits.draft), draftHash: draftHash(workflow.draft) } : {})
      }
    } : {})
  };
}

/** The published board without its time stamp, to tell whether anything changed since the last publish. */
export function teamDocKey(doc: TeamDoc): string {
  return JSON.stringify({ ...doc, updated: 0 });
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown, length: number): string | undefined => typeof value === 'string' && value.trim() ? clip(value, length) : undefined;
const id = (value: unknown): string | undefined => typeof value === 'string' && idPattern.test(value) ? value : undefined;
const count = (value: unknown, max = 1_000): number | undefined => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max ? value as number : undefined;
const time = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
const list = (value: unknown, max: number): unknown[] => Array.isArray(value) ? value.slice(0, max) : [];

function parseMember(value: unknown): TeamMember | undefined {
  const member = object(value);
  const memberIdValue = typeof member?.id === 'string' && memberIdPattern.test(member.id) ? member.id : undefined;
  const name = text(member?.name, limits.name);
  return memberIdValue && name ? { id: memberIdValue, name } : undefined;
}

/** A teammate's board, read from `members/<id>.json`; undefined when it does not parse or names another member. */
export function parseTeamDoc(raw: string, fileId: string): TeamDoc | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const doc = object(value);
  const member = parseMember(doc?.member);
  if (!doc || doc.format !== teamFormat || !member || member.id !== fileId) return undefined;
  const runs = list(doc.runs, limits.runs).flatMap((item): TeamRun[] => {
    const run = object(item);
    const runId = id(run?.id);
    const status = runStatuses.find(candidate => candidate === run?.status);
    if (!run || !runId || !status) return [];
    const steps = list(run.steps, limits.steps).flatMap((entry): TeamStep[] => {
      const step = object(entry);
      const role = text(step?.role, limits.name);
      const stepStatus = statuses.find(candidate => candidate === step?.status);
      if (!step || !role || !stepStatus) return [];
      const question = text(step.question, limits.question);
      return [{ role, brief: text(step.brief, limits.brief) ?? '', status: stepStatus, ...(question ? { question } : {}) }];
    });
    return [{ id: runId, title: text(run.title, limits.title) ?? runId, status, busy: run.busy === true, steps }];
  });
  const planValue = object(doc.plan);
  const planId = id(planValue?.id);
  const plan = planValue && planId ? {
    id: planId,
    tasks: list(planValue.tasks, limits.tasks).flatMap(entry => {
      const task = object(entry);
      const role = text(task?.role, limits.name);
      return role ? [{ role, brief: text(task?.brief, limits.brief) ?? '' }] : [];
    })
  } : undefined;
  const workflowValue = object(doc.workflow);
  const workflowId = id(workflowValue?.id);
  const step = count(workflowValue?.step, 20);
  const stages = count(workflowValue?.stages, 20);
  let workflow: TeamWorkflow | undefined;
  if (workflowValue && workflowId && step !== undefined && stages !== undefined) {
    const draft = text(workflowValue.draft, limits.draft);
    const hash = typeof workflowValue.draftHash === 'string' && /^[0-9a-f]{16}$/.test(workflowValue.draftHash) ? workflowValue.draftHash : undefined;
    const issue = text(workflowValue.issue, limits.title);
    workflow = {
      id: workflowId, stage: text(workflowValue.stage, limits.name) ?? null, step, stages,
      ...(issue ? { issue } : {}), ...(draft && hash ? { draft, draftHash: hash } : {})
    };
  }
  const handled = list(doc.handled, limits.handled).flatMap((entry): TeamHandled[] => {
    const item = object(entry);
    const handledId = id(item?.id);
    const result = (['applied', 'declined', 'stale', 'failed'] as const).find(candidate => candidate === item?.result);
    const note = text(item?.note, limits.note);
    return handledId && result ? [{ id: handledId, result, at: time(item?.at), ...(note ? { note } : {}) }] : [];
  });
  return { format: teamFormat, member, updated: time(doc.updated), runs, handled, ...(plan ? { plan } : {}), ...(workflow ? { workflow } : {}) };
}

/** A request from a teammate, read from `actions/<owner>/<id>.json`; undefined when it does not parse or its path disagrees. */
export function parseTeamAction(raw: string, owner: string, fileId: string): TeamAction | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const action = object(value);
  const by = parseMember(action?.by);
  if (!action || action.format !== teamFormat || action.owner !== owner || action.id !== fileId || !id(fileId) || !by || by.id === owner) return undefined;
  const base = { format: teamFormat, id: fileId, owner, by, at: time(action.at) } as const;
  if (action.kind === 'approvePlan') {
    const planId = id(action.planId);
    return planId ? { ...base, kind: 'approvePlan', planId } : undefined;
  }
  if (action.kind === 'approveStage') {
    const workflowId = id(action.workflowId);
    const step = count(action.step, 20);
    const hash = typeof action.draftHash === 'string' && /^[0-9a-f]{16}$/.test(action.draftHash) ? action.draftHash : undefined;
    return workflowId && step !== undefined && hash ? { ...base, kind: 'approveStage', workflowId, step, draftHash: hash } : undefined;
  }
  if (action.kind === 'answer') {
    const runId = id(action.runId);
    const step = count(action.step, limits.steps);
    const answer = typeof action.answer === 'string' && action.answer.trim() && action.answer.length <= limits.answer ? action.answer.trim() : undefined;
    return runId && step !== undefined && answer ? { ...base, kind: 'answer', runId, step, answer } : undefined;
  }
  return undefined;
}

/** A new request to `owner`. */
export function teamAction(request: TeamRequest, owner: string, by: TeamMember, now = Date.now()): TeamAction {
  if (request.kind === 'answer' && (!request.answer.trim() || request.answer.length > limits.answer)) {
    throw new Error(`An answer needs 1 to ${limits.answer} characters.`);
  }
  return { ...request, ...(request.kind === 'answer' ? { answer: request.answer.trim() } : {}), format: teamFormat, id: `${now.toString(36)}-${randomUUID().slice(0, 8)}`, owner, by, at: now };
}

/** Whether a teammate's request still fits the owner's board, and what it does, in words for the owner. */
export function checkTeamAction(action: TeamAction, source: KanbanSource): { ok: true; summary: string } | { ok: false; reason: string } {
  const who = action.by.name;
  if (action.kind === 'approvePlan') {
    if (source.plan?.id !== action.planId) return { ok: false, reason: 'The plan is no longer waiting for approval.' };
    return { ok: true, summary: `${who} approves your plan (${source.plan.jobs.length} task${source.plan.jobs.length === 1 ? '' : 's'}). Its tasks start on this machine.` };
  }
  if (action.kind === 'approveStage') {
    const workflow = source.workflow;
    const stage = workflowStage(workflow);
    if (!workflow || workflow.id !== action.workflowId || workflow.approved.length !== action.step || !stage) return { ok: false, reason: 'The workflow has moved on.' };
    if (stage.kind !== 'text' && stage.kind !== 'release') return { ok: false, reason: `${stage.name} is not approved from a draft.` };
    if (!workflow.draft || draftHash(workflow.draft) !== action.draftHash) return { ok: false, reason: `The ${stage.name} draft has changed since ${who} read it.` };
    return { ok: true, summary: `${who} approves ${stage.name} of your workflow${stage.kind === 'release' ? ': the changelog is written and committed' : ''}.` };
  }
  const run = source.runs.find(candidate => candidate.id === action.runId);
  const step = run?.steps[action.step];
  if (!run || run.status !== 'active' || !step) return { ok: false, reason: 'The run is finished or gone.' };
  if (step.status !== 'blocked' || !step.question) return { ok: false, reason: `${step.role} no longer waits for an answer.` };
  if (run.steps.findIndex(other => other.status !== 'done' && other.status !== 'skipped') !== action.step) return { ok: false, reason: 'The run has moved to another step.' };
  if (source.busyRuns.includes(run.id)) return { ok: false, reason: 'Another step of the run is working.' };
  return { ok: true, summary: `${who} answers ${step.role} on “${firstLine(runName(run), 80)}”: “${firstLine(action.answer, 200)}”. The step continues on this machine.` };
}

/** Requests for `owner` that it has not handled yet, oldest first. */
export function pendingTeamActions(actions: TeamAction[], handled: readonly TeamHandled[]): TeamAction[] {
  const done = new Set(handled.map(item => item.id));
  return actions.filter(action => !done.has(action.id)).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

export interface TeamCard {
  /** `team:<member>:plan:<planId>:<i>` or `team:<member>:step:<runId>:<i>`. */
  id: string;
  member: string;
  owner: string;
  column: KanbanColumn;
  role: string;
  brief: string;
  status: StepStatus | 'planned';
  title: string;
  question?: string;
  /** The one request a teammate can make by moving this card, always to Running. */
  request?: 'approvePlan' | 'answer';
}

export interface TeamBoard {
  members: { id: string; name: string; updated: number; workflow?: TeamWorkflow; requested: number }[];
  columns: { id: KanbanColumn; title: string; cards: TeamCard[] }[];
}

/** Teammates' boards as one set of columns. `requested` counts this member's requests each owner has not handled yet. */
export function teamBoard(docs: TeamDoc[], me: string, sent: readonly TeamAction[] = []): TeamBoard {
  const cards: TeamCard[] = [];
  const others = docs.filter(doc => doc.member.id !== me).sort((a, b) => a.member.name.localeCompare(b.member.name));
  for (const doc of others) {
    const owner = doc.member;
    for (const [index, task] of (doc.plan?.tasks ?? []).entries()) {
      cards.push({
        id: `team:${owner.id}:plan:${doc.plan!.id}:${index}`, member: owner.id, owner: owner.name, column: 'backlog',
        role: task.role, brief: task.brief, status: 'planned', title: 'Plan waiting for approval', request: 'approvePlan'
      });
    }
    for (const run of doc.runs) {
      const current = run.steps.findIndex(step => step.status !== 'done' && step.status !== 'skipped');
      for (const [index, step] of run.steps.entries()) {
        const record = { status: run.status } as RunRecord;
        const card: TeamCard = {
          id: `team:${owner.id}:step:${run.id}:${index}`, member: owner.id, owner: owner.name,
          column: stepColumn(record, step.status, index === current, run.busy), role: step.role, brief: step.brief, status: step.status, title: run.title,
          ...(step.question ? { question: step.question } : {})
        };
        if (run.status === 'active' && !run.busy && index === current && step.status === 'blocked' && step.question) card.request = 'answer';
        cards.push(card);
      }
    }
  }
  return {
    members: others.map(doc => {
      const handled = new Set(doc.handled.map(item => item.id));
      return {
        id: doc.member.id, name: doc.member.name, updated: doc.updated, ...(doc.workflow ? { workflow: doc.workflow } : {}),
        requested: sent.filter(action => action.owner === doc.member.id && !handled.has(action.id)).length
      };
    }),
    columns: kanbanColumns.map(({ id: columnId, title }) => ({ id: columnId, title, cards: cards.filter(card => card.column === columnId) }))
  };
}

/** One member's published board in a line: what they work on and what waits there. */
export interface TeamMemberSummary {
  id: string;
  name: string;
  /** This machine's own member. */
  me: boolean;
  updated: number;
  /** Nothing published for more than a day: the numbers may be old. */
  stale: boolean;
  workflow?: { stage: string | null; step: number; stages: number; issue?: string; draftWaiting: boolean };
  planTasks: number;
  runs: { active: number; working: number; blocked: number; failed: number; done: number };
  /** What waits for a person on that board, most urgent first. */
  waiting: string[];
}

const staleAfterMs = 24 * 60 * 60 * 1000;

/** Every member's board in a line, this member first, then by name. Built only from what the branch holds. */
export function teamSummary(docs: readonly TeamDoc[], me: string, now = Date.now()): TeamMemberSummary[] {
  return [...docs].sort((a, b) => Number(b.member.id === me) - Number(a.member.id === me) || a.member.name.localeCompare(b.member.name)).map(doc => {
    const runs = { active: 0, working: 0, blocked: 0, failed: 0, done: 0 };
    const waiting: string[] = [];
    for (const run of doc.runs) {
      if (run.status === 'done') runs.done++;
      if (run.status !== 'active') continue;
      runs.active++;
      if (run.busy) {
        runs.working++;
        continue;
      }
      const step = run.steps.find(item => item.status !== 'done' && item.status !== 'skipped');
      if (step?.status === 'blocked') {
        runs.blocked++;
        waiting.push(`${step.role} of “${clip(run.title, 60)}” asks: ${clip(step.question ?? 'needs an answer', 160)}`);
      } else if (step?.status === 'failed') {
        runs.failed++;
        waiting.push(`${step.role} of “${clip(run.title, 60)}” failed`);
      }
    }
    if (doc.plan) waiting.push(`A plan of ${doc.plan.tasks.length} task${doc.plan.tasks.length === 1 ? '' : 's'} waits for approval`);
    if (doc.workflow?.stage && doc.workflow.draftHash) waiting.push(`The ${doc.workflow.stage} stage has a draft to approve`);
    return {
      id: doc.member.id, name: doc.member.name, me: doc.member.id === me, updated: doc.updated, stale: now - doc.updated > staleAfterMs,
      ...(doc.workflow ? {
        workflow: {
          stage: doc.workflow.stage, step: doc.workflow.step, stages: doc.workflow.stages, draftWaiting: Boolean(doc.workflow.draftHash),
          ...(doc.workflow.issue ? { issue: doc.workflow.issue } : {})
        }
      } : {}),
      planTasks: doc.plan?.tasks.length ?? 0, runs, waiting
    };
  });
}

/** The request that moving a teammate's card to Running stands for, checked against their published board. */
export function teamCardRequest(docs: TeamDoc[], cardId: unknown, answer?: string): { owner: string; request: TeamRequest } | { error: string } {
  const match = typeof cardId === 'string' ? /^team:([0-9a-f]{12}):(plan|step):([\w.:-]+):(\d+)$/.exec(cardId) : null;
  const doc = match && docs.find(item => item.member.id === match[1]);
  if (!match || !doc) return { error: 'This task has changed. The board is up to date now.' };
  const [, owner, kind, target, indexText] = match;
  if (kind === 'plan') {
    return doc.plan?.id === target ? { owner, request: { kind: 'approvePlan', planId: target } } : { error: 'The plan is no longer waiting for approval.' };
  }
  const run = doc.runs.find(item => item.id === target);
  const index = Number(indexText);
  const step = run?.steps[index];
  const current = run?.steps.findIndex(item => item.status !== 'done' && item.status !== 'skipped');
  if (!run || !step || run.status !== 'active' || run.busy || current !== index || step.status !== 'blocked' || !step.question) {
    return { error: `Only ${doc.member.name} can move this task. You can approve their plan, approve a stage, or answer a question.` };
  }
  if (!answer?.trim()) return { error: 'Write an answer first.' };
  return { owner, request: { kind: 'answer', runId: run.id, step: index, answer } };
}

/** Paths on the branch. */
export const teamPaths = {
  member: (memberIdValue: string) => `members/${memberIdValue}.json`,
  action: (owner: string, actionId: string) => `actions/${owner}/${actionId}.json`,
  /** `members/<id>.json` → id */
  memberOf: (path: string) => /^members\/([0-9a-f]{12})\.json$/.exec(path)?.[1],
  /** `actions/<owner>/<id>.json` → [owner, id] */
  actionOf: (path: string) => {
    const match = /^actions\/([0-9a-f]{12})\/([\w.:-]{1,80})\.json$/.exec(path);
    return match ? { owner: match[1], id: match[2] } : undefined;
  }
};
