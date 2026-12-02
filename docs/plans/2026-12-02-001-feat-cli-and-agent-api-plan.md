---
title: "feat: cronkick CLI and token API for agents"
type: feat
status: active
date: 2026-12-02
depth: deep
---

# feat: cronkick CLI and token API for agents

## Summary

Add a `cronkick` CLI that a person or their coding agent can use to do everything the web dashboard does. `cronkick login` runs GitHub's device flow and stores a revocable Cronkick API token. Headless runs read `CRONKICK_TOKEN`. Underneath sits a versioned JSON API in the Next app (`/api/v1/...`). It reuses the dashboard's data layer and the same access rules, so the CLI and dashboard can't drift apart. Every command supports `--json` and uses fixed exit codes. An MCP server is deferred: once this API exists, it is a thin wrapper over it.

---

## Problem Frame

Today the only way into Cronkick is the browser. The dashboard authenticates with a signed cookie that lasts one hour (`web/lib/session.ts`). The GitHub token is thrown away at sign-in (`web/app/callback/route.ts`). There are no API tokens and no public API: the worker only serves `/healthz`, `/webhooks`, `/webhooks/dodo` and `/receipts` (`src/web/app.ts`). Agents can't check whether a schedule is healthy, read a workflow's run history, turn Rescue on, or start an upgrade without a person clicking through. Blacksmith's CLI shows what we want: log in once in the browser, then scriptable commands with machine-readable output.

---

## Requirements

- R1. A user can log in from a terminal without pasting secrets: device flow, browser approval, token saved locally.
- R2. Headless use (CI, cloud agents) works with an environment variable and no interactive step.
- R3. A token can see and change exactly what its GitHub user can in the dashboard, and nothing more. If the user loses access to an org on GitHub, the token loses it within about an hour, the same as the cookie session today.
- R4. Tokens can be listed and revoked, from the CLI and from the dashboard.
- R5. Every dashboard read and write has a CLI equivalent (see the parity map in High-Level Technical Design).
- R6. Steps only GitHub or Dodo can perform (installing the app, choosing repos, paying, managing the card) are handed off as a URL. The CLI waits for the result where it can.
- R7. Every command takes `--json`, writes data to stdout and diagnostics to stderr, and exits with a documented code.
- R8. Plan limits and business rules (history ranges per plan, re-run only on paid plans while `RESCUE_RERUN=on`, who may buy) are enforced the same way for the API as for the dashboard.

---

## Scope Boundaries

- No change to how the dashboard's cookie session works.
- No new product capabilities. Schedules are still defined by `# cronkick:` markers in workflow files on GitHub. The CLI reports on them but doesn't edit repos.
- Tokens get the user's full access (confirmed). Narrower tokens are deferred.

### Deferred to Follow-Up Work

- MCP server wrapping `/api/v1` (stdio, run through `npx cronkick mcp`).
- Read-only tokens, or tokens limited to some orgs.
- Live streaming in the CLI (`runs --follow` over the existing SSE route `web/app/dashboard/[installationId]/events/route.ts`).
- A `cronkick migrate` helper that edits workflow files to swap `schedule:` for the marker (today the dashboard only shows the diff from `web/lib/switch.ts`).

---

## Context & Research

### Relevant Code and Patterns

- `web/lib/session.ts`: the session shape `{ userId, login, installs, iat, exp }`, with HMAC and a 1h TTL. This is what the API principal mirrors.
- `web/lib/access.ts` `requireInstallation`: the access rule (an install must be in `installs`). It redirects, so the API needs a non-redirecting twin.
- `web/app/callback/route.ts`: how GitHub tokens turn into user and install lists (`/user`, paged `/user/installations`). The device flow exchange reuses this logic.
- `web/app/dashboard/[installationId]/actions.ts` and `.../settings/actions.ts`: every dashboard write (hide/show suggestion, alert email, checkout, billing portal, rescue mode, per-workflow rescue). The rules live inside the server actions, mixed in with `redirect`/`revalidatePath`.
- `web/lib/data.ts`: all dashboard reads (`installationsFor`, `overview`, `activity`, `exceptions`, `workflowHistory`, `rangeStats`, `dailyCells`, `rescueRuns`, `rescueSummary`, `stuckRuns`, `rescueWorkflows`, `agentWorkflows`, `billingOf`, `rangesFor`).
- `web/lib/format.ts` `installUrl`, `manageReposUrl`; `web/lib/billing.ts` `checkoutUrl`, `portalUrl`.
- `web/lib/posthog-server.ts` `captureServerEvent`, `distinctIdFor`.
- `src/db.ts` `migrate`: numbered raw `.sql` files in `migrations/` (latest `012_rescue.sql`). There's no Prisma here.
- Tests: vitest with a real Postgres per file (`test/helpers.ts` `freshDb`, `seed`). `test/billing-web.test.ts` shows how `web/lib` is tested with stubbed env and fetch.
- `web/AGENTS.md`: this Next version differs from common knowledge. Read `node_modules/next/dist/docs/` for route handlers before writing them.
- Deploy: the web runs as `next start web` (`deploy/cronkick-web.service`), separate from the worker. The GitHub App has "Expire user authorization tokens" on (`deploy/README.md`), so user tokens last 8h, with refresh tokens.

### Institutional Learnings

- No `docs/solutions/` in this repo.
- Memory: shipping means pushing to main, and CI deploys.

### External References

- None fetched. GitHub's device flow (`POST github.com/login/device/code`, then poll `github.com/login/oauth/access_token` with `grant_type=urn:ietf:params:oauth:grant-type:device_code`) needs only the client id. It must be switched on in the GitHub App settings ("Enable Device Flow"). Refresh tokens are single-use and rotate on each refresh.

---

## Key Technical Decisions

- **The API lives in the Next app under `web/app/api/v1/`, not in the Hono worker.** The data layer, the access rules and the write logic are all in `web/lib`. The worker shouldn't import Next code, and the dashboard is already the process that answers users.
- **One principal for cookie and bearer.** A new resolver returns the same `{ userId, login, installs }` shape from either the session cookie or `Authorization: Bearer ck_...`. Every API route checks access through it, the same way `requireInstallation` does, so the access rule exists once.
- **Write rules move out of the server actions into `web/lib/commands.ts`.** Server actions keep their `redirect`/`revalidatePath` wrapping and call the shared function. API routes call the same function. This is what prevents drift (R8).
- **Token = random `ck_` + 32 bytes base64url, stored only as a SHA-256 hash**, with a short visible prefix for listing. A hash lookup is constant-time enough at 256 bits of entropy. A raw token is never logged.
- **The server keeps the GitHub refresh token, encrypted (AES-256-GCM, new `TOKEN_ENC_KEY`), to re-check installs hourly.** This is how R3 holds for long-lived tokens without storing a live GitHub access token. When the cached install list is older than 1h, the next request refreshes it under a row lock (`SELECT ... FOR UPDATE`). GitHub rotates refresh tokens, so two parallel refreshes would otherwise invalidate each other. A dead refresh token (unused for about 6 months, or revoked on GitHub) marks the token `reauth`, and the API answers 401 with code `reauth`. A GitHub outage answers 503 `github_unavailable` instead of serving a stale list. Failing closed keeps the one-hour promise.
- **Device flow runs in the CLI. Cronkick only does the exchange.** The CLI gets GitHub tokens with the public client id. It posts them once to `POST /api/v1/auth/github`, which verifies them with GitHub (`/user`, `/user/installations`), stores the encrypted refresh token, and returns a new Cronkick token. The client secret never leaves the server.
- **More tokens come from an existing token.** `cronkick token create --name ci` mints a sibling token tied to the same GitHub grant, for CI. The dashboard card only lists and revokes. Tokens can't be created from the dashboard, because the web sign-in throws its GitHub token away and so has no grant to tie a new token to.
- **Hand-offs (R6) are URLs plus polling, never browser automation.** `install` and `repos` return the GitHub URL, open it unless `--no-open` is set, and `--wait` polls `GET /api/v1/installations?refresh=1` until a new install id appears. `upgrade` and `billing` return the Dodo checkout and portal URL.
- **The CLI is a zero-dependency Node 22 package in `cli/`**, published to npm as `cronkick` (the root package stays private). It uses `fetch` and `node:util` `parseArgs`. Config lives in `~/.config/cronkick/config.json` with mode 0600. `CRONKICK_TOKEN` and `CRONKICK_URL` override it.
- **Errors use one JSON envelope.** Success: `{ "data": ... }`. Failure: `{ "error": { "code", "message", "url"? } }`. The CLI maps codes to exit codes (table below).
- **Analytics tag the source.** API writes call `captureServerEvent` with `source: 'cli'`, so dashboard and CLI usage can be told apart.

---

## High-Level Technical Design

### Login and token check

```mermaid
sequenceDiagram
  participant CLI as cronkick CLI
  participant GH as GitHub
  participant API as Cronkick /api/v1
  participant DB as Postgres
  CLI->>GH: device/code (client_id)
  GH-->>CLI: user_code, verification_uri
  Note over CLI: prints code, opens browser
  CLI->>GH: poll access_token (device_code)
  GH-->>CLI: access + refresh token
  CLI->>API: POST auth/github {access, refresh, name}
  API->>GH: /user, /user/installations
  API->>DB: insert api_tokens (hash, enc refresh, installs)
  API-->>CLI: ck_... (shown once)
  Note over CLI,API: later requests
  CLI->>API: Bearer ck_...
  API->>DB: lookup by hash
  alt installs checked > 1h ago
    API->>DB: lock row
    API->>GH: refresh grant, /user/installations
    API->>DB: save rotated refresh token + installs
  end
  API-->>CLI: data, or 401 reauth / 503 github_unavailable
```

### Token states

```mermaid
stateDiagram-v2
  [*] --> active: login / token create
  active --> active: hourly install refresh ok
  active --> reauth: GitHub refresh rejected
  active --> revoked: logout / token revoke / dashboard revoke
  reauth --> revoked: user revokes
  revoked --> [*]
```

### Parity map (dashboard → API → CLI)

| Dashboard | API | CLI |
|---|---|---|
| Sign in | `POST /auth/github`, `GET /me` | `login`, `whoami`, `logout` |
| Account list (`/dashboard`) | `GET /installations[?refresh=1]` | `orgs` |
| Install on another account | returns `installUrl()` | `install [--wait]` |
| Choose repos on GitHub | returns `manageReposUrl()` | `repos manage <org>` |
| Overview (next kick, health, repos, workflows) | `GET /installations/:id/overview` | `status [<org>]` |
| Needs attention | `GET /installations/:id/exceptions` | `status --attention` |
| Recent activity | `GET /installations/:id/activity` | `runs <org>` |
| Workflow page: history, filters, paging | `GET /installations/:id/workflows/:wid/runs?filter&before&after&day` | `runs <org> <workflow> [--filter late] [--before ts]` |
| Workflow page: range stats, daily cells, next runs, flags, switch diff | `GET /installations/:id/workflows/:wid` | `workflow <org> <workflow>` |
| Keep on GitHub / Show again | `POST .../workflows/:wid/visibility` | `workflow hide\|show` |
| Rescue page | `GET /installations/:id/rescue` | `rescue <org> [--all]` |
| Rescue mode | `PUT /installations/:id/rescue/mode` | `rescue mode off\|shadow\|rerun` |
| Per-workflow re-runs | `PUT .../workflows/:wid/rescue` | `rescue enable\|disable <workflow>` |
| Recipes page | `GET /installations/:id/recipes` | `recipes <org>` |
| Alert email | `PUT /installations/:id/alert-email` | `settings alert-email <email>` |
| Plan, billing status | `GET /installations/:id/billing` | `billing <org>` |
| Upgrade | `POST /installations/:id/checkout {interval}` | `upgrade <org> [--yearly]` |
| Manage billing | `POST /installations/:id/portal` | `billing portal <org>` |
| (new) Token management | `GET /tokens`, `POST /tokens`, `DELETE /tokens/:id` | `token list\|create\|revoke` |

`<org>` takes an install id or the account login. `<workflow>` takes an id, or `repo/path` and name, matched within that install.

### Exit codes

| Code | Meaning | API source |
|---|---|---|
| 0 | ok | 2xx |
| 1 | unexpected error | other |
| 2 | bad usage | CLI-side |
| 3 | not logged in / token revoked / reauth | 401 |
| 4 | not found or no access | 403, 404 |
| 5 | blocked by plan or rule (e.g. re-run on Free) | 409 `plan_required`, `not_allowed` |
| 6 | Cronkick or GitHub unavailable, retry | 5xx, network |

---

## Output Structure

```text
cli/
  package.json          # name "cronkick", bin "cronkick", engines node >=22
  bin/cronkick.js
  src/
    main.ts             # arg parsing, command table, exit codes
    client.ts           # fetch wrapper, envelope, error → exit code
    config.ts           # ~/.config/cronkick, env overrides
    login.ts            # GitHub device flow
    commands/*.ts
    output.ts           # --json vs human tables
web/app/api/v1/...      # route handlers per parity map
web/lib/api.ts          # principal, JSON envelope, error mapping
web/lib/tokens.ts       # mint, hash, lookup, refresh, revoke, encrypt
web/lib/commands.ts     # shared write rules
migrations/013_api_tokens.sql
```

---

## Implementation Units

### U1. Token storage and lifecycle

**Goal:** Persist API tokens and the encrypted GitHub grant, and keep each token's install list fresh within an hour.

**Requirements:** R1, R2, R3, R4

**Dependencies:** none

**Files:**
- Create: `migrations/013_api_tokens.sql`
- Create: `web/lib/tokens.ts`
- Test: `test/tokens.test.ts`

**Approach:**
- `api_grants`: id, user_id, login, gh_refresh_enc, installs int[], installs_checked_at, state (`active`/`reauth`). One per GitHub login, so a rotated refresh token is stored once.
- `api_tokens`: id, grant_id, token_hash (unique), prefix, name, created_at, last_used_at, revoked_at. Sibling tokens (`token create`) share their grant.
- `mint`, `lookup(rawToken)` (hash, then load token and grant), `revoke`, `refreshIfStale(grant)` under `FOR UPDATE`, `encrypt`/`decrypt` with `TOKEN_ENC_KEY` (fail at startup if it's missing while tokens exist).
- `last_used_at` is updated at most once a minute, to avoid a write on every call.

**Patterns to follow:** `web/lib/session.ts` (crypto, comments on what is never stored), `migrations/012_rescue.sql` style.

**Test scenarios:**
- Happy path: mint returns a `ck_` token. The DB holds only its hash and prefix. Lookup of the raw token returns user and installs.
- Edge: lookup of an unknown, malformed or revoked token returns null, with no throw.
- Happy path: grant checked 2h ago, GitHub stub returns a new refresh token and installs `[1,3]`. The grant now stores the rotated encrypted token and `[1,3]`.
- Error: GitHub refresh answers `bad_refresh_token`. The grant and its tokens become `reauth`.
- Error: GitHub refresh times out. The result is `github_unavailable`, and the stored grant is unchanged.
- Integration: two concurrent `refreshIfStale` calls on one stale grant cause exactly one GitHub refresh call. The second sees the fresh row.
- Edge: encrypt/decrypt round-trips, and decrypting with a wrong key throws.

**Verification:** Tokens survive restarts, no raw token or GitHub token is readable in the DB, and stale grants refresh once.

### U2. API principal and response envelope

**Goal:** One way for API routes to authenticate (bearer or cookie), check install access, and answer with the JSON envelope.

**Requirements:** R3, R7

**Dependencies:** U1

**Files:**
- Create: `web/lib/api.ts`
- Modify: `web/lib/access.ts` (share the "is this install in the list" check)
- Test: `test/api.test.ts`

**Approach:**
- `principal(req)`: bearer token through `tokens.lookup` and `refreshIfStale`, otherwise the cookie session. Returns `{ userId, login, installs, via: 'token' | 'session', tokenId? }`.
- `requireInstall(principal, id)` throws a typed API error (404 for an install not in the list, so ids aren't confirmed to outsiders).
- `route(handler)` wraps handlers: catches typed errors → `{ error: { code, message } }` with status, unexpected errors → 500 and Sentry, never echoing the token.
- Bearer requests ignore cookies. Cookie requests to write routes need a same-origin check, so the API doesn't open a CSRF hole that server actions didn't have.

**Patterns to follow:** `web/app/dashboard/[installationId]/events/route.ts` (session check in a route handler).

**Test scenarios:**
- Happy path: valid bearer for install 1 → principal with installs `[1]`. `requireInstall(1)` passes.
- Error: missing or garbage `Authorization` with no cookie → 401 `unauthenticated`.
- Error: token in `reauth` → 401 `reauth`, with a message telling the user to run `cronkick login`.
- Error: install 2 not in the list → 404 `not_found`.
- Error: a cookie-authenticated POST with a foreign `Origin` → 403.
- Edge: an unexpected throw in a handler → 500 envelope with no stack trace or token in the body.

**Verification:** Every later route needs only `route` + `principal` + `requireInstall` for auth.

### U3. Shared write commands

**Goal:** Move the rules out of the server actions so the dashboard and the API enforce them identically.

**Requirements:** R5, R8

**Dependencies:** none (can land before U1)

**Files:**
- Create: `web/lib/commands.ts`
- Modify: `web/app/dashboard/[installationId]/actions.ts`
- Modify: `web/app/dashboard/[installationId]/settings/actions.ts`
- Test: `test/commands.test.ts`

**Execution note:** Add characterization tests for today's server action rules before moving them.

**Approach:**
- Functions that return a result rather than redirecting: `setVisibility`, `setAlertEmail` (with the existing email regex), `setRescueModeChecked` (paid + `RESCUE_RERUN` for `rerun`), `setWorkflowRescueChecked`, `startCheckout` (returns URL or `not_allowed`), `billingPortal` (returns URL or `no_customer`). Each takes `(db, installId, args, actor)` and fires the same PostHog event, plus `source`.
- Server actions become thin: auth → command → redirect/revalidate as before. Dashboard behavior is unchanged.

**Patterns to follow:** `web/lib/data.ts` function style (db first, plain values out).

**Test scenarios:**
- `setAlertEmail` rejects `not-an-email` with `invalid_email` and stores nothing. It accepts and stores `a@b.co`.
- `setRescueModeChecked('rerun')` on a Free install → `plan_required`. On Pro with `RESCUE_RERUN` unset → `not_allowed`. On Pro with it `on` → stored.
- An unknown mode → `bad_request`.
- `setWorkflowRescueChecked(on)` for a workflow of another install → `not_found`. Turning it off works on Free.
- `startCheckout` on an install with an active subscription → `not_allowed`. On Free it returns the Dodo URL (fetch stubbed as in `test/billing-web.test.ts`).
- `billingPortal` with no customer → `no_customer`.
- Integration: the existing server action, given the same input, produces the same DB change as before the refactor.

**Verification:** Dashboard actions behave exactly as before, and the rules live only in `web/lib/commands.ts`.

### U4. Auth and token endpoints

**Goal:** Exchange device flow GitHub tokens for a Cronkick token, and manage tokens.

**Requirements:** R1, R2, R4

**Dependencies:** U1, U2

**Files:**
- Create: `web/app/api/v1/auth/github/route.ts`
- Create: `web/app/api/v1/me/route.ts`
- Create: `web/app/api/v1/tokens/route.ts`
- Create: `web/app/api/v1/tokens/[tokenId]/route.ts`
- Test: `test/api-auth.test.ts`

**Approach:**
- `POST auth/github {access_token, refresh_token, name}`: verify with GitHub `/user` and paged `/user/installations` (extract the helper from `web/app/callback/route.ts` and reuse it). Create or replace the grant for that user and client, then mint a token. The response holds the raw token once.
- `GET me`: login, user id, token name, install count.
- `GET tokens`: this user's tokens, by prefix, name, created and last used, never the hash. `POST tokens {name}`: a sibling on the caller's grant (bearer only). `DELETE tokens/:id`: only the user's own tokens. `DELETE tokens/current` is what logout uses.

**Test scenarios:**
- Happy path: a stubbed GitHub user 42 with installs `[1]` → 201 with a `ck_` token. `GET me` with it → login, installs 1.
- Error: GitHub `/user` answers 401 (bad access token) → 401 `github_rejected`, and no token row exists.
- Edge: the same user logs in twice → two tokens and one grant, holding the latest refresh token.
- Error: `DELETE tokens/:id` for another user's token → 404, and that token still works.
- Happy path: after `DELETE tokens/current`, the same token gets 401.
- Error: `POST tokens` with a cookie session → 400 `needs_cli_login` (no grant to tie it to).

**Verification:** A full device flow login against a stubbed GitHub yields a working token, and revocation takes effect on the next request.

### U5. Parity API routes

**Goal:** Every read and write in the parity map, as JSON.

**Requirements:** R5, R6, R8

**Dependencies:** U2, U3

**Files:**
- Create: `web/app/api/v1/installations/route.ts` and `web/app/api/v1/installations/[installationId]/**/route.ts`, one per parity row
- Create: `web/lib/resolve.ts` (install by id or login, workflow by id or name within an install)
- Test: `test/api-routes.test.ts`

**Approach:**
- Reads call the same `web/lib/data.ts` functions as the pages, with the same arguments (`now`, plan-based `rangesFor`). Shape the JSON from those return types. Times are ISO strings, and durations are milliseconds plus a human string.
- `GET installations?refresh=1` forces `refreshIfStale` regardless of age (rate-limited to once per 30s per grant), so `install --wait` can see new installs.
- Install and repo hand-offs come back as `{ url }` objects inside the relevant responses.
- Workflow routes check that the workflow belongs to the install before any read or write.
- Read `node_modules/next/dist/docs/` for route handler conventions in this Next version first.

**Patterns to follow:** The page files listed in Context, for which data call feeds which view.

**Test scenarios:**
- Happy path: the overview for a seeded install has the same repo, workflow and health values that `overview()` returns.
- Plan limit: a workflow `range=30d` on Free → 409 `plan_required`. On Pro → stats.
- Error: workflow 100 requested under install 2 → 404, even when the caller can see both installs.
- Happy path: `runs` paging with `before` returns older rows and a `next` cursor. A malformed cursor is ignored, as on the page.
- Resolve: `orgs/acme` resolves to id 1. An ambiguous workflow name → 409 `ambiguous`, with candidates.
- Writes: `PUT rescue/mode rerun` on Free → 409 `plan_required` (proves U3 wiring).
- Integration: `GET installations?refresh=1` twice within 30s → one GitHub call.

**Verification:** Each parity row has a route returning data that matches what the dashboard shows for the same install.

### U6. Token management in the dashboard

**Goal:** Users can see and revoke CLI tokens in the browser.

**Requirements:** R4

**Dependencies:** U1

**Files:**
- Create: `web/app/dashboard/tokens/page.tsx` (account-level, not per-install)
- Modify: `web/app/dashboard/page.tsx` (link to it)
- Modify: `web/components/DashNav.tsx` or the account menu, whichever holds account links
- Test: `test/tokens.test.ts` (revoke by session user)

**Approach:** Lists tokens by prefix, name, created and last used, with a revoke button (server action → `tokens.revoke`, own tokens only). An empty state points to `npx cronkick login`. Use the existing house components.

**Test scenarios:**
- Revoking your own token makes it fail the next API call.
- Revoking another user's token id does nothing.

**Verification:** A token created by the CLI appears on the page, and revoking it there logs the CLI out.

### U7. The CLI

**Goal:** `cronkick` with login, the parity commands, `--json` and exit codes.

**Requirements:** R1, R2, R5, R6, R7

**Dependencies:** U4, U5 (needs the API contract, not a deploy, to build against a local server)

**Files:**
- Create: `cli/package.json`, `cli/bin/cronkick.js`, `cli/src/*.ts`, `cli/src/commands/*.ts`
- Create: `cli/README.md`
- Test: `test/cli.test.ts` (runs commands against a stub HTTP server)

**Approach:**
- Command table drives parsing and help. Global flags: `--json`, `--url`, `--no-open`, `--org`.
- Human output uses compact tables. `--json` prints exactly the API `data`. Errors go to stderr, and in `--json` mode the error envelope goes to stdout too, so agents can parse failures.
- `login`: device flow against GitHub with the client id from `GET /api/v1/meta` (so the CLI never hard-codes it), then `auth/github`, then save the token. `--with-token` reads a token from stdin for CI.
- `install --wait` and `upgrade --wait` poll with a timeout (default 10 min) and print the new install or the new plan.
- Ship as TypeScript built to JS, or as plain JS. Pick whichever avoids a build step for `npx` (an execution-time decision, below).

**Test scenarios:**
- `status --json` against the stub prints valid JSON equal to the stub's `data`, exit 0.
- A stub 401 `reauth` → exit 3, stderr says to run `cronkick login`.
- A stub 409 `plan_required` → exit 5, and the message includes the upgrade hint.
- Network refused → exit 6.
- `CRONKICK_TOKEN` set → used over the config file. No token at all → exit 3 without a network call.
- Config file is written with mode 0600.
- `login` against a stub device flow (pending, pending, success) saves the token, and `slow_down` increases the poll interval.
- Unknown command or missing argument → exit 2 with usage.

**Verification:** From a clean machine, `npx cronkick login` then `cronkick status --json` works against staging.

### U8. Docs for people and agents

**Goal:** A page that tells users, and their agents, how to use the CLI.

**Requirements:** R7

**Dependencies:** U7

**Files:**
- Create: `web/app/docs/cli/page.tsx`
- Modify: `web/lib/docs.ts` (nav entry)
- Modify: `web/app/docs/recipes/page.tsx` (mention `CRONKICK_TOKEN` for agent recipes, if relevant)

**Approach:** Install, login, headless token, the command list from the parity map, the exit code table, and a short "for agents" block (always pass `--json`, check the exit code, hand-offs return URLs).

**Test expectation:** none, it's a static docs page.

**Verification:** The page renders in docs nav, and every command and exit code it documents exists.

---

## System-Wide Impact

- **Interaction graph:** The settings server actions change shape (U3) but not behavior. The callback route's GitHub helper is shared with U4.
- **Error propagation:** GitHub outages now surface to CLI users as exit 6, where before only the dashboard login failed.
- **State lifecycle risks:** Refresh token rotation races (handled by the row lock). The grant is replaced on re-login.
- **API surface parity:** Any new dashboard action from now on also needs an `/api/v1` route and a CLI command. Add a line to `web/AGENTS.md` or the root docs saying so.
- **Unchanged invariants:** The cookie session format and TTL, `requireInstallation` redirects, the webhooks and `/receipts`.

---

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| Device flow is off in the GitHub App settings | Owner action before launch: enable "Device Flow" on the app (you, in GitHub App settings). The CLI shows a clear error if GitHub answers `device_flow_disabled`. |
| A leaked `ck_` token gives full account access | Hash-only storage, revocation from CLI and dashboard, `last_used_at` visible. Narrower tokens are deferred. Tokens never appear in logs or analytics. |
| `TOKEN_ENC_KEY` lost or rotated | All grants become undecryptable and every token answers `reauth`. Document the key in `deploy/README.md` alongside `SESSION_SECRET`. |
| npm name `cronkick` taken | Check before U7. If taken, publish under a scope (`@cronkick/cli`) with bin `cronkick`. |
| API reads diverge from pages over time | The API calls the same `web/lib/data.ts` functions. The parity rule goes into the agent docs. |
| GitHub rate limits on hourly refresh | One refresh per grant per hour, not per token. `refresh=1` is rate-limited per grant. |

---

## Open Questions

### Resolved During Planning

- Where the API lives: in the Next app, `web/app/api/v1`.
- Token power: the user's full access (confirmed).
- MCP: deferred, as a wrapper over the same API.
- Creating tokens in the dashboard: no, only through the CLI (no GitHub grant on the web side).

### Deferred to Implementation

- Whether the CLI is plain JS or compiled TS (whichever keeps `npx cronkick` fast with no build-on-install).
- Exact JSON field names per route. Follow the `web/lib/data.ts` return types.
- Whether the Next route handler version needs `export const dynamic = 'force-dynamic'`, as the dashboard pages use. Check the Next docs in `node_modules`.

---

## Documentation / Operational Notes

- New env `TOKEN_ENC_KEY` (32 random bytes, base64) on the web service. Add it to `deploy/README.md`.
- GitHub App setting: enable Device Flow.
- Publishing the CLI to npm is a separate, outward-facing step that needs your approval.
