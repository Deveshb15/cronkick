import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { main } from '../cli/src/main.js';
import { deviceLogin } from '../cli/src/login.js';

type Reply = [status: number, body: unknown];
let routes: Record<string, (req: IncomingMessage, body: any) => Reply>;
const seen: { method: string; path: string; auth?: string; body: any }[] = [];
let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : undefined;
    const key = `${req.method} ${req.url}`;
    seen.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, body });
    const [status, out] = routes[key]?.(req, body) ?? [404, { error: { code: 'not_found', message: `stub has no ${key}` } }];
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());

let home: string;
beforeEach(async () => {
  routes = {};
  seen.length = 0;
  home = await mkdtemp(join(tmpdir(), 'cronkick-cli-'));
});

async function run(args: string[], env: Record<string, string> = {}, stdin = '') {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main([...args, '--no-open'], {
    out: (s: string) => out.push(s), err: (s: string) => err.push(s),
    env: { XDG_CONFIG_HOME: home, CRONKICK_URL: url, CRONKICK_POLL_MS: '1', ...env }, stdin: Readable.from([stdin]),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const one = { installUrl: 'https://github.com/apps/cronkick/installations/new', installations: [{ id: 1, login: 'acme', type: 'Organization', plan: 'free', schedules: 2, health: 'on_time' }] };

test('--json prints exactly the API data; the token goes in the Authorization header', async () => {
  routes['GET /api/v1/installations'] = () => [200, { data: one }];
  const r = await run(['orgs', '--json'], { CRONKICK_TOKEN: 'ck_t' });
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual(one);
  expect(seen[0].auth).toBe('Bearer ck_t');
});

test('API errors map to exit codes, and --json prints the error object', async () => {
  const cases: [number, string, number][] = [[401, 'reauth', 3], [404, 'not_found', 4], [409, 'plan_required', 5], [409, 'ambiguous', 2], [503, 'github_unavailable', 6]];
  for (const [status, code, exit] of cases) {
    routes['GET /api/v1/me'] = () => [status, { error: { code, message: `msg ${code}` } }];
    const r = await run(['whoami', '--json'], { CRONKICK_TOKEN: 'ck_t' });
    expect([r.code, JSON.parse(r.out).error.code]).toEqual([exit, code]);
    expect(r.err).toContain(`msg ${code}`);
  }
});

test('no token: exit 3 without a network call; unreachable server: exit 6', async () => {
  expect((await run(['whoami'])).code).toBe(3);
  expect(seen).toHaveLength(0);
  expect((await run(['whoami'], { CRONKICK_TOKEN: 'ck_t', CRONKICK_URL: 'http://127.0.0.1:1' })).code).toBe(6);
});

test('bad usage exits 2', async () => {
  expect((await run(['frobnicate'], { CRONKICK_TOKEN: 'ck_t' })).code).toBe(2);
  expect((await run(['orgs', '--bogus'])).code).toBe(2);
  expect((await run([])).code).toBe(2);
  expect((await run(['--help'])).code).toBe(0);
});

test('the account defaults to the only one; several need --org', async () => {
  routes['GET /api/v1/installations'] = () => [200, { data: one }];
  routes['GET /api/v1/installations/1/settings'] = () => [200, { data: { plan: 'free', schedulesUsed: 2, limits: { schedules: 3, floorMinutes: 15, historyDays: 7 }, alertEmail: null, rescueMode: 'shadow' } }];
  expect((await run(['settings'], { CRONKICK_TOKEN: 'ck_t' })).out).toContain('2 of 3 schedules');
  routes['GET /api/v1/installations'] = () => [200, { data: { ...one, installations: [...one.installations, { ...one.installations[0], id: 2, login: 'beta' }] } }];
  expect((await run(['settings'], { CRONKICK_TOKEN: 'ck_t' })).code).toBe(2);
  routes['GET /api/v1/installations/beta/settings'] = routes['GET /api/v1/installations/1/settings'];
  expect((await run(['settings', '--org', 'beta'], { CRONKICK_TOKEN: 'ck_t' })).code).toBe(0);
});

test('writes send the right body', async () => {
  routes['PUT /api/v1/installations/acme/rescue/mode'] = (_r, b) => [200, { data: { mode: b.mode } }];
  routes['PUT /api/v1/installations/acme/workflows/acme%2Fapp%3Anightly/visibility'] = (_r, b) => [200, { data: { workflowId: 100, hidden: b.hidden } }];
  expect((await run(['rescue', 'mode', 'off', '--org', 'acme'], { CRONKICK_TOKEN: 'ck_t' })).out).toBe('Rescue mode: off.');
  expect((await run(['switch', 'hide', 'acme/app:nightly', '--org', 'acme', '--json'], { CRONKICK_TOKEN: 'ck_t' })).code).toBe(0);
  expect(seen.map((s) => s.body)).toEqual([{ mode: 'off' }, { hidden: true }]);
});

test('login --with-token checks the token, then saves it in a 0600 config file', async () => {
  routes['GET /api/v1/me'] = (req) => (req.headers.authorization === 'Bearer ck_stdin' ? [200, { data: { login: 'octo', installations: 1 } }] : [401, { error: { code: 'unauthenticated', message: 'no' } }]);
  const r = await run(['login', '--with-token'], {}, 'ck_stdin\n');
  expect(r.code).toBe(0);
  const path = join(home, 'cronkick', 'config.json');
  expect(JSON.parse(await readFile(path, 'utf8')).token).toBe('ck_stdin');
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await run(['whoami'])).out).toContain('octo');
});

test('install --wait polls until a new account appears', async () => {
  let calls = 0;
  routes['GET /api/v1/installations'] = () => [200, { data: one }];
  routes['GET /api/v1/installations?refresh=1'] = () => [200, { data: ++calls < 3 ? one : { ...one, installations: [...one.installations, { ...one.installations[0], id: 9, login: 'new-org' }] } }];
  const r = await run(['install', '--wait', '--json'], { CRONKICK_TOKEN: 'ck_t' });
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out).installed.map((i: { id: number }) => i.id)).toEqual([9]);
});

test('device login: waits through pending and slow_down, then exchanges the GitHub tokens', async () => {
  let polls = 0;
  routes['GET /api/v1/meta'] = () => [200, { data: { githubClientId: 'Iv1.x' } }];
  routes['POST /login/device/code'] = () => [200, { device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 1, expires_in: 60 }];
  routes['POST /login/oauth/access_token'] = () => {
    polls++;
    return [200, polls === 1 ? { error: 'authorization_pending' } : polls === 2 ? { error: 'slow_down', interval: 2 } : { access_token: 'gha', refresh_token: 'ghr' }];
  };
  routes['POST /api/v1/auth/github'] = (_r, b) => [201, { data: { token: 'ck_new', login: 'octo', installations: 1, got: b } }];
  const said: string[] = [];
  const r = await deviceLogin({ url, token: null }, { name: 'test', say: (s: string) => said.push(s), open: () => {}, github: url, pollScale: 0.001 });
  expect(r.token).toBe('ck_new');
  expect(r.got).toEqual({ access_token: 'gha', refresh_token: 'ghr', name: 'test' });
  expect(said.join()).toContain('ABCD-1234');
  expect(polls).toBe(3);
});

test('device login: a denied login exits 3', async () => {
  routes['GET /api/v1/meta'] = () => [200, { data: { githubClientId: 'Iv1.x' } }];
  routes['POST /login/device/code'] = () => [200, { device_code: 'dc', user_code: 'X', verification_uri: 'u', interval: 1, expires_in: 60 }];
  routes['POST /login/oauth/access_token'] = () => [200, { error: 'access_denied' }];
  await expect(deviceLogin({ url, token: null }, { name: 't', say: () => {}, open: () => {}, github: url, pollScale: 0.001 })).rejects.toMatchObject({ exit: 3 });
});

test('runners: shows the access prompt, usage and why a job waits; checkout opens Dodo', async () => {
  routes['GET /api/v1/installations'] = () => [200, { data: one }];
  routes['GET /api/v1/installations/1/runners'] = () => [200, { data: {
    label: 'cronkick-4vcpu', access: false, suspended: false, paid: false, approveUrl: 'https://github.com/settings/installations/1', running: 0,
    limits: { concurrent: 2, minutes: 60 }, month: { freeMinutes: 1000, freeUsed: 12, freeLeft: 988, meteredMinutes: 0, cost: 0 },
    jobs: [{ id: 2, repo: 'acme/app', name: 'test', state: 'queued', reason: 'Runner access not approved.', queuedAt: '2026-12-01T12:00:00Z', minutes: null }],
  } }];
  const r = await run(['runners'], { CRONKICK_TOKEN: 'ck_t' });
  expect(r.code).toBe(0);
  expect(r.out).toContain('Runner access not approved. Accept it here: https://github.com/settings/installations/1');
  expect(r.out).toContain('12 of 1000 free minutes used');
  expect(r.out).toContain('Runner access not approved.');

  routes['POST /api/v1/installations/1/runners/checkout'] = () => [200, { data: { url: 'https://checkout.dodo/x' } }];
  const c = await run(['runners', 'checkout', '--json'], { CRONKICK_TOKEN: 'ck_t' });
  expect(JSON.parse(c.out)).toEqual({ url: 'https://checkout.dodo/x' });
  expect((await run(['runners', 'nope'], { CRONKICK_TOKEN: 'ck_t' })).code).toBe(2);
});
