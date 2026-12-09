// The check state of a run: whether anything checked the work, apart from the workers' own reports.
import { redactSecrets } from './observe';
import type { DeliveryPlan, RunRecord } from './squad-chat';

export type RunCheckState = 'unchecked' | 'passed' | 'failed' | 'overridden';

export interface RunCheck {
  state: RunCheckState;
  /** One line each: what was not checked, what failed, or what the person confirmed past. */
  reasons: string[];
  /** For an overridden run: what the person went ahead with, so that a view can say "merged unchecked" or "pushed unchecked". */
  action?: 'merge' | 'push';
}

const reasonLimit = 200;
/** A count of tests that passed says that tests ran, whatever else the report says. */
const testsPassed = /\b[1-9]\d*\s+(?:\w+\s+)?pass(?:ed|ing|es)?\b/i;
/**
 * A report that opens by saying that no tests ran: "not run", "could not run the tests", "N/A", "none", "skipped".
 * Only the opening is read, so that "12 passed (no tests failing)" and "nothing was skipped" stay reports of tests
 * that ran; a report this cannot tell is taken as one of tests that ran.
 */
const opensWithNoTests = new RegExp('^(?:(?:i|we)\\s+)?(?:the\\s+)?(?:tests?\\s+)?(?:(?:were|was|are)\\s+)?(?:' + [
  'n/a\\b',
  '(?:none|no\\s+tests?)\\b(?!\\s+(?:\\w+\\s+)?fail)',
  'not\\s+(?:run|ran|executed)\\b',
  '(?:did\\s+not|didn[\'’]t|could\\s+not|couldn[\'’]t|cannot|can\\s?not|can[\'’]t|unable\\s+to)\\s+(?:run|execute)\\b',
  'skipped\\b',
  '(?:chưa|không)\\s+chạy'
].join('|') + ')', 'iu');

/** Whether what a worker wrote about its tests says that none ran. Nothing written counts as none. */
function reportsNoTests(tests: string | undefined): boolean {
  const text = (tests ?? '').normalize('NFC').trim().replace(/^[^\p{L}\p{N}]+/u, '');
  return !text || (!testsPassed.test(text) && opensWithNoTests.test(text));
}

const line = (text: string): string => {
  const flat = text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
  return flat.length > reasonLimit ? `${flat.slice(0, reasonLimit - 1)}…` : flat;
};

/** How a repository of a run is named in a sentence: '.' is the workspace folder itself. */
export function repoName(target: string): string {
  return target === '.' ? 'workspace' : target;
}

/** The check state of a run. A worker's own report never makes a run passed; only the verify commands do. */
export function runCheckState(run: RunRecord): RunCheck {
  const steps = run.steps ?? [];
  // Someone is changing the files now, so nothing that ran before says how they are.
  const working = steps.flatMap((step, index) => step.status === 'running' || step.status === 'terminal' ? [`Step ${index + 1} is working.`] : []);
  const verify = run.verify && !run.verify.running ? run.verify : undefined;
  const lastStep = steps.reduce((latest, step) => Math.max(latest, step.ended ?? 0), 0);
  const lastChanged = Math.max(lastStep, run.touched ?? 0);
  // The commands read the files from when they started; a verify saved before the start was kept has only its end.
  const fresh = Boolean(verify) && (verify?.started ?? verify?.time ?? 0) >= lastChanged;
  const failed = verify?.checks?.filter(check => check.ok === false) ?? [];
  // Each repository the run committed to needs a check of its own; a run without worktrees keeps the rule of one check.
  const leftOut = verify?.checks?.length
    ? (run.trees ?? []).filter(tree => tree.commit && !verify.checks.some(check => check.repo === tree.target)).map(tree => `No verify command ran in ${repoName(tree.target)}.`)
    : [];
  /** What a verify of the files as they are now says, when there is one. */
  const decided = (): RunCheck | undefined => {
    if (!verify || !fresh) return undefined;
    if (failed.length) return { state: 'failed', reasons: failed.map(check => line(`${check.command} failed${check.code === null || check.code === undefined ? '' : ` with exit code ${check.code}`}.`)) };
    return verify.checks?.length && !leftOut.length ? { state: 'passed', reasons: [] } : undefined;
  };

  if (!working.length) {
    // An override covers the files as they were when the person confirmed; a later step or change is not covered.
    const override = run.override && lastChanged <= run.override.time ? run.override : undefined;
    if (override) {
      const later = verify && verify.time > override.time ? decided() : undefined;
      return later ?? { state: 'overridden', reasons: override.reasons.map(line), action: override.action };
    }
    const now = decided();
    if (now) return now;
  }

  const reasons: string[] = [...working];
  if (!verify?.checks?.length) reasons.push('No verify command ran on this run.');
  else {
    if (!fresh) reasons.push((run.touched ?? 0) > lastStep ? 'The verify commands ran before the files last changed.' : 'The verify commands ran before the last step.');
    reasons.push(...leftOut);
  }
  steps.forEach((step, index) => {
    // A Review step reads the change and runs no tests, so only the steps that write or test code are asked.
    if (step.status === 'done' && (step.role === 'Implement' || step.role === 'Tests') && reportsNoTests(step.tests)) reasons.push(`${step.role} step ${index + 1} reported that no tests ran.`);
    if (step.status === 'skipped' && step.role === 'Tests') reasons.push('The Tests step was skipped.');
  });
  return { state: 'unchecked', reasons };
}

/**
 * The check state the views show next to a run: none while the run is active, and none for a run without a worktree,
 * which only wrote text and has nothing to merge or check.
 */
export function shownCheck(run: RunRecord): RunCheck | undefined {
  return run.status !== 'active' && run.trees?.length ? runCheckState(run) : undefined;
}

const shownReasons = 8;

/** What the guard of a merge or push is given to record with. */
export interface DeliveryGuard {
  /** Who asked for the change: the person in the Squad view, or an MCP client. */
  source: 'user' | 'mcp';
  /** Writes one entry to the audit log. */
  record(source: 'user' | 'mcp', action: string, ok: boolean, details: Record<string, unknown>, error?: unknown): void;
  /** Saves on the run that the person went ahead with this action. */
  override(action: 'merge' | 'push'): Promise<unknown>;
}

/**
 * The check a merge or a push of the run answers to. A yes covers one action: a merge that was confirmed does not
 * cover a push, nor the other way round, so the other action is asked about with the state the run has without it.
 */
export function deliveryCheck(run: RunRecord, action: 'merge' | 'push'): RunCheck {
  const check = runCheckState(run);
  return check.state === 'overridden' && run.override?.action !== action ? runCheckState({ ...run, override: undefined }) : check;
}

const changedText = 'The run changed while this waited. Ask again.';
/** A person who is only warned learns to click through, so the warning says what makes it go away. */
const howToCheck = 'Run the checks first with Run Checks on the run, or xdev_squad_verify.';
const sameCheck = (one: RunCheck, other: RunCheck): boolean =>
  one.state === other.state && one.reasons.length === other.reasons.length && one.reasons.every((reason, index) => reason === other.reasons[index]);

/**
 * Guards a merge or push of a run. The plan of a run that is not checked, or failed its checks, says so in its title
 * and detail. The person may answer much later, so the change first reads the run again with `current` and is not
 * made when the check is no longer the one that was shown; this holds for a passed run too, whose text stays as it was.
 */
export function guardDelivery(plan: DeliveryPlan, current: () => RunRecord | undefined, action: 'merge' | 'push', guard: DeliveryGuard): DeliveryPlan {
  const asked = current();
  if (!asked) throw new Error('This run is no longer available.');
  const shown = deliveryCheck(asked, action);
  if (shown.state !== 'unchecked' && shown.state !== 'failed') {
    return {
      ...plan,
      apply: async () => {
        if (!isShown()) throw new Error(changedText);
        return plan.apply();
      }
    };
  }
  const failed = shown.state === 'failed';
  const more = shown.reasons.length - shownReasons;
  const reasons = [...shown.reasons.slice(0, shownReasons).map(reason => `- ${reason}`), ...(more > 0 ? [`- and ${more} more`] : [])];
  // A verify command can hold a secret, and the audit log is read by more than the person at this machine.
  const details = { runId: asked.id, state: shown.state, reasons: shown.reasons.map(redactSecrets) };
  const name = action === 'merge' ? 'squad_merge' : 'squad_push';
  guard.record(guard.source, `${name}_warned`, true, details);
  return {
    ...plan,
    title: `${failed ? 'The checks of this run failed.' : 'This run is not checked.'} ${plan.title}`,
    detail: `${failed ? 'Failed:' : 'Not checked:'}\n${reasons.join('\n')}\n${howToCheck}\n\n${plan.detail}`,
    // The title says which of the two it is; the button says only that the person goes on.
    label: action === 'merge' ? 'Merge Anyway' : 'Push Anyway',
    apply: async () => {
      if (!isShown()) throw new Error(changedText);
      // The yes is recorded once the change is made: a merge that fails must not leave the run "merged unchecked".
      let result: Awaited<ReturnType<DeliveryPlan['apply']>>;
      try {
        result = await plan.apply();
      } catch (error) {
        guard.record(guard.source, `${name}_unchecked`, false, details, error);
        throw error;
      }
      // The change is made; a failure to save the override must not report it as failed.
      const saved = await guard.override(action).then(() => true, () => false);
      guard.record(guard.source, `${name}_unchecked`, true, saved ? details : { ...details, overrideSaved: false });
      return result;
    }
  };

  /** The run still has the check that the person was shown. */
  function isShown(): boolean {
    const now = current();
    return Boolean(now) && sameCheck(deliveryCheck(now!, action), shown);
  }
}
