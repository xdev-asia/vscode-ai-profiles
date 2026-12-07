import { kanbanBoard, kanbanColumns, type KanbanSource } from './kanban';
import type { SquadChatEntry } from './squad-chat';
import { stagesOf, workflowStage } from './workflow';

/** The commands of the @xdev chat participant, as package.json contributes them. */
export const xdevChatCommands = ['status', 'start', 'draft', 'report', 'board'] as const;
export type XdevChatCommand = typeof xdevChatCommands[number];

const issuePattern = /^(?:https?:\/\/\S+\/(?:-\/)?issues\/\d+\/?|(?:[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*)?#\d+)$/i;

/** Reads `/start` input: an issue reference first (URL, owner/repo#n, or #n), then an optional brief; or a brief alone. */
export function parseStart(text: string): { issue?: string; brief: string } {
  const trimmed = text.trim();
  const [first = '', ...rest] = trimmed.split(/\s+/);
  return issuePattern.test(first) ? { issue: first, brief: rest.join(' ') } : { brief: trimmed };
}

/** Markdown special characters escaped, for text that others wrote, such as briefs and issue titles. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_{}[\]()#+\-.!|<>~])/g, '\\$1');
}

const line = (text: string, length = 160) => {
  const first = text.trim().split('\n', 1)[0];
  return escapeMarkdown(first.length > length ? `${first.slice(0, length - 1)}…` : first);
};

/** Squad's replies as Markdown, one paragraph per reply under its author. */
export function repliesMarkdown(entries: SquadChatEntry[]): string {
  return entries.filter(entry => entry.author !== 'You')
    .map(({ author, profile, text }) => `**${author}**${profile ? ` · ${escapeMarkdown(profile)}` : ''}\n\n${text}`).join('\n\n---\n\n');
}

/** The pending plan as Markdown. */
export function planMarkdown(plan: NonNullable<KanbanSource['plan']> & { parallel?: boolean }): string {
  const tasks = plan.jobs.map((job, index) => `${index + 1}. **${job.role}** · ${escapeMarkdown(job.profile)}: ${line(job.brief, 240)}`);
  return `**Plan waiting for approval**${plan.parallel ? ' (tasks run in parallel)' : ''}\n\n${tasks.join('\n')}`;
}

/** `/status`: the SDLC stage, the pending plan, and the tasks on the Squad board by column. */
export function statusMarkdown(source: KanbanSource & { plan?: { parallel?: boolean } }): string {
  const parts: string[] = [];
  const workflow = source.workflow;
  if (workflow) {
    const stages = stagesOf(workflow);
    const stage = workflowStage(workflow);
    parts.push(`**SDLC workflow** · ${stage ? `${stage.name} (${stage.role}), ${workflow.approved.length} of ${stages.length} stages approved` : `all ${stages.length} stages approved`}`
      + `${workflow.issue ? ` · issue ${escapeMarkdown(`${workflow.issue.repo}#${workflow.issue.number}`)}: ${line(workflow.issue.title)}` : ''}`
      + `${stage && workflow.draft ? ' · a draft is waiting for review' : ''}`
      + `${workflow.checks ? ` · checks ${workflow.checks.filter(check => check.ok).length}/${workflow.checks.length} passed` : ''}`);
  } else {
    parts.push('No SDLC workflow is open. Start one with `/start #12` or `/start <brief>`.');
  }
  if (source.plan) parts.push(planMarkdown(source.plan));
  const board = kanbanBoard(source);
  const counts = board.columns.filter(column => column.cards.length).map(column => `${column.title} ${column.cards.length}`);
  if (counts.length) {
    parts.push(`**Squad board** · ${counts.join(' · ')}`);
    const attention = board.columns.find(column => column.id === 'blocked')!.cards;
    if (attention.length) {
      parts.push(attention.map(card => `- **${card.role}** on ${line(card.title, 80)}: ${card.question ? `asks “${line(card.question)}”` : card.status}`).join('\n'));
    }
  } else if (!source.plan) {
    parts.push('No tasks yet. Ask Lead for a plan: `@xdev add a health check endpoint`.');
  }
  return parts.join('\n\n');
}

/** The board column names, for help text. */
export const boardColumns = kanbanColumns.map(column => column.title).join(' → ');
