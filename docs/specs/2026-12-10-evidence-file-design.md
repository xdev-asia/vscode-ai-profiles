# Evidence file design (V2)

Status: approved by the reviewer on 2026-12-10 ("do all of it"), with the recommended answer to each open question at its end.

Roadmap line V2. Read from: `origin/main` (479eeab). A statement marked **[Not verified]** was not read in this repository.

## Goal

For each release, one file that a person outside the team can read and check: every requirement with the tasks, commits, and check results that cover it, and every gate with who said yes, when, and where. It is put together from what xDev AI keeps. Nothing in it is written by an agent after the fact.

## What exists today

| Part | Where | Behaviour |
| --- | --- | --- |
| The SDLC report | `workflowReport` in `src/workflow.ts`; `SquadChat.workflowReport`; `xdev_workflow_report` | Markdown, built when asked: the stages with the time and `by` of each approval, a table requirement → tasks → status, the runs with steps, branches, and commits, the Verify checks, the release commits, and each stage's approved text. |
| Requirements | `parseRequirements`, `mentionedRequirements` | `REQ-n` lines of the approved Requirements stage. A task covers a requirement when its brief or summary names the id. |
| Stage gates | `Workflow.log` (`StageRecord`) | `stage`, `time`, `by` (`human`, `auto`, or an MCP client), `override`. |
| Run gates | `RunRecord` in `src/squad-chat.ts` | The time of a merge (`tree.merged`), a push (`tree.pushed.time`), and a deploy (`tree.deploy.time`). A merge or a push of a run that was not checked keeps `override` with its reasons. No record of who, and none of where the yes was given. |
| The check state of a run | `shownCheck` in `src/run-check.ts` | Not checked, checked, checks failed, or overridden, with reasons. Not in the report. |
| The audit log | `AuditLog` in `src/audit.ts` | One line per action through MCP and for some actions in VS Code. Two files that roll over, so an old entry is lost. |
| Where the report goes | `observeDocuments` in `src/observe.ts` | With `xdevAi.observe.documents`, the report is sent as the document `Report` and read in **Lưu trữ** on the operations web. |

What is missing for the goal: the report is not kept at the moment of the release, it has no row per gate of a run, it does not say who and where for those gates, it leaves out the check state, and no tool can read it as data.

## Non-goals

- A signature that proves the file to someone who does not trust the team's computers. The file says what xDev AI recorded.
- Templates of a quality system (CMMI, ISO). The file has the facts such a record needs; mapping them to a template is for the team.
- The text of prompts and chats. The file holds what the report already holds.
- Changing how a requirement is matched to a task.

## Design

**1. Every gate is recorded where it happens.** A run gets `gates`: one entry for the approval of its plan, each merge, each push, and each deploy, with `kind`, `repo`, `time`, `by`, and `from`.

- `from` is `vscode`, `mcp` with the client's name, or `web` (V4).
- `by` is the person: the user name of the operations web for a yes from there; otherwise the name the person has on this computer (`git config user.name` of the repository, read when the gate is recorded). **[Not verified]**: where each of these is at hand in `approve`, `recordMerge`, the push, and `recordDeploy`.
- A gate that went ahead on a run that was not checked carries `override` with the state and the reasons, as `RunRecord.override` has them today.
- A run from before this change has no `gates`. The file then shows the times it has and "not recorded" for who and where.

**2. The file.** `evidenceFile(workflow, runs)` in `src/workflow.ts` returns two forms of the same content:

- Markdown, for a person: a summary (issue, title, dates of start and release, release commits, total cost and tries); **Requirements**, one row per `REQ-n` with its tasks, their state, the commits and branches of the runs that hold those tasks, and the check state of each of those runs; **Gates**, one row per stage approval and per run gate, in order of time: what, who, when, where, and "with failing checks" or "not checked" where it was so; **Checks**, as the report has them; **What is not covered**: requirements without a finished task, runs that are not checked, gates without a recorded person. This last part is never left out: an empty one says "Nothing."
- JSON with the same fields (`v: 1`), for a tool.

The Markdown ends with the SHA-256 of the JSON form, so the two can be shown to belong together.

**3. When it is made and where it is kept.** When the Release stage is approved, xDev AI builds the file and saves it as a shared artifact named `Evidence · <workflow title> · <date>` (`src/artifacts.ts` **[Not verified]**: the module's name), next to the changelog commit it already makes. It is not committed to the repository (open question 1). The audit log gets `evidence_written` with the hash.

- **xDev AI: Export Evidence File** saves both forms to a folder the person picks, for the current workflow at any stage. Before Release the file is headed "Draft: not released".
- With `xdevAi.observe.documents`, the Markdown goes to the operations web as the document `Evidence`, as `Report` does, and is read in **Lưu trữ**.

**4. MCP.** `xdev_workflow_evidence` returns the Markdown, or the JSON with `format: "json"`. It reads only.

Options turned down:

| Option | Why not |
| --- | --- |
| Build the gates from the audit log when the file is made | The log rolls over and does not hold every action in VS Code. A gate must be on the record it belongs to. |
| Let an agent write the file | An account of what happened must come from the records, not from a summary. |
| One file per run | A release is what a person outside the team asks about. A run without a workflow can be exported by the command, without the requirements part (Later). |
| Commit the file with the release | It adds a file to every repository that uses xDev AI. The reviewer may still choose it (open question 1). |

## Files and symbols to change

- `src/squad-chat.ts`: `RunRecord.gates`, written in `approve`, `recordMerge`, the push, and `recordDeploy`; `SquadChat.evidenceFile`; the call at Release.
- `src/workflow.ts`: `evidenceFile`, with `TraceRun` extended by the gates and the check state.
- `src/observe.ts`: the document `Evidence` in `observeDocuments`.
- `src/mcp.ts`: `xdev_workflow_evidence`. `package.json` and the command's registration: **Export Evidence File**.
- Tests: `test/sdlc-workflow.test.cjs`, `test/mcp-squad.test.cjs`, `test/observe.test.cjs`. `README.md`, `CHANGELOG.md`.

## Acceptance checks

`npm test` passes, with tests that show:

1. A workflow with two requirements, one covered by a finished task and one not: the Requirements part has both, and "What is not covered" names the second.
2. A plan approved in VS Code, a merge through MCP, and a push of a run that was not checked give three gate rows with the right `from`, the person's name, and "not checked" on the third.
3. A run without `gates` gives rows with "not recorded" and is listed under "What is not covered".
4. The JSON form parses, has `v: 1`, and its SHA-256 is the one at the end of the Markdown.
5. Approving Release saves the artifact and writes `evidence_written`; a failure to save does not stop the release and is said in the chat.
6. `xdev_workflow_evidence` returns both forms, and nothing when no workflow exists.
7. With documents on, the payload holds the document `Evidence`; with documents off it does not.

## Later

- The file for a run that belongs to no workflow.
- A signature with a key the team holds.
- A table export for a quality system's template.

## Open questions

1. **Is the file committed to the repository at Release?** Recommended: no; it is an artifact, and the export command writes it where the team wants it.
2. **Who is "the person" for a yes in VS Code?** Recommended: `git config user.name`, the name the commits carry. With V4, a yes on the site carries the site's user name.
