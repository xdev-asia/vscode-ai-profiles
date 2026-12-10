# Value page design (V1)

Status: approved by the reviewer on 2026-12-10 ("do all of it"), with the recommended answer to each open question at its end.

Roadmap line V1, approved by the reviewer on 2026-12-10: "a value page on the operations web. For each change: the time from the request to the merge request, the cost of the AI, the minutes a person spent at the gates, the tries, and the check state. Against a baseline the team enters, it shows the hours and the money saved. This brings forward the per-workflow figures of Phase 5." The line is added to `docs/sdlc-roadmap.md` by #47. Read from: `origin/main` (479eeab). A statement marked **[Not verified]** was not read in this repository.

## Goal

- By 2026-12-17 the team shows a decision maker what the tool saved, with figures that hold up when questioned.
- The page shows only what a machine measured and the server kept, and each figure has its formula on the page. A figure that cannot be computed is shown as missing, with the reason. A guess is never shown as a measurement.
- A saving is shown only against a baseline that an Admin or a Lead entered, and only for a change that is finished, delivered, and passed its checks. The first cut is built and tested by one worker in about a day and a half: one day for the server and the page, half a day for the extension and MCP.

## What exists today

| Part | Where | Behaviour |
| --- | --- | --- |
| The payload | `ObservePayload`, `observePayload()` in `src/observe.ts` | Per run: `startedAt` (`RunRecord.time`), `finishedAt`, `mergeRequest` (the first `tree.pushed.url`), `check` (`state`, up to five `reasons`, `actions`), and per step `attempts`, `costUsd`, `tokens`, `ms`. No time of a push or a merge, no `batch`, no `combinedInto`. One workflow per window (`Thread.workflow`): `startedAt` (`Workflow.time`), `stage` (the count of approved stages), `draft`, `planWaiting`, `runs`. `Workflow.log`, with the time and the approver of each approved stage, is not sent. |
| The audit log | `AuditLog.record()` in `src/audit.ts`; `payload()` in `src/observe-command.ts` | The newest 100 entries go up as `at`, `source`, `action`, `ok`, `error`. The details stay on the machine, so the server cannot tie an entry to a run. An approval is recorded only when it is made through MCP: `squad_approve_plan`, `squad_answer`, `workflow_request_approval`, `workflow_approve_override` (`squadRunTool`, `workflowTool` in `src/mcp.ts`). A click in the Squad view records none (`approvePlan()`, `updateWorkflowOrCustomizations()` in `src/squad-view.ts`). `workflow_approve_stage` is only sample data in `server/demo.cjs`. |
| The start of a run | `approve()` in `src/squad-chat.ts` | `RunRecord.time` is set when the plan is approved and the worktrees are made. The time of the request is not kept: `Plan` and `SquadChatEntry` have no time. |
| Push and merge | `recordPush()`, `recordMerge()`, `RunTree` in `src/squad-chat.ts` | `tree.pushed.time` is the newest push; a later push replaces it. `tree.merged` is the time of the local merge. Neither is sent. xDev AI does not know when a merge request is merged on the git host. |
| The waits at the gates | `Plan`, `RunStep`, `completeStage()` in `src/squad-chat.ts`; `Workflow` in `src/workflow.ts`; `guardDelivery()` in `src/run-check.ts` | Plan: no start is kept; the end is `RunRecord.time`. Stage draft: no start is kept (`Workflow.draft` is text); the end is `Workflow.log[i].time`. Blocked step: the start is `RunStep.ended`; the time the step went on is a local variable in `executeStep()`. Merge warning: both ends are audit entries (`squad_merge_warned`, `squad_merge_unchecked`, the same for push), and the yes is `RunRecord.override.time`. No gate has both ends in a field that is sent. |
| Tries and cost | `executeStep()`, `gateStep()` in `src/squad-chat.ts`; `src/squad-worker.ts`; `src/squad-codex.ts` | `attempts` grows by one each time a step starts. A step's cost is the `total_cost_usd` its CLI reports; the Codex worker reports 0. `RunRecord.costUsd` also holds the reviews of an AI approver (`saved.costUsd += verdict.costUsd`); the payload sends the step costs only. Lead's turns are on no run: `Thread`, `Plan` and `Workflow` have no cost field. |
| What the server keeps | `readPayload()`, `Store.ingest()`, `Store.prune()` in `server/store.cjs`; `server/README.md` | Per run: `time`, `finished`, `mr`, `check`, `cost`, `tokens`, the steps with `tries`, `cost`, `tokens`, `ms`, and `changed` (when the server saw the state change). Per workflow: `time`, `stage`, `draft`, `planWaiting`, `runs`, `updated`. Runs, workflows and daily figures stay 24 months, audit entries 36 months. A machine keeps 10 runs per project (`runLimit`), so the server is the long memory. A field the server does not know is dropped. |
| Projects and roles | `Store.scope()`, `Store.state()`; `actorIn()`, `api()` in `server/ops-server.cjs` | A project record holds `id`, `name`, `first`, `last`, `members`, `w`. Admin sees the workspace. Lead sees its projects. Member sees the projects of its machines and those it is given. Viewer sees overview and cost, and gets run titles and costs in `/api/state` today; it gets no logs and no documents. |
| The page | `VIEWS`, `F`, `SCOPE`, `card()`, `table()`, `tile()`, `form()` in `server/public/app.js` | Eight views are drawn from one `/api/state` answer. The filters are `F.range` (7, 14, 30 days), `F.project`, `F.member`. A view that `SCOPE` does not name gets all three. The library loads its own data (`loadLibrary()`). |
| MCP | `workflowTools` in `src/mcp.ts` | No tool returns metrics: the word is not in `src/mcp.ts`. `squadMetrics()` in `src/squad-chat.ts` goes to `snapshot()` only. |

## Non-goals

- The attention of a person. Only waiting can be measured, and waiting is an upper bound of attention.
- The wait at each single gate, the time in each stage, the DORA figures (Phase 5), the CI state, and the merge on the git host (Phase 3).
- Any estimate: no working-hours calendar, no cap on a wait, no default baseline. No saving summed over several projects or currencies.
- Any action on a run from the web. The site only shows.

## Design

### 1. A row is one change

- A change is a set of runs of one project and one member that belong together. Two runs belong together when a workflow lists both (`workflow.runs`), when they are tasks of one parallel plan (`batch`), or when one was merged into the other (`combinedInto`).
- A run with none of these links is a change by itself, so a run without a workflow still has a row. The row is named by the workflow's title, else by the title of its first run, and says "Workflow" or "Run".
- One request then has one row and meets the baseline once. Without this rule a plan of three parallel tasks would claim the baseline three times.

### 2. Four new fields per run

A machine sends them in `observePayload()`. All four are optional and `v` stays 1. No new time is recorded on the machine: `deliveredAt` uses times that `recordPush()` and `recordMerge()` already keep.

| Field | From | Meaning | The server reads it with |
| --- | --- | --- | --- |
| `deliveredAt` | `tree.merged`, `tree.pushed.time` | Sent when the run is not active, has a worktree, and every worktree was merged or pushed at or after `RunRecord.finished`. It is the latest of those times. A run that changed after its push has none. | `moment()` |
| `batch` | `RunRecord.batch` | The id of the parallel plan. | `isId()` |
| `combinedInto` | `RunRecord.combinedInto` | The id of the run this one was merged into. | `isId()` |
| `costUsd` | `RunRecord.costUsd` | The cost of the run as the machine counts it: the steps and the AI approver's reviews. | `amount(value, 1e6)` |

### 3. The measured figures of a row

A run needs delivery when it has a `branch` and was not merged into another run of the row.

| Figure | Label on the page | Formula | Shown when it is missing |
| --- | --- | --- | --- |
| Request | | `workflow.time` when the row has a workflow, else the earliest `run.time` | A row without a workflow says "từ lúc duyệt plan". |
| Delivery | | The latest `deliveredAt` of the runs that need delivery. All of them must have one, and no run of the row may be active. | "Chưa xong", "Chưa giao", or "Không rõ lúc giao" for a run with a link and no time |
| Lead time | Yêu cầu → MR | delivery − request, in hours and minutes | "–" |
| Worker time | Worker chạy | The largest, over the runs of the row, of the sum of that run's step `ms` | 0 |
| Wait | Chờ người (tối đa) | lead time − worker time, not below 0 | "–" without a lead time |
| AI cost | Chi phí AI | The sum, over the runs, of the larger of `costUsd` and the sum of the step costs, in USD | "Thiếu chi phí" when a step has tokens and a cost of 0 |
| Tries | Lần thử | The sum of the step `tries`, with the count of steps that ran | 0 |
| Check | Kiểm tra | The worst `check.state` of the runs that need delivery: `failed`, `unchecked`, `overridden`, `passed`. A run without `check` counts as `unchecked`. | The words of `checkWords()` |

What the wait is, in the words the page uses under "Cách tính":

- It is all the time between the request and the delivery in which no worker of the change worked. The steps of one run work one after the other (`currentStep()`, `ActiveRun.claims`), so the subtraction holds for one run. For several runs only the longest is subtracted, so runs that overlap never make the wait too small.
- Every gate lies inside it: the plan, the stage drafts, the start of each step, a blocked question, the merge warning. So it is an upper bound of the time the change waited for a person, and that time is an upper bound of the person's attention. It is not the attention.
- It also holds Lead's own turns, the verify commands, the set-up of a worktree, nights, weekends, and the time the computer was off.
- For a row without a workflow the clock starts when the plan was approved: writing the request and reading the plan are not in it. Work a person does on the change while a worker runs is not seen.

### 4. The baseline and the saving

- One baseline per project, on the project record in `store.json`: `baseline: { hours, leadHours, rate, currency, usdRate, by, at }`. `forgetProject()` removes it with the project.
- `leadHours`, optional: the hours on the clock that passed before the tool between a request and its open merge request, nights and weekends included; above 0, at most 100,000. It is the same kind of figure as the measured lead time, so the two can be set side by side without any assumption.
- `hours`: the person-hours one change took before the tool, from the request to an open merge request; above 0, at most 10,000. `rate`: the cost of one person-hour; 0 to 1e9. `currency`: three capital letters. `usdRate`: how much of that currency one US dollar is; above 0, at most 1e6, and 1 for USD. Anything else is refused with 400.
- An Admin, or a Lead who may see the project, sets or clears it: `PUT /api/value/baseline` with `{ project, hours, rate, currency, usdRate }` or `{ project, clear: true }`. The request passes `ownPage()`. The server keeps who set it and when, and the page shows both.
- There is one number, so every counted change of the project is set against the same `hours`, whatever its size. The page says so: "Một baseline cho mọi thay đổi của dự án."
- A new baseline changes the saving of every row. Earlier baselines are not kept in the first cut.
- A row is counted when it is delivered and its check is `passed`. Never counted: a row with an active run, a row that was not merged or pushed, and a row whose check is `failed` or `unchecked`. Each says why in the saving cells.
- An `overridden` row was delivered while nothing had checked it. It is listed with its measured figures and "Giao khi chưa kiểm", and it is not counted. A tile gives the number of such rows.
- Faster = `leadHours` − lead time in hours, for a counted row when `leadHours` is set. Label: "Nhanh hơn baseline". Both sides are time on the clock, one entered and one measured. This is the figure to quote first.
- Hours saved = `hours` − wait in hours. Label: "Giờ tiết kiệm (tối thiểu, theo số đo)". The wait is an upper bound of the person's time, so this is the least the change saved, and a change that waited a night can show less than 0.
- Money saved = hours saved × `rate` − AI cost × `usdRate`, in `currency`. Label: "Tiền tiết kiệm (theo số đo)". It is not shown for a row with "Thiếu chi phí". The page says: "Chưa gồm chi phí các lượt của Lead."
- A negative value is shown as it is. The totals are plain sums over the counted rows; nothing is raised to 0.
- Without a baseline the page shows the measured figures and "Chưa có baseline" in the saving cells. With "Mọi dự án" in the filter it shows the measured figures and "Chọn một dự án để xem tiết kiệm so với baseline."

### 5. The page, the roles, the export

- A new view `value` with the label "Giá trị", after `cost` in `VIEWS`. It is not in `SCOPE`, so it has the three filters.
- The rows come from `GET /api/value?days=&project=&member=`, loaded when the view opens and on each refresh, as the library is. One function, `valueRows()` in the new `server/value.cjs`, computes rows and totals; the page computes nothing. A row is in the period by its delivery time, else by its newest `finished`, else by its start.
- Tiles: "Thay đổi được tính", "Yêu cầu → MR (trung vị)", "Chi phí AI", "Chờ người (tối đa)", "Giao khi chưa kiểm", and with a baseline "Nhanh hơn baseline (trung vị)", "Giờ tiết kiệm (tối thiểu, theo số đo)" and "Tiền tiết kiệm (theo số đo)".
- The table has the columns "Thay đổi", then the labels of part 3, then "Nhanh hơn baseline", "Giờ tiết kiệm" and "Tiền tiết kiệm". The card "Baseline của dự án" shows the four values, who set them and when, and for an Admin or a Lead the button "Đặt baseline". The card "Cách tính" holds the formulas and the list of part 3.
- All four roles see the page, for the projects `Store.scope()` lets them see. All of them see the money and the `rate`: a figure whose inputs are hidden cannot be checked. Only an Admin or a Lead changes the baseline.
- "Tải CSV" is a link to `GET /api/value.csv` with the same filters; `days` may be up to 730. One line per row: `project, member, kind, id, title, requested_at, delivered_at, lead_minutes, worker_minutes, wait_minutes_max, cost_usd, tries, steps, check, counted, reason, baseline_lead_hours, faster_hours, baseline_hours, rate, currency, usd_rate, saved_hours, saved_money`. Times are ISO 8601 in UTC. A title comes from a machine: a cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'`, so a spreadsheet does not run it as a formula.

### 6. MCP

- New read-only tool `xdev_workflow_metrics`, made with `workflowTool()` next to `workflow_report`. It is the tool the roadmap names in Phase 5.
- It returns the changes of this window, from the runs the machine still keeps (at most 10) and the current workflow: for each the figures of part 3 as `requestedAt`, `deliveredAt`, `leadMs`, `workerMs`, `waitMs`, `costUsd`, `tries`, `steps`, `check`, `counted`, `reason`. They come from `changeFigures()` in the new `src/value.ts`; a test sends the same runs to a real server and compares the two.
- It returns no baseline and no saving. Its `note` says: "The baseline and the saving are kept on the operations web, on the page Giá trị." The baseline is not set through MCP: a machine token is a member's, and the baseline is for an Admin or a Lead who is signed in to the site.

### 7. Compatibility and privacy

- An older extension sends none of the four fields. Its rows show cost, tries and check; the lead time, the wait and the saving are missing, with "Không rõ lúc giao" or "Chưa giao". The server never takes the time it received a payload as a delivery time.
- A run kept before the update gets its `deliveredAt` only when a machine with the new version still holds it. Changes older than that show no saving. The team must update before 2026-12-17 to have counted rows.
- An older server drops the four fields in `readPayload()` and answers as before. The MCP tool works without a server.
- The four fields are two ids, one time and one number. No source code, diff, prompt, chat text or verify command is added. The server checks each and cuts it to size, as every other field. `observeConsent()` and "What is sent" in `server/README.md` name them.
- The baseline is numbers and a currency code typed on the site. A machine cannot send or change it.

### Options turned down

| Option | Why not |
| --- | --- |
| A row per run only, or per workflow only | Per run, a parallel plan would meet the baseline once per task. Per workflow, a run without a workflow would not appear. |
| The wait at each gate, from new times on the machine | It needs the time a plan was proposed, a draft was saved, and a blocked step went on, at about eight places in `src/squad-chat.ts`. It does not fit the first cut. See Later. |
| Waits from the audit log, or from the times the server saw a state change (`changed`, `updated`) | Only MCP approvals are recorded, and the entries carry no run id. A machine that was offline sends late, and the error cannot be known. |
| A baseline per workspace, or per kind of change | Projects differ in the size of a change. No kind is sent, and reading one from a title is a guess. |
| A baseline in the extension's settings | Each machine could set its own saving. |
| Counting an `overridden` row | Nothing checked the change, so it cannot stand for a change of the baseline's quality. |
| A cap on a wait, or working hours only | It is an assumption, not a measurement. |
| The page computes the figures from `/api/state` | The CSV and the page would have two copies of the formulas. |

## Files and symbols to change

| File | Change |
| --- | --- |
| `src/observe.ts` | `ObservePayload.runs[]` and `observePayload()`: the four fields of part 2. `observeConsent()`: one sentence. |
| `src/value.ts` (new, no `vscode`) | `changeFigures(runs, workflow)`: the rows of part 3 from `RunRecord` and `Workflow`. |
| `src/mcp.ts` | `workflowTool('workflow_metrics', …)` in `workflowTools`. |
| `server/store.cjs` | `readPayload()` reads the four fields; `Store.setBaseline(project, baseline, user)`. |
| `server/value.cjs` (new) | `valueRows(runs, workflows, baselines, filter, now)` and `valueCsv(rows)`. |
| `server/ops-server.cjs`, `server/kustomization.yaml` | In `api()`: `GET /api/value`, `GET /api/value.csv`, `PUT /api/value/baseline`. `value.cjs` in the files of `xdev-ops-server`. |
| `server/public/app.js`, `server/public/app.css` | `VIEWS.value`, its loader, the baseline form with `form()`. |
| `server/demo.cjs` | Sample runs with `deliveredAt` and one baseline, so the page has rows. |
| `server/README.md`, `README.md`, `CHANGELOG.md` | The page, the fields, the tool, and a line under Unreleased. |

## Acceptance checks

`npm test` passes with these new tests, and `node server/demo.cjs` shows rows and a saving on the page "Giá trị".

1. `test/observe.test.cjs`: a finished run whose worktree was pushed after it finished carries `deliveredAt`, `batch`, `combinedInto` and `costUsd`. An active run, a run without a worktree, and a run that finished again after its push carry no `deliveredAt`.
2. `test/ops-server.test.cjs`: `readPayload()` keeps a good value of each field, drops a wrong one, and the payload still stands. A payload without the fields is kept as today.
3. `test/ops-server.test.cjs`: `GET /api/value` gives one row for a workflow with two runs, one row for three runs of one `batch`, and one row for a run alone. The lead time, the worker time, the wait, the cost and the tries equal values worked out by hand in the test.
4. `test/ops-server.test.cjs`: no saving without a baseline. With one, only the delivered row with check `passed` is counted. The rows that are active, not delivered, `failed`, `unchecked` and `overridden` have no saving and the right reason. A wait above the baseline gives a negative saving, and the total holds it. With `leadHours`, a counted row has "faster" as `leadHours` minus its lead time; without it the cell is empty.
5. `test/ops-server.test.cjs`: a Member and a Viewer get 403 on `PUT /api/value/baseline`; a Lead gets 404 for a project it may not see; a wrong number or currency gets 400. A Viewer reads `GET /api/value`. A user of another workspace gets no row. `GET /api/value.csv` has the header of part 5 and the same numbers, and a title `=1+1` starts with `'`.
6. `test/ops-web.test.cjs`: the view "Giá trị" shows the tiles, the rows, "Cách tính" and the link "Tải CSV". A Viewer sees no "Đặt baseline". A title a machine sent is text, not markup. With "Mọi dự án" there is no saving tile.
7. `test/observe-command.test.cjs` and `test/mcp-squad.test.cjs`: the same runs give the same `leadMs`, `workerMs`, `waitMs`, `costUsd` and `tries` from `GET /api/value` on a real server and from `xdev_workflow_metrics`, which returns no baseline. The count of tools in `test/mcp.test.cjs` (16 today) follows. **[Not verified]** that this count includes the workflow tools.

## Later

- The wait at each gate. It needs new times on the machine: when a plan was proposed (`Plan`), when a stage draft was saved (`Workflow`), when a blocked step went on (`RunStep`); and `Workflow.log` in the payload, without the approver's name. This also gives the time in each stage of Phase 5, and the time of the request for a run without a workflow.
- Lead's cost per plan and per workflow, and a cost for Codex steps and for steps of an API account, so the AI cost is whole. **[Not verified]** whether a step of an API account records a cost; the assignment read in `executeStep()` sets none.
- **[Not verified]** whether the time a person works in a step's terminal is in `ms`. If it is, that time is taken out of the wait.
- A baseline per kind of change, and the history of baselines with who changed them.
- An estimate of attention with working hours, shown apart and named an estimate.
- The CI state and the merge on the git host (Phase 3), several workflows per workspace (Phase 4), the saving through MCP with the machine's token, a JSON export, and the dashboard tab in xDev Squad (Phase 5).

## Open questions

1. A change that waits overnight counts the night as waiting, so its saving can be negative. Is the wait counted in full? Recommended: yes. Any cap is an assumption the decision maker can question, and the CSV lets anyone work out another view.
2. Is a change that was merged or pushed while unchecked (`overridden`) left out of the saving? Recommended: yes, with its count on a tile.
3. May a Member and a Viewer see the cost of one person-hour? Recommended: yes, as one blended figure for the project, never the salary of a person. Without it the money cannot be checked.
4. Lead's cost is not recorded per change, so the AI cost is too low by that amount. Does the first cut show the money with the sentence that says so, or no money until Lead's cost is recorded? Recommended: show it with the sentence.
5. Must a machine that is already connected be asked again, because four fields are added? Recommended: no. They are of the kinds the person agreed to (times, cost, run ids), and the consent text and the README are updated.
6. Who gives the baseline numbers for 2026-12-17, and from which source? Recommended: the Lead of each project, from the tracker's records of the last quarter, with the source named in the report.
