import { hostname } from 'node:os';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import type { AuditLog } from './audit';
import { knowledgeHash, type KnowledgeIndex } from './knowledge';
import {
  observeAddress, observeConsent, observeDocuments, observePayload, observeProject, ObserveSender, observeTokenPattern,
  type ObserveLive, type ObservePayload, type ObserveResult
} from './observe';
import { approvalKinds, defaultApprovalKinds, observeOffers, offerSubject, redactSecrets, type ApprovalKind, type ObserveDecided, type ObserveOffer } from './observe';
import {
  artifactHash, emptyLibraryBase, libraryBase, planCounts, planLibrarySync, type LibraryArtifact, type LibraryBase, type LibraryIndex, type LibraryLocal, type LibrarySkill
} from './observe-library';
import type { Overview } from './overview';
import { artifactKinds } from './squad-artifacts';
import { webBy, type SquadChat } from './squad-chat';
import { skillDescriptionLimit, skillInstructionsLimit, skillNameLimit } from './squad-customizations';
import type { MemoryNote } from './squad-memory';
import { gitIn } from './team-git';

/** The token with the address it was issued for: it is never sent anywhere else. */
const secretKey = 'xdevAi.observe.connection';
/**
 * What the user agreed to send for this project, and where, per workspace. The settings can come from the
 * repository (.vscode/settings.json), so a setting alone never widens what was agreed to on this computer.
 */
const consentKey = 'xdevAi.observe.agreed';
type Extra = 'activity' | 'documents' | 'library' | 'approvals';
interface Consent {
  base: string;
  activity: boolean;
  documents: boolean;
  library: boolean;
  /** Yes from the web to what this computer offers, of these kinds only. Absent in an agreement from before approvals. */
  approvals?: boolean;
  approvalKinds?: ApprovalKind[];
  /** The workspace of the operations web that the token sends into, as the server named it when connecting. */
  workspace?: string;
}
const libraryKey = 'xdevAi.observe.library';
/** What was sent of the knowledge repository last, and where: an unchanged list is sent again only to say this machine is still at that commit. */
const knowledgeKey = 'xdevAi.observe.knowledge';
const knowledgeAgainMs = 30 * 60_000;
/** How often the loop looks: a change in the runs or the workflow is sent on the next look. */
const loopMs = 1_000;
/** How often the log of a working step is sent. */
const logMs = 2_000;
/** How often a machine that waits to be allowed in the browser asks whether it was. */
const allowMs = 1_500;
const requestMs = 15_000;
const libraryMs = 60_000;
/** The most characters of artifact content in one request. */
const batchChars = 2_000_000;
/** Decisions already carried out here, by id, so that one is never carried out twice, also after a restart. */
const decidedKey = 'xdevAi.observe.decided';
/** A decision older than this, by the server's count, is not carried out; an offer is remembered as long, and a little longer. */
const decisionMs = 10 * 60_000;
const madeMs = 15 * 60_000;
/** An operations web from before approvals has no decisions to ask for: it is asked again after this long. */
const oldServerMs = 10 * 60_000;
/** What a push or a deploy would target is read again after this long, or when the run's commits change. */
const proposalMs = 60_000;
/** The kinds a yes on the web merges, pushes, or deploys with, which need the Squad view of this window. */
const deliveryKinds: readonly ApprovalKind[] = ['merge', 'push', 'deploy'];

/** A decision as the operations web hands it over, checked field by field: the server is another machine. */
interface Decision {
  id: string;
  offer: string;
  kind: ApprovalKind;
  seal: string;
  unchecked: boolean;
  /** The name of the person who said yes, and their user name. */
  by: string;
  user: string;
  /** How long ago the person said yes, by the server's clock. */
  age: number;
}

function readDecisions(value: unknown): Decision[] {
  const hex = (item: unknown, size: number): item is string => typeof item === 'string' && item.length === size && /^[0-9a-f]+$/.test(item);
  const name = (item: unknown, max: number) => typeof item === 'string' ? item.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
  return (Array.isArray(value) ? value : []).slice(0, 20).flatMap((raw): Decision[] => {
    const item = raw as Record<string, unknown> | null;
    const kind = approvalKinds.find(candidate => candidate === item?.kind);
    if (!item || typeof item !== 'object' || !hex(item.id, 16) || !hex(item.offer, 16) || !hex(item.seal, 64) || !kind) return [];
    const age = typeof item.age === 'number' && Number.isFinite(item.age) && item.age >= 0 ? item.age : Number.POSITIVE_INFINITY;
    return [{ id: item.id, offer: item.offer, kind, seal: item.seal, unchecked: item.unchecked === true, by: name(item.by, 60) || name(item.user, 40) || 'someone', user: name(item.user, 40), age }];
  });
}

/** What a yes is about, in a sentence of the notice. */
function whatOf(offer: ObserveOffer): string {
  switch (offer.kind) {
    case 'plan': return `the plan “${offer.title}”`;
    case 'step': return `step ${(offer.shown.step?.index ?? 0) + 1} (${offer.shown.step?.role ?? 'step'}) of “${offer.title}”`;
    case 'stage': return `the ${offer.shown.stage?.name ?? ''} stage of “${offer.title}”`;
    case 'merge': return `merging “${offer.title}”`;
    case 'push': return `pushing “${offer.title}”${offer.shown.target ? ` for ${offer.shown.target}` : ''}`;
    case 'deploy': return `a deploy of “${offer.title}”`;
  }
}

interface Link {
  base: string;
  token: string;
}

function settings() {
  return vscode.workspace.getConfiguration('xdevAi.observe');
}

function workspaceFolder(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  return folder?.scheme === 'file' ? folder.fsPath : undefined;
}

function savedLink(text: string | undefined): Link | undefined {
  try {
    const value = JSON.parse(text ?? '') as Partial<Link>;
    return typeof value?.base === 'string' && typeof value.token === 'string' && observeTokenPattern.test(value.token) ? { base: value.base, token: value.token } : undefined;
  } catch {
    return undefined;
  }
}

async function request(link: Link, path: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${link.base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    // A redirect could carry the token to another host.
    redirect: 'error', signal: AbortSignal.timeout(requestMs),
    headers: { Authorization: `Bearer ${link.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  return { status: response.status, data: data && typeof data === 'object' ? data : {} };
}

/** A request without a token, for a machine that is not let in yet. */
async function ask(base: string, path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(requestMs), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  return { status: response.status, data: data && typeof data === 'object' ? data : {} };
}

/**
 * Signs this machine in through the browser: the operations web gives a code, the user signs in there and allows
 * the machine that shows this code, and the web then hands the machine its token once. Returns nothing when the user cancels.
 */
async function browserToken(base: string): Promise<string | undefined> {
  const started = await ask(base, '/api/connect', { label: hostname().slice(0, 40) });
  const { code, secret } = started.data;
  if (started.status !== 200 || started.data.service !== 'xdev-ops' || typeof code !== 'string' || !/^[A-Z0-9-]{4,20}$/.test(code) || typeof secret !== 'string') {
    throw new Error(started.status === 429 ? 'The operations web has too many machines waiting to be let in. Try again in a few minutes.'
      : `${base} did not answer as an xDev AI operations web that signs a machine in with the browser (status ${started.status}). Update that server, or paste a machine token.`);
  }
  const until = Date.now() + Math.min(600, Math.max(30, Number(started.data.expiresIn) || 600)) * 1000;
  await vscode.env.openExternal(vscode.Uri.parse(`${base}/?connect=${encodeURIComponent(code)}`));
  return vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, cancellable: true,
    title: `Operations web: sign in in the browser and allow the machine with code ${code}`
  }, async (_progress, cancel) => {
    while (Date.now() < until) {
      await new Promise(done => setTimeout(done, allowMs));
      if (cancel?.isCancellationRequested) return undefined;
      // A request that fails on the way is asked again; an answer of the server ends the wait.
      const answer = await ask(base, '/api/connect/poll', { secret }).catch(() => undefined);
      if (!answer || answer.data.state === 'waiting') continue;
      if (answer.data.state === 'refused') throw new Error('The request to connect this machine was refused on the operations web.');
      if (answer.data.state === 'allowed' && typeof answer.data.token === 'string' && observeTokenPattern.test(answer.data.token)) return answer.data.token;
      throw new Error('The request to connect ended before it was allowed. Run “xDev AI: Connect Operations Web” again.');
    }
    throw new Error('Nobody allowed this machine within ten minutes. Run “xDev AI: Connect Operations Web” again.');
  });
}

const serverError = (answer: { status: number; data: Record<string, unknown> }) =>
  new Error(`The operations web answered ${answer.status}${typeof answer.data.error === 'string' ? `: ${answer.data.error.slice(0, 200)}` : ''}`);

/**
 * What the server says the library holds, with only the items this machine would accept from a teammate. The
 * server is another machine: a skill or a note from it becomes an instruction for agents here, so its shape is checked.
 */
function libraryIndex(data: Record<string, unknown>): LibraryIndex {
  const list = (value: unknown) => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') as Record<string, unknown>[] : [];
  const single = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\r\n]/.test(value);
  return {
    rev: typeof data.rev === 'number' ? data.rev : 0,
    skills: list(data.skills).flatMap((item): LibrarySkill[] => single(item.name, skillNameLimit) && typeof item.instructions === 'string' && item.instructions.trim()
      && item.instructions.length <= skillInstructionsLimit && typeof (item.description ?? '') === 'string' && String(item.description ?? '').length <= skillDescriptionLimit
      ? [{ name: item.name, description: String(item.description ?? ''), instructions: item.instructions }] : []),
    memory: list(data.memory).flatMap((item): MemoryNote[] => typeof item.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(item.id) && single(item.text, 300)
      ? [{ id: item.id, text: item.text, source: typeof item.source === 'string' ? item.source.slice(0, 40) : 'Team', pinned: item.pinned === true, time: typeof item.time === 'number' ? item.time : Date.now() }] : []),
    artifacts: list(data.artifacts).flatMap((item): LibraryArtifact[] => {
      const kind = artifactKinds.find(candidate => candidate === item.kind);
      return single(item.name, 80) && kind && typeof item.hash === 'string'
        ? [{ name: item.name, kind, description: typeof item.description === 'string' ? item.description : '', hash: item.hash, by: typeof item.by === 'string' ? item.by.slice(0, 60) : undefined }] : [];
    })
  };
}

/**
 * The operations web: sends this window's runs, workflow, quotas and audit entries to the team's shared site,
 * and keeps the project's skills, Squad memory and shared artifacts in step with it. Off until the user connects,
 * and each project is agreed to by itself.
 */
export function registerObserve(
  context: vscode.ExtensionContext, squad: SquadChat, audit: AuditLog, overview: () => Promise<Overview>,
  /** The knowledge repository chosen in this window; its list of documents goes up with the library. */
  knowledge?: () => Promise<{ index: KnowledgeIndex } | undefined>
): void {
  let sender: ObserveSender | undefined;
  let senderKey = '';
  let busy = false;
  let lastRound = 0;
  let glanced = '';
  let lastResult: ObserveResult | undefined;
  let warned = false;
  let lastLibrary = 0;
  let library: { time: number; summary: string; error?: string } | undefined;
  let syncing: Promise<Record<string, unknown>> | undefined;
  let named: { folder: string; time: number; project: { id: string; name: string } } | undefined;
  const hashes = new Map<string, string>();
  /** The offers this window sent, by id, with when they were last in a picture: a yes is taken only for these. */
  const made = new Map<string, { offer: ObserveOffer; at: number }>();
  /** What this window did with decisions, sent with the next picture; and the decisions being carried out now. */
  let answers: ObserveDecided[] = [];
  const inFlight = new Set<string>();
  const proposals = new Map<string, { key: string; at: number; push?: { target?: string; title: string }; deploys?: { repo: string; from: string; to?: string }[] }>();
  /** Every how many looks decisions are asked for, as the server says; and when a server without decisions is asked again. */
  let askEvery = 3, askTicks = 0, asking = false, askAgainAt = 0;

  const agreed = () => context.workspaceState.get<Consent>(consentKey);
  const turnedOn = (key: 'enabled' | Extra) => settings().get<boolean>(key, false) === true;
  /** An extra is sent when its setting is on and the user agreed to it when connecting. */
  const flag = (key: 'enabled' | Extra) => turnedOn(key) && (key === 'enabled' || agreed()?.[key] === true);
  const interval = () => Math.max(15, Math.min(3600, Number(settings().get<number>('intervalSeconds', 60)) || 60)) * 1000;
  /**
   * The kinds a person on the web may say yes to on this computer: approvals turned on and agreed to here, and each
   * kind both in xdevAi.observe.approvalKinds and agreed to here. A merge, a push, and a deploy need the Squad view.
   */
  const allowedKinds = (): ApprovalKind[] => {
    if (!flag('enabled') || !flag('approvals')) return [];
    const wanted = settings().get<unknown>('approvalKinds', defaultApprovalKinds), mine = agreed()?.approvalKinds ?? [];
    return approvalKinds.filter(kind => Array.isArray(wanted) && wanted.includes(kind) && mine.includes(kind) && (!deliveryKinds.includes(kind) || Boolean(squad.delivery?.web)));
  };

  /** What waits for a person here, as offers of the kinds allowed. What a push or a deploy would target is asked of the Squad view. */
  async function offersNow(kinds: readonly ApprovalKind[]): Promise<ObserveOffer[]> {
    if (!kinds.length) return [];
    const snapshot = squad.snapshot(), web = squad.delivery?.web;
    const pushes: Record<string, { target?: string; title: string } | undefined> = {};
    const deploys: Record<string, { repo: string; from: string; to?: string }[] | undefined> = {};
    for (const run of web && (kinds.includes('push') || kinds.includes('deploy')) ? snapshot.runs : []) {
      if (run.status === 'active' || !run.trees?.some(tree => tree.commit)) continue;
      const key = JSON.stringify(run.trees.map(tree => [tree.target, tree.commit, tree.merged, tree.pushed?.time, tree.deploy?.time]));
      let known = proposals.get(run.id);
      if (!known || known.key !== key || Date.now() - known.at > proposalMs) {
        known = { key, at: Date.now() };
        if (run.trees.some(tree => tree.commit && !tree.pushed)) known.push = await web!.pushTarget(run.id).catch(() => undefined);
        if (run.trees.some(tree => tree.pushed)) {
          try {
            known.deploys = web!.deployTargets(run.id);
          } catch {
            known.deploys = undefined;
          }
        }
        proposals.set(run.id, known);
      }
      pushes[run.id] = known.push;
      deploys[run.id] = known.deploys;
    }
    return observeOffers({
      kinds, runs: snapshot.runs, busyRuns: snapshot.busyRuns, currentStep: run => squad.currentStep(run), workflow: snapshot.workflow,
      plan: snapshot.plan, approver: snapshot.approver, pushes, deploys
    });
  }

  /** The offers of the next picture, remembered as made by this window. */
  async function offersToSend(): Promise<ObserveOffer[] | undefined> {
    const now = Date.now(), offers = await offersNow(allowedKinds());
    for (const offer of offers) made.set(offer.id, { offer, at: now });
    for (const [id, item] of made) if (now - item.at > madeMs) made.delete(id);
    return offers.length ? offers : undefined;
  }

  /** The server to send to, or why nothing is sent. */
  async function connection(): Promise<Link | { reason: string }> {
    if (!flag('enabled')) return { reason: 'Sending is turned off for this project (xdevAi.observe.enabled).' };
    if (!vscode.workspace.isTrusted) return { reason: 'Trust this workspace to send it to the operations web.' };
    if (!workspaceFolder()) return { reason: 'Open a folder: the operations web is sent a project.' };
    let base: string;
    try {
      base = observeAddress(settings().get<string>('url', '')).base;
    } catch {
      return { reason: 'No address is set. Run “xDev AI: Connect Operations Web”.' };
    }
    const link = savedLink(await context.secrets.get(secretKey));
    if (!link || link.base !== base) return { reason: 'No token is saved for this address. Run “xDev AI: Connect Operations Web” and type the token there.' };
    if (agreed()?.base !== base) return { reason: 'Sending this project to that address was not agreed to yet. Run “xDev AI: Connect Operations Web”.' };
    return link;
  }

  async function project(): Promise<{ id: string; name: string }> {
    const folder = workspaceFolder() ?? '';
    if (named && named.folder === folder && Date.now() - named.time < 10 * 60_000) return named.project;
    const remote = await gitIn(folder, 10_000)(['remote', 'get-url', 'origin']).catch(() => undefined);
    named = { folder, time: Date.now(), project: observeProject(remote, basename(folder)) };
    return named.project;
  }

  /** A per-role setting of Squad, such as the model of each role; only short plain names are sent. */
  const roleSetting = (key: string): Record<string, string | undefined> => {
    const value = vscode.workspace.getConfiguration('xdevAi.squad').get<Record<string, unknown>>(key, {});
    return Object.fromEntries(Object.entries(value ?? {}).filter(([, item]) => typeof item === 'string' && /^[\w.:[\]-]{1,80}$/.test(item))) as Record<string, string>;
  };

  /** What the steps that work in this window are doing. A step of another window is sent by that window. */
  async function live(busyRuns: readonly string[]): Promise<ObserveLive[]> {
    const steps: ObserveLive[] = [];
    for (const id of busyRuns) {
      const activity = await squad.stepActivity(id).catch(() => undefined);
      if (activity?.source !== 'live' || !activity.since) continue;
      steps.push({
        run: id, step: activity.step, role: activity.role, since: activity.since, counts: activity.counts ?? { reads: 0, edits: 0, commands: 0, problems: 0 },
        items: activity.items.map(item => ({ n: item.n, kind: item.kind, text: item.text, time: item.time ?? Date.now() }))
      });
    }
    return steps;
  }

  async function payload(): Promise<ObservePayload> {
    const snapshot = squad.snapshot();
    const [view, entries, where] = await Promise.all([overview(), audit.read(100), project()]);
    let report: string | undefined;
    let evidence: string | undefined;
    if (flag('documents') && snapshot.workflow) {
      try {
        report = squad.workflowReport();
      } catch {
        // No report yet: the stage results are sent without it.
      }
      try {
        evidence = squad.evidenceFile().markdown;
      } catch {
        // No evidence file yet: the other documents are sent without it.
      }
    }
    return observePayload({
      extension: String((context.extension.packageJSON as { version?: unknown }).version ?? ''), project: where, overview: view,
      runs: snapshot.runs, currentStep: run => squad.currentStep(run), workflow: snapshot.workflow, planTasks: snapshot.plan?.jobs.length ?? 0,
      roleModels: roleSetting('workerModels'), roleEfforts: roleSetting('workerEfforts'), audit: entries,
      live: flag('activity') ? await live(snapshot.busyRuns) : undefined,
      documents: flag('documents') ? observeDocuments(snapshot.workflow, report, evidence) : undefined,
      offers: await offersToSend(), decided: answers.length ? [...answers] : undefined
    });
  }

  function senderFor(link: Link): ObserveSender {
    const key = `${link.base}\n${link.token}`;
    if (!sender || senderKey !== key) {
      senderKey = key;
      warned = false;
      sender = new ObserveSender(async body => {
        const answer = await request(link, '/api/ingest', body);
        return { status: answer.status, error: typeof answer.data.error === 'string' ? answer.data.error.slice(0, 200) : undefined };
      });
    }
    return sender;
  }

  async function localLibrary(): Promise<LibraryLocal> {
    const artifacts: { name: string; hash: string }[] = [];
    for (const artifact of await squad.artifacts?.list() ?? []) {
      const key = `${artifact.id}:${artifact.version}:${artifact.updated}`;
      let hash = hashes.get(key);
      if (!hash) {
        const read = await squad.artifacts!.read(artifact.id).catch(() => undefined);
        if (!read) continue;
        hash = artifactHash(artifact.kind, artifact.description ?? '', read.content);
        hashes.set(key, hash);
      }
      artifacts.push({ name: artifact.name, hash });
    }
    return { skills: squad.customizations.read().skills, memory: squad.memory.read(), artifacts };
  }

  /** `head` is empty when the repository could not be read, so nothing was sent. */
  let knowledgeSent: { at: number; head: string; documents: number; kept?: boolean; error?: string } | undefined;

  /**
   * Sends the list of documents of the knowledge repository: paths and titles, no content. The server keeps the
   * list of the newest commit. A server that does not take it is not a failed sync, and neither is a repository
   * that could not be read: the status says so.
   */
  async function sendKnowledge(link: Link): Promise<void> {
    let found: { index: KnowledgeIndex } | undefined;
    try {
      found = await knowledge?.();
    } catch (error) {
      knowledgeSent = { at: Date.now(), head: '', documents: 0, error: `The knowledge repository could not be read: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500) };
      return;
    }
    if (!found) {
      knowledgeSent = undefined;
      return;
    }
    const hash = knowledgeHash(found.index);
    const saved = context.workspaceState.get<{ server: string; hash: string; at: number }>(knowledgeKey);
    if (saved?.server === link.base && saved.hash === hash && Date.now() - saved.at < knowledgeAgainMs) return;
    const report = { at: Date.now(), head: found.index.head, documents: found.index.total };
    try {
      const answer = await request(link, '/api/machine/knowledge', { v: 1, project: await project(), knowledge: found.index });
      if (answer.status !== 200) {
        knowledgeSent = { ...report, error: answer.status === 404 || answer.status === 403 ? 'This operations web does not take a knowledge list yet. Update the server.' : serverError(answer).message };
        return;
      }
      knowledgeSent = { ...report, kept: answer.data.kept === true };
      await context.workspaceState.update(knowledgeKey, { server: link.base, hash, at: report.at });
    } catch (error) {
      knowledgeSent = { ...report, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** One sync of the library: takes teammates' changes, sends this machine's, and remembers what both now agree on. */
  async function syncLibraryWith(link: Link): Promise<Record<string, unknown>> {
    const where = await project();
    const read = await request(link, `/api/machine/library?project=${where.id}`);
    if (read.status !== 200) throw serverError(read);
    const remote = libraryIndex(read.data);
    const local = await localLibrary();
    const saved = context.workspaceState.get<{ server: string; rev: number; base: LibraryBase }>(libraryKey);
    // A server that lost its library must not look like teammates who deleted everything: then nothing is removed here.
    const lost = !saved || saved.server !== link.base || remote.rev < saved.rev || remote.skills.length + remote.memory.length + remote.artifacts.length === 0;
    const plan = planLibrarySync(local, remote, lost ? emptyLibraryBase() : saved.base);
    // What the plan wants; an item that could not be saved here, or that the server did not take, is taken off below.
    const counts = planCounts(plan);
    counts.received = plan.skills.pulled + plan.skills.conflicts;

    if (plan.skills.changed) await squad.customizations.replaceSkills(plan.skills.merged);
    const mine = new Set(local.memory.map(note => note.id));
    for (const note of plan.memory.pull.filter(item => mine.has(item.id))) {
      counts.received += await squad.memory.edit(note.id, { text: note.text, pinned: note.pinned }).then(() => 1, () => 0);
    }
    if (plan.memory.pull.some(note => !mine.has(note.id))) counts.received += await squad.memory.merge(plan.memory.pull.filter(note => !mine.has(note.id)));
    for (const id of plan.memory.removeLocal) await squad.memory.remove(id);
    for (const item of plan.artifacts.pull) {
      const got = await request(link, `/api/machine/artifact?project=${where.id}&name=${encodeURIComponent(item.name)}`);
      const content = (got.data.artifact as { content?: unknown } | undefined)?.content;
      if (got.status !== 200 || typeof content !== 'string') continue;
      counts.received += await squad.artifacts?.save({ name: item.name, kind: item.kind, description: item.description, content }, item.by ?? 'Teammate', undefined, true)
        .then(() => 1, () => 0) ?? 0;
    }
    for (const name of plan.artifacts.removeLocal) await squad.artifacts?.remove(name).catch(() => undefined);

    // Artifacts go in batches by size; skills and notes go with the first.
    const batches: { name: string; kind: string; description: string; content: string }[][] = [[]];
    let size = 0;
    for (const name of plan.artifacts.upsert) {
      const artifact = await squad.artifacts?.read(name).catch(() => undefined);
      if (!artifact) continue;
      if (size && size + artifact.content.length > batchChars) {
        batches.push([]);
        size = 0;
      }
      batches.at(-1)!.push({ name: artifact.name, kind: artifact.kind, description: artifact.description ?? '', content: artifact.content });
      size += artifact.content.length;
    }
    let index = remote;
    const skipped: string[] = [];
    const first = { skills: { upsert: plan.skills.upsert, remove: plan.skills.remove }, memory: { upsert: plan.memory.upsert, remove: plan.memory.remove } };
    const sending = counts.sent || plan.skills.remove.length || plan.memory.remove.length || plan.artifacts.remove.length;
    counts.sent = plan.skills.upsert.length + plan.memory.upsert.length + batches.flat().length;
    for (const [at, batch] of (sending ? batches : []).entries()) {
      const answer = await request(link, '/api/machine/library', {
        v: 1, project: where, ...(at === 0 ? first : {}), artifacts: { upsert: batch, remove: at === 0 ? plan.artifacts.remove : [] }
      });
      if (answer.status !== 200) throw serverError(answer);
      index = libraryIndex(answer.data);
      if (Array.isArray(answer.data.skipped)) skipped.push(...answer.data.skipped.filter((item): item is string => typeof item === 'string').map(item => item.slice(0, 100)));
    }

    counts.sent = Math.max(0, counts.sent - skipped.length);
    await context.workspaceState.update(libraryKey, { server: link.base, rev: index.rev, base: libraryBase(await localLibrary(), index) });
    const changedHere = plan.skills.changed || counts.received || plan.memory.removeLocal.length || plan.artifacts.removeLocal.length;
    if (plan.skills.changed) await squad.delivery?.skillsChanged?.();
    else if (changedHere) await squad.delivery?.refresh?.();
    const summary = counts.sent + counts.received + counts.removed === 0 ? 'In step with the operations web'
      : [`${counts.sent} sent`, `${counts.received} received`, counts.removed ? `${counts.removed} removed` : '',
        plan.skills.conflicts ? `${plan.skills.conflicts} skill conflict${plan.skills.conflicts === 1 ? '' : 's'} kept as “(sync copy)”` : '',
        skipped.length ? `not taken by the server: ${skipped.slice(0, 5).join(', ')}` : ''].filter(Boolean).join(' · ');
    if (counts.sent + counts.received + counts.removed) void audit.record('team', 'observe_library_sync', true, { ...counts, conflicts: plan.skills.conflicts });
    library = { time: Date.now(), summary };
    await sendKnowledge(link);
    return { ...counts, conflicts: plan.skills.conflicts, ...(skipped.length ? { skipped } : {}), summary };
  }

  function syncLibrary(link: Link): Promise<Record<string, unknown>> {
    lastLibrary = Date.now();
    syncing ??= syncLibraryWith(link).catch((error: unknown) => {
      library = { time: Date.now(), summary: library?.summary ?? '', error: error instanceof Error ? error.message : String(error) };
      throw error;
    }).finally(() => { syncing = undefined; });
    return syncing;
  }

  /** One round: sends the picture, and syncs the library when its turn has come. With `force`, a problem is thrown. */
  async function round(force = false): Promise<{ result: ObserveResult; library?: Record<string, unknown> }> {
    const link = await connection();
    if ('reason' in link) {
      if (force) throw new Error(link.reason);
      return { result: 'waiting' };
    }
    const sending = senderFor(link);
    const picture = await payload();
    lastResult = await sending.send(picture, force);
    // The answers to decisions that this picture carried are with the server now.
    if (lastResult === 'sent' && picture.decided) answers = answers.filter(item => !picture.decided!.some(sent => sent.id === item.id));
    if (lastResult === 'rejected' && !warned) {
      warned = true;
      const connect = 'Connect Again';
      void vscode.window.showWarningMessage(`The operations web at ${link.base} no longer accepts this machine’s token. Nothing is sent until you connect again.`, connect)
        .then(choice => choice === connect ? vscode.commands.executeCommand('xdevAi.observe.connect') : undefined);
    }
    if (force && lastResult === 'failed') throw new Error(sending.lastError ?? 'The operations web could not be reached.');
    if (force && lastResult === 'rejected') throw new Error('The operations web did not accept the token. Run “xDev AI: Connect Operations Web”.');
    let synced: Record<string, unknown> | undefined;
    if (flag('library') && lastResult !== 'rejected' && (force || Date.now() - lastLibrary >= libraryMs)) {
      synced = await syncLibrary(link).catch(error => {
        if (force) throw error;
        return undefined;
      });
    }
    return { result: lastResult, ...(synced ? { library: synced } : {}) };
  }

  /** What a look compares, cheap to build: the state and use of every step, the workflow's stage, and a plan that waits. */
  function glance(): string {
    const { runs, busyRuns, workflow, plan } = squad.snapshot();
    return JSON.stringify([
      busyRuns, runs.map(run => [run.id, run.status, run.finished, run.steps.map(step => [step.status, step.attempts, step.costUsd, step.tokens, step.question])]),
      workflow ? [workflow.id, workflow.approved.length, Boolean(workflow.draft), workflow.planId] : null, plan?.id
    ]);
  }

  async function loop(): Promise<void> {
    if (busy || !flag('enabled')) return;
    // A change is sent at once. While a step works and its log is sent, a round every two seconds; otherwise one per interval.
    const now = glance() + offerGlance(), changed = now !== glanced, waited = Date.now() - lastRound;
    const watching = flag('activity') && squad.snapshot().busyRuns.length > 0;
    if (!changed && !(watching && waited >= logMs) && waited < interval()) return;
    glanced = now;
    busy = true;
    lastRound = Date.now();
    try {
      await round();
    } catch {
      // Kept for the status; the next round tries again.
    } finally {
      busy = false;
    }
  }

  /** With approvals on, what changes an offer and is not in a glance: the commits of finished runs, the draft, and the plan's tasks. */
  function offerGlance(): string {
    if (!allowedKinds().length) return '';
    const { runs, workflow, plan } = squad.snapshot();
    return JSON.stringify([runs.map(run => (run.trees ?? []).map(tree => [tree.commit, tree.merged, tree.pushed?.time, tree.deploy?.time])), workflow?.draft?.length, plan?.jobs.length, allowedKinds()]);
  }

  /** Asks for decisions while this window has offers that a person may still say yes to: every three seconds, or as the server says. */
  async function askLoop(): Promise<void> {
    askTicks++;
    if (asking || askTicks < askEvery || Date.now() < askAgainAt || !flag('enabled')) return;
    const now = Date.now();
    if (![...made.values()].some(item => now - item.at <= decisionMs)) return;
    askTicks = 0;
    asking = true;
    try {
      await askDecisions();
    } catch {
      // The next ask tries again.
    } finally {
      asking = false;
    }
  }

  async function askDecisions(): Promise<void> {
    const link = await connection();
    if ('reason' in link) return;
    const where = await project();
    const answer = await request(link, `/api/machine/decisions?project=${where.id}`);
    // An operations web from before approvals: nothing to ask for, and it keeps working with what is sent.
    if (answer.status === 404) {
      askAgainAt = Date.now() + oldServerMs;
      return;
    }
    if (answer.status !== 200) return;
    const next = Number(answer.data.next);
    askEvery = Number.isFinite(next) ? Math.min(60, Math.max(3, Math.round(next))) : 3;
    for (const decision of readDecisions(answer.data.decisions)) await carryOut(decision);
  }

  /** Writes what was done with a decision: its answer goes with the next picture, which is sent at the next look. */
  function answerDecision(decision: Decision, ok: boolean, message: string, offer?: ObserveOffer, error?: unknown): void {
    const text = redactSecrets(message.replace(/\s+/g, ' ').trim()).slice(0, 200);
    answers = [...answers.filter(item => item.id !== decision.id), { id: decision.id, ok, message: text }].slice(-50);
    void audit.record('web', `web_${decision.kind}`, ok, {
      decision: decision.id, offer: decision.offer, by: decision.by, user: decision.user, ...(offer ? { [offer.run ? 'runId' : offer.workflow ? 'workflowId' : 'planId']: offerSubject(offer) } : {}),
      ...(decision.unchecked ? { unchecked: true } : {}), ...(ok ? {} : { refused: text })
    }, error);
    glanced = '';
  }

  /**
   * Carries out a yes from the web, after checking, in this order: approvals are on here for this kind; this window
   * made the offer; its seal fits what waits now; the yes is at most ten minutes old by the server's count; it was not
   * carried out before. Then it calls what the button in VS Code calls, so every refusal of VS Code holds too.
   */
  async function carryOut(decision: Decision): Promise<void> {
    if (inFlight.has(decision.id) || answers.some(item => item.id === decision.id)) return;
    inFlight.add(decision.id);
    const refuse = (message: string, offer?: ObserveOffer) => {
      answerDecision(decision, false, message, offer);
      void vscode.window.showWarningMessage(`A yes on the operations web by ${decision.by} was not carried out: ${message}`);
    };
    try {
      if (!allowedKinds().includes(decision.kind)) {
        return refuse(flag('approvals') ? `This computer does not take a yes for “${decision.kind}” from the web.` : 'Approvals from the web are off on this computer.');
      }
      const mine = made.get(decision.offer)?.offer;
      if (!mine || mine.kind !== decision.kind) return refuse('This computer did not offer this.');
      const now = (await offersNow([decision.kind])).find(offer => offer.id === decision.offer);
      if (!now || now.seal !== decision.seal || mine.seal !== decision.seal) return refuse('What was approved changed on this computer after it was shown. Nothing was done.', mine);
      if (!(decision.age <= decisionMs)) return refuse('The yes is older than ten minutes. Nothing was done.', mine);
      const done = context.workspaceState.get<string[]>(decidedKey) ?? [];
      if (done.includes(decision.id)) return refuse('This yes was carried out before.', mine);
      if ((now.kind === 'merge' || now.kind === 'push') && (now.check?.state === 'unchecked' || now.check?.state === 'failed') && !decision.unchecked) {
        return refuse('This run is not checked, and the yes did not say to go ahead anyway.', mine);
      }
      // Kept before it is carried out: a window that stops halfway never carries it out a second time.
      await context.workspaceState.update(decidedKey, [...done, decision.id].slice(-200));
      const what = whatOf(now);
      try {
        const result = await execute(now, decision);
        answerDecision(decision, true, result, now);
        void vscode.window.showInformationMessage(`Approved on the operations web by ${decision.by}: ${what}. ${result}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        answerDecision(decision, false, message, now, error);
        void vscode.window.showWarningMessage(`Approved on the operations web by ${decision.by}: ${what}. It was not done: ${message}`);
      }
    } finally {
      inFlight.delete(decision.id);
    }
  }

  /**
   * What the button in VS Code does after its dialog, without the dialog. What the dialog would ask is decided by
   * the offer: the approver set here for a plan, the draft as it was shown for a stage, the proposed target and title
   * for a push. A step that waits for an answer, or a plan that needs a repository chosen, is refused by Squad with its message.
   */
  async function execute(offer: ObserveOffer, decision: Decision): Promise<string> {
    const snapshot = squad.snapshot();
    // The gate and the stage name the person who said yes on the web, not the one git names on this computer.
    const by = webBy(decision.by);
    if (offer.kind === 'plan') {
      const known = new Set(snapshot.runs.map(run => run.id));
      const started = await squad.approve(offer.plan, undefined, snapshot.approver, undefined, { from: 'web', by });
      const entries = await started.finished;
      const runs = squad.snapshot().runs.filter(run => !known.has(run.id));
      if (!runs.length) throw new Error(entries.at(-1)?.text ?? 'The run could not be prepared.');
      return `${runs.length === 1 ? 'Its run is' : `Its ${runs.length} runs are`} ready on the Squad Board.`;
    }
    if (offer.kind === 'step') {
      const started = await squad.runStep(offer.run);
      void started.finished.catch(() => undefined);
      return `${offer.shown.step?.role ?? 'The step'} is working.`;
    }
    if (offer.kind === 'stage') {
      const workflow = snapshot.workflow;
      if (!workflow?.draft || workflow.id !== offer.workflow) throw new Error('The stage has no draft any more.');
      await squad.approveStage(workflow.id, workflow.approved.length, workflow.draft, { draft: workflow.draft, signal: new AbortController().signal }, { by, from: 'web' });
      return 'The stage is approved.';
    }
    const web = squad.delivery?.web;
    if (!web || !offer.run) throw new Error('Open the Squad view of this window to merge, push, or deploy.');
    const plan = offer.kind === 'merge' ? await web.merge(offer.run, decision.by)
      : offer.kind === 'push' ? await web.push(offer.run, { target: offer.shown.target, title: offer.shown.title }, decision.by)
        : await web.deploy(offer.run, decision.by);
    if (typeof plan === 'string') throw new Error(plan);
    const { summary, links } = await plan.apply();
    return [summary, ...links].join(' ');
  }

  const notAgreed = () => (['activity', 'documents', 'library', 'approvals'] as const).filter(key => turnedOn(key) && !flag(key)).map(key => `xdevAi.observe.${key}`);

  async function status(): Promise<Record<string, unknown>> {
    const link = await connection();
    const connected = !('reason' in link);
    return {
      connected, ...(connected ? {} : { reason: link.reason }),
      enabled: flag('enabled'), url: settings().get<string>('url', '') || undefined,
      // The workspace of the operations web this project is sent into; a project belongs to one workspace there.
      workspace: connected ? agreed()?.workspace : undefined,
      project: workspaceFolder() ? await project() : undefined,
      sends: { liveLog: flag('activity'), stageDocuments: flag('documents'), library: flag('library') },
      // A yes from the web to what this computer offers: on or off, and for which kinds. Only the person at this computer turns it on.
      approvals: {
        on: allowedKinds().length > 0, kinds: allowedKinds(),
        ...(allowedKinds().length ? { asksEverySeconds: askEvery, offers: [...made.values()].filter(item => Date.now() - item.at <= decisionMs).length } : {}),
        ...(flag('approvals') && !squad.delivery?.web && (agreed()?.approvalKinds ?? []).some(kind => deliveryKinds.includes(kind)) ? { note: 'Merge, push, and deploy are offered from a window with the Squad view.' } : {})
      },
      ...(notAgreed().length ? { notAgreed: notAgreed(), note: 'These are turned on in the settings but were not agreed to on this computer, so they are not sent. The user runs “xDev AI: Connect Operations Web” to agree.' } : {}),
      intervalSeconds: interval() / 1000,
      pace: `A change in a run or the workflow is sent within ${loopMs / 1000} second; the log of a working step every ${logMs / 1000} seconds; an unchanged picture every intervalSeconds.`,
      lastSentAt: sender?.lastSentAt ? new Date(sender.lastSentAt).toISOString() : undefined, lastResult, lastError: sender?.lastError,
      library: flag('library') ? { lastSyncAt: library ? new Date(library.time).toISOString() : undefined, summary: library?.summary || undefined, error: library?.error } : undefined,
      // The knowledge repository: the commit this machine's list was read at, and whether the web keeps that list or a newer one.
      knowledge: flag('library') && knowledgeSent ? {
        ...(knowledgeSent.head ? { sentAt: new Date(knowledgeSent.at).toISOString(), head: knowledgeSent.head, documents: knowledgeSent.documents } : {}),
        ...(knowledgeSent.error ? { error: knowledgeSent.error } : { state: knowledgeSent.kept ? 'The web shows this list.' : 'The web keeps the list of a newer commit; this clone is behind.' })
      } : undefined
    };
  }

  squad.observe = {
    status,
    async push() {
      const { result, library: synced } = await round(true);
      return { result, ...(synced ? { library: synced } : {}), ...(await status()) };
    },
    async syncLibrary() {
      if (!flag('library')) throw new Error('The library is not shared. The user picks “Team library” in “xDev AI: Connect Operations Web”, which turns on xdevAi.observe.library and records the agreement on this computer.');
      const link = await connection();
      if ('reason' in link) throw new Error(link.reason);
      return syncLibrary(link);
    }
  };

  async function connect(): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to send it to the operations web.');
    if (!workspaceFolder()) throw new Error('Open a folder first: the operations web is sent a project.');
    // A window that opened before an update runs the new code with the old list of settings, and VS Code
    // refuses to save a setting it does not know. Say so before a token is issued, not after.
    if (settings().inspect<string>('url')?.defaultValue === undefined) {
      const reload = 'Reload Window';
      const choice = await vscode.window.showWarningMessage('Reload this window before connecting.', {
        modal: true, detail: 'xDev AI was updated after this window opened, so VS Code does not know the operations web settings yet. It reads them when the window reloads.'
      }, reload);
      if (choice === reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }
    const typed = await vscode.window.showInputBox({
      title: 'Connect Operations Web (1/2): address',
      prompt: 'The address of your team’s operations web. You sign in there with your own account in the next step.',
      value: settings().get<string>('url', ''), placeHolder: 'https://ops.example.com', ignoreFocusOut: true,
      validateInput: value => {
        try {
          observeAddress(value);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : 'Enter the address.';
        }
      }
    });
    if (!typed) return;
    const address = observeAddress(typed);
    const kept = savedLink(await context.secrets.get(secretKey));
    const reuse = kept?.base === address.base ? kept.token : undefined;
    if (address.insecure) {
      const anyway = 'Connect Without Encryption';
      const choice = await vscode.window.showWarningMessage(`${address.base} does not use HTTPS.`, {
        modal: true, detail: 'The token and everything sent travel unencrypted, so anyone on the network path can read them. Use this only inside a network you trust.'
      }, anyway);
      if (choice !== anyway) return;
    }
    const ways = [
      { way: 'browser' as const, label: 'Sign in with the browser', detail: 'Opens the operations web. You sign in there and allow this machine; no token is typed.' },
      ...(reuse ? [{ way: 'keep' as const, label: 'Keep the saved token', detail: 'This machine was let in at this address before.' }] : []),
      { way: 'token' as const, label: 'Paste a machine token', detail: 'A token that an admin of the operations web issued for this machine.' }
    ];
    const how = await vscode.window.showQuickPick(ways, { title: 'Connect Operations Web (2/2): how this machine signs in', ignoreFocusOut: true });
    if (!how) return;
    let token = reuse;
    if (how.way === 'browser') token = await browserToken(address.base);
    else if (how.way === 'token') {
      token = (await vscode.window.showInputBox({
        title: 'Connect Operations Web: machine token',
        prompt: 'Paste the token the admin issued for this machine (it starts with xdo_). It stays in VS Code secret storage.',
        password: true, ignoreFocusOut: true,
        validateInput: value => observeTokenPattern.test(value.trim()) ? undefined : 'Paste the machine token. It starts with xdo_.'
      }))?.trim();
    }
    if (!token) return;
    const link: Link = { base: address.base, token };
    const ping = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking the operations web…' }, () => request(link, '/api/ingest'));
    if (ping.status === 401) throw new Error('The operations web did not accept this token. Ask its admin for a new one.');
    if (ping.status !== 200 || ping.data.service !== 'xdev-ops') throw new Error(`${address.base} did not answer as an xDev AI operations web (status ${ping.status}).`);

    const extras = [
      { key: 'activity' as const, label: 'Live log of working steps', detail: 'The files a worker reads and edits, its searches, and the commands it runs.' },
      { key: 'documents' as const, label: 'Stage documents', detail: 'The approved result of each workflow stage, the SDLC report, and the evidence file.' },
      { key: 'library' as const, label: 'Team library', detail: 'Skills, Squad memory, and shared artifacts go up, and teammates’ come down to this machine.' },
      { key: 'approvals' as const, label: 'Approve on the web', detail: 'People who may approve on the web can say yes to what waits here: a plan, a step, a stage, and the kinds you add next.' }
    ];
    const picked = await vscode.window.showQuickPick(extras.map(item => ({ ...item, picked: turnedOn(item.key) })), {
      title: 'Besides runs, cost, and quotas: what else does this project send?', canPickMany: true, ignoreFocusOut: true
    });
    if (!picked) return;
    const chosen = Object.fromEntries(extras.map(item => [item.key, picked.some(candidate => candidate.key === item.key)])) as Record<Extra, boolean>;
    // What a yes from the web may do here: each kind is chosen at this computer. Merge, push, and deploy use your git sign-in.
    let kinds: ApprovalKind[] = [];
    if (chosen.approvals) {
      const labels: Record<ApprovalKind, [string, string]> = {
        plan: ['Approve a plan', 'Prepares its runs, as Approve in the Squad view does.'], step: ['Run the next step', 'Starts a worker on the next step of a run.'],
        stage: ['Approve a workflow stage', 'Approves the draft of the current stage as it was shown.'], merge: ['Merge a run', 'Merges its branch locally, with your git.'],
        push: ['Push a run', 'Pushes its branch with your git sign-in and opens a merge request.'], deploy: ['Ask for a deploy', 'Opens the deploy merge request of a pushed run.']
      };
      const wanted = settings().get<unknown>('approvalKinds', defaultApprovalKinds);
      const kindsPicked = await vscode.window.showQuickPick(approvalKinds.map(key => ({ key, label: labels[key][0], detail: labels[key][1], picked: Array.isArray(wanted) && wanted.includes(key) })), {
        title: 'What may people say yes to on the web, on this computer?', canPickMany: true, ignoreFocusOut: true
      });
      if (!kindsPicked) return;
      kinds = approvalKinds.filter(kind => kindsPicked.some(item => item.key === kind));
      if (!kinds.length) chosen.approvals = false;
    }
    const send = 'Send This Project';
    // A token sends into one workspace of the operations web: the one the user chose in the browser, or the one whose admin made the token.
    const space = typeof ping.data.workspace === 'string' ? ping.data.workspace.replace(/[\r\n]/g, ' ').slice(0, 40) : undefined;
    const who = [typeof ping.data.user === 'string' ? `as ${ping.data.user.slice(0, 60)}` : '', typeof ping.data.machine === 'string' ? `machine “${ping.data.machine.slice(0, 40)}”` : '',
      space ? `into workspace “${space}”` : ''].filter(Boolean).join(', ');
    const agreed = await vscode.window.showWarningMessage(`Send this project to ${address.base}?`, {
      modal: true, detail: `${who ? `The token signs this machine in ${who}.\n\n` : ''}${observeConsent({ ...chosen, approvalKinds: kinds })}`
    }, send);
    if (agreed !== send) return;

    await context.secrets.store(secretKey, JSON.stringify(link));
    await context.workspaceState.update(consentKey, { base: address.base, ...chosen, ...(chosen.approvals ? { approvalKinds: kinds } : {}), ...(space ? { workspace: space } : {}) } satisfies Consent);
    const target = vscode.ConfigurationTarget.Workspace;
    await settings().update('url', address.base, target);
    for (const item of extras) await settings().update(item.key, chosen[item.key], target);
    if (chosen.approvals) await settings().update('approvalKinds', kinds, target);
    await settings().update('enabled', true, target);
    void audit.record('user', 'observe_connect', true, { url: address.base, ...chosen, ...(chosen.approvals ? { approvalKinds: kinds } : {}) });
    lastRound = Date.now();
    const { result } = await round(true);
    const open = 'Open Operations Web';
    const choice = await vscode.window.showInformationMessage(`This project is ${result === 'sent' ? 'now sent' : 'connected'} to ${address.base}.`, open);
    if (choice === open) void vscode.env.openExternal(vscode.Uri.parse(address.base));
  }

  async function disconnect(): Promise<void> {
    await settings().update('enabled', false, vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
    await context.workspaceState.update(consentKey, undefined);
    void audit.record('user', 'observe_disconnect', true);
    const forget = 'Forget the Token';
    const choice = await vscode.window.showInformationMessage('This project is no longer sent to the operations web. What was sent stays there.', forget);
    if (choice === forget) {
      await context.secrets.delete(secretKey);
      sender = undefined;
      void vscode.window.showInformationMessage('The machine token is removed from this computer. Other projects stop sending too.');
    }
  }

  const run = (task: () => Promise<unknown>) => async () => {
    try {
      await task();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'The operations web request failed.');
    }
  };
  const timer = setInterval(() => void loop(), loopMs);
  const askTimer = setInterval(() => void askLoop(), loopMs);
  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    { dispose: () => clearInterval(askTimer) },
    vscode.commands.registerCommand('xdevAi.observe.connect', run(connect)),
    vscode.commands.registerCommand('xdevAi.observe.disconnect', run(disconnect)),
    vscode.commands.registerCommand('xdevAi.observe.push', run(async () => {
      const { result, library: synced } = await round(true);
      void vscode.window.showInformationMessage(`Operations web: ${result === 'sent' ? 'sent' : 'nothing new to send'}${synced ? ` · library: ${String(synced.summary)}` : ''}.`);
    })),
    vscode.commands.registerCommand('xdevAi.observe.syncLibrary', run(async () => {
      const synced = await squad.observe!.syncLibrary();
      void vscode.window.showInformationMessage(`Library: ${String(synced.summary)}.`);
    })),
    vscode.commands.registerCommand('xdevAi.observe.open', run(async () => {
      const { base } = observeAddress(settings().get<string>('url', ''));
      await vscode.env.openExternal(vscode.Uri.parse(base));
    })),
    // An artifact saved here reaches teammates on the next look instead of the next minute.
    ...(squad.artifacts ? [squad.artifacts.onDidSave(() => { lastLibrary = 0; lastRound = 0; })] : [])
  );
}
