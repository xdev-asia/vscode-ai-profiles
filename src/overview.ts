import type { AccountUsage } from './account-usage';
import type { AuditEntry } from './audit';
import type { HolderState } from './git-bash-holder';
import type { McpPanelState } from './mcp-control';
import { shownCheck, type RunCheck } from './run-check';
import type { RunRecord } from './squad-chat';
import { terminalProfileId, terminalProviders, type TerminalProfile } from './terminal-profiles';
import type { OpenTerminalInfo } from './terminal-restore';
import type { TeamMemberSummary } from './team-board';
import { stagesOf, workflowStage, type Workflow } from './workflow';

/** What the overview is built from. Collected by the extension; tests pass plain values. */
export interface OverviewSource {
  now?: number;
  /** `xdevAi.quotaAlertPercent`; 0 turns the quota warning off. */
  quotaAlertPercent: number;
  accounts: { profile: TerminalProfile; usage?: AccountUsage }[];
  apiProfiles: { name: string; provider: string; model: string; active: boolean }[];
  terminals: OpenTerminalInfo[];
  runs: RunRecord[];
  /** Runs with a step working now. */
  busyRuns: string[];
  /** The index of a run's current step. */
  currentStep(run: RunRecord): number;
  plan?: { id: string; jobs: { role: string; brief: string }[] };
  workflow?: Workflow;
  /** Other things that wait for the user, such as a knowledge repository that is behind its remote. */
  notices?: string[];
  roles: { role: string; account?: string }[];
  /** The model and effort configured for each role (`xdevAi.squad.workerModels`, `workerEfforts`), for steps that name none. */
  roleModels?: Record<string, string | undefined>;
  roleEfforts?: Record<string, string | undefined>;
  library: { memory: number; skills: number; artifacts: number };
  mcp?: McpPanelState;
  audit: AuditEntry[];
  /** The shared team board; absent while it is not shared in this window. */
  team?: {
    members: TeamMemberSummary[]; synced?: number; error?: string;
    /** Teammates' requests that wait for this member's answer. */
    requests: { from: string; summary: string }[];
  };
  /** The Git Bash holder of this window (git-bash-holder.ts) and since when it is in that state; absent where there is none. */
  gitBash?: { holder: HolderState; since: number };
}

export type AccountState = 'ok' | 'signIn' | 'nearLimit' | 'disabled' | 'unknown';
export type RunState = 'working' | 'blocked' | 'failed' | 'waiting' | 'terminal' | 'done' | 'stopped';

export interface Overview {
  generatedAt: string;
  /** What waits for the user, most urgent first. */
  attention: string[];
  totals: {
    accounts: number; signIn: number; nearLimit: number; terminalsOpen: number; terminalsClosed: number;
    runsActive: number; runsBlocked: number; runsDone: number; costUsd: number;
  };
  accounts: {
    id: string; name: string; provider: string; plan?: string; state: AccountState; tags?: string[];
    windows: { label: string; usedPercent: number; resetsAt?: string }[]; lastUsedAt?: string;
  }[];
  apiProfiles: OverviewSource['apiProfiles'];
  terminals: { id: string; accountId: string; account: string; provider: string; folder?: string; bypass: boolean; open: boolean }[];
  workflow: { stage: string | null; step: number; total: number; stages: string[]; hasDraft: boolean; planPending: boolean; title?: string } | null;
  plan: { id: string; tasks: { role: string; brief: string }[] } | null;
  roles: OverviewSource['roles'];
  runs: {
    id: string; title: string; status: RunRecord['status']; state: RunState; step?: string; question?: string;
    costUsd: number; branch?: string; startedAt: string;
    /** The check state of a run that is not active and has a worktree. */
    check?: RunCheck;
  }[];
  /**
   * Where the usage of the kept runs went: the steps that ran, grouped by role, model, and effort, the most
   * expensive group first. "default" is the CLI's own model or effort. Lead's planning is not a step and is left out.
   */
  usage: {
    costUsd: number; tokens: number; steps: number;
    groups: { role: string; model: string; effort: string; steps: number; attempts: number; costUsd: number; tokens: number; minutes: number; share: number }[];
  };
  library: OverviewSource['library'];
  mcp: { running: boolean; url?: string; accountControl: string; squadControl: string; confirmIn: string; autoStart: boolean; tools: number } | null;
  activity: { at: string; source: string; action: string; ok: boolean; error?: string }[];
  /** Every member's machine as the team branch shows it; `shared` is false while the board is not shared here. */
  team: {
    shared: boolean; syncedAt?: string; error?: string;
    members: {
      id: string; name: string; me: boolean; updatedAt: string; stale: boolean; workflow?: string; planTasks: number;
      runs: TeamMemberSummary['runs']; waiting: string[];
    }[];
    requests: { from: string; summary: string }[];
  };
  /**
   * On Windows, the one idle Git Bash process this window keeps so that Git Bash goes on starting: `up`, `starting`,
   * `stuck` (its last start ended with the "add_item" fault), `off` (xdevAi.gitBashHolder), or `none` (not Windows,
   * an untrusted workspace, no bash). `since` is when it came into that state.
   */
  gitBash: { holder: HolderState; since?: string };
}

function clip(text: string, limit: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= limit ? line : `${line.slice(0, limit - 1)}…`;
}

const iso = (time: number | undefined) => time ? new Date(time).toISOString() : undefined;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** One picture of the project in this window: accounts and quota, AI terminals, the workflow, runs, MCP, and recent changes. */
export function overviewData(source: OverviewSource): Overview {
  const now = source.now ?? Date.now();
  const names = new Map(source.accounts.map(({ profile }) => [terminalProfileId(profile), profile]));

  const accounts = source.accounts.map(({ profile, usage }) => {
    const windows = usage && !usage.signedOut ? usage.windows.filter(window => !window.resetsAt || window.resetsAt > now)
      .map(window => ({ label: window.label, usedPercent: Number(window.used.toFixed(1)), resetsAt: iso(window.resetsAt) })) : [];
    const highest = Math.max(-1, ...windows.map(window => window.usedPercent));
    const state: AccountState = profile.disabled ? 'disabled' : usage?.signedOut ? 'signIn'
      : source.quotaAlertPercent > 0 && highest >= source.quotaAlertPercent ? 'nearLimit' : usage ? 'ok' : 'unknown';
    return {
      id: terminalProfileId(profile), name: profile.name, provider: terminalProviders[profile.provider].name, plan: usage?.plan, state,
      tags: profile.tags, windows, lastUsedAt: iso(profile.lastUsedAt)
    };
  });

  const terminals = source.terminals.map(terminal => {
    const profile = names.get(terminal.account);
    return {
      id: terminal.id, accountId: terminal.account, account: profile?.name ?? 'Removed account',
      provider: profile ? terminalProviders[profile.provider].name : '', folder: terminal.folder, bypass: terminal.bypass, open: terminal.open
    };
  });

  const runs = source.runs.map(run => {
    const index = run.status === 'active' ? source.currentStep(run) : -1;
    const step = index >= 0 ? run.steps[index] : undefined;
    const state: RunState = run.status !== 'active' ? run.status
      : source.busyRuns.includes(run.id) ? 'working'
        : step?.status === 'blocked' ? 'blocked' : step?.status === 'failed' ? 'failed' : step?.status === 'terminal' ? 'terminal' : 'waiting';
    return {
      id: run.id, title: clip(run.title ?? run.prompt, 120), status: run.status, state,
      step: step ? `${step.role} (${index + 1}/${run.steps.length})` : undefined,
      question: state === 'blocked' && step?.question ? clip(step.question, 200) : undefined,
      costUsd: Number(run.costUsd.toFixed(4)), branch: run.trees?.[0]?.branch, startedAt: new Date(run.time).toISOString(),
      ...(check => check ? { check } : {})(shownCheck(run))
    };
  });

  const groups = new Map<string, Overview['usage']['groups'][number]>();
  for (const run of source.runs) {
    for (const step of run.steps) {
      // A step that never started used nothing.
      if (!step.attempts && !step.costUsd && !step.tokens && !step.ms) continue;
      const model = step.model ?? source.roleModels?.[step.role] ?? 'default';
      const effort = step.effort ?? source.roleEfforts?.[step.role] ?? 'default';
      const key = `${step.role}\n${model}\n${effort}`;
      const group = groups.get(key) ?? { role: step.role, model, effort, steps: 0, attempts: 0, costUsd: 0, tokens: 0, minutes: 0, share: 0 };
      group.steps++;
      group.attempts += step.attempts ?? 1;
      group.costUsd += step.costUsd ?? 0;
      group.tokens += step.tokens ?? 0;
      group.minutes += (step.ms ?? 0) / 60_000;
      groups.set(key, group);
    }
  }
  const used = [...groups.values()];
  const usedCost = used.reduce((sum, group) => sum + group.costUsd, 0);
  const usedTokens = used.reduce((sum, group) => sum + group.tokens, 0);
  // A CLI reports a cost or tokens; the share is of whichever the kept runs have.
  const weight = (group: typeof used[number]) => usedCost > 0 ? group.costUsd : group.tokens;
  const whole = used.reduce((sum, group) => sum + weight(group), 0);
  const usage: Overview['usage'] = {
    costUsd: Number(usedCost.toFixed(4)), tokens: usedTokens, steps: used.reduce((sum, group) => sum + group.steps, 0),
    groups: used.sort((a, b) => weight(b) - weight(a) || b.minutes - a.minutes).map(group => ({
      ...group, costUsd: Number(group.costUsd.toFixed(4)), minutes: Number(group.minutes.toFixed(1)), share: whole > 0 ? Math.round(weight(group) / whole * 100) : 0
    }))
  };

  const stage = workflowStage(source.workflow);
  const workflow = source.workflow ? {
    stage: stage?.name ?? null, step: source.workflow.approved.length, total: stagesOf(source.workflow).length,
    stages: stagesOf(source.workflow).map(item => item.name), hasDraft: Boolean(source.workflow.draft), planPending: Boolean(source.workflow.planId),
    title: source.workflow.issue?.title ?? (clip(source.workflow.brief, 120) || undefined)
  } : null;

  const count = (state: AccountState) => accounts.filter(account => account.state === state).length;
  const blocked = runs.filter(run => run.state === 'blocked' || run.state === 'failed');
  const closed = terminals.filter(terminal => !terminal.open).length;
  const team: Overview['team'] = source.team ? {
    shared: true, syncedAt: iso(source.team.synced), error: source.team.error,
    members: source.team.members.map(member => ({
      id: member.id, name: member.name, me: member.me, updatedAt: new Date(member.updated).toISOString(), stale: member.stale,
      workflow: member.workflow ? [
        member.workflow.stage ? `${member.workflow.stage} (${member.workflow.step + 1}/${member.workflow.stages})` : 'Finished', member.workflow.issue
      ].filter(Boolean).join(' · ') : undefined,
      planTasks: member.planTasks, runs: member.runs, waiting: member.waiting
    })),
    requests: source.team.requests.map(request => ({ from: request.from, summary: clip(request.summary, 300) }))
  } : { shared: false, members: [], requests: [] };
  const attention = [
    ...team.requests.map(request => `${request.from} asks you: ${request.summary}`),
    ...blocked.map(run => `${run.step ?? 'A step'} of “${clip(run.title, 60)}” ${run.state === 'blocked' ? `asks: ${run.question ?? 'needs an answer'}` : 'failed'}`),
    ...source.runs.flatMap((run, index) => runs[index].check?.state === 'failed' && !(run.trees ?? []).some(tree => tree.merged)
      ? [`Checks failed: ${clip(runs[index].title, 60)}`] : []),
    ...(source.plan ? [`A plan of ${plural(source.plan.jobs.length, 'task')} waits for approval`] : []),
    ...(workflow?.hasDraft && workflow.stage ? [`The ${workflow.stage} stage has a draft to approve`] : []),
    ...accounts.filter(account => account.state === 'signIn').map(account => `${account.name} needs sign-in`),
    ...accounts.filter(account => account.state === 'nearLimit').map(account =>
      `${account.name} is at ${Math.max(...account.windows.map(window => window.usedPercent))}% of its quota`),
    ...(closed ? [`${plural(closed, 'AI terminal')} from the last session ${closed === 1 ? 'is' : 'are'} not open`] : []),
    ...(source.notices ?? []).map(notice => clip(notice, 200))
  ];

  return {
    generatedAt: new Date(now).toISOString(),
    attention,
    totals: {
      accounts: accounts.length, signIn: count('signIn'), nearLimit: count('nearLimit'),
      terminalsOpen: terminals.length - closed, terminalsClosed: closed,
      runsActive: runs.filter(run => run.status === 'active').length, runsBlocked: blocked.length,
      runsDone: runs.filter(run => run.status === 'done').length, costUsd: Number(runs.reduce((sum, run) => sum + run.costUsd, 0).toFixed(2))
    },
    accounts, apiProfiles: source.apiProfiles, terminals, workflow,
    plan: source.plan ? { id: source.plan.id, tasks: source.plan.jobs.map(job => ({ role: job.role, brief: clip(job.brief, 160) })) } : null,
    roles: source.roles, runs, usage, library: source.library,
    mcp: source.mcp ? {
      running: source.mcp.running, url: source.mcp.url, accountControl: source.mcp.accountControl, squadControl: source.mcp.squadControl,
      confirmIn: source.mcp.confirmIn, autoStart: source.mcp.autoStart, tools: source.mcp.tools.length
    } : null,
    activity: source.audit.slice(-20).reverse().map(({ at, source: by, action, ok, error }) => ({ at, source: by, action, ok, error })),
    team,
    gitBash: source.gitBash ? { holder: source.gitBash.holder, since: iso(source.gitBash.since) } : { holder: 'none' }
  };
}

/** The overview page. Kept free of the VS Code API so tests can render it. */
export function overviewPage({ cspSource, nonce, script, style }: { cspSource: string; nonce: string; script: string; style: string }): string {
  const section = (id: string, title: string, actions: string, body: string) => `
    <section class="panel" aria-labelledby="${id}-title">
      <header class="panel-head"><h2 id="${id}-title">${title}</h2><span class="actions">${actions}</span></header>
      ${body}
    </section>`;
  const button = (command: string, label: string) => `<button class="link" type="button" data-command="${command}">${label}</button>`;
  const table = (id: string, columns: string[]) => `
      <table id="${id}"><thead><tr>${columns.map(column => `<th scope="col">${column}</th>`).join('')}</tr></thead><tbody></tbody></table>
      <p class="subtle empty" data-empty="${id}" hidden></p>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}'">
  <link rel="stylesheet" href="${style}">
  <title>xDev AI Overview</title>
</head>
<body>
  <header class="top">
    <h1>Project overview</h1>
    <p id="updated" class="subtle" role="status" aria-live="polite">Loading…</p>
    <button class="link" type="button" data-command="refresh">Refresh</button>
  </header>
  <section id="attention" class="attention" aria-labelledby="attention-title" hidden>
    <h2 id="attention-title">Needs you</h2>
    <ul id="attention-list"></ul>
  </section>
  <ul id="tiles" class="tiles" aria-label="Totals"></ul>
  <main class="grid">${section('workflow', 'SDLC workflow', button('xdevAi.squad.workflow', 'Open workflow') + button('xdevAi.sdlc.report', 'Report'), `
      <p id="workflow-text" class="subtle"></p>
      <ol id="workflow-stages" class="stages"></ol>
      <p id="plan-text" class="subtle" hidden></p>`)}${section('runs', 'Squad runs', button('xdevAi.squad.board', 'Open board') + button('xdevAi.squad.open', 'Open Squad'),
    table('runs', ['Run', 'State', 'Step', 'Branch', 'Cost']))}${section('usage', 'Where usage went', button('xdevAi.squad.project', 'Project settings'), `
      <p id="usage-text" class="subtle"></p>${table('usage', ['Role', 'Model', 'Effort', 'Steps', 'Tokens', 'Cost', 'Time', 'Share'])}`)}${section('accounts', 'Terminal accounts',
    button('xdevAi.checkAccountHealth', 'Check health') + button('xdevAi.addAiAccount', 'Add account'), table('accounts', ['Account', 'Plan', '5h', 'Week', 'State', '']))}${section('terminals', 'AI terminals',
    button('reopenTerminals', 'Reopen closed'), table('terminals', ['Account', 'Folder', 'Mode', 'State', '']))}${section('roles', 'Roles and library',
    button('xdevAi.squad.memory', 'Memory') + button('xdevAi.squad.customizations', 'Skills and tools') + button('xdevAi.squad.project', 'Project settings'), `
      <dl id="roles" class="pairs"></dl>
      <p id="library" class="subtle"></p>
      <p id="api-profiles" class="subtle"></p>`)}${section('mcp', 'MCP', button('xdevAi.manageMcp', 'Manage MCP'), `
      <dl id="mcp" class="pairs"></dl>`)}${section('team', 'Team', button('teamSync', 'Sync now') + button('xdevAi.squad.board', 'Open board') + button('teamSettings', 'Team settings'), `
      <p id="team-text" class="subtle"></p>${table('team', ['Member', 'Workflow', 'Runs', 'Waiting there', 'Updated'])}`)}${section('activity', 'Recent changes', button('xdevAi.showAuditLog', 'Audit log'), table('activity', ['When', 'By', 'Action', 'Result']))}
  </main>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}
