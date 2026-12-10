// The check state of a run: whether anything checked the work, apart from the workers' own reports.
import { redactSecrets } from './observe';
import type { DeliveryPlan, RunRecord } from './squad-chat';

export type RunCheckState = 'unchecked' | 'passed' | 'failed' | 'overridden';

export interface RunCheck {
  state: RunCheckState;
  /** One line each: what was not checked, what failed, or what the person confirmed past. */
  reasons: string[];
  /** For an overridden run: what the person went ahead with, merge first, so that a view can say "merged unchecked", "pushed unchecked", or both. */
  actions?: ('merge' | 'push')[];
}

const reasonLimit = 200;
// What a worker writes about its tests is read after its white space is made single spaces, so that each pattern
// below is a plain sequence with no repetition inside a repetition.
/** A count of tests that passed, above zero: "12 passed", "30 tests passed", "Passed: 12". Tests ran, whatever else the report says. */
const passedCount = [/\b[1-9]\d* (?:\w+ )?pass(?:ed|ing|es)?\b/i, /\bpass(?:ed|ing|es)?[:=]? ?[1-9]/i];
/**
 * What says that no tests ran:
 * - a status where a report gives one, at its opening or after a colon: "N/A", "Tests: none", "npm test: skipped";
 *   not "No tests failed", and not "1 skipped" among tests that ran;
 * - that a command did not run, anywhere: "npm test was not run", "could not be run", "weren't run", "unable to run";
 * - a count of zero: "0 passed", "0 tests".
 */
const noneRan = [
  /(?:^|: ?)(?:the )?(?:tests? )?(?:were |was |are )?(?:n\/a|not applicable|none|no tests?|skipped)\b(?! (?:\w+ )?fail)/i,
  /(?:\bnot|n['’]t|\bcannot|\bunable to) (?:be |been )?(?:run|ran|executed?)\b(?! into)/i,
  /\b0 (?:tests?\b|pass)/i,
  /(?:chưa|không) chạy/iu
];

/** Whether what a worker wrote about its tests says that none ran. Nothing written counts as none. */
function reportsNoTests(tests: string | undefined): boolean {
  const text = (tests ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+/u, '');
  if (!text) return true;
  return !passedCount.some(pattern => pattern.test(text)) && noneRan.some(pattern => pattern.test(text));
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
      return later ?? { state: 'overridden', reasons: override.reasons.map(line), actions: overrideActions(override) };
    }
    const now = decided();
    if (now) return now;
  }

  const reasons: string[] = [...working];
  // Checks that run now have decided nothing yet; that is not the same as no command having run.
  if (run.verify?.running) reasons.push('The checks are running.');
  else if (!verify?.checks?.length) reasons.push('No verify command ran on this run.');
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
  /** Who asked for the change: the person in the Squad view, an MCP client, or a person on the operations web. */
  source: 'user' | 'mcp' | 'web';
  /** Writes one entry to the audit log. */
  record(source: 'user' | 'mcp' | 'web', action: string, ok: boolean, details: Record<string, unknown>, error?: unknown): void;
  /** Saves on the run that the person went ahead with this action. */
  override(action: 'merge' | 'push'): Promise<unknown>;
}

const deliveries = ['merge', 'push'] as const;
type Delivery = typeof deliveries[number];

/**
 * The actions the person said yes to in an override, each once, merge first. An override saved before the list was
 * kept has one action. Anything else that was saved is not read as an action.
 */
export function overrideActions(override: RunRecord['override']): Delivery[] {
  if (!override) return [];
  const saved: unknown[] = Array.isArray(override.actions) ? override.actions : override.actions === undefined ? [override.action] : [];
  return deliveries.filter(action => saved.includes(action));
}

/**
 * The check a merge or a push of the run answers to. A yes covers the action it was said to: a merge that was
 * confirmed does not cover a push, nor the other way round, so an action that was not confirmed is asked about with
 * the state the run has without the override.
 */
export function deliveryCheck(run: RunRecord, action: Delivery): RunCheck {
  const check = runCheckState(run);
  return check.state === 'overridden' && !overrideActions(run.override).includes(action) ? runCheckState({ ...run, override: undefined }) : check;
}

const changedText = 'The run changed while this waited. Ask again.';
/** A person who is only warned learns to click through, so the warning says what makes it go away. */
const howToCheck = 'Run the checks first with Run Checks on the run, or xdev_squad_verify.';
const sameCheck = (one: RunCheck, other: RunCheck): boolean =>
  one.state === other.state && one.reasons.length === other.reasons.length && one.reasons.every((reason, index) => reason === other.reasons[index]);

/** Whether a repository of the run was merged, or pushed, between two readings of the run. */
function madeSince(before: RunRecord | undefined, now: RunRecord | undefined, action: Delivery): boolean {
  const made = (tree: NonNullable<RunRecord['trees']>[number] | undefined) => action === 'merge' ? tree?.merged : tree?.pushed?.time;
  return (now?.trees ?? []).some(tree => made(tree) !== undefined && made(tree) !== made(before?.trees?.find(earlier => earlier.target === tree.target)));
}

/**
 * Guards a merge or push of a run. The plan of a run that is not checked, or failed its checks, says so in its title
 * and detail. The person may answer much later, so the change first reads the run again with `current` and is not
 * made when the check is no longer the one that was shown; this holds for a passed run too, whose text stays as it was.
 */
export function guardDelivery(plan: DeliveryPlan, current: () => RunRecord | undefined, action: Delivery, guard: DeliveryGuard): DeliveryPlan {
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
      const before = current();
      // The yes is recorded once the change is made: a merge that fails must not leave the run "merged unchecked".
      let result: Awaited<ReturnType<DeliveryPlan['apply']>>;
      try {
        result = await plan.apply();
      } catch (error) {
        // A run with several repositories can fail in one after the change was made in another. What was made went
        // ahead unchecked, so the run says so and the audit entry says that only a part was made.
        const partial = madeSince(before, current(), action);
        const saved = !partial || await guard.override(action).then(() => true, () => false);
        guard.record(guard.source, `${name}_unchecked`, false, { ...details, ...(partial ? { partial: true } : {}), ...(saved ? {} : { overrideSaved: false }) }, error);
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
