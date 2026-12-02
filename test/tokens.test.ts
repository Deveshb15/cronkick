import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { GitHubError, type GitHubUser } from '../web/lib/github-user.ts';
import { currentInstalls, decrypt, encrypt, listTokens, lookup, mintToken, revokeToken, saveGrant } from '../web/lib/tokens.ts';
import type { Db } from '../src/db.ts';
import { freshDb } from './helpers.ts';

process.env.TOKEN_ENC_KEY = Buffer.alloc(32, 7).toString('base64');
let db: Db;
beforeEach(async () => { db = await freshDb(); });
afterAll(async () => { await db?.end(); });

const t0 = new Date('2026-12-01T00:00:00Z');
const later = (ms: number) => new Date(t0.getTime() + ms);
const fakeGh = (over: Partial<GitHubUser> = {}): GitHubUser => ({
  user: vi.fn(async () => ({ id: 42, login: 'octo' })),
  installations: vi.fn(async () => [1, 3]),
  ownToken: vi.fn(async () => true),
  refresh: vi.fn(async () => ({ access: 'gha_new', refresh: 'ghr_new' })),
  ...over,
});

async function login() {
  const grantId = await saveGrant(db, { userId: 42, login: 'octo', refresh: 'ghr_old', installs: [1] }, t0);
  const { token, id } = await mintToken(db, grantId, 'laptop');
  return { grantId, token, id };
}

test('only the hash is stored; lookup finds the grant; junk and revoked tokens find nothing', async () => {
  const { token, id } = await login();
  expect(token).toMatch(/^ck_[\w-]{43}$/);
  const raw = JSON.stringify((await db.query('SELECT * FROM api_tokens')).rows) + JSON.stringify((await db.query('SELECT * FROM api_grants')).rows);
  expect(raw).not.toContain(token);
  expect(raw).not.toContain('ghr_old');
  expect((await lookup(db, token, t0))?.grant).toMatchObject({ userId: 42, login: 'octo', installs: [1] });
  expect(await lookup(db, 'ck_nope', t0)).toBeNull();
  expect(await lookup(db, `${token.slice(0, -1)}x`, t0)).toBeNull();
  expect(await revokeToken(db, 42, id, t0)).toBe(true);
  expect(await lookup(db, token, t0)).toBeNull();
});

test('revoking someone else’s token does nothing', async () => {
  const { token, id } = await login();
  expect(await revokeToken(db, 7, id, t0)).toBe(false);
  expect(await lookup(db, token, t0)).not.toBeNull();
  expect(await listTokens(db, 42)).toMatchObject([{ id, name: 'laptop', prefix: token.slice(0, 9) }]);
  expect(await listTokens(db, 7)).toEqual([]);
});

test('installs are re-checked after an hour, with the rotated refresh token saved', async () => {
  const { token } = await login();
  const gh = fakeGh();
  const fresh = (await lookup(db, token, later(30 * 60_000)))!.grant;
  expect(await currentInstalls(db, gh, fresh, later(30 * 60_000))).toEqual([1]);
  expect(gh.refresh).not.toHaveBeenCalled();

  const stale = (await lookup(db, token, later(2 * 3600_000)))!.grant;
  expect(await currentInstalls(db, gh, stale, later(2 * 3600_000))).toEqual([1, 3]);
  expect(gh.refresh).toHaveBeenCalledWith('ghr_old');
  const g = (await db.query('SELECT * FROM api_grants')).rows[0];
  expect(decrypt(g.gh_refresh_enc)).toBe('ghr_new');
  expect(g.installs.map(Number)).toEqual([1, 3]);
});

test('two requests on a stale grant refresh once', async () => {
  const { token } = await login();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const gh = fakeGh({ refresh: vi.fn(async () => { await gate; return { access: 'a', refresh: 'r2' }; }) });
  const now = later(2 * 3600_000);
  const grant = (await lookup(db, token, now))!.grant;
  const both = Promise.all([currentInstalls(db, gh, grant, now), currentInstalls(db, gh, grant, now)]);
  setTimeout(release, 50);
  expect(await both).toEqual([[1, 3], [1, 3]]);
  expect(gh.refresh).toHaveBeenCalledTimes(1);
});

test('a refused refresh token means log in again; a GitHub outage fails closed and changes nothing', async () => {
  const { token } = await login();
  const now = later(2 * 3600_000);
  const grant = (await lookup(db, token, now))!.grant;
  const down = fakeGh({ refresh: vi.fn(async () => { throw new GitHubError('timeout', false); }) });
  expect(await currentInstalls(db, down, grant, now)).toBe('github_unavailable');
  expect(decrypt((await db.query('SELECT gh_refresh_enc FROM api_grants')).rows[0].gh_refresh_enc)).toBe('ghr_old');

  const refused = fakeGh({ refresh: vi.fn(async () => { throw new GitHubError('bad_refresh_token', true); }) });
  expect(await currentInstalls(db, refused, grant, now)).toBe('reauth');
  expect(await currentInstalls(db, fakeGh(), (await lookup(db, token, now))!.grant, now)).toBe('reauth');
});

test('a new login keeps one grant per user and resets reauth', async () => {
  await login();
  await db.query(`UPDATE api_grants SET state = 'reauth'`);
  await saveGrant(db, { userId: 42, login: 'octo', refresh: 'ghr_2', installs: [5] }, t0);
  const rows = (await db.query('SELECT * FROM api_grants')).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ state: 'active' });
});

test('encryption round-trips and a wrong key fails', () => {
  const sealed = encrypt('secret');
  expect(decrypt(sealed)).toBe('secret');
  expect(() => decrypt(sealed, { TOKEN_ENC_KEY: Buffer.alloc(32, 1).toString('base64') })).toThrow();
  expect(() => encrypt('x', {})).toThrow(/TOKEN_ENC_KEY/);
});
