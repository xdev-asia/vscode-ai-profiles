# Deployed result as a link and a QR code design (V3)

Status: proposed on 2026-12-10, not approved. No code is written before the reviewer approves this spec and answers the open questions at its end.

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

**2. What the machine sends.** For a run with a deploy, each picture carries `deploys`, one entry per repository that has one: the repository's name, `from`, `to`, the link of the deploy merge request, the `open` address, and the last health result (`status`, `time`). The address of the health check is not sent: it can name an internal path. The server checks each field and cuts it to size, as it does for `mergeRequest` (`link` in `server/store.cjs`).

**3. What the page shows.** In the detail of a run, under the merge request, a part **Bản đã deploy** for each entry:

- the `open` address as a link, and a QR code of it;
- the state in words: "Chờ merge yêu cầu deploy" with the link of that request, "Đang chạy · 200 · 2 phút trước", or "Không trả lời · 503 · 2 phút trước";
- the sentence "Địa chỉ của môi trường `<to or from>`: có cả các thay đổi khác đã merge vào đó."

The QR code is shown only when the last health result is from after the deploy and is a 2xx status. Before that the page shows the link without a code, so nobody scans a code that leads to the version before this run.

**4. The QR code is drawn in the page.** A small encoder in `server/public/qr.js` (byte mode, error correction M, versions 1 to 10, which hold an address of up to 213 characters) draws an SVG. A longer address gets the link only. No library, no other site: the page's rules allow neither, and an address of an internal environment must not go to a QR service.

**5. Health after a deploy.** Today health is checked when a person asks. With an `open` address set, the machine also calls the health address once a minute for 30 minutes after the deploy was recorded, and stops at the first 2xx answer, so the page turns to "Đang chạy" without anyone pressing a button. It runs only in the window that recorded the deploy.

**6. MCP.** `xdev_squad_run` returns `open` with the deploy of each repository. `xdev_settings_set` already changes `xdevAi.squad.deployTargets`, after the person's yes.

Options turned down:

| Option | Why not |
| --- | --- |
| Use the `health` address without its path as the address to open | The app and its health check can be on different hosts, and a guess would send people to the wrong place. |
| A QR image from a web service | The page's rules block it, and it sends the address outside. |
| A QR library from npm | The server has no dependencies, and none are added for one picture. |
| Show the code as soon as the deploy is asked for | It would lead to the version before this run. |

## Files and symbols to change

- `package.json`: `open` in `xdevAi.squad.deployTargets`. The reader of that setting (`deployFor`) and the Project tab.
- `src/observe.ts`: `deploys` on a run in `ObservePayload`, and `observeConsent` (one more item: "the address of a deployed result").
- `src/squad-view.ts`: the health calls after a deploy.
- `src/mcp.ts`: `open` in what `xdev_squad_run` returns.
- `server/store.cjs`: reading and keeping `deploys`. `server/public/app.js`, `app.css`: the part of the page. New `server/public/qr.js`, added to `server/kustomization.yaml` and `index.html`.
- Tests: `test/observe.test.cjs`, `test/ops-server.test.cjs`, `test/ops-web.test.cjs`, and new `test/qr.test.cjs`. `server/README.md` ("What is sent"), `CHANGELOG.md`.

## Acceptance checks

`npm test` passes, with tests that show:

1. A run with a deploy and an `open` address sends `deploys`; a run without a deploy sends none; the health address is never in the payload.
2. The server drops an `open` that is not `http` or `https`, carries a user name, or is longer than 300 characters, and keeps the rest of the payload.
3. The page shows the link and no code before a 2xx health result from after the deploy, and the code after it.
4. `test/qr.test.cjs`: for three addresses (20, 80, and 200 characters) the modules the encoder draws equal a stored pattern that was checked once by scanning it with a phone. An address of 214 characters gives no code.
5. A payload from an older extension (no `deploys`) and a server from before this change both keep working.

By hand, written into the pull request: the code on the page of a real run is scanned with a phone and opens the address.

## Open questions

1. **Is the address of the environment enough,** or is a preview per run needed for what this is shown for? Recommended: the environment's address, with the sentence that says what it holds. A preview per run needs its own deploy pipeline per branch and is not a week's work.
2. **Who sees the address?** Recommended: everyone who sees the run, Viewers included. It is the address of an environment, and a person without network access to it cannot open it.
