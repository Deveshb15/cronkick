import type pg from 'pg';
import { checkoutUrl, portalUrl, runnerCheckoutUrl, type Interval } from './billing.ts';
import { billingOf, canBuy, installationsFor, setAlertEmail, setDismissed, setRescueMode, setWorkflowRescue, type RescueMode } from './data.ts';
import { isPaid, paidPlanFor } from '../../src/plans.ts';

/**
 * Every write the dashboard can make, with its rules, shared by the server actions and /api/v1 so the two can't drift.
 * Access to the installation is checked by the caller; these check everything else.
 */
export type Track = (event: string, props?: Record<string, boolean | number | string>) => Promise<void>;
export type Result<T = null> = { ok: true; value: T } | { ok: false; code: 'invalid_email' | 'bad_request' | 'plan_required' | 'not_allowed' | 'not_found' | 'no_customer'; message: string };

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const no = (code: Exclude<Result, { ok: true }>['code'], message: string): Result<never> => ({ ok: false, code, message });

export async function hideSuggestion(db: pg.Pool, id: number, workflowId: number, hidden: boolean, track: Track): Promise<Result> {
  if (!(await setDismissed(db, id, workflowId, hidden))) return no('not_found', 'No such workflow in this account.');
  await track('workflow_suggestion_visibility_changed', { hidden, workflow_id: workflowId });
  return ok(null);
}

export async function saveAlertEmail(db: pg.Pool, id: number, raw: unknown, track: Track): Promise<Result<string>> {
  const email = String(raw ?? '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return no('invalid_email', 'That doesn’t look like an email address.');
  await setAlertEmail(db, id, email);
  await track('alert_email_saved');
  return ok(email);
}

/** Off, report only, or re-run once. Re-run once only on a paid plan while re-runs are enabled on the server. */
export async function saveRescueMode(db: pg.Pool, id: number, mode: unknown, track: Track, env = process.env): Promise<Result<RescueMode>> {
  if (mode !== 'off' && mode !== 'shadow' && mode !== 'rerun') return no('bad_request', 'Mode is off, shadow or rerun.');
  if (mode === 'rerun') {
    const [inst] = await installationsFor(db, [id]);
    if (!inst || !isPaid(inst.plan)) return no('plan_required', 'Re-runs need a paid plan.');
    if (env.RESCUE_RERUN !== 'on') return no('not_allowed', 'Re-runs aren’t available yet.');
  }
  await setRescueMode(db, id, mode);
  await track('rescue_mode_changed', { mode });
  return ok(mode);
}

/** Re-runs on or off for one workflow of this installation. On needs a paid plan and a workflow without blockers. */
export async function saveWorkflowRescue(db: pg.Pool, id: number, workflowId: number, on: boolean, track: Track): Promise<Result> {
  if (on) {
    const [inst] = await installationsFor(db, [id]);
    if (!inst || !isPaid(inst.plan)) return no('plan_required', 'Re-runs need a paid plan.');
  }
  if (!(await setWorkflowRescue(db, id, workflowId, on))) {
    return no(on ? 'not_allowed' : 'not_found', on ? 'No such workflow here, or something blocks re-runs for it.' : 'No such workflow in this account.');
  }
  await track('rescue_workflow_toggled', { on, workflow_id: workflowId });
  return ok(null);
}

/** Dodo's hosted checkout for the one plan this account can buy. The tier comes from the account, never the caller. */
export async function startCheckout(db: pg.Pool, id: number, interval: unknown, track: Track): Promise<Result<string>> {
  const [inst] = await installationsFor(db, [id]);
  if (!inst || !canBuy(await billingOf(db, id))) return no('not_allowed', 'This account already has a plan; use the billing portal.');
  const billingInterval: Interval = interval === 'yearly' ? 'yearly' : 'monthly';
  const url = await checkoutUrl(inst, billingInterval);
  await track('checkout_started', { interval: billingInterval, plan: paidPlanFor(inst.account_type) });
  return ok(url);
}

/** Dodo's customer portal: card, invoices, cancel. */
export async function billingPortal(db: pg.Pool, id: number, track: Track): Promise<Result<string>> {
  const { customer } = await billingOf(db, id);
  if (!customer) return no('no_customer', 'This account has no subscription to manage.');
  const url = await portalUrl(customer, id);
  await track('billing_portal_opened');
  return ok(url);
}

/** Checkout for Runner minutes. Not while a runner subscription is live: that is the runner billing portal. */
export async function startRunnerCheckout(db: pg.Pool, id: number, track: Track): Promise<Result<string>> {
  const [inst] = await installationsFor(db, [id]);
  const { rows: [r] } = await db.query('SELECT runner_subscription_status AS status FROM installations WHERE id = $1', [id]);
  if (!inst || ['active', 'past_due', 'on_hold', 'paused'].includes(r?.status ?? '')) return no('not_allowed', 'Runner billing is already set up; use the runner billing portal.');
  const url = await runnerCheckoutUrl(inst);
  await track('runner_checkout_started');
  return ok(url);
}

/** Dodo's portal for the Runner minutes subscription. */
export async function runnerPortal(db: pg.Pool, id: number, track: Track): Promise<Result<string>> {
  const { rows: [r] } = await db.query('SELECT runner_customer_id AS customer FROM installations WHERE id = $1', [id]);
  if (!r?.customer) return no('no_customer', 'This account has no runner billing to manage.');
  const url = await portalUrl(r.customer, id, 'runners');
  await track('runner_portal_opened');
  return ok(url);
}
