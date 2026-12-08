// Runs inside the extension host of a real VS Code window (`node e2e/run.cjs views`): an AI terminal opens and is
// remembered, the Project Overview shows the window, and a step is watched while its worker works.
// The stand-in for Claude Code stays open in a terminal here and logs how each terminal started it.
const vscode = require('vscode');
const { existsSync, readFileSync } = require('node:fs');
const { connect, steps, until, within } = require('./steps.cjs');

exports.run = async () => {
  const account = process.env.XDEV_E2E_ACCOUNT;
  const terminalLog = process.env.XDEV_E2E_TERMINAL_LOG;
  const { step, finish } = steps();
  let token;
  let url;
  const client = () => until(() => connect(url, token).catch(() => undefined), 15_000, 'Connecting to the MCP server');
  const withClient = async run => {
    const { client: session, call } = await client();
    try {
      return await run(call);
    } finally {
      await session.close();
    }
  };
  const terminalId = terminal => terminal.creationOptions.env?.XDEV_AI_TERMINAL_ID;
  const starts = () => existsSync(terminalLog) ? readFileSync(terminalLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const sessionOf = argv => argv[argv.indexOf('--session-id') + 1];
  const tabs = label => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(item => item.input instanceof vscode.TabInputWebview && item.label === label);

  {
    let terminal;
    await step('an AI terminal opens under a session id and is remembered', async () => {
      await vscode.extensions.getExtension('xdev-asia.xdev-ai').activate();
      const opened = new Promise(resolve => {
        const listener = vscode.window.onDidOpenTerminal(item => { listener.dispose(); resolve(item); });
      });
      void vscode.commands.executeCommand('xdevAi.openTerminal', account);
      terminal = await within(opened, 20_000, 'Opening the terminal');
      const env = await until(() => terminal.creationOptions.env?.XDEV_AI_MCP_TOKEN && terminal.creationOptions.env, 20_000, 'The MCP token');
      ({ XDEV_AI_MCP_URL: url, XDEV_AI_MCP_TOKEN: token } = env);
      const id = terminalId(terminal);
      if (!id) throw new Error('the terminal has no XDEV_AI_TERMINAL_ID');
      const [started] = await until(() => starts().length && starts(), 30_000, 'The CLI starting in the terminal');
      if (!started.argv.includes('--session-id')) throw new Error(`started with ${JSON.stringify(started.argv)}`);
      const sessionId = sessionOf(started.argv);
      const listed = await withClient(async call => (await call('xdev_terminals_list')).terminals);
      const mine = listed.find(item => item.id === id);
      if (!mine?.open || mine.account !== account || mine.sessionId !== sessionId) throw new Error(`not listed as open: ${JSON.stringify(listed)}`);
      return `terminal ${id.slice(0, 8)}, session ${sessionId.slice(0, 8)}`;
    });

    await step('the Project Overview opens as one tab and shows the account, the terminal, and MCP', async () => {
      await vscode.commands.executeCommand('xdevAi.overview');
      await until(() => tabs('xDev AI Overview').length, 10_000, 'The overview tab');
      await vscode.commands.executeCommand('xdevAi.overview');
      if (tabs('xDev AI Overview').length !== 1) throw new Error(`${tabs('xDev AI Overview').length} overview tabs`);
      const overview = await withClient(call => call('xdev_overview'));
      if (!overview.accounts.some(item => item.id === account)) throw new Error('the account is missing');
      const mine = overview.terminals.find(item => item.id === terminalId(terminal));
      if (!mine?.open || mine.accountId !== account) throw new Error(`the terminal is missing: ${JSON.stringify(overview.terminals)}`);
      if (overview.totals.terminalsOpen !== 1 || !overview.mcp?.running) throw new Error(JSON.stringify({ totals: overview.totals, mcp: overview.mcp }));
      if (JSON.stringify(overview).includes('globalStorage')) throw new Error('an account directory leaked');
      return `${overview.accounts.length} accounts, ${overview.totals.terminalsOpen} terminal open, ${overview.mcp.tools} tools`;
    });

    await step('a step is watched while its worker works, on the board and over MCP', async () => {
      await vscode.commands.executeCommand('xdevAi.squad.board');
      await until(() => tabs('Squad Board').length, 10_000, 'The board tab');
      return withClient(async call => {
        const { plan } = await call('xdev_squad_submit_plan', { request: 'Trial: watch', summary: 'One task to watch', tasks: [{ role: 'Implement', brief: 'Create LIVE.md.', account }] });
        const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
        const idle = await call('xdev_squad_step_activity', { runId: run.id });
        if (idle.working || idle.source !== 'none') throw new Error(`before the step: ${JSON.stringify(idle)}`);
        await call('xdev_squad_run_step', { runId: run.id, waitSeconds: 0 });
        // The call waits for the first thing the worker does and returns it while the step still works.
        const live = await within(call('xdev_squad_step_activity', { runId: run.id, after: 0, waitSeconds: 30 }), 40_000, 'The first live entry');
        if (live.source !== 'live' || !live.working) throw new Error(`not live: ${JSON.stringify(live)}`);
        if (!live.items.some(item => /LIVE\.md/.test(item.text))) throw new Error(`the write is not shown: ${JSON.stringify(live.items)}`);
        const overview = await call('xdev_overview');
        const shown = overview.runs.find(item => item.id === run.id);
        if (shown?.state !== 'working') throw new Error(`the overview shows ${JSON.stringify(shown)}`);
        await until(async () => !(await call('xdev_squad_step_activity', { runId: run.id, step: 0 })).working, 60_000, 'The step ending');
        const ended = await call('xdev_squad_step_activity', { runId: run.id, step: 0 });
        if (ended.source === 'live' || ended.status !== 'done' || !/LIVE\.md/.test(ended.summary ?? '')) throw new Error(`after the step: ${JSON.stringify(ended)}`);
        return `live: ${live.items.map(item => `${item.kind} ${item.text.split(/[\\/]/).pop()}`).join(', ')}; then ${ended.status}: ${ended.summary}`;
      });
    });
  }
  finish();
};
