# Platform gaps design

Status: the reviewer answered the open questions on 2026-12-09 (see Decisions). It changes no code; each item gets its own plan. It says where xDev AI stands on 2026-12-09, what a complete platform of this kind has, and the order to close the gaps.

How to read it:

- "Where xDev AI stands" comes from this repository: its tests, the six end-to-end suites, and one day of real use through Remote SDLC Review.
- "What a complete platform has" comes from the public docs of other products, read on 2026-12-09 by a research agent through a tool that summarizes pages. **[Unverified]** applies to that whole section: check a source before a decision rests on it. Numbers in brackets are the sources at the end.
- The UI was reviewed from the code, the two screenshots in `docs/images/`, and use. Nobody was observed using it.

## Goal

A team can give xDev AI a project and finish it: every task goes Lead → workers → reviewer, the reviewer always knows what waits for them, and "done" means the change was run and checked.

## Non-goals

- Cloud machines for agents. Workers stay on the member's computer in git worktrees.
- A replacement for CI or for the issue tracker. xDev AI reads and follows them.
- A mobile app. The Claude app with Remote Control is the phone surface.
- New agent CLIs. Claude Code and Codex workers stay the two.

## Where xDev AI stands

Size: 54 commands, 64 settings (38 under `xdevAi.squad`), 101 MCP tools, 19,000 lines in `src/`, 52 unit test files, 6 e2e suites. `src/squad-chat.ts` has 3,315 lines, `src/squad-view.ts` 2,297, `src/mcp.ts` 2,075.

Grades: **A** unit tests and an e2e suite pass in a real VS Code window. **B** unit tests only. **C** built, but failed or could not be proven in real use. **D** missing. The e2e suites use a stand-in for Claude Code (`e2e/fake-claude.cjs`), so A means the extension works, not that real agents do good work.

| Area | Feature | Grade | Evidence |
| --- | --- | --- | --- |
| MCP | Server, token, `.mcp.json` setup, confirmations in the client, control levels | A | `e2e/run.cjs` main, busy |
| Squad | Lead from an MCP client: plan, approval, worktree, steps, finish | A | main suite |
| Squad | Parallel runs, combine, conflict merge by a worker, blocked step with an answer, switch account at the usage limit | A | main suite |
| Squad | Worker commands per folder, worktree setup, commits with trailers, `xdev_squad_verify` | A | commands suite |
| SDLC | Six stages to a release commit, report, shared team board, remote merge and push with approval | A | sdlc suite |
| Views | Project Overview, a step watched live on the board and over MCP | A | views suite |
| Terminals | AI terminal opens again after VS Code restarts | A | restore suite |
| Remote | Start Remote SDLC Review, refuses unsafe permission rules | A | main suite (fixed today, see below) |
| Remote | Continue a review after a restart | B | built today; restart not run by hand |
| Workspace | Several folders in one workspace | B | built today; not run in a real multi-root window |
| Accounts | Quota, tags, export and import, health check | B | unit tests |
| Workers | Codex workers | B | `test/squad-codex.test.cjs` |
| Team | Operations web, team library sync, Notion | B | unit tests; server has password accounts and four roles, no SSO |
| Specs | Spec Kit, task skills, issue in and out (GitHub, GitLab) | B | unit tests, fake `gh` in the sdlc suite |
| Chat | `@xdev` participant, three Copilot tools | B | `test/xdev-chat.test.cjs` |
| Ship | Deploy targets and health check | B | `test/squad-env-deploy.test.cjs` |
| Workers | Real workers on a real project | **C** | run `d7727634`, below |
| SDLC | CI follow and gate, version bump (roadmap Phase 3) | D | |
| SDLC | Several workflows, templates, policy (Phase 4) | D | |
| SDLC | Metrics (Phase 5) | D | |
| First run | Walkthrough, health check of the setup | D | `contributes.walkthroughs` is empty |

### What one day of real use showed

Run `d7727634` (22 files, $5.92) and this review session, 2026-12-09:

1. **A run ended "done" with tests that never ran.** The workers had no Postgres or Redis. The database tests and the smoke script were written and never executed; the last step was skipped and the run closed.
2. **A worker's shell was broken** in one step (`bash.exe … add_item … failed, errno 1`): it could run nothing and still reported a result. The cause is a fault in the MSYS2 runtime of Git for Windows: a Git Bash program that is ended while it starts leaves the table all of them share half built (`docs/specs/2026-12-10-git-bash-holder-design.md`).
3. **A worker stopped at its budget** in the middle of a task. 69% of the spend went to Implement steps on the default model.
4. **Allowed commands were dropped silently** until the result of a run named them (Windows paths, PowerShell syntax).
5. **Implement and Review were the same account**, so one account reviewed its own work.
6. **Squad worked in the wrong repository.** The session started in one folder of the workspace and Squad used the first one. Fixed today (`docs/specs/2026-12-09-multi-root-design.md`).
7. **Remote SDLC Review did not start on Windows with `claude.cmd`**, since fc66807. Fixed today.
8. **The remote review was started four times**, because nothing continued a session after VS Code closed. Built today.
9. **“xdevAi.observe.url is not a registered configuration”** when connecting the operations web. Cause found on 2026-12-09: the window had opened before the update, so it ran the new code with the old list of settings (`xdev_settings_get` listed no `xdevAi.observe.*` key in that window). The machine was let in on the web, the settings were not saved, and nothing was sent. **Connect Operations Web** now asks to reload first. The same can happen to any setting a later update adds.
10. **Work does not follow the roadmap.** Five releases in three days (0.34 to 0.38) added the operations web, the team library, remote review, and spec-first tasks. None is in `docs/sdlc-roadmap.md`; its Phases 3 to 5 are untouched.

Items 1 to 5 are one problem: xDev AI trusts a worker's own report. That is the first thing to fix.

## What a complete platform has

**[Unverified]** for every line; sources at the end.

| Table stakes | Who has it | xDev AI |
| --- | --- | --- |
| One worktree or workspace per agent | Claude Code [5][9], Codex [23], Vibe Kanban [44], Conductor [51] | Yes |
| A plan or spec approved before code | Kiro [38], Jules [26], Claude Code plan mode [6], Spec Kit [41] | Yes |
| One list of all sessions, "needs input" first | Claude Code agent view [5], Vibe Kanban [44], Factory [34] | Partly: Overview, board, Squad tab, and operations web each show a part |
| Steer and approve from a phone | Claude Code Remote Control [2], Codex [23], Vibe Kanban [47] | Yes, through Claude Code |
| Comments on diff lines, sent to the agent as one batch | Claude Code [3][9], Vibe Kanban [45], Conductor [51] | No: free text in **Request changes** |
| Per-repository setup script, cached environment, secrets store | Claude Code [4], Cursor [12], Copilot [18], Jules [27], Vibe Kanban [46] | Partly: `worktreeSetupCommands`, `worktreeLinks`, `workerEnvFiles`; no services |
| Checks in one place that can block a merge | Conductor [51][52], Copilot rulesets [17][19] | Workflow Verify stage only; a plain run merges unchecked |
| Fix CI failures and review comments on the agent's pull request | Claude Code [3], Cursor Bugbot [14], Conductor [51] | No (Phase 3) |
| A UI change shown as a screenshot or video | Claude Code desktop [9], Cursor [12], Devin [31] | No |
| Resume after a restart | Claude Code [5][2], Conductor [51] | Terminals yes; remote review built today; a working step is lost |
| Notify only when the person is away | Claude Code [2][9], Jules [26] | No: status bar and the panel |
| Start from an issue, Slack, or a schedule | Claude Code [1], Cursor [12], Codex [23], Factory [33] | Issue yes; no schedule, no chat trigger |
| Permission modes, sandbox, protected approvals | Claude Code [6], Codex [25], Cursor [15] | Yes: allowed commands, denied paths, ask rules for approval tools |
| Checkpoints and rewind | Claude Code [8] | Partly: discard a file, remove a run |
| Any agent CLI | Vibe Kanban [44], Conductor [50] | Claude Code and Codex workers; Gemini as a terminal |
| SSO, roles, audit, usage analytics | Cursor [16], Factory [33], Devin [30], Claude Code [7] | Roles and audit yes; password sign-in; cost by role and model, no trends |
| First run in one step | Vibe Kanban [49], Jules [26] | No walkthrough; 64 settings |

No product was found with a built-in DORA dashboard; Claude Code's analytics says to use it next to DORA metrics [7]. DORA now names five metrics [57].

## Design: the order of work

One rule first: **`docs/sdlc-roadmap.md` is the list.** A request that is not on it gets a line there, approved by the reviewer, before a spec. This spec adds one phase in front of Phase 3.

### Phase S: Stabilize (before anything new)

**S1. "Done" means checked.** A run gets a check state next to its status: `unchecked`, `passed`, `failed`, `overridden`.
- A step report that says tests were not run (the `tests` field is empty or says so) leaves the run `unchecked`.
- **Merge** and **Push** of an `unchecked` or `failed` run show a warning that names what was not checked, and go on when the person confirms (decision 3: warn, do not block). The warning and the confirmation are written to the audit log. `xdev_squad_merge` and `xdev_squad_push` return the same warning in their confirmation.
- The board, Overview, and operations web show the state. Files: `src/squad-chat.ts` (`RunRecord`, finish, merge), `src/sdlc-check.ts`, `src/kanban.ts`, `src/overview.ts`.
- Done when: merging a run whose Tests step reports "not run" shows the warning and records it, in a unit test and in the main e2e suite.
- As built on 2026-12-10 (the reviewer has not yet agreed to these, they were chosen where the lines above are silent):
  - `passed` comes only from the verify commands xDev AI ran itself (**Run Checks** on the run, `xdev_squad_verify`, or the Verify stage of a workflow), started after the last step ended, with a check in every repository of the run that has a commit. A worker's own report never makes a run `passed`.
  - A passing verify wins over a report that says tests were not run. The first line above, read by its letter, would leave such a run `unchecked`.
  - A yes covers one action and the work that existed then: a confirmed merge does not cover a later push, and a step that ends afterwards makes the run `unchecked` again. The run keeps every action the person said yes to for the same work, so merge, push, merge asks twice and not three times. The yes is recorded after the merge or push succeeded; when several repositories are changed and one fails after another went in, the yes is recorded and the audit entry says the change was partial.
  - Checks can be stopped (**Stop Checks**, or Stop of the run), and a command that outlives its time limit is ended with every process under it. While the checks of a run are running, by **Run Checks** or by the Verify stage of a workflow, no step of that run starts. Checks that a closed window left running decide nothing.
  - The check is computed again when the change starts; if the run is not what the person was shown, they are asked again.
  - A run without a worktree shows no check state. Failed checks go to the operations web as a count, without the command text.
  - Code: `src/run-check.ts` (`runCheckState`, `guardDelivery`).

**S2. Workers get the services their tests need.** New setting `xdevAi.squad.services`, per repository: a start command, a ready check, a stop command, and the variables workers get (for example a database URL with the run id in the name).
- Started before the first step of a run, stopped when the run finishes or is removed. Runs through the existing `check()` with the allowed-command rules. Nothing in an untrusted workspace.
- Turned down: starting containers from xDev AI's own code. A command keeps it to what the project already has (`docker compose up -d db`).
- Done when: the commands suite starts a stand-in service, a worker's step sees its variable, and the service is stopped after the run.
- As built on 2026-12-10 (the reviewer has not yet agreed to these, they were chosen where the lines above are silent):
  - Shape: an object keyed like `repositoryAllowedCommands` (path or folder name, `"."` for the workspace's first folder). Each value is `{ start, ready?, stop?, env?, readySeconds? }`; `readySeconds` is 60 by default and at most 600, and a value outside 1 to 600 leaves the entry unused.
  - `${runId}` is the first 8 characters of the run's id in lower case, replaced in `start`, `ready`, `stop` and the `env` values; nothing else is expanded. The commands are checked after the replacement.
  - `start` runs after the worktree set-up, before the first worker of the run in that repository, in the worktree. `ready` runs every 2 seconds until it exits 0 or `readySeconds` are over. A failing `start` or a `ready` that never passes fails the step with the command and the end of its output, and runs `stop` when `start` had passed. The next run of the step starts the service again.
  - `stop` runs when the run is finished, removed, or cleaned up, at most once per start, and the record `RunRecord.services` survives a window reload; a service that writes to the output it got from `start` can end with the window, and `ready` then starts it again at the next step. A failure is reported in the chat and stops nothing else. In an untrusted workspace, a service that is running is left running and the chat says so.
  - The commands come from the person's settings, as `xdevAi.sdlc.verifyCommands` do: they pass the same check as an allowed-command entry (one command, no pipes, redirects, quotes or backslashes, at most 160 characters), are not limited to the allowed-command lists, and run through `check()`. Nothing runs in an untrusted workspace; the run says why, once.
  - `env` names must be plain names and may not be one that the project's `.env` may not set (`ANTHROPIC_*`, `CLAUDE_*`, `CODEX_*`, `OPENAI_*`, `PATH`, `HOME`, `USER`, `SHELL`, `NODE_OPTIONS`, `LD_*`, `DYLD_*`) or `USERPROFILE`. A refused or malformed entry leaves the whole service of that repository unused, with the reason in the chat and on the run.
  - Every worker role of the run in that repository gets the variables, over a `.env` value of the same name; the worker's instructions name them, never their values.
  - The verify commands get the service too (`xdev_squad_verify`, **Run Checks**, and the Verify stage of a workflow, for each repository of a run that has a service): a service that the active run already has running is used and left running; otherwise it is started (start, then ready) before that repository's commands and stopped after them, also when a command fails or the checks are stopped, and the run's record is updated as for a step so that Remove runs no second `stop`. The commands, and the service's own start, ready and stop, get the service's variables through an optional environment of `check()`. A service that cannot start gives one failed check whose command is the `start` (or `ready`) command and whose output is the end of its output, no command of that repository runs, and the chat says so. An untrusted workspace or a refused entry: the checks run without the service, and the reason is said once. A Verify-stage target that is not a run's worktree has no run id and so no service.
  - After the review: a `start` that leaves a process holding its output no longer keeps `runCheck` waiting (the result comes at most `stopGraceMs` after the command itself ended, and what the command left is not ended); on Windows, names of variables are compared without regard to case (exactly elsewhere); Stop during `start` or `ready` runs `stop` once; a service recorded as running is asked with `ready` before a step and before the checks, and started again when it does not answer; Finish, Remove, skip and completing a terminal step are refused while the run's checks run; the values of `env` (4 characters or longer) are replaced by `<NAME>` in every output tail that is stored or shown and in the audit entry of `xdev_settings_set`; the confirmation of `xdev_settings_set` lists the commands of `xdevAi.squad.services`, `xdevAi.sdlc.verifyCommands`, `xdevAi.sdlc.repositoryVerifyCommands` and `xdevAi.squad.worktreeSetupCommands` first; `readySeconds` must be 1 to 600 in whole milliseconds and one `ready` try is limited by what is left of it.
  - After the second review: a service whose `ready` fails before a step gets its `stop` first and is then started again, and a problem never erases the record of a start that still needs its `stop`; a `start` ended by its time limit gets one `stop`; a failing `stop` is kept as `services[].problem`; no `ready` try is started with less than a second left; the output of the verify commands is masked too, and a value is masked only where no letter, digit or underscore stands next to it; the confirmation of a setting that holds commands (`xdevAi.squad.mcpServers` among them) shows each command and key quoted on one line, the names of the variables of a service, and refuses an MCP change that has more than 60 lines or 2,500 characters of commands; the From/To JSON is the part that is cut.
  - Open question for the reviewer: whether a service's commands need a per-computer agreement, as the knowledge repository has.
  - Left out: terminal steps (they are not started by Squad, so they get neither the service nor its variables), a service shared by several runs, and any webview UI. Code: `src/squad-services.ts`, `src/squad-chat.ts` (`startService`, `stopServices`).

**S3. Check the setup before the plan is approved, not after the run.** A preflight on the plan card and in `xdev_squad_submit_plan`'s result:
- dropped command entries, with the reason (today in the result of a run);
- a worker shell that cannot run `echo` (item 2 above);
- a repository with no verify command;
- Review on the same account as Implement;
- a brief that asks for a command that is not allowed.
- **xDev AI: Check Setup** runs the same list for the workspace.
- Done when: each case shows on the plan card in `test/squad-webview.test.cjs`, and approval of a plan with a broken shell is refused.
- As built on 2026-12-10 (the reviewer has not yet agreed to these, they were chosen where the lines above are silent):
  - Codes, each a finding `{ level, code, text, repo?, task? }` from the pure `preflight()` in `src/squad-preflight.ts`: `shell` (**stop**, about the computer, so it has no repository), and as warnings `dropped-command` (one per entry, with its reason and setting; the entries of `xdevAi.sdlc.verifyCommands` and `repositoryVerifyCommands` that are refused are reported the same way), `same-account`, `command-not-allowed`, `service` (a refused `xdevAi.squad.services` entry, with its reason); and `no-verify` as a **note** (`Runs in <repo> cannot be checked: no verify command is set in xdevAi.sdlc.verifyCommands or xdevAi.sdlc.repositoryVerifyCommands.`; the sentence says why: its own list in `repositoryVerifyCommands` is empty; or the verify entries listed above are not used (a refused entry, or `*`, which is reported as a `dropped-command`); or `repositoryVerifyCommands` has lists for other repositories but none for it; else that nothing is set). Only `shell` blocks; a `warn` or a `note` never does. The card and `xdev_squad_status` list stop, then warn, then note.
  - When it runs: at `submitPlan` (also for a plan from Lead, when the card is first drawn), after the plan is saved; the card says "Checking the setup…" until the findings arrive, and "Setup checked." when there are none. `xdev_squad_submit_plan` waits for up to 20 seconds and returns `preflight` as the findings, else `'running'`; `xdev_squad_status` (`pendingPlan.preflight`, also in the plan that `xdev_squad_ask` returns) shows the findings, `'running'`, or nothing when the host cannot check. It runs again at `approvePlan`, after the repository of each task is resolved (so it is about the repository the person chose on the card, not the suggested one) and before anything is created; a `stop` finding refuses the approval with its text and the plan stays pending. A check of the same plan that is still running hands its probe to the approval, so approving while it waits starts no second probe, and the card shows "Checking the setup…" while the approval waits. The probe has its own signal, so stopping one approval stops only that approval's wait (a second approval that shares the probe still gets its answer). Reading a plan starts nothing: `snapshot()` and `xdev_squad_status` return what is in memory (the findings or `'running'`) and otherwise nothing; `watchSetup()`, called by the Squad view before it draws the card, and `submitPlan` start the check. Findings are kept in memory per plan, never saved with the run. A host without `preflight`, a check that throws, or a probe that fails in any other way than the fault gives no finding.
  - The host has two members: `preflight(repos)` (the facts from the settings; `repoFacts` in `src/squad-preflight.ts` is the pure part) and `shellStuck(repo, signal)`. Every task that works in a repository (Claude Code or Codex) gives its repository, so the services, verify commands and dropped entries of a repository that only Codex tasks touch are looked at too. The shell is probed once per check, in the first Claude Code task's repository, on Windows only, and only when some task of the plan runs on Claude Code (a Codex task has no step probe, so a Codex-only plan is never refused for the shell); the brief is read only for Claude Code tasks. The workspace check probes only when a role (or the pool) is on Claude Code. `shellStuckNow` in `src/squad-worker.ts` makes one probe, no wait, no retry, and waits at most `preflightShellPatienceMs` (20 seconds, its own value; the worker's own check at the start of a step still tries four times and waits up to a minute); a probe that did not answer in time gives no finding, never a stop. A probe that hangs past the limit leaves its one bash process running: ending the first MSYS process is what causes the fault (see `probeShell`), so it is left alone.
  - `same-account` compares the accounts the tasks will really run on (`job.accountId` after planning, whether it came from the task, the role, or the account pool) for Review against Implement. When the person has only one usable account in all (API profiles plus enabled Claude Code and Codex accounts), it says nothing. For the workspace check, the accounts of the roles are compared, except when an account pool is on (the pool chooses per plan, so the roles' own accounts say nothing).
  - `command-not-allowed` reads only text in backticks of an Implement or Tests task that runs on Claude Code (code fences are not read), splits it on `&&`, `||`, `;` and `|`, ignores `cd`, skips a leading `NAME=value`, and counts a part only when its first word, in lower case, is one of npm, npx, pnpm, yarn, node, python, python3, pytest, go, cargo, dotnet, mvn, gradle, make, docker, git, pip, pip3, uv, poetry, ./gradlew, ./mvnw, gradlew, bun, deno, tox, jest, vitest, ruff, or the first word of an allowed command. A second word must follow, and it must not be plain prose (to, sure, the, a, an, is, are, it, that, this, and, or, not, ahead, them, scripts), a version (`^[v<>=~^]*\d[\w.+-]*$`: `node 20.x`, `node >=18`, `python 3.12+`, `go 1.22rc1`) or `=`; text with `(`, `{` or `=>` and `docker compose` alone are not commands. A single word counts only for a test runner or linter that is a command alone (`pytest`, `tox`, `jest`, `vitest`, `ruff`); a bare `npm`, `git`, `make` or `yarn` does not. The sentence is read for what it asks:
    - A ban counts only when a verb of running follows it, before the text: "do not|don't|never|must not|should not|under no circumstances" followed by run, use, execute or call (and "không chạy", "không được chạy", "đừng chạy"). "Don't forget to run `make all`", "Never finish without running `npm run typecheck`" and "Do not change the API, and run `dotnet test`" give a finding. A ban after the text ("`npm publish` must not be run"), "leave `x` to the reviewer", "instead of `x`", "rather than `x`", and a sentence that starts with rename, replace, remove or delete give nothing.
    - A noun "script", "target" or "task" after the text means it is named, not run, unless "run", "runs", "running", "execute", "executes" or "build with" stands before it in the sentence: "Run the `npm run build:web` script" and "Build with the `make release` target" give a finding; "Add an `npm run build:web` script" gives nothing.
    - A part is allowed when it equals an allowed command or starts with it and a space (as `Bash(<command>:*)` does), or is `git status`, `git diff`, `git log` or `git show`; `*` allows everything. The finding says "The brief names `X`, which workers may not run in <repo>. Allow it in <settings>, or change the brief."
    - Tested on the 32 earlier briefs and the second review's 40 and more (`test/squad-preflight.test.cjs`). Still wrong, on purpose: a command inside a code fence is missed (fences are not read); a sentence that bans one command and asks for another after the ban ("Do not run `a`, then run `b`") gives nothing for `b`; a rename sentence hides a command it also asks to run; a ban the word list does not know ("avoid", "skip", "never ever run") is reported; a command written in prose, in another tool's name, or only implied ("run the tests") is missed; a backticked phrase that starts with a command word and is not a command can be named (`go through the list` is named, for example).
  - **xDev AI: Check Setup** (`xdevAi.checkSetup`) runs the same list for every repository of the workspace, without tasks: no `command-not-allowed`, and `same-account` compares the accounts of the Review and Implement roles. It shows an information message when nothing is found, else a quick pick whose label is the short name of the finding ("Shell cannot start", "Dropped command", "No checks", "Same account", "Command not allowed", "Service"), the repository or task as description, and the whole sentence as detail. `xdev_squad_health` is not used for it: that tool calls the health addresses of a run's deployed repositories (`xdevAi.squad.deployTargets`), not the workspace.

**S4. Per-repository settings in a workspace with several folders.** `xdevAi.sdlc.verifyCommands` and `xdevAi.squad.workerAllowedCommands` are one list for the whole workspace, so a second folder gets the first folder's commands. Verify commands keyed by repository, and the Project tab shows each repository with its commands.
- As built on 2026-12-10 (the reviewer has not yet agreed to these, they were chosen where the lines above are silent):
  - The setting is `xdevAi.sdlc.repositoryVerifyCommands`, an object from a repository (folder name or path, `"."` for the first folder) to a list of commands, declared like `xdevAi.squad.repositoryAllowedCommands`. Both use one lookup (`listFor` in `src/squad-verify.ts`).
  - A repository's own list replaces `xdevAi.sdlc.verifyCommands` for that repository; it does not add to it. An empty list `[]` means the repository has no checks: nothing runs and nothing falls back, so a run of that repository with commits and no check stays "not checked" (S1: "No verify command ran in <repository>."), and merging and pushing it warn. A list with any entry that is not a usable command (or is `"*"`) is ignored as a whole, as if not set; `verifyFor` returns those entries with their reasons and the Project tab shows "its own list is ignored: <entry>: <reason>".
  - The first folder is keyed by `"."` only; a key with its own name never matches (in this setting and in `repositoryAllowedCommands`, whose lookup is unchanged). Both settings read a backslash in a key or a repository as a slash. The first folder's checks and allowed commands are both read through `"."`, also when a caller passes no repository.
  - Without an own list, a one-folder workspace and the first folder behave as before: `xdevAi.sdlc.verifyCommands`, else the allowed commands that look like checks. A folder after the first uses `xdevAi.sdlc.verifyCommands` when it is set (so that updating breaks no set-up), and the Project tab says the list is shared with the other folders. When it is not set, its fallback is only that folder's own `repositoryAllowedCommands`, not the workspace's `workerAllowedCommands`.
  - With several folders (not with one), the Project tab lists every workspace folder, by the key a person writes in the setting, up to 6 and then "+n more", with its checks (own, workspace list, or from allowed commands) and its allowed commands. It is text only; the settings are edited in VS Code.
  - `xdev_settings_get` lists the new setting and `xdev_settings_set` treats it like `xdevAi.sdlc.verifyCommands` (confirmation, not locked). `xdev_squad_verify` runs the checks of each worktree's own repository.

**S5. Split the three large files** by responsibility (plan, run, merge, workflow in `squad-chat.ts`; host and messages in `squad-view.ts`; tools by group in `mcp.ts`), with no behaviour change, each split one pull request with the suites green.

**S6. Find the open defects:** the broken worker shell on Windows. (The `xdevAi.observe.url` error is found and fixed, finding 9.) At activation, tell the user when the window is older than the installed xDev AI, for every setting and not only the operations web.

**S7. The rest of several folders in one workspace:** **Set up for this folder** on the MCP tab asks for the folder, and CodeGraph is used per folder.
- As built on 2026-12-10 (the reviewer has not yet agreed to these, they were chosen where the line above is silent):
  - `xdevAi.initMcp` takes an optional folder (an absolute path, which may hold `..` segments, or a workspace folder name; a `Uri` also works). Folders that are not on the local disk (`vscode-vfs:` and the like) are left out of the pick and the list, and an argument naming one is refused. A bare name that two folders have is refused: the message asks for the path (chosen over guessing). One workspace folder: no pick, as before. Several: `showQuickPick` with one item per folder, the first first, `detail` "Set up" or "Not set up" (the test of `folderSetUp`: the folder's `.mcp.json` holds the xDev AI server). Cancel changes nothing; an argument that is no workspace folder is refused with a message that names the folders. The chosen folder is set up as the first was: `.mcp.json` check, preset pick, `configureFolder(…, folder)`. The menu entry of **Manage MCP** and the MCP tab button ask the same way. The permissions the preset pick writes are global settings, so the pick and the tab say that they apply to every folder and that only the `.mcp.json` is written in the chosen one.
  - The MCP state has `folders: [{ name, setUp }]` next to `folderSetUp` (first folder). With several folders the button reads "Set up a folder…" and a list of text items shows each folder.
  - CodeGraph: before S7, Lead's plan was explored in the first folder only, one pause (`codegraphPausedUntil`) for the whole window, and a worker of any repository got the first folder's index path. Now `exploreRepositories` explores the repositories in the order `namedFirst` gives (those the request names, by whole word and any case, first; none is left out) in the folder that has an index (`codegraphFolder`), sharing the one time limit and one size limit (`codeContextLimit` for the joined excerpt, headings included), with a pause per folder (`CodegraphPauses`) that is set only for a folder that had at least half of the total time to itself, and the warning names the time it had; a worker is given the index of its own repository only (`codegraphRoot(repo)`). A repository inside the first folder without an index of its own still uses the first folder's index, as a one-folder workspace always did.
  - Lead's own CodeGraph permission (read rules for the planning session) still follows the first folder.
  - Not changed: the Notion MCP command picks its own folder; the Project tab's `.mcp.json` button and the MCP servers Squad workers get (`.mcp.json` of the first folder) stay on the first folder.

### Phase U: One place to look

**U1. Overview becomes the home.** One list ordered by attention: needs an answer, needs review, failed, working, done. The Squad view's title shows the count as a badge. The board, the Squad tab, and the operations web link into it instead of repeating it.

**U2. Comments on the diff.** In the changes view of a run, a comment on a line is kept; **Request changes** sends all of them with file and line as one Implement step [45][51].

**U3. Tell the person only when they are away.** A setting for an OS notification when a step is blocked or a run waits for review and VS Code is not focused [2][9]. A remote review already reaches the phone through Claude Code.

**U4. First run.** A walkthrough (`contributes.walkthroughs`) of four steps: add an account, check the setup (S3), set up the folder, run a sample task. Presets already exist for MCP; add one for Squad so a new project needs no setting by hand.

**U5. English everywhere.** The extension is in English and the operations web in Vietnamese; the operations web moves to English (decision 8).

**U6. A UI change is shown.** A worker that changes a screen adds a screenshot to its step, shown in the review [9][12][31].

### Phase T: Team data and administration

The rule stays as it is today: **each machine holds the working copy, the server keeps the team in step.** A machine works without the server; a server that lost its data is filled again from the machines.

What exists (`server/`, grade B: unit tests, no deployment checked):

| Data | Where the main copy is | How it reaches teammates |
| --- | --- | --- |
| Code, docs that change with the code, specs (`docs/specs/`) | The git repository | git |
| Skills, Squad memory notes, shared artifacts | Each machine (VS Code storage) | Two ways through the server, about once a minute (`xdevAi.observe.library`) |
| Conventions and references for several projects | The server, on the shelf of the workspace, with versions | Down to every machine of the workspace |
| Approved result of each SDLC stage, the report | The machine that ran it | One way up, kept on the server (`xdevAi.observe.documents`) |
| Runs, steps, cost, audit actions | The machine that ran them | One way up; 24 to 36 months on the server |
| The Squad board shared with teammates | A branch of the repository | git |
| Settings: allowed commands, verify commands, role models, approvals | Each machine's VS Code settings | Not shared, except what is in a committed `.vscode/settings.json` |

The server is one Node.js process with its data in files, one replica, password sign-in, four roles per workspace (Admin, Lead, Member, Viewer). It runs with `node server/ops-server.cjs` or on Kubernetes with `kubectl apply -k server`. On 2026-12-09 this workspace was not connected to any server (`xdevAi.observe.enabled` is off).

What is missing:

- **T1. Every workspace folder is a project.** Only the first folder is sent today. Each folder with a repository connects as its own project, with one consent for the workspace.
- **T2. No silent loss.** For a note or an artifact the machine that syncs later wins, and the earlier text is gone. The server keeps the earlier versions, and a change on both sides is kept as a copy, as skills already are.
- **T3. Team settings from the server.** An Admin or a Lead sets, per project: allowed commands, verify commands, services (S2), models and efforts per role, and policies (reviewer is not the implementer, a cost cap per run). Machines receive them with the library sync. A machine may tighten them and may not loosen them. Today every member configures the same thing by hand, and two machines can run the same plan under different rules.
- **T4. Specs and the roadmap on the site.** Read from the repository at each sync and shown next to the runs they belong to. They are edited only in git. Members, Leads, and Admins read them; a Viewer does not.
- **T5. Sign-in with the company's identity provider (OIDC)**, and a record of who read a document. Built first in this phase (decision 10).
- **T6. Backup and restore** as one command, and a check that warns when the data folder was not backed up.
- **T7. A knowledge repository.** The team keeps its shared documents in a git repository (here `ai-sdlc-knowledge-base`, a folder of the workspace), and today nothing connects it to Squad or to the operations web. Its own spec, approved and built on 2026-12-09: `docs/specs/2026-12-09-knowledge-repository-design.md`.
- Done when, for each: `test/ops-server.test.cjs` and `test/observe-command.test.cjs` cover it against a real server, and two machines in the test end with the same library and the same team settings.

### Then the roadmap as written

- **Phase 3, CI and merge gates**, with two additions: on a CI failure, the failed job's log becomes an Implement step [3][14]; and a task can start on a schedule or from an issue label or a chat message [1][12][23].
- **Phase 4, workflows and policy**, with two policies first: reviewer is not the implementer; a cost cap per run.
- **Phase 5, metrics**: lead time, cost per merged run, first-pass check rate, override count; then DORA's five [57].

## Acceptance checks

This spec is accepted when the reviewer has answered the open questions and `docs/sdlc-roadmap.md` holds Phase S and Phase U. Each item above then gets its own plan with the "Done when" line as its check; `npm test` and the six e2e suites stay green after every one.

## Decisions (reviewer, 2026-12-09)

1. Order: S, then T, then U, then Phase 3.
2. The server is tried on the reviewer's machine first; a deployment for the team is planned after that.
3. S1: an unchecked run is merged or pushed after a warning, not blocked.
4. S2: services start with a command the project declares; xDev AI does not manage containers.
5. T3: a machine may tighten the team's settings and may not loosen them.
6. S5: the three large files are split in Phase S, not only when touched.
7. T4: Members and above read specs on the site.
8. U5: every surface is in English.
9. Needed soon, so moved into the phases: screenshots of UI changes (U6), schedules and chat triggers (Phase 3), the rest of several folders (S7).
10. Sign-in with the identity provider (T5) is built first in Phase T.
11. Phase S is built through Squad, after the development build is installed and this repository has its own allowed commands.

## Open questions

1. Who is the Admin of the team's server, and where does it run after the trial?
2. S5: the order of the splits, and whether each waits for a quiet week on that file. [Answered 2026-12-11: the three splits are built side by side, one pull request each, without waiting.]

## Sources

[1] https://code.claude.com/docs/en/overview · [2] https://code.claude.com/docs/en/remote-control · [3] https://code.claude.com/docs/en/claude-code-on-the-web · [4] https://code.claude.com/docs/en/cloud-environments.md · [5] https://code.claude.com/docs/en/agent-view.md · [6] https://code.claude.com/docs/en/permission-modes.md · [7] https://code.claude.com/docs/en/analytics.md · [8] https://code.claude.com/docs/en/checkpointing.md · [9] https://code.claude.com/docs/en/desktop.md · [12] https://cursor.com/docs/cloud-agent · [14] Cursor Bugbot docs · [15] Cursor run modes docs · [16] Cursor docs index · [17] https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent · [18] https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/customize-the-agent-environment · [19] https://docs.github.com/en/copilot/concepts/agents/enterprise-management · [23] OpenAI Codex docs index · [25] OpenAI Codex approvals and security docs · [26] https://jules.google/docs/ · [27] https://jules.google/docs/environment/ · [30] https://docs.devin.ai/llms.txt · [31] https://docs.devin.ai/work-with-devin/computer-use · [33] https://docs.factory.ai/llms.txt · [34] Factory Missions docs · [38] https://kiro.dev/docs/specs/ · [41] https://github.com/github/spec-kit · [44] https://vibekanban.com/docs/llms.txt · [45] https://vibekanban.com/docs/reviewing-code.md · [46] https://vibekanban.com/docs/settings/projects-repositories.md · [47] https://vibekanban.com/docs/remote-access.md · [49] https://www.vibekanban.com/docs · [50] https://www.conductor.build/docs · [51] https://www.conductor.build/docs/concepts/workflow · [52] https://www.conductor.build/docs/reference/checks · [57] https://dora.dev/guides/dora-metrics/

The research agent reported that several of these docs now redirect to other hosts; the addresses above are the ones it started from or landed on.
