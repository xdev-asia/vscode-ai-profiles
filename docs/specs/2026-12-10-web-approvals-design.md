# Approve on the operations web design (V4)

Status: proposed on 2026-12-10, not approved. No code is written before the reviewer approves this spec and answers the open questions at its end.

Roadmap line V4. The decision already taken (reviewer, 2026-12-10): the site gets approvals for plans, stages, merges, pushes, and deploys, not for plans and stages only.

Read from: `origin/main` (479eeab). A statement marked **[Not verified]** was not read in this repository.

## Goal

A person who may decide for a run gives the yes on the operations web. The computer of the run's owner then does what the same button in VS Code does, and records who said yes and where.

## What this changes

Today `server/README.md` says: "The site only shows. Answering a worker, approving, merging and deploying stay in VS Code and MCP, on the machine of the run's owner." The page says the same ("Web chỉ hiển thị", `server/public/app.js`).

| Part | Where | Behaviour today |
| --- | --- | --- |
| Direction | `request` in `src/observe-command.ts`; `ingest`, `machineLibrary` in `server/ops-server.cjs` | A machine calls the server. The server never calls a machine. |
| What comes down to a machine | `machineLibrary`, `shelves` | Only the library: skills, notes, artifacts. Skills and notes become instructions for that member's agents. |
| What the site knows of a gate | `ObservePayload` in `src/observe.ts` | That a plan waits (`planTasks`, `workflow.planWaiting`) and that a stage has a draft (`workflow.draft`). Not the tasks of the plan, not the draft. |
| A yes in VS Code | `approve`, `approveStage` in `src/squad-chat.ts`; `mergeRun`, `pushRun`, `deployRun`, `confirmDelivery` in `src/squad-view.ts` | A button or a dialog at the computer. Merging or pushing a run that is not checked warns first and records the answer. |
| A yes through MCP | `afterYes`, `defer`, `xdev_confirm` in `src/mcp.ts` | In a VS Code dialog, or in the AI client when `xdevAi.mcp.confirmIn` is `client`. |
| Who a web user is | sessions and roles in `server/ops-server.cjs` | A password account with a role per workspace. A session lasts up to 7 days. A machine is listed with the account that let it in (`machine.owner`). |

After this change, the site can make a member's computer start workers, merge, push with that member's git sign-in, and open a deploy request. So can anyone who takes over the server or the account of a person who may approve. The design below limits that to what the computer itself offered, and the reviewer decides in the open questions how wide it is.

## Non-goals

- Text from the site to an agent: answering a blocked step, **Request changes**, editing a plan or a draft. Text typed on a server would become an instruction for an agent on a member's computer. These stay in VS Code and MCP.
- Discarding a plan, removing a run, stopping a step, running the checks.
- Showing source code or diffs on the site. `src/observe.ts` never sends them, and this does not change (open question 3).
- A push from the server to the machine. The machine still asks.
- Sign-in with the company's identity provider (T5) and passkeys (see Later).

## Design

**1. The machine offers; the site can only accept.** With each picture it sends, a machine adds `offers`: what a person could say yes to right now.

| Kind | Offered when | The yes does what | Shown on the site (built on the machine) |
| --- | --- | --- | --- |
| `plan` | a plan waits | `SquadChat.approve` with the approver the machine has set | each task's role, title, repository, model; the findings of the check of the setup |
| `step` | a run waits for a person to start its next step | `SquadChat.runStep` | the step's role and title |
| `stage` | a workflow stage has a draft | `SquadChat.approveStage` | the stage's name and its draft |
| `merge` | a finished run has commits that are not merged | what `mergeRun` does after its dialog | repositories, branches, count of changed files, the check state and its reasons |
| `push` | a finished run is not pushed | what `pushRun` does, with the target branch the machine would propose | the same, and the target branch |
| `deploy` | a pushed run has a deploy target | what `deployRun` does after its dialog | the targets (`from → to`) |

The check of the setup and its findings are on `feat/plan-preflight` (#46), so the `plan` kind is built after that is merged. **[Not verified]**: the arguments `approveStage` needs for a yes without the view, and what `pushRun` asks besides the target branch.

An offer has an id, the run, plan, or workflow it is about, and a `seal`: a hash of everything the yes depends on (for a plan its tasks; for a merge the commits and the check state). The site cannot make an offer, change one, or name an action without one.

**2. The yes.** On the site, an item that waits gets a button (**Duyệt**, **Chạy bước**, **Merge**, **Push**, **Deploy**) for a person who may press it. Pressing it sends `POST /api/decide` with the offer id and its seal. The server checks the session, the page's header and origin as for every change, the person's right (part 4), and that the offer is the newest one the machine sent. It keeps one decision per offer: the first wins.

- For `merge`, `push`, and `deploy` the person types their password again when they last typed it more than 10 minutes ago.
- A run that is not checked, or whose checks failed, shows the warning of VS Code on the button's dialog. The decision then carries `unchecked: true`, and the machine records it as the confirmed override it is today.

**3. The machine carries it out.** A machine with offers asks `GET /api/machine/decisions` every 3 seconds. For each decision it checks, in this order: approvals are on for this computer and this kind (part 5); the offer is one it made; the seal still fits the state now; the decision is not older than 10 minutes by the server's count; it was not carried out before. Then it calls the same method as the button in VS Code, so every refusal of today holds: a finding of level "stop" refuses a plan, a chat that is busy refuses, and so on.

- It shows a notice in VS Code: "Approved on the operations web by <user>: <what>."
- It writes the audit log with source `web` and the user's name, and sends the result with its next picture. The site shows done, or the refusal's message (cut and with secrets hidden, as other texts).
- A machine that is offline does nothing. A decision that waited 10 minutes is dropped, so a yes does not fire the next morning.

**4. Who may press.** Proposed (open question 1): the person whose account let the machine in may press every kind for it. A Lead or an Admin of the workspace may press `plan`, `step`, and `stage` for any machine of the workspace. `merge`, `push`, and `deploy` use the owner's git sign-in and stay with the owner. A Member sees the buttons of their own machines only; a Viewer sees none.

**5. Each computer agrees, per kind.** Off until the person at the computer turns it on, as the other extras of **Connect Operations Web** are:

- a new extra `approvals` (`xdevAi.observe.approvals`, `false`), agreed to on this computer when connecting, and locked for MCP clients like the other `xdevAi.observe.*` settings;
- `xdevAi.observe.approvalKinds`, default `["plan", "step", "stage"]`. `merge`, `push`, and `deploy` are added by the person, at that computer.

The consent text says what it means: "People who may approve on that site can then start work on this computer, and, for the kinds you add, merge, push with your git sign-in, and ask for a deploy. So can someone who takes over that site."

With `approvals` on, the machine also sends what a person must read before the yes: the tasks of a waiting plan (role, title, repository, model; not the brief, open question 2) and the draft of a stage. Both are new to the site and are named in the consent text.

**6. The server records decisions.** Who decided what, when, from which address, and what the machine answered, kept as long as audit entries (36 months) and shown in the audit view to Admins and Leads.

**7. MCP.** `xdev_observe_status` returns whether approvals are on and for which kinds. No tool turns them on: the settings are locked for clients.

Options turned down:

| Option | Why not |
| --- | --- |
| The site sends actions (`merge run X`) instead of accepting offers | A server that was taken over could then name any action at any time. With offers it can only say yes to what already waits, as it was shown. |
| Lead and Admin press every kind for every machine | A merge or a push is made with the owner's git sign-in and name. |
| No seal | The yes could land on a plan that was replaced after the person read it. |
| The server calls the machine (WebSocket, push) | Machines sit behind NAT and company firewalls, and a listening port on a member's computer is a new way in. Asking every 3 seconds is enough for a button. |
| Reject and request changes on the site | Needs text from the site to an agent (Non-goals). |

## What someone who took over the server could do

For a computer with approvals on, and only for the kinds it allows: say yes to whatever that computer offers at that moment, under any user's name. Not possible: making a plan, changing what a plan or a commit holds, running a command, changing a setting, reading code. Together with the library, which already comes down from the server, they could add a note for the agents and then approve a plan that waits. That is why `merge`, `push`, and `deploy` are off until a person adds them, and why every decision shows a notice at the computer.

## Files and symbols to change

- `src/observe.ts`: `ObservePayload.offers`, `ObservePayload.decided`; building offers and seals; the consent text (`observeConsent`).
- `src/observe-command.ts`: the `approvals` extra, the 3-second ask, carrying out a decision, the notice.
- `src/squad-chat.ts`, `src/squad-view.ts`: what `mergeRun`, `pushRun`, and `deployRun` do after their dialogs, callable without a dialog (`mergePlan`, `deployPlan`, and `pushTargets` already build what is confirmed).
- `src/audit.ts`: source `web`. `src/mcp.ts`: the status and the locked settings. `package.json`: the two settings.
- `server/store.cjs`: offers, decisions, the decision record. `server/ops-server.cjs`: `POST /api/decide`, `GET /api/machine/decisions`, rights, the password check. `server/public/app.js`: the buttons and dialogs. `server/README.md`: "The site only shows" is rewritten, with the section above.
- Tests: `test/observe.test.cjs`, `test/observe-command.test.cjs` (against a real server), `test/ops-server.test.cjs`, `test/ops-web.test.cjs`. `CHANGELOG.md`.

## Acceptance checks

`npm test` passes, with tests that show:

1. Approvals off, or a kind not in `approvalKinds`: no offer of that kind is sent, and a decision for it is not carried out.
2. A plan that waits is approved from the site by its owner; the run exists on the machine; the audit log has source `web` and the name; the site shows done.
3. A decision whose seal does not fit (the plan was replaced), that is older than 10 minutes, or that was carried out before, does nothing and is answered as refused.
4. A decision for an offer the machine never made does nothing.
5. Rights: a Viewer and a Member of another machine get 403; a Lead gets 403 for `merge`, `push`, `deploy` on another person's machine; a user of another workspace sees no offer.
6. `merge` on a run that is not checked needs `unchecked: true`, and the run is then recorded as overridden, as in VS Code.
7. `merge`, `push`, `deploy` without a fresh password are refused with 401.
8. A server from before this change gets a payload with `offers` and keeps working; a machine from before this change gets no buttons.

## Later

- Decisions signed in the browser with a passkey whose public key the machine keeps, so that a server that was taken over cannot say yes for anyone.
- Answering a blocked step with one of the choices the worker gave.
- A notification to the person's phone when something waits.

## Open questions

1. **Who may press?** Recommended: as in part 4. The wider choice is Lead and Admin for every kind.
2. **Does the site get the brief of each task of a plan?** A brief is close to a prompt, which the site never got. Without it a person approves from titles. Recommended: send titles only, and let the consent text say that the full plan is read in VS Code or in the Lead session.
3. **A merge on the site is a yes without reading the diff.** The site shows file counts, the check state, and after a push the link to the merge request. Recommended: accept this for the owner, who can read the diff in VS Code, and keep `merge` off by default.
4. **Is the 3-second ask acceptable** for the server (one small request per machine that has an offer)? Recommended: yes; 5 seconds when more than 50 machines are connected.
