import { api, CliError, EXIT } from './client.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'cronkick-cli' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  }).catch((e) => { throw new CliError(`Couldn’t reach GitHub: ${e.cause?.code ?? e.message}`, EXIT.unavailable); });
  return res.json();
}

/**
 * GitHub's device flow for the Cronkick GitHub App: the user approves in a browser, we get their GitHub tokens, and
 * hand them once to Cronkick, which keeps only the refresh token (encrypted) and returns a Cronkick token.
 * `say` prints the code to stderr; `open` opens the browser. `github` is overridable for tests only.
 */
export async function deviceLogin(cfg, { name, say, open, github = 'https://github.com', pollScale = 1 }) {
  const meta = await api(cfg, 'GET', 'meta', undefined, { auth: false });
  if (!meta.githubClientId) throw new CliError(`${cfg.url} has no GitHub client id configured.`, EXIT.error);
  const code = await post(`${github}/login/device/code`, { client_id: meta.githubClientId });
  if (code.error) {
    const hint = code.error === 'device_flow_disabled' ? ' (device flow is off for this GitHub App)' : '';
    throw new CliError(`GitHub refused to start login: ${code.error}${hint}`, EXIT.error);
  }
  say(`First copy your one-time code: ${code.user_code}\nThen open ${code.verification_uri} and paste it. Waiting for approval…`);
  open(code.verification_uri);

  let interval = (code.interval ?? 5) * 1000;
  const deadline = Date.now() + (code.expires_in ?? 900) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval * pollScale);
    const t = await post(`${github}/login/oauth/access_token`, {
      client_id: meta.githubClientId, device_code: code.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (t.access_token) {
      if (!t.refresh_token) throw new CliError('GitHub returned no refresh token; the app must expire user tokens.', EXIT.error);
      return api(cfg, 'POST', 'auth/github', { access_token: t.access_token, refresh_token: t.refresh_token, name }, { auth: false });
    }
    if (t.error === 'authorization_pending') continue;
    if (t.error === 'slow_down') { interval = (t.interval ?? interval / 1000 + 5) * 1000; continue; }
    if (t.error === 'access_denied') throw new CliError('Login was cancelled on GitHub.', EXIT.auth);
    if (t.error === 'expired_token') break;
    throw new CliError(`GitHub login failed: ${t.error ?? 'unknown error'}`, EXIT.auth);
  }
  throw new CliError('The login code expired. Run `cronkick login` again.', EXIT.auth);
}
