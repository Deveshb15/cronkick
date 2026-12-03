-- Cronkick Runners: hosted GitHub Actions runners on DigitalOcean droplets (docs/plans/2026-12-03-001-feat-cronkick-runners-plan.md).

-- runner_access: the install accepted Administration: write (repo-level runner registration). Without it Runners waits and
-- every other feature works as before. runner_suspended_at: stopped for abuse; schedules are unaffected.
-- The runner subscription is a separate Dodo usage product, independent of the Pro/Team plan subscription.
ALTER TABLE installations
  ADD COLUMN runner_access              boolean NOT NULL DEFAULT false,
  ADD COLUMN runner_suspended_at        timestamptz,
  ADD COLUMN runner_customer_id         text,
  ADD COLUMN runner_subscription_id     text,
  ADD COLUMN runner_subscription_status text,
  ADD COLUMN runner_billing_updated_at  timestamptz; -- last applied runner subscription event, so an older one can't undo a newer

-- One row per GitHub job that asked for a Cronkick runner (id = GitHub's job id, so a repeated webhook is a no-op).
-- queued with a reason = waiting (no access, cap reached, free minutes used, suspended).
CREATE TABLE runner_jobs (
  id               bigint PRIMARY KEY,
  installation_id  bigint NOT NULL REFERENCES installations(id),
  repo_id          bigint NOT NULL,
  repo_full_name   text NOT NULL,
  run_id           bigint NOT NULL,
  name             text NOT NULL DEFAULT '',
  head_branch      text,         -- cache scope: a job saves to its own branch and reads its branch and the default branch
  default_branch   text,
  state            text NOT NULL DEFAULT 'queued'
                   CHECK (state IN ('queued', 'assigned', 'running', 'completed', 'stopped_limit', 'stopped_abuse', 'cancelled')),
  reason           text,
  runner_name      text,
  queued_at        timestamptz NOT NULL,
  started_at       timestamptz,
  completed_at     timestamptz,
  minutes          int,          -- billed minutes, rounded up per job
  free_minutes     int,          -- of those, from the monthly free allowance
  metered_minutes  int,          -- of those, billed through the Dodo meter (0 without a runner subscription: written off)
  usage_sent_at    timestamptz   -- metered minutes reported to Dodo
);
CREATE INDEX runner_jobs_open ON runner_jobs (queued_at) WHERE state IN ('queued', 'assigned', 'running');
CREATE INDEX runner_jobs_usage ON runner_jobs (installation_id, completed_at) WHERE minutes IS NOT NULL;

-- A droplet is a fresh machine for one job. It is bound to an installation and repo when assigned; the job it actually
-- runs is whichever queued job in that repo GitHub hands its one-job runner. job_id: the job it was assigned for, then
-- the job it actually runs once that starts.
CREATE TABLE runner_droplets (
  id              bigserial PRIMARY KEY,
  do_id           bigint UNIQUE,
  state           text NOT NULL DEFAULT 'creating' CHECK (state IN ('creating', 'ready', 'assigned', 'busy', 'destroying')),
  secret_hash     text NOT NULL UNIQUE,
  installation_id bigint REFERENCES installations(id),
  repo_full_name  text,
  runner_id       bigint,        -- GitHub's runner id, to remove the registration if no job ever starts
  jit_sent_at     timestamptz,   -- the one-job runner config was handed to the agent (only once)
  job_id          bigint,
  created_at      timestamptz NOT NULL DEFAULT now(),
  ready_at        timestamptz,
  assigned_at     timestamptz,
  heartbeat_at    timestamptz
);
CREATE INDEX runner_droplets_state ON runner_droplets (state);

-- Runners cache index (objects live in DigitalOcean Spaces under <repo_id>/<hash of scope and key>). Keys are immutable
-- like actions/cache: a key is saved once per repo and scope. committed: the upload finished.
CREATE TABLE runner_cache (
  repo_id    bigint NOT NULL,
  scope      text NOT NULL,
  key        text NOT NULL,
  size       bigint NOT NULL,
  committed  boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  used_at    timestamptz NOT NULL,
  PRIMARY KEY (repo_id, scope, key)
);
