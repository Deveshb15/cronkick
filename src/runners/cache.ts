import { createHash, createHmac } from 'node:crypto';
import type { Deps } from '../deps.ts';
import { hashSecret } from './runners.ts';

/** DigitalOcean Spaces (S3-compatible). host: "<bucket>.<region>.digitaloceanspaces.com". */
export type Spaces = { accessKey: string; secretKey: string; region: string; host: string };
/** Per-repo cache size; the least recently used entries go first. */
export const REPO_CACHE_BYTES = 10 * 1024 ** 3;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS Signature V4 query-string presign (what Spaces accepts). The path is used as given; keep it URL-safe. */
export function presign(s: Spaces, method: string, path: string, now: Date, expires = 3600, service = 's3'): string {
  const amz = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amz.slice(0, 8);
  const scope = `${day}/${s.region}/${service}/aws4_request`;
  const q: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${s.accessKey}/${scope}`, 'X-Amz-Date': amz,
    'X-Amz-Expires': String(expires), 'X-Amz-SignedHeaders': 'host',
  };
  const query = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join('&');
  const canonical = [method, path, query, `host:${s.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amz, scope, sha(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${s.secretKey}`, day), s.region), service), 'aws4_request');
  return `https://${s.host}${path}?${query}&X-Amz-Signature=${createHmac('sha256', key).update(toSign).digest('hex')}`;
}

const objectPath = (repoId: number, scope: string, key: string) => `/${repoId}/${sha(`${scope}\0${key}`)}`;

/** The job running on this droplet, for cache scoping. Only a busy droplet (its job started) can use the cache. */
async function jobOf(deps: Deps, secret: string) {
  const { rows: [j] } = await deps.db.query(
    `SELECT j.id, j.installation_id, j.repo_id, j.repo_full_name, j.run_id, j.head_branch, j.default_branch
       FROM runner_droplets d JOIN runner_jobs j ON j.id = d.job_id WHERE d.secret_hash = $1 AND d.state = 'busy'`,
    [hashSecret(secret)]);
  return j ?? null;
}

type R = { status: number; body?: unknown };

/** Restore: the exact key, else the newest entry matching a restore-key prefix; the job's branch first, then the default branch. */
export async function cacheRestore(deps: Deps, spaces: Spaces, secret: string, b: { key: string; restoreKeys: string[] }): Promise<R> {
  const j = await jobOf(deps, secret);
  if (!j) return { status: 401 };
  const scopes = [...new Set([j.head_branch, j.default_branch].filter(Boolean))];
  for (const scope of scopes) {
    for (const prefix of [b.key, ...b.restoreKeys]) {
      const exact = prefix === b.key;
      const { rows: [hit] } = await deps.db.query(
        `SELECT key FROM runner_cache WHERE repo_id = $1 AND scope = $2 AND committed AND ${exact ? 'key = $3' : 'starts_with(key, $3)'}
          ORDER BY created_at DESC LIMIT 1`, [j.repo_id, scope, prefix]);
      if (!hit) continue;
      await deps.db.query('UPDATE runner_cache SET used_at = $4 WHERE repo_id = $1 AND scope = $2 AND key = $3', [j.repo_id, scope, hit.key, deps.now()]);
      return { status: 200, body: { key: hit.key, url: presign(spaces, 'GET', objectPath(j.repo_id, scope, hit.key), deps.now()) } };
    }
  }
  return { status: 204 };
}

/**
 * Save: an upload URL for a new key in the job's branch scope. Keys are immutable (409 if taken). A pull request from a
 * fork never saves, so it can't plant a cache that the base repo's branches would read.
 */
export async function cacheSave(deps: Deps, spaces: Spaces, secret: string, b: { key: string; size: number }): Promise<R> {
  const j = await jobOf(deps, secret);
  if (!j) return { status: 401 };
  if (!j.head_branch || !b.key || b.key.length > 512 || !(b.size > 0) || b.size > REPO_CACHE_BYTES) return { status: 400 };
  const run = await deps.gh.getRun(j.installation_id, j.repo_full_name, j.run_id);
  if (run.headRepoId != null && Number(run.headRepoId) !== Number(j.repo_id)) return { status: 403, body: { error: 'Caches from forks are not saved.' } };
  const now = deps.now();
  const r = await deps.db.query(
    `INSERT INTO runner_cache (repo_id, scope, key, size, created_at, used_at) VALUES ($1, $2, $3, $4, $5, $5) ON CONFLICT DO NOTHING`,
    [j.repo_id, j.head_branch, b.key, b.size, now]);
  if (!r.rowCount) return { status: 409 };
  return { status: 200, body: { url: presign(spaces, 'PUT', objectPath(j.repo_id, j.head_branch, b.key), now) } };
}

/** The upload finished: the entry can be restored. */
export async function cacheCommit(deps: Deps, secret: string, b: { key: string }): Promise<R> {
  const j = await jobOf(deps, secret);
  if (!j) return { status: 401 };
  const r = await deps.db.query('UPDATE runner_cache SET committed = true WHERE repo_id = $1 AND scope = $2 AND key = $3', [j.repo_id, j.head_branch, b.key]);
  return { status: r.rowCount ? 204 : 404 };
}

/** Keep each repo under its size, least recently used first, and drop uploads that never finished. */
export async function evictCache(deps: Deps, spaces: Spaces): Promise<void> {
  const now = deps.now();
  const { rows } = await deps.db.query(
    `SELECT repo_id, scope, key FROM (
       SELECT repo_id, scope, key, committed, created_at,
              sum(size) OVER (PARTITION BY repo_id ORDER BY committed DESC, used_at DESC) AS running
         FROM runner_cache) c
      WHERE running > $1 OR (NOT committed AND created_at < $2) LIMIT 200`,
    [REPO_CACHE_BYTES, new Date(now.getTime() - 2 * 3600_000)]);
  for (const r of rows) {
    const res = await fetch(presign(spaces, 'DELETE', objectPath(r.repo_id, r.scope, r.key), now, 300), { method: 'DELETE', signal: AbortSignal.timeout(15_000) });
    if (!res.ok && res.status !== 404) throw new Error(`Spaces DELETE answered ${res.status}`);
    await deps.db.query('DELETE FROM runner_cache WHERE repo_id = $1 AND scope = $2 AND key = $3', [r.repo_id, r.scope, r.key]);
  }
}
