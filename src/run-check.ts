// The check state of a run: whether anything checked the work, apart from the workers' own reports.
import type { RunRecord } from './squad-chat';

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

  if (run.override) {
    if (verify && verify.time > run.override.time) {
      const later = decided();
      if (later) return later;
    }
    return { state: 'overridden', reasons: run.override.reasons.map(line) };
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
