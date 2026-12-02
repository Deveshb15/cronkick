import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as cmd from '../web/lib/commands.ts';
import type { Db } from '../src/db.ts';
import { freshDb, seed } from './helpers.ts';

let db: Db;
const events: string[] = [];
const track: cmd.Track = async (e) => { events.push(e); };
beforeEach(async () => { db = await freshDb(); events.length = 0; });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(async () => { await db?.end(); });

const col = async (sql: string) => (await db.query(sql)).rows[0];

test('alert email: rejects junk, stores a real address', async () => {
  await seed(db);
  expect(await cmd.saveAlertEmail(db, 1, 'not-an-email', track)).toMatchObject({ ok: false, code: 'invalid_email' });
  expect((await col('SELECT alert_email FROM installations WHERE id = 1')).alert_email).toBeNull();
  expect(await cmd.saveAlertEmail(db, 1, ' a@b.co ', track)).toEqual({ ok: true, value: 'a@b.co' });
  expect((await col('SELECT alert_email FROM installations WHERE id = 1')).alert_email).toBe('a@b.co');
  expect(events).toEqual(['alert_email_saved']);
});

test('rescue mode: rerun needs a paid plan and the server switch', async () => {
  await seed(db, { plan: 'free' });
  expect(await cmd.saveRescueMode(db, 1, 'rerun', track, { RESCUE_RERUN: 'on' })).toMatchObject({ ok: false, code: 'plan_required' });
  await db.query(`UPDATE installations SET plan = 'pro'`);
  expect(await cmd.saveRescueMode(db, 1, 'rerun', track, {})).toMatchObject({ ok: false, code: 'not_allowed' });
  expect(await cmd.saveRescueMode(db, 1, 'rerun', track, { RESCUE_RERUN: 'on' })).toEqual({ ok: true, value: 'rerun' });
  expect(await cmd.saveRescueMode(db, 1, 'sometimes', track)).toMatchObject({ ok: false, code: 'bad_request' });
  expect((await col('SELECT rescue_mode FROM installations WHERE id = 1')).rescue_mode).toBe('rerun');
});

test('workflow re-runs: only this account’s workflows; on needs a paid plan, off works on Free', async () => {
  await seed(db, { plan: 'free' });
  await seed(db, { installationId: 2, repoId: 20, workflowId: 200 });
  expect(await cmd.saveWorkflowRescue(db, 1, 100, true, track)).toMatchObject({ ok: false, code: 'plan_required' });
  expect(await cmd.saveWorkflowRescue(db, 1, 100, false, track)).toEqual({ ok: true, value: null });
  await db.query(`UPDATE installations SET plan = 'pro' WHERE id = 1`);
  expect(await cmd.saveWorkflowRescue(db, 1, 200, true, track)).toMatchObject({ ok: false, code: 'not_allowed' });
  expect(await cmd.saveWorkflowRescue(db, 1, 100, true, track)).toEqual({ ok: true, value: null });
  expect((await col('SELECT rescue_rerun FROM workflows WHERE id = 200')).rescue_rerun).toBe(false);
});

test('hide suggestion: another account’s workflow is not found and nothing is tracked', async () => {
  await seed(db);
  await seed(db, { installationId: 2, repoId: 20, workflowId: 200 });
  expect(await cmd.hideSuggestion(db, 1, 200, true, track)).toMatchObject({ ok: false, code: 'not_found' });
  expect(await cmd.hideSuggestion(db, 1, 100, true, track)).toEqual({ ok: true, value: null });
  expect(events).toEqual(['workflow_suggestion_visibility_changed']);
});

test('checkout: refused while subscribed; Free gets a Dodo URL; portal needs a customer', async () => {
  await seed(db, { plan: 'free' });
  for (const [k, v] of Object.entries({ DODO_PRODUCT_TEAM_MONTHLY: 'pdt_tm', BASE_URL: 'https://cronkick.xyz', DODO_PAYMENTS_API_KEY: 'k' })) vi.stubEnv(k, v);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ checkout_url: 'https://pay.dodo/x' }))));
  expect(await cmd.startCheckout(db, 1, 'monthly', track)).toEqual({ ok: true, value: 'https://pay.dodo/x' });
  expect(await cmd.billingPortal(db, 1, track)).toMatchObject({ ok: false, code: 'no_customer' });
  await db.query(`UPDATE installations SET subscription_status = 'active'`);
  expect(await cmd.startCheckout(db, 1, 'monthly', track)).toMatchObject({ ok: false, code: 'not_allowed' });
});
