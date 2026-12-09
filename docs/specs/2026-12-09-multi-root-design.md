# Multi-root workspace design

Status: built on `feat/spec-first-tasks` after the reviewer said to go ahead on 2026-12-09.

| Part | State |
| --- | --- |
| 1. Repositories of every folder | Built, with unit tests. |
| 2. `.mcp.json` in the session's folder | Built for **Start Remote SDLC Review**. **Set up for this folder** still uses the first folder. |
| 3. `--add-dir` for the remote session | Built: always added, and the start dialog names the folders. |
| 4. Remember and continue a remote review | Built: asks, never starts by itself. Checked by unit tests for the arguments and the stored records, and by the main e2e suite for the start under a session id. **Not checked: the restart itself, and what claude.ai shows for the continued session.** Both need a run by hand. |

Found on the way and fixed: on Windows with a `claude.cmd` CLI the review did not start at all, because PowerShell reads the typographic apostrophe in the reviewer instructions as a quote (`src/powershell.ts`, `test/powershell.test.cjs`). This is what failed two steps of `node e2e/run.cjs` since fc66807.

## Goal

In a VS Code workspace with several folders, xDev AI works with the whole workspace, not only its first folder:

1. Squad can plan and run tasks in a repository of any workspace folder.
2. **Start Remote SDLC Review** in any folder gives a session that reaches the xDev AI MCP server and can lead work in every folder.
3. A Remote SDLC Review session that was open when VS Code closed can be continued after the restart, with its Claude Code session.

A workspace with one folder behaves as it does today.

## What happens today

Checked in the code on `feat/spec-first-tasks` (cc7881b):

| Part | Where | Behaviour |
| --- | --- | --- |
| Squad root | `workspaceFolder()`, `src/squad-view.ts:70` | Always `workspaceFolders[0]`. |
| Repository list | `SquadView.repositories()`, `src/squad-view.ts:1021`; `findRepositories()`, `src/squad-codegraph.ts:56` | Scans only the first folder. A plan's `repo` must be in this list (`src/squad-chat.ts:1295`), so a repository in another folder is refused. |
| Repository path | `join(folder, repo)`, for example `src/squad-env.ts:58`, `src/squad-view.ts:987` | Relative to the first folder. |
| `.mcp.json` | `folderFile()`, `configureFolder()`, `setUpFolder()`, `src/mcp.ts:1824-1918` | Written to the first folder. |
| Remote SDLC Review | `start()`, `src/remote-review-command.ts:100` | Asks which folder (`pickWorkspaceFolder`), starts Claude Code there, but calls `control.configureFolder()` which writes `.mcp.json` to the first folder. |
| Session restore | `prepareTerminal()`, `src/ai-terminal.ts:366` | A terminal is remembered only when `!signIn && !extra`. Remote review launches with `extra` (`terminals.launch`, `src/remote-review-command.ts:210`), so it is never remembered. |
| Operations web | `workspaceFolder()`, `src/observe-command.ts:56` | Sends the first folder as the project. |

Observed on 2026-12-09: a remote review started in `vscode-ai-sdlc` submitted a plan, and Squad assigned it to the repository of the first folder (`ai-studio`). The audit log shows four `remote_review_start` entries that day.

## Non-goals

- Restoring ordinary AI terminals differently. A separate known issue: `onDidCloseTerminal` (`src/ai-terminal.ts:643`) forgets a terminal whose exit reason is `Process`, which may happen when the CLI exits before VS Code reports a shutdown. Not reproduced; not part of this work.
- One Squad board per folder. The board stays one per workspace (`workspaceIdentity()`, `src/squad-view.ts:306`).
- The operations web sending several projects from one window (see Open questions).
- A CodeGraph index per folder. CodeGraph keeps using the first folder in this work.

## Design

### 1. Repositories of every folder

A new pure function in `src/squad-codegraph.ts`:

```ts
export interface WorkspaceRoot { name: string; path: string }
export interface LabeledRoot extends WorkspaceRoot { label: string }   // '' for the first folder
export function labelRoots(roots, taken?): LabeledRoot[]
export async function workspaceRepositories(roots, isRepository): Promise<string[]>
export function resolveRepository(roots, name): string | undefined
```

Names:

- The first folder, in every workspace: unchanged (`.` for the folder itself, else the path below it). Existing settings (`xdevAi.squad.repositoryAllowedCommands["."]`, `deployTargets`, `workerEnvFiles`) and kept runs stay valid.
- Every other folder: `<label>` when the folder is the repository, else `<label>/<path below it>`. The label is `WorkspaceFolder.name` with path separators replaced. A label that another folder has, or that is an entry of the first folder, gets `~2`, `~3`, so no name means two places.
- `resolveRepository` refuses absolute paths and `..`.

`resolveRepository` replaces the places that built a repository path with `join(folder, repo)`: the worktree of a run (`SquadChat.approve`, through the new `WorkerHost.repositoryPath`), worker env files (`envFilesFor`, `allEnvFiles`), and leftover worktrees. After its worktree exists, a run keeps the path in `RunTree.repo`, so merge, push, and deploy need no change. Callers that need "a folder of the project" for something else (settings target, CodeGraph, issue remote, specs) keep the first folder.

With several repositories, a task that names none is not sent to the first folder: the plan asks for a repository before it is approved, as it already does in a folder with nested repositories.

Squad's own Lead starts in the first folder and gets the other folders as read-only directories (`WorkerHost.otherFolders`, passed as `--add-dir`), so it can read their code when it writes briefs.

Settings keyed by repository keep their current matching: full name first, then the last path segment (as `envFilesFor()` does today).

Turned down:

- **An "active project folder" the user switches.** Simple to build, but the board would show runs of one folder at a time and a remote session would follow whatever the window last picked. The reviewer asked for the workspace as the unit.
- **Prefixing the first folder too.** Breaks existing settings and kept runs for no gain.

### 2. `.mcp.json` in the folder the session starts in

- `configureFolder(values, label, folder?)` and `folderFile(folder?)` in `src/mcp.ts` take the target folder; without it they keep using the first folder. `mcpFileFor()` in `src/mcp-control.ts` gives the file, and nothing for a path that is not a folder of the workspace.
- `start()` in `src/remote-review-command.ts` passes the folder it picked.
- Not built yet: `setUpFolder()` asking with `pickWorkspaceFolder`. It and `state().folderSetUp` use the first folder as today.

The MCP server stays one per window. Its tools already act on the workspace, so after part 1 a session in any folder can submit a plan for any repository by name.

### 3. The remote session sees the other folders

The Lead session starts in the picked folder. The other workspace folders are passed with `--add-dir`, so Lead can read their code when it writes briefs. `launchArguments()` in `src/remote-review.ts:161` takes the list.

Turned down: starting Lead in a folder above all of them. Workspace folders need not share a parent.

### 4. Remember and continue a remote review

Stored in `workspaceState` under a new key `xdevAi.remoteReviews` (not in `xdevAi.openTerminals`: these sessions must never reopen without the checks below):

```ts
interface RemoteReviewRecord {
  sessionId: string;  // Claude Code session id, a UUID made at start
  profileId: string;  // terminalProfileId
  cwd: string;        // folder path on disk
  bypass: boolean;
  name: string;       // Remote Control session name
}
```

- Start: `launchArguments()` adds `--session-id <sessionId>`. The record is saved when the terminal opens and removed when the user or the CLI ends it, with the same exit-reason rule as `src/ai-terminal.ts:643`.
- Next start of VS Code: nothing opens by itself. A notification says “Remote SDLC review “<name>” was open when VS Code closed. Continue it?” with **Continue** and **Forget**. **Start Remote SDLC Review** in the same folder also offers **Continue It** or **Start New**, for a person who dismissed the notification.
- After an extension host restart the terminal is still open: it is found by its name and nothing is offered.
- **Continue** runs the same checks as `start()`: workspace trust, sign-in state, `cliSupport`, `settingsProblems` (blocking allow rules stop it), and the MCP changes dialog. A bypass session shows the bypass warning dialog again. Then it launches with `--resume <sessionId> --remote-control <name> --permission-mode <mode> --append-system-prompt …` and **without** `firstPrompt`. When Claude Code saved no conversation for the id (`hasClaudeConversation`, `src/terminal-restore.ts:68`), it starts as a new session with `--session-id` and the first prompt.
- `xdevAi.restoreTerminals` off: no record is kept.

Turned down: reopening automatically like ordinary terminals. A remote session can approve nothing by itself, but a bypass session edits files and runs commands without asking; it must not start without the user seeing the warning.

## Files and symbols to change

| File | Symbols |
| --- | --- |
| `src/squad-codegraph.ts` | new `workspaceRepositories`, `WorkspaceRoot`; `findRepositories` reused per folder |
| `src/squad-view.ts` | `workspaceFolder`, `repositories`, new `resolveRepository`, every `join(folder, repo)` |
| `src/squad-env.ts` | `envFilesFor` takes the resolved path |
| `src/squad-chat.ts` | callers of `host.folder()` that build a repository path |
| `src/mcp.ts` | `folderFile`, `readFolderFile`, `configureFolder`, `setUpFolder`, `McpControl` |
| `src/remote-review.ts` | `launchArguments` (`--add-dir`, `--session-id`), new `resumeArguments`, `RemoteReviewRecord`, `readRemoteReviews` |
| `src/remote-review-command.ts` | `start`, new continue flow, record store |
| `src/powershell.ts` | new `powershellQuote`, `powershellArguments`, used by `src/ai-terminal.ts` and `src/account-usage.ts` |
| `README.md`, `CHANGELOG.md` | multi-root behaviour, under **Unreleased** |

## Acceptance checks

All with `npm test`:

- `test/squad-codegraph.test.cjs`: one root gives today's names; two roots give `<name>` and `<name>/<path>`; duplicate folder names give `name~2`; each name resolves to its path.
- `test/squad-env-deploy.test.cjs`: env files of a repository in the second folder are read from that folder.
- `test/mcp-control.test.cjs`: `configureFolder` with a folder writes `.mcp.json` there and leaves the first folder's file untouched.
- `test/remote-review.test.cjs`: `launchArguments` holds `--session-id` and one `--add-dir` per other folder; `resumeArguments` holds `--resume <id>`, `--remote-control`, `--permission-mode`, and not the first prompt.
- `test/terminal-restore.test.cjs`: `readRemoteReviews` drops records with a bad id, profile, or session id.

By hand, in a workspace with two folders: start a remote review in the second folder, submit a plan for a repository of each folder, see both runs work in their own repository; close and reopen VS Code, choose **Continue**, and see the same conversation in the terminal and in claude.ai/code.

## Open questions

1. **Unverified:** what claude.ai/code and the Claude app show after `claude --resume <id> --remote-control <name>`: the same session entry, or a second one with the same name. `claude --help` (2.1.340) lists `--resume`, `--session-id`, `--remote-control`, and `--add-dir`, and says nothing about their combination. One run by hand answers it.
2. **Set up for this folder** on the MCP tab: ask for the folder in a workspace with several? Not built.
3. Operations web: it still sends only the first folder as the project.
4. A restart e2e for the continued review: the restart helper is a second extension and cannot answer xDev AI's dialogs, so this needs a test hook or stays a check by hand.
