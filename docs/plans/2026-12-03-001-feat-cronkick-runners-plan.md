---
title: "feat: Cronkick Runners — fast hosted GitHub Actions runners for any account"
type: feat
status: active
date: 2026-12-03
origin: docs/brainstorms/2026-12-03-cronkick-runners-requirements.md
---

# feat: Cronkick Runners

## Summary

A developer changes `runs-on:` to `cronkick-4vcpu` and the job runs on a fresh 4 vCPU DigitalOcean droplet, taken from a pool of droplets that are already booted, with a cache server on the same private network. Cronkick hears the job through a new `workflow_job` webhook, registers a one-job runner for that repo, bills minutes after 1,000 free a month through a Dodo usage meter, and destroys the droplet when the job ends. Everything lives in the existing worker, app, dashboard, CLI and `/api/v1`.

---

## Problem Frame

Personal GitHub accounts with private repos get one Linux runner (2 CPU, 8 GB). GitHub's larger runners and Blacksmith are both org-only. Cronkick Runners fills that gap (see origin: `docs/brainstorms/2026-12-03-cronkick-runners-requirements.md`).

---

## Requirements

Carried from the origin doc, unchanged in intent:

- R1. Switching a job needs only a `runs-on:` change (see the cache decision below for the one exception).
- R2. Personal-account repos work the same as org repos.
- R3. Each job runs on a fresh machine, destroyed when it ends.
- R4. Public, private and fork pull request jobs are supported.
- R5. 4 vCPU per job.
- R6. Dependency and Docker layer caches persist between runs of the same repo.
- R7. $0.006 per minute through Cronkick's billing.
- R8. 1,000 free minutes a month, no card.
- R9. Dashboard and CLI show minutes used, minutes left and cost.
- R10. Free accounts have a concurrency cap.
- R11. Free jobs stop at a time limit.
- R12. Mining-like jobs are stopped and the account suspended from Runners.
- R13. Same GitHub App, with extra access.
- R14. Declining the extra access keeps every current Cronkick feature.
- R15. Dashboard, CLI and `/api/v1` parity (`web/AGENTS.md`).

Origin actors (developer, Cronkick, GitHub, abuser), flows (first fast job, free minutes run out) and acceptance examples AE1–AE4 are honored in the units below.

---

## Key Technical Decisions

- **DigitalOcean, not AWS or Lambda.** Same account and region as Cronkick, so nothing crosses clouds. Droplets bill per second with a 60-second minimum since January 2026, which makes one droplet per job affordable. Lambda can't run Docker and stops at 15 minutes; Fargate can't run Docker inside the job. Nothing in the design is DigitalOcean-specific beyond one client module, so Runners can move with Cronkick in February 2027 (`deploy/README.md` section 8).
- **A pool of pre-booted droplets, one job each.** Boot time is hidden by keeping a few droplets ready. A job takes one, and it is destroyed afterwards. No microVMs: DigitalOcean does not officially support nested virtualization.
- **The droplet pulls its work.** A small agent on each droplet asks the worker for its job with a per-droplet secret given at create time. The worker never SSHes into droplets, and droplets never hold Cronkick credentials.
- **One-job (JIT) runners registered per repo.** The worker calls GitHub's repo-level `generate-jitconfig` with the `cronkick-4vcpu` label. This works for personal accounts. A JIT runner can take any queued job in that repo with the label, not only the one that triggered it, so billing follows the `workflow_job` completed event for the runner name we created, not the triggering job.
- **App gains Administration: read and write, plus the `workflow_job` event.** The closest evidence (GitHub's ARC docs) says repo-level runner registration needs it, and personal accounts have no org level to use instead. U1 confirms it. Installs that don't accept keep everything else (R14); `upsertInstallation` already records permissions this way for Checks.
- **Runners live in the existing worker.** New loops sit next to dispatch and maintenance in `src/main.ts`, and job claims use `FOR UPDATE SKIP LOCKED` like the dispatcher, so both servers can run them safely.
- **Billing: free minutes counted by Cronkick, paid minutes through a Dodo usage meter.** A separate Dodo "Runner minutes" usage-based product, $0.006 per minute, independent of Pro/Team. Before an account subscribes, Cronkick counts calendar-month free minutes itself (Dodo's free threshold only applies to subscribers). Minutes round up per job, like GitHub.
- **Cache: transparent where we can, one action swap where we can't.** Docker pulls go through a pull-through registry mirror on the cache server, and the droplet image ships common toolchains, both with no workflow change. Dependency caching uses a drop-in `cronkick/cache` action instead of `actions/cache`. The fully transparent route means intercepting GitHub's own cache service, which is a workaround we won't ship without GitHub's say. This is the one exception to R1; the docs say so plainly.
- **Isolation by network, not trust.** Runner droplets sit in their own VPC with a firewall that allows no inbound traffic. They reach the cache server privately and Cronkick only over public HTTPS. The managed Postgres trusted sources stay limited to the app droplets.
- **Guardrails start simple.** Free: 2 jobs at once, 60-minute limit. Paid: 20 at once, 6-hour limit (GitHub-hosted's limit). Mining: the agent reports sustained full CPU plus connections to known mining-pool ports or hosts; the worker stops the job and suspends Runners for that account. Values live in `src/plans.ts`-style constants and get tuned later.

---

## High-Level Technical Design

### Job flow

```mermaid
sequenceDiagram
  participant GH as GitHub
  participant W as Cronkick worker
  participant DB as Postgres
  participant DO as DigitalOcean API
  participant D as Pool droplet (agent)
  GH->>W: workflow_job queued (label cronkick-4vcpu)
  W->>DB: insert runner_job (unique on GitHub job id)
  W->>DB: claim job (SKIP LOCKED), check access, minutes, cap
  W->>GH: generate-jitconfig for repo
  W->>DB: assign a ready droplet, store jitconfig
  D->>W: ask for work (droplet secret)
  W-->>D: jitconfig
  D->>GH: run the job (one-job runner)
  GH->>W: workflow_job in_progress / completed (runner name)
  W->>DB: record minutes, charge free or meter
  W->>DO: destroy droplet
  W->>DO: create replacement (pool top-up)
```

### Runner job states

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> waiting: cap reached / no minutes / no access
  waiting --> queued: slot frees / card added
  queued --> assigned: droplet + jitconfig
  assigned --> running: workflow_job in_progress
  assigned --> failed_start: droplet never asked for work
  running --> completed
  running --> stopped_limit: time limit
  running --> stopped_abuse: mining rule
  queued --> cancelled
  waiting --> cancelled
  completed --> [*]
  stopped_limit --> [*]
  stopped_abuse --> [*]
  failed_start --> [*]
  cancelled --> [*]
```

### Droplet lifecycle

`creating → ready → assigned → busy → destroying`. A reaper destroys any droplet tagged `cronkick-runner` that is not in the database, has been ready too long, or is busy past its job's limit, so a crash never leaves paid droplets running.

---

## Output Structure

```text
src/runners/
  do.ts          DigitalOcean client (create, destroy, list by tag)
  intake.ts      workflow_job webhook handling
  assign.ts      claim queued jobs, guardrail checks, JIT registration
  pool.ts        top-up and reaper
  agent-api.ts   routes the droplet agent calls
  usage.ts       minutes, free allowance, Dodo meter events
  guard.ts       limits and the mining rule
runner-image/
  build.sh       builds the droplet snapshot (runner, Docker, toolchains, agent)
  agent.mjs      asks for work, runs the runner, reports, exits
cache/           cache server setup (registry mirror + cache API for cronkick/cache)
actions/cache/   the cronkick/cache action
migrations/014_runners.sql
```

---

## Spike results (U1, 2026-12-03)

Measured on the Cronkick DigitalOcean account.

| What | Result | How |
|---|---|---|
| 4 vCPU price | `c-4` (dedicated, 8 GB) $0.125/h = $0.0021/min, 65% margin at $0.006. `s-4vcpu-8gb` (shared) $0.0012/min. | `doctl compute size list` |
| Region | `c-4` is not sold in nyc3 (where Cronkick runs). Runners use nyc1. | `doctl` 422 "Size is not available in this region" |
| Boot time | Stock Ubuntu 24.04: 61 s and 69 s. Our runner snapshot: 49 s and 53 s from create call to user data running; the agent was then polling. | Timed with a user-data HTTP server |
| Runner image | Snapshot `257643514` (4 GB, nyc1) built by `runner-image/build.sh`. Checked on a droplet: agent active, Docker 29, Node 22, Python 3.12, runner files, passwordless sudo, zstd, cache credentials file mode 600. Heartbeat CPU reads 0 idle and 100 under load. | SSH into a droplet booted from it |
| Droplet limit | 15 per account, 5 used by other droplets: 10 left. A raise is needed before paid concurrency of 20. | `doctl account get` |
| Pool idle cost | About $90/month per waiting `c-4`. Start with a pool of 1. | Price × 730 h |
| Database reach | The managed database trusts only the `cronkick` tag; runner droplets are tagged `cronkick-runner`. | `doctl databases firewalls list` |
| Permission | **Not yet confirmed.** Needs a test GitHub App with Administration: write on a throwaway repo. | Pending |
| Build speed vs `ubuntu-latest` | **Not yet measured.** Needs the permission check first. | Pending |

Decision: costs pass. Proceed, with the permission check before turning Runners on.

---

## Implementation Units

### Phase 0 — Prove the numbers

### U1. Feasibility spike

**Goal:** Confirm the facts the design stands on before building on them.
**Requirements:** R5, R7, R13.
**Dependencies:** none.
**Files:** `docs/plans/2026-12-03-001-feat-cronkick-runners-plan.md` (record results in a "Spike results" section).
**Approach:** With a separate test GitHub App on a personal test account:
- Call repo-level `generate-jitconfig` and record the exact permission GitHub requires.
- Time a droplet from a snapshot to "agent asked for work".
- Price 4 vCPU options (general purpose vs CPU-optimized) per minute, plus expected pool idle cost.
- Check the account's droplet limit and DigitalOcean API rate limits, and ask for a higher limit if needed.
- Run one real Node build and one Docker build and compare to `ubuntu-latest` on the same repo.

**Test expectation:** none — measurements, not code.
**Verification:** Cost per 4 vCPU minute, including idle pool, is well under $0.006. The permission is known. If either fails, stop and come back to the user before U2.

### Phase 1 — Run a job

### U2. Schema

**Goal:** Tables for runner jobs, droplets, usage and runner access.
**Requirements:** R3, R8, R9, R13, R14.
**Dependencies:** U1.
**Files:** `migrations/014_runners.sql`, `test/runners-db.test.ts`.
**Approach:** Plain SQL migration in the existing numbered style.
- `runner_jobs`: GitHub job id (unique), installation, repo, run id, state, timestamps, runner name, droplet.
- `runner_droplets`: DigitalOcean id, state, secret hash, job, created/ready times.
- `runner_usage`: one row per finished job with billed minutes, whether free or metered, and the Dodo event id.
- On `installations`: runner access (from the Administration permission), runner suspension, runner subscription id and status.

**Test scenarios:**
- Inserting the same GitHub job id twice keeps one row.
- A droplet secret is stored only as a hash.

**Verification:** The migration applies on a fresh test database and on a copy of the current schema.

### U3. App permission and job intake

**Goal:** Record which installs accepted runner access, and store queued jobs labelled `cronkick-4vcpu`.
**Requirements:** R1, R2, R4, R13, R14; AE3.
**Dependencies:** U2.
**Files:** `src/webhooks.ts`, `src/sync.ts`, `src/runners/intake.ts`, `test/runners-intake.test.ts`, `deploy/README.md` (app settings table), `README.md` (self-hosting permissions).
**Approach:** Add a `workflow_job` case to `handleEvent`. Ignore jobs without our label. `upsertInstallation` records the Administration permission the same way it records Checks. A job from an install without access or with Runners suspended is stored as `waiting` with the reason, so the dashboard can explain it.
**Patterns to follow:** the Checks permission handling in `src/sync.ts`; `verifySignature` and webhook flow in `src/webhooks.ts`.
**Test scenarios:**
- Happy path: queued job with `cronkick-4vcpu` on a personal-account install with access → one `queued` row.
- A job with other labels → nothing stored.
- The same queued event delivered twice → one row.
- Covers AE3. An install without Administration → job stored as `waiting`, reason "runner access not approved", and schedules keep working.
- `new_permissions_accepted` → access recorded, and waiting jobs return to `queued`.
- `completed` for a job never seen → ignored without error.

**Verification:** Existing webhook tests still pass and the new event is handled.

### U4. Droplet image and pool

**Goal:** A snapshot with the runner, Docker, common toolchains and the agent, plus a loop that keeps N droplets ready and reaps strays.
**Requirements:** R3, R5.
**Dependencies:** U1, U2.
**Files:** `runner-image/build.sh`, `runner-image/agent.mjs`, `src/runners/do.ts`, `src/runners/pool.ts`, `src/main.ts`, `src/config.ts`, `test/runners-pool.test.ts`.
**Approach:** Droplets are created from the snapshot in the runners VPC, tagged `cronkick-runner`, with the per-droplet secret in user data. The pool loop tops up to the configured size and caps total droplets. The reaper destroys tagged droplets missing from the database, ready too long, or past their job's limit. The DigitalOcean client sits behind an interface like `GitHub` in `src/github.ts`, so tests use a fake.
**Patterns to follow:** `loop()` in `src/main.ts`; the injected `Deps` pattern in `src/deps.ts`.
**Test scenarios:**
- Pool of size 3 with 1 ready → creates 2.
- Both servers top up at once → still 3 (claim under a lock).
- A tagged droplet unknown to the database → destroyed.
- A droplet `busy` past its job's limit → destroyed and the job marked stopped.
- DigitalOcean create fails → no droplet row left in `creating` forever; retried next tick.

**Verification:** With a fake client, the pool converges to its size and never exceeds the cap.

### U5. Assignment and the agent API

**Goal:** Turn a queued job into a running one on a ready droplet.
**Requirements:** R1, R3, R4, R10; F1.
**Dependencies:** U3, U4.
**Files:** `src/runners/assign.ts`, `src/runners/agent-api.ts`, `src/github.ts`, `src/web/app.ts`, `web/next.config.ts`, `test/runners-assign.test.ts`, `test/runners-agent-api.test.ts`.
**Approach:** An assign loop claims queued jobs with `FOR UPDATE SKIP LOCKED`, checks access, suspension, minutes and the concurrency cap, calls `generate-jitconfig`, and binds a ready droplet. The agent asks for work with its secret and gets the jitconfig once. It then runs the runner and reports done. `generateJitConfig` is added to the `GitHub` interface and the fake. A droplet that never asks for work within a timeout → job back to `queued`, droplet destroyed.
**Patterns to follow:** `claim()` in `src/dispatcher.ts`; `/receipts` token handling in `src/web/app.ts`.
**Test scenarios:**
- Happy path: queued job + ready droplet → `assigned`, jitconfig stored, the droplet's first request gets it.
- A second request with the same secret → no jitconfig again.
- Wrong or missing secret → 401, no data.
- No ready droplet → the job stays `queued`.
- GitHub returns 403 on `generate-jitconfig` → job `waiting` with "runner access not approved", droplet returned to the pool.
- Two workers claim at once → one assignment per job.

**Verification:** End to end on the U1 test app: a `runs-on: cronkick-4vcpu` job runs and its droplet is destroyed.

### U6. Completion and minutes

**Goal:** Record each finished job's minutes from GitHub's events and free its droplet.
**Requirements:** R3, R7, R9.
**Dependencies:** U5.
**Files:** `src/runners/usage.ts`, `src/runners/intake.ts`, `test/runners-usage.test.ts`.
**Approach:** On `workflow_job` completed with one of our runner names, bill from `started_at` to `completed_at`, rounded up to whole minutes, once per GitHub job id. Mark the droplet for destruction. A slow reconcile reads the job from GitHub for anything `running` longer than its limit, in case a webhook was lost.
**Test scenarios:**
- A 2m10s job → 3 minutes billed.
- The completed event arrives twice → billed once.
- The runner took a different queued job in the same repo than the one that triggered it → that job is billed and its droplet released.
- A cancelled job that never started → 0 minutes.
- A lost completed webhook → the reconcile closes it from GitHub's job data.

**Verification:** Usage rows match GitHub's job durations on the test repo.

### Phase 2 — Money and guardrails

### U7. Free minutes and the Dodo meter

**Goal:** 1,000 free minutes a month without a card, then $0.006 a minute on a Dodo usage meter.
**Requirements:** R7, R8, R9; F2, AE2.
**Dependencies:** U6.
**Files:** `src/runners/usage.ts`, `src/billing.ts`, `web/lib/billing.ts`, `web/lib/commands.ts`, `test/runners-billing.test.ts`, `test/billing.test.ts`.
**Approach:** A new Dodo usage-based product "Runner minutes". Checkout for it is its own command next to the plan checkout. The Dodo webhook handler recognizes the runner product and records the runner subscription separately from Pro/Team. Until then, the handler's "unknown product" path would reject it. Minutes past the free allowance send a usage event with the GitHub job id as the idempotency key. With no subscription and no free minutes left, new jobs wait with a "free minutes used" reason.
**Patterns to follow:** `handleDodoWebhook` and `startCheckout` flow; `Result` codes in `web/lib/commands.ts`.
**Test scenarios:**
- Covers AE2. 1,000 minutes used, no subscription → the next job waits with "free minutes used, add a card".
- A job that crosses the allowance (990 used, 15-minute job) → 10 free, 5 metered.
- A Dodo usage call fails → retried later, never sent twice for the same job.
- A runner subscription event does not change the Pro/Team plan, and a plan event does not change the runner subscription.
- Subscribing releases waiting jobs.

**Verification:** In Dodo test mode, metered minutes show on the test customer's usage.

### U8. Guardrails

**Goal:** Concurrency caps, time limits and the mining rule.
**Requirements:** R10, R11, R12; AE1, AE4.
**Dependencies:** U5, U6.
**Files:** `src/runners/guard.ts`, `src/runners/agent-api.ts`, `runner-image/agent.mjs`, `src/github.ts`, `src/alerts.ts`, `test/runners-guard.test.ts`.
**Approach:** The cap is checked at assignment. The time limit is enforced by the worker: cancel the workflow run through the API (Actions write, already granted) and destroy the droplet. The agent sends a heartbeat with CPU use and remote ports/hosts. The worker applies the mining rule, stops the job, sets Runners suspension and emails the owner with an appeal address.
**Test scenarios:**
- Covers AE1. Free account with 2 running → the third waits, then runs when one ends.
- Covers AE1. A free job at 60 minutes → cancelled, state `stopped_limit`, minutes billed to the stop.
- Covers AE4. Heartbeats with full CPU and a stratum connection → job stopped, account suspended from Runners, one email.
- Full CPU without a pool connection (a normal build) → nothing happens.
- A suspended account's schedules keep running.

**Verification:** Each rule is visible on the dashboard as the job's end reason.

### U9. Cache server and `cronkick/cache`

**Goal:** Warm caches between runs of the same repo.
**Requirements:** R6.
**Dependencies:** U4.
**Files:** `cache/` (server setup), `actions/cache/` (action), `runner-image/build.sh` (Docker mirror config), `test/runners-cache.test.ts`.
**Approach:** A droplet in the runners VPC runs a pull-through registry mirror and a small cache API. The agent gets a cache token scoped to the job's repo. `cronkick/cache` has the same inputs as `actions/cache`. Caches are keyed by repo, so one repo can never read another's. Storage is capped per repo, evicting the least recently used.
**Test scenarios:**
- Save then restore in the same repo → hit.
- Restore from another repo with the same key → miss.
- A token from a finished job → refused.
- Cache full → oldest entries evicted, the save succeeds.

**Verification:** On the U1 test repo, a second run of the Node and Docker builds is clearly faster than the first.

### Phase 3 — Surfaces and launch

### U10. Dashboard, API and CLI

**Goal:** Runners page with jobs, minutes used, minutes left, cost, waiting reasons, and the access and card prompts. The same through `/api/v1` and `cronkick runners`.
**Requirements:** R9, R14, R15; AE3.
**Dependencies:** U7, U8.
**Files:** `web/app/dashboard/[installationId]/runners/page.tsx`, `web/components/DashNav.tsx`, `web/lib/data.ts`, `web/lib/commands.ts`, `web/lib/api.ts`, `cli/src/main.js`, `test/dashboard.test.ts`, `test/commands.test.ts`, `test/cli.test.ts`.
**Approach:** Follow the parity rule: read rules in `web/lib/data.ts`, write rules once in `web/lib/commands.ts` (runner checkout), each exposed in `/api/v1` and the CLI with `--json`.
**Test scenarios:**
- Covers AE3. An install without access → page shows the approve prompt with GitHub's link; the API returns the same state.
- Usage numbers on the page, the API and `cronkick runners --json` match for the same data.
- The runner checkout command returns `not_allowed` when a runner subscription already exists.

**Verification:** Every Runners action in the dashboard has an API route and a CLI command.

### U11. Docs, landing, security page and rollout

**Goal:** Tell people what Runners is, what the new permission is for, and how to switch.
**Requirements:** R1, R13; origin's "minimal access" concern.
**Dependencies:** U10.
**Files:** `web/app/docs/runners/page.tsx`, `web/lib/docs.ts`, `web/app/docs/security/page.tsx`, `web/app/docs/cli/page.tsx`, `web/app/page.tsx`, `README.md`, `deploy/README.md`.
**Approach:** The docs cover the label, `cronkick/cache`, limits, pricing and fork PR behavior. The security page explains Administration access in plain words: what it is used for (registering one-job runners) and what Cronkick never does with it. Rollout order: deploy code with Runners off, change the app's permissions (every install sees the prompt), then turn Runners on.
**Test expectation:** none — copy and docs.
**Verification:** Docs build and link from the docs index; the app permission change happens only after the code that handles it is deployed.

---

## Scope Boundaries

**Deferred for later** (from origin)
- Windows, macOS and ARM runners; more machine sizes; SSH into jobs, test analytics, log search; static IPs.

**Outside this product's identity** (from origin)
- A separate brand or site; enterprise SLAs and dedicated capacity.

### Deferred to Follow-Up Work
- Fully transparent `actions/cache` support, only if GitHub offers a supported way to point it at another cache.
- Stronger mining detection beyond the simple rule.
- Moving Runners to AWS with the rest of Cronkick in February 2027.

---

## Risks & Dependencies

| Risk | Mitigation |
|---|---|
| Administration write scares users | Separate approval, plain explanation on the security page; Cronkick works fully without it |
| Cost per minute or pool idle eats the margin | U1 measures it before anything is built; pool size is a setting |
| DigitalOcean droplet limit or API rate limit caps concurrency | U1 checks limits and asks for a raise; pool loop caps total droplets |
| Lost `workflow_job` webhooks leave jobs or droplets stuck | Reconcile reads stuck jobs from GitHub; reaper destroys strays |
| Free-tier mining | Caps, limits, mining rule; suspension is Runners-only |
| A fork PR job attacks infra | Own VPC, no inbound, no Cronkick secrets on the droplet, DB not reachable |
| `cronkick/cache` is not a pure `runs-on` switch | Stated plainly in docs; Docker mirror and toolchains still need no change |

---

## Open Questions

**Deferred to implementation**
- Exact pool size and how it scales with queued jobs.
- Which toolchains go in the image beyond Node, Python, Go and Docker.
- The mining-pool port and host list.
- Whether the cache server needs a second droplet for space.

---

## Sources & Research

- Origin: `docs/brainstorms/2026-12-03-cronkick-runners-requirements.md`
- GitHub self-hosted runner API: https://docs.github.com/en/rest/actions/self-hosted-runners
- GitHub ARC auth (repo scope needs Administration write): https://docs.github.com/en/enterprise-server@3.15/actions/how-tos/manage-runners/use-actions-runner-controller/authenticate-to-the-api
- DigitalOcean per-second billing: https://docs.digitalocean.com/products/droplets/details/pricing/
- DigitalOcean nested virtualization not officially supported: https://www.digitalocean.com/community/questions/does-digitalocean-support-kvm-or-nested-virtulzation
- Dodo usage-based billing: https://docs.dodopayments.com/features/usage-based-billing
- Lambda limits: https://docs.aws.amazon.com/codebuild/latest/userguide/lambda.html
- Repo patterns: `src/dispatcher.ts` (claims), `src/billing.ts` (Dodo), `src/sync.ts` (permissions), `src/main.ts` (loops), `web/AGENTS.md` (parity)
