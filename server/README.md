# xDev AI operations web

One site where a team sees the work of every member's xDev AI: runs that are open or wait for a person, the log of a task while it works, the SDLC stage of each workflow, cost by role, model, effort, member and project, account quotas, and the audit log. It also keeps the project's skills, Squad memory and shared artifacts, and brings them to every member's machine.

The site only shows. Answering a worker, approving, merging and deploying stay in VS Code and MCP, on the machine of the run's owner.

It is one Node.js program without dependencies. It is not part of the extension package: run it from a clone of this repository.

## Try it with sample data

```sh
node server/demo.cjs
```

Open `http://127.0.0.1:8788` and sign in as `admin`, `linh`, `khoa` or `guest` with the password it prints. The data lives in a temporary folder that is removed when you stop it. One sample step keeps working, so **Giám sát** shows a log that moves.

## Run it

```sh
node server/ops-server.cjs --host 0.0.0.0 --port 8787 --data /var/lib/xdev-ops
```

Needs Node.js 20 or newer.

| Option | Environment | Default | Meaning |
| --- | --- | --- | --- |
| `--port` | `XDEV_OPS_PORT` | `8787` | Port to listen on. |
| `--host` | `XDEV_OPS_HOST` | `127.0.0.1` | Address to listen on. The default accepts this machine only. |
| `--data` | `XDEV_OPS_DATA` | `ops-data` | Folder for everything the server keeps. |
| `--cert`, `--key` | | | Certificate and key files, to serve HTTPS itself. |
| `--trust-proxy` | | off | Set it when a reverse proxy in front adds HTTPS. The server then reads the client address, host and protocol from `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`, and marks the session cookie `Secure` when the protocol is `https`. Use it only behind a proxy that sets these headers itself. |

Passwords, session cookies and machine tokens travel in every request. Outside a network you trust, use HTTPS: `--cert` and `--key`, or a reverse proxy with `--trust-proxy`. Serve the site at the root of its host name (`https://ops.example.com`), not under a path.

### On Kubernetes

`server/kustomization.yaml` runs the server on the stock `node:22-alpine` image, with the server's files in two ConfigMaps, the data on a 5 Gi volume, and a Traefik `IngressRoute`. No image is built.

1. In `server/deploy/k8s.yaml`, replace `ops.example.com` in the `IngressRoute` with your host name. TLS comes from Traefik's default certificate. With another ingress controller, replace the `IngressRoute` with your own route to the service `xdev-ops`, port 80.
2. `kubectl apply -k server`
3. Read the setup code from the pod: `kubectl -n xdev-ops logs deploy/xdev-ops`

Applying again after a change to the server's files starts a new pod with them. Signed-in users sign in again; the data and the machine tokens stay. Keep it at one replica: the server holds its data in files and its sessions in memory.

### First admin

A server without accounts prints a setup code when it starts. Open the site, type the code, and create the admin account. The code works once.

A forgotten password is reset on the server:

```sh
node server/ops-server.cjs --data /var/lib/xdev-ops reset-password admin
```

### Add the team

In **Quản trị**:

1. **Thêm người dùng** for each member, with a role.
2. Machines need nothing from the admin: a member connects a computer by signing in with the browser (below). **Cấp token cho máy** is for a computer that cannot open a browser on the site; its token is shown once. Every machine is listed here with its owner, and **Thu hồi** ends what it may send.

| Role | Sees |
| --- | --- |
| Admin | Everything, and manages users and machines. |
| Lead | Every figure of the projects it is given (all by default). |
| Member | The projects its own machines send, and projects an admin adds. Teammates' runs in those projects, but only its own accounts and audit entries. |
| Viewer | Overview and cost. No logs, stage documents, artifact content, or skill instructions. |

### Connect a machine

On the member's computer, in VS Code with the project open, run **xDev AI: Connect Operations Web**:

1. Paste the address of the site and choose **Sign in with the browser**.
2. The site opens. Sign in with your own account, check that the code on the page is the code VS Code shows, and press **Cho phép**. The site hands the machine its token once; it is kept in VS Code secret storage, bound to that address. Admins, Leads, and Members can allow a machine; a Viewer cannot. What the machine sends is shown under the name of the person who allowed it.
3. Choose what else the project sends: the live log of working steps, the stage documents, the team library.
4. Read what will be sent and confirm.

A request to connect waits ten minutes. Allow one only when you started it yourself: a machine that is let in sends data under your name and can read the team library. **Paste a machine token** in step 1 uses a token an admin issued instead.

A change in a run or the workflow is sent within a second, and the log of a working step every two seconds. The site tells open pages at once over one long-lived request per page (server-sent events); a proxy in front of it must not buffer responses. A page that cannot listen asks again every few seconds.

Each project is agreed to by itself. Settings in `.vscode/settings.json` alone send nothing: without the token and the confirmation on that computer, the extension stays quiet. The same holds for the three extras: a setting that a teammate commits does not turn one on for a computer whose user did not pick it when connecting. **xDev AI: Disconnect Operations Web** stops sending.

| Setting | Default | Meaning |
| --- | --- | --- |
| `xdevAi.observe.enabled` | `false` | Send this project. |
| `xdevAi.observe.url` | | Address of the site. |
| `xdevAi.observe.intervalSeconds` | `60` | Seconds between sends while nothing in the runs changes (quotas and audit). An unchanged picture is sent every five minutes. |
| `xdevAi.observe.activity` | `false` | Also send the live log of working steps, every two seconds while a step works. |
| `xdevAi.observe.documents` | `false` | Also send the approved result of each workflow stage and the SDLC report. |
| `xdevAi.observe.library` | `false` | Keep skills, Squad memory and shared artifacts in step with the site. |

MCP clients can read these settings but not change them. Over MCP: `xdev_observe_status`, `xdev_observe_push`, `xdev_observe_sync_library`.

## What is sent

Always, for a connected project:

- Run titles; each step's role, model, effort, state, tries, tokens, cost and time; the question of a blocked step and the summary of a failed one; branch names and merge request links.
- The workflow's title, stages and current stage.
- Account names with their quota percentages. An email address in a name is shortened to its first letter and domain.
- The audit log's actions, with who did them and whether they worked. Not their details.

Only when the member turned it on:

- **Live log:** one line per tool call of a working step: the file it read or edited, the search, the command. No file contents. Common secret shapes in a command (tokens, `password=…`, credentials in a URL) are hidden before the line leaves the machine. That is a net for the usual shapes, not a guarantee.
- **Stage documents:** the approved result of each SDLC stage and the report.
- **Library:** skills, Squad memory notes and shared artifacts.

Never: API keys, sign-in data, source code, diffs, prompts, or chat text.

The project is named by a hash of its git remote's host and path, so every clone of one repository is one project, and by the repository name. No git identity is sent: the token says whose machine it is.

## The team library

With `xdevAi.observe.library`, a machine syncs about once a minute and when you run **xDev AI: Sync Library with Operations Web**:

- What changed on the machine goes up; what teammates changed comes down. A skill, note or artifact that someone deleted is deleted for everyone.
- When you and a teammate changed the same skill, yours stays and theirs is added as a disabled “(sync copy)”. For a note or an artifact, the machine that syncs later wins.
- A server whose library is empty or was restored from an older copy is filled again from the machines. Nothing is deleted on them.

Skills and notes that come down are given to that member's agents as instructions. Every machine with a token can read and change the library of any project whose id it knows, so give tokens only to people who may instruct the team's agents, and revoke the token of a machine you no longer trust.

## What the server keeps

Everything is in the data folder. Back it up as files; stop the server or copy `store.json` and `users.json` together.

| Data | Kept |
| --- | --- |
| Runs, steps, workflows, cost per day | 24 months |
| Audit entries | 36 months |
| Step logs | 3 months, 4,000 lines per run |
| Stage documents | Until the folder is cleared |
| Library | Until a member deletes the item in VS Code |
| Users and machines (`users.json`) | Passwords as scrypt hashes, tokens as SHA-256 hashes |

Removing a user ends that user's sessions and tokens. What their machines sent stays.

## Security

- Passwords are hashed with scrypt. Sessions are random ids in an `HttpOnly`, `SameSite=Strict` cookie, held in memory: restarting the server signs everyone out. A session ends after 12 idle hours or 7 days.
- Five wrong passwords for one user, or thirty from one address, within 15 minutes lock sign-in for that user or address until the 15 minutes pass.
- A request that changes something must carry the page's own header and come from the same origin.
- The pages load scripts and styles from the server only (`Content-Security-Policy`), and show everything a machine sent as text.
- Every field a machine sends is checked and cut to size before it is stored; request bodies are limited to 2 MB for data and 8 MB for the library.

The server has no built-in HTTPS redirect, rate limit for signed-in users, or audit of who read what. Put it behind your usual reverse proxy when it is reachable from outside the team's network.

## Tests

`npm test` at the repository root runs them with the extension's tests: `test/ops-server.test.cjs` (HTTP, roles, storage), `test/ops-web.test.cjs` (the pages in jsdom), and `test/observe-command.test.cjs` (the extension against a real server).
