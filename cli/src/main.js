import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import { parseArgs } from 'node:util';
import { api, CliError, EXIT, loadConfig, saveConfig } from './client.js';
import { deviceLogin } from './login.js';

const HELP = `cronkick: Cronkick from your terminal (https://cronkick.xyz/docs/cli)

Account
  login [--name <n>] [--with-token]   Log in with GitHub (or read a token from stdin)
  logout                              Revoke this machine's token and forget it
  whoami                              Who the token acts as
  token list | create [--name <n>] | revoke <id>
  orgs [--refresh]                    GitHub accounts Cronkick is installed on
  use <org>                           Default account for the commands below
  install [--wait]                    Install Cronkick on another GitHub account
  repos                               Choose which repositories Cronkick can see

Schedules (account from --org, CRONKICK_ORG, \`use\`, or your only one)
  status [--attention]                Health, next kick, every workflow
  runs [<workflow>] [--filter late|missed|unconfirmed|failed] [--before <iso>] [--after <iso>] [--day YYYY-MM-DD]
  workflow <workflow> [--range 24h|7d|30d|90d]
  switch hide|show <workflow>         Keep a workflow on GitHub's schedule, or list it again

Rescue and recipes
  rescue [--all]                      Failed runs GitHub broke, stuck runs
  rescue mode off|shadow|rerun
  rescue enable|disable <workflow>    Let Rescue re-run this workflow (paid plans)
  recipes                             Agent workflows here and the recipe catalog
  recipe <slug> [--write]             Print a recipe's workflow file (or write it into .github/workflows)

Runners (runs-on: cronkick-4vcpu)
  runners                             Access, minutes used and left, cost, recent jobs
  runners checkout                    Add a card for minutes past the free 1,000
  runners portal                      Runner billing: card, invoices, cancel

Settings and billing
  settings                            Alert email, plan, usage
  settings alert-email <email>
  billing                             Plan and subscription
  upgrade [--yearly] [--wait]         Open checkout for this account's paid plan
  billing portal                      Card, invoices, cancel

Global: --json (data on stdout, error object on failure), --org <id|login>, --url <base>, --no-open, -h
Exit codes: 0 ok, 1 error, 2 usage, 3 not logged in, 4 not found, 5 blocked by plan or rule, 6 unavailable, retry`;

const OPTIONS = {
  json: { type: 'boolean' }, org: { type: 'string' }, url: { type: 'string' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  name: { type: 'string' }, 'with-token': { type: 'boolean' }, refresh: { type: 'boolean' }, wait: { type: 'boolean' }, attention: { type: 'boolean' },
  filter: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' }, day: { type: 'string' }, tz: { type: 'string' },
  range: { type: 'string' }, all: { type: 'boolean' }, yearly: { type: 'boolean' }, write: { type: 'boolean' },
};

const enc = encodeURIComponent;
const usage = (msg) => new CliError(`${msg}\nRun \`cronkick --help\` for usage.`, EXIT.usage, { code: 'usage', message: msg });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Plain columns for people; agents use --json. */
function table(rows, cols) {
  if (!rows.length) return '(none)';
  const cells = rows.map((r) => cols.map(([, f]) => String(f(r) ?? '')));
  const w = cols.map(([h], i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (c) => c.map((v, i) => v.padEnd(w[i])).join('  ').trimEnd();
  return [line(cols.map(([h]) => h)), ...cells.map(line)].join('\n');
}
const ago = (iso) => (iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '');
const ms = (n) => (n == null ? '' : n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`);

/**
 * @param {string[]} argv
 * @param {{ out: (s: string) => void, err: (s: string) => void, env: Record<string, string | undefined>, stdin: AsyncIterable<string | Buffer> }} [io]
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, io = { out: (s) => { process.stdout.write(`${s}\n`); }, err: (s) => { process.stderr.write(`${s}\n`); }, env: process.env, stdin: process.stdin }) {
  let flags;
  let pos;
  try {
    ({ values: flags, positionals: pos } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }));
  } catch (e) {
    io.err(`${e.message}\nRun \`cronkick --help\` for usage.`);
    return EXIT.usage;
  }
  if (flags.help || !pos.length) { io.out(HELP); return pos.length || flags.help ? EXIT.ok : EXIT.usage; }

  const cfg = await loadConfig(io.env);
  if (flags.url) cfg.url = flags.url.replace(/\/+$/, '');
  const open = (url) => {
    io.err(url);
    if (flags['no-open'] || io.env.CI) return;
    const [cmd, ...args] = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url];
    try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
  };
  // Prints `data` as JSON with --json, else the human text.
  const show = (data, human) => io.out(flags.json ? JSON.stringify(data, null, 2) : human(data));

  /** The account: --org, CRONKICK_ORG, `cronkick use`, or the only one there is. */
  const org = async () => {
    const ref = flags.org ?? cfg.org;
    if (ref) return enc(ref);
    const { installations } = await api(cfg, 'GET', 'installations');
    if (installations.length === 1) return String(installations[0].id);
    if (!installations.length) throw new CliError('Cronkick isn’t installed on any GitHub account you can see. Run `cronkick install`.', EXIT.notFound);
    throw usage(`You can see ${installations.length} accounts (${installations.map((i) => i.login).join(', ')}); pass --org or run \`cronkick use <org>\`.`);
  };
  const need = (v, what) => { if (!v) throw usage(`Missing ${what}.`); return v; };

  const [cmd, ...args] = pos;
  try {
    switch (cmd) {
      case 'login': {
        let r;
        if (flags['with-token']) {
          let raw = '';
          for await (const chunk of io.stdin) raw += chunk;
          const token = raw.trim();
          const me = await api({ ...cfg, token }, 'GET', 'me');
          r = { token, login: me.login, installations: me.installations };
        } else {
          r = await deviceLogin(cfg, { name: flags.name ?? `cli on ${hostname()}`, say: io.err, open });
        }
        const path = await saveConfig({ token: r.token, url: cfg.url === 'https://cronkick.xyz' ? null : cfg.url }, io.env);
        show({ login: r.login, installations: r.installations, config: path }, (d) => `Logged in as ${d.login} (${d.installations} account${d.installations === 1 ? '' : 's'}). Token saved to ${d.config}.`);
        return EXIT.ok;
      }
      case 'logout': {
        if (cfg.token) await api(cfg, 'DELETE', 'tokens/current').catch((e) => { if (e.exit !== EXIT.auth) throw e; });
        await saveConfig({ token: null }, io.env);
        show({ loggedOut: true }, () => (io.env.CRONKICK_TOKEN ? 'Token revoked. CRONKICK_TOKEN is still set in your environment.' : 'Logged out.'));
        return EXIT.ok;
      }
      case 'whoami':
        show(await api(cfg, 'GET', 'me'), (d) => `${d.login} · ${d.installations} account${d.installations === 1 ? '' : 's'} · ${cfg.url}`);
        return EXIT.ok;
      case 'token': {
        const [sub, id] = args;
        if (sub === 'list' || !sub) show(await api(cfg, 'GET', 'tokens'), (d) => table(d, [['ID', (t) => t.id], ['NAME', (t) => t.name], ['TOKEN', (t) => `${t.prefix}…`], ['CREATED', (t) => ago(t.createdAt)], ['LAST USED', (t) => ago(t.lastUsedAt) || 'never']]));
        else if (sub === 'create') show(await api(cfg, 'POST', 'tokens', { name: flags.name ?? 'ci' }), (d) => `${d.token}\nShown once. Use it as CRONKICK_TOKEN; revoke with \`cronkick token revoke ${d.id}\`.`);
        else if (sub === 'revoke') show(await api(cfg, 'DELETE', `tokens/${enc(need(id, 'token id'))}`), (d) => `Revoked token ${d.revoked}.`);
        else throw usage(`Unknown: token ${sub}`);
        return EXIT.ok;
      }
      case 'orgs':
        show(await api(cfg, 'GET', `installations${flags.refresh ? '?refresh=1' : ''}`), (d) => table(d.installations, [['ID', (i) => i.id], ['ACCOUNT', (i) => i.login], ['TYPE', (i) => i.type], ['PLAN', (i) => i.plan], ['SCHEDULES', (i) => i.schedules], ['HEALTH', (i) => i.health]]));
        return EXIT.ok;
      case 'use': {
        const ref = need(args[0], 'account (id or login)');
        const { installations } = await api(cfg, 'GET', 'installations');
        const hit = installations.find((i) => String(i.id) === ref || i.login.toLowerCase() === ref.toLowerCase());
        if (!hit) throw new CliError(`No account "${ref}" that you can see. Run \`cronkick orgs\`.`, EXIT.notFound, { code: 'not_found' });
        await saveConfig({ org: hit.login }, io.env);
        show({ org: hit.login, id: hit.id }, (d) => `Using ${d.org}.`);
        return EXIT.ok;
      }
      case 'install': {
        const before = await api(cfg, 'GET', 'installations');
        open(before.installUrl);
        if (!flags.wait) { show({ url: before.installUrl }, () => 'Install Cronkick on GitHub, then run `cronkick orgs --refresh`.'); return EXIT.ok; }
        io.err('Waiting for the install to show up (up to 10 minutes)…');
        const seen = new Set(before.installations.map((i) => i.id));
        for (const end = Date.now() + 10 * 60_000; Date.now() < end;) {
          await sleep(Number(io.env.CRONKICK_POLL_MS ?? 5000));
          const added = (await api(cfg, 'GET', 'installations?refresh=1')).installations.filter((i) => !seen.has(i.id));
          if (added.length) { show({ installed: added }, (d) => d.installed.map((i) => `Installed on ${i.login} (${i.id}).`).join('\n')); return EXIT.ok; }
        }
        throw new CliError('No new install after 10 minutes.', EXIT.unavailable, { code: 'timeout' });
      }
      case 'repos': {
        const d = await api(cfg, 'GET', `installations/${await org()}/settings`);
        open(d.manageReposUrl);
        show({ url: d.manageReposUrl }, () => 'Choose repositories on GitHub; Cronkick picks up the change within a minute.');
        return EXIT.ok;
      }
      case 'status': {
        const d = await api(cfg, 'GET', `installations/${await org()}`);
        if (flags.attention) {
          show(d.attention, (a) => table(a.items, [['DUE', (x) => ago(x.due)], ['WHY', (x) => x.reason], ['REPO', (x) => x.repo], ['WORKFLOW', (x) => x.workflow], ['RUN', (x) => x.runUrl]]) + (a.more ? `\n…and ${a.more} more` : ''));
          return EXIT.ok;
        }
        show(d, (x) => {
          const t = x.totals;
          const head = `${x.installation.login} · ${x.installation.plan} · ${t.verdict} · ${t.activeSchedules} active schedule${t.activeSchedules === 1 ? '' : 's'}`
            + `\nLast 24h: ${t.c24.due} due, ${t.c24.onTime} on time, ${t.c24.late} late, ${t.c24.refused + t.c24.gaveUp} missed, ${t.c24.failed} failed · median delay ${ms(t.medianDelayMs) || '–'}`
            + (t.nextKick ? `\nNext: ${t.nextKick.repo} ${t.nextKick.workflow} at ${ago(t.nextKick.due)}` : '');
          const rows = x.repos.flatMap((r) => r.workflows.map((w) => ({ ...w, repo: r.full_name })));
          return `${head}\n\n${table(rows, [['ID', (w) => w.id], ['REPO', (w) => w.repo], ['WORKFLOW', (w) => w.name], ['STATUS', (w) => w.status], ['HEALTH', (w) => w.health], ['NEXT', (w) => ago(w.nextDue)]])}`
            + (x.attention.items.length ? `\n\n${x.attention.items.length + x.attention.more} need attention: \`cronkick status --attention\`` : '');
        });
        return EXIT.ok;
      }
      case 'runs': {
        const o = await org();
        if (!args[0]) {
          show((await api(cfg, 'GET', `installations/${o}`)).activity, (a) => table(a, [['DUE', (x) => ago(x.due)], ['REPO', (x) => x.repo], ['WORKFLOW', (x) => x.workflow], ['STATE', (x) => x.display], ['DELAY', (x) => ms(x.sendDelayMs)], ['RESULT', (x) => x.conclusion]]));
          return EXIT.ok;
        }
        const q = new URLSearchParams(Object.entries({ filter: flags.filter, before: flags.before, after: flags.after, day: flags.day, tz: flags.tz }).filter(([, v]) => v));
        const d = await api(cfg, 'GET', `installations/${o}/workflows/${enc(args[0])}/runs${q.size ? `?${q}` : ''}`);
        show(d, (x) => table(x.runs, [['DUE', (r) => ago(r.due)], ['STATE', (r) => r.display], ['DELAY', (r) => ms(r.sendDelayMs)], ['RESULT', (r) => r.conclusion], ['RESCUE', (r) => r.rescue], ['RUN', (r) => r.runUrl]])
          + (x.older ? `\nOlder: --before ${x.older}` : '') + (x.newer ? `\nNewer: --after ${x.newer}` : ''));
        return EXIT.ok;
      }
      case 'workflow': {
        const q = new URLSearchParams(Object.entries({ range: flags.range, tz: flags.tz }).filter(([, v]) => v));
        const d = await api(cfg, 'GET', `installations/${await org()}/workflows/${enc(need(args[0], 'workflow'))}${q.size ? `?${q}` : ''}`);
        show(d, (x) => [
          `${x.workflow.full_name} · ${x.workflow.name} (${x.workflow.path})`,
          `Status ${x.workflow.status} · health ${x.workflow.health}${x.workflow.next ? ` · next ${ago(x.workflow.next)}` : ''}`,
          `Schedules: ${x.workflow.schedules.map((s) => `"${s.cron}" ${s.tz} (${s.status})`).join(', ') || 'none'}`,
          ...x.workflow.flags.map((f) => `Needs a fix${f.line ? ` (line ${f.line})` : ''}: ${f.message}`),
          `${x.range}: ${x.stats.c.due} due, ${x.stats.c.onTime} on time, ${x.stats.c.late} late · p50 ${ms(x.stats.p50) || '–'}, p95 ${ms(x.stats.p95) || '–'}`,
          ...(x.switch ? ['', 'Still on GitHub’s schedule. Replace', x.switch.before, 'with', x.switch.after] : []),
        ].join('\n'));
        return EXIT.ok;
      }
      case 'switch': {
        const [sub, wf] = args;
        if (sub !== 'hide' && sub !== 'show') throw usage('switch hide|show <workflow>');
        const d = await api(cfg, 'PUT', `installations/${await org()}/workflows/${enc(need(wf, 'workflow'))}/visibility`, { hidden: sub === 'hide' });
        show(d, (x) => (x.hidden ? 'Hidden: it stays on GitHub’s schedule.' : 'Listed again as ready to switch.'));
        return EXIT.ok;
      }
      case 'rescue': {
        const [sub, arg] = args;
        const o = await org();
        if (sub === 'mode') {
          show(await api(cfg, 'PUT', `installations/${o}/rescue/mode`, { mode: need(arg, 'mode (off, shadow or rerun)') }), (d) => `Rescue mode: ${d.mode}.`);
        } else if (sub === 'enable' || sub === 'disable') {
          show(await api(cfg, 'PUT', `installations/${o}/workflows/${enc(need(arg, 'workflow'))}/rescue`, { on: sub === 'enable' }), (d) => `Re-runs ${d.rerun ? 'on' : 'off'} for workflow ${d.workflowId}.`);
        } else if (!sub) {
          show(await api(cfg, 'GET', `installations/${o}/rescue${flags.all ? '?all=1' : ''}`), (d) => `Mode: ${d.mode}${d.checksRead ? '' : ' (Checks: read not approved)'}\n\n`
            + table(d.runs, [['COMPLETED', (r) => ago(r.completedAt)], ['REPO', (r) => r.repo], ['WORKFLOW', (r) => r.workflow], ['VERDICT', (r) => r.verdict], ['STATE', (r) => r.state], ['RUN', (r) => r.runUrl]])
            + (d.stuck.length ? `\n\nStuck in GitHub’s queue:\n${table(d.stuck, [['SENT', (r) => ago(r.firedAt)], ['REPO', (r) => r.repo], ['WORKFLOW', (r) => r.workflow], ['RUN', (r) => r.runUrl]])}` : ''));
        } else throw usage(`Unknown: rescue ${sub}`);
        return EXIT.ok;
      }
      case 'recipes': {
        const d = await api(cfg, 'GET', `installations/${await org()}/recipes`);
        show(d, (x) => `Agent workflows here:\n${table(x.workflows, [['REPO', (w) => w.repo], ['WORKFLOW', (w) => w.name], ['AGENT', (w) => w.agent], ['LAST REPORT', (w) => ago(w.receiptAt)]])}`
          + `\n\nRecipes (\`cronkick recipe <slug>\`):\n${table(x.recipes, [['SLUG', (r) => r.slug], ['ENGINE', (r) => r.engine], ['WHAT', (r) => r.blurb]])}`);
        return EXIT.ok;
      }
      case 'recipe': {
        const slug = need(args[0], 'recipe slug');
        if (!/^[a-z0-9-]+$/.test(slug)) throw usage(`Not a recipe slug: ${slug}`);
        const r = await api(cfg, 'GET', `recipes/${slug}`, undefined, { auth: false });
        if (flags.write) {
          // The path is ours, never the server's, so a wrong --url can't write outside .github/workflows.
          const path = `.github/workflows/cronkick-${slug}.yml`;
          const { mkdir, writeFile } = await import('node:fs/promises');
          await mkdir('.github/workflows', { recursive: true });
          await writeFile(path, r.yaml, { flag: 'wx' }).catch((e) => { throw new CliError(e.code === 'EEXIST' ? `${path} already exists.` : e.message, EXIT.blocked, { code: 'exists' }); });
          show({ path, secrets: r.secrets }, (d) => `Wrote ${d.path}. Add these repository secrets: ${d.secrets.join(', ') || 'none'}. Commit and push to schedule it.`);
        } else if (flags.json) show(r, () => '');
        else io.out(r.yaml);
        return EXIT.ok;
      }
      case 'settings': {
        const o = await org();
        if (args[0] === 'alert-email') show(await api(cfg, 'PUT', `installations/${o}/alert-email`, { email: need(args[1], 'email') }), (d) => `Alert email: ${d.alertEmail}`);
        else if (!args[0]) show(await api(cfg, 'GET', `installations/${o}/settings`), (d) => `Plan ${d.plan} · ${d.schedulesUsed} of ${d.limits.schedules} schedules · every ${d.limits.floorMinutes} min or slower · ${d.limits.historyDays} days history\nAlert email: ${d.alertEmail ?? 'not set'}\nRescue: ${d.rescueMode}`);
        else throw usage(`Unknown: settings ${args[0]}`);
        return EXIT.ok;
      }
      case 'billing': {
        const o = await org();
        if (args[0] === 'portal') {
          const d = await api(cfg, 'POST', `installations/${o}/portal`);
          open(d.url);
          show(d, () => 'Opened the billing portal.');
        } else if (!args[0]) {
          show((await api(cfg, 'GET', `installations/${o}/settings`)), (d) => `Plan ${d.plan}${d.billing.status ? ` · ${d.billing.status}` : ''}${d.billing.paidThrough ? ` · paid through ${ago(d.billing.paidThrough)}` : ''}${d.billing.canUpgrade ? '\nUpgrade: `cronkick upgrade`' : ''}`);
        } else throw usage(`Unknown: billing ${args[0]}`);
        return EXIT.ok;
      }
      case 'runners': {
        const o = await org();
        if (args[0] === 'checkout' || args[0] === 'portal') {
          const d = await api(cfg, 'POST', `installations/${o}/runners/${args[0]}`);
          open(d.url);
          show(d, () => (args[0] === 'checkout' ? 'Checkout opened; metered minutes start when it completes.' : 'Opened the runner billing portal.'));
        } else if (!args[0]) {
          show(await api(cfg, 'GET', `installations/${o}/runners`), (d) => [
            d.suspended ? 'Runners are suspended for this account.' : !d.access ? `Runner access not approved. Accept it here: ${d.approveUrl}` : `Use runs-on: ${d.label}`,
            `This month: ${d.month.freeUsed} of ${d.month.freeMinutes} free minutes used, ${d.month.meteredMinutes} paid minutes ($${d.month.cost.toFixed(2)})${d.paid ? '' : ' · add a card: `cronkick runners checkout`'}`,
            `Limits: ${d.limits.concurrent} jobs at once, ${d.limits.minutes} min per job · running now: ${d.running}`,
            '',
            table(d.jobs, [['QUEUED', (j) => ago(j.queuedAt)], ['REPO', (j) => j.repo], ['JOB', (j) => j.name], ['STATE', (j) => j.state], ['MIN', (j) => j.minutes ?? ''], ['WHY WAITING', (j) => (j.state === 'queued' ? j.reason ?? '' : '')]]),
          ].join('\n'));
        } else throw usage(`Unknown: runners ${args[0]}`);
        return EXIT.ok;
      }
      case 'upgrade': {
        const o = await org();
        const d = await api(cfg, 'POST', `installations/${o}/checkout`, { interval: flags.yearly ? 'yearly' : 'monthly' });
        open(d.url);
        if (!flags.wait) { show(d, () => 'Checkout opened; your plan changes when payment completes.'); return EXIT.ok; }
        io.err('Waiting for the payment (up to 15 minutes)…');
        for (const end = Date.now() + 15 * 60_000; Date.now() < end;) {
          await sleep(Number(io.env.CRONKICK_POLL_MS ?? 5000));
          const s = await api(cfg, 'GET', `installations/${o}/settings`);
          if (s.plan !== 'free') { show({ plan: s.plan }, (x) => `You’re on ${x.plan}.`); return EXIT.ok; }
        }
        throw new CliError('Payment not confirmed after 15 minutes.', EXIT.unavailable, { code: 'timeout' });
      }
      default:
        throw usage(`Unknown command: ${cmd}`);
    }
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    if (flags.json) io.out(JSON.stringify({ error: e.error ?? { code: 'error', message: e.message } }, null, 2));
    io.err(`cronkick: ${e.message}`);
    if (e.error?.candidates) io.err(table(e.error.candidates, [['ID', (c) => c.id], ['REPO', (c) => c.repo], ['NAME', (c) => c.name], ['PATH', (c) => c.path]]));
    return e.exit;
  }
}
