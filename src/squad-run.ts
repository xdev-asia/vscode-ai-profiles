/**
 * SquadChat's methods for runs: their steps, workers, AI reviews, services, and checks, and finishing a run.
 * Each function is the body of the SquadChat method of the same name and takes the chat first; the method calls it.
 * Code here reaches other methods through `chat`, so that a method replaced on an instance is the one that runs.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chat as chatApi } from './core';
import type { Role } from './squad';
import { repoName } from './run-check';
import { limited, maskValues, outputTail, readService, serviceEntry, waitReady, type ServiceRead } from './squad-services';
import { checksSetting, leftRunningText, mayRun, notAgreedText, type AgreementState } from './command-agreement';
import { sessionFolder } from './squad-storage';
import { readCodexTranscript, readTranscript, type TranscriptItem } from './squad-transcript';
import {
  cannotClose, cmdRefuses, limitReached, parseGateOutput, parseWorkerOutput, sameFolder, shellProblem, shellStuck, summaryLimit, withTrailers, type DroppedCommand, type WorkerRequest,
  type WorkerResult
} from './squad-worker';
import { terminalProfileId, terminalProviders, type TerminalProfile } from './terminal-profiles';
import type { VerifyCheck } from './workflow';
import type { SquadChat } from './squad-chat';
import {
  checksStopped, claudeAgent, formatCost, formatTokens, gateChanges, historyLimit, limitMemoryMs, runName, ServiceFailure, shorten, stepLogLimit, stoppedWork, tokensUsed,
  workerCli, type ActiveRun, type Agent, type AgentKind, type CliAgent, type GateVerdict, type Job, type ResumedSession, type RunRecord, type RunService,
  type RunSession, type RunStep, type RunTree, type StartedRun, type StepActivity, type StepGate, type StepStatus, type TerminalKnowledge, type Thread,
  type WorkerHost, type ServicesConfig
} from './squad-types';
import {
  artifactNote, dataNote, gateEvidence, headlessFor, knowledgeChanged, knowledgeUnchecked, knowledgeWithheld, readOnlyGitNote, roleInstructions, textOnly, withNotices, workerInstructions,
  workerText
} from './squad-prompts';
import { completeBuild } from './squad-workflow';

/**
 * The account that takes over a worker step from `failed`, which has no usage left: an enabled account named in
 * `poolAccounts`, or with no names another account of the same CLI. Lead's account comes after every other one,
 * so an AI review of the step stays independent; before it, an account of the same CLI comes first, then the
 * one with the most quota left. Undefined when the user did not ask for a switch, or when no account is left.
 */
export async function successor(chat: SquadChat, failed: CliAgent, tried: ReadonlySet<string>): Promise<CliAgent | undefined> {
  const options = chat.options();
  if (options.onLimit !== 'switch' || !chat.host) return undefined;
  const since = Date.now() - limitMemoryMs;
  const candidates = chat.poolCandidates(await chat.directory(), options, failed.profile.provider).filter(profile => {
    const id = terminalProfileId(profile);
    return !tried.has(id) && (chat.limited.get(id) ?? 0) < since;
  });
  const used = await Promise.all(candidates.map(profile => chat.host?.quota?.(profile).catch(() => undefined)));
  const leadSeat = chat.squad.seat('Lead').account;
  const other = (profile: TerminalProfile) => Number(profile.provider !== failed.profile.provider);
  const lead = (profile: TerminalProfile) => Number(terminalProfileId(profile) === leadSeat);
  const ranked = candidates.map((profile, index) => ({ profile, index, used: used[index] ?? 50 }))
    // A reading of 100% means the account would stop at once too.
    .filter(item => item.used < 100)
    .sort((a, b) => lead(a.profile) - lead(b.profile) || other(a.profile) - other(b.profile) || a.used - b.used || a.index - b.index);
  return ranked.length ? claudeAgent(ranked[0].profile) : undefined;
}

/**
 * What a worker did in one headless session of a run: the newest session when none is named. Read from the
 * session file Claude Code or Codex keeps in the account's folder; nothing else of that folder is read.
 */
export async function transcript(chat: SquadChat, id: unknown, sessionInput?: unknown): Promise<{ session: RunSession; items: TranscriptItem[] }> {
  const record = chat.run(id);
  if (!record) throw new Error('This run is no longer available.');
  const session = sessionInput === undefined || sessionInput === null || sessionInput === ''
    ? record.sessions.at(-1) : record.sessions.find(candidate => candidate.sessionId === sessionInput);
  if (!session) throw new Error(record.sessions.length ? 'This run has no session with that id.' : 'This run has no headless session yet.');
  if (!/^[\w-]{1,80}$/.test(session.sessionId)) throw new Error('This session id cannot be read.');
  const tree = record.trees?.find(candidate => candidate.target === session.repo) ?? record.trees?.[0];
  const profile = (await chat.host?.profiles() ?? []).find(candidate => terminalProfileId(candidate) === session.profileId);
  if (!tree || !profile) throw new Error('The worktree or the account of this session was removed.');
  if (profile.provider === 'codex') return { session, items: await readCodexTranscript(profile.configDir, session.sessionId, tree.path) };
  if (profile.provider !== 'claude') throw new Error(`A transcript can be shown for Claude Code and Codex sessions only. Resume this ${terminalProviders[profile.provider].name} session in a terminal to read it.`);
  return { session, items: await readTranscript(join(sessionFolder(profile.configDir, tree.path), `${session.sessionId}.jsonl`), tree.path) };
}

/**
 * What a step of a run is doing or did, for watching it: the tool calls of the step while it works in this
 * window, else the transcript of the last session of its role. Without a step: the current one, or the last.
 */
export async function stepActivity(chat: SquadChat, id: unknown, stepInput?: unknown): Promise<StepActivity> {
  const record = chat.run(id);
  if (!record) throw new Error('This run is no longer available.');
  const current = record.status === 'active' ? chat.currentStep(record) : -1;
  const index = typeof stepInput === 'number' && Number.isInteger(stepInput) ? stepInput : current >= 0 ? current : record.steps.length - 1;
  const step = record.steps[index];
  if (!step) throw new Error('This run has no such step.');
  const job = chat.working.get(record.id);
  const working = Boolean(job) && index === current;
  const base = {
    runId: record.id, step: index, title: runName(record), role: step.role, account: step.profile, status: step.status, working, brief: step.brief,
    ...(step.summary ? { summary: step.summary } : {}), ...(step.status === 'blocked' && step.question ? { question: step.question } : {})
  };
  if (working && job?.live) {
    const { since, reads, edits, commands, problems } = job.live;
    return { ...base, source: 'live', since, counts: { reads, edits, commands, problems: problems ?? 0 }, total: job.logged ?? 0, items: job.log ?? [] };
  }
  const session = [...record.sessions].reverse().find(candidate => candidate.role === step.role && (!step.repo || !candidate.repo || candidate.repo === step.repo));
  if (!session) return { ...base, source: 'none', total: 0, items: [] };
  try {
    const { items } = await chat.transcript(record.id, session.sessionId);
    return {
      ...base, source: 'session', sessionId: session.sessionId, total: items.length,
      items: items.map((item, at) => ({ n: at + 1, kind: item.kind, text: item.text, ...(item.time ? { time: item.time } : {}) })).slice(-stepLogLimit)
    };
  } catch (error) {
    return { ...base, source: 'none', total: 0, items: [], note: error instanceof Error ? error.message : 'The session could not be read.' };
  }
}

export function treeFor(chat: SquadChat, record: RunRecord, step: Pick<Job, 'repo'>): RunTree | undefined {
  const trees = record.trees ?? [];
  return trees.find(tree => tree.target === step.repo) ?? (trees.length === 1 ? trees[0] : undefined);
}

/**
 * The shell commands a headless Claude Code worker of this job is given in "allowed_commands", and the configured
 * entries that were left out with the reason. Undefined for workers that get no command list: reviewers, Codex, and API agents.
 */
export function workerCommands(chat: SquadChat, job: { role: Role; kind?: AgentKind; accountId: string; repo?: string }): { allowed: string[]; dropped: DroppedCommand[] } | undefined {
  if (!chat.host || job.role === 'Review' || workerCli(job) !== 'claude') return undefined;
  const settings = chat.host.settings(job.role, job.repo ?? '.');
  return { allowed: [...settings.allowedCommands], dropped: [...settings.droppedCommands ?? []] };
}

/**
 * Runs the quality-gate commands (xdevAi.sdlc.verifyCommands) in every worktree of a run, keeps the results on the
 * run, and resolves with them. A second call while the checks run returns the same promise. Stop of the run ends
 * them: the promise is then rejected and nothing of them is kept.
 */
export function verifyRun(chat: SquadChat, id: unknown): Promise<VerifyCheck[]> {
  const record = chat.run(id);
  if (!record) return Promise.reject(new Error('Unknown run id.'));
  const running = chat.verifying.get(record.id);
  if (running) return running.work ?? Promise.reject(new Error('The Verify stage of the workflow is running the checks of this run. Wait for it to end.'));
  const host = chat.host;
  if (!host?.check) return Promise.reject(new Error('Checks run only in a VS Code window with a workspace folder.'));
  // A run is busy also while no step is marked as working: Lead reviews a step in the worktree, or the next step is being started.
  if (chat.busyRun(record.id) || record.steps.some(step => step.status === 'running')) return Promise.reject(new Error('A step of this run is working. Run the checks when it ends.'));
  const trees = (record.trees ?? []).filter(tree => existsSync(tree.path));
  if (!trees.length) return Promise.reject(new Error(record.trees?.length ? 'The worktrees of this run were removed.' : 'This run has no worktree to check.'));
  const plan = trees.map(tree => ({ repo: tree.target, cwd: tree.path, commands: [...(host.verifyCommands?.(tree.target === '.' ? undefined : tree.target) ?? [])] }));
  if (!plan.some(target => target.commands.length)) {
    return Promise.reject(new Error('Set the checks to run in xdevAi.sdlc.verifyCommands, such as "npm test" and "npm run lint".'));
  }
  const controller = new AbortController();
  // The commands read the files as they are from now on, so what changes after this is not checked.
  const started = Date.now();
  const save = (checks: VerifyCheck[], running: boolean) => chat.write(state => {
    const saved = state.runs?.find(candidate => candidate.id === record.id);
    if (!saved) return;
    // Checks that another window started later read newer files; theirs stay.
    if (saved.verify && !saved.verify.running && (saved.verify.started ?? saved.verify.time) > started) return;
    // Checks that were stopped decided nothing, so nothing of them is kept.
    if (!running && controller.signal.aborted) saved.verify = undefined;
    else saved.verify = { started, time: Date.now(), ...(running ? { running } : {}), checks };
  });
  const work = (async () => {
    const checks: VerifyCheck[] = [];
    try {
      await save(checks, true);
      for (const target of plan) {
        if (controller.signal.aborted) break;
        // One read for the checks of this repository: what runs is the list whose agreement was looked at.
        const list = target.commands.length ? await chat.checksFor(target.repo, target.commands, record.id) : { commands: [] };
        if (list.failed) {
          checks.push(list.failed);
          continue;
        }
        const service = list.commands.length ? await chat.serviceForChecks(record.id, target.repo, target.cwd, controller.signal) : undefined;
        try {
          if (service?.failed) checks.push(service.failed);
          for (const command of service?.failed ? [] : list.commands) {
            if (controller.signal.aborted) break;
            const result = await host.check!(target.cwd, command, controller.signal, service?.env);
            checks.push({ repo: target.repo, command, ok: result.code === 0, code: result.code, ms: result.ms, output: maskValues(result.output, service?.env) });
          }
        } finally {
          await service?.release();
        }
      }
    } finally {
      // Steps of the run wait for this, so it ends also when the result cannot be saved.
      await save(checks, false).finally(() => {
        chat.verifying.delete(record.id);
        chat.changed();
      });
    }
    if (controller.signal.aborted) throw new Error(checksStopped);
    return checks;
  })();
  // A caller that stopped waiting must not leave a rejection nobody reads; those who wait still get it.
  work.catch(() => undefined);
  chat.verifying.set(record.id, { controller, work });
  return work;
}

/**
 * The checks of one repository when they run, with the agreement to them, from one read: the commands that run are the
 * list whose state was worked out. A list from a workspace file that a person here has not agreed to runs no command,
 * not even the service's, and gives `failed`: one check named after the setting it is written in, with no exit code,
 * which keeps a run from passing. `planned` runs where the host keeps no agreement. `id`: the run the chat says it in.
 */
export async function checksFor(chat: SquadChat, repo: string, planned: readonly string[], id?: string): Promise<{ commands: readonly string[]; failed?: VerifyCheck }> {
  const read = await chat.host?.verifyList?.(repo === '.' ? undefined : repo);
  if (!read) return { commands: planned };
  if (!read.commands.length || mayRun(read.agreement)) return { commands: read.commands };
  const message = notAgreedText(repoName(repo), 'checks');
  if (id) await chat.write(state => { state.entries.push({ author: 'Squad', run: id, text: message }); });
  return { commands: [], failed: { repo, command: read.from ?? checksSetting, ok: false, code: null, ms: 0, output: message } };
}

/** The next step the user can act on: the first one not done or skipped. */
export function currentStep(chat: SquadChat, record: RunRecord): number {
  return record.steps.findIndex(step => step.status !== 'done' && step.status !== 'skipped');
}

export function activeRun(chat: SquadChat, id: unknown): { record: RunRecord; index: number; step: RunStep } {
  const record = chat.run(id);
  if (!record || record.status !== 'active') throw new Error('This run is no longer active.');
  const index = chat.currentStep(record);
  if (index < 0) throw new Error('This run has no remaining steps. Finish it to commit the changes.');
  return { record, index, step: record.steps[index] };
}

export function requireNotInTerminal(chat: SquadChat, step: RunStep): void {
  if (step.status === 'terminal') throw new Error(`${step.role} is open in a terminal. Mark the step done or skip it.`);
}

/** A step changes the files the verify commands are reading, so it waits for them; the commands refuse the other way round. */
export function requireNotChecking(chat: SquadChat, id: string, then = 'Start the step'): void {
  if (chat.verifying.has(id)) throw new Error(`The checks of this run are running. ${then} when they end.`);
}

export function stepContext(chat: SquadChat, record: RunRecord, index: number) {
  const done = record.steps.slice(0, index).filter(step => step.status === 'done');
  const memory = chat.memory.context();
  return {
    previous: done.map(step => ({
      role: step.role, status: 'done', summary: shorten(step.summary ?? '', 1_000), files: step.files?.length ? step.files : undefined,
      ...((record.trees?.length ?? 0) > 1 && step.repo ? { repository: step.repo } : {})
    })),
    implementation: done.find(step => step.role === 'Implement' && step.kind !== 'claude')?.summary,
    memory: memory.length ? memory : undefined
  };
}

export function briefFrom(chat: SquadChat, input: unknown, fallback: string): string {
  if (input === undefined || input === null || input === '') return fallback;
  if (typeof input !== 'string' || !input.trim() || input.length > 4_000) throw new Error('Enter a step brief up to 4,000 characters.');
  return input.trim();
}

/**
 * Runs xdevAi.squad.worktreeSetupCommands in a worktree before its first worker, such as installing the Python
 * environment of api/ so that tests import the worktree's code and not the checkout's. Commands that passed are not
 * run again. A failed command fails the step with its exit code and output. A list from a workspace file that a
 * person here has not agreed to runs no command and fails the step before any worker; the list is read once for this.
 */
export async function setupTree(chat: SquadChat, id: string, tree: RunTree, run: ActiveRun): Promise<void> {
  const host = chat.host!;
  if (tree.setup?.done || !host.check || !host.setupList) return;
  const list = await host.setupList(tree.target);
  run.signal.throwIfAborted();
  const commands = [...list.commands];
  if (!commands.length) return;
  if (!mayRun(list.agreement)) throw new Error(notAgreedText(repoName(tree.target), 'setup'));
  const status = run.status;
  const passed = new Set(tree.setup?.checks.filter(check => check.ok).map(check => check.command));
  const checks = (tree.setup?.checks ?? []).filter(check => check.ok && commands.includes(check.command));
  const save = (done: boolean) => chat.updateRun(id, saved => {
    const target = saved.trees?.find(candidate => candidate.target === tree.target);
    if (target) target.setup = { done, checks: [...checks] };
  }, run);
  for (const command of commands.filter(candidate => !passed.has(candidate))) {
    run.status = `Setting up the worktree: ${command.slice(0, 80)}…`;
    chat.changed();
    const result = await host.check(tree.path, command, run.signal);
    run.signal.throwIfAborted();
    const check: VerifyCheck = { repo: tree.target, command, ok: result.code === 0, code: result.code, ms: result.ms, output: result.output };
    checks.push(check);
    if (!check.ok) {
      await save(false);
      const tail = result.output.trim().slice(-400);
      throw new Error(`Worktree setup failed: "${command}"${tree.target !== '.' ? ` in ${repoName(tree.target)}` : ''} ${result.code === null ? 'was stopped' : `exited with ${result.code}`}.${tail ? ` Output: ${tail}` : ''} Fix the command in xdevAi.squad.worktreeSetupCommands, or the project, and run the step again.`);
    }
  }
  await save(true);
  run.status = status;
  chat.changed();
}

/** Replaces the record of a repository's service in a run; nothing else of the run changes. */
export function saveService(chat: SquadChat, id: string, item: RunService, run?: ActiveRun, text?: string): Promise<void> {
  return chat.updateRun(id, (saved, state) => {
    const list = saved.services ??= [];
    const at = list.findIndex(candidate => candidate.repo === item.repo);
    if (at < 0) list.push(item);
    else list[at] = item;
    if (text) state.entries.push({ author: 'Squad', run: id, text });
  }, run);
}

/**
 * Notes why a service is not in use or failed. The record of a start that still needs its stop, and of a stop that
 * ran, is kept: a problem never erases `started` or `stopped`.
 */
export function noteProblem(chat: SquadChat, id: string, repo: string, problem: string, run?: ActiveRun, text?: string): Promise<void> {
  return chat.updateRun(id, (saved, state) => {
    const list = saved.services ??= [];
    const item = list.find(candidate => candidate.repo === repo);
    if (item) item.problem = problem;
    else list.push({ repo, problem });
    if (text) state.entries.push({ author: 'Squad', run: id, text });
  }, run);
}

function commandEnd(command: string, result: { code: number | null; output: string }): string {
  const tail = outputTail(result.output);
  return `"${command}" ${result.code === null ? 'was stopped' : `exited with ${result.code}`}.${tail ? ` Output: ${tail}` : ''}`;
}

/**
 * The service a run's repository has now, from xdevAi.squad.services with the run's id in it, and the state of the
 * agreement to its commands. `config` is the one read of the action; without it the host is asked once.
 */
export async function serviceFor(chat: SquadChat, id: string, repo: string, config?: ServicesConfig): Promise<ServiceRead & { trusted: boolean; key?: string; agreement?: AgreementState }> {
  config ??= await chat.host?.services?.();
  if (!config) return { trusted: true };
  const read = readService(config.setting, repo, id);
  // A refused entry has no agreement state: nothing of it runs anyway. A host without the agreement (tests, an older
  // host) has only the person's own entries; one with it that has no state for an entry that runs gives no yes.
  const agreement: AgreementState = !config.agreement ? { state: 'own' } : config.agreement(repo) ?? { state: 'needed' };
  return { trusted: config.trusted, key: serviceEntry(config.setting, repo)?.key, ...read, ...(read.service ? { agreement } : {}) };
}

/**
 * Starts the service xdevAi.squad.services declares for a tree's repository, once, before the first worker of the
 * run in it: the start command in the worktree, then the ready command every 2 seconds until it passes or
 * readySeconds are over. A service that fails to start, or never gets ready, fails the step, and is stopped when
 * it had started. One that a window reload left running, and one that is refused or untrusted, is not started.
 * An entry from a workspace file that is not agreed to runs no command, and fails the step before any worker.
 * Resolves with the variables the workers get: the setting is read once for all of it.
 */
export async function startService(chat: SquadChat, id: string, tree: Pick<RunTree, 'target' | 'path'>, run?: ActiveRun, signal: AbortSignal = run!.signal): Promise<Record<string, string>> {
  const host = chat.host!;
  if (!host.services || !host.check) return {};
  const repo = tree.target;
  const where = repoName(repo);
  const own = chat.run(id)?.services?.find(candidate => candidate.repo === repo);
  const config = await host.services();
  const read = await chat.serviceFor(id, repo, config);
  if (read.trusted && read.service && !mayRun(read.agreement)) {
    // No start, no ready (also of a service that runs), no variables: nothing of a text nobody here agreed to.
    const message = notAgreedText(where);
    if (own?.problem !== message) await chat.noteProblem(id, repo, message, run);
    throw new ServiceFailure(message, `xdevAi.squad.services["${read.key ?? repo}"]`, { code: null, output: message, ms: 0 });
  }
  if (own?.problem === notAgreedText(where)) {
    // Agreed since: the reason no longer stands on the run.
    await chat.updateRun(id, saved => {
      const item = saved.services?.find(candidate => candidate.repo === repo);
      if (item?.problem === notAgreedText(where)) delete item.problem;
    }, run);
  }
  if (own?.started && !own.stopped) {
    // Recorded as running: it may have died since, so its ready command is asked once. Without one, it is taken as running.
    if (!read.trusted || !read.service?.ready) return read.trusted && read.service ? read.service.env : {};
    const before = run?.status;
    if (run) run.status = `Checking the service of ${where}…`;
    chat.changed();
    const limit = limited(signal, read.service.readySeconds * 1000);
    const answer = await host.check(tree.path, read.service.ready, limit.signal, read.service.env).finally(limit.done);
    signal.throwIfAborted();
    if (run) run.status = before!;
    if (answer.code === 0) return read.service.env;
    await chat.write(state => { state.entries.push({ author: 'Squad', run: id, text: `The service of ${where} did not answer its ready check; starting it again.` }); }, run);
    // The first start gets its stop before the next one, so that no two services exist and every start has its stop.
    await chat.stopServices(id, run, repo, config);
  }
  if (!read.service && !read.problem) return {};
  const problem = !read.trusted ? `Trust this workspace to start the service of ${where}; no service command ran.` : read.problem;
  if (!read.trusted || !read.service) {
    // Said once: the same reason is not repeated at every step.
    if (own?.problem !== problem) await chat.noteProblem(id, repo, problem!, run, problem);
    return {};
  }
  const { service } = read;
  /** The stop this start gets: kept on the record, so that a later setting cannot change it. */
  const stop = service.stop ?? '';
  // With the fingerprint of the variables it gets, from the same read: its kept stop gets only those (stopServices).
  const variables = config.variables?.(repo);
  const kept = { stop, ...(variables ? { variables } : {}) };
  /** What a command printed, without the values of the service's variables. */
  const shown = (result: { code: number | null; output: string; ms: number }) => ({ ...result, output: maskValues(result.output, service.env) });
  const status = run?.status;
  if (run) run.status = `Starting the service of ${where}…`;
  chat.changed();
  let recorded = false;
  try {
    const result = shown(await host.check(tree.path, service.start, signal, service.env));
    signal.throwIfAborted();
    if (result.code !== 0) {
      const message = `The service of ${where} did not start: ${commandEnd(service.start, result)} Fix "start" in xdevAi.squad.services, or the project, and run the step again.`;
      if (result.code === null) {
        // Ended by its time limit: it may have left something running, so it gets its stop, as when Stop ends it.
        await chat.saveService(id, { repo, started: Date.now(), ...kept }, run);
        recorded = true;
        await chat.stopServices(id, run, repo, config);
      }
      await chat.noteProblem(id, repo, message, run);
      throw new ServiceFailure(message, service.start, result);
    }
    const started = Date.now();
    await chat.saveService(id, { repo, started, ...kept }, run);
    recorded = true;
    if (service.ready) {
      if (run) run.status = `Waiting for the service of ${where}…`;
      chat.changed();
      const ready = service.ready;
      // One try is limited by what is left of readySeconds, not by the time limit of a check.
      const waited = await waitReady(async remaining => {
        const limit = limited(signal, remaining);
        return host.check!(tree.path, ready, limit.signal, service.env).finally(limit.done);
      }, { timeoutMs: service.readySeconds * 1000, signal });
      if (!waited.ok) {
        const message = `The service of ${where} was not ready after ${service.readySeconds} seconds: ${commandEnd(ready, shown(waited.last))} Fix "ready" or "readySeconds" in xdevAi.squad.services, or the project, and run the step again.`;
        await chat.stopServices(id, run, repo, config);
        await chat.updateRun(id, saved => {
          const item = saved.services?.find(candidate => candidate.repo === repo);
          if (item) item.problem = message;
        }, run);
        throw new ServiceFailure(message, ready, shown(waited.last));
      }
    }
    await chat.saveService(id, { repo, started, ready: true, ...kept }, run, `Started the service of ${where}.`);
  } catch (error) {
    if (error instanceof ServiceFailure) throw error;
    // Stop or an error after the start command was launched: the service may be running, so its stop runs once before the error goes on.
    if (!recorded) await chat.saveService(id, { repo, started: Date.now(), ...kept }, run).catch(() => undefined);
    await chat.stopServices(id, run, repo, config).catch(() => undefined);
    throw error;
  }
  if (run) run.status = status!;
  chat.changed();
  return service.env;
}

/**
 * The service for the checks of one repository of a run. A service the run already has running is used and left
 * running; otherwise it is started, and `release` stops it again, also when a command fails or the checks are
 * stopped. A service that cannot start gives `failed`, a check to record in place of the commands. A refused or
 * untrusted entry gives no service, with the reason said once, as for a step. An entry that is not agreed to gives
 * `failed` without running any command, named after the entry.
 */
export async function serviceForChecks(chat: SquadChat, id: string, repo: string, cwd: string, signal: AbortSignal): Promise<{ env: Record<string, string>; failed?: VerifyCheck; release(): Promise<void> }> {
  const none = { env: {}, release: async () => undefined };
  if (!chat.host?.services || !chat.host.check) return none;
  const running = () => chat.run(id)?.services?.find(item => item.repo === repo && item.started && !item.stopped);
  // A service the run has running is used and left running, also when it had died and was started again for the checks.
  const was = Boolean(running());
  let env: Record<string, string>;
  try {
    env = await chat.startService(id, { target: repo, path: cwd }, undefined, signal);
  } catch (error) {
    if (!was && running()) await chat.stopServices(id, undefined, repo).catch(() => undefined);
    if (!(error instanceof ServiceFailure)) throw error;
    const check: VerifyCheck = { repo, command: error.command, ok: false, code: error.result.code, ms: error.result.ms, output: outputTail(error.result.output, 2_000) };
    await chat.write(state => { state.entries.push({ author: 'Squad', run: id, text: `${error.message} The checks of ${repoName(repo)} did not run.` }); });
    return { ...none, failed: check };
  }
  return {
    env,
    // A failure to stop must not replace what the commands came to.
    release: was ? async () => undefined : () => chat.stopServices(id, undefined, repo).catch((error: unknown) => {
      console.error('xDev AI could not stop the service of the checks:', error instanceof Error ? error.message : error);
    })
  };
}

/**
 * Runs the stop command of every service of a run that started and was not stopped, or of one repository, and marks
 * it stopped whatever the result: a stop runs at most once per start. A failure is reported in the chat and stops nothing else.
 * The stop that runs is the one kept when the service started; for a service started before stops were kept, the
 * entry's stop, only while the entry is agreed to or the person's own. A service with neither stays running and
 * recorded, and the chat says why. `given` is the one read of the setting for this stop.
 */
export async function stopServices(chat: SquadChat, id: string, run?: ActiveRun, only?: string, given?: ServicesConfig): Promise<void> {
  const host = chat.host;
  const record = chat.run(id);
  const open = (record?.services ?? []).filter(item => item.started && !item.stopped && (only === undefined || item.repo === only));
  if (!record || !host?.check || !open.length) return;
  const config = given ?? await host.services?.();
  const trusted = config?.trusted ?? true;
  const done: { repo: string; text: string; problem?: boolean; running?: boolean }[] = [];
  for (const item of open) {
    const where = repoName(item.repo);
    const tree = record.trees?.find(candidate => candidate.target === item.repo);
    if (!trusted) {
      done.push({ repo: '', text: `The service of ${where} was left running: trust this workspace to run its stop command.` });
      continue;
    }
    const read = await chat.serviceFor(id, item.repo, config);
    const agreed = mayRun(read.agreement);
    if (item.stop === undefined && read.service && !agreed) {
      done.push({ repo: item.repo, problem: true, running: true, text: leftRunningText(where) });
      continue;
    }
    const stop = item.stop !== undefined ? item.stop || undefined : read.service?.stop;
    if (!stop || !tree) {
      done.push({ repo: item.repo, problem: true, text: `The service of ${where} was left running: ${!stop ? 'xdevAi.squad.services has no stop command for it' : 'its worktree is gone'}.` });
      continue;
    }
    // The variables only while the entry is as agreed: their values are not kept on the run. A kept stop gets them
    // only while they are the ones the service was started with: an earlier entry's stop with a later entry's values is
    // a pair nobody agreed to. Any value is masked.
    const sameVariables = item.stop === undefined || !config?.variables || (item.variables !== undefined && item.variables === config.variables(item.repo));
    const env = agreed && sameVariables ? read.service?.env : undefined;
    const masked = read.service?.env;
    const without = !read.service ? ' It ran without the service\'s variables: xdevAi.squad.services has no entry for it that can be used now.'
      : !agreed ? ' It ran without the service\'s variables: its commands changed since they were agreed to on this computer.'
        : !sameVariables ? ' It ran without the service\'s variables: they changed since the service was started.' : '';
    try {
      const result = await host.check(tree.path, stop, new AbortController().signal, env);
      done.push({ repo: item.repo, problem: result.code !== 0, text: `${result.code === 0 ? `Stopped the service of ${where}.` : `Could not stop the service of ${where}: ${commandEnd(stop, { ...result, output: maskValues(result.output, masked) })}`}${without}` });
    } catch (error) {
      done.push({ repo: item.repo, problem: true, text: `Could not stop the service of ${where}: ${error instanceof Error ? maskValues(error.message, masked).slice(0, 300) : 'the command failed'}${without}` });
    }
  }
  const now = Date.now();
  await chat.updateRun(id, (saved, state) => {
    for (const { repo, text, problem, running } of done) {
      const item = saved.services?.find(candidate => candidate.repo === repo);
      // A service that nothing may stop stays recorded as running, so that its stop runs after the agreement.
      if (item && !running) item.stopped = now;
      // Kept on the run, so that it is read after the chat scrolled away.
      if (item && problem) item.problem = text;
      state.entries.push({ author: 'Squad', run: id, text });
    }
  }, run);
}

export function updateRun(chat: SquadChat, id: string, change: (record: RunRecord, state: Thread) => void, run?: ActiveRun): Promise<void> {
  return chat.write(state => {
    const record = state.runs?.find(candidate => candidate.id === id);
    if (!record) throw new Error('This run is no longer available.');
    change(record, state);
  }, run);
}

/**
 * Runs the current step once, headless or through its text API. With an AI approver the step is then
 * reviewed by a different account; in "ai" mode a passing review starts the next step, and anything
 * else pauses the run for the user. Merging always stays with the user.
 */
export async function runStep(chat: SquadChat, id: unknown, briefInput?: unknown, signal?: AbortSignal, answerInput?: unknown): Promise<StartedRun> {
  const { record, index, step } = chat.activeRun(id);
  chat.requireFree(record.id);
  chat.requireNotInTerminal(step);
  chat.requireNotChecking(record.id);
  // An answer continues the session in which the worker asked, so it keeps what it had found.
  let answer: string | undefined;
  let asked: RunSession | undefined;
  if (answerInput !== undefined) {
    if (typeof answerInput !== 'string' || !answerInput.trim() || answerInput.length > 4_000) throw new Error('Write the answer, up to 4,000 characters.');
    if (step.status !== 'blocked') throw new Error('Only a blocked step takes an answer. Edit the brief and run the step instead.');
    const tree = chat.treeFor(record, step);
    asked = [...record.sessions].reverse().find(session => session.role === step.role && session.profileId === step.accountId && (!tree || session.repo === tree.target));
    if (!asked) throw new Error('This step kept no session to continue. Edit the brief and run it again.');
    answer = answerInput.trim();
  }
  const brief = answer ? step.brief : chat.briefFrom(briefInput, step.brief);
  const agent = chat.verify(step, await chat.directory());
  if (agent.kind === 'claude' && !chat.treeFor(record, step)) throw new Error('This run has no worktree for Claude Code steps.');

  return chat.launch(`${step.role} is ${agent.kind === 'claude' ? 'working' : 'responding'}…`, signal, state => {
    const saved = state.runs?.find(candidate => candidate.id === record.id);
    if (!saved || saved.status !== 'active' || chat.currentStep(saved) !== index) throw new Error('This step has changed. Check Worker runs.');
    if (answer && asked) Object.assign(saved.steps[index], { resume: asked.sessionId, answer });
    state.entries.push({ author: 'You', to: step.role, run: record.id, text: answer ?? brief });
  }, async run => {
    let current = { index, brief, agent };
    for (;;) {
      const status = await chat.executeStep(record.id, current.index, current.brief, current.agent, run);
      if (status !== 'done') break;
      const approver = chat.run(record.id)?.approver ?? 'human';
      if (approver === 'human') break;
      const verdict = await chat.gateStep(record.id, current.index, run);
      if (approver !== 'ai' || verdict !== 'pass') break;
      const saved = chat.run(record.id);
      const next = saved ? chat.currentStep(saved) : -1;
      if (!saved || next < 0) break;
      const nextStep = saved.steps[next];
      const nextAgent = chat.verify(nextStep, await chat.directory());
      if (nextAgent.kind === 'claude' && !chat.treeFor(saved, nextStep)) break;
      run.status = `${nextStep.role} is ${nextAgent.kind === 'claude' ? 'working' : 'responding'} (approved by AI)…`;
      chat.changed();
      current = { index: next, brief: nextStep.brief, agent: nextAgent };
    }
    await chat.afterStep(record.id, run);
  }, record.id);
}

export async function executeStep(chat: SquadChat, id: string, index: number, brief: string, agent: Agent, run: ActiveRun): Promise<StepStatus> {
  run.claims.add(id);
  const record = chat.run(id)!;
  const step = record.steps[index];
  const started = Date.now();
  await chat.updateRun(id, saved => Object.assign(saved.steps[index], { brief, status: 'running', gate: undefined, attempts: (saved.steps[index].attempts ?? 0) + 1 }), run);
  const context = chat.stepContext(record, index);
  const elapsed = (saved: RunStep) => (saved.ms ?? 0) + Date.now() - started;
  /** The step's account as planned. A step that fails after another account took it over goes back to it. */
  const planned = { profile: step.profile, accountId: step.accountId, revision: step.revision, pooled: step.pooled, model: step.model, resume: step.resume };
  let moved = false;
  /** What Squad saw while the step's workers ran, such as a change in the knowledge repository. It goes on the step, after the summary. */
  const notices: string[] = [];
  /** The merge this step has open in its worktree, until it is committed or undone. */
  let merging: { tree: RunTree; change: string; branch: string; conflicts: string[] } | undefined;
  /** Undoes the open merge. Returns what to tell the user when that fails; the next run of the step, or finishing the run, tries again. */
  const undoMerge = async (): Promise<string> => {
    const open = merging;
    merging = undefined;
    if (!open) return '';
    return chat.host!.worktrees.abortMerge!(open.tree).then(() => '', (error: unknown) =>
      ` The merge could not be undone (${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}); run the step again or finish the run to retry.`);
  };
  try {
    if (agent.kind === 'claude') {
      await chat.host!.checkDisk?.();
      await chat.host!.prepare?.();
      const tree = chat.treeFor(record, step)!;
      await chat.setupTree(id, tree, run);
      // The variables come from the same read of the setting as the commands that ran for them.
      const serviceVariables = await chat.startService(id, tree, run);
      if (step.resolves) {
        const part = record.combined?.find(candidate => candidate.run === step.resolves);
        const theirs = chat.run(step.resolves)?.trees?.find(candidate => candidate.target === tree.target && candidate.commit);
        const worktrees = chat.host!.worktrees;
        if (!part || !theirs || !worktrees.startMerge || !worktrees.finishMerge || !worktrees.abortMerge) throw new Error('The run this step merges is no longer available. Skip the step.');
        run.status = `Merging ${part.title.slice(0, 60)}…`;
        chat.changed();
        const { conflicts } = await worktrees.startMerge(tree, theirs.branch, `Merge ${part.title}`, `Changes before merging ${part.title}`);
        if (!conflicts.length) {
          const whole = await chat.wholeMerged(record, step.resolves);
          await chat.updateRun(id, (saved, state) => {
            Object.assign(saved.steps[index], { status: 'done', summary: 'Merged without conflicts; no worker was needed.', question: undefined, answer: undefined, ms: elapsed(saved.steps[index]), ended: Date.now() });
            chat.recordResolved(saved, state, index, [], whole);
            state.entries.push({ author: 'Squad', run: id, text: `Merged “${part.title}” without conflicts.` });
          }, run);
          return 'done';
        }
        merging = { tree, change: part.title, branch: theirs.branch, conflicts };
        run.status = `${step.role} is working…`;
      }
      const mergeNote = merging && {
        change: merging.change, branch: merging.branch, conflicting_files: merging.conflicts.slice(0, 50),
        more_conflicting_files: merging.conflicts.length > 50 ? `${merging.conflicts.length - 50} more; "git diff --name-only --diff-filter=U" lists them all` : undefined,
        note: 'A merge of this branch is open in your working directory and stopped on these files. Edit them so that no conflict marker (<<<<<<<, =======, >>>>>>>) is left and what both sides intend is kept; "git diff" shows both sides. Do not run git merge, commit, add, checkout, reset, restore, or stash: the merge is committed for you when you report "done". If you cannot tell what is right, report "blocked" with your question; the merge is then undone and opened again when you continue, with the conflict markers back.'
      };
      const target = tree.target !== '.' ? tree.target : undefined;
      const others = (record.trees ?? []).filter(other => other !== tree).map(other => repoName(other.target));
      const changed = step.role !== 'Implement'
        ? await chat.host!.worktrees.changedFiles?.(tree).catch(() => []) ?? [] : [];
      const graph = await chat.host!.codegraphRoot?.(tree.target).catch(() => undefined);
      const shared = await chat.artifacts?.context().catch(() => []) ?? [];
      /** The account doing the step; another one takes over when this one has no usage left. */
      let worker = agent;
      let model = step.model;
      /** The account the step was taken over from. */
      let stopped: string | undefined;
      const tried = new Set([agent.id]);
      let problems = 0;
      /** Commands the worker tried, and those of them that did not run because Git Bash could not start. */
      let ranCommands = 0;
      let crashed = 0;
      let result: WorkerResult;
      // The knowledge repository the worker that ends the step was given, for its session to keep.
      const given: { folder?: string } = {};
      for (;;) {
        const own = chat.host!.settings(step.role, tree.target);
        // The variables of the service this run started: they win over the project's .env values.
        const serviceEnv = serviceVariables;
        const serviceNames = Object.keys(serviceEnv);
        const configured = serviceNames.length ? { ...own, env: { ...own.env, ...serviceEnv } } : own;
        const codex = worker.profile.provider === 'codex';
        const chosen = !model ? configured : codex ? { ...configured, codexModel: model } : { ...configured, model };
        const settings = step.effort ? { ...chosen, effort: step.effort } : chosen;
        const commands = step.role === 'Review' || codex ? undefined : settings.allowedCommands;
        // A Codex reviewer that cannot run "git diff" gets the changes as the extension measured them.
        const blind = step.role === 'Review' ? readOnlyGitNote(worker.profile) : '';
        const measured = blind ? gateChanges(await chat.host!.worktrees.changes(tree).catch(() => [])) : undefined;
        const environment = own.env && Object.keys(own.env).length
          ? { note: 'Already set for your commands from the project\'s .env files. Do not look for, read, or print .env files.', names: Object.keys(own.env).slice(0, 100) }
          : undefined;
        const takenOver = !stopped ? undefined
          : step.role === 'Review' ? 'Another worker started this review under an account that then had no usage left, and stopped without a report. Do the review from the start.'
            : 'Another worker started this task under an account that then had no usage left, and stopped. What it changed so far may be in your working directory: look at the uncommitted changes first, keep what is right, and finish the task.';
        const request: WorkerRequest = {
          executable: await chat.host!.executable(worker.profile.provider), profile: worker.profile, cwd: tree.path, role: step.role, mode: 'work',
          prompt: JSON.stringify({
            request: record.request, task: brief, repository: target, other_repositories: others.length ? others : undefined,
            taken_over: takenOver,
            // The step was blocked on a question; this is the answer.
            your_question: step.answer ? step.question : undefined, answer: step.answer, merge: mergeNote || undefined,
            allowed_commands: commands,
            commit_convention: step.role === 'Implement' ? chat.host!.commitOptions?.().convention || undefined : undefined,
            // Names only: the values reach the worker's commands as environment variables, never the prompt.
            environment_variables: environment,
            previous: context.previous.length ? context.previous : undefined, changed_files: changed.length ? changed : undefined,
            changes: measured?.files.length ? measured : undefined, memory: context.memory,
            artifacts: shared.length ? shared : undefined
          }),
          system: `${headlessFor(worker.profile)}${dataNote}${chat.artifacts ? artifactNote : ''} You are ${step.role}. ${workerInstructions[step.role]}${target ? ` Your working directory is the root of the repository "${target}"; read a leading "${target}/" in a path as this directory.` : ''}${others.length ? ' Other steps of this run work in the other repositories; change only this one, and read "previous" for what they did.' : ''}${serviceNames.length ? ` A service for this repository's tests runs for this run; the environment variables ${serviceNames.slice(0, 30).join(', ')} are already set for your commands and point to it. Do not start or stop it yourself.` : ''}${graph ? ` A CodeGraph index of the workspace is at ${graph}: run \`codegraph explore -p ${graph} "<symbols or question>"\` to locate code before searching files. Its paths point to the main checkout; edit the matching files in this worktree.` : ''}${blind}${blind && measured?.files.length ? ` "changes" holds the uncommitted changes of this worktree as measured with git${measured.truncated ? '; it is cut short, so read the changed files themselves as well' : ''}.` : ''} Reply in the user's language.`,
          settings: graph ? { ...settings, codegraph: true } : settings, signal: run.signal, onActivity: chat.track(run, step.role, worker.name)
        };
        try {
          let stdout: string | undefined;
          // A session belongs to one account: the account that takes over starts a new one.
          if (step.resume && !stopped) {
            // The earlier session already holds the request and the context; send only the new task.
            try {
              stdout = await chat.work({
                ...request, resume: step.resume,
                prompt: JSON.stringify({
                  ...(step.answer
                    ? { answer: step.answer, note: 'This answers the question you reported as "blocked". Continue your earlier session in this worktree and finish the task.' }
                    : { task: brief, note: 'Continue your earlier session in this worktree.' }),
                  merge: mergeNote || undefined,
                  allowed_commands: commands, environment_variables: environment,
                  changed_files: changed.length ? changed : undefined
                })
              }, [tree.repo], notices, given);
            } catch (error) {
              run.signal.throwIfAborted();
              // The shell was probed until the step was refused; a start without the session would only probe again.
              if (shellStuck(error)) throw error;
              request.onActivity = chat.track(run, step.role, worker.name);
            }
          }
          stdout ??= await chat.work(request, [tree.repo], notices, given);
          run.signal.throwIfAborted();
          problems += run.live?.denied ?? 0;
          ranCommands += run.live?.commands ?? 0;
          crashed += run.live?.shellCrashed ?? 0;
          result = parseWorkerOutput(stdout);
          break;
        } catch (error) {
          run.signal.throwIfAborted();
          if (!limitReached(error)) throw error;
          const from = worker;
          chat.limited.set(from.id, Date.now());
          const next = await chat.successor(from, tried).catch(() => undefined);
          // A stop while the next account was chosen: the step stays where it is.
          run.signal.throwIfAborted();
          if (!next) {
            const advice = chat.options().onLimit === 'switch'
              ? 'No other account is free to take the step over (xdevAi.squad.poolAccounts).'
              : 'Set xdevAi.squad.onUsageLimit to "switch" to continue such a step under another account.';
            throw new Error(`${error instanceof Error ? error.message : 'The account has no usage left.'} ${advice}`, { cause: error });
          }
          tried.add(next.id);
          moved = true;
          // A model is chosen for one CLI; the other CLI keeps its own.
          if (next.profile.provider !== from.profile.provider) model = undefined;
          const kept = model;
          await chat.updateRun(id, (saved, state) => {
            const current = saved.steps[index];
            Object.assign(current, { profile: next.name, accountId: next.id, revision: next.revision, pooled: true, resume: undefined, model: kept });
            current.tookOver = [...(current.tookOver ?? []), from.name].slice(-5);
            state.entries.push({
              author: 'Squad', run: id,
              text: `${from.name} reached its usage limit. ${step.role} continues under ${next.name} (${terminalProviders[next.profile.provider].name}).`
            });
          }, run);
          worker = next;
          stopped = from.name;
          run.status = `${step.role} is working under ${next.name}…`;
          chat.changed();
        }
      }
      run.live = undefined;
      let resolved: string[] | undefined;
      let whole = false;
      if (merging) {
        const open = merging;
        const remaining = result.status === 'done' ? await chat.host!.worktrees.finishMerge!(open.tree, open) : undefined;
        if (remaining && !remaining.length) {
          merging = undefined;
          resolved = open.conflicts;
          whole = await chat.wholeMerged(record, step.resolves!);
        } else {
          // Not resolved: the worktree goes back to before the merge, and the run stays left out.
          const trouble = await undoMerge();
          result = remaining ? {
            ...result, status: 'blocked', question: undefined,
            summary: shorten(`Conflict markers remain in ${remaining.slice(0, 10).join(', ')}${trouble ? '.' : ', so the merge was undone.'}${trouble} ${result.summary}`, summaryLimit)
          } : { ...result, summary: shorten(`${result.summary}${trouble || ' The merge was undone until the step continues.'}`, summaryLimit) };
        }
      }
      if (notices.length) result = { ...result, summary: withNotices(result.summary, notices) };
      await chat.memory.add(result.memory, step.role);
      // Saved under the account that wrote them, so every other account can read them later.
      const documents = result.artifacts.length ? await chat.artifacts?.saveAll(result.artifacts, worker.name, id).catch(() => []) ?? [] : [];
      // The worker's own status stays; the line says what its report could not rest on.
      const told = [workerText(result), shellProblem(crashed, ranCommands)].filter(Boolean).join('\n');
      const reported = documents.length ? `${told}\nArtifacts: ${documents.map(item => item.name).join(', ')}` : told;
      await chat.updateRun(id, (saved, state) => {
        saved.costUsd += result.costUsd;
        // A resumed session reports its total again; only what this run added counts.
        const before = result.sessionId ? Math.max(0, ...saved.sessions.filter(session => session.sessionId === result.sessionId).map(session => session.tokens ?? 0)) : 0;
        const tokens = result.usedTokens ?? tokensUsed(result.tokens, before);
        if (tokens) saved.tokens = (saved.tokens ?? 0) + tokens;
        if (result.sessionId) {
          saved.sessions.push({
            role: step.role, profileId: worker.id, profile: worker.name, sessionId: result.sessionId, repo: tree.target, step: index,
            ...(result.tokens ? { tokens: result.tokens } : {}), ...(given.folder ? { knowledge: given.folder } : {})
          });
        }
        const current = saved.steps[index];
        if (current.resume && result.sessionId) current.resume = result.sessionId;
        Object.assign(current, {
          question: result.question, answer: undefined,
          status: result.status, summary: result.summary, files: result.filesChanged, ms: elapsed(current),
          tests: result.tests, ended: Date.now(),
          ...(step.role === 'Implement' && result.commitMessage ? { commitMessage: result.commitMessage } : {}),
          costUsd: (current.costUsd ?? 0) + result.costUsd, problems: (current.problems ?? 0) + problems,
          ...(crashed ? { shellCrashed: (current.shellCrashed ?? 0) + crashed } : {}),
          ...(tokens ? { tokens: (current.tokens ?? 0) + tokens } : {})
        });
        state.entries.push({ ...chat.reply(step.role, worker, reported, result.costUsd, tokens), run: id });
        if (resolved) {
          chat.recordResolved(saved, state, index, resolved, whole);
          state.entries.push({ author: 'Squad', run: id, text: `Merged “${saved.combined?.find(part => part.run === step.resolves)?.title ?? 'the run'}”: ${step.role} resolved the conflicts in ${resolved.slice(0, 5).join(', ')}. Review the result with Changes.` });
        }
        if (result.status === 'blocked') {
          state.entries.push({ author: 'Squad', run: id, text: `${step.role} is blocked${result.question ? ` and asks: ${result.question}` : ''}. Answer it to continue its session, edit the brief and run the step again, continue it in a terminal, skip it, or finish the run.` });
        }
      }, run);
      return result.status;
    }
    const answer = await chatApi(agent.account, [
      { role: 'system', content: `You are ${step.role}. ${roleInstructions[step.role]} ${textOnly} Reply in the user's language.` },
      {
        role: 'user',
        content: JSON.stringify({
          request: record.request, task: brief,
          implementation: context.implementation && shorten(context.implementation, 8_000),
          previous: context.previous.some(item => item.files) ? context.previous : undefined,
          memory: context.memory
        })
      }
    ], { signal: run.signal });
    run.signal.throwIfAborted();
    await chat.updateRun(id, (saved, state) => {
      Object.assign(saved.steps[index], { status: 'done', summary: shorten(answer, 8_000), ms: elapsed(saved.steps[index]), ended: Date.now() });
      state.entries.push({ ...chat.reply(step.role, agent, answer), run: id });
    }, run);
    return 'done';
  } catch (error) {
    run.live = undefined;
    const trouble = await undoMerge();
    // The account that took the step over did not finish it, so the next run starts with the planned account again.
    const back = moved ? ` The step is back with ${planned.profile}.` : '';
    const detail = `${run.signal.aborted ? 'Step stopped.' : error instanceof Error ? error.message : 'The step failed.'}${trouble}${back}${[...new Set(notices)].map(notice => ` ${notice}`).join('')}`;
    // The reason replaces the summary of an earlier attempt, which no longer describes the step.
    await chat.updateRun(id, saved => {
      Object.assign(saved.steps[index], { status: 'failed', summary: shorten(detail, 600), ms: elapsed(saved.steps[index]), ended: Date.now() }, moved ? { ...planned, tookOver: undefined } : {});
    }).catch(() => undefined);
    throw new Error(`${step.role}: ${detail}`, { cause: error });
  }
}

/**
 * AI review of a finished step by the Lead's account, which must differ from the step's account.
 * Returns undefined when no independent reviewer is available, so the user decides.
 */
export async function gateStep(chat: SquadChat, id: string, index: number, run: ActiveRun): Promise<GateVerdict | undefined> {
  const record = chat.run(id)!;
  const step = record.steps[index];
  const reviewer = chat.agentFor('Lead', await chat.directory());
  if (!reviewer || reviewer.id === step.accountId) {
    await chat.write(state => state.entries.push({
      author: 'Squad', run: id,
      text: `No independent AI reviewer for ${step.role}: assign Lead an account different from ${step.profile}. Review the step yourself.`
    }), run);
    return undefined;
  }
  run.status = `Lead is reviewing ${step.role}…`;
  chat.changed();
  const criteria = 'Pass only if the step did what its brief asked, consistently with the request, without obvious regressions or missing pieces. Otherwise answer changes and say what is missing. Reply in the user\'s language.';
  const tree = chat.treeFor(record, step);
  let gate: StepGate;
  try {
    // The reviewer judges what the extension measured in the worktree, not only what the worker says it did.
    const changes = tree ? gateChanges(await chat.host!.worktrees.changes(tree)) : undefined;
    const evidence = { request: record.request, step: { role: step.role, brief: step.brief, summary: step.summary, files: step.files }, changes };
    if (reviewer.kind === 'claude') {
      const stdout = await chat.work({
        executable: await chat.host!.executable(reviewer.profile.provider), profile: reviewer.profile, cwd: tree?.path ?? chat.host!.folder()!, role: 'Lead', mode: 'gate',
        prompt: JSON.stringify(evidence),
        system: `You review one step of an xDev Squad run. ${gateEvidence} ${!tree ? '' : readOnlyGitNote(reviewer.profile)
          ? `When "changes" is marked truncated, read the changed files themselves as well.${readOnlyGitNote(reviewer.profile)} `
          : 'Inspect the uncommitted changes yourself with git diff as well, always when "changes" is marked truncated. '}Do not edit files. ${criteria}`,
        settings: chat.host!.settings('Lead'), signal: run.signal, onActivity: chat.track(run, 'Lead', reviewer.name)
      });
      const verdict = parseGateOutput(stdout);
      gate = { verdict: verdict.verdict, reason: verdict.reason, by: reviewer.name };
      await chat.updateRun(id, saved => {
        saved.costUsd += verdict.costUsd;
        const used = verdict.usedTokens ?? verdict.tokens;
        if (used) saved.tokens = (saved.tokens ?? 0) + used;
      }, run);
    } else if (changes?.truncated) {
      // A text reviewer sees only what it is sent, so it cannot answer for the part that was cut.
      gate = { verdict: 'changes', reason: 'The changes are too large for a text-only reviewer to see in full. Review the step yourself.', by: reviewer.name };
    } else {
      const answer = await chatApi(reviewer.account, [
        { role: 'system', content: `You review one step of an xDev Squad run. ${textOnly} ${gateEvidence} ${criteria} Return only a JSON object {"verdict": "pass" | "changes", "reason": string}.` },
        { role: 'user', content: JSON.stringify(evidence) }
      ], { signal: run.signal });
      gate = { ...readGate(answer), by: reviewer.name };
    }
  } catch (error) {
    run.live = undefined;
    run.signal.throwIfAborted();
    gate = { verdict: 'changes', reason: `The AI review failed: ${error instanceof Error ? error.message : 'unknown error'}`, by: reviewer.name };
  }
  run.live = undefined;
  run.signal.throwIfAborted();
  await chat.updateRun(id, (saved, state) => {
    saved.steps[index].gate = gate;
    state.entries.push({
      author: 'Lead', run: id, profile: `${reviewer.name} · AI review`,
      text: `${step.role}: ${gate.verdict === 'pass' ? 'pass' : 'changes requested'}. ${gate.reason}`
    });
  }, run);
  return gate.verdict;
}

/**
 * Marks the current Claude Code step as handed to an interactive terminal and returns what to open.
 *
 * The terminal gets the knowledge repository as a headless worker does (`work`): to read, closed to edits by the same
 * rules, and named in its instructions; or not at all when no rule can close it, and the person reads why, once. The
 * person can have any role edit in the terminal, so the rules must leave the worktree open whatever the role. What git
 * sees of the folder now is kept on the step, for Mark step done to compare, or what it saw when a session of the step
 * still open was resumed in a terminal (`resumeKnowledge`); a folder git cannot describe now is not given, since a
 * change to it could not be seen. `cmdScript`: Claude Code starts through cmd.exe (a `.cmd` install on Windows), which
 * cannot be given a path with one of `cmdRefuses`, so such a folder is not given either.
 */
export async function startTerminalStep(chat: SquadChat, id: unknown, briefInput?: unknown, cmdScript = false) {
  chat.requireRunIdle(id);
  const { record, index, step } = chat.activeRun(id);
  chat.requireNotInTerminal(step);
  chat.requireNotChecking(record.id);
  const brief = chat.briefFrom(briefInput, step.brief);
  const agent = chat.verify(step, await chat.directory());
  const tree = chat.treeFor(record, step);
  if (agent.kind !== 'claude' || agent.profile.provider !== 'claude' || !tree) throw new Error('Only Claude Code steps can continue in a terminal.');
  if (step.resolves) throw new Error('A step that merges a left-out run works headless, because Squad opens and commits its merge. Run it headless, or skip it and merge the branch by hand.');
  await chat.host?.prepare?.();
  const context = chat.stepContext(record, index);
  const prompt = [
    `Task for ${step.role}: ${brief}`,
    `Original request: ${record.request}`,
    context.previous.length ? `Earlier steps:\n${context.previous.map(item => `- ${item.role}: ${item.summary}`).join('\n')}` : '',
    context.memory ? `Team memory:\n${context.memory.map(note => `- ${note}`).join('\n')}` : '',
    'Work in this git worktree. Do not commit or push; xDev commits when the run finishes.'
  ].filter(Boolean).join('\n\n');
  const found = await chat.host?.knowledge?.().catch(() => undefined);
  const knowledge = found && existsSync(found.root) ? found : undefined;
  const closed = knowledge && (cannotClose(knowledge.root, tree.path) ?? (cmdScript && cmdRefuses.test(knowledge.root) ? 'path' : undefined));
  const look = knowledge && !closed ? await chat.host?.fingerprint?.(knowledge.root).catch(() => undefined) : undefined;
  const open = closed ?? (knowledge && look === undefined ? 'unchecked' : undefined);
  const told = open ? undefined : knowledge;
  const key = knowledge && open ? `${open}:${knowledge.root}` : '';
  await chat.updateRun(record.id, (saved, state) => {
    // While the above was awaited, another click, an MCP client, or a headless start may have taken the step.
    chat.requireRunIdle(record.id);
    const now = saved.steps[index];
    if (saved.status !== 'active' || chat.currentStep(saved) !== index || now.status !== step.status) {
      chat.requireNotInTerminal(now);
      throw new Error(`${step.role} changed while its terminal was being prepared. Look at the run, then try again.`);
    }
    // A session of this step resumed in a terminal of this window and still open with the folder leaves its look to the
    // step, which compares for both: what the session changed before the step's terminal opened is said, and said once.
    const resumed = told && chat.resumed.find(kept => kept.closed === undefined && kept.run === record.id
      && sameFolder(kept.root, told.root) && stepsOf(saved, kept.sessionId).includes(index));
    Object.assign(now, { brief, status: 'terminal', knowledge: told && look !== undefined ? { root: told.root, look: resumed ? resumed.look : look } : undefined });
    if (open && !chat.withheld.has(key)) {
      chat.withheld.add(key);
      state.entries.push({ author: 'Squad', text: knowledgeWithheld[open] });
    }
    state.entries.push({ author: 'Squad', run: record.id, text: `${step.role} continues in a terminal with ${agent.name}. Click Mark step done when you finish.` });
  });
  const given: TerminalKnowledge = told ? { given: true, folder: told.root } : { given: false, reason: open ? knowledgeWithheld[open] : 'No knowledge repository is in use in this window.' };
  return {
    profile: agent.profile, cwd: tree.path, prompt, system: told ? `${workerInstructions[step.role]}\n\n${told.context}` : workerInstructions[step.role],
    role: step.role, name: agent.name, readDirs: told ? [told.root] : [], knowledge: given
  };
}

/** The indexes of the steps whose workers ran a worker session; none for a session kept by an earlier version. */
function stepsOf(record: RunRecord, sessionId: string): number[] {
  return record.sessions.flatMap(part => part.sessionId === sessionId && part.step !== undefined ? [part.step] : []);
}

/**
 * The sessions resumed in a terminal of this window with `root` that belong to step `index` of `saved`, the run `id` as
 * the write that is under way has it: those still open, and those that closed while the step waited in a terminal.
 */
function sessionsOfStep(chat: SquadChat, id: string, saved: RunRecord, index: number, root: string): ResumedSession[] {
  return chat.resumed.filter(kept => kept.run === id && sameFolder(kept.root, root) && stepsOf(saved, kept.sessionId).includes(index));
}

/** Counts looks and closed sessions in the order they happen, so that a look can tell which sessions it covers. */
let lookOrder = 0;

/**
 * What a Claude Code worker session resumed in a terminal gets of the knowledge repository: what a step continued in a
 * terminal gets (`startTerminalStep`), the folder to read under the same rules, or not at all, said once, when no rule
 * can close it or git cannot describe it now. Not the section of the instructions: Claude Code sends again the
 * instructions the session started with, which name the folder when its worker had it. So `closedDirs` holds what the
 * session gets the rules for without the folder to read: the folder in use, when git cannot describe it, a rule can
 * express it and the session's worker had it (a session kept by an earlier version is taken to have had it), and every
 * other folder a worker of the session was given that still exists and that a rule can close.
 *
 * `ended`, for the caller to call when the terminal closes, compares the folder with how it was when the terminal
 * opened, or when a step of the session was compared since (`stepCompared`), so that a change is said once. While a
 * step of the session is still in a terminal with the same folder, that step compares it later for both, and `ended`
 * says nothing. `cwd` is the worktree the terminal opens in.
 */
export async function resumeKnowledge(chat: SquadChat, id: unknown, sessionId: unknown, cwd: string, cmdScript = false): Promise<{
  readDirs: string[]; closedDirs: string[]; knowledge: TerminalKnowledge; ended?: () => Promise<void>;
}> {
  const record = chat.run(id);
  const parts = record?.sessions.filter(candidate => candidate.sessionId === sessionId) ?? [];
  if (!record || !parts.length) throw new Error('This worker session is no longer available.');
  // The folders the session's instructions may name besides the one in use now: one chosen before, or none now.
  const named = (now?: string) => [...new Set(parts.flatMap(part => part.knowledge ? [part.knowledge] : []))]
    .filter(dir => !(now && sameFolder(dir, now)) && existsSync(dir) && !cannotClose(dir, cwd) && !(cmdScript && cmdRefuses.test(dir)));
  const found = await chat.host?.knowledge?.().catch(() => undefined);
  const knowledge = found && existsSync(found.root) ? found : undefined;
  if (!knowledge) return { readDirs: [], closedDirs: named(), knowledge: { given: false, reason: 'No knowledge repository is in use in this window.' } };
  const closed = cannotClose(knowledge.root, cwd) ?? (cmdScript && cmdRefuses.test(knowledge.root) ? 'path' : undefined);
  const look = closed ? undefined : await chat.host?.fingerprint?.(knowledge.root).catch(() => undefined);
  // No rule can close the folder, or git cannot describe it now, so a change to it could not be seen.
  if (look === undefined) {
    const why = closed ?? 'unchecked';
    const reason = knowledgeWithheld[why];
    const key = `${why}:${knowledge.root}`;
    if (!chat.withheld.has(key)) {
      chat.withheld.add(key);
      await chat.write(state => { state.entries.push({ author: 'Squad', text: reason }); }).catch(() => undefined);
    }
    const had = parts.some(part => part.step === undefined || (part.knowledge !== undefined && sameFolder(part.knowledge, knowledge.root)));
    return { readDirs: [], closedDirs: [...(!closed && had ? [knowledge.root] : []), ...named(knowledge.root)], knowledge: { given: false, reason } };
  }
  const kept: ResumedSession = { run: record.id, sessionId: parts[0].sessionId, root: knowledge.root, look };
  chat.resumed.push(kept);
  return {
    readDirs: [knowledge.root], closedDirs: named(knowledge.root), knowledge: { given: true, folder: knowledge.root },
    ended: () => resumedSessionEnded(chat, kept, parts[0].role)
  };
}

/**
 * Compares the knowledge repository when a worker session resumed in a terminal ended, with how it was when the
 * terminal opened or a step of the session was compared since, and says in the chat when it changed or could not be
 * checked. Nothing while a step of the session is still in a terminal with the same folder: that step compares it later,
 * from before the session resumed (`startTerminalStep` takes the session's look), and the session is kept as closed
 * until then, so that a look taken before it closed is taken again (`checkedWrite`).
 */
export async function resumedSessionEnded(chat: SquadChat, kept: ResumedSession, role: Role): Promise<void> {
  if (!chat.resumed.includes(kept) || kept.closed !== undefined) return;
  // A write that ends a step of the session may be under way: what it saved decides.
  await chat.settled();
  const record = chat.run(kept.run);
  const waiting = record && stepsOf(record, kept.sessionId).some(index => {
    const step = record.steps[index];
    return step?.status === 'terminal' && !!step.knowledge && sameFolder(step.knowledge.root, kept.root);
  });
  if (waiting) {
    kept.closed = ++lookOrder;
    return;
  }
  const at = chat.resumed.indexOf(kept);
  if (at >= 0) chat.resumed.splice(at, 1);
  const look = await chat.host?.fingerprint?.(kept.root).catch(() => undefined);
  const notice = look === undefined ? knowledgeUnchecked(kept.root, `when the ${role} session resumed in a terminal ended`)
    : look !== kept.look ? knowledgeChanged(kept.root, `while the ${role} session resumed in a terminal was open`) : undefined;
  if (!notice) return;
  // The run may have been removed meanwhile: the chat still hears it.
  await chat.updateRun(kept.run, (_saved, state) => { state.entries.push({ author: 'Squad', run: kept.run, text: notice }); })
    .catch(() => chat.write(state => { state.entries.push({ author: 'Squad', text: notice }); }))
    .catch(() => undefined);
}

/**
 * What a step continued in a terminal was compared with: its folder, what git saw of it then (undefined when git could
 * not describe it), the line said, and `since`, where the look comes in the order of looks and closed sessions.
 */
interface TerminalCheck { root: string; look?: string; notice?: string; since: number }

/**
 * Compares the knowledge repository a step continued in a terminal keeps, when it was given one: the line the step ends
 * with says when git now sees the folder otherwise than when the terminal started, as a headless worker's step does, and
 * when git cannot describe it now, removed or no repository any more, that it could not be checked. Undefined for any
 * other step. Mark step done, Skip step, Finish run and Remove run each ask it (`checkedWrite`), so that no way of
 * ending such a step goes without the comparison.
 */
async function terminalCheck(chat: SquadChat, step: RunStep): Promise<TerminalCheck | undefined> {
  const kept = step.status === 'terminal' ? step.knowledge : undefined;
  if (!kept) return undefined;
  const since = ++lookOrder;
  const look = await chat.host?.fingerprint?.(kept.root).catch(() => undefined);
  return { root: kept.root, look, since, notice: look === undefined ? knowledgeUnchecked(kept.root) : look !== kept.look ? knowledgeChanged(kept.root) : undefined };
}

/** A check of a step in a terminal is older than what it must cover: the write is given up, and the step looked at again. */
class StaleCheck extends Error {}

/** What a step keeps of the knowledge repository, as a key: steps that keep the same are compared by one look. */
const keptKey = (kept: { root: string; look: string }) => `${kept.root}\n${kept.look}`;

/**
 * Ends steps continued in a terminal in one write of the run `id`, and compares the knowledge repository each keeps
 * (`terminalCheck`) just before that write. `change` gets the run as the write has it and the check of each of its steps
 * in a terminal by index, found by what the step keeps, so that a step put before another meanwhile changes nothing.
 * The check is looked at again, up to three times, when a step of the run in a terminal has none, or a session of it
 * closed after its look was taken: the session's last changes would not be covered. Within the write, every session of
 * a compared step moves on to the step's look (`stepCompared`), so that it says only what changes after.
 */
async function checkedWrite(
  chat: SquadChat, id: string, change: (saved: RunRecord | undefined, state: Thread, checks: ReadonlyMap<number, TerminalCheck>) => number[],
  write: (update: (state: Thread) => void) => Promise<void> = update => chat.write(update)
): Promise<void> {
  for (let tries = 1; ; tries++) {
    const looked = new Map<string, TerminalCheck>();
    for (const step of chat.run(id)?.steps ?? []) {
      if (step.status !== 'terminal' || !step.knowledge || looked.has(keptKey(step.knowledge))) continue;
      const check = await terminalCheck(chat, step);
      if (check) looked.set(keptKey(step.knowledge), check);
    }
    const strict = tries < 3;
    try {
      await write(state => {
        const saved = state.runs?.find(candidate => candidate.id === id);
        const checks = new Map<number, TerminalCheck>();
        for (const [index, step] of saved?.steps.entries() ?? []) {
          if (step.status !== 'terminal' || !step.knowledge) continue;
          const check = looked.get(keptKey(step.knowledge));
          const late = check && sessionsOfStep(chat, id, saved!, index, check.root).some(kept => kept.closed !== undefined && kept.closed > check.since);
          if (strict && (!check || late)) throw new StaleCheck();
          if (check) checks.set(index, check);
        }
        const compared = change(saved, state, checks);
        for (const index of compared) stepCompared(chat, id, saved!, index, checks.get(index)!);
      });
      return;
    } catch (error) {
      if (!(error instanceof StaleCheck)) throw error;
    }
  }
}

/**
 * Within the write that ends step `index` of `saved` continued in a terminal: a session of that step resumed in a
 * terminal of this window and still open compares from the step's look when it closes, since the step said what changed
 * before; one that closed while the step waited is covered by the step and is let go.
 */
function stepCompared(chat: SquadChat, id: string, saved: RunRecord, index: number, check: TerminalCheck): void {
  for (const kept of sessionsOfStep(chat, id, saved, index, check.root)) {
    if (kept.closed !== undefined) chat.resumed.splice(chat.resumed.indexOf(kept), 1);
    else if (check.look !== undefined) kept.look = check.look;
  }
}

/** Completes a step the user worked on in a terminal, with what `terminalCheck` says after its summary. */
export async function completeStep(chat: SquadChat, id: unknown, summaryInput?: unknown): Promise<void> {
  chat.requireRunIdle(id);
  chat.requireNotChecking(String(id), 'Mark the step done');
  const { record, index, step } = chat.activeRun(id);
  const notTerminal = 'Mark a step done only after continuing it in a terminal.';
  if (step.status !== 'terminal') throw new Error(notTerminal);
  const written = typeof summaryInput === 'string' && summaryInput.trim() ? summaryInput.trim().slice(0, 2_000) : 'Done in the terminal.';
  await checkedWrite(chat, record.id, (saved, state, checks) => {
    if (!saved) throw new Error('This run is no longer available.');
    // Git was asked in between: a second Mark step done must not close the step again.
    if (saved.steps[index]?.status !== 'terminal') throw new Error(notTerminal);
    const notice = checks.get(index)?.notice;
    const summary = notice ? withNotices(written, [notice]) : written;
    Object.assign(saved.steps[index], { status: 'done', summary, ended: Date.now(), knowledge: undefined });
    state.entries.push({ author: step.role, run: record.id, profile: `${step.profile} · terminal`, text: summary });
    return checks.has(index) ? [index] : [];
  });
  await chat.afterStep(record.id);
}

/**
 * Skips the current step. A step continued in a terminal that was given the knowledge repository is compared as at
 * Mark step done (`terminalCheck`): the line goes after the step's summary and after the chat's word that it was skipped.
 */
export async function skipStep(chat: SquadChat, id: unknown): Promise<void> {
  chat.requireRunIdle(id);
  chat.requireNotChecking(String(id), 'Skip the step');
  const { record, index, step } = chat.activeRun(id);
  await checkedWrite(chat, record.id, (saved, state, checks) => {
    if (!saved) throw new Error('This run is no longer available.');
    const now = saved.steps[index];
    // Git was asked in between: the step may have been marked done or skipped meanwhile.
    if (now?.status !== step.status) throw new Error(`${step.role} changed while it was being skipped. Look at the run, then try again.`);
    const notice = checks.get(index)?.notice;
    Object.assign(now, skipped(now, notice));
    state.entries.push({ author: 'Squad', run: record.id, text: notice ? `Skipped ${step.role}.\n${notice}` : `Skipped ${step.role}.` });
    return checks.has(index) ? [index] : [];
  });
  await chat.afterStep(record.id);
}

/** What a skipped step becomes: nothing is kept to compare, and the knowledge line, if any, follows its summary. */
function skipped(step: RunStep, notice: string | undefined): Partial<RunStep> {
  return { status: 'skipped', ...stoppedWork(step), knowledge: undefined, ...(notice ? { summary: withNotices(step.summary ?? '', [notice]) } : {}) };
}

/**
 * The write that removes the run `id`: its steps still in a terminal with the knowledge repository are compared as at
 * Finish run (`checkedWrite`), also for a session of theirs that closed while they waited, and `change` gets the lines
 * to say in the chat, since the run is gone.
 */
export async function removeChecked(chat: SquadChat, id: string, change: (state: Thread, lines: string[]) => void): Promise<void> {
  await checkedWrite(chat, id, (saved, state, checks) => {
    const name = saved ? runName(saved) : '';
    const lines = [...checks].flatMap(([index, check]) => {
      const role = saved!.steps[index].role;
      return check.look === undefined ? [knowledgeUnchecked(check.root, `when the run “${name}” was removed while ${role} was in a terminal`)]
        : check.notice ? [knowledgeChanged(check.root, `while ${role} was in a terminal of the run “${name}”, which was removed`)] : [];
    });
    change(state, lines);
    return [...checks.keys()];
  });
}

/** Ends the run now: remaining steps are skipped and the worktree is committed locally. */
export async function finish(chat: SquadChat, id: unknown): Promise<void> {
  chat.requireRunIdle(id);
  chat.requireNotChecking(String(id), 'Finish the run');
  const record = chat.run(id);
  if (!record || record.status !== 'active') throw new Error('This run is no longer active.');
  await chat.closeRun(record.id, 'stopped');
}

export async function afterStep(chat: SquadChat, id: string, run?: ActiveRun): Promise<void> {
  const record = chat.run(id);
  if (record && chat.currentStep(record) < 0) await chat.closeRun(id, 'done', run);
}

/**
 * The message of a run's commit in one repository: the one the last Implement step there wrote, else the run's name,
 * followed by the configured trailers.
 */
export function commitMessage(chat: SquadChat, record: RunRecord, tree: Pick<RunTree, 'target'>): string {
  const written = record.steps.filter(step => step.role === 'Implement' && step.status === 'done' && step.commitMessage
    && chat.treeFor(record, step)?.target === tree.target).pop()?.commitMessage;
  return withTrailers(written ?? runName(record), chat.host?.commitOptions?.().trailers ?? []);
}

export async function closeRun(chat: SquadChat, id: string, status: 'done' | 'stopped', run?: ActiveRun): Promise<void> {
  const record = chat.run(id);
  if (!record) return;
  const results = new Map<string, Awaited<ReturnType<WorkerHost['worktrees']['commit']>>>();
  const issues: string[] = [];
  const interrupted = record.steps.some(step => step.resolves);
  for (const tree of record.trees ?? []) {
    try {
      // A step that merges a left-out run closes or undoes its merge; one left open was interrupted.
      if (interrupted) await chat.host!.worktrees.abortMerge?.(tree);
      results.set(tree.target, await chat.host!.worktrees.commit(tree, chat.commitMessage(record, tree)));
    } catch (error) {
      issues.push(`${(record.trees?.length ?? 0) > 1 ? `${repoName(tree.target)}: ` : ''}${error instanceof Error ? error.message : 'Could not commit the worktree.'}`);
    }
  }
  await chat.stopServices(id, run);
  // A step still in a terminal is skipped below; with the knowledge repository it is compared as at Mark step done, after
  // the commits and the services, just before the write.
  await checkedWrite(chat, id, (saved, state, checks) => {
    if (!saved) throw new Error('This run is no longer available.');
    const remaining = saved.steps.some(step => step.status !== 'done' && step.status !== 'skipped');
    for (const [index, step] of saved.steps.entries()) {
      if (step.status === 'done' || step.status === 'skipped') continue;
      const notice = checks.get(index)?.notice;
      Object.assign(step, skipped(step, notice));
      if (notice) state.entries.push({ author: 'Squad', run: id, text: `Skipped ${step.role}.\n${notice}` });
    }
    for (const tree of saved.trees ?? []) {
      const changes = results.get(tree.target);
      if (changes) Object.assign(tree, { commit: changes.commit, stat: changes.stat, files: changes.files });
    }
    const wasFinished = saved.finished;
    Object.assign(saved, { status: remaining ? 'stopped' : status, finished: Date.now() });
    const files = (saved.trees ?? []).reduce((sum, tree) => sum + (tree.files ?? 0), 0);
    if (!wasFinished) {
      const ran = saved.steps.filter(step => step.attempts);
      state.history = [{
        time: saved.time, ms: Date.now() - saved.time, costUsd: saved.costUsd, steps: ran.length,
        attempts: ran.reduce((sum, step) => sum + (step.attempts ?? 0), 0),
        blocked: ran.filter(step => (step.problems ?? 0) > 0).length, files, repos: saved.trees?.length ?? 0
      }, ...(state.history ?? [])].slice(0, historyLimit);
    }
    const cost = [formatCost(saved.costUsd), formatTokens(saved.tokens ?? 0)].filter(Boolean).join(' · ');
    const trees = saved.trees ?? [];
    const committed = trees.filter(tree => tree.commit);
    const branch = trees[0]?.branch;
    const text = !branch ? `Run finished${cost ? ` · ${cost}` : ''}.`
      : issues.length && !committed.length ? `Could not commit the worktree: ${issues.join('; ')}`
        : committed.length
          ? `Committed ${files} changed file${files === 1 ? '' : 's'} to ${branch}${trees.length > 1 ? ` in ${committed.map(tree => repoName(tree.target)).join(', ')}` : ''}${cost ? ` · ${cost}` : ''}.${issues.length ? ` Not committed: ${issues.join('; ')}.` : ''} Review the run below, then merge, push, or remove it.`
          : `No file changes on ${branch}${cost ? ` · ${cost}` : ''}.`;
    state.entries.push({ author: 'Squad', run: id, text });
    completeBuild(state);
    return [...checks.keys()];
  }, update => chat.write(update, run));
}

function readGate(answer: string): { verdict: GateVerdict; reason: string } {
  const text = answer.trim();
  try {
    const value = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text) as { verdict?: unknown; reason?: unknown };
    if ((value.verdict === 'pass' || value.verdict === 'changes') && typeof value.reason === 'string') {
      return { verdict: value.verdict, reason: value.reason.trim().slice(0, 1_000) };
    }
  } catch {
    // Treated as a request for changes below.
  }
  return { verdict: 'changes', reason: 'The reviewer did not return a clear verdict.' };
}
