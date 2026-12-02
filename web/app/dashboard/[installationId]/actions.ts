'use server';
import { revalidatePath } from 'next/cache';
import { requireInstallation } from '@/lib/access';
import { hideSuggestion } from '@/lib/commands';
import { db } from '@/lib/db';
import { captureServerEvent, distinctIdFor } from '@/lib/posthog-server';

/** "Keep it on GitHub" (hide) or "Show again". Server actions are public endpoints, so access is checked here. */
export async function keepOnGitHub(installationId: number, workflowId: number, hidden: boolean) {
  const session = await requireInstallation(installationId, `/dashboard/${installationId}`);
  await hideSuggestion(db, installationId, workflowId, hidden, (e, p) => captureServerEvent(distinctIdFor(session), e, p, installationId));
  revalidatePath(`/dashboard/${installationId}`);
}
