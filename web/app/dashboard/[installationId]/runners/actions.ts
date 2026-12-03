'use server';
import { redirect } from 'next/navigation';
import { requireInstallation } from '@/lib/access';
import * as cmd from '@/lib/commands';
import { db } from '@/lib/db';
import { captureServerEvent, distinctIdFor } from '@/lib/posthog-server';

/** Add a card for Runner minutes: Dodo's hosted checkout. Server actions are public endpoints, so access is checked here. */
export async function startRunnerCheckout(id: number): Promise<void> {
  const session = await requireInstallation(id, `/dashboard/${id}/runners`);
  const r = await cmd.startRunnerCheckout(db, id, (e, p) => captureServerEvent(distinctIdFor(session), e, p, id));
  redirect(r.ok ? r.value : `/dashboard/${id}/runners`);
}

/** Runner billing: Dodo's portal for the Runner minutes subscription. */
export async function openRunnerPortal(id: number): Promise<void> {
  const session = await requireInstallation(id, `/dashboard/${id}/runners`);
  const r = await cmd.runnerPortal(db, id, (e, p) => captureServerEvent(distinctIdFor(session), e, p, id));
  redirect(r.ok ? r.value : `/dashboard/${id}/runners`);
}
