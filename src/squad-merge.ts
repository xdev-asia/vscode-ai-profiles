/**
 * SquadChat's methods for a finished run's changes: combining runs, resolving their conflicts, discarding files, asking for changes, and recording merges, pushes, and deploys.
 * Each function is the body of the SquadChat method of the same name and takes the chat first; the method calls it.
 * Code here reaches other methods through `chat`, so that a method replaced on an instance is the one that runs.
 */
import { randomUUID } from 'node:crypto';
import { healthy, type DeployProgress, type DeployState } from './deploy-link';
import { deliveryCheck, overrideActions, repoName, runCheckState, type RunCheck } from './run-check';
import type { FileChange, PushResult } from './squad-worktree';
import { terminalProfileId } from './terminal-profiles';
import type { RunGate } from './workflow';
import type { SquadChat } from './squad-chat';
import { noRoomText } from './command-agreement';
import { noRoomFrom } from './squad-plan';
import {
  addGate, claudeAgent, disposableRun, gitAnswer, insertSteps, inVsCode, keptRuns, runLimit, runName, shorten, type CombinedRun, type GateOrigin, type RunRecord,
  type RunStep, type RunTree, type StartedRun, type Thread, type WorkerHost
} from './squad-types';

/** The finished, committed runs that can be combined with this one: the other tasks of its parallel plan. */
export function combinable(chat: SquadChat, id: unknown): RunRecord[] {
  const record = chat.run(id);
  if (!record?.batch) return [];
  const ready = (chat.read().runs ?? []).filter(candidate => candidate.batch === record.batch && candidate.status !== 'active'
    && !candidate.combined && !candidate.combinedInto && (candidate.trees ?? []).some(tree => tree.commit && !tree.merged));
  // The runs of a plan are kept in the order of its tasks, which is the order they are merged in.
  return ready.length > 1 && ready.some(candidate => candidate.id === record.id) ? ready : [];
}

/**
 * Combines finished runs into a new run: one worktree per repository on a new branch, into which each run's
 * branch is merged in turn. A run whose changes conflict with those merged before it is left out, with the
 * files named, and nothing of it stays in the new branch. The new run gets a Review and a Tests step when
 * those roles have an account, so the changes are checked together; like every run, nothing is merged into
 * your checkout or pushed.
 */
export async function combine(chat: SquadChat, input: unknown, signal?: AbortSignal): Promise<StartedRun> {
  chat.requireChatIdle();
  const ids = Array.isArray(input) ? [...new Set(input.map(String))] : chat.combinable(input).map(record => record.id);
  if (ids.length < 2) throw new Error('Choose at least two finished runs to combine.');
  if (ids.length > 8) throw new Error('Combine at most eight runs at a time.');
  const sources = ids.map(id => {
    const record = chat.run(id);
    if (!record) throw new Error('One of the runs is no longer available.');
    if (record.status === 'active' || chat.busyRun(record.id)) throw new Error(`Finish the run “${runName(record)}” before combining it.`);
    if (record.combined) throw new Error(`“${runName(record)}” is itself a combined run.`);
    if (!(record.trees ?? []).some(tree => tree.commit)) throw new Error(`The run “${runName(record)}” has no committed changes.`);
    return record;
  });
  const mergeBranch = chat.host?.worktrees.mergeBranch?.bind(chat.host.worktrees);
  if (!chat.host || !mergeBranch) throw new Error('This window cannot combine runs.');
  const host = chat.host;
  const targets = [...new Set(sources.flatMap(record => (record.trees ?? []).filter(tree => tree.commit).map(tree => tree.target)))];
  // The combined run is one more run. When the list is full, the oldest run whose work is merged or pushed makes room,
  // unless it has a service that xDev AI may not stop: then the next one does.
  const kept = chat.read().runs ?? [];
  let spare: RunRecord | undefined;
  let blocked: string | undefined;
  if (kept.length >= runLimit) {
    for (const old of [...kept].reverse()) {
      if (ids.includes(old.id) || !disposableRun(old)) continue;
      const left = await chat.servicesThatCannotStop(old.id);
      if (!left.length) {
        spare = old;
        break;
      }
      blocked ??= noRoomText(runLimit, runName(old), left.map(repoName));
    }
    if (!spare) throw new Error(blocked ? `${blocked} Nothing was combined.` : `Squad keeps ${runLimit} runs per project. Push, merge, or remove an older run before combining.`);
  }
  await host.checkDisk?.();
  const directory = await chat.directory();

  return chat.launch(`Combining ${sources.length} runs…`, signal, () => undefined, async run => {
    if (spare) {
      await chat.disposeRun(spare);
      // A run that did not make room after all is never cut from the list of runs: nothing is made.
      if (chat.run(spare.id)) throw new Error(`${await noRoomFrom(chat, spare)} Nothing was combined.`);
    }
    const runId = randomUUID();
    const trees: RunTree[] = [];
    const results: CombinedRun[] = sources.map(record => ({ run: record.id, title: runName(record), branch: record.trees?.find(tree => tree.commit)?.branch ?? '', merged: false }));
    try {
      await host.prepare?.();
      for (const [index, target] of targets.entries()) {
        const first = sources.flatMap(record => record.trees ?? []).find(tree => tree.target === target && tree.commit)!;
        // The new branch starts where the runs started, so each merge brings in exactly that run's changes.
        const worktree = await host.worktrees.create(first.repo, runId, targets.length > 1 ? `${index + 1}-${target.split('/').at(-1)}` : undefined, first.base);
        trees.push({ ...worktree, target });
        for (const [position, record] of sources.entries()) {
          const tree = (record.trees ?? []).find(candidate => candidate.target === target && candidate.commit);
          if (!tree) continue;
          run.status = `Merging ${results[position].title.slice(0, 60)}…`;
          chat.changed();
          const outcome = await mergeBranch(worktree, tree.branch, `Merge ${results[position].title}`);
          // A run counts as merged only when it merged in every repository it changed.
          if (outcome.merged) results[position].merged = !results[position].conflicts;
          else {
            const files = outcome.conflicts.map(file => targets.length > 1 ? `${repoName(target)}/${file}` : file);
            results[position] = { ...results[position], merged: false, conflicts: [...(results[position].conflicts ?? []), ...files] };
          }
        }
        const prepared = await host.worktrees.setup?.(worktree, host.worktreeLinks?.() ?? []).catch(() => undefined);
        if (prepared?.linked.length) trees[trees.length - 1] = { ...trees[trees.length - 1], linked: prepared.linked };
      }
      if (!results.some(result => result.merged)) throw new Error('None of the runs could be merged.');
    } catch (error) {
      for (const tree of trees) await host.worktrees.remove(tree).catch(() => undefined);
      throw error;
    }
    const merged = results.filter(result => result.merged);
    const left = results.filter(result => !result.merged);
    const summary = merged.map(result => result.title).join('; ');
    // Review and Tests look at the changes together, which no single run did.
    const steps: RunStep[] = [];
    for (const role of ['Review', 'Tests'] as const) {
      const agent = chat.agentFor(role, directory);
      if (!agent) continue;
      const brief = role === 'Review'
        ? `These changes were made separately and are now merged into one branch: ${summary}. Review them together: do they fit each other, and does anything one of them changed break another?`
        : `These changes were made separately and are now merged into one branch: ${summary}. Run the tests on the combined code and add tests where the changes meet.`;
      steps.push({
        role, brief: shorten(brief, 4_000), profile: agent.name, kind: agent.kind, accountId: agent.id, revision: agent.revision,
        ...(agent.kind === 'claude' ? { repo: targets[0] } : {}),
        status: 'pending'
      });
    }
    const request = `Combine: ${results.map(result => result.title).join('; ')}`;
    const record: RunRecord = {
      id: runId, request, title: `Combine ${merged.length} changes`, prompt: shorten(`Combined: ${summary}`, 500), time: Date.now(), status: 'active',
      approver: sources[0].approver ?? 'human', costUsd: 0, sessions: [], steps, trees, combined: results
    };
    await chat.write(state => {
      state.runs = keptRuns([record, ...(state.runs ?? [])]);
      for (const saved of state.runs) if (merged.some(result => result.run === saved.id)) saved.combinedInto = runId;
      state.entries.push({
        author: 'Squad', run: runId,
        text: `Combined ${merged.length} of ${results.length} runs on branch ${trees[0].branch}, in a separate worktree; your checkout is not changed.${left.length
          ? ` Left out because they change the same lines as a run merged before them: ${left.map(result => `“${result.title}” (${(result.conflicts ?? []).slice(0, 5).join(', ')})`).join('; ')}. Use Resolve conflicts on the combined run to have Implement merge them, or ask for those changes again with Request changes.`
          : ''} ${steps.length ? `Run ${steps.map(step => step.role).join(' and ')} under Worker runs to check the changes together, or finish the run.` : 'Finish the run to keep the branch.'}`
      });
    }, run);
  });
}

/** The worktree a step works in: its repository's, or the run's only one. */
/**
 * Adds a step to a combined run for each run it left out: Implement merges that run's branch and resolves the
 * conflicts. The steps go before the checks that are still to run. `sourceInput` names one left-out run, and
 * `accountInput` the Claude Code account that merges. Without it: Implement's account, else the first account of
 * the pool, else the account that implemented the run that was left out.
 */
export async function resolveConflicts(chat: SquadChat, id: unknown, sourceInput?: unknown, accountInput?: unknown): Promise<RunRecord> {
  chat.requireRunIdle(id);
  const record = chat.run(id);
  if (!record?.combined) throw new Error('Only a combined run can merge the runs it left out.');
  const worktrees = chat.host?.worktrees;
  if (!worktrees?.mergedInto || !worktrees.startMerge) throw new Error('This window cannot resolve conflicts.');
  const one = typeof sourceInput === 'string' && sourceInput ? sourceInput : undefined;
  const open = new Set(record.steps.filter(step => step.resolves && step.status !== 'done' && step.status !== 'skipped').map(step => step.resolves));
  const left = record.combined.filter(part => !part.merged && !open.has(part.run) && (!one || part.run === one));
  if (!left.length) throw new Error(one ? 'That run is not left out of this combined run, or a step already merges it.' : 'No run is left out of this combined run, or steps already merge them.');
  const merged = (record.trees ?? []).find(tree => tree.merged);
  if (merged) throw new Error(`${merged.branch} is already merged. Start a new request in chat instead.`);
  const directory = await chat.directory();
  const enabled = directory.terminals.filter(profile => !profile.disabled);
  const hasAccount = accountInput !== undefined && accountInput !== null && accountInput !== '';
  const named = hasAccount ? enabled.find(profile => terminalProfileId(profile) === accountInput || profile.name === accountInput) : undefined;
  if (hasAccount && !named) throw new Error('That is not an enabled Claude Code account here.');
  const seat = chat.agentFor('Implement', directory);
  const preferred = named ?? (seat?.kind === 'claude' ? undefined : chat.poolProfiles(directory, chat.options())[0]);
  const steps: RunStep[] = [];
  for (const part of left) {
    const source = chat.run(part.run);
    if (!source) throw new Error(`The run “${part.title}” was removed, so its branch can no longer be merged.`);
    if (source.status === 'active' || chat.busyRun(source.id)) throw new Error(`Finish the run “${runName(source)}” before merging it.`);
    // A run planned with its own accounts may have no Implement seat: the account that made the change merges it.
    const author = [...source.steps].reverse().find(step => step.role === 'Implement' && step.kind === 'claude');
    const pooled = preferred ?? (seat?.kind === 'claude' ? undefined : author && enabled.find(profile => terminalProfileId(profile) === author.accountId));
    const agent = pooled ? claudeAgent(pooled) : seat;
    if (agent?.kind !== 'claude') throw new Error('Assign a Claude Code account to Implement under Roles to resolve conflicts.');
    for (const tree of record.trees ?? []) {
      const theirs = (source.trees ?? []).find(candidate => candidate.target === tree.target && candidate.commit);
      if (!theirs || await worktrees.mergedInto(tree, theirs.branch)) continue;
      const files = (part.conflicts ?? []).slice(0, 10).join(', ');
      steps.push({
        role: 'Implement', profile: agent.name, kind: 'claude', accountId: agent.id, revision: agent.revision, repo: tree.target, status: 'pending',
        brief: `Merge the change “${part.title}” into this branch. It was left out because it and a change merged before it edit the same lines${files ? ` (${files})` : ''}. Resolve each conflict so that what both changes intend is kept.`,
        resolves: part.run, ...(pooled ? { pooled: true } : {})
      });
    }
  }
  if (!steps.length) throw new Error('The branches of those runs are already merged into this run.');
  await chat.updateRun(record.id, (saved, state) => {
    // A step of this run may have started while git was asked about the branches.
    chat.requireRunIdle(record.id);
    const next = saved.status === 'active' ? chat.currentStep(saved) : -1;
    insertSteps(saved, next < 0 ? saved.steps.length : next, steps);
    saved.status = 'active';
    state.entries.push({ author: 'You', to: 'Implement', run: record.id, text: `Merge what was left out and resolve the conflicts: ${left.map(part => `“${part.title}”`).join(', ')}` });
  });
  return chat.run(record.id)!;
}

/** Whether the branch of a left-out run is now merged in every repository of the combined run that it changed. */
export async function wholeMerged(chat: SquadChat, record: RunRecord, source: string): Promise<boolean> {
  const theirs = (chat.run(source)?.trees ?? []).filter(tree => tree.commit);
  for (const tree of record.trees ?? []) {
    const branch = theirs.find(candidate => candidate.target === tree.target)?.branch;
    if (branch && !(await chat.host!.worktrees.mergedInto!(tree, branch))) return false;
  }
  return true;
}

/** Records that a step merged a left-out run. `whole` says that no repository still lacks it, so the run counts as merged. */
export function recordResolved(chat: SquadChat, saved: RunRecord, state: Thread, index: number, files: readonly string[], whole: boolean): void {
  const source = saved.steps[index].resolves;
  const part = saved.combined?.find(candidate => candidate.run === source);
  if (!part) return;
  if (files.length) part.resolved = [...new Set([...(part.resolved ?? []), ...files])].slice(0, 50);
  if (!whole) return;
  part.merged = true;
  delete part.conflicts;
  const done = saved.combined!.filter(candidate => candidate.merged);
  saved.title = `Combine ${done.length} changes`;
  saved.prompt = shorten(`Combined: ${done.map(candidate => candidate.title).join('; ')}`, 500);
  const origin = state.runs?.find(candidate => candidate.id === source);
  if (origin) origin.combinedInto = saved.id;
}

export function worktreeRun(chat: SquadChat, id: unknown): RunRecord & { trees: RunTree[] } {
  const record = chat.run(id);
  if (!record) throw new Error('This run is no longer available.');
  if (!record.trees?.length || !chat.host) throw new Error('This run has no git worktree.');
  return record as RunRecord & { trees: RunTree[] };
}

/** The worktree of a run for a repository, or its only one when `repo` is not given. */
export function runTree(chat: SquadChat, id: unknown, repo?: unknown): { record: RunRecord & { trees: RunTree[] }; tree: RunTree } {
  const record = chat.worktreeRun(id);
  const tree = typeof repo === 'string' && repo ? record.trees.find(candidate => candidate.target === repo)
    : record.trees.length === 1 ? record.trees[0] : undefined;
  if (!tree) throw new Error('Choose a repository of this run.');
  return { record, tree };
}

/** The run's file changes against each worktree's base commit, including work not yet committed. */
export async function changes(chat: SquadChat, id: unknown): Promise<(FileChange & { repo: string })[]> {
  const record = chat.worktreeRun(id);
  const lists = await Promise.all(record.trees.map(async tree =>
    (await chat.host!.worktrees.changes(tree)).map(change => ({ ...change, repo: tree.target }))));
  return lists.flat();
}

/** Reverts one file of a run. A finished run gets a new local commit so merging matches what you see. */
export async function discardFile(chat: SquadChat, id: unknown, file: unknown, repo?: unknown): Promise<void> {
  chat.requireRunIdle(id);
  const { record, tree } = chat.runTree(id, repo);
  if (typeof file !== 'string' || !file || file.length > 1_000) throw new Error('Choose a changed file.');
  await chat.host!.worktrees.discard(tree, file);
  let changes: Awaited<ReturnType<WorkerHost['worktrees']['commit']>> | undefined;
  if (record.status !== 'active' && record.finished) changes = await chat.host!.worktrees.commit(tree, `xDev Squad: discard ${file}`);
  await chat.updateRun(record.id, (saved, state) => {
    const target = saved.trees?.find(candidate => candidate.target === tree.target);
    if (changes && target) Object.assign(target, { commit: changes.files ? changes.commit : undefined, stat: changes.stat, files: changes.files });
    // The files are no longer the ones the verify commands read.
    saved.touched = Date.now();
    state.entries.push({ author: 'Squad', run: record.id, text: `Discarded the changes to ${file}${changes ? ` and committed the result to ${tree.branch}` : ''}.` });
  });
}

/**
 * Sends review feedback on the changes back to Implement as a new step in the same worktree.
 * A finished run becomes active again; its next commit lands on the same branch.
 */
export async function requestChanges(chat: SquadChat, id: unknown, textInput: unknown, repo?: unknown, accountInput?: unknown): Promise<void> {
  chat.requireRunIdle(id);
  const { record, tree } = chat.runTree(id, repo);
  if (typeof textInput !== 'string' || !textInput.trim() || textInput.length > 4_000) throw new Error('Describe the changes you want, up to 4,000 characters.');
  if (tree.merged) throw new Error(`${tree.branch} is already merged. Start a new request in chat instead.`);
  const options = chat.options();
  const directory = await chat.directory();
  // Continue the last Implement session in this repository, with its account, when one is kept.
  const session = options.resumeFeedback
    ? [...record.sessions].reverse().find(item => item.role === 'Implement' && (item.repo ?? '.') === tree.target) : undefined;
  const sessionProfile = session && directory.terminals.find(profile => terminalProfileId(profile) === session.profileId);
  const pool = chat.poolProfiles(directory, options);
  const hasAccount = accountInput !== undefined && accountInput !== null && accountInput !== '';
  const named = hasAccount
    ? directory.terminals.find(profile => !profile.disabled && (terminalProfileId(profile) === accountInput || profile.name === accountInput)) : undefined;
  if (hasAccount && !named) throw new Error('That is not an enabled Claude Code account here.');
  const seat = chat.agentFor('Implement', directory);
  // A run planned with its own accounts may have no Implement seat: keep the account that did the work.
  const earlier = seat?.kind === 'claude' ? undefined
    : [...record.steps].reverse().find(step => step.role === 'Implement' && step.pooled && (step.repo ?? tree.target) === tree.target);
  const pooled = named ?? sessionProfile ?? pool[0]
    ?? (earlier && directory.terminals.find(profile => !profile.disabled && terminalProfileId(profile) === earlier.accountId));
  const agent = pooled ? claudeAgent(pooled) : seat;
  if (agent?.kind !== 'claude') throw new Error('Assign a Claude Code account to Implement under Roles to apply review feedback.');
  const brief = `Apply this review feedback to the changes already made in this worktree (see git diff ${tree.base.slice(0, 12)}):\n${textInput.trim()}`;
  await chat.updateRun(record.id, (saved, state) => {
    // A step of this run may have started while the accounts were read: it keeps its place, and the request is refused.
    chat.requireRunIdle(record.id);
    const step: RunStep = {
      role: 'Implement', brief, profile: agent.name, kind: 'claude', accountId: agent.id, revision: agent.revision,
      repo: tree.target, status: 'pending', feedback: true,
      // A session belongs to one account and one CLI: another account starts fresh.
      ...(pooled ? { pooled: true } : {}), ...(sessionProfile && session!.profileId === agent.id ? { resume: session!.sessionId } : {})
    };
    const next = saved.status === 'active' ? chat.currentStep(saved) : -1;
    insertSteps(saved, next < 0 ? saved.steps.length : next, [step]);
    saved.status = 'active';
    state.entries.push({ author: 'You', to: 'Implement', run: record.id, text: `Requested changes${(saved.trees?.length ?? 0) > 1 ? ` in ${repoName(tree.target)}` : ''}: ${textInput.trim()}` });
  });
}

/**
 * Who said yes to a gate, and where, read before the run is written. The person is the one the caller names, else
 * the one git names in the repository's folder now. `names` keeps git's answer for each folder during one approval,
 * so an approval asks git once per folder.
 */
export async function gateBy(
  chat: SquadChat, origin: GateOrigin, folder: string | undefined, names?: Map<string, Promise<string | undefined>>
): Promise<Pick<RunGate, 'by' | 'from' | 'client' | 'auto'>> {
  const host = chat.host;
  const asked = origin.auto || origin.by || !folder || !host?.gitUser ? undefined
    : names?.get(folder) ?? gitAnswer(() => host.gitUser!(folder));
  if (asked && folder) names?.set(folder, asked);
  const read = await asked;
  const by = origin.auto ? '' : (origin.by ?? read ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  return { from: origin.from, ...(origin.client ? { client: origin.client.slice(0, 100) } : {}), ...(origin.auto ? { auto: true } : {}), ...(by ? { by } : {}) };
}

/** The folder of a run's repository, where git is asked who the person is. */
export function repoFolder(chat: SquadChat, id: string, repo: string): string | undefined {
  return chat.run(id)?.trees?.find(candidate => candidate.target === repo)?.repo;
}

/** Records a push of one repository's branch, with the merge request link the remote returned. */
export async function recordPush(chat: SquadChat, id: string, repo: string, result: PushResult, origin: GateOrigin = inVsCode): Promise<void> {
  const who = await chat.gateBy(origin, chat.repoFolder(id, repo));
  await chat.updateRun(id, (saved, state) => {
    const tree = saved.trees?.find(candidate => candidate.target === repo);
    if (!tree) throw new Error('This run has no such repository.');
    tree.pushed = { ...result, time: Date.now() };
    addGate(saved, 'push', who, repo);
    state.entries.push({
      author: 'Squad', run: id,
      text: `Pushed ${tree.branch}${(saved.trees?.length ?? 0) > 1 ? ` (${repoName(repo)})` : ''} to ${result.remote}${result.mergeRequest ? `, merge request into ${result.target}` : ''}${result.url ? `: ${result.url}` : '.'}`
    });
  });
  // The issue of a workflow that this run builds learns where its change is reviewed.
  const workflow = chat.read().workflow;
  if (result.url && workflow?.issue && workflow.runs?.includes(id)) {
    const branch = chat.run(id)?.trees?.find(candidate => candidate.target === repo)?.branch;
    await chat.commentOnIssue(workflow.id, 'mergeRequest', `**xDev SDLC** · ${result.mergeRequest ? 'Merge request' : 'Branch pushed'}${branch ? ` for \`${branch}\`` : ''}: ${result.url}`);
  }
}

export async function recordDeploy(chat: SquadChat, id: string, repo: string, deploy: { from: string; to?: string; url?: string; open?: string }, origin: GateOrigin = inVsCode): Promise<void> {
  const who = await chat.gateBy(origin, chat.repoFolder(id, repo));
  return chat.updateRun(id, (saved, state) => {
    const tree = saved.trees?.find(candidate => candidate.target === repo);
    if (!tree) throw new Error('This run has no such repository.');
    tree.deploy = { ...deploy, time: Date.now(), health: tree.deploy?.health };
    addGate(saved, 'deploy', who, repo);
    state.entries.push({
      author: 'Squad', run: id,
      text: deploy.to
        ? `Opened a deploy merge request ${deploy.from} → ${deploy.to}${(saved.trees?.length ?? 0) > 1 ? ` (${repoName(repo)})` : ''}${deploy.url ? `: ${deploy.url}` : '.'} Merging it starts the deploy.`
        : `${repoName(repo)} deploys when ${deploy.from} changes; no merge request needed.`
    });
  });
}

/**
 * Records a health check. Once GitLab said this run's version is live, the answer is its state too: up for a 2xx, else
 * down. Before, it is about the version before this run and changes no state.
 */
export function recordHealth(chat: SquadChat, id: string, repo: string, health: { url: string; status: number }): Promise<void> {
  return chat.updateRun(id, saved => {
    const tree = saved.trees?.find(candidate => candidate.target === repo);
    if (!tree) return;
    const deploy = tree.deploy ?? { from: '', time: Date.now() };
    const state: DeployState | undefined = deploy.liveAt === undefined ? deploy.state : healthy(health.status) ? 'up' : 'down';
    tree.deploy = { ...deploy, health: { ...health, time: Date.now() }, ...(state ? { state } : {}) };
  });
}

/**
 * Records what the watch of a deploy learned, replacing what it learned before; a health answer in it is the last
 * health check. False, and nothing recorded, when the run is gone or the repository was deployed again since `since`.
 */
export async function recordDeployProgress(chat: SquadChat, id: string, repo: string, since: number, progress: DeployProgress): Promise<boolean> {
  const current = (record?: RunRecord) => record?.trees?.find(candidate => candidate.target === repo && candidate.deploy?.time === since);
  const found = current(chat.run(id))?.deploy;
  if (!found) return false;
  const { health, ...learned } = progress;
  const { state, mergedAt, liveAt, pipeline, reason } = found;
  // Nothing new: the record is not written again each minute.
  if (!health && JSON.stringify({ state, mergedAt, liveAt, pipeline, reason }) === JSON.stringify({ state: learned.state, mergedAt: learned.mergedAt, liveAt: learned.liveAt, pipeline: learned.pipeline, reason: learned.reason })) return true;
  let recorded = false;
  await chat.updateRun(id, saved => {
    const tree = current(saved);
    if (!tree?.deploy) return;
    const { state: _state, mergedAt: _merged, liveAt: _live, pipeline: _pipeline, reason: _reason, ...deploy } = tree.deploy;
    tree.deploy = { ...deploy, ...learned, ...(health ? { health: { ...health, time: Date.now() } } : {}) };
    recorded = true;
  }).catch(() => undefined);
  return recorded;
}

export async function recordMerge(chat: SquadChat, id: string, repo: string, into: string, origin: GateOrigin = inVsCode): Promise<void> {
  const who = await chat.gateBy(origin, chat.repoFolder(id, repo));
  return chat.updateRun(id, (saved, state) => {
    const tree = saved.trees?.find(candidate => candidate.target === repo);
    if (!tree) return;
    tree.merged = Date.now();
    addGate(saved, 'merge', who, repo);
    state.entries.push({ author: 'Squad', run: id, text: `Merged ${tree.branch}${(saved.trees?.length ?? 0) > 1 ? ` (${repoName(repo)})` : ''} into ${into} locally.` });
  });
}

/**
 * Records that a merge or push went ahead on a run that is unchecked or failed; returns the check from before, or
 * undefined when nothing needed overriding. A yes covers one action; the override keeps each action confirmed for
 * the work as it is, and which was the latest.
 */
export async function recordOverride(chat: SquadChat, id: unknown, action: 'merge' | 'push'): Promise<RunCheck | undefined> {
  const record = chat.run(id);
  if (!record) return undefined;
  const check = deliveryCheck(record, action);
  if (check.state !== 'unchecked' && check.state !== 'failed') return undefined;
  await chat.updateRun(record.id, saved => {
    // A yes for the same work joins the ones before it. Work or checks that came after those start again.
    const earlier = runCheckState(saved).state === 'overridden' ? overrideActions(saved.override).filter(done => done !== action) : [];
    saved.override = { time: Date.now(), action, actions: [...earlier, action], state: check.state as 'unchecked' | 'failed', reasons: check.reasons };
  });
  return check;
}

