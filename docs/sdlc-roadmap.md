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

## Phase S: Stabilize (approved 2026-12-09, next)

Before anything new. Spec: `docs/specs/2026-12-09-platform-gaps-design.md`.

- S1: a run has a check state; merging or pushing an unchecked or failed run warns first and records the confirmation.
- S2: workers get the services their tests need (`xdevAi.squad.services`).
- S3: the setup is checked before a plan is approved: dropped commands, a broken worker shell, no verify command, Review on Implement's account.
- S4: verify and allowed commands per repository in a workspace with several folders.
- S5: split `squad-chat.ts`, `squad-view.ts`, and `mcp.ts` with no behaviour change.
- S6: find the broken worker shell on Windows; tell the user when a window is older than the installed xDev AI.
- S7: the rest of several folders in one workspace: MCP setup per folder, CodeGraph per folder.
- S8: Git Bash keeps starting on Windows. The cause of the broken worker shell was found on 2026-12-10: a fault in Git for Windows that xDev AI's own status line and team sync set off. xDev AI keeps one idle Git Bash process while it runs, which keeps the fault away. Approved 2026-12-10.

S9: the commands of `xdevAi.squad.services`, and then of worktree set-up, verify and repository verify, run only after a person agreed to them on this computer (`docs/specs/2026-12-10-command-agreement-design.md`). Approved 2026-12-11, built in two pull requests.

Order, decided by the reviewer on 2026-12-10: S8 and Phase V come before S5, for a date on 2026-12-17. On 2026-12-11 the reviewer decided that the three splits of S5 are built side by side, one pull request each, together with S9 and the rest of T7.

Done on 2026-12-09, outside the roadmap: several folders in one workspace, and continuing a Remote SDLC Review after a restart (`docs/specs/2026-12-09-multi-root-design.md`).

## Phase T: Team data and administration (approved 2026-12-09, after S)

Each machine holds the working copy; the operations server (`server/`) keeps the team in step.

- T1: every workspace folder is a project on the server.
- T2: earlier versions of notes and artifacts are kept; a change on both sides is kept as a copy.
- T3: team settings and policies set on the server and received by every machine, which may tighten and not loosen them.
- T4: specs and the roadmap shown on the site, read from the repository.
- T5: sign-in with the company's identity provider, and a record of reads. First in this phase.
- T6: backup and restore.
- T7: a knowledge repository that Lead and workers read and the operations web lists. Approved and built on 2026-12-09 (`docs/specs/2026-12-09-knowledge-repository-design.md`); a step continued in a terminal and the line in the Squad view were approved and built on 2026-12-11. Four follow-ups, approved 2026-12-11 and built the same day: a resumed worker session gets the repository, **Skip step** and **Finish run** compare it, a headless worker that edits does not get a repository git cannot check first, and `xdev_knowledge_update`.

## Phase U: One place to look (approved 2026-12-09, after T)

- U1: Overview is the home, ordered by attention, with a badge on the Squad view.
- U2: comments on diff lines, sent to Implement as one batch.
- U3: an OS notification when a step is blocked and VS Code is not focused.
- U4: a first-run walkthrough and **xDev AI: Check Setup**.
- U5: English on every surface, the operations web included.
- U6: a worker that changes a screen adds a screenshot to its step.

## Phase V: Proof (approved 2026-12-10, before S5)

What a team shows to the person who decides about it: what the work cost and what it saved, who approved what, and the result running. Each line gets its own spec.

- V1: a value page on the operations web. For each change: the time from the request to the merge request, the cost of the AI, the minutes a person spent at the gates, the tries, and the check state. Against a baseline the team enters, it shows the hours and the money saved. This brings forward the per-workflow figures of Phase 5.
- V2: an evidence file for each release: every requirement (`REQ-n`) with its spec, tasks, commits, and check results, and who approved each gate and when. It is put together from what xDev AI already keeps.
- V3: a run on the operations web shows the address of its deployed result as a link and a QR code.
- V4: approve on the operations web. A person who may decide for a run approves its plan, a stage, a merge, a push, or a deploy on the site; the machine of the run's owner does it and records it. Until now the site only shows. The spec says who may approve what, how a machine agrees to take approvals from the site, and what someone who took over the server could then do. Approved 2026-12-10.
- V5: the operations web as an app on a phone: it installs to the home screen, tells its user by a push notification when something waits for them, and opens at that item, where the user approves it (V4). No app for a store. Approved 2026-12-10, for 2026-12-17.

A request that is not on this page gets a line here, approved by the reviewer, before its spec.

## Phase 3: CI and merge gates

- After Push & MR, follow the pipeline (`gh pr checks`, GitLab pipelines API). Show the status in Verify and Release.
- A Release gate: block **Approve** until CI is green (`xdevAi.sdlc.requireCi`).
- On a CI failure, feed the failed job log into **Request changes** as an Implement step.
- Start a task on a schedule, or from an issue label or a chat message.
- Bump the version at Release (`xdevAi.sdlc.versionFile`: `package.json`, `pyproject.toml`, `*.csproj`), then tag.

## Phase 4: Several workflows, templates, policy

- Several workflows per workspace, each with its own runs. The single `Thread.workflow` becomes `workflows[]` plus an active id.
- Workflow templates in `.xdev/workflows/*.json` (stages, roles, instructions, gates): bugfix (Reproduce → Fix → Verify), feature (the full 6 stages), and hotfix (Build → Verify → Release).
- Policy: required approvers per stage, a cost cap per workflow, and stages that may not be overridden.

## Phase 5: Metrics

- Per workflow: lead time (start → Release), time in each stage, cost and tokens, first-pass check rate, overrides.
- Per project (DORA style): deployment frequency (Release approvals), lead time for changes, change failure rate (Verify overrides and failed CI after release), and time to restore (hotfix workflows).
- A dashboard tab in xDev Squad and an `xdev_workflow_metrics` MCP tool. Export as CSV or JSON.
