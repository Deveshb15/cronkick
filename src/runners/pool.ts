import { randomBytes } from 'node:crypto';
import { tx } from '../db.ts';
import type { Deps } from '../deps.ts';
import type { Droplets } from './do.ts';
import { hashSecret } from './runners.ts';

export type PoolConfig = {
  /** Droplets kept booted and waiting, beyond the jobs already waiting for one. */
  size: number;
  /** Hard cap on runner droplets at once (the DigitalOcean account limit minus Cronkick's own). */
  max: number;
  /** Where agents reach the worker (the public site; /runners/agent/* is forwarded to the worker). */
  baseUrl: string;
};

const NEVER_BOOTED_MS = 10 * 60_000; // created but the agent never asked for work
const READY_MAX_MS = 6 * 60 * 60_000; // recycle idle droplets so new image versions roll in
const SILENT_MS = 10 * 60_000; // a busy droplet whose agent stopped sending heartbeats
const STRAY_MS = 10 * 60_000; // a tagged droplet the database never recorded (crash between create and commit)
const POOL_LOCK = 7_141_001; // advisory lock: one server tops up at a time

/** cloud-init for a pool droplet: the image has the agent; this hands it the worker URL and its own secret. */
export function userData(baseUrl: string, secret: string): string {
  return `#!/bin/bash
printf 'CRONKICK_URL=%s\\nCRONKICK_SECRET=%s\\n' '${baseUrl.replace(/'/g, '')}' '${secret}' > /etc/cronkick-runner.env
chmod 600 /etc/cronkick-runner.env
systemctl start cronkick-agent
`;
}

/** Destroy finished droplets, reap strays, and keep `size` droplets ready plus one per job waiting only for a droplet. */
export async function poolTick(deps: Deps, droplets: Droplets, cfg: PoolConfig): Promise<void> {
  const now = deps.now();
  const ago = (ms: number) => new Date(now.getTime() - ms);

  await deps.db.query(
    `UPDATE runner_droplets SET state = 'destroying'
      WHERE (state = 'creating' AND created_at < $1) OR (state = 'ready' AND ready_at < $2) OR (state = 'busy' AND heartbeat_at < $3)`,
    [ago(NEVER_BOOTED_MS), ago(READY_MAX_MS), ago(SILENT_MS)]);

  const { rows: done } = await deps.db.query(
    `SELECT d.id, d.do_id, d.runner_id, d.installation_id, d.repo_full_name FROM runner_droplets d WHERE d.state = 'destroying' LIMIT 50`);
  const gone = new Set<number>();
  for (const d of done) {
    // A runner that never ran a job stays registered on the repo; a one-job runner that ran is removed by GitHub (404 here).
    if (d.runner_id) await deps.gh.deleteRunner(d.installation_id, d.repo_full_name, d.runner_id);
    if (d.do_id) { await droplets.destroy(d.do_id); gone.add(Number(d.do_id)); }
    await deps.db.query('DELETE FROM runner_droplets WHERE id = $1', [d.id]);
  }

  const known = new Set((await deps.db.query('SELECT do_id FROM runner_droplets WHERE do_id IS NOT NULL')).rows.map((r) => Number(r.do_id)));
  for (const s of await droplets.listTagged()) if (!known.has(s.id) && !gone.has(s.id) && s.createdAt < ago(STRAY_MS)) await droplets.destroy(s.id);

  const failed = await tx(deps.db, async (c) => {
    const { rows: [lock] } = await c.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [POOL_LOCK]);
    if (!lock.ok) return null;
    const { rows: [n] } = await c.query(
      `SELECT (SELECT count(*) FROM runner_droplets)::int AS total,
              (SELECT count(*) FROM runner_droplets WHERE state IN ('creating', 'ready'))::int AS spare,
              (SELECT count(*) FROM runner_jobs WHERE state = 'queued' AND reason IS NULL)::int AS waiting`);
    const create = Math.min(cfg.size + n.waiting - n.spare, cfg.max - n.total);
    for (let i = 0; i < create; i++) {
      const secret = randomBytes(32).toString('hex');
      // A savepoint per droplet: a failed create drops only its own row and keeps the droplets already created.
      // A crash after a create leaves a stray the reaper above finds by tag.
      await c.query('SAVEPOINT droplet');
      const { rows: [d] } = await c.query('INSERT INTO runner_droplets (secret_hash, created_at) VALUES ($1, $2) RETURNING id', [hashSecret(secret), now]);
      try {
        const doId = await droplets.create(`cronkick-runner-${d.id}`, userData(cfg.baseUrl, secret));
        await c.query('UPDATE runner_droplets SET do_id = $2 WHERE id = $1', [d.id, doId]);
      } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT droplet');
        return e; // retried next tick
      }
    }
    return null;
  });
  if (failed) throw failed;
}
