# Git Bash holder design (S8)

Status: proposed on 2026-12-10, not approved. No code is written before the reviewer approves this spec and answers the open questions at its end.

Roadmap line S8, approved on 2026-12-10. It closes finding 2 of `docs/specs/2026-12-09-platform-gaps-design.md` ("A worker's shell was broken … Cause not found").

Read from: `origin/main` (479eeab). The check of the setup (`src/squad-preflight.ts`, **xDev AI: Check Setup**) is on `feat/plan-preflight` (60704a8), not merged; this work is built after it is merged. A statement marked **[Not verified]** was not read or measured here.

## Goal

On Windows, Git Bash keeps starting while xDev AI runs. A worker, a Claude Code terminal, and the team sync no longer lose minutes to `bash.exe: *** fatal error - add_item ("\??\C:\Program Files\Git", "/", ...) failed, errno 1`.

## The cause

The fault is in the MSYS2 runtime of Git for Windows, not in xDev AI (git-for-windows/git#6368; a fix is open as msys2/msys2-runtime#333 and is in no release). Reports there are from users; the one maintainer who answers names no fixed version.

- Every Git Bash program (`bash.exe`, `sh.exe`, and the other programs in `<Git>\usr\bin`) shares one table per Windows user. The first program to start builds it. The table exists only while one of these programs runs.
- When that first program is ended while it builds the table, the table stays half built. Every later start waits 15 seconds and ends with the `add_item` text. Each waiting start also keeps the table alive, so the fault lasts until no such program is left.
- With one program already running, the table is complete and a start that is ended does no harm. A report on the runtime's fix counts 35 faults in 944 starts without such a program and 0 in 1,254 with one.

Measured on one machine on 2026-12-10 (Git 2.56.1.windows.2, `msys-2.0.dll` 3.6.12): three starts in a row took 15.1 seconds each and failed. After `sleep.exe infinity` from `<Git>\usr\bin` was started at a moment when no Git Bash program ran, nine starts over twenty minutes took 16 to 52 ms and none failed. This is one afternoon on one machine.

xDev AI sets the fault off itself. Both were seen running on that machine:

| Start | Where | How often |
| --- | --- | --- |
| The quota status line of every Claude Code terminal | `media/claude-quota-settings.json`, given with `--settings` in `src/ai-terminal.ts` | Claude Code runs it as `bash.exe -c "node -e …"` after every assistant message, and ends a run that is still going when the next one is due (its documentation: "cancels the in-flight script"). An ended start is what breaks the table. |
| The team sync's `git fetch` | `gitIn` in `src/team-git.ts`, from the timer in `src/squad-view.ts` (`syncSeconds`, 60 by default) | git starts `sh.exe -c` for a credential helper that is a shell command, such as `glab auth git-credential`. |

Workers, verify commands, and services start Git Bash too, and Squad ends their process trees when a step is stopped or a command runs past its time limit.

## What exists today

| Part | Where | Behaviour |
| --- | --- | --- |
| Probe before a work step | `shellReady`, `probeShell` in `src/squad-worker.ts` | Starts bash up to four times, 15 seconds apart, and refuses the step on the fault. It never ends a probe. |
| Check of the setup | `shellStuckNow` in `src/squad-worker.ts`, used by the preflight | One probe; the fault refuses the approval of a plan. |
| git commands | `retryShell` in `src/team-git.ts` | Runs a git command again, up to four times, when it failed on the fault. |
| Which bash | `workerBash` in `src/squad-worker.ts` | `CLAUDE_CODE_GIT_BASH_PATH`, else `bin\bash.exe` of the Git that `gitProgram()` finds on `PATH`. |

All three find the fault or wait for it to pass. None keeps it away, and each probe and each retry is one more start that keeps a broken table alive for 15 seconds.

## Non-goals

- A fix of the runtime. That is for Git for Windows.
- Ending Git Bash programs to repair a broken table (see Later).
- A process that outlives VS Code, a scheduled task, or anything installed on the machine.
- A change to the status line, the probes, or `retryShell`. They stay as they are.
- Other systems. Nothing is started outside Windows.

## Design

**1. One holder per window.** On Windows, in a trusted workspace, xDev AI starts one idle Git Bash process when it activates and keeps it for as long as the window is open:

```
<bash> -c "echo xdev-holder; read -r _"
```

- `<bash>` is `workerBash(process.env)`: the bash a worker's commands and the status line use, so the holder shares their table. No value from the workspace's settings reaches the command, its folder (the user's home folder), or its environment (that of the window).
- Standard input is a pipe that xDev AI holds open. `read` waits on it and uses no processor time. When the window closes, crashes, or is reloaded, the pipe closes and bash ends by itself. Nothing stays behind.
- The line `xdev-holder` on standard output means the holder is up. The `add_item` text on standard error (`shellCrashed`) means the table is broken now.
- xDev AI never ends the holder while it starts. To stop it, it closes the pipe.

**2. When the holder does not start or ends.** A holder that ends with the fault is started again after 60 seconds, then 120, then 240, then every 300 seconds. A holder that ends after it was up is started again after 5 seconds. Every start is one process; a second one is never started while one runs.

**3. What the person sees.** Nothing while it works. The state is one of `up`, `starting`, `stuck` (the last start ended with the fault), `off` (the setting), and `none` (not Windows, an untrusted workspace, or no bash found). It is shown:

- in **xDev AI: Check Setup**, as a note when `stuck`, with the text of today's `shellStuckMessage` advice;
- in `xdev_overview`, as `gitBash: { holder, since }`, so an MCP client reads it.

No new notification. The probe before a step and the preflight still stop work on the fault, as today.

**4. A setting.** `xdevAi.gitBashHolder` (boolean, default `true`, application scope, so a workspace file cannot turn it on or off). `xdev_settings_set` changes it in the user's settings, after the person's yes as for other settings. A change takes effect at once.

Options turned down:

| Option | Why not |
| --- | --- |
| Run the status line without Git Bash | Claude Code's `statusLine` has only a shell form, and on Windows runs it through Git Bash when Git Bash is installed (its documentation, read 2026-12-10). Hooks have a form without a shell (`args`); the status line has none. |
| Drop the status line on Windows | The live quota of a Claude account is read from it (`.xdev-quota.json`, `src/account-usage.ts`). It would also leave the team sync, workers, and every other tool on the machine that starts Git Bash. |
| `sleep.exe infinity` | It stays behind when VS Code crashes, one more for each crash. The holder with a pipe ends with its window. |
| One holder for the machine, shared by all windows | Needs a lock between windows and a rule for who restarts it. A holder per window costs one idle process each. |
| A scheduled task at logon | It changes the machine outside VS Code and runs when xDev AI does not. |
| Probe more often, retry more | Each probe is a start that keeps a broken table alive. It lengthens the fault. |

## Files and symbols to change

- New `src/git-bash-holder.ts`: class `GitBashHolder` (`start()`, `stop()`, `state()`), free of the VS Code API. It takes `spawn`, a timer, the platform, and the bash finder as parameters, as `probeShell` does.
- `src/extension.ts`, `activate`: makes the holder in a trusted workspace and on `onDidGrantWorkspaceTrust`, follows the setting, and stops it with `context.subscriptions`.
- `src/squad-worker.ts`: export what the holder shares (`workerBash` is exported; `shellCrashed` is in `src/team-git.ts`).
- `src/overview.ts`, `src/mcp.ts` (`xdev_overview`): the `gitBash` field.
- `src/squad-preflight.ts`: the note in the check of the setup.
- `package.json`: the setting. `README.md`: one paragraph under the Windows notes. `CHANGELOG.md`: a line under **Unreleased**.
- `docs/specs/2026-12-09-platform-gaps-design.md`, finding 2: the cause, and a pointer to this spec.
- New `test/git-bash-holder.test.cjs`.

## Acceptance checks

`npm test` passes, with tests that use a stand-in for `spawn` and for the timer and show:

1. Not Windows, an untrusted workspace, the setting off, or no bash: nothing is started, and the state says which.
2. The marker line makes the state `up`. The holder's arguments, folder, and environment hold nothing from the workspace's settings.
3. A start that ends with the `add_item` text makes the state `stuck`, and the next starts come after 60, 120, 240, and 300 seconds. While a start runs, no second one is made.
4. A holder that ends after it was up is started again after 5 seconds.
5. `stop()` closes standard input and never calls `kill`. Turning the setting off stops the holder; turning it on starts it.
6. `xdev_overview` returns `gitBash` with the state, and the check of the setup has the note only when `stuck`.

By hand, on Windows, written into the pull request:

7. With a window open, `Get-Process bash` shows the holder. After **Developer: Reload Window** the old one is gone within 5 seconds and a new one runs. After the extension host is ended in Task Manager, the holder is gone within 5 seconds.
8. With the holder up, 200 starts of `bash -c "echo ok"`, each ended after 0 to 80 ms at random, leave the next start under one second.

## Later

- **Repair Git Bash**: a command that, after a yes, ends the Git Bash programs that are stuck in their start, so the table is built again. It ends other programs' processes, so it needs its own spec.
- Holding back the team sync's fetch while the state is `stuck`, so that a broken table gets the quiet moment it needs.
- Telling Claude Code's makers that a status line without a shell would remove the main start (anthropics/claude-code#95755 was closed without an answer).

## Open questions

1. **On by default?** Recommended: yes. The cost is one idle process per window, and the fault it keeps away stops every worker on the machine.
2. **A holder in a window that runs no Claude Code terminal, no worker, and no team sync?** Recommended: yes, from activation. Starting it only before the first use would put the holder's own start next to the starts that break the table.
3. **Is the second hand check (200 ended starts) wanted on the reviewer's machine?** It tries to break Git Bash on purpose. With the holder up it should do no harm; without it, Git Bash on that machine can stay broken until every Git Bash program has ended. Recommended: yes, once, with other work saved.
