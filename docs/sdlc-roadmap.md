# xDev AI SDLC platform roadmap

Goal: one change goes from an issue to a merged, released, measured change in one place. AI does the work. A human approves at each gate.

## Phase 1: Workflow on the real engine (0.26.0, done)

| Stage | Who | What it produces | How it completes |
| --- | --- | --- | --- |
| Requirements | Lead | `REQ-n` list | Approval. Ids are read for traceability. |
| Design | Lead | Design document | Approval |
| Plan | Lead | Squad plan linked to the workflow | Approving the plan in Chat |
| Build | Workers | Commits on `xdev/squad/<id>` | The linked runs finish |
| Verify | Tests | Check results (exit code, output) | All checks pass, or an override |
| Release | Lead | `CHANGELOG.md` commit on the branch | Approval writes and commits |

Code: `src/workflow.ts` (stages, traceability, report), `src/sdlc-check.ts` (checks, changelog), `SquadChat` workflow methods in `src/squad-chat.ts`.
Tests: `test/sdlc-workflow.test.cjs`, `e2e/suite-sdlc.cjs` (`node e2e/run.cjs sdlc`).

## Phase 2: Issue tracker in and out (0.26.0, GitHub and GitLab done)

- Done: start from a GitHub (`gh`) or GitLab (`glab`) issue by URL, `owner/repo#n`, or `#n` for origin. The brief comes from the title, labels, and body. The task list or acceptance criteria become the Requirements draft.
- Done: write-back. A summary comment at Release, the MR link after Push & MR, and `Closes owner/repo#n` in the release commit. Settings turn each off.
- Done: MCP `xdev_workflow_start` takes `issue`. Data: `Workflow.issue`, `Workflow.issueComments`.
- Code: `src/sdlc-issues.ts`. Tests: `test/sdlc-issues.test.cjs`, and the fake `gh` in `e2e/suite-sdlc.cjs`.
- Next: Jira (REST with an API token in SecretStorage, with transitions instead of closing references).

## Phase 3: CI and merge gates

- After Push & MR, follow the pipeline (`gh pr checks`, GitLab pipelines API). Show the status in Verify and Release.
- A Release gate: block **Approve** until CI is green (`xdevAi.sdlc.requireCi`).
- On a CI failure, feed the failed job log into **Request changes** as an Implement step.
- Bump the version at Release (`xdevAi.sdlc.versionFile`: `package.json`, `pyproject.toml`, `*.csproj`), then tag.

## Phase 4: Several workflows, templates, policy

- Several workflows per workspace, each with its own runs. The single `Thread.workflow` becomes `workflows[]` plus an active id.
- Workflow templates in `.xdev/workflows/*.json` (stages, roles, instructions, gates): bugfix (Reproduce → Fix → Verify), feature (the full 6 stages), and hotfix (Build → Verify → Release).
- Policy: required approvers per stage, a cost cap per workflow, and stages that may not be overridden.

## Phase 5: Metrics

- Per workflow: lead time (start → Release), time in each stage, cost and tokens, first-pass check rate, overrides.
- Per project (DORA style): deployment frequency (Release approvals), lead time for changes, change failure rate (Verify overrides and failed CI after release), and time to restore (hotfix workflows).
- A dashboard tab in xDev Squad and an `xdev_workflow_metrics` MCP tool. Export as CSV or JSON.
