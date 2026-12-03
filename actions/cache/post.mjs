import { execFileSync } from 'node:child_process';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { agent, call, getState, paths } from './lib.mjs';

const key = getState('key');
const a = agent();
if (!a || !key || getState('hit') === key) process.exit(0); // not ours, or the exact key was restored: nothing new to save
try {
  const file = `${mkdtempSync(`${tmpdir()}/cronkick-cache-`)}/cache.tzst`;
  execFileSync('tar', ['--zstd', '-cPf', file, '--ignore-failed-read', ...paths()], { stdio: 'inherit' });
  const r = await call(a, 'save', { key, size: statSync(file).size });
  if (r.status === 409) console.log(`Cache ${key} already exists; not saved again.`);
  else if (r.status === 403) console.log('Caches from forks are not saved.');
  else if (r.status !== 200) console.log(`::warning::Cache not saved (${r.status}).`);
  else {
    execFileSync('curl', ['-fsS', '--retry', '3', '-X', 'PUT', '-T', file, r.body.url], { stdio: 'inherit' });
    await call(a, 'commit', { key });
    console.log(`Saved cache ${key}`);
  }
} catch (e) {
  console.log(`::warning::Cache save failed: ${e.message}`);
}
