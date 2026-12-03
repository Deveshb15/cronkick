import { execFileSync } from 'node:child_process';
import { agent, call, input, lines, saveState, setOutput } from './lib.mjs';

const key = input('key');
saveState('key', key);
const a = agent();
if (!a) {
  console.log('::warning::Not on a Cronkick runner, so nothing was restored. Use runs-on: cronkick-8vcpu.');
  setOutput('cache-hit', 'false');
} else {
  try {
    const r = await call(a, 'restore', { key, restoreKeys: lines(input('restore-keys')) });
    if (r.status !== 200) {
      console.log(`Cache not found for ${key}`);
      setOutput('cache-hit', 'false');
    } else {
      // Absolute paths in the archive (tar -P), so ~ and /tmp paths land where they were saved from.
      execFileSync('bash', ['-c', 'curl -fsS --retry 3 "$1" | tar --zstd -xPf -', 'restore', r.body.url], { stdio: 'inherit' });
      console.log(`Restored cache ${r.body.key}`);
      saveState('hit', r.body.key);
      setOutput('cache-hit', String(r.body.key === key));
    }
  } catch (e) {
    // A cache problem never fails the build.
    console.log(`::warning::Cache restore failed: ${e.message}`);
    setOutput('cache-hit', 'false');
  }
}
