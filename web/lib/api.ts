import type pg from 'pg';
import * as cmd from './commands.ts';
import {
  accountHealth, activity, agentWorkflows, billingOf, canBuy, dailyCells, dayBounds, exceptions, installationsFor, knownZone, overview, RANGES,
  rangesFor, rangeStats, rescueBrokeCount, rescueBySlot, rescueRuns, rescueSettings, rescueSummary, rescueWorkflows, retainedFrom, runnerSummary, stuckRuns,
  workflowHistory, type HistoryFilter, type Installation, type Range,
} from './data.ts';
import { evidenceLine, installUrl, manageReposUrl } from './format.ts';
import { GitHubError, type GitHubUser } from './github-user.ts';
import { decodeSession } from './session.ts';
import { switchPlan } from './switch.ts';
import { currentInstalls, listTokens, lookup, mintToken, revokeToken, saveGrant } from './tokens.ts';
import { isPaid, PLANS } from '../../src/plans.ts';
import { RECIPES } from '../../src/recipes.ts';
import { scheduleEvidence } from '../../src/schedule-watch.ts';

// /api/v1: everything the dashboard can read or do, as JSON, for the cronkick CLI and agents.
// Success is { data }, failure { error: { code, message } }. Same access rule as the dashboard: an installation must
// be in the caller's GitHub install list, which a token re-checks hourly (src: web/lib/tokens.ts).

export type ApiDeps = {
  db: pg.Pool;
  gh: GitHubUser;
  now: () => Date;
  track: (distinctId: string, event: string, props: Record<string, boolean | number | string>, installationId?: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
};

type Code = 'unauthenticated' | 'reauth' | 'github_rejected' | 'forbidden' | 'not_found' | 'bad_request' | 'invalid_email'
  | 'plan_required' | 'not_allowed' | 'no_customer' | 'ambiguous' | 'needs_cli_login' | 'github_unavailable';
const STATUS: Record<Code, number> = {
  unauthenticated: 401, reauth: 401, github_rejected: 401, forbidden: 403, not_found: 404, bad_request: 400, invalid_email: 400,
  plan_required: 409, not_allowed: 409, no_customer: 409, ambiguous: 409, needs_cli_login: 400, github_unavailable: 503,
};
export class ApiError extends Error {
  constructor(readonly code: Code, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

const json = (status: number, body: unknown) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
function fail(code: Code, message: string): never { throw new ApiError(code, message); }

type Principal = { userId: number; login: string; installs: number[]; tokenId: number | null; grantId: number | null };

const MESSAGES = {
  reauth: 'GitHub no longer accepts this login. Run `cronkick login` again.',
  github_unavailable: 'Couldn’t check your GitHub access right now. Try again in a minute.',
};

/** The caller, from `Authorization: Bearer ck_...` or else the dashboard's session cookie. */
async function principal(req: Request, d: ApiDeps, forceRefresh = false): Promise<Principal> {
  const now = d.now();
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (bearer) {
    const t = await lookup(d.db, bearer, now);
    if (!t) fail('unauthenticated', 'This token is unknown or revoked. Run `cronkick login`.');
    const installs = await currentInstalls(d.db, d.gh, t.grant, now, forceRefresh);
    if (installs === 'reauth' || installs === 'github_unavailable') fail(installs, MESSAGES[installs]);
    return { userId: t.grant.userId, login: t.grant.login, installs: installs, tokenId: t.tokenId, grantId: t.grant.id };
  }
  const raw = /(?:^|;\s*)cronkick_session=([^;]+)/.exec(req.headers.get('cookie') ?? '')?.[1];
  const s = decodeSession(raw, now.getTime());
  if (!s?.userId) fail('unauthenticated', 'Not logged in. Run `cronkick login`, or set CRONKICK_TOKEN.');
  // A cookie rides along on cross-site requests; writes must come from our own pages.
  if (req.method !== 'GET') {
    const origin = req.headers.get('origin');
    if (!origin || origin !== new URL((d.env ?? process.env).BASE_URL ?? 'http://localhost').origin) fail('forbidden', 'Cross-site request refused.');
  }
  return { userId: s.userId, login: s.login, installs: s.installs, tokenId: null, grantId: null };
}

async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    return b && typeof b === 'object' ? b : {};
  } catch {
    return {};
  }
}

/** `id` or account login, among the caller's installations. */
async function installation(d: ApiDeps, p: Principal, ref: string): Promise<Installation> {
  const all = await installationsFor(d.db, p.installs);
  const hit = all.find((i) => String(i.id) === ref || i.account_login.toLowerCase() === ref.toLowerCase());
  if (!hit) fail('not_found', `No account "${ref}" that you can see. Run \`cronkick orgs\`.`);
  return hit;
}

/** A workflow of this installation by id, name, file name or path; ambiguous names list the candidates. */
async function workflow(d: ApiDeps, installationId: number, ref: string): Promise<number> {
  const { rows } = await d.db.query(
    `SELECT w.id, w.name, w.path, r.full_name AS repo FROM workflows w JOIN repos r ON r.id = w.repo_id
      WHERE r.installation_id = $1 AND r.active AND w.present`, [installationId]);
  const lower = ref.toLowerCase();
  const match = rows.filter((w) => String(w.id) === ref || [w.name, w.path, w.path.split('/').pop(), `${w.repo}/${w.path}`, `${w.repo}:${w.name}`]
    .some((v: string) => v.toLowerCase() === lower));
  if (!match.length) fail('not_found', `No workflow "${ref}" in this account.`);
  if (match.length > 1) {
    throw new ApiError('ambiguous', `"${ref}" matches ${match.length} workflows; use an id.`, {
      candidates: match.map((w) => ({ id: Number(w.id), name: w.name, repo: w.repo, path: w.path })),
    });
  }
  return Number(match[0].id);
}

const unwrap = <T>(r: cmd.Result<T>): T => {
  if (!r.ok) fail(r.code, r.message);
  return r.value;
};

type Ctx = { req: Request; d: ApiDeps; q: URLSearchParams; now: Date };
type Handler = (c: Ctx, params: string[]) => Promise<unknown>;

/** With the caller and the installation in the first path parameter resolved, plus a tracker for writes. */
const inInstall = (fn: (c: Ctx & { p: Principal; inst: Installation; track: cmd.Track }, rest: string[]) => Promise<unknown>): Handler =>
  async (c, [ref, ...rest]) => {
    const p = await principal(c.req, c.d);
    const inst = await installation(c.d, p, decodeURIComponent(ref));
    const track: cmd.Track = (e, props = {}) => c.d.track(`github:${p.userId}`, e, { ...props, source: p.tokenId ? 'cli' : 'web' }, inst.id);
    return fn({ ...c, p, inst, track }, rest);
  };

const recipeSummary = ({ yaml, ...r }: (typeof RECIPES)[number]) => r;

const ROUTES: [method: string, pattern: string, Handler][] = [
  ['GET', 'meta', async ({ d }) => ({ githubClientId: (d.env ?? process.env).GITHUB_CLIENT_ID ?? null, installUrl: installUrl() })],

  // Login: the CLI ran GitHub's device flow and hands over the user's tokens once; we keep only the refresh token, encrypted.
  ['POST', 'auth/github', async ({ req, d, now }) => {
    const b = await body(req);
    const access = String(b.access_token ?? '');
    const refresh = String(b.refresh_token ?? '');
    if (!access || !refresh) fail('bad_request', 'access_token and refresh_token are required.');
    try {
      if (!(await d.gh.ownToken(access))) fail('github_rejected', 'That GitHub token wasn’t issued to Cronkick.');
      const user = await d.gh.user(access);
      const installs = await d.gh.installations(access);
      const grantId = await saveGrant(d.db, { userId: user.id, login: user.login, refresh, installs }, now);
      const t = await mintToken(d.db, grantId, String(b.name ?? 'cli'));
      await d.track(`github:${user.id}`, 'cli_login_completed', { installation_count: installs.length, source: 'cli' });
      return { token: t.token, id: t.id, login: user.login, installations: installs.length };
    } catch (e) {
      if (e instanceof GitHubError) fail(e.rejected ? 'github_rejected' : 'github_unavailable', e.rejected ? 'GitHub rejected that token.' : MESSAGES.github_unavailable);
      throw e;
    }
  }],

  ['GET', 'me', async ({ req, d }) => {
    const p = await principal(req, d);
    return { userId: p.userId, login: p.login, installations: p.installs.length, tokenId: p.tokenId };
  }],

  ['GET', 'tokens', async ({ req, d }) => listTokens(d.db, (await principal(req, d)).userId)],
  ['POST', 'tokens', async ({ req, d }) => {
    const p = await principal(req, d);
    if (!p.grantId) fail('needs_cli_login', 'New tokens come from a CLI login: run `cronkick login`, then `cronkick token create`.');
    const t = await mintToken(d.db, p.grantId, String((await body(req)).name ?? 'cli'));
    return { token: t.token, id: t.id };
  }],
  ['DELETE', 'tokens/:id', async ({ req, d, now }, [id]) => {
    const p = await principal(req, d);
    const tokenId = id === 'current' ? p.tokenId : Number(id);
    if (!tokenId || !(await revokeToken(d.db, p.userId, tokenId, now))) fail('not_found', 'No such token.');
    return { revoked: tokenId };
  }],

  // Accounts. `refresh=1` re-asks GitHub (at most every 30 s), so `cronkick install --wait` sees a new install.
  ['GET', 'installations', async ({ req, d, q, now }) => {
    const p = await principal(req, d, q.get('refresh') === '1');
    const insts = await installationsFor(d.db, p.installs);
    const health = await accountHealth(d.db, insts.map((i) => i.id), now);
    return {
      installUrl: installUrl(),
      installations: insts.map((i) => ({
        id: i.id, login: i.account_login, type: i.account_type, plan: i.plan, schedules: health.get(i.id)?.schedules ?? 0,
        health: health.get(i.id)?.health ?? 'nothing_scheduled', manageReposUrl: manageReposUrl(i),
      })),
    };
  }],

  ['GET', 'installations/:i', inInstall(async ({ d, inst, now }) => {
    const limits = PLANS[inst.plan];
    const [{ repos, totals }, recent, problems, evidence, broke] = await Promise.all([
      overview(d.db, inst.id, now), activity(d.db, inst.id, now, 20), exceptions(d.db, inst.id, now, 50), scheduleEvidence(d.db, inst.id, now), rescueBrokeCount(d.db, inst.id, now),
    ]);
    return {
      installation: { id: inst.id, login: inst.account_login, type: inst.account_type, plan: inst.plan, alertEmail: inst.alert_email, manageReposUrl: manageReposUrl(inst) },
      totals,
      repos: repos.map((r) => ({
        ...r,
        workflows: r.workflows.map(({ suggested_diff, ...w }) => ({
          ...w,
          // Still on GitHub's `schedule:`: the switch to a Cronkick marker, as the dashboard shows it.
          switch: w.status === 'ready' && suggested_diff ? {
            ...switchPlan(suggested_diff, limits.floorMinutes),
            editUrl: `https://github.com/${r.full_name}/edit/${r.default_branch}/${w.path}`,
            evidence: evidence.has(w.id) ? evidenceLine(evidence.get(w.id)!, now) : null,
          } : null,
        })),
      })),
      attention: problems,
      activity: recent,
      rescueGitHubBroke7d: broke,
    };
  })],

  ['GET', 'installations/:i/workflows/:w', inInstall(async ({ d, inst, q, now }, [ref]) => {
    const wid = await workflow(d, inst.id, decodeURIComponent(ref));
    const ranges = rangesFor(inst.plan);
    const range = (q.get('range') ?? '7d') as Range;
    if (!(range in RANGES)) fail('bad_request', `range is one of ${Object.keys(RANGES).join(', ')}.`);
    if (!ranges.includes(range)) fail('plan_required', `${PLANS[inst.plan].label} shows ${ranges.join(', ')}; upgrade for longer ranges.`);
    const tz = await knownZone(d.db, q.get('tz') ?? 'UTC');
    const h = (await workflowHistory(d.db, inst.id, wid, now))!;
    const [stats, days] = await Promise.all([
      rangeStats(d.db, wid, now, new Date(now.getTime() - RANGES[range] * 86_400_000)),
      dailyCells(d.db, inst.id, [wid], now, tz, Math.max(7, RANGES[range])).then((m) => m.get(wid) ?? []),
    ]);
    const { suggested_diff, ...w } = h.workflow;
    return {
      workflow: { ...w, id: Number(w.id), status: h.status, health: h.health, next: h.next, fileUrl: `https://github.com/${w.full_name}/blob/${w.default_branch}/${w.path}` },
      last24h: h.c24, medianDelayMs: h.medianDelayMs, filterCounts: h.filterCounts, plan: h.plan, historyDays: h.limits.historyDays,
      switch: h.status === 'ready' && suggested_diff ? switchPlan(suggested_diff, PLANS[inst.plan].floorMinutes) : null,
      range, ranges, stats, days, tz, gaps: h.gaps,
    };
  })],

  ['GET', 'installations/:i/workflows/:w/runs', inInstall(async ({ d, inst, q, now }, [ref]) => {
    const wid = await workflow(d, inst.id, decodeURIComponent(ref));
    const filter = q.get('filter') as HistoryFilter | null;
    if (filter && !['late', 'missed', 'unconfirmed', 'failed'].includes(filter)) fail('bad_request', 'filter is late, missed, unconfirmed or failed.');
    const date = (k: string) => (q.get(k) ? new Date(q.get(k)!) : undefined); // workflowHistory ignores a malformed cursor
    const tz = await knownZone(d.db, q.get('tz') ?? 'UTC');
    const asked = await dayBounds(d.db, q.get('day') ?? undefined, tz);
    const bounds = asked && asked.from < now && asked.until > (await retainedFrom(d.db, inst.id, now)) ? asked : undefined;
    const h = (await workflowHistory(d.db, inst.id, wid, now, filter ?? undefined, date('before'), q.get('before') ? undefined : date('after'), bounds))!;
    const rescued = await rescueBySlot(d.db, inst.id, h.slots.map((s) => s.id));
    return {
      runs: h.slots.map((s) => ({ ...s, rescue: rescued[s.id] ?? null })),
      // Pass these back as before= / after= for the next page, as the dashboard's pager does.
      older: h.hasOlder ? h.slots[h.slots.length - 1].due : null,
      newer: h.hasNewer ? h.slots[0].due : null,
      filterCounts: h.filterCounts, gaps: h.gaps,
    };
  })],

  ['PUT', 'installations/:i/workflows/:w/visibility', inInstall(async ({ d, req, inst, track }, [ref]) => {
    const wid = await workflow(d, inst.id, decodeURIComponent(ref));
    const hidden = (await body(req)).hidden;
    if (typeof hidden !== 'boolean') fail('bad_request', 'hidden must be true or false.');
    unwrap(await cmd.hideSuggestion(d.db, inst.id, wid, hidden as boolean, track));
    return { workflowId: wid, hidden };
  })],

  ['PUT', 'installations/:i/workflows/:w/rescue', inInstall(async ({ d, req, inst, track }, [ref]) => {
    const wid = await workflow(d, inst.id, decodeURIComponent(ref));
    const on = (await body(req)).on;
    if (typeof on !== 'boolean') fail('bad_request', 'on must be true or false.');
    unwrap(await cmd.saveWorkflowRescue(d.db, inst.id, wid, on as boolean, track));
    return { workflowId: wid, rerun: on };
  })],

  ['GET', 'installations/:i/rescue', inInstall(async ({ d, inst, q, now }) => {
    const all = q.get('all') === '1';
    const [{ rows }, stuck, { mode, checksRead }, counts] = await Promise.all([
      rescueRuns(d.db, inst.id, now, all), stuckRuns(d.db, inst.id, now), rescueSettings(d.db, inst.id), rescueSummary(d.db, inst.id, now),
    ]);
    const rerunOffered = (d.env ?? process.env).RESCUE_RERUN === 'on';
    return {
      mode, checksRead, rerunOffered, counts, runs: rows, stuck,
      workflows: rerunOffered && isPaid(inst.plan) ? await rescueWorkflows(d.db, inst.id) : [],
    };
  })],

  ['PUT', 'installations/:i/rescue/mode', inInstall(async ({ d, req, inst, track }) => (
    { mode: unwrap(await cmd.saveRescueMode(d.db, inst.id, (await body(req)).mode, track, d.env)) }
  ))],

  ['GET', 'installations/:i/recipes', inInstall(async ({ d, inst }) => ({
    workflows: await agentWorkflows(d.db, inst.id),
    recipes: RECIPES.map(recipeSummary),
  }))],

  // Public, like /recipes/<slug>: the full workflow file, ready to save as .github/workflows/cronkick-<slug>.yml.
  ['GET', 'recipes', async () => RECIPES.map(recipeSummary)],
  ['GET', 'recipes/:slug', async (_c, [slug]) => {
    const r = RECIPES.find((x) => x.slug === slug);
    if (!r) fail('not_found', `No recipe "${slug}".`);
    return { ...r, path: `.github/workflows/cronkick-${r.slug}.yml` };
  }],

  ['GET', 'installations/:i/settings', inInstall(async ({ d, inst, now }) => {
    const [billing, rescue, health] = await Promise.all([billingOf(d.db, inst.id), rescueSettings(d.db, inst.id), accountHealth(d.db, [inst.id], now)]);
    const limits = PLANS[inst.plan];
    return {
      alertEmail: inst.alert_email, plan: inst.plan, limits: { ...limits, repos: null },
      schedulesUsed: health.get(inst.id)?.schedules ?? 0,
      billing: { status: billing.status, paidThrough: billing.paidThrough, canUpgrade: canBuy(billing), hasPortal: !!billing.customer },
      rescueMode: rescue.mode, manageReposUrl: manageReposUrl(inst),
    };
  })],

  ['PUT', 'installations/:i/alert-email', inInstall(async ({ d, req, inst, track }) => (
    { alertEmail: unwrap(await cmd.saveAlertEmail(d.db, inst.id, (await body(req)).email, track)) }
  ))],
  ['POST', 'installations/:i/checkout', inInstall(async ({ d, req, inst, track }) => (
    { url: unwrap(await cmd.startCheckout(d.db, inst.id, (await body(req)).interval, track)) }
  ))],
  ['POST', 'installations/:i/portal', inInstall(async ({ d, inst, track }) => ({ url: unwrap(await cmd.billingPortal(d.db, inst.id, track)) }))],

  ['GET', 'installations/:i/runners', inInstall(async ({ d, inst, now }) => ({ ...await runnerSummary(d.db, inst.id, now), approveUrl: manageReposUrl(inst) }))],
  ['POST', 'installations/:i/runners/checkout', inInstall(async ({ d, inst, track }) => ({ url: unwrap(await cmd.startRunnerCheckout(d.db, inst.id, track)) }))],
  ['POST', 'installations/:i/runners/portal', inInstall(async ({ d, inst, track }) => ({ url: unwrap(await cmd.runnerPortal(d.db, inst.id, track)) }))],
];

function match(pattern: string, parts: string[]): string[] | null {
  const want = pattern.split('/');
  if (want.length !== parts.length) return null;
  const params: string[] = [];
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(':')) params.push(parts[i]);
    else if (want[i] !== parts[i]) return null;
  }
  return params;
}

/** Answer one /api/v1 request. `path` is what follows /api/v1/. */
export async function handle(req: Request, path: string, d: ApiDeps): Promise<Response> {
  const parts = path.split('/').filter(Boolean);
  const found = ROUTES.map(([m, p, h]) => [m, h, match(p, parts)] as const).filter(([, , params]) => params);
  const route = found.find(([m]) => m === req.method);
  if (!route) return found.length ? json(405, { error: { code: 'method_not_allowed', message: `${req.method} isn’t supported here.` } }) : json(404, { error: { code: 'not_found', message: 'No such endpoint.' } });
  try {
    const data = await route[1]({ req, d, q: new URL(req.url).searchParams, now: d.now() }, route[2]!);
    return json(req.method === 'POST' && (path === 'auth/github' || path === 'tokens') ? 201 : 200, { data });
  } catch (e) {
    if (e instanceof ApiError) return json(STATUS[e.code], { error: { code: e.code, message: e.message, ...e.extra } });
    if (e instanceof URIError) return json(400, { error: { code: 'bad_request', message: 'Malformed URL.' } });
    console.error(`api ${req.method} /api/v1/${path} failed`, e);
    return json(500, { error: { code: 'internal', message: 'Something went wrong on our side.' } });
  }
}
