import type { KanbanSource } from './kanban';
import {
  checkTeamAction, parseTeamAction, parseTeamDoc, pendingTeamActions, teamAction, teamBoard, teamCardRequest, teamDoc, teamDocKey,
  teamPaths, teamSummary, type TeamAction, type TeamBoard, type TeamDoc, type TeamHandled, type TeamMember, type TeamMemberSummary, type TeamRequest,
  type TeamResult
} from './team-board';
import type { TeamBranch } from './team-git';

export type TeammateApprovals = 'ask' | 'apply' | 'ignore';

/** What TeamSync needs from the editor; kept free of the VS Code API so tests can drive two members on real git. */
export interface TeamSyncHost {
  member(): Promise<TeamMember>;
  source(): KanbanSource;
  approvals(): TeammateApprovals;
  /** Asks the owner about a teammate's request; undefined leaves it for later. */
  ask(action: TeamAction, summary: string): Promise<'apply' | 'decline' | undefined>;
  /** Runs the request on this machine. */
  apply(action: TeamAction): Promise<void>;
  changed(): void;
  record(action: string, ok: boolean, details: Record<string, unknown>, error?: unknown): void;
}

export interface TeamView extends TeamBoard {
  me?: string;
  synced?: number;
  error?: string;
}

/**
 * Keeps this member's board on the team branch and reads teammates' boards and requests from it. One sync runs at
 * a time; a publish asked for meanwhile waits for it.
 */
export class TeamSync {
  private docs: TeamDoc[] = [];
  private sent: TeamAction[] = [];
  private handled: TeamHandled[] | undefined;
  private me?: TeamMember;
  private published = '';
  private synced?: number;
  private error?: string;
  private running: Promise<void> = Promise.resolve();
  /** Requests the owner is being asked about, by id, so they can also be answered elsewhere (MCP). */
  private asking = new Map<string, { action: TeamAction; summary: string }>();

  /** Teammates' requests waiting for the owner's answer. */
  waiting(): { id: string; kind: TeamAction['kind']; from: string; summary: string; at: number }[] {
    return [...this.asking.values()].map(({ action, summary }) => ({ id: action.id, kind: action.kind, from: action.by.name, summary, at: action.at }));
  }

  /**
   * Answers a waiting request from somewhere other than the question in VS Code, runs the sync that handles it, and
   * returns what happened: applied, declined, stale, or failed. A later answer to the VS Code question is ignored.
   */
  async answer(id: string, choice: 'apply' | 'decline'): Promise<{ result: TeamResult; note?: string }> {
    if (!this.asking.has(id)) throw new Error('This request is not waiting any more. List the requests again.');
    this.asking.delete(id);
    this.decided.set(id, choice);
    await this.sync();
    const handled = this.handled?.find(item => item.id === id);
    if (!handled) throw new Error('The request was not handled. It may have been withdrawn; list the requests again.');
    return { result: handled.result, ...(handled.note ? { note: handled.note } : {}) };
  }
  private publishTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly branch: TeamBranch, private readonly host: TeamSyncHost, private readonly publishDelayMs = 5_000) {}

  /** Fetches, handles requests to this member, and publishes this member's board when it changed. */
  sync(): Promise<void> {
    const next = this.running.then(() => this.syncNow());
    this.running = next.catch(() => undefined);
    return next;
  }

  /** Publishes after the board has been quiet for a moment, so a burst of changes is one commit. */
  publishSoon(): void {
    clearTimeout(this.publishTimer);
    this.publishTimer = setTimeout(() => void this.sync().catch(() => undefined), this.publishDelayMs);
  }

  dispose(): void {
    clearTimeout(this.publishTimer);
  }

  view(): TeamView {
    return {
      ...teamBoard(this.docs, this.me?.id ?? '', this.sent),
      ...(this.me ? { me: this.me.name } : {}), ...(this.synced ? { synced: this.synced } : {}), ...(this.error ? { error: this.error } : {})
    };
  }

  /** Every member's board in a line, with when this machine last synced and why the last sync failed. */
  summary(): { members: TeamMemberSummary[]; synced?: number; error?: string } {
    return {
      members: teamSummary(this.docs, this.me?.id ?? ''),
      ...(this.synced ? { synced: this.synced } : {}), ...(this.error ? { error: this.error } : {})
    };
  }

  docOf(memberId: string): TeamDoc | undefined {
    return this.docs.find(doc => doc.member.id === memberId);
  }

  /** Sends a request to a teammate: moving their card to Running, or approving their workflow stage. */
  async request(target: { card: string; answer?: string } | { member: string }): Promise<string> {
    await this.running;
    const me = this.me ?? await this.host.member();
    let owner: string;
    let request: TeamRequest;
    if ('card' in target) {
      const found = teamCardRequest(this.docs, target.card, target.answer);
      if ('error' in found) throw new Error(found.error);
      ({ owner, request } = found);
    } else {
      const workflow = this.docOf(target.member)?.workflow;
      if (!workflow?.stage || !workflow.draftHash) throw new Error('This workflow has no draft waiting for approval.');
      owner = target.member;
      request = { kind: 'approveStage', workflowId: workflow.id, step: workflow.step, draftHash: workflow.draftHash };
    }
    if (owner === me.id) throw new Error('Approve your own work on your board.');
    const action = teamAction(request, owner, me);
    await this.branch.write({ [teamPaths.action(owner, action.id)]: JSON.stringify(action, null, 1) }, `Squad request to ${this.docOf(owner)?.member.name ?? owner}`);
    this.sent.push(action);
    this.host.record('team_request', true, { kind: action.kind, to: owner });
    this.host.changed();
    return `Sent to ${this.docOf(owner)?.member.name ?? 'your teammate'}. It runs on their machine once they accept it.`;
  }

  private async syncNow(): Promise<void> {
    clearTimeout(this.publishTimer);
    try {
      this.me ??= await this.host.member();
      await this.branch.fetch();
      await this.read();
      const results = await this.handle();
      const doc = teamDoc(this.host.source(), this.me, this.handled ?? []);
      const key = teamDocKey(doc);
      if (key !== this.published || results.length) {
        const files: Record<string, string | null> = { [teamPaths.member(this.me.id)]: JSON.stringify(doc, null, 1) };
        for (const action of results) files[teamPaths.action(this.me.id, action.id)] = null;
        await this.branch.write(files, `Squad board of ${this.me.name}`);
        this.published = key;
        this.docs = [...this.docs.filter(item => item.member.id !== doc.member.id), doc];
      }
      this.synced = Date.now();
      this.error = undefined;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.host.changed();
    }
  }

  private async read(): Promise<void> {
    const files = await this.branch.read(['members/', 'actions/']);
    const docs: TeamDoc[] = [];
    const actions: TeamAction[] = [];
    for (const [path, raw] of files) {
      const member = teamPaths.memberOf(path);
      const doc = member && parseTeamDoc(raw, member);
      if (doc) docs.push(doc);
      const target = teamPaths.actionOf(path);
      const action = target && parseTeamAction(raw, target.owner, target.id);
      if (action) actions.push(action);
    }
    this.docs = docs;
    const mine = docs.find(doc => doc.member.id === this.me!.id);
    // The handled list lives in this member's own file, so it survives a reload or another machine of the same member.
    this.handled ??= mine?.handled ?? [];
    if (mine) this.published ||= teamDocKey(mine);
    this.sent = actions.filter(action => action.by.id === this.me!.id);
    this.inbox = actions.filter(action => action.owner === this.me!.id);
    // A request the teammate withdrew is not waiting any more.
    for (const id of this.asking.keys()) if (!this.inbox.some(action => action.id === id)) this.asking.delete(id);
  }

  private inbox: TeamAction[] = [];

  /** Handles requests to this member; returns the ones that are done with, so their files are removed. */
  private async handle(): Promise<TeamAction[]> {
    const mode = this.host.approvals();
    if (mode === 'ignore') {
      this.asking.clear();
      return [];
    }
    const done: TeamAction[] = [];
    for (const action of pendingTeamActions(this.inbox, this.handled ?? [])) {
      const check = checkTeamAction(action, this.host.source());
      let result: TeamResult;
      let note: string | undefined;
      if (!check.ok) {
        result = 'stale';
        note = check.reason;
      } else {
        const answer = mode === 'apply' ? 'apply' : this.decided.get(action.id);
        if (!answer) {
          if (!this.asking.has(action.id)) {
            this.asking.set(action.id, { action, summary: check.summary });
            // Asked without holding up the sync; the choice is handled by the sync it starts.
            void this.host.ask(action, check.summary).then(choice => {
              // Answered elsewhere already, or no longer waiting.
              if (!this.asking.delete(action.id)) return;
              if (choice) {
                this.decided.set(action.id, choice);
                void this.sync().catch(() => undefined);
              }
            }, () => this.asking.delete(action.id));
          }
          continue;
        }
        ({ result, note } = await this.run(action, answer));
      }
      this.decided.delete(action.id);
      this.asking.delete(action.id);
      this.handled = [...(this.handled ?? []), { id: action.id, result, at: Date.now(), ...(note ? { note: note.slice(0, 300) } : {}) }].slice(-100);
      this.host.record('team_request_handled', result === 'applied', { kind: action.kind, from: action.by.name, result, ...(note ? { note } : {}) });
      done.push(action);
    }
    return done;
  }

  private decided = new Map<string, 'apply' | 'decline'>();

  private async run(action: TeamAction, answer: 'apply' | 'decline'): Promise<{ result: TeamResult; note?: string }> {
    if (answer === 'decline') return { result: 'declined' };
    // Checked again: the owner may have acted while the question was open.
    const check = checkTeamAction(action, this.host.source());
    if (!check.ok) return { result: 'stale', note: check.reason };
    try {
      await this.host.apply(action);
      return { result: 'applied' };
    } catch (error) {
      return { result: 'failed', note: error instanceof Error ? error.message : String(error) };
    }
  }
}
