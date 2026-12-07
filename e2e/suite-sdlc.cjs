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
  let releaseRun;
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
      releaseRun = run.id;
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

  await step('the Squad Board is shared on the team branch, and a teammate\'s approval runs here after the owner accepts it', async () => {
    const root = process.env.XDEV_E2E_ROOT;
    const { TeamBranch, gitIn } = require(join(root, 'dist', 'team-git.js'));
    const { TeamSync } = require(join(root, 'dist', 'team-sync.js'));
    const { memberId } = require(join(root, 'dist', 'team-board.js'));
    const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const remote = process.env.XDEV_E2E_REMOTE;
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const before = git(folder, 'status', '--porcelain');
    // The owner's answers to the two questions sharing asks: consent to share, and accepting the teammate's request.
    const asked = [];
    const { showWarningMessage, showInformationMessage } = vscode.window;
    vscode.window.showWarningMessage = (message, ...rest) => {
      if (/^Share your Squad board/.test(message)) { asked.push(message); return Promise.resolve('Share the board'); }
      return showWarningMessage.call(vscode.window, message, ...rest);
    };
    vscode.window.showInformationMessage = (message, ...rest) => {
      if (/^Squad team: /.test(message)) { asked.push(message); return Promise.resolve('Apply'); }
      return showInformationMessage.call(vscode.window, message, ...rest);
    };
    const { client: session, call } = await client();
    try {
      const config = vscode.workspace.getConfiguration('xdevAi.squad.team');
      await config.update('syncSeconds', 15, vscode.ConfigurationTarget.Global);
      await config.update('enabled', true, vscode.ConfigurationTarget.Global);
      const owner = memberId('e2e@example.invalid');
      await until(() => { try { return git(remote, 'ls-tree', '--name-only', '-r', 'xdev-squad', 'members/'); } catch { return ''; } }, 30_000, 'The owner\'s board on the branch');
      if (!asked.some(message => /^Share your Squad board on branch "xdev-squad"/.test(message))) throw new Error(`not asked before sharing: ${JSON.stringify(asked)}`);

      // The owner has a plan waiting; it reaches the branch with the next publish.
      const { plan } = await call('xdev_squad_submit_plan', { request: 'Team trial', summary: 'One task', tasks: [{ role: 'Implement', brief: 'Create TEAM.md.', account }] });

      // A teammate on another clone of the same remote.
      const kimDir = join(process.env.XDEV_E2E_WORK, 'kim');
      execFileSync('git', ['clone', '-q', remote, kimDir]);
      const noop = () => undefined;
      const kim = new TeamSync(new TeamBranch(gitIn(kimDir), join(process.env.XDEV_E2E_WORK, 'kim.index')), {
        member: async () => ({ id: memberId('kim@example.invalid'), name: 'Kim' }), source: () => ({ runs: [], busyRuns: [] }),
        approvals: () => 'ask', ask: async () => undefined, apply: async () => undefined, changed: noop, record: noop
      }, 10);
      execFileSync('git', ['config', 'user.email', 'kim@example.invalid'], { cwd: kimDir });
      execFileSync('git', ['config', 'user.name', 'Kim'], { cwd: kimDir });
      const card = await until(async () => {
        await kim.sync();
        return kim.view().columns.find(column => column.id === 'backlog').cards.find(item => item.request === 'approvePlan' && item.id.includes(plan.id));
      }, 40_000, 'The owner\'s plan on Kim\'s board');
      const ownerView = kim.view().members.find(member => member.id === owner);
      if (ownerView?.name !== 'xDev e2e' || ownerView.workflow?.stage !== null) throw new Error(`owner: ${JSON.stringify(ownerView)}`);
      await kim.request({ card: card.id });

      // The owner's next sync asks, the stubbed answer applies it, and the plan becomes a run on the owner's machine.
      await until(async () => !(await call('xdev_squad_status')).pendingPlan, 60_000, 'The owner applying Kim\'s approval');
      if (!asked.some(message => /^Squad team: Kim approves your plan \(1 task\)/.test(message))) throw new Error(`not asked about the request: ${JSON.stringify(asked)}`);
      const handled = await until(async () => {
        await kim.sync();
        return kim.docOf(owner)?.handled.find(item => item.result === 'applied');
      }, 40_000, 'The result on Kim\'s board');
      if (kim.view().members[0].requested !== 0) throw new Error('the request is still waiting');
      if (git(remote, 'ls-tree', '-r', '--name-only', 'xdev-squad', 'actions/')) throw new Error('the request file was not removed');
      const after = git(folder, 'status', '--porcelain');
      if (after !== before) throw new Error(`the working tree changed:\n${before}\n→\n${after}`);
      if (git(folder, 'branch', '--show-current') !== 'main') throw new Error('the checkout moved off main');
      return `${git(remote, 'rev-list', '--count', 'xdev-squad')} commits on xdev-squad; Kim's approval ${handled.result}`;
    } finally {
      vscode.window.showWarningMessage = showWarningMessage;
      vscode.window.showInformationMessage = showInformationMessage;
      await vscode.workspace.getConfiguration('xdevAi.squad.team').update('enabled', undefined, vscode.ConfigurationTarget.Global);
      await session.close();
    }
  });

  await step('a remote reviewer merges and pushes the release run through MCP, and nothing happens before each yes', async () => {
    const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const remote = process.env.XDEV_E2E_REMOTE;
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const { client: session, call } = await client();
    try {
      let run = await call('xdev_squad_run', { runId: releaseRun });
      if (run.status === 'active') ({ run } = await call('xdev_squad_finish_run', { runId: releaseRun }));
      const branch = run.repositories[0].branch;
      const head = git(folder, 'rev-parse', 'HEAD');
      const merge = await call('xdev_squad_merge', { runId: releaseRun });
      if (!merge.needsConfirmation || !/^Merge .* into main\?$/.test(merge.title)) throw new Error(JSON.stringify(merge));
      if (git(folder, 'rev-parse', 'HEAD') !== head) throw new Error('merged before the yes');
      const merged = await call('xdev_confirm', { confirmId: merge.confirmId, approve: true });
      if (!/^Merged /.test(merged.summary)) throw new Error(JSON.stringify(merged));
      if (!existsSync(join(folder, 'RELEASE.md'))) throw new Error('RELEASE.md is not on main');

      const push = await call('xdev_squad_push', { runId: releaseRun, target: 'main', title: 'feat: add RELEASE.md' });
      if (!push.needsConfirmation || !push.detail.includes('Title: feat: add RELEASE.md')) throw new Error(JSON.stringify(push));
      const declined = await call('xdev_confirm', { confirmId: push.confirmId, approve: false });
      if (declined.done !== false) throw new Error(JSON.stringify(declined));
      if (git(remote, 'branch', '--list', branch)) throw new Error('pushed after a no');
      const again = await call('xdev_squad_push', { runId: releaseRun, target: 'main', title: 'feat: add RELEASE.md' });
      const pushed = await call('xdev_confirm', { confirmId: again.confirmId, approve: true });
      if (!/^Pushed /.test(pushed.summary)) throw new Error(JSON.stringify(pushed));
      if (!git(remote, 'branch', '--list', branch)) throw new Error(`${branch} is not on the remote`);

      const deploy = await call('xdev_squad_deploy', { runId: releaseRun }).then(result => JSON.stringify(result), error => String(error.message ?? error));
      if (!/deploy target/.test(deploy)) throw new Error(`deploy without a target: ${deploy}`);
      return `${branch} merged into main and pushed`;
    } finally {
      await session.close();
    }
  });

  await step('a teammate\'s request waits for the owner, who answers it remotely through MCP after a yes', async () => {
    const root = process.env.XDEV_E2E_ROOT;
    const { TeamBranch, gitIn } = require(join(root, 'dist', 'team-git.js'));
    const { TeamSync } = require(join(root, 'dist', 'team-sync.js'));
    const { memberId } = require(join(root, 'dist', 'team-board.js'));
    const remote = process.env.XDEV_E2E_REMOTE;
    // The owner is away from VS Code: the question there is never answered.
    const { showInformationMessage } = vscode.window;
    let shownInVsCode = 0;
    vscode.window.showInformationMessage = (message, ...rest) => {
      if (/^Squad team: /.test(message)) { shownInVsCode++; return new Promise(() => undefined); }
      return showInformationMessage.call(vscode.window, message, ...rest);
    };
    const { client: session, call } = await client();
    try {
      const config = vscode.workspace.getConfiguration('xdevAi.squad.team');
      await config.update('enabled', true, vscode.ConfigurationTarget.Global);
      const { plan } = await call('xdev_squad_submit_plan', { request: 'Remote team trial', summary: 'One task', tasks: [{ role: 'Implement', brief: 'Create REMOTE.md.', account }] });
      const kimDir = join(process.env.XDEV_E2E_WORK, 'kim-remote');
      execFileSync('git', ['clone', '-q', remote, kimDir]);
      execFileSync('git', ['config', 'user.email', 'kim@example.invalid'], { cwd: kimDir });
      execFileSync('git', ['config', 'user.name', 'Kim'], { cwd: kimDir });
      const noop = () => undefined;
      const kim = new TeamSync(new TeamBranch(gitIn(kimDir), join(process.env.XDEV_E2E_WORK, 'kim-remote.index')), {
        member: async () => ({ id: memberId('kim@example.invalid'), name: 'Kim' }), source: () => ({ runs: [], busyRuns: [] }),
        approvals: () => 'ask', ask: async () => undefined, apply: async () => undefined, changed: noop, record: noop
      }, 10);
      const card = await until(async () => {
        await kim.sync();
        return kim.view().columns.find(column => column.id === 'backlog').cards.find(item => item.request === 'approvePlan' && item.id.includes(plan.id));
      }, 40_000, 'The plan on Kim\'s board');
      await kim.request({ card: card.id });

      const waiting = await until(async () => (await call('xdev_squad_team_requests')).requests.find(item => item.from === 'Kim'), 60_000, 'Kim\'s request reaching the owner');
      if (!/Kim approves your plan \(1 task\)/.test(waiting.summary)) throw new Error(JSON.stringify(waiting));
      const asked = await call('xdev_squad_team_answer', { requestId: waiting.id, apply: true });
      if (!asked.needsConfirmation || (await call('xdev_squad_status')).pendingPlan?.id !== plan.id) throw new Error('applied before the yes');
      const done = await call('xdev_confirm', { confirmId: asked.confirmId, approve: true });
      if (done.summary !== 'Kim\'s request: applied.') throw new Error(JSON.stringify(done));
      if ((await call('xdev_squad_status')).pendingPlan) throw new Error('the plan is still pending');
      if ((await call('xdev_squad_team_requests')).requests.length) throw new Error('the request still waits');
      const handled = await until(async () => {
        await kim.sync();
        return kim.docOf(memberId('e2e@example.invalid'))?.handled.find(item => item.id === waiting.id);
      }, 40_000, 'The result on Kim\'s board');
      return `${handled.result}; asked in VS Code ${shownInVsCode} time(s), answered remotely`;
    } finally {
      vscode.window.showInformationMessage = showInformationMessage;
      await vscode.workspace.getConfiguration('xdevAi.squad.team').update('enabled', undefined, vscode.ConfigurationTarget.Global);
      await session.close();
    }
  });

  terminal?.dispose();
  finish();
};
