# xDev AI: SDLC Platform

An AI SDLC platform in VS Code. It takes a change from a GitHub or GitLab issue to a released branch: **Requirements → Design → Plan → Build → Verify → Release**. Claude Code and Codex agents build on git worktrees, quality-gate commands verify the result, and you approve each stage. A report traces each requirement to its tasks, commits, and checks. See [Run an AI SDLC workflow](#run-an-ai-sdlc-workflow).

![The Squad Board: tasks of an SDLC workflow in Backlog, Running, Blocked, Review, and Done](docs/images/squad-board.png)

It also manages Claude Code, Codex, and Gemini CLI accounts, chats with AI providers, and coordinates tasks across API profiles. The extension ID (`xdev-asia.xdev-ai`), commands, and `xdevAi.*` settings are unchanged.

## Installation

Use VS Code **1.104 or later**, or a code-server release that includes VS Code 1.104 or later. Search Extensions for `xdev-asia.xdev-ai`.

- **VS Code Desktop.** Install from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=xdev-asia.xdev-ai).
- **VS Code Remote.** Open your remote workspace and install xDev AI under the remote host in the Extensions view.
- **code-server.** Install from [Open VSX](https://open-vsx.org/extension/xdev-asia/xdev-ai) through the Extensions view or run `code-server --install-extension xdev-asia.xdev-ai` on the server.

For manual installation, download the `.vsix` from [GitHub Releases](https://github.com/xdev-asia/vscode-ai-sdlc/releases) and run **Extensions: Install from VSIX…** in your workspace. On code-server you can also run `code-server --install-extension <path-to-vsix>`.

See what's new under **Extensions → xDev AI → Changelog**, or read the [release history](CHANGELOG.md) on GitHub.

The extension runs on the machine that hosts the workspace. For remote workspaces, that machine needs access to the provider's API and resolves any `localhost` addresses in custom endpoints. [VS Code Remote](https://code.visualstudio.com/api/advanced-topics/remote-extensions) · [code-server installation](https://coder.com/docs/code-server/FAQ#how-do-i-install-an-extension-manually)

The extension ID changed to `xdev-asia.xdev-ai` in v0.2.1. If you installed the v0.2.0 preview (`xdev.xdev-ai`), disable it before using the new version, then add your API profiles and sign in to each Claude Code account again in the new extension.

## Manage AI accounts

Open **xDev AI** in the Activity Bar. The sidebar contains **Terminal Accounts** and **API Profiles**. To move a view to the right, run **View: Move View** from the Command Palette, select the view, and choose **New Secondary Side Bar Entry**.

1. Click **Add AI Account (+)** next to **Terminal Accounts**. Choose **Claude Code**, **Codex**, **Gemini CLI**, or **API Profile**. For a terminal account, give the profile a name and complete sign-in with the provider. Gemini opens its authentication menu in the terminal; since 18 June 2026 Google serves Gemini CLI only to paid Gemini API keys, Vertex AI, and Gemini Code Assist Standard or Enterprise, so a free, AI Pro, or AI Ultra Google account can no longer sign in (Google moved those to Antigravity CLI, which xDev AI does not manage yet). Codex uses device code sign-in on remote hosts and code-server, which requires device code sign-in to be enabled for the account.
2. Select an account to open its terminal. In a multi-root workspace, choose the folder it starts in; the active editor's folder is listed first. Use the **xDev AI** status bar item, **Open AI Terminal** on the Terminal toolbar, or **xDev AI: Choose Account** in the terminal profile menu to pick an account without opening the sidebar.
3. Right-click a terminal account to rename it or sign in again. Click **Check AI Usage** next to a terminal account to open its session and see the provider's usage command. The AI terminals that are open when you close VS Code open again the next time you open the workspace: Claude Code continues the same session, Codex continues the most recent session of the folder, and Gemini CLI starts a new one. Set `xdevAi.restoreTerminals` to `false` to turn this off.
4. In **API Profiles**, click **+** to add a profile. Select a profile to open xDev Chat with it, or right-click it to make it active or edit it.
5. Click the trash icon next to a terminal account or API profile, or use its right-click **Delete** command. Deleting a terminal account closes its matching terminals in the current window and removes the profile directory, including saved sign-in data and CLI history. Deleting an API profile removes its saved key from xDev AI.
6. To move terminal accounts to another machine, open the **...** menu of the Terminal Accounts view and choose **Export Terminal Accounts…**, or right-click one account. Pick the accounts and a passphrase; the `.xdevai` file holds each account's name and sign-in files (not its CLI history), encrypted with AES-256-GCM. On the other machine, choose **Import Terminal Accounts…** and enter the same passphrase. Signing in to one account on two machines can sign one of them out when its token renews. A Claude login kept in the macOS keychain is not in the file; sign in again after importing.
7. To organize many accounts, right-click a terminal account and choose **Edit Account Tags** (for example `work, team-a`), **Edit Account Note** (owner, purpose, renewal date), or **Disable or Enable Account**. Tags show next to the account. A disabled account keeps its sign-in but is left out of the Squad pool and of MCP account picks. The sidebar also shows when each account was last opened.
8. Click **Check Account Health** (pulse icon) on the Terminal Accounts toolbar. xDev AI reads every account's quota again and lists accounts that need sign-in or are nearly out of quota first. Choose one to open or sign in to it. xDev AI also warns once per quota window when an account reaches `xdevAi.quotaAlertPercent` (90 by default, `0` turns it off).
9. Run **xDev AI: Show Audit Log** to see account deletions, imports, exports, and every change made through MCP. The log is a JSON Lines file in the extension's global storage and never holds keys or sign-in data.

Install each CLI on the workspace host. If xDev AI cannot find one, enter its absolute executable path in User Settings or Remote Settings.

| Terminal | Settings key | Usage command |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/setup) | `xdevAi.claudeExecutable` | `/usage` |
| [Codex](https://developers.openai.com/codex/cli) | `xdevAi.codexExecutable` | `/status` |
| [Gemini CLI](https://geminicli.com/docs/get-started/) | `xdevAi.geminiExecutable` | `/stats model` |

Each account has its own configuration directory on the workspace host. The CLIs manage their sign-in, credentials, and history there. Terminal and API profiles are configured separately. [Claude Code authentication](https://code.claude.com/docs/en/authentication#log-in-with-multiple-accounts) · [Codex authentication](https://developers.openai.com/codex/auth) · [Gemini CLI authentication](https://geminicli.com/docs/get-started/authentication/)

### View account quota

The Terminal Accounts sidebar shows each account's 5-hour and weekly usage with its own reset time, and updates as new samples arrive. Hover over **xDev AI** in the VS Code or code-server status bar. The hover lists terminal profiles with the plan name, percentage used, and reset time where available. Click **Refresh quota** to update the hover or open a profile's terminal for its full usage view. API key profiles are managed separately and have no subscription quota in the hover.

- **Codex.** ChatGPT profiles show rate-limit windows from Codex App Server. The extension refreshes these readings periodically in trusted workspaces. [Codex rate limits](https://learn.chatgpt.com/docs/app-server#6-rate-limits-chatgpt)
- **Claude Code.** Open a new Claude session from xDev AI in a trusted workspace. On supported plans, the hover shows the latest quota sample after Claude replies. This uses the session's status line and requires Node.js on the workspace host's `PATH`. If you already use a custom Claude status line, open `/usage` in the terminal. [Claude Code status line](https://code.claude.com/docs/en/statusline#display-usage-limits)
- **Gemini CLI.** Use the account's hover link to open its terminal and enter `/stats model` for model usage and any quota the CLI displays. [Gemini CLI commands](https://geminicli.com/docs/reference/commands/)

### See the whole project on one page

Run **xDev AI: Open Project Overview** from the Command Palette, or click the dashboard icon on the **xDev Squad** view. The page shows what waits for you first (a blocked step, a plan or a stage draft to approve, an account that needs sign-in or is near its quota), then totals, the SDLC workflow stage, every Squad run with its state, each terminal account with its 5-hour and weekly use, the AI terminals of this workspace, the role accounts, MCP, and the newest entries of the audit log. It updates while it is open. Each section has buttons for the common actions: open a terminal or sign in, reopen or close AI terminals, and open the Squad Board, the workflow, memory, skills, project settings, MCP, or the audit log. An AI client gets the same picture with `xdev_overview`.

**Every member on one page.** When the team board is shared (`xdevAi.squad.team.enabled`), the **Team** section lists each member from the team branch, you first: the workflow stage, how many runs work, are blocked, failed, or are done, what waits on that machine (a question, a failed step, a plan or a stage draft to approve), and when the member last published. A board with no update for more than a day is marked as possibly old. **Sync now** fetches the branch at once. The section shows only what each member already publishes for the team board, so accounts, quota, and AI terminals are listed for this window only. A member is identified by their git email: two machines of one person publish to the same entry, and the last one to publish is the one shown.

To see the tasks as cards in columns instead, run **xDev AI: Open Squad Board**, or click the board icon on the **xDev Squad** view.

### Open a terminal with bypass permissions

Right-click a signed-in terminal account and choose **Open AI Terminal with Bypass Permissions**, or choose **xDev AI: Bypass Permissions** from the terminal profile menu. Confirm the mode for the session. Use a trusted workspace, and use a separate VM or container when running Codex without its sandbox.

Claude Code skips permission prompts, Codex skips approval prompts and disables its sandbox, and Gemini CLI uses YOLO approval mode. The option applies to the new terminal and uses the selected account's existing sign-in. Normal terminal and sign-in actions use the CLI defaults. Managed provider policies may restrict these modes. [Claude Code options](https://code.claude.com/docs/en/cli-reference) · [Codex CLI options](https://developers.openai.com/codex/cli/reference/) · [Gemini CLI options](https://geminicli.com/docs/reference/configuration/)

### Sign in to Claude Code from code-server

1. In **Terminal Accounts**, right-click your Claude Code account and choose **Sign In to Terminal Account**. Keep the xDev AI terminal open.
2. Open the URL printed by Claude Code in your browser. If Claude Code shows **Paste code here**, use the URL directly above that prompt. After authorizing in the browser, return to the original terminal and paste the code, then press Enter.
3. Once Claude Code confirms sign-in, xDev AI opens the Claude session in the same terminal and profile. If sign-in exits with an error, the terminal stays open with the original CLI output and retry and status commands.

On the code-server host, check `claude --version` and update Claude Code if your version lacks the manual code prompt. Run `claude update` if you installed Claude Code with its native installer. [Claude Code remote OAuth troubleshooting](https://code.claude.com/docs/en/troubleshoot-install#oauth-login-fails-in-wsl2-ssh-or-containers) · [Claude Code updates](https://code.claude.com/docs/en/setup)

## Coordinate work with Squad

Open **xDev Squad** in the Secondary Side Bar on the right, next to Chat, click **Open Squad** on the Terminal toolbar, or run **xDev AI: Open Squad** from the Command Palette.

### Use one chat for the squad

1. Open **Roles**, select **Lead** and any workers you want to use, and assign an API profile to each. Save each assignment.
2. Open **Chat** and send a request to Lead. If Lead proposes tasks, review the briefs and profiles, then click **Approve and run** or **Discard plan**.
3. Follow the results in the same chat. Use `@Implement`, `@Review`, or `@Tests` to send a message directly to a role. Press **Stop run** to cancel the current run and skip any remaining tasks.
4. To use an assigned terminal profile, select its role in **Chat** and click **Open terminal**.

**The setup is checked before you approve.** Under the tasks of a plan, the plan card lists what is wrong with the setup, so you find out before the run and not after it: allowed-command entries and verify entries that workers do not get (with the reason and the setting), Review on the same account as Implement (not when you have only one account), a command in a brief (written in backticks, such as `` `npm run deploy` ``) that Implement or Tests may not run in that repository, and a service in `xdevAi.squad.services` that is refused. A repository with no verify command is a quiet note that says why its runs cannot be checked (no command set, its own list empty, or entries refused). On Windows, when a task of the plan runs on Claude Code, the check also starts Git Bash once (for a hung start it waits 20 seconds and then says nothing); if it hits the known `add_item … errno 1` fault, approving the plan is refused with that reason until the fault has passed, because a worker would run no command. Everything else only warns. The check runs again when you approve, for the repositories you chose, and the findings are not saved with the run. `xdev_squad_submit_plan` returns the same findings as `preflight` (`running` when the check takes more than 20 seconds; `xdev_squad_status` shows them later). Run **xDev AI: Check Setup** to check every repository of the workspace without a plan.

**On Windows, xDev AI keeps one Git Bash process running.** Git Bash can stop starting for minutes after one of its programs was ended while it started (the `add_item … errno 1` fault, which is in Git for Windows); with one of them already running, this does not happen. Each trusted window therefore starts one idle `bash.exe` when xDev AI activates, and it ends with the window. When it cannot start, xDev AI tries again by itself, the check above has a note, and `xdev_overview` returns the state as `gitBash`. Set `xdevAi.gitBashHolder` to `false` in your user settings to turn it off; a workspace cannot change it.

Roles with an API profile use text APIs for planning, implementation proposals, reviews, and test suggestions, and do not read or edit repository files or run tests. To work on the repository, assign a Claude Code account instead (see [Run Claude Code workers on the repository](#run-claude-code-workers-on-the-repository)). Lead receives recent chat entries. Approved workers receive the original request and their assigned brief. Review and Tests also receive the implementation proposal when the plan includes Implement. Use profiles that are approved for the information you share.

The most recent 60 chat entries and the pending plan are stored in local VS Code workspace state. Reloading VS Code preserves pending approval and completed replies. An interrupted run needs a new request to continue.

### Use Squad in GitHub Copilot Chat

1. Assign API profiles in **xDev Squad → Roles**. Open the **Chat** view in VS Code and select a Copilot agent session with extension tools enabled.
2. In the chat input, type `#` and select **Ask xDev Squad** (`xdevSquadAsk`). Try “Ask xDev Squad to plan an API migration.” To talk directly to a role, try “Ask xDev Squad's Review role to check backward compatibility.”
3. Review the roles, profiles, and briefs in the Copilot reply. Ask Copilot to run or discard the pending Squad plan, using **Manage xDev Squad Plan** (`xdevSquadPlan`) if needed. Choose **Approve and run** in the VS Code dialog to send the tasks. The dialog is required even when Copilot's tool approvals are bypassed. Results return to the same Copilot conversation.
4. If the tools are missing, run **Chat: Open Customizations**, open **Tools**, and check that the xDev AI tools are enabled for the selected Copilot session.

Both interfaces use the same workspace profiles, pending plan, and Squad context. Copilot receives the responses to its Squad tool calls. Each assigned API profile receives the request and context described above. On code-server, open **xDev Squad → Chat** for the same workflow. [VS Code extension tools](https://code.visualstudio.com/docs/agents/run/tools?select-tools-by-harness=copilot-harness#_add-extension-tools-for-the-copilot-harness)

VS Code manages the chat session's agent harness and model picker. To change the native harness, start a new chat and choose a session target. xDev terminal profiles open in their own terminals. Use the API profiles assigned under **Roles** for xDev Squad tool calls in a Copilot session. [VS Code agent harnesses](https://code.visualstudio.com/docs/agents/run/agent-harnesses)

### Ask Squad with @xdev in the Chat view

In VS Code's **Chat** view, write to `@xdev`. A message goes to Squad's Lead; its reply and the plan it proposes appear in the chat with **Approve plan** and **Open Squad Board** buttons. **Approve plan** asks first, then makes the plan's tasks runs; no step starts until you run it.

| Command | What it does |
| --- | --- |
| `/status` | The SDLC stage, the pending plan, the Squad Board counts, and steps waiting for an answer |
| `/start #12`, `/start owner/repo#12`, `/start <issue URL>`, `/start <brief>` | Starts an SDLC workflow |
| `/draft` | Does the current stage's work with its role: a draft, Lead's plan, or the checks |
| `/report` | The SDLC report |
| `/board` | Opens the Squad Board |

`@xdev` needs an extension that provides VS Code's Chat view, such as GitHub Copilot Chat. **xDev AI: Approve Squad Plan** approves the pending plan from the Command Palette too.

### Move tasks on the Squad Board

Run **xDev AI: Open Squad Board**, or click the board button on the Squad view. The board shows the tasks of the plan waiting for approval and the steps of every run in **Backlog → Running → Blocked → Review → Done**. Drag a task to another column, or use its move link:

| Move | Squad action |
| --- | --- |
| A planned task to **Running** | Approves the plan; its tasks become runs |
| A run's next step to **Running** | Starts the step |
| A blocked step to **Running** | Asks for the answer and continues the worker's session |
| A failed step to **Running** | Runs it again |
| A working step to **Backlog** | Stops it |
| A run's next step to **Done** | Skips it |
| A reviewed step to **Done** | Finishes the run and commits its worktree; remaining steps are skipped |

Columns that a task cannot move to are not drop targets, and the board says why. Stopping, skipping, and finishing ask first. **Open in Squad** shows the run in **Chat → Worker runs**.

**Watch a task.** Click a task (or focus it and press Enter) to open its live view beside the board. While the step works, the view lists each file its worker reads or edits and each command it runs, as it happens, with the time the step has worked. When the step has ended, the view shows what the worker did in its last session and the step's result. **Close** or Escape closes it. A worker runs without a terminal, so the view is a log of its actions (the last 300), not a terminal. A step that works in another VS Code window shows no live log here.

### Set up a project from the Squad view

Open **Squad → Project**. **Project setup** edits the project's settings in place: Verify commands, the branch worktrees start from, merge requests, GitLab or GitHub issues, approvals, the team board, and worker limits. Each change is saved to the project's `.vscode/settings.json`. Commit that file so your team gets the same setup.

The tab also reads the build, test, and lint commands the repository declares, without running anything. Supported sources:

- `package.json` (npm, pnpm, yarn, bun)
- Maven, Gradle wrapper, Go, Cargo, .NET, or Python
- a Makefile

**Use GitLab preset…** (**Use recommended settings…** on other hosts) shows the changes it would make, then saves them after you confirm. It sets:

- the detected commands as Verify checks;
- worktrees starting from the remote's default branch;
- GitLab merge requests through push options;
- approvals by a person, and a stop at usage limits;
- the shared team board.

### Share the Squad Board with your team

Set `xdevAi.squad.team.enabled` to `true`. The first time, xDev AI asks before it shares anything. Each member's board is then kept on the branch `xdev-squad` of the repository's `origin` remote. No server is needed: the branch works on any git host the members can push to, such as GitHub, GitLab, or a self-hosted server.

- **What is shared:** run titles, the first line of each task, step status, workers' questions, the pending plan, and the draft of the SDLC stage waiting for approval.
- **What is not shared:** prompts, transcripts, diffs, profiles, and accounts.
- **How members are identified:** by a hash of their git email.

The **Team** section of the Squad Board shows teammates' tasks in the same columns. On a teammate's board you can do three things:

| On a teammate's board | What runs on their machine |
| --- | --- |
| Move a planned task to **Running** (**Approve plan**) | Approves their plan |
| Move a blocked step to **Running** (**Answer…**) | Continues the step with your answer |
| **Review and approve &lt;stage&gt;…** | Approves the stage draft you read, if it has not changed since |

Each request is checked against the owner's current board. By default the owner is asked before it runs. To change this, set `xdevAi.squad.team.teammateApprovals`:

- `ask` (default): ask the owner before running a teammate's request.
- `apply`: run the request without asking.
- `ignore`: leave teammates' requests unanswered.

With `ask`, a waiting request can also be answered away from VS Code. An MCP client with Squad `run` lists the waiting requests with `xdev_squad_team_requests` and answers one with `xdev_squad_team_answer`. Applying or declining always asks you first, in the client or in VS Code. A request answered there is no longer asked about in VS Code. A request the teammate withdraws, or one that no longer fits the board, stops waiting.

Requests and their results are written to the audit log.

| Setting | Default | |
| --- | --- | --- |
| `xdevAi.squad.team.remote` | `origin` | The remote that holds the branch |
| `xdevAi.squad.team.branch` | `xdev-squad` | Data files only, with their own history; commits say `[skip ci]` |
| `xdevAi.squad.team.syncSeconds` | `60` | How often teammates' boards are fetched; your own changes are published about 5 seconds after they happen |

The branch must accept pushes from members:

- **GitLab:** a member needs the Developer role, and `xdev-squad` must not match a protected-branch rule that blocks Developers. Push rules such as signed commits or a commit message pattern also apply to these commits.
- **GitHub:** a branch protection rule or ruleset that matches `xdev-squad` must allow members to push.

xDev AI never touches your working tree, index, or current branch when it reads or writes the team branch.

### Run an AI SDLC workflow

![The Workflow tab at the Verify stage: two checks passed, ready to approve](docs/images/sdlc-workflow.png)

A workflow takes one change from requirements to a release commit: **Requirements → Design → Plan → Build → Verify → Release**. Plan, Build, Verify, and Release do real work in Squad: a Squad plan, worker runs on a git worktree, check commands, and a commit of the release notes. They do not stop at text.

1. Open **xDev Squad → Workflow** or run **xDev AI: Open SDLC Workflow**. Enter the project brief, an issue, or both, and click **Start workflow**. To start from a spec, see [Write specs with GitHub Spec Kit](#write-specs-with-github-spec-kit). An issue can be a GitHub or GitLab issue URL, `owner/repo#12`, or `#12` for the workspace's `origin` remote. Its title, link, labels, and body become the brief, and its task list or "Acceptance criteria" bullets become the first Requirements draft.
2. **Requirements.** Click **Draft with AI**, or write the result yourself, with one requirement per line in the form `REQ-1: …`. Click **Approve stage**. xDev reads the requirement ids for traceability.
3. **Design.** Draft and approve in the same way. A Claude Code or Codex account on Lead reads the repository (read-only) to draft. An API profile drafts from the text alone.
4. **Plan.** Click **Plan with Lead**. Lead receives the brief, requirements, and design, and proposes Squad tasks that start with the requirement ids they cover. Review the plan in **Chat** and approve it there. This completes the Plan stage and links the run to the workflow. An AI client can do the same with `xdev_squad_submit_plan` and `"workflow": true`.
5. **Build.** Run each step of the linked run under **Chat → Worker runs** (see [Run Claude Code workers on the repository](#run-claude-code-workers-on-the-repository)). When the run finishes and commits its branch, Build completes by itself.
6. **Verify.** Click **Run checks**. xDev runs each command in `xdevAi.sdlc.verifyCommands` (for example `npm test`, `npm run lint`) in every worktree of the run. When the setting is empty, it uses the allowed worker commands that look like checks. When the checks of a repository come from the workspace's settings file (`.vscode/settings.json` or a workspace file), whichever of these settings supplies them, they run only after you read them and agree on this computer (**xDev AI: Review Workspace Commands**), and again when they change. Until then the checks of that repository run nothing and give one failed check that names the setting. While `xdevAi.sdlc.verifyCommands` is empty, a new allowed command that looks like a check asks again. Checks in your own user settings run without a question. You can approve only when every check passes. Otherwise, fix the failure and run the checks again, or click **Approve with failing checks**. The workflow records that override.

   In a workspace with several folders, give each repository its own checks in `xdevAi.sdlc.repositoryVerifyCommands`, keyed by the path or folder name of a folder after the first, and by `"."` for the **first folder**: its own name never matches (the same holds for `xdevAi.squad.repositoryAllowedCommands`). A repository's list **replaces** `xdevAi.sdlc.verifyCommands` for that repository. An empty list means it has no checks, and a run of a repository with commits and no check stays "not checked", so merging and pushing it warn. A repository without a list uses `xdevAi.sdlc.verifyCommands`, so every such folder runs the same commands; in a folder after the first, the fallback to allowed commands is only that folder's own `repositoryAllowedCommands`. A list with a command that cannot be used (a pipe, a chained command) is ignored as a whole, and **Squad → Project** says so. With several folders, **Squad → Project** lists each folder with its checks and where they come from.

   ```json
   // Folders: ai-studio (the first), then vscode-ai-sdlc
   "xdevAi.sdlc.repositoryVerifyCommands": {
     ".": ["pytest", "ruff check ."],
     "vscode-ai-sdlc": ["npm test", "npm run lint"]
   }
   ```
7. **Release.** Draft the changelog entry, or click **Draft from results** when Lead has no account. Approving writes the entry to `CHANGELOG.md` on the run branch and commits it. Then use **Push & MR** on the run.
8. For a workflow started from an issue, the release commit ends with `Closes owner/repo#N`, so merging the branch closes the issue (`xdevAi.sdlc.closeIssueOnMerge`). The issue gets a comment when Release is approved: branch, commit, requirement coverage, and checks. It gets another with the merge request link after **Push & MR** (`xdevAi.sdlc.issueComments`). xDev AI reads and comments through the GitHub CLI (`gh`) or GitLab CLI (`glab`) on the workspace host with their own sign-in (`gh auth login`, `glab auth login`) and keeps no token. Set `xdevAi.sdlc.githubCli` or `xdevAi.sdlc.gitlabCli` when the CLI is not on `PATH`. A failed comment is shown under the issue in **Workflow** and does not undo the stage.
9. Click **Open report**, or run **xDev AI: Open SDLC Report**, for a Markdown report. It lists each stage and who approved it, a requirement → task → status matrix, branches and commits, check results, and release commits.
10. **Evidence file.** When Release is approved, xDev AI keeps an evidence file of the release as the shared artifact `Evidence · <workflow title> · <date>`, and writes `evidence_written` with its SHA-256 to the audit log. A person outside the team can check the release with it. It is written from xDev AI's records, not by an agent, and has these parts:
   - **Summary**: issue, title, start and release dates, release commits, total cost, and tries.
   - **Requirements**: each `REQ-n` with its tasks and their state, the branches and commits of the runs that hold those tasks, and the check state of each run.
   - **Gates**: each stage approval, plan approval, merge, push, and deploy, in order of time. Each row says who said yes, when, and where (VS Code or MCP), and whether the gate went ahead on a run that was not checked or whose checks failed. The person is the `git config user.name` of the repository when the gate was recorded: the run's repository for its plan, merge, push, and deploy, and the workspace's first folder for a stage. A yes from the team board names the teammate, and a stage that Squad completed by itself says so. git gets at most 3 seconds to answer; without its answer, the gate says "no name in git".
   - **Checks**: the Verify results, as in the report.
   - **What is not covered**: requirements without a finished task, runs that are not checked, and gates without a recorded person. A run or a stage from before xDev AI kept who and where says "not recorded". This part is always there, and says "Nothing." when nothing is open.

   The Markdown ends with the SHA-256 of the JSON form, so the two forms can be shown to belong together. **xDev AI: Export Evidence File** saves both forms (`evidence-<id>-<date>.md` and `.json`) to a folder you pick, at any stage; before Release, the file is headed "Draft: not released". A failure to save the artifact does not stop the release: the chat says so. The file is not committed to the repository.

A Plan or Build result made outside Squad can be approved by hand with **Approve result made outside Squad**. Checks run only in a trusted workspace, each for at most `xdevAi.sdlc.checkTimeoutMinutes` (15 by default). They get the project `.env` values configured for Tests (`xdevAi.squad.workerEnvFiles`). A workflow started before version 0.26 keeps its five text stages until you reset it.

Each AI draft sends the project brief, excerpts of earlier approved results, the requirements, and enabled workspace skills to the role's account or API provider. In Copilot Chat, `#xdevSdlc` shows the current stage or advances it. Over MCP, `xdev_workflow_status`, `xdev_workflow_advance`, `xdev_workflow_report`, and `xdev_workflow_request_approval` drive the same workflow, and `xdev_workflow_metrics` reads what each change took: its lead time from request to merge request, worker time, wait, AI cost, tries, and check. `xdev_workflow_evidence` reads the evidence file: the Markdown, or the JSON with `"format": "json"`. Each workspace keeps one current workflow, with a reset action to start another.

If VS Code reports that the workflow command is missing after an update, check **Extensions** for the installed xDev AI version on the workspace host, then run **Developer: Reload Window**. To diagnose a failed activation, open **Output** and select **Log (Extension Host)** or **Log (Remote Extension Host)**.

### Write specs with GitHub Spec Kit

[GitHub Spec Kit](https://github.com/github/spec-kit) writes a spec, a plan, and tasks for each feature under `specs/<feature>/`. xDev AI sets it up and starts a workflow from its spec.

1. Install the `specify` CLI on the workspace host: `uv tool install specify-cli` ([installation](https://github.github.io/spec-kit/installation.html)).
2. Run **xDev AI: Set Up GitHub Spec Kit**. Choose the folder and the agent: Claude Code, Codex, or Gemini CLI. A terminal runs `specify init --here --integration <agent> --script ps|sh`, or `specify integration install <agent>` when the folder has `.specify` already. Answer its questions there; it asks before it writes into a folder that has files.
3. In an AI terminal, write the spec with `/speckit.specify <what to build>`. Optionally run `/speckit.clarify`, `/speckit.plan`, and `/speckit.tasks`. The exact command names depend on the Spec Kit version and the agent.
4. Run **xDev AI: Start SDLC Workflow from Spec** and pick a spec from the first workspace folder, the one Squad works in. The spec becomes the brief, with `plan.md`, `tasks.md`, and other files of the feature folder named, so agents can read them. Its `FR-###` and `SC-###` items become the first Requirements draft (`REQ-1: FR-001 …`). Review the draft and approve it as usual. When the spec still has `[NEEDS CLARIFICATION]` markers, the draft says how many.

Over MCP, `xdev_workflow_start` with `"spec": "specs/001-feature/spec.md"` (or `"001-feature"`) does the same. The spec path must stay inside `specs/`.

### Run Claude Code workers on the repository

Assign a **Claude Code** terminal account (instead of an API profile) to a role under **Roles**. A **Codex** account works too; see [Run Codex workers on the repository](#run-codex-workers-on-the-repository) for what differs. **Use for all roles** under the profile gives every role the same account; a fresh workspace also offers this in Chat. That role then runs Claude Code headless (`claude -p`) under the account's own sign-in, and can read the repository and, for Implement and Tests, edit files and run allowed commands. A Claude Code account on Lead plans with the same subscription, without file tools.

1. Open a workspace folder that is a git repository with at least one commit, or a folder that holds several repositories.
   In a workspace with several folders, Squad works in the repositories of every folder. Those of the first folder keep their names (`.` or a path below it); those of another folder are named after it, such as `tools` or `tools/api`, and settings keyed by repository use these names. Squad's Lead works in the first folder and can read the others. **Set up for this folder** on the MCP tab, CodeGraph, specs, and the operations web still use the first folder.
2. Send a request to Lead and review the plan. Each task shows whether it runs as **Claude Code** or **Text API**, and the plan shows the spending cap and allowed commands. In a folder with several repositories, each Claude Code task shows its **Repository**. Lead picks it (a backend API and the screen that calls it get one Implement task each); otherwise xDev suggests one from the brief. Change it before approving.
3. Click **Approve plan**. This runs nothing yet. It lists the steps under **Worker runs** and, for Claude Code steps, creates a git worktree on a new local branch `xdev/squad/<id>` in each repository the tasks use, so your checkouts are not changed.
4. You control every step. Edit the brief of the current step, then choose:
   - **Run headless**: Claude Code runs the step once (`claude -p`) and stops. Implement edits, Review reads the diff, Tests adds and runs tests. Text API steps show **Ask API** instead.
   - **Open in terminal**: an interactive Claude Code session opens in the worktree under the role's account, with the brief as its first message. You drive it and approve its actions. Click **Mark step done** and add a short summary for later steps.
   - **Skip step**, or **Finish run** to stop early.

   No step starts another. Each step receives the request, its brief, short summaries of earlier steps, and shared memory, not full transcripts.
5. When the last step is done, or when you click **Finish run**, xDev commits the worktree to its branch, locally. Click **Changes** to review each changed file in the panel, open it in the diff editor, or **Discard** it. Use **Full diff**, **Merge** (local, asks first), **Open folder**, **Resume … session** to continue a headless step interactively, or **Remove** to delete the worktrees and local branch.
6. Not right yet? Under **Changes**, write what to change in **Request changes** (click **Comment** on a file to start a line). Implement gets it as a new step in the same worktree; a finished run reopens and commits again on the same branch.
7. Click **Push & MR** to push the branch of every committed repository. xDev asks for the target branch (default `xdevAi.squad.mergeRequestTarget`, else the remote's default branch) and shows the remote and the number of commits before pushing. On GitLab it opens or updates a merge request with git push options, so no API token is needed; **Open MR** opens it. Other remotes are only pushed (`xdevAi.squad.mergeRequests`).

**Answer a worker that is stuck.** A headless worker cannot ask you during its run. When it lacks a fact it stops with the status blocked and a question, shown on the step. Write the answer and click **Send answer**: the worker continues in the same Claude Code session, so it keeps what it had read. You can still edit the brief and run the step again, which starts over.

**Read what a worker did.** **Transcript <role>** on a run opens the session as a document: what the worker was asked, what it said, each file it read or edited, each command, and what failed. Its reasoning and the work of sub-agents are left out. It works for Claude Code and Codex sessions. **Resume <role>** opens the same session in a terminal.

**What a worker can reach.** A worker reads its worktree, your checkout of the same repository, and the shared artifacts. It edits files only in its worktree. Reading or writing anywhere else is denied and shown in the run. No worker can read the folder of another account, or the sign-in files of its own. These rules cover Claude Code's file tools; a role you allow every shell command (`"*"`) can still reach other files through the shell, so allow only the commands the work needs.

**Measure it.** Each step shows its time, cost, and retries, and each run its time to commit. Above Worker runs, a 30-day summary shows the number of runs, the median time to commit, the share of steps that passed first time, files changed, and cost.

**See the squad at work.** The team board at the top of Chat shows each role's account and state: proposed, up next, working, done, blocked. While a headless step runs, a live feed lists the files it reads and edits and the commands it runs, with a timer. A short notice appears when a step ends.

**Work faster in large workspaces.**

- **CodeGraph.** When the workspace folder has a CodeGraph index (`.codegraph/`), Lead receives an excerpt of the relevant symbols and call paths before planning, so briefs name concrete files. Workers may run `codegraph explore`, `node`, and `query`. The lookup gives up after `xdevAi.squad.codegraphTimeoutSeconds` (20 by default); a very large index can need 60–90 seconds per query. A stale index lock clears with `codegraph unlock`. Turn it off with `xdevAi.squad.codegraph`.
- **Repository instructions.** Workers run inside the chosen repository's worktree, so Claude Code loads that repository's `CLAUDE.md` and `.claude/skills`. When a task names an existing screen or file as a model, Implement reads it first and mirrors its structure.
- **Focused tests.** Review and Tests receive the run's changed files. Tests runs only the tests that cover them, and the whole suite only when shared code changed. Add your test commands, such as `npx vitest run`, to `xdevAi.squad.workerAllowedCommands`, and commands for one repository to `xdevAi.squad.repositoryAllowedCommands`:

  ```json
  "xdevAi.squad.repositoryAllowedCommands": {
    "services/billing-api": ["dotnet build", "dotnet test"],
    "web-portal": ["npx vitest run", "npx tsc --noEmit"]
  }
  ```

  A repository's list **adds to** `workerAllowedCommands` and never replaces it. VS Code itself does not merge one list across scopes: a `workerAllowedCommands` value in the workspace settings replaces your user value. **Squad → Project** shows each setting with its scope.

- **Commands in a folder of a monorepo.** Give the folder with `cwd`, or write `cd FOLDER && COMMAND`. Both forms mean the same:

  ```json
  "xdevAi.squad.workerAllowedCommands": [
    "npm test",
    { "cwd": "api", "command": "python -m uv run --python 3.14 pytest" },
    "cd web && npm run lint"
  ]
  ```

  The worker is told to run `cd api && python -m uv run --python 3.14 pytest` exactly as listed. Claude Code's permission rule covers the command part (`Bash(python -m uv run --python 3.14 pytest:*)`), and Claude Code allows the `cd` into a folder of the worktree.
- **Entries a worker does not get.** An entry with a pipe, a redirect, `;`, a backslash, quotes, or PowerShell syntax is left out, because Claude Code checks each part of a chained command on its own. **Squad → Project** lists each entry under **Not given to workers** with the reason. Through MCP, every task of `xdev_squad_submit_plan` and `xdev_squad_approve_plan`, and every step of `xdev_squad_run`, carries `effectiveAllowedCommands` (what the worker gets) and `droppedCommands` (each left-out entry, its setting, and the reason).
- **Prepare each new worktree.** A new worktree has no virtual environment or build output. `xdevAi.squad.worktreeSetupCommands` runs once in each new worktree, before its first worker, with the same entry forms. Give one list for every repository, or one per repository:

  ```json
  "xdevAi.squad.worktreeSetupCommands": {
    "ai-studio": [{ "cwd": "api", "command": "python -m uv sync" }, { "cwd": "web", "command": "npm ci" }]
  }
  ```

  The run shows each command's exit code and the end of its output. A failing command fails the step, with the command and its output in the step's summary, and no worker starts. Fix the command and run the step again. A repository's list from the workspace's settings file runs only after you read it and agree on this computer (**xDev AI: Review Workspace Commands**), as for a service: until then a step in that repository fails before its worker, and a plan for it is not approved. Setup commands do not run in an untrusted workspace.
- **Give the tests a service.** Tests that need a database cannot run in a worktree that has none. `xdevAi.squad.services` starts a service for each run, keyed by the repository's path or folder name (`"."` is the workspace's first folder):

  ```json
  "xdevAi.squad.services": {
    "ai-studio": {
      "start": "docker compose -p xdev-${runId} up -d db",
      "ready": "docker compose -p xdev-${runId} exec -T db pg_isready",
      "stop": "docker compose -p xdev-${runId} rm -sf db",
      "env": { "DATABASE_URL": "postgres://app@localhost:5432/test_${runId}" }
    }
  }
  ```

  `start` runs once in the repository's worktree before the first step of the run; `ready` runs every 2 seconds until it exits 0 or `readySeconds` (60 by default, at most 600) are over; `stop` runs when the run is finished or removed. If `start` fails or `ready` never passes, the step does not start and its summary names the command and the end of its output. `env` is given to every worker of the run in that repository, over a `.env` value of the same name, and the worker is told the names, never the values. The verify commands (**Run Checks**, `xdev_squad_verify`, the Verify stage) get the service as well: one that the run has running is used, otherwise it is started for the checks and stopped after them. In all four, `${runId}` is the first 8 characters of the run's id, so a database name can be unique per run; nothing else is expanded. The commands follow the rules of the allowed commands (one command, no pipes, quotes or redirects). When the workspace's settings file supplies the commands of a repository, xDev AI runs them only after you read them and agree on this computer (**xDev AI: Review Workspace Commands**). A changed command asks again. A service that is running is stopped with the `stop` you agreed to when it started. An entry in your own user settings runs without a question. With `xdevAi.mcp.confirmIn` set to `client` you can agree through your AI client; you then read what the client shows you. Until you agree, a step in that repository fails before its worker starts, its checks give one failed check, and a plan for it is not approved: the setup check says so. The question shows the names of the variables, never their values; xDev AI keeps a keyed hash of each value, so a changed value asks again. **xDev AI: Withdraw Agreement to Workspace Commands** takes the agreement back for this workspace, for the services, the worktree set-up and the check commands. A service that an older xDev AI started has no kept `stop`: until you agree, Remove is refused, and **Remove and leave the service running** removes the run without stopping it. Such a run is never removed to make room for a new one: approving a plan or combining runs is refused until you agree or remove it. **Clean up…** leaves it out and says why. `stop` and a later `start` run files of the worktree, which a worker may have changed. Give each run its own Compose project with `-p xdev-${runId}`: without it Compose names the project after the folder, and runs that use alike-named folders would share one database. A service that is still running is asked with its `ready` command before each step and before the checks, and is started again when it does not answer. The commands, the time limit and Stop end `start` as they end any check, but a process that `start` left running is not ended with it. Finish, Remove and the other changes to a run wait while its checks run. On Windows, names of variables are compared without regard to case. A service should run detached with a log of its own (a wrapper script, or `docker compose up -d`): the record of a started service survives a window reload, but a service that writes to the output it got from `start` can end when the window reloads, and `ready` then starts it again at the next step. A start that its time limit ends gets one `stop`, a `stop` that fails is kept as the problem of the service on the run, and the values of `env` that are 4 characters or longer are hidden as `<NAME>` wherever the output of a service command is kept or shown. A name such as `PATH`, `HOME`, `NODE_OPTIONS`, `ANTHROPIC_*` or `CLAUDE_*` in `env` leaves the whole entry unused, and the chat says why. xDev AI does not start containers itself, and nothing runs in an untrusted workspace.
- **Commit messages.** Implement writes the commit message of its change. It follows `xdevAi.squad.commitConvention` (for example `Conventional Commits: type(scope): subject`), else the repository's `CLAUDE.md`, `CONTRIBUTING.md`, or `git log`. A run without one is committed with its title. xDev adds the lines of `xdevAi.squad.commitTrailers`, such as `Co-Authored-By: Name <mail>`, to the commit of each run and to the release commit, without repeating a line that is already there. Merge commits get no trailers.

**Spend fewer tokens.**

- **Chat sessions.** Click **New chat** for a new topic. Each chat keeps its own entries and its own Lead session; switch chats from the list above the team board. Worker runs are shared by all chats.
- **Lead keeps its session.** With a Claude Code account on Lead, later turns of a chat continue the same session (`xdevAi.squad.leadSessionTurns`, 20 by default). They send only the new message, what workers reported since Lead's last reply, and context that changed. `0` starts every turn fresh.
- **One message can run the plan.** By default you approve each plan and start every step (`xdevAi.squad.planApproval`: `manual`, `xdevAi.squad.approver`: `human`). Set `planApproval` to `auto` and `approver` to `ai` in your user settings to have Lead's plan start at once and each passing AI review start the next step, up to a local commit. Blocked steps, requested changes, merging, and pushing still wait for you.
- **Lead picks a model per task.** Squad's own Lead, and a lead that plans through MCP, may set a model on each Claude Code task: a cheaper one for simple work, a stronger one only where it is needed. Tasks without a choice use the role's configured model. Lead decides, so check the model shown on each task before you approve the plan.
- **Spread steps over accounts.** Set `xdevAi.squad.accountPool` to `roundRobin` or `quota`, and list the accounts in `xdevAi.squad.poolAccounts` (empty uses every Claude Code account; a Codex account is in the pool only when you name it, and by its id when a Claude Code account has the same name):

  ```json
  "xdevAi.squad.accountPool": "quota",
  "xdevAi.squad.poolAccounts": ["dev-1", "dev-2", "dev-3"]
  ```

- **Keep going when an account runs out.** Set `xdevAi.squad.onUsageLimit` to `switch`. A worker step whose account reaches a usage limit of its plan then runs again under another account, in the same worktree, and the run says which account took over from which:

  ```json
  "xdevAi.squad.onUsageLimit": "switch",
  "xdevAi.squad.poolAccounts": ["dev-1", "dev-2", "codex-1"]
  ```

  The accounts named in `xdevAi.squad.poolAccounts` may take over; with no names, every other enabled account of the same CLI. Lead's account comes after every other account, so an AI review stays independent; before it, an account of the same CLI comes first, then the one with the most quota left. An account that reached its limit is not asked again for 30 minutes. The new account starts a fresh session and is told to check the changes already in the worktree and finish the task. When a step moves between Claude Code and Codex, the model chosen for it is dropped and the other CLI uses its own. Without the setting, or when no account is left, the step fails with the CLI's message and you decide. A step that fails after another account took it over goes back to the account it was planned for. Lead and the AI review keep their own account.

- **Run independent tasks at the same time.** Several runs can be open, and up to `xdevAi.squad.maxParallelRuns` of them (3 by default, 8 at most) may have a step working at once. Each run has its own worktree and branch, so their workers do not touch each other's files. Start a step in one run while another works; each working run shows its own live feed and a **Stop this run** button. When Lead marks a plan **parallel**, approving it makes one run per task, and with automatic start they begin together. Use it for tasks that do not need each other's changes; you review, merge, and push each run on its own. Combine it with the account pool so each task uses a different account's quota. Set `1` to run one step at a time.
- **Combine parallel runs.** When two or more runs of a parallel plan are finished, **Combine N runs** merges their branches into one new run on its own branch and worktree, in the order of the plan. A run whose changes conflict with one merged before it is left out, its conflicting files are listed, and nothing of it stays in the new branch. The combined run has a Review and a Tests step, when those roles have an account, to check the changes together. You then merge or push one branch instead of several.
- **Resolve the conflicts of a run that was left out.** **Resolve conflicts** on the combined run adds an Implement step for each run that was left out. The step opens the merge of that run's branch in the combined worktree, and the worker edits the conflicting files so that both changes are kept. Squad commits the merge only when no conflict marker is left in any conflicting file. Otherwise, and when the step is stopped or fails, it undoes the merge: the worktree goes back to the commit before it, files the worker created are removed, and the run stays left out. Work that earlier steps left uncommitted is committed first, so undoing loses nothing. A worker that cannot tell which side is right asks you, like any blocked step. A conflict that editing text cannot settle, such as a file one change deleted or a binary file, is refused with the file named; merge that branch by hand. The step works headless only, because Squad opens and commits its merge. Read the result under **Changes** before you merge: the worker decided how the two changes fit together. The step uses Implement's account, or the account that made the change when Implement has none.
- **Feedback continues the session.** **Request changes** resumes Implement's earlier session and sends only your feedback (`xdevAi.squad.resumeFeedback`).

**Several windows.** Roles, runs, memory, and skills are shared by every window that opens the workspace, also across browsers in code-server (a file in the extension's global storage). While one window runs a step, the others show it and wait; if that window closes, the run is reported as interrupted.

**Manage each project.** Open **xDev Squad → Project** (or **xDev AI: Open Squad Project Settings and Storage**). It lists this project's repositories and Squad settings, marks the ones set in the project's `.vscode/settings.json`, and opens that file with **Edit project settings**. Roles, runs, memory, skills, and settings are kept per project.

**Give workers MCP servers.** Workers never load your own MCP servers. To let them use one, such as a read-only database or documentation server, click **Add server** under **MCP servers for Squad workers** on the MCP tab, pick a server from the project's `.mcp.json`, list the tools workers may call, and pick the roles. It is saved in the project settings:

```json
"xdevAi.squad.mcpServers": {
  "postgres-dev": { "tools": ["query", "list_tables"], "roles": ["Lead", "Implement"] },
  "docs": { "type": "http", "url": "https://mcp.example.com/mcp", "tools": ["*"] }
}
```

Without `command` or `url`, the server of the same name in `.mcp.json` is used. Workers can call only the listed tools (`"*"` allows all tools of a server, so keep it for read-only servers); any other tool call is denied and shown in the run. Roles default to Lead, Implement, and Tests. AI reviews never get MCP servers. Server definitions, which can hold tokens, reach Claude Code in a private temporary file, not on the command line. The same holds for every headless run: the prompt goes to Claude Code's standard input and the role instructions in a private temporary file (`--append-system-prompt-file`). On Windows, a Claude Code installed as a `.cmd` script starts through `cmd.exe`; a run whose paths or arguments contain `% & | < > ^` or a line break is refused there, so set `xdevAi.claudeExecutable` to a `claude.exe` in that case. The setting is ignored in untrusted workspaces.

A stdio server starts in the worker's worktree. If it reads data folders or writes logs relative to its working directory, set those paths as absolute paths in `env`; otherwise it cannot find its data, and its log files show up in the run's changes. For a server that also has data tools, list only the tools workers need, for example its schema tools, and keep tools that return personal data out of the list.

**Give workers the project's `.env`.** A worktree is a clean checkout, so untracked `.env` files are missing and tests that need them fail. List them per repository:

```json
"xdevAi.squad.workerEnvFiles": {
  "services/ops": [".env"],
  "services/studio": ["api/.env"]
}
```

When Implement or Tests starts, Squad reads these files from your checkout and sets their variables in the worker's environment, so allowed commands such as `uv run pytest` see them. The values are not copied into the worktree, not put in the prompt (the worker gets only the names), and not shown in the panel. No role may read the files: Squad adds a Claude Code deny rule for each. Workers run only allowed commands, so they cannot print the environment unless an allowed command does; a failing test that prints a connection string still ends up in the run's output. Variables that would change the worker itself (`ANTHROPIC_*`, `CLAUDE_*`, `OPENAI_*`, `PATH`, `HOME`, `NODE_OPTIONS`, …) are skipped. Keep the files themselves in your secret store (for example Vault) rather than in Squad's sync folder.

**Ask for a deploy.** Describe how each repository deploys:

```json
"xdevAi.squad.deployTargets": {
  "services/api": { "from": "dev", "to": "build-dev" },
  "services/studio": { "from": "main", "health": "https://studio.dev.example.com/healthz", "open": "https://studio.dev.example.com" }
}
```

On a pushed run, **Deploy** fetches the branches and shows, per repository, how many commits `from` has that `to` lacks and whether the run's merge request is merged into `from` yet (a squash merge is not detected). After you confirm, it opens a GitLab merge request from `from` into `to` (through a temporary `xdev/deploy/<id>` branch, removed when merged); merging it starts your pipeline. Without `to`, merging into `from` is the deploy and only the health check runs. **Check health** calls the `health` address from the extension host and shows the HTTP status on the run. Squad merges nothing.

**Which version runs.** After a deploy, the window that asked for it follows it in GitLab with [`glab`](https://gitlab.com/gitlab-org/cli) (`xdevAi.sdlc.gitlabCli`, signed in with `glab auth login`), once a minute for 2 hours. It reads the deploy merge request, or without `to` the run's own merge request into `from`: until it is merged, the deploy waits; closed without a merge, it ends. Then it reads the pipeline of the commit the merge left on the branch (`glab api projects/<project>/pipelines?sha=…&ref=…`): while it runs, the deploy is deploying; a failed, canceled or skipped pipeline ends it. When the pipeline passed, this run's version is live, and only then is the `health` address called: a 2xx means it is up, anything else that it is down, called again each minute until the 2 hours end. A merge with no pipeline 15 minutes later counts as the deploy. Without `glab`, for a merge request that is not on GitLab, with a merge request link it cannot read, or after three errors in a row from GitLab, which version runs is unknown and the watch ends. **Check health** and `xdev_squad_health` start a watch that stopped again. `xdev_squad_run` returns the state of each deploy, and why it is unknown.

`open` is the address a person opens for the deployed app: an `http` or `https` address without a user name or password, of at most 300 characters. Another value is ignored, and **Squad → Project** says why. The run on the operations web then shows the address under **Bản đã deploy** with the state of the deploy, and a QR code of it only when this run's version is live and the health address answers 2xx; before that, the link alone, so nobody scans a code that leads to the version before the run. The address is that of the environment (`dev`, for example), so it also holds what else was merged there. `xdev_squad_run` returns it with the deploy of each repository.

**Keep the disk from filling up.** The Project tab shows free disk and, after **Check storage**, the size of each run's worktrees, unused worktree folders, worker transcripts, and Squad state. **Clean up…** lists what can go: runs whose work is merged or pushed, unused worktree folders (unmerged branches are kept), and transcripts of removed runs. Squad also:

- removes a run whose work is merged or pushed, with nothing committed since, after `xdevAi.squad.cleanupAfterDays` (7 by default; pushed branches stay on the remote);
- keeps 10 runs per project; the oldest run makes room only when its work is merged or pushed;
- refuses to create worktrees or start a step when less than `xdevAi.squad.minFreeDiskGb` (2 GB) is free;
- deletes a run's worker transcripts when the run is removed: the Claude Code transcripts of its worktrees and the session files of its Codex steps.

Linked folders such as `node_modules` are shared with your checkout, not copied. Memory is capped at 200 notes and about 3,000 characters per prompt.

**Clean up worktrees outside Squad's storage.** Worktrees from older versions can stay in your repositories. Run **xDev AI: Clean Up Squad Worktrees** from the Squad view menu to list leftover `xdev/squad/*` worktrees, pick the ones to remove, and delete their branches when merged. Unmerged branches are kept.

A step that reports **blocked** or fails waits for you. You can run it again with a new brief, open it in a terminal, or skip it. Headless steps deny commands outside the allowed list without prompting and list them in the chat. Each role always uses the account you assigned; xDev never switches accounts by itself.

**Let AI approve steps.** Before approving a plan, choose **Who approves each step** (default from `xdevAi.squad.approver`, `human` unless you change it):

| Option | After a step finishes |
| --- | --- |
| **You** (`human`) | The run waits for you. |
| **AI reviews, you start the next** (`ai+human`) | Lead's account reviews the step and shows **pass** or **changes requested** with a reason. You start the next step. |
| **AI** (`ai`) | A passing review starts the next step. A request for changes, a blocked step, or an error stops and waits for you. |

The reviewer is the account assigned to Lead and must differ from the account that did the step; otherwise the step waits for you. Every reviewer is sent the worktree's uncommitted changes as xDev measured them with git (up to 200 files and 60,000 characters of patch), next to the worker's own summary, and is told to judge the changes. A Claude Code reviewer can also read the worktree with read-only tools; an API reviewer sees only what it is sent, so changes too large to send in full are never passed by it and wait for you. If the changes cannot be read, the review asks for changes. Each step is reviewed once and never retried automatically. You always start the first step, and merging and pushing always wait for you. The **AI** option runs several steps without anyone watching, so keep the budget cap and allowed commands tight and check your provider's terms for unattended use.

| Setting | Default | Purpose |
| --- | --- | --- |
| `xdevAi.squad.workerAllowedCommands` | `npm test`, `npm run build`, `npm run lint` | Command prefixes Implement and Tests may run, as text or `{ "cwd", "command" }`. Read-only git is always allowed. |
| `xdevAi.squad.repositoryAllowedCommands` | `{}` | Commands per repository, added to `workerAllowedCommands`. |
| `xdevAi.squad.worktreeSetupCommands` | `[]` | Commands that run once in each new worktree before its first worker, such as `uv sync` or `npm ci`. A failure fails the step. |
| `xdevAi.squad.services` | `{}` | A service per repository for the tests of a run, such as a database: `start`, `ready`, `stop`, `env`, `readySeconds`. An entry from the workspace settings runs only after you agree on this computer. See **Give the tests a service**. |
| `xdevAi.squad.commitConvention` | `""` | How Implement writes commit messages. Empty: the repository's own convention. |
| `xdevAi.squad.commitTrailers` | `[]` | Lines added to each run's commit and the release commit, such as `Co-Authored-By: Name <mail>`. |
| `xdevAi.squad.workerBudgetUsd` | `1` | `--max-budget-usd` for each worker run. `0` turns the cap off. |
| `xdevAi.squad.workerModels` | `{}` | Model per role, for example `{ "Review": "haiku" }`. |
| `xdevAi.squad.workerTimeoutMinutes` | `20` | Stops a worker that runs too long. |
| `xdevAi.squad.codegraph` | `true` | Use the workspace's CodeGraph index for planning and let workers query it. |
| `xdevAi.squad.mcpServers` | `{}` | MCP servers workers may use in this project, with their allowed tools and roles. |
| `xdevAi.squad.cleanupAfterDays` | `7` | Remove runs whose work is merged or pushed after this many days. `0` turns it off. |
| `xdevAi.squad.minFreeDiskGb` | `2` | Free disk Squad needs before creating worktrees or starting a step. `0` turns the check off. |
| `xdevAi.squad.repositoryBaseBranches` | `{}` | Base branch per repository, overriding `xdevAi.squad.baseBranch`; its merge requests target it. |
| `xdevAi.squad.maxParallelRuns` | `3` | How many runs may have a step working at the same time (1–8). |
| `xdevAi.squad.onUsageLimit` | `stop` | `switch` runs a worker step again under another account when its account reaches a usage limit. |
| `xdevAi.squad.codexModel` | `""` | The model for workers under a Codex account. Empty uses Codex's default. |
| `xdevAi.squad.codexWindowsSandbox` | `mxc` | On Windows, the sandbox for a Codex worker's commands: `mxc` or `elevated`. |
| `xdevAi.squad.workerEnvFiles` | `{}` | `.env` files per repository whose variables Implement and Tests get as environment variables. |
| `xdevAi.squad.deployTargets` | `{}` | How each repository deploys (`from`, `to`, `health`, `open`), for **Deploy** and **Check health** on a run, and the address the operations web shows for it. |

Workers do not use `--dangerously-skip-permissions` or `--bare` (bare mode ignores claude.ai sign-in). Built-in tools a role does not need are not loaded, and only the MCP servers granted in `xdevAi.squad.mcpServers` start (`--strict-mcp-config` with `--mcp-config`), which keeps each request small. [Claude Code headless mode](https://code.claude.com/docs/en/headless) · [CLI reference](https://code.claude.com/docs/en/cli-reference)

Each account's own plan and usage limits apply; `xdevAi.squad.onUsageLimit` decides what a step does when its account reaches one. A step starts only when you start it, or when a passing AI review starts the next one under the **AI** approver. Each run works on one step at a time, and up to `xdevAi.squad.maxParallelRuns` runs work at once.

### Run Codex workers on the repository

A role can also use a **Codex** terminal account. Assign it under **Roles**, or name it as a task's `account` when an AI client leads. The role then runs Codex headless (`codex exec`) under that account's sign-in, in the same worktrees, with the same steps: plan, run, answer a blocked worker, request changes, combine, resolve conflicts, AI review. A plan can mix both, for example Codex on Implement and Claude Code on Review, so each role uses a different subscription.

What differs from a Claude Code worker:

- **A sandbox instead of the allowed commands.** Codex confines a worker's commands with its own sandbox, and `xdevAi.squad.allowedCommands` does not apply. Lead, Review, and every plan, question, and AI review run read-only. Implement and Tests also write in their worktree and the temporary folder. Commands have no network access, and nothing is approved during a run: what the sandbox refuses fails.
- **What a command can read.** A Codex command can read the machine, as in Codex itself, except what xDev AI denies: the folder of every other account, the worker's own sign-in file, the project's .env files from `xdevAi.squad.workerEnvFiles`, and the usual places of credentials in your home folder (`.ssh`, `.aws`, `.azure`, `.kube`, `.gnupg`, `.netrc`, `.git-credentials`, `.config/gh`, `.config/gcloud`, `.claude`, `.codex`, `.gemini`, and on Windows `AppData\Roaming\GitHub CLI` and `AppData\Roaming\gcloud`). If the accounts cannot be listed, a Codex worker does not start. A Claude Code worker reads only its worktree and the main checkout, which is stricter. Files that builds read, such as `.npmrc` and `.gitconfig`, stay readable.
- **Windows.** The sandbox must be able to deny reads. xDev AI uses Codex's MXC sandbox, which needs a recent Windows 11 build and which Codex still marks as under development; set `xdevAi.squad.codexWindowsSandbox` to `elevated` to use the sandbox an administrator sets up once from a Codex terminal. Codex's unelevated sandbox cannot deny reads, so Squad does not use it. When no sandbox works, the worker's commands fail and its report says so.
- **Your Codex config is not loaded.** The run ignores the account's `config.toml` and command rules, so its MCP servers, plugins, and model setting do not apply. MCP servers granted in `xdevAi.squad.mcpServers` are for Claude Code workers only. Project instructions in `AGENTS.md` are still read.
- **Model, cost, and limits.** Set the model in `xdevAi.squad.codexModel`, or per task from an AI client; the aliases `haiku`, `sonnet`, and `opus` are refused for a Codex account, and Lead does not choose a model for it. Codex reports no cost, so `xdevAi.squad.workerBudgetUsd` does not cap a Codex step. The step and the run show the tokens Codex used instead (input and output, cached input included). The time limit applies.
- **The account pool.** A Codex account takes pool tasks only when it is named in `xdevAi.squad.poolAccounts`. A model chosen for a task before its account was known is dropped when the pool gives the task to a Codex account.
- **One at a time on Windows.** Two Codex runs at the same time can leave one of them open after its answer (seen with Codex CLI 0.166), so on Windows a Codex worker waits until the one before it has ended, also in a parallel plan. A Codex that has answered and does not exit is ended after ten seconds.
- **Git for reading roles on Windows.** In Codex's read-only sandbox on Windows, `git status` and `git diff` fail (`git log`, `git show`, and `git ls-files` work). A Codex worker on Review therefore gets the uncommitted changes of its worktree in its task, as xDev measured them with git, and is told which commands work. Implement and Tests run git as usual.
- **Not yet for Codex steps.** **Open in terminal** is for Claude Code steps. **Resume** opens the Codex session in a terminal (`codex resume`).

Codex workers were tried on Windows 11 with Codex CLI 0.166, installed as the program and through npm (`codex.cmd`). On macOS and Linux the same permissions profile is passed to Codex's own sandboxes; that path has unit tests but was not run on those systems.

### Share memory between agents

Open **xDev Squad → Memory** or run **xDev AI: Open Squad Memory**. Memory holds short notes, such as conventions, decisions, and pitfalls, that every Lead, worker, and SDLC draft receives with its task. Workers add up to five notes after a run when they learn something durable. Add, edit, pin, or delete notes yourself. Pinned notes are always included. Other notes are included newest first within a fixed budget of about 3,000 characters, so memory does not grow every prompt.

### Share artifacts between accounts

Open **xDev Squad → Memory & Artifacts**. **Shared artifacts** holds documents that every account of the project can read and write, such as a design, a report, or a spec. Memory is for short facts; artifacts are whole documents.

- **Workers.** A headless worker returns documents with its result, and Squad saves them under that worker's account. Every later step, under any account, gets the list with a file it can read. The step's reply in Chat names the artifacts it saved.
- **AI clients.** A client connected through MCP lists and reads artifacts with `xdev_artifacts_list` and `xdev_artifact_read` (Squad control `read`), and saves one with `xdev_artifact_save` (Squad control `run`). This is how an interactive session under one account hands a document to the others.
- **You.** **Add file…** shares a file from disk. **Open** shows an artifact in the editor, and **Remove** deletes it for every account after you confirm. Clients cannot remove artifacts.

Saving under an existing name replaces that artifact and records who saved it last. A project keeps up to 100 artifacts of up to 200,000 characters each, as Markdown, HTML, text, or JSON. They live in the extension's storage on the workspace host, not in the repository, and every window that opens the project sees the same ones.

**Pages published on claude.ai.** A page that Claude Code publishes with its Artifact tool belongs to the account that made it, and xDev AI cannot share it for you. Save the page's content as a shared artifact and give its address as `link`: the other accounts read the content from the shared store, and **claude.ai page** opens the link for people it is shared with on claude.ai. Only `https://claude.ai/…` addresses are accepted.

Workers and clients that can read artifacts see everything in them, so do not put secrets in an artifact.

### Give every agent the team's knowledge repository

Your team keeps its shared documents (process, conventions, specs, architecture) in one git repository. Add that repository to the workspace as a folder, then run **xDev AI: Choose Knowledge Repository** and pick it.

- Squad's Lead and every Claude Code or Codex worker may read the whole repository. They change nothing there. Each of them is told where it is, which file to start with (`AGENTS.md`, `CLAUDE.md` or `README.md`, the first that exists), and what its top folders hold. No document content is put in a prompt: an agent reads what its task needs. A document's title is its first heading when it is a Markdown file that is as its commit has it; otherwise it is the file name.
- A task that changes the documents is a normal Squad task with that repository as its target.
- The choice is saved in `xdevAi.knowledge.repository` (`folder`, `entry`, and `include`, the globs of the documents that are listed; `**/*.md` by default). The setting alone opens nothing: a person chooses the folder in each workspace, so a repository cannot point your workers at a folder through its `.vscode/settings.json`. The choice covers `include` and `entry` too: the dialog shows them, and when they change afterwards the repository is not used until you choose again. An `include` without a usable pattern lists nothing. MCP clients can read the setting and not change it.
- A step you continue with **Open in terminal** gets the repository too: the Claude Code session may read it with its read tools, its rules refuse edits there and every command that names the folder, it starts in the `default` permission mode whatever your settings choose, and its instructions say where it is. A command that reaches the folder without naming it is yours to approve or refuse, so **Mark step done** compares the repository with how it was when the terminal opened, and the step says so when it changed, or when git could not check it any more. A repository git cannot check when the terminal opens is not given. Because you can have any role edit in a terminal, a repository that holds the run's worktree is not given to a terminal of any role. **Skip step** and **Finish run** compare it too, and so does **Remove run**, which says it in the chat. `xdev_squad_step_terminal` tells an MCP client whether the session got the repository, and why not.
- A worker's Claude Code session you open with **Resume … session** gets the repository in the same way. Its instructions stay the ones the session started with, which name the repository when its worker had it; such a session that does not get the repository, because git cannot check it, still gets the rules that refuse edits there, and so does a repository its worker was given before another was chosen. The chat says whether the repository changed once the terminal closes in this window, and says nothing a step of the session already said: while the session's own step is still in a terminal, that step compares the repository for both. A terminal you detach, or drag into another VS Code window, counts as closed; one moved into a new window does not. `xdev_squad_session_resume` says whether the session got it. A Codex session opens without it.
- A headless Claude Code worker that edits files (Implement and Tests) gets the repository only when git can check it first, because a program its commands start could change it unseen; the chat says so once. Lead, Review and the other workers that only read still get it. When git cannot check the repository after a worker, the step says so.
- xDev AI asks the remote every 15 minutes whether the clone is behind. When it is, and the clone has no local changes and no commits of its own, a notification, the Overview, and a line in the Chat tab of the Squad view offer **xDev AI: Update Knowledge Repository**, which fast-forwards. xDev AI never changes the repository without that, or without your yes to `xdev_knowledge_update`. When a repository you chose is not used any more, because its setting changed, names another folder, or was removed, the same line offers **Choose Knowledge Repository**.
- With the team library on the operations web (`xdevAi.observe.library`), the paths and titles of the documents are sent there and shown in **Thư viện**, with a link to each file on GitHub or GitLab and the commit each machine's clone is at. Document content is not sent.
- `xdev_knowledge_status` gives an MCP client the same picture, asking the remote each time. It reads no document. At Squad control `run`, `xdev_knowledge_update` does what **Update Knowledge Repository** does, with the same refusals, after your yes; a clone with nothing to take, or one the update would refuse, is not asked about. Your yes is for the repository the question names: if another one is chosen before you answer, nothing is updated.

### Share documents with the team in Notion

xDev AI keeps shared artifacts on the workspace host. To give the whole project team one place to read specs, reports, and designs, publish them to Notion.

1. In Notion, create an internal integration at [notion.so/profile/integrations](https://www.notion.so/profile/integrations) and copy its secret. Open the page that will hold the project's documents and add the integration under **••• › Connections**.
2. Run **xDev AI: Connect Notion for Shared Documents**. Paste the secret and the page's link. xDev AI checks that it can open the page. The secret stays in VS Code secret storage on this computer. The page link is saved as `xdevAi.notion.parentPage` in the workspace settings, so teammates who share `.vscode/settings.json` publish to the same page with their own secret.
3. Publish:
   - **xDev AI: Publish Document to Notion** publishes the active file, or a Markdown file you pick, such as `specs/001-feature/spec.md`. It is also in the Explorer menu of `.md` files. The page title is the file's workspace path.
   - **xDev AI: Publish SDLC Report to Notion** publishes the current workflow's report as `SDLC report · <spec, issue, or brief>`.
   - **xDev AI: Publish Shared Artifacts to Notion** publishes the artifacts you pick, each under its name.
   - `xdevAi.notion.syncArtifacts` publishes each shared artifact when it is saved in this window. `xdevAi.notion.publishReportOnRelease` publishes the report when you approve Release. Both are off by default and work only in a trusted workspace.

Each document becomes a page under the documents page. Publishing again finds the page with the same title and replaces its content, so its link does not change, and pages that someone added under it are kept. Markdown headings, lists, to-dos, quotes, code, and dividers become Notion blocks; tables and HTML are kept as code blocks. Edits made in Notion are replaced the next time the document is published, so edit the source instead.

**Agents in Notion.** **xDev AI: Add Notion MCP Server to .mcp.json** adds the hosted Notion MCP server (`https://mcp.notion.com/mcp`) to a folder's `.mcp.json` and keeps the other servers. The file holds no secret: each agent signs in to Notion with OAuth, in Claude Code with `/mcp`. To let Squad workers use it, grant it in **xDev Squad → MCP** with the tools they may call. Workers run without a browser, so they can use it only under accounts that are already signed in to Notion.

**Disconnect Notion** removes the secret from this computer. Anything you publish is sent to Notion and readable by everyone the page is shared with there, so do not publish secrets.

### See the whole team on the operations web

The Project Overview shows one window. The operations web is a site your team runs (`server/` in this repository, one Node.js program without dependencies) where everyone signs in and sees every member's runs, the log of a task while it works, the SDLC stage of each workflow, cost by role, model, effort, member and project, account quotas, and the audit log. It only shows: approving, merging, and deploying stay in VS Code and MCP. The site is divided into workspaces: each is one team with its own admins, members, projects, and a library that all of its projects share (conventions, checklists, analysis documents); see `server/README.md`.

1. Someone runs the server and creates an account for each member. [server/README.md](server/README.md) has the steps, the roles, and what the server keeps. `node server/demo.cjs` shows the site with sample data.
2. On your computer, run **xDev AI: Connect Operations Web**. Paste the address and choose **Sign in with the browser**: the site opens, you sign in with your account and allow the machine that shows the same code as VS Code. Then choose what else to send, and confirm. The machine's token stays in VS Code secret storage and is sent only to that address. A change in a run reaches the site within a second.

The page **Giá trị** shows what each change took, from the request to the merge request: lead time, worker time, the most it waited for a person, AI cost, tries, and check. An Admin or a Lead enters a baseline per project, what a change took before the tool, and the page sets each delivered change whose checks passed against it, in hours and in money. A change merged or pushed unchecked is listed and not counted. **Tải CSV** downloads the rows.

Always sent for a connected project: run titles; each step's role, model, effort, state, tokens, cost and time; the question of a blocked step and the summary of a failed one; branch names and merge request links; for each run, when it was merged or pushed after its last commit, the ids of its parallel plan and of the run it was merged into, and its whole cost; for a deploy, its branches, the `open` address of its target, its state from GitLab with the merge and live times and the pipeline link, and the status and time of its last health check (never the health address); the workflow's stage; account names with quota percentages; and the audit log's actions without their details. Never sent: API keys, sign-in data, source code, diffs, prompts, or chat text. Three more things go only when you turn them on:

- `xdevAi.observe.activity`: the live log of working steps (the files a worker reads and edits, its searches, and its commands, with common secret shapes hidden), so teammates can watch a task on the site.
- `xdevAi.observe.documents`: the approved result of each workflow stage, the SDLC report, and the evidence file (with the name git has for each person who approved a gate), which the site keeps after your machine cleans up.
- `xdevAi.observe.library`: skills, Squad memory, and shared artifacts. What changes on your machine goes up, and teammates' changes come down about once a minute or with **xDev AI: Sync Library with Operations Web**. When you and a teammate changed the same skill, yours stays and theirs is added as a disabled “(sync copy)”. Skills and notes that come down are given to your agents as instructions, so turn this on only for a server and a team you trust.

Settings in `.vscode/settings.json` alone send nothing: each computer needs its own token and your confirmation for the project, and one of the three extras is sent only if you picked it when connecting. **xDev AI: Disconnect Operations Web** stops sending. MCP clients can read `xdevAi.observe.*` but not change it; they see the state with `xdev_observe_status` and, at Squad control `run`, send now with `xdev_observe_push` or sync the library with `xdev_observe_sync_library`.

### Manage Skills and Tools

- Under **xDev Squad → Skills & Tools**, add, edit, disable, or delete workspace skills. A skill is a named set of instructions with an optional one-line **When to use** description. Enabled skills are included in SDLC drafting.
- **Skills for writing tasks.** A skill whose name starts with `Tasks:` says how to turn a request into tasks. Lead receives the enabled ones with every request, picks the one whose **When to use** fits, writes the tasks its way, and names it in the reply. Every workspace starts with two: **Tasks: Superpowers plan** for a bug fix, a refactor, or a change whose design is clear (small test-first steps with exact files and commands, after the plan-writing method of [Superpowers](https://github.com/obra/superpowers)), and **Tasks: Spec Kit** for work with a spec or user stories (steps `T001…` by story, each tied to a requirement, after [GitHub Spec Kit](https://github.com/github/spec-kit)). Edit or disable them like any skill, or add your own `Tasks: …` skill. One you delete stays deleted; **xDev AI: Add Default Skills** (`xdev_skills_add_defaults`) brings the missing ones back. An MCP client that leads Squad sees them marked `taskSkill` in `xdev_skills_list`.
- Enabled skills are also copied into every Claude Code account as user skills (`$CLAUDE_CONFIG_DIR/skills/xdev-<name>/SKILL.md`) when you save them and before each run. Claude Code keeps only the description in context and loads a skill when it applies. xDev changes only folders it created. Turn this off with `xdevAi.squad.syncSkillsToProfiles`. [Claude Code skills](https://code.claude.com/docs/en/skills)
- To share skills and memory across machines and teammates, click **Sync with folder** (or run **xDev AI: Sync Squad Skills and Memory**) and choose a folder, usually a clone of your team docs repository (`xdevAi.squad.syncFolder`). Skills are stored as `skills/<name>/SKILL.md` and memory as `memory/squad-memory.json`. In a git folder, xDev pulls with `--ff-only`, merges, commits locally, and asks before pushing. When the same skill changed on both sides, your version stays and the folder version is added as a disabled “(sync copy)” skill.
- Use the tool switches to control Copilot access to **Ask xDev Squad**, **Manage xDev Squad Plan**, and **xDev SDLC Workflow** in this workspace. The SDLC switch also controls MCP access to the workflow. In supported VS Code versions, use the panel shortcuts to open native **Agent Skills** and **Tools & MCP** management. [VS Code agent customizations](https://code.visualstudio.com/docs/agent-customization/overview)

### Set up MCP for a folder

Open **xDev Squad → MCP** (or run **xDev AI: Open MCP Settings**) to see whether the server runs, what connected clients may do, the port and token, every tool they can call, and the MCP servers Squad workers may use. Click **Set up for this folder**, or run **xDev AI: Set Up MCP for This Folder**:

1. Choose what AI clients may do: **Full control** (manage accounts, lead Squad, confirm in the client), **Lead Squad**, **Read only**, or keep your current settings.
2. xDev AI keeps a fixed port (7788 when it is free), turns on automatic start, and starts the server.
3. It adds the `xdev_ai` server to the folder's `.mcp.json`; other servers in the file are kept.

In a workspace with several folders (folders not on the local disk are left out) the command first asks which folder, and shows for each whether it is set up. The permissions you choose apply to every folder; only the `.mcp.json` is written in the chosen one; the MCP tab then reads **Set up a folder…** and lists them. A script or another command can give the folder, by path or by name: `vscode.commands.executeCommand('xdevAi.initMcp', 'my-folder')` skips the question. CodeGraph is used per folder as well: a plan is explored in the repositories, those the request names first, within one time limit and one size limit, and a worker gets CodeGraph only when its own repository has an index.

The file names two variables, `XDEV_AI_MCP_URL` and `XDEV_AI_MCP_TOKEN`, instead of the token, so it holds no secret. xDev AI sets them in every AI terminal it opens while the server of that window runs. Open a Claude Code terminal from xDev AI in the folder; Claude Code asks once to use the server from `.mcp.json`. Reopen terminals that were open before the setup or before a token rotation. In a session started elsewhere the variables are missing: the server shows as failed and the rest of the session works. For such sessions, and for Codex and Gemini CLI, copy the client configuration as described below.

The variables are visible to programs that run in those terminals. Stop the server, or do not start it automatically, when you do not want that.

### Control the workflow through MCP

1. In a trusted workspace, open **xDev Squad → MCP** and click **Start**. The tab holds everything about MCP; **xDev AI: Manage MCP** offers the same actions as a menu.
2. In VS Code builds with native MCP support, run **MCP: List Servers** and start **xDev AI** if needed. Select its tools in Copilot Agent Chat. [VS Code MCP server management](https://code.visualstudio.com/docs/agents/run/manage-mcp-servers)
3. For a terminal client, click **Copy client configuration…** on the MCP tab, then choose Claude Code, Codex, or Gemini CLI. Merge the snippet into the client's private config on the workspace host. For an xDev terminal profile, use `$CODEX_HOME/config.toml` for Codex or `$GEMINI_CLI_HOME/.gemini/settings.json` for Gemini CLI. In Claude Code, you can use `claude mcp add-json xdev_ai '<server definition>'` with the `mcpServers.xdev_ai` object from the snippet. Restart the client or refresh its MCP connections. [Claude Code configuration](https://code.claude.com/docs/en/mcp) · [Codex configuration](https://developers.openai.com/codex/config-reference/) · [Gemini CLI configuration](https://geminicli.com/docs/tools/mcp-server/)
4. Ask your agent to “Use xDev AI to show the current SDLC stage and submit a draft for review.” The draft appears in **Workflow**. Approve it there, or ask the agent to request approval in a VS Code dialog.

The MCP server exposes workflow status, start, stage context, draft submission, approval requests, and the account and Squad tools described below. It shares the same workspace state as the Squad panel. A confirmed approval advances the current stage. The server exposes no account credentials or shell execution tools. Stage context includes the project brief, excerpts of approved results, and enabled skills, so only connect clients you trust with that context.

MCP listens on a loopback address on the workspace host, including on code-server. The client must run on that same host. Keep the copied configuration private and out of source control. **Stop MCP** ends access. The token is saved in VS Code SecretStorage and stays the same until you run **xDev AI: Rotate MCP Token**.

**Keep the connection across restarts.** Set `xdevAi.mcp.port` to a fixed port such as `7788` and turn on `xdevAi.mcp.autoStart` (both under **Connection** on the MCP tab, or in user settings). Copy the client configuration once; it keeps working after VS Code restarts. For Claude Code, **Copy Client Configuration → Claude Code (command)** copies a ready `claude mcp add --transport http …` line. Only one window can have a fixed port. Each window serves its own workspace, so another window takes a free port instead and says so on the MCP tab: AI terminals opened from that window connect to it, and configuration copied with the fixed port reaches the window that holds the port.

### Manage accounts through MCP

`xdevAi.mcp.accountControl` (user or remote settings only, so a workspace cannot raise it) decides what MCP clients may do with your accounts. Change it under **What clients may do → Accounts** on the MCP tab; a running server restarts with the new tools.

| Level | Tools |
| --- | --- |
| `off` | No account tools. |
| `read` (default) | `xdev_accounts_list` (tags, note, disabled flag, plan, sign-in state, quota), `xdev_account_usage`, `xdev_terminals_list` (the AI terminals that are open or remembered for the next start), `xdev_accounts_pick` (the enabled, signed-in account with the most quota left, by provider or tag). Also `xdev_overview` (the picture of the Project Overview page), `xdev_settings_get` (every `xdevAi.*` setting and the keys a client may not change) and `xdev_audit_log`. |
| `manage` | Also `xdev_account_rename`, `xdev_account_set_tags`, `xdev_account_set_note`, `xdev_account_set_disabled`, `xdev_account_refresh_usage`, `xdev_terminal_open`, `xdev_terminals_reopen`, `xdev_terminal_close`, `xdev_api_profile_select`, `xdev_squad_set_pool`. These always ask you to confirm (in a VS Code dialog, or in the client with `xdevAi.mcp.confirmIn`): `xdev_terminal_sign_in`, `xdev_terminal_open_bypass`, `xdev_account_remove`, `xdev_api_profile_add` (you type the key; the client never sees it), `xdev_api_profile_remove`. Also `xdev_terminal_session`, which follows the Claude Code session of an AI terminal as it happens (call it again with `after` and `waitSeconds` to wait for new entries). These ask you to confirm as well: `xdev_account_add` (creates the account and opens its sign-in terminal) and `xdev_settings_set` (shows the old and new value). |

**What stays with you at VS Code.** A client never changes `xdevAi.mcp.*` (what clients may do, the port, the token) or the paths of the programs xDev AI starts, never turns an xDev tool on under **Skills and Tools**, and never sees an API key, a Notion secret, or an account export: you type those in VS Code. `xdev_workflow_reset` removes the SDLC workflow after you confirm.

Try “Use xDev AI to tag my Claude accounts by team and put the ones with the most quota in the Squad pool.” MCP never returns API keys, sign-in files, or account directories. A change you decline is recorded as declined. Every change and failed attempt is written to the audit log.

### Lead Squad from an MCP client

A connected client can act as the Squad lead: it plans the work, hands each task to one of your Claude Code accounts, runs the steps, and reads the results. This also works from a Claude Code session you control remotely (Remote Control), because that session runs on the workspace host. The account of that session plans; your other accounts do the work.

1. On the MCP tab, under **What clients may do → Squad**, choose `run` (`xdevAi.mcp.squadControl`, user or remote settings only; `off` by default). Keep `xdevAi.mcp.accountControl` at `read` or higher so the client can list accounts.
2. Connect the client. **Set up for this folder** with **Full control** or **Lead Squad** does steps 1 and 2 at once (see [Set up MCP for a folder](#set-up-mcp-for-a-folder)); otherwise copy the client configuration and, for remote use, set a fixed `xdevAi.mcp.port` and turn on `xdevAi.mcp.autoStart`.
3. Ask, for example: “Use xDev AI to add a health endpoint: give the implementation to the account with the most quota left and the review to another account, then show me the result.”

| Level | Tools |
| --- | --- |
| `off` (default) | No Squad tools. |
| `read` | `xdev_squad_status` (the running step with its live activity, pending plan, role accounts, and every kept run with its status), `xdev_squad_run` (steps, results, AI reviews, branch, worktree, session ids, and diffs with `changes`), `xdev_squad_wait`, `xdev_squad_session` (the transcript of a worker session), `xdev_squad_team_requests` (teammates' requests waiting for you), `xdev_artifacts_list`, `xdev_artifact_read`. Also `xdev_squad_step_activity` (what the worker of one step does, as it happens; with `after` and `waitSeconds` it returns as soon as there is a new entry), `xdev_squad_chats`, `xdev_memory_list`, `xdev_skills_list`, `xdev_notion_status`, `xdev_observe_status`, `xdev_knowledge_status`. Project: `xdev_squad_worktrees` (leftover worktrees), `xdev_squad_storage`, `xdev_project_preset`, `xdev_squad_mcp_servers`, `xdev_squad_workspace_commands` (whether the service, worktree set-up and check commands of each repository may run on this computer, without their text; `xdev_squad_service_commands` still answers for the services alone), `xdev_spec_kit_status`, `xdev_squad_team_board`. |
| `run` | Also `xdev_squad_submit_plan`, `xdev_squad_approve_plan`, `xdev_squad_discard_plan`, `xdev_squad_run_step`, `xdev_squad_answer` (answers the question of a blocked step in its session), `xdev_squad_skip_step`, `xdev_squad_request_changes`, `xdev_squad_combine`, `xdev_squad_resolve`, `xdev_squad_finish_run`, `xdev_squad_verify` (runs the verify commands in every worktree of a run and returns each exit code and the end of its output), `xdev_squad_merge`, `xdev_squad_push`, `xdev_squad_deploy`, `xdev_squad_team_answer`, `xdev_squad_stop`, `xdev_squad_ask` (a message to Squad's own Lead or a role), and `xdev_artifact_save`. Chats, roles, memory, and skills: `xdev_squad_new_chat`, `xdev_squad_open_chat`, `xdev_squad_assign_role`, `xdev_memory_add`, `xdev_memory_edit`, `xdev_memory_remove`, `xdev_skill_save`. Steps at VS Code: `xdev_squad_step_terminal`, `xdev_squad_complete_step`, `xdev_squad_session_resume`, `xdev_squad_health`. These always ask you first: `xdev_squad_delete_chat`, `xdev_squad_discard_file`, `xdev_squad_remove_run` (with `leaveServices` it leaves running a service xDev AI may not stop), `xdev_squad_agree_commands` (the agreement to the service, worktree set-up or check commands of a repository, shown whole), `xdev_squad_withdraw_commands`, `xdev_skill_remove`, `xdev_artifact_remove`, `xdev_notion_publish` (the SDLC report, a shared artifact, or a document of the workspace), `xdev_knowledge_update` (fast-forwards the knowledge repository as **Update Knowledge Repository** does; it does not ask when there is nothing to take or the update would be refused). Project and team: `xdev_skills_sync`, `xdev_skills_add_defaults`, `xdev_squad_team_sync`, `xdev_observe_push`, and `xdev_observe_sync_library` run at once; `xdev_squad_clean_worktrees`, `xdev_squad_clean_storage`, `xdev_project_apply_preset`, `xdev_squad_mcp_server_remove`, `xdev_spec_kit_setup`, and `xdev_squad_team_request` (a request to a teammate on the shared board) always ask you first. |

A plan has one to eight tasks. Each task names a role (Implement, Review, Tests), a brief, and optionally an `account` id from `xdev_accounts_list`; without one the task uses the account pool or the role's account. A task for a Claude Code account may also name a `model`, so the lead matches cost to difficulty: `haiku` for simple mechanical work, `sonnet` for most coding, `opus` for the hardest tasks. Without it the task uses the model configured for its role (`xdevAi.squad.workerModels`). A task may also name an `effort`, how much its worker thinks before it acts: `low` for simple mechanical work, `medium` for most coding, `high` only for hard problems (`xhigh` and `max` exist too). Without it the task uses the effort of its role in `xdevAi.squad.workerEfforts`, for example `{ "Lead": "medium", "Tests": "low" }`, or the CLI default. Lower effort uses fewer tokens; a Codex worker gets `low`, `medium`, or `high`. Squad's own Lead chooses a model and an effort per task in the same way. The plan and each step show the chosen model and effort. The Project Overview lists where usage went, by role, model, and effort, the most expensive first, so you can see which choice to make cheaper; the recommended project settings set Review to `sonnet` with `medium` effort and Tests to `haiku` with `low` effort, and keep what the project already chose. Tasks run in the order given, one at a time, and a role may appear more than once. The plan and every step also show in **xDev Squad → Chat**, where you can take over at any point: **Worker runs** lists each run with the state of its steps and a live feed of the step that is running, and **Resume … session** opens a finished headless step as an interactive Claude Code session under its account.

**Run tasks in parallel.** For tasks that do not need each other's changes, the lead sets `parallel: true` on the plan. Approving it returns `runs`, one run per task, each with its own worktree and branch. The lead starts each with `xdev_squad_run_step` and `waitSeconds: 0`, then calls `xdev_squad_wait`, which returns each time one of them ends (with a `runId` it waits for that run). `xdev_squad_status` lists what works now under `workingRuns`, and `xdev_squad_stop` takes a `runId` to stop one run. At most `xdevAi.squad.maxParallelRuns` runs work at once; one run still works on one step at a time. When the runs are finished, `xdev_squad_combine` with their ids merges them into one new run and returns which merged and which were left out with their conflicting files. `xdev_squad_resolve` on the new run then adds an Implement step for each run that was left out, which merges it and resolves the conflicts when the lead runs it. Ask, for example: “Use xDev AI to add these three endpoints in parallel, one per account, on haiku.”

Workers follow the same rules as a run started in the panel: a git worktree on a local branch `xdev/squad/<id>`, the allowed commands, the spending cap, and the MCP servers granted in project settings. A long step returns `finished: false` after its wait time and keeps working; the client calls `xdev_squad_wait`. Every tool that waits takes `waitSeconds`; `xdev_squad_wait` still accepts its old name `seconds`. An unknown argument is refused with its name and the list of valid arguments. `xdev_squad_finish_run` commits to the local branch.

**Merge, push, and deploy from the client.** These three always ask you first, with the same title and detail as the buttons on the Squad Board, in the client or in VS Code (see [Confirm changes away from VS Code](#confirm-changes-away-from-vs-code)):

- `xdev_squad_merge` merges the run's branches into the branch each checkout is on, locally. It stops if a checkout moved to another branch while you decided.
- `xdev_squad_push` pushes the branches and, on GitLab, opens or updates a merge request. `target` and `title` are optional; they default to the configured target or the run's base branch, and the run's name.
- `xdev_squad_deploy` opens a deploy merge request for each repository with a target in `xdevAi.squad.deployTargets`, then checks health. Merging that request, which starts the pipeline, stays with people in GitLab; the window then follows the request and its pipeline for 2 hours, and `xdev_squad_run` returns where the deploy stands.

The other Squad tools show no VS Code dialog, so the client's own permission prompt is the check on each call. Give `run` only to clients you would let start workers under your accounts. Every call is written to the audit log.

### Confirm changes away from VS Code

Signing in, bypass sessions, deletions, and SDLC stage approval ask for your yes. By default that is a VS Code dialog, which you cannot answer when you work through a remote client. On the MCP tab, under **Confirm changes in**, choose `client` (`xdevAi.mcp.confirmIn`, user or remote settings only):

1. The tool makes no change. It returns a confirmation id with the title and detail of the request.
2. The client shows you the request and, after your yes, calls `xdev_confirm`. Its permission prompt for that call is your confirmation. While the request waits, VS Code shows a notice and a status bar entry (**MCP: 1 to confirm**): **Review** opens a dialog where you approve or decline, and **Cancel** on the notice declines. The notice closes by itself when the request is answered, in the client or in VS Code, or expires.
3. A confirmation works once and expires after 10 minutes. It does not run if you lowered the access level while it waited.

Keep permission prompts on in a client you use this way: a client that skips its prompts can call `xdev_confirm` without you. Adding an API profile still needs VS Code, where you type the key.

### Review the SDLC from your phone

Run **xDev AI: Start Remote SDLC Review** (also on the title bar of the accounts and Squad views). It opens one Claude Code session with [Remote Control](https://code.claude.com/docs/en/remote-control), and its lead runs the SDLC through xDev AI MCP. You only review and approve, from claude.ai/code or the Claude app.

The command checks, in order:

1. A trusted folder is open, and xDev AI MCP is available in this window.
2. No review session from this window is still open. If one is, **Show Session** brings it back.
3. A Claude Code account that is enabled and not signed out. With several, you pick one. Use your own account; Remote Control needs a claude.ai sign-in.
4. The Claude Code CLI has `--remote-control` and a permission mode that asks (`manual`, or `default` in older versions). If not, run `claude update`.
5. No permission rule in the account's `settings.json` or the folder's `.claude/settings.json` and `.claude/settings.local.json` allows xDev AI approval tools without asking (for example `mcp__xdev_ai`, `mcp__xdev_ai__*`, or `mcp__xdev_ai__xdev_confirm`). If one does, nothing starts, and **Open File** shows the rule. A `defaultMode` that skips prompts and `PreToolUse` hooks that see xDev AI tools are listed for you to check.

Then a dialog lists the MCP settings that change: **Squad tools** `run`, **Confirm changes in** `client`, **Account tools** `off` → `read` (`manage` is kept), start with VS Code, and a fixed port. After **Start Review**, xDev AI writes `.mcp.json` and opens the terminal **Claude Code · SDLC · <folder>** with:

```
claude --session-id <id> --remote-control "SDLC · <folder>" --permission-mode manual --append-system-prompt "<reviewer instructions>" "<first message>"
```

In a workspace with several folders you choose the folder the session starts in. `.mcp.json` is written there, and the other folders are passed with `--add-dir`, so the lead works in all of them; the dialog names them.

**After VS Code restarts.** A review that was open when VS Code closed is remembered (with `xdevAi.restoreTerminals` on). It never starts by itself. A notification offers **Continue** or **Forget**, and **Start Remote SDLC Review** in the same folder offers **Continue It** or **Start New**. Continue runs every check above again, shows the dialog again (with the bypass warning for a bypass session), and opens Claude Code with `--resume <id>` and Remote Control, without the first message, so the conversation with the lead goes on. A review you close yourself is forgotten.

The instructions tell the lead to ask you, with a short summary, before every approval: plans, stage results, answers, finishing a run, merging, pushing, deploying, teammates' requests, account pools, and every `xdev_confirm`. It may approve only after your yes to that exact request, and it never asks for bypass mode. Its first message reads the Squad board and summarizes what waits for you.

Before you leave VS Code, answer the first prompts in the terminal (trust the folder, use the `xdev_ai` server). Waiting confirmations also show in the VS Code status bar. The start is written to the audit log.

**xDev AI: Start Remote SDLC Review (Bypass Permissions)** runs the same checks and starts the session with `--permission-mode bypassPermissions` instead, so file edits and commands run without prompts. Each xDev AI approval tool still asks: the session gets a `permissions.ask` rule for every one of them, passed with `--settings` for this session only, and Claude Code keeps ask rules in bypass mode. The dialog warns before it starts. Use it only in a folder and with a lead you trust to work without prompts. It needs a CLI that lists `bypassPermissions`.

Limits: the permission prompts are Claude Code's own; whether a prompt reaches the Claude app depends on Claude Code's Remote Control. Instructions guide the lead but do not bind it; the permission mode and your answers are the check. Managed settings and hooks outside these three files are not checked.

### Manage a role manually

1. Open **Roles** in the xDev Squad panel.
2. Select **Lead**, **Implement**, **Review**, or **Tests**. Assign an API profile or terminal account, enter a task brief, and click **Save task**. Each role has one current task, and you can prepare a brief before assigning a profile.
3. For a terminal account, use **Copy brief** and **Open terminal**, then paste the brief into that provider's session. **Check usage** opens the assigned terminal and shows its usage command.
4. For an API profile, click **Send to API** to send the saved brief to the selected model. Read the reply under **Latest API response**. Include any context you want the model to see in the brief.
5. Update task status as work progresses. For **Blocked**, save a reason to show it under **Needs attention**. Use **Hand off to another role** to leave a note for that role in **Recent activity**.

The board keeps assignments, briefs, the latest API response per role, and the 30 most recent activity entries in local VS Code workspace state. Status changes and handoffs are manual.

## Use AI accounts within their terms

xDev AI starts the unmodified Claude Code and Codex CLIs with the account you signed in to. It does not read or send their sign-in tokens. You are responsible for using each account as its provider's terms allow. Read them in full:

- [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- [Consumer Terms](https://www.anthropic.com/legal/consumer-terms)
- [Commercial Terms](https://www.anthropic.com/legal/commercial-terms)
- [Usage Policy](https://www.anthropic.com/legal/aup)
- For Codex: OpenAI's [Terms of Use](https://openai.com/policies/terms-of-use/) and [Usage Policies](https://openai.com/policies/usage-policies/)

Here is how they bear on xDev AI. This is a summary, not legal advice:

- **One person, their own account.** Sign in with your own account only. Anthropic's Consumer Terms say: "You may not share your Account login information, Anthropic API key, or Account credentials with anyone else." OpenAI's Terms of Use say: "You may not share your account credentials or make your account available to anyone else."
- **Moving accounts between machines.** **Export AI Accounts** and **Import AI Accounts** are for moving your own accounts between your own machines. Do not give the file to anyone else.
- **Pools and switching at a usage limit.** `xdevAi.squad.accountPool` and `xdevAi.squad.onUsageLimit: switch` move worker steps between accounts. Use them only with accounts allowed to be used this way: Claude Console API keys, Amazon Bedrock, Google Cloud, or a Team or Enterprise plan, each used by its owner. Anthropic says: "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK." Its Usage Policy forbids using several accounts to get around product limits. OpenAI's Terms of Use forbid you to "circumvent any rate limits or restrictions". For Codex, pool only OpenAI API keys or a ChatGPT Business or Enterprise plan. xDev AI asks before it moves steps between two or more Claude Code or Codex accounts.
- **Teams, CI, and products.** For a team, automated runs, or a product, use API keys from the Claude Console or a supported cloud provider, or a Team or Enterprise plan. Anthropic says: "Developers building products or services… should use API key authentication through Claude Console or a supported cloud provider."

## Chat with AI providers

1. Run **xDev AI: Open Chat** from the Command Palette.
2. Run **xDev AI: Add API Profile** and choose a provider. Give the profile a recognizable name, then enter a model ID and API key. For an OpenAI-compatible endpoint, also enter its base URL, such as `http://127.0.0.1:11434/v1` for Ollama. You can leave the key blank if the endpoint accepts unauthenticated requests.
3. Send a message with `Ctrl+Enter` or `Cmd+Enter`. Use the profile menu or **xDev AI: Switch API Profile** to change accounts. Each profile keeps its most recent 12 exchanges while the chat tab is open.
4. Run **xDev AI: Manage API Profiles** to rename or remove a profile, change its model, or replace its API key. The **Đoạn chat mới** (New chat) button clears the selected profile's conversation.

The chat tab authenticates with API keys. Get a key and model ID from your provider. [OpenAI](https://developers.openai.com/api/docs/quickstart) · [Anthropic](https://platform.claude.com/docs/en/api/messages/create) · [Google AI Studio](https://aistudio.google.com/docs/openai)

VS Code SecretStorage holds the API profiles. You may need to add your profiles again on a different VS Code installation or server. The chat sends your message and the selected profile's conversation history to its provider. Custom base URLs must use HTTPS or loopback HTTP.

### Use API profiles in the built-in chat

In VS Code 1.104 or later, each API profile is also a language model of the provider **xDev AI** (vendor `xdev-ai`), offered to the editor's own chat and to other extensions (`vscode.lm.selectChatModels({ vendor: 'xdev-ai' })`). The model has the profile's name. Requests run in the extension host; the API key stays in SecretStorage.

- The answer arrives in one piece, not token by token.
- The models report no tool calling and no image input, so use them for plain chat.
- `xdevAi.chatModels.maxInputTokens` sets the input token limit reported for every profile.

## Use the TypeScript library

The chat client also runs independently in Node.js 20.3 or later. Run `npm ci` and `npm pack` from the repository root to create an `xdev-ai` archive. Install that archive in your Node.js project, then set `AI_MODEL` and `OPENAI_API_KEY` for this example.

```ts
import { chat } from 'xdev-ai'

const answer = await chat(
  { provider: 'openai', model: process.env.AI_MODEL!, apiKey: process.env.OPENAI_API_KEY },
  [{ role: 'user', content: 'Explain how to use AbortSignal.' }]
)
console.log(answer)
```

### Call xDev AI from another VS Code extension

Add `"extensionDependencies": ["xdev-asia.xdev-ai"]` to the calling extension's manifest and install xDev AI in the same extension host. `listAccounts()` returns each profile's ID, name, provider, and model. Pass `{ accountId }` to select a profile. When you omit it, `chat()` uses the active profile.

```ts
import * as vscode from 'vscode'

const extension = vscode.extensions.getExtension('xdev-asia.xdev-ai')
if (!extension) throw new Error('Install xDev AI to continue.')
const ai = await extension.activate()
const [account] = await ai.listAccounts()
if (account) {
  const answer = await ai.chat(
    [{ role: 'user', content: 'Describe how a VS Code extension host works.' }],
    { accountId: account.id }
  )
  console.log(answer)
}
```

## Build and test

```sh
npm ci
npm test
npm run test:host
npm run package
```

`npm test` runs the unit tests. `npm run test:host` downloads VS Code once into `.vscode-test/`, opens the extension in a window with its own profile and a throwaway folder, and drives it from the extension host: folder setup, the MCP server and its token, a client that confirms and leads Squad, shared artifacts, a run in a monorepo that checks what each worker receives (its allowed commands, folder, and prompt), the worktree setup, commit messages, and `xdev_squad_verify`, a run where another program holds the fixed port, the Project Overview, and a step watched while its worker works. Its last part quits VS Code and starts it again on the same folder, outside extension test mode (a window under test keeps workspace state in memory): the AI terminal opens again under its session, and a terminal closed on purpose stays closed. `XDEV_E2E_KEEP=1` keeps the throwaway folder with the window's logs. It needs no AI account: a stand-in for Claude Code does the work of the headless steps. On Linux without a display, run it under `xvfb-run -a`.

## Release an extension version

[GitHub Actions](https://github.com/xdev-asia/vscode-ai-sdlc/actions/workflows/publish.yml) tests and packages every pull request and push to `main`. Add the version's notes to [CHANGELOG.md](CHANGELOG.md) under a heading such as `## 0.6.1 - 2026-11-19`. Push a version tag such as `v0.6.1` that matches `package.json`. The workflow uses that changelog entry for the GitHub Release, attaches the tested VSIX, and publishes the same VSIX to both registries.

- **VS Code Marketplace.** Create or select the `xdev-asia` publisher and add a Trusted Publishing policy in [Manage Publishers & Extensions](https://marketplace.visualstudio.com/manage). Set the repository owner to `xdev-asia`, repository to `vscode-ai-sdlc`, and workflow to `publish.yml`. Leave the environment blank.
- **Open VSX (code-server).** Declare the extension license in `package.json` and include the license file. Sign the [Open VSX Publisher Agreement](https://open-vsx.org/publisher-agreement-v1.1) and create the `xdev-asia` namespace. Publish the first VSIX through the [Open VSX upload page](https://open-vsx.org/publish), or save an Open VSX access token as `OVSX_PAT` in the [repository's Actions secrets](https://github.com/xdev-asia/vscode-ai-sdlc/settings/secrets/actions) to publish from CI. After the first version is active, the [namespace owner](https://github.com/eclipse-openvsx/openvsx/wiki/Namespace-Access) can register the same owner, repository, and workflow for `xdev-asia.xdev-ai` under [Trusted Publishers](https://open-vsx.org/user-settings/trusted-publishers). Remove `OVSX_PAT` after registration to use short-lived credentials for subsequent releases. [Open VSX trusted publishing](https://github.com/eclipse-openvsx/openvsx/wiki/Trusted-Publishing)

## License

xDev AI is licensed under the [Apache License 2.0](https://github.com/xdev-asia/vscode-ai-sdlc/blob/main/LICENSE).
