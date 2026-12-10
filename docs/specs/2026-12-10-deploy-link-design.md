# Deployed result as a link and a QR code design (V3)

Status: approved by the reviewer on 2026-12-10, with the recommended answer to each open question at its end. Parts 2, 3, 5 and 6 and the acceptance checks were changed after the review, with the reviewer's yes on 2026-12-10: see "Changed after the review (2026-12-10)".

Roadmap line V3, approved on 2026-12-10. Read from: `origin/main` (479eeab).

## Goal

A person who looks at a run on the operations web opens what the run deployed with one click, or with a phone and the QR code, and sees whether it answers.

## What exists today

| Part | Where | Behaviour |
| --- | --- | --- |
| Deploy targets | `xdevAi.squad.deployTargets` in `package.json` | Per repository: `from`, `to`, and `health`, an address that answers when the app is up. No address for a person to open. |
| Deploy of a run | `deployRun`, `deployPlan` in `src/squad-view.ts`; `recordDeploy` in `src/squad-chat.ts` | Opens a GitLab merge request `from → to` and keeps `tree.deploy` (`from`, `to`, `url` of that merge request, `time`). Merging it, which starts the pipeline, is done by a person in GitLab. |
| Health | `checkHealth` in `src/squad-view.ts`; `recordHealth`; `xdev_squad_health` | Calls the health address when asked and keeps `tree.deploy.health` (`url`, `status`, `time`). |
| What the site gets | `observePayload` in `src/observe.ts`; `server/store.cjs` | The link of the first merge request of a run (`mergeRequest`, kept as `mr`). Nothing about a deploy. |
| The page | `server/ops-server.cjs`, `server/public/` | Scripts and images come from the server only (`script-src 'self'`, `img-src 'self' data:`). The server has no dependencies. |

## Non-goals

- A preview environment per run. The address is that of the environment the repository deploys to (`dev`, for example). It shows this run together with everything else that was merged there. The page says so.
- Starting or merging a deploy from the site (V4 covers the yes).
- Calling the health address from the server. The machine calls it, as today.

## Design

**1. An address to open.** A deploy target gets an optional `open`: the address a person opens, for example `https://shop.dev.example.com`. It is checked as an `http` or `https` address without a user name or a password, of at most 300 characters. A value that is not one is ignored, and **Squad → Project** says so.

**2. What the machine sends.** For a run with a deploy, each picture carries `deploys`, one entry per repository that has one: the repository's name, `from`, `to`, the link of the deploy merge request, the `open` address, the last health result (`status`, `time`), and what part 5 learned in GitLab: `state`, `mergedAt`, `liveAt`, and the pipeline (`status`, and its `web_url` as `url`). The address of the health check is not sent: it can name an internal path. Nor is why a state is unknown, which can name a path on the machine. The server checks each field and cuts it to size, as it does for `mergeRequest` (`link` in `server/store.cjs`): the state from a fixed list, the times with `moment()`, the pipeline status from GitLab's list and its link with `link()`.

**3. What the page shows.** In the detail of a run, under the merge request, a part **Bản đã deploy** for each entry:

- the `open` address as a link, and a QR code of it in the state `up` only;
- the state in words, from `state`:

  | State | Words |
  | --- | --- |
  | `waiting` | "Chờ merge yêu cầu deploy", with the link of that request |
  | `closed` | "Yêu cầu deploy đã đóng, không merge", with the link of that request |
  | `deploying` | "Đang deploy · pipeline running", with the link of the pipeline; "Đang deploy" before there is one |
  | `pipelineFailed` | "Pipeline lỗi · failed", with the link of the pipeline |
  | `deployed` | "Đã deploy · 5 phút trước" (no health address to call) |
  | `up` | "Đang chạy · 200 · 2 phút trước" |
  | `down` | "Không trả lời · 503 · 2 phút trước" |
  | `unknown`, or no state | "Chưa biết bản nào đang chạy trên môi trường" |

- under `up`, `down` and `deployed` without a pipeline: "Không thấy pipeline: tính từ lúc merge";
- the sentence "Địa chỉ của môi trường `<to or from>`: có cả các thay đổi khác đã merge vào đó."

The QR code is shown only in the state `up` with a `liveAt`: GitLab says this run's version is on the environment, and the health address answered 2xx after that. In every other state the page shows the link without a code, so nobody scans a code that leads to the version before this run. `up`, `down` or `deployed` without a `liveAt` is shown as unknown. A deploy from an older extension has no state, and is shown as unknown: its 2xx can come from the version before.

**4. The QR code is drawn in the page.** A small encoder in `server/public/qr.js` (byte mode, error correction M, versions 1 to 10, which hold an address of up to 213 characters) draws an SVG. A longer address gets the link only. No library, no other site: the page's rules allow neither, and an address of an internal environment must not go to a QR service.

**5. Which version runs, from GitLab's record of the deploy.** The window that recorded the deploy follows it with `glab` (`xdevAi.sdlc.gitlabCli`, the CLI and sign-in that already read issues), once a minute for up to 2 hours, so the page turns to "Đang chạy" without anyone pressing a button. One watch per run and repository, in that window only; **Check health** and `xdev_squad_health` start it again when it had stopped, for 2 more hours.

1. The merge request that carries the run to the environment: with `to`, the deploy merge request (`tree.deploy.url`); without `to`, the run's own merge request into `from` (`tree.pushed.url`). Its host, project path and number come from its link.
2. `glab api --hostname <host> projects/<path, URL-encoded>/merge_requests/<iid>`, in the repository's folder. Not merged: `waiting`. Closed: `closed`, and the watch ends. Into another branch than `to` (else `from`): `unknown`.
3. Merged: it keeps `merged_at` and the commit the merge left on the branch: `merge_commit_sha`; without one (a fast-forward), `squash_commit_sha`; without that either, the request's `sha`. Then `glab api "projects/<path>/pipelines?sha=<commit>&ref=<branch>"`, the newest first. Running, pending or any other status: `deploying`. Failed, canceled or skipped: `pipelineFailed`, and the watch ends. No pipeline at all 15 minutes after the merge: the merge itself counts as the deploy, since some environments deploy without one.
4. The pipeline passed (or the merge counted): its time is `liveAt`. Only now is the health address called: 2xx makes `up` and the watch ends; anything else makes `down`, and the watch goes on until the 2 hours end. Without a health address: `deployed`, and the watch ends. Once `liveAt` is known, a health check a person asks for sets `up` or `down` too.
5. `glab` that cannot run, a merge request not on GitLab, a link that cannot be read, or an error from GitLab three times in a row: `unknown`, with the reason (kept with the run, not sent to the site), and the watch ends. Before the third error the state stays as it was.

The health address is never called by the watch before `liveAt`: until then it answers for the version before this run.

**6. MCP.** `xdev_squad_run` returns `open`, `state`, `mergedAt`, `liveAt`, the pipeline and the reason of an unknown state with the deploy of each repository. `xdev_squad_health` starts a watch that had stopped. `xdev_settings_set` already changes `xdevAi.squad.deployTargets`, after the person's yes.

Options turned down:

| Option | Why not |
| --- | --- |
| Use the `health` address without its path as the address to open | The app and its health check can be on different hosts, and a guess would send people to the wrong place. |
| A QR image from a web service | The page's rules block it, and it sends the address outside. |
| A QR library from npm | The server has no dependencies, and none are added for one picture. |
| Show the code as soon as the deploy is asked for | It would lead to the version before this run. |
| Show the code at the first 2xx after the deploy was recorded (the design as first approved) | See "Changed after the review": the version before answers 2xx too. |
| Read the pipeline from the GitLab API with a token kept by xDev AI | `glab` already holds a sign-in for issues; no second secret to keep. |

## Files and symbols to change

- `package.json`: `open` in `xdevAi.squad.deployTargets`. The reader of that setting (`deployFor`) and the Project tab.
- `src/observe.ts`: `deploys` on a run in `ObservePayload`, and `observeConsent` (one more item: "the address of a deployed result, what GitLab says of the deploy with the link of its pipeline").
- New `src/deploy-link.ts`: `readOpen`, `mergeRequestRef`, and `DeployWatches`, the watch of part 5 with its runner, clock and timers given from outside.
- `src/squad-view.ts`: `watchDeploy` after a deploy and from `checkHealth`; `glabApi` runs `glab api` through `issueExec`. `src/squad-chat.ts`: the new fields of `tree.deploy`, `recordDeployProgress`, and `recordHealth` setting `up` or `down` once `liveAt` is known.
- `src/mcp.ts`: `open`, `state`, `mergedAt`, `liveAt`, `pipeline` and `reason` in what `xdev_squad_run` returns.
- `server/store.cjs`: reading and keeping `deploys`. `server/public/app.js`, `app.css`: the part of the page. New `server/public/qr.js`, added to `server/kustomization.yaml` and `index.html`.
- Tests: `test/observe.test.cjs`, `test/ops-server.test.cjs`, `test/ops-web.test.cjs`, `test/squad-env-deploy.test.cjs`, `test/squad-view.test.cjs`, `test/mcp-squad.test.cjs`, and new `test/qr.test.cjs`. `server/README.md` ("What is sent"), `README.md`, `CHANGELOG.md`.

## Acceptance checks

`npm test` passes, with tests that show:

1. A run with a deploy and an `open` address sends `deploys`, with its state, its times and its pipeline; a run without a deploy sends none; the health address and the reason of an unknown state are never in the payload.
2. The server drops an `open` that is not `http` or `https`, carries a user name, or is longer than 300 characters, a state not in the list, a time that is not one, and a pipeline status or link that is not one, and keeps the rest of the payload.
3. The page shows the link and no code in every state but `up` with a `liveAt`, a 2xx while the pipeline runs included, and the code in that state; it shows the words of part 3 for each state, and "Chưa biết bản nào đang chạy trên môi trường" for a deploy with no state.
4. `test/qr.test.cjs`: for three addresses (20, 80, and 200 characters) the modules the encoder draws equal a stored pattern that was checked once by scanning it with a phone. An address of 214 characters gives no code.
5. A payload from an older extension (no `deploys`, or `deploys` without `state`) and a server from before this change both keep working.
6. With a stand-in for `glab`, the clock and the timers: each state and each move between them (`waiting` → `deploying` → `down` → `up`; `closed`; `pipelineFailed` for a failed, canceled and skipped pipeline), the merge counted as the deploy after 15 minutes and not before, the commit read after a merge commit, a squash with a fast-forward, and a fast-forward, `unknown` without `glab`, off GitLab, for a link it cannot read, and after three errors in a row (and not after two with an answer between), the end after 2 hours, a watch started again by a health check, and no health call and no `up` before `liveAt`.
7. In the Squad view, with Node standing in for `glab`: the run's merge request is read on its host, in the repository's folder, then its pipeline, then the health address; **Check health** starts the watch again; with `to`, the deploy merge request is read, not the run's own.

By hand, written into the pull request: the code on the page of a real run is scanned with a phone and opens the address.

## Open questions

1. **Is the address of the environment enough,** or is a preview per run needed for what this is shown for? Recommended: the environment's address, with the sentence that says what it holds. A preview per run needs its own deploy pipeline per branch and is not a week's work.
2. **Who sees the address?** Recommended: everyone who sees the run, Viewers included. It is the address of an environment, and a person without network access to it cannot open it.

## Changed after the review (2026-12-10)

**The problem.** The first design showed the QR code once a health result from after the deploy was 2xx. With `to`, the deploy is recorded when the deploy merge request is opened, not when it is merged, and the environment then still runs the version before this run. The health check right after the deploy (`deployPlan` calls `checkHealth`) gets a 2xx from that version, so the code showed at once and the watch of part 5 never started. Without `to`, the deploy is recorded once the run's commit is on `from`, but the pipeline that deploys it may not have run yet: the same 2xx from the version before. A health address answers for whatever runs, not for this run's version.

**The design now.** The machine learns from GitLab, through `glab`, when this run's version is on the environment: the merge request that carries it was merged, and the pipeline of the commit the merge left on the branch passed (or, with no pipeline 15 minutes after the merge, the merge itself). That time is `liveAt`. The health address is called after it, and only a 2xx after it is `up`, the one state with a code. Anything the machine cannot know (`glab` missing, not GitLab, a link it cannot read, three errors in a row) is `unknown`, without a code. Parts 2, 3, 5 and 6 and the acceptance checks above say this in full; the reviewer approved it on 2026-12-10.

**Against the code**, what the approved text assumed and what holds:

- The deploy and the push do not run `glab`: both open their merge request with `git push -o merge_request.create …` (`Worktrees.push` and `Worktrees.deploy` in `src/squad-worktree.ts`), so no token is needed. Their host is what `Worktrees.remote` calls GitLab, a remote URL with "gitlab" in it, or any remote when `xdevAi.squad.mergeRequests` is `gitlab`; the deploy refuses another. `glab` runs only for issues (`issueExec` in `src/squad-view.ts`, `xdevAi.sdlc.gitlabCli`, in the workspace folder). The watch reuses that runner, in the repository's folder (where the deploy pushed), and gives the host of the merge request link with `--hostname`, so a GitLab whose name has no "gitlab" in it works when `glab` is signed in to it.
- "GitLab" for the run's own merge request is `tree.pushed.mergeRequest`: the push opened it with push options. A deploy merge request is always on GitLab.
- The link of a merge request is the one the push printed. Without one (a remote that prints none, or only a "new merge request" link), the state is `unknown`.
- `projects/<path>` needs the path URL-encoded (`group%2Fproject`).
- `squash_commit_sha` is not always the commit on the branch. With a merge commit and a squash, GitLab writes the squashed commit and then a merge commit, and the branch, and its pipeline, are at `merge_commit_sha`. Only with a fast-forward is `merge_commit_sha` empty, and the commit is `squash_commit_sha`, or the request's `sha` without a squash. The watch reads them in that order.
- A pipeline that is `skipped` deploys nothing, so it ends the watch as `pipelineFailed`, as `failed` and `canceled` do. `manual` (a job that waits for a person) keeps it `deploying`.
- A target without a health address had no state for a live version: it is `deployed`, without a code.
- A request into another branch than the one that deploys (a run pushed into `main` with a target `from: dev`) cannot say when `dev` got the run: `unknown`.
- On Windows, a `glab` installed as a `.cmd` script runs through `cmd.exe`, which refuses `%` and `&` (`launch` in `src/squad-worker.ts`): the state is then `unknown` with that reason. The usual `glab.exe` is not affected.
- Known limit: a pipeline that GitLab cancels because a newer commit on the same branch started one (interruptible jobs) gives `pipelineFailed`, though the newer pipeline deploys this run's version too.
