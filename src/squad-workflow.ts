/**
 * SquadChat's methods for the SDLC workflow: its stages, drafts, approvals, the issue it comments on, and its report and evidence file.
 * Each function is the body of the SquadChat method of the same name and takes the chat first; the method calls it.
 * Code here reaches other methods through `chat`, so that a method replaced on an instance is the one that runs.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chat as chatApi } from './core';
import type { Skill } from './squad-customizations';
import { redactSecrets } from './observe';
import { repoName, shownCheck } from './run-check';
import { maskValues } from './squad-services';
import { parseWorkerOutput, withTrailers } from './squad-worker';
import { closingReference, issueBrief, requirementsDraft, type IssueRef } from './sdlc-issues';
import { parseSpec, specBrief, specPathOf, specRequirementsDraft, type SpecSource } from './spec-kit';
import {
  evidenceFile, parseRequirements, releaseComment, stagesOf, verifyReport, workflowBriefLimit, workflowOutputLimit, workflowReport, workflowStage, workflowText,
  workflowTitle, type EvidenceFile, type GateFrom, type RunGate, type StageKind, type StageRecord, type TraceRun, type VerifyCheck, type Workflow
} from './workflow';
import type { SquadChat } from './squad-chat';
import { chatPromptLimit, formatCost, runName, shorten, type RunRecord, type StartedRun, type Thread } from './squad-types';
import { dataNote, readOnlyGitNote, textOnly } from './squad-prompts';

/**
 * Who approved a stage, and where, read as for a gate of a run, with the workspace's first folder as the
 * repository. A teammate's yes names the teammate (`team: <name>`), as `by` does.
 */
export async function stageBy(chat: SquadChat, by: string | undefined, from: GateFrom): Promise<Pick<StageRecord, 'person' | 'from'>> {
  const named = by && by !== 'human' && by !== 'auto' ? by : undefined;
  const who = await chat.gateBy({ from, ...(named ? { by: named } : {}) }, chat.host?.folder());
  return { ...(who.by ? { person: who.by } : {}), from: who.from };
}

/**
 * Starts a workflow from a brief, an issue, or both. An issue's title, link, and body become the brief, and its
 * task list or acceptance criteria become the first Requirements draft.
 */
export async function startWorkflow(chat: SquadChat, input: unknown, issueInput?: unknown): Promise<void> {
  chat.requireIdle();
  const reference = typeof issueInput === 'string' ? issueInput.trim() : '';
  const own = typeof input === 'string' ? input.trim() : '';
  if (!reference) {
    const brief = workflowText(input, workflowBriefLimit, 'a project brief');
    return chat.write(state => {
      if (state.workflow) throw new Error('A workflow is already open in this workspace.');
      state.workflow = { id: randomUUID(), brief, approved: [], version: 2, time: Date.now() };
      state.entries.push({ author: 'Squad', text: `SDLC workflow started · ${shorten(brief, 120)}` });
    });
  }
  if (own.length > workflowBriefLimit) throw new Error(`Enter a project brief up to ${workflowBriefLimit.toLocaleString('en')} characters.`);
  if (chat.read().workflow) throw new Error('A workflow is already open in this workspace.');
  if (!chat.host?.issue) throw new Error('Issues can be read only in a VS Code window with a workspace folder.');
  const issue = await chat.host.issue(reference);
  const fromIssue = issueBrief(issue, workflowBriefLimit - (own ? own.length + 2 : 0));
  const brief = (own ? `${own}\n\n${fromIssue}` : fromIssue).slice(0, workflowBriefLimit);
  const draft = requirementsDraft(issue);
  const { provider, host, repo, number, url, title } = issue;
  await chat.write(state => {
    if (state.workflow) throw new Error('A workflow is already open in this workspace.');
    state.workflow = {
      id: randomUUID(), brief, approved: [], version: 2, time: Date.now(),
      issue: { provider, host, repo, number, url, title }, ...(draft ? { draft } : {})
    };
    state.entries.push({ author: 'Squad', text: `SDLC workflow started from ${repo}#${number}${issue.state !== 'open' && issue.state !== 'opened' ? ` (${issue.state})` : ''} · ${shorten(title, 120)}` });
  });
}

/**
 * Starts a workflow from a GitHub Spec Kit spec, given as its text or as a path the host reads. The spec becomes the
 * brief, after the user's own words if any, and its FR and SC items become the first Requirements draft.
 */
export async function startWorkflowFromSpec(chat: SquadChat, source: SpecSource | string, input?: unknown): Promise<void> {
  chat.requireIdle();
  const own = typeof input === 'string' ? input.trim() : '';
  if (own.length > workflowBriefLimit) throw new Error(`Enter a project brief up to ${workflowBriefLimit.toLocaleString('en')} characters.`);
  if (chat.read().workflow) throw new Error('A workflow is already open in this workspace.');
  let spec: SpecSource;
  if (typeof source === 'string') {
    if (!chat.host?.readSpec) throw new Error('Specs can be read only in a VS Code window with a workspace folder.');
    spec = await chat.host.readSpec(specPathOf(source));
  } else {
    spec = source;
  }
  const path = specPathOf(spec.path);
  if (typeof spec.text !== 'string' || !spec.text.trim()) throw new Error(`${path} is empty. Write the spec first (Spec Kit: /speckit.specify).`);
  const parsed = parseSpec(spec.text, path);
  const files = (spec.files ?? []).filter(name => typeof name === 'string').slice(0, 20);
  const fromSpec = specBrief(parsed, path, spec.text, files, workflowBriefLimit - (own ? own.length + 2 : 0));
  const brief = (own ? `${own}

${fromSpec}` : fromSpec).slice(0, workflowBriefLimit);
  const draft = specRequirementsDraft(parsed, path);
  await chat.write(state => {
    if (state.workflow) throw new Error('A workflow is already open in this workspace.');
    state.workflow = {
      id: randomUUID(), brief, approved: [], version: 2, time: Date.now(),
      spec: { path, title: parsed.title }, ...(draft ? { draft } : {})
    };
    state.entries.push({ author: 'Squad', text: `SDLC workflow started from ${path} · ${shorten(parsed.title, 120)}` });
  });
}

export function submitStageDraft(chat: SquadChat, id: unknown, step: unknown, input: unknown): Promise<void> {
  chat.requireIdle();
  const output = workflowText(input, workflowOutputLimit, 'a stage draft');
  return chat.write(state => {
    const { workflow, stage } = chat.currentStage(state, id, step);
    if (stage.kind === 'plan' || stage.kind === 'build' || stage.kind === 'verify') {
      throw new Error(`The ${stage.name} stage completes in Squad, not from a draft. ${stageHint(stage.kind)}`);
    }
    if (workflow.draft) throw new Error('There is already a draft for this stage. Review it in Workflow.');
    chat.workflowIssue = undefined;
    workflow.draft = output;
    state.entries.push({ author: 'Squad', text: `SDLC stage draft submitted · ${stage.name}` });
  });
}

/**
 * Approves the current stage. Plan and Build stages normally complete by themselves from Squad; approving
 * them by hand records a result made outside Squad. Verify needs every check to pass, or `override`.
 * Release writes the entry to CHANGELOG.md in every worktree of the workflow's runs and commits it.
 * The stage keeps who said yes and where (`from`, VS Code unless the caller says otherwise), as a gate of a run does.
 */
export async function approveStage(
  chat: SquadChat, id: unknown, step: unknown, input: unknown, approval?: { draft: string; signal: AbortSignal },
  options: { override?: boolean; by?: string; from?: GateFrom } = {}
): Promise<void> {
  chat.requireIdle();
  const output = workflowText(input, workflowOutputLimit, 'a stage result');
  const current = chat.currentStage(chat.read(), id, step);
  const linked = chat.linkedRuns(current.workflow);
  if (current.stage.kind === 'plan' && current.workflow.planId && chat.read().plan?.id === current.workflow.planId) {
    throw new Error('Lead\'s plan for this workflow is waiting in Chat. Approve or discard it there.');
  }
  if (current.stage.kind === 'build' && linked.some(record => record.status === 'active')) {
    throw new Error('A run of this workflow is still active. Run or skip its steps under Worker runs, or finish it.');
  }
  if (current.stage.kind === 'verify' && !options.override) {
    const checks = current.workflow.checks ?? [];
    if (!checks.length) throw new Error('Run the checks first, or approve with failing checks.');
    const failed = checks.filter(check => !check.ok).length;
    if (failed) throw new Error(`${failed} of ${checks.length} checks failed. Fix them and run the checks again, or approve with failing checks.`);
  }
  const who = await chat.stageBy(options.by, options.from ?? 'vscode');
  let released: Workflow['released'];
  const commits = new Map<string, { target: string; commit?: string; stat?: string; files?: number }[]>();
  if (current.stage.kind === 'release' && chat.host?.writeChangelog) {
    released = [];
    for (const record of linked) {
      chat.requireRunIdle(record.id);
      for (const tree of record.trees ?? []) {
        try {
          await chat.host.writeChangelog(tree.path, output);
          const result = await chat.host.worktrees.commit(tree, withTrailers(
            releaseMessage(runName(record), current.workflow.issue, chat.host.issueSettings?.().closeOnMerge ?? true), chat.host.commitOptions?.().trailers ?? []));
          commits.set(record.id, [...(commits.get(record.id) ?? []), { target: tree.target, ...result }]);
          released.push({ repo: tree.target, ...(result.commit ? { commit: result.commit } : {}) });
        } catch (error) {
          released.push({ repo: tree.target, error: error instanceof Error ? error.message.slice(0, 300) : 'Could not write the changelog.' });
        }
      }
    }
  }
  await chat.write(state => {
    const { workflow, stage } = chat.currentStage(state, id, step);
    approval?.signal.throwIfAborted();
    if (approval && workflow.draft !== approval.draft) throw new Error('The stage draft has changed.');
    if (stage.kind === 'text' && stage.name === 'Requirements' && workflow.version === 2) workflow.requirements = parseRequirements(output);
    if (stage.kind === 'plan') workflow.planning = undefined;
    for (const [runId, trees] of commits) {
      const record = state.runs?.find(candidate => candidate.id === runId);
      for (const result of trees) {
        const tree = record?.trees?.find(candidate => candidate.target === result.target);
        if (tree && result.commit) Object.assign(tree, { commit: result.commit, stat: result.stat, files: result.files });
      }
      // A push from before the release commit no longer covers the branch, so the run is not removed to make room.
      if (record && trees.some(result => result.commit)) record.finished = Date.now();
    }
    if (released) workflow.released = released;
    const failing = stage.kind === 'verify' && (!workflow.checks?.length || workflow.checks.some(check => !check.ok));
    completeStage(state, workflow, output, options.by ?? 'human', failing, who);
    if (released?.length) {
      const done = released.filter(item => item.commit).length;
      if (done && workflow.issue && (chat.host?.issueSettings?.().closeOnMerge ?? true)) {
        state.entries.push({ author: 'Squad', text: `The release commit says "${closingReference(workflow.issue)}": merging the branch closes the issue.` });
      }
      state.entries.push({
        author: 'Squad', text: `Release notes committed to CHANGELOG.md in ${done} of ${released.length} worktree${released.length === 1 ? '' : 's'}.${released.some(item => item.error) ? ` Not committed: ${released.filter(item => item.error).map(item => `${repoName(item.repo)}: ${item.error}`).join('; ')}.` : ''} Use Push & MR on the run to open the merge request.`
      });
    }
  });
  if (current.stage.kind === 'release') {
    const workflow = chat.read().workflow;
    if (workflow?.id === current.workflow.id) await chat.commentOnIssue(workflow.id, 'release', releaseComment(workflow, chat.traceRuns(workflow)));
    await chat.keepEvidence(current.workflow.id);
    for (const listener of chat.released) {
      try {
        listener(current.workflow.id);
      } catch {
        // A listener never fails the approval.
      }
    }
  }
}

/** Comments on the workflow's issue, when it has one and comments are on. A failure is recorded, not thrown. */
export async function commentOnIssue(chat: SquadChat, workflowId: string, kind: 'release' | 'mergeRequest', body: string): Promise<void> {
  const workflow = chat.read().workflow;
  if (!workflow?.issue || workflow.id !== workflowId || !chat.host?.commentIssue || !(chat.host.issueSettings?.().comments ?? true)) return;
  let error: string | undefined;
  try {
    await chat.host.commentIssue(workflow.issue, body);
  } catch (failure) {
    error = failure instanceof Error ? failure.message.slice(0, 300) : 'Could not comment on the issue.';
  }
  await chat.write(state => {
    if (state.workflow?.id !== workflowId) return;
    state.workflow.issueComments = [...(state.workflow.issueComments ?? []), { time: Date.now(), kind, ...(error ? { error } : {}) }].slice(-20);
    const name = `${state.workflow.issue!.repo}#${state.workflow.issue!.number}`;
    state.entries.push({ author: 'Squad', text: error ? `Could not comment on ${name}: ${error}` : `Commented on ${name}${kind === 'mergeRequest' ? ' with the merge request' : ' with the release summary'}.` });
  }).catch(() => undefined);
}

export function resetWorkflow(chat: SquadChat, id: unknown): Promise<void> {
  chat.requireIdle();
  return chat.write(state => {
    if (!state.workflow || state.workflow.id !== id) throw new Error('The workflow has changed.');
    state.workflow = undefined;
  });
}

export function stageRequest(chat: SquadChat, id: unknown, step: unknown): {
  instruction: string;
  brief: string;
  approved: { stage: string; result: string }[];
  skills: Pick<Skill, 'name' | 'instructions'>[];
  memory?: string[];
  requirements?: { id: string; text: string }[];
  runs?: TraceRun[];
  checks?: VerifyCheck[];
} {
  const { workflow, stage } = chat.currentStage(chat.read(), id, step);
  const memory = chat.memory.context();
  const stages = stagesOf(workflow);
  const runs = stage.kind === 'release' ? chat.traceRuns(workflow) : [];
  return {
    instruction: stage.instruction,
    brief: workflow.brief,
    approved: workflow.approved.map((result, index) => ({
      stage: stages[index].name, result: shorten(result, 2_000)
    })),
    skills: chat.customizations.activeSkills(),
    ...(memory.length ? { memory } : {}),
    ...(workflow.requirements?.length ? { requirements: workflow.requirements } : {}),
    ...(runs.length ? { runs } : {}),
    ...(stage.kind === 'release' && workflow.checks?.length ? { checks: workflow.checks.map(check => ({ ...check, output: shorten(check.output, 300) })) } : {})
  };
}

/**
 * Drafts the current stage. A text or Release stage is drafted by its role's API profile or Claude Code
 * account; Plan asks Lead for a Squad plan; Verify runs the checks. Build has no draft.
 */
export async function draftStage(chat: SquadChat, id: unknown, step: unknown, signal?: AbortSignal): Promise<StartedRun> {
  chat.requireIdle();
  const { workflow, stage } = chat.currentStage(chat.read(), id, step);
  if (stage.kind === 'plan') return chat.planStage(id, step, signal);
  if (stage.kind === 'verify') return chat.verifyStage(id, step, signal);
  if (stage.kind === 'build') throw new Error(stageHint('build'));
  const request = chat.stageRequest(id, step);
  const agent = chat.agentFor(stage.role, await chat.directory());
  if (!agent && stage.kind === 'release') {
    await chat.write(state => {
      chat.currentStage(state, id, step).workflow.draft = releaseDraft(workflow, chat.traceRuns(workflow));
    });
    return { finished: Promise.resolve([]) };
  }
  if (!agent) throw new Error(`Assign an API profile or Claude Code account to ${stage.role} under Roles, or copy the stage brief to a terminal.`);
  if (agent.kind === 'claude' && (!chat.host || !chat.host.folder())) throw new Error('Open a workspace folder to draft with a Claude Code account.');
  const run = await chat.launch(`Drafting ${stage.name}…`, signal, state => {
    chat.currentStage(state, id, step);
    if (state.plan) throw new Error('Approve or discard the pending Squad plan before drafting a stage.');
    chat.workflowIssue = undefined;
    state.entries.push({ author: 'You', to: stage.role, text: `Draft the SDLC ${stage.name} stage.` });
  }, async run => {
    let answer: string;
    let cost = 0;
    if (agent.kind === 'claude') {
      await chat.host!.prepare?.();
      const stdout = await chat.work({
        executable: await chat.host!.executable(agent.profile.provider), profile: agent.profile, cwd: chat.host!.folder()!, role: stage.role,
        mode: 'ask', prompt: JSON.stringify(request),
        system: `You are ${stage.role} in xDev Squad, drafting the ${stage.name} stage of an SDLC workflow. ${stage.instruction} You may read the repository (read-only) to make the document concrete; do not change files. Return status "done", a one-line "summary", and the complete stage document in Markdown as one artifact named "${stage.name}" of kind "markdown".${dataNote} Reply in the user's language.${readOnlyGitNote(agent.profile)}`,
        settings: chat.host!.settings(stage.role), signal: run.signal, onActivity: chat.track(run, stage.role, agent.name)
      });
      const result = parseWorkerOutput(stdout);
      const document = result.artifacts.find(item => typeof item.content === 'string' && item.content.trim())?.content;
      answer = typeof document === 'string' ? document : result.summary;
      cost = result.costUsd;
    } else {
      answer = await chatApi(agent.account, [
        { role: 'system', content: `You are ${stage.role}, drafting the ${stage.name} stage. ${stage.instruction} ${textOnly} Use the provided project brief, approved results, and workspace skill instructions. Reply in the user's language.` },
        { role: 'user', content: JSON.stringify(request) }
      ], { signal: run.signal });
    }
    run.signal.throwIfAborted();
    const draft = answer.trim().slice(0, workflowOutputLimit);
    if (!draft) throw new Error('The AI returned an empty draft.');
    await chat.write(state => {
      run.signal.throwIfAborted();
      chat.currentStage(state, id, step).workflow.draft = draft;
      state.entries.push(chat.reply(stage.role, agent, draft, cost));
    }, run);
  });
  return chat.withIssue(run, workflow);
}

/** Asks Lead for a Squad plan built from the approved requirements and design. The plan is linked to the workflow. */
export async function planStage(chat: SquadChat, id: unknown, step: unknown, signal?: AbortSignal): Promise<StartedRun> {
  chat.requireIdle();
  const { workflow, stage } = chat.currentStage(chat.read(), id, step);
  if (stage.kind !== 'plan') throw new Error('This workflow stage is not a Plan stage.');
  if (chat.read().plan) throw new Error('Approve or discard the pending Squad plan in Chat first.');
  const stages = stagesOf(workflow);
  const section = (name: string) => workflow.approved[stages.findIndex(candidate => candidate.name === name)];
  const requirements = workflow.requirements?.map(item => `${item.id}: ${item.text}`).join('\n') || section('Requirements') || '';
  const prompt = shorten([
    'SDLC workflow · Plan stage. Turn the approved requirements and design into tasks for the workers.',
    'Start each task brief with the requirement ids it covers, such as "REQ-1, REQ-2:". Include Implement, Review, and Tests tasks unless the design says otherwise. Each brief states its acceptance criteria.',
    `Project brief:\n${shorten(workflow.brief, 1_500)}`,
    requirements && `Requirements:\n${shorten(requirements, 2_500)}`,
    section('Design') && `Design:\n${shorten(section('Design')!, 3_000)}`
  ].filter(Boolean).join('\n\n'), chatPromptLimit);
  await chat.write(state => {
    const current = chat.currentStage(state, id, step).workflow;
    chat.workflowIssue = undefined;
    current.planning = true;
    current.planId = undefined;
  });
  try {
    return chat.withIssue(await chat.send(prompt, signal), workflow);
  } catch (error) {
    await chat.write(state => {
      if (state.workflow?.id === workflow.id) state.workflow.planning = undefined;
    }).catch(() => undefined);
    throw error;
  }
}

/**
 * Runs the quality-gate commands in every worktree of the workflow's runs, or in the workspace folder when
 * the workflow has no run with a worktree that is still there. The results become the Verify draft, and the checks
 * of each run whose worktree they ran in. While the commands run, those runs are held as by their own checks.
 */
export async function verifyStage(chat: SquadChat, id: unknown, step: unknown, signal?: AbortSignal): Promise<StartedRun> {
  chat.requireIdle();
  const { workflow, stage } = chat.currentStage(chat.read(), id, step);
  if (stage.kind !== 'verify') throw new Error('This workflow stage is not a Verify stage.');
  const host = chat.host;
  if (!host?.check) throw new Error('Checks run only in a VS Code window with a workspace folder.');
  const linked = chat.linkedRuns(workflow);
  if (linked.some(record => record.status === 'active')) throw new Error('A run of this workflow is still active. Finish it before running the checks.');
  const folder = host.folder();
  // A target that is a run's worktree keeps the run, so that its checks are the run's checks too. A worktree that
  // was cleaned up is left out: a command that cannot start there is not a check that failed.
  const targets: { repo: string; cwd: string; run?: string }[] = linked.flatMap(record =>
    (record.trees ?? []).filter(tree => existsSync(tree.path)).map(tree => ({ repo: tree.target, cwd: tree.path, run: record.id })));
  if (!targets.length && folder) targets.push({ repo: '.', cwd: folder });
  if (!targets.length) throw new Error('Open a workspace folder to run the checks.');
  const plan = targets.map(target => ({
    ...target,
    commands: [...(host.verifyCommands?.(target.repo === '.' ? undefined : target.repo) ?? [])]
  }));
  if (!plan.some(target => target.commands.length)) {
    throw new Error('Set the checks to run in xdevAi.sdlc.verifyCommands, such as "npm test" and "npm run lint".');
  }
  /** The runs in whose worktrees commands will run. */
  const held = [...new Set(plan.flatMap(target => target.run && target.commands.length ? [target.run] : []))];
  const requireNoneChecking = () => {
    if (held.some(runId => chat.verifying.has(runId))) throw new Error('The checks of a run of this workflow are running. Run the Verify stage when they end.');
  };
  requireNoneChecking();
  const run = await chat.launch('Running checks…', signal, state => {
    chat.currentStage(state, id, step);
    chat.workflowIssue = undefined;
  }, async run => {
    // No step of these runs starts while the commands read their files, and Stop of such a run stops the stage.
    requireNoneChecking();
    for (const runId of held) chat.verifying.set(runId, { controller: run.controller });
    try {
      const checks: VerifyCheck[] = [];
      /** The checks that ran in the worktrees of each run. */
      const ofRun = new Map<string, VerifyCheck[]>();
      const started = Date.now();
      for (const target of plan) {
        const add = (check: VerifyCheck) => {
          checks.push(check);
          if (target.run) ofRun.set(target.run, [...(ofRun.get(target.run) ?? []), check]);
        };
        // One read for the checks of this target: what runs is the list whose agreement was looked at.
        const list = target.commands.length ? await chat.checksFor(target.repo, target.commands, target.run) : { commands: [] };
        run.signal.throwIfAborted();
        if (list.failed) {
          add(list.failed);
          continue;
        }
        const service = target.run && list.commands.length ? await chat.serviceForChecks(target.run, target.repo, target.cwd, run.signal) : undefined;
        try {
          if (service?.failed) add(service.failed);
          for (const command of service?.failed ? [] : list.commands) {
            run.status = `Checking ${targets.length > 1 ? `${repoName(target.repo)}: ` : ''}${command}…`;
            chat.changed();
            const result = await host.check!(target.cwd, command, run.signal, service?.env);
            run.signal.throwIfAborted();
            add({ repo: target.repo, command, ok: result.code === 0, code: result.code, ms: result.ms, output: maskValues(result.output, service?.env) });
          }
        } finally {
          await service?.release();
        }
      }
      await chat.write(state => {
        run.signal.throwIfAborted();
        const current = chat.currentStage(state, id, step).workflow;
        current.checks = checks;
        current.draft = verifyReport(checks);
        // The same commands in the same worktrees as xdev_squad_verify: the run is checked by them too. Checks of the
        // run that started after these did, in another window, read newer files and stay.
        for (const [runId, own] of ofRun) {
          const record = state.runs?.find(candidate => candidate.id === runId);
          if (!record || (record.verify && (record.verify.started ?? record.verify.time) > started)) continue;
          record.verify = { started, time: Date.now(), checks: own };
        }
        const passed = checks.filter(check => check.ok).length;
        state.entries.push({ author: 'Squad', text: `Verify · ${passed} of ${checks.length} checks passed.${passed < checks.length ? ` Failed: ${checks.filter(check => !check.ok).map(check => check.command).join(', ')}.` : ''}` });
      }, run);
    } finally {
      for (const runId of held) chat.verifying.delete(runId);
      chat.changed();
    }
  });
  return chat.withIssue(run, workflow);
}

/** Calls the listener after the user approves the Release stage of a workflow in this window. */
export function onDidRelease(chat: SquadChat, listener: (workflowId: string) => void): { dispose(): void } {
  chat.released.add(listener);
  return { dispose: () => chat.released.delete(listener) };
}

/** A Markdown report of the current workflow with requirement traceability. */
export function workflowReportOf(chat: SquadChat, id?: unknown): string {
  const workflow = chat.read().workflow;
  if (!workflow || (id !== undefined && workflow.id !== id)) throw new Error('Start a workflow in xDev Squad → Workflow.');
  return workflowReport(workflow, chat.traceRuns(workflow));
}

/**
 * The evidence file of the current workflow, at any stage: Markdown for a person and JSON for a tool, written from
 * the records of the workflow and its runs. Before Release is approved it is a draft and says so.
 */
export function evidenceFileOf(chat: SquadChat, id?: unknown): EvidenceFile {
  const workflow = chat.read().workflow;
  if (!workflow || (id !== undefined && workflow.id !== id)) throw new Error('Start a workflow in xDev Squad → Workflow.');
  return evidenceFile(workflow, chat.linkedRuns(workflow).map(evidenceRun));
}

/**
 * Keeps the evidence file of a workflow whose Release was just approved, as a shared artifact, and writes its hash
 * to the audit log. The release is done by then, so a failure is said in the chat and not thrown. A window without
 * a place for artifacts keeps none.
 */
export async function keepEvidence(chat: SquadChat, workflowId: string): Promise<void> {
  if (!chat.artifacts) return;
  let text: string;
  try {
    const workflow = chat.read().workflow;
    if (workflow?.id !== workflowId) return;
    const file = chat.evidenceFile(workflowId);
    const released = workflow.log?.[stagesOf(workflow).length - 1]?.time ?? Date.now();
    const artifact = await chat.artifacts.save({
      name: evidenceName(workflow, released), kind: 'markdown', content: file.markdown,
      description: `Evidence file of the release: requirements, gates, and checks. SHA-256 of its JSON form: ${file.sha256}`
    }, 'xDev AI');
    chat.host?.audit?.('evidence_written', true, { workflowId, artifact: artifact.name, sha256: file.sha256 });
    text = `Evidence file saved as the shared artifact “${artifact.name}”.`;
  } catch (error) {
    chat.host?.audit?.('evidence_written', false, { workflowId }, error);
    text = `The evidence file was not saved: ${(error instanceof Error ? error.message : 'unknown error').slice(0, 300)} The release is not affected. Save the file with “xDev AI: Export Evidence File”.`;
  }
  await chat.write(state => { state.entries.push({ author: 'Squad', text }); }).catch(() => undefined);
}

export function linkedRuns(chat: SquadChat, workflow: Workflow): RunRecord[] {
  const runs = chat.read().runs ?? [];
  return (workflow.runs ?? []).flatMap(runId => runs.filter(record => record.id === runId));
}

export function traceRuns(chat: SquadChat, workflow: Workflow): TraceRun[] {
  return chat.linkedRuns(workflow).map(traceRun);
}

export function withIssue(chat: SquadChat, run: StartedRun, workflow: Workflow): StartedRun {
  return { finished: run.finished.then(entries => {
    const issue = entries.find(entry => entry.author === 'Squad' && !/^Verify ·|^Plan approved|^SDLC/.test(entry.text));
    const current = chat.read().workflow;
    if (issue && current?.id === workflow.id && current.approved.length === workflow.approved.length && !current.planId && !current.draft) {
      chat.workflowIssue = { id: workflow.id, step: workflow.approved.length, text: issue.text };
      chat.changed();
    }
    return entries;
  }) };
}

export function currentStage(chat: SquadChat, state: Thread, id: unknown, step: unknown) {
  const workflow = state.workflow;
  const stage = workflowStage(workflow);
  if (!workflow || !stage || workflow.id !== id || workflow.approved.length !== step) {
    throw new Error('This workflow stage is no longer current.');
  }
  return { workflow, stage };
}

/** Links the plan just proposed to the workflow that asked Lead for it. */
export function linkPlan(state: Thread): void {
  const workflow = state.workflow;
  if (!state.plan || !workflow?.planning || workflowStage(workflow)?.kind !== 'plan') return;
  workflow.planning = undefined;
  workflow.planId = state.plan.id;
  state.entries.push({ author: 'Squad', text: 'This plan is for the SDLC workflow. Approving it completes the Plan stage and starts Build.' });
}

/** Records an approved stage result and moves the workflow to the next stage. `who` is the person and the place of a yes. */
export function completeStage(state: Thread, workflow: Workflow, output: string, by: string, override = false, who: Pick<StageRecord, 'person' | 'from'> = {}): void {
  const stage = workflowStage(workflow);
  if (!stage) return;
  const index = workflow.approved.length;
  workflow.approved.push(output.slice(0, workflowOutputLimit));
  workflow.draft = undefined;
  const log = workflow.log ?? [];
  log[index] = { stage: stage.name, time: Date.now(), ...(by ? { by } : {}), ...(override ? { override } : {}), ...who };
  workflow.log = log;
  state.entries.push({ author: 'Squad', text: `SDLC stage ${by === 'auto' ? 'completed' : 'approved'} · ${stage.name}${override ? ' (with failing checks)' : ''}` });
}

/** Completes the Build stage once every linked run that still exists has finished. */
export function completeBuild(state: Thread): void {
  const workflow = state.workflow;
  if (!workflow || workflowStage(workflow)?.kind !== 'build' || !workflow.runs?.length) return;
  const linked = (state.runs ?? []).filter(record => workflow.runs!.includes(record.id));
  if (!linked.length || linked.some(record => record.status === 'active')) return;
  const lines = linked.flatMap(record => {
    const trace = traceRun(record);
    return [
      `${trace.title} · ${record.status}${record.costUsd ? ` · ${formatCost(record.costUsd)}` : ''}`,
      ...trace.steps.map(step => `- ${step.role} (${step.status}): ${shorten((step.summary || step.brief).replace(/\s+/g, ' '), 500)}`),
      ...trace.branches.map(branch => `- Branch ${branch.branch}${branch.repo !== '.' ? ` (${branch.repo})` : ''}${branch.commit ? ` · ${branch.commit.slice(0, 10)}` : ' · no commit'}`)
    ];
  });
  completeStage(state, workflow, lines.join('\n'), 'auto');
}

function traceRun(record: RunRecord): TraceRun {
  return {
    id: record.id, title: runName(record), status: record.status, costUsd: record.costUsd,
    steps: record.steps.map(step => ({ role: step.role, brief: step.brief, status: step.status, ...(step.summary ? { summary: step.summary } : {}) })),
    branches: (record.trees ?? []).map(tree => ({
      repo: tree.target, branch: tree.branch, ...(tree.commit ? { commit: tree.commit } : {}),
      ...(tree.pushed ? { pushed: `${tree.pushed.remote}/${tree.pushed.target}` } : {}),
      ...(tree.pushed?.url ? { mergeRequest: tree.pushed.url } : {})
    }))
  };
}

/**
 * The reasons of a check as the evidence file gives them. The file is shared and can be sent to the operations
 * web, and a verify command can hold a secret in a shape the redaction does not know: failed commands are counted,
 * as on the web, and the Checks part of the file names them as the SDLC report does.
 */
function evidenceReasons(state: string, reasons: readonly string[]): string[] {
  return state === 'failed' ? [`${reasons.length} verify command${reasons.length === 1 ? '' : 's'} failed.`] : reasons.map(redactSecrets);
}

/**
 * A run as the evidence file reads it: with its gates, its check state, and how often its steps ran. A time that
 * the run keeps without a gate, as a run from before gates does, gives a gate without who and where.
 */
function evidenceRun(record: RunRecord): TraceRun {
  const kept = record.gates ?? [];
  const has = (kind: RunGate['kind'], repo?: string) => kept.some(gate => gate.kind === kind && gate.repo === repo);
  const old: NonNullable<TraceRun['gates']> = [];
  // A run that combines others was made by Combine, not from a plan.
  if (!has('plan') && !record.combined) old.push({ kind: 'plan', time: record.time });
  for (const tree of record.trees ?? []) {
    if (tree.merged && !has('merge', tree.target)) old.push({ kind: 'merge', repo: tree.target, time: tree.merged });
    if (tree.pushed && !has('push', tree.target)) old.push({ kind: 'push', repo: tree.target, time: tree.pushed.time });
    // A health check alone leaves a deploy without the branch it came from: that is no gate.
    if (tree.deploy?.from && !has('deploy', tree.target)) old.push({ kind: 'deploy', repo: tree.target, time: tree.deploy.time });
  }
  const check = shownCheck(record);
  // The reasons of an overridden run are those of the state the person confirmed past.
  const reasoned = check?.state === 'overridden' && record.override ? record.override.state : check?.state ?? '';
  return {
    ...traceRun(record),
    attempts: record.steps.reduce((sum, step) => sum + (step.attempts ?? 0), 0),
    gates: [...old, ...kept.map(gate => gate.override ? { ...gate, override: { state: gate.override.state, reasons: evidenceReasons(gate.override.state, gate.override.reasons) } } : gate)]
      .sort((a, b) => a.time - b.time),
    ...(check ? { check: { state: check.state, reasons: evidenceReasons(reasoned, check.reasons) } } : {})
  };
}

/** The name of the artifact that keeps the evidence file of a release: at most 80 characters, with the day of the release. */
function evidenceName(workflow: Workflow, released: number): string {
  const title = workflowTitle(workflow);
  return `Evidence · ${title.length > 50 ? `${title.slice(0, 49)}…` : title} · ${new Date(released).toISOString().slice(0, 10)}`;
}

/** A changelog entry built from the workflow's results, for a Release stage without an AI to draft it. */
function releaseDraft(workflow: Workflow, runs: readonly TraceRun[]): string {
  const date = new Date().toISOString().slice(0, 10);
  const changes = runs.flatMap(run => run.steps.filter(step => step.role === 'Implement' && step.status === 'done')
    .map(step => `- ${shorten((step.summary || step.brief).replace(/\s+/g, ' '), 300)}`));
  const requirements = (workflow.requirements ?? []).map(item => `- ${item.id}: ${shorten(item.text, 200)}`);
  return [
    `## [Unreleased] - ${date}`,
    '',
    '### Added',
    '',
    ...(changes.length ? changes : [`- ${shorten(workflow.brief.replace(/\s+/g, ' '), 300)}`]),
    ...(requirements.length ? ['', '### Requirements covered', '', ...requirements] : [])
  ].join('\n').slice(0, workflowOutputLimit);
}

/** The release commit's message, with a reference that closes the workflow's issue when the branch is merged. */
function releaseMessage(title: string, issue: IssueRef | undefined, close: boolean): string {
  const reference = issue && close ? `\n\n${closingReference(issue)}` : '';
  return `Release notes: ${shorten(title, Math.max(20, 200 - 15 - reference.length))}${reference}`;
}

function stageHint(kind: StageKind): string {
  return kind === 'plan' ? 'Click Plan with Lead, then approve Lead\'s plan in Chat.'
    : kind === 'build' ? 'Run the steps of the workflow\'s run under Chat → Worker runs; Build completes when the run finishes.'
      : kind === 'verify' ? 'Click Run checks.' : '';
}
