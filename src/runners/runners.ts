import { createHash } from 'node:crypto';
import type pg from 'pg';
import { tx, type Db } from '../db.ts';
import type { Deps } from '../deps.ts';
import { recipient } from '../alerts.ts';
import { track } from '../posthog.ts';

export { FREE_MINUTES, LABEL, LIMITS, RUNNER_PRICE } from './limits.ts';
import { FREE_MINUTES, LABEL, LIMITS } from './limits.ts';
/** An assigned droplet whose runner never started a job (its job was cancelled, or another runner took it). */
const IDLE_RUNNER_MS = 15 * 60_000;
/** After this long past its limit with no completed webhook, read the job from GitHub. */
const LOST_WEBHOOK_MS = 30 * 60_000;

export const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');
export const runnerName = (dropletId: number) => `cronkick-${dropletId}`;
const PAID = `i.runner_subscription_status IN ('active', 'past_due')`;
const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

type Q = Pick<pg.PoolClient, 'query'> | Db;

/** Free minutes used this month. */
export async function freeUsed(q: Q, installationId: number, now: Date): Promise<number> {
  const { rows } = await q.query(
    'SELECT coalesce(sum(free_minutes), 0)::int AS used FROM runner_jobs WHERE installation_id = $1 AND completed_at >= $2',
    [installationId, monthStart(now)],
  );
  return rows[0].used;
}

/** The droplet running a job, from GitHub's runner name. Only ours if the droplet is bound to that repo. */
async function dropletFor(q: Q, name: string | null | undefined, repo: string): Promise<{ id: number } | null> {
  const m = /^cronkick-(\d+)$/.exec(name ?? '');
  if (!m) return null;
  const { rows } = await q.query('SELECT id FROM runner_droplets WHERE id = $1 AND repo_full_name = $2', [Number(m[1]), repo]);
  return rows[0] ?? null;
}

/**
 * Bill a finished job once: minutes rounded up, free allowance first, the rest metered only with a runner subscription
 * (otherwise written off; assignment stops new jobs once the allowance is gone). The installation row is locked so two
 * servers can't both spend the last free minutes.
 */
async function bill(c: pg.PoolClient, jobId: number, startedAt: Date | null, completedAt: Date, now: Date): Promise<void> {
  const { rows: [job] } = await c.query(
    `SELECT j.installation_id, j.minutes, ${PAID} AS paid FROM runner_jobs j JOIN installations i ON i.id = j.installation_id
      WHERE j.id = $1 FOR UPDATE OF i, j`, [jobId]);
  if (!job || job.minutes !== null) return;
  const minutes = startedAt ? Math.max(1, Math.ceil((completedAt.getTime() - startedAt.getTime()) / 60_000)) : 0;
  const free = Math.min(minutes, Math.max(0, FREE_MINUTES - await freeUsed(c, job.installation_id, now)));
  await c.query(
    `UPDATE runner_jobs SET minutes = $2, free_minutes = $3, metered_minutes = $4, completed_at = $5, started_at = coalesce(started_at, $6),
            state = CASE WHEN state IN ('stopped_limit', 'stopped_abuse') THEN state ELSE 'completed' END WHERE id = $1`,
    [jobId, minutes, free, job.paid ? minutes - free : 0, completedAt, startedAt],
  );
}

/** workflow_job webhook: record queued jobs with our label, then follow them to running and completed. */
export async function onWorkflowJob(deps: Deps, p: any): Promise<void> {
  const j = p.workflow_job;
  const installationId: number | undefined = p.installation?.id;
  if (!j || !installationId || !(j.labels ?? []).includes(LABEL)) return;
  const repo: string = p.repository.full_name;
  const now = deps.now();

  if (p.action === 'queued') {
    await deps.db.query(
      `INSERT INTO runner_jobs (id, installation_id, repo_id, repo_full_name, run_id, name, queued_at, head_branch, default_branch)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9 WHERE EXISTS (SELECT 1 FROM installations WHERE id = $2 AND NOT removed)
       ON CONFLICT (id) DO NOTHING`,
      [j.id, installationId, p.repository.id, repo, j.run_id, j.name ?? '', now, j.head_branch ?? null, p.repository.default_branch ?? null],
    );
    return;
  }

  await tx(deps.db, async (c) => {
    const droplet = await dropletFor(c, j.runner_name, repo);
    if (p.action === 'in_progress') {
      if (!droplet) return; // someone's own runner with our label
      await c.query(
        `INSERT INTO runner_jobs (id, installation_id, repo_id, repo_full_name, run_id, name, queued_at, state, runner_name, started_at, head_branch, default_branch)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', $8, $9, $10, $11)
         ON CONFLICT (id) DO UPDATE SET state = 'running', runner_name = $8, started_at = $9, reason = NULL
          WHERE runner_jobs.state IN ('queued', 'assigned')`,
        [j.id, installationId, p.repository.id, repo, j.run_id, j.name ?? '', now, j.runner_name, j.started_at ? new Date(j.started_at) : now, j.head_branch ?? null, p.repository.default_branch ?? null],
      );
      // GitHub gave this runner a different job than the one it was made for. The droplet made for this job (if any) now
      // serves that one; without one, that job goes back in the queue for a new droplet.
      const { rows: [{ job_id: demand }] } = await c.query('SELECT job_id FROM runner_droplets WHERE id = $1', [droplet.id]);
      if (demand && Number(demand) !== Number(j.id)) {
        const swapped = await c.query(`UPDATE runner_droplets SET job_id = $1 WHERE job_id = $2 AND state = 'assigned' AND id <> $3`, [demand, j.id, droplet.id]);
        if (!swapped.rowCount) await c.query(`UPDATE runner_jobs SET state = 'queued' WHERE id = $1 AND state = 'assigned'`, [demand]);
      }
      await c.query(`UPDATE runner_droplets SET state = 'busy', job_id = $2 WHERE id = $1 AND state IN ('assigned', 'busy')`, [droplet.id, j.id]);
    } else if (p.action === 'completed') {
      if (droplet) {
        const started = j.started_at ? new Date(j.started_at) : null;
        await bill(c, j.id, started, j.completed_at ? new Date(j.completed_at) : now, now);
        await c.query(`UPDATE runner_droplets SET state = 'destroying' WHERE id = $1`, [droplet.id]);
      } else {
        // Cancelled before any runner took it.
        await c.query(`UPDATE runner_jobs SET state = 'cancelled', completed_at = $2 WHERE id = $1 AND state IN ('queued', 'assigned')`, [j.id, now]);
      }
    }
  });
}

/** Why a queued job can't start yet, or null. Locks the installation row so the concurrency count holds across servers. */
async function blockReason(c: pg.PoolClient, installationId: number, now: Date): Promise<string | null> {
  const { rows: [i] } = await c.query(
    `SELECT i.removed, i.suspended, i.runner_access, i.runner_suspended_at, ${PAID} AS paid FROM installations i WHERE i.id = $1 FOR UPDATE`,
    [installationId],
  );
  if (!i || i.removed || i.suspended) return 'The Cronkick app is not installed on this account.';
  if (i.runner_suspended_at) return 'Runners are suspended for this account. Reply to the suspension email to appeal.';
  if (!i.runner_access) return 'Runner access not approved. Accept the new permission on GitHub.';
  if (!i.paid && await freeUsed(c, installationId, now) >= FREE_MINUTES) return 'Free minutes used for this month. Add a card to keep running.';
  const { rows: [n] } = await c.query(`SELECT count(*)::int AS n FROM runner_droplets WHERE installation_id = $1 AND state IN ('assigned', 'busy')`, [installationId]);
  if (n.n >= LIMITS[i.paid ? 'paid' : 'free'].concurrent) return 'At the limit of jobs running at once; this starts when one ends.';
  return null;
}

/** Give queued jobs a ready droplet. A job that can't start keeps its reason; one waiting only for a droplet has none. */
export async function assignTick(deps: Deps): Promise<number> {
  const now = deps.now();
  return tx(deps.db, async (c) => {
    const { rows: jobs } = await c.query(
      `SELECT id, installation_id, repo_full_name, reason FROM runner_jobs WHERE state = 'queued' ORDER BY queued_at LIMIT 50 FOR UPDATE SKIP LOCKED`);
    let assigned = 0;
    for (const job of jobs) {
      const reason = await blockReason(c, job.installation_id, now);
      if (reason) {
        if (reason !== job.reason) await c.query('UPDATE runner_jobs SET reason = $2 WHERE id = $1', [job.id, reason]);
        continue;
      }
      const { rows: [d] } = await c.query(`SELECT id FROM runner_droplets WHERE state = 'ready' ORDER BY ready_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (job.reason) await c.query('UPDATE runner_jobs SET reason = NULL WHERE id = $1', [job.id]);
      if (!d) continue; // the pool sees the demand and creates one
      await c.query(
        `UPDATE runner_droplets SET state = 'assigned', installation_id = $2, repo_full_name = $3, job_id = $4, assigned_at = $5 WHERE id = $1`,
        [d.id, job.installation_id, job.repo_full_name, job.id, now]);
      await c.query(`UPDATE runner_jobs SET state = 'assigned' WHERE id = $1`, [job.id]);
      assigned++;
    }
    return assigned;
  });
}

type Agent = { status: number; body?: unknown };

/** The droplet agent asks for work. First call marks it ready; once assigned it gets its one-job runner config, once. */
export async function agentWork(deps: Deps, secret: string): Promise<Agent> {
  const now = deps.now();
  const { rows: [d] } = await deps.db.query(
    `UPDATE runner_droplets SET heartbeat_at = $2, ready_at = CASE WHEN state = 'creating' THEN $2 ELSE ready_at END,
            state = CASE WHEN state = 'creating' THEN 'ready' ELSE state END
      WHERE secret_hash = $1 RETURNING id, state, installation_id, repo_full_name, job_id, jit_sent_at`,
    [hashSecret(secret), now]);
  if (!d) return { status: 401 };
  if (d.state === 'ready') return { status: 204 };
  if (d.state !== 'assigned') return { status: 410 }; // busy elsewhere or being destroyed: stop asking
  if (d.jit_sent_at) return { status: 409 };
  // Claim the hand-out before calling GitHub, so a second request can't get a second runner.
  const claimed = await deps.db.query(`UPDATE runner_droplets SET jit_sent_at = $2 WHERE id = $1 AND jit_sent_at IS NULL AND state = 'assigned'`, [d.id, now]);
  if (!claimed.rowCount) return { status: 409 };
  let r;
  try {
    r = await deps.gh.generateJitConfig(d.installation_id, d.repo_full_name, runnerName(d.id), [LABEL]);
  } catch (e) {
    await deps.db.query('UPDATE runner_droplets SET jit_sent_at = NULL WHERE id = $1', [d.id]);
    throw e;
  }
  if (!r.config) {
    // 403: the install lost Administration access. Put the job back (it waits with a reason) and the droplet back in the pool.
    await tx(deps.db, async (c) => {
      if (r.status === 403) await c.query('UPDATE installations SET runner_access = false WHERE id = $1', [d.installation_id]);
      await c.query(`UPDATE runner_jobs SET state = 'queued' WHERE id = $1 AND state = 'assigned'`, [d.job_id]);
      await c.query(
        `UPDATE runner_droplets SET state = 'ready', installation_id = NULL, repo_full_name = NULL, job_id = NULL, assigned_at = NULL, jit_sent_at = NULL WHERE id = $1`,
        [d.id]);
    });
    return { status: 204 };
  }
  await deps.db.query('UPDATE runner_droplets SET runner_id = $2 WHERE id = $1', [d.id, r.runnerId]);
  return { status: 200, body: { jitconfig: r.config } };
}

/** Process names and remote ports that mark a crypto miner. Both CPU and one of these are needed. */
const MINER_PROCS = /^(xmrig|xmr-stak|cpuminer|minerd|ccminer|t-rex|lolminer|nbminer|srbminer|cgminer|bfgminer|ethminer|teamredminer)/i;
const STRATUM_PORTS = new Set([3333, 4444, 5555, 7777, 14433, 14444, 45560, 45700]);
export function looksLikeMining(h: { cpu?: number; procs?: string[]; ports?: number[] }): boolean {
  if ((h.cpu ?? 0) < 90) return false;
  return (h.procs ?? []).some((p) => MINER_PROCS.test(p)) || (h.ports ?? []).some((p) => STRATUM_PORTS.has(p));
}

/** Agent heartbeat: CPU %, top process names, remote ports. Mining stops the job and suspends Runners for the account. */
export async function agentHeartbeat(deps: Deps, secret: string, h: { cpu?: number; procs?: string[]; ports?: number[] }): Promise<Agent> {
  const { rows: [d] } = await deps.db.query(
    'UPDATE runner_droplets SET heartbeat_at = $2 WHERE secret_hash = $1 RETURNING id, state, installation_id, repo_full_name, job_id', [hashSecret(secret), deps.now()]);
  if (!d) return { status: 401 };
  if (d.state === 'busy' && looksLikeMining(h)) await stopJob(deps, d.job_id, 'stopped_abuse');
  return { status: 204 };
}

/** The agent's runner exited: the droplet is done. */
export async function agentDone(deps: Deps, secret: string): Promise<Agent> {
  const r = await deps.db.query(`UPDATE runner_droplets SET state = 'destroying' WHERE secret_hash = $1 AND state IN ('assigned', 'busy')`, [hashSecret(secret)]);
  return { status: r.rowCount ? 204 : 401 };
}

/** Cancel a running job's run on GitHub and destroy its droplet. Abuse also suspends Runners for the account and emails the owner. */
async function stopJob(deps: Deps, jobId: number, state: 'stopped_limit' | 'stopped_abuse'): Promise<void> {
  const { rows: [j] } = await deps.db.query(
    `UPDATE runner_jobs SET state = $2 WHERE id = $1 AND state = 'running' RETURNING installation_id, repo_full_name, run_id`, [jobId, state]);
  if (!j) return; // already stopped or finished
  await deps.db.query(`UPDATE runner_droplets SET state = 'destroying' WHERE job_id = $1`, [jobId]);
  track(state === 'stopped_abuse' ? 'runner_abuse_stopped' : 'runner_limit_stopped', j.installation_id);
  if (state === 'stopped_abuse') {
    await deps.db.query('UPDATE installations SET runner_suspended_at = $2 WHERE id = $1 AND runner_suspended_at IS NULL', [j.installation_id, deps.now()]);
    const to = await recipient(deps, j.installation_id);
    if (to) await deps.mailer.send({
      to,
      subject: 'Cronkick: Runners suspended on your account',
      text: `A job in ${j.repo_full_name} looked like crypto mining, so it was stopped and Cronkick Runners is suspended for your account. Your schedules are not affected.\n\nIf this was a mistake, reply to this email and we'll look at it.`,
    }).catch((e) => console.error('abuse email failed', e));
  }
  await deps.gh.cancelRun(j.installation_id, j.repo_full_name, j.run_id);
}

/** Time limits, runners that never got a job, and jobs whose completed webhook never came. Runs every few seconds. */
export async function limitsTick(deps: Deps): Promise<void> {
  const now = deps.now();
  const { rows: over } = await deps.db.query(
    `SELECT j.id FROM runner_jobs j JOIN installations i ON i.id = j.installation_id
      WHERE j.state = 'running' AND j.started_at + make_interval(mins => CASE WHEN ${PAID} THEN $2::int ELSE $3::int END) < $1`,
    [now, LIMITS.paid.minutes, LIMITS.free.minutes]);
  for (const j of over) await stopJob(deps, j.id, 'stopped_limit');

  // A runner assigned but never started: its job was cancelled, or another runner took it. Requeue the job and drop the droplet.
  await tx(deps.db, async (c) => {
    const { rows } = await c.query(
      `UPDATE runner_droplets SET state = 'destroying' WHERE state = 'assigned' AND assigned_at < $1 RETURNING job_id`, [new Date(now.getTime() - IDLE_RUNNER_MS)]);
    for (const r of rows) await c.query(`UPDATE runner_jobs SET state = 'queued' WHERE id = $1 AND state = 'assigned'`, [r.job_id]);
  });

  // Stopped or running long past any limit with no completed webhook: ask GitHub and bill from its times.
  const { rows: lost } = await deps.db.query(
    `SELECT id, installation_id, repo_full_name FROM runner_jobs
      WHERE state IN ('running', 'stopped_limit', 'stopped_abuse') AND minutes IS NULL AND started_at < $1 LIMIT 20`,
    [new Date(now.getTime() - LIMITS.paid.minutes * 60_000 - LOST_WEBHOOK_MS)]);
  for (const j of lost) {
    const g = await deps.gh.getJob(j.installation_id, j.repo_full_name, j.id);
    if (g.status !== 'completed') continue;
    await tx(deps.db, (c) => bill(c, j.id, g.startedAt, g.completedAt ?? now, now));
    await deps.db.query(`UPDATE runner_droplets SET state = 'destroying' WHERE job_id = $1`, [j.id]);
  }
}
