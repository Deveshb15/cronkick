'use server';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireInstallation } from '@/lib/access';
import type { Interval } from '@/lib/billing';
import * as cmd from '@/lib/commands';
import { db } from '@/lib/db';
import { captureServerEvent, distinctIdFor } from '@/lib/posthog-server';
import type { Session } from '@/lib/session';
import { revokeToken } from '@/lib/tokens';

export type SaveState = { ok: boolean; error: string | null; email: string };

const tracker = (s: Session, id: number): cmd.Track => (e, p) => captureServerEvent(distinctIdFor(s), e, p, id);

/** Save the alert email. Server actions are public endpoints, so access is checked again here. */
export async function saveAlertEmail(id: number, _prev: SaveState, form: FormData): Promise<SaveState> {
  const session = await requireInstallation(id, `/dashboard/${id}/settings`);
  const email = String(form.get('email') ?? '').trim();
  const r = await cmd.saveAlertEmail(db, id, email, tracker(session, id));
  return r.ok ? { ok: true, error: null, email } : { ok: false, error: r.message, email };
}

/** Upgrade: to Dodo's hosted checkout for the one plan this account can buy. The tier comes from the account, not the form. */
export async function startCheckout(id: number, interval: Interval): Promise<void> {
  const session = await requireInstallation(id, `/dashboard/${id}/settings`);
  const r = await cmd.startCheckout(db, id, interval, tracker(session, id));
  redirect(r.ok ? r.value : `/dashboard/${id}/settings`);
}

/** Manage billing: Dodo's customer portal (card, invoices, cancel). */
export async function openBillingPortal(id: number): Promise<void> {
  const session = await requireInstallation(id, `/dashboard/${id}/settings`);
  const r = await cmd.billingPortal(db, id, tracker(session, id));
  redirect(r.ok ? r.value : `/dashboard/${id}/settings`);
}

/** Rescue off, report only, or re-run once. Re-run once only on a paid plan while re-runs are enabled on the server. */
export async function saveRescueMode(id: number, form: FormData): Promise<void> {
  const session = await requireInstallation(id, `/dashboard/${id}/settings`);
  await cmd.saveRescueMode(db, id, String(form.get('mode') ?? ''), tracker(session, id));
  revalidatePath(`/dashboard/${id}/settings`);
}

/** Revoke one of the signed-in user's CLI tokens; anyone else's id does nothing. */
export async function revokeCliToken(id: number, tokenId: number): Promise<void> {
  const session = await requireInstallation(id, `/dashboard/${id}/settings`);
  if (session.userId && (await revokeToken(db, session.userId, tokenId, new Date()))) {
    await captureServerEvent(distinctIdFor(session), 'cli_token_revoked', { source: 'web' });
  }
  revalidatePath(`/dashboard/${id}/settings`);
}

/** Turn re-runs on or off for one workflow. The workflow must belong to this installation and have no blockers. */
export async function saveWorkflowRescue(id: number, workflowId: number, on: boolean): Promise<void> {
  const session = await requireInstallation(id, `/dashboard/${id}/settings`);
  await cmd.saveWorkflowRescue(db, id, workflowId, on, tracker(session, id));
  revalidatePath(`/dashboard/${id}/settings`);
}
