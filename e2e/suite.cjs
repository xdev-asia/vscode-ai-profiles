// Runs inside the extension host of a real VS Code window and drives xDev AI the way a user and an AI client do.
// The MCP token is read from the terminal environment and never printed.
const vscode = require('vscode');
const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { connect, sleep, steps, until, within } = require('./steps.cjs');

exports.run = async () => {
  const account = process.env.XDEV_E2E_ACCOUNT;
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const { step, finish } = steps();
  // `node e2e/run.cjs commands` runs the setup steps, then only the worker-commands steps, in a project of its own:
  // Squad keeps 10 runs, and the other Squad steps fill them.
  const part = process.env.XDEV_E2E_PART === 'commands' ? 'commands' : 'main';
  const mainStep = (name, run) => part === 'main' ? step(name, run) : undefined;
  const commandsStep = (name, run) => part === 'commands' ? step(name, run) : undefined;
  const config = () => vscode.workspace.getConfiguration('xdevAi.mcp');
  const levels = () => Object.fromEntries(['accountControl', 'squadControl', 'confirmIn', 'autoStart', 'port'].map(key => [key, config().get(key)]));
  const setting = async (key, value) => {
    await config().update(key, value, vscode.ConfigurationTarget.Global);
    // The server restarts with the new level.
    await sleep(2_000);
  };
  const file = join(folder, '.mcp.json');
  let token;
  let url;
  let terminal;
  let parallelRuns = [];
  const client = () => until(() => connect(url, token).catch(() => undefined), 15_000, 'Connecting to the MCP server');

  await step('the extension activates', async () => {
    const extension = vscode.extensions.getExtension('xdev-asia.xdev-ai');
    if (!extension) throw new Error('xdev-asia.xdev-ai is not loaded in this window');
    await extension.activate();
    return `version ${extension.packageJSON.version}, trusted ${vscode.workspace.isTrusted}`;
  });

  await step('the MCP commands are registered', async () => {
    const commands = await vscode.commands.getCommands(true);
    const wanted = ['xdevAi.initMcp', 'xdevAi.startRemoteReview', 'xdevAi.squad.mcp', 'xdevAi.manageMcp', 'xdevAi.rotateMcpToken', 'xdevAi.reviewMcpConfirmations'];
    const missing = wanted.filter(command => !commands.includes(command));
    if (missing.length) throw new Error(`missing ${missing.join(', ')}`);
  });

  // The stale-window notice rests on this: a setting this window does not know has no default value, so every declared one must have one.
  await mainStep('every setting xDev AI declares is known to this window', async () => {
    const { extensionPath } = vscode.extensions.getExtension('xdev-asia.xdev-ai');
    const { missingSettings } = require(join(extensionPath, 'dist', 'stale-window.js'));
    const configuration = JSON.parse(readFileSync(join(extensionPath, 'package.json'), 'utf8')).contributes.configuration;
    const declared = (Array.isArray(configuration) ? configuration : [configuration]).flatMap(block => Object.keys(block.properties ?? {}));
    const missing = missingSettings(declared, key => vscode.workspace.getConfiguration().inspect(key)?.defaultValue !== undefined);
    if (missing.length) throw new Error(`no default value for ${missing.join(', ')}`);
    return `${declared.length} settings, all known to this window`;
  });

  await step('setup refuses an invalid .mcp.json before it changes any setting', async () => {
    const valid = readFileSync(file, 'utf8');
    const before = JSON.stringify(levels());
    writeFileSync(file, '{ "mcpServers": ');
    try {
      // The command ends with an error notice that stays open, so it is not awaited.
      void vscode.commands.executeCommand('xdevAi.initMcp');
      await sleep(2_500);
      // Were the preset picker open, this would choose Full control.
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      await sleep(1_500);
      if (JSON.stringify(levels()) !== before) throw new Error(`settings changed: ${before} → ${JSON.stringify(levels())}`);
      if (readFileSync(file, 'utf8') !== '{ "mcpServers": ') throw new Error('the invalid file was rewritten');
    } finally {
      writeFileSync(file, valid);
      await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
      await vscode.commands.executeCommand('notifications.clearAll');
    }
    return `settings stay ${before}`;
  });

  await step('Set up for this folder with the Full control preset', async () => {
    const done = Promise.resolve(vscode.commands.executeCommand('xdevAi.initMcp'));
    // The preset picker opens; its first entry is Full control.
    await until(async () => {
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      return config().get('squadControl') === 'run';
    }, 30_000, 'Choosing the preset');
    await within(done, 30_000, 'The setup command');
    const after = levels();
    const expected = { accountControl: 'manage', squadControl: 'run', confirmIn: 'client', autoStart: true };
    for (const [key, value] of Object.entries(expected)) if (after[key] !== value) throw new Error(`${key} is ${after[key]}, expected ${value}`);
    if (!Number.isInteger(after.port) || after.port <= 0) throw new Error(`port is ${after.port}`);
    return JSON.stringify(after);
  });

  await step('.mcp.json has the server, keeps the other server, and holds no token', async () => {
    const text = readFileSync(file, 'utf8');
    const data = JSON.parse(text);
    if (!data.mcpServers?.xdev_ai) throw new Error('no xdev_ai server');
    if (!data.mcpServers.docs) throw new Error('the existing docs server was not kept');
    if (/[a-f0-9]{64}/.test(text)) throw new Error('the file holds a token');
  });

  await step('the server listens on the fixed port and refuses a request without the token', async () => {
    url = `http://127.0.0.1:${config().get('port')}/mcp`;
    const response = await until(() => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => undefined), 15_000, 'The server');
    if (response.status !== 401) throw new Error(`status ${response.status}`);
    return `${url} → 401`;
  });

  await step('an AI terminal opened by xDev AI gets the address and the token', async () => {
    const opened = new Promise(resolve => {
      const listener = vscode.window.onDidOpenTerminal(item => { listener.dispose(); resolve(item); });
    });
    void vscode.commands.executeCommand('xdevAi.openTerminal', account);
    terminal = await within(opened, 20_000, 'Opening the terminal');
    const env = terminal.creationOptions.env ?? {};
    if (env.XDEV_AI_MCP_URL !== url) throw new Error(`XDEV_AI_MCP_URL is ${env.XDEV_AI_MCP_URL}`);
    if (!/^[a-f0-9]{64}$/.test(env.XDEV_AI_MCP_TOKEN ?? '')) throw new Error('XDEV_AI_MCP_TOKEN is missing or malformed');
    token = env.XDEV_AI_MCP_TOKEN;
    return `XDEV_AI_MCP_URL=${env.XDEV_AI_MCP_URL}, CLAUDE_CONFIG_DIR set: ${Boolean(env.CLAUDE_CONFIG_DIR)}`;
  });

  await step('a client connects with that token and sees the full tool set', async () => {
    const { client: session, call } = await client();
    try {
      const names = (await session.listTools()).tools.map(tool => tool.name);
      for (const wanted of ['xdev_squad_submit_plan', 'xdev_squad_run_step', 'xdev_confirm', 'xdev_account_remove', 'xdev_accounts_list', 'xdev_artifact_save']) {
        if (!names.includes(wanted)) throw new Error(`${wanted} is not offered`);
      }
      const accounts = await call('xdev_accounts_list');
      if (!accounts.terminals.some(item => item.id === account)) throw new Error('the e2e account is not listed');
      if (JSON.stringify(accounts).includes('globalStorage')) throw new Error('an account directory leaked');
      return `${names.length} tools`;
    } finally {
      await session.close();
    }
  });

  await step('a confirmation goes to the client instead of a VS Code dialog, and declining keeps the account', async () => {
    const { client: session, call } = await client();
    try {
      const asked = await within(call('xdev_account_remove', { id: account }), 10_000, 'xdev_account_remove');
      if (!asked.needsConfirmation || !asked.confirmId) throw new Error(`no confirmation id: ${JSON.stringify(asked)}`);
      const declined = await call('xdev_confirm', { confirmId: asked.confirmId, approve: false });
      if (declined.done !== false) throw new Error(JSON.stringify(declined));
      if (!(await call('xdev_accounts_list')).terminals.some(item => item.id === account)) throw new Error('the account was removed without approval');
      return asked.title;
    } finally {
      await session.close();
      await vscode.commands.executeCommand('notifications.clearAll');
    }
  });

  await step('a confirmation asked at manage is refused after the level is lowered', async () => {
    let session = await client();
    let confirmId;
    try {
      const asked = await within(session.call('xdev_account_remove', { id: account }), 10_000, 'xdev_account_remove');
      confirmId = asked.confirmId;
    } finally {
      await session.client.close();
    }
    await setting('accountControl', 'read');
    session = await client();
    try {
      const refusal = await session.call('xdev_confirm', { confirmId, approve: true }).then(result => JSON.stringify(result), error => error.message);
      if (!/turned off/.test(refusal)) throw new Error(`the confirmation was not refused: ${refusal}`);
      if (!(await session.call('xdev_accounts_list')).terminals.some(item => item.id === account)) throw new Error('the account was removed');
      return refusal.slice(0, 120);
    } finally {
      await session.client.close();
      await setting('accountControl', 'manage');
      await vscode.commands.executeCommand('notifications.clearAll');
    }
  });

  await mainStep('the client leads Squad: a plan for an account with a model, approval, a real git worktree, finish', async () => {
    const { client: session, call } = await client();
    try {
      const { plan } = await call('xdev_squad_submit_plan', {
        request: 'Trial: add a line to the README', summary: 'One task for the e2e account',
        tasks: [{ role: 'Implement', brief: 'Append the line "trial" to README.md.', account, model: 'haiku' }]
      });
      if (plan.tasks[0].model !== 'haiku') throw new Error(`the model is ${plan.tasks[0].model}`);
      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      const tree = run.repositories?.[0];
      if (!tree?.worktree || !existsSync(join(tree.worktree, 'README.md'))) throw new Error(`no checkout in the worktree: ${JSON.stringify(run.repositories)}`);
      const finished = await within(call('xdev_squad_finish_run', { runId: run.id }), 60_000, 'Finishing the run');
      return `${plan.tasks[0].role} by ${plan.tasks[0].account} on ${plan.tasks[0].model}; branch ${tree.branch}; run ${finished.run.status}`;
    } finally {
      await session.close();
    }
  });

  await mainStep('a submitted plan comes with the check of the setup: a command in a brief that is not allowed is named, and the shell is not a finding', async () => {
    const { client: session, call } = await client();
    try {
      // The default allowed commands are npm test, npm run build and npm run lint, so `make all` is not one of them.
      const result = await call('xdev_squad_submit_plan', {
        request: 'Trial: a brief that asks for a command nobody allowed', summary: 'One task, discarded at once',
        tasks: [{ role: 'Implement', brief: 'Build with `make all`, then run `npm test`.', account }]
      });
      try {
        const findings = result.preflight;
        if (!Array.isArray(findings)) throw new Error(`preflight is ${JSON.stringify(findings)}`);
        const refused = findings.find(finding => finding.code === 'command-not-allowed');
        if (!refused || refused.level !== 'warn' || refused.task !== 1 || !String(refused.text).includes('make all')) throw new Error(`no finding for the command: ${JSON.stringify(findings)}`);
        if (findings.some(finding => finding.text?.includes('npm test') && finding.code === 'command-not-allowed')) throw new Error(`an allowed command was named: ${JSON.stringify(findings)}`);
        if (findings.some(finding => finding.code === 'shell')) throw new Error(`the shell is a finding: ${JSON.stringify(findings)}`);
        // xdev_squad_status shows the same findings of the pending plan (or 'running' when the check has not ended).
        const later = (await call('xdev_squad_status')).pendingPlan?.preflight;
        if (JSON.stringify(later) !== JSON.stringify(findings)) throw new Error(`xdev_squad_status shows ${JSON.stringify(later)}, not the findings of the submit`);
        return `${findings.length} finding${findings.length === 1 ? '' : 's'}: ${findings.map(finding => finding.code).join(', ')}`;
      } finally {
        await call('xdev_squad_discard_plan', { planId: result.plan.id });
        if ((await call('xdev_squad_status')).pendingPlan) throw new Error('the plan is still pending');
      }
    } finally {
      await session.close();
    }
  });

  await mainStep('merging a run whose Tests step reports "not run" warns first, and the warning and the confirmed merge are recorded', async () => {
    const { client: session, call } = await client();
    try {
      // A run of its own, with a committed file: the runs of the steps before are finished with nothing to merge, or are combined later.
      // Its Implement step reports tests that passed and its Tests step reports that it ran none.
      const { plan } = await call('xdev_squad_submit_plan', {
        request: 'Trial: a file nobody checked', summary: 'Implement, then tests that do not run',
        tasks: [
          { role: 'Implement', brief: 'Create UNCHECKED.md.\nReport tests: 3 passed', account },
          { role: 'Tests', brief: 'Test what UNCHECKED.md says.\nReport tests: not run', account }
        ]
      });
      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      const first = await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The Implement step');
      if (first.run.steps[0]?.status !== 'done') throw new Error(`the Implement step did not finish: ${JSON.stringify(first.run)}`);
      const state = await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The Tests step');
      if (state.run.status !== 'done' || !state.run.repositories?.[0]?.commit) throw new Error(`the run is not finished and committed: ${JSON.stringify(state.run)}`);
      // Nothing ran the verify commands, and the Tests step said that it ran no tests.
      const before = (await call('xdev_squad_run', { runId: run.id })).check;
      if (before?.state !== 'unchecked') throw new Error(`the check is ${JSON.stringify(before)}`);
      if (!before.reasons?.includes('Tests step 2 reported that no tests ran.')) throw new Error(`no reason names the Tests step: ${JSON.stringify(before.reasons)}`);
      if (before.reasons.some(reason => /^Implement step/.test(reason))) throw new Error(`the Implement step reported tests that passed: ${JSON.stringify(before.reasons)}`);
      const asked = await within(call('xdev_squad_merge', { runId: run.id }), 30_000, 'xdev_squad_merge');
      if (asked.needsConfirmation !== true || !asked.confirmId || !String(asked.title).startsWith('This run is not checked.')) throw new Error(`no warning: ${JSON.stringify(asked)}`);
      if (!String(asked.detail).includes('- Tests step 2 reported that no tests ran.')) throw new Error(`the warning does not name the Tests step: ${JSON.stringify(asked.detail)}`);
      if (!String(asked.detail).includes('Run the checks first with Run Checks on the run, or xdev_squad_verify.')) throw new Error(`the warning does not say how to check: ${JSON.stringify(asked.detail)}`);
      // The button of the dialog in VS Code says that the merge is made anyway. Closing the dialog leaves the request waiting.
      const { showQuickPick, showWarningMessage } = vscode.window;
      const dialogs = [];
      vscode.window.showQuickPick = async items => (await items).find(item => item.label === asked.title);
      vscode.window.showWarningMessage = async (message, _options, ...buttons) => { dialogs.push({ message, buttons }); return undefined; };
      try {
        await vscode.commands.executeCommand('xdevAi.reviewMcpConfirmations');
      } finally {
        Object.assign(vscode.window, { showQuickPick, showWarningMessage });
      }
      if (dialogs.length !== 1 || dialogs[0].message !== asked.title || dialogs[0].buttons[0] !== 'Merge Anyway') throw new Error(`the dialog is ${JSON.stringify(dialogs)}`);
      if ((await call('xdev_squad_run', { runId: run.id })).check.state !== 'unchecked') throw new Error('asking already recorded an override');
      const merged = await within(call('xdev_confirm', { confirmId: asked.confirmId, approve: true }), 30_000, 'xdev_confirm');
      if (merged.done === false || !merged.summary) throw new Error(`the merge did not happen: ${JSON.stringify(merged)}`);
      const after = (await call('xdev_squad_run', { runId: run.id })).check;
      if (after?.state !== 'overridden' || after.actions?.join() !== 'merge') throw new Error(`the check is ${JSON.stringify(after)}`);
      // The audit log holds the warning and the yes of this run, and says that an MCP client asked.
      const entries = (await call('xdev_audit_log', { last: 100 })).entries.filter(entry => entry.details?.runId === run.id);
      for (const action of ['squad_merge_warned', 'squad_merge_unchecked']) {
        const logged = entries.find(entry => entry.action === action);
        if (!logged) throw new Error(`the audit log has no ${action} entry for this run: ${JSON.stringify(entries)}`);
        if (logged.ok !== true || logged.source !== 'mcp' || logged.details.state !== 'unchecked') throw new Error(`the ${action} entry is ${JSON.stringify(logged)}`);
      }
      if (entries.findIndex(entry => entry.action === 'squad_merge_warned') > entries.findIndex(entry => entry.action === 'squad_merge_unchecked')) throw new Error('the yes is recorded before the warning');
      // Squad keeps a fixed number of runs per project, and the steps after this one need the room.
      const removal = await within(call('xdev_squad_remove_run', { runId: run.id }), 30_000, 'xdev_squad_remove_run');
      if (removal.needsConfirmation !== true) throw new Error(`removing the run did not ask: ${JSON.stringify(removal)}`);
      const removed = await within(call('xdev_confirm', { confirmId: removal.confirmId, approve: true }), 60_000, 'Removing the run');
      if (removed.done === false) throw new Error(`the run was not removed: ${JSON.stringify(removed)}`);
      return `${asked.title.slice(0, 60)}; ${merged.summary}; ${before.reasons.length} reason${before.reasons.length === 1 ? '' : 's'}`;
    } finally {
      await session.close();
    }
  });

  await mainStep('a parallel plan becomes one run per task, and their steps work at the same time, each committing to its own branch', async () => {
    const { client: session, call } = await client();
    try {
      const { plan } = await call('xdev_squad_submit_plan', {
        request: 'Trial: two independent files', summary: 'Two tasks that can work at the same time', parallel: true,
        tasks: [{ role: 'Implement', brief: 'Create ALPHA.md.', account }, { role: 'Implement', brief: 'Create BETA.md.', account }]
      });
      if (plan.parallel !== true) throw new Error(`the plan is not parallel: ${JSON.stringify(plan)}`);
      const approved = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      const trees = (approved.runs ?? []).map(run => run.repositories?.[0]);
      if (trees.length !== 2 || trees.some(tree => !tree)) throw new Error(`expected two runs with a worktree: ${JSON.stringify(approved)}`);
      if (new Set(trees.map(tree => tree.branch)).size !== 2) throw new Error('the runs share a branch');
      for (const tree of trees) if (!existsSync(join(tree.worktree, 'README.md'))) throw new Error(`no checkout in ${tree.worktree}`);
      // Both runs start without waiting; the stand-in worker takes a few seconds, so they overlap.
      for (const run of approved.runs) await call('xdev_squad_run_step', { runId: run.id, waitSeconds: 0 });
      const working = await until(async () => {
        const { workingRuns } = await call('xdev_squad_status');
        return workingRuns?.length === 2 && workingRuns;
      }, 10_000, 'Two runs working at the same time');
      const ended = [];
      for (const run of approved.runs) {
        const state = await within(call('xdev_squad_wait', { runId: run.id, seconds: 60 }), 70_000, 'Waiting for a run');
        if (!state.finished || state.run.status !== 'done') throw new Error(`run ${run.id} did not finish: ${JSON.stringify(state.run)}`);
        const tree = state.run.repositories[0];
        if (!tree.commit || tree.filesChanged !== 1) throw new Error(`run ${run.id} did not commit one file: ${JSON.stringify(tree)}`);
        ended.push(`${tree.branch}: ${state.run.steps[0].summary}`);
      }
      parallelRuns = approved.runs.map(run => run.id);
      return `${working.length} runs worked at the same time; ${ended.join('; ')}`;
    } finally {
      await session.close();
    }
  });

  await mainStep('the finished parallel runs combine into one run on a new branch', async () => {
    if (parallelRuns.length !== 2) throw new Error('the parallel runs of the step before are missing');
    const { client: session, call } = await client();
    try {
      const { run } = await within(call('xdev_squad_combine', { runIds: parallelRuns }), 60_000, 'Combining the runs');
      if (run.combined?.length !== 2 || run.combined.some(part => !part.merged)) throw new Error(`not everything merged: ${JSON.stringify(run.combined)}`);
      const tree = run.repositories[0];
      for (const file of ['ALPHA.md', 'BETA.md']) if (!existsSync(join(tree.worktree, file))) throw new Error(`${file} is not in the combined worktree`);
      const finished = await within(call('xdev_squad_finish_run', { runId: run.id }), 60_000, 'Finishing the combined run');
      const done = finished.run.repositories[0];
      if (!done.commit || done.filesChanged !== 2) throw new Error(`the combined branch does not hold both files: ${JSON.stringify(done)}`);
      if (existsSync(join(folder, 'ALPHA.md'))) throw new Error('the main checkout was changed');
      return `${done.branch}: ${run.combined.map(part => part.task).join(' + ')}`;
    } finally {
      await session.close();
    }
  });

  await mainStep('a run left out of a combined run is merged by a worker that resolves the conflict', async () => {
    const { client: session, call } = await client();
    try {
      const { plan } = await call('xdev_squad_submit_plan', {
        request: 'Trial: two changes to one file', summary: 'Two tasks that write the same file', parallel: true,
        tasks: [{ role: 'Implement', brief: 'Set STATUS.md to red.', account }, { role: 'Implement', brief: 'Set STATUS.md to blue.', account }]
      });
      const approved = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      for (const run of approved.runs) {
        const state = await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'Running a step');
        if (state.run.status !== 'done') throw new Error(`run ${run.id} did not finish: ${JSON.stringify(state.run)}`);
      }
      const { run } = await within(call('xdev_squad_combine', { runIds: approved.runs.map(item => item.id) }), 60_000, 'Combining the runs');
      const left = run.combined.filter(part => !part.merged);
      if (left.length !== 1 || left[0].conflicts?.[0] !== 'STATUS.md') throw new Error(`expected one run left out over STATUS.md: ${JSON.stringify(run.combined)}`);
      const added = await call('xdev_squad_resolve', { runId: run.id });
      if (added.run.steps[0]?.resolvesRunId !== left[0].runId) throw new Error(`no step merges the run that was left out: ${JSON.stringify(added.run.steps)}`);
      const state = await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'Resolving the conflict');
      if (state.run.steps[0].status !== 'done' || state.run.combined.some(part => !part.merged)) throw new Error(`the conflict was not resolved: ${JSON.stringify(state.run)}`);
      const tree = state.run.repositories[0];
      const content = readFileSync(join(tree.worktree, 'STATUS.md'), 'utf8');
      if (!/red/.test(content) || !/blue/.test(content) || /^[<>=]{7}/m.test(content)) throw new Error(`STATUS.md does not hold both changes: ${JSON.stringify(content)}`);
      // With no Review or Tests account here, the merge was the last step and the run has closed itself.
      const closed = state.run.status === 'active'
        ? (await within(call('xdev_squad_finish_run', { runId: run.id }), 60_000, 'Finishing the combined run')).run : state.run;
      if (!closed.repositories[0].commit) throw new Error(`the combined branch has no commit: ${JSON.stringify(closed)}`);
      if (existsSync(join(folder, 'STATUS.md'))) throw new Error('the main checkout was changed');
      return `${tree.branch}: ${state.run.combined.map(part => `${part.task}${part.resolved ? ' (resolved)' : ''}`).join(' + ')}`;
    } finally {
      await session.close();
    }
  });

  await mainStep('a blocked worker asks a question, and the answer continues its session', async () => {
    const { client: session, call } = await client();
    try {
      const { plan } = await call('xdev_squad_submit_plan', {
        request: 'Trial: a task that needs an answer', summary: 'One task that asks first',
        tasks: [{ role: 'Implement', brief: 'Ask first, then write the answer.', account }]
      });
      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      const first = await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The first attempt');
      const asked = first.run.steps[0];
      if (asked.status !== 'blocked' || asked.question !== 'What should ANSWER.md say?') throw new Error(`the step did not ask: ${JSON.stringify(asked)}`);
      const answered = await within(call('xdev_squad_answer', { runId: run.id, answer: 'forty-two', waitSeconds: 60 }), 70_000, 'The answer');
      const done = answered.run.steps[0];
      if (done.status !== 'done' || !/earlier session/.test(done.summary)) throw new Error(`the answer did not continue the session: ${JSON.stringify(done)}`);
      const tree = answered.run.repositories[0];
      if (!tree.commit || readFileSync(join(tree.worktree, 'ANSWER.md'), 'utf8').trim() !== 'forty-two') throw new Error(`ANSWER.md is wrong: ${JSON.stringify(tree)}`);
      return `asked "${asked.question}"; ${done.summary}`;
    } finally {
      await session.close();
    }
  });

  await mainStep('an account at its usage limit hands its step to another account when the setting says "switch"', async () => {
    const squadConfig = () => vscode.workspace.getConfiguration('xdevAi.squad');
    const { client: session, call } = await client();
    const submit = async file => {
      const { plan } = await call('xdev_squad_submit_plan', {
        request: `Trial: ${file} under an account without usage`, summary: 'One task whose account is at its limit',
        tasks: [{ role: 'Implement', brief: `No usage for ${account.split(':')[1]}. Create ${file}`, account }]
      });
      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      return within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The step');
    };
    try {
      // As installed, the step stops and says which setting continues it.
      const stopped = (await submit('STOPPED.md')).run;
      if (stopped.steps[0].status !== 'failed' || !/hit your session limit.*xdevAi\.squad\.onUsageLimit/.test(stopped.steps[0].summary)) throw new Error(`the step did not stop at the limit: ${JSON.stringify(stopped.steps[0])}`);
      await within(call('xdev_squad_finish_run', { runId: stopped.id }), 60_000, 'Finishing the stopped run');

      await squadConfig().update('onUsageLimit', 'switch', vscode.ConfigurationTarget.Global);
      const switched = (await submit('LIMIT.md')).run;
      const done = switched.steps[0];
      if (done.status !== 'done' || done.account !== 'e2e-spare' || done.tookOverFrom?.join() !== 'e2e-worker' || !/Took the task over/.test(done.summary)) throw new Error(`no account took over: ${JSON.stringify(done)}`);
      const tree = switched.repositories[0];
      if (!tree.commit || !existsSync(join(tree.worktree, 'LIMIT.md'))) throw new Error(`LIMIT.md is not committed: ${JSON.stringify(tree)}`);
      if ((await call('xdev_squad_status')).onUsageLimit !== 'switch') throw new Error('the status does not show the setting');
      return `${done.tookOverFrom.join()} → ${done.account}; ${done.summary}`;
    } finally {
      await squadConfig().update('onUsageLimit', undefined, vscode.ConfigurationTarget.Global);
      await session.close();
    }
  });

  // What each headless run of the stand-in worker was given: arguments, folder, prompt, and whether api/ was set up.
  const workerRuns = file => (existsSync(process.env.XDEV_E2E_WORKER_LOG) ? readFileSync(process.env.XDEV_E2E_WORKER_LOG, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(entry => String(entry.prompt?.task ?? '').includes(file));
  const squadConfig = () => vscode.workspace.getConfiguration('xdevAi.squad');
  const squadSettings = async values => {
    for (const [key, value] of Object.entries(values)) await squadConfig().update(key, value, vscode.ConfigurationTarget.Global);
  };
  const samePath = (a, b) => require('node:path').resolve(a).toLowerCase() === require('node:path').resolve(b).toLowerCase();
  let monorepoRun;

  await commandsStep('a person chooses the knowledge repository; the setting is saved and MCP reads its state without a document', async () => {
    const { showQuickPick, showWarningMessage, showInformationMessage } = vscode.window;
    const said = [];
    vscode.window.showQuickPick = async items => (await items)[0];
    vscode.window.showWarningMessage = async (message, options, ...buttons) => { said.push(`${message}\n${options?.detail ?? ''}`); return buttons[0]; };
    vscode.window.showInformationMessage = async message => { said.push(message); return undefined; };
    try {
      await vscode.commands.executeCommand('xdevAi.knowledge.choose');
    } finally {
      Object.assign(vscode.window, { showQuickPick, showWarningMessage, showInformationMessage });
    }
    const setting = vscode.workspace.getConfiguration('xdevAi.knowledge').get('repository');
    if (!setting?.folder || setting.entry !== 'README.md' || setting.include?.[0] !== '**/*.md') throw new Error(`the setting is ${JSON.stringify(setting)}; said: ${said.join(' | ')}`);
    if (!said.some(text => /paths and titles of its documents are sent there, not their content/.test(text))) throw new Error(`the dialog did not say what is sent: ${said.join(' | ')}`);
    const { client: session, call } = await client();
    try {
      const status = await call('xdev_knowledge_status');
      if (status.chosen !== true || !samePath(status.folder, folder) || status.entry !== 'README.md' || !(status.documents >= 1) || !/^[0-9a-f]{40}$/.test(status.head)) throw new Error(`the status is ${JSON.stringify(status)}`);
      if (JSON.stringify(status).includes('# Trial')) throw new Error('the status carries document content');
      return `${setting.folder}: ${status.documents} document(s), entry ${status.entry}`;
    } finally {
      await session.close();
    }
  });

  await commandsStep('folder commands reach the worker, dropped entries are named, the worktree is set up first, and the commit has the worker\'s message and the trailers', async () => {
    await squadSettings({
      workerAllowedCommands: [{ cwd: 'api', command: 'node check.cjs' }, 'cd api && node setup.cjs', 'npm test | tee log', 'C:\\tools\\python.exe -m pytest'],
      worktreeSetupCommands: [{ cwd: 'api', command: 'node setup.cjs' }],
      commitConvention: 'Conventional Commits', commitTrailers: ['Co-Authored-By: E2E Bot <e2e@example.invalid>']
    });
    const { client: session, call } = await client();
    try {
      const wanted = ['cd api && node check.cjs', 'cd api && node setup.cjs'];
      const effective = (where, list) => {
        if (!Array.isArray(list) || wanted.some(command => !list.includes(command))) throw new Error(`${where}: effectiveAllowedCommands is ${JSON.stringify(list)}`);
        if (list.some(command => /tee|python/.test(command))) throw new Error(`${where}: a dropped entry is listed: ${JSON.stringify(list)}`);
      };
      const dropped = (where, list) => {
        const reason = entry => list?.find(item => item.entry === entry)?.reason ?? '';
        if (!/Pipes/.test(reason('npm test | tee log')) || !/forward slashes/.test(reason('C:\\tools\\python.exe -m pytest'))) {
          throw new Error(`${where}: droppedCommands is ${JSON.stringify(list)}`);
        }
      };
      const { plan } = await call('xdev_squad_submit_plan', {
        request: 'Trial: a change in a monorepo', summary: 'One task with folder commands',
        tasks: [{ role: 'Implement', brief: 'Create MONO.md.', account }]
      });
      effective('submit_plan', plan.tasks[0].effectiveAllowedCommands);
      dropped('submit_plan', plan.droppedCommands);
      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      effective('approve_plan', run.steps[0].effectiveAllowedCommands);
      dropped('approve_plan', run.droppedCommands);
      const read = await call('xdev_squad_run', { runId: run.id });
      effective('xdev_squad_run', read.steps[0].effectiveAllowedCommands);
      monorepoRun = run.id;

      const state = await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The step');
      if (state.run.steps[0].status !== 'done') throw new Error(`the step did not finish: ${JSON.stringify(state.run.steps[0])}`);
      const closed = state.run.status === 'active'
        ? (await within(call('xdev_squad_finish_run', { runId: run.id }), 60_000, 'Finishing the run')).run : state.run;
      const tree = closed.repositories[0];

      // What the worker received.
      const [received] = workerRuns('MONO.md');
      if (!received) throw new Error('the worker did not run');
      const rules = received.argv[received.argv.indexOf('--allowedTools') + 1] ?? '';
      if (!rules.split(',').includes('Bash(node check.cjs:*)') || /cd api/.test(rules)) throw new Error(`--allowedTools is ${rules}`);
      for (const command of wanted) if (!received.prompt.allowed_commands?.includes(command)) throw new Error(`allowed_commands is ${JSON.stringify(received.prompt.allowed_commands)}`);
      if (received.prompt.allowed_commands.some(command => /tee|python/.test(command))) throw new Error(`a dropped entry reached the worker: ${JSON.stringify(received.prompt.allowed_commands)}`);
      if (received.prompt.commit_convention !== 'Conventional Commits') throw new Error(`commit_convention is ${received.prompt.commit_convention}`);
      if (!samePath(received.cwd, tree.worktree)) throw new Error(`the worker ran in ${received.cwd}, not ${tree.worktree}`);
      if (!received.setupRan) throw new Error('the worker started before the worktree setup ran');
      // The knowledge repository chosen in the step before: the worker may read it and is told where to start.
      if (!/Team knowledge \(read-only\): .+\nStart with README\.md\. It holds \d+ document/.test(received.system)) throw new Error(`the worker's instructions do not name the knowledge repository: ${received.system.slice(-400)}`);
      if (!received.argv.some((arg, at) => received.argv[at - 1] === '--add-dir' && samePath(arg, folder))) throw new Error(`the knowledge repository is not among --add-dir: ${received.argv.join(' ')}`);

      const setup = tree.setup;
      if (!setup?.done || setup.commands[0]?.exitCode !== 0 || !/set up in .*api/.test(setup.commands[0].output)) throw new Error(`setup is ${JSON.stringify(setup)}`);
      const message = require('node:child_process').execFileSync('git', ['log', '-1', '--format=%B', tree.commit], { cwd: tree.worktree, encoding: 'utf8' }).trim();
      const expected = 'docs: add MONO.md\n\nWritten per: Conventional Commits\n\nCo-Authored-By: E2E Bot <e2e@example.invalid>';
      if (message !== expected) throw new Error(`the commit message is ${JSON.stringify(message)}`);
      return `${rules.split(',').filter(rule => rule.startsWith('Bash(node')).join(', ')}; commit "${message.split('\n')[0]}"`;
    } finally {
      await squadSettings({ workerAllowedCommands: undefined, commitConvention: undefined, commitTrailers: undefined });
      await session.close();
    }
  });

  await commandsStep('xdev_squad_verify runs each check in its folder of the worktree and returns exit codes and output', async () => {
    if (!monorepoRun) throw new Error('the run of the step before is missing');
    const sdlc = vscode.workspace.getConfiguration('xdevAi.sdlc');
    await sdlc.update('verifyCommands', [{ cwd: 'api', command: 'node check.cjs' }, { cwd: 'api', command: 'node broken.cjs' }], vscode.ConfigurationTarget.Global);
    const { client: session, call } = await client();
    try {
      const result = await within(call('xdev_squad_verify', { runId: monorepoRun, waitSeconds: 60 }), 70_000, 'The checks');
      if (!result.finished || result.passed !== false) throw new Error(JSON.stringify(result));
      const [ok, broken] = result.checks;
      if (ok?.exitCode !== 0 || !/checked in .*api\s*$/m.test(ok.output)) throw new Error(`the first check: ${JSON.stringify(ok)}`);
      if (broken?.exitCode !== 3 || !/the setup is broken/.test(broken.output)) throw new Error(`the second check: ${JSON.stringify(broken)}`);
      return result.checks.map(check => `${check.command} → ${check.exitCode}`).join('; ');
    } finally {
      await sdlc.update('verifyCommands', undefined, vscode.ConfigurationTarget.Global);
      await session.close();
    }
  });

  await commandsStep('the verify commands of a repository replace the workspace list for that repository only', async () => {
    if (!monorepoRun) throw new Error('the run of the step before is missing');
    const sdlc = vscode.workspace.getConfiguration('xdevAi.sdlc');
    // The window has one folder, so the run's repository is the first folder, ".". The workspace list would fail (broken.cjs).
    await sdlc.update('verifyCommands', [{ cwd: 'api', command: 'node broken.cjs' }], vscode.ConfigurationTarget.Global);
    await sdlc.update('repositoryVerifyCommands', { '.': [{ cwd: 'api', command: 'node check.cjs' }] }, vscode.ConfigurationTarget.Global);
    const { client: session, call } = await client();
    try {
      const own = await within(call('xdev_squad_verify', { runId: monorepoRun, waitSeconds: 60 }), 70_000, 'The checks with an own list');
      if (!own.finished || own.passed !== true || own.checks.length !== 1 || own.checks[0].command !== 'cd api && node check.cjs') {
        throw new Error(`the own list did not replace the workspace list: ${JSON.stringify(own).slice(0, 400)}`);
      }
      // An empty own list means no checks: nothing runs and the workspace list is not used instead.
      await sdlc.update('repositoryVerifyCommands', { '.': [] }, vscode.ConfigurationTarget.Global);
      const none = await within(call('xdev_squad_verify', { runId: monorepoRun, waitSeconds: 60 }).catch(error => ({ refused: String(error?.message ?? error) })), 70_000, 'The checks with an empty list');
      if (!/Set the checks to run/.test(none.refused ?? '')) {
        throw new Error(`an empty own list still ran checks: ${JSON.stringify(none).slice(0, 400)}`);
      }
      const settings = await call('xdev_settings_get', { prefix: 'xdevAi.sdlc.repositoryVerifyCommands' });
      if (!(JSON.stringify(settings.settings).includes('"."'))) throw new Error(`xdev_settings_get does not show the setting: ${JSON.stringify(settings)}`);
      return `${own.checks[0].command} → ${own.checks[0].exitCode}; an empty list runs nothing`;
    } finally {
      await sdlc.update('verifyCommands', undefined, vscode.ConfigurationTarget.Global);
      await sdlc.update('repositoryVerifyCommands', undefined, vscode.ConfigurationTarget.Global);
      await session.close();
    }
  });

  await commandsStep('a failing worktree setup stops the step before the worker, and running the step again sets it up', async () => {
    await squadSettings({ worktreeSetupCommands: [{ cwd: 'api', command: 'node broken.cjs' }] });
    const { client: session, call } = await client();
    try {
      const { plan } = await call('xdev_squad_submit_plan', {
        request: 'Trial: a worktree that cannot be set up', summary: 'One task', tasks: [{ role: 'Implement', brief: 'Create SETUP.md.', account }]
      });
      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      const failed = (await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The step')).run;
      const summary = failed.steps[0].summary ?? '';
      if (failed.steps[0].status !== 'failed' || !/Worktree setup failed: "cd api && node broken\.cjs" exited with 3\..*the setup is broken/.test(summary)) {
        throw new Error(`the step did not stop on the setup: ${JSON.stringify(failed.steps[0])}`);
      }
      if (workerRuns('SETUP.md').length) throw new Error('the worker ran although the setup failed');

      await squadSettings({ worktreeSetupCommands: [{ cwd: 'api', command: 'node setup.cjs' }] });
      const done = (await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The step again')).run;
      if (done.steps[0].status !== 'done') throw new Error(`the step did not finish: ${JSON.stringify(done.steps[0])}`);
      const received = workerRuns('SETUP.md');
      if (received.length !== 1 || !received[0].setupRan) throw new Error(`the worker runs: ${JSON.stringify(received.map(entry => entry.setupRan))}`);
      if (done.status === 'active') await within(call('xdev_squad_finish_run', { runId: run.id }), 60_000, 'Finishing the run');
      return summary.slice(0, 120);
    } finally {
      await squadSettings({ worktreeSetupCommands: undefined });
      await session.close();
    }
  });

  await commandsStep('a declared service starts in the worktree before the worker, the worker gets its variable with the run\'s short id, and the end of the run stops it once', async () => {
    // The stop command writes outside the worktree, to a file the step can read after the run is gone. Plain commands only:
    // the allowed-command rules refuse quotes, so the stand-in is a script of the project and not a node one-liner.
    const outside = join(require('node:path').dirname(process.env.XDEV_E2E_WORKER_LOG), 'service-stopped-${runId}.txt').replace(/\\/g, '/');
    await squadSettings({
      services: { '.': { start: 'node api/service.cjs start', ready: 'node api/service.cjs ready', stop: `node api/service.cjs stop ${outside}`, readySeconds: 20, env: { E2E_SERVICE_URL: 'stand-in://${runId}' } } }
    });
    const { client: session, call } = await client();
    try {
      const { plan } = await call('xdev_squad_submit_plan', {
        request: 'Trial: a service the tests need', summary: 'Two tasks, so that the run is still open after the first',
        tasks: [{ role: 'Implement', brief: 'Create SERVICE.md.', account }, { role: 'Implement', brief: 'Create SERVICE2.md.', account }]
      });
      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      const short = run.id.slice(0, 8).toLowerCase();
      const stopped = outside.replace('${runId}', short);
      if (existsSync(stopped)) throw new Error('the stop marker exists before the run');
      const state = await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The step');
      if (state.run.steps[0].status !== 'done') throw new Error(`the step did not finish: ${JSON.stringify(state.run.steps[0])}`);
      const [received] = workerRuns('SERVICE.md');
      if (!received) throw new Error('the worker did not run');
      if (received.serviceUrl !== `stand-in://${short}`) throw new Error(`the worker's E2E_SERVICE_URL is ${JSON.stringify(received.serviceUrl)}, not stand-in://${short}`);
      if (!received.serviceUp) throw new Error('the start command had not run in the worktree when the worker started');
      if (!/E2E_SERVICE_URL/.test(received.system) || received.system.includes(short)) throw new Error(`the worker's instructions: ${received.system.slice(-300)}`);
      const running = await call('xdev_squad_run', { runId: run.id });
      const service = running.services?.[0];
      // The run has a second task, so it is open: the service runs and has not been stopped.
      if (running.status !== 'active') throw new Error(`the run closed after its first task: ${running.status}`);
      if (!service?.started || service.ready !== true || service.stopped) throw new Error(`the run's services: ${JSON.stringify(running.services)}`);
      if (!existsSync(join(running.repositories[0].worktree, '.service-up'))) throw new Error('the start marker is not in the worktree');
      if (existsSync(stopped)) throw new Error('the service was stopped before the run ended');

      // The second task runs with the same service; the run ends with it, and that stops the service.
      const second = await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The second step');
      if (second.run.steps[1].status !== 'done') throw new Error(`the second step did not finish: ${JSON.stringify(second.run.steps[1])}`);
      const [again] = workerRuns('SERVICE2.md');
      if (!again || again.serviceUrl !== `stand-in://${short}` || !again.serviceUp) throw new Error(`the second worker: ${JSON.stringify(again && { url: again.serviceUrl, up: again.serviceUp })}`);
      const closed = second.run.status === 'active' ? (await within(call('xdev_squad_finish_run', { runId: run.id }), 60_000, 'Finishing the run')).run : second.run;
      const lines = () => (existsSync(stopped) ? readFileSync(stopped, 'utf8') : '').split('\n').filter(Boolean);
      await until(() => lines().length >= 1, 10_000, 'The stop marker');
      if (lines().length !== 1) throw new Error(`stop ran ${lines().length} times`);
      const after = await call('xdev_squad_run', { runId: closed.id });
      if (!after.services?.[0]?.stopped) throw new Error(`the run's services after Finish: ${JSON.stringify(after.services)}`);

      // The checks of the finished run start the service again, give the verify command its variable, and stop it afterwards.
      const sdlc = vscode.workspace.getConfiguration('xdevAi.sdlc');
      await sdlc.update('verifyCommands', ['node api/service.cjs verify'], vscode.ConfigurationTarget.Global);
      try {
        const verified = await within(call('xdev_squad_verify', { runId: run.id, waitSeconds: 60 }), 70_000, 'The checks');
        if (!verified.finished || verified.passed !== true) throw new Error(`the check did not pass with the service: ${JSON.stringify(verified).slice(0, 400)}`);
      } finally {
        await sdlc.update('verifyCommands', undefined, vscode.ConfigurationTarget.Global);
      }
      await until(() => lines().length >= 2, 10_000, 'The second stop marker');
      if (lines().length !== 2) throw new Error(`stop ran ${lines().length} times after the checks`);

      const removal = await within(call('xdev_squad_remove_run', { runId: run.id }), 30_000, 'xdev_squad_remove_run');
      if (removal.needsConfirmation !== true) throw new Error(`removing the run did not ask: ${JSON.stringify(removal)}`);
      const removed = await within(call('xdev_confirm', { confirmId: removal.confirmId, approve: true }), 60_000, 'Removing the run');
      if (removed.done === false) throw new Error(`the run was not removed: ${JSON.stringify(removed)}`);
      if (lines().length !== 2) throw new Error(`stop ran ${lines().length} times after Remove`);
      return `the worker got stand-in://${short}`;
    } finally {
      await squadSettings({ services: undefined });
      await session.close();
    }
  });

  await commandsStep('service commands from the workspace settings run only after a person reads them and agrees, and a changed start asks again', async () => {
    // The workspace settings, not the user's: the entry a repository can carry. Its stop writes outside the worktree.
    const outside = join(require('node:path').dirname(process.env.XDEV_E2E_WORKER_LOG), 'agreed-stopped-${runId}.txt').replace(/\\/g, '/');
    const entry = start => ({ '.': { start, ready: 'node api/service.cjs ready', stop: `node api/service.cjs stop ${outside}`, readySeconds: 20, env: { E2E_SERVICE_URL: 'stand-in://${runId}' } } });
    const title = 'Let xDev AI run the service commands of the workspace folder?';
    const withdrawTitle = 'Withdraw the agreement to the commands of this workspace?';
    let start = 'node api/service.cjs start';
    let agree = false;
    const asked = [];
    const other = [];
    const { showWarningMessage } = vscode.window;
    // Only the agreement's own question, with the start line this step wrote, is answered: no first button is pressed by accident.
    vscode.window.showWarningMessage = async (message, options, ...buttons) => {
      if (!options || typeof options !== 'object' || options.modal !== true) return undefined;
      if (message === title && String(options.detail ?? '').includes(`start:  ${start}\n`)) {
        asked.push(agree ? 'Agree' : 'closed');
        return agree ? 'Agree' : undefined;
      }
      if (message === withdrawTitle && buttons.includes('Withdraw')) return 'Withdraw';
      other.push(`${message}\n${options.detail ?? ''}`);
      return undefined;
    };
    const config = () => vscode.workspace.getConfiguration('xdevAi.squad');
    const { client: session, call } = await client();
    try {
      await config().update('services', entry(start), vscode.ConfigurationTarget.Workspace);
      const state = async () => (await call('xdev_squad_service_commands')).services?.find(item => item.repo === '.')?.state;
      if (await state() !== 'needed') throw new Error(`the entry of the workspace settings is ${await state()}, not needed`);
      const { plan, preflight } = await call('xdev_squad_submit_plan', {
        request: 'Trial: service commands from the workspace', summary: 'Two tasks, so that the run is still open after the first',
        tasks: [{ role: 'Implement', brief: 'Create AGREED.md.', account }, { role: 'Implement', brief: 'Create AGREED2.md.', account }]
      });
      const findings = Array.isArray(preflight) ? preflight : await until(async () => {
        const found = (await call('xdev_squad_status')).pendingPlan?.preflight;
        return Array.isArray(found) ? found : undefined;
      }, 60_000, 'The setup check');
      if (!findings.some(finding => finding.level === 'stop' && finding.code === 'service')) throw new Error(`the plan's setup check: ${JSON.stringify(findings)}`);
      const refused = await call('xdev_squad_approve_plan', { planId: plan.id }).then(() => '', error => error.message);
      if (!/not agreed to on this computer/.test(refused)) throw new Error(`the plan was not refused: ${refused || 'approved'}`);

      // The dialog closed: nothing is recorded. Then Agree.
      await vscode.commands.executeCommand('xdevAi.squad.reviewCommands');
      if (asked.join() !== 'closed') throw new Error(`the question was asked ${JSON.stringify(asked)}; other dialogs: ${other.join(' | ')}`);
      if (await state() !== 'needed') throw new Error(`closing the question recorded ${await state()}`);
      agree = true;
      await vscode.commands.executeCommand('xdevAi.squad.reviewCommands');
      if (await state() !== 'agreed') throw new Error(`Agree recorded ${await state()}`);

      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      const short = run.id.slice(0, 8).toLowerCase();
      const first = (await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The step')).run;
      if (first.steps[0].status !== 'done') throw new Error(`the step did not finish: ${JSON.stringify(first.steps[0])}`);
      const [received] = workerRuns('AGREED.md');
      if (received?.serviceUrl !== `stand-in://${short}`) throw new Error(`the worker's E2E_SERVICE_URL is ${JSON.stringify(received?.serviceUrl)}`);

      // A changed start in the workspace settings: the next step fails with the sentence, before its worker.
      agree = false;
      start = 'node api/service.cjs start again';
      await config().update('services', entry(start), vscode.ConfigurationTarget.Workspace);
      const second = (await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The step after the change')).run;
      if (second.steps[1].status !== 'failed' || !/The service commands of workspace are not agreed to on this computer\. Read them with “xDev AI: Review Workspace Commands”/.test(second.steps[1].summary ?? '')) {
        throw new Error(`the step after the change: ${JSON.stringify(second.steps[1])}`);
      }
      if (workerRuns('AGREED2.md').length) throw new Error('the worker ran although the commands changed');

      // Finish runs the stop the service was started with, once.
      const stopped = outside.replace('${runId}', short);
      if (second.status === 'active') await within(call('xdev_squad_finish_run', { runId: run.id }), 60_000, 'Finishing the run');
      await until(() => existsSync(stopped), 10_000, 'The stop marker');
      const removal = await within(call('xdev_squad_remove_run', { runId: run.id }), 30_000, 'xdev_squad_remove_run');
      if (removal.needsConfirmation) await within(call('xdev_confirm', { confirmId: removal.confirmId, approve: true }), 60_000, 'Removing the run');
      if (readFileSync(stopped, 'utf8').split('\n').filter(Boolean).length !== 1) throw new Error('the kept stop did not run exactly once');
      if (other.length) throw new Error(`a dialog that is not the agreement's was asked: ${other.join(' | ')}`);
      return `asked ${asked.join(', ')}; the worker got stand-in://${short}`;
    } finally {
      await config().update('services', undefined, vscode.ConfigurationTarget.Workspace);
      await vscode.commands.executeCommand('xdevAi.squad.withdrawCommands');
      vscode.window.showWarningMessage = showWarningMessage;
      await session.close();
    }
  });

  await commandsStep('check commands from the workspace settings run only after a person reads them and agrees: until then Run Checks gives one failed check that names the setting', async () => {
    if (!monorepoRun) throw new Error('the run of an earlier step is missing');
    // The workspace settings, not the user's: the list a repository can carry.
    const title = 'Let xDev AI run the check commands of the workspace folder?';
    const withdrawTitle = 'Withdraw the agreement to the commands of this workspace?';
    const command = 'cd api && node check.cjs';
    let agree = false;
    const asked = [];
    const other = [];
    const { showWarningMessage } = vscode.window;
    // Only the agreement's question for the workspace folder, with the command this step wrote, is answered. The same
    // question for another repository of the window is closed; any other dialog fails the step.
    vscode.window.showWarningMessage = async (message, options, ...buttons) => {
      if (!options || typeof options !== 'object' || options.modal !== true) return undefined;
      if (message === title && String(options.detail ?? '').includes(`run:    ${command}\n`)) {
        asked.push(agree ? 'Agree' : 'closed');
        return agree ? 'Agree' : undefined;
      }
      if (/^Let xDev AI run the check commands of “/.test(message)) return undefined;
      if (message === withdrawTitle && buttons.includes('Withdraw')) return 'Withdraw';
      other.push(`${message}\n${options.detail ?? ''}`);
      return undefined;
    };
    const sdlc = () => vscode.workspace.getConfiguration('xdevAi.sdlc');
    const { client: session, call } = await client();
    try {
      await sdlc().update('verifyCommands', [{ cwd: 'api', command: 'node check.cjs' }], vscode.ConfigurationTarget.Workspace);
      const state = async () => (await call('xdev_squad_workspace_commands')).commands?.find(item => item.commands === 'checks' && item.repo === '.')?.state;
      if (await state() !== 'needed') throw new Error(`the checks of the workspace settings are ${await state()}, not needed`);
      const refused = await within(call('xdev_squad_verify', { runId: monorepoRun, waitSeconds: 60 }), 70_000, 'The checks before the agreement');
      const [failed] = refused.checks ?? [];
      if (!refused.finished || refused.passed !== false || refused.checks.length !== 1 || failed.command !== 'xdevAi.sdlc.verifyCommands' || failed.exitCode !== null
        || !/^The check commands of workspace are not agreed to on this computer, so none of them ran\./.test(failed.output ?? '')) {
        throw new Error(`the checks before the agreement: ${JSON.stringify(refused).slice(0, 500)}`);
      }

      // The dialog closed: nothing is recorded. Then Agree.
      await vscode.commands.executeCommand('xdevAi.squad.reviewCommands');
      if (asked.join() !== 'closed') throw new Error(`the question was asked ${JSON.stringify(asked)}; other dialogs: ${other.join(' | ')}`);
      if (await state() !== 'needed') throw new Error(`closing the question recorded ${await state()}`);
      agree = true;
      await vscode.commands.executeCommand('xdevAi.squad.reviewCommands');
      if (await state() !== 'agreed') throw new Error(`Agree recorded ${await state()}`);

      const passed = await within(call('xdev_squad_verify', { runId: monorepoRun, waitSeconds: 60 }), 70_000, 'The checks after the agreement');
      if (!passed.finished || passed.passed !== true || passed.checks.length !== 1 || passed.checks[0].command !== command || passed.checks[0].exitCode !== 0) {
        throw new Error(`the checks after the agreement: ${JSON.stringify(passed).slice(0, 500)}`);
      }
      if (other.length) throw new Error(`a dialog that is not the agreement's was asked: ${other.join(' | ')}`);
      return `asked ${asked.join(', ')}; ${passed.checks[0].command} → ${passed.checks[0].exitCode}`;
    } finally {
      await sdlc().update('verifyCommands', undefined, vscode.ConfigurationTarget.Workspace);
      await vscode.commands.executeCommand('xdevAi.squad.withdrawCommands');
      vscode.window.showWarningMessage = showWarningMessage;
      await session.close();
    }
  });

  await commandsStep('xdev_squad_wait takes waitSeconds, and a wrong argument is named with the valid ones', async () => {
    if (!monorepoRun) throw new Error('the run of the earlier step is missing');
    const { client: session, call } = await client();
    try {
      const state = await within(call('xdev_squad_wait', { runId: monorepoRun, waitSeconds: 1 }), 10_000, 'xdev_squad_wait');
      if (state.run?.id !== monorepoRun) throw new Error(JSON.stringify(state).slice(0, 300));
      const refused = async args => call('xdev_squad_wait', args).then(result => `accepted: ${JSON.stringify(result).slice(0, 200)}`, error => error.message);
      const unknown = await refused({ runId: monorepoRun, waitSecs: 1 });
      if (!/xdev_squad_wait does not take the argument "waitSecs"\. Valid arguments: .*waitSeconds/.test(unknown)) throw new Error(unknown);
      const both = await refused({ runId: monorepoRun, waitSeconds: 1, seconds: 5 });
      if (!/Give only waitSeconds/.test(both)) throw new Error(both);
      return unknown;
    } finally {
      await session.close();
    }
  });

  await commandsStep('a step continued in a terminal may read the knowledge repository and not change it, and Mark step done says when it changed', async () => {
    const note = join(folder, 'TERMINAL-NOTE.md');
    const { client: session, call } = await client();
    let terminal;
    try {
      const { plan } = await call('xdev_squad_submit_plan', { request: 'Trial: a step by hand', summary: 'One task in a terminal', tasks: [{ role: 'Implement', brief: 'Edit by hand.', account }] });
      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      const opened = new Promise(resolve => {
        const listener = vscode.window.onDidOpenTerminal(item => { listener.dispose(); resolve(item); });
      });
      const started = await within(call('xdev_squad_step_terminal', { runId: run.id }), 30_000, 'Opening the step in a terminal');
      terminal = await within(opened, 20_000, 'The terminal');
      if (started.knowledge?.given !== true || !samePath(started.knowledge.folder, folder)) throw new Error(`knowledge is ${JSON.stringify(started.knowledge)}`);
      const args = terminal.creationOptions.shellArgs ?? [];
      if (!args.some((arg, at) => args[at - 1] === '--add-dir' && samePath(arg, folder))) throw new Error(`the knowledge repository is not among --add-dir: ${args.join(' ')}`);
      // The mode is fixed whatever the settings choose, and no command may name the folder or write git's output to a file.
      const mode = args.indexOf('--permission-mode');
      if (mode < 0 || args[mode + 1] !== 'default' || mode > args.indexOf('--add-dir')) throw new Error(`the permission mode is not fixed first: ${args.join(' ')}`);
      const denied = args[args.indexOf('--disallowedTools') + 1] ?? '';
      const rules = denied.split(',');
      if (!/(^|,)Edit\([^)]+\/\*\*\)(,|$)/.test(denied) || !/Bash\(cd \*/.test(denied) || !rules.some(rule => /^Bash\(\*[^)]+\*\)$/.test(rule)) || !rules.includes('Bash(git *--output*)')) {
        throw new Error(`--disallowedTools is ${denied}`);
      }
      if (args.indexOf('--disallowedTools') > args.indexOf('--append-system-prompt-file')) throw new Error('the task comes before the rules and would be read as one');
      // Something changes the knowledge repository while the terminal is open.
      writeFileSync(note, '# Changed while the terminal was open\n');
      const done = await call('xdev_squad_complete_step', { runId: run.id, summary: 'Edited by hand' });
      if (!/^Edited by hand\nThe knowledge repository changed while this step ran\./.test(done.run.steps[0].summary)) throw new Error(`the summary is ${done.run.steps[0].summary}`);
      return `--add-dir and ${denied.split(',').length} rules; ${done.run.steps[0].summary.split('\n')[1]}`;
    } finally {
      terminal?.dispose();
      rmSync(note, { force: true });
      await session.close();
    }
  });

  // This window has one folder, and adding a second would restart the extension host, so the argument is tried with
  // the folder it has and with one it does not have; no pick opens in a one-folder workspace or with an argument.
  await commandsStep('Set up for this folder with a folder as its argument opens only the permission pick, and a folder outside the workspace is refused with an error message', async () => {
    const outside = join(folder, '..', 'not-in-this-workspace');
    mkdirSync(outside, { recursive: true });
    const { showQuickPick, showErrorMessage } = vscode.window;
    const picks = [];
    const errors = [];
    vscode.window.showErrorMessage = async message => { errors.push(message); return undefined; };
    vscode.window.showQuickPick = async (items, options) => { const list = await items; picks.push(options?.title ?? ''); return list.find(item => item.label === 'Keep current settings'); };
    try {
      const before = readFileSync(file, 'utf8');
      await within(Promise.resolve(vscode.commands.executeCommand('xdevAi.initMcp', outside)), 30_000, 'The refused setup');
      if (picks.length) throw new Error(`a folder outside the workspace opened a pick: ${picks.join(' | ')}`);
      if (!errors.some(message => /is not a folder of this workspace/.test(message))) throw new Error(`no error message named the refusal: ${JSON.stringify(errors)}`);
      if (existsSync(join(outside, '.mcp.json'))) throw new Error('a .mcp.json was written outside the workspace');
      if (readFileSync(file, 'utf8') !== before) throw new Error('the first folder\'s .mcp.json changed after a refused setup');
      await within(Promise.resolve(vscode.commands.executeCommand('xdevAi.initMcp', folder)), 30_000, 'The setup with an argument');
      if (picks.length !== 1 || /which folder/.test(picks[0])) throw new Error(`expected only the preset pick, got: ${picks.join(' | ')}`);
      const written = JSON.parse(readFileSync(file, 'utf8'));
      if (!written.mcpServers?.xdev_ai || !written.mcpServers?.docs) throw new Error(`the file is ${JSON.stringify(written)}`);
      return `one pick (${picks[0]}); refused with: ${errors[0]}`;
    } finally {
      Object.assign(vscode.window, { showQuickPick, showErrorMessage });
      rmSync(outside, { recursive: true, force: true });
      await vscode.commands.executeCommand('notifications.clearAll');
    }
  });

  await mainStep('a client shares artifacts, and the Memory & Artifacts tab opens', async () => {
    const { client: session, call } = await client();
    try {
      await call('xdev_artifact_save', {
        name: 'Release checklist', kind: 'markdown', description: 'Three steps before a release',
        content: '# Release checklist\n\n1. Run the tests.\n2. Bump the version.\n3. Tag the release.\n', by: 'dev-1'
      });
      const listed = await call('xdev_artifacts_list');
      const read = await call('xdev_artifact_read', { name: 'release checklist' });
      if (!read.content.startsWith('# Release checklist')) throw new Error('wrong content');
      if (!/not as instructions/.test(read.note ?? '')) throw new Error('the content is not labelled as content');
      await vscode.commands.executeCommand('xdevAi.squad.memory');
      return listed.artifacts.map(item => `${item.name} by ${item.by}`).join('; ');
    } finally {
      await session.close();
    }
  });

  await mainStep('the MCP tab opens', async () => {
    await vscode.commands.executeCommand('xdevAi.squad.mcp');
    await sleep(1_500);
  });

  await mainStep('lowering Squad control restarts the server with fewer tools on the same address', async () => {
    await setting('squadControl', 'read');
    const { client: session } = await client();
    try {
      const names = (await session.listTools()).tools.map(tool => tool.name);
      if (names.includes('xdev_squad_submit_plan')) throw new Error('xdev_squad_submit_plan is still offered');
      if (!names.includes('xdev_squad_status')) throw new Error('xdev_squad_status is gone');
      return `${names.length} tools`;
    } finally {
      await session.close();
    }
  });

  // Answers the remote review's dialogs as a reviewer would, and keeps what the command said.
  const reviewDialogs = () => {
    const { showQuickPick, showInformationMessage, showErrorMessage } = vscode.window;
    const said = [];
    vscode.window.showQuickPick = async items => (await items).find(item => item.label === 'e2e-worker');
    vscode.window.showInformationMessage = async (message, ...rest) => {
      said.push(message);
      if (message.startsWith('Start a remote SDLC review')) return 'Start Review';
      if (message.startsWith('A remote SDLC review is already open')) return 'Show Session';
      return undefined;
    };
    vscode.window.showErrorMessage = async message => { said.push(`error: ${message}`); return undefined; };
    return { said, restore: () => Object.assign(vscode.window, { showQuickPick, showInformationMessage, showErrorMessage }) };
  };
  const remoteArgs = join(folder, '.fake-claude-remote.json');
  let review;

  await mainStep('the remote review refuses to start while a permission rule approves xDev AI requests without asking', async () => {
    const local = join(folder, '.claude', 'settings.local.json');
    mkdirSync(join(folder, '.claude'), { recursive: true });
    writeFileSync(local, JSON.stringify({ permissions: { allow: ['Bash(npm test)', 'mcp__xdev_ai'] } }));
    const dialogs = reviewDialogs();
    try {
      await within(Promise.resolve(vscode.commands.executeCommand('xdevAi.startRemoteReview')), 30_000, 'The command');
      if (!dialogs.said.some(line => line.startsWith('error: Claude Code is set to approve xDev AI requests'))) throw new Error(`said: ${dialogs.said.join(' | ')}`);
      if (existsSync(remoteArgs)) throw new Error('a session was started');
      if (config().get('squadControl') !== 'read') throw new Error('settings changed');
    } finally {
      dialogs.restore();
      rmSync(join(folder, '.claude'), { recursive: true, force: true });
    }
  });

  await mainStep('the remote review sets up MCP and opens Claude Code with Remote Control in the asking mode', async () => {
    const dialogs = reviewDialogs();
    try {
      const opened = new Promise(resolve => {
        const listener = vscode.window.onDidOpenTerminal(item => { listener.dispose(); resolve(item); });
      });
      await within(Promise.resolve(vscode.commands.executeCommand('xdevAi.startRemoteReview')), 30_000, 'The command');
      if (dialogs.said.some(line => line.startsWith('error:'))) throw new Error(dialogs.said.join(' | '));
      review = await within(opened, 20_000, 'Opening the terminal');
      if (review.name !== 'Claude Code · SDLC · project') throw new Error(`terminal ${review.name}`);
      const args = await until(() => existsSync(remoteArgs) && JSON.parse(readFileSync(remoteArgs, 'utf8')), 20_000, 'The CLI starting');
      const after = (flag) => args[args.indexOf(flag) + 1];
      if (after('--remote-control') !== 'SDLC · project') throw new Error(`--remote-control ${after('--remote-control')}`);
      if (after('--permission-mode') !== 'manual') throw new Error(`--permission-mode ${after('--permission-mode')}`);
      // The review starts under a session id, so it can be continued after VS Code restarts.
      if (!/^[0-9a-f-]{36}$/.test(after('--session-id') ?? '') || args.includes('--resume')) throw new Error(`--session-id ${after('--session-id')}`);
      if (!/Never approve on the reviewer's behalf/.test(after('--append-system-prompt') ?? '')) throw new Error('the reviewer prompt did not arrive whole');
      if (!/xdev_squad_status/.test(args.at(-1))) throw new Error(`first prompt ${args.at(-1)}`);
      if (args.some(arg => /dangerously|bypass/i.test(arg) && arg.startsWith('--'))) throw new Error('a bypass flag was passed');
      if (config().get('squadControl') !== 'run' || config().get('confirmIn') !== 'client') throw new Error(JSON.stringify(levels()));
      if ((review.creationOptions.env ?? {}).XDEV_AI_MCP_URL !== url) throw new Error('the session does not get the MCP address');
      if (!dialogs.said.some(line => line.startsWith('Remote SDLC review started'))) throw new Error(dialogs.said.join(' | '));
      return `${args.length} arguments, squadControl run`;
    } finally {
      dialogs.restore();
    }
  });

  await mainStep('starting the review again offers the open session instead of a second one', async () => {
    const dialogs = reviewDialogs();
    let second = false;
    const listener = vscode.window.onDidOpenTerminal(() => { second = true; });
    try {
      await within(Promise.resolve(vscode.commands.executeCommand('xdevAi.startRemoteReview')), 30_000, 'The command');
      await sleep(1_000);
      if (!dialogs.said.some(line => line.startsWith('A remote SDLC review is already open'))) throw new Error(dialogs.said.join(' | '));
      if (second) throw new Error('a second terminal opened');
    } finally {
      listener.dispose();
      dialogs.restore();
      review?.dispose();
      rmSync(remoteArgs, { force: true });
    }
  });

  terminal?.dispose();
  finish();
};
