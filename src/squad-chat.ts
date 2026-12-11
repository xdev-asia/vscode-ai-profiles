import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Memento } from 'vscode';
import { Accounts, type Account } from './accounts';
import { chat } from './core';
import type { HolderState } from './git-bash-holder';
import { roles, SquadStore, type Role } from './squad';
import { SquadCustomizations, type Skill } from './squad-customizations';
import { taskSkillRule, taskSkills } from './default-skills';
import type { SquadArtifacts } from './squad-artifacts';
import type { DeployProgress } from './deploy-link';
import { repoName, shownCheck, type RunCheck } from './run-check';
import { SquadMemory } from './squad-memory';
import type { ServiceRead } from './squad-services';
import { cannotStopText, mayRun, type AgreementState, type SquadCommandAgreement } from './command-agreement';
import type { PreflightFinding } from './squad-preflight';
import type { TranscriptItem } from './squad-transcript';
import { namedFirst } from './squad-codegraph';
import {
  cannotClose, editsFiles, parsePlanOutput, parseWorkerOutput, sameFolder, type DroppedCommand, type WorkerActivity, type WorkerMode, type WorkerRequest
} from './squad-worker';
import type { FileChange, PushResult } from './squad-worktree';
import { terminalProfileId, terminalProviders, type TerminalProfile, type TerminalProvider } from './terminal-profiles';
import type { SpecSource } from './spec-kit';
import { stagesOf, type EvidenceFile, type GateFrom, type RunGate, type StageRecord, type TraceRun, type VerifyCheck, type Workflow, type WorkflowStage } from './workflow';
import {
  approvers, archiveChat, chatPromptLimit, claudeAgent, defaultSquadOptions, disposableRun, formatCost, formatTokens, heartbeatMs, liveItems, normalizeRun, parallelLimit,
  poolModes, responseLimit, runName, runTitle, settledAt, shorten, sinceLead, squadMetrics, staleMs, stepLogLimit, storageKey, tokensUsed, workerCli, workerProviders,
  workerRoles, type ActiveRun, type Agent, type AgentKind, type CliAgent, type GateOrigin, type GateVerdict, type InFlight, type Job, type LeadSession, type LegacyRun,
  type Plan, type ResumedSession, type RunRecord, type RunService, type RunSession, type RunStep, type RunTree, type SquadChatEntry, type SquadDelivery, type SquadNotion,
  type SquadObserve, type SquadOptions, type SquadSpecKit, type SquadTeamRequests, type StartedRun, type StepActivity, type StepStatus, type Thread, type WorkerHost,
  type ServicesConfig
} from './squad-types';
import { dataNote, knowledgeChanged, knowledgeUnchecked, knowledgeWithheld, readOnlyGitNote, roleInstructions, textOnly, workerText } from './squad-prompts';
import {
  approveStage, commentOnIssue, currentStage, draftStage, evidenceFileOf, keepEvidence, linkedRuns, onDidRelease, planStage, resetWorkflow, stageBy, stageRequest,
  startWorkflow, startWorkflowFromSpec, submitStageDraft, traceRuns, verifyStage, withIssue, workflowReportOf
} from './squad-workflow';
import {
  approve, assignPool, checkJobs, checkSetup, discard, holderState, parsePlan, poolCandidates, poolProfiles, recordPlan, requirePlan, setupFor, setupOf, startSetup,
  submitPlan, untilStopped, watchSetup, forgetSetup
} from './squad-plan';
import {
  activeRun, afterStep, briefFrom, checksFor, closeRun, commitMessage, completeStep, currentStep, executeStep, finish, gateStep, noteProblem, requireNotChecking,
  requireNotInTerminal, removeChecked, resumeKnowledge, runStep, saveService, serviceFor, serviceForChecks, setupTree, skipStep, startService, startTerminalStep,
  stepActivity, stepContext, stopServices, successor, transcript, treeFor, updateRun, verifyRun, workerCommands
} from './squad-run';
import {
  changes, combinable, combine, discardFile, gateBy, recordDeploy, recordDeployProgress, recordHealth, recordMerge, recordOverride, recordPush, recordResolved, repoFolder,
  requestChanges, resolveConflicts, runTree, wholeMerged, worktreeRun
} from './squad-merge';

export {
  checksStopped, chatPromptLimit, approvers, poolModes, limitActions, defaultSquadOptions, parallelLimit, approvalSettings, webBy, workerProviders, workerCli, venvNotes,
  disposableRun, settledAt, gateChanges, formatTokens, squadMetrics, runName, runTitle, type SquadChatEntry, type AgentKind, type RunSession, type StepStatus, type Approver,
  type PoolMode, type LimitAction, type SquadOptions, type StepGate, type RunStep, type RunTree, type CombinedRun, type RunRecord, type GateOrigin, type RunService,
  type RunMetric, type SquadMetrics, type LiveActivity, type StepActivityItem, type StepActivity, type WorkerHost, type DeliveryPlan, type SquadLeftover, type SquadStorage,
  type SquadDelivery, type SquadWebDelivery, type SquadMcpServers, type SkillSyncResult, type SquadObserve, type SquadNotion, type SquadSpecKit, type SpecKitSetup,
  type SquadTeamRequests, type TerminalKnowledge, type ServicesConfig
} from './squad-types';
export { dataNote } from './squad-prompts';

export class SquadChat {
  /** @internal */ readonly released = new Set<(workflowId: string) => void>();
  /** The check of the setup for the pending plan, by plan id. Never saved: the shell fault comes and goes. @internal */
  readonly setups = new Map<string, { findings?: PreflightFinding[]; work: Promise<PreflightFinding[]>; probe?: Promise<boolean> }>();
  /** Work in flight in this window: at most one chat request (key '') and one step per run (key: the run id). @internal */
  readonly working = new Map<string, ActiveRun>();
  /**
   * The runs whose verify commands run now, in this window. Run Checks and xdev_squad_verify keep the promise of the
   * result and what stops them; the Verify stage of a workflow holds its runs with neither, and is stopped as a chat request.
   * This, and not a flag saved on the run, says that checks are running: a window that was closed left its flag behind.
   * @internal
   */
  readonly verifying = new Map<string, { controller?: AbortController; work?: Promise<VerifyCheck[]> }>();
  /** The work the panel shows first. */
  private get active(): ActiveRun | undefined {
    return this.working.values().next().value;
  }
  private notifyTimer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  /** Identifies this window, so other windows sharing the state can tell its runs apart. */
  private readonly owner = randomUUID();
  /** @internal */ workflowIssue?: { id: string; step: number; text: string };
  private writes = Promise.resolve();
  /** Counts Stop run presses, so an automatic start does not continue after one. */
  private stops = 0;
  /** When each account last reached its usage limit in this window, by account id. @internal */
  readonly limited = new Map<string, number>();
  /** The knowledge folders this window already said it kept from a worker, with the reason, so it is said once. @internal */
  readonly withheld = new Set<string>();
  /** The worker sessions resumed in a terminal of this window with the knowledge repository, until it closes. @internal */
  readonly resumed: ResumedSession[] = [];
  readonly customizations: SquadCustomizations;
  readonly memory: SquadMemory;
  /** Set by the Squad view in a window that can merge, push, and deploy. */
  delivery?: SquadDelivery;
  /** Set by the Squad view while the team board is shared. */
  teamRequests?: SquadTeamRequests;
  notion?: SquadNotion;
  observe?: SquadObserve;
  /**
   * The team's knowledge repository of this window: what is chosen, and whether its clone is behind (the remote is
   * asked). It reads no document. `update` does what Update Knowledge Repository does and returns the state after it;
   * with `apply` false it asks the remote and refuses as the update would, and changes nothing.
   */
  knowledge?: { status(): Promise<Record<string, unknown>>; update?(apply?: boolean, root?: string): Promise<Record<string, unknown>> };
  specKit?: SquadSpecKit;
  /** The agreement to the service commands of this workspace (command-agreement-command.ts); absent where none is kept. */
  commandAgreement?: SquadCommandAgreement;

  constructor(
    private readonly storage: Memento,
    private readonly accounts: Accounts,
    /** @internal */ readonly squad: SquadStore,
    /** @internal */ readonly changed: () => void,
    /** @internal */ readonly host?: WorkerHost,
    /** Documents shared by every account of the project. Absent in windows without a place to keep them. */
    readonly artifacts?: SquadArtifacts
  ) {
    this.customizations = new SquadCustomizations(storage);
    this.memory = new SquadMemory(storage);
  }

  snapshot() {
    const { entries, inFlight, workflow, runs, history, chatId, chatTitle, chatTime, chats, lead } = this.read();
    const plan = this.pendingPlan();
    const remote = this.remoteRun(inFlight);
    const options = this.options();
    return {
      entries,
      chats: [
        { id: chatId ?? '', title: chatTitle ?? 'New chat', time: chatTime ?? 0, active: true },
        ...(chats ?? []).map(({ id, title, time }) => ({ id, title, time, active: false }))
      ],
      /** Lead's resumable session in this chat: turns used of the configured maximum. */
      leadSession: lead && options.leadSessionTurns > 0 ? { turns: lead.turns, max: options.leadSessionTurns } : undefined,
      planApproval: options.planApproval,
      approver: options.approver,
      accountPool: options.accountPool,
      onLimit: options.onLimit,
      /** The saved runs; a finished one that has a worktree carries its check state, which is worked out here and never saved. */
      runs: (runs ?? []).map(run => (check => check ? { ...run, check } : run)(shownCheck(run))),
      workflow,
      /** The stages of the current workflow: the version 2 stages, or the text stages of an older workflow. */
      workflowStages: stagesOf(workflow),
      workflowIssue: this.workflowIssue?.id === workflow?.id && this.workflowIssue?.step === workflow?.approved.length
        ? this.workflowIssue?.text : undefined,
      plan: plan && { id: plan.id, jobs: plan.jobs, repos: plan.repos, parallel: plan.parallel, preflight: this.setupOf(plan.id, false) },
      workers: Boolean(this.host),
      maxParallel: options.maxParallel,
      /** Anything at all is in flight, here or in another window. */
      busy: Boolean(this.active) || Boolean(remote),
      /** A chat request, a plan approval, or a workflow draft is in flight; steps of runs are not counted. */
      chatBusy: this.working.has('') || Boolean(remote),
      /** Runs with a step working now. Other runs can be started, finished, or reviewed meanwhile. */
      busyRuns: this.busyRuns(),
      /** Runs whose verify commands run now, in this window. */
      checkingRuns: [...this.verifying.keys()],
      /** Each piece of work in flight, with its live activity. */
      working: [...this.working.values()].map(job => ({ run: job.key || [...job.claims][0], status: job.status, live: job.live })),
      /** A run in another VS Code window that shares this workspace's Squad. */
      remote: Boolean(remote),
      live: this.active?.live,
      metrics: squadMetrics(history ?? []),
      status: this.statusLine() ?? (remote ? `Another window is running: ${remote.status ?? 'a Squad step'}`
        : inFlight ? 'The previous run was interrupted. Send a new message to continue.' : '')
    };
  }

  pendingPlan() {
    const plan = this.read().plan;
    return plan && {
      id: plan.id,
      repos: plan.repos,
      ...(plan.parallel ? { parallel: true } : {}),
      jobs: plan.jobs.map(({ role, brief, profile, kind, repo, model, effort, accountId }) => {
        const commands = this.workerCommands({ role, kind, accountId, repo });
        return {
          role, brief, profile, kind: kind ?? 'api' as AgentKind, ...(repo ? { repo } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}),
          // The CLI a headless task runs, when it is not Claude Code.
          ...(workerCli({ kind, accountId }) === 'codex' ? { cli: 'codex' as const } : {}),
          // The commands a headless Claude Code worker gets, and the configured entries it does not.
          ...(commands ? { commands } : {})
        };
      })
    };
  }

  /** The other window's run when its heartbeat is recent. */
  private remoteRun(inFlight: Thread['inFlight']): InFlight | undefined {
    if (!inFlight || typeof inFlight !== 'object' || inFlight.owner === this.owner || this.active) return undefined;
    return Date.now() - inFlight.beat < staleMs ? inFlight : undefined;
  }

  run(id: unknown): RunRecord | undefined {
    return this.read().runs?.find(run => run.id === id);
  }

  async send(input: unknown, signal?: AbortSignal): Promise<StartedRun> {
    this.requireChatIdle();
    if (typeof input !== 'string' || !input.trim() || input.length > chatPromptLimit) throw new Error('Enter a chat message.');
    if (this.read().plan) throw new Error('Approve or discard the current plan first.');
    const message = input.trim();
    const firstWord = message.split(/\s/, 1)[0];
    const role = roles.find(candidate => firstWord.toLowerCase() === `@${candidate.toLowerCase()}`) ?? 'Lead';
    const prompt = firstWord.startsWith('@') && firstWord.slice(1).toLowerCase() === role.toLowerCase()
      ? message.slice(firstWord.length).trim() : message;
    if (!prompt) throw new Error(`Add a message after @${role}.`);
    const options = this.options();
    const directory = await this.directory();
    const agent = this.agentFor(role, directory);
    if (!agent) throw new Error(`Assign an API profile or Claude Code account to ${role} under Roles, or open its AI terminal from chat.`);
    if (agent.kind === 'claude' && !this.host?.folder()) throw new Error('Open a workspace folder to use a Claude Code account in Squad.');
    const pool = this.poolProfiles(directory, options);
    const mixedPool = pool.some(profile => profile.provider === 'codex') && pool.some(profile => profile.provider !== 'codex');
    // With an account pool every worker role is a CLI worker; the account is chosen per task.
    const workers = new Map(workerRoles.flatMap(worker => {
      const candidate = pool.length ? claudeAgent(pool[0]) : this.agentFor(worker, directory);
      return candidate ? [[worker, candidate] as const] : [];
    }));
    const keepLead = role === 'Lead' && agent.kind === 'claude' && options.leadSessionTurns > 0;

    let history: Pick<SquadChatEntry, 'author' | 'text'>[] = [];
    let recent: Pick<SquadChatEntry, 'author' | 'text'>[] = [];
    let lead: LeadSession | undefined;
    const started = await this.launch(`${role} is responding…`, signal, state => {
      if (state.plan) throw new Error('Approve or discard the current plan first.');
      recent = state.entries
        .filter(entry => entry.author !== 'Squad' && (role === 'Lead' || entry.author === role || entry.to === role))
        .slice(-8)
        .map(entry => ({ author: entry.author, text: shorten(entry.text, 1_500) }));
      const saved = state.lead;
      lead = keepLead && saved && saved.profileId === agent.id && saved.revision === agent.revision && saved.turns < options.leadSessionTurns
        ? saved : undefined;
      // A resumed Lead already holds the conversation; it only needs what happened since its last turn.
      history = lead ? sinceLead(state.entries) : recent;
      const ours = typeof state.inFlight === 'object' && state.inFlight.owner === this.owner;
      if (state.inFlight && !ours) state.entries.push({ author: 'Squad', text: 'The previous run was interrupted.' });
      state.chatId ??= randomUUID();
      state.chatTime ??= Date.now();
      state.chatTitle ??= runTitle(message);
      state.entries.push({ author: 'You', text: message, to: role });
    }, async run => {
      const memory = this.memory.context();
      let repositories: string[] = [];
      if (role === 'Lead' && this.host) {
        repositories = await (this.host.repositories?.().catch(() => []) ?? Promise.resolve([]));
        run.signal.throwIfAborted();
      }
      const code = async () => {
        if (role !== 'Lead' || !this.host?.codeContext) return undefined;
        run.status = 'Lead is reading the code map…';
        this.changed();
        const excerpt = await this.host.codeContext(prompt, run.signal, namedFirst(repositories, [prompt])).catch(() => undefined);
        run.signal.throwIfAborted();
        run.status = 'Lead is responding…';
        this.changed();
        return excerpt;
      };
      const claudeWorkers = Boolean(this.host) && [...workers.values()].some(candidate => candidate.kind === 'claude');
      const allowedCommands = claudeWorkers ? [...this.host!.settings('Implement').allowedCommands] : undefined;
      const multiple = repositories.length > 1;
      // The project's ways of writing tasks, for Lead to pick one by the request.
      const planning = role === 'Lead' ? taskSkills(this.customizations.read().skills) : [];
      const repositoryCommands = claudeWorkers && multiple
        ? Object.fromEntries(Object.entries(this.host!.repositoryCommands?.() ?? {}).filter(([repo]) => repositories.includes(repo)))
        : {};
      const perRepository = Object.keys(repositoryCommands).length > 0;
      const capabilities = [...workers].map(([worker, candidate]) => candidate.kind === 'claude'
        ? candidate.profile.provider === 'codex'
          ? `${worker} (Codex worker: reads the repository, ${worker === 'Review' ? 'reviews the diff' : 'edits files and runs commands in a sandbox without network'} in a git worktree; do not set "model" for it)`
          : `${worker} (Claude Code worker: reads the repository, ${worker === 'Review' ? 'reviews the diff' : 'edits files and runs allowed commands'} in a git worktree)`
        : `${worker} (text API: proposes text only)`);
      const leadSystem = `${roleInstructions.Lead} ${agent.kind === 'api' ? textOnly : 'You may read the repository (read-only) to answer or to make briefs concrete; do not change files. Start from "code" when given, and keep reading short.'} Available worker roles: ${capabilities.join(', ') || 'none'}.${mixedPool ? ' The account pool may give a task to a Codex worker instead: it runs its commands in a sandbox without network access, not against the allowed list, and keeps its own model.' : ''}
Return only a JSON object with a "reply" string and a "tasks" array. Each task has a "role" from the available worker roles and a "brief" string${multiple ? ' and a "repo"' : ''}. Use each role at most once${multiple ? ' per repository' : ''}.${claudeWorkers ? ' To save cost, a task for a Claude Code worker may set "model": "haiku" for simple mechanical work such as renames, small edits, or running tests; "sonnet" for most coding; "opus" only for the hardest tasks. Omit "model" to use the configured default. A task may also set "effort", how much its worker thinks: "low" for simple mechanical work, "medium" for most coding, "high" only for hard problems; omit it to use the configured default. Choose the cheapest model and the lowest effort that can do each task, and write one focused task instead of several that repeat each other\'s reading. When the request is several independent pieces of work that do not need each other\'s changes, set "parallel": true at the top level: each task then gets its own worktree and branch and they work at the same time, so a role may take several tasks; never use it for tasks that build on one another, such as a review of another task.' : ''}${dataNote} Use an empty tasks array for questions, summaries, or when no workers are available. Write briefs that a worker can act on without the chat history. Reply in the user's language. ${options.planApproval === 'auto' ? 'Proposed tasks start as soon as you return them, so propose tasks only when the request asks for a change; keep the reply to a short summary of the plan (at most 80 words).' : 'The user reviews proposed tasks in the xDev Squad panel and approves them with a button, then starts each step there, so keep the reply to a short summary of the plan (at most 80 words) and do not ask the user to reply to start it.'}${multiple ? ' Each Claude Code task runs in one git repository from "repositories": set its "repo" to that entry exactly. A change that spans repositories, such as a backend API and the frontend screen that calls it, gets one Implement task per repository, listed so that dependencies come first. Write file paths relative to the task\'s repository root.' : ''}${allowedCommands?.includes('*') ? ' Claude Code workers may run any shell command.' : allowedCommands ? ` Claude Code workers may only run "allowed_commands"${perRepository ? ' plus, in a repository listed in "repository_commands", the commands listed for it' : ''} and read-only git; do not ask them to run anything else, and do not tell them a command is not allowed.` : ''} When given, "code" is a CodeGraph excerpt of the relevant symbols and call paths: name concrete files and symbols in each brief so workers do not have to search.${keepLead ? ' Later turns of this chat continue this session: they send only the new request, "history" since your last reply, and "memory", "allowed_commands", "repository_commands", or "repositories" when they changed.' : ''}${planning.length ? taskSkillRule : ''}`;
      const standing = {
        memory: memory.length ? memory : undefined, task_skills: planning.length ? planning : undefined, allowed_commands: allowedCommands,
        repository_commands: perRepository ? repositoryCommands : undefined,
        repositories: multiple ? repositories.slice(0, 80) : undefined
      };
      const contextKey = createHash('sha256').update(JSON.stringify(standing)).digest('hex').slice(0, 16);
      const freshContent = async () => {
        const excerpt = await code();
        return { content: JSON.stringify({ history: recent, request: prompt, ...standing, code: excerpt }), code: excerpt };
      };
      const resumedContent = (saved: LeadSession) => JSON.stringify({
        history: history.length ? history : undefined, request: prompt, ...(saved.context === contextKey ? {} : standing)
      });

      if (agent.kind === 'claude') {
        await this.host?.prepare?.();
        const graph = await this.host!.codegraphRoot?.().catch(() => undefined);
        const settings = this.host!.settings(role);
        const call = async (content: string, resume?: string) => this.work({
          executable: await this.host!.executable(agent.profile.provider), profile: agent.profile, cwd: this.host!.folder()!, role,
          mode: role === 'Lead' ? 'plan' : 'ask', prompt: content, resume, persist: keepLead || undefined,
          system: (role === 'Lead' ? leadSystem : `You are ${role} in xDev Squad. Answer the question using the repository. Do not edit files.${dataNote} Reply in the user's language.`) + readOnlyGitNote(agent.profile),
          settings: graph ? { ...settings, codegraph: true } : settings, signal: run.signal, onActivity: this.track(run, role, agent.name)
        }, this.host!.otherFolders?.() ?? []);
        let stdout: string | undefined;
        let excerpt: string | undefined;
        let resumed = lead;
        if (resumed) {
          try {
            run.status = `Lead is responding (session turn ${resumed.turns + 1} of ${options.leadSessionTurns})…`;
            this.changed();
            stdout = await call(resumedContent(resumed), resumed.sessionId);
          } catch {
            // The session may be gone, for example after a cleanup; start a fresh one with the full context.
            run.signal.throwIfAborted();
            resumed = undefined;
          }
        }
        if (stdout === undefined) {
          const fresh = await freshContent();
          excerpt = fresh.code;
          stdout = await call(fresh.content);
        }
        run.signal.throwIfAborted();
        if (role === 'Lead') {
          const report = parsePlanOutput(stdout);
          const plan = parsePlan(JSON.stringify(report), workers, repositories);
          const next: LeadSession | undefined = keepLead && report.sessionId ? {
            sessionId: report.sessionId, profileId: agent.id, revision: agent.revision, turns: (resumed?.turns ?? 0) + 1, context: contextKey,
            ...(report.tokens ? { tokens: report.tokens } : {})
          } : undefined;
          const leadTokens = report.usedTokens ?? tokensUsed(report.tokens, resumed && resumed.sessionId === report.sessionId ? resumed.tokens : 0);
          const assigned = plan?.jobs.length && pool.length ? await this.assignPool(plan.jobs, pool, options) : undefined;
          if (plan && assigned) plan.jobs = assigned.jobs;
          await this.recordPlan(role, agent, prompt, plan, report.reply, run, report.costUsd,
            { repos: multiple ? repositories : undefined, code: excerpt, lead: next, keepLead, cursor: assigned?.cursor, tokens: leadTokens });
        } else {
          const result = parseWorkerOutput(stdout);
          await this.memory.add(result.memory, role);
          await this.write(state => state.entries.push(this.reply(role, agent, workerText(result), result.costUsd, result.usedTokens ?? result.tokens)), run);
        }
        return;
      }

      const fresh = await freshContent();
      const answer = await chat(agent.account, [
        { role: 'system', content: role === 'Lead' ? leadSystem : `You are ${role}. ${roleInstructions[role]} ${textOnly} Reply in the user's language.` },
        { role: 'user', content: fresh.content }
      ], { signal: run.signal });
      run.signal.throwIfAborted();
      if (role === 'Lead') {
        const plan = parsePlan(answer, workers, repositories);
        const assigned = plan?.jobs.length && pool.length ? await this.assignPool(plan.jobs, pool, options) : undefined;
        if (plan && assigned) plan.jobs = assigned.jobs;
        await this.recordPlan(role, agent, prompt, plan, answer, run, 0, { repos: multiple ? repositories : undefined, code: fresh.code, cursor: assigned?.cursor });
      } else await this.write(state => state.entries.push(this.reply(role, agent, answer)), run);
    });
    if (role !== 'Lead' || options.planApproval !== 'auto') return started;
    const stops = this.stops;
    return { finished: started.finished.then(entries => this.autoStart(entries, options, stops)) };
  }

  /**
   * With automatic plan approval, approves the plan Lead just proposed and runs its first step. Later steps
   * follow the approver: with "ai", each passing review starts the next one. Anything that needs a choice,
   * such as a repository, leaves the plan or the run waiting in the panel.
   */
  private async autoStart(entries: SquadChatEntry[], options: SquadOptions, stops: number): Promise<SquadChatEntry[]> {
    const plan = this.read().plan;
    if (!plan || this.stops !== stops) return entries;
    try {
      const begun = Date.now();
      const approved = await this.approve(plan.id, undefined, options.approver, undefined, { from: 'vscode', auto: true });
      const prepared = await approved.finished;
      const records = (this.read().runs ?? []).filter(candidate => candidate.status === 'active' && candidate.request === plan.prompt && candidate.time >= begun);
      if (!records.length || this.stops !== stops) return [...entries, ...prepared];
      // One run starts its first step. The runs of a parallel plan start together, as many as may work now.
      return [...entries, ...prepared, ...await this.startRuns(records.slice(0, plan.parallel ? records.length : 1).map(record => record.id))];
    } catch (error) {
      const text = `Automatic start paused: ${error instanceof Error ? error.message : 'unknown error'} Continue in the panel.`;
      await this.write(state => state.entries.push({ author: 'Squad', text })).catch(() => undefined);
      return [...entries, { author: 'Squad', text }];
    }
  }

  /**
   * Starts the current step of each run, as many as may work now beside the runs already working, and resolves
   * with what the steps said once all of them have ended. Runs that find no free place stay ready in the panel.
   */
  async startRuns(ids: readonly string[], signal?: AbortSignal): Promise<SquadChatEntry[]> {
    const free = this.options().maxParallel - [...this.working.keys()].filter(Boolean).length;
    const steps: StartedRun[] = [];
    let refused: unknown;
    for (const id of ids.slice(0, Math.max(1, free))) {
      try {
        steps.push(await this.runStep(id, undefined, signal));
      } catch (error) {
        refused = error;
        break;
      }
    }
    if (!steps.length && refused) throw refused;
    return (await Promise.all(steps.map(step => step.finished))).flat();
  }

  /** Worker roles and the account each would use, for a lead that plans outside Squad. */
  async roster(): Promise<{ role: Role; account?: string; kind?: AgentKind }[]> {
    const directory = await this.directory();
    return roles.map(role => {
      const agent = this.agentFor(role, directory);
      return { role, ...(agent ? { account: agent.name, kind: agent.kind } : {}) };
    });
  }

  /**
   * The repositories of a run whose service runs with no stop that may run: it was started before the stop was kept,
   * and its entry is not agreed to on this computer. An untrusted workspace leaves every service running, as before.
   */
  async servicesThatCannotStop(id: unknown, given?: ServicesConfig): Promise<string[]> {
    const record = this.run(id);
    const open = (record?.services ?? []).filter(item => item.started && !item.stopped && item.stop === undefined);
    if (!record || !open.length || !this.host?.services) return [];
    const config = given ?? await this.host.services();
    if (!config.trusted) return [];
    const left: string[] = [];
    for (const item of open) {
      const read = await this.serviceFor(record.id, item.repo, config);
      if (read.service && !mayRun(read.agreement)) left.push(item.repo);
    }
    return left;
  }

  /**
   * Removes a run with its worktrees. A service of it that nothing may stop (servicesThatCannotStop) refuses the
   * removal, unless the person chose to leave it running: `leaveServices` holds the repositories whose service the
   * question named. One that cannot be stopped now and was not named still refuses it, as the answer may have waited.
   * The choice goes to the chat and the audit log. A step still in a terminal with the knowledge repository is compared
   * as at Finish run (`removeChecked`), and the chat says when it changed or could not be checked.
   */
  async removeRun(id: unknown, options: { leaveServices?: readonly string[] } = {}): Promise<void> {
    this.requireRunIdle(id);
    this.requireNotChecking(String(id), 'Remove the run');
    const record = this.run(id);
    if (!record) throw new Error('This run is no longer available.');
    // One read: which services cannot be stopped, and the stop of the others.
    const config = record.trees?.length && record.services?.some(item => item.started && !item.stopped) ? await this.host?.services?.() : undefined;
    const left = config ? await this.servicesThatCannotStop(record.id, config) : [];
    const unnamed = left.filter(repo => !options.leaveServices?.includes(repo));
    if (unnamed.length) throw new Error(cannotStopText(unnamed.map(repoName)));
    if (record.trees?.length) {
      if (!this.host) throw new Error('Claude Code workers are not available here.');
      if (!left.length) await this.stopServices(record.id, undefined, undefined, config);
      else {
        // The others get their stop; the ones left running are said once, below.
        const others = (record.services ?? []).filter(item => item.started && !item.stopped && !left.includes(item.repo)).map(item => item.repo);
        for (const repo of new Set(others)) await this.stopServices(record.id, undefined, repo, config);
      }
      for (const tree of record.trees) await this.host.worktrees.remove(tree);
      await this.host.forgetSessions?.(record.trees.map(tree => tree.path), record.sessions).catch(() => undefined);
    }
    const branch = record.trees?.[0]?.branch;
    // A step still in a terminal with the knowledge repository is compared as at Finish run; the chat says what was seen.
    await removeChecked(this, record.id, (state, lines) => {
      state.runs = (state.runs ?? []).filter(candidate => candidate.id !== id);
      state.entries.push({ author: 'Squad', text: branch ? `Removed the worktree${(record.trees?.length ?? 0) > 1 ? 's' : ''} and branch ${branch}.` : 'Removed the run.' });
      for (const line of lines) state.entries.push({ author: 'Squad', text: line });
      if (left.length) {
        state.entries.push({ author: 'Squad', text: `As you chose, the service of ${left.map(repoName).join(', ')} was left running: its commands are not agreed to on this computer, so xDev AI could not stop it. Stop it yourself; no run keeps it any more.` });
      }
    });
    if (left.length) this.host?.audit?.('services_left_running', true, { runId: record.id, repos: left });
  }

  /** Removes a run whose work is merged or pushed, with its worktrees, local branches, and worker transcripts. @internal */
  async disposeRun(stale: RunRecord, reason = 'to make room for a new run'): Promise<void> {
    // The caller may hold an old copy; the run may have been reopened or started meanwhile.
    const record = this.run(stale.id);
    if (!record || !disposableRun(record) || this.busyRun(record.id) || this.verifying.has(record.id)) return;
    // A service that nothing may stop keeps its run in place: clean-up never chooses to leave it running. Nor does a
    // setting that cannot be read.
    let config: ServicesConfig | undefined;
    if (record.services?.some(item => item.started && !item.stopped)) {
      try {
        config = await this.host?.services?.();
      } catch {
        return;
      }
      if (config && (await this.servicesThatCannotStop(record.id, config)).length) return;
    }
    await this.stopServices(record.id, undefined, undefined, config).catch(() => undefined);
    for (const tree of record.trees ?? []) await this.host?.worktrees.remove(tree).catch(() => undefined);
    if (record.trees?.length) await this.host?.forgetSessions?.(record.trees.map(tree => tree.path), record.sessions).catch(() => undefined);
    await this.write(state => {
      if (!state.runs?.some(candidate => candidate.id === record.id)) return;
      state.runs = state.runs.filter(candidate => candidate.id !== record.id);
      const branch = record.trees?.[0]?.branch;
      state.entries.push({ author: 'Squad', text: `Cleaned up the run “${runName(record)}”${branch ? ` (${branch})` : ''} ${reason}; its work is merged or pushed.` });
    });
  }

  /** Removes one run whose work is merged or pushed, at the user's request. */
  async cleanRun(id: unknown): Promise<void> {
    this.requireRunIdle(id);
    this.requireNotChecking(String(id), 'Clean up the run');
    const record = this.run(id);
    if (!record) return;
    if (!disposableRun(record)) throw new Error('This run has work that is not merged or pushed. Use Remove on its card instead.');
    const left = await this.servicesThatCannotStop(record.id);
    if (left.length) throw new Error(cannotStopText(left.map(repoName)));
    await this.disposeRun(record, 'from Project storage');
  }

  /** Runs that `pruneRuns` would remove now: merged or pushed, and settled more than `days` ago. */
  staleRuns(days: number, now = Date.now()): RunRecord[] {
    if (!(days > 0)) return [];
    return (this.read().runs ?? []).filter(record => record.trees?.length && disposableRun(record) && now - settledAt(record) > days * 86_400_000);
  }

  /** Removes stale runs (see `staleRuns`). Does nothing while a run is in progress in any window. */
  async pruneRuns(days: number, now = Date.now()): Promise<number> {
    if (this.active || this.remoteRun(this.read().inFlight)) return 0;
    const stale = this.staleRuns(days, now);
    for (const record of stale) await this.disposeRun(record, `after ${days} day${days === 1 ? '' : 's'}`);
    return stale.length;
  }

  /** Stops the work on one run, or everything in flight when no run is named. */
  cancel(id?: unknown): void {
    // The checks of a run are work on it too, though no step: a command that will not end is stopped here.
    for (const [runId, checks] of this.verifying) if (id === undefined || runId === id) checks.controller?.abort();
    const jobs = [...this.working.values()].filter(job => id === undefined || job.key === id || job.claims.has(String(id)));
    if (!jobs.length) return;
    // An automatic start gives up only when the chat request itself, or everything, is stopped.
    if (id === undefined || jobs.some(job => !job.key)) this.stops++;
    for (const job of jobs) {
      job.status = 'Stopping…';
      job.controller.abort();
    }
    this.changed();
  }

  /** Runs with a step working in this window. */
  busyRuns(): string[] {
    return [...new Set([...this.working.values()].flatMap(job => [...job.claims, ...(job.key ? [job.key] : [])]))];
  }

  /** True while a step of this run works, here. */
  busyRun(id: unknown): boolean {
    return typeof id === 'string' && this.busyRuns().includes(id);
  }

  private statusLine(): string | undefined {
    const jobs = [...this.working.values()];
    return jobs.length > 1 ? `${jobs.length} are working: ${jobs.map(job => job.status.replace(/…$/, '')).join(' · ')}` : jobs[0]?.status;
  }

  private requireLocal(): void {
    if (this.remoteRun(this.read().inFlight)) throw new Error('Another VS Code window is running a Squad step for this workspace. Wait for it to finish.');
  }

  /** Nothing at all is in flight: for changes to the chat sessions or the workflow. @internal */
  requireIdle(): void {
    if (this.active) throw new Error('Wait for the current run or stop it first.');
    this.requireLocal();
  }

  /** No chat request, plan approval, or draft is in flight. Steps of runs may be working. @internal */
  requireChatIdle(): void {
    if (this.working.has('')) throw new Error('Wait for the current run or stop it first.');
    this.requireLocal();
  }

  /** No step of this run is working. Other runs may be. @internal */
  requireRunIdle(id: unknown): void {
    if (this.busyRun(id)) throw new Error('Wait for the current run or stop it first.');
    this.requireLocal();
  }

  /** A step of this run may start: the run is idle and fewer runs than the limit are working. @internal */
  requireFree(id: string): void {
    this.requireRunIdle(id);
    const limit = this.options().maxParallel;
    const steps = [...this.working.keys()].filter(Boolean).length;
    if (steps >= limit) {
      throw new Error(limit === 1 ? 'Wait for the current run or stop it first.'
        : `${steps} runs are working, which is the most allowed at once (xdevAi.squad.maxParallelRuns). Wait for one to finish.`);
    }
  }

  /** @internal */ async directory(): Promise<{ accounts: Account[]; terminals: TerminalProfile[] }> {
    const [{ accounts }, terminals] = await Promise.all([
      this.accounts.read(),
      this.host ? this.host.profiles().then(list => list.filter(profile => workerProviders.includes(profile.provider))) : Promise.resolve([])
    ]);
    return { accounts, terminals };
  }

  /** @internal */ agentFor(role: Role, { accounts, terminals }: { accounts: Account[]; terminals: TerminalProfile[] }): Agent | undefined {
    const seat = this.squad.seat(role).account;
    const account = accounts.find(candidate => `api:${candidate.id}` === seat);
    if (account) return { kind: 'api', id: account.id, name: account.name, revision: account.revision, account };
    const profile = terminals.find(candidate => terminalProfileId(candidate) === seat);
    return profile && { kind: 'claude', id: terminalProfileId(profile), name: profile.name, revision: profile.configDir, profile };
  }

  /** @internal */ verify(job: Job, directory: { accounts: Account[]; terminals: TerminalProfile[] }): Agent {
    if (job.pooled) {
      const profile = directory.terminals.find(candidate => terminalProfileId(candidate) === job.accountId);
      if (!profile || profile.configDir !== job.revision) {
        throw new Error(`The account ${job.profile} for ${job.role} is no longer available. Discard the plan if it is still pending, then ask Lead for a fresh plan.`);
      }
      return claudeAgent(profile);
    }
    const agent = this.agentFor(job.role, directory);
    if (agent?.id !== job.accountId || agent.revision !== job.revision || agent.kind !== (job.kind ?? 'api')) {
      throw new Error(`The profile for ${job.role} changed. Discard the plan if it is still pending, then ask Lead for a fresh plan.`);
    }
    return agent;
  }

  /** @internal */ reply(role: Role, agent: Agent, answer: string, cost = 0, tokens = 0): SquadChatEntry {
    const label = agent.kind === 'claude' ? `${agent.name} · ${terminalProviders[agent.profile.provider].name}` : agent.name;
    const price = formatCost(cost) || formatTokens(tokens);
    return { author: role, profile: price ? `${label} · ${price}` : label, text: shorten(answer, responseLimit) };
  }

  /** Feeds a worker's tool calls into the live activity shown while it runs. */
  /**
   * Starts a Claude Code worker. It reads its working directory, `readDirs` and the shared artifacts, and it
   * gets the folder of every account so its rules can deny them: a worker must not reach another account's sign-in.
   *
   * The knowledge repository is the folder a person was told workers change nothing in. A Claude Code worker gets
   * it only when rules can keep the worker from changing it (`cannotClose`); otherwise the worker does not get the
   * folder under any name, is told nothing about it, and the person reads why, once. The other folders are passed
   * on as they always were, with the same rules wherever a rule can express them.
   *
   * Rules do not bind a program that an allowed command starts, so the knowledge repository is also looked at
   * before and after the run, also when the run fails, for every caller: a run step's notice goes to `notices`, and
   * Lead's, a question's, an AI review's and a workflow stage's go to the chat. When the two looks differ, one notice
   * says so; when git cannot describe the folder after the run, one says it could not be checked. Nothing is failed and
   * nothing is put back. The notice names the run during which the change was seen, not who made it: steps of other runs
   * work at the same time, and so does the user. A Claude Code worker that edits files (Implement and Tests at work)
   * runs commands that can start programs, so it does not get a folder git cannot describe before the run, and the
   * person reads why, once. A worker that only reads (Lead, Review, a question, a gate, a stage) runs only read tools
   * and git's read commands, and a Codex worker runs in a sandbox that also holds what its commands start, so they still
   * get the folder then, and nothing is compared. `given.folder` is set to the knowledge repository the worker was
   * given, or to undefined, for a run step to keep with the session.
   * @internal
   */
  async work(request: WorkerRequest, readDirs: readonly string[] = [], notices?: string[], given?: { folder?: string }): Promise<string> {
    const listed = await this.host!.profiles().catch(() => undefined);
    const codex = request.profile.provider === 'codex';
    // Claude Code reads only its working directory. For Codex the list is what keeps it out of the other accounts.
    if (!listed && codex) throw new Error('The accounts could not be listed, so a Codex worker cannot be kept out of their folders. Try again.');
    const accounts = (listed ?? []).map(profile => profile.configDir).filter(Boolean);
    // The team's documents: every worker may read them, and is told where they are and where to start.
    const found = await this.host!.knowledge?.().catch(() => undefined);
    const knowledge = found && existsSync(found.root) ? found : undefined;
    const editsIn = editsFiles(request.role, request.mode) ? request.cwd : undefined;
    // Codex takes no rules: its sandbox decides where its commands write. A worker that only reads and works in the
    // folder itself gets no rule for it either, and has no tool that edits.
    const closed = !knowledge || codex || (!editsIn && sameFolder(knowledge.root, request.cwd)) ? undefined : cannotClose(knowledge.root, editsIn);
    const look = async (root: string) => this.host!.fingerprint ? this.host!.fingerprint(root) : undefined;
    const before = knowledge && !closed ? await look(knowledge.root).catch(() => undefined) : undefined;
    const open = closed ?? (knowledge && editsIn && !codex && before === undefined ? 'unchecked' : undefined);
    const told = open ? undefined : knowledge;
    if (given) given.folder = told?.root;
    if (knowledge && open && !this.withheld.has(`${open}:${knowledge.root}`)) {
      this.withheld.add(`${open}:${knowledge.root}`);
      await this.write(state => { state.entries.push({ author: 'Squad', text: knowledgeWithheld[open] }); }).catch(() => undefined);
    }
    const dirs = [...new Set([...readDirs, ...(told ? [told.root] : []), ...(this.artifacts ? [this.artifacts.dir] : [])])]
      .filter(dir => dir && dir !== request.cwd && existsSync(dir) && !(open && knowledge && sameFolder(dir, knowledge.root)));
    const system = told ? `${request.system}\n\n${told.context}` : request.system;
    try {
      return await this.host!.run({ ...request, system, ...(dirs.length ? { readDirs: dirs } : {}), ...(accounts.length ? { accounts } : {}) });
    } finally {
      if (told && before !== undefined) {
        const after = await look(told.root).catch(() => undefined);
        const notice = after === undefined ? knowledgeUnchecked(told.root) : after !== before ? knowledgeChanged(told.root) : undefined;
        if (notice && notices) notices.push(notice);
        else if (notice) await this.write(state => { state.entries.push({ author: 'Squad', text: notice }); }).catch(() => undefined);
      }
    }
  }

  /** @internal */ track(run: ActiveRun, role: Role, profile: string): (activity: WorkerActivity) => void {
    run.live = { role, profile, since: Date.now(), items: [], reads: 0, edits: 0, commands: 0 };
    run.log = [];
    run.logged = 0;
    const live = run.live;
    return activity => {
      if (run.live !== live) return;
      live.items = [...live.items, { kind: activity.kind, text: activity.text, time: Date.now() }].slice(-liveItems);
      run.logged = (run.logged ?? 0) + 1;
      run.log = [...(run.log ?? []), { n: run.logged, kind: activity.kind, text: activity.text, time: Date.now() }].slice(-stepLogLimit);
      if (activity.kind === 'read' || activity.kind === 'search') live.reads++;
      else if (activity.kind === 'edit') live.edits++;
      else if (activity.kind === 'run') live.commands++;
      else if (activity.kind === 'denied' || activity.kind === 'failed') live.problems = (live.problems ?? 0) + 1;
      if (activity.kind === 'denied') live.denied = (live.denied ?? 0) + 1;
      if (activity.shell) live.shellCrashed = (live.shellCrashed ?? 0) + 1;
      this.notifySoon();
    };
  }

  private notifySoon(): void {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined;
      this.changed();
    }, 250);
  }

  /** @internal */ options(): SquadOptions {
    const configured = this.host?.options?.() ?? {};
    const options = { ...defaultSquadOptions, ...configured };
    return {
      ...options,
      leadSessionTurns: Math.max(0, Math.min(100, Math.floor(Number(options.leadSessionTurns) || 0))),
      planApproval: options.planApproval === 'auto' ? 'auto' : 'manual',
      approver: approvers.find(candidate => candidate === options.approver) ?? 'human',
      accountPool: poolModes.find(candidate => candidate === options.accountPool) ?? 'role',
      poolAccounts: Array.isArray(options.poolAccounts) ? options.poolAccounts.filter(item => typeof item === 'string') : [],
      onLimit: options.onLimit === 'switch' ? 'switch' : 'stop',
      maxParallel: Math.max(1, Math.min(parallelLimit, Math.floor(Number(options.maxParallel) || 1)))
    };
  }

  /** Starts an empty chat session; the current one is kept in the session list. */
  async newChat(): Promise<void> {
    this.requireIdle();
    await this.write(state => {
      if (state.plan) throw new Error('Approve or discard the current plan first.');
      archiveChat(state);
      Object.assign(state, { entries: [], chatId: randomUUID(), chatTitle: undefined, chatTime: Date.now(), lead: undefined });
    });
  }

  /** Shows another chat session, with its own Lead session. */
  async openChat(id: unknown): Promise<void> {
    this.requireIdle();
    await this.write(state => {
      if (id === state.chatId) return;
      if (state.plan) throw new Error('Approve or discard the current plan first.');
      const target = state.chats?.find(chat => chat.id === id);
      if (!target) throw new Error('This chat is no longer available.');
      state.chats = state.chats!.filter(chat => chat !== target);
      archiveChat(state);
      Object.assign(state, { entries: target.entries, chatId: target.id, chatTitle: target.title, chatTime: target.time, lead: target.lead });
    });
  }

  /** Deletes a chat session. Deleting the one shown opens the most recent other one. Runs are kept. */
  async deleteChat(id: unknown): Promise<void> {
    this.requireIdle();
    await this.write(state => {
      if (typeof id !== 'string' || !id) throw new Error('Choose a chat to delete.');
      if (id !== state.chatId) {
        if (!state.chats?.some(chat => chat.id === id)) throw new Error('This chat is no longer available.');
        state.chats = state.chats.filter(chat => chat.id !== id);
        return;
      }
      if (state.plan) throw new Error('Approve or discard the current plan first.');
      const [next, ...rest] = state.chats ?? [];
      state.chats = rest;
      Object.assign(state, next
        ? { entries: next.entries, chatId: next.id, chatTitle: next.title, chatTime: next.time, lead: next.lead }
        : { entries: [], chatId: randomUUID(), chatTitle: undefined, chatTime: Date.now(), lead: undefined });
    });
  }

  /** @internal */ read(): Thread {
    const state = this.storage.get<Thread>(storageKey) ?? { entries: [] };
    // Checks that are saved as running and do not run here were left by a window that was closed or reloaded, or
    // could not save their end. They never finished, so they decided nothing: neither the flag nor what they had is read,
    // and the next write saves the run without them.
    const left = (run: RunRecord) => Boolean(run.verify?.running) && !this.verifying.has(run.id);
    if (!state.runs?.some(run => left(run) || (!run.trees && (run as LegacyRun).path))) return state;
    return {
      ...state,
      runs: state.runs.map(saved => {
        const run = normalizeRun(saved);
        if (!left(run)) return run;
        const { verify: _left, ...rest } = run;
        return rest;
      })
    };
  }

  /** Resolves when the writes started so far have ended, saved or not. @internal */
  settled(): Promise<void> {
    return this.writes;
  }

  /** @internal */ write(update: (state: Thread) => void, run?: ActiveRun): Promise<void> {
    const pending = this.writes.then(async () => {
      const state = structuredClone(this.read());
      const count = state.entries.length;
      update(state);
      const entries = state.entries.slice(count);
      state.entries = state.entries.slice(-60);
      await this.storage.update(storageKey, state);
      run?.entries.push(...entries);
      this.changed();
    });
    this.writes = pending.catch(() => undefined);
    return pending;
  }

  /** @internal */ async launch(
    status: string, externalSignal: AbortSignal | undefined, setup: (state: Thread) => void,
    task: (run: ActiveRun) => Promise<void>,
    /** The run whose step this is, or '' for a chat request. */
    key = ''
  ): Promise<StartedRun> {
    if (key) this.requireFree(key);
    else this.requireChatIdle();
    externalSignal?.throwIfAborted();
    const controller = new AbortController();
    const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
    const run: ActiveRun = { key, claims: new Set(key ? [key] : []), controller, signal, status, entries: [] };
    this.working.set(key, run);
    try {
      await this.write(state => {
        run.signal.throwIfAborted();
        if (this.remoteRun(state.inFlight)) throw new Error('Another VS Code window is running a Squad step for this workspace. Wait for it to finish.');
        setup(state);
        state.inFlight = { owner: this.owner, beat: Date.now(), status: this.statusLine() ?? status };
      });
    } catch (error) {
      if (this.working.get(key) === run) this.working.delete(key);
      if (!this.working.size) {
        // Work that ended meanwhile may have kept the marker for this start; nothing is in flight now.
        clearInterval(this.heartbeat);
        this.heartbeat = undefined;
        void this.write(state => {
          if (!this.working.size && typeof state.inFlight === 'object' && state.inFlight.owner === this.owner) state.inFlight = undefined;
        }).catch(() => undefined);
      }
      throw error;
    }
    // Other windows share this state; the heartbeat tells them the work is still alive.
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        const line = this.statusLine();
        if (line === undefined) return;
        void this.write(state => {
          if (typeof state.inFlight === 'object' && state.inFlight.owner === this.owner) state.inFlight = { owner: this.owner, beat: Date.now(), status: line };
        }).catch(() => undefined);
      }, heartbeatMs);
      this.heartbeat.unref?.();
    }
    return { finished: this.complete(run, task) };
  }

  private async complete(run: ActiveRun, task: (run: ActiveRun) => Promise<void>): Promise<SquadChatEntry[]> {
    let notice: string | undefined;
    try {
      run.signal.throwIfAborted();
      await task(run);
    } catch (error) {
      notice = run.signal.aborted ? 'Run stopped.' : error instanceof Error ? error.message : 'The run failed.';
    } finally {
      const others = () => [...this.working.values()].filter(job => job !== run);
      try {
        await this.write(state => {
          // Other work in this window keeps the marker; only this work's own steps are closed.
          const rest = others();
          state.inFlight = rest.length ? { owner: this.owner, beat: Date.now(), status: rest.map(job => job.status).join(' · ') } : undefined;
          for (const saved of state.runs ?? []) {
            if (rest.some(job => job.claims.has(saved.id))) continue;
            if (!run.claims.has(saved.id) && rest.length) continue;
            for (const step of saved.steps ?? []) if (step.status === 'running') Object.assign(step, { status: 'failed', ended: Date.now() });
          }
          if (notice) state.entries.push({ author: 'Squad', ...(run.key ? { run: run.key } : {}), text: notice });
        }, run);
      } catch {
        // The persisted in-flight marker allows the chat to report an interrupted run.
        run.entries.push({ author: 'Squad', text: notice ?? 'Could not save the final run status.' });
      } finally {
        if (this.working.get(run.key) === run) this.working.delete(run.key);
        if (!this.working.size) {
          clearInterval(this.heartbeat);
          this.heartbeat = undefined;
        }
        this.changed();
      }
    }
    return run.entries;
  }

  // Plans: squad-plan.ts.
  setupOf(planId: string, start?: boolean): PreflightFinding[] | 'running' | undefined { return setupOf(this, planId, start); }
  watchSetup(): void { return watchSetup(this); }
  forgetSetup(): void { return forgetSetup(this); }
  /** @internal */ untilStopped<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> { return untilStopped(this, work, signal); }
  setupFor(planId: string, waitMs: number): Promise<PreflightFinding[] | 'running' | undefined> { return setupFor(this, planId, waitMs); }
  /** @internal */ startSetup(plan: Pick<Plan, 'id'>, jobs: readonly Job[]): Promise<PreflightFinding[]> { return startSetup(this, plan, jobs); }
  /** @internal */ checkJobs(jobs: readonly Job[], entry: { probe?: Promise<boolean> }, running?: Promise<boolean>): Promise<PreflightFinding[]> { return checkJobs(this, jobs, entry, running); }
  /** @internal */ holderState(): HolderState | undefined { return holderState(this); }
  checkSetup(signal?: AbortSignal): Promise<{ repositories: string[]; findings: PreflightFinding[] }> { return checkSetup(this, signal); }
  /** @internal */ poolCandidates(directory: { terminals: TerminalProfile[] }, options: SquadOptions, provider?: TerminalProvider): TerminalProfile[] { return poolCandidates(this, directory, options, provider); }
  /** @internal */ poolProfiles(directory: { terminals: TerminalProfile[] }, options: SquadOptions): TerminalProfile[] { return poolProfiles(this, directory, options); }
  /** @internal */ assignPool(jobs: Job[], pool: TerminalProfile[], options: SquadOptions): Promise<{ jobs: Job[]; cursor?: number }> { return assignPool(this, jobs, pool, options); }
  /** @internal */ recordPlan(role: Role, agent: Agent, prompt: string, plan: ReturnType<typeof parsePlan>, fallback: string, run: ActiveRun, cost?: number, planned?: { repos?: string[]; code?: string; lead?: LeadSession; keepLead?: boolean; cursor?: number; tokens?: number }): Promise<void> { return recordPlan(this, role, agent, prompt, plan, fallback, run, cost, planned); }
  submitPlan(input: unknown, lead?: string): Promise<NonNullable<ReturnType<SquadChat['pendingPlan']>>> { return submitPlan(this, input, lead); }
  approve(id: unknown, signal?: AbortSignal, approverInput?: unknown, repoInput?: unknown, origin?: GateOrigin): Promise<StartedRun> { return approve(this, id, signal, approverInput, repoInput, origin); }
  discard(id: unknown): Promise<void> { return discard(this, id); }
  /** @internal */ requirePlan(id: unknown): Plan { return requirePlan(this, id); }

  // Runs, their steps, workers, services, and checks: squad-run.ts.
  /** @internal */ successor(failed: CliAgent, tried: ReadonlySet<string>): Promise<CliAgent | undefined> { return successor(this, failed, tried); }
  transcript(id: unknown, sessionInput?: unknown): Promise<{ session: RunSession; items: TranscriptItem[] }> { return transcript(this, id, sessionInput); }
  stepActivity(id: unknown, stepInput?: unknown): Promise<StepActivity> { return stepActivity(this, id, stepInput); }
  treeFor(record: RunRecord, step: Pick<Job, 'repo'>): RunTree | undefined { return treeFor(this, record, step); }
  workerCommands(job: { role: Role; kind?: AgentKind; accountId: string; repo?: string }): { allowed: string[]; dropped: DroppedCommand[] } | undefined { return workerCommands(this, job); }
  verifyRun(id: unknown): Promise<VerifyCheck[]> { return verifyRun(this, id); }
  currentStep(record: RunRecord): number { return currentStep(this, record); }
  /** @internal */ activeRun(id: unknown): { record: RunRecord; index: number; step: RunStep } { return activeRun(this, id); }
  /** @internal */ requireNotInTerminal(step: RunStep): void { return requireNotInTerminal(this, step); }
  /** @internal */ requireNotChecking(id: string, then?: string): void { return requireNotChecking(this, id, then); }
  /** @internal */ stepContext(record: RunRecord, index: number) { return stepContext(this, record, index); }
  /** @internal */ briefFrom(input: unknown, fallback: string): string { return briefFrom(this, input, fallback); }
  /** @internal */ setupTree(id: string, tree: RunTree, run: ActiveRun): Promise<void> { return setupTree(this, id, tree, run); }
  /** @internal */ saveService(id: string, item: RunService, run?: ActiveRun, text?: string): Promise<void> { return saveService(this, id, item, run, text); }
  /** @internal */ noteProblem(id: string, repo: string, problem: string, run?: ActiveRun, text?: string): Promise<void> { return noteProblem(this, id, repo, problem, run, text); }
  /** @internal */ serviceFor(id: string, repo: string, config?: ServicesConfig): Promise<ServiceRead & { trusted: boolean; key?: string; agreement?: AgreementState }> { return serviceFor(this, id, repo, config); }
  /** @internal */ startService(id: string, tree: Pick<RunTree, 'target' | 'path'>, run?: ActiveRun, signal?: AbortSignal): Promise<Record<string, string>> { return startService(this, id, tree, run, signal); }
  /** @internal */ serviceForChecks(id: string, repo: string, cwd: string, signal: AbortSignal): Promise<{ env: Record<string, string>; failed?: VerifyCheck; release(): Promise<void> }> { return serviceForChecks(this, id, repo, cwd, signal); }
  /** @internal */ checksFor(repo: string, planned: readonly string[], id?: string): Promise<{ commands: readonly string[]; failed?: VerifyCheck }> { return checksFor(this, repo, planned, id); }
  /** @internal */ stopServices(id: string, run?: ActiveRun, only?: string, given?: ServicesConfig): Promise<void> { return stopServices(this, id, run, only, given); }
  /** @internal */ updateRun(id: string, change: (record: RunRecord, state: Thread) => void, run?: ActiveRun): Promise<void> { return updateRun(this, id, change, run); }
  runStep(id: unknown, briefInput?: unknown, signal?: AbortSignal, answerInput?: unknown): Promise<StartedRun> { return runStep(this, id, briefInput, signal, answerInput); }
  /** @internal */ executeStep(id: string, index: number, brief: string, agent: Agent, run: ActiveRun): Promise<StepStatus> { return executeStep(this, id, index, brief, agent, run); }
  /** @internal */ gateStep(id: string, index: number, run: ActiveRun): Promise<GateVerdict | undefined> { return gateStep(this, id, index, run); }
  startTerminalStep(id: unknown, briefInput?: unknown, cmdScript = false) { return startTerminalStep(this, id, briefInput, cmdScript); }
  resumeKnowledge(id: unknown, sessionId: unknown, cwd: string, cmdScript = false) { return resumeKnowledge(this, id, sessionId, cwd, cmdScript); }
  completeStep(id: unknown, summaryInput?: unknown): Promise<void> { return completeStep(this, id, summaryInput); }
  skipStep(id: unknown): Promise<void> { return skipStep(this, id); }
  finish(id: unknown): Promise<void> { return finish(this, id); }
  /** @internal */ afterStep(id: string, run?: ActiveRun): Promise<void> { return afterStep(this, id, run); }
  commitMessage(record: RunRecord, tree: Pick<RunTree, 'target'>): string { return commitMessage(this, record, tree); }
  /** @internal */ closeRun(id: string, status: 'done' | 'stopped', run?: ActiveRun): Promise<void> { return closeRun(this, id, status, run); }

  // A finished run's changes, combining, merging, pushing, and deploying: squad-merge.ts.
  combinable(id: unknown): RunRecord[] { return combinable(this, id); }
  combine(input: unknown, signal?: AbortSignal): Promise<StartedRun> { return combine(this, input, signal); }
  resolveConflicts(id: unknown, sourceInput?: unknown, accountInput?: unknown): Promise<RunRecord> { return resolveConflicts(this, id, sourceInput, accountInput); }
  /** @internal */ wholeMerged(record: RunRecord, source: string): Promise<boolean> { return wholeMerged(this, record, source); }
  /** @internal */ recordResolved(saved: RunRecord, state: Thread, index: number, files: readonly string[], whole: boolean): void { return recordResolved(this, saved, state, index, files, whole); }
  /** @internal */ worktreeRun(id: unknown): RunRecord & { trees: RunTree[] } { return worktreeRun(this, id); }
  runTree(id: unknown, repo?: unknown): { record: RunRecord & { trees: RunTree[] }; tree: RunTree } { return runTree(this, id, repo); }
  changes(id: unknown): Promise<(FileChange & { repo: string })[]> { return changes(this, id); }
  discardFile(id: unknown, file: unknown, repo?: unknown): Promise<void> { return discardFile(this, id, file, repo); }
  requestChanges(id: unknown, textInput: unknown, repo?: unknown, accountInput?: unknown): Promise<void> { return requestChanges(this, id, textInput, repo, accountInput); }
  /** @internal */ gateBy(origin: GateOrigin, folder: string | undefined, names?: Map<string, Promise<string | undefined>>): Promise<Pick<RunGate, 'by' | 'from' | 'client' | 'auto'>> { return gateBy(this, origin, folder, names); }
  /** @internal */ repoFolder(id: string, repo: string): string | undefined { return repoFolder(this, id, repo); }
  recordPush(id: string, repo: string, result: PushResult, origin?: GateOrigin): Promise<void> { return recordPush(this, id, repo, result, origin); }
  recordDeploy(id: string, repo: string, deploy: { from: string; to?: string; url?: string; open?: string }, origin?: GateOrigin): Promise<void> { return recordDeploy(this, id, repo, deploy, origin); }
  recordHealth(id: string, repo: string, health: { url: string; status: number }): Promise<void> { return recordHealth(this, id, repo, health); }
  recordDeployProgress(id: string, repo: string, since: number, progress: DeployProgress): Promise<boolean> { return recordDeployProgress(this, id, repo, since, progress); }
  recordMerge(id: string, repo: string, into: string, origin?: GateOrigin): Promise<void> { return recordMerge(this, id, repo, into, origin); }
  recordOverride(id: unknown, action: 'merge' | 'push'): Promise<RunCheck | undefined> { return recordOverride(this, id, action); }

  // The SDLC workflow: squad-workflow.ts.
  /** @internal */ stageBy(by: string | undefined, from: GateFrom): Promise<Pick<StageRecord, 'person' | 'from'>> { return stageBy(this, by, from); }
  startWorkflow(input: unknown, issueInput?: unknown): Promise<void> { return startWorkflow(this, input, issueInput); }
  startWorkflowFromSpec(source: SpecSource | string, input?: unknown): Promise<void> { return startWorkflowFromSpec(this, source, input); }
  submitStageDraft(id: unknown, step: unknown, input: unknown): Promise<void> { return submitStageDraft(this, id, step, input); }
  approveStage(id: unknown, step: unknown, input: unknown, approval?: { draft: string; signal: AbortSignal }, options?: { override?: boolean; by?: string; from?: GateFrom }): Promise<void> { return approveStage(this, id, step, input, approval, options); }
  /** @internal */ commentOnIssue(workflowId: string, kind: 'release' | 'mergeRequest', body: string): Promise<void> { return commentOnIssue(this, workflowId, kind, body); }
  resetWorkflow(id: unknown): Promise<void> { return resetWorkflow(this, id); }
  stageRequest(id: unknown, step: unknown): { instruction: string; brief: string; approved: { stage: string; result: string }[]; skills: Pick<Skill, 'name' | 'instructions'>[]; memory?: string[]; requirements?: { id: string; text: string }[]; runs?: TraceRun[]; checks?: VerifyCheck[] } { return stageRequest(this, id, step); }
  draftStage(id: unknown, step: unknown, signal?: AbortSignal): Promise<StartedRun> { return draftStage(this, id, step, signal); }
  planStage(id: unknown, step: unknown, signal?: AbortSignal): Promise<StartedRun> { return planStage(this, id, step, signal); }
  verifyStage(id: unknown, step: unknown, signal?: AbortSignal): Promise<StartedRun> { return verifyStage(this, id, step, signal); }
  onDidRelease(listener: (workflowId: string) => void): { dispose(): void } { return onDidRelease(this, listener); }
  workflowReport(id?: unknown): string { return workflowReportOf(this, id); }
  evidenceFile(id?: unknown): EvidenceFile { return evidenceFileOf(this, id); }
  /** @internal */ keepEvidence(workflowId: string): Promise<void> { return keepEvidence(this, workflowId); }
  /** @internal */ linkedRuns(workflow: Workflow): RunRecord[] { return linkedRuns(this, workflow); }
  /** @internal */ traceRuns(workflow: Workflow): TraceRun[] { return traceRuns(this, workflow); }
  /** @internal */ withIssue(run: StartedRun, workflow: Workflow): StartedRun { return withIssue(this, run, workflow); }
  /** @internal */ currentStage(state: Thread, id: unknown, step: unknown) { return currentStage(this, state, id, step); }
}

export type { WorkflowStage };

export type { WorkerMode };
