# Sign-in with the company's identity provider design (T5)

Status: approved spec plan on 2026-12-11 with the decisions below; the spec itself waits for the reviewer.

Roadmap line T5: "Sign-in with the company's identity provider (OIDC), and a record of who read a document." It is built first in Phase T (decision 10 of `docs/specs/2026-12-09-platform-gaps-design.md`).

Decisions already taken (reviewer, 2026-12-11):

1. **Generic OIDC.** Authorization Code with PKCE (S256), `state` and `nonce`, discovery (`/.well-known/openid-configuration`), the ID token's signature checked against the provider's keys, and `iss`, `aud`, `exp`, `iat` and `nonce` checked with a clock skew. Only `node:` modules: the server has no dependencies and keeps none. The real trial uses a self-hosted Keycloak.
2. **A first sign-in without an account goes to a waiting list.** The account has no workspace and no role, and the person sees only a page that says they wait for an Admin. An Admin gives them a workspace and a role, or removes them. An Admin can also add a person in advance by email; the first sign-in with that verified email links to it. After the first link an account is found by `iss` and `sub`; the email is used only for the first link, and only when `email_verified` is true. Usernames keep today's rule.
3. **With OIDC on, only owners keep a password**, to sign in when the provider is down. Every other account signs in with OIDC only. Every password sign-in of an owner is in the security log.
4. **The record of reads and the security log** are seen by Admin and Lead and kept 365 days. Admin sees every workspace, Lead their workspace, a Member their own reads.

Read from: `origin/main` (7b17690). A statement marked **[Not verified]** was not read or tried in this repository. The facts about the team's dev cluster come from the reviewer's brief.

## Goal

People sign in to the operations web with their company account, through the company's OpenID Connect provider. Only the owners of the server keep a password there. A person the server does not know waits until an Admin lets them in. The server records who read which document, log or artifact, and every sign-in and account change, and shows that record to the people who answer for the workspace.

## What exists today

| Part | Where | Behaviour today |
| --- | --- | --- |
| Sign-in | `POST /api/login`, `passwordFits`, `openSession` in `server/ops-server.cjs` | User name and password, hashed with scrypt. Five wrong passwords per user, or thirty per address, in 15 minutes lock sign-in (`failures`, `blocked`, `failed`). |
| Session | `sessions`, `cookie()`, `sessionOf()` | In memory, keyed by the SHA-256 of a random cookie `xdev_ops`, `HttpOnly; SameSite=Strict`. It ends after 12 idle hours or 7 days. A restart signs everyone out. |
| Changes from the page | `ownPage()` | Every `/api/` call that is not GET needs the header `X-Requested-With: xdev-ops` and the same origin. |
| Accounts | `users.json`: `username`, `name`, `salt`, `hash`, `spaces { w: { role, projects } }`, `owner`, `disabled`, `push` | An Admin makes an account with a password; the first visitor makes the first one with the setup code. An account in no workspace is deleted. The username (`^[a-z0-9][a-z0-9._-]{1,31}$`) is the key of machines (`machine.owner`), runs (`m`), push subscriptions and decisions. |
| Re-check before merge, push, deploy | `decide()`: `session.typed ?? session.created`, `freshPasswordMs` | The password is typed again when the sign-in, or the last time it was typed, is older than 10 minutes. The offer dialog asks for it (`openOffer` in `server/public/app.js`, answer `again: true`). |
| Who reads what | `GET /api/document`, `/api/artifact`, `/api/log`, `/api/library`, `/api/value.csv`, `/api/state`; `GET /api/machine/library`, `/api/machine/artifact` | Nothing is recorded. `server/README.md`: "The server has no built-in HTTPS redirect, rate limit for signed-in users, or audit of who read what." |
| Records | `store.json` is one file, written whole about a second after each change (`Store.save`, `flush`); step logs are appended to `logs/*.jsonl` | Audit entries come from machines (36 months). Decisions on the web are kept with the address (36 months) and shown to Admin and Lead in **Audit**. |
| Calls out | `server/push.cjs` | Only pushes: four hosts, HTTPS, 10 seconds at most per call. |
| The host | `address()`, `ownPage()` | Read from `Host`, or from `X-Forwarded-*` with `--trust-proxy`. There is no configured external address. |
| Deployment | `server/deploy/k8s.yaml`, `server/kustomization.yaml` | Stock `node:22-alpine`, the server's files in two ConfigMaps, one replica, a 5 Gi volume, a Traefik `IngressRoute` with the placeholder host `ops.example.com`. |
| Connecting a machine | `browserToken()` in `src/observe-command.ts`; `connectRequest()` in `app.js` | VS Code opens `<site>/?connect=<code>`; the page reads `?connect=` after sign-in, and the person allows the machine. |

## Non-goals

- Roles or workspaces from the provider's groups, SCIM, passkeys, several providers at once.
- RP-initiated logout and back-channel logout (part 7 says why).
- Machines signing in with OIDC. Machines keep their tokens.
- Changes to the extension. `src/observe.ts` and `src/observe-command.ts` stay as they are (part 7).
- MCP tools. The rule that every feature gets an `xdev_*` tool is for the extension. The server has no MCP surface, and a machine token that could read the record or the waiting list would give every machine what only Admins see today.
- Encrypting the data folder; backup and restore (T6).
- Running Keycloak for the company. This spec describes a trial on the dev cluster, and deploying it is a separate step the reviewer approves.

## Design

### 1. Configuration

OIDC is on when an issuer is set. The client id, the client secret and the public URL are then needed too; without one the server does not start, and its message names the missing option.

| Option | Environment | Meaning |
| --- | --- | --- |
| `--oidc-issuer` | `XDEV_OPS_OIDC_ISSUER` | The issuer, exactly as the provider writes it in its tokens: `https://sso.dev.xdev.asia/realms/xdev`. |
| `--oidc-client-id` | `XDEV_OPS_OIDC_CLIENT_ID` | `xdev-ops`. |
| `--oidc-client-secret-file` | `XDEV_OPS_OIDC_CLIENT_SECRET_FILE` | A file that holds the client secret, such as a Kubernetes Secret mounted as a file. |
| | `XDEV_OPS_OIDC_CLIENT_SECRET` | The secret itself, for a run where a file is awkward. The file wins when both are set. |
| `--oidc-scopes` | `XDEV_OPS_OIDC_SCOPES` | Default `openid email profile`. `openid` is added when it is missing. |
| `--public-url` | `XDEV_OPS_PUBLIC_URL` | The address people open: `https://ops.dev.xdev.asia`. The redirect URI is `<public-url>/auth/callback`. |

- There is no flag for the secret itself: a flag shows in the process list and in shell history.
- The secret is read once at start, trimmed, and kept in memory. It is in no log line, no error message and no answer.
- The issuer and the public URL must be `https`, except on a loopback host (`localhost`, `127.0.0.1`, `::1`): for a try on one computer, and for the tests. A public URL with a path is refused; the README already says the site is served at the root of its host.
- When `/auth/login` is asked on a host other than the public URL's, it first sends the browser to the same path on the public URL. Otherwise the login cookie would be on one host and the callback on the other.
- `createOps({ oidc: { issuer, clientId, clientSecret, publicUrl, scopes } })` takes the same values, for the tests.

### 2. Talking to the provider (`server/oidc.cjs`, new)

- **Discovery.** `GET <issuer>/.well-known/openid-configuration`. Its `issuer` must equal the configured one exactly. `authorization_endpoint`, `token_endpoint` and `jwks_uri` must be `https` (loopback excepted, as above). `response_types_supported` must hold `code`; `code_challenge_methods_supported`, when it is given, must hold `S256`. It is fetched at the first sign-in, not at start, so the server starts while the provider is down. It is kept 24 hours, and fetched again after a failure, at most every 30 seconds.
- **Keys.** `GET jwks_uri`, kept one hour. A `kid` the set does not hold fetches the set again, at most once a minute, for a provider that rotated its keys.
- **Token.** `POST token_endpoint`, form-encoded: `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier`. The client authenticates with HTTP Basic (`client_secret_basic`), or with `client_secret_post` when discovery lists only that. Only `id_token` is read from the answer. The access token and any refresh token are not kept.
- **Outbound.** `node:https`, as `push.cjs`. Ten seconds at most per call; an answer over 64 KB is refused; redirects are not followed. A call goes only to the issuer and to the endpoints its discovery names. The push endpoints are held to four hosts because browsers send them; these come from the operator's configuration, so no other list of hosts is needed. A failure is logged with the host, the status and the OAuth `error` code cut to 40 characters, never with the body.
- **No proxy.** The trial's provider is reached directly (open question 4). A proxy would be one place in this module: a `CONNECT` tunnel with `node:http`.

### 3. The sign-in

The page's button is a plain link to `/auth/login?return=<path>`: a top-level navigation. No script fetches anything from the provider.

**`GET /auth/login`**

1. Makes a login transaction: `state`, `nonce` and a PKCE verifier, 32 random bytes each in base64url. The challenge is the base64url SHA-256 of the verifier. The transaction also keeps its start time, the return path, and for a re-check (part 6) the session it belongs to.
2. Keeps it in memory, by the SHA-256 of a random cookie value, for 10 minutes. At most 1,000 transactions wait, and at most 100 per address in 10 minutes. An office behind one address must still be able to sign in on a Monday morning.
3. Sets the cookie `xdev_ops_login=<value>; Path=/auth/; HttpOnly; SameSite=Lax; Max-Age=600`, with `Secure` when the public URL is `https`. `openSession()` today replaces the `Set-Cookie` header; it now appends, because the callback sets two cookies.
4. Answers 302 to `authorization_endpoint` with `response_type=code`, `client_id`, `redirect_uri`, `scope`, `state`, `nonce`, `code_challenge` and `code_challenge_method=S256`; for a re-check also `prompt=login` and `max_age=0`.

The return path is kept only when it is a path of this site: it starts with one `/`, not `//` or `/\`, has no scheme, and is at most 300 characters long. Otherwise it is `/`. So the callback cannot send anyone to another site.

**`GET /auth/callback`**

1. Reads the login cookie, finds the transaction and deletes it: one use. The answer clears the cookie, whatever happens.
2. Refuses when there is no transaction, it is older than 10 minutes, `state` differs, `code` is missing or longer than 2,048 characters, or the answer has an `iss` parameter (RFC 9207) that is not the issuer.
3. Refuses when the provider answered with `error`: the person cancelled, or the provider refused. Its `error_description` is never shown, since anyone can write one into a link.
4. Exchanges the code and checks the ID token:
   - The header's `alg` is RS256, PS256 or ES256. `none` and the `HS` family are refused. Keycloak signs with RS256 by default **[Not verified]**.
   - The key is the one with the header's `kid`; without a `kid`, the only key of that type in the set. A key whose `use` is not `sig`, an RSA key under 2,048 bits, or an EC key not on P-256 is not used. `createPublicKey({ key, format: 'jwk' })` and `crypto.verify` check the signature: ES256 with `dsaEncoding: 'ieee-p1363'`, as `push.cjs` signs; PS256 with PSS padding and a 32-byte salt.
   - `iss` equals the issuer. `aud` is the client id, or a list that holds it. A list of more than one needs `azp`, and an `azp` that is there must be the client id.
   - `exp` is later than now less 60 seconds. `iat` is earlier than now plus 60 seconds and at most 10 minutes old. `nonce` equals the transaction's.
   - `sub` is a string of 1 to 255 characters.
   - For a re-check, `auth_time` is there and not earlier than the start of the transaction less 60 seconds.
5. Finds or makes the account (part 4). A locked account is refused.
6. Opens a session (part 7) and answers 303 to the return path.

A refusal answers 303 to `/?signin=<reason>`. That reason is one of a fixed list (`expired`, `provider`, `token`, `locked`, `full`, `again`), and the page shows its own sentence for it. Each refusal is also a `signin` entry with `ok: false` and the exact reason, such as `state`, `nonce`, `signature` or `audience` (part 8). A refusal of the transaction or of the token counts against the address as a wrong password does; a provider that does not answer counts against no one. The claims of a token that failed its checks are not recorded: anyone could write any name into one.

**Why a `Lax` cookie for the transaction.** The callback is a top-level GET that comes from the provider's site. A `SameSite=Strict` cookie is not sent on it, so the session cookie cannot carry the transaction. A `Lax` cookie is sent on that one navigation. This one lives 10 minutes, is sent only under `/auth/`, holds no identity, and serves one callback. It binds the callback to the browser that started the sign-in. Without it, someone could send a person the callback link of their own sign-in, and sign the person in as themselves (login CSRF). The session cookie stays `Strict`.

**After the 303.** The session cookie is set in the answer to a navigation that came from another site. The page that the 303 opens is static. Its first call, `GET /api/session`, is a same-origin fetch, and the `Strict` cookie is sent on it. **[Not verified]** in each browser; the trial checks Chrome, Firefox, Safari and the installed app.

**The service worker** (`server/public/sw.js`) leaves `/auth/` alone. The callback is then a plain navigation for the browser, and the `Lax` cookie is not judged on a request that the worker made again.

### 4. Accounts

New fields in `users.json`, all optional:

```js
{
  email: 'linh@company.vn',     // typed by an Admin: the key of the first link. Lower case, unique.
  oidc: { iss, sub, email, verified, linked, how }  // how: 'email' | 'admin' | 'new'; email and verified as the provider last said
}
```

An index by `iss` and `sub` is built at start. One identity belongs to one account.

**Finding the account at a sign-in**, in this order:

1. The account whose `oidc` has this `iss` and `sub`. A later change of the email at the provider changes nothing.
2. Otherwise, when `email_verified` is the boolean `true`: the account whose `email` is the token's email, lower case, and that has no `oidc` yet. It is linked (`how: 'email'`), and the link is a security entry. The string `"true"` does not count.
3. Otherwise a new waiting account (`how: 'new'`).

**The waiting list**

- A waiting account has no workspace and no role. Its session gets `GET /api/session` (with `waiting: true`) and `POST /api/logout`. Every other route answers 403: `actorIn()` refuses an account with no workspace today, and `pushRoute()` and `POST /api/password` now refuse it too.
- The page shows "Đang chờ Admin" with the name and the email, asks `/api/session` every 30 seconds, and opens when an Admin added the person.
- Every Admin sees the waiting list in **Quản trị**, for the whole server: the name, the email the provider gave and whether it is verified, the first and the last sign-in. A waiting person belongs to no workspace, so no single workspace owns the list.
- An Admin adds a waiting person to their workspace with a role and projects. That is today's **Mời người đã có tài khoản** (`POST /api/admin/users` with `existing: true`), started from a button on the row.
- An Admin removes a waiting account. It comes back at that person's next sign-in, and the dialog says so. An owner can also lock it: the account stays, and its sign-ins are refused.
- At most 500 waiting accounts. A waiting account with no sign-in for 90 days is removed by the daily prune.

**An Admin adds a person in advance.** **Thêm người dùng** takes the name, the email, the role and the projects. The username is optional and is made from the email when it is left empty. With OIDC on there is no password, except for an owner. An email that another account has, or that the provider gave another account as verified, is refused (409), and the message names that account: the person is added from the waiting list, or is already in.

**Linking an existing account** (decision 3), by an Admin who may change that account's name and password today (`wholly()`: the account is in this workspace only, or the Admin is an owner):

- **By email:** set the account's email in **Sửa**. The person's first sign-in with that verified email links it.
- **By hand:** on the waiting row, **Là tài khoản…** picks an account of this workspace that has no identity (`POST /api/admin/users/<username>/link` with `{ from: <waiting username> }`). The identity moves to that account, and the waiting account and its sessions are ended. The person signs in again and keeps the username, machines, runs, phones and decisions of the account.
- **Bỏ liên kết** removes the identity from an account (`PUT /api/admin/users/<username>` with `unlink: true`). The person's next sign-in links again by email, or waits.

**The username of a new account.** It is made from `preferred_username`, else from the part of `email` before `@`, else from `name`: decomposed (NFKD) and stripped of marks, `đ` read as `d`, lower case, the part before an `@` when there is one, each run of other characters turned into `-`, then cut to the rule's first character and 32 characters. A taken or too short name gets `-2` to `-99`, then `u-` and 8 hex digits. A username is never matched to an existing account: a person can often change `preferred_username` at the provider. The display name is `name`, else `preferred_username`, else the email, cut to 60 characters. It is set once; an Admin renames as today.

**Removing a person** keeps today's rule: an account in no workspace is deleted. With OIDC on, that person's next sign-in puts them on the waiting list again. An owner locks an account to keep the person out.

### 5. Passwords when OIDC is on

- `POST /api/login` checks the password as today, in the same time for every name. A right password of an account that is not an owner's answers 403, "Tài khoản này đăng nhập bằng tài khoản công ty", and is a `signin` entry with the reason `password-not-allowed`. A wrong password answers 401 as today. So only someone who knows the password learns that the account is not an owner's.
- Every password sign-in of an owner, and every failed password sign-in, is a `signin` entry with `method: 'password'`.
- Owners keep their password. Other accounts get none: `password` in `POST` and `PUT /api/admin/users` is refused (400), and `POST /api/password` answers 403.
- The scrypt hash of an account that is not an owner's is deleted when the account is linked to an identity, and when a linked owner stops being an owner. An account that is not linked keeps its hash, unused while OIDC is on, so switching OIDC off again does not lock everyone out (open question 3).
- `reset-password <username>` refuses an account that is not an owner's when OIDC is configured.
- An owner without a password (one made an owner after a link) sets one in **Đổi mật khẩu** after a fresh sign-in at the provider (part 6), instead of typing the current password.
- **Break-glass.** While the provider is down, an owner signs in with the password. A forgotten owner password is reset with `reset-password`, and the server is restarted at once. The running server keeps `users.json` in memory and writes it whole at its next change, so a reset made beside a running server is lost **[Inference from `createOps()` and `saveUsers()`, not run]**. On the cluster: `kubectl exec` the reset, then `kubectl rollout restart`. The README says so.

### 6. The re-check before merge, push and deploy

A session opened with a password keeps today's rule. A session opened with OIDC:

- keeps `authAt`, the provider's `auth_time` of its sign-in. That is not the time of the sign-in on this site: with single sign-on the provider may have asked for nothing. Without `auth_time` it is 0.
- `decide()` for `merge`, `push` and `deploy` needs `authAt` within the last 10 minutes (`freshPasswordMs`). Otherwise it answers 401 with `{ again: true, reauth: true }`.
- The offer dialog then shows "Để duyệt việc này, đăng nhập lại ở <host of the provider>" with a button, which is a link to `/auth/login?again=1&return=/?open=offer/<offer id>&w=<workspace>`. An OIDC session has no password field in the dialog.
- `/auth/login?again=1` needs the current session. Its cookie is sent, because the navigation starts on this site. The transaction keeps the session's key, and the provider is asked for `prompt=login` and `max_age=0`.
- At the callback, the token's `iss` and `sub` must be those of the session's account, and `auth_time` must be fresh (part 3, step 4). The same session then gets the new `authAt`, and nothing else changes. When that session ended meanwhile, a new one is opened for the same account. Another person's sign-in, or an `auth_time` that is not fresh, is refused with the reason `again` and is a `recheck` entry; the session stays as it was.
- The page at `/?open=offer/<id>&w=<workspace>` opens the dialog of that offer again: `openRequest()` learns `offer/`. The person presses the button again, and `decide()` takes it. The offer waited on the machine all this time, and nothing was decided before.

### 7. Sessions, sign-out, machines, phones

- **Sessions** stay in memory, keyed as today. A session keeps `via` (`oidc` or `password`) and `authAt`. A restart signs everyone out; with OIDC, signing in again is one click while the provider's own session lasts. An OIDC session ends after 12 idle hours or 24 hours (open question 2); a password session as today.
- **Sign-out** is local: the session is deleted and the cookie cleared. RP-initiated logout is out: leaving this site should not sign the person out of every company application, and it would need the ID token kept with the session. After sign-out the page says that the company account is still signed in in this browser. Back-channel logout is out too: it needs the provider to call this server, and it would end a session that is kept only in memory anyway. A person disabled at the provider keeps this site until the session ends, unless an Admin locks them here.
- **Machines** keep their tokens. The connect flow works unchanged. VS Code opens `/?connect=<code>`; a person who is not signed in presses the button, whose `return` is the current path and query, and comes back to `/?connect=<code>` signed in. `connectRequest()` then runs as today. A waiting account cannot allow a machine: it has no workspace.
- **Push subscriptions** stay keyed by username. Linking never changes a username.
- **The installed app.** On Android, signing in leaves the app for the provider and comes back. On an iPhone, the installed app keeps its own sign-in, apart from Safari (README), and leaving the app's scope opens the provider in a sheet. **[Not verified]** that the app comes back signed in, on either. If the iPhone app does not, a later change gives it a sign-in by code, as machines have.

### 8. The record of reads and the security log

**Reads that are recorded**

| Request | Entry `what` | Recorded | Why |
| --- | --- | --- | --- |
| `GET /api/document` | `document` | Each read | A stage document is the content the record is for. |
| `GET /api/artifact` | `artifact` | Each read, also when a shared document is opened to edit it | Content. |
| `GET /api/log` | `log` | Once per session and run per hour | The run's drawer asks every 3 seconds; one entry says the person read that log. |
| `GET /api/library`, when it holds the skills' instructions (not for a Viewer) | `library` | Once per session and workspace per hour | Members and above get every skill's text with the list. Every machine of the workspace gets them too, so one entry per hour is enough. |
| `GET /api/offer` (new) | `draft` | Each read | The draft of a stage moves out of `/api/state` (below). |
| `GET /api/value.csv` | `export` | Each download | A bulk export. |
| `GET` and `POST /api/machine/library` (the answer of a POST holds the shelves) | `library`, `via: 'machine'` | Once per machine and project per hour | A machine syncs once a minute. |
| `GET /api/machine/artifact` | `artifact`, `via: 'machine'` | Once per machine, project and name per hour | Content. |

**Not recorded:** `/api/state`, `/api/value`, `/api/push/pending`, `/api/admin`, `/api/events`. Every open page asks `/api/state` every few seconds. It holds titles, figures and states, and for a working step the last 14 lines of its tool calls: files, searches, and commands with secrets hidden. Those lines are the dashboard of the work, as a run's title is; the whole log is behind `/api/log`, which is recorded. An entry for each answer would record nothing a person chose to open, and would grow by gigabytes a year.

**One change to `/api/state`.** Today a `stage` offer carries its whole draft, up to 8,000 characters, in every answer, to every person who may decide it. The draft is a document, so it moves to `GET /api/offer?id=<offer>`, which the dialog asks for when it opens. `/api/state` keeps the stage's name, its index and the size of the draft. `/api/offer` checks what `/api/decide` checks before it decides: the offer is one this person may see and decide (`findOffer`, `mayDecide`).

**Security entries** (`kind: 'security'`)

| `what` | When |
| --- | --- |
| `signin` | Every sign-in and every failed one, with `method` (`oidc` or `password`), `ok` and `reason`. |
| `signout` | `POST /api/logout`. |
| `recheck` | The re-check before a merge, a push or a deploy, by password or at the provider, done or refused. |
| `password` | Changed by the person, set by an Admin, reset on the command line (written by that command). |
| `setup` | The first admin. |
| `account` | Made, changed (which fields, with the old and new role and projects), removed, locked, unlocked, added to or removed from a workspace. |
| `waiting` | Made by a first sign-in, removed, locked. |
| `link` | An identity linked (by email or by an Admin) or removed. |
| `machine` | Allowed on the connect page, given a token by an Admin, revoked (also when its owner is removed). |
| `workspace` | Made, renamed, removed. |
| `project` | Removed. |

Decisions on the web stay in `store.decisions`, as V4 built them.

**Where it is kept.** Not in `store.json`: that file is written whole about a second after each change, so a year of entries there would be written again with every picture a machine sends. The record is a folder of JSON Lines files, one per month: `access/2026-12.jsonl`. Each entry is appended with `appendFileSync`, a small synchronous write, as the step logs are. The daily prune deletes a month file whose last day is older than 365 days, and older lines are skipped when read. Removing a project or a machine leaves its entries: the record is about people, and it outlives what they read.

Size **[Inference, not measured]**: an entry is about 250 bytes. Twenty people with 50 reads a day, twenty machines with their hourly entries, and the sign-ins come to about 2,000 entries a day: 0.5 MB a day, under 200 MB a year on the 5 Gi volume.

**An entry**

```json
{ "t": 1765440000000, "kind": "read", "what": "document", "user": "linh", "via": "web",
  "w": "9f2c1a0b", "p": "aaaaaaaaaaaaaaaa",
  "object": { "workflow": "aaaaaaaaaaaaaaaa/linh/wf-1", "name": "Design", "title": "Readiness" },
  "from": "10.42.0.7" }
{ "t": 1765440060000, "kind": "security", "what": "account", "by": "admin", "user": "linh", "w": "9f2c1a0b",
  "detail": { "role": ["Member", "Lead"] }, "from": "10.42.0.9" }
{ "t": 1765440120000, "kind": "security", "what": "signin", "method": "oidc", "ok": false, "reason": "nonce", "from": "10.42.0.7" }
```

- `user` is the person the entry is about: who read, who signed in, whose account changed. `by` is who made the change, when that is someone else. A failed password sign-in has `typed` (the name typed, cut to 40 characters) instead of `user`.
- `via` is `web` or `machine`. A machine's entry has `machine` (its id), and its `user` is the machine's owner.
- `w` is the workspace of what was read or changed. A sign-in, a password or a link has none.
- `object` holds ids and a title cut to 80 characters, so an entry still reads after the run or the document is gone. Never content.
- `from` is `address(req)`, as decisions keep it.

**Who sees what**, in the workspace the page has open (open question 1):

| Role | Reads | Security entries |
| --- | --- | --- |
| Admin | Every read of the workspace | Those of the workspace, and those without a workspace about a person who is a member of it now. An owner also sees every entry without a workspace: the waiting list, failed password sign-ins with a typed name. |
| Lead | The reads of the projects the Lead may see | As the Admin of the workspace, without the owner's extra |
| Member | Their own reads in the workspace, by the web and by their machines | None |
| Viewer | None, as for the record of decisions | None |

`GET /api/access?days=&kind=&user=&project=&what=&before=` answers up to 500 entries, newest first, with `more` when older ones match. `days` is 7, 30, 90 or 365. The server reads the month files from the newest, line by line with `readline`, and stops when it has the page, so a long period does not hold up other requests.

**The page.** A new view **Truy cập**, next to **Audit**, for Admin, Lead and Member. Filters: the period (7, 30, 90, 365 days), the kind (**Tất cả**, **Đọc**, **Bảo mật**), the person (Admin and Lead), what, and the page's project filter. A table: the time, who, what in words, the object (project, workflow and document, run, artifact), the address, the result. **Tải thêm** asks for the next page. **Lưu trữ** lists the record with its size, kept 12 months.

### 9. The pages

- **Sign-in** (`index.html`, `showLogin()`). Signed out, `GET /api/session` also says `oidc: true` when OIDC is on. The page then shows **Đăng nhập bằng tài khoản công ty** and a link **Chủ máy chủ đăng nhập bằng mật khẩu** that opens today's form. The button's address carries `return`. `?signin=<reason>` shows the sentence of the reason and leaves the address. The setup form for the first admin stays as it is, with a password: an empty server has no Admin to let anyone off the waiting list.
- **Waiting** (a new section of `index.html`): the name, the email, the sentence, **Đăng xuất**.
- **Quản trị**: a card **Chờ Admin · n** with the waiting list and its buttons (part 4). In **Người dùng**, a column **Đăng nhập** (`Tài khoản công ty`, `Chờ liên kết · <email>`, `Mật khẩu`), the email field, **Bỏ liên kết**, and the password field only for an owner.
- **The offer dialog**: no password field for an OIDC session, the link of part 6 after a 401 with `reauth`, and the draft fetched from `/api/offer` when the dialog opens.
- The texts stay in Vietnamese, as the rest of the page, until U5.
- With OIDC off, every answer is as today, field for field.

### Options turned down

| Option | Why not |
| --- | --- |
| An OIDC library (`openid-client`, `jose`) | The server has no dependencies, and its deployment copies its own files into ConfigMaps; a library would need an image or a vendored copy. Discovery, PKCE, one token call and an RS256, PS256 or ES256 check are a few hundred lines with `node:crypto`. |
| Trusting the ID token from the token endpoint without its signature, as OIDC Core allows over TLS | Decision 1. The check also catches a token from the wrong provider. |
| The userinfo endpoint | With the `email` and `profile` scopes, Keycloak puts `email`, `email_verified`, `name` and `preferred_username` in the ID token **[Not verified]**. One call fewer, and the claims are signed. |
| `HS256` with the client secret | A signature anyone with the secret can make; the provider's public keys are enough. |
| The session cookie `SameSite=Lax` | Every request that another site starts would carry the session. Only `/auth/` gets a `Lax` cookie. |
| A callback page whose script posts `code` and `state` back, so no `Lax` cookie is needed | One more round trip, and a page that must run a script before the session exists. The `Lax` transaction cookie is the common way. |
| `state` kept on the server without a cookie | It does not stop a login CSRF: the callback would accept a link made from someone else's sign-in. |
| Linking by username, or by an email that is not verified | A person can often choose both at the provider; the first link would hand them someone's account. |
| An account with a default role for every first sign-in | Decision 2: an Admin decides who joins which workspace. |
| A public client (PKCE without a secret) | Decision 1 asks for a confidential client: a stolen code is of no use without the secret. |
| A password for every account, as a fallback | Decision 3: one way in for each person, and nothing to guess on this site. |
| The record in `store.json` | Written whole about once a second; a year of entries would be written again with every picture. |
| One file for the whole record | Dropping a year of entries would mean writing the file again; a month file is deleted whole. |
| Recording every answer of `/api/state` | Gigabytes a year of polling, none of it chosen by a person. |
| One entry per skill read, with the skills' text fetched one by one | A new route and a page change for text that every machine of the workspace already receives. |
| RP-initiated logout | Leaving this site would sign the person out of every company application. |
| A refresh token checked every hour, to end the session of a person disabled at the provider | Tokens to keep and a call per session per hour. A shorter session (open question 2) and a lock on this site are enough for now. |

## What it protects, and what it does not

- Someone who takes over the provider, or a person's account there, signs in as that person. The provider is trusted for `email_verified` at the first link.
- Someone who takes over the server can still do what V4 says. They can also change the record: it is a file of the server, not signed.
- The record says who received content, not who read it on screen.

## Trial with Keycloak on the dev cluster

Deploying anything there is a separate step that the reviewer approves. The facts about the cluster are the reviewer's: context `rke2-dev-35`, one namespace per app named `xdev-<app>`, a Traefik `IngressRoute` on the entry point `websecure`, a host `<app>.dev.xdev.asia` covered by the wildcard DNS and certificate, storage class `local-path`, and the operations web in `xdev-ops` at `https://ops.dev.xdev.asia`, on stock `node:22-alpine` with its files in ConfigMaps. The names below are proposed (open question 5).

**Keycloak** (`server/deploy/keycloak.yaml`, new, proposed, not part of `server/kustomization.yaml`):

| Resource | What |
| --- | --- |
| Namespace `xdev-sso` | |
| Secret `keycloak` | Made by hand, never in git: the password of the bootstrap admin and of the database. |
| PVC `keycloak-db` | `local-path`, 2 Gi. |
| Deployment and Service `keycloak-db` | `postgres:16-alpine`, one replica, `Recreate`, port 5432 inside the cluster only. |
| Deployment `keycloak` | `quay.io/keycloak/keycloak:26.x`, argument `start`, one replica. `KC_DB=postgres`, `KC_DB_URL=jdbc:postgresql://keycloak-db:5432/keycloak`, `KC_HOSTNAME=https://sso.dev.xdev.asia`, `KC_HTTP_ENABLED=true` (Traefik ends TLS), `KC_PROXY_HEADERS=xforwarded`, `KC_HEALTH_ENABLED=true`, and `KC_BOOTSTRAP_ADMIN_USERNAME` and `KC_BOOTSTRAP_ADMIN_PASSWORD` from the Secret. Readiness on `/health/ready` of the management port 9000. 512 Mi of memory asked, 1.5 Gi at most. **[Not verified]**: the variable names, the port, and a tag the cluster can pull. |
| Service `keycloak` | Port 80 to 8080. |
| IngressRoute `keycloak` | `websecure`, ``Host(`sso.dev.xdev.asia`)``, `tls: {}`. |

**The realm and the client**, in the admin console or with `kcadm.sh`:

- Realm `xdev`, with user registration off: only people an administrator makes exist, or a company directory federated later.
- Client `xdev-ops`, OpenID Connect. Client authentication on (confidential). Standard flow on; implicit flow, direct access grants and service accounts off. Valid redirect URIs: exactly `https://ops.dev.xdev.asia/auth/callback`. No web origins: the server makes the token call, not the browser. Advanced settings: PKCE method `S256`, ID token signature `RS256`. Front-channel and back-channel logout off.
- The client scopes `email` and `profile` as defaults. They give `email`, `email_verified`, `name` and `preferred_username`.
- The client secret, from the client's **Credentials** tab.
- Trial users: one for each role, with **Email verified** on, and one with it off.

**The operations web** (changes to `server/deploy/k8s.yaml`, applied with the rest of `-k server` after the reviewer approves):

- `envFrom` a ConfigMap `xdev-ops-oidc`, `optional: true`, holding `XDEV_OPS_OIDC_ISSUER=https://sso.dev.xdev.asia/realms/xdev`, `XDEV_OPS_OIDC_CLIENT_ID=xdev-ops`, `XDEV_OPS_PUBLIC_URL=https://ops.dev.xdev.asia` and `XDEV_OPS_OIDC_CLIENT_SECRET_FILE=/secrets/oidc/client-secret`.
- A volume from the Secret `xdev-ops-oidc`, `optional: true`, mounted read-only at `/secrets/oidc`.
- Both are made by hand in `xdev-ops`. Without them the server runs as today, so applying the kustomization stays the same for a server without OIDC.
- The pod must reach `https://sso.dev.xdev.asia` through the wildcard DNS and Traefik **[Not verified]**. If it cannot, the trial stops there, and the fix is agreed with whoever runs the cluster.
- The host of the `IngressRoute` in git stays `ops.example.com`. How the live deployment got `ops.dev.xdev.asia` was not read here **[Not verified]**; the deploy must keep it.

## Files and symbols to change

| File | Change |
| --- | --- |
| `server/oidc.cjs` (new) | `discover()`, `keys()`, `exchange()`, `verifyIdToken(token, { keys, issuer, clientId, nonce, now, skewMs, authAfter })`, `pkce()`, `usernameFrom(claims, taken)`, `safeReturn(path)`; the outbound calls with the limits of part 2. |
| `server/access.cjs` (new) | `Access(dir, { now })`: `add(entry)`, `once(key, entry)` for the hourly entries, `list(filter, may)`, `prune()`, `size()`. |
| `server/ops-server.cjs` | `createOps({ oidc })`; `/auth/login` and `/auth/callback` in `handle()`; `openSession()` appends its cookie and keeps `via` and `authAt`; `sessionOf()` with the OIDC lifetime; `POST /api/login` and `POST /api/password` (part 5); `decide()` (part 6); `createUser()` with `email` and without a password; `resetPassword()` refuses as part 5 says; `admin()` with the waiting list, `link`, `unlink` and `email`; `pushRoute()` refuses a waiting account; `identity()` with `waiting`, `via` and `email` when OIDC is on; `GET /api/access`, `GET /api/offer`; the read entries in `GET /api/document`, `/api/artifact`, `/api/log`, `/api/library`, `/api/value.csv` and `machineLibrary()`; the security entries where part 8 lists them; `options()` and `main()` read the new flags and variables. |
| `server/store.cjs` | `approvals()` sends a stage offer without its draft; `offerShown(user, id)`. |
| `server/public/index.html` | The provider's button, the owner's link, the waiting section. |
| `server/public/app.js` | `showLogin()`, `enter()` for a waiting account, `?signin=`; `openOffer()` with no password field for an OIDC session, the link of part 6, and the draft from `/api/offer`; `openRequest()` reads `offer/`; the view `access` (**Truy cập**); **Quản trị** with the waiting card, the email, link and unlink, the password field for owners only; `archive` lists the record. |
| `server/public/sw.js` | Leaves `/auth/` to the network. |
| `server/kustomization.yaml` | `oidc.cjs` and `access.cjs` in the ConfigMap `xdev-ops-server`. |
| `server/deploy/k8s.yaml` | The optional ConfigMap and Secret above. |
| `server/deploy/keycloak.yaml` (new) | The trial's Keycloak above; not in the kustomization. |
| `server/README.md` | The options; signing in with the company's provider; the waiting list; passwords and break-glass; the record and who sees it; **What the server keeps** (`access/`, 12 months); **Security**, where "no … audit of who read what" goes; the cluster. |
| `CHANGELOG.md` | Under Unreleased, Added: "**Sign-in with the company's identity provider.** The operations web signs people in through an OpenID Connect provider such as Keycloak (`--oidc-issuer`, `--oidc-client-id`, `--oidc-client-secret-file`, `--public-url`). A first sign-in waits until an Admin adds the person to a workspace; an account an Admin made with the person's email is linked at the first sign-in with that verified email. Only the owners of the server keep a password. A merge, a push or a deploy from the web asks for a fresh sign-in at the provider. **Truy cập** shows who read which document, log or artifact, and every sign-in and account change, for a year." |
| Tests | Below. |

`src/observe.ts`, `src/observe-command.ts` and the extension's `package.json` do not change.

## Tests

**A fake provider in `test/ops-server.test.cjs`.** An `http` server on `127.0.0.1` serves `/.well-known/openid-configuration`, `/jwks` and `/token`. It holds an RSA key, an EC key, and one key it does not publish. The test sets the claims of the next code. `/token` checks the client's Basic credentials, and that the SHA-256 of `code_verifier` is the challenge that `/auth/login` sent; it answers an ID token signed with the test's clock. There is no `/authorize` page: the test reads the `Location` of `/auth/login`, takes `state`, `nonce` and the challenge from it, and calls `/auth/callback` as the provider's redirect would. The `browser()` helper keeps more than one cookie, and does not follow redirects for these calls (`redirect: 'manual'`).

| Test | Asserts |
| --- | --- |
| The happy path | The redirect holds `response_type=code`, the client id, the redirect URI, the scopes, `state`, `nonce` and `S256`. The login cookie is `HttpOnly; SameSite=Lax; Path=/auth/`. The callback answers 303 to the return path with the session cookie `SameSite=Strict`, and `/api/session` says `via: 'oidc'`. A new person is `waiting` and gets 403 on `/api/state`, `/api/push/key` and `/api/connect/request`. An Admin sees them and adds them; `/api/state` then answers 200. |
| Each refusal | No session, a `signin` entry with its reason, and the 303 to `/?signin=`: no login cookie (another browser), a wrong `state`, a transaction used twice, one older than 10 minutes, a wrong `iss` parameter, the provider's `error`, a token endpoint that answers 400, a discovery whose `issuer` differs, a wrong `nonce`, a signature by the key that is not published, `alg: none`, `HS256`, an unknown `kid` (the keys asked for once more), an `aud` of another client, a list `aud` without `azp`, another `iss`, an `exp` two minutes past, an `iat` two minutes ahead, a locked account, a waiting account that an owner locked, a full waiting list. |
| Skew | An `exp` 30 seconds past and an `iat` 30 seconds ahead are accepted. |
| Linking | An account made with an email is linked at the first sign-in with that verified email, and keeps its username, machines and runs. After the provider changed the email, the next sign-in finds it by `sub`. `email_verified: false` and `"true"` make a waiting account and link nothing. An email of another account, or the verified email of a waiting person, is refused at **Thêm người dùng**. **Là tài khoản…** moves the identity and deletes the waiting account. After unlinking, the next sign-in waits. An Admin of another workspace cannot link or unlink an account that is also elsewhere. |
| Usernames | `Đức.Nguyễn` gives `duc.nguyen`; a `preferred_username` of `linh@corp.vn` gives `linh`; a taken name gets `-2`; a name of one character falls back to the email. |
| Passwords | With OIDC on: a Member's right password answers 403 and is recorded, a wrong one 401. An owner signs in with the password, and it is recorded. `password` for a Member in `POST` and `PUT /api/admin/users` is 400; a Member's `POST /api/password` is 403. Linking deletes the hash. `resetPassword()` refuses a Member. |
| Re-check | An OIDC session whose `auth_time` is 11 minutes old gets 401 with `reauth` for a merge, and not for a step. `/auth/login?again=1` without a session is refused; with one it sends `prompt=login` and `max_age=0`. A callback with a fresh `auth_time` lets the merge through in the same session. One with an old `auth_time`, or with another `sub`, is refused and recorded, and the session is unchanged. |
| The return path | `//evil.test`, `https://evil.test`, `/\evil.test` and 400 characters give `/`; `/?connect=ABCD-EFGH` is kept. |
| The secret | Over every test of this file, the log lines hold neither the client secret, nor a code, nor an ID token. |
| The record | Each read of part 8 makes its entry with `user`, `what`, `w`, `p`, `object`, `from` and `t`. Three calls of `/api/log` within a minute make one entry; a machine's library syncs within an hour make one. The draft is not in `/api/state`, and `/api/offer` gives it and records it. The entries survive a restart. The prune deletes a month older than 365 days. |
| Who sees the record | An Admin sees the workspace's entries and the sign-ins of its members. A Lead sees the reads of their projects and the workspace's security entries. A Member sees their own reads. A Viewer gets 403. An Admin of another workspace sees none of them. |
| Off | Without `oidc`, every existing test passes unchanged, `/auth/login` answers 404, and `/api/session` says nothing of OIDC. |

**`test/ops-web.test.cjs`** (jsdom): with OIDC on, the sign-in shows the button and hides the password form behind the owner's link; the button's address carries `/?connect=<code>`; `?signin=expired` shows its sentence and leaves the address; a waiting account sees only the waiting section; **Truy cập** lists entries as text, a machine's markup included, and a Member has no person filter; an OIDC user's merge dialog has no password field and shows the link after a 401 with `reauth`; `?open=offer/<id>` opens the dialog; the draft of a stage is shown from `/api/offer`.

**`test/ops-push.test.cjs`**: the service worker does not answer a navigation to `/auth/callback`.

**e2e**: no suite starts the operations server, and none is added. What browsers do across sites is checked in the trial.

**The trial with Keycloak**, by hand, after the deploy is approved; each check is written into the pull request with its result:

1. Chrome, Firefox and Safari on a computer sign in with Keycloak and land signed in.
2. A new person waits; an Admin adds them; their page opens by itself within 30 seconds.
3. An existing account whose email was set is linked at the first sign-in and keeps its runs, machines and phones.
4. The user whose email is not verified waits and is not linked.
5. A Member's password is refused. The owner's works, also with Keycloak scaled to 0.
6. A merge from the web more than 10 minutes after the sign-in: Keycloak asks for the password, the dialog comes back, the merge goes through.
7. **Connect Operations Web** in VS Code while signed out: after the sign-in, the page with the code appears.
8. The installed app on Android and on an iPhone signs in, gets a push, and opens at the item.
9. **Truy cập** shows a read with the reader's own address, not Traefik's or the node's.
10. Signing out and in again needs no password at Keycloak while its session lasts.

## Migration

- **OIDC off.** Nothing changes for anyone. An Admin can already fill in the email of each account, so that switching on links them.
- **Switching on** needs a restart, which signs everyone out.
  - Owners sign in as before, with the password, or with the provider once linked.
  - Every other account whose email is set, and verified at the provider, is linked at its first sign-in, with its username, machines, runs, phones and decisions.
  - Anyone else waits at their first sign-in, and an Admin links them with **Là tài khoản…** or adds them as new.
  - Until then, an account that is not linked cannot sign in. **Quản trị** shows who is not linked.
- **Data.** `users.json` gains optional fields; nothing is converted. `store.json` keeps its shape; only the answer of `/api/state` leaves out a stage's draft. `access/` starts empty: there is no record of what happened before.
- **Machines** keep their tokens and send as before. **Phones** keep their subscriptions.
- **Switching off again.** Linked accounts that are not owners have no password. An owner sets one in **Quản trị**, or runs `reset-password`.
- **An older server** reading this `users.json` ignores the new fields. A waiting account opens nothing there, as an account without a workspace today.
- **The demo** (`server/demo.cjs`) runs without OIDC, as today.

## Acceptance checks

1. `npm test` passes, with the tests above.
2. Without the OIDC options, the server answers as on `origin/main`: every existing test of `test/ops-server.test.cjs`, `test/ops-web.test.cjs` and `test/ops-push.test.cjs` passes unchanged, except where the page now reads a stage's draft from `/api/offer`.
3. `node server/ops-server.cjs --oidc-issuer https://sso.example.test/realms/x` stops with a message that names `--oidc-client-id`.
4. `git grep -n "require(" -- server/*.cjs` shows only `node:` modules and files of `server/`.
5. `kubectl kustomize server` renders, with `oidc.cjs` and `access.cjs` in `xdev-ops-server`, and the optional ConfigMap and Secret in the Deployment.
6. The ten checks of the trial with Keycloak, each with its result, in the pull request.

## Later

- A sign-in by code for the installed iPhone app, if the trial shows that it does not come back signed in.
- Ending the session of a person disabled at the provider sooner, with a refresh token.
- Roles from the provider's groups; SCIM.
- An outbound proxy.
- The record as CSV; entries signed or sent elsewhere, so that someone who takes over the server cannot rewrite them.
- A password reset that the running server takes without a restart.

## Open questions

1. **"Admin sees every workspace."** (a) An Admin sees the record of each workspace they are Admin of, as on every other page; an owner is Admin of every workspace, so sees all of them, and every entry without a workspace. (b) An Admin of any workspace sees the record of every workspace. Recommended: (a). With (b), an Admin of one team would see what another team read, which no other page of the server shows them.
2. **How long an OIDC session lasts.** (a) 24 hours at most, 12 idle hours; (b) 7 days, as today. Recommended: (a): a person disabled at the provider loses this site within a day without an Admin's help. Signing in again is one tap while the provider's own session lasts, so the realm's session ("Remember me", SSO session max) is set long enough for phones.
3. **The passwords of accounts that are not owners'.** (a) Deleted when the account is linked; an account that is not linked keeps its hash, unused while OIDC is on. (b) Deleted for every such account at the first start with OIDC on. Recommended: (a). Switching OIDC off again, or a provider that is down for days, then does not leave everyone without a way in, and no account its owner can use keeps a password.
4. **An outbound proxy.** Does the company's network need one to reach its provider? Recommended: none in this change; the trial's Keycloak is on the same cluster.
5. **Names on the dev cluster.** Recommended: namespace `xdev-sso`, host `sso.dev.xdev.asia`, realm `xdev`, client `xdev-ops`, and Postgres beside Keycloak on `local-path` rather than Keycloak's own file database, which its documentation calls fit for development only **[Not verified]**.

## Not verified

- How browsers treat the cookies here: a `Strict` cookie set on the answer to a navigation from another site and then sent on the page's first same-origin fetch, and the `Lax` cookie on the callback; and the same in the installed app on Android and on an iPhone.
- Keycloak 26: the environment variables, the management port, an image tag, that `auth_time` is always in the ID token, that `prompt=login` with `max_age=0` asks for the password again, the RFC 9207 `iss` parameter, the setting for PKCE, and the claims of the `email` and `profile` scopes.
- The cluster: that the pod of `xdev-ops` reaches `sso.dev.xdev.asia`; that `X-Forwarded-For` through Traefik holds the client's address; how the live host of the operations web was set.
- The size figures of part 8.
- That a `reset-password` beside a running server is lost: read from the code, not run.
- No test or build was run for this spec.
