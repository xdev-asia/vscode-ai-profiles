import * as vscode from 'vscode';
import type { SquadChat } from './squad-chat';
import { workflowStage } from './workflow';
import { boardColumns, parseStart, planMarkdown, repliesMarkdown, statusMarkdown } from './xdev-chat';

export const xdevParticipantId = 'xdev-ai.xdev';

/**
 * The @xdev participant in VS Code's Chat view: a message goes to Squad's Lead, and its commands show the status,
 * start and draft the SDLC workflow, show the report, and open the Squad board. Nothing runs or is approved
 * from chat without a button that asks first.
 */
export function registerXdevParticipant(context: vscode.ExtensionContext, squad: SquadChat): void {
  if (typeof vscode.chat?.createChatParticipant !== 'function') return;

  const source = () => {
    const snapshot = squad.snapshot();
    return { runs: snapshot.runs, plan: snapshot.plan, busyRuns: snapshot.busyRuns, workflow: snapshot.workflow };
  };
  const planButtons = (stream: vscode.ChatResponseStream) => {
    const plan = squad.pendingPlan();
    if (!plan) return;
    stream.markdown(`\n\n${planMarkdown(plan)}\n\n`);
    stream.button({ command: 'xdevAi.squad.approvePlan', arguments: [plan.id], title: 'Approve plan' });
    stream.button({ command: 'xdevAi.squad.board', title: 'Open Squad Board' });
  };

  const handler: vscode.ChatRequestHandler = async (request, _context, stream, token) => {
    const controller = new AbortController();
    const cancel = token.onCancellationRequested(() => controller.abort());
    try {
      switch (request.command) {
        case 'status': {
          stream.markdown(statusMarkdown(source()));
          stream.button({ command: 'xdevAi.squad.board', title: 'Open Squad Board' });
          if (squad.snapshot().workflow) stream.button({ command: 'xdevAi.squad.workflow', title: 'Open Workflow' });
          return { metadata: { command: 'status' } };
        }
        case 'board':
          await vscode.commands.executeCommand('xdevAi.squad.board');
          stream.markdown(`Opened the Squad Board: ${boardColumns}. Drag a task to run, answer, stop, skip, or finish it.`);
          return { metadata: { command: 'board' } };
        case 'report': {
          const report = squad.workflowReport();
          stream.markdown(report);
          return { metadata: { command: 'report' } };
        }
        case 'start': {
          const { issue, brief } = parseStart(request.prompt);
          if (!issue && !brief) {
            stream.markdown('Give an issue or a brief: `/start #12`, `/start https://github.com/owner/repo/issues/12`, or `/start Add a health check endpoint`.');
            return { metadata: { command: 'start' } };
          }
          stream.progress(issue ? `Reading ${issue}…` : 'Starting the workflow…');
          await squad.startWorkflow(brief, issue);
          const workflow = squad.snapshot().workflow;
          stream.markdown(`Started the SDLC workflow${workflow?.issue ? ` from **${workflow.issue.repo}#${workflow.issue.number}**` : ''}. `
            + `Next: **${workflowStage(workflow)?.name ?? 'Requirements'}**. ${workflow?.draft ? 'The issue gave a first draft; review it in Workflow.' : 'Use `/draft` to draft it.'}`);
          stream.button({ command: 'xdevAi.squad.workflow', title: 'Open Workflow' });
          return { metadata: { command: 'start' } };
        }
        case 'draft': {
          const workflow = squad.snapshot().workflow;
          const stage = workflowStage(workflow);
          if (!workflow || !stage) {
            stream.markdown(workflow ? 'Every stage is approved. See `/report`.' : 'No workflow is open. Start one with `/start`.');
            return { metadata: { command: 'draft' } };
          }
          stream.progress(`${stage.role} is working on ${stage.name}…`);
          const run = await squad.draftStage(workflow.id, workflow.approved.length, controller.signal);
          const replies = repliesMarkdown(await run.finished);
          stream.markdown(replies || `${stage.name} is drafted.`);
          if (stage.kind === 'plan') planButtons(stream);
          else stream.button({ command: 'xdevAi.squad.workflow', title: `Review ${stage.name}` });
          return { metadata: { command: 'draft' } };
        }
        default: {
          if (!request.prompt.trim()) {
            stream.markdown('Ask Squad’s Lead for work, for example `@xdev add a health check endpoint`, or use `/status`, `/start`, `/draft`, `/report`, or `/board`.');
            return {};
          }
          stream.progress('Lead is thinking…');
          const run = await squad.send(request.prompt, controller.signal);
          stream.markdown(repliesMarkdown(await run.finished) || 'Squad has no reply.');
          planButtons(stream);
          return {};
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return {};
      return { errorDetails: { message: error instanceof Error ? error.message : 'xDev Squad could not answer.' } };
    } finally {
      cancel.dispose();
    }
  };

  const participant = vscode.chat.createChatParticipant(xdevParticipantId, handler);
  participant.iconPath = new vscode.ThemeIcon('organization');
  participant.followupProvider = {
    provideFollowups(result) {
      const command = (result.metadata as { command?: string } | undefined)?.command;
      if (command === 'start') return [{ prompt: '', command: 'draft', label: 'Draft the next stage' }];
      if (command === 'draft') return [{ prompt: '', command: 'status', label: 'Show the status' }];
      return [{ prompt: '', command: 'status', label: 'Show the Squad status' }];
    }
  };
  context.subscriptions.push(participant);
}
