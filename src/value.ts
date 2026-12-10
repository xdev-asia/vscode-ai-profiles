/**
 * The measured figures of each change, as the page "Giá trị" of the operations web shows them and
 * xdev_workflow_metrics returns them. A change is the runs of one request: a workflow with its runs, the tasks of one
 * parallel plan, or a run alone, each with the runs that were merged into one of its own. The server works out the
 * same figures from what machines send (`valueRows()` in server/value.cjs), and a test holds the two equal.
 * Nothing here is an estimate: a figure that cannot be measured is null, with the reason. Kept free of the VS Code API.
 */
import { shownCheck, type RunCheckState } from './run-check';
import type { RunRecord } from './squad-chat';
import type { Workflow } from './workflow';

/**
 * Why a change is not set against a baseline: a run still works, a run that needs delivery was not merged or pushed
 * after its last commit (or was, by an older version that kept no time: `unknownDelivery`), or the check is not passed.
 */
export type ChangeReason = 'active' | 'notDelivered' | 'unknownDelivery' | 'failed' | 'unchecked' | 'overridden';

export interface ChangeFigures {
  kind: 'workflow' | 'run';
  /** The workflow's id, or the id of the change's first run. */
  id: string;
  title: string;
  /** The change's runs, the earliest first. */
  runs: string[];
  requestedAt: string;
  /** 'plan' when no workflow time is kept: the clock starts when the plan of the first run was approved. */
  requestedFrom: 'workflow' | 'plan';
  /** The latest merge or push of the runs that need delivery. */
  deliveredAt: string | null;
  leadMs: number | null;
  /** The longest run: the sum of its steps' time. */
  workerMs: number;
  /** The lead time without the worker time: the most the change waited for a person. */
  waitMs: number | null;
  costUsd: number;
  /** A step used tokens and reports no cost, so the cost is too low. */
  costMissing: boolean;
  tries: number;
  /** The steps that ran. */
  steps: number;
  check: RunCheckState;
  /** Delivered, and its check passed: a change that may be set against a baseline. */
  counted: boolean;
  reason: ChangeReason | null;
}

/** Worst first: the check of a change is the worst check of the runs that need delivery. */
const checkOrder: readonly RunCheckState[] = ['failed', 'unchecked', 'overridden', 'passed'];
const defined = <T>(value: T | undefined): value is T => value !== undefined;
const iso = (time: number | undefined) => time === undefined ? null : new Date(time).toISOString();

function clip(text: string, limit: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= limit ? line : `${line.slice(0, limit - 1)}…`;
}

/**
 * When a run was delivered: the latest time its worktrees were merged or pushed, when every one of them was merged
 * or pushed at or after the run's last commit. An active run, a run without a worktree, and a run that changed after
 * its push have none. No new time is recorded: these are the times `recordPush()` and `recordMerge()` keep.
 */
export function deliveryTime(run: RunRecord): number | undefined {
  const trees = run.trees ?? [];
  if (run.status === 'active' || !trees.length) return undefined;
  const since = run.finished ?? run.time;
  const times = trees.map(tree => Math.max(tree.merged ?? 0, tree.pushed?.time ?? 0));
  return times.every(time => time > 0 && time >= since) ? Math.max(...times) : undefined;
}

/** What a step used, as the operations web is sent it: a step that used anything ran at least once. */
function stepUse(step: RunRecord['steps'][number]): { ran: boolean; tries: number } {
  const ran = Boolean(step.attempts || step.costUsd || step.tokens || step.ms);
  return { ran, tries: step.attempts ?? (ran ? 1 : 0) };
}

function figures(group: readonly RunRecord[], workflow: Workflow | undefined): ChangeFigures {
  const runs = [...group].sort((a, b) => a.time - b.time);
  const ids = new Set(runs.map(run => run.id));
  const first = runs[0];
  // A run that was merged into another run of this change is delivered with it.
  const due = runs.filter(run => run.trees?.length && !(run.combinedInto && run.combinedInto !== run.id && ids.has(run.combinedInto)));
  const active = runs.some(run => run.status === 'active');
  const times = due.map(deliveryTime);
  const delivered = !active && due.length && times.every(defined) ? Math.max(...times.filter(defined)) : undefined;
  const requested = workflow?.time ?? first.time;
  const leadMs = delivered === undefined ? null : delivered - requested;
  const workerMs = Math.max(0, ...runs.map(run => run.steps.reduce((sum, step) => sum + (step.ms ?? 0), 0)));
  const check = due.length
    ? checkOrder[Math.min(...due.map(run => checkOrder.indexOf(shownCheck(run)?.state ?? 'unchecked')))]
    : 'unchecked';
  const missing = due.filter((_, index) => times[index] === undefined);
  const linked = (run: RunRecord) => Boolean(run.trees?.some(tree => tree.pushed?.url));
  const reason: ChangeReason | null = active ? 'active'
    : !due.length ? 'notDelivered'
      : missing.length ? (missing.every(linked) ? 'unknownDelivery' : 'notDelivered')
        : check === 'passed' ? null : check;
  const cost = runs.reduce((sum, run) => sum + Math.max(run.costUsd ?? 0, run.steps.reduce((steps, step) => steps + (step.costUsd ?? 0), 0)), 0);
  const used = runs.flatMap(run => run.steps.map(stepUse));
  return {
    kind: workflow ? 'workflow' : 'run', id: workflow?.id ?? first.id,
    title: workflow ? workflow.issue?.title ?? workflow.spec?.title ?? clip(workflow.brief, 120) : clip(first.title ?? first.prompt, 120),
    runs: runs.map(run => run.id), requestedAt: iso(requested)!, requestedFrom: workflow?.time !== undefined ? 'workflow' : 'plan',
    deliveredAt: iso(delivered), leadMs, workerMs, waitMs: leadMs === null ? null : Math.max(0, leadMs - workerMs),
    costUsd: Math.round(cost * 1e4) / 1e4, costMissing: runs.some(run => run.steps.some(step => (step.tokens ?? 0) > 0 && !((step.costUsd ?? 0) > 0))),
    tries: used.reduce((sum, item) => sum + item.tries, 0), steps: used.filter(item => item.ran).length,
    check, counted: reason === null, reason
  };
}

/**
 * The changes of this window, the newest request first: the runs this machine keeps, grouped by the workflow that
 * lists them, the parallel plan they are tasks of, and the run they were merged into. A workflow without a run kept
 * here is no change yet.
 */
export function changeFigures(runs: readonly RunRecord[], workflow: Workflow | undefined): ChangeFigures[] {
  const parent = runs.map((_, index) => index);
  const find = (index: number): number => parent[index] === index ? index : (parent[index] = find(parent[index]));
  const join = (one: number, other: number) => { parent[find(other)] = find(one); };
  const at = new Map(runs.map((run, index) => [run.id, index]));
  const plans = new Map<string, number>();
  runs.forEach((run, index) => {
    if (run.batch) {
      const firstTask = plans.get(run.batch);
      if (firstTask === undefined) plans.set(run.batch, index);
      else join(firstTask, index);
    }
    const into = run.combinedInto ? at.get(run.combinedInto) : undefined;
    if (into !== undefined) join(into, index);
  });
  const listed = (workflow?.runs ?? []).map(id => at.get(id)).filter(defined);
  for (const index of listed.slice(1)) join(listed[0], index);
  const flow = listed.length ? find(listed[0]) : undefined;
  const groups = new Map<number, RunRecord[]>();
  runs.forEach((run, index) => groups.set(find(index), [...(groups.get(find(index)) ?? []), run]));
  return [...groups].map(([root, group]) => figures(group, root === flow ? workflow : undefined))
    .sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
}
