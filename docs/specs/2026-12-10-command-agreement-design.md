# Command agreement design (S2 follow-up)

Status: proposed on 2026-12-10, not approved. No code is written before the reviewer approves this spec and answers the open questions at its end.

The decision already taken (reviewer, 2026-12-10): the commands of `xdevAi.squad.services` (`start`, `ready`, `stop`, per repository) are agreed to by the person once per computer before xDev AI runs them, as the knowledge repository is. It answers the open question at the end of S2 in `docs/specs/2026-12-09-platform-gaps-design.md`. This spec holds the design, the options turned down, and the questions only the reviewer can answer.

Read from: `feat/run-services` (54a8978) for the services, `feat/plan-preflight` (76dac83) for the preflight, `origin/main` (4e88390) for `xdevAi.sdlc.repositoryVerifyCommands`. Neither branch is in `origin/main` yet; this work is built after both are. A statement marked **[Not verified]** was not read in this repository.

## Goal

A command that xDev AI runs by itself for a service runs only when a person at this computer has read its exact text and said yes. When the text changes, by a `git pull`, a merged commit or an MCP client, nothing of it runs until a person has read the new text.

## What happens today

| Part | Where | Behaviour |
| --- | --- | --- |
| Where the value comes from | `package.json`; `squadSetting()` and `services:` in `src/squad-view.ts` | `xdevAi.squad.services` has no `scope`. The host reads the effective value with `getConfiguration('xdevAi.squad').get()`, and never asks `inspect()` where it comes from. The README says it: "a trusted workspace's own settings file can supply them too". |
| What decides whether it runs | `startService`, `stopServices` in `src/squad-chat.ts`; `check` in `src/squad-view.ts` | Only `vscode.workspace.isTrusted`. Trust is given once for a folder, before later pulls. |
| When it runs | `src/squad-chat.ts` | `start` and `ready` run before the first worker of a run in a repository, after `setupTree`, for every step of a headless CLI worker (agent kind `claude`). They also run for the checks (`serviceForChecks`, from `verifyRun` and `verifyStage`). `stop` runs at Finish, Remove and clean-up. |
| Which `stop` runs | `stopServices` | The `stop` the setting holds when the service is stopped. `RunService` keeps `repo`, `started`, `ready`, `stopped`, `problem`, and no command text. A changed setting changes the `stop` of a service that is running. |
| Untrusted workspace | `startService`, `serviceForChecks` | No service command runs, the reason is said once, and the step or the checks go on without the service. A running service is left running. |
| Through MCP | `settings_set` in `src/mcp.ts`; `commandBlock` in `src/squad-services.ts` | `xdev_settings_set` writes the workspace settings when a folder is open. Its confirmation lists each command on one line, names the variables, and says "xDev AI runs these commands on this computer when a run starts." It refuses more than 60 lines or 2,500 characters of commands. |
| The two agreements that exist | `src/knowledge-command.ts`, `src/observe-command.ts` | Both keep what was agreed in `context.workspaceState`: per workspace, on this computer. Both keep the agreed values themselves, not a hash. Knowledge keeps the folder, `include` and `entry`; a setting that differs is state `changed`, the repository is not used, and one warning offers **Choose Knowledge Repository**. The agreement is a modal dialog in VS Code. `lockedSetting()` keeps `xdevAi.knowledge.*` and `xdevAi.observe.*` from MCP clients, so neither can be agreed to through MCP. |

So a change of the workspace settings file, arriving with a pull or a merged commit, changes what runs at the first step of the next run, and nobody is shown it. **[Not verified]** whether a worker's rules keep it from editing `.vscode/settings.json` in its worktree: a search of `src/squad-worker.ts`, `src/squad-chat.ts`, `src/squad-worktree.ts` and `src/squad-codex.ts` found no rule that names that file.

## Non-goals

- A sandbox for the commands. An agreed command runs with the person's rights, as today.
- What an agreed command does. `docker compose up -d db` and `npm test` run files of the repository, and a worker or a pull can change those files. The agreement covers the command line, not the files it starts.
- A person who agrees without reading.
- What the worker itself may run: `xdevAi.squad.workerAllowedCommands` and `xdevAi.squad.repositoryAllowedCommands` stay as they are.
- A change of Workspace Trust. An untrusted workspace runs nothing, as today.
- Sharing an agreement between computers or people. Team settings from the server are T3.

## Scope

Which settings get the agreement. "From a workspace file" was read in `package.json`; the last column is **[Inference]**, nobody measured it.

| Setting | `scope` | From a workspace file | xDev AI runs it | What an agreement costs the person |
| --- | --- | --- | --- | --- |
| `xdevAi.squad.services` | none | Yes | By itself, before the first step and for the checks | One question per workspace, then one when a command, a variable name or a value changes. A few times a year. |
| `xdevAi.squad.worktreeSetupCommands` | none | Yes | By itself, once per new worktree, before the service (`setupTree`) | The same. |
| `xdevAi.sdlc.verifyCommands` | none | Yes | On **Run Checks**, `xdev_squad_verify` (which a client calls by itself) and the Verify stage | The same, and more often while it is empty: the checks then come from the allowed commands that look like checks, so a new allowed command of that kind asks again. |
| `xdevAi.sdlc.repositoryVerifyCommands` (`origin/main`) | none | Yes | As the verify commands | One question per repository that has a list. |
| `xdevAi.squad.mcpServers` | `resource` | Yes, also per folder | Starts a program when a worker with a grant starts | One question per server. Without `command` or `url` the program comes from the project's `.mcp.json`, a repository file that is no setting, so the agreement would have to cover that file too. |
| `workerAllowedCommands`, `repositoryAllowedCommands` | none | Yes | Never by itself. A longer list lets a worker run more without a question. | A question each time a command is allowed, which is often in a project's first weeks. |

**Recommended: the four settings whose value is a command line xDev AI runs itself** (services, worktree set-up, verify, repository verify), with one store and one dialog, built in two pull requests: the services first, which is the decision taken, then the other three. Reason: the set-up commands take the same way as a service command (workspace file, first step, nobody asked) and run even earlier. An agreement for the services alone leaves that way open one setting further, and the person would believe it closed. One dialog for "the commands of this workspace" asks once, not once per setting.

**The alternative: `xdevAi.squad.services` only.** It is the smallest change and is exactly what was decided. The README then says that the other three settings are still read from the workspace file without a question.

Left out in both: `xdevAi.squad.mcpServers` gets a spec of its own, because of `.mcp.json`. The allowed-command lists are a non-goal.

The design below is written for the services. For the other three an entry is the list of one repository, and what is agreed is the commands that would run for it, whatever setting they come from.

## Design

### 1. What is agreed to

One entry of the setting, for one repository, by its key as `serviceEntry()` reads it (trimmed, no trailing `/`):

```ts
interface AgreedService {
  root: string;                 // the repository's folder on this computer
  start: string; ready?: string; stop?: string;   // as written in the setting, trimmed, before ${runId} is replaced
  env: Record<string, string>;  // variable name -> SHA-256 of its value
}
```

- The command texts are kept as text, as the knowledge agreement keeps `include`, so that a later question can show the old line next to the new one.
- The variable names are part of the agreement. A value is kept as a hash only: values are masked everywhere else (`maskValues`), and a changed value still asks again (open question 6).
- `readySeconds` is not part of it: it runs nothing.
- `root` is part of it, as it is for the knowledge repository: the same key on another folder asks again.

### 2. Where the agreement is kept

In `context.workspaceState`, under one key `xdevAi.commands.agreed`: an object from the setting's name to its agreed entries. This is the mechanism of the two existing agreements: per workspace, on this computer, never in a file of the repository, never sent anywhere. "Once per computer" therefore means once per workspace on each computer; a second workspace that holds the same repository asks once more.

### 3. A value from the person's own user settings

`inspect('services')` tells the sources apart, as `settingScope()` in `src/squad-view.ts` already does. When `workspaceValue` and `workspaceFolderValue` are both undefined, the whole value comes from the person's user settings, which a repository cannot write. It then stands without a question (open question 3). When any part comes from the workspace, every entry needs the agreement, also one the user settings hold: **[Not verified]** VS Code is said to merge object settings of both sources key by key, so a workspace file could change one field of a user entry.

### 4. When it is asked

A question never appears in the middle of a run.

1. **xDev AI: Review Service Commands** (`xdevAi.squad.reviewCommands`) shows the dialog of part 5 for every entry that is not agreed to. It is the only place in VS Code where the agreement is given.
2. When the window starts, and when the setting changes (`onDidChangeConfiguration`), an entry that needs an agreement gives one warning with the button **Review Service Commands**. It is said once for each state and again only after the entry was agreed to in between, as `warn()` in `src/knowledge-command.ts` does.
3. The preflight says it before a plan is approved (part 9).
4. Through MCP: part 8.

### 5. What the person sees

A modal dialog (`showWarningMessage`, as **Choose Knowledge Repository**), built by one function that the MCP confirmation also uses:

```
Let xDev AI run the service commands of this workspace?

They come from the workspace settings, which the repository can carry.

"services/api" start: "docker compose -p xdev-${runId} up -d db"
    was: "docker compose up -d db"
"services/api" ready: "docker compose -p xdev-${runId} exec -T db pg_isready"
"services/api" stop: "docker compose -p xdev-${runId} rm -sf db"
"services/api" env: DATABASE_URL (value changed)

xDev AI runs these commands on this computer when a run starts, and again without a question until they change.
                                                                                   [Agree]
```

- The lines come from `commandLines()` in `src/squad-services.ts`: every command whole, quoted, on one line; variable names, never values.
- The source line says "your user settings and the workspace settings" when both hold a value.
- A list that passes the limits of `commandBlock()` (60 lines, 2,500 characters), or a text of more than the 4,000 characters an MCP client is shown, is asked one repository at a time.
- **Agree** keeps the entries as shown. The audit log gets `commands_agree` with the setting, the repositories and the command lines.

### 6. Without an agreement

No command of an entry that is not agreed to runs: not `start`, not `ready`, not `stop`. Its variables are given to no worker (open question 2 holds the alternative).

- **A step** does not start. It fails before any worker starts, as a failing `start` does today, with: `The service commands of <repository> are not agreed to on this computer. Read them with “xDev AI: Review Service Commands”, then run the step again.` Nothing is spent.
- **The checks** of that repository give one failed check whose output is the same sentence, and none of its commands runs, as for a service that cannot start. A run cannot become `passed` without its service.
- **A service that is running** is left running, is not marked stopped, and the chat says so, as in an untrusted workspace. Finish and Remove are not held up. Its `stop` runs at the next of them after the person agreed.
- The untrusted workspace keeps today's behaviour.

### 7. After a change, and withdrawing

- A changed command, variable name, value or folder puts the entry in state `changed`. Part 6 applies until the person agrees again; the dialog shows the old line under each new one. A new entry asks for itself and leaves the agreed ones standing. A removed entry is forgotten.
- **xDev AI: Withdraw Agreement to Service Commands** (`xdevAi.squad.withdrawCommands`) clears the agreement of this workspace after one confirmation that names the runs whose service is running. The audit log gets `commands_withdraw`.

### 8. Leading through MCP

Squad is also led from a phone (Remote SDLC Review). `xdevAi.mcp.confirmIn` decides where a yes is given. It has `scope: machine`, and `lockedSetting()` keeps it from clients. Remote SDLC Review asks to set it to `client` (`src/remote-review.ts`).

- New tool `xdev_squad_agree_commands`, at Squad level `run`. It goes through `afterYes()` like every other change, and records nothing itself.
  - `confirmIn: vscode`: the modal dialog of part 5 opens in VS Code. A person on a phone cannot answer it; the finding and the refusal say that the answer is given at the computer.
  - `confirmIn: client`: the tool returns `needsConfirmation` with a `confirmId`, the title and the same detail, whole (part 5 keeps it under the 4,000 characters `defer()` shows a client). The agreement is recorded when `xdev_confirm` is called with `approve: true` within 10 minutes, or when the person answers the notice in VS Code. Before recording, the entries are compared again with what was shown; a difference refuses.
- **Why a client must not agree silently.** The client, or a worker it leads, can be what changed the commands: through `xdev_settings_set`, or through a commit that is merged. An agreement the same client can give itself decides nothing. `xdev_confirm` is one of the `approvalTools`, for which Remote SDLC Review adds an ask rule in a session that skips permission prompts. The limit that exists today stays and is named in the README: with `confirmIn: client`, "a client that skips its prompts can confirm for you" (the setting's own description).
- **`xdev_settings_set`.** Its confirmation already shows the same lines and the sentence that they run. Recommended (open question 5): a yes to it, for `xdevAi.squad.services`, is also the agreement for the entries it showed, and its detail gains one sentence: "Your yes is also this computer's agreement to run them." The person read the same text for the same purpose, and a second question for one text teaches people to click through. When the effective value differs from what was shown, nothing is recorded and part 4 asks.
- The values of variables are in no confirmation, finding or audit entry of this design.

### 9. The preflight (S3)

On `feat/plan-preflight`, `repoFacts()` fills `PreflightRepo.service` with the reason a service entry is not used, and `preflight()` reports it as `{ level: 'warn', code: 'service' }`. A `stop` finding refuses the approval of a plan (`approve()` in `src/squad-chat.ts`).

- New field `PreflightRepo.serviceAgreement?: 'needed' | 'changed'`, filled by `preflightFacts()` in `src/squad-view.ts`.
- New finding, with the existing code `service` (so the short name "Service" and **Check Setup** need no change) and level `stop`:
  - `needed`: `The service commands of <repository> are not agreed to on this computer, so no step can start there. Read and agree to them with “xDev AI: Review Service Commands”, or call xdev_squad_agree_commands.`
  - `changed`: `The service commands of <repository> changed since they were agreed to on this computer (<start, ready, stop, variables>). Read and agree to them with …`
- The finding holds no command text: the dialog is where the commands are read.
- The findings of a pending plan are worked out once per plan (`setups`). Agreeing and withdrawing drop them, so the plan card shows the new state.
- With the alternative of open question 2 the level is `warn` and the text says that the steps run without the service.

### Options turned down

| Option | Why not |
| --- | --- |
| `scope: machine` for the setting | A project could not share its service definition at all: every member would copy it by hand. |
| Workspace Trust alone | It is today's state: trust is given once for the folder and covers every later change of its settings. |
| Ask at every run | People stop reading a question that always comes, and a run led from a phone has nobody at VS Code. |
| A signed file in the repository | It needs a key per person and a place for the public keys. xDev AI has neither, and it would be a second mechanism. |
| `globalState`, keyed by the repository's path | A second mechanism next to the two that use `workspaceState`, and the value comes from the workspace's file, so the workspace is what was read. |
| Keep only a hash of the entry | The next question could not show what changed. |
| A modal dialog when the step starts | It appears in the middle of a run, behind a person who may be on a phone. |

## Files and symbols to change

| File | Change |
| --- | --- |
| `package.json` | Commands `xdevAi.squad.reviewCommands`, `xdevAi.squad.withdrawCommands`. The description of `xdevAi.squad.services` says that a value from the workspace runs nothing until a person agrees on each computer. |
| `src/command-agreement.ts` (new, no `vscode`) | `serviceTerms(entry, root)`, `agreementState(terms, agreed, fromWorkspace)` returning `own`, `agreed`, `needed` or `changed` with the changed parts, and `agreementText(entries)`. |
| `src/command-agreement-command.ts` (new) | `registerCommandAgreement(context, audit, changed)`: the store, the two commands, the warning, and `serviceAgreement(repo)`. Split as `knowledge.ts` and `knowledge-command.ts` are. |
| `src/squad-chat.ts` | `WorkerHost.services()` also returns the state per repository. `serviceFor`, `serviceEnv`, `startService`, `serviceForChecks`, `stopServices` follow part 6. A way to drop the kept findings of the pending plan. |
| `src/squad-view.ts` | `services:` of the host reads the state; `preflightFacts()` passes it. |
| `src/squad-preflight.ts` | `PreflightRepo.serviceAgreement` and the finding. |
| `src/mcp.ts` | `xdev_squad_agree_commands`; `settings_set` records the agreement and adds the sentence. |
| `src/extension.ts` | Calls `registerCommandAgreement` next to `registerKnowledge`. |
| `README.md`, `CHANGELOG.md` | Below. |

## Tests

| File | Asserts |
| --- | --- |
| `test/command-agreement.test.cjs` (new) | A value only from user settings is `own`. No record is `needed`. A changed `start`, `ready`, `stop`, variable name, value or folder is `changed` and names the part. `readySeconds` and the order of variables change nothing. A new entry leaves the others `agreed`. |
| `test/command-agreement-command.test.cjs` (new) | With a stand-in for `vscode`, as `test/knowledge-command.test.cjs`: the setting alone records nothing; the dialog holds every command line, the source and the old line; **Agree** keeps the entries in `workspaceState`; a change gives one warning and no second one; withdrawing clears the store and writes the audit entry. |
| `test/squad-claude-workers.test.cjs` | An entry that is not agreed to runs no command, the step fails before the worker with the sentence, and no variable reaches a worker. The checks give one failed check. A running service whose entry changed is left running, and its `stop` runs after the agreement. A user value runs as today. |
| `test/squad-preflight.test.cjs`, `test/squad-preflight-chat.test.cjs` | `needed` and `changed` are `stop` findings with code `service`; approval is refused and the plan stays pending; after the agreement the same plan is approved. |
| `test/mcp-squad.test.cjs` | `xdev_squad_agree_commands` records nothing by itself. With `confirmIn: client` it returns `needsConfirmation` with every command line, and records after `xdev_confirm`; `approve: false`, an expired id and a value that changed while it waited record nothing. `xdev_settings_set` of the services, confirmed, records the agreement; declined, it does not. |

**e2e, commands suite (`e2e/suite.cjs`).** The existing services step writes the setting to the user settings (`squadSettings` uses `ConfigurationTarget.Global`), so it stays as it is. A new step writes the same service to the workspace settings: the plan's preflight holds the `stop` finding and `xdev_squad_approve_plan` is refused; the command is run with the dialog answered by a stand-in; the plan is approved, the worker sees `E2E_SERVICE_URL`; then the `start` text is changed in the workspace settings and the next step fails with the sentence.

**README.** Under **Give the tests a service**: "When the workspace's settings file supplies the commands, xDev AI runs them only after you read them and agree on this computer (**xDev AI: Review Service Commands**). A changed command asks again. Commands in your own user settings run without a question."

**CHANGELOG**, under Unreleased, Changed: "**Service commands from a workspace file need your agreement.** `xdevAi.squad.services` from `.vscode/settings.json` or a workspace file runs nothing until you read the commands and agree, once per workspace on each computer, and again when they change. A plan for a repository whose commands are not agreed to is not approved; the setup check says so. Through MCP, `xdev_squad_agree_commands` asks for the same agreement."

## Migration

Nothing is rewritten and no state is converted. A person whose services are in their user settings sees no change. A person whose services come from a workspace file gets one warning when the window starts after the update, and the first plan is refused with the finding until they agree: the first run asks. A run that is active at the update follows part 6: its next step fails with the sentence, and a service it has running is stopped at the first Finish or Remove after the agreement.

## Acceptance checks

1. A service in the workspace settings, never agreed to: a step in that repository fails before a worker starts, and no `start`, `ready` or `stop` ran.
2. The same service in the user settings only runs as on `feat/run-services`, with no question.
3. **Review Service Commands** shows every command whole, the variable names, no value, and where the setting comes from.
4. After **Agree**, runs start the service without a question, also after VS Code restarts.
5. A change of one character of `start` in the workspace settings: one warning, the next step fails with the sentence, and the dialog shows the old line and the new one.
6. A changed value of a variable asks again, and the value is in no dialog, finding, chat entry or audit entry.
7. A plan for a repository whose entry is not agreed to has a `stop` finding with code `service` on the plan card and in the result of `xdev_squad_submit_plan`; `xdev_squad_approve_plan` is refused; **Check Setup** lists it.
8. With `confirmIn: client`, `xdev_squad_agree_commands` changes nothing until `xdev_confirm` with `approve: true`. With `confirmIn: vscode` no MCP call records an agreement.
9. A service that was running when its entry changed is left running, the chat says so, and Finish after the agreement runs its `stop` once.
10. Withdrawing puts every entry back to `needed`; the audit log holds `commands_agree` and `commands_withdraw`.
11. `npm test` and the e2e suites pass.

## Open questions

1. **Scope.** (a) `xdevAi.squad.services` only; (b) also worktree set-up, verify and repository verify commands, in a second pull request; (c) also the MCP servers of workers. Recommended: (b), with (c) as its own spec.
2. **Without an agreement.** (a) The step fails before the worker starts and the preflight finding is `stop`; (b) the step runs without the service with the reason said once, as in an untrusted workspace, and the finding is `warn`. Recommended: (a). A worker without its service is paid to write tests it cannot run, and a change in the middle of a run is the case this agreement exists for. (b) is what the two existing agreements and the untrusted workspace do.
3. **A value that is only in the person's user settings.** (a) It stands without a question; (b) it is asked once too. Recommended: (a). A repository cannot write that file, and with (b) the existing e2e step and every person who set it by hand are asked for a text they wrote.
4. **Agreeing through MCP.** (a) As `confirmIn` says: with `client`, `xdev_confirm` records it; (b) always in VS Code. Recommended: (a). With (b) a run led from a phone stops at every change until the person is back at the computer. With (a) the agreement is as strong as the client's own permission prompts.
5. **`xdev_settings_set`.** (a) A yes to its confirmation, which shows the commands, is also the agreement; (b) it only changes the setting, and the agreement is asked separately. Recommended: (a), with the added sentence.
6. **Values of variables.** (a) Names and a hash of each value: a changed value asks again and is not shown; (b) names only. Recommended: (a). A changed `DATABASE_URL` can point the tests at another database, and the person is told which variable changed and reads the value in the settings.

## Not verified

- How VS Code treats a setting without `scope`, and whether it merges an object setting of the user and the workspace key by key: from VS Code's documented behaviour, not run here. The repository shows only that the code writes such settings to the workspace target (`host.setting` in `src/mcp.ts`, `choose()` in `src/knowledge-command.ts`).
- Whether, in a workspace with several folders, a folder's own `.vscode/settings.json` can supply `xdevAi.squad.services`, or only the `.code-workspace` file can.
- That Claude Code asks on an explicit ask rule also in its bypass mode: stated by a comment in `src/remote-review.ts`, not run.
- Whether a worker can change `.vscode/settings.json` in its worktree (see "What happens today").
- Every figure in the cost column of the scope table.
- The branches were read, not built: no test or e2e suite was run for this spec.
