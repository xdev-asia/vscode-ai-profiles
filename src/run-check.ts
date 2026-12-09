// The check state of a run: whether anything checked the work, apart from the workers' own reports.
import type { DeliveryPlan, RunRecord } from './squad-chat';

export type RunCheckState = 'unchecked' | 'passed' | 'failed' | 'overridden';

export interface RunCheck {
  state: RunCheckState;
  /** One line each: what was not checked, what failed, or what the person confirmed past. */
  reasons: string[];
}

const reasonLimit = 200;
const noTests = /not run|did not run|could not run|no tests|skipped/i;

const line = (text: string): string => {
  const flat = text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  return flat.length > reasonLimit ? `${flat.slice(0, reasonLimit - 1)}…` : flat;
};

/** The check state of a run. A worker's own report never makes a run passed; only the verify commands do. */
export function runCheck(run: RunRecord): RunCheck {
  const steps = run.steps ?? [];
  const verify = run.verify && !run.verify.running ? run.verify : undefined;
  const lastEnded = steps.reduce((latest, step) => Math.max(latest, step.ended ?? 0), 0);
  const fresh = Boolean(verify) && (verify?.time ?? 0) >= lastEnded;
  const failed = verify?.checks?.filter(check => check.ok === false) ?? [];
  const decided = (): RunCheck | undefined => {
    if (!verify) return undefined;
    if (failed.length) return { state: 'failed', reasons: failed.map(check => line(`${check.command} failed${check.code === null || check.code === undefined ? '' : ` with exit code ${check.code}`}.`)) };
    if (fresh && verify.checks?.length) return { state: 'passed', reasons: [] };
    return undefined;
  };

  // An override covers the work that existed when the person confirmed; a step that ended later is not covered.
  const override = run.override && lastEnded <= run.override.time ? run.override : undefined;
  if (override) {
    if (verify && verify.time > override.time) {
      const later = decided();
      if (later) return later;
    }
    return { state: 'overridden', reasons: override.reasons.map(line) };
  }
  if (fresh) {
    const now = decided();
    if (now) return now;
  }

  const reasons: string[] = [];
  if (!verify?.checks?.length) reasons.push('No verify command ran on this run.');
  else if (!fresh) reasons.push('The verify commands ran before the last step.');
  steps.forEach((step, index) => {
    if (step.status === 'done' && (!step.tests?.trim() || noTests.test(step.tests))) reasons.push(line(`${step.role} step ${index + 1} reported no tests.`));
    if (step.status === 'skipped' && step.role === 'Tests') reasons.push('The Tests step was skipped.');
  });
  return { state: 'unchecked', reasons };
}

const shownReasons = 8;

/**
 * Warns on a merge or push of a run that is not checked or failed its checks: the title and detail say so, and
 * confirming first calls onConfirm (which records it). A passed or overridden run keeps its plan as it is.
 */
export function guardDelivery(plan: DeliveryPlan, check: RunCheck, action: 'merge' | 'push', onConfirm: (check: RunCheck) => Promise<void>): DeliveryPlan {
  if (check.state !== 'unchecked' && check.state !== 'failed') return plan;
  const failed = check.state === 'failed';
  const more = check.reasons.length - shownReasons;
  const reasons = [...check.reasons.slice(0, shownReasons).map(reason => `- ${reason}`), ...(more > 0 ? [`- and ${more} more`] : [])];
  return {
    title: `${failed ? 'The checks of this run failed.' : 'This run is not checked.'} ${plan.title}`,
    detail: `${failed ? 'Failed:' : 'Not checked:'}\n${reasons.join('\n')}\n\n${plan.detail}`,
    label: `${action === 'merge' ? 'Merge' : 'Push'} ${failed ? 'Failed' : 'Unchecked'} Run`,
    apply: async () => {
      await onConfirm(check);
      return plan.apply();
    }
  };
}
