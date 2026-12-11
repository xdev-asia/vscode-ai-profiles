# Sign-in with the company's identity provider design (T5)

Status: spec plan approved on 2026-12-11 with the decisions below; revised after a security review the same day; waits for the reviewer.

Roadmap line T5: "Sign-in with the company's identity provider (OIDC), and a record of who read a document." It is built first in Phase T (decision 10 of `docs/specs/2026-12-09-platform-gaps-design.md`).

Read from: `origin/main` (7b17690). A statement marked **[Not verified]** was not read or tried in this repository. The facts about the team's dev cluster come from the reviewer's brief.

## Decisions

The spec plan (reviewer, 2026-12-11):

1. **Generic OIDC.** Authorization Code with PKCE (S256), `state` and `nonce`, discovery (`/.well-known/openid-configuration`), the ID token's signature checked against the provider's keys, and `iss`, `aud`, `exp`, `iat` and `nonce` checked with a clock skew. Only `node:` modules: the server has no dependencies and keeps none. The real trial uses a self-hosted Keycloak.
2. **A first sign-in without an account goes to a waiting list.** The account has no workspace and no role, and the person sees only a page that says they wait for an Admin. An Admin gives them a workspace and a role, or removes them. An Admin can also add a person in advance by email; the first sign-in with that verified email links to it. After the first link an account is found by `iss` and `sub`; the email is used only for the first link, and only when `email_verified` is true. Usernames keep today's rule.
3. **With OIDC on, only owners keep a password**, to get in when the provider fails (break-glass). Every other account signs in with OIDC only. Every password sign-in of an owner is in the security log.
4. **The record of reads and the security log** are seen by Admin and Lead and kept 365 days. A Member sees their own reads.

The answers to the open questions of the first draft (reviewer, 2026-12-11):

1. **Who sees the record.** Each workspace's Admin sees that workspace's record; owners see every workspace.
2. **OIDC sessions** end after 12 idle hours, and 24 hours after sign-in at the latest.
3. **The password of an account that is not an owner's** is deleted when that account is linked to an OIDC identity, not for every account at once.
4. **No outbound proxy** in T5.
5. **The trial's Keycloak** runs at `id.xdev.asia`, in namespace `xdev-id`, with realm `xdev`, client `xdev-ops`, and Postgres on `local-path`.

## Changes after the review of 2026-12-11

An independent security review found 14 points; each was checked against the code and holds. What changed:

1. **The return path** refuses any control character, space and `\`, then must resolve to the public URL's origin; the re-check link encodes its return value (part 3, part 6).
2. **Refusals at the callback are not counted** on the address: that key also stops machines and owners' password sign-in. A full table of login transactions drops its oldest (part 3).
3. **Writes without a session are bounded**: merged per address and minute, none while the address is blocked, a daily cap with a `dropped` entry; repeated reads of one object merge per hour (part 8).
4. **First-admin setup cannot be blocked**: while no owner exists, a sign-in makes no account, and setup counts only accounts that do not wait (part 3, part 4).
5. **Locks hold**: a server-wide list of locked identities, kept after the account is gone and changed only by owners (part 4).
6. **Linking by hand is for owners**, refuses accounts that are in a workspace, owners and locked ones, and ends the sessions of both accounts (part 4; open question 1).
7. **A username is never reused by accident**: deleted names are kept as retired, and names already in the stored data are skipped (part 4).
8. **An owner's password is for break-glass**: accepted for a linked owner only while the provider fails or after a start with `--break-glass`; every use alerts every owner; a correct password of another account gets the same 401 as a wrong one (part 5).
9. **Security entries carry the person's workspaces at that moment**, and an Admin sees only those (part 8).
10. **The Keycloak trial is hardened**: only `/realms/xdev/` and `/resources/` are public, the bootstrap admin is replaced, brute-force detection and OTP are on, a NetworkPolicy, and email not editable by users (trial section).
11. **Cookie names have the `__Host-` prefix** over HTTPS, so another site under `xdev.asia` cannot plant them; the trial cannot test cross-site behaviour, and the spec says how to (part 3, part 7, trial section).
12. **Owners link their identity only from their own password session**; only ASCII emails link (part 4).
13. **The protocol is tightened**: `crit`, `jku`, `jwk`, `x5u`, `x5c`; the key's type and `alg`; `authAt` as the earlier of `auth_time` and `iat`; the `iss` parameter required when the provider sends it; the token and key endpoints on the issuer's origin; TLS checks never off (part 2, part 3).
14. **OIDC off is stated plainly**: sign-in as today; the record, **Truy cập**, the email field and the draft's move hold without OIDC too. A waiting account is saved with `spaces: {}` (part 4, part 9, Migration).

## Goal

People sign in to the operations web with their company account, through the company's OpenID Connect provider. Only the owners of the server keep a password there, for when the provider fails. A person the server does not know waits until an Admin lets them in. The server records who read which document, log or artifact, and every sign-in and account change, and shows that record to the people who answer for the workspace.

## What exists today

| Part | Where | Behaviour today |
| --- | --- | --- |
| Sign-in | `POST /api/login`, `passwordFits`, `openSession` in `server/ops-server.cjs` | User name and password, hashed with scrypt. Five wrong passwords per user (`u:<name>`), or thirty per address (`i:<address>`), in 15 minutes lock sign-in. `machineOf()` and `POST /api/setup` read the same `i:<address>` key. |
| First admin | `setupCode`, `POST /api/setup`, `GET /api/session` | A setup code is made at start when `users.size` is 0; setup is refused once any account exists. |
| Session | `sessions`, `cookie()`, `sessionOf()` | In memory, keyed by the SHA-256 of a random cookie `xdev_ops`, `HttpOnly; SameSite=Strict`. It ends after 12 idle hours or 7 days. A restart signs everyone out. |
| Changes from the page | `ownPage()` | Every `/api/` call that is not GET needs the header `X-Requested-With: xdev-ops` and the same origin. |
| Accounts | `users.json`: `username`, `name`, `salt`, `hash`, `spaces { w: { role, projects } }`, `owner`, `disabled`, `push` | An Admin makes an account with a password. An account in no workspace is deleted, also when its workspace is deleted. An account without `spaces` is taken for data from before workspaces and put in the first workspace at start. `existing: true` adds any account of the server to the Admin's workspace by its name. |
| Usernames | `usernamePattern` | `^[a-z0-9][a-z0-9._-]{1,31}$`. The name is the key of machines (`machine.owner`), runs (`m`), push subscriptions and decisions, and `Store.scope()` lets a person see a project whose `members` hold their name. |
| Re-check before merge, push, deploy | `decide()`: `session.typed ?? session.created`, `freshPasswordMs` | The password is typed again when the sign-in, or the last time it was typed, is older than 10 minutes. |
| Who reads what | `GET /api/document`, `/api/artifact`, `/api/log`, `/api/library`, `/api/value.csv`, `/api/state`; `GET /api/machine/library`, `/api/machine/artifact` | Nothing is recorded. `server/README.md`: "The server has no built-in HTTPS redirect, rate limit for signed-in users, or audit of who read what." |
| Records | `store.json` is written whole about a second after each change (`Store.save`, `flush`); step logs are appended to `logs/*.jsonl` | Audit entries come from machines (36 months). Decisions on the web are kept with the address and shown to Admin and Lead. |
| Calls out | `server/push.cjs` | Only pushes: four hosts, HTTPS, 10 seconds at most per call. |
| Deployment | `server/deploy/k8s.yaml`, `server/kustomization.yaml` | Stock `node:22-alpine`, files in two ConfigMaps, one replica, a 5 Gi volume, a Traefik `IngressRoute` with the placeholder host `ops.example.com`. |
| Connecting a machine | `browserToken()` in `src/observe-command.ts`; `connectRequest()` in `app.js` | VS Code opens `<site>/?connect=<code>`; the page reads `?connect=` after sign-in. |

## Non-goals

- Roles or workspaces from the provider's groups, SCIM, passkeys, several providers at once.
- RP-initiated logout and back-channel logout (part 7).
- Machines signing in with OIDC. Machines keep their tokens.
- Changes to the extension. `src/observe.ts` and `src/observe-command.ts` stay as they are (part 7).
- MCP tools. The rule that every feature gets an `xdev_*` tool is for the extension. The server has no MCP surface, and a machine token that could read the record or the waiting list would give every machine what only Admins see.
- An outbound proxy (decision 4).
- Encrypting the data folder; backup and restore (T6).
- Running Keycloak for the company. This spec describes a trial; deploying it is a separate step the reviewer approves.

## Design

### 1. Configuration

OIDC is on when an issuer is set. The client id, the client secret and the public URL are then needed too; without one the server does not start, and its message names the missing option.

| Option | Environment | Meaning |
| --- | --- | --- |
| `--oidc-issuer` | `XDEV_OPS_OIDC_ISSUER` | The issuer, exactly as the provider writes it in its tokens: `https://id.xdev.asia/realms/xdev`. |
| `--oidc-client-id` | `XDEV_OPS_OIDC_CLIENT_ID` | `xdev-ops`. |
| `--oidc-client-secret-file` | `XDEV_OPS_OIDC_CLIENT_SECRET_FILE` | A file that holds the client secret, such as a Kubernetes Secret mounted as a file. |
| | `XDEV_OPS_OIDC_CLIENT_SECRET` | The secret itself, where a file is awkward. The file wins when both are set. |
| `--oidc-scopes` | `XDEV_OPS_OIDC_SCOPES` | Default `openid email profile`. `openid` is added when it is missing. |
| `--public-url` | `XDEV_OPS_PUBLIC_URL` | The address people open: `https://ops.dev.xdev.asia`. The redirect URI is `<public-url>/auth/callback`. |
| `--break-glass` | `XDEV_OPS_BREAK_GLASS=1` | Owners whose account is linked may sign in with their password until the next restart (part 5). |

- There is no flag for the secret itself: a flag shows in the process list and in shell history.
- The secret is read once at start, trimmed, and kept in memory. It is in no log line, no error message and no answer.
- The issuer and the public URL must be `https`, except on a loopback host (`localhost`, `127.0.0.1`, `::1`): for a try on one computer, and for the tests. A public URL with a path is refused; the README already says the site is served at the root of its host.
- TLS certificate checks are never turned off. A provider whose certificate comes from a private authority is trusted through Node's `NODE_EXTRA_CA_CERTS`, not through an option of this server.
- When `/auth/login` is asked on a host other than the public URL's, it first sends the browser to the same path on the public URL. Otherwise the login cookie would be on one host and the callback on the other.
- `createOps({ oidc: { issuer, clientId, clientSecret, publicUrl, scopes, breakGlass } })` takes the same values, for the tests.

### 2. Talking to the provider (`server/oidc.cjs`, new)

- **Discovery.** `GET <issuer>/.well-known/openid-configuration`. Its `issuer` must equal the configured one exactly. `authorization_endpoint` must be `https`. `token_endpoint` and `jwks_uri` must be on the issuer's own origin (scheme, host and port): the client secret goes to the first, and the keys that decide who signs in come from the second (open question 2). `response_types_supported` must hold `code`; `code_challenge_methods_supported`, when it is given, must hold `S256`. Discovery is fetched at the first sign-in, not at start, so the server starts while the provider is down. It is kept 24 hours, and fetched again after a failure, at most every 30 seconds.
- **The `iss` parameter.** When discovery says `authorization_response_iss_parameter_supported: true`, the callback requires `iss` (RFC 9207).
- **Keys.** `GET jwks_uri`, kept one hour. A `kid` the set does not hold fetches the set again, at most once a minute, for a provider that rotated its keys.
- **Token.** `POST token_endpoint`, form-encoded: `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier`. The client authenticates with HTTP Basic (`client_secret_basic`), or with `client_secret_post` when discovery lists only that. Only `id_token` is read from the answer; the access token and any refresh token are not kept.
- **Outbound.** `node:https`, as `push.cjs`. Ten seconds at most per call; an answer over 64 KB is refused; redirects are not followed. A failure is logged with the host, the status and the OAuth `error` code cut to 40 characters, never with the body.
- **Provider health**, for break-glass (part 5): the time of the last failed fresh fetch of discovery or of the keys. Only these two count. Their addresses are fixed and carry nothing a visitor sends, so no visitor can make them fail. The token endpoint does not count: anyone can make it answer 400 with a made-up code.

### 3. The sign-in

The page's button is a plain link to `/auth/login?return=<path>`, a top-level navigation; `return` is written with `encodeURIComponent`. No script fetches anything from the provider.

**Cookie names.** When the public URL is `https`, both cookies of the site carry the `__Host-` prefix: `__Host-xdev_ops` (the session) and `__Host-xdev_ops_login` (the transaction). A browser accepts such a cookie only with `Secure`, `Path=/` and no `Domain`, so another site under the same domain cannot set one. The server then reads only the prefixed names, and ignores a plain `xdev_ops` that a neighbour planted. On a loopback `http` public URL, and without OIDC, the names stay `xdev_ops` and `xdev_ops_login`.

**`GET /auth/login`**

1. Makes a login transaction: `state`, `nonce` and a PKCE verifier, 32 random bytes each in base64url. The challenge is the base64url SHA-256 of the verifier. The transaction also keeps its start time, the return path, and for a re-check (part 6) or an owner's link (part 4) the session it belongs to.
2. Keeps it in memory, by the SHA-256 of a random cookie value, for 10 minutes. At most 1,000 wait; a new one beyond that drops the oldest, so nobody can fill the table and keep others from signing in.
3. Sets the transaction cookie: `__Host-xdev_ops_login=<value>; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`. `openSession()` today replaces the `Set-Cookie` header; it now appends, because the callback sets two cookies.
4. Answers 302 to `authorization_endpoint` with `response_type=code`, `client_id`, `redirect_uri`, `scope`, `state`, `nonce`, `code_challenge` and `code_challenge_method=S256`; for a re-check also `prompt=login` and `max_age=0`.

**The return path** is kept only when all of this holds; otherwise it is `/`:

- it is at most 300 characters and starts with `/`;
- it has no character up to 0x20 (control characters and the space), no 0x7f, and no `\` anywhere. Browsers drop tabs and line breaks from a `Location`, so `/<tab>/evil.test` would become `//evil.test`, which is another site;
- `new URL(value, publicUrl)` has the public URL's origin. Only its `pathname` and `search` are kept.

**`GET /auth/callback`**

1. Reads the transaction cookie, finds the transaction and deletes it: one use. The answer clears the cookie, whatever happens.
2. Refuses when there is no transaction, it is older than 10 minutes, `state` differs, `code` is missing or longer than 2,048 characters, `iss` is missing while discovery says the provider sends it, or `iss` is not the issuer.
3. Refuses when the provider answered with `error`. Its `error_description` is never shown, since anyone can write one into a link.
4. Exchanges the code and checks the ID token:
   - The header's `alg` is RS256, PS256 or ES256; `none` and the `HS` family are refused. A header with `crit` is refused. `jku`, `jwk`, `x5u` and `x5c` are ignored: keys come only from `jwks_uri`. Keycloak signs with RS256 by default **[Not verified]**.
   - The key is the one with the header's `kid`; without a `kid`, the only key of the right type. The key's `kty` must fit the `alg` (`RSA` for RS256 and PS256, `EC` on P-256 for ES256); its `alg`, when it has one, must equal the header's; its `use`, when it has one, must be `sig`. An RSA key under 2,048 bits is not used. `createPublicKey({ key, format: 'jwk' })` and `crypto.verify` check the signature: ES256 with `dsaEncoding: 'ieee-p1363'`, as `push.cjs` signs; PS256 with PSS padding and a 32-byte salt.
   - `iss` equals the issuer. `aud` is the client id, or a list that holds it. A list of more than one needs `azp`, and an `azp` that is there must be the client id.
   - `exp` is later than now less 60 seconds. `iat` is earlier than now plus 60 seconds and at most 10 minutes old. `nonce` equals the transaction's.
   - `sub` is a string of 1 to 255 characters.
   - For a re-check, `auth_time` is there and not earlier than the start of the transaction less 60 seconds.
5. While no owner exists, makes no account and refuses with the reason `setup`: the server must first get its owner through the setup code.
6. Refuses an identity on the lock list (part 4). Then finds or makes the account (part 4).
7. Opens a session (part 7). Its `authAt` is the earlier of `auth_time` and `iat`, so a provider's clock that runs ahead cannot make a sign-in look fresher than its token; without `auth_time` it is 0. Answers 303 to the return path.

A refusal answers 303 to `/?signin=<reason>`. That reason is one of a fixed list (`expired`, `provider`, `token`, `locked`, `setup`, `full`, `again`), and the page shows its own sentence for it. The record keeps the exact reason, such as `state`, `nonce`, `signature` or `audience`, under the limits of part 8. Refusals at the callback do not count against the address: nothing there can be guessed (`state` has 256 random bits, and the provider checks the code with PKCE and the secret), and the address key `i:<address>` also stops the machines behind that address and the owners' password sign-in. The claims of a token that failed its checks are not recorded: anyone could write any name into one.

**Why a `Lax` cookie for the transaction.** For a company provider on another site, the callback is a top-level GET that comes from that site. A `SameSite=Strict` cookie is not sent on it, so the session cookie cannot carry the transaction. A `Lax` cookie is sent on that one navigation. This one lives 10 minutes, holds no identity, and serves one callback. It binds the callback to the browser that started the sign-in. Without it, someone could send a person the callback link of their own sign-in and sign the person in as themselves (login CSRF). The session cookie stays `Strict`.

**After the 303.** For a provider on another site, the session cookie is set in the answer to a navigation that came from that site. The page that the 303 opens is static; its first call, `GET /api/session`, is a same-origin fetch, on which the `Strict` cookie is sent. **[Not verified]** in each browser; the trial section says how to check it.

**The service worker** (`server/public/sw.js`) leaves `/auth/` alone. The callback is then a plain navigation for the browser, and the `Lax` cookie is not judged on a request that the worker made again.

### 4. Accounts

New fields in `users.json`, all optional:

```js
// on an account
{
  email: 'linh@company.vn',     // typed by an Admin: the key of the first link. ASCII, lower case, unique.
  oidc: { iss, sub, email, verified, linked, how }  // how: 'email' | 'admin' | 'owner' | 'new'
}
// beside the accounts
{
  locks: [{ iss, sub, by, at, name }],   // identities that may not sign in, kept after their account is gone
  retired: ['khoa', 'an']                 // usernames of deleted accounts
}
```

An index by `iss` and `sub` is built at start. One identity belongs to one account. A waiting account is saved with `spaces: {}`, never without `spaces`: an account without it is taken for data from before workspaces and put in the first workspace at start (`createOps()`).

**Emails.** An email links only when it is ASCII (`^[\x21-\x7e]+@[\x21-\x7e]+$`, before it is lower-cased) and at most 254 characters. JavaScript lower-cases the Kelvin sign `K` (U+212A) to `k`, so a provider's `admin@Korp.vn` written with it would otherwise match `admin@korp.vn`. A non-ASCII email from the provider links nothing, and the person waits. An Admin can type only an ASCII email.

**Finding the account at a sign-in**, after the lock list (part 3, step 6):

1. The account whose `oidc` has this `iss` and `sub`. A later change of the email at the provider changes nothing.
2. Otherwise, when `email_verified` is the boolean `true` and the email is ASCII: the account whose `email` is the token's email, lower case, that has no `oidc` yet and is not an owner's. It is linked (`how: 'email'`), and the link is a security entry. The string `"true"` does not count.
3. Otherwise a new waiting account (`how: 'new'`), when fewer than 500 wait; else the reason `full`.

**The waiting list**

- A waiting account has no workspace and no role. Its session gets `GET /api/session` (with `waiting: true`) and `POST /api/logout`. Every other route answers 403: `actorIn()` refuses an account with no workspace today, and `pushRoute()` and `POST /api/password` now refuse it too.
- The page shows "Đang chờ Admin" with the name and the email, asks `/api/session` every 30 seconds, and opens when an Admin added the person.
- Every Admin sees the waiting list in **Quản trị**, for the whole server: the name, the email the provider gave and whether it is verified, the first and the last sign-in. A waiting person belongs to no workspace, so no single workspace owns the list.
- An Admin adds a waiting person to their workspace with a role and projects. That is today's **Mời người đã có tài khoản** (`POST /api/admin/users` with `existing: true`), started from a button on the row.
- An Admin removes a waiting account. It comes back at that person's next sign-in, and the dialog says so.
- A waiting account with no sign-in for 90 days is removed by the daily prune.
- **First-admin setup** counts only accounts that do not wait: the setup code is made at start, and setup is accepted, while no such account exists. With part 3, step 5, no waiting account exists before the first owner anyway.

**Locks.** A lock is on the identity, not only on the account: deleting the last workspace of an account, deleting a workspace, and the 90-day prune all delete accounts, and `existing: true` followed by `PUT disabled: false` lets any Admin unlock an account that is only in their workspace (`wholly()`).

- **Khoá danh tính** (owners only) puts the `iss` and `sub` of an account on the lock list, locks the account (`disabled`), and ends its sessions. **Mở khoá danh tính** (owners only) takes it off.
- The callback refuses a locked identity before it looks for an account, so the lock holds when the account is gone, is in another workspace, or was unlocked by an Admin.
- A lock is a security entry.

**An Admin adds a person in advance.** **Thêm người dùng** takes the name, the email, the role and the projects. The username is optional and is made from the email when it is left empty. With OIDC on there is no password, except for an owner. An email that another account has, or that the provider gave another account as verified, is refused (409), and the message names that account.

**Linking an existing account** (decision 3):

- **By email**, by an Admin who may change the account's name and password today (`wholly()`): set the email of an account that has no identity and is not an owner's. The person's first sign-in with that verified email links it.
- **By hand**, by an owner (open question 1): on the waiting row, **Là tài khoản…** picks an account that has no identity (`POST /api/admin/users/<username>/link` with `{ from: <waiting username> }`). It is refused when the waiting account has a workspace, is an owner's, is locked or its identity is on the lock list, or when the chosen account is an owner's or locked. The identity moves, the waiting account is deleted, and every session of both accounts ends. The person signs in again and keeps the username, machines, runs, phones and decisions of the account.
- **Bỏ liên kết**, by an owner: removes the identity from an account (`PUT /api/admin/users/<username>` with `unlink: true`) and ends every session of that account. The person's next sign-in links again by email, or waits.
- **An owner's own identity** is linked only from that owner's password session: **Liên kết tài khoản công ty** in the owner's menu goes to `/auth/login?link=1`. The transaction keeps the session; at the callback the identity is linked to that owner (`how: 'owner'`) when it is not linked elsewhere and not locked. An owner is never linked by email or by hand: either would let another person's mistake hand out an owner's rights. The first owner does this right after setup, whose session is a password session.

**The username of a new account.** It is made from `preferred_username`, else from the part of `email` before `@`, else from `name`: decomposed (NFKD) and stripped of marks, `đ` read as `d`, lower case, the part before an `@` when there is one, each run of other characters turned into `-`, then cut to the rule's first character and 32 characters. A name is taken when an account has it, when it is in `retired`, or when it appears in the stored data (a project's `members`, the `m` of a run, a workflow, an audit entry or a decision, a machine's `owner`). `Store.scope()` gives a person the projects whose `members` hold their name, so a reused name would see another person's projects and runs. A taken or too short name gets `-2` to `-99`, then `u-` and 8 hex digits. A username is never matched to an existing account: a person can often change `preferred_username` at the provider. The display name is `name`, else `preferred_username`, else the email, cut to 60 characters; it is set once, and an Admin renames as today.

- Deleting an account puts its name in `retired`. At the first start of this version, `retired` is filled with the names of the stored data that no account has.
- In **Thêm người dùng**, an Admin may reuse a retired name only on purpose: the form asks to confirm that the new account sees what the old one did (`reuse: true`).

**Removing a person** keeps today's rule: an account in no workspace is deleted, and its name is retired. With OIDC on, that person's next sign-in puts them on the waiting list again, with a new name. An owner locks the identity to keep the person out.

### 5. Passwords

**With OIDC off** nothing changes.

**With OIDC on:**

- **Accounts that are not owners'** have no way in by password. `POST /api/login` checks the password as today, in the same time for every name, and answers every failure with the same 401 and the same words, a correct password of such an account included. Such an attempt counts as a wrong password. Its entry's reason (`password-not-allowed` or `wrong-password`) is for owners only (part 8). Otherwise the answer would tell whoever guesses that a password is right; an account that is not linked still keeps its hash (decision 3).
- **An owner whose account has no identity yet** signs in with the password as today. It is their only way in until they link (part 4).
- **An owner whose account is linked** signs in with the password only while break-glass is open:
  - the server was started with `--break-glass`, until the next restart; or
  - a fresh fetch of discovery or of the keys failed in the last 15 minutes (part 2). A password attempt of such an owner, when no failure is known, makes the server fetch both again, at most once every 30 seconds. A network error, a timeout, a status other than 200, or an answer that fails the checks of part 2 opens break-glass for 15 minutes.
  - Otherwise the answer is the same 401.
- Signed out, `GET /api/session` says `breakGlass: true` while it is open, and the sign-in page then shows the owners' password form at once. Otherwise the link **Chủ máy chủ** shows the form with the sentence: "Mật khẩu chỉ dùng được khi nhà cung cấp đăng nhập không trả lời, hoặc khi tài khoản của bạn chưa liên kết."
- **Every owner password sign-in alerts every owner**: a `signin` entry with `method: 'password'`, and a push of a new kind `security` to every owner's phones ("Mật khẩu của <owner> vừa dùng để đăng nhập, từ <address>"), which owners cannot turn off. A start with `--break-glass` is a security entry and a push too.
- Five wrong passwords for one owner in 15 minutes still lock that name. Someone can use that to keep an owner out during an outage; the counters are in memory, so a restart, with `--break-glass` if needed, clears them.
- Accounts that are not owners' get no password: `password` in `POST` and `PUT /api/admin/users` is refused (400), and `POST /api/password` answers 403. The scrypt hash of such an account is deleted when it is linked (decision 3), and when a linked owner stops being an owner.
- `reset-password <username>` refuses an account that is not an owner's when OIDC is configured.
- An owner without a password (one made an owner after a link) sets one in **Đổi mật khẩu** after a fresh sign-in at the provider (part 6), instead of typing the current password.
- **A forgotten owner password** is reset with `reset-password`, and the server is restarted at once. The running server keeps `users.json` in memory and writes it whole at its next change, so a reset made beside a running server is lost **[Inference from `createOps()` and `saveUsers()`, not run]**. On the cluster: `kubectl exec` the reset, then `kubectl rollout restart`. The README says so.

### 6. The re-check before merge, push and deploy

A session opened with a password keeps today's rule. A session opened with OIDC:

- keeps `authAt` (part 3, step 7). With single sign-on the provider may have asked for nothing at this site's sign-in, so it is the provider's time, not this site's.
- `decide()` for `merge`, `push` and `deploy` needs `authAt` within the last 10 minutes (`freshPasswordMs`). Otherwise it answers 401 with `{ again: true, reauth: true }`.
- The offer dialog then shows "Để duyệt việc này, đăng nhập lại ở <host of the provider>" with a button. Its address is `/auth/login?again=1&return=` followed by `encodeURIComponent('/?open=offer/<offer id>&w=<workspace>')`: unencoded, `&w=` would be a parameter of `/auth/login`. An OIDC session has no password field in the dialog.
- `/auth/login?again=1` needs the current session; its cookie is sent, because the navigation starts on this site. The transaction keeps the session's key, and the provider is asked for `prompt=login` and `max_age=0`.
- At the callback, the token's `iss` and `sub` must be those of the session's account, and `auth_time` must be fresh (part 3, step 4). The same session then gets the new `authAt`, and nothing else changes. When that session ended meanwhile, a new one is opened for the same account. Another person's sign-in, or an `auth_time` that is not fresh, is refused with the reason `again` and is a `recheck` entry; the session stays as it was.
- The page at `/?open=offer/<id>&w=<workspace>` opens the dialog of that offer again: `openRequest()` learns `offer/`. The person presses the button again, and `decide()` takes it. The offer waited on the machine, and nothing was decided before.

### 7. Sessions, sign-out, machines, phones

- **Sessions** stay in memory, keyed as today. A session keeps `via` (`oidc` or `password`) and `authAt`. An OIDC session ends after 12 idle hours, and 24 hours after sign-in at the latest (decision 2); a password session as today. A restart signs everyone out; with OIDC, signing in again is one click while the provider's own session lasts.
- **Sign-out** is local: the session is deleted and the cookie cleared. RP-initiated logout is out: leaving this site should not sign the person out of every company application, and it would need the ID token kept with the session. After sign-out the page says that the company account is still signed in in this browser. Back-channel logout is out too: it needs the provider to call this server. A person disabled at the provider keeps this site until the session ends (24 hours at most), unless an owner locks the identity or an Admin locks the account here.
- **One site, many applications.** `id.xdev.asia`, `ops.dev.xdev.asia` and every other application under `xdev.asia` are one site for browsers. Each of them can set cookies that this server receives, unless the cookie names carry `__Host-` (part 3). The same holds for the company's real domain when the provider and this server share it.
- **Machines** keep their tokens. The connect flow works unchanged: VS Code opens `/?connect=<code>`; a person who is not signed in presses the button, whose `return` is the current path and query, and comes back to `/?connect=<code>` signed in. A waiting account cannot allow a machine: it has no workspace.
- **Push subscriptions** stay keyed by username; linking never changes a username.
- **The installed app.** On Android, signing in leaves the app for the provider and comes back. On an iPhone, the installed app keeps its own sign-in, apart from Safari (README), and leaving the app's scope opens the provider in a sheet. **[Not verified]** that the app comes back signed in, on either. If the iPhone app does not, a later change gives it a sign-in by code, as machines have.

### 8. The record of reads and the security log

The record works with OIDC off too: T5's "record of who read a document" does not depend on how people sign in.

**Reads that are recorded.** Each entry is written once per session, or per machine, and object, per hour: a second read of the same object within the hour is merged into it, with a `count`.

| Request | Entry `what` | Object | Why |
| --- | --- | --- | --- |
| `GET /api/document` | `document` | the workflow and the document | A stage document is the content the record is for. |
| `GET /api/artifact` | `artifact` | the shelf and the name | Content, also when a shared document is opened to edit it. |
| `GET /api/log` | `log` | the run | The run's drawer asks every 3 seconds. |
| `GET /api/library`, when it holds the skills' instructions (not for a Viewer) | `library` | the workspace | Members and above get every skill's text with the list; every machine of the workspace gets it too. |
| `GET /api/offer` (new) | `draft` | the offer and its stage | The draft of a stage moves out of `/api/state` (below). |
| `GET /api/value.csv` | `export` | the filters | A bulk export. |
| `GET` and `POST /api/machine/library` (a POST's answer holds the shelves) | `library`, `via: 'machine'` | the project | A machine syncs once a minute. |
| `GET /api/machine/artifact` | `artifact`, `via: 'machine'` | the project and the name | Content. |

**Not recorded:** `/api/state`, `/api/value`, `/api/push/pending`, `/api/admin`, `/api/events`. Every open page asks `/api/state` every few seconds. It holds titles, figures and states, and for a working step the last 14 lines of its tool calls: files, searches, and commands with secrets hidden. Those lines are the dashboard of the work, as a run's title is; the whole log is behind `/api/log`, which is recorded. An entry for each answer would record nothing a person chose to open, and would grow by gigabytes a year.

**One change to `/api/state`**, with OIDC on or off. Today a `stage` offer carries its whole draft, up to 8,000 characters, in every answer, to every person who may decide it. The draft is a document, so it moves to `GET /api/offer?id=<offer>`, which the dialog asks for when it opens. `/api/state` keeps the stage's name, its index and the size of the draft. `/api/offer` checks what `/api/decide` checks before it decides: the offer is one this person may see and decide (`findOffer`, `mayDecide`).

**Security entries** (`kind: 'security'`)

| `what` | When |
| --- | --- |
| `signin` | Every sign-in and every failed one, with `method` (`oidc` or `password`), `ok` and `reason`. |
| `signout` | `POST /api/logout`. |
| `recheck` | The re-check before a merge, a push or a deploy, by password or at the provider, done or refused. |
| `password` | Changed by the person, set by an Admin, reset on the command line (written by that command). |
| `breakglass` | A start with `--break-glass`; break-glass opened because the provider failed. |
| `setup` | The first admin. |
| `account` | Made, changed (which fields, with the old and new role and projects), removed, locked, unlocked, added to or removed from a workspace. |
| `waiting` | Made by a first sign-in, removed. |
| `link` | An identity linked (by email, by an owner, by an owner for themselves) or removed. |
| `lock` | An identity put on the lock list or taken off. |
| `machine` | Allowed on the connect page, given a token by an Admin, revoked (also when its owner is removed). |
| `workspace` | Made, renamed, removed. |
| `project` | Removed. |

Decisions on the web stay in `store.decisions`, as V4 built them.

**Writes that nobody signed in can cause.** A failed sign-in has no session behind it, and each would add to the volume that also holds `store.json` and `users.json`.

- While an address is blocked (`blocked()`), a refused password sign-in from it writes nothing.
- Failed sign-ins from one address within one minute are one entry, with a `count` and the reasons seen.
- Entries made without a session are capped at 2 MB a day, and reads at 50 MB a day. Above a cap, entries are counted and not written, and one `dropped` entry with the count is written when writing starts again. Security entries of signed-in people (changes of accounts, links, locks, machines, workspaces, passwords, owners' password sign-ins) are never dropped.

**Where it is kept.** Not in `store.json`: that file is written whole about a second after each change, so a year of entries there would be written again with every picture a machine sends. The record is a folder of JSON Lines files, one per month: `access/2026-12.jsonl`. Each entry is appended with `appendFileSync`, a small synchronous write, as the step logs are. The daily prune deletes a month file whose last day is older than 365 days, and older lines are skipped when read. Removing a project or a machine leaves its entries: the record is about people, and it outlives what they read.

Size **[Inference, not measured]**: an entry is about 250 bytes. Twenty people, twenty machines with their hourly entries, and the sign-ins come to about 2,000 entries a day: 0.5 MB a day, under 200 MB a year on the 5 Gi volume.

**An entry**

```json
{ "t": 1765440000000, "kind": "read", "what": "document", "user": "linh", "via": "web",
  "w": "9f2c1a0b", "p": "aaaaaaaaaaaaaaaa",
  "object": { "workflow": "aaaaaaaaaaaaaaaa/linh/wf-1", "name": "Design", "title": "Readiness" },
  "from": "10.42.0.7" }
{ "t": 1765440060000, "kind": "security", "what": "account", "by": "admin", "user": "linh", "w": "9f2c1a0b",
  "ws": ["9f2c1a0b"], "detail": { "role": ["Member", "Lead"] }, "from": "10.42.0.9" }
{ "t": 1765440120000, "kind": "security", "what": "signin", "method": "oidc", "ok": true, "user": "linh",
  "ws": ["9f2c1a0b", "5d0e7b21"], "from": "10.42.0.7" }
```

- `user` is the person the entry is about: who read, who signed in, whose account changed. `by` is who made the change, when that is someone else.
- `ws` are the workspaces `user` was in when the entry was written. An owner's entries and a waiting person's have none.
- A failed password sign-in has `typed` instead of `user`: the name typed, lower case, kept only when it fits `usernamePattern`, so the record holds no passwords typed into the wrong box.
- `via` is `web` or `machine`. A machine's entry has `machine` (its id), and its `user` is the machine's owner.
- `w` is the workspace of what was read or changed. A sign-in, a password or a link has none.
- `object` holds ids and a title cut to 80 characters, so an entry still reads after the run or the document is gone. Never content.
- `from` is `address(req)`, as decisions keep it.

**Who sees what**, in the workspace W the page has open (decision 1):

| Role | Reads | Security entries |
| --- | --- | --- |
| Admin | Every read of W | Those with `w` = W, and those whose `ws` holds W: what happened while the person was in W. Adding an account to W with `existing: true` does not show what it did before. |
| Owner | As Admin, for every workspace | Every entry, also those without a workspace: waiting people, failed sign-ins, the reasons of refused passwords |
| Lead | The reads of the projects the Lead may see | As the Admin of W |
| Member | Their own reads in W, by the web and by their machines | None |
| Viewer | None, as for the record of decisions | None |

`GET /api/access?days=&kind=&user=&project=&what=&before=` answers up to 500 entries, newest first, with `more` when older ones match. `days` is 7, 30, 90 or 365. The server reads the month files from the newest, line by line with `readline`, and stops when it has the page, so a long period does not hold up other requests.

**The page.** A new view **Truy cập**, next to **Audit**, for Admin, Lead and Member. Filters: the period (7, 30, 90, 365 days), the kind (**Tất cả**, **Đọc**, **Bảo mật**), the person (Admin and Lead), what, and the page's project filter. A table: the time, who, what in words, the object (project, workflow and document, run, artifact), the address, the result. **Tải thêm** asks for the next page. **Lưu trữ** lists the record with its size, kept 12 months.

### 9. The pages

- **Sign-in** (`index.html`, `showLogin()`). Signed out, `GET /api/session` also says `oidc: true` when OIDC is on, and `breakGlass: true` while it is open. With OIDC on, the page shows **Đăng nhập bằng tài khoản công ty** and the link **Chủ máy chủ** of part 5. The button's address carries `return`. `?signin=<reason>` shows the sentence of the reason and leaves the address. The setup form for the first admin stays as it is, with a password.
- **Waiting** (a new section of `index.html`): the name, the email, the sentence, **Đăng xuất**.
- **The owner's menu**: **Liên kết tài khoản công ty** for an owner whose account has no identity, in a password session.
- **Quản trị**: a card **Chờ Admin · n** with the waiting list and its buttons (part 4); in **Người dùng**, a column **Đăng nhập** (`Tài khoản công ty`, `Chờ liên kết · <email>`, `Mật khẩu`), the email field, and for owners **Là tài khoản…**, **Bỏ liên kết**, **Khoá danh tính** and the lock list; the password field only for an owner's account.
- **The offer dialog**: no password field for an OIDC session, the link of part 6 after a 401 with `reauth`, and the draft fetched from `/api/offer` when the dialog opens.
- The texts stay in Vietnamese, as the rest of the page, until U5.

**With OIDC off:** signing in, sessions, cookie names, passwords, setup and the answers of `/api/session`, `/api/setup` and `/api/login` are as today, field for field. These hold without OIDC too: the record and **Truy cập**, the stage draft served by `/api/offer`, the email field in **Quản trị** (so that switching on can be prepared; `view()` then holds `email` when an account has one), the lock list and retired names.

### Options turned down

| Option | Why not |
| --- | --- |
| An OIDC library (`openid-client`, `jose`) | The server has no dependencies, and its deployment copies its own files into ConfigMaps. Discovery, PKCE, one token call and an RS256, PS256 or ES256 check are a few hundred lines with `node:crypto`. |
| Trusting the ID token from the token endpoint without its signature, as OIDC Core allows over TLS | Decision 1. |
| The userinfo endpoint | With the `email` and `profile` scopes, Keycloak puts the claims needed in the ID token **[Not verified]**. One call fewer, and the claims are signed. |
| `HS256` with the client secret | A signature anyone with the secret can make. |
| Endpoints on any host that discovery names | The client secret would go wherever a changed discovery document points (open question 2). |
| The session cookie `SameSite=Lax` | Every request that another site starts would carry the session. |
| Cookie names without `__Host-` | Any application under the same domain could plant the transaction or the session cookie. |
| A callback page whose script posts `code` and `state` back, so no `Lax` cookie is needed | One more round trip, and a page that must run a script before the session exists. |
| `state` kept on the server without a cookie | It does not stop a login CSRF. |
| A return path checked only for a leading `//` | Browsers drop tabs and line breaks from `Location`; `/<tab>/evil.test` becomes `//evil.test`. |
| Counting refusals at the callback per address | The address key also stops machines and owners' passwords; nothing at the callback can be guessed. |
| Refusing new login transactions when the table is full | Ten addresses could keep everyone else out. |
| Linking by username, or by an email that is not verified or not ASCII | A person can often choose them at the provider; `K` lower-cases to `k`. |
| Linking by hand by every Admin | It moves an identity onto an account; with owners only, a mistaken or hostile Admin cannot hand an account to someone else (open question 1). |
| Locks on the account only | Deleting the account, or an Admin who adds and unlocks it, would undo the lock. |
| Reusing a deleted account's name | The new person would see the old person's projects and runs (`Store.scope()`). |
| An owner's password at any time | It skips the provider's second factor, and a guessed password works every day. |
| A different answer for a correct password that is not allowed | It tells whoever guesses that the password is right. |
| An account with a default role for every first sign-in | Decision 2. |
| A public client (PKCE without a secret) | Decision 1 asks for a confidential client. |
| The record in `store.json`, or in one file | Written whole about once a second; a year of entries would be written again and again. A month file is deleted whole. |
| Recording every answer of `/api/state` | Gigabytes a year of polling, none of it chosen by a person. |
| One entry per skill read | A new route and a page change for text every machine of the workspace receives. |
| RP-initiated logout | Leaving this site would sign the person out of every company application. |
| A refresh token checked every hour | Tokens to keep and a call per session per hour; the 24-hour session and the locks are enough for now. |

## What it protects, and what it does not

- Someone who takes over the provider, or a person's account there, signs in as that person. The provider is trusted for `email_verified` at the first link.
- Someone who knows an owner's password gets in only while the provider fails or after a restart with `--break-glass`, and every owner is told.
- Someone who takes over the server can still do what V4 says, and can change the record: it is a file of the server, not signed.
- The record says who received content, not who read it on screen.

## Trial with Keycloak on the dev cluster

Deploying anything there is a separate step that the reviewer approves. The facts about the cluster are the reviewer's: context `rke2-dev-35`, one namespace per app named `xdev-<app>`, a Traefik `IngressRoute` on the entry point `websecure`, storage class `local-path`, and the operations web in `xdev-ops` at `https://ops.dev.xdev.asia`, on stock `node:22-alpine` with its files in ConfigMaps. The reviewer chose the host `id.xdev.asia` (decision 5).

**Steps for the reviewer, before the deploy:**

1. A DNS record for `id.xdev.asia` that points at the cluster's Traefik. The cluster's wildcard DNS and certificate cover `*.dev.xdev.asia` only, as far as is known **[Not verified]**, so `id.xdev.asia` is not covered.
2. A TLS certificate for `id.xdev.asia`, as a Secret in `xdev-id` that the `IngressRoute` names in `tls.secretName`, made by whoever holds the domain's certificates **[Not verified]**: whether the cluster can issue one by itself was not read.

**Keycloak** (`server/deploy/keycloak.yaml`, new, proposed, not part of `server/kustomization.yaml`):

| Resource | What |
| --- | --- |
| Namespace `xdev-id` | |
| Secret `keycloak` | Made by hand, never in git: the password of the bootstrap admin and of the database. |
| PVC `keycloak-db` | `local-path`, 2 Gi. |
| Deployment and Service `keycloak-db` | `postgres:16-alpine`, one replica, `Recreate`, port 5432 inside the cluster only. |
| Deployment `keycloak` | `quay.io/keycloak/keycloak:26.x`, argument `start`, one replica. `KC_DB=postgres`, `KC_DB_URL=jdbc:postgresql://keycloak-db:5432/keycloak`, `KC_HOSTNAME=https://id.xdev.asia`, `KC_HTTP_ENABLED=true` (Traefik ends TLS), `KC_PROXY_HEADERS=xforwarded`, `KC_HEALTH_ENABLED=true`, and the bootstrap admin from the Secret. Readiness on `/health/ready` of the management port 9000. 512 Mi of memory asked, 1.5 Gi at most. **[Not verified]**: the variable names, the port, and a tag the cluster can pull. |
| Service `keycloak` | Port 80 to 8080. |
| IngressRoute `keycloak` | `websecure`, ``Host(`id.xdev.asia`) && (PathPrefix(`/realms/xdev/`) || PathPrefix(`/resources/`))``, `tls.secretName` of step 2. The `master` realm and `/admin` are not routed: the admin console is reached with `kubectl port-forward` **[Not verified]**: Keycloak 26 may need `KC_HOSTNAME_ADMIN` for that. |
| NetworkPolicy `keycloak` | Port 8080 of the `keycloak` pods accepts only Traefik's pods. `KC_PROXY_HEADERS=xforwarded` trusts the `X-Forwarded-*` headers of any caller, so another pod of the cluster must not reach it directly. Port 9000 accepts the kubelet's probes. **[Not verified]**: the namespace and labels of Traefik's pods, and that the cluster's network plugin enforces policies. |
| NetworkPolicy `keycloak-db` | Port 5432 accepts only the `keycloak` pods. |

**Keycloak's own settings**, in the admin console:

- The bootstrap admin is temporary. A permanent admin of the `master` realm, with OTP, replaces it, and the bootstrap admin is deleted.
- Realm `xdev`: user registration off; brute-force detection on; OTP required for every user (the required action **Configure OTP** and a browser flow that asks for it); the email attribute editable by administrators only, in the realm's user profile, since there is no mail server for **Verify email** **[Not verified]**: the exact settings of Keycloak 26.
- Client `xdev-ops`, OpenID Connect. Client authentication on (confidential). Standard flow on; implicit flow, direct access grants and service accounts off. Valid redirect URIs: exactly `https://ops.dev.xdev.asia/auth/callback`. No web origins. Advanced settings: PKCE method `S256`, ID token signature `RS256`. Front-channel and back-channel logout off.
- The client scopes `email` and `profile` as defaults. They give `email`, `email_verified`, `name` and `preferred_username`.
- The client secret, from the client's **Credentials** tab.
- Trial users: one for each role, with **Email verified** on, and one with it off.

**The operations web** (changes to `server/deploy/k8s.yaml`, applied with the rest of `-k server` after the reviewer approves):

- `envFrom` a ConfigMap `xdev-ops-oidc`, `optional: true`, holding `XDEV_OPS_OIDC_ISSUER=https://id.xdev.asia/realms/xdev`, `XDEV_OPS_OIDC_CLIENT_ID=xdev-ops`, `XDEV_OPS_PUBLIC_URL=https://ops.dev.xdev.asia` and `XDEV_OPS_OIDC_CLIENT_SECRET_FILE=/secrets/oidc/client-secret`.
- A volume from the Secret `xdev-ops-oidc`, `optional: true`, mounted read-only at `/secrets/oidc`.
- Both are made by hand in `xdev-ops`. Without them the server runs as today.
- The pod must reach `https://id.xdev.asia` **[Not verified]**. If it cannot, the trial stops there, and the fix is agreed with whoever runs the cluster.
- The host of the `IngressRoute` in git stays `ops.example.com`. How the live deployment got `ops.dev.xdev.asia` was not read here **[Not verified]**; the deploy must keep it.

**What this trial cannot show.** `id.xdev.asia` and `ops.dev.xdev.asia` are one site for browsers (`xdev.asia`), so the callback is a same-site navigation there: the `Strict` session cookie is sent on it, and the `Lax` path of part 3 is not used. A company provider on its own domain would be cross-site. Two ways to check that:

- on one computer: the operations web at `http://localhost:8787` and a Keycloak at `http://127.0.0.1:8080`, which browsers treat as two sites **[Not verified]**. This checks `SameSite`, not the `__Host-` names, which need HTTPS;
- a provider on another registrable domain, with HTTPS.

## Files and symbols to change

| File | Change |
| --- | --- |
| `server/oidc.cjs` (new) | `discover()`, `keys()`, `exchange()`, `health()`, `verifyIdToken(token, { keys, issuer, clientId, nonce, now, skewMs, authAfter })`, `pkce()`, `usernameFrom(claims, taken)`, `safeReturn(value, publicUrl)`, `asciiEmail(value)`; the outbound calls with the limits of part 2. |
| `server/access.cjs` (new) | `Access(dir, { now })`: `add(entry)`, `merge(key, entry)` for the hourly and per-minute entries, the daily caps and the `dropped` entry, `list(filter, may)`, `prune()`, `size()`. |
| `server/ops-server.cjs` | `createOps({ oidc })`; cookie names (`cookieName`, `cookie()`); `/auth/login` and `/auth/callback` in `handle()`; `openSession()` appends its cookie and keeps `via` and `authAt`; `sessionOf()` with the OIDC lifetime; `setupCode` and `POST /api/setup` count accounts that do not wait; `POST /api/login` (part 5, break-glass) and `POST /api/password`; `decide()` (part 6); `createUser()` with `email`, without a password, with `retired` and `reuse`; `resetPassword()`; `admin()` with the waiting list, `link`, `unlink`, `email`, `locks`; deletions add to `retired`; `pushRoute()` refuses a waiting account; `identity()` with `waiting`, `via`, `email` when OIDC is on; `GET /api/access`, `GET /api/offer`; the read entries in `GET /api/document`, `/api/artifact`, `/api/log`, `/api/library`, `/api/value.csv` and `machineLibrary()`; the security entries with `ws`; `options()` and `main()` read the new flags and variables. |
| `server/store.cjs` | `approvals()` sends a stage offer without its draft; `offerShown(user, id)`; `names()`, the usernames of the stored data, for `retired` and `usernameFrom()`. |
| `server/push.cjs` | Kind `security`: an event for every owner, tied to no project, that `pending()` gives to owners and that owners cannot turn off. |
| `server/public/index.html` | The provider's button, the owners' link and form, the waiting section. |
| `server/public/app.js` | `showLogin()` with `breakGlass`, `enter()` for a waiting account, `?signin=`; `openOffer()` with no password field for an OIDC session, the encoded link of part 6, and the draft from `/api/offer`; `openRequest()` reads `offer/`; the view `access` (**Truy cập**); the owner's link item; **Quản trị** with the waiting card, the email, link, unlink, locks, password for owners only, and the confirmation of a retired name; `archive` lists the record. |
| `server/public/sw.js` | Leaves `/auth/` to the network. |
| `server/kustomization.yaml` | `oidc.cjs` and `access.cjs` in the ConfigMap `xdev-ops-server`. |
| `server/deploy/k8s.yaml` | The optional ConfigMap and Secret above. |
| `server/deploy/keycloak.yaml` (new) | The trial's Keycloak above, with its NetworkPolicies; not in the kustomization. |
| `server/README.md` | The options; signing in with the company's provider; the waiting list and locks; passwords and break-glass; the record and who sees it; **What the server keeps** (`access/`, 12 months); **Security**, where "no … audit of who read what" goes; the cluster. |
| `CHANGELOG.md` | Under Unreleased, Added: "**Sign-in with the company's identity provider.** The operations web signs people in through an OpenID Connect provider such as Keycloak (`--oidc-issuer`, `--oidc-client-id`, `--oidc-client-secret-file`, `--public-url`). A first sign-in waits until an Admin adds the person to a workspace; an account an Admin made with the person's email is linked at the first sign-in with that verified email. Only the owners of the server keep a password, for when the provider fails, and every use of it is told to every owner. A merge, a push or a deploy from the web asks for a fresh sign-in at the provider. **Truy cập** shows who read which document, log or artifact, and every sign-in and account change, for a year." |
| Tests | Below. |

`src/observe.ts`, `src/observe-command.ts` and the extension's `package.json` do not change.

## Tests

**A fake provider in `test/ops-server.test.cjs`.** An `http` server on `127.0.0.1` serves `/.well-known/openid-configuration`, `/jwks` and `/token`. It holds an RSA key, an EC key, and one key it does not publish; discovery and the keys can be made to fail. The test sets the claims of the next code. `/token` checks the client's Basic credentials, and that the SHA-256 of `code_verifier` is the challenge that `/auth/login` sent; it answers an ID token signed with the test's clock. There is no `/authorize` page: the test reads the `Location` of `/auth/login`, takes `state`, `nonce` and the challenge from it, and calls `/auth/callback` as the provider's redirect would. The `browser()` helper keeps more than one cookie, and does not follow redirects for these calls (`redirect: 'manual'`). The tests of the `__Host-` names set an `https` public URL and send the matching `Host` with `node:http`.

| Test | Asserts |
| --- | --- |
| The happy path | The redirect holds `response_type=code`, the client id, the redirect URI, the scopes, `state`, `nonce` and `S256`. The transaction cookie is `HttpOnly; SameSite=Lax`. The callback answers 303 to the return path with the session cookie `SameSite=Strict`, and `/api/session` says `via: 'oidc'`. A new person is `waiting`, gets 403 on `/api/state`, `/api/push/key` and `/api/connect/request`, and after a restart is still in no workspace. An Admin adds them; `/api/state` then answers 200. |
| Each refusal | No session, a merged `signin` entry with the reason, and the 303 to `/?signin=`: no transaction cookie (another browser), a wrong `state`, a transaction used twice, one older than 10 minutes, a missing `iss` when discovery advertises it, a wrong `iss`, the provider's `error`, a token endpoint that answers 400, a discovery whose `issuer` differs or whose token endpoint or `jwks_uri` is on another origin, a wrong `nonce`, a signature by the key that is not published, `alg: none`, `HS256`, a header with `crit`, a header whose `jku` or `jwk` names the unpublished key, a key whose `kty` or `alg` does not fit the header, an unknown `kid` (the keys asked for once more), an `aud` of another client, a list `aud` without `azp`, another `iss`, an `exp` two minutes past, an `iat` two minutes ahead, a locked identity, a full waiting list. |
| Callback and the address | Forty refused callbacks from one address leave that address's machine sending (`/api/ingest` 200) and an owner's password sign-in possible. 1,100 transactions from one address: the first ones are dropped, and a sign-in started after them works. |
| Skew and times | An `exp` 30 seconds past and an `iat` 30 seconds ahead are accepted. `authAt` is the earlier of `auth_time` and `iat`. |
| Setup | With OIDC on and no account, a sign-in makes no account (reason `setup`), and setup with the code still works; a waiting account left from an older start does not stop setup. |
| Linking | An account made with an email is linked at the first sign-in with that verified email, and keeps its username, machines and runs. After the provider changed the email, the next sign-in finds it by `sub`. `email_verified: false`, `"true"`, and an email with the Kelvin sign make a waiting account and link nothing. An owner's account with a matching email is not linked. An email of another account, or the verified email of a waiting person, is refused at **Thêm người dùng**. **Là tài khoản…** by an owner moves the identity, deletes the waiting account and ends the sessions of both; by an Admin it is 403; from an account with a workspace, an owner's or a locked one it is refused. **Bỏ liên kết** ends the account's sessions. An owner links their identity from a password session, not from an OIDC session and not without a session. |
| Locks | A locked identity is refused after its account was deleted with its last workspace, after the 90-day prune, and after an Admin added the account with `existing: true` and unlocked it. Only an owner locks and unlocks an identity. |
| Usernames | `Đức.Nguyễn` gives `duc.nguyen`; a `preferred_username` of `linh@corp.vn` gives `linh`; a taken name gets `-2`; a name of one character falls back to the email. A name of a deleted account, or one in the stored data that no account has, is skipped; the new account does not see the old one's projects. An Admin reuses a retired name only with `reuse: true`. |
| Passwords | With OIDC on: a Member's correct password and a wrong one get the same status and the same body, and both count. An owner without an identity signs in with the password. A linked owner's correct password gets the same 401 while discovery and the keys answer; it works while discovery fails, and with `breakGlass`. Each owner password sign-in writes a `signin` entry and a `security` push event for every owner. `password` for a Member in `POST` and `PUT /api/admin/users` is 400; a Member's `POST /api/password` is 403. Linking deletes a Member's hash. `resetPassword()` refuses a Member. |
| Re-check | An OIDC session whose `authAt` is 11 minutes old gets 401 with `reauth` for a merge, and not for a step. `/auth/login?again=1` without a session is refused; with one it sends `prompt=login` and `max_age=0`. A callback with a fresh `auth_time` lets the merge through in the same session. One with an old `auth_time`, or with another `sub`, is refused and recorded, and the session is unchanged. |
| The return path | `//evil.test`, `/%09/evil.test`, `/%0a/evil.test`, `/%0d/evil.test`, `/%20/evil.test`, `/%7f`, `/\evil.test`, `/a\b`, `https://evil.test` and 400 characters give `/`; `/?connect=ABCD-EFGH` and `/?open=offer/<id>&w=<w>`, sent encoded, come back whole. |
| Cookies | With an `https` public URL the cookies are `__Host-xdev_ops` and `__Host-xdev_ops_login` with `Secure; Path=/` and no `Domain`, and a plain `xdev_ops` cookie with a valid session token is ignored. With OIDC off the cookie is `xdev_ops` as today. |
| The secret | Over every test of this file, the log lines hold neither the client secret, nor a code, nor an ID token. |
| The record | Each read of part 8 makes its entry with `user`, `what`, `w`, `p`, `object`, `from` and `t`; three reads of one document, or of one log, within an hour make one entry with `count: 3`; a machine's library syncs within an hour make one. The draft is not in `/api/state`, and `/api/offer` gives it and records it. Entries survive a restart; the prune deletes a month older than 365 days. With OIDC off, reads and password sign-ins are recorded too. |
| Limits of the record | Failed sign-ins from one address within a minute are one entry; none is written while the address is blocked; above the daily cap entries stop and one `dropped` entry with the count follows; an Admin's change of an account is written above the cap. `typed` is kept only when it fits `usernamePattern`. |
| Who sees the record | An Admin sees W's reads and the security entries whose `ws` holds W. An Admin who adds an existing account to W with `existing: true` does not see that account's earlier sign-ins. An owner sees every workspace and the entries without one. A Lead sees the reads of their projects and W's security entries. A Member sees their own reads. A Viewer gets 403. An Admin of another workspace sees none of W's. |
| Off | Without `oidc`, every existing test passes, apart from the draft that the page now reads from `/api/offer`. `/auth/login` answers 404, and `/api/session` says nothing of OIDC. |

**`test/ops-web.test.cjs`** (jsdom): with OIDC on, the sign-in shows the button, and the owners' form behind **Chủ máy chủ**, at once when `breakGlass` is true; the button's address carries `/?connect=<code>` encoded; `?signin=expired` shows its sentence and leaves the address; a waiting account sees only the waiting section; **Truy cập** lists entries as text, a machine's markup included, and a Member has no person filter; an OIDC user's merge dialog has no password field, and after a 401 with `reauth` shows a link whose `return` is encoded; `?open=offer/<id>` opens the dialog; the draft of a stage is shown from `/api/offer`; **Là tài khoản…** and the lock buttons show for an owner and not for an Admin.

**`test/ops-push.test.cjs`**: the service worker does not answer a navigation to `/auth/callback`; a `security` event reaches every owner and no one else, and an owner cannot turn the kind off.

**e2e**: no suite starts the operations server, and none is added. What browsers do across sites is checked by hand.

**The trial with Keycloak**, by hand, after the deploy is approved; each check is written into the pull request with its result:

1. Chrome, Firefox and Safari on a computer sign in with Keycloak, with OTP, and land signed in.
2. A new person waits; an Admin adds them; their page opens by itself within 30 seconds.
3. An existing account whose email was set is linked at the first sign-in and keeps its runs, machines and phones.
4. The user whose email is not verified waits and is not linked.
5. The owner links their identity from a password session. Their password is then refused while Keycloak answers, and works with Keycloak scaled to 0; every owner's phone is told.
6. A merge from the web more than 10 minutes after the sign-in: Keycloak asks for the password and OTP, the dialog comes back, the merge goes through.
7. **Connect Operations Web** in VS Code while signed out: after the sign-in, the page with the code appears.
8. The installed app on Android and on an iPhone signs in, gets a push, and opens at the item.
9. **Truy cập** shows a read with the reader's own address, not Traefik's or the node's.
10. `https://id.xdev.asia/admin/` and `https://id.xdev.asia/realms/master/` answer 404 from Traefik; a pod of another namespace cannot reach port 8080 of Keycloak.
11. The cross-site check on one computer (trial section): the operations web at `localhost` signs in through a Keycloak at `127.0.0.1` in each browser.

## Migration

- **OIDC off.** Signing in works as today. The record starts, **Truy cập** appears, the stage draft is read from `/api/offer`, and an Admin can fill in the email of each account, so that switching on links them.
- **First start of this version.** `retired` is filled with the names of the stored data that no account has. `access/` starts empty: there is no record of what happened before.
- **Switching on** needs a restart, which signs everyone out. With an `https` public URL the cookie names change to `__Host-`, which signs everyone out too.
  - Owners sign in with the password, then link their identity from that session; after that their password is break-glass only.
  - Every other account whose email is set, and verified and ASCII at the provider, is linked at its first sign-in, with its username, machines, runs, phones and decisions.
  - Anyone else waits at their first sign-in, and an owner links them with **Là tài khoản…**, or an Admin adds them as new.
  - Until then, an account that is not linked cannot sign in. **Quản trị** shows who is not linked.
- **Data.** `users.json` gains optional fields and the lists `locks` and `retired`; nothing is converted. Waiting accounts are saved with `spaces: {}`. `store.json` keeps its shape.
- **Machines** keep their tokens and send as before. **Phones** keep their subscriptions.
- **Switching off again.** Linked accounts that are not owners have no password. An owner sets one in **Quản trị**, or runs `reset-password`.
- **An older server** reading this `users.json` ignores the new fields. A waiting account opens nothing there, as an account without a workspace today.
- **The demo** (`server/demo.cjs`) runs without OIDC, as today.

## Acceptance checks

1. `npm test` passes, with the tests above.
2. Without the OIDC options, signing in answers as on `origin/main`: every existing test of `test/ops-server.test.cjs`, `test/ops-web.test.cjs` and `test/ops-push.test.cjs` passes, apart from the stage draft that the page now reads from `/api/offer`.
3. `node server/ops-server.cjs --oidc-issuer https://id.example.test/realms/x` stops with a message that names `--oidc-client-id`.
4. `git grep -n "require(" -- server/*.cjs` shows only `node:` modules and files of `server/`, and `git grep -n "rejectUnauthorized" -- server` shows nothing.
5. `kubectl kustomize server` renders, with `oidc.cjs` and `access.cjs` in `xdev-ops-server`, and the optional ConfigMap and Secret in the Deployment.
6. The eleven checks of the trial, each with its result, in the pull request.

## Later

- A sign-in by code for the installed iPhone app, if the trial shows that it does not come back signed in.
- Ending the session of a person disabled at the provider sooner, with a refresh token.
- A list of extra hosts for providers whose token endpoint or keys are on another host (open question 2).
- Roles from the provider's groups; SCIM.
- The record as CSV; entries signed or sent elsewhere, so that someone who takes over the server cannot rewrite them.
- A password reset that the running server takes without a restart.

## Open questions

1. **Who links by hand.** This revision lets only owners use **Là tài khoản…** and **Bỏ liên kết**; an Admin links by setting an email, under `wholly()`. The wider choice is every Admin, under `wholly()`. Recommended: owners only. Moving an identity onto an account hands that account to the person, and a link made by mistake is undone by an owner anyway.
2. **The token endpoint and the keys on the issuer's origin.** Keycloak fits. Some providers keep them on other hosts (Google's token endpoint is on `oauth2.googleapis.com`) and would be refused. Recommended: accept this for T5, and add a list of allowed hosts only when the company's provider needs one.

## Not verified

- How browsers treat the cookies here: a `Strict` cookie set on the answer to a navigation from another site and then sent on the page's first same-origin fetch; the `Lax` cookie on the callback; `localhost` and `127.0.0.1` as two sites; and the same in the installed app on Android and on an iPhone.
- Keycloak 26: the environment variables, the management port, `KC_HOSTNAME_ADMIN`, an image tag, that `auth_time` is always in the ID token, that `prompt=login` with `max_age=0` asks again, the RFC 9207 `iss` parameter and its discovery field, the settings for PKCE, OTP, brute-force detection and the user profile, and the claims of the `email` and `profile` scopes.
- The cluster and the domain: that the wildcard covers only `*.dev.xdev.asia`; how `id.xdev.asia` gets its DNS record and certificate; that the pod of `xdev-ops` reaches `id.xdev.asia`; the labels of Traefik's pods and that NetworkPolicies are enforced; that `X-Forwarded-For` through Traefik holds the client's address; how the live host of the operations web was set.
- The size figures of part 8.
- That a `reset-password` beside a running server is lost: read from the code, not run.
- No test or build was run for this spec.
