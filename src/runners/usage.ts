import type { Deps } from '../deps.ts';

export type UsageEvent = { event_id: string; customer_id: string; event_name: string; timestamp: string; metadata: { minutes: number } };
/** Sends usage events to Dodo; throws on a non-2xx so they are retried. */
export type Ingest = (events: UsageEvent[]) => Promise<void>;

/** The Dodo meter's event name; the meter sums metadata.minutes at $0.006 each, with no free threshold (Cronkick counts free minutes). */
export const METER_EVENT = 'runner.minutes';

export function dodoIngest(apiKey: string, live: boolean): Ingest {
  return async (events) => {
    const res = await fetch(`https://${live ? 'live' : 'test'}.dodopayments.com/events/ingest`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Dodo ingest answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  };
}

/**
 * Report metered minutes. The GitHub job id is the event id, so a retry after a lost answer is not billed twice. Dodo
 * rejects timestamps older than an hour, so events carry the send time. Only jobs from the last 7 days: an older one that
 * still fails needs a person, not another retry.
 */
export async function sendUsage(deps: Deps, ingest: Ingest): Promise<number> {
  const now = deps.now();
  const { rows } = await deps.db.query(
    `SELECT j.id, j.metered_minutes, i.runner_customer_id FROM runner_jobs j JOIN installations i ON i.id = j.installation_id
      WHERE j.metered_minutes > 0 AND j.usage_sent_at IS NULL AND i.runner_customer_id IS NOT NULL AND j.completed_at > $1
      ORDER BY j.completed_at LIMIT 100`,
    [new Date(now.getTime() - 7 * 86_400_000)]);
  // One event per request: a rejected event (say, a cancelled customer) must not hold back everyone else's.
  const failed: string[] = [];
  let sent = 0;
  for (const r of rows) {
    try {
      await ingest([{ event_id: `runner-job-${r.id}`, customer_id: r.runner_customer_id, event_name: METER_EVENT, timestamp: now.toISOString(), metadata: { minutes: r.metered_minutes } }]);
    } catch (e) {
      failed.push(`job ${r.id}: ${(e as Error).message}`);
      continue;
    }
    await deps.db.query('UPDATE runner_jobs SET usage_sent_at = $2 WHERE id = $1', [r.id, now]);
    sent++;
  }
  if (failed.length) throw new Error(`Runner usage not sent for ${failed.length} job(s), retried next minute. ${failed.slice(0, 3).join('; ')}`);
  return sent;
}
