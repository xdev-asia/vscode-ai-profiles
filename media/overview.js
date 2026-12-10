// The overview webview: renders the picture the extension sends, and asks it to run one of a fixed set of
// commands when a button is pressed. The extension checks every command against its own list.
(() => {
  const vscode = acquireVsCodeApi();
  const $ = selector => document.querySelector(selector);
  const accountStates = { ok: 'OK', signIn: 'Sign-in required', nearLimit: 'Near limit', disabled: 'Disabled', unknown: 'No reading' };
  const runStates = { working: 'Working', blocked: 'Needs an answer', failed: 'Failed', waiting: 'Waiting to run', terminal: 'In a terminal', done: 'Done', stopped: 'Stopped' };

  const checkStates = { unchecked: 'not checked', passed: 'checked', failed: 'checks failed', overridden: 'merged unchecked' };
  // An overridden run says what the person went ahead with: a merge, a push, or both.
  const overriddenText = actions => (pushed => pushed && (actions ?? []).includes('merge') ? 'merged and pushed unchecked' : pushed ? 'pushed unchecked' : checkStates.overridden)((actions ?? []).includes('push'));
  // The words for a finished run's check state, the reasons as a tooltip; nothing for a run that has none.
  const checkWords = check => {
    if (!check) return [];
    const state = check.state === 'overridden' ? overriddenText(check.actions) : checkStates[check.state] ?? check.state;
    const words = element('span', 'check', ` · ${state}`);
    words.title = (check.reasons ?? []).join('\n');
    return [words];
  };

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const action = (command, label, arg) => {
    const button = element('button', 'link', label);
    button.type = 'button';
    button.dataset.command = command;
    if (arg !== undefined) button.dataset.arg = arg;
    return button;
  };
  const cell = (content, className) => {
    const td = element('td', className);
    if (content instanceof Node) td.append(content);
    else if (Array.isArray(content)) td.append(...content);
    else td.textContent = content ?? '';
    return td;
  };
  const when = text => {
    const time = new Date(text);
    if (Number.isNaN(time.getTime())) return '';
    return time.toDateString() === new Date().toDateString()
      ? time.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
      : time.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };

  /** Fills a table; with no rows, hides it and shows why. */
  const rows = (id, items, render, empty) => {
    const table = $(`#${id}`);
    const body = table.querySelector('tbody');
    body.replaceChildren(...items.map(item => {
      const row = element('tr');
      row.append(...render(item));
      return row;
    }));
    table.hidden = !items.length;
    const note = $(`[data-empty="${id}"]`);
    note.hidden = items.length > 0;
    note.textContent = empty;
  };

  const meter = window => {
    if (!window) return cell('–', 'subtle');
    const wrap = element('span', 'meter');
    const bar = element('span', `bar${window.usedPercent >= 90 ? ' high' : window.usedPercent >= 70 ? ' mid' : ''}`);
    bar.style.width = `${Math.min(100, Math.max(0, window.usedPercent))}%`;
    wrap.append(bar);
    wrap.setAttribute('role', 'img');
    wrap.setAttribute('aria-label', `${window.usedPercent}% used`);
    const td = cell([wrap, element('span', 'percent', `${window.usedPercent}%`)]);
    if (window.resetsAt) td.title = `Resets ${new Date(window.resetsAt).toLocaleString()}`;
    return td;
  };

  const pairs = (id, items) => {
    $(`#${id}`).replaceChildren(...items.flatMap(([name, value]) => [element('dt', '', name), element('dd', '', value)]));
  };

  const render = overview => {
    $('#updated').textContent = `Updated ${when(overview.generatedAt)}`;

    $('#attention').hidden = !overview.attention.length;
    $('#attention-list').replaceChildren(...overview.attention.map(text => element('li', '', text)));

    const { totals } = overview;
    const tiles = [
      ['Accounts', totals.accounts, totals.signIn ? `${totals.signIn} need sign-in` : totals.nearLimit ? `${totals.nearLimit} near limit` : 'all ready', totals.signIn || totals.nearLimit],
      ['AI terminals', totals.terminalsOpen, totals.terminalsClosed ? `${totals.terminalsClosed} not open` : 'open now', totals.terminalsClosed],
      ['Active runs', totals.runsActive, totals.runsBlocked ? `${totals.runsBlocked} need you` : `${totals.runsDone} done`, totals.runsBlocked],
      ['Workflow', overview.workflow ? `${overview.workflow.step}/${overview.workflow.total}` : '–', overview.workflow?.stage ?? (overview.workflow ? 'finished' : 'not started'), false],
      ['Run cost', `$${totals.costUsd.toFixed(2)}`, 'kept runs', false],
      ['MCP', overview.mcp?.running ? 'On' : 'Off', overview.mcp ? `${overview.mcp.tools} tools` : 'not available', false]
    ];
    $('#tiles').replaceChildren(...tiles.map(([label, value, note, warn]) => {
      const tile = element('li', `tile${warn ? ' warn' : ''}`);
      tile.append(element('span', 'tile-label', label), element('strong', 'tile-value', String(value)), element('span', 'tile-note subtle', note));
      return tile;
    }));

    const workflow = overview.workflow;
    $('#workflow-text').textContent = workflow
      ? [workflow.title, workflow.stage ? `Stage ${workflow.step + 1} of ${workflow.total}: ${workflow.stage}${workflow.hasDraft ? ' · draft waits for approval' : ''}` : 'Every stage is approved.'].filter(Boolean).join(' — ')
      : 'No SDLC workflow in this workspace yet. Start one from the workflow view.';
    $('#workflow-stages').replaceChildren(...(workflow?.stages ?? []).map((name, index) =>
      element('li', index < workflow.step ? 'stage done' : index === workflow.step ? 'stage current' : 'stage', name)));
    $('#workflow-stages').hidden = !workflow;
    $('#plan-text').hidden = !overview.plan;
    $('#plan-text').textContent = overview.plan
      ? `Plan waiting for approval: ${overview.plan.tasks.map(task => `${task.role}: ${task.brief}`).join(' · ')}` : '';

    rows('runs', overview.runs, run => [
      cell(run.title), cell([runStates[run.state] ?? run.state, ...checkWords(run.check)], `state state-${run.check?.state === 'failed' ? 'failed' : run.state}`), cell(run.question ? `${run.step} — ${run.question}` : run.step ?? ''),
      cell(run.branch ?? '', 'mono'), cell(run.costUsd ? `$${run.costUsd.toFixed(2)}` : '', 'number')
    ], 'No Squad runs yet. Ask Lead for a plan in Squad Chat, then approve it.');

    const usage = overview.usage;
    const amount = tokens => tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : String(tokens);
    const top = usage.groups[0];
    $('#usage-text').textContent = !usage.groups.length ? ''
      : `${usage.steps} step${usage.steps === 1 ? '' : 's'} ran in the kept runs${usage.costUsd ? ` for $${usage.costUsd.toFixed(2)}` : usage.tokens ? ` and used ${amount(usage.tokens)} tokens` : ''}.`
        + (top.share >= 50 && usage.groups.length > 1 ? ` ${top.role} on ${top.model} took ${top.share}%: a cheaper model or a lower effort there saves the most.` : '');
    rows('usage', usage.groups, group => [
      cell(group.role), cell(group.model, group.model === 'default' ? 'subtle' : 'mono'), cell(group.effort, group.effort === 'default' ? 'subtle' : ''),
      cell(group.attempts > group.steps ? `${group.steps} (${group.attempts} tries)` : String(group.steps), 'number'),
      cell(group.tokens ? amount(group.tokens) : '', 'number'), cell(group.costUsd ? `$${group.costUsd.toFixed(2)}` : '', 'number'),
      cell(group.minutes ? `${group.minutes} min` : '', 'number'), cell(`${group.share}%`, 'number')
    ], 'No step has run yet. Once steps run, this shows which role, model, and effort used the most.');

    rows('accounts', overview.accounts, account => [
      cell([element('strong', '', account.name), element('span', 'subtle', ` ${account.provider}${account.tags?.length ? ` · ${account.tags.map(tag => `#${tag}`).join(' ')}` : ''}`)]),
      cell(account.plan ?? ''), meter(account.windows.find(window => window.label === '5h')), meter(account.windows.find(window => window.label === '7d')),
      cell(accountStates[account.state] ?? account.state, `state state-${account.state}`),
      cell(account.state === 'signIn' ? action('xdevAi.signInTerminal', 'Sign in', account.id)
        : account.state === 'disabled' ? '' : action('xdevAi.openTerminal', 'Open terminal', account.id))
    ], 'No terminal accounts yet. Add one to open an AI terminal or run Squad workers.');

    rows('terminals', overview.terminals, terminal => [
      cell([element('strong', '', terminal.account), element('span', 'subtle', ` ${terminal.provider}`)]), cell(terminal.folder ?? '', 'mono'),
      cell(terminal.bypass ? 'Bypass' : 'Normal', terminal.bypass ? 'state state-nearLimit' : ''), cell(terminal.open ? 'Open' : 'Not open', terminal.open ? '' : 'state state-signIn'),
      cell(action('closeTerminal', terminal.open ? 'Close' : 'Forget', terminal.id))
    ], 'No AI terminals are open. The ones open when VS Code closes open again next time.');

    pairs('roles', overview.roles.map(item => [item.role, item.account ?? 'No account']));
    const { memory, skills, artifacts } = overview.library;
    $('#library').textContent = `${memory} memory notes · ${skills} skills · ${artifacts} shared artifacts`;
    $('#api-profiles').textContent = overview.apiProfiles.length
      ? `API profiles: ${overview.apiProfiles.map(profile => `${profile.name} (${profile.model})${profile.active ? ' · active' : ''}`).join(', ')}` : 'No API profiles.';

    const mcp = overview.mcp;
    pairs('mcp', mcp ? [
      ['Server', mcp.running ? `Running${mcp.url ? ` at ${mcp.url}` : ''}` : `Stopped${mcp.autoStart ? ' (starts with VS Code)' : ''}`],
      ['Accounts', mcp.accountControl], ['Squad', mcp.squadControl], ['Confirm in', mcp.confirmIn === 'client' ? 'the AI client' : 'VS Code'], ['Tools offered', String(mcp.tools)]
    ] : [['Server', 'Not available in this window']]);

    const team = overview.team;
    $('#team-text').textContent = !team.shared
      ? 'The team board is not shared in this window. Turn on xdevAi.squad.team.enabled to see every member’s machine here: their workflow stage, runs, and what waits for them.'
      : team.error ? `Last sync failed: ${team.error}`
        : `${team.requests.length ? `${team.requests.length} request${team.requests.length === 1 ? '' : 's'} from teammates wait for you. ` : ''}${team.syncedAt ? `Synced ${when(team.syncedAt)}.` : 'Not synced yet.'}`;
    $('#team-text').classList.toggle('state-failed', Boolean(team.shared && team.error));
    rows('team', team.members, member => {
      const counts = [
        member.runs.working ? `${member.runs.working} working` : '', member.runs.blocked ? `${member.runs.blocked} blocked` : '',
        member.runs.failed ? `${member.runs.failed} failed` : '', `${member.runs.active} active`, `${member.runs.done} done`
      ].filter(Boolean).join(' · ');
      const waiting = element('ul', 'waiting');
      waiting.append(...member.waiting.map(text => element('li', '', text)));
      return [
        cell([element('strong', '', member.name), element('span', 'subtle', member.me ? ' you' : '')]),
        cell(member.workflow ?? (member.planTasks ? 'Plan waiting' : '–')), cell(counts, member.runs.blocked || member.runs.failed ? 'state state-blocked' : ''),
        cell(member.waiting.length ? waiting : '–'), cell(`${when(member.updatedAt)}${member.stale ? ' · may be old' : ''}`, member.stale ? 'state state-unknown' : '')
      ];
    }, team.shared ? 'No member has published a board yet.' : '');
    $('[data-empty="team"]').hidden = !team.shared || team.members.length > 0;

    rows('activity', overview.activity, entry => [
      cell(when(entry.at)), cell(entry.source), cell(entry.action, 'mono'), cell(entry.ok ? 'ok' : `failed${entry.error ? `: ${entry.error}` : ''}`, entry.ok ? '' : 'state state-failed')
    ], 'Nothing has been recorded yet.');
  };

  document.addEventListener('click', event => {
    const button = event.target.closest?.('button[data-command]');
    if (!button) return;
    vscode.postMessage({ type: 'command', command: button.dataset.command, ...(button.dataset.arg === undefined ? {} : { arg: button.dataset.arg }) });
  });

  window.addEventListener('message', ({ data }) => {
    if (data?.type === 'overview') render(data.overview);
    else if (data?.type === 'error') $('#updated').textContent = data.error;
  });
  vscode.postMessage({ type: 'ready' });
})();
