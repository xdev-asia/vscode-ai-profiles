# Command agreement design (S2 follow-up)

Status: proposed on 2026-12-10 and revised the same day after a review. Approved by the reviewer on 2026-12-11 with the recommended answer to each of the seven questions at its end (see **Decisions**). Built in two pull requests: the services first, then the worktree set-up, verify and repository verify commands.

The decision already taken (reviewer, 2026-12-10): the commands of `xdevAi.squad.services` (`start`, `ready`, `stop`, per repository) are agreed to by the person once per computer before xDev AI runs them, as the knowledge repository is. It answers the open question at the end of S2 in `docs/specs/2026-12-09-platform-gaps-design.md`. This spec holds the design, the options turned down, and the questions only the reviewer can answer.

Read from: `origin/main` (479eeab), which holds the services, and `feat/plan-preflight` (60704a8) for the preflight, which holds `origin/main` and is not merged. This work is built after the preflight is merged. A statement marked **[Not verified]** was not read in this repository.

## Goal

A command that xDev AI runs by itself for a service runs only after a person at this computer was shown its whole text and said yes. When the text changes, by a `git pull`, a merged commit or an MCP client, nothing of the new text runs until a person said yes to it.

The yes is given in VS Code. A person who set `xdevAi.mcp.confirmIn` to `client` can also give it through their AI client. That way is weaker: the person then reads what the client shows, and a client that does not ask can say yes for them (part 10, open question 4).

## What happens today

| Part | Where | Behaviour |
| --- | --- | --- |
| Where the value comes from | `package.json`; `squadSetting()` and `services:` in `src/squad-view.ts` | `xdevAi.squad.services` has no `scope`. The host reads the effective value with `getConfiguration('xdevAi.squad').get()` and never asks `inspect()` where it comes from. The README says: "a trusted workspace's own settings file can supply them too". |
| What decides whether it runs | `startService`, `stopServices` in `src/squad-chat.ts`; `check` in `src/squad-view.ts` | Only `vscode.workspace.isTrusted`. Trust is given once for a folder, before later pulls. |
| At every step | `startService` | It is called before the worker of every step of a headless CLI worker, after `setupTree`. The first time it runs `start`, then `ready` until it passes. For a service recorded as running it runs `ready` once, for up to `readySeconds` (at most 600), and when that fails it runs `stop` and `start` again. |
| For the checks | `serviceForChecks`, from `verifyRun` and `verifyStage` | The same `startService`; a service started for the checks is stopped after them. |
| Which `stop` runs | `stopServices` | The `stop` the setting holds when the service is stopped. `RunService` keeps `repo`, `started`, `ready`, `stopped`, `problem`, and no command text, so a changed setting changes the `stop` of a running service. |
| How often the setting is read | `serviceFor` | At each call: once in `startService`, and three times for one service in `stopServices`. |
| Untrusted workspace | `startService`, `stopServices` | No service command runs, the reason is said once, and the step or the checks go on without the service. A running service is left running. |
| Remove and clean-up | `removeRun`, `disposeRun` | They call `stopServices` and then delete the run with its `RunService` entries. A service that was left running has no record afterwards. |
| Through MCP | `settings_set` in `src/mcp.ts`; `commandLines`, `quoted`, `commandBlock` in `src/squad-services.ts` | `xdev_settings_set` writes the workspace settings when a folder is open. Its confirmation puts each command on one line through `quoted()`, which cuts a line at 200 characters, names the variables, and says "xDev AI runs these commands on this computer when a run starts." It refuses more than 60 lines or 2,500 characters. `readService()` refuses a command of more than 160 characters, so a command that can run is shown whole today; a longer one in the setting is shown cut. |
| The two agreements that exist | `src/knowledge-command.ts`, `src/observe-command.ts` | Both keep what was agreed in `context.workspaceState`: per workspace, on this computer, as the values themselves, not a hash. Knowledge keeps the folder, `include` and `entry`; a setting that differs is state `changed`, the repository is not used, and one warning offers **Choose Knowledge Repository**. The yes is a modal dialog in VS Code. `lockedSetting()` keeps `xdevAi.knowledge.*` and `xdevAi.observe.*` from MCP clients altogether. |

So a change of the workspace settings file, arriving with a pull or a merged commit, changes what runs at the next step, and nobody is shown it. The host reads the settings of the window, never a file in a worktree: a worker's change to a settings file reaches the workspace only when it is merged, and then meets this agreement.

## Non-goals

- A sandbox for the commands. An agreed command runs with the person's rights, as today.
- What an agreed command does. `docker compose up -d db` and `npm test` run files of the repository, and a worker or a pull can change those files. The agreement covers the command line, not the files it starts.
- A person who agrees without reading.
- What the worker itself may run: `xdevAi.squad.workerAllowedCommands` and `xdevAi.squad.repositoryAllowedCommands` stay as they are.
- Workspace Trust. An untrusted workspace runs nothing and leaves a running service running, also at Remove, as today.
- Sharing an agreement between computers or people. Team settings from the server are T3.

## Scope

Which settings get the agreement. "From a workspace file" was read in `package.json`; the last column is **[Inference]**, nobody measured it.

| Setting | `scope` | From a workspace file | xDev AI runs it | What an agreement costs the person |
| --- | --- | --- | --- | --- |
| `xdevAi.squad.services` | none | Yes | By itself, at every step and for the checks | One question per repository, then one when a command, a variable name or a value changes. A few times a year. |
| `xdevAi.squad.worktreeSetupCommands` | none | Yes | By itself, once per new worktree, before the service (`setupTree`) | The same. |
| `xdevAi.sdlc.verifyCommands` | none | Yes | On **Run Checks**, `xdev_squad_verify` (which a client calls by itself) and the Verify stage | The same, and more often while it is empty: the checks then come from the allowed commands that look like checks, so a new allowed command of that kind asks again. |
| `xdevAi.sdlc.repositoryVerifyCommands` | none | Yes | As the verify commands | One question per repository that has a list. |
| `xdevAi.squad.mcpServers` | `resource` | Yes, also per folder | Starts a program when a worker with a grant starts | One question per server. Without `command` or `url` the program comes from the project's `.mcp.json`, a repository file that is no setting, so the agreement would have to cover that file too. |
| `workerAllowedCommands`, `repositoryAllowedCommands` | none | Yes | Never by itself. A longer list lets a worker run more without a question. | A question each time a command is allowed, which is often in a project's first weeks. |

**Recommended: the four settings whose value is a command line xDev AI runs itself** (services, worktree set-up, verify, repository verify), with one store and one dialog, built in two pull requests: the services first, which is the decision taken, then the other three. Reason: the set-up commands take the same way as a service command (workspace file, first step, nobody asked) and run even earlier. An agreement for the services alone leaves that way open one setting further, and the person would believe it closed.

**The alternative: `xdevAi.squad.services` only.** It is the smallest change and exactly what was decided. The README then says that the other three settings are still read from the workspace file without a question.

Left out in both: `xdevAi.squad.mcpServers` gets a spec of its own, because of `.mcp.json`. The design below is written for the services. For the other three an entry is the list of one repository, and what is agreed is the commands that would run for it, whatever setting they come from.

## Design

### 1. What is agreed to

```ts
interface AgreedService {
  root: string;                                   // the repository's folder on this computer
  start: string; ready?: string; stop?: string;   // as written in the setting, trimmed, before ${runId} is replaced
  env: Record<string, string>;                    // variable name -> keyed hash of its value
}
```

- **Keys.** The store is keyed by the repository as the run knows it (`repo`, the `target` of its worktree; `.` for the first folder). What is compared is the entry `serviceEntry(setting, repo)` resolves for it, under whatever key it is written.
- **A refused entry.** An entry `readService()` refuses (`problem`) runs nothing, as today, and has no agreement state: it is in no dialog and cannot be agreed to. Its reason and its `warn` finding stay as they are.
- **Commands** are kept as text, as the knowledge agreement keeps `include`, so that the next question can show the old line under the new one.
- **Variables.** The names are part of the agreement. A value is kept as HMAC-SHA-256 with a random 32-byte key that xDev AI makes once and keeps in `context.secrets`, where it keeps its tokens. A plain hash, or a salt beside the hash, would let a short value be guessed by whoever reads the store. A lost key makes every value look changed, and the person is asked again.
- **`readySeconds` is left out.** It changes only a time limit, which `readService()` holds between 1 and 600 seconds, and adds no text that runs. The cost: a workspace file can make each step wait up to 600 seconds for an agreed `ready`.
- **`root`** is compared as a resolved path, on Windows without regard to case, the drive letter included (as `same()` in `src/knowledge-command.ts`). The same entry on another folder asks again.

### 2. Where the agreement is kept

In `context.workspaceState`, under one key `xdevAi.commands.agreed`: per setting, per repository, the terms of part 1. It is the mechanism of the two existing agreements: on this computer, in no file of the repository, sent nowhere. It gives "once per workspace on this computer", which is not the "once per computer" of the decision: the same folder opened alone and through a workspace file asks twice (open question 7).

### 3. A person's own entry

Decided per entry, not for the whole setting. An entry is the person's own when no workspace-level value holds a key that resolves to its repository: `serviceEntry(inspect().workspaceValue, repo)` and `serviceEntry(inspect().workspaceFolderValue, repo)` both find nothing. A repository cannot write the user settings, so an own entry stands without a question (open question 3). A repository that both sources name is treated as from the workspace and needs the agreement. So one team entry does not make the person's own entries ask.

**[Not verified]** how VS Code joins an object setting of the user and the workspace. The rule is safe either way. If keys are joined, an own entry's content comes from the user settings alone. If the workspace value replaces the user value, an entry the workspace does not name does not exist and nothing runs.

### 4. One read

For one action (the start of a step, the checks of one repository, one stop) the setting is read once. The state and the commands that run come from that one entry value: `serviceFor()` returns the entry together with its state, and no caller reads the setting again for the same action. Otherwise a value could change between the comparison and the run.

### 5. When it is asked

A question never appears in the middle of a run.

1. **xDev AI: Review Service Commands** (`xdevAi.squad.reviewCommands`) shows the dialog of part 6, one repository after the other, for every entry that is `needed` or `changed`.
2. When the window starts and when the setting changes, such an entry gives one warning with the button **Review Service Commands**: once for each state, and again only after the entry was agreed to in between, as `warn()` in `src/knowledge-command.ts` does.
3. The preflight says it before a plan is approved (part 11). Through MCP: part 10.

### 6. What the person sees

A modal dialog (`showWarningMessage`, as **Choose Knowledge Repository**), one per repository:

```
Let xDev AI run the service commands of “services/api”?

They come from the workspace settings, which the repository can carry.

start:  docker compose -p xdev-${runId} up -d db
  was:  docker compose up -d db
ready:  docker compose -p xdev-${runId} exec -T db pg_isready
stop:   docker compose -p xdev-${runId} rm -sf db
env:    DATABASE_URL (value changed), REDIS_URL

xDev AI runs these commands on this computer at each step of a run and for its checks,
and again without a question until they change.                              [Agree]
```

- The text comes from a new `agreementText()`, not from `commandLines()`: each command on its own lines, whole, never cut. What is shown is exactly what is kept.
- **Where the whole text does not fit, there is no yes.** An entry whose text is longer than what the place of the yes shows (4,000 characters of detail for an MCP client; 2,500 characters or a line cut by `quoted()` in `xdev_settings_set`) cannot be agreed to there. It is agreed to in VS Code, and the refusal says so. The rule does not lean on the 160-character limit of `readService()`.
- Variable names are shown, values never. **Agree** keeps the entry as shown; closing the dialog keeps nothing. The audit log gets `commands_agree` with the repository and the command texts.

### 7. Without an agreement

No command text that was not agreed to runs. For an entry that is `needed` or `changed` that means: no `start`, no `ready` (the per-step check of a running service included), and no `stop` from the setting. Its variables are given to no worker (open question 2 holds the alternative).

- **A step** fails before any worker starts, as a failing `start` does today: `The service commands of <repository> are not agreed to on this computer. Read them with “xDev AI: Review Service Commands”, then run the step again.` Nothing is spent.
- **The checks** of that repository run no command and give one failed check: `command` is the entry's name, `xdevAi.squad.services["<key>"]`, since no command ran; `ok` false, `code` null, `ms` 0; `output` is the sentence. `xdev_squad_verify` returns it, and the run cannot become `passed`.

### 8. The `stop` of a running service

- **The record keeps the agreed `stop`.** When a service starts, `RunService` keeps the `stop` text of the entry it was started from, which was agreed to or the person's own then, with `${runId}` replaced (empty when the entry has none). That text is the `stop` of that service until it is stopped; the setting is not read for it again. A changed setting cannot change the `stop` of a running service, and the kept `stop` still runs for the service it started when the entry has changed since or the agreement was withdrawn: the person agreed to it for that service.
- The kept `stop` gets the service's variables only while the entry is still as agreed. Their values are not kept on the run, so otherwise it runs without them and the chat says so.
- **No `stop` that may run.** A service that is running, whose record keeps no `stop` (it was started by a version before this one) and whose entry is `needed` or `changed`, cannot be stopped by xDev AI.
  - **Finish** finishes the run. The service stays up, its record stays "running", and the chat and `services[].problem` say so. Its `stop` runs when the run is removed or cleaned up after the agreement.
  - **Remove**, and **Clean up** at the person's request, are refused: `The service of <repository> is still running and its commands are not agreed to on this computer, so xDev AI cannot stop it. Agree with “xDev AI: Review Service Commands” and remove the run again, or choose “Remove and leave the service running”.`
  - **Remove and leave the service running** is an explicit second choice: a second button in VS Code, and `leaveServices: true` on `xdev_squad_remove_run`, whose confirmation names the service. The choice is written to the chat and to the audit log.
  - Clean-up that nobody asked for (`pruneRuns`, making room for a new run) leaves such a run in place and never chooses for the person.

### 9. After a change, and withdrawing

- A changed command, variable name, value or folder puts the entry in state `changed`, and part 7 applies until the person agrees again. A new entry asks for itself and leaves the others standing. An entry that moves from the user settings to the workspace file asks once, also with the same text. A removed entry is forgotten.
- **xDev AI: Withdraw Agreement to Service Commands** (`xdevAi.squad.withdrawCommands`) clears the agreement of this workspace after one confirmation, which names the running services and says that their kept `stop` still runs. The audit log gets `commands_withdraw`.

### 10. Leading through MCP

Squad is also led from a phone (Remote SDLC Review). `xdevAi.mcp.confirmIn` decides where a yes is given; it has `scope: machine`, `lockedSetting()` keeps it from clients, and Remote SDLC Review asks to set it to `client` (`src/remote-review.ts`).

- New tool `xdev_squad_agree_commands`, at Squad level `run`. It goes through `afterYes()` and records nothing itself.
  - `confirmIn: vscode`: the dialog of part 6 opens in VS Code. No MCP call records an agreement before a yes given there.
  - `confirmIn: client`: the tool returns `needsConfirmation` with the same text, whole, or refuses the entry when it does not fit (part 6). The agreement is recorded when `xdev_confirm` is called with `approve: true` within 10 minutes, or when the person answers the notice in VS Code. Before recording, the entry is read once more and compared with what was shown; a difference refuses.
- **How strong this is.** With `confirmIn: client`, what the person reads is what the client shows them, and a client that does not ask its person can agree for them (the setting's own description: "a client that skips its prompts can confirm for you"). The client's permission prompt for `xdev_confirm` shows an id, not the commands. This is weaker than the two existing agreements, which no client can give. It also matters because the client, or a worker it leads, can be what changed the commands, through `xdev_settings_set` or a merged commit.
- **Why it is offered anyway.** A run led from a phone would otherwise stop at the first change of a command until the person is back at the computer. In `client` mode the same client already merges, pushes, deploys and changes settings on the same kind of yes. Remote SDLC Review adds an ask rule for `xdev_confirm` in a session that skips permission prompts. Open question 4 is whether that is enough.
- **`xdev_settings_set`** (open question 5). Recommended: a yes to it, for `xdevAi.squad.services`, is also the agreement for the entries it showed. Then the button reads **Change Setting and Agree**, and the sentence "Your yes is also this computer's agreement to run them." stands inside the command block, before the From and To JSON, which is the part a client's cut removes. Nothing is recorded when a line was cut, when the block is over its limits, or when the effective entry differs from what was shown; part 5 then asks.
- No value of a variable is in any confirmation, finding or audit entry of this design.

### 11. The preflight (S3)

On `feat/plan-preflight`, `repoFacts()` fills `PreflightRepo.service` with the reason a refused entry is not used, and `preflight()` reports it as `{ level: 'warn', code: 'service' }`. A `stop` finding refuses the approval of a plan (`approve()` in `src/squad-chat.ts`).

- New field `PreflightRepo.serviceAgreement?: 'needed' | 'changed'`, filled by `preflightFacts()` in `src/squad-view.ts`. A refused entry has none.
- New finding with the existing code `service` (the short name "Service" and **Check Setup** need no change) and level `stop`:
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
| Keep only a hash of the entry | The next question could not show what changed. |
| Reuse `commandLines()` for the dialog | `quoted()` cuts a line at 200 characters, so a person could agree to a tail they never saw. |
| A modal dialog when the step starts | It appears in the middle of a run, behind a person who may be on a phone. |
| Read `stop` from the setting when stopping | A changed setting would choose the `stop` of a service that an earlier text started. |

## Files and symbols to change

| File | Change |
| --- | --- |
| `package.json` | Commands `xdevAi.squad.reviewCommands`, `xdevAi.squad.withdrawCommands`. The description of `xdevAi.squad.services` says that an entry from the workspace runs nothing until a person agrees on this computer. |
| `src/command-agreement.ts` (new, no `vscode`) | `serviceTerms(entry, root, key)`, `ownEntry(inspected, repo)`, `agreementState(terms, agreed, own)` returning `own`, `agreed`, `needed` or `changed` with the changed parts, `agreementText(repo, terms, agreed)`. |
| `src/command-agreement-command.ts` (new) | `registerCommandAgreement(context, audit, changed)`: the store, the hash key in `context.secrets`, the two commands, the warning. Split as `knowledge.ts` and `knowledge-command.ts` are. |
| `src/squad-chat.ts` | `WorkerHost.services()` returns each entry with its state, from one read. `RunService.stop`. `serviceFor`, `serviceEnv`, `startService`, `serviceForChecks`, `stopServices` follow parts 4, 7 and 8. `removeRun`, `cleanRun`, `disposeRun` follow part 8. A way to drop the kept findings of the pending plan. |
| `src/squad-view.ts` | `services:` of the host uses `inspect()`; the second button of Remove; `preflightFacts()` passes the state. |
| `src/squad-preflight.ts` | `PreflightRepo.serviceAgreement` and the finding. |
| `src/mcp.ts` | `xdev_squad_agree_commands`; `leaveServices` on `xdev_squad_remove_run`; `settings_set` records the agreement, with the button and the sentence. |
| `src/extension.ts` | Calls `registerCommandAgreement` next to `registerKnowledge`. |
| `README.md`, `CHANGELOG.md` | Below. |

## Tests

| File | Asserts |
| --- | --- |
| `test/command-agreement.test.cjs` (new) | An entry no workspace value names is `own`, also next to a team entry; a repository in both sources is not. No record is `needed`. A changed `start`, `ready`, `stop`, variable name, value or folder is `changed` and names the part. `readySeconds`, the order of variables and the case of a Windows drive letter change nothing. A refused entry has no state. `agreementText()` holds a 160-character command whole and cuts nothing. |
| `test/command-agreement-command.test.cjs` (new) | With a stand-in for `vscode`, as `test/knowledge-command.test.cjs`: the setting alone records nothing; one dialog per repository with every command whole, the source and the old line; **Agree** keeps the entry, closing keeps nothing; a second repository is not agreed to by the first; a change gives one warning and no second one; withdrawing clears the store and writes the audit entry; a value is stored only as a keyed hash. |
| `test/squad-claude-workers.test.cjs` | An entry that is not agreed to runs no command, the step fails before the worker with the sentence, and no variable reaches a worker. A service recorded as running whose entry changed gets no `ready` at the next step. The checks give the one failed check of part 7. The kept `stop` runs after the setting's `stop` changed, and not the new one. A record without a kept `stop`: Finish leaves the service running and recorded, Remove is refused, Remove with the explicit choice removes the run and writes the chat entry. One read: a host whose `services()` answers differently at a second call is called once per action, and what runs is what the state was worked out for. An own entry runs as today. |
| `test/squad-preflight.test.cjs`, `test/squad-preflight-chat.test.cjs` | `needed` and `changed` are `stop` findings with code `service`, and `changed` names the parts; a refused entry gives only today's `warn`; approval is refused and the plan stays pending; after the agreement the same plan is approved. |
| `test/mcp-squad.test.cjs` | `xdev_squad_agree_commands` records nothing by itself. With `confirmIn: client` it returns `needsConfirmation` with every command whole and records after `xdev_confirm`; `approve: false`, an expired id, a text over 4,000 characters and a value that changed while it waited record nothing. With `confirmIn: vscode` nothing is recorded before the dialog's yes. `xdev_settings_set` of the services, confirmed, records the agreement, with the sentence before the JSON; declined, or with a 300-character `start`, it records none. `xdev_squad_verify` returns the failed check. `xdev_squad_remove_run` is refused, and goes on with `leaveServices: true`. |

**e2e, commands suite (`e2e/suite.cjs`).** The existing services step writes the setting to the user settings (`squadSettings` uses `ConfigurationTarget.Global`), so it stays as it is. A new step writes the same service to the workspace settings. It puts its own stand-in in place of `showWarningMessage` for its duration, as the knowledge step does: the stand-in returns the button named `Agree` only for a dialog whose title is the agreement's and whose detail holds the `start` line it wrote, and fails the step for any other dialog, so no first button is pressed by accident. The step asserts: the plan's preflight holds the `stop` finding and `xdev_squad_approve_plan` is refused; the command run with the dialog closed records nothing; run again with `Agree`, the plan is approved and the worker sees `E2E_SERVICE_URL`; the `start` text is changed in the workspace settings and the next step fails with the sentence. In `finally` it removes the workspace-level value (`update('services', undefined, ConfigurationTarget.Workspace)`), runs the withdraw command, and puts `showWarningMessage` back.

**README.** Under **Give the tests a service**: "When the workspace's settings file supplies the commands of a repository, xDev AI runs them only after you read them and agree on this computer (**xDev AI: Review Service Commands**). A changed command asks again. A service that is running is stopped with the `stop` you agreed to when it started. An entry in your own user settings runs without a question. With `xdevAi.mcp.confirmIn` set to `client` you can agree through your AI client; you then read what the client shows you."

**CHANGELOG**, under Unreleased, Changed: "**Service commands from a workspace file need your agreement.** An entry of `xdevAi.squad.services` from `.vscode/settings.json` or a workspace file runs nothing until you read its commands and agree on this computer, and again when they change. A plan for a repository whose commands are not agreed to is not approved; the setup check says so. A running service is stopped with the `stop` that was agreed when it started. Through MCP, `xdev_squad_agree_commands` asks for the same agreement."

## Migration

Nothing is rewritten and no state is converted. A person whose entries are in their user settings sees no change. A person whose entries come from a workspace file gets one warning when the window starts after the update, and the first plan is refused with the finding until they agree: the first run asks. A service that an earlier version started has no kept `stop`: until the person agrees it follows "No `stop` that may run" in part 8, and after the agreement the entry's `stop` runs.

## Acceptance checks

1. An entry in the workspace settings, never agreed to: a step in that repository fails before a worker starts, and no `start`, `ready` or `stop` ran.
2. The same entry in the user settings only runs as on `origin/main`, with no question, also when the workspace settings hold an entry for another repository.
3. The dialog shows every command of one repository whole, the variable names, no value, and where the entry comes from. After **Agree**, runs start the service without a question, also after VS Code restarts.
4. A `start` of 300 characters: no dialog and no confirmation records an agreement for a text it cut; `xdev_settings_set` may change the setting and records no agreement; nothing of the entry runs.
5. Two repositories with an entry each: agreeing to the first leaves the second `needed`, and a change of the second leaves the first agreed.
6. An entry moved from the user settings to the workspace file with the same text asks once, and not again.
7. A change of one character of `start` in the workspace settings: one warning, the next step fails with the sentence, and the dialog shows the old line and the new one.
8. A service recorded as running whose entry changed: the next step runs no `ready`, and fails with the sentence.
9. A changed value of a variable asks again, and the value is in no dialog, finding, chat entry, audit entry or stored state.
10. `xdev_squad_verify` of a run whose entry is not agreed to runs no command of that repository and returns one failed check that names the entry; the run is not `passed`.
11. A plan for a repository whose entry is `needed` or `changed` has a `stop` finding with code `service` on the plan card and in the result of `xdev_squad_submit_plan`; the `changed` one names what changed; `xdev_squad_approve_plan` is refused; **Check Setup** lists it.
12. With `confirmIn: client`, `xdev_squad_agree_commands` changes nothing until `xdev_confirm` with `approve: true`. With `confirmIn: vscode`, no MCP call records an agreement before a yes given in VS Code.
13. `xdev_settings_set` of the services, confirmed, records the agreement for what it showed; the button and the sentence say so before the JSON.
14. A service started under an agreement, then a changed `stop` in the setting: Finish runs the kept `stop` once and never the new text.
15. A running service with no kept `stop` and no agreement: Finish finishes the run and the record keeps the service as running; Remove is refused with the sentence that names the repository; **Remove and leave the service running** removes the run and is in the chat and the audit log; Remove after the agreement runs `stop` once.
16. For one step, the setting is read once, and the commands that run are those of the entry that was compared.
17. Migration: after the update, a person with an entry from a workspace file is asked at the first run; a person with the same entry in the user settings is not.
18. Withdrawing puts every entry back to `needed`; the audit log holds `commands_agree` and `commands_withdraw`.
19. `npm test` and the e2e suites pass.

## Decisions

The reviewer answered every question on 2026-12-11 with the recommended answer: 1 (b), 2 (a), 3 (a), 4 (a), 5 (a), 6 (a), 7 (a). The design above is written for those answers. The questions stay below as they were asked.

1. **Scope.** (a) `xdevAi.squad.services` only; (b) also worktree set-up, verify and repository verify commands, in a second pull request; (c) also the MCP servers of workers. Recommended: (b), with (c) as its own spec.
2. **Without an agreement.** (a) The step fails before the worker starts and the preflight finding is `stop`; (b) the step runs without the service with the reason said once, as in an untrusted workspace, and the finding is `warn`. Recommended: (a). A worker without its service is paid to write tests it cannot run, and a change in the middle of a run is the case this agreement exists for. (b) is what the two existing agreements and the untrusted workspace do.
3. **An entry that is only in the person's user settings.** (a) It stands without a question; (b) it is asked once too. Recommended: (a). A repository cannot write that file, and with (b) the existing e2e step and every person who set it by hand are asked for a text they wrote.
4. **May the agreement be given through an MCP client?** (a) As `confirmIn` says: with `client`, `xdev_confirm` records it. The person reads what the client shows, and a client that does not ask can agree for them. (b) Always in VS Code, as the knowledge repository and the operations web, which no client can agree to. A run led from a phone then stops at the first change of a command until the person is at the computer; with answer (a) to question 2 no plan for that repository is approved until then. Recommended: (a), stated as the weaker one. In `client` mode the same client already merges, pushes, deploys and changes settings on the same kind of yes, and a worker it leads writes the code that an agreed `npm test` runs; (b) would make this one agreement stronger than those and stop phone-led work a few times a year. (b) is the reading closest to the words "as the knowledge repository is", and is right if this agreement is to hold against the person's own client.
5. **`xdev_settings_set`.** (a) A yes to its confirmation, which shows the commands whole, is also the agreement, with the button and the sentence of part 10; (b) it only changes the setting, and the agreement is asked separately. Recommended: (a): a second question for one text teaches people to click through. With answer (b) to question 4, (a) holds only for a yes given in VS Code.
6. **Values of variables.** (a) Names and a keyed hash of each value: a changed value asks again and is not shown; (b) names only. Recommended: (a). A changed `DATABASE_URL` can point the tests at another database; the person is told which variable changed and reads the value in the settings.
7. **Once per computer, or once per workspace on this computer?** (a) `workspaceState`, as the two existing agreements: the same folder opened in another workspace asks again. (b) `globalState`, keyed by the repository's folder path: once per computer and folder, in every workspace that holds it. Recommended: (a). It is the mechanism that exists, withdrawing clears one known place, and the cost is one more question for each other way the folder is opened. (b) is the literal reading of the decision and is as safe, because the folder is part of what is agreed; it needs the key never to be synced between computers **[Not verified]**.

## As built

The first pull request (`feat/command-agreement-services`) builds parts 1 to 11 for `xdevAi.squad.services`. Where the code differs from the text above, or the text was silent, this is what was done.

The branch is merged with the S5 split, so the code is not where the table **Files and symbols to change** puts it:

- The service functions (`serviceFor`, `startService`, `serviceForChecks`, `stopServices`) and the step are in `src/squad-run.ts`.
- `forgetSetup()`, and the check of approving that a run can make room, are in `src/squad-plan.ts`; the same check of combining is in `src/squad-merge.ts`.
- `RunService`, `ServicesConfig` and `WorkerHost` are in `src/squad-types.ts`.
- `removeRun`, `cleanRun`, `disposeRun` and `servicesThatCannotStop` stay in `src/squad-chat.ts`.
- The host's `services:` is in `src/squad-host.ts`, `preflightFacts()` in `src/squad-settings.ts`, and the Remove dialog in `src/squad-messages.ts`.
- In MCP, `xdev_settings_set` is in `src/mcp-accounts.ts`. `xdev_squad_remove_run`, `xdev_squad_agree_commands` and `xdev_squad_withdraw_commands` are in `src/mcp-squad-run.ts`, and `xdev_squad_service_commands` is in `src/mcp-squad.ts`.

**Differences**

- `registerCommandAgreement(context, squad, audit, changed)` also takes the Squad chat, as `registerKnowledge` does. It sets `squad.commandAgreement`, which the MCP tools use; it lists the running services for the withdraw question, those without a kept `stop` apart (after withdrawing, nothing may stop them); and it calls `squad.forgetSetup()` (`src/squad-plan.ts`), the new way to drop the kept findings of the pending plan.
- `WorkerHost.services()` (`src/squad-types.ts`) may return a promise, because the key of the hashes is read from `context.secrets`. Its answer, `ServicesConfig`, holds `agreement(repo)` next to `trusted` and `setting`, from the same read. A host without `agreement` (the tests, an older host) has only the person's own entries. A host with it that gives no state for an entry that `readService()` accepts is treated as `needed`, so a gap between the two readers runs nothing.
- `serviceEnv()` is gone. `startService()` (`src/squad-run.ts`) returns the variables of the read whose commands it ran, and the step and the checks use those.
- `PreflightRepo` has `serviceChanged` as well as `serviceAgreement`, so that the finding can name the parts. `preflightFacts()` (`src/squad-settings.ts`) fills both with `agreementFacts()` from one `serviceCommands()` read. The `services:` of the host (`squadHost()` in `src/squad-host.ts`) is `serviceCommands`, in `src/command-agreement-command.ts`, where `inspect()` is used.
- The store is keyed per setting and per repository: `xdevAi.commands.agreed` holds `{ "xdevAi.squad.services": { "<repository>": { root, start, ready?, stop?, env: { NAME: hash } } } }`. The second pull request can add its settings next to it without migrating. The commands are kept as written, with `${runId}`, trimmed. `readySeconds` is not part of the terms.
- The dialog has a `folder:` line, because the folder is part of what is agreed (part 1).

**Choices where the text is silent**

- **The key.** The hash key is 32 random bytes in `context.secrets` under `xdevAi.commands.hashKey`. It is made only when the setting has an entry. A read waits for the key first, then reads the setting, its workspace levels, the store and the folders with no wait between them, so they are of one moment: a setting read before the wait and its levels after it could make an entry that left the workspace file meanwhile look like the person's own. It is read back after it is stored, so two windows that start together use one key. A key that cannot be read is replaced by one for the window only, so every value looks changed and the person is asked again.
- **Asking.** There is one modal dialog per repository, with the button **Agree**. Closing one keeps nothing for it and goes on to the next.
- **The warning.** It is a notice with the button **Review Service Commands**. It is said once per state of each entry: when the window starts, after a change of the setting, and when trust is granted. An untrusted workspace says nothing.
- **A removed entry.** Its agreement is deleted from the store when the warning is worked out (part 9: "A removed entry is forgotten"). A change of the setting also drops the kept findings of the pending plan.
- **Repositories.** `src/command-agreement-command.ts` finds the repositories of the workspace with `workspaceRepositories()` and git, as the Squad view does, without importing the view.
- **The kept `stop`.** `RunService.stop` keeps the text with `${runId}` replaced, or `''` when the entry has none. When the entry is not as agreed, the kept `stop` runs without the variables, and the chat entry adds: "It ran without the service's variables: its commands changed since they were agreed to on this computer."
- **The variables of the kept `stop`.** `RunService.variables` keeps a fingerprint of the variables of the entry the service was started from: `variablesFingerprint()`, a hash of their names and the keyed hashes of their values, with no value in it. `ServicesConfig.variables(repo)` gives the fingerprint of the entry in effect, from the same read. The kept `stop` gets the variables of the entry in effect only while that entry may run and its fingerprint is the kept one: an earlier entry's `stop` with a later entry's values is a pair nobody agreed to. Otherwise it runs without them, and the chat entry adds: "It ran without the service's variables: they changed since the service was started." A host without `variables` (the tests, an older host) keeps none and gives the variables as before.
- **A service with no `stop` that may run.**
  - Finish keeps its record running, and `services[].problem` and the chat say: "The service of <repository> was left running: it was started before xDev AI kept the stop command of a service …".
  - `SquadChat.servicesThatCannotStop(id)` is public. The Remove dialog (`src/squad-messages.ts`) and `xdev_squad_remove_run` (`src/mcp-squad-run.ts`) ask it before the confirmation.
  - `removeRun(id, { leaveServices: [repositories] })` stops the other services of the run and not the ones named. The names are those the question showed: a service that cannot be stopped by the time of the yes and was not named refuses the removal with the sentence above. It writes a chat entry ("As you chose, the service of … was left running …") and the audit entry `services_left_running` with the run and the repositories.
  - `cleanRun()` is refused with the same sentence. `disposeRun()` leaves the run in place.
  - Such a run never makes room for a new one. Approving a plan whose room it would make is refused with `noRoomText()` (it names the run and the repository, and how to agree or remove the run leaving the service running), and the plan stays pending. Combining takes the next run that may be removed, or is refused the same way. A run that could make room when the action was checked and could not by its clean-up (the agreement was withdrawn in between, or the run is in use) stops the action before anything is made: the plan is pending again, or nothing is combined.
  - The write that adds the new run cuts a run from the list only when its work is merged or pushed and no service of it is running (`keptRuns()` in `src/squad-types.ts`). The check of room reads the runs before the action claims the work, so another window may have added runs in between. Cutting a run stops nothing and removes no worktree, so any other run stays, and the list is longer than `runLimit` until the next approval makes room. This is stricter than leaving out the runs of `servicesThatCannotStop()`: a cut run's `stop` never runs, whatever the agreement, and the write cannot wait for a read of the setting.
  - The storage report (**Check storage**, `xdev_squad_storage`) does not offer such a run: it is not `disposable`, `canClean` is false, and `reason` holds the sentence above. **Clean up…** and `xdev_squad_clean_storage` without `runIds` leave it out; with its id the tool is refused with the reason. A run that is refused by the time it is cleaned is skipped with its reason (a warning after **Clean up…**, `skippedRuns` from the tool), and the rest is cleaned (`checkStorage()` and `applyStorageClean()` in `src/squad-view.ts`).
- **MCP.**
  - Following the rule that every feature can be controlled through MCP, there are two more tools. `xdev_squad_service_commands` (Squad level `read`) gives the state of each repository's entry, without command text. `xdev_squad_withdraw_commands` (`run`, through `afterYes()`) withdraws as the command does.
  - `xdev_squad_agree_commands` takes an optional `repo`. Without it, it asks for the only repository that waits. It refuses a question longer than 4,000 characters only when the yes is given in the client; in VS Code the dialog shows it whole.
  - With `leaveServices: true`, `xdev_squad_remove_run` uses the button **Remove and leave the service running**. Its yes leaves running only the services its confirmation named; they are logged as `leftRunning` with the arguments.
- **`xdev_settings_set`.**
  - "Shown whole" (`servicesShownWhole()`) uses the 200-character cut of `quoted()` for the key, each command and each variable name that is not a plain name. The 2,500-character block limit already refuses the call.
  - The command block has a `folder:` line for each repository of the workspace with an entry in the value (`folderLines()`), because the folder is part of what is agreed to (part 1). The block with those lines must fit the 60-line and 2,500-character limits. When it does not, or when no repository of the workspace has an entry in the value, the yes changes the setting and agrees to nothing.
  - After the yes, an entry is agreed to only when the entry in effect is exactly the one written, in the folder that was shown: an own entry, an entry already agreed to and a refused entry are skipped.
  - The result has `agreedTo` with the repositories.
- **Names in sentences.** The chat, the step summary and the remove refusal call the first folder "workspace" (`repoName()`), as the existing service sentences do. The dialog, the warning and the preflight finding say "the workspace folder".
- **Audit.** `commands_agree` holds the setting, the repository, the folder, the three commands and the names of the variables. `commands_withdraw` holds the setting and the repositories. Each has source `user` or `mcp`. The MCP tools are logged under their own names with `{ repo }` only.

### The second pull request

The second pull request (`feat/command-agreement-checks`) gives the same agreement to `xdevAi.squad.worktreeSetupCommands`, `xdevAi.sdlc.verifyCommands` and `xdevAi.sdlc.repositoryVerifyCommands`. The pure part is in `src/command-agreement-lists.ts`; the store, the questions and the warning stay in `src/command-agreement-command.ts`.

**What is agreed to**

- **An entry is the list of one repository.** From one read of the settings, `listAgreement()` works out the commands that would run for a repository, in their order, whatever setting they come from. It keeps `{ root, commands }` (`AgreedCommands`).
  - The commands are kept as they run, with a `{ cwd, command }` entry as `cd cwd && command` (`readCommands()`), not as written.
  - The parts that can change are `folder` and `commands`. The order of the commands is part of the list.
  - A list with no command has no state, because nothing runs: no list set, an own list `[]`, or an untrusted workspace.
- **Store keys.** The set-up lists are kept under `xdevAi.squad.worktreeSetupCommands`, and the checks under `xdevAi.sdlc.verifyCommands`, next to `xdevAi.squad.services`. Nothing is migrated.
  - The checks are kept under one key whichever setting supplies them. A repository's list in `repositoryVerifyCommands` replaces the verify commands, so the two are one list per repository.
  - The same commands from the other setting are not asked again ("whatever setting they come from").
- **The person's own list.** A list is the person's own when no workspace-level value of a setting that decides it reads anything for the repository (`decidingSettings()`).
  - The set-up is decided by `worktreeSetupCommands`: one list for every repository, or the repository's own key.
  - The checks are read in order until one setting supplies them: the repository's own list in `repositoryVerifyCommands`, then `verifyCommands`, then the allowed commands. The allowed commands are `workerAllowedCommands` in the first folder, plus the repository's own `repositoryAllowedCommands`.
  - Each setting up to the one that supplied the list counts. A workspace value of an earlier setting can be what makes the later one supply the list: an empty `verifyCommands: []`, or an own list that is ignored.
  - So the user's verify commands next to workspace allowed commands are the person's own. The user's allowed commands under a workspace `verifyCommands: []` are not.
  - In the settings keyed by repository (`worktreeSetupCommands` as an object, `repositoryVerifyCommands`, `repositoryAllowedCommands`), a workspace-level key of the repository decides whatever it holds (`repositoryKeys()`, `setupKeys()`).
    - VS Code joins an object setting of the user and the workspace key by key, so a workspace `{ ".": null }`, `"x"` or `{}` replaces the person's list of that key.
    - Example: the user's `repositoryVerifyCommands: { ".": [] }` (no checks) under a workspace `{ ".": null }` gives the allowed commands by default as the checks, and they ask. So does a workspace `{ "*": null }` that makes the person's list of `api` run in place of their list for all.
    - A workspace value that is not an object replaces every list of the person, so it decides too. An object without the repository's key, `{}` included, decides nothing.
    - The keys are read as the lists are: a backslash as `/` (not for the set-up), no slash at the end, `.` for the first folder. The services did this already: `serviceEntry()` keeps a key whatever it holds.
- **While `verifyCommands` is empty.** The checks are the allowed commands that look like checks (`verifyFor()`), so those are what is agreed to.
  - A new allowed command that looks like a check changes the list and asks again. Such a command has `test`, `lint`, `build`, `check`, `typecheck`, `tsc` or `vet` as a word.
  - Any other new allowed command changes nothing.
  - The question says: "They come from the allowed commands that look like checks (xdevAi.squad.workerAllowedCommands), because no check is set in xdevAi.sdlc.verifyCommands, in …".
- **A folder after the first without its own list** gets `verifyCommands`, as before (`verifyPlanFor()`).
  - Its checks are a list of their own, agreed to per repository with its folder. The first folder's agreement agrees to nothing of it.
  - So one `verifyCommands` from a workspace file asks once per repository.
  - Without `verifyCommands`, it falls back to its own `repositoryAllowedCommands` only, and that is what it agrees to.
- **Which repositories.** The set-up is asked for every repository of the workspace, as the services are. The checks are asked for the same repositories and the workspace folder itself (`.`): the Verify stage checks it without a run, whether or not it is a repository.
- **When the repositories are looked for.** Finding the repositories runs `git` in the folders of the workspace. `workerAllowedCommands` holds three commands by default, so a list setting always has a value.
  - The warning is worked out at the start, when a watched setting changes, when the workspace is trusted, and when a folder is added to the workspace or removed from it. An added folder can bring repositories whose commands the workspace file already names. This was missing for the services on `main` too. A change of the folders also drops the kept findings of a pending plan (`after()`), as a change of the settings does.
  - The warning, **Review Workspace Commands** and `xdev_squad_agree_commands` want only what waits. They look at the lists only when a workspace level holds a value of a list setting (`listsFromWorkspace()`). Without one, every list is the person's own and none waits.
  - `xdev_squad_service_commands` asks for the services alone (`list(['services'])`), so it looks for the repositories only when `xdevAi.squad.services` has an entry, as in the first pull request.
  - `xdev_squad_workspace_commands` lists the person's own lists too, so it looks whenever a list setting has a value, but not in an untrusted workspace, where no list runs and none has a state.

**Running the commands**

- **One read.** `WorkerHost.setupList(repo)` replaces `setupCommands`, and `WorkerHost.verifyList(repo)` is new. Each returns `CommandList { commands, agreement, from }` from one read (`commandList()` in `src/command-agreement-command.ts`).
  - `setupTree()` runs the commands of that read.
  - `verifyRun()` and `verifyStage()` still plan with `verifyCommands()`, which decides whether there is anything to check.
  - Before the checks of each repository, they read the list once more with `checksFor()` (`src/squad-run.ts`). The commands of that read run, not the planned ones.
  - A host without `verifyList` (the tests, an older host) runs the planned commands as the person's own.
- **Without the agreement, the set-up.** `setupTree()` throws before any set-up command, the service and the worker: "The worktree set-up commands of <repository> are not agreed to on this computer. Read them with “xDev AI: Review Workspace Commands”, then run the step again." A worktree whose set-up is done is not set up again, and its list is not read.
- **Without the agreement, the checks.** No command runs, not the service's either, and there is one failed check. The chat of the run says it. Masking of the output and the time limit of a check are as before. The failed check has:
  - `command`: where the list is written (`from`). That is `xdevAi.sdlc.verifyCommands` or `xdevAi.sdlc.repositoryVerifyCommands["<key>"]`. For the allowed commands it is `xdevAi.squad.workerAllowedCommands`, or `xdevAi.squad.repositoryAllowedCommands["<key>"]` in a folder after the first.
  - `ok` false, `code` null and `ms` 0.
  - `output`: "The check commands of <repository> are not agreed to on this computer, so none of them ran. Read them with “xDev AI: Review Workspace Commands”, then run the checks again."
- **The preflight** has two new codes. `PreflightRepo` has `setupAgreement`, `setupChanged`, `checksAgreement` and `checksChanged`. `preflightFacts()` fills them with `agreementFacts(state, kind)` from one `commandStates()` read.
  - `setup-commands` ("Worktree set-up") has level `stop`: the step fails before its worker, as for the service.
  - `check-commands` ("Check commands") has level `warn`: the steps run, and only the checks fail.

**The commands and MCP**

- **The two commands.** Their titles are now **Review Workspace Commands** and **Withdraw Agreement to Workspace Commands**, because they cover three kinds and "Service" would mislead.
  - The ids stay `xdevAi.squad.reviewCommands` and `xdevAi.squad.withdrawCommands`, so no alias is needed.
  - Every sentence that named the old title names the new one.
  - The questions come one per repository and kind: the services first, then the set-up, then the checks.
  - The warning names each kind. It ends with "No step can start there …" when no check list waits, "The checks of a run there fail …" when only check lists wait, and "Nothing of them runs …" otherwise.
  - Withdrawing clears every kind. The audit log gets one `commands_withdraw` for each setting that had agreements.
  - `commands_agree` of a list holds the setting, the repository, the folder and the commands.
- **MCP tools.**
  - The new read tool `xdev_squad_workspace_commands` returns `{ commands: [{ commands, repo, from, key?, state, changed? }] }`, where `commands` is `services`, `setup` or `checks`.
  - `xdev_squad_service_commands` keeps its name and its answer, for the services alone, because the README named it.
  - `xdev_squad_agree_commands` takes `commands` (`services`, `setup` or `checks`) next to `repo`. Without them it asks for the one entry that waits. When several match, it names them as `repo (kind)`. Its result and its log entry carry `commands` too.
  - `xdev_squad_withdraw_commands` returns `withdrawn` as `{ commands, repo }` entries.
  - `SquadCommandAgreement.agree` takes the kind first; `folders` and `agreeWritten` take the setting first.
- **`xdev_settings_set`** of the three settings is the agreement, under the rules of the services.
  - The command block shows every entry whole (`listShownWhole()`: no key and no command over 200 characters).
  - The block has a `folder:` line for each repository whose list the written value would give (`writtenList()`, the other settings as they are).
  - After the yes, a repository is agreed to only when its list in effect is exactly what the written value gives it, in the folder that was shown.
  - Writing `verifyCommands` agrees to the repositories whose checks it supplies, not to one with its own list. Writing an empty list agrees to nothing.
  - In an untrusted workspace no folder is shown, and the yes agrees to nothing.
- **What is not an agreement.** Two writes are no agreement by themselves: a value saved in **Squad → Project** (`saveSetupValue()` writes `verifyCommands` and `workerAllowedCommands` to the workspace settings), and a preset (`xdev_project_apply_preset`). The warning asks after the save.

## Not verified

- How VS Code treats a setting without `scope`, and how it joins an object setting of the user and the workspace: not run here. The repository shows only that the code writes such settings to the workspace target (`host.setting` in `src/mcp.ts`, `choose()` in `src/knowledge-command.ts`). Part 3 does not depend on it.
- Whether, in a workspace with several folders, a folder's own `.vscode/settings.json` can supply `xdevAi.squad.services`, or only the `.code-workspace` file can. Part 3 reads both.
- That Claude Code asks on an explicit ask rule also in its bypass mode, and that its prompt for `xdev_confirm` shows only the call's arguments: the first is a comment in `src/remote-review.ts`, the second follows from the tool's two arguments; neither was run.
- How long a detail text a VS Code modal dialog shows whole. One repository's entry is at most three commands of 160 characters, their old lines and 30 variable names.
- Whether `globalState` is kept out of Settings Sync unless a key is named for it.
- Every figure in the cost column of the scope table.
- The branches were read, not built: no test or e2e suite was run for this spec.
