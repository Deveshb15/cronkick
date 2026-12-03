import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, expect, test } from 'vitest';
import type { Db } from '../src/db.ts';
import { handleEvent } from '../src/webhooks.ts';
import { handleDodoWebhook } from '../src/billing.ts';
import { upsertInstallation } from '../src/sync.ts';
import { agentDone, agentHeartbeat, agentWork, assignTick, FREE_MINUTES, hashSecret, LABEL, limitsTick, looksLikeMining } from '../src/runners/runners.ts';
import { poolTick } from '../src/runners/pool.ts';
import type { Droplets } from '../src/runners/do.ts';
import { sendUsage, type UsageEvent } from '../src/runners/usage.ts';
import { fakeDeps } from './fakes.ts';
import { freshDb } from './helpers.ts';

let db: Db;
beforeEach(async () => { db?.end(); db = await freshDb(); });
afterAll(() => db.end());

const T0 = new Date('2026-12-03T10:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const SECRET = 'a'.repeat(64);
const REPO = { id: 10, full_name: 'dev/app' };

async function install(opts: { access?: boolean; paid?: boolean; id?: number } = {}) {
  const id = opts.id ?? 1;
  await db.query(
    `INSERT INTO installations (id, account_login, account_type, runner_access, runner_subscription_status, runner_customer_id)
     VALUES ($1, 'dev', 'User', $2, $3, $4)`,
    [id, opts.access ?? true, opts.paid ? 'active' : null, opts.paid ? 'cus_1' : null]);
  return id;
}
const job = (action: string, id: number, extra: Record<string, unknown> = {}, installationId = 1) => ({
  action, installation: { id: installationId }, repository: REPO,
  workflow_job: { id, run_id: 500 + id, name: 'build', labels: [LABEL], ...extra },
});
/** A ready droplet with a known secret. */
async function readyDroplet(secret = SECRET) {
  const { rows: [d] } = await db.query(`INSERT INTO runner_droplets (do_id, state, secret_hash, ready_at) VALUES ($1, 'ready', $2, $3) RETURNING id`,
    [Math.floor(Math.random() * 1e9), hashSecret(secret), T0]);
  return d.id as number;
}
const jobRow = async (id: number) => (await db.query('SELECT * FROM runner_jobs WHERE id = $1', [id])).rows[0];
const dropletRow = async (id: number) => (await db.query('SELECT * FROM runner_droplets WHERE id = $1', [id])).rows[0];

/** Run one job end to end: queued, assigned to a droplet, config fetched, started, completed after `minutes`. */
async function runJob(f: ReturnType<typeof fakeDeps>, id: number, start: number, minutes: number, secret: string) {
  const d = await readyDroplet(secret);
  await handleEvent(f.deps, 'workflow_job', job('queued', id));
  await assignTick(f.deps);
  await agentWork(f.deps, secret);
  await handleEvent(f.deps, 'workflow_job', job('in_progress', id, { runner_name: `cronkick-${d}`, started_at: at(start).toISOString() }));
  await handleEvent(f.deps, 'workflow_job', job('completed', id, { runner_name: `cronkick-${d}`, started_at: at(start).toISOString(), completed_at: at(start + minutes).toISOString() }));
  return d;
}

test('a queued job with our label is stored once; other labels are ignored', async () => {
  await install();
  const f = fakeDeps(db, T0);
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await handleEvent(f.deps, 'workflow_job', { ...job('queued', 2), workflow_job: { id: 2, run_id: 1, labels: ['ubuntu-latest'] } });
  const { rows } = await db.query('SELECT id, state FROM runner_jobs');
  expect(rows).toEqual([{ id: 1, state: 'queued' }]);
});

test('happy path: queued → assigned → config handed out once → running → completed and billed', async () => {
  await install();
  const f = fakeDeps(db, T0);
  const d = await readyDroplet();
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  expect(await assignTick(f.deps)).toBe(1);
  expect((await jobRow(1)).state).toBe('assigned');

  const first = await agentWork(f.deps, SECRET);
  expect(first).toEqual({ status: 200, body: { jitconfig: `jit-cronkick-${d}` } });
  expect(f.gh.jitCalls).toEqual([{ repo: 'dev/app', name: `cronkick-${d}`, labels: [LABEL] }]);
  expect((await agentWork(f.deps, SECRET)).status).toBe(409); // never a second runner

  await handleEvent(f.deps, 'workflow_job', job('in_progress', 1, { runner_name: `cronkick-${d}`, started_at: at(0).toISOString() }));
  expect((await jobRow(1)).state).toBe('running');
  expect((await dropletRow(d)).state).toBe('busy');

  // 2m10s rounds up to 3 minutes.
  await handleEvent(f.deps, 'workflow_job', job('completed', 1, { runner_name: `cronkick-${d}`, started_at: at(0).toISOString(), completed_at: new Date(T0.getTime() + 130_000).toISOString() }));
  await handleEvent(f.deps, 'workflow_job', job('completed', 1, { runner_name: `cronkick-${d}`, started_at: at(0).toISOString(), completed_at: at(9).toISOString() })); // repeat: billed once
  const r = await jobRow(1);
  expect([r.state, r.minutes, r.free_minutes, r.metered_minutes]).toEqual(['completed', 3, 3, 0]);
  expect((await dropletRow(d)).state).toBe('destroying');
});

test('a bad or missing agent secret gets nothing; a new droplet becomes ready on its first call', async () => {
  await install();
  const f = fakeDeps(db, T0);
  expect((await agentWork(f.deps, 'b'.repeat(64))).status).toBe(401);
  await db.query(`INSERT INTO runner_droplets (do_id, secret_hash) VALUES (1, $1)`, [hashSecret(SECRET)]);
  expect((await agentWork(f.deps, SECRET)).status).toBe(204);
  expect((await db.query('SELECT state FROM runner_droplets')).rows[0].state).toBe('ready');
});

test('without runner access the job waits with a reason and is released when access is accepted (AE3)', async () => {
  await install({ access: false });
  const f = fakeDeps(db, T0);
  await readyDroplet();
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await assignTick(f.deps);
  expect(await jobRow(1)).toMatchObject({ state: 'queued', reason: expect.stringContaining('not approved') });

  await upsertInstallation(f.deps, { id: 1, account: { login: 'dev', type: 'User' }, permissions: { administration: 'write', actions: 'write' } });
  await assignTick(f.deps);
  expect(await jobRow(1)).toMatchObject({ state: 'assigned', reason: null });
});

test('GitHub refusing the runner (403) takes access away, requeues the job and returns the droplet', async () => {
  await install();
  const f = fakeDeps(db, T0);
  const d = await readyDroplet();
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await assignTick(f.deps);
  f.gh.jitStatus = 403;
  expect((await agentWork(f.deps, SECRET)).status).toBe(204);
  expect((await jobRow(1)).state).toBe('queued');
  expect(await dropletRow(d)).toMatchObject({ state: 'ready', installation_id: null, jit_sent_at: null });
  expect((await db.query('SELECT runner_access FROM installations')).rows[0].runner_access).toBe(false);
});

test('a free account runs two at once; the third waits until one ends (AE1)', async () => {
  await install();
  const f = fakeDeps(db, T0);
  for (let i = 1; i <= 3; i++) {
    await readyDroplet(String(i).repeat(64));
    await handleEvent(f.deps, 'workflow_job', job('queued', i));
  }
  expect(await assignTick(f.deps)).toBe(2);
  expect(await jobRow(3)).toMatchObject({ state: 'queued', reason: expect.stringContaining('at once') });

  const { rows: [busy] } = await db.query(`SELECT id FROM runner_droplets WHERE job_id = 1`);
  await handleEvent(f.deps, 'workflow_job', job('in_progress', 1, { runner_name: `cronkick-${busy.id}`, started_at: at(0).toISOString() }));
  await handleEvent(f.deps, 'workflow_job', job('completed', 1, { runner_name: `cronkick-${busy.id}`, started_at: at(0).toISOString(), completed_at: at(2).toISOString() }));
  expect(await assignTick(f.deps)).toBe(1);
  expect((await jobRow(3)).state).toBe('assigned');
});

test('a free job past 60 minutes is cancelled and its droplet destroyed (AE1)', async () => {
  await install();
  const f = fakeDeps(db, T0);
  const d = await readyDroplet();
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await assignTick(f.deps);
  await handleEvent(f.deps, 'workflow_job', job('in_progress', 1, { runner_name: `cronkick-${d}`, started_at: at(0).toISOString() }));
  f.clock.now = at(59);
  await limitsTick(f.deps);
  expect((await jobRow(1)).state).toBe('running');
  f.clock.now = at(61);
  await limitsTick(f.deps);
  expect((await jobRow(1)).state).toBe('stopped_limit');
  expect(f.gh.cancelledRuns).toEqual([501]);
  expect((await dropletRow(d)).state).toBe('destroying');
  // The completed webhook still bills it, and the state stays stopped_limit.
  await handleEvent(f.deps, 'workflow_job', job('completed', 1, { runner_name: `cronkick-${d}`, started_at: at(0).toISOString(), completed_at: at(61).toISOString() }));
  expect(await jobRow(1)).toMatchObject({ state: 'stopped_limit', minutes: 61 });
});

test('mining: full CPU plus a miner stops the job, suspends Runners and emails the owner once (AE4)', async () => {
  await install();
  await db.query(`UPDATE installations SET alert_email = 'dev@example.com'`);
  const f = fakeDeps(db, T0);
  const d = await readyDroplet();
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await assignTick(f.deps);
  await handleEvent(f.deps, 'workflow_job', job('in_progress', 1, { runner_name: `cronkick-${d}`, started_at: at(0).toISOString() }));

  await agentHeartbeat(f.deps, SECRET, { cpu: 99, procs: ['node', 'esbuild'], ports: [443] }); // a normal busy build
  expect((await jobRow(1)).state).toBe('running');

  await agentHeartbeat(f.deps, SECRET, { cpu: 99, procs: ['xmrig'], ports: [3333] });
  expect((await jobRow(1)).state).toBe('stopped_abuse');
  expect(f.gh.cancelledRuns).toEqual([501]);
  expect(f.sent).toHaveLength(1);
  expect((await db.query('SELECT runner_suspended_at FROM installations')).rows[0].runner_suspended_at).not.toBeNull();

  // New jobs wait with the suspension reason.
  await handleEvent(f.deps, 'workflow_job', job('queued', 2));
  await readyDroplet('c'.repeat(64));
  await assignTick(f.deps);
  expect((await jobRow(2)).reason).toContain('suspended');
});

test('looksLikeMining needs high CPU and a miner signal', () => {
  expect(looksLikeMining({ cpu: 50, procs: ['xmrig'] })).toBe(false);
  expect(looksLikeMining({ cpu: 95, ports: [443, 5432] })).toBe(false);
  expect(looksLikeMining({ cpu: 95, ports: [14444] })).toBe(true);
});

test('free minutes: a job crossing the allowance splits; at the limit new jobs wait (AE2); paid jobs meter the rest', async () => {
  await install();
  const f = fakeDeps(db, T0);
  await db.query(`INSERT INTO runner_jobs (id, installation_id, repo_id, repo_full_name, run_id, state, queued_at, completed_at, minutes, free_minutes, metered_minutes)
                  VALUES (99, 1, 10, 'dev/app', 1, 'completed', $1, $1, $2, $2, 0)`, [T0, FREE_MINUTES - 10]);
  await runJob(f, 1, 0, 15, SECRET);
  expect(await jobRow(1)).toMatchObject({ minutes: 15, free_minutes: 10, metered_minutes: 0 }); // no card: the 5 are written off

  await handleEvent(f.deps, 'workflow_job', job('queued', 2));
  await readyDroplet('d'.repeat(64));
  await assignTick(f.deps);
  expect(await jobRow(2)).toMatchObject({ state: 'queued', reason: expect.stringContaining('Free minutes used') });

  await db.query(`UPDATE installations SET runner_subscription_status = 'active', runner_customer_id = 'cus_1'`);
  await assignTick(f.deps);
  expect((await jobRow(2)).state).toBe('assigned');
  const d = (await db.query(`SELECT id FROM runner_droplets WHERE job_id = 2`)).rows[0].id;
  await agentWork(f.deps, 'd'.repeat(64));
  await handleEvent(f.deps, 'workflow_job', job('in_progress', 2, { runner_name: `cronkick-${d}`, started_at: at(20).toISOString() }));
  await handleEvent(f.deps, 'workflow_job', job('completed', 2, { runner_name: `cronkick-${d}`, started_at: at(20).toISOString(), completed_at: at(27).toISOString() }));
  expect(await jobRow(2)).toMatchObject({ minutes: 7, free_minutes: 0, metered_minutes: 7 });

  const sent: UsageEvent[][] = [];
  expect(await sendUsage(f.deps, async (e) => { sent.push(e); })).toBe(1);
  expect(sent[0]).toEqual([{ event_id: 'runner-job-2', customer_id: 'cus_1', event_name: 'runner.minutes', timestamp: T0.toISOString(), metadata: { minutes: 7 } }]);
  expect(await sendUsage(f.deps, async (e) => { sent.push(e); })).toBe(0); // sent once
});

test('a failed usage send is retried, not marked sent', async () => {
  await install({ paid: true });
  const f = fakeDeps(db, T0);
  await db.query(`INSERT INTO runner_jobs (id, installation_id, repo_id, repo_full_name, run_id, state, queued_at, completed_at, minutes, free_minutes, metered_minutes)
                  VALUES (1, 1, 10, 'dev/app', 1, 'completed', $1, $1, 5, 0, 5)`, [T0]);
  await expect(sendUsage(f.deps, async () => { throw new Error('dodo 500'); })).rejects.toThrow('dodo 500');
  expect((await jobRow(1)).usage_sent_at).toBeNull();
});

test('a job cancelled before any runner took it is marked cancelled; its idle runner is dropped and requeues nothing', async () => {
  await install();
  const f = fakeDeps(db, T0);
  const d = await readyDroplet();
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await assignTick(f.deps);
  await agentWork(f.deps, SECRET);
  await handleEvent(f.deps, 'workflow_job', job('completed', 1, { runner_name: null }));
  expect((await jobRow(1)).state).toBe('cancelled');
  f.clock.now = at(16);
  await limitsTick(f.deps);
  expect((await dropletRow(d)).state).toBe('destroying');
  expect((await jobRow(1)).state).toBe('cancelled');
});

test('a runner that takes a different queued job in the repo: that job runs, the other is queued again', async () => {
  await install();
  const f = fakeDeps(db, T0);
  const d = await readyDroplet();
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await assignTick(f.deps); // droplet assigned for job 1
  await handleEvent(f.deps, 'workflow_job', job('queued', 2));
  await handleEvent(f.deps, 'workflow_job', job('in_progress', 2, { runner_name: `cronkick-${d}`, started_at: at(0).toISOString() }));
  expect((await jobRow(2)).state).toBe('running');
  expect((await jobRow(1)).state).toBe('queued');
  expect((await dropletRow(d)).job_id).toBe(2);
});

test('a lost completed webhook is closed from GitHub', async () => {
  await install({ paid: true });
  const f = fakeDeps(db, T0);
  const d = await readyDroplet();
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await assignTick(f.deps);
  await handleEvent(f.deps, 'workflow_job', job('in_progress', 1, { runner_name: `cronkick-${d}`, started_at: at(0).toISOString() }));
  f.gh.ghJobs.set(1, { status: 'completed', startedAt: at(0), completedAt: at(4), runnerName: `cronkick-${d}` });
  f.clock.now = at(400); // past the paid limit, with no webhook — the limit stops it first
  await limitsTick(f.deps);
  f.clock.now = at(400 + 31);
  await limitsTick(f.deps);
  expect(await jobRow(1)).toMatchObject({ minutes: 4 });
});

class FakeDroplets implements Droplets {
  created: { name: string; userData: string }[] = [];
  destroyed: number[] = [];
  tagged: { id: number; createdAt: Date }[] = [];
  fail = false;
  async create(name: string, userData: string) {
    if (this.fail) throw new Error('do 500');
    this.created.push({ name, userData });
    return 1000 + this.created.length;
  }
  async destroy(id: number) { this.destroyed.push(id); }
  async listTagged() { return this.tagged; }
}
const POOL = { size: 1, max: 4, baseUrl: 'https://cronkick.test' };

test('pool: keeps one spare plus one per waiting job, never above the cap', async () => {
  await install();
  const f = fakeDeps(db, T0);
  const dr = new FakeDroplets();
  await poolTick(f.deps, dr, POOL);
  expect(dr.created).toHaveLength(1);
  expect(dr.created[0].userData).toContain('CRONKICK_URL');
  await poolTick(f.deps, dr, POOL);
  expect(dr.created).toHaveLength(1); // the creating one counts as spare

  for (let i = 1; i <= 5; i++) await handleEvent(f.deps, 'workflow_job', job('queued', i));
  await poolTick(f.deps, dr, POOL);
  expect(dr.created).toHaveLength(4); // capped at max
});

test('pool: a failed create keeps the droplets already made and leaves no row behind', async () => {
  const f = fakeDeps(db, T0);
  const dr = new FakeDroplets();
  dr.fail = true;
  await expect(poolTick(f.deps, dr, POOL)).rejects.toThrow('do 500');
  expect((await db.query('SELECT count(*)::int AS n FROM runner_droplets')).rows[0].n).toBe(0);
});

test('pool: destroys finished droplets, removes unused runner registrations, reaps strays and stuck ones', async () => {
  await install();
  const f = fakeDeps(db, T0);
  const dr = new FakeDroplets();
  await db.query(`INSERT INTO runner_droplets (do_id, state, secret_hash, installation_id, repo_full_name, runner_id) VALUES (11, 'destroying', 'h1', 1, 'dev/app', 77)`);
  await db.query(`INSERT INTO runner_droplets (do_id, state, secret_hash, created_at) VALUES (12, 'creating', 'h2', $1)`, [at(-11)]);
  dr.tagged = [{ id: 11, createdAt: at(-60) }, { id: 99, createdAt: at(-30) }, { id: 98, createdAt: at(-1) }];
  await poolTick(f.deps, dr, { ...POOL, size: 0 });
  expect(f.gh.deletedRunners).toEqual([77]);
  expect(dr.destroyed.sort()).toEqual([11, 12, 99]); // 98 is new: maybe still being recorded
  expect((await db.query('SELECT count(*)::int AS n FROM runner_droplets')).rows[0].n).toBe(0);
});

test('agent done marks the droplet for destruction', async () => {
  const f = fakeDeps(db, T0);
  const d = await readyDroplet();
  await db.query(`UPDATE runner_droplets SET state = 'busy' WHERE id = $1`, [d]);
  expect((await agentDone(f.deps, SECRET)).status).toBe(204);
  expect((await dropletRow(d)).state).toBe('destroying');
});

const WH = `whsec_${Buffer.from('runner-test-key').toString('base64')}`;
function dodo(sub: Record<string, unknown>, id: string, at = T0) {
  const body = JSON.stringify({ type: 'subscription.active', timestamp: at.toISOString(), data: { subscription_id: 'rsub_1', status: 'active', product_id: 'pdt_runner', customer: { customer_id: 'cus_r' }, metadata: { installation_id: '1' }, ...sub } });
  const ts = Math.floor(T0.getTime() / 1000);
  const sig = `v1,${createHmac('sha256', Buffer.from(WH.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64')}`;
  return { h: { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sig }, body };
}

test('a runner subscription event sets the runner subscription and leaves the plan alone', async () => {
  await install();
  const f = fakeDeps(db, T0);
  const cfg = { secret: WH, products: { pdt_pro: 'pro' as const }, runnerProduct: 'pdt_runner' };
  const a = dodo({}, 'm1');
  expect((await handleDodoWebhook(f.deps, cfg, a.h, a.body)).status).toBe(200);
  expect((await db.query('SELECT plan, runner_subscription_status, runner_customer_id FROM installations')).rows[0])
    .toEqual({ plan: 'free', runner_subscription_status: 'active', runner_customer_id: 'cus_r' });
  // An older event can't undo the newer state.
  const old = dodo({ status: 'on_hold' }, 'm2', at(-60));
  await handleDodoWebhook(f.deps, cfg, old.h, old.body);
  expect((await db.query('SELECT runner_subscription_status FROM installations')).rows[0].runner_subscription_status).toBe('active');
});

test('a rejected usage event does not hold back other jobs', async () => {
  await install({ paid: true });
  const f = fakeDeps(db, T0);
  for (const id of [1, 2]) await db.query(`INSERT INTO runner_jobs (id, installation_id, repo_id, repo_full_name, run_id, state, queued_at, completed_at, minutes, free_minutes, metered_minutes)
                  VALUES ($1, 1, 10, 'dev/app', 1, 'completed', $2, $2, 5, 0, 5)`, [id, at(id)]);
  await expect(sendUsage(f.deps, async (e) => { if (e[0].event_id === 'runner-job-1') throw new Error('dodo 400'); })).rejects.toThrow('job 1: dodo 400');
  expect((await jobRow(1)).usage_sent_at).toBeNull();
  expect((await jobRow(2)).usage_sent_at).not.toBeNull();
});

test('runners that swap jobs: the droplet made for the started job takes over the other job, no extra droplet', async () => {
  await install({ paid: true });
  const f = fakeDeps(db, T0);
  const d1 = await readyDroplet('1'.repeat(64));
  await handleEvent(f.deps, 'workflow_job', job('queued', 1));
  await assignTick(f.deps); // d1 for job 1
  const d2 = await readyDroplet('2'.repeat(64));
  await handleEvent(f.deps, 'workflow_job', job('queued', 2));
  await assignTick(f.deps); // d2 for job 2
  await handleEvent(f.deps, 'workflow_job', job('in_progress', 2, { runner_name: `cronkick-${d1}`, started_at: at(0).toISOString() }));
  expect((await jobRow(1)).state).toBe('assigned'); // d2 now serves job 1
  expect((await dropletRow(d2)).job_id).toBe(1);
  expect((await dropletRow(d1)).job_id).toBe(2);
});
