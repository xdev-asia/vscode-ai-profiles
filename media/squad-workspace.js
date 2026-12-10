function mountSquadWorkspace(vscode) {
  const byId = id => document.getElementById(id);
  let steps = [...byId('workflow-stages').children];
  const output = byId('workflow-output');
  const skills = byId('skills');
  const skillForm = byId('skill-form');
  const tools = [...byId('squad-tools').querySelectorAll('input')];
  let state;
  let pending;
  let stageKey;
  let savedDraft;
  let skillId;
  let memoryId;

  function stageList(workflow) {
    const stages = state.teamChat.workflowStages ?? [];
    if (stages.map(stage => stage.name).join('|') !== steps.map(element => element.dataset.stage).join('|')) {
      byId('workflow-stages').replaceChildren(...stages.map(stage => {
        const item = document.createElement('li');
        Object.assign(item.dataset, { stage: stage.name, role: stage.role, kind: stage.kind });
        const name = document.createElement('strong');
        const role = document.createElement('small');
        name.textContent = stage.name;
        role.textContent = stage.role;
        item.append(name, role);
        return item;
      }));
      steps = [...byId('workflow-stages').children];
    }
    return stages;
  }

  function listItem(className, text, detail) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    if (className) label.className = className;
    label.textContent = text;
    item.append(label);
    if (detail) {
      const more = document.createElement('details');
      const summary = document.createElement('summary');
      const pre = document.createElement('pre');
      summary.textContent = 'Output';
      pre.textContent = detail;
      more.append(summary, pre);
      item.append(more);
    }
    return item;
  }

  function renderWorkflow() {
    const { workflow, busy, plan, status, workflowIssue, runs = [] } = state.teamChat;
    const stages = stageList(workflow);
    const step = workflow?.approved.length ?? 0;
    const stage = workflow ? stages[step] : undefined;
    const kind = stage?.kind ?? 'text';
    const key = workflow ? `${workflow.id}:${step}` : '';
    if (key !== stageKey || (workflow?.draft !== savedDraft && output.value === (savedDraft ?? ''))) {
      output.value = workflow?.draft ?? '';
    }
    savedDraft = workflow?.draft;
    steps.forEach((element, index) => {
      element.classList.toggle('approved', Boolean(workflow) && index < step);
      element.classList.toggle('override', Boolean(workflow?.log?.[index]?.override));
      element.setAttribute('aria-label', workflow && index < step ? `${element.dataset.stage} (approved)` : element.dataset.stage);
      if (workflow && index === step) element.setAttribute('aria-current', 'step');
      else element.removeAttribute('aria-current');
    });
    byId('workflow-start').hidden = Boolean(workflow);
    byId('workflow-start').querySelector('button').disabled = busy || Boolean(pending);
    byId('workflow-current').hidden = !workflow;
    byId('workflow-results').hidden = !workflow || step === 0;
    if (stageKey !== key) {
      stageKey = key;
      byId('workflow-artifacts').replaceChildren(...(workflow?.approved ?? []).map((result, index) => {
        const item = document.createElement('details');
        const title = document.createElement('summary');
        const text = document.createElement('p');
        const record = workflow.log?.[index];
        title.textContent = `${stages[index]?.name ?? `Stage ${index + 1}`}${record?.by === 'auto' ? ' · completed by Squad' : ''}${record?.override ? ' · failing checks' : ''}`;
        text.textContent = result;
        text.className = 'preserve-lines';
        item.append(title, text);
        return item;
      }));
    }
    const requirements = workflow?.requirements ?? [];
    byId('workflow-requirements').hidden = !requirements.length;
    byId('workflow-requirement-list').replaceChildren(...requirements.map(item => listItem('', `${item.id}: ${item.text}`)));

    const linked = (workflow?.runs ?? []).map(id => runs.find(run => run.id === id)).filter(Boolean);
    byId('workflow-runs').hidden = !linked.length || (kind !== 'build' && kind !== 'verify' && kind !== 'release');
    byId('workflow-runs').replaceChildren(...linked.map(run => {
      const done = run.steps.filter(item => item.status === 'done' || item.status === 'skipped').length;
      const branch = run.trees?.[0]?.branch;
      return listItem(run.status === 'active' ? '' : 'pass',
        `${run.title || run.prompt.slice(0, 80)} · ${run.status} · ${done}/${run.steps.length} steps${branch ? ` · ${branch}` : ''}`);
    }));
    const checks = kind === 'verify' ? workflow?.checks ?? [] : [];
    byId('workflow-checks').hidden = !checks.length;
    byId('workflow-checks').replaceChildren(...checks.map(check => listItem(check.ok ? 'pass' : 'fail',
      `${check.ok ? '✓' : '✗'} ${check.command}${check.repo !== '.' ? ` (${check.repo})` : ''} · ${check.code === null ? 'stopped' : `exit ${check.code}`} · ${(check.ms / 1000).toFixed(1)}s`,
      check.ok ? '' : check.output)));

    byId('workflow-title').textContent = stage ? `${stage.name} · ${stage.role}` : 'Workflow complete';
    byId('workflow-instruction').textContent = stage?.instruction ?? (workflow ? 'All stages are approved. Open the report for traceability, then push the branch under Chat → Worker runs.' : '');
    byId('workflow-project').textContent = workflow?.brief ?? '';
    const issue = workflow?.issue;
    const failedComment = workflow?.issueComments?.filter(item => item.error).at(-1);
    byId('workflow-issue-link').hidden = !issue;
    byId('workflow-issue-link').textContent = issue ? `Issue ${issue.repo}#${issue.number} · ${issue.title}${failedComment ? ` · last comment failed: ${failedComment.error}` : workflow.issueComments?.length ? ` · ${workflow.issueComments.length} comment${workflow.issueComments.length === 1 ? '' : 's'} written` : ''}` : '';
    byId('workflow-actions').hidden = !stage;
    byId('workflow-approve').hidden = !stage || (kind === 'plan' && Boolean(workflow?.planId));
    byId('workflow-reset').disabled = busy || Boolean(pending);
    byId('workflow-copy').disabled = Boolean(pending);
    byId('workflow-copy').hidden = kind === 'build' || kind === 'verify';
    byId('workflow-stop').hidden = !busy;
    byId('workflow-stop').disabled = Boolean(pending);
    byId('workflow-chat').hidden = !(kind === 'plan' || kind === 'build');
    const profile = state.accounts.find(candidate => candidate.id === state.seats[stage?.role]?.account);
    const canDraft = kind === 'verify' || kind === 'plan' ? Boolean(profile) || kind === 'verify'
      : kind === 'release' ? true : kind === 'text' ? Boolean(profile) : false;
    const draft = byId('workflow-draft');
    draft.hidden = kind === 'build';
    draft.disabled = busy || Boolean(plan || pending) || !canDraft || (kind === 'plan' && Boolean(workflow?.planId));
    draft.textContent = kind === 'plan' ? 'Plan with Lead' : kind === 'verify' ? (checks.length ? 'Run checks again' : 'Run checks')
      : workflow?.draft ? 'Draft again with AI' : kind === 'release' && !profile ? 'Draft from results' : 'Draft with AI';
    draft.dataset.action = kind === 'plan' ? 'plan' : kind === 'verify' ? 'verify' : 'draft';
    output.readOnly = busy || Boolean(pending);
    const failing = kind === 'verify' && (!checks.length || checks.some(check => !check.ok));
    byId('workflow-override').hidden = !failing || !output.value.trim();
    byId('workflow-approve-button').textContent = kind === 'release' ? 'Approve and commit changelog'
      : kind === 'plan' || kind === 'build' ? 'Approve result made outside Squad' : 'Approve stage';
    const hint = !stage ? ''
      : kind === 'plan' ? (workflow.planId ? 'Lead\'s plan is waiting in Chat. Approve it there to start Build.' : plan ? 'Approve or discard the pending plan in Chat first.' : profile ? `Lead (${profile.name}) turns the requirements and design into Squad tasks.` : 'Assign an account to Lead under Roles.')
        : kind === 'build' ? (linked.length ? 'Run each step under Chat → Worker runs. Build completes when the run finishes.' : 'No run is linked. Approve a result made outside Squad to continue.')
          : kind === 'verify' ? (checks.length ? `${checks.filter(check => check.ok).length} of ${checks.length} checks passed.` : 'Runs xdevAi.sdlc.verifyCommands on the run worktrees.')
            : kind === 'release' ? 'Approving writes the entry to CHANGELOG.md on the run branch and commits it.'
              : plan ? 'Approve or discard the pending plan in Chat before drafting.'
                : profile ? `Drafts use ${profile.name} · ${profile.detail}` : `Assign an API profile or Claude Code account to ${stage.role} under Roles, or copy the brief to a terminal.`;
    byId('workflow-status').textContent = status || (stage ? workflowIssue || hint : '');
    updateApprove();
  }

  function updateApprove() {
    const workflow = state?.teamChat.workflow;
    const kind = workflow && state.teamChat.workflowStages?.[workflow.approved.length]?.kind;
    const failing = kind === 'verify' && (!workflow.checks?.length || workflow.checks.some(check => !check.ok));
    byId('workflow-approve-button').disabled = !workflow || output.readOnly || !output.value.trim() || failing;
    byId('workflow-override').hidden = !failing || !output.value.trim();
    byId('workflow-override').disabled = output.readOnly;
  }

  function renderCustomizations() {
    const { skills: savedSkills, disabledTools } = state.customizations;
    const nativeTools = state.nativeChatTools;
    skills.replaceChildren(...savedSkills.map(skill => {
      const row = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = `${skill.name} · ${skill.enabled ? 'Enabled' : 'Disabled'}`;
      if (skill.description) label.title = skill.description;
      const actions = document.createElement('div');
      actions.className = 'actions';
      for (const [text, handler] of [
        ['Edit', () => editSkill(skill)],
        ['Delete', () => send('removeSkill', { id: skill.id })]
      ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = text;
        button.setAttribute('aria-label', `${text} ${skill.name}`);
        button.disabled = Boolean(pending);
        button.addEventListener('click', handler);
        actions.append(button);
      }
      row.append(label, actions);
      return row;
    }));
    byId('add-skill').disabled = Boolean(pending);
    for (const control of skillForm.elements) control.disabled = Boolean(pending);
    byId('tool-hint').textContent = nativeTools.length
      ? 'Set which xDev tools Copilot can call. The SDLC switch also controls the MCP workflow tools.'
      : 'The SDLC switch controls MCP workflow access. Copilot tools require a supported chat session.';
    byId('native-customizations').hidden = !nativeTools.length;
    byId('native-tools').disabled = byId('native-skills').disabled = Boolean(pending);
    byId('manage-mcp').disabled = Boolean(pending);
    const sync = state.sync ?? {};
    const claudeAccounts = state.accounts.filter(profile => profile.detail === 'Claude Code').length;
    byId('sync-profiles').textContent = sync.profiles
      ? `Enabled skills are copied to ${claudeAccounts} Claude Code account${claudeAccounts === 1 ? '' : 's'} as xdev-* skills when you save them and before each run.`
      : 'Copying skills to Claude Code accounts is off (xdevAi.squad.syncSkillsToProfiles).';
    byId('sync-folder').textContent = sync.folder
      ? `Sync folder: ${sync.folder}. Skills go to skills/<name>/SKILL.md and memory to memory/squad-memory.json. In a git folder xDev pulls, commits, and asks before pushing.`
      : 'Choose a sync folder, such as a clone of your team docs repository, to share skills and memory across machines and teammates.';
    const last = state.customizations.lastSync;
    byId('sync-last').textContent = last ? `Last sync ${new Date(last.time).toLocaleString()}: ${last.summary}` : '';
    byId('sync-now').textContent = sync.folder ? 'Sync with folder' : 'Choose sync folder…';
    for (const id of ['sync-now', 'sync-accounts', 'squad-settings']) byId(id).disabled = Boolean(pending);
    for (const tool of tools) {
      const available = tool.id === 'xdev_sdlc' || nativeTools.includes(tool.id);
      tool.disabled = !available || Boolean(pending);
      tool.checked = available && !disabledTools.includes(tool.id);
    }
  }

  const mcpHints = {
    accountControl: {
      off: 'Clients get no account tools.',
      read: 'Clients list accounts, sign-in state, and quota, and ask which account has the most quota left.',
      manage: 'Clients also rename, tag, disable, and open accounts and set the Squad pool. Sign-in, bypass sessions, and deletion ask you first.'
    },
    squadControl: {
      off: 'Clients get no Squad tools.',
      read: 'Clients see the plan, runs, results, and diffs.',
      run: 'Clients act as the lead: they hand tasks to your Claude Code accounts and run worker steps. Merging, pushing, and deploying stay in VS Code.'
    },
    confirmIn: {
      vscode: 'A dialog in VS Code asks you. A client cannot answer it, so choose this when you sit here.',
      client: 'The AI client asks you, and a notification in VS Code also works. Keep permission prompts on in that client.'
    }
  };

  function renderMcp() {
    const mcp = state.mcp;
    const busy = Boolean(pending);
    const usable = Boolean(mcp?.ready);
    byId('mcp-status').textContent = !mcp ? '' : mcp.running ? 'Running' : 'Stopped';
    byId('mcp-status').classList.toggle('on', Boolean(mcp?.running));
    byId('mcp-summary').textContent = !mcp ? 'xDev AI MCP is not available in this window.'
      : !mcp.ready ? 'Open a trusted workspace folder to use xDev AI MCP.'
        : mcp.running ? `Running at ${mcp.url}. ${mcp.tools.length} tools are available to connected clients.`
          : 'Stopped. AI clients cannot reach xDev AI.';
    byId('mcp-folder').textContent = !usable ? ''
      : mcp.folderSetUp ? `.mcp.json in ${mcp.folder} has the xDev AI server. Claude Code sessions that xDev AI opens in this folder connect by themselves; the file holds no token.`
        : `Not set up for ${mcp.folder} yet. Set up asks what clients may do, keeps a fixed port, starts the server, and adds it to .mcp.json without the token.`;
    const folders = Array.isArray(mcp?.folders) && mcp.folders.length > 1 ? mcp.folders : [];
    if (usable && folders.length) {
      byId('mcp-folder').textContent = `${folders.filter(folder => folder.setUp).length} of ${folders.length} folders have the xDev AI server in .mcp.json. Set up asks which folder gets the .mcp.json; what clients may do applies to every folder.`;
    }
    byId('mcp-folders').hidden = !(usable && folders.length);
    byId('mcp-folders').replaceChildren(...(usable ? folders : []).map(folder => {
      const item = document.createElement('li');
      item.textContent = `${folder.name}: ${folder.setUp ? 'set up' : 'not set up'}`;
      return item;
    }));
    byId('mcp-setup').textContent = folders.length ? 'Set up a folder…' : mcp?.folderSetUp ? 'Set up again' : 'Set up for this folder';
    byId('mcp-toggle').textContent = mcp?.running ? 'Stop' : 'Start';
    byId('mcp-setup').disabled = byId('mcp-toggle').disabled = byId('mcp-restart').disabled = busy || !usable;
    byId('mcp-restart').hidden = !mcp?.running;
    byId('mcp-copy').disabled = busy || !mcp?.running;
    for (const key of Object.keys(mcpHints)) {
      const select = byId(`mcp-${key}`);
      if (mcp && document.activeElement !== select) select.value = mcp[key];
      select.disabled = busy || !mcp;
      byId(`mcp-${key}-hint`).textContent = mcpHints[key][select.value] ?? '';
    }
    byId('mcp-autoStart').checked = Boolean(mcp?.autoStart);
    byId('mcp-autoStart').disabled = busy || !mcp;
    const actual = mcp?.url ? new URL(mcp.url).port : '';
    const portInput = byId('mcp-port-input');
    if (mcp && document.activeElement !== portInput) portInput.value = String(mcp.port);
    portInput.disabled = byId('mcp-port-save').disabled = busy || !mcp;
    byId('mcp-port').textContent = !mcp ? '' : mcp.portBusy
      ? `Port ${mcp.port} is used by another window, so this window uses ${actual} until it restarts. AI terminals opened here connect to this window. Configuration copied with port ${mcp.port} reaches the other window.`
      : mcp.port ? `Port ${mcp.port} is kept across restarts, so client configuration keeps working.`
      : '0 takes a free port on every start, so copied configuration stops working after a restart. Enter a port such as 7788 to keep it.';
    for (const id of ['mcp-rotate', 'mcp-audit']) byId(id).disabled = busy || !mcp;
    const tools = mcp?.tools ?? [];
    byId('mcp-tools-title').textContent = `Tools (${tools.length})`;
    byId('mcp-tools').replaceChildren(...tools.map(tool => {
      const row = document.createElement('li');
      const name = document.createElement('code');
      const summary = document.createElement('span');
      const kind = document.createElement('small');
      name.textContent = tool.name;
      summary.textContent = tool.summary;
      kind.textContent = tool.kind === 'read' ? 'read' : 'change';
      kind.className = tool.kind;
      row.append(name, kind, summary);
      return row;
    }));
  }

  function editSkill(skill) {
    skillId = skill?.id;
    byId('skill-name').value = skill?.name ?? '';
    byId('skill-description').value = skill?.description ?? '';
    byId('skill-instructions').value = skill?.instructions ?? '';
    byId('skill-enabled').checked = skill?.enabled ?? true;
    skillForm.hidden = false;
    byId('skill-name').focus();
  }

  function renderArtifacts() {
    const artifacts = state.artifacts ?? [];
    const list = byId('artifact-list');
    const key = JSON.stringify(artifacts) + String(Boolean(pending));
    byId('artifact-add').disabled = Boolean(pending);
    if (key === list.dataset.key) return;
    list.dataset.key = key;
    if (!artifacts.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No artifacts yet. Ask a worker for a design or a report, save one from an AI client with xdev_artifact_save, or add a file.';
      list.replaceChildren(empty);
      return;
    }
    list.replaceChildren(...artifacts.map(artifact => {
      const row = document.createElement('li');
      const text = document.createElement('div');
      const title = document.createElement('strong');
      const meta = document.createElement('small');
      const actions = document.createElement('div');
      title.textContent = artifact.name;
      meta.textContent = [artifact.kind, `by ${artifact.author}`, new Date(artifact.updated).toLocaleString(), artifact.version > 1 ? `saved ${artifact.version} times` : '']
        .filter(Boolean).join(' · ');
      text.className = 'artifact-text';
      text.append(title, meta);
      if (artifact.description) {
        const description = document.createElement('span');
        description.textContent = artifact.description;
        text.append(description);
      }
      actions.className = 'actions';
      for (const [label, action, shown] of [['Open', 'openArtifact', true], ['claude.ai page', 'openArtifactLink', Boolean(artifact.link)], ['Remove', 'removeArtifact', true]]) {
        if (!shown) continue;
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.setAttribute('aria-label', `${label} ${artifact.name}`);
        button.disabled = Boolean(pending);
        button.addEventListener('click', () => send(action, { id: artifact.id }, 'memory'));
        actions.append(button);
      }
      row.append(text, actions);
      return row;
    }));
  }

  function renderMemory() {
    const notes = state.memory ?? [];
    const list = byId('memory-list');
    const key = JSON.stringify(notes) + String(Boolean(pending));
    if (key === list.dataset.key) return;
    list.dataset.key = key;
    if (!notes.length) {
      const empty = document.createElement('li');
      empty.className = 'subtle';
      empty.textContent = 'No notes yet. Workers add notes after runs, or add one above.';
      list.replaceChildren(empty);
      return;
    }
    list.replaceChildren(...notes.map(note => {
      const row = document.createElement('li');
      const text = document.createElement('span');
      text.textContent = `${note.pinned ? '📌 ' : ''}${note.text}`;
      text.title = `${note.source} · ${new Date(note.time).toLocaleString()}`;
      const source = document.createElement('small');
      source.textContent = note.source;
      const actions = document.createElement('div');
      actions.className = 'actions';
      for (const [label, handler] of [
        [note.pinned ? 'Unpin' : 'Pin', () => send('pinMemory', { id: note.id, pinned: !note.pinned }, 'memory')],
        ['Edit', () => {
          memoryId = note.id;
          byId('memory-text').value = note.text;
          byId('memory-submit').textContent = 'Save';
          byId('memory-text').focus();
        }],
        ['Delete', () => send('removeMemory', { id: note.id }, 'memory')]
      ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.disabled = Boolean(pending);
        button.setAttribute('aria-label', `${label} memory note`);
        button.addEventListener('click', handler);
        actions.append(button);
      }
      row.append(text, source, actions);
      return row;
    }));
  }

  function bytes(value) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let size = value ?? 0;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
    return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }


  // Project setup: one control per setting, built once and updated in place so typing is not lost on a refresh.
  function renderSetup(setup) {
    const form = byId('setup-form');
    if (!setup) return;
    const host = { gitlab: 'GitLab', github: 'GitHub', other: 'git' }[setup.host] ?? 'git';
    const detected = setup.detected;
    byId('setup-summary').textContent = [
      setup.remote ? `${host} remote ${setup.remote}` : 'No origin remote',
      setup.defaultBranch ? `default branch ${setup.defaultBranch}` : '',
      detected ? `commands from ${detected.source}: ${[...detected.build, ...detected.test, ...detected.lint].join(', ') || 'none'}` : 'no build or test commands found'
    ].filter(Boolean).join(' · ');
    byId('setup-preset').textContent = setup.host === 'gitlab' ? 'Use GitLab preset…' : 'Use recommended settings…';
    byId('setup-preset').disabled = Boolean(pending) || !setup.writable;
    const keys = setup.fields.map(field => field.key).join(',');
    if (form.dataset.keys !== keys) {
      form.dataset.keys = keys;
      const groups = new Map();
      for (const field of setup.fields) {
        if (!groups.has(field.group)) {
          const set = element('fieldset', undefined, 'setup-group');
          set.append(element('legend', field.group));
          groups.set(field.group, set);
        }
        const id = `setup-${field.key.replace(/\W/g, '-')}`;
        const row = element('div', undefined, `setup-field setup-${field.type}`);
        let control;
        if (field.type === 'boolean') {
          control = element('input');
          control.type = 'checkbox';
        } else if (field.type === 'enum') {
          control = element('select');
          for (const option of field.options) control.append(Object.assign(element('option', option), { value: option }));
        } else if (field.type === 'list' || field.type === 'pairs') {
          control = element('textarea');
          control.rows = 2;
          control.placeholder = field.type === 'pairs' ? 'Role: value, one per line' : 'One per line';
        } else {
          control = element('input');
          control.type = field.type === 'number' ? 'number' : 'text';
          if (field.min !== undefined) control.min = String(field.min);
          if (field.max !== undefined) control.max = String(field.max);
        }
        control.id = id;
        control.dataset.key = field.key;
        control.dataset.type = field.type;
        const label = element('label', field.label);
        label.htmlFor = id;
        const help = element('small', field.help, 'subtle');
        const scope = element('small', '', 'setup-scope');
        row.append(label, control, scope, help);
        groups.get(field.group).append(row);
      }
      form.replaceChildren(...groups.values());
    }
    for (const field of setup.fields) {
      const control = form.querySelector(`[data-key="${field.key}"]`);
      if (!control) continue;
      control.disabled = Boolean(pending) || !setup.writable;
      if (document.activeElement !== control) {
        if (field.type === 'boolean') control.checked = Boolean(field.value);
        else if (field.type === 'list' || field.type === 'pairs') {
          control.value = (field.value ?? []).join('\n');
          control.rows = Math.min(8, Math.max(2, (field.value ?? []).length + 1));
        } else control.value = field.value ?? '';
      }
      const scope = control.parentElement.querySelector('.setup-scope');
      scope.textContent = field.scope === 'default' ? '' : field.scope;
      scope.className = `setup-scope scope ${field.scope}`;
    }
  }

  function renderProject() {
    const project = state.project;
    if (!project) return;
    const key = JSON.stringify(project) + String(Boolean(pending));
    const panel = byId('project-panel');
    if (key === panel.dataset.key) return;
    panel.dataset.key = key;
    const { settings, scopes } = project;
    byId('project-name').textContent = project.name || 'Project';
    const commands = Object.entries(settings.repositoryCommands ?? {});
    const repos = project.repositories;
    // A large workspace can hold dozens of repositories; show a few and keep the full list in the tooltip.
    const repoText = !repos.length ? 'none found'
      : repos.length <= 6 ? repos.join(', ') : `${repos.length}: ${repos.slice(0, 4).join(', ')}, and ${repos.length - 4} more`;
    const rows = [
      ['Repositories', repoText, ''],
      ['Worktrees start from', settings.baseBranch || 'the branch your checkout is on', 'baseBranch'],
      ...Object.entries(settings.repositoryBases ?? {}).map(([repo, branch]) => [`  ${repo}`, branch, 'repositoryBaseBranches']),
      ['Merge requests', `${settings.mergeRequests} → ${settings.mergeRequestTarget || 'remote default branch'}`, settings.mergeRequestTarget ? 'mergeRequestTarget' : 'mergeRequests'],
      ['Worker budget', `$${settings.budgetUsd} per step · ${settings.timeoutMinutes} min`, 'workerBudgetUsd'],
      ['Allowed commands', settings.allowedCommands.length ? settings.allowedCommands.join(', ') : 'read-only git only', 'workerAllowedCommands'],
      // Lists are merged: a repository's entries are added to workerAllowedCommands, never in place of them.
      ...commands.map(([repo, list]) => [`  ${repo}`, list.length ? `adds ${list.join(', ')}` : '—', 'repositoryAllowedCommands']),
      // One block per workspace folder: its checks, where they come from, and the commands its workers may run.
      // Only with several folders, labelled by the key a person writes in the setting: "." is the first folder.
      ...(project.folders ?? []).slice(0, 6).flatMap(folder => {
        const verify = folder.verify.length ? folder.verify.join(', ') : '';
        const checks = folder.verifySource === 'own' ? (verify ? `${verify} (its own list)` : 'none (its own list is empty: runs here are not checked)')
          : folder.verifySource === 'workspace' ? `${verify} (the workspace list${folder.verifyShared ? ', shared with the other folders' : ''})`
          : folder.verifySource === 'allowed' ? `${verify} (from its allowed commands)` : 'none set';
        const ignored = folder.verifyIgnored ?? [];
        const why = ignored.map(item => `${item.entry}: ${item.reason}`).join('; ');
        const shared = folder.allowed.filter(command => !folder.ownAllowed.includes(command));
        const allowed = [shared.length ? shared.join(', ') : '', folder.ownAllowed.length ? `its own: ${folder.ownAllowed.join(', ')}` : ''].filter(Boolean).join(' · ');
        return [
          [`Checks · ${folder.repo}`, ignored.length ? `${checks} · its own list is ignored: ${why}` : checks, 'repositoryVerifyCommands', ignored.length ? { problem: why } : undefined],
          [`Allowed · ${folder.repo}`, allowed || 'read-only git only', 'repositoryAllowedCommands']
        ];
      }),
      ...((project.folders ?? []).length > 6 ? [['More folders', `+${project.folders.length - 6} more`, '']] : []),
      ...(settings.droppedCommands ?? []).map(item => ['  Not given to workers', `${item.entry} · ${item.reason}`, item.setting?.replace(/\[.*$/, ''), { problem: item.reason }]),
      ...Object.entries(settings.setupCommands ?? {}).filter(([, list]) => list.length)
        .map(([repo, list]) => [repo === '*' ? 'Worktree setup' : `Worktree setup · ${repo}`, list.join(', '), 'worktreeSetupCommands']),
      ['Commit messages', `${settings.commit?.convention ? settings.commit.convention.split('\n')[0].slice(0, 80) : 'the worker follows CLAUDE.md or git log'}${settings.commit?.trailers?.length ? ` · + ${settings.commit.trailers.join(', ')}` : ''}`, 'commitConvention'],
      ['Linked into worktrees', settings.worktreeLinks.join(', ') || 'nothing', 'worktreeLinks'],
      ['CodeGraph', settings.codegraph ? 'on' : 'off', 'codegraph'],
      ['Clean up merged or pushed runs', settings.cleanupAfterDays ? `after ${settings.cleanupAfterDays} days` : 'off', 'cleanupAfterDays'],
      ['Minimum free disk', settings.minFreeDiskGb ? `${settings.minFreeDiskGb} GB` : 'not checked', 'minFreeDiskGb'],
      ...(project.envFiles ?? []).map(file => [`Env · ${file.repo}`, file.problem
        ? `${file.file}: ${file.problem}`
        : `${file.file}: ${file.names.length} variable${file.names.length === 1 ? '' : 's'}${file.skipped.length ? `, ${file.skipped.length} skipped` : ''}`, 'workerEnvFiles', file]),
      // An address to open that is not a plain http or https address is ignored; the reason is shown, not the value.
      ...Object.entries(project.deploy ?? {}).map(([repo, target]) => {
        const ignored = project.deployOpenIgnored?.[repo];
        return [`Deploy · ${repo}`,
          `${target.to ? `${target.from} → ${target.to}` : `on ${target.from}`}${target.health ? ` · health ${target.health}` : ''}${target.open ? ` · open ${target.open}` : ''}${ignored ? ` · "open" is ignored: ${ignored}` : ''}`,
          'deployTargets', ignored ? { problem: ignored } : undefined];
      })
    ];
    byId('project-settings').replaceChildren(...rows.flatMap(([label, value, setting, file]) => {
      const term = element('dt', label);
      const detail = element('dd', value);
      if (file?.problem) detail.classList.add('problem');
      // Names only: values stay on the extension host.
      if (file && !file.problem) detail.title = [...file.names, ...file.skipped.map(name => `${name} (skipped: would change the worker)`)].join('\n');
      if (label === 'Repositories' && repos.length > 6) detail.title = repos.join('\n');
      const scope = setting && scopes[setting];
      if (scope && scope !== 'default') detail.append(' ', element('small', scope, `scope ${scope}`));
      return [term, detail];
    }));

    const list = byId('project-mcp');
    if (!project.trusted) list.replaceChildren(element('li', 'Trust this workspace to give workers MCP servers.', 'subtle'));
    else if (!project.mcp.length) {
      list.replaceChildren(element('li', project.mcpAvailable.length
        ? `None yet. Servers in .mcp.json you can add: ${project.mcpAvailable.join(', ')}.`
        : 'None yet. Add a server from .mcp.json or define one in the project settings.', 'subtle'));
    } else {
      list.replaceChildren(...project.mcp.map(server => {
        const row = element('li');
        const title = element('span');
        title.append(element('strong', server.name), ` ${server.server ? `· ${server.server}` : ''}`);
        const detail = element('small', server.problem
          ? server.problem
          : `${server.tools.includes('*') ? 'all tools' : server.tools.join(', ')} · ${server.roles.join(', ')} · from ${server.source}`, server.problem ? 'problem' : '');
        const remove = element('button', 'Remove');
        remove.type = 'button';
        remove.disabled = Boolean(pending);
        remove.setAttribute('aria-label', `Remove MCP server ${server.name}`);
        remove.addEventListener('click', () => send('removeMcp', { name: server.name }, 'mcp', 'project'));
        const actions = element('div', undefined, 'actions');
        actions.append(remove);
        row.append(title, detail, actions);
        return row;
      }));
    }
    byId('project-mcp-file').hidden = !project.mcpFile;
    byId('project-add-mcp').disabled = Boolean(pending) || !project.trusted;

    const { disk, storage, runs, memory } = project;
    const low = disk.free !== undefined && disk.minimum && disk.free < disk.minimum;
    byId('project-disk').textContent = `${disk.free === undefined ? 'Free disk unknown' : `${bytes(disk.free)} free`}${low ? ` — below the ${bytes(disk.minimum)} Squad needs; new runs and steps are refused` : ''} · ${runs.count}/${runs.limit} runs · ${memory.notes}/${memory.limit} memory notes`;
    byId('project-disk').classList.toggle('problem', Boolean(low));
    const items = [];
    if (project.storageBusy) items.push(element('li', 'Measuring…', 'subtle'));
    else if (!storage) items.push(element('li', 'Check storage to see what Squad keeps on disk for this project.', 'subtle'));
    else {
      const total = storage.runs.reduce((sum, run) => sum + run.bytes, 0) + storage.leftovers.reduce((sum, item) => sum + item.bytes, 0)
        + storage.transcripts.bytes + storage.transcripts.keptBytes + storage.stateBytes;
      items.push(element('li', `Total ${bytes(total)}${storage.partial ? ' or more (measuring stopped after a minute)' : ''} · checked ${new Date(storage.time).toLocaleTimeString()}`));
      for (const run of storage.runs) {
        const row = element('li');
        row.append(element('span', run.title), element('small', `${bytes(run.bytes)}${run.disposable ? ' · merged or pushed, can be cleaned up' : ''}`));
        items.push(row);
      }
      if (storage.leftovers.length) items.push(element('li', `Unused worktree folders: ${storage.leftovers.length} · ${bytes(storage.leftovers.reduce((sum, item) => sum + item.bytes, 0))}`, 'problem'));
      items.push(element('li', `Worker transcripts: ${bytes(storage.transcripts.keptBytes)} for current runs${storage.transcripts.paths.length ? `, ${bytes(storage.transcripts.bytes)} from removed runs` : ''}`));
      items.push(element('li', `Squad state: ${bytes(storage.stateBytes)}`));
    }
    byId('project-storage').replaceChildren(...items);
    byId('project-check').disabled = Boolean(pending) || project.storageBusy;
    byId('project-clean').disabled = Boolean(pending) || project.storageBusy;
    byId('project-edit').disabled = Boolean(pending);
    renderSetup(project.setup);
  }

  function render(data) {
    if (!state && !pending) byId('workflow-notice').textContent = '';
    state = data;
    renderWorkflow();
    renderCustomizations();
    renderMemory();
    renderArtifacts();
    renderProject();
    renderMcp();
  }

  function send(action, args, notice = 'customizations', type = 'workspace') {
    if (!state || pending) return;
    pending = { action, notice };
    byId(`${notice}-notice`).textContent = '';
    vscode.postMessage({ type, action, ...args });
    render(state);
  }

  function stepAction(action, args = {}) {
    const workflow = state?.teamChat.workflow;
    send(action, { id: workflow?.id, step: workflow?.approved.length, ...args }, 'workflow');
  }

  function settle({ error }) {
    if (!pending) return;
    const { action, notice } = pending;
    pending = undefined;
    byId(`${notice}-notice`).textContent = error ?? (action === 'copy' && notice === 'workflow' ? 'Stage brief copied.' : '');
    if (!error && action === 'saveSkill') skillForm.hidden = true;
    if (!error && (action === 'addMemory' || action === 'editMemory')) {
      byId('memory-text').value = '';
      byId('memory-submit').textContent = 'Add';
      memoryId = undefined;
    }
    if (!error && action === 'start') byId('workflow-brief').value = byId('workflow-issue').value = '';
    render(state);
  }

  byId('workflow-start').addEventListener('submit', event => {
    event.preventDefault();
    const issue = byId('workflow-issue').value.trim();
    const brief = byId('workflow-brief').value;
    if (!issue && !brief.trim()) {
      byId('workflow-notice').textContent = 'Enter a project brief or an issue.';
      return;
    }
    stepAction('start', { brief, ...(issue ? { issue } : {}) });
  });
  for (const action of ['copy', 'reset', 'stop']) {
    byId(`workflow-${action}`).addEventListener('click', () => stepAction(action));
  }
  byId('workflow-draft').addEventListener('click', () => stepAction(byId('workflow-draft').dataset.action || 'draft'));
  byId('workflow-override').addEventListener('click', () => stepAction('override', { output: output.value }));
  byId('workflow-report').addEventListener('click', () => stepAction('report'));
  byId('workflow-chat').addEventListener('click', () => byId('show-chat').click());
  output.addEventListener('input', updateApprove);
  byId('workflow-approve').addEventListener('submit', event => {
    event.preventDefault();
    stepAction('approve', { output: output.value });
  });
  byId('add-skill').addEventListener('click', () => editSkill());
  byId('cancel-skill').addEventListener('click', () => { skillForm.hidden = true; });
  skillForm.addEventListener('submit', event => {
    event.preventDefault();
    send('saveSkill', { id: skillId, name: byId('skill-name').value, description: byId('skill-description').value,
      instructions: byId('skill-instructions').value, enabled: byId('skill-enabled').checked });
  });
  byId('sync-now').addEventListener('click', () => send('syncFolder'));
  byId('sync-accounts').addEventListener('click', () => send('syncProfiles'));
  byId('squad-settings').addEventListener('click', () => vscode.postMessage({ type: 'squadChat', action: 'settings' }));
  byId('memory-form').addEventListener('submit', event => {
    event.preventDefault();
    const text = byId('memory-text').value;
    if (memoryId) send('editMemory', { id: memoryId, text }, 'memory');
    else send('addMemory', { text }, 'memory');
  });
  for (const tool of tools) {
    tool.addEventListener('change', () => send('setTool', { id: tool.id, enabled: tool.checked }));
  }
  byId('artifact-add').addEventListener('click', () => send('addArtifact', {}, 'memory'));
  byId('native-tools').addEventListener('click', () => send('nativeTools'));
  byId('manage-mcp').addEventListener('click', () => byId('show-mcp').click());
  const sendMcp = (action, args = {}) => send(action, args, 'mcp', 'mcp');
  byId('mcp-setup').addEventListener('click', () => sendMcp('setup'));
  byId('mcp-toggle').addEventListener('click', () => sendMcp(state?.mcp?.running ? 'stop' : 'start'));
  byId('mcp-copy').addEventListener('click', () => sendMcp('copy'));
  byId('mcp-rotate').addEventListener('click', () => sendMcp('rotate'));
  byId('mcp-audit').addEventListener('click', () => sendMcp('audit'));
  byId('mcp-restart').addEventListener('click', () => sendMcp('restart'));
  byId('mcp-port-form').addEventListener('submit', event => {
    event.preventDefault();
    sendMcp('set', { key: 'port', value: Number(byId('mcp-port-input').value) });
  });
  byId('project-open-mcp').addEventListener('click', () => byId('show-mcp').click());
  for (const key of Object.keys(mcpHints)) {
    byId(`mcp-${key}`).addEventListener('change', event => sendMcp('set', { key, value: event.target.value }));
  }
  byId('mcp-autoStart').addEventListener('change', event => sendMcp('set', { key: 'autoStart', value: event.target.checked }));
  byId('native-skills').addEventListener('click', () => send('nativeSkills'));
  byId('setup-form').addEventListener('submit', event => event.preventDefault());
  byId('setup-form').addEventListener('change', event => {
    const control = event.target.closest('[data-key]');
    if (!control) return;
    const value = control.dataset.type === 'boolean' ? control.checked : control.value;
    send('saveSetting', { key: control.dataset.key, value }, 'project', 'project');
  });
  byId('setup-preset').addEventListener('click', () => send('applyPreset', {}, 'project', 'project'));
  for (const [id, action] of [['project-edit', 'editSettings'], ['project-check', 'checkStorage'], ['project-clean', 'cleanStorage']]) {
    byId(id).addEventListener('click', () => send(action, {}, 'project', 'project'));
  }
  for (const [id, action] of [['project-add-mcp', 'addMcp'], ['project-mcp-file', 'openMcpFile']]) {
    byId(id).addEventListener('click', () => send(action, {}, 'mcp', 'project'));
  }
  return { render, settle, loadError(error) {
    byId('workflow-notice').textContent = error;
    byId('customizations-notice').textContent = error;
    byId('memory-notice').textContent = error;
    byId('project-notice').textContent = error;
    byId('mcp-notice').textContent = error;
  } };
}
