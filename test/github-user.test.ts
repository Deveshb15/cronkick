import { afterEach, expect, test, vi } from 'vitest';
import { GitHubError, githubUser } from '../web/lib/github-user.ts';

afterEach(() => vi.unstubAllGlobals());
const gh = githubUser({ GITHUB_CLIENT_ID: 'Iv1.x', GITHUB_CLIENT_SECRET: 's' });
const answer = (status: number, body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

test('refresh: new tokens on success', async () => {
  answer(200, { access_token: 'a2', refresh_token: 'r2' });
  expect(await gh.refresh('r1')).toEqual({ access: 'a2', refresh: 'r2' });
});

test('refresh: a dead refresh token (200 with error) means log in again; a 500 is an outage', async () => {
  answer(200, { error: 'bad_refresh_token' });
  await expect(gh.refresh('r1')).rejects.toMatchObject({ rejected: true });
  answer(500, {});
  const e = await gh.refresh('r1').catch((x) => x);
  expect(e).toBeInstanceOf(GitHubError);
  expect(e.rejected).toBe(false);
});

test('ownToken: 404 is another app’s token, 200 is ours, 500 is an outage', async () => {
  answer(404, {});
  expect(await gh.ownToken('t')).toBe(false);
  answer(200, {});
  expect(await gh.ownToken('t')).toBe(true);
  answer(500, {});
  await expect(gh.ownToken('t')).rejects.toMatchObject({ rejected: false });
});
