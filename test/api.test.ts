import { FREE_MINUTES } from '../src/runners/limits.ts';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { handle, type ApiDeps } from '../web/lib/api.ts';
import type { GitHubUser } from '../web/lib/github-user.ts';
import { encodeSession } from '../web/lib/session.ts';
import type { Db } from '../src/db.ts';
import { freshDb, seed } from './helpers.ts';

process.env.TOKEN_ENC_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.SESSION_SECRET = 'test-secret';
let db: Db;
let gh: GitHubUser;
let deps: ApiDeps;
const now = new Date('2026-12-01T12:00:00Z');
const tracked: string[] = [];

beforeEach(async () => {
  db = await freshDb();
  tracked.length = 0;
  gh = {
    user: vi.fn(async () => ({ id: 42, login: 'octo' })),
    installations: vi.fn(async () => [1]),
    ownToken: vi.fn(async () => true),
    refresh: vi.fn(async () => ({ access: 'a', refresh: 'r' })),
  };
  deps = { db, gh, now: () => now, track: async (_id, e, p) => { tracked.push(`${e}:${p.source ?? ''}`); }, env: { BASE_URL: 'https://cronkick.xyz', GITHUB_CLIENT_ID: 'Iv1.x' } };
  await seed(db, { plan: 'free' });
  await seed(db, { installationId: 2, repoId: 20, workflowId: 200 });
  await db.query(`UPDATE installations SET account_login = 'other' WHERE id = 2`);
});
afterAll(async () => { await db?.end(); });

async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const req = new Request(`https://cronkick.xyz/api/v1/${path}`, {
    method,
    headers: { ...(opts.token && { authorization: `Bearer ${opts.token}` }), ...(opts.body !== undefined && { 'content-type': 'application/json' }), ...opts.headers },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const res = await handle(req, path.split('?')[0], deps);
  return { status: res.status, json: await res.json() };
}

async function token() {
  const r = await call('POST', 'auth/github', { body: { access_token: 'gha', refresh_token: 'ghr', name: 'laptop' } });
  expect(r.status).toBe(201);
  return r.json.data.token as string;
}

test('login: a Cronkick token for the GitHub user, who then sees only their installs', async () => {
  const t = await token();
  expect((await call('GET', 'me', { token: t })).json.data).toMatchObject({ login: 'octo', installations: 1 });
  const list = (await call('GET', 'installations', { token: t })).json.data;
  expect(list.installations.map((i: { id: number }) => i.id)).toEqual([1]);
  expect(tracked).toContain('cli_login_completed:cli');
});

test('login refuses a token GitHub didn’t issue to Cronkick, and stores nothing', async () => {
  gh.ownToken = vi.fn(async () => false);
  const r = await call('POST', 'auth/github', { body: { access_token: 'ghp_pat', refresh_token: 'x' } });
  expect(r).toMatchObject({ status: 401, json: { error: { code: 'github_rejected' } } });
  expect((await db.query('SELECT count(*)::int AS n FROM api_tokens')).rows[0].n).toBe(0);
  expect((await call('POST', 'auth/github', { body: {} })).status).toBe(400);
});

test('no token, a junk token and a revoked token are 401', async () => {
  expect((await call('GET', 'me')).json.error.code).toBe('unauthenticated');
  expect((await call('GET', 'me', { token: 'ck_junk' })).status).toBe(401);
  const t = await token();
  expect((await call('DELETE', 'tokens/current', { token: t })).status).toBe(200);
  expect((await call('GET', 'me', { token: t })).status).toBe(401);
});

test('a grant GitHub refused answers reauth', async () => {
  const t = await token();
  await db.query(`UPDATE api_grants SET state = 'reauth'`);
  expect((await call('GET', 'me', { token: t })).json.error.code).toBe('reauth');
});

test('another account is not found, by id or by login', async () => {
  const t = await token();
  expect((await call('GET', 'installations/2', { token: t })).status).toBe(404);
  expect((await call('GET', 'installations/other/settings', { token: t })).status).toBe(404);
  expect((await call('GET', 'installations/acme', { token: t })).status).toBe(200);
});

test('a workflow of another account is not found, even when the caller sees both', async () => {
  gh.installations = vi.fn(async () => [1, 2]);
  const t = await token();
  expect((await call('GET', 'installations/1/workflows/200', { token: t })).status).toBe(404);
  expect((await call('GET', 'installations/1/workflows/nightly', { token: t })).json.data.workflow.id).toBe(100);
  expect((await call('GET', 'installations/1/workflows/nightly.yml/runs', { token: t })).json.data.runs).toEqual([]);
});

test('plan rules hold over the API: Free can’t see 30 days or turn on re-runs', async () => {
  const t = await token();
  expect((await call('GET', 'installations/1/workflows/100?range=30d', { token: t })).json.error.code).toBe('plan_required');
  expect((await call('PUT', 'installations/1/rescue/mode', { token: t, body: { mode: 'rerun' } })).json.error.code).toBe('plan_required');
  expect((await call('PUT', 'installations/1/rescue/mode', { token: t, body: { mode: 'off' } })).json.data).toEqual({ mode: 'off' });
  expect(tracked).toContain('rescue_mode_changed:cli');
});

test('settings writes: alert email is validated, visibility needs a boolean', async () => {
  const t = await token();
  expect((await call('PUT', 'installations/1/alert-email', { token: t, body: { email: 'nope' } })).json.error.code).toBe('invalid_email');
  expect((await call('PUT', 'installations/1/alert-email', { token: t, body: { email: 'ops@acme.dev' } })).json.data.alertEmail).toBe('ops@acme.dev');
  expect((await call('GET', 'installations/1/settings', { token: t })).json.data.alertEmail).toBe('ops@acme.dev');
  expect((await call('PUT', 'installations/1/workflows/100/visibility', { token: t, body: { hidden: 'yes' } })).status).toBe(400);
  expect((await call('PUT', 'installations/1/workflows/100/visibility', { token: t, body: { hidden: true } })).json.data.hidden).toBe(true);
});

test('an ambiguous workflow name lists the candidates', async () => {
  const t = await token();
  await db.query(`INSERT INTO workflows (id, repo_id, path, name) VALUES (101, 10, '.github/workflows/other.yml', 'nightly')`);
  const r = await call('GET', 'installations/1/workflows/nightly', { token: t });
  expect(r.status).toBe(409);
  expect(r.json.error.candidates.map((c: { id: number }) => c.id).sort()).toEqual([100, 101]);
});

test('the dashboard cookie works for reads; cookie writes must come from our origin', async () => {
  const cookie = `cronkick_session=${encodeSession({ userId: 42, login: 'octo', installs: [1] }, now.getTime())}`;
  expect((await call('GET', 'installations/1/settings', { headers: { cookie } })).status).toBe(200);
  expect((await call('PUT', 'installations/1/alert-email', { headers: { cookie, origin: 'https://evil.example' }, body: { email: 'a@b.co' } })).status).toBe(403);
  expect((await call('PUT', 'installations/1/alert-email', { headers: { cookie, origin: 'https://cronkick.xyz' }, body: { email: 'a@b.co' } })).status).toBe(200);
  expect((await call('POST', 'tokens', { headers: { cookie, origin: 'https://cronkick.xyz' }, body: {} })).json.error.code).toBe('needs_cli_login');
});

test('tokens: a sibling token works; you can’t revoke someone else’s', async () => {
  const t = await token();
  const sib = (await call('POST', 'tokens', { token: t, body: { name: 'ci' } })).json.data.token;
  expect((await call('GET', 'me', { token: sib })).status).toBe(200);
  expect((await call('GET', 'tokens', { token: t })).json.data).toHaveLength(2);
  await db.query(`INSERT INTO api_grants (user_id, login, gh_refresh_enc, installs_checked_at) VALUES (7, 'eve', 'x', now())`);
  await db.query(`INSERT INTO api_tokens (grant_id, token_hash, prefix, name) SELECT id, 'h', 'ck_x', 'eve' FROM api_grants WHERE user_id = 7`);
  const eveTokenId = (await db.query(`SELECT id FROM api_tokens WHERE name = 'eve'`)).rows[0].id;
  expect((await call('DELETE', `tokens/${eveTokenId}`, { token: t })).status).toBe(404);
});

test('public recipe endpoint returns the file to save; unknown paths and methods are clean errors', async () => {
  const list = (await call('GET', 'recipes')).json.data;
  const one = (await call('GET', `recipes/${list[0].slug}`)).json.data;
  expect(one.path).toBe(`.github/workflows/cronkick-${list[0].slug}.yml`);
  expect(one.yaml).toContain('# cronkick:');
  expect((await call('GET', 'nope')).status).toBe(404);
  expect((await call('PATCH', 'me')).status).toBe(405);
});

test('runners: usage and jobs over the API match the data; access prompt and checkout rules hold (AE3)', async () => {
  const t = await token();
  await db.query(`INSERT INTO runner_jobs (id, installation_id, repo_id, repo_full_name, run_id, name, state, reason, queued_at, completed_at, minutes, free_minutes, metered_minutes)
                  VALUES (1, 1, 10, 'acme/app', 5, 'build', 'completed', NULL, $1, $1, 12, 12, 0),
                         (2, 1, 10, 'acme/app', 6, 'test', 'queued', 'Runner access not approved. Accept the new permission on GitHub.', $1, NULL, NULL, NULL, NULL)`, [now]);
  const r = await call('GET', 'installations/1/runners', { token: t });
  expect(r.status).toBe(200);
  expect(r.json.data).toMatchObject({
    label: 'cronkick-8vcpu', access: false, paid: false, approveUrl: 'https://github.com/organizations/acme/settings/installations/1',
    month: { freeUsed: 12, freeLeft: FREE_MINUTES - 12, meteredMinutes: 0, cost: 0 }, limits: { concurrent: 2, minutes: 60 },
  });
  expect(r.json.data.jobs.map((j: any) => [j.id, j.state])).toEqual([[1, 'completed'], [2, 'queued']]);
  expect((await call('GET', 'installations/2/runners', { token: t })).status).toBe(404); // not the caller's account

  await db.query(`UPDATE installations SET runner_subscription_status = 'active' WHERE id = 1`);
  expect((await call('POST', 'installations/1/runners/checkout', { token: t })).json.error.code).toBe('not_allowed');
  expect((await call('POST', 'installations/1/runners/portal', { token: t })).json.error.code).toBe('no_customer');
});
