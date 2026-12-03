---
date: 2026-12-03
topic: cronkick-runners
---

# Cronkick Runners

## Summary

Fast hosted GitHub Actions runners with dependency and Docker caching, sold per minute inside Cronkick, and open to personal GitHub accounts. A user changes `runs-on:` and their jobs run on faster machines than GitHub gives personal accounts.

---

## Problem Frame

A solo developer with private repos on a personal GitHub account gets one Linux option from GitHub: 2 CPU and 8 GB RAM at $0.006/min after the included allowance (about 2,000 minutes on Free, 3,000 on Pro). GitHub's larger runners are "only available for organizations and enterprises using the GitHub Team or GitHub Enterprise Cloud plans." Blacksmith, the leading faster alternative, is "limited to GitHub organizations and not available for personal repositories." A personal account that wants faster CI has nothing to buy except moving its repos into an org.

Public repos are less pressing: GitHub runs them on 4 CPU runners for free.

---

## Key Decisions

- **Speed for solo devs is the wedge.** The first user is a developer on a personal account whose private-repo builds are slow. Price is secondary; speed is the reason to switch.
- **Fast plus caching in v1.** Faster CPUs alone are not enough. Most of the speed-up comes from caches that stay warm between runs, so a dependency and Docker layer cache ships in the first version.
- **Pay per minute.** Usage is billed per minute like Blacksmith, not as a flat plan. A user pays for what they run.
- **Free minutes without a card.** New users get free minutes each month with no card. Abuse is handled by guardrails rather than a payment wall.
- **Any repo, any job.** Public and private repos are allowed, including jobs from fork pull requests. Each job gets a fresh machine that is destroyed after it.
- **Runs on DigitalOcean.** Job machines are droplets in the same DigitalOcean account and region as Cronkick, so nothing crosses clouds. Droplets bill per second (60-second minimum) since January 2026. A pool of pre-booted droplets hides boot time; each job still gets a fresh one. Lambda and Fargate were ruled out: no Docker, and Lambda stops at 15 minutes.
- **4 vCPU at $0.006/min, 1,000 free minutes a month.** Twice GitHub's CPU for GitHub's 2 CPU price.
- **Same GitHub App, more access.** Runners ship inside the existing Cronkick app, which gains the repo access needed to register runners. Existing installs must approve the new access before they can use Runners. Their schedules keep working if they decline.

---

## Actors

- A1. Developer: owns a personal (or org) GitHub account and edits `runs-on:`.
- A2. Cronkick: hears a job is waiting, starts a fresh machine for it, bills its minutes.
- A3. GitHub: queues the job and hands it to the registered machine.
- A4. Abuser: creates throwaway accounts to spend free minutes on mining.

---

## Key Flows

- F1. First fast job
  - **Trigger:** A developer installs or updates the Cronkick app and approves runner access.
  - **Actors:** A1, A2, A3
  - **Steps:** The developer changes `runs-on:` to a Cronkick label and pushes. GitHub queues the job. Cronkick starts a fresh machine registered to that repo. The job runs, using the warm cache. The machine is destroyed.
  - **Outcome:** The job finishes faster than on GitHub's 2 CPU runner, and its minutes show on the dashboard and the bill.
  - **Covered by:** R1, R2, R3, R5, R9
- F2. Free minutes run out
  - **Trigger:** A free account spends its monthly free minutes.
  - **Actors:** A1, A2
  - **Steps:** New jobs are not started. The developer is told why and how to add a card.
  - **Outcome:** No job runs unpaid past the allowance.
  - **Covered by:** R7, R8

---

## Requirements

**Running jobs**
- R1. A developer switches a job by changing only its `runs-on:` label.
- R2. Jobs from personal-account repos run the same way as jobs from org repos.
- R3. Each job runs on a fresh machine that is destroyed when the job ends.
- R4. Public and private repos are supported, including fork pull request jobs.

**Speed**
- R5. A job runs on 4 vCPU, twice GitHub's 2 CPU personal-account runner.
- R6. Dependency and Docker layer caches persist between runs of the same repo.

**Billing and free minutes**
- R7. Usage is billed at $0.006 per minute through Cronkick's existing account and billing.
- R8. Every account gets 1,000 free minutes a month with no card required.
- R9. The dashboard and CLI show minutes used, minutes left and cost.

**Abuse guardrails (free accounts only)**
- R10. Free accounts run a capped number of jobs at once.
- R11. Free jobs stop after a time limit.
- R12. Jobs that look like crypto mining are stopped and the account is suspended.

**Fit with Cronkick**
- R13. Runners ship in the existing Cronkick GitHub App, which asks for the extra repo access.
- R14. An install that declines the extra access keeps every current Cronkick feature.
- R15. Every Runners action in the dashboard is also in the CLI and `/api/v1`, per the parity rule in `web/AGENTS.md`.

---

## Acceptance Examples

- AE1. **Covers R10, R11.** Given a free account at its concurrency cap, when another job queues, then it waits until a running job ends. Given a free job hits the time limit, then it is stopped and marked as stopped by the limit.
- AE2. **Covers R8, F2.** Given a free account has used its monthly minutes, when a job queues, then it is not started and the developer sees why and how to add a card.
- AE3. **Covers R14.** Given an existing install has not approved runner access, when its owner opens the dashboard, then schedules work as before and Runners shows a prompt to approve access.
- AE4. **Covers R12.** Given a job holds full CPU with mining-like network traffic, then it is stopped, the account is suspended, and the owner gets a notice with a way to appeal.

---

## Success Criteria

- A typical Node or Docker build on a personal private repo finishes clearly faster than on GitHub's 2 CPU runner. Planning sets the measured target.
- Free-tier abuse costs stay small enough that free minutes remain sustainable.

---

## Scope Boundaries

**Deferred for later**
- Windows and macOS runners.
- ARM runners.
- Several machine sizes beyond the first.
- SSH into running jobs, test analytics, and log search.
- Static IPs.

**Outside this product's identity**
- A separate brand or site. Runners is part of Cronkick.
- Enterprise features such as SLAs and dedicated capacity.

---

## Dependencies / Assumptions

- GitHub lets an app register a one-job runner for a single repo, and its docs say this works for personal repos. The app permission it needs is not yet confirmed.
- Cronkick runs the job machines on DigitalOcean. Nothing ties Runners to DigitalOcean, so they can move with the rest of Cronkick in February 2027 (`deploy/README.md` section 8) or stay.
- DigitalOcean cost per 4 vCPU minute, plus idle time in the pre-booted pool, must stay well under $0.006, or free minutes and per-minute pricing lose money.
- Free minutes plus open public and fork jobs is the setup miners target. R10 to R12 are the only defence, since there is no card check.
- Adding access to the existing app shows every current install an approval prompt. Some users may read it as Cronkick asking for more than it needs, against the "minimal access" message on the landing page and `/docs/security`.

---

## Outstanding Questions

**Deferred to Planning**
- Which GitHub App permission runner registration needs, and how the approval prompt is worded.
- How the free-account concurrency cap, time limit and mining detection are set.
- The `runs-on:` label names.
- How the landing page and `/docs/security` explain the new access.

---

## Sources / Research

- GitHub runner limits and prices: https://docs.github.com/en/actions/reference/runners/github-hosted-runners and https://docs.github.com/en/billing/reference/actions-runner-pricing
- Self-hosted runner API and the public-repo warning: https://docs.github.com/en/rest/actions/self-hosted-runners and https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/adding-self-hosted-runners
- Blacksmith features, prices and org-only limit: https://www.blacksmith.sh/pricing and https://docs.blacksmith.sh/introduction/quickstart
- DigitalOcean per-second billing: https://docs.digitalocean.com/products/droplets/details/pricing/
- Lambda limits (no privileged mode, 15 minutes): https://docs.aws.amazon.com/codebuild/latest/userguide/lambda.html
- Cronkick's parity rule: `web/AGENTS.md`
