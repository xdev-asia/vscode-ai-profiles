# Knowledge repository design (T7)

Status: approved by the reviewer on 2026-12-09 and built on `feat/knowledge-repository` the same day, by Lead directly at the reviewer's word. The open questions were not answered; each was built as this spec proposed, and is marked below. The two parts left then were approved on 2026-12-11 and built on `feat/knowledge-terminal-step`. Four follow-ups of them were approved the same day and built on `feat/knowledge-followups`; see "Follow-ups" below.

| Part | State |
| --- | --- |
| 1. Naming the repository | Built: setting, **Choose Knowledge Repository**, and a consent kept per workspace. Naming it for the whole team from the operations web waits for T3. |
| 2. What Lead and workers get | Built for every headless Claude Code and Codex call (Lead, steps, AI review of a step, workflow stages), in the system prompt. Built on 2026-12-11 for a step continued in a terminal: the session may read the folder (`--add-dir`), is closed to edits there by the rules a headless worker gets (`--disallowedTools`), has the section in its instructions, and **Mark step done** compares the folder with how it was when the terminal started. See "A step continued in a terminal" below. Built on 2026-12-11 as follow-ups: a resumed worker session, the comparison at **Skip step** and **Finish run**, and a headless worker that edits when git cannot describe the folder. |
| 3. What the operations web shows | Built: the list, links to GitHub and GitLab, the commit of each machine, **Bỏ danh mục** for Admin and Lead. |
| 4. Keeping clones up to date | Built: a check every 15 minutes, a notification with **Update**, a line in the Overview, and **Update Knowledge Repository**. Built on 2026-12-11: the line in the Chat tab of the Squad view, with **Update** when the clone is only behind, and with **Choose Knowledge Repository** when the chosen repository is not used any more. Built on 2026-12-11 as a follow-up: `xdev_knowledge_update`. |

Checked: unit tests (`test/knowledge.test.cjs`, and new tests in `test/squad-claude-workers.test.cjs`, `test/observe-command.test.cjs`, `test/ops-web.test.cjs`), and the index of the reviewer's real repository read with the compiled code (468 documents in 0.4 s). Not checked: the commands in a real VS Code window, and a worker really reading the repository (acceptance check 6).

## Goal

A team keeps its shared documents in one git repository: process, conventions, specs, SRS, architecture. xDev AI uses that repository as the team's knowledge:

1. Lead and every worker can read it while they work, without anyone copying files into each code repository.
2. The operations web shows what the repository holds, next to the skills, the Squad memory, and the artifacts of the workspace library.
3. Every machine of the team uses the same repository, at a commit the team can see.

The repository stays the only place where a document is edited.

## What happens today

Checked in the code on `main` (f99adfd) and in the reviewer's workspace on 2026-12-09.

| Part | Where | Behaviour |
| --- | --- | --- |
| The knowledge repository | `ai-sdlc-knowledge-base`, third folder of the workspace | 468 Markdown files and 981 images. `handbook/` (process, conventions, AI use), `specs/<NNN>-<name>/` (Spec Kit), `docs/` (SRS, architecture, ADR, guides, test cases), `AGENTS.md` as the entry for agents. |
| How it reaches agents | `tools/install/install.ps1` in that repository | Copies `handbook/ai/team-claude.md` into the `CLAUDE.md` of each code repository. A change needs the script run again on every machine. |
| Lead | `SquadChat.work(request, readDirs)`, `src/squad-chat.ts:2986`, with `host.otherFolders()` | Since 0.38.0 Lead may read the other workspace folders, so it can read the repository when it is one of them. Nothing tells Lead that it is the team's knowledge. |
| Workers | same function | A worker reads its worktree, its repository, and the shared artifacts folder. It cannot read another workspace folder. |
| Workspace library | `server/library.cjs`, `src/observe-library.ts` | Holds skills (40), notes (200, 300 characters each), and artifacts (100, 200,000 characters each) that were made in xDev AI. It reads no repository. |
| Operations web | `server/public/app.js`, view `library` | Shows those three lists. No specs, no documents from git. |

So the repository is in the workspace, and nothing connects it to Squad or to the operations web. The limits of the library also rule out copying it in: 468 files do not fit in 100 artifacts.

## Non-goals

- Editing a document on the operations web or through MCP. Documents change in git, through a normal Squad task or by hand.
- Copying the content of the repository to the operations server.
- Search by meaning (embeddings, a vector index).
- Images and binary files. Only text documents are listed.
- More than one knowledge repository per workspace.
- Replacing `tools/install/install.ps1`. It keeps working; it is no longer needed for machines that use xDev AI.

## Design

### 1. Naming the repository

A new setting `xdevAi.knowledge.repository`, kept in the workspace settings:

```jsonc
"xdevAi.knowledge.repository": {
  "folder": "ai-sdlc-knowledge-base",   // a workspace folder by name, or an absolute path
  "entry": "AGENTS.md",                  // the file an agent reads first
  "include": ["handbook/**/*.md", "specs/**/*.md", "docs/**/*.md"]
}
```

- The command **xDev AI: Choose Knowledge Repository** lists the workspace folders that are git repositories and writes the setting. `entry` defaults to the first of `AGENTS.md`, `CLAUDE.md`, `README.md` that exists. `include` defaults to `**/*.md`.
- Nothing is detected silently. A repository becomes the team's knowledge only when a person chooses it.
- With team settings (T3), an Admin sets the git address of the repository for the workspace on the operations web. A machine then matches it to a local clone by its remote address, and says so when no folder matches.

### 2. What Lead and workers get

- The repository's folder is added to `readDirs` of every worker and of Lead, read-only, as the shared artifacts folder is today (`SquadChat.work`).
- The prompt of Lead and of each step gets one short section, built by a new `knowledgeContext()`:

```
Team knowledge (read-only): E:\...\ai-sdlc-knowledge-base
Start with AGENTS.md. It holds 468 documents: handbook/ (process, conventions), specs/ (feature specs), docs/ (SRS, architecture).
Read what the task needs. Change nothing there.
```

- The section names the path, the entry file, the count, and the top folders with the first heading of their `README.md`. It holds no document content, so its size does not grow with the repository (limit: 1,200 characters).
- A task whose target repository is the knowledge repository itself works as any other task (several folders, 0.38.0): its worker writes in its own worktree of that repository.

### 3. What the operations web shows

- At each library sync a machine sends an **index** of the repository, not its content: for each included file its path, its first heading, its size, the hash of its content, and the commit and date of its last change; plus the repository's remote address, branch, and head commit. Limits: 2,000 entries, 200 characters a title.
- The server keeps one index per workspace (`Library`, `server/library.cjs`), replaced by the newest head commit it is sent. An index from a commit that is an ancestor of the kept one is ignored, so an out-of-date machine does not turn the list back.
- The **Thư viện** view gets a fourth list, **Knowledge**: folders that open, document titles, last change, and a link to the file on the git host (GitHub and GitLab address forms). Members and above see it; a Viewer does not (decision 7 of the platform gaps spec).
- The view also shows, for each machine, the commit its clone is at, so the team sees who works from old documents.

### 4. Keeping clones up to date

- At each library sync the machine runs `git fetch` in the repository and compares its head with the remote branch.
- Behind, with a clean working tree: the Squad view and the Overview show “Knowledge is N commits behind” with **Update**, which fast-forwards. xDev AI does not change a user's repository without that click (or, since the reviewer's decision of 2026-12-11, without the user's yes to `xdev_knowledge_update`).
- Behind with local changes, or ahead: the same line says so, with no button.

### Options turned down

| Option | Why not |
| --- | --- |
| Copy every document into the library as an artifact | The library holds 100 artifacts; the repository has 468 documents and grows. It would also make a second copy that can be edited. |
| The server clones the repository | The server would hold a credential for the git host, and needs network access to it from the cluster. A machine already has both. |
| Put document content in every prompt | Cost grows with the repository; most tasks need a few files. An index and a path let the agent read what it needs. |
| Detect the repository by its layout (`.specify/`, `handbook/`) | A wrong guess gives every worker read access to a folder nobody chose. |
| Pull automatically | It changes a repository the user may be working in. |

## Files and symbols to change

| File | Change |
| --- | --- |
| `package.json` | Setting `xdevAi.knowledge.repository`; command `xdevAi.knowledge.choose`. |
| `src/knowledge.ts` (new) | `knowledgeRoot(setting, roots)`, `knowledgeIndex(root, include)` (paths, titles, hashes, commits through `git log`), `knowledgeContext(index)`, `knowledgeState(root)` (behind, ahead, dirty). |
| `src/squad-chat.ts` | `work()` adds the root to `readDirs`; Lead's prompt and `stepContext()` add `knowledgeContext()`. |
| `src/squad-view.ts` | Host function `knowledge()`; the “behind” line and **Update**. |
| `src/observe-library.ts`, `src/observe-command.ts` | Send the index with the library sync; `LibraryIndex` gains `knowledge`. |
| `server/library.cjs`, `server/ops-server.cjs` | Keep one index per workspace; ancestor check by the list of recent commits the machine sends; `GET /api/library` returns it by role. |
| `server/public/app.js`, `app.css` | The **Knowledge** list in the `library` view. |
| `src/mcp.ts` | `xdev_knowledge_status` (read-only): repository, entry, count, head commit, behind or not. |
| `README.md`, `server/README.md`, `CHANGELOG.md` | The setting, what is sent, and that content is not. |

## Acceptance checks

1. Unit, `test/knowledge.test.cjs`: `knowledgeIndex` on a temporary repository lists only included text files with their first heading and last commit; an image and a file outside `include` are left out.
2. Unit, `test/squad-claude-workers.test.cjs`: with the setting, a worker's `readDirs` holds the repository's folder and its prompt holds the “Team knowledge” section; without the setting, neither.
3. Unit, `test/observe-command.test.cjs`: two machines of one workspace; the index of the newer commit is kept, the older machine's index does not replace it, and the status names the commit of each machine.
4. Unit, `test/ops-web.test.cjs`: a Member sees the **Knowledge** list with links to the git host; a Viewer gets none; a title with markup is shown as text.
5. Unit: a clone that is behind and clean offers **Update** and fast-forwards; a dirty one does not change.
6. By hand, in the reviewer's workspace: choose `ai-sdlc-knowledge-base`, run a Review task in `vscode-ai-sdlc` that asks for the team's commit convention, and the answer quotes `handbook/conventions/`.
7. `npm test` and the e2e suites pass.

## Changes after the review of 2026-12-09

Two independent reviews of the build found gaps between this spec's requirements and the code. These were closed on `fix/knowledge-review`:

- **What is listed.** Only regular files of the commit (modes 100644 and 100755); no links, no path with a backslash or a `.` or `..` part.
- **Titles.** The first heading of a Markdown file (`.md`, `.markdown`) that is as its commit has it, outside fenced code; in every other case the file name. A changed or staged file gives its file name, so text nobody committed is not sent.
- **The section for agents.** A top folder is named only when its name is short and plain (letters, digits, space, `.`, `-`, `_`; at most 40 characters); the others are counted as "other folders". The lines "Start with …" and "Read what the task needs. Change nothing there." are always whole.
- **Consent.** The choice is kept with its `include` and `entry`. A different value in the settings means "not chosen" until a person chooses again. A choice kept by 0.39.0 (the path alone) stands for the default patterns.
- **`include`.** Present without a usable pattern lists nothing. Repeated `**/` is one.
- **Git.** On Windows xDev AI starts the `git.exe` it finds in the absolute folders of `PATH`.
- **Update.** Refused when git cannot tell whether the clone has changes; says when the remote was not reached.
- **Server.** The newer of two diverged lists is decided by time, not by the text of the date; a date that does not parse or lies more than a day ahead is dropped; a removed machine leaves the list; `.git` is cut from the stored address; per-file links only for `github.com` and hosts named `gitlab.…`.

Left open, for Phase S: a list from another remote can replace the kept one; a glob with many `**/*/` parts is slow; a workspace folder that is a subfolder of a repository; a machine without git on `PATH`; `xdev_knowledge_status` asks the remote on every call; the list of a removed workspace stays in the server's data file.

## A step continued in a terminal, and the line in the Squad view (2026-12-11)

Approved by the reviewer on 2026-12-11 and built on `feat/knowledge-terminal-step`.

**Open in terminal** (`SquadChat.startTerminalStep`, `xdev_squad_step_terminal`) gives the interactive Claude Code session what a headless worker gets, through the same means: the folder with `--add-dir`, the rules of `readOnlyRules` (an `Edit` rule over the folder, and no command that starts with `cd` into it) with `--disallowedTools`, and the "Team knowledge" section at the end of the system text. A folder that `cannotClose` names is not given and not named, and the chat says why once, with the same words and the same once-only memory as for headless workers. What git sees of the folder is kept on the step when the terminal opens, so that **Mark step done** compares it in any window, also after a reload; when the two differ, the step's summary and its reply end with the line a headless step gets. `xdev_squad_step_terminal` returns `knowledge`: `{ given: true, folder }`, or `{ given: false, reason }`. The step is marked as in a terminal only if it is still as it was read and its run is not busy: a second open at the same time (a click and an MCP client), or a headless start while the terminal was being prepared, makes the later one fail and leaves the step to the first.

What differs from a headless worker, and why:

- **Commands and the permission mode.** A headless worker runs only its allowed commands, in the `default` mode. In the terminal the person approves commands and may have allowed some for good, and the account's or the user's settings may choose a mode that approves without asking (`acceptEdits`, `auto`, `dontAsk`, `bypassPermissions`; with `acceptEdits`, `--add-dir` would make the folder one where edits and file commands are approved). So a terminal that gets the folder also gets `--permission-mode default`, the rule that keeps git from writing its output to a file (as every headless worker has), and a rule that refuses every command that names the folder, in each form the other rules write it (either slash, either case of the drive letter, and Git Bash's `/c/…`): the session reads the folder with its read tools only. The `Edit` rule stops every built-in tool that edits a file there, in any mode.
- **Role.** A headless Review has no tool that edits, so it gets a folder that holds its working directory. In a terminal the person can have any role edit, so the rule must leave the worktree open for every role, and a folder that holds the worktree is not given to the terminal of any role.
- **When it is compared.** At **Mark step done**, not when the terminal closes: Squad does not know when the person is finished. A change the person makes by hand between the two is reported as well. **Skip step** and **Finish run** compared nothing at first; since the follow-ups below they compare as **Mark step done** does.
- **When git cannot say.** The comparison is what keeps the folder safe from commands the person approves, so a folder git cannot describe when the terminal opens is not given (the chat says it could not be checked before the step, once), and when git cannot describe it at **Mark step done**, removed or no repository any more, the step says it could not be checked and may have been changed or removed. A headless worker, whose commands are its allowed ones, still got the folder then, and nothing was said; the follow-ups below changed that for a Claude Code worker that edits files.
- **Other rules.** The terminal does not get the rules over `.env` files and account folders that a headless worker gets; that was so before this change, and it is unchanged.
- **A `.cmd` install.** cmd.exe starts a `.cmd` script, and Windows cannot pass it a value with one of `%&|<>^`. When Claude Code is a `.cmd` script and the path of the folder holds one, the terminal does not get the folder, with the reason given for a path no rule can express, and opens without it. A headless worker in that case cannot start at all, as before this change. What else a `.cmd` install would refuse (the path of the program, or of the temporary file with the instructions) is found before the step is marked as in a terminal, so a terminal that cannot open leaves the step as it was.

Still not covered in the terminal:

- **A mode the person switches to.** The mode is fixed when the session starts. A person who switches it during the session (Shift+Tab, to accept edits or auto) keeps the rules, but a command that reaches the folder without naming it (a relative path from elsewhere, a variable, a script it runs) may then run without a prompt. The comparison at **Mark step done** still sees what it changed.
- **What git does not see.** The comparison is HEAD and `git status` with untracked files. A change to an ignored file, or inside `.git/` other than HEAD (its config, a stash, a branch that is not checked out), is not reported.
- **A folder with the same beginning.** The rule over commands matches text: a command that names another folder whose path starts with the folder's path (`kb-old` beside `kb`) is refused too. Squad's worktrees are in VS Code's storage, not beside a repository, so they are not hit.
- **A resumed worker session.** **Resume in terminal** opened a worker's session with none of this; the reviewer asked for it on 2026-12-11, and it is built as the first follow-up below.

The line in the Squad view (`knowledgeLine` in `src/knowledge-command.ts`, the `knowledge` field of the view's state, `#chat-knowledge`) shows, in the Chat tab: the Overview's line when the clone is behind, with **Update** (`xdevAi.knowledge.update`) only when nothing of the user's would be touched; and, with **Choose Knowledge Repository**, the words of the warning when a chosen repository is not used any more (`changed`, and `unusable`, which the warning also covers), and a line when a person chose a folder here but the setting now names another folder (`not-chosen`, as after a pulled settings file), one this workspace does not have (`no-folder`), or is gone (`unset`). **Choose**, then **None**, ends the choice, and the line with it. Nothing shows when nothing is wrong, nobody chose a folder here, or the workspace is not trusted. The view is drawn again whenever the line would read otherwise: after each check (also when local changes come or go at the same count), after **Update** whether or not it was refused, after **Choose**, and when a setting changes, which also asks the state again at once. The button runs its command without holding the chat while the command waits. MCP clients read the same state with `xdev_knowledge_status`. There was no MCP tool that updates the clone, as decided above; the reviewer changed that decision on 2026-12-11, and `xdev_knowledge_update` is the fourth follow-up below.

Checked: unit tests in `test/squad-claude-workers.test.cjs`, `test/squad-worker.test.cjs` (the terminal's rules compared with a headless worker's for the same folder), `test/mcp-squad.test.cjs`, `test/knowledge-command.test.cjs`, `test/squad-view.test.cjs` and `test/squad-webview.test.cjs`, and a step of `node e2e/run.cjs commands`: in a real VS Code window, `xdev_squad_step_terminal` opens the terminal with `--add-dir` and the rules before the task, and `xdev_squad_complete_step` names a change made meanwhile. Not checked: a real interactive session reading the folder and being refused an edit there (the e2e stands in for Claude Code).

## Follow-ups of the terminal step (2026-12-11)

Approved by the reviewer on 2026-12-11 and built on `feat/knowledge-followups`.

### 1. A resumed worker session

**Resume in terminal** (`SquadView.resumeSession`, `xdev_squad_session_resume`) of a Claude Code session gives the session the folder as a step continued in a terminal gets it, with the same arguments: `resumeArguments` in `src/squad-worker.ts` shares `terminalReads` with `terminalArguments`, so the session gets `--permission-mode default`, `--add-dir` and the rules only when a rule can close the folder. `SquadChat.resumeKnowledge` decides as `startTerminalStep` does: a folder `cannotClose` names, one whose path a `.cmd` install cannot be given, and one git cannot describe when the terminal opens are not given, and the chat says why once, with the same words and the same once-only memory. `xdev_squad_session_resume` returns `knowledge` as `xdev_squad_step_terminal` does.

- **Instructions.** The "Team knowledge" section is not passed. Claude Code records the system prompt of a conversation at its first request and sends that record again on every resume, whatever a later launch passes (`--system-prompt-snapshot`, on by default; so says the help of Claude Code 2.1.345). A session whose headless worker had the folder already has the section; one whose worker did not gets the folder and the rules without a word about it.
- **Rules without the folder.** A session that does not get the folder because git cannot describe it when the terminal opens still gets `--permission-mode default` and the rules for the folder, without `--add-dir` (`closedDirs`), when its worker had the folder and a rule can express its path: its instructions still say where the folder is, and under a mode that approves without asking it could otherwise write there with nothing to compare. A part of a session records the folder its worker was given (`RunSession.knowledge`); a session kept by an earlier version records nothing and is taken to have had it. Every other folder a worker of the session was given, which its instructions may name (the choice changed since, or none is in use now), gets the rules too, without `--add-dir`, while it exists. A folder no rule can express, or one a `.cmd` install cannot be given, gets nothing, as before.
- **Which step is the session's.** A part of a session keeps the index of the step whose worker ran it (`RunSession.step`), and the index moves with the step when steps are put before it (`insertSteps`: merging left-out runs, review feedback). A session can belong to several steps: a feedback step that resumes an earlier Implement session records it again under its own index. A session kept by an earlier version has no index and belongs to no step; nothing else matches, so the session of an earlier Implement step is never taken for a later one of the same role.
- **What is compared.** Every Claude Code session given the folder is compared when VS Code reports that its terminal closed: the session exited, or the person closed the terminal. It is compared with what git saw when the terminal opened or, when a step of the session continued in a terminal was compared since (**Mark step done**, **Skip step**, **Finish run**, **Remove run**), with what git saw at that comparison, so that a change the step said is not said again. The chat says, on the run, that the folder changed while the session was open, or that it could not be checked when the session ended. What is kept for the session stays in this window (`SquadChat.resumed`); nothing is saved on the run, so no failed save can leave the session without its comparison.
- **A step of the session in a terminal.** While a step of the session is in a terminal and keeps the same folder, the end of the session's terminal says nothing: that step compares later, from a look no newer than the session's. The session is kept as closed until then. A look of the step taken before the session closed would not cover what the session changed last, so the step looks again before it writes (`checkedWrite`, up to three times); and a session that closes while the write that ends its step is being saved waits for it (`SquadChat.settled`) and compares from the step's look. Either its own terminal opened before the session did, or it opened while the session was open, and then the step keeps the session's look instead of a new one, so what the session changed before is said by the step. A step whose terminal did not get the folder keeps nothing of the session, which compares on its own. A session that is not the step's (another step of the same role, or one kept by an earlier version) is compared on its own, also while the step is in a terminal: a change made while both are open is said by both, each naming what was open.
- **What is not compared.** A terminal still open when its window closes or reloads: VS Code does not report its end to the extension, and a terminal it brings back after a reload is not the one that was opened. A session resumed outside xDev AI. What is kept for a session is known only in the window where it was resumed: a step of the session continued in a terminal, or marked done, in another window learns nothing of the session, nor the session of it, so a change may then be said twice, or, for what the session changed before that step's terminal opened, not at all.
- **A terminal moved or detached.** **Move Terminal into New Window** moves the same terminal into an editor of an auxiliary window of the same VS Code window; VS Code does not report it closed, and the comparison waits for its real end. **Detach Session**, and dragging the terminal into another VS Code window, close it in this window while the session goes on. VS Code reports that close as it reports a close by the person: `exitStatus` is set before every close event, never undefined, and both have no exit code and the reason `User`. So it cannot be told apart, the folder is compared then, and what the session changes after it is not compared. (Read in the code of VS Code 1.150: `moveIntoNewEditor`, `detachProcessAndDispose`, `$acceptTerminalClosed`.)
- **Codex.** A Codex session opens as before, without the folder and without a comparison; `knowledge` says that only a Claude Code session is given the folder.

### 2. Skip step and Finish run

**Skip step** and **Finish run** (and every other path through `closeRun`) compare the folder of a step in a terminal that keeps what git saw of it, through the same function as **Mark step done** (`terminalCheck` in `src/squad-run.ts`). The line goes after the step's summary, which the run shows on the skipped step (later steps get the summaries of done steps only), and after the chat's "Skipped <role>."; when git cannot describe the folder, the line says it could not be checked. A step that was skipped keeps nothing to compare. The look is taken just before the write that ends the step, after **Finish run** has committed the worktrees and stopped the services, and each look is matched to the step by what the step keeps (its folder and look), not by its index: review feedback can put a step before the one in the terminal meanwhile. **Remove run** compares a step still in a terminal in the same way, and the chat says what it saw, naming the removed run, since the run and its steps are gone. Within the write that ends a step, every session of the step resumed in this window moves on to the step's look.

### 3. A headless worker when git cannot describe the folder

`SquadChat.work` looks at the folder before every worker it gives the folder to, and every caller compares: the line of a run step goes to its summary, and the lines of Lead, a question, an AI review of a step and a workflow stage go to the chat. Now:

- A Claude Code worker that edits files (Implement and Tests at work) does not get a folder git cannot describe before it runs: its commands can start programs that no rule binds, and only the comparison would see what they change. The chat says why once, with the `unchecked` words of the terminal step.
- A worker that only reads (Lead, Review, a question, an AI review, a workflow stage) has read tools and git's read commands only, and a Codex worker runs in a sandbox that also holds what its commands start. They still get the folder then, and nothing is compared for them, as before.
- When git describes the folder before a worker and not after it, the step, or the chat for a worker that is no step, says the folder could not be checked.

### 4. `xdev_knowledge_update`

The reviewer changed on 2026-12-11 the decision that no MCP tool updates the clone. `xdev_knowledge_update` does what **Update Knowledge Repository** does, through the same function (`fastForward` in `src/knowledge-command.ts`): it asks the remote, fast-forwards only when the clone is only behind and nothing of the person's would be touched, refuses otherwise with the same words, and returns the command's message as `message` instead of showing it.

- **Asking.** The tool is offered at Squad control `run`. It first does the same with nothing moved (`update(false)`): a clone with nothing to take returns `done: false` and its state without a question, and a refusal fails the call without one. Otherwise it asks the user, in VS Code or in the client with `xdev_confirm`, as `xdevAi.mcp.confirmIn` says. The question names the folder, how far behind it is, and that a step running or waiting in a terminal meanwhile will say the repository changed, since moving HEAD changes what git sees of it. The yes is for that folder: the update is given the folder the question named and refuses, with nothing changed, when another repository was chosen while the question waited (a question in the client waits up to 10 minutes).
- **Audit.** The log has the call and its confirmation, as for every tool, and the update itself with `from`, `to` and MCP as its source, as the command records it with the user as its source.
- **Result.** The state after the update: `folder`, `from`, `head`, `moved`, `branch`, `behind`, `ahead`, `localChanges`, `askedRemote` (false when the remote could not be asked; the clone then moves only to what an earlier fetch brought), `canUpdate`, and `message`. The line of the Squad view is drawn again.
- **A fresh check of the remote.** `xdev_knowledge_status` already asks the remote on every call; its answer now also redraws the line of the Squad view when it changes what the line says.

Checked: unit tests in `test/squad-claude-workers.test.cjs` (Skip step and Finish run, the resumed session in both cases, the headless worker that edits and the ones that read), `test/squad-worker.test.cjs` (`resumeArguments` against the terminal's arguments), `test/squad-view.test.cjs` (the arguments of a resumed terminal, and the comparison when it closes), `test/knowledge-command.test.cjs` (the update for MCP clients, its refusals and the audit log) and `test/mcp-squad.test.cjs` (`xdev_knowledge_update` at each level and with each place of confirmation). Not checked: an e2e step for these; a real Claude Code session resumed with `--resume` and the rules; whether VS Code reports the end of a resumed terminal in every case.

### Changes after the first review of the follow-ups (2026-12-11)

An independent review of the build found five gaps, closed on the same branch; the sections above say what is built now.

1. A session resumed while a step of its role waited in a terminal left the comparison to that step and had none of its own, so what it changed after the step ended was never compared; and a session was taken for any step of its role in its repository. Now every session given the folder is compared when its terminal closes, from the last look that covers it, and a session belongs only to the steps whose workers ran it (section 1).
2. The yes to `xdev_knowledge_update` was not tied to the folder it named (section 4).
3. A session refused the folder because git could not describe it got no rules, though its instructions name the folder (section 1, "Rules without the folder").
4. When saving the session's look on its step failed, the session was left with no comparison. Nothing is saved for a session now (section 1).
5. A moved terminal: VS Code keeps it open; a detached one cannot be told apart from a closed one, and is compared then (section 1).

Checked: `test/squad-claude-workers.test.cjs` (a session kept open after **Mark step done**, a session resumed before its step's terminal opened, a session of an earlier step of the same role after a step was put before it, a terminal without the folder, and the rules without the folder), `test/squad-worker.test.cjs` (the arguments with `closedDirs`, and the arguments of a resumed session passed unchanged through a real `.cmd` script on Windows), `test/squad-view.test.cjs` (the arguments without the folder, and a terminal that cannot open), `test/knowledge-command.test.cjs` and `test/mcp-squad.test.cjs` (a yes for a folder that is no longer chosen).

### Changes after the second review of the follow-ups (2026-12-11)

A second review found four narrow defects and one gap, closed on the same branch; the sections above say what is built now.

1. **Finish run** took its looks before it committed the worktrees and stopped the services, and matched them to steps by index: a step put before the one in the terminal meanwhile left that step without its line, and a session of it that closed meanwhile was not covered. The looks are now taken just before the write and matched by what each step keeps (section 2).
2. **Remove run** compared nothing, so what a session left to its step was never said. It compares now, and the chat says it (section 2).
3. Review feedback checked that no step of the run works only before it read the accounts: a step that started meanwhile got the feedback step put before it, and its result and its session's index were written to the wrong step. The check is now made again in the write that puts the step in.
4. A session that closed between a step's look and its write, or while that write was saved, could be left uncompared or compare from the look it had before. Its look now moves within the write, a look older than a closed session is taken again, and a closing session waits for a write under way (section 1).
5. The rules without `--add-dir` covered only the folder in use; every other folder a worker of the session was given gets them too (section 1).

Checked: `test/squad-claude-workers.test.cjs`, with stand-ins that put a step before the one in the terminal and close a session while **Finish run** commits, close a session during the look of **Mark step done** and while the write of **Skip step** is saved, remove a run after a session left its change to the step, start Review while review feedback reads the accounts, and choose another repository after the session's worker had one. Each of these fails on the build before this change.

## Open questions

Not answered before the build. What was built for each is in brackets; say so if it must change.

1. `include`: only Markdown, or also `.drawio` and `.json`? The repository has 2 and 8 of them. [Built: `**/*.md` by default; the setting takes other globs.]
2. The index sends paths and titles of documents to the operations server. Is that acceptable for every document in `docs/`, or must some folders be left out by default? [Built: everything `include` matches is listed; the dialog of **Choose Knowledge Repository** says that paths and titles are sent.]
3. **Update**: fast-forward on a click, as proposed, or only a warning? [Built: fast-forward on a click.]
4. Does a worker get the whole repository to read, or only the folders in `include`? [Built: the whole repository; `include` only decides what is listed.]
5. Should the repository's `handbook/ai/team-claude.md` still be copied into each `CLAUDE.md` by the install script once this is built, or is the “Team knowledge” section enough? [Nothing changed: the install script is untouched.]
