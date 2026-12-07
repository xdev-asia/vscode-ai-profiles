// Runs inside the extension host of a fresh VS Code window and drives an SDLC workflow the way an AI client does:
// requirements and design approved through MCP confirmations, a plan linked to the workflow, a real worktree build
// by the stand-in worker, real checks (xdevAi.sdlc.verifyCommands), and the release notes committed on the branch.
const vscode = require('vscode');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { connect, steps, until, within } = require('./steps.cjs');

exports.run = async () => {
  const account = process.env.XDEV_E2E_ACCOUNT;
  const { step, finish } = steps();
  let token;
  let url;
  let terminal;
  const client = () => until(() => connect(url, token).catch(() => undefined), 15_000, 'Connecting to the MCP server');

  await step('the extension activates and its MCP server starts', async () => {
    await vscode.extensions.getExtension('xdev-asia.xdev-ai').activate();
    const commands = await vscode.commands.getCommands(true);
    for (const wanted of ['xdevAi.squad.workflow', 'xdevAi.sdlc.report', 'xdevAi.squad.board', 'xdevAi.squad.approvePlan']) if (!commands.includes(wanted)) throw new Error(`${wanted} is not registered`);
    const opened = new Promise(resolve => {
      const listener = vscode.window.onDidOpenTerminal(item => { listener.dispose(); resolve(item); });
    });
    void vscode.commands.executeCommand('xdevAi.openTerminal', account);
    terminal = await within(opened, 20_000, 'Opening the terminal');
    const env = await until(() => terminal.creationOptions.env?.XDEV_AI_MCP_TOKEN && terminal.creationOptions.env, 20_000, 'The MCP token');
    ({ XDEV_AI_MCP_URL: url, XDEV_AI_MCP_TOKEN: token } = env);
    return url;
  });

  await step('an SDLC workflow goes from requirements to a release commit: linked plan, real worktree build, real checks, CHANGELOG.md', async () => {
    const { client: session, call } = await client();
    try {
      const approve = async (draft) => {
        const { workflow } = await call('xdev_workflow_status');
        const stage = { workflowId: workflow.id, step: workflow.step };
        if (draft) await call('xdev_workflow_submit_draft', { ...stage, draft });
        const asked = await within(call('xdev_workflow_request_approval', stage), 10_000, `Approval of ${workflow.stage}`);
        if (!asked.confirmId) throw new Error(`no confirmation id: ${JSON.stringify(asked)}`);
        const done = await call('xdev_confirm', { confirmId: asked.confirmId, approve: true });
        if (!done.approved) throw new Error(JSON.stringify(done));
        return done.workflow;
      };
      // The workflow starts from a GitHub issue; its task list is the Requirements draft.
      const started = await call('xdev_workflow_start', { issue: 'https://github.com/acme/trial/issues/42' });
      if (started.workflow.stage !== 'Requirements' || started.workflow.issue?.title !== 'Ship a release note file' || !started.workflow.hasDraft) {
        throw new Error(`not started from the issue: ${JSON.stringify(started.workflow)}`);
      }
      await approve();
      const atPlan = await approve('Create RELEASE.md at the root. Verify with git.');
      if (atPlan.stage !== 'Plan' || atPlan.requirements !== 1) throw new Error(`not at Plan: ${JSON.stringify(atPlan)}`);
      const { plan } = await call('xdev_squad_submit_plan', {
        request: 'Trial: SDLC build', summary: 'One task for the workflow', workflow: true,
        tasks: [{ role: 'Implement', brief: 'REQ-1: Create RELEASE.md.', account }]
      });
      if (!(await call('xdev_workflow_status')).workflow.planPending) throw new Error('the plan is not linked to the workflow');
      const { run } = await within(call('xdev_squad_approve_plan', { planId: plan.id }), 60_000, 'Approving the plan');
      let { workflow } = await call('xdev_workflow_status');
      if (workflow.stage !== 'Build' || workflow.runs[0] !== run.id) throw new Error(`Build is not linked: ${JSON.stringify(workflow)}`);
      const ran = await within(call('xdev_squad_run_step', { runId: run.id, waitSeconds: 60 }), 70_000, 'The Build step');
      if (!ran.finished) throw new Error(JSON.stringify(ran));
      workflow = await until(async () => {
        const status = (await call('xdev_workflow_status')).workflow;
        return status.stage === 'Verify' && status;
      }, 20_000, 'Build completing');
      workflow = (await within(call('xdev_workflow_advance', { workflowId: workflow.id, step: workflow.step }), 60_000, 'Running checks'));
      if (workflow.workflow.checks?.passed !== 2) throw new Error(`checks: ${JSON.stringify(workflow.workflow.checks)}`);
      await approve();
      const done = await approve('## 0.1.0\n\n### Added\n\n- RELEASE.md (REQ-1)');
      if (done.stage !== null) throw new Error(`not complete: ${JSON.stringify(done)}`);
      const tree = run.repositories[0];
      const changelog = readFileSync(join(tree.worktree, 'CHANGELOG.md'), 'utf8');
      if (!changelog.includes('- RELEASE.md (REQ-1)')) throw new Error(`CHANGELOG.md: ${changelog}`);
      const log = execFileSync('git', ['log', '--format=%s', '-2'], { cwd: tree.worktree, encoding: 'utf8' });
      if (!/^Release notes: /.test(log)) throw new Error(`last commits: ${log}`);
      const message = execFileSync('git', ['log', '--format=%B', '-1'], { cwd: tree.worktree, encoding: 'utf8' });
      if (!message.includes('Closes acme/trial#42')) throw new Error(`the release commit does not close the issue: ${message}`);
      const comments = await until(() => existsSync(process.env.XDEV_E2E_GH_LOG) && readFileSync(process.env.XDEV_E2E_GH_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line)), 10_000, 'The issue comment');
      if (comments.length !== 1 || comments[0].number !== 42 || !/Release approved[\s\S]*Requirements: 1 of 1 covered[\s\S]*Checks: 2 of 2 passed/.test(comments[0].body)) {
        throw new Error(`comments: ${JSON.stringify(comments)}`);
      }
      if (!existsSync(join(tree.worktree, 'RELEASE.md'))) throw new Error('the worker did not create RELEASE.md');
      const { report } = await call('xdev_workflow_report');
      if (!/\| REQ-1: The repository has a RELEASE\.md file \| Implement \(done\) \| Done \|/.test(report)) throw new Error(report);
      return `${tree.branch}: ${log.trim().split('\n').join(' ← ')}; commented on acme/trial#42`;
    } finally {
      await session.close();
      await vscode.commands.executeCommand('notifications.clearAll');
    }
  });

  await step('the SDLC report opens as a Markdown document', async () => {
    await vscode.commands.executeCommand('xdevAi.sdlc.report');
    const editor = await until(() => vscode.window.activeTextEditor?.document.languageId === 'markdown' && vscode.window.activeTextEditor, 10_000, 'The report');
    if (!editor.document.getText().startsWith('# SDLC report')) throw new Error(editor.document.getText().slice(0, 200));
    return `${editor.document.lineCount} lines`;
  });

  await step('the Squad board opens as an editor tab', async () => {
    await vscode.commands.executeCommand('xdevAi.squad.board');
    const tab = await until(() => vscode.window.tabGroups.all.flatMap(group => group.tabs)
      .find(item => item.input instanceof vscode.TabInputWebview && item.label === 'Squad Board'), 10_000, 'The board tab');
    // A second call shows the same board instead of opening another one.
    await vscode.commands.executeCommand('xdevAi.squad.board');
    const boards = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(item => item.label === 'Squad Board');
    if (boards.length !== 1) throw new Error(`${boards.length} board tabs`);
    return tab.label;
  });

  terminal?.dispose();
  finish();
};
