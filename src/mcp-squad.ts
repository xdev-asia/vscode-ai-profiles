/**
 * The xDev AI MCP tools of Squad (xdevAi.mcp.squadControl), where the connected client acts as the lead: the views
 * and helpers that the Squad groups share, and the tools that read. The tools that change things are in
 * mcp-squad-run.ts and mcp-squad-project.ts.
 */

import { taskSkillPrefix } from './default-skills';
import { lockedSetting } from './mcp-settings';
import { clip, declinedByUser, iso, maxWaitSeconds, sharedTextNote, tool, type McpContext, type Properties } from './mcp-shared';
import type { McpTool } from './mcp-transport';
import { runCheckState } from './run-check';
import { artifactNameLimit, type SquadArtifact } from './squad-artifacts';
import { workerCli, type LiveActivity, type DeliveryPlan, type RunRecord, type RunStep, type SquadChatEntry, type SquadLeftover, type SquadStorage } from './squad-chat';
import type { DroppedCommand } from './squad-worker';

/** The context of the Squad tools: the MCP context with the views and helpers that every Squad group uses. */
export function squadContext(ctx: McpContext) {
  const { squad, host, squadLevel, needs, confirm, viaClient, defer } = ctx;
  // Squad control: the connected client acts as the lead. It plans, hands tasks to accounts, and reads results.
  /** Configured command entries that no worker gets, with the setting each is in and why; undefined when there are none. */
  const droppedView = (lists: readonly (readonly DroppedCommand[] | undefined)[]) => {
    const seen = new Map<string, DroppedCommand>();
    for (const item of lists.flatMap(list => list ?? [])) seen.set(`${item.setting ?? ''}
${item.entry}`, item);
    return seen.size ? [...seen.values()].map(({ entry, reason, setting }) => ({ entry, reason, setting })) : undefined;
  };
  const stepView = (step: RunStep, index: number, brief: boolean) => ({
    index, role: step.role, account: step.profile, kind: step.kind ?? 'api', cli: workerCli(step), repo: step.repo, model: step.model, effort: step.effort, status: step.status,
    // In a combined run: the left-out run this step merges, resolving its conflicts.
    resolvesRunId: step.resolves,
    // Accounts that reached their usage limit on this step before "account" took it over.
    tookOverFrom: step.tookOver,
    ...(brief ? {} : {
      brief: clip(step.brief, 1_000), summary: step.summary === undefined ? undefined : clip(step.summary, 4_000),
      question: step.status === 'blocked' ? step.question : undefined,
      // The commands this step's Claude Code worker is given as "allowed_commands"; absent for Review, Codex, and API steps.
      effectiveAllowedCommands: squad.workerCommands(step)?.allowed,
      // The commit message the Implement worker wrote; finishing the run commits with it and xdevAi.squad.commitTrailers.
      commitMessage: step.commitMessage,
      files: step.files?.slice(0, 80), review: step.gate && { verdict: step.gate.verdict, reason: step.gate.reason, by: step.gate.by },
      costUsd: step.costUsd, tokens: step.tokens, seconds: step.ms === undefined ? undefined : Math.round(step.ms / 1_000), attempts: step.attempts
    })
  });
  const runView = (record: RunRecord, brief = false) => ({
    id: record.id, request: clip(record.prompt, brief ? 200 : 500), status: record.status, approver: record.approver,
    startedAt: iso(record.time), costUsd: Number(record.costUsd.toFixed(4)), tokens: record.tokens,
    currentStep: record.status === 'active' ? squad.currentStep(record) : null,
    // Runs of one parallel plan share a batch; finished ones can be combined with xdev_squad_combine.
    batch: record.batch, combinedInto: record.combinedInto,
    combined: record.combined?.map(({ run, title, branch, merged, conflicts, resolved }) => ({ runId: run, task: clip(title, 200), branch, merged, conflicts, resolved })),
    steps: record.steps.map((step, index) => stepView(step, index, brief)),
    // Whether the run was checked: the verify commands, not the workers' own reports of their tests.
    ...(brief ? { checkState: runCheckState(record).state } : {
      check: runCheckState(record),
      droppedCommands: droppedView(record.steps.map(step => squad.workerCommands(step)?.dropped)),
      // The last xdev_squad_verify of this run; call it for the output of each command.
      verify: record.verify && {
        at: iso(record.verify.time), running: record.verify.running,
        checks: record.verify.checks.map(check => ({ repo: check.repo, command: check.command, exitCode: check.code, ok: check.ok }))
      },
      repositories: record.trees?.map(tree => ({
        repo: tree.target, branch: tree.branch, worktree: tree.path, commit: tree.commit, stat: tree.stat, filesChanged: tree.files,
        pushed: Boolean(tree.pushed), merged: Boolean(tree.merged),
        // xdev_squad_deploy's merge request, the address that opens what it deployed, the last health status, and what GitLab
        // says of the deploy: its state, when it was merged and went live, its pipeline, and why the state is unknown.
        deploy: tree.deploy?.from ? {
          from: tree.deploy.from, to: tree.deploy.to, mergeRequest: tree.deploy.url, open: tree.deploy.open, at: iso(tree.deploy.time),
          health: tree.deploy.health && { status: tree.deploy.health.status, at: iso(tree.deploy.health.time) },
          state: tree.deploy.state, mergedAt: iso(tree.deploy.mergedAt), liveAt: iso(tree.deploy.liveAt), pipeline: tree.deploy.pipeline, reason: tree.deploy.reason
        } : undefined,
        // xdevAi.squad.worktreeSetupCommands run before the first worker; a failed one stops the step.
        setup: tree.setup && {
          done: tree.setup.done,
          commands: tree.setup.checks.map(check => ({ command: check.command, exitCode: check.code, ok: check.ok, seconds: Math.round(check.ms / 100) / 10, output: clip(check.output, check.ok ? 300 : 2_000) }))
        }
      })),
      // xdevAi.squad.services: what this run started for the tests, and a service that is not used with the reason.
      services: record.services?.map(item => ({
        repo: item.repo, started: item.started ? iso(item.started) : undefined, ready: item.ready, stopped: item.stopped ? iso(item.stopped) : undefined,
        problem: item.problem && clip(item.problem, 500)
      })),
      // The Claude Code session of each headless step, which the user can continue from the run in VS Code.
      sessions: record.sessions.map(({ role, profile, sessionId, repo }) => ({ role, account: profile, sessionId, repo }))
    })
  });
  // The setup check of the pending plan: its findings, 'running' while it works, or nothing when this window cannot check.
  const setupView = (planId: string) => {
    const found = squad.setupOf(planId, false);
    return found === undefined || found === 'running' ? found
      : found.map(({ level, code, text, repo, task }) => ({ level, code, text, repo, task }));
  };
  const planView = (withSetup = true) => {
    const plan = squad.pendingPlan();
    return plan ? {
      id: plan.id, parallel: plan.parallel,
      ...(withSetup ? { preflight: setupView(plan.id) } : {}),
      tasks: plan.jobs.map(job => ({
        role: job.role, account: job.profile, kind: job.kind, cli: job.kind === 'claude' ? job.cli ?? 'claude' : undefined, repo: job.repo, model: job.model, effort: job.effort, brief: job.brief,
        // What the task's Claude Code worker will be given as "allowed_commands"; absent for Review, Codex, and API tasks.
        effectiveAllowedCommands: job.commands?.allowed
      })),
      // Configured command entries that were left out, and why. Fix them in the setting named.
      droppedCommands: droppedView(plan.jobs.map(job => job.commands?.dropped))
    } : null;
  };
  const entryView = ({ author, profile, text }: SquadChatEntry) => ({ author, account: profile, text: clip(text, 2_000) });
  const liveView = (live: LiveActivity) => ({
    role: live.role, account: live.profile, seconds: Math.round((Date.now() - live.since) / 1_000),
    reads: live.reads, edits: live.edits, commands: live.commands, problems: live.problems,
    recent: live.items.slice(-5).map(item => `${item.kind}: ${clip(item.text, 160)}`)
  });
  const activity = () => {
    const { busy, status: text, live, working, maxParallel } = squad.snapshot();
    return {
      busy, status: text || undefined,
      working: live && liveView(live),
      // Several runs may work at once; each entry is one of them.
      ...(working.length > 1 || working.some(job => job.run) ? {
        workingRuns: working.filter(job => job.run).map(job => ({ runId: job.run, status: job.status, ...(job.live ? liveView(job.live) : {}) })),
        maxParallel
      } : {})
    };
  };
  const findRun = (id: unknown): RunRecord => {
    const record = squad.run(id);
    if (!record) throw new Error('Unknown run id. Call xdev_squad_status.');
    return record;
  };
  /**
   * Waits at most `seconds`. With a run: until no step of that run works. Without: until one of the pieces of work
   * in flight ends, so a lead that started several runs hears about each as it finishes. A client that
   * disconnects stops waiting, not the work.
   */
  const settle = async (seconds: unknown, signal: AbortSignal, fallback: number, runId?: unknown, chat = false): Promise<boolean> => {
    const wanted = typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : fallback;
    const end = Date.now() + Math.max(0, Math.min(maxWaitSeconds, wanted)) * 1_000;
    const jobs = () => squad.snapshot().working.length;
    const started = jobs();
    // A message to Lead or a role waits for its own answer, whatever the runs do meanwhile.
    const waiting = () => chat ? squad.snapshot().chatBusy
      : typeof runId === 'string' && runId ? squad.busyRun(runId)
        : squad.snapshot().remote || (squad.snapshot().busy && jobs() >= Math.max(1, started));
    while (waiting() && Date.now() < end) {
      signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return !waiting();
  };
  const outcome = (finished: boolean, runId?: unknown) => {
    const record = runId === undefined ? undefined : squad.run(runId);
    return {
      finished, ...activity(), ...(record ? { run: runView(record) } : {}),
      ...(finished ? {} : { note: 'Still working. Call xdev_squad_wait, then xdev_squad_run for the result.' })
    };
  };
  const artifacts = () => {
    if (!squad.artifacts) throw new Error('Shared artifacts are not available in this window.');
    return squad.artifacts;
  };
  const artifactView = (artifact: SquadArtifact) => ({
    id: artifact.id, name: artifact.name, kind: artifact.kind, description: artifact.description || undefined, by: artifact.author,
    updatedAt: iso(artifact.updated), version: artifact.version, characters: artifact.size, link: artifact.link, run: artifact.run
  });
  const waitArg = { waitSeconds: { type: 'integer', minimum: 0, maximum: maxWaitSeconds, description: `How long to wait for the result before returning, at most ${maxWaitSeconds}. The work continues after that; call xdev_squad_wait again for longer work.` } };
  const runArg = { runId: { type: 'string', maxLength: 64, description: 'Run id from xdev_squad_status or xdev_squad_approve_plan.' } };
  const squadReadTool = (name: string, description: string, properties: Properties, run: McpTool['run'], required?: string[]): McpTool =>
    tool(`xdev_${name}`, description, 'read', properties, (args, signal) => {
      if (squadLevel() === 'off') throw new Error('Squad control is turned off. The user can set xdevAi.mcp.squadControl.');
      return run(args, signal);
    }, required);
  /** A tool that plans or runs Squad work: needs the run level and is written to the audit log. */
  const squadRunTool = (name: string, description: string, properties: Properties, run: McpTool['run'], required?: string[]): McpTool =>
    tool(`xdev_${name}`, description, 'write', properties, async (args, signal) => {
      if (squadLevel() !== 'run') throw new Error('Running Squad work is turned off. The user can set xdevAi.mcp.squadControl to run.');
      try {
        const result = await run(args, signal);
        host?.audit?.(name, true, args);
        return result;
      } catch (error) {
        host?.audit?.(name, false, args, error);
        throw error;
      }
    }, required);

  /** The most cards of the team board one result holds, and the longest answer to a teammate's step, as on the board. */
  const teamCardLimit = 300;
  const teamAnswerLimit = 2_000;
  const specKitFolderArg = { type: 'string', maxLength: 200, description: 'The name of a workspace folder, needed only when the workspace has several.' };
  const squadStillRuns = () => {
    if (squadLevel() !== 'run') throw new Error('Running Squad work was turned off while this waited.');
  };
  const delivery = () => {
    if (!squad.delivery) throw new Error('Merging and pushing are not available in this window.');
    return squad.delivery;
  };
  const daysSince = (time: number) => Math.max(0, Math.round((Date.now() - time) / 86_400_000));
  const leftoverView = ({ repo, branch, path, merged, changed }: SquadLeftover) => ({
    repo, branch, path, merged, daysSinceLastCommit: changed ? daysSince(changed) : undefined
  });
  /** Runs whose work is merged or pushed, and that settled longer ago than xdevAi.squad.cleanupAfterDays: what the Clean up button selects. */
  const oldRuns = (storage: SquadStorage) => storage.runs.filter(run => run.disposable && storage.cleanupAfterDays > 0
    && Date.now() - run.settled > storage.cleanupAfterDays * 86_400_000);
  const storageView = (storage: SquadStorage) => ({
    measuredAt: iso(storage.time),
    // Measuring stops after a minute; the sizes are then a lower bound.
    partial: storage.partial,
    totalBytes: storage.runs.reduce((sum, run) => sum + run.bytes, 0) + storage.folders.reduce((sum, folder) => sum + folder.bytes, 0)
      + storage.transcripts.bytes + storage.transcripts.keptBytes + storage.stateBytes,
    freeDiskBytes: storage.freeBytes, minimumFreeDiskBytes: storage.minimumFreeBytes, cleanupAfterDays: storage.cleanupAfterDays,
    runs: storage.runs.map(run => ({
      runId: run.id, task: clip(run.title, 200), bytes: run.bytes,
      // Merged or pushed: xdev_squad_clean_storage may remove its worktrees. Other runs go with xdev_squad_remove_run.
      canClean: run.disposable, ...(run.disposable ? { settledDaysAgo: daysSince(run.settled) } : {}), ...(run.reason ? { reason: run.reason } : {})
    })),
    unusedWorktreeFolders: storage.folders,
    transcripts: { removedRunsFolders: storage.transcripts.folders, removedRunsBytes: storage.transcripts.bytes, currentRunsBytes: storage.transcripts.keptBytes },
    stateBytes: storage.stateBytes
  });
  const teamRequests = () => {
    if (!squad.teamRequests) throw new Error('The team board is not shared in this window. The user turns it on with xdevAi.squad.team.enabled.');
    return squad.teamRequests;
  };
  /** Merges, pushes, and deploys need the user's yes every time: in the client, or in a VS Code dialog. */
  const deliver = async (name: string, args: Record<string, unknown>, plan: DeliveryPlan | string, signal: AbortSignal) => {
    if (typeof plan === 'string') return { done: false, note: plan };
    if (viaClient()) {
      return defer(name, args, plan.title, plan.detail, plan.label, () => plan.apply(), () => {
        if (squadLevel() !== 'run') throw new Error('Running Squad work was turned off while this waited.');
      });
    }
    if (!await confirm(plan.title, plan.detail, plan.label, signal)) return declinedByUser;
    return { done: true, ...await plan.apply() };
  };
  /** The recommended project settings, split into what a client may save and what only the user sets. */
  const projectPreset = async () => {
    const { intro, changes } = await needs(delivery().projectPreset)();
    return {
      intro,
      changes: changes.filter(change => !lockedSetting(change.key)),
      // A preset value that names a program to run is never saved for a client.
      leftOut: changes.filter(change => lockedSetting(change.key)).map(({ key, label, to }) => ({
        key, label, to, reason: 'This setting decides which program runs. Only the user changes it, in VS Code (Project tab, Apply recommended settings).'
      }))
    };
  };
  return { ...ctx, runView, setupView, planView, entryView, activity, findRun, settle, outcome, artifacts, artifactView, waitArg, runArg,
    squadReadTool, squadRunTool, teamCardLimit, teamAnswerLimit, specKitFolderArg, squadStillRuns, delivery, daysSince, leftoverView, oldRuns,
    storageView, teamRequests, deliver, projectPreset };
}

export type SquadContext = ReturnType<typeof squadContext>;

/** Tools that read Squad, its runs, the team board, memory, skills, and shared documents: Squad control read or run. */
export function squadReadTools(ctx: SquadContext): McpTool[] {
  const { squad, needs, runView, planView, entryView, activity, findRun, settle, outcome, artifacts, artifactView, waitArg, runArg,
    squadReadTool, teamCardLimit, specKitFolderArg, delivery, leftoverView, storageView, projectPreset } = ctx;
  return [
    squadReadTool('squad_status', 'See xDev Squad: whether a worker is running and what it is doing, the pending plan, the account each role uses, the account pool mode, and every kept run with the status of its steps (active, done, or stopped).', {}, async () => {
      const snapshot = squad.snapshot();
      return {
        ...activity(), pendingPlan: planView(), roles: await squad.roster(), accountPool: snapshot.accountPool, onUsageLimit: snapshot.onLimit, defaultApprover: snapshot.approver,
        runs: snapshot.runs.map(record => runView(record, true))
      };
    }),
    squadReadTool('squad_run', 'Read one Squad run: each step’s brief, account, status, result summary, changed files and AI review, the branch and worktree of each repository and its deploy (merge request, the address to open, last health status, and its state from GitLab: waiting, closed, deploying, pipelineFailed, deployed, up, down or unknown), the Claude Code session id of each headless step, and the latest messages. Set changes to true for the file diffs.', {
      ...runArg, changes: { type: 'boolean', description: 'Also return the changed files with their diffs.' }
    }, async ({ runId, changes }) => {
      const record = findRun(runId);
      const messages = squad.snapshot().entries.filter(entry => entry.run === record.id).slice(-8).map(entryView);
      if (changes !== true) return { ...runView(record), note: sharedTextNote, messages };
      let budget = 40_000;
      const files = (await squad.changes(record.id)).slice(0, 100).map(({ repo, path, status: state, added, removed, binary, patch }) => {
        const shown = binary ? '' : patch.slice(0, budget);
        budget -= shown.length;
        return { repo, path, status: state, added, removed, patch: shown, ...(shown.length < patch.length ? { truncated: true } : {}) };
      });
      return { ...runView(record), note: sharedTextNote, messages, files };
    }, ['runId']),
    squadReadTool('squad_team_requests', 'List teammates\' requests on the shared Squad board that wait for the user: approving a plan or a stage, or answering a step. Answer each with xdev_squad_team_answer after asking the user.', {}, () => {
      const requests = squad.teamRequests?.waiting() ?? [];
      return {
        shared: Boolean(squad.teamRequests),
        requests: requests.map(item => ({ ...item, at: iso(item.at) })),
        ...(squad.teamRequests ? {} : { note: 'The team board is not shared in this window (xdevAi.squad.team.enabled).' })
      };
    }),
    squadReadTool('squad_team_board', 'Read the shared Squad board: every member in a line, and the teammates’ cards, each with its id and the request it allows (approvePlan, or answer for a blocked step), and the stage drafts that wait for approval. Send a request with xdev_squad_team_request after asking the user.', {}, () => {
      const team = squad.teamRequests;
      if (!team) return { shared: false, note: 'The team board is not shared in this window (xdevAi.squad.team.enabled).' };
      const board = needs(team.board)();
      const summary = team.summary?.();
      return {
        shared: true, note: sharedTextNote, me: board.me, syncedAt: iso(board.synced), error: board.error,
        members: summary?.members.map(({ updated, ...member }) => ({ ...member, updatedAt: iso(updated) })),
        // A teammate's stage draft that waits for approval: xdev_squad_team_request with member approves it.
        stageDrafts: board.members.flatMap(({ id, name, workflow, requested }) => workflow?.stage && workflow.draft ? [{
          member: id, name, stage: workflow.stage, step: workflow.step, issue: workflow.issue, draft: clip(workflow.draft, 8_000), requestsWaiting: requested
        }] : []),
        cards: board.columns.flatMap(column => column.cards).slice(0, teamCardLimit).map(({ id, member, owner, column, role, title, brief, status, question, request }) => ({
          id, member, owner, column, role, title: clip(title, 200), brief: clip(brief, 500), status,
          question: question === undefined ? undefined : clip(question, 2_000), request
        }))
      };
    }),
    squadReadTool('spec_kit_status', 'See GitHub Spec Kit in the workspace folder: whether it is set up (a .specify folder) and the specs under specs/, each with its name and path. Start a workflow from one with xdev_workflow_start_from_spec; set the folder up with xdev_spec_kit_setup.', {
      folder: specKitFolderArg
    }, async ({ folder }) => needs(squad.specKit).status(typeof folder === 'string' ? folder : undefined), []),
    squadReadTool('squad_wait', 'Wait for Squad work to end, then return what Squad is doing. With runId: until that run’s step ends. Without: until one of the steps or requests in flight ends. Use after a tool returned finished false.', {
      waitSeconds: { ...waitArg.waitSeconds, minimum: 1, description: `How long to wait, at most ${maxWaitSeconds}; the longest when omitted. The same name as in the other Squad tools.` },
      seconds: { type: 'integer', minimum: 1, maximum: maxWaitSeconds, description: 'Deprecated: use waitSeconds.' },
      runId: runArg.runId
    }, async ({ waitSeconds, seconds, runId }, signal) => {
      if (waitSeconds !== undefined && seconds !== undefined && waitSeconds !== seconds) {
        throw new Error('Give only waitSeconds; seconds is its old name.');
      }
      return outcome(await settle(waitSeconds ?? seconds, signal, maxWaitSeconds, runId), runId);
    }, []),
    squadReadTool('squad_session', 'Read what a worker did in one headless session of a run, when the step summary is not enough: what it was asked, what it said, each tool call, and what failed. Returns the newest entries; ask for more with last.', {
      ...runArg,
      sessionId: { type: 'string', maxLength: 80, description: 'A session id from xdev_squad_run. Without it, the newest session of the run.' },
      last: { type: 'integer', minimum: 1, maximum: 200, description: 'How many of the newest entries to return; 40 when omitted.' }
    }, async ({ runId, sessionId, last }) => {
      const { session, items } = await squad.transcript(findRun(runId).id, sessionId);
      const wanted = typeof last === 'number' && Number.isFinite(last) ? Math.max(1, Math.min(200, Math.floor(last))) : 40;
      let shown = items.slice(-wanted).map(item => ({ kind: item.kind, at: item.time ? iso(item.time) : undefined, text: clip(item.text, 2_000) }));
      // The answer stays below what a client reads in one result; the oldest entries go first.
      while (shown.length > 1 && shown.reduce((sum, item) => sum + item.text.length, 0) > 40_000) shown = shown.slice(1);
      return {
        session: { role: session.role, account: session.profile, sessionId: session.sessionId, repo: session.repo },
        note: sharedTextNote, entries: items.length, shown: shown.length, items: shown
      };
    }, ['runId']),
    squadReadTool('squad_step_activity', 'Watch one step of a run as it happens: each file its worker reads or edits and each command it runs while the step works, or the transcript of its last session once it ended. Without step: the current step. To follow it live, call again with after set to the "last" number you got and waitSeconds: the call returns as soon as there is something new. The Squad Board shows the same when a task is clicked.', {
      ...runArg,
      step: { type: 'integer', minimum: 0, maximum: 100, description: 'The step index from xdev_squad_run.' },
      last: { type: 'integer', minimum: 1, maximum: 200, description: 'How many of the newest entries to return; 40 when omitted.' },
      after: { type: 'integer', minimum: 0, description: 'The "last" number of your previous call. Only entries after it are returned.' },
      waitSeconds: { type: 'integer', minimum: 0, maximum: maxWaitSeconds, description: `With after: how long to wait for a new entry, at most ${maxWaitSeconds}.` }
    }, async ({ runId, step, last, after, waitSeconds }, signal) => {
      const record = findRun(runId);
      const index = typeof step === 'number' && Number.isInteger(step) ? step : undefined;
      const seen = typeof after === 'number' && Number.isFinite(after) ? Math.max(0, Math.floor(after)) : undefined;
      const end = Date.now() + (typeof waitSeconds === 'number' && Number.isFinite(waitSeconds) ? Math.max(0, Math.min(maxWaitSeconds, waitSeconds)) : 0) * 1_000;
      let activity = await squad.stepActivity(record.id, index);
      const first = activity.source;
      // A step that ends, or starts, while this waits is news too.
      while (seen !== undefined && activity.total <= seen && activity.source === first && Date.now() < end) {
        signal.throwIfAborted();
        await new Promise(resolve => setTimeout(resolve, 500));
        activity = await squad.stepActivity(record.id, index);
      }
      // Numbers start again when the source changes from the live step to its session.
      const fresh = seen === undefined || activity.total < seen || activity.source !== first ? activity.items : activity.items.filter(item => item.n > seen);
      const wanted = typeof last === 'number' && Number.isFinite(last) ? Math.max(1, Math.min(200, Math.floor(last))) : 40;
      let shown = fresh.slice(-wanted).map(item => ({ n: item.n, kind: item.kind, at: iso(item.time), text: clip(item.text, 2_000) }));
      while (shown.length > 1 && shown.reduce((sum, item) => sum + item.text.length, 0) > 40_000) shown = shown.slice(1);
      const { items: _items, since, total, brief, summary, ...rest } = activity;
      return {
        ...rest, brief: clip(brief, 1_000), summary: summary === undefined ? undefined : clip(summary, 4_000),
        seconds: since === undefined ? undefined : Math.round((Date.now() - since) / 1_000),
        note: activity.note ?? sharedTextNote, last: total, ...(seen === undefined ? {} : { new: fresh.length }), shown: shown.length, items: shown
      };
    }, ['runId']),
    squadReadTool('squad_chats', 'List the Squad chat sessions: the one shown and the kept ones. Open one with xdev_squad_open_chat.', {}, () => ({
      chats: squad.snapshot().chats.map(({ id, title, time, active }) => ({ id, title, startedAt: iso(time), active }))
    })),
    squadReadTool('squad_worktrees', 'List leftover Squad worktrees: worktrees on xdev/squad/ branches of this workspace’s repositories that no run in this window uses, for example from a closed window or a cleared state. Each has its repository, branch, path, whether the branch is merged, and the days since its last commit. Another VS Code window may still use a recent one. Remove them with xdev_squad_clean_worktrees.', {}, async () => {
      const worktrees = (await needs(delivery().leftoverWorktrees)()).map(leftoverView);
      return { worktrees, ...(worktrees.length ? {} : { note: 'No leftover Squad worktrees in this workspace.' }) };
    }),
    squadReadTool('squad_storage', 'Measure what Squad keeps on disk for this project, as the Project tab shows it: the worktrees of each run, worktree folders no run uses, worker transcripts, the Squad state, and the free disk space with the configured minimum. Sizes are in bytes. Measuring can take up to a minute. Free space with xdev_squad_clean_storage.', {}, async () =>
      storageView(await needs(delivery().storage)())),
    squadReadTool('memory_list','List the shared Squad memory: short notes every worker gets with its task, pinned ones first.', {}, () => ({
      note: sharedTextNote,
      notes: squad.memory.read().map(({ id, text, source, pinned, time }) => ({ id, text, by: source, pinned, at: iso(time) }))
    })),
    squadReadTool('skills_list', 'List the workspace skills workers and stages receive: name, description, and whether each is enabled. Give id for one skill with its instructions. A skill with "taskSkill" says how to write tasks: before xdev_squad_submit_plan, read the enabled one whose description fits the request and write the tasks its way.', {
      id: { type: 'string', maxLength: 64 }
    }, ({ id }) => {
      const { skills } = squad.customizations.read();
      if (typeof id === 'string' && id) {
        const skill = skills.find(candidate => candidate.id === id);
        if (!skill) throw new Error('Unknown skill id. Call xdev_skills_list.');
        return { note: sharedTextNote, skill };
      }
      return { skills: skills.map(({ id: skillId, name, description, enabled, instructions }) => ({
        id: skillId, name, description: description || undefined, enabled, characters: instructions.length, ...(name.startsWith(taskSkillPrefix) ? { taskSkill: true } : {})
      })) };
    }, []),
    squadReadTool('project_preset', 'See the recommended project settings for this workspace and what they would change: the checks and worker commands its manifests declare, merge requests for its git host, approvals by a person, and the shared team board. Returns each setting that differs (key, from, to). Nothing is changed; xdev_project_apply_preset saves them.', {}, async () => {
      const { intro, changes, leftOut } = await projectPreset();
      return {
        summary: changes.length || leftOut.length ? `${intro}.` : 'This project already uses the recommended settings.',
        changes: changes.map(({ key, label, from, to }) => ({ key, label, from, to })),
        ...(leftOut.length ? { leftOut } : {})
      };
    }),
    squadReadTool('squad_mcp_servers', 'List the MCP servers Squad workers are given (xdevAi.squad.mcpServers): the tools and roles each is granted to, where it is defined, and any problem that keeps it from workers, and the servers in the project’s .mcp.json that are not given. Values of arguments, addresses, env, and headers are never returned, only the command name, the host, and the env and header names. There is no tool to add a server, because a server is a program that runs on this machine: the user adds it in VS Code (Squad view, Project tab, MCP). Remove one with xdev_squad_mcp_server_remove.', {}, () => needs(delivery().mcpServers)()),
    squadReadTool('squad_workspace_commands', 'See, for each repository, whether xDev AI may run on this computer the commands it runs by itself: "services" (its entry in xdevAi.squad.services), "setup" (its worktree set-up commands) and "checks" (its check commands, from its list in xdevAi.sdlc.repositoryVerifyCommands, else xdevAi.sdlc.verifyCommands, else the allowed commands that look like checks). Each has "from", the setting it is written in, and a state: own (only the user\'s own settings decide it), agreed, needed (from the workspace settings or a workspace file, never agreed to here) or changed (agreed to another text; changed names the parts). A refused service entry, and a repository without commands of a kind, are left out. No command text and no value of a variable is returned. Ask the user to agree with xdev_squad_agree_commands.', {}, async () => {
      const agreement = squad.commandAgreement;
      if (!agreement) return { commands: [], note: 'The agreement to workspace commands is not available in this window.' };
      return { commands: await agreement.list() };
    }),
    squadReadTool('squad_service_commands', 'The service commands of xdev_squad_workspace_commands alone, as before it listed the worktree set-up and check commands too: for each repository with an entry in xdevAi.squad.services, whether xDev AI may run its commands on this computer (own, agreed, needed or changed). Kept for clients that call it; use xdev_squad_workspace_commands.', {}, async () => {
      const agreement = squad.commandAgreement;
      if (!agreement) return { services: [], note: 'The agreement to service commands is not available in this window.' };
      return {
        services: (await agreement.list(['services'])).filter(item => item.commands === 'services')
          .map(item => ({ repo: item.repo, key: item.key ?? item.repo, state: item.state, ...(item.changed ? { changed: item.changed } : {}) }))
      };
    }),
    squadReadTool('notion_status', 'See whether Notion is connected for shared documents in this window, the documents page, and the automatic publishing settings. Connecting needs the user at VS Code, who types the integration secret there.', {},
      async () => squad.notion ? squad.notion.status() : { connected: false, note: 'Notion is not available in this window.' }),
    squadReadTool('observe_status', 'See whether this project is sent to the team’s operations web (a shared site that shows every member’s runs, live step logs, cost, and kept documents): the address, the workspace of that site the project is sent into (a team with its own admins, members and a library all of its projects share), what is sent (live log, stage documents, the library of skills, memory and artifacts), and how the last send and the last library sync went. `approvals` says whether people on that site may say yes to what waits on this computer, and for which kinds (plan, step, stage, merge, push, deploy); only the user turns that on, at VS Code, when connecting. Connecting needs the user at VS Code, who types the machine token there.', {},
      async () => squad.observe ? squad.observe.status() : { connected: false, note: 'The operations web is not available in this window.' }),
    squadReadTool('knowledge_status', 'See the team’s knowledge repository of this window: the git repository of shared documents that Squad’s Lead and every worker may read. Returns the folder, the file to start with, how many documents it lists, its remote, branch and commit, and whether the clone is behind its remote (the remote is asked). It reads no document and does not move the clone. The user chooses the repository with “xDev AI: Choose Knowledge Repository”; a clone that is behind is updated with “xDev AI: Update Knowledge Repository” or xdev_knowledge_update.', {},
      async () => squad.knowledge ? squad.knowledge.status() : { chosen: false, reason: 'The knowledge repository is not available in this window.' }),
    squadReadTool('artifacts_list', 'List the documents every account of this project shares, such as designs, reports, and specs: name, kind, description, who saved each one last, and its claude.ai page if it has one. Read one with xdev_artifact_read.', {}, async () => ({
      note: sharedTextNote, artifacts: (await artifacts().list()).map(artifactView)
    })),
    squadReadTool('artifact_read', 'Read one shared artifact with its full content, by name or id from xdev_artifacts_list.', {
      name: { type: 'string', maxLength: artifactNameLimit, description: 'The artifact’s name or id.' }
    }, async ({ name }) => {
      const { content, ...artifact } = await artifacts().read(name);
      return { ...artifactView(artifact), note: sharedTextNote, content };
    })
  ];
}
