/** The xDev AI MCP tools that plan and run Squad work, merge, push, and deploy it, and answer teammates. */

import { clip, iso, maxWaitSeconds, sharedTextNote } from './mcp-shared';
import type { SquadContext } from './mcp-squad';
import type { McpTool } from './mcp-transport';
import { approvers, chatPromptLimit } from './squad-chat';
import { repoName } from './run-check';
import { cannotStopText, clientDetailLimit, commandKinds, commandsNoun, leaveRunningLabel, repositoryLabel, reviewTitle, withdrawTitle } from './command-agreement';
import { terminalProviderIds, type TerminalProvider } from './terminal-profiles';

/** Tools that plan, run, check, combine, and deliver Squad work, use the team board, set up Spec Kit, and handle chats and runs: Squad control run. */
export function squadRunTools(ctx: SquadContext): McpTool[] {
  const { squad, needs, afterYes, runView, setupView, planView, entryView, findRun, settle, outcome, waitArg, runArg, squadRunTool,
    teamAnswerLimit, specKitFolderArg, squadStillRuns, delivery, teamRequests, deliver, viaClient } = ctx;
  const taskSchema = {
    type: 'object', additionalProperties: false, required: ['role', 'brief'],
    properties: {
      role: { type: 'string', enum: ['Implement', 'Review', 'Tests'], description: 'Implement edits files, Review reads the diff, Tests adds and runs tests.' },
      brief: { type: 'string', maxLength: 4_000, description: 'What to do, written so the worker can act without this conversation: files, symbols, and the expected result.' },
      account: { type: 'string', maxLength: 200, description: 'Claude Code or Codex account id from xdev_accounts_list that does this task. Without it the task uses the account pool or the role’s account.' },
      repo: { type: 'string', maxLength: 300, description: 'The repository the task works in, when the workspace holds several.' },
      model: { type: 'string', maxLength: 80, description: 'The Claude Code model for this task, to match cost to difficulty: haiku for simple mechanical work (renames, small edits, running tests), sonnet for most coding, opus only for the hardest tasks. Without it the task uses the model configured for its role. For a Codex account, leave it out or give a Codex model id; the Claude aliases are refused.' },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'How much the worker thinks before it acts, which is most of what a task costs: low for simple mechanical work, medium for most coding, high only for hard problems. Without it the task uses the effort configured for its role (xdevAi.squad.workerEfforts), or the CLI default. A Codex account gets low, medium, or high.' }
    }
  };
  return [
    squadRunTool('squad_submit_plan', 'Hand out work as the lead: save a plan of one to eight tasks for Squad workers. Each task names a worker role, a brief, and optionally the Claude Code account that does it the model it uses, and its effort; choose the cheapest model and the lowest effort that can do each task, and give one focused task instead of several that read the same code. Tasks run in the order given, one at a time, in a git worktree on a new local branch. For independent tasks that do not need each other’s changes, set parallel true: each task then becomes its own run with its own worktree and branch, and the runs can work at the same time under different accounts. Nothing runs until xdev_squad_approve_plan. The result has "preflight": the findings of a check of the setup (dropped command entries, a shell that cannot start, no verify command, Review on the account of Implement, a command in a brief that is not allowed). It can be "running" when the check takes longer than 20 seconds; read it later with xdev_squad_status (pendingPlan.preflight).', {
      request: { type: 'string', maxLength: chatPromptLimit, description: 'The user’s request the plan answers.' },
      summary: { type: 'string', maxLength: 4_000, description: 'A short summary of the plan, shown in the Squad chat.' },
      tasks: { type: 'array', minItems: 1, maxItems: 8, items: taskSchema },
      parallel: { type: 'boolean', description: 'One run per task, each in its own worktree and branch, so the tasks can work at the same time. Only for tasks that are independent; each run is reviewed and merged on its own.' },
      workflow: { type: 'boolean', description: 'True when this plan is the Plan stage of the current SDLC workflow (xdev_workflow_status shows stage "Plan"). Approving it completes that stage and links its runs to Build. Start each brief with the requirement ids it covers, such as "REQ-1:".' }
    }, async args => {
      const plan = await squad.submitPlan(args, 'Lead through MCP');
      // The setup check (dropped commands, shell, verify commands, accounts, briefs): up to 20 seconds, else it is still running.
      await squad.setupFor(plan.id, 20_000);
      const preflight = setupView(plan.id);
      return {
        plan: planView(false),
        ...(preflight ? { preflight } : {}),
        note: 'Nothing runs yet. Call xdev_squad_approve_plan with the plan id. A finding with level "stop" refuses the approval until it is fixed; "warn" and "note" findings only say what to check. If preflight is "running", read it later with xdev_squad_status.'
      };
    }),
    squadRunTool('squad_ask', 'Send a message to Squad’s own Lead, or to one role with @Implement, @Review or @Tests. Lead may answer with a plan, which then waits as the pending plan.', {
      message: { type: 'string', maxLength: chatPromptLimit }, ...waitArg
    }, async ({ message, waitSeconds }, signal) => {
      const started = await squad.send(message);
      const finished = await settle(waitSeconds, signal, 120, undefined, true);
      if (!finished) return { ...outcome(false), pendingPlan: planView() };
      // With automatic start, "finished" of the request also covers the steps it began; they are not waited for.
      const whole = await Promise.race([started.finished, new Promise<undefined>(resolve => { setTimeout(resolve, 300); })]);
      const entries = squad.snapshot().entries;
      const asked = entries.map(entry => entry.author === 'You' && !entry.run && entry.text === String(message).trim()).lastIndexOf(true);
      const replies = whole ?? entries.slice(asked + 1).filter(entry => !entry.run || entry.author !== 'You');
      return { ...outcome(true), replies: replies.map(entryView), pendingPlan: planView() };
    }, ['message']),
    squadRunTool('squad_approve_plan', 'Approve the pending plan. This prepares a run and, for Claude Code tasks, a git worktree per repository; no step runs yet. The approver decides what follows each step: human waits for you after every step, ai lets a passing AI review start the next one.', {
      planId: { type: 'string', maxLength: 64 },
      approver: { type: 'string', enum: [...approvers] }
    }, async ({ planId, approver }) => {
      const known = new Set(squad.snapshot().runs.map(record => record.id));
      // The run keeps that its plan was approved through MCP.
      const started = await squad.approve(planId, undefined, approver ?? squad.snapshot().approver, undefined, { from: 'mcp' });
      const entries = await started.finished;
      const records = squad.snapshot().runs.filter(candidate => !known.has(candidate.id));
      if (!records.length) throw new Error(entries.at(-1)?.text ?? 'The run could not be prepared.');
      if (records.length === 1) return { run: runView(records[0]), note: 'No step has run. Call xdev_squad_run_step with the run id.' };
      return {
        run: runView(records[0]), runs: records.map(record => runView(record)),
        note: `${records.length} runs are ready, one for each task; no step has run. Call xdev_squad_run_step for each run with waitSeconds 0 to start them together (at most ${squad.snapshot().maxParallel} work at once), then xdev_squad_wait, which returns each time one of them ends. Each run has its own branch.`
      };
    }, ['planId']),
    squadRunTool('squad_discard_plan', 'Discard the pending plan without running it.', { planId: { type: 'string', maxLength: 64 } }, async ({ planId }) => {
      await squad.discard(planId);
      return { done: true };
    }),
    squadRunTool('squad_run_step', 'Run the current step of a run once: its account’s Claude Code or Codex works headless in the worktree (or its text API answers) and stops. Optionally replace the step’s brief. Returns the step’s result, or finished false when it is still working after waitSeconds. Steps of different runs can work at the same time: start each with waitSeconds 0, then call xdev_squad_wait.', {
      ...runArg, brief: { type: 'string', maxLength: 4_000 }, ...waitArg
    }, async ({ runId, brief, waitSeconds }, signal) => {
      await squad.runStep(runId, brief || undefined);
      return outcome(await settle(waitSeconds, signal, maxWaitSeconds, runId), runId);
    }, ['runId']),
    squadRunTool('squad_verify', 'Run the quality-gate commands (xdevAi.sdlc.verifyCommands, or the allowed test, lint, and build commands; a repository’s own list in xdevAi.sdlc.repositoryVerifyCommands replaces them) in every worktree of a run, and return each command’s exit code and the end of its output. Nothing is changed or committed. Returns finished false when the checks still run after waitSeconds; call it again for the result.', {
      ...runArg, ...waitArg
    }, async ({ runId, waitSeconds }, signal) => {
      const record = findRun(runId);
      const work = squad.verifyRun(record.id);
      const limit = typeof waitSeconds === 'number' && Number.isFinite(waitSeconds) ? Math.max(0, Math.min(maxWaitSeconds, waitSeconds)) : maxWaitSeconds;
      let timer: Parameters<typeof clearTimeout>[0];
      const checks = await Promise.race([
        work,
        new Promise<undefined>((resolve, reject) => {
          timer = setTimeout(resolve, limit * 1_000);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      ]).finally(() => clearTimeout(timer));
      if (!checks) return { finished: false, runId: record.id, note: 'The checks are still running. Call xdev_squad_verify again with the same run id for the result.' };
      return {
        finished: true, runId: record.id, passed: checks.every(check => check.ok),
        checks: checks.map(check => ({ repo: check.repo, command: check.command, exitCode: check.code, ok: check.ok, seconds: Math.round(check.ms / 100) / 10, output: clip(check.output, 4_000) }))
      };
    }, ['runId']),
    squadRunTool('squad_answer', 'Answer the question of a blocked step (see "question" in xdev_squad_run). The worker continues in the session where it asked, so it keeps what it had found. Returns like xdev_squad_run_step.', {
      ...runArg, answer: { type: 'string', maxLength: 4_000 }, ...waitArg
    }, async ({ runId, answer, waitSeconds }, signal) => {
      await squad.runStep(runId, undefined, undefined, answer ?? '');
      return outcome(await settle(waitSeconds, signal, maxWaitSeconds, runId), runId);
    }, ['runId', 'answer']),
    squadRunTool('squad_skip_step', 'Skip the current step of a run.', runArg, async ({ runId }) => {
      await squad.skipStep(runId);
      return { run: runView(findRun(runId)) };
    }),
    squadRunTool('squad_request_changes', 'Send feedback on a run’s changes back to Implement as a new step in the same worktree. A finished run reopens. Run the new step with xdev_squad_run_step.', {
      ...runArg, text: { type: 'string', maxLength: 4_000 },
      repo: { type: 'string', maxLength: 300, description: 'Needed when the run works in several repositories.' },
      account: { type: 'string', maxLength: 200, description: 'Claude Code account id that applies the feedback. Without it, the account that implemented the change.' }
    }, async ({ runId, text, repo, account }) => {
      await squad.requestChanges(runId, text, repo, account);
      return { run: runView(findRun(runId)) };
    }, ['runId', 'text']),
    squadRunTool('squad_combine', 'Combine finished runs, such as the runs of a parallel plan, into one new run: each run’s branch is merged into a new branch in its own worktree. A run that conflicts with one merged before it is left out and its conflicting files are returned; merge it afterwards with xdev_squad_resolve, or ask for that change again on the combined run with xdev_squad_request_changes. The new run has a Review and a Tests step that check the changes together. Nothing is merged into the user’s checkout or pushed.', {
      runIds: { type: 'array', minItems: 2, maxItems: 8, items: { type: 'string', maxLength: 64 }, description: 'The finished runs to merge, in this order.' }
    }, async ({ runIds }) => {
      const known = new Set(squad.snapshot().runs.map(record => record.id));
      const started = await squad.combine(Array.isArray(runIds) ? runIds.map(id => findRun(id).id) : []);
      const entries = await started.finished;
      const record = squad.snapshot().runs.find(candidate => !known.has(candidate.id));
      if (!record) throw new Error(entries.at(-1)?.text ?? 'The runs could not be combined.');
      return { run: runView(record), note: entries.at(-1)?.text };
    }, ['runIds']),
    squadRunTool('squad_resolve', 'On a combined run, merge the runs it left out: adds one Implement step for each, which merges that run’s branch into the combined worktree and resolves the conflicts. Run each new step with xdev_squad_run_step. A step that leaves a conflict unresolved undoes its merge, and that run stays left out. Review and Tests steps that already ran did not see these changes.', {
      ...runArg, sourceRunId: { type: 'string', maxLength: 64, description: 'One left-out run. Without it, every left-out run.' },
      account: { type: 'string', maxLength: 200, description: 'Claude Code account id that merges. Without it: Implement’s account, else the account that implemented the left-out run.' }
    }, async ({ runId, sourceRunId, account }) => {
      await squad.resolveConflicts(findRun(runId).id, typeof sourceRunId === 'string' && sourceRunId ? findRun(sourceRunId).id : undefined, account);
      return { run: runView(findRun(runId)), note: 'Run the new Implement steps with xdev_squad_run_step, then the checks.' };
    }),
    squadRunTool('squad_finish_run', 'End a run now: remaining steps are skipped and each worktree is committed to its local branch. Nothing is merged or pushed; xdev_squad_merge, xdev_squad_push, and xdev_squad_deploy do that after the user confirms.', runArg, async ({ runId }) => {
      await squad.finish(runId);
      return { run: runView(findRun(runId)), note: 'Committed locally. Merge, push, or deploy with xdev_squad_merge, xdev_squad_push, or xdev_squad_deploy; each asks the user first.' };
    }),
    squadRunTool('squad_merge', 'Merge a finished run\'s committed branches into the branch each repository\'s checkout is on, locally. Nothing is pushed. Always asks the user first.', runArg,
      async ({ runId }, signal) => deliver('squad_merge', { runId }, await delivery().merge(findRun(runId).id), signal), ['runId']),
    squadRunTool('squad_push', 'Push a finished run\'s branches and, on GitLab, open or update a merge request (on GitHub the remote may print a pull request link). Teammates see the branch. Always asks the user first.', {
      ...runArg,
      target: { type: 'string', maxLength: 200, description: 'Branch the merge request targets. Defaults to the project\'s configured target or the run\'s base branch.' },
      title: { type: 'string', maxLength: 200, description: 'Merge request title, following the team\'s convention. Defaults to the run\'s name.' }
    }, async ({ runId, target, title }, signal) => deliver('squad_push', { runId, target, title }, await delivery().push(findRun(runId).id, {
      target: typeof target === 'string' && target.trim() ? target : undefined, title: typeof title === 'string' && title.trim() ? title : undefined
    }), signal), ['runId']),
    squadRunTool('squad_deploy', 'Ask for a deploy of a pushed run: for each repository with a deploy target (xdevAi.squad.deployTargets), opens a GitLab merge request from → to and checks health. Merging that request, which starts the pipeline, stays with people in GitLab; this window then follows the request and its pipeline with glab for 2 hours (see xdev_squad_run). Always asks the user first.', runArg,
      async ({ runId }, signal) => deliver('squad_deploy', { runId }, await delivery().deploy(findRun(runId).id), signal), ['runId']),
    squadRunTool('squad_team_answer', 'Answer a teammate\'s request from xdev_squad_team_requests: apply runs it on this machine (approving a plan or a stage, or answering a step), decline tells the teammate no. Always asks the user first; never answer for them.', {
      requestId: { type: 'string', maxLength: 80 },
      apply: { type: 'boolean', description: 'true to apply the request, false to decline it.' }
    }, async ({ requestId, apply }, signal) => {
      const request = teamRequests().waiting().find(item => item.id === requestId);
      if (!request) throw new Error('No such request is waiting. Call xdev_squad_team_requests.');
      const choice = apply === true ? 'apply' : 'decline';
      return deliver('squad_team_answer', { requestId, apply: choice === 'apply', from: request.from }, {
        title: `${choice === 'apply' ? 'Apply' : 'Decline'} ${request.from}'s request?`,
        detail: `${request.summary}\n\n${choice === 'apply' ? 'It runs on this machine now.' : `${request.from} sees that you declined.`}`,
        label: choice === 'apply' ? 'Apply' : 'Decline',
        apply: async () => {
          const { result, note } = await teamRequests().answer(request.id, choice);
          return { summary: `${request.from}'s request: ${result}${note ? ` (${note})` : ''}.`, links: [] };
        }
      }, signal);
    }, ['requestId', 'apply']),
    squadRunTool('squad_team_request', 'Ask a teammate on the shared Squad board, as the user: give cardId to approve their plan or, with answer, to answer their blocked step; or give member to approve the stage draft of their workflow (see xdev_squad_team_board). It runs on the teammate’s machine once they accept it. Always asks the user first; never decide for them.', {
      cardId: { type: 'string', maxLength: 300, description: 'A card id from xdev_squad_team_board whose request is approvePlan or answer.' },
      answer: { type: 'string', maxLength: teamAnswerLimit, description: 'The answer to the card’s question, for a card whose request is answer.' },
      member: { type: 'string', maxLength: 80, description: 'A member id from stageDrafts in xdev_squad_team_board, to approve that stage draft. Not together with cardId.' }
    }, async ({ cardId, answer, member }, signal) => {
      const board = () => needs(teamRequests().board)();
      const send = needs(teamRequests().request);
      const byCard = typeof cardId === 'string' && cardId !== '';
      if (byCard === (typeof member === 'string' && member !== '')) throw new Error('Give either cardId or member.');
      const args = { cardId, member };
      const changed = 'The board changed while this waited. Call xdev_squad_team_board again.';
      if (!byCard) {
        const find = () => board().members.find(item => item.id === member);
        const owner = find();
        const workflow = owner?.workflow;
        if (!owner || !workflow?.stage || !workflow.draft) throw new Error('This member has no stage draft waiting for approval. Call xdev_squad_team_board.');
        return afterYes('squad_team_request', args, `Approve ${workflow.stage} of ${owner.name}’s workflow?`,
          `${clip(workflow.draft, 4_000)}\n\nThe approval is applied on ${owner.name}’s machine once they accept it. If ${owner.name} changes the draft first, it is not used.`,
          `Approve ${clip(workflow.stage, 40)}`, signal, async () => {
            // The user approved the draft they were shown, not a later one.
            const now = find()?.workflow;
            if (!now || now.id !== workflow.id || now.step !== workflow.step || now.draftHash !== workflow.draftHash) throw new Error(changed);
            return { result: await send({ member: owner.id }) };
          }, squadStillRuns);
      }
      const cards = () => board().columns.flatMap(column => column.cards);
      const card = cards().find(item => item.id === cardId);
      if (!card) throw new Error('No such card on the team board. Call xdev_squad_team_board.');
      if (card.request === 'approvePlan') {
        const plan = card.id.slice(0, card.id.lastIndexOf(':') + 1);
        const tasks = cards().filter(item => item.id.startsWith(plan)).map(item => `${item.role}: ${clip(item.brief, 500)}`).join('\n');
        return afterYes('squad_team_request', args, `Approve ${card.owner}’s plan?`, `${tasks}\n\nThe tasks start on ${card.owner}’s machine once they accept your approval.`, 'Approve plan', signal,
          async () => ({ result: await send({ card: card.id }) }), squadStillRuns);
      }
      if (card.request !== 'answer') throw new Error(`Only ${card.owner} can move this task. A teammate can approve a plan, approve a stage draft, or answer a blocked step.`);
      if (typeof answer !== 'string' || !answer.trim()) throw new Error('Give the answer to the card’s question.');
      if (answer.length > teamAnswerLimit) throw new Error(`Give an answer of up to ${teamAnswerLimit.toLocaleString('en-US')} characters.`);
      return afterYes('squad_team_request', args, `Send this answer to ${card.owner}’s ${card.role}?`,
        `${card.owner}’s ${card.role} asks:\n${clip(card.question ?? '', 2_000)}\n\nYour answer:\n${answer}\n\nThe step continues on ${card.owner}’s machine once they accept it.`, 'Send answer', signal, async () => {
          if (cards().find(item => item.id === card.id)?.question !== card.question) throw new Error(changed);
          return { result: await send({ card: card.id, answer }) };
        }, squadStillRuns);
    }, []),
    squadRunTool('squad_team_sync', 'Sync the shared Squad board now: fetch the team branch, handle teammates’ requests, and publish this member’s board. Returns every member in a line.', {}, async () => {
      const team = teamRequests();
      await needs(team.sync)();
      const summary = needs(team.summary)();
      return {
        note: sharedTextNote, syncedAt: iso(summary.synced), error: summary.error,
        members: summary.members.map(({ updated, ...member }) => ({ ...member, updatedAt: iso(updated) })),
        requestsWaiting: team.waiting().length
      };
    }),
    squadRunTool('spec_kit_setup', 'Set a workspace folder up with GitHub Spec Kit for one agent: opens a terminal at VS Code that runs the specify CLI (init in a folder without Spec Kit, otherwise adding the agent’s commands), where the user answers its questions. Always asks the user first, showing the command and the folder.', {
      agent: { type: 'string', enum: [...terminalProviderIds], description: 'The agent that gets the Spec Kit commands.' },
      folder: specKitFolderArg
    }, async ({ agent, folder }, signal) => {
      if (!terminalProviderIds.includes(agent as TerminalProvider)) throw new Error(`Set Spec Kit up for one of: ${terminalProviderIds.join(', ')}.`);
      const setup = await needs(squad.specKit).setUp(agent as TerminalProvider, typeof folder === 'string' ? folder : undefined);
      if (typeof setup === 'string') return { done: false, note: setup };
      return afterYes('spec_kit_setup', { agent, folder: setup.folder }, `${setup.installed ? 'Add the Spec Kit commands' : 'Set up GitHub Spec Kit'} in ${setup.folder}?`,
        `This opens a terminal that runs:\n\n${setup.command}\n\nFolder: ${setup.path}\n\n${setup.installed ? 'The folder already has Spec Kit; this adds the commands for the agent.' : 'Spec Kit writes its .specify folder and the agent’s commands there.'} You answer its questions in the terminal.`,
        'Open Terminal', signal, async () => {
          setup.open();
          return { folder: setup.folder, command: setup.command, note: 'The command runs in a terminal at VS Code, where the user answers its questions. Call xdev_spec_kit_status afterwards.' };
        }, squadStillRuns);
    }, ['agent']),
    squadRunTool('squad_new_chat','Start an empty Squad chat session with a new Lead session. The current one is kept in the list.', {}, async () => {
      await squad.newChat();
      return { chats: squad.snapshot().chats.map(({ id, title, active }) => ({ id, title, active })) };
    }),
    squadRunTool('squad_open_chat', 'Show another Squad chat session from xdev_squad_chats, with its own Lead session.', { chatId: { type: 'string', maxLength: 64 } }, async ({ chatId }) => {
      await squad.openChat(chatId);
      return { chats: squad.snapshot().chats.map(({ id, title, active }) => ({ id, title, active })) };
    }),
    squadRunTool('squad_delete_chat', 'Delete a Squad chat session. Its worker runs are kept. Always asks the user first.', { chatId: { type: 'string', maxLength: 64 } }, async ({ chatId }, signal) => {
      const chat = squad.snapshot().chats.find(candidate => candidate.id === chatId);
      if (!chat) throw new Error('Unknown chat id. Call xdev_squad_chats.');
      return afterYes('squad_delete_chat', { chatId }, `Delete the chat “${clip(chat.title || 'Untitled', 80)}”?`, 'Its messages are removed. Its worker runs are kept.', 'Delete', signal,
        () => squad.deleteChat(chatId), squadStillRuns);
    }),
    squadRunTool('squad_step_terminal', 'Open the current Claude Code step of a run in an interactive terminal at VS Code, with the brief as its first message, for the user to drive. When they finish, call xdev_squad_complete_step. "knowledge" says whether the session may read the team’s knowledge repository (read-only, as a headless worker), or why not; xdev_knowledge_status says why none is in use.', {
      ...runArg, brief: { type: 'string', maxLength: 4_000 }
    }, async ({ runId, brief }) => {
      const opened = await needs(delivery().openStep)(findRun(runId).id, typeof brief === 'string' && brief.trim() ? brief : undefined);
      return { run: runView(findRun(runId)), knowledge: opened?.knowledge, note: 'The step waits in a terminal at VS Code. Call xdev_squad_complete_step when the user says it is done.' };
    }, ['runId']),
    squadRunTool('squad_complete_step', 'Mark a step done that the user worked on in a terminal (status "terminal"), with a short summary for the later steps. When the knowledge repository the terminal was given changed meanwhile, the step\'s summary ends with a line that says so.', {
      ...runArg, summary: { type: 'string', maxLength: 2_000 }
    }, async ({ runId, summary }) => {
      await squad.completeStep(findRun(runId).id, summary);
      return { run: runView(findRun(runId)) };
    }, ['runId']),
    squadRunTool('squad_session_resume', 'Open a worker session of a run in a terminal at VS Code, so the user continues the conversation there. "knowledge" says whether a Claude Code session may read the team’s knowledge repository (read-only, as a step continued in a terminal), or why not. The chat says whether it changed once the terminal closes, without saying again what a step of the session said; while the session’s own step is in a terminal, xdev_squad_complete_step compares the folder for both.', {
      ...runArg, sessionId: { type: 'string', maxLength: 80, description: 'A session id from xdev_squad_run.' }
    }, async ({ runId, sessionId }) => {
      const opened = await needs(delivery().resumeSession)(findRun(runId).id, String(sessionId));
      return { done: true, ...(opened?.knowledge ? { knowledge: opened.knowledge } : {}) };
    }),
    squadRunTool('squad_discard_file', 'Put one changed file of a run back to how it was before the run. On a finished run a new local commit records this. Always asks the user first.', {
      ...runArg, file: { type: 'string', maxLength: 1_000, description: 'A changed file from xdev_squad_run with changes true.' },
      repo: { type: 'string', maxLength: 300, description: 'Needed when the run works in several repositories.' }
    }, async ({ runId, file, repo }, signal) => {
      const { record, tree } = squad.runTree(findRun(runId).id, repo);
      if (typeof file !== 'string' || !(await squad.changes(record.id)).some(change => change.path === file && change.repo === tree.target)) {
        throw new Error('That file has no changes in this run.');
      }
      return afterYes('squad_discard_file', { runId, file, repo }, `Discard the changes to ${file}?`, `The file goes back to how it was before the run on ${tree.branch}.`, 'Discard changes', signal,
        () => squad.discardFile(record.id, file, tree.target), squadStillRuns);
    }, ['runId', 'file']),
    squadRunTool('squad_remove_run', 'Remove a run with its worktrees and local branch. Unmerged local changes on the branch are deleted; branches already pushed stay on the remote. Always asks the user first. A run whose service still runs, was started by an older xDev AI and has service commands that are not agreed to on this computer is refused, because xDev AI cannot stop that service: the user agrees first (xdev_squad_agree_commands), or, only when the user asks for it, leaveServices true removes the run and leaves the service running.', {
      ...runArg,
      leaveServices: { type: 'boolean', description: 'Remove the run and leave a service running that xDev AI may not stop. The confirmation names the service. Only when the user chose it.' }
    }, async ({ runId, leaveServices }, signal) => {
      const record = findRun(runId);
      const branch = record.trees?.[0]?.branch;
      const cannotStop = await squad.servicesThatCannotStop(record.id);
      const left = cannotStop.map(repoName);
      if (left.length && leaveServices !== true) throw new Error(cannotStopText(left));
      const leaving = left.length ? `\n\nThe service of ${left.join(', ')} keeps running: its commands are not agreed to on this computer, so xDev AI cannot stop it. Stop it yourself.` : '';
      // The yes may come much later: only the services the question named are left running, and another refuses then.
      return afterYes('squad_remove_run', { runId, ...(left.length ? { leaveServices: true, leftRunning: cannotStop } : {}) }, branch ? `Remove the worktree and local branch ${branch}?` : 'Remove this run?',
        `${branch ? 'Unmerged local changes on this branch are deleted. Branches already pushed stay on the remote.' : 'Its replies stay in the chat.'}${leaving}`, left.length ? leaveRunningLabel : 'Remove', signal,
        () => squad.removeRun(record.id, left.length ? { leaveServices: cannotStop } : undefined), squadStillRuns);
    }, ['runId']),
    squadRunTool('squad_agree_commands', 'Ask the user to read and agree to commands that xDev AI runs by itself on this computer and that come from the workspace settings or a workspace file: the service commands of a repository (xdevAi.squad.services), its worktree set-up commands (xdevAi.squad.worktreeSetupCommands), or its check commands (its list in xdevAi.sdlc.repositoryVerifyCommands, else xdevAi.sdlc.verifyCommands, else the allowed commands that look like checks). Until they agree on this computer: with services or set-up commands waiting, no step starts in that repository and a plan for it is not approved (the preflight findings "service" and "setup-commands"); with check commands waiting, its checks run no command and give one failed check that names the setting (the finding "check-commands"). Commands of the user\'s own settings need no agreement. The question shows every command whole, the folder, and the names of variables, never their values. Nothing is agreed before the user\'s yes: in VS Code, or in this client when xdevAi.mcp.confirmIn is client. Without repo and commands: the one entry that waits; xdev_squad_workspace_commands lists them.', {
      repo: { type: 'string', maxLength: 300, description: 'The repository as xdev_squad_workspace_commands or the preflight finding names it; needed when several wait.' },
      commands: { type: 'string', enum: [...commandKinds], description: 'Which commands of the repository: services, setup (worktree set-up) or checks; needed when several of one repository wait.' }
    }, async ({ repo, commands }, signal) => {
      const agreement = squad.commandAgreement;
      if (!agreement) throw new Error('The agreement to workspace commands is not available in this window.');
      const pending = await agreement.pending();
      if (!pending.length) return { done: false, note: 'No command of this workspace waits for an agreement: each is agreed to on this computer or comes from the user’s own settings.' };
      const wanted = typeof repo === 'string' && repo.trim() ? repo.trim() : undefined;
      const kind = commandKinds.find(candidate => candidate === commands);
      const matching = pending.filter(candidate => (!wanted || candidate.repo === wanted) && (!kind || candidate.commands === kind));
      const names = pending.map(candidate => `${candidate.repo} (${candidate.commands})`).join(', ');
      if (matching.length !== 1) {
        throw new Error(matching.length ? `Several wait; name one with repo and commands: ${matching.map(candidate => `${candidate.repo} (${candidate.commands})`).join(', ')}.`
          : `The ${kind ? commandsNoun(kind) : 'commands'}${wanted ? ` of ${wanted}` : ''} do not wait for an agreement. These do: ${names}.`);
      }
      const [item] = matching;
      // Where the whole text does not fit, there is no yes: a client sees 4,000 characters of the question.
      if (viaClient() && item.detail.length > clientDetailLimit) {
        throw new Error(`The ${commandsNoun(item.commands)} of ${repositoryLabel(item.repo)} are too long to show whole in the AI client, so they cannot be agreed to here. The user agrees to them in VS Code with “xDev AI: ${reviewTitle}”.`);
      }
      return afterYes('squad_agree_commands', { repo: item.repo, commands: item.commands }, item.title, item.detail, 'Agree', signal, async () => {
        // Read once more: an entry that changed while this waited is not agreed to.
        if (!await agreement.agree(item.commands, item.repo, item.terms, 'mcp')) {
          throw new Error(`The ${commandsNoun(item.commands)} of ${repositoryLabel(item.repo)} changed while this waited, so nothing was agreed. Call xdev_squad_agree_commands again to show the user the new text.`);
        }
        return { repo: item.repo, commands: item.commands, agreed: true };
      }, squadStillRuns);
    }, []),
    squadRunTool('squad_withdraw_commands', `Withdraw the agreement to the commands of this workspace on this computer (service, worktree set-up and check commands), as “xDev AI: ${withdrawTitle}” does: afterwards none of them from the workspace settings runs until the user agrees again. A running service keeps the stop command it was started with. Always asks the user first.`, {}, async (_args, signal) => {
      const agreement = squad.commandAgreement;
      if (!agreement) throw new Error('The agreement to workspace commands is not available in this window.');
      const asked = await agreement.withdrawal();
      if (!asked.agreed.length) return { done: false, note: 'No command is agreed to in this workspace on this computer.' };
      return afterYes('squad_withdraw_commands', {}, asked.title, asked.detail, 'Withdraw', signal, async () => ({ withdrawn: await agreement.withdraw('mcp') }), squadStillRuns);
    }, [])
  ];
}
