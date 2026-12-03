import { afterAll, beforeEach, expect, test } from 'vitest';
import type { Db } from '../src/db.ts';
import { cacheCommit, cacheRestore, cacheSave, presign } from '../src/runners/cache.ts';
import { hashSecret } from '../src/runners/runners.ts';
import { fakeDeps } from './fakes.ts';
import { freshDb } from './helpers.ts';

let db: Db;
beforeEach(async () => { db?.end(); db = await freshDb(); });
afterAll(() => db.end());

const T0 = new Date('2026-12-03T10:00:00Z');
const SPACES = { accessKey: 'K', secretKey: 'S', region: 'nyc3', host: 'cache.nyc3.digitaloceanspaces.com' };

test('presign matches the AWS SigV4 documented example', () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  const url = presign(
    { accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', host: 'examplebucket.s3.amazonaws.com' },
    'GET', '/test.txt', new Date('2013-05-24T00:00:00Z'), 86400);
  expect(url).toContain('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
});

/** A busy droplet running job `jobId` in repo `repoId` on `branch`; returns its secret. */
async function running(jobId: number, repoId: number, branch: string, state = 'busy') {
  await db.query(`INSERT INTO installations (id, account_login, account_type) VALUES (1, 'dev', 'User') ON CONFLICT DO NOTHING`);
  await db.query(
    `INSERT INTO runner_jobs (id, installation_id, repo_id, repo_full_name, run_id, state, queued_at, head_branch, default_branch)
     VALUES ($1, 1, $2, 'dev/app', $1, 'running', $3, $4, 'main')`, [jobId, repoId, T0, branch]);
  const secret = String(jobId).padStart(64, '0');
  await db.query(`INSERT INTO runner_droplets (do_id, state, secret_hash, job_id) VALUES ($1, $2, $3, $1)`, [jobId, state, hashSecret(secret)]);
  return secret;
}

test('save then restore in the same repo; prefix restore picks the newest; another repo misses', async () => {
  const f = fakeDeps(db, T0);
  const s1 = await running(1, 10, 'main');
  const saved = await cacheSave(f.deps, SPACES, s1, { key: 'npm-abc', size: 1000 });
  expect(saved.status).toBe(200);
  expect((saved.body as any).url).toMatch(/^https:\/\/cache\.nyc3\.digitaloceanspaces\.com\/10\/[0-9a-f]{64}\?.*X-Amz-Signature=/);
  expect((await cacheRestore(f.deps, SPACES, s1, { key: 'npm-abc', restoreKeys: [] })).status).toBe(204); // not committed yet
  expect((await cacheCommit(f.deps, s1, { key: 'npm-abc' })).status).toBe(204);
  expect((await cacheSave(f.deps, SPACES, s1, { key: 'npm-abc', size: 5 })).status).toBe(409); // keys are immutable

  const s2 = await running(2, 10, 'feature');
  const hit = await cacheRestore(f.deps, SPACES, s2, { key: 'npm-xyz', restoreKeys: ['npm-'] });
  expect(hit).toMatchObject({ status: 200, body: { key: 'npm-abc' } }); // a branch reads the default branch's cache

  const other = await running(3, 20, 'main');
  expect((await cacheRestore(f.deps, SPACES, other, { key: 'npm-abc', restoreKeys: ['npm-'] })).status).toBe(204);
});

test("a branch's cache is not read by the default branch", async () => {
  const f = fakeDeps(db, T0);
  const feat = await running(1, 10, 'feature');
  await cacheSave(f.deps, SPACES, feat, { key: 'k', size: 1 });
  await cacheCommit(f.deps, feat, { key: 'k' });
  const main = await running(2, 10, 'main');
  expect((await cacheRestore(f.deps, SPACES, main, { key: 'k', restoreKeys: [] })).status).toBe(204);
});

test('a fork pull request cannot save', async () => {
  const f = fakeDeps(db, T0);
  const s = await running(1, 10, 'main');
  f.gh.runs.set(1, { status: 'in_progress', conclusion: null, runAttempt: 1, headSha: 'x', event: 'pull_request', headRepoId: 999 } as any);
  expect((await cacheSave(f.deps, SPACES, s, { key: 'k', size: 1 })).status).toBe(403);
});

test('a droplet whose job ended, or an unknown secret, gets nothing', async () => {
  const f = fakeDeps(db, T0);
  const s = await running(1, 10, 'main', 'destroying');
  expect((await cacheRestore(f.deps, SPACES, s, { key: 'k', restoreKeys: [] })).status).toBe(401);
  expect((await cacheSave(f.deps, SPACES, 'f'.repeat(64), { key: 'k', size: 1 })).status).toBe(401);
});
