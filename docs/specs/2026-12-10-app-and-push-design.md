# The operations web as an app on a phone design (V5)

Status: approved by the reviewer on 2026-12-10. The reviewer chose an installable web app before 2026-12-17, with push notifications and approving in it, over an app for a store. The recommended answer to each open question at the end stands.

Roadmap line V5. It builds on V4 (`docs/specs/2026-12-10-web-approvals-design.md`): the yes is given on the page that V4 adds, and this spec only brings the person there. Read from: `origin/main` (479eeab). A statement marked **[Not verified]** was not read or tried here.

## Goal

On a phone, a member installs the operations web to the home screen and it opens full screen like an app. When something waits for them (a plan, a stage, a question of a worker, a step to start, a merge, a push, a deploy, a failed run), the phone shows a notification. A tap opens the app at that item, and they approve it there.

## What exists today

| Part | Where | Behaviour |
| --- | --- | --- |
| The page on a phone | `server/public/index.html`, `app.css` | A `viewport` tag and layouts for 1100, 820, and 640 pixels. No manifest, no service worker, no icon but `icon.svg`. |
| Rules of the page | `headers` in `server/ops-server.cjs` | `Content-Security-Policy: default-src 'none'; script-src 'self'; …`. A manifest is blocked by it (`manifest-src` falls back to `default-src`). |
| Public files | `PUBLIC` table in `server/ops-server.cjs`; `server/kustomization.yaml` | A fixed list of paths and types, served with `Cache-Control: no-cache`. |
| Links into the page | `connectRequest` in `server/public/app.js` | Only `?connect=…`. No link opens a run or a workflow. |
| Knowing that something waits | `attention()` in `server/public/app.js` | Computed in the page from `/api/state`, only while the page is open. The server keeps no events. |
| Remote SDLC Review | `src/remote-review.ts` | Approving from the Claude app on a phone already works, through the Lead session. It does not notify. |

## Non-goals

- An app for the App Store or Google Play, and a second code base.
- A button in the notification that approves. The yes is given on the page, where V4 shows what is approved and asks the password for a merge, a push, or a deploy.
- Text of a run in the push message. The push carries nothing (part 3).
- Using the page without a network. The page needs the server for everything it shows.
- Notifications by email, Slack, or Teams.
- A change to the extension. It sends what it sends today and with V4; so no new `xdev_*` tool is needed.

## Design

**1. Installable.** The site serves:

- `/manifest.webmanifest` (`application/manifest+json`): name and short name "xDev AI", `start_url` "/", `scope` "/", `display` "standalone", `background_color` and `theme_color` `#03103a`, and icons: `icon.svg` (`any`), `icon-192.png`, `icon-512.png`, and `icon-maskable-512.png` (`maskable`, with the mark inside the safe zone).
- `/apple-touch-icon.png` (180 by 180) for iPhones, and in `index.html` the `manifest` link, `theme-color`, and `apple-mobile-web-app-capable`.
- The PNG files are made from the shapes of `icon.svg` by `server/tools/icons.cjs` (Node, no dependencies: it fills the polygons and writes PNG with `node:zlib`). The files are committed; the script is kept so they can be made again.
- The policy gets `manifest-src 'self'` and `worker-src 'self'`. Nothing else in it changes.
- Every new file is in the `PUBLIC` table and in `server/kustomization.yaml`. A PNG in a ConfigMap goes to `binaryData` **[Not verified]**: that kustomize does this for a file that is not UTF-8.

**2. A service worker** at `/sw.js`, scope `/`, served as `text/javascript` with `Cache-Control: no-cache`.

- At install it keeps one page in its cache: "Không có mạng. Mở lại khi có mạng." For a navigation that fails on the network it shows that page. It never caches anything else, `/api/` least of all: what a user may see must come from the server each time.
- It handles `push` and `notificationclick` (parts 3 and 5).

**3. Push without a payload.** The server sends Web Push messages with an empty body, so nothing of a run passes through Google, Apple, or Mozilla, and the message needs no encryption (RFC 8291 applies to a payload only).

- At its first start the server makes a VAPID key pair (P-256) and keeps it in `vapid.json` in the data folder, readable by the server's user only. `GET /api/push/key` gives the public key to a signed-in page.
- Each send is a `POST` to the subscription's endpoint with `TTL: 3600`, `Urgency: high`, `Content-Length: 0`, and `Authorization: vapid t=<JWT>, k=<public key>`. The JWT is ES256 (`node:crypto`, signature in IEEE P1363 form) with `aud` the endpoint's origin, `exp` 12 hours ahead, and `sub` from `--push-subject` / `XDEV_OPS_PUSH_SUBJECT` (default: the repository's address on GitHub). A send waits at most 10 seconds. An answer 404 or 410 removes the subscription.
- On `push`, the service worker asks `GET /api/push/pending` with the user's cookie and shows a notification for each event it gets. When that fails (signed out, no network) it shows one notification "Có việc chờ bạn trên xDev AI", because a phone requires one for every push.

**4. Subscriptions.** In the page's menu, **Bật thông báo trên máy này** asks the phone for permission (only on that tap, never when the page loads), subscribes with the server's key, and sends it with `POST /api/push/subscribe` (`endpoint`, `keys`). **Tắt thông báo trên máy này** removes it (`DELETE`).

- An endpoint must be `https` and its host must end with one of `fcm.googleapis.com`, `push.services.mozilla.com`, `push.apple.com`, `notify.windows.com`. Anything else is refused with 400, so the server cannot be made to call an address inside the network.
- At most 10 subscriptions per user. They are kept with the user in `users.json` and end when the user is removed or locked.
- In the same menu the user picks the kinds that notify them (all that apply by default).

**5. What notifies, and whom.** When a machine's picture is stored, the server compares it with the one before and makes an event for each item that started to wait:

| Kind | When | Notifies |
| --- | --- | --- |
| `plan` | a plan starts to wait | the owner of the machine; Leads and Admins of the workspace |
| `stage` | a stage gets a draft | the same |
| `question` | a run becomes blocked with a question | the same |
| `step` | a run waits for a person to start its next step | the same |
| `failed` | a run fails | the same |
| `merge`, `push`, `deploy` | the machine offers it (V4) | the owner of the machine only |

- A user is notified only of projects they may see, never a Viewer, and never of what they did themselves.
- An event holds its kind, the workspace, the project, the run or workflow, a title the machine sent (cut to 120 characters), and the time. Events are kept 7 days.
- At most one push per user every 30 seconds. `GET /api/push/pending` returns the user's events that were not yet returned, newest first, at most 5, and marks them returned.
- The notification: title "xDev AI · <project>", text such as "Plan “<title>” chờ duyệt", `tag` the event's id (a repeat replaces it), and the address `/?open=run/<id>` or `/?open=flow/<id>`.
- A tap focuses the app when it is open, else opens it, at that address.

**6. Approve in the app.** The page reads `?open=` once at load, as it reads `?connect=` today, removes it from the address, and opens the run or the workflow with V4's buttons. An item that is gone, or that the user may not see, says so. **Cài ứng dụng** in the menu appears when the browser offers it (`beforeinstallprompt`); on an iPhone the menu says once how: Chia sẻ → Thêm vào MH chính.

**7. Running it.** The server sends to the push services, so its pod must reach them over HTTPS **[Not verified]** for the cluster in `server/deploy/k8s.yaml`. `server/README.md` says this, and that the push services learn that a push was sent and when, nothing more. An iPhone needs iOS 16.4 or newer and the app on the home screen; it keeps its own sign-in, apart from Safari.

Options turned down:

| Option | Why not |
| --- | --- |
| An app for a store | A second code base and a store or MDM review, for what the page already does. |
| The text in the push message | It would pass through Google's or Apple's servers, encrypted only if RFC 8291 is built; asking the server keeps it on the server. |
| Approve from the notification | No room to show what is approved, and no password for a merge. |
| Notify everyone of the workspace | A notification for something you may not decide teaches people to ignore them. |
| A library for Web Push | The server has no dependencies; without a payload the VAPID signature is all that is needed. |

## Files and symbols to change

- New: `server/public/manifest.webmanifest`, `sw.js`, `offline.html`, the four PNG files, `server/tools/icons.cjs`, `server/push.cjs` (keys, JWT, sending, events, throttle).
- `server/ops-server.cjs`: the `PUBLIC` table, the policy, `/api/push/key`, `/api/push/subscribe`, `/api/push/pending`, the events after `store.ingest`. `server/store.cjs` or `server/push.cjs`: events and subscriptions. `server/kustomization.yaml`, `server/public/index.html`, `server/public/app.js`, `app.css`.
- `server/README.md`, `CHANGELOG.md`.
- Tests: `test/ops-server.test.cjs`, `test/ops-web.test.cjs`, new `test/ops-push.test.cjs`.

## Acceptance checks

`npm test` passes, with tests that show:

1. The manifest, `sw.js`, and the PNG files are served with their types; the policy has `manifest-src 'self'` and `worker-src 'self'`; `sw.js` caches nothing under `/api/`.
2. `POST /api/push/subscribe` refuses an `http` endpoint, a host outside the list, and an eleventh subscription; a Viewer may subscribe and gets no events.
3. The JWT verifies with the public key (`crypto.verify`) and has the right `aud`, `exp`, and `sub`.
4. Pictures in order (plan waits, run blocked, run failed, merge offered) give the events of part 5 to the right users and none to a Viewer, to a user of another workspace, or to a Lead for a merge.
5. With a stand-in push service on this machine (the host list can be widened in tests only), a send has an empty body and the headers of part 3; a second event within 30 seconds sends nothing; an answer 410 removes the subscription.
6. `GET /api/push/pending` returns each event once, at most 5, only the user's own.
7. In jsdom: the menu asks for permission only on the tap; `?open=run/<id>` opens that run and leaves the address clean; an unknown id says so.

By hand, written into the pull request: install on an Android phone with Chrome and on an iPhone, turn notifications on, let a plan wait on a connected machine, tap the notification, and approve the plan in the app.

## Open questions

1. **Leads and Admins notified for plans, stages, questions, steps, and failures on every machine of the workspace?** Recommended: yes, as V4 lets them approve those; each user can turn kinds off.
2. **The default `sub` of the VAPID key** names the repository, not a person. Recommended: keep it; an admin can set `--push-subject` to the team's address.
