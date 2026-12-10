/**
 * The operations web: a shared site where a team sees every member's runs, workflows, cost and kept documents.
 * This builds what one window sends there and sends it. It never sends API keys, sign-in data, source code,
 * diffs, prompts, or chat text. Kept free of the VS Code API so tests can run it.
 */
import { createHash } from 'node:crypto';
import type { AuditEntry } from './audit';
import type { Overview } from './overview';
import { readOpen } from './deploy-link';
import { deliveryCheck, shownCheck } from './run-check';
import type { RunRecord } from './squad-chat';
import { deliveryTime } from './value';
import { stagesOf, type Workflow } from './workflow';

export const observeTokenPattern = /^xdo_[A-Za-z0-9_-]{43}$/;
/** An unchanged picture is sent again after this long, so the web knows the machine is still there. */
const heartbeatMs = 5 * 60_000;
const auditEntries = 100;

export interface ObserveLive {
  run: string;
  step: number;
  role: string;
  /** When the step started working; with `n` of each item it tells the server which lines it already has. */
  since: number;
  counts: { reads: number; edits: number; commands: number; problems: number };
  items: { n: number; kind: string; text: string; time: number }[];
}

export interface ObserveDocument {
  workflow: string;
  name: string;
  text: string;
}

export interface ObservePayload {
  v: 1;
  sentAt: string;
  extension: string;
  project: { id: string; name: string };
  /** Tasks of a plan that waits for approval; 0 for none. */
  planTasks: number;
  runs: {
    id: string; title: string; status: RunRecord['status']; state: string; step: number; startedAt: string; finishedAt?: string;
    branch?: string; note?: string; mergeRequest?: string; verify?: { at: string; passed: number; failed: number };
    /**
     * Whether anything checked the work: the state and up to five reasons, and for an overridden run the action that was
     * confirmed. Failed checks are one reason that counts them: the text of a command never leaves the machine. Not
     * sent for an active run or a run without a worktree.
     */
    check?: { state: string; reasons: string[]; actions?: ('merge' | 'push')[] };
    /**
     * For the value page: when the run was delivered (`deliveryTime()`: every worktree merged or pushed after its last
     * commit), the parallel plan it is a task of, the run it was merged into, and its cost with the reviews of an AI
     * approver. Each is left out when the run has none.
     */
    deliveredAt?: string;
    batch?: string;
    combinedInto?: string;
    costUsd?: number;
    /**
     * What the run deployed, one entry per repository: its branches, the deploy merge request, the address a person
     * opens, the last health status, and what GitLab says of the deploy (`state`, when it was merged and went live, and
     * its pipeline). The health address is not sent: it can name an internal path; nor why a state is unknown. Not sent
     * for a run without a deploy.
     */
    deploys?: {
      repo: string; from: string; to?: string; mergeRequest?: string; open?: string; time?: string; health?: { status: number; time: string };
      state?: string; mergedAt?: string; liveAt?: string; pipeline?: { status: string; url?: string };
    }[];
    /** `account` is the AI account the step ran on, with an email address in its name shortened. */
    steps: { role: string; model: string; effort: string; status: string; attempts: number; costUsd: number; tokens: number; ms: number; account?: string }[];
  }[];
  workflow: {
    id: string; title: string; stages: string[]; stage: number; draft: boolean; planWaiting: boolean; startedAt?: string; issue?: string; runs: string[];
  } | null;
  accounts: { name: string; provider: string; plan?: string; state: string; windows: { label: string; usedPercent: number }[] }[];
  audit: { at: string; source: string; action: string; ok: boolean; error?: string }[];
  live?: ObserveLive[];
  documents?: ObserveDocument[];
  /** What a person may say yes to on the web now; only with approvals on, and only of the kinds this computer allows. */
  offers?: ObserveOffer[];
  /** What this computer did with decisions from the web since the last picture. */
  decided?: ObserveDecided[];
}

/** The kinds of yes the operations web can give, each allowed by the person at the computer. */
export const approvalKinds = ['plan', 'step', 'stage', 'merge', 'push', 'deploy'] as const;
export type ApprovalKind = typeof approvalKinds[number];
/** The kinds that are on once approvals are on; a merge, a push, and a deploy are added by the person at the computer. */
export const defaultApprovalKinds: readonly ApprovalKind[] = ['plan', 'step', 'stage'];

/**
 * Something that waits for a person, offered to the web. The site can only send back the id with the seal: it
 * cannot make an offer or name an action. What the site shows is built here, without a brief, a prompt, or a diff.
 */
export interface ObserveOffer {
  id: string;
  kind: ApprovalKind;
  /** The run, plan, or workflow the yes is about. */
  run?: string;
  plan?: string;
  workflow?: string;
  /** The run's or the workflow's title. */
  title: string;
  /** A hash of everything the yes depends on: a decision whose seal no longer fits the state is not carried out. */
  seal: string;
  /** A merge or a push of a run that is not checked, or whose checks failed, needs the person to say they go ahead. */
  check?: { state: string; reasons: string[] };
  shown: {
    tasks?: { role: string; title: string; repo?: string; model?: string }[];
    findings?: { level: string; text: string }[];
    /** The check of the setup still runs. */
    checking?: boolean;
    approver?: string;
    parallel?: boolean;
    step?: { role: string; title: string; index: number; count: number; model?: string };
    stage?: { name: string; index: number; draft: string };
    trees?: { repo: string; branch: string; files: number }[];
    /** A push: the branch the merge request targets, absent when each repository keeps its own, and its title. */
    target?: string;
    title?: string;
    deploys?: { repo: string; from: string; to?: string }[];
  };
}

/** The answer to one decision from the web. */
export interface ObserveDecided {
  id: string;
  ok: boolean;
  message?: string;
}

/** What a waiting plan, run, or workflow looks like here, to make offers of. */
export interface OfferSource {
  kinds: readonly ApprovalKind[];
  runs: readonly RunRecord[];
  busyRuns: readonly string[];
  currentStep(run: RunRecord): number;
  workflow?: Workflow;
  plan?: {
    id: string; parallel?: boolean;
    jobs: readonly { role: string; brief: string; profile?: string; kind?: string; accountId?: string; repo?: string; model?: string; effort?: string }[];
    preflight?: readonly { level: string; code?: string; text: string }[] | 'running';
  };
  /** Who approves each step of a run that the plan makes. */
  approver?: string;
  /** What a push of a run would target, as the Squad view proposes it. A run missing here is not offered for a push. */
  pushes?: Readonly<Record<string, { target?: string; title: string } | undefined>>;
  /** The deploy targets of the pushed repositories of a run. */
  deploys?: Readonly<Record<string, readonly { repo: string; from: string; to?: string }[] | undefined>>;
}

export interface ObserveSource {
  now?: number;
  /** The version of xDev AI. */
  extension: string;
  project: { id: string; name: string };
  overview: Pick<Overview, 'accounts' | 'runs'>;
  runs: readonly RunRecord[];
  /** The index of a run's current step. */
  currentStep(run: RunRecord): number;
  workflow?: Workflow;
  planTasks: number;
  roleModels?: Record<string, string | undefined>;
  roleEfforts?: Record<string, string | undefined>;
  audit: readonly AuditEntry[];
  /** What the working steps of this window do; absent unless the user turned the live log on. */
  live?: ObserveLive[];
  /** Approved stage results and the report; absent unless the user turned documents on. */
  documents?: ObserveDocument[];
  /** Offers for the web; absent unless the user turned approvals on. */
  offers?: ObserveOffer[];
  decided?: ObserveDecided[];
}

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const iso = (time: number | undefined) => time ? new Date(time).toISOString() : undefined;

function clip(text: string, limit: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= limit ? line : `${line.slice(0, limit - 1)}…`;
}

/**
 * Hides what looks like a secret in a line that leaves the machine: a command a worker ran may carry a token.
 * It is a net for the common shapes, not a guarantee, which is why the live log is off until the user turns it on.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(/\b((?:api[_-]?key|access[_-]?key|token|secret|password|passwd|pwd|authorization)\w*\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1***')
    .replace(/(\s--?(?:api[_-]?key|access[_-]?key|token|secret|password|passwd|pwd)[\w-]*\s+)("[^"]*"|'[^']*'|[^\s-]\S*)/gi, '$1***')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|xdo_[A-Za-z0-9_-]{20,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,})/g, '***');
}

/** An account is often named by its email address; the web gets the name with the address shortened. */
function accountName(name: string): string {
  return name.replace(/\b([\w.+-])[\w.+-]*@([\w-]+(?:\.[\w-]+)+)\b/g, '$1…@$2');
}

/**
 * Names the project so that every clone of one repository is the same project on the web: a hash of the remote's
 * host and path, whatever the protocol and without credentials. A folder without a remote is named by its folder name.
 */
export function observeProject(remoteUrl: string | undefined, folder: string): { id: string; name: string } {
  const remote = remoteUrl?.trim();
  if (remote) {
    let host = '';
    let path = '';
    const scp = /^[\w.-]+@([\w.-]+):(?!\/\/)(.+)$/.exec(remote);
    if (scp) [, host, path] = scp;
    else {
      try {
        const url = new URL(remote);
        host = url.hostname;
        path = url.pathname;
      } catch {
        // Not an address: the folder names the project.
      }
    }
    path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    if (host && path) return { id: hashOf(`${host}/${path}`.toLowerCase()), name: path.split('/').pop()!.slice(0, 80) };
  }
  return { id: hashOf(`folder:${folder.toLowerCase()}`), name: folder.slice(0, 80) || 'project' };
}

/** Checks the address of the operations web. `insecure` means data and token would travel without encryption. */
export function observeAddress(input: unknown): { base: string; insecure: boolean } {
  const invalid = () => new Error('Enter the address of the operations web, such as https://ops.example.com.');
  if (typeof input !== 'string' || !input.trim() || input.length > 300) throw invalid();
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw invalid();
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash) {
    throw new Error('Enter an http or https address without a user name, a query, or a fragment.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return { base: `${url.origin}${url.pathname.replace(/\/+$/, '')}`, insecure: url.protocol === 'http:' && !loopback };
}

/** The approved stage results of a workflow, its report, and its evidence file, as documents the web keeps. */
export function observeDocuments(workflow: Workflow | undefined, report?: string, evidence?: string): ObserveDocument[] {
  if (!workflow) return [];
  const stages = stagesOf(workflow);
  const documents = workflow.approved.flatMap((text, index) => stages[index] && text.trim() ? [{ workflow: workflow.id, name: stages[index].name, text }] : []);
  if (report?.trim()) documents.push({ workflow: workflow.id, name: 'Report', text: report });
  if (evidence?.trim()) documents.push({ workflow: workflow.id, name: 'Evidence', text: evidence });
  return documents;
}

/** The four fields of a run that the value page reads: two ids, one time and one number, each only when the run has it. */
function valueFields(run: RunRecord): Pick<ObservePayload['runs'][number], 'deliveredAt' | 'batch' | 'combinedInto' | 'costUsd'> {
  const delivered = deliveryTime(run);
  return {
    ...(delivered !== undefined ? { deliveredAt: new Date(delivered).toISOString() } : {}),
    ...(run.batch ? { batch: run.batch } : {}),
    ...(run.combinedInto ? { combinedInto: run.combinedInto } : {}),
    ...(typeof run.costUsd === 'number' && Number.isFinite(run.costUsd) ? { costUsd: Number(run.costUsd.toFixed(4)) } : {})
  };
}

/** What this window sends: the runs with each step's role, model, effort, state and use, the workflow's stage, quotas, and audit entries. */
export function observePayload(source: ObserveSource): ObservePayload {
  const now = source.now ?? Date.now();
  const shown = new Map(source.overview.runs.map(run => [run.id, run]));
  const runs = source.runs.map(run => {
    const view = shown.get(run.id);
    const current = run.status === 'active' ? source.currentStep(run) : run.steps.length - 1;
    const step = run.steps[current];
    const state = view?.state ?? run.status;
    const note = view?.question ?? (state === 'failed' && step?.summary ? step.summary : undefined);
    const verify = run.verify && !run.verify.running ? {
      at: new Date(run.verify.time).toISOString(), passed: run.verify.checks.filter(check => check.ok).length, failed: run.verify.checks.filter(check => !check.ok).length
    } : undefined;
    const found = shownCheck(run);
    // A verify command can hold a secret in a shape the redaction does not know, so failed checks are only counted.
    const commandsFailed = found?.state === 'failed' || (found?.state === 'overridden' && run.override?.state === 'failed');
    const check = found ? {
      state: found.state,
      reasons: commandsFailed ? [`${found.reasons.length} verify command${found.reasons.length === 1 ? '' : 's'} failed.`]
        : found.reasons.slice(0, 5).map(reason => clip(redactSecrets(reason), 200)),
      ...(found.state === 'overridden' && found.actions?.length ? { actions: found.actions } : {})
    } : undefined;
    const deploys = (run.trees ?? []).flatMap(tree => {
      const deploy = tree.deploy;
      // A health check of a repository that was not deployed records no branch: it is no deploy.
      if (!deploy?.from) return [];
      const open = readOpen(deploy.open).open;
      const pipeline = readOpen(deploy.pipeline?.url).open;
      return [{
        repo: tree.target === '.' ? source.project.name : tree.target, from: deploy.from, ...(deploy.to ? { to: deploy.to } : {}),
        ...(deploy.url ? { mergeRequest: deploy.url } : {}), ...(open ? { open } : {}), time: iso(deploy.time),
        ...(deploy.health && iso(deploy.health.time) ? { health: { status: deploy.health.status, time: iso(deploy.health.time)! } } : {}),
        ...(deploy.state ? { state: deploy.state } : {}), ...(iso(deploy.mergedAt) ? { mergedAt: iso(deploy.mergedAt) } : {}), ...(iso(deploy.liveAt) ? { liveAt: iso(deploy.liveAt) } : {}),
        ...(deploy.pipeline ? { pipeline: { status: deploy.pipeline.status, ...(pipeline ? { url: pipeline } : {}) } } : {})
      }];
    });
    return {
      id: run.id, title: redactSecrets(view?.title ?? clip(run.title ?? run.prompt, 120)), status: run.status, state, step: Math.max(0, current),
      startedAt: new Date(run.time).toISOString(), finishedAt: iso(run.finished), branch: run.trees?.[0]?.branch,
      note: note ? clip(redactSecrets(note), 200) : undefined,
      mergeRequest: run.trees?.map(tree => tree.pushed?.url).find(Boolean), verify, ...(check ? { check } : {}), ...(deploys.length ? { deploys } : {}),
      ...valueFields(run),
      steps: run.steps.map(item => {
        const ran = Boolean(item.attempts || item.costUsd || item.tokens || item.ms);
        return {
          role: item.role, model: item.model ?? source.roleModels?.[item.role] ?? 'default', effort: item.effort ?? source.roleEfforts?.[item.role] ?? 'default',
          status: item.status, attempts: item.attempts ?? (ran ? 1 : 0), costUsd: Number((item.costUsd ?? 0).toFixed(4)), tokens: item.tokens ?? 0, ms: item.ms ?? 0,
          ...(item.profile ? { account: clip(accountName(item.profile), 80) } : {})
        };
      })
    };
  });
  const workflow = source.workflow;
  return {
    v: 1, sentAt: new Date(now).toISOString(), extension: source.extension, project: source.project, planTasks: source.planTasks, runs,
    workflow: workflow ? {
      id: workflow.id, title: redactSecrets(workflow.issue?.title ?? workflow.spec?.title ?? clip(workflow.brief, 120)), stages: stagesOf(workflow).map(stage => stage.name),
      stage: workflow.approved.length, draft: Boolean(workflow.draft), planWaiting: Boolean(workflow.planId), startedAt: iso(workflow.time),
      issue: workflow.issue ? `#${workflow.issue.number}` : undefined, runs: workflow.runs ?? []
    } : null,
    accounts: source.overview.accounts.map(account => ({
      name: accountName(account.name), provider: account.provider, plan: account.plan, state: account.state,
      windows: account.windows.map(window => ({ label: window.label, usedPercent: window.usedPercent }))
    })),
    // The details of an entry hold the arguments of a tool call, which may quote a request: they stay on the machine.
    audit: source.audit.slice(-auditEntries).map(({ at, source: by, action, ok, error }) => ({ at, source: by, action, ok, error: error ? clip(redactSecrets(error), 200) : undefined })),
    ...(source.live?.length ? { live: source.live.map(item => ({ ...item, items: item.items.map(entry => ({ ...entry, text: clip(redactSecrets(entry.text), 240) })) })) } : {}),
    ...(source.documents?.length ? { documents: source.documents } : {}),
    ...(source.offers?.length ? { offers: source.offers } : {}),
    ...(source.decided?.length ? { decided: source.decided } : {})
  };
}

/** The run, plan, or workflow an offer is about. */
export function offerSubject(offer: Pick<ObserveOffer, 'run' | 'plan' | 'workflow'>): string {
  return offer.run ?? offer.workflow ?? offer.plan ?? '';
}

/** What the site calls a task or a step: the first sentence of its brief. The brief itself stays on the machine. */
function taskTitle(brief: string): string {
  const first = brief.trim().split('\n', 1)[0].trim();
  const sentence = first.split(/(?<=[.!?:;])\s+/u, 1)[0].replace(/[.:;]+$/, '').trim() || first;
  return clip(redactSecrets(sentence), 100);
}

/**
 * What waits for a person on this computer, as offers to the web, of the kinds the person allowed. Each is sealed
 * with what its yes depends on: the tasks of a plan, the brief of a step, the draft of a stage, the commits and the
 * check state of a merge or a push, the targets of a deploy. The same state gives the same offer.
 */
export function observeOffers(source: OfferSource): ObserveOffer[] {
  const allowed = new Set(source.kinds);
  const offers: ObserveOffer[] = [];
  const add = (offer: Omit<ObserveOffer, 'id' | 'seal'>, facts: unknown) => {
    const seal = createHash('sha256').update(JSON.stringify([offer.kind, offerSubject(offer), facts])).digest('hex');
    offers.push({ id: hashOf(`${offer.kind}\n${offerSubject(offer)}\n${seal}`), seal, ...offer });
  };
  const runTitle = (run: RunRecord) => redactSecrets(clip(run.title ?? run.prompt, 120));
  const workflowTitle = (workflow: Workflow) => redactSecrets(workflow.issue?.title ?? workflow.spec?.title ?? clip(workflow.brief, 120));
  const plan = source.plan, workflow = source.workflow;
  if (plan && allowed.has('plan') && plan.jobs.length) {
    const findings = Array.isArray(plan.preflight) ? plan.preflight : [];
    add({
      kind: 'plan', plan: plan.id, ...(workflow?.planId === plan.id ? { workflow: workflow.id } : {}),
      title: workflow?.planId === plan.id ? workflowTitle(workflow) : `${plan.jobs.length} task${plan.jobs.length === 1 ? '' : 's'}`,
      shown: {
        tasks: plan.jobs.map(job => ({ role: job.role, title: taskTitle(job.brief), ...(job.repo ? { repo: job.repo } : {}), ...(job.model ? { model: job.model } : {}) })),
        ...(findings.length ? { findings: findings.slice(0, 20).map(finding => ({ level: finding.level, text: clip(redactSecrets(finding.text), 300) })) } : {}),
        ...(plan.preflight === 'running' ? { checking: true } : {}),
        ...(source.approver ? { approver: source.approver } : {}), ...(plan.parallel ? { parallel: true } : {})
      }
    }, [plan.parallel === true, source.approver ?? '', plan.jobs.map(job => [job.role, job.brief, job.profile, job.kind, job.accountId, job.repo, job.model, job.effort]),
      plan.preflight === 'running' ? 'running' : findings.map(finding => [finding.level, finding.code, finding.text])]);
  }
  if (workflow?.draft && allowed.has('stage')) {
    const index = workflow.approved.length, stage = stagesOf(workflow)[index];
    if (stage) {
      add({ kind: 'stage', workflow: workflow.id, title: workflowTitle(workflow), shown: { stage: { name: stage.name, index, draft: redactSecrets(workflow.draft) } } },
        [index, stage.name, workflow.draft]);
    }
  }
  for (const run of source.runs) {
    const index = run.status === 'active' && !source.busyRuns.includes(run.id) ? source.currentStep(run) : -1;
    const step = index >= 0 ? run.steps[index] : undefined;
    if (step?.status === 'pending' && allowed.has('step')) {
      add({
        kind: 'step', run: run.id, title: runTitle(run),
        shown: { step: { role: step.role, title: taskTitle(step.brief ?? ''), index, count: run.steps.length, ...(step.model ? { model: step.model } : {}) } }
      }, [index, step.role, step.brief, step.status, step.accountId, step.profile, step.attempts ?? 0]);
    }
    if (run.status === 'active') continue;
    const committed = (run.trees ?? []).filter(tree => tree.commit);
    /** The check a merge or a push answers to; failed commands are counted, as in the picture, never quoted. */
    const checkOf = (action: 'merge' | 'push') => {
      const found = deliveryCheck(run, action);
      return { state: found.state, reasons: found.state === 'failed' ? [`${found.reasons.length} verify command${found.reasons.length === 1 ? '' : 's'} failed.`] : found.reasons.slice(0, 5).map(reason => clip(redactSecrets(reason), 200)) };
    };
    const treesOf = (list: typeof committed) => list.map(tree => ({ repo: tree.target, branch: tree.branch, files: tree.files ?? 0 }));
    const unmerged = committed.filter(tree => !tree.merged);
    if (unmerged.length && allowed.has('merge')) {
      const check = checkOf('merge'), full = deliveryCheck(run, 'merge');
      add({ kind: 'merge', run: run.id, title: runTitle(run), check, shown: { trees: treesOf(unmerged) } },
        [unmerged.map(tree => [tree.target, tree.branch, tree.commit]), full.state, full.reasons]);
    }
    const push = source.pushes?.[run.id];
    if (push && committed.some(tree => !tree.pushed) && allowed.has('push')) {
      const check = checkOf('push'), full = deliveryCheck(run, 'push');
      add({ kind: 'push', run: run.id, title: runTitle(run), check, shown: { trees: treesOf(committed), ...(push.target ? { target: push.target } : {}), title: clip(push.title, 200) } },
        [committed.map(tree => [tree.target, tree.branch, tree.commit, Boolean(tree.pushed)]), push.target ?? '', push.title, full.state, full.reasons]);
    }
    // A deploy is offered for a push that was not deployed yet.
    const deploys = source.deploys?.[run.id];
    const undeployed = committed.some(tree => tree.pushed && !(tree.deploy && tree.deploy.time >= tree.pushed.time));
    if (deploys?.length && undeployed && allowed.has('deploy')) {
      add({ kind: 'deploy', run: run.id, title: runTitle(run), shown: { deploys: deploys.map(item => ({ repo: item.repo, from: item.from, ...(item.to ? { to: item.to } : {}) })) } },
        [deploys.map(item => [item.repo, item.from, item.to ?? '']), committed.map(tree => [tree.target, tree.commit, tree.pushed?.time ?? 0, tree.deploy?.time ?? 0])]);
    }
  }
  return offers;
}

export type ObserveResult = 'sent' | 'unchanged' | 'waiting' | 'failed' | 'rejected';

/**
 * Sends the picture of a window. The picture is whole each time, so nothing is queued: after a failure the next
 * one carries what was missed, and the wait before it doubles up to ten minutes. Documents and log lines that
 * were already received are left out.
 */
export class ObserveSender {
  lastSentAt?: number;
  lastError?: string;
  /** The server refused the token: nothing is sent until the user connects again. */
  rejected = false;
  sends = 0;
  private hash = '';
  private failures = 0;
  private retryAt = 0;
  private readonly documents = new Map<string, string>();
  private readonly cursors = new Map<string, { since: number; n: number }>();

  constructor(
    private readonly post: (body: ObservePayload) => Promise<{ status: number; error?: string }>,
    private readonly now: () => number = Date.now
  ) {}

  /** The payload without what the server already has. */
  private pending(payload: ObservePayload): ObservePayload {
    const documents = payload.documents?.filter(item => this.documents.get(`${item.workflow}/${item.name}`) !== hashOf(item.text));
    const live = payload.live?.map(item => {
      const cursor = this.cursors.get(item.run);
      return cursor?.since === item.since ? { ...item, items: item.items.filter(entry => entry.n > cursor.n) } : item;
    });
    const { documents: _documents, live: _live, ...rest } = payload;
    return { ...rest, ...(live?.length ? { live } : {}), ...(documents?.length ? { documents } : {}) };
  }

  private signature(body: ObservePayload): string {
    const { sentAt: _sentAt, ...rest } = body;
    return hashOf(JSON.stringify(rest));
  }

  async send(payload: ObservePayload, force = false): Promise<ObserveResult> {
    if (this.rejected) return 'rejected';
    const now = this.now();
    if (!force && now < this.retryAt) return 'waiting';
    const body = this.pending(payload);
    if (!force && this.signature(body) === this.hash && now - (this.lastSentAt ?? 0) < heartbeatMs) return 'unchanged';
    let response: { status: number; error?: string };
    try {
      response = await this.post(body);
    } catch (error) {
      response = { status: 0, error: error instanceof Error ? error.message : String(error) };
    }
    if (response.status === 401 || response.status === 403) {
      this.rejected = true;
      this.lastError = response.error ?? 'The operations web did not accept the token.';
      return 'rejected';
    }
    if (response.status < 200 || response.status >= 300) {
      this.failures++;
      this.retryAt = now + Math.min(10 * 60_000, 30_000 * 2 ** (this.failures - 1));
      this.lastError = response.status ? `The operations web answered ${response.status}${response.error ? `: ${response.error}` : ''}` : `The operations web could not be reached: ${response.error}`;
      return 'failed';
    }
    this.failures = 0;
    this.retryAt = 0;
    this.lastError = undefined;
    this.lastSentAt = now;
    this.sends++;
    for (const item of body.documents ?? []) this.documents.set(`${item.workflow}/${item.name}`, hashOf(item.text));
    for (const item of body.live ?? []) {
      const last = item.items.at(-1)?.n ?? (this.cursors.get(item.run)?.since === item.since ? this.cursors.get(item.run)!.n : 0);
      this.cursors.set(item.run, { since: item.since, n: last });
    }
    // The signature of what the same picture would send next: nothing new, so it is not sent again.
    this.hash = this.signature(this.pending(payload));
    return 'sent';
  }
}

/** What the user is told before the first send, and what the setting descriptions repeat. */
export function observeConsent(options: { activity: boolean; documents: boolean; library: boolean; approvals?: boolean; approvalKinds?: readonly string[] }): string {
  return [
    'Sent for this project: run titles; each step’s role, model, effort, state, tokens, cost, time and the name of the account it ran on; the question of a blocked step and the summary of a failed one; '
      + 'branch names and merge request links; for a deploy, its branches, the address of a deployed result, what GitLab says of the deploy with the link of its pipeline, and the status of its last health check, not the health address; '
      + 'the workflow’s title and stage; account names with their quota percentages; and the audit log’s actions without their details.',
    'For each run also when it was merged or pushed after its last commit, the id of its parallel plan and of the run it was merged into, and its whole cost, so the web can show what each change took.',
    options.activity ? 'Also the live log of working steps: the files a worker reads and edits, its searches, and the commands it runs, with common secret shapes hidden.' : '',
    options.documents ? 'Also the approved result of each workflow stage, the SDLC report, and the evidence file, which names who approved each gate.' : '',
    options.library ? 'Also this project’s skills, Squad memory, and shared artifacts. Teammates’ skills, notes, and artifacts come down to this machine, and your agents receive those skills and notes as instructions. '
      + 'With a knowledge repository chosen here, also the paths and titles of its documents, not their content.' : '',
    options.approvals ? 'Approvals from the web: People who may approve on that site can then start work on this computer, and, for the kinds you add, merge, push with your git sign-in, and ask for a deploy. So can someone who takes over that site. '
      + `Allowed here: ${options.approvalKinds?.length ? options.approvalKinds.join(', ') : 'nothing yet'}. So that a person sees what they approve, the site also gets the tasks of a waiting plan (each task’s role, title, repository and model, not its brief: the full plan is read in VS Code or in the Lead session) `
      + 'and the draft of a stage. Every yes from the web shows a notice here and is written to the audit log.' : '',
    'Never sent: API keys, sign-in data, source code, diffs, prompts, or chat text. Everyone who signs in to that web and may see this project sees the data.'
  ].filter(Boolean).join('\n\n');
}
