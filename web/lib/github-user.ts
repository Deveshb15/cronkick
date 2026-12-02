// GitHub calls made with a user's token (sign-in and CLI login), as opposed to the App's own calls in src/github.ts.

/** A GitHub answer we can't use. `rejected` means the token or grant is no good; anything else is GitHub being unavailable. */
export class GitHubError extends Error {
  constructor(message: string, readonly rejected: boolean) { super(message); }
}

export type GitHubUser = {
  user(token: string): Promise<{ id: number; login: string }>;
  installations(token: string): Promise<number[]>;
  /** True if the token was issued to this app (not another app's, nor a personal access token). */
  ownToken(token: string): Promise<boolean>;
  refresh(refreshToken: string): Promise<{ access: string; refresh: string }>;
};

const TIMEOUT = 10_000;

async function api(path: string, token: string) {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new GitHubError(`GitHub ${path}: ${res.status}`, res.status === 401 || res.status === 403);
  return res.json();
}

export function githubUser(env = process.env): GitHubUser {
  const id = env.GITHUB_CLIENT_ID ?? '';
  const secret = env.GITHUB_CLIENT_SECRET ?? '';
  return {
    user: (t) => api('/user', t),
    async installations(t) {
      const out: number[] = [];
      for (let page = 1; ; page++) {
        const res = await api(`/user/installations?per_page=100&page=${page}`, t);
        out.push(...res.installations.map((i: { id: number }) => i.id));
        if (res.installations.length < 100) return out;
      }
    },
    async ownToken(t) {
      const res = await fetch(`https://api.github.com/applications/${id}/token`, {
        method: 'POST',
        headers: { authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, accept: 'application/vnd.github+json' },
        body: JSON.stringify({ access_token: t }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (res.status === 404 || res.status === 422) return false;
      if (!res.ok) throw new GitHubError(`GitHub token check: ${res.status}`, false);
      return true;
    },
    async refresh(refreshToken) {
      const res = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: id, client_secret: secret, grant_type: 'refresh_token', refresh_token: refreshToken }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
      if (!res.ok) throw new GitHubError(`GitHub refresh: ${res.status}`, false);
      const r = await res.json();
      // GitHub answers 200 with an error field; a bad or expired refresh token means the user must log in again.
      if (r.error) throw new GitHubError(`GitHub refresh: ${r.error}`, r.error === 'bad_refresh_token' || r.error === 'unauthorized_client');
      return { access: r.access_token, refresh: r.refresh_token };
    },
  };
}
