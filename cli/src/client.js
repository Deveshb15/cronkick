import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Exit codes, documented in /docs/cli. Agents branch on these, so never renumber them.
export const EXIT = { ok: 0, error: 1, usage: 2, auth: 3, notFound: 4, blocked: 5, unavailable: 6 };

/** A failure with the exit code it maps to and, for API errors, the API's own error object. */
export class CliError extends Error {
  constructor(message, exit = EXIT.error, error = null) { super(message); this.exit = exit; this.error = error; }
}

const configPath = (env) => join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'cronkick', 'config.json');

export async function loadConfig(env = process.env) {
  let file = {};
  try { file = JSON.parse(await readFile(configPath(env), 'utf8')); } catch {}
  return {
    file,
    url: (env.CRONKICK_URL || file.url || 'https://cronkick.xyz').replace(/\/+$/, ''),
    token: env.CRONKICK_TOKEN || file.token || null,
    org: env.CRONKICK_ORG || file.org || null,
  };
}

/** Merge into the config file, readable only by this user (it holds a token). */
export async function saveConfig(patch, env = process.env) {
  const path = configPath(env);
  let file = {};
  try { file = JSON.parse(await readFile(path, 'utf8')); } catch {}
  const next = { ...file, ...patch };
  for (const k of Object.keys(next)) if (next[k] == null) delete next[k];
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

const exitFor = (status, code) => (
  code === 'ambiguous' || status === 400 ? EXIT.usage
    : status === 401 ? EXIT.auth
    : status === 403 || status === 404 ? EXIT.notFound
    : status === 409 ? EXIT.blocked
    : status >= 500 ? EXIT.unavailable
    : EXIT.error);

/** One /api/v1 call. Resolves to `data`; throws CliError with the right exit code otherwise. */
export async function api(cfg, method, path, body, { auth = true } = {}) {
  if (auth && !cfg.token) throw new CliError('Not logged in. Run `cronkick login`, or set CRONKICK_TOKEN.', EXIT.auth, { code: 'unauthenticated' });
  let res;
  try {
    res = await fetch(`${cfg.url}/api/v1/${path}`, {
      method,
      headers: {
        accept: 'application/json', 'user-agent': 'cronkick-cli',
        ...(auth && { authorization: `Bearer ${cfg.token}` }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new CliError(`Couldn’t reach ${cfg.url}: ${e.cause?.code ?? e.message}`, EXIT.unavailable, { code: 'network' });
  }
  let json = null;
  try { json = await res.json(); } catch {}
  if (res.ok && json && 'data' in json) return json.data;
  const error = json?.error ?? { code: 'http_' + res.status, message: `${cfg.url} answered ${res.status}` };
  throw new CliError(error.message, exitFor(res.status, error.code), error);
}
