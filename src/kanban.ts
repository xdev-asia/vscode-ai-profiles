import { runCheck, type RunCheck } from './run-check';
import { runName, type RunRecord, type StepStatus } from './squad-chat';
import { workflowStage, type Workflow } from './workflow';

/** The Squad board's columns, in order. A card's column comes from its step's status; moving it runs a Squad action. */
export const kanbanColumns = [
  { id: 'backlog', title: 'Backlog' },
  { id: 'running', title: 'Running' },
  { id: 'blocked', title: 'Blocked' },
  { id: 'review', title: 'Review' },
  { id: 'done', title: 'Done' }
] as const;

export type KanbanColumn = typeof kanbanColumns[number]['id'];

export interface KanbanCard {
  /** `plan:<planId>:<index>` for a task of the plan waiting for approval, `step:<runId>:<index>` for a run's step. */
  id: string;
  kind: 'plan' | 'step';
  column: KanbanColumn;
  role: string;
  brief: string;
  profile: string;
  /** The step's status, or 'planned' for a task of the pending plan. */
  status: StepStatus | 'planned';
  /** The run's title, or the plan's request. */
  title: string;
  planId?: string;
  runId?: string;
  index: number;
  /** The run's step that works next: only this one can start. */
  current?: boolean;
  /** A step of this run is working now. */
  busy?: boolean;
  runStatus?: RunRecord['status'];
  /** The run's check state, for a run that is not active. */
  check?: RunCheck;
  summary?: string;
  question?: string;
  branch?: string;
  /** The columns this card can be moved to. */
  moves: KanbanColumn[];
}

export interface KanbanBoard {
  columns: { id: KanbanColumn; title: string; cards: KanbanCard[] }[];
  workflow?: { stage: string | null; issue?: string };
}

/** What the board reads from SquadChat.snapshot(). */
export interface KanbanSource {
  runs: RunRecord[];
  plan?: { id: string; jobs: { role: string; brief: string; profile: string }[] };
  busyRuns: string[];
  workflow?: Workflow;
}

export type KanbanAction =
  | { action: 'approvePlan'; planId: string }
  | { action: 'runStep'; runId: string }
  | { action: 'answer'; runId: string; question: string }
  | { action: 'skip'; runId: string; confirm: string }
  | { action: 'finish'; runId: string; confirm: string }
  | { action: 'stop'; runId: string; confirm: string };

const short = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;

export function stepColumn(run: RunRecord, status: StepStatus, current: boolean, busy: boolean): KanbanColumn {
  if (run.status !== 'active') return 'done';
  if (status === 'running' || status === 'terminal' || (busy && current)) return 'running';
  if (status === 'blocked' || status === 'failed') return 'blocked';
  if (status === 'done' || status === 'skipped') return 'review';
  return 'backlog';
}

/** The board for a Squad snapshot. Runs merged into a combined run are left out: the combined run shows their work. */
export function kanbanBoard(source: KanbanSource): KanbanBoard {
  const cards: KanbanCard[] = [];
  const plan = source.plan;
  if (plan) {
    for (const [index, job] of plan.jobs.entries()) {
      const card: KanbanCard = {
        id: `plan:${plan.id}:${index}`, kind: 'plan', column: 'backlog', role: job.role, brief: job.brief, profile: job.profile,
        status: 'planned', title: 'Plan waiting for approval', planId: plan.id, index, moves: []
      };
      card.moves = kanbanColumns.map(column => column.id).filter(to => !('error' in kanbanMove(card, to)) && to !== card.column);
      cards.push(card);
    }
  }
  const busy = new Set(source.busyRuns);
  for (const run of source.runs) {
    if (run.combinedInto) continue;
    const current = run.steps.findIndex(step => step.status !== 'done' && step.status !== 'skipped');
    const check = run.status === 'active' ? undefined : runCheck(run);
    for (const [index, step] of run.steps.entries()) {
      const card: KanbanCard = {
        id: `step:${run.id}:${index}`, kind: 'step', role: step.role, brief: step.brief, profile: step.profile, status: step.status,
        title: runName(run), runId: run.id, index, current: run.status === 'active' && index === current, busy: busy.has(run.id),
        runStatus: run.status, column: stepColumn(run, step.status, index === current, busy.has(run.id)), moves: [],
        ...(step.summary ? { summary: short(step.summary, 400) } : {}),
        ...(step.question ? { question: step.question } : {}),
        ...(run.trees?.[0]?.branch ? { branch: run.trees[0].branch } : {}),
        ...(check ? { check } : {})
      };
      const remaining = run.steps.filter(other => other.status !== 'done' && other.status !== 'skipped').length;
      card.moves = kanbanColumns.map(column => column.id).filter(to => to !== card.column && !('error' in kanbanMove(card, to, remaining)));
      cards.push(card);
    }
  }
  const workflow = source.workflow;
  return {
    columns: kanbanColumns.map(({ id, title }) => ({ id, title, cards: cards.filter(card => card.column === id) })),
    ...(workflow ? { workflow: { stage: workflowStage(workflow)?.name ?? null, ...(workflow.issue?.title ? { issue: workflow.issue.title } : {}) } } : {})
  };
}

/**
 * The Squad action that moving `card` to `to` stands for, or why the move is not possible.
 * `remaining` is the number of the run's steps that are not done or skipped, for the confirmation of a finish.
 */
export function kanbanMove(card: KanbanCard, to: KanbanColumn, remaining = 0): KanbanAction | { error: string } {
  if (card.column === to) return { error: 'The card is already in this column.' };
  if (card.kind === 'plan') {
    return to === 'running' && card.planId ? { action: 'approvePlan', planId: card.planId }
      : { error: 'Approve the plan by moving a task to Running; its tasks become runs.' };
  }
  const runId = card.runId!;
  if (card.runStatus !== 'active') return { error: 'This run is finished. Start new work from Squad chat.' };
  if (card.column === 'running') {
    if (card.status === 'terminal') return { error: 'This step works in a terminal: mark it done in Squad chat.' };
    return to === 'backlog' ? { action: 'stop', runId, confirm: `Stop ${card.role} on “${card.title}”? The step goes back to the backlog.` }
      : { error: 'A working step can only be stopped: move it to Backlog.' };
  }
  if (card.busy) return { error: 'Another step of this run is working. Wait for it, or stop it first.' };
  if (to === 'running') {
    if (!card.current) return { error: 'Steps of a run work in order: an earlier step of this run comes first.' };
    if (card.status === 'blocked' && card.question) return { action: 'answer', runId, question: card.question };
    if (card.status === 'pending' || card.status === 'failed' || card.status === 'blocked') return { action: 'runStep', runId };
    return { error: 'This step cannot start from here.' };
  }
  if (to === 'done') {
    if (card.column === 'review') {
      return {
        action: 'finish', runId,
        confirm: `Finish “${card.title}” now and commit its worktree?${remaining ? ` ${remaining} remaining step${remaining > 1 ? 's are' : ' is'} skipped.` : ''}`
      };
    }
    if (card.current) return { action: 'skip', runId, confirm: `Skip ${card.role} on “${card.title}”? The run continues with its next step.` };
    return { error: 'Only the run’s next step can be skipped.' };
  }
  return { error: `A step cannot be moved to ${kanbanColumns.find(column => column.id === to)?.title ?? to} by hand.` };
}

/** Finds a card on the board by id, so a move from the webview is checked against the extension's own state. */
export function findCard(board: KanbanBoard, id: unknown): KanbanCard | undefined {
  return typeof id === 'string' ? board.columns.flatMap(column => column.cards).find(card => card.id === id) : undefined;
}

/** The number of steps of the card's run that are not done or skipped. */
export function remainingSteps(board: KanbanBoard, runId: string | undefined): number {
  return board.columns.flatMap(column => column.cards)
    .filter(card => card.runId === runId && card.status !== 'done' && card.status !== 'skipped').length;
}

/** The board page. Kept free of the VS Code API so tests can render it. */
export function kanbanPage({ cspSource, nonce, script, style }: { cspSource: string; nonce: string; script: string; style: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'">
  <link rel="stylesheet" href="${style}">
  <title>Squad Board</title>
</head>
<body>
  <header class="top">
    <h1>Squad board</h1>
    <p id="workflow" class="subtle" hidden></p>
    <p id="status" class="subtle" role="status" aria-live="polite"></p>
  </header>
  <main id="board" class="board">${kanbanColumns.map(({ id, title }) => `
    <section class="column" data-column="${id}" aria-labelledby="column-${id}">
      <h2 id="column-${id}">${title} <span class="count" data-count="${id}">0</span></h2>
      <ol class="cards" data-cards="${id}"></ol>
    </section>`).join('')}
  </main>
  <aside id="watch" class="watch" role="complementary" aria-labelledby="watch-title" hidden>
    <header class="watch-head">
      <h2 id="watch-title">Task</h2>
      <button id="watch-close" class="link" type="button" aria-label="Close the live view">Close</button>
    </header>
    <p id="watch-meta" class="subtle"></p>
    <p id="watch-state" class="subtle" role="status" aria-live="polite"></p>
    <p id="watch-brief" class="watch-brief"></p>
    <ol id="watch-log" class="watch-log" aria-label="What the worker does" tabindex="0"></ol>
    <p id="watch-note" class="subtle"></p>
  </aside>
  <section id="team" class="team" aria-labelledby="team-title">
    <header class="top team-head">
      <h1 id="team-title">Team</h1>
      <p id="team-status" class="subtle" role="status" aria-live="polite"></p>
      <button id="team-sync" class="link" type="button" hidden>Sync now</button>
      <button id="team-settings" class="link" type="button">Team settings</button>
    </header>
    <p id="team-off" class="subtle">Share this board with your team through a branch of this repository: turn on <code>xdevAi.squad.team.enabled</code>. Teammates see your tasks and can approve your plan or a stage, or answer a question; each request runs on your machine after you accept it.</p>
    <ul id="team-members" class="members"></ul>
    <div id="team-board" class="board team-board" hidden>${kanbanColumns.map(({ id, title }) => `
      <section class="column" data-team-column="${id}" aria-label="Team: ${title}">
        <h2>${title} <span class="count" data-team-count="${id}">0</span></h2>
        <ol class="cards" data-team-cards="${id}"></ol>
      </section>`).join('')}
    </div>
  </section>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}
