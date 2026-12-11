/** The xDev AI MCP tools of the SDLC workflow: its state, stage drafts and approvals, report, metrics, and evidence. */

import type { McpContext } from './mcp-shared';
import type { McpTool } from './mcp-transport';
import { changeFigures } from './value';
import { workflowStage, workflowBriefLimit, workflowMaxStages, workflowOutputLimit } from './workflow';

const stageArgs = {
  workflowId: { type: 'string', description: 'Current workflow ID from xdev_workflow_status.' },
  step: { type: 'integer', minimum: 0, maximum: workflowMaxStages - 1, description: 'The current zero-based stage number.' }
};

/** The tools of the SDLC workflow, given at every access level. */
export function workflowTools(ctx: McpContext): McpTool[] {
  const { squad, vscode, status, workflowTool, afterYes, viaClient, defer } = ctx;
  let waitingForApproval = false;
  return [
    workflowTool('workflow_status', 'Get the ID and current step of the xDev SDLC workflow for this workspace.', true, {}, status),
    workflowTool('workflow_start', 'Start an xDev workflow at the user’s request, from a project brief, a GitHub or GitLab issue, a GitHub Spec Kit spec, or a brief with one of them. An issue’s title and body become the brief and its task list or acceptance criteria the first Requirements draft; at Release the issue gets a summary comment and the release commit closes it on merge. A spec’s text becomes the brief and its FR and SC items the first Requirements draft. An existing workflow is preserved.', false, {
      brief: { type: 'string', maxLength: workflowBriefLimit },
      issue: { type: 'string', maxLength: 500, description: 'An issue URL, owner/repo#number, or #number for the workspace’s origin remote.' },
      spec: { type: 'string', maxLength: 300, description: 'A Spec Kit spec in the workspace folder: specs/<feature>/spec.md or the feature folder name.' }
    }, async ({ brief, issue, spec }) => {
      if (typeof spec === 'string' && spec.trim()) {
        if (typeof issue === 'string' && issue.trim()) throw new Error('Start from an issue or a spec, not both.');
        await squad.startWorkflowFromSpec(spec, brief);
      } else {
        await squad.startWorkflow(brief, issue);
      }
      return status();
    }),
    workflowTool('workflow_stage_context', 'Read the current stage instructions, project brief, approved results, and enabled workspace skills.', true,
      stageArgs, ({ workflowId, step }) => squad.stageRequest(workflowId as string, step as number)),
    workflowTool('workflow_submit_draft', 'Save a stage draft to the xDev Workflow panel for review. This does not advance the workflow.', false, {
      ...stageArgs, draft: { type: 'string', maxLength: workflowOutputLimit }
    }, async ({ workflowId, step, draft }) => {
      await squad.submitStageDraft(workflowId as string, step as number, draft as string);
      return status();
    }),
    workflowTool('workflow_advance', 'Do the work of the current stage in Squad: Plan asks Lead for a Squad plan (the user approves it in Chat), Verify runs the quality-gate commands on the run worktrees, and other stages are drafted by the stage role. Returns when it finishes. Call only at the user’s request.', false,
      stageArgs, async ({ workflowId, step }, signal) => {
        const run = await squad.draftStage(workflowId as string, step as number, signal);
        await run.finished;
        return status();
      }),
    workflowTool('workflow_reset', 'Remove the current SDLC workflow with its brief and stage results, so a new one can start. Messages in Squad Chat and the runs stay. The user is asked to confirm. Use only when the user asks.', false, {
      workflowId: stageArgs.workflowId
    }, async ({ workflowId }, signal) => {
      if (squad.snapshot().workflow?.id !== workflowId) throw new Error('The workflow has changed. Get the current workflow status.');
      return afterYes('workflow_reset', { workflowId }, 'Reset the current SDLC workflow?',
        'The brief and stage results will be removed. Messages already in Squad Chat remain there.', 'Reset Workflow', signal, async () => {
          await squad.resetWorkflow(workflowId);
          return status();
        });
    }),
    workflowTool('workflow_approve_override', 'Approve the Verify stage of the SDLC workflow although checks failed or none ran. The workflow records that the stage was approved with failing checks. Always asks the user first, with how many checks failed. Use only when the user asks.', false, {
      ...stageArgs, output: { type: 'string', maxLength: workflowOutputLimit, description: 'The stage result to record. The saved draft when omitted.' }
    }, async ({ workflowId, step, output }, signal) => {
      const { workflow } = squad.snapshot();
      const stage = workflowStage(workflow);
      if (!workflow || !stage || workflow.id !== workflowId || workflow.approved.length !== step) throw new Error('The workflow has changed. Get the current workflow status.');
      if (stage.kind !== 'verify') throw new Error('Only the Verify stage can be approved with failing checks.');
      const checks = workflow.checks ?? [];
      const failed = checks.filter(check => !check.ok).length;
      if (checks.length && !failed) throw new Error('Every check passed. Approve the stage with xdev_workflow_request_approval.');
      const result = typeof output === 'string' && output.trim() ? output : workflow.draft;
      if (!result) throw new Error('Give the stage result in output, or save a draft first.');
      return afterYes('workflow_approve_override', { workflowId, step },
        checks.length ? `${failed} of ${checks.length} checks failed. Approve Verify anyway?` : 'No checks ran. Approve Verify anyway?',
        'The workflow records that this stage was approved with failing checks. Release can still ship the branch.', 'Approve with Failing Checks', signal, async () => {
          squad.customizations.requireTool('xdev_sdlc');
          await squad.approveStage(workflowId, step, result, undefined, { override: true, from: 'mcp' });
          return { approved: true, ...status() };
        });
    }, ['workflowId', 'step']),
    workflowTool('workflow_report', 'Read a Markdown report of the SDLC workflow: stages, requirement traceability, runs, branches, checks, and release commits.', true,
      {}, () => ({ report: squad.workflowReport() })),
    workflowTool('workflow_metrics', 'Read the measured figures of each change of this window, the newest first: a change is a workflow with its runs, the tasks of one parallel plan, or a run alone, from the runs this machine keeps (at most 10) and the current workflow. Each has requestedAt (the workflow start, else the plan approval: requestedFrom), deliveredAt (the last merge or push after the last commit, null until every run that needs it is merged or pushed), leadMs, workerMs (the longest run’s step time), waitMs (lead time minus worker time: the most it waited for a person, nights included), costUsd (costMissing when a step reports tokens and no cost), tries, steps, check, counted (delivered and its checks passed), and reason (why not counted). It returns no baseline and no saving: those are kept on the operations web.', true,
      {}, () => {
        const { runs, workflow } = squad.snapshot();
        return { changes: changeFigures(runs, workflow), note: 'The baseline and the saving are kept on the operations web, on the page Giá trị.' };
      }),
    workflowTool('workflow_evidence', 'Read the evidence file of the SDLC workflow, written from xDev AI’s records: each requirement with its tasks, commits, and check state; each gate (stage approval, plan approval, merge, push, deploy) with who said yes, when, and where; the checks; and what is not covered. Markdown by default, or the same content as JSON with format "json"; the Markdown ends with the SHA-256 of the JSON, which is also returned. Before Release it is a draft.', true, {
      format: { type: 'string', enum: ['markdown', 'json'], description: 'markdown (default) for a person, json for a tool.' }
    }, ({ format }) => {
      if (format !== undefined && format !== 'markdown' && format !== 'json') throw new Error('Give format as markdown or json.');
      const file = squad.evidenceFile();
      return { format: format ?? 'markdown', evidence: format === 'json' ? file.json : file.markdown, sha256: file.sha256 };
    }, []),
    workflowTool('workflow_request_approval', 'Ask a human to approve the saved draft in VS Code. Call only when expressly requested by the user. If declined or cancelled, do not retry.', false,
      stageArgs, async ({ workflowId, step }, signal) => {
        const { workflow, busy } = squad.snapshot();
        const stage = workflowStage(workflow);
        const draft = workflow?.draft;
        if (!workflow || !stage || workflow.id !== workflowId || workflow.approved.length !== step || !draft) {
          throw new Error('There is no saved draft for that stage. Get the current workflow status.');
        }
        if (busy || waitingForApproval) throw new Error('An xDev operation is already in progress.');
        const approve = 'Approve Stage';
        if (viaClient()) {
          return defer('workflow_request_approval', { workflowId, step }, `Approve the xDev ${stage.name} stage?`, draft, approve, async confirmed => {
            squad.customizations.requireTool('xdev_sdlc');
            await squad.approveStage(workflowId as string, step as number, draft, { draft, signal: confirmed }, { from: 'mcp' });
            return { approved: true, ...status() };
          });
        }
        waitingForApproval = true;
        try {
          const choice = await vscode.window.showWarningMessage(`Approve the xDev ${stage.name} stage?`, {
            modal: true, detail: draft
          }, approve);
          signal.throwIfAborted();
          if (choice !== approve) return { approved: false };
          squad.customizations.requireTool('xdev_sdlc');
          await squad.approveStage(workflowId as string, step as number, draft, { draft, signal }, { from: 'mcp' });
          return { approved: true, ...status() };
        } finally {
          waitingForApproval = false;
        }
      })
  ];
}
