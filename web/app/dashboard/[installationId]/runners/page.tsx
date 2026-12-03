import { CheckCircleIcon, ClockIcon, ExclamationTriangleIcon, PlayIcon, StopIcon, XCircleIcon } from '@heroicons/react/16/solid';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Time, Zone } from '@/components/live';
import { Button, Notice, Pill, type Tone } from '@/components/ui';
import { canSee, requireInstallation } from '@/lib/access';
import { db } from '@/lib/db';
import { installationsFor, runnerSummary, type RunnerJob } from '@/lib/data';
import { manageReposUrl } from '@/lib/format';
import { openRunnerPortal, startRunnerCheckout } from './actions';
import { RUNNER_PRICE } from '../../../../../src/runners/limits.ts';

export const dynamic = 'force-dynamic';

const container = 'mx-auto max-w-6xl px-4 sm:px-6 lg:px-10';
const link = 'font-medium text-white underline decoration-white/30 hover:decoration-white';

export async function generateMetadata({ params }: { params: Promise<{ installationId: string }> }): Promise<Metadata> {
  const id = Number((await params).installationId);
  const inst = (await canSee(id)) ? (await installationsFor(db, [id]))[0] : null;
  return { title: inst ? `Runners · ${inst.account_login}` : 'Runners' };
}

const STATE: Record<string, [tone: Tone, icon: typeof ClockIcon, word: string]> = {
  queued: ['zinc', ClockIcon, 'Waiting'], assigned: ['blue', ClockIcon, 'Starting'], running: ['blue', PlayIcon, 'Running'],
  completed: ['green', CheckCircleIcon, 'Done'], stopped_limit: ['orange', StopIcon, 'Time limit'],
  stopped_abuse: ['red', ExclamationTriangleIcon, 'Stopped'], cancelled: ['zinc', XCircleIcon, 'Cancelled'],
};

function Job({ j }: { j: RunnerJob }) {
  const [tone, icon, word] = STATE[j.state] ?? STATE.queued;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-3 sm:grid-cols-[8rem_minmax(0,1fr)_auto]">
      <span><Pill tone={tone} icon={icon}>{word}</Pill></span>
      <div className="min-w-0 max-sm:col-span-2 max-sm:row-start-2">
        <p className="truncate text-base/6 font-medium sm:text-sm/6">{j.name || 'job'} <span className="font-normal text-zinc-400">· {j.repo.split('/')[1]}</span></p>
        {j.state === 'queued' && j.reason && <p className="text-sm/6 text-zinc-400">{j.reason}</p>}
      </div>
      <p className="text-right text-sm/6 text-zinc-400 tabular-nums sm:text-[0.8125rem]/5">
        <Time iso={j.queuedAt.toISOString()} date className="text-zinc-300" />{j.minutes != null && <> · {j.minutes} min</>}
      </p>
    </li>
  );
}

export default async function Runners({ params }: { params: Promise<{ installationId: string }> }) {
  const id = Number((await params).installationId);
  const s = await requireInstallation(id, `/dashboard/${id}/runners`);
  const inst = (await installationsFor(db, s.installs)).find((i) => i.id === id)!;
  const r = await runnerSummary(db, id, new Date());
  const m = r.month;
  return (
    <div className={`${container} space-y-10 pt-8 pb-16 sm:pt-10`}>
      <header className="max-w-2xl space-y-1">
        <p className="text-[13px]/5 text-zinc-400">{inst.account_login}</p>
        <h1 className="text-2xl font-semibold tracking-tight text-balance">Runners</h1>
        <p className="text-base/7 text-pretty text-zinc-400 sm:text-sm/6">
          Fast GitHub Actions runners: 8 vCPU, a fresh machine per job, caches kept close. Set <code className="text-zinc-200">runs-on: {r.label}</code>. Times in <Zone />. <Link href="/docs/runners" className={link}>How it works</Link>
        </p>
      </header>

      {r.suspended ? (
        <Notice className="-mt-4"><p>Runners are suspended for this account because a job looked like crypto mining. Your schedules are not affected. Reply to the email we sent to appeal.</p></Notice>
      ) : !r.access && (
        <Notice className="-mt-4">
          <p>Runners need one more permission: GitHub’s <b className="font-medium text-white">Administration</b> access, used only to register a one-job runner on a repo. Everything else in Cronkick works without it. <a href={manageReposUrl(inst)} target="_blank" rel="noreferrer" className={link}>Review and accept on GitHub ↗</a></p>
        </Notice>
      )}

      <section aria-labelledby="usage" className="grid gap-4 sm:grid-cols-3">
        <h2 id="usage" className="sr-only">This month</h2>
        <div className="rounded-xl p-4 inset-ring inset-ring-white/10">
          <p className="text-[13px]/5 text-zinc-400">Free minutes left</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums">{m.freeLeft.toLocaleString()}<span className="text-sm font-normal text-zinc-400"> of {m.freeMinutes.toLocaleString()}</span></p>
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-brand-500" style={{ width: `${Math.min(100, (m.freeUsed / m.freeMinutes) * 100)}%` }} /></div>
        </div>
        <div className="rounded-xl p-4 inset-ring inset-ring-white/10">
          <p className="text-[13px]/5 text-zinc-400">Paid minutes this month</p>
          <p className="mt-1 text-2xl font-semibold tabular-nums">{m.meteredMinutes.toLocaleString()}<span className="text-sm font-normal text-zinc-400"> · ${m.cost.toFixed(2)}</span></p>
          <p className="mt-2 text-sm/6 text-zinc-400">${RUNNER_PRICE} a minute after the free ones.</p>
        </div>
        <div className="rounded-xl p-4 inset-ring inset-ring-white/10">
          <p className="text-[13px]/5 text-zinc-400">Limits</p>
          <p className="mt-1 text-base/7 sm:text-sm/6">{r.limits.concurrent} jobs at once · {r.limits.minutes} min per job</p>
          <div className="mt-3">
            {r.paid
              ? <form action={openRunnerPortal.bind(null, id)}><Button type="submit">Runner billing</Button></form>
              : <form action={startRunnerCheckout.bind(null, id)}><Button type="submit" variant="primary">Add a card</Button></form>}
          </div>
        </div>
      </section>

      <section aria-labelledby="jobs">
        <h2 id="jobs" className="text-base/6 font-semibold">Recent jobs {r.running > 0 && <span className="font-normal text-zinc-400">· {r.running} running</span>}</h2>
        <div className="mt-3">
          {r.jobs.length ? (
            <ul role="list" className="divide-y divide-white/5 rounded-xl inset-ring inset-ring-white/10">{r.jobs.map((j) => <Job key={j.id} j={j} />)}</ul>
          ) : (
            <div className="rounded-xl px-4 py-5 text-base/7 text-zinc-300 inset-ring inset-ring-white/10 sm:text-sm/6">
              <p>No jobs yet. In a workflow, change <code className="text-zinc-200">runs-on: ubuntu-latest</code> to <code className="text-zinc-200">runs-on: {r.label}</code> and push.</p>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
