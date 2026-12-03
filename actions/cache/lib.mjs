// Shared by main.mjs (restore) and post.mjs (save). No dependencies: Node 20's fetch, plus tar and curl from the image.
import { readFileSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';

export const input = (name) => (process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] ?? '').trim();
export const lines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);
export const paths = () => lines(input('path')).map((p) => p.replace(/^~(?=\/|$)/, homedir()));
export const setOutput = (k, v) => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
export const saveState = (k, v) => process.env.GITHUB_STATE && appendFileSync(process.env.GITHUB_STATE, `${k}=${v}\n`);
export const getState = (k) => process.env[`STATE_${k}`] ?? '';

/** The worker URL and this droplet's secret, written by the Cronkick agent. Null when not on a Cronkick runner. */
export function agent() {
  try {
    const env = Object.fromEntries(readFileSync(`${homedir()}/.cronkick`, 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
    return env.CRONKICK_URL && env.CRONKICK_SECRET ? env : null;
  } catch { return null; }
}

export async function call(a, path, body) {
  const res = await fetch(`${a.CRONKICK_URL}/runners/agent/cache/${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${a.CRONKICK_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}
