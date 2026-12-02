import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { GitHubError, type GitHubUser } from './github-user.ts';

// CLI tokens: `ck_` + 32 random bytes. Only the SHA-256 is stored; the raw token is shown once at creation.
// Each token belongs to a grant holding the user's encrypted GitHub refresh token, used to re-check their installs hourly.

export const RECHECK_MS = 60 * 60_000; // same promise as the web session: lost access takes effect within the hour

const hash = (raw: string) => createHash('sha256').update(raw).digest();

function key(env = process.env): Buffer {
  const k = Buffer.from(env.TOKEN_ENC_KEY ?? '', 'base64');
  if (k.length !== 32) throw new Error('TOKEN_ENC_KEY must be 32 random bytes, base64');
  return k;
}
/** AES-256-GCM, as `iv.tag.ciphertext` in base64url. */
export function encrypt(plain: string, env = process.env): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(env), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}
export function decrypt(sealed: string, env = process.env): string {
  const [iv, tag, body] = sealed.split('.').map((p) => Buffer.from(p, 'base64url'));
  const d = createDecipheriv('aes-256-gcm', key(env), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString('utf8');
}

export type Grant = { id: number; userId: number; login: string; installs: number[]; checkedAt: Date; state: 'active' | 'reauth' };
export type TokenInfo = { id: number; prefix: string; name: string; createdAt: string; lastUsedAt: string | null };

const grantOf = (r: any): Grant => ({
  id: Number(r.id), userId: Number(r.user_id), login: r.login, installs: (r.installs as (string | number)[]).map(Number),
  checkedAt: new Date(r.installs_checked_at), state: r.state,
});

/** One grant per GitHub user: a new CLI login replaces its refresh token and installs, and keeps its other tokens working. */
export async function saveGrant(db: pg.Pool, g: { userId: number; login: string; refresh: string; installs: number[] }, now: Date): Promise<number> {
  const { rows: [r] } = await db.query(
    `INSERT INTO api_grants (user_id, login, gh_refresh_enc, installs, installs_checked_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id) DO UPDATE SET login = $2, gh_refresh_enc = $3, installs = $4, installs_checked_at = $5, state = 'active'
     RETURNING id`,
    [g.userId, g.login, encrypt(g.refresh), g.installs, now],
  );
  return Number(r.id);
}

export async function mintToken(db: pg.Pool, grantId: number, name: string): Promise<{ id: number; token: string }> {
  const token = `ck_${randomBytes(32).toString('base64url')}`;
  const { rows: [r] } = await db.query(
    'INSERT INTO api_tokens (grant_id, token_hash, prefix, name) VALUES ($1, $2, $3, $4) RETURNING id',
    [grantId, hash(token), token.slice(0, 9), name.slice(0, 100) || 'cli'],
  );
  return { id: Number(r.id), token };
}

/** The live token and its grant, or null for an unknown, malformed or revoked token. Marks it used (at most once a minute). */
export async function lookup(db: pg.Pool, raw: string, now: Date): Promise<{ tokenId: number; grant: Grant } | null> {
  if (!/^ck_[\w-]{43}$/.test(raw)) return null;
  const { rows: [r] } = await db.query(
    `UPDATE api_tokens t SET last_used_at = CASE WHEN t.last_used_at > $2::timestamptz - interval '1 minute' THEN t.last_used_at ELSE $2 END
       FROM api_grants g WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND g.id = t.grant_id
     RETURNING t.id AS token_id, g.*`,
    [hash(raw), now],
  );
  return r ? { tokenId: Number(r.token_id), grant: grantOf(r) } : null;
}

/**
 * The grant's installs, re-checked with GitHub when older than an hour (or `force`, at most every 30 s).
 * Under a row lock: GitHub rotates refresh tokens on every use, so two refreshes at once would lock the user out.
 * Fails closed: a GitHub outage is `github_unavailable`, never a stale list.
 */
export async function currentInstalls(db: pg.Pool, gh: GitHubUser, grant: Grant, now: Date, force = false): Promise<number[] | 'reauth' | 'github_unavailable'> {
  if (grant.state === 'reauth') return 'reauth';
  const fresh = (checked: Date) => now.getTime() - checked.getTime() < (force ? 30_000 : RECHECK_MS);
  if (fresh(grant.checkedAt)) return grant.installs;
  // ponytail: holds a pooled connection across two GitHub calls (10 s timeout each), at most once per grant per hour.
  // Fine at today's user count; if pool waits show up, move the lock to pg_advisory_xact_lock on a short side transaction.
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const g = grantOf((await c.query('SELECT * FROM api_grants WHERE id = $1 FOR UPDATE', [grant.id])).rows[0]);
    if (g.state === 'reauth') { await c.query('COMMIT'); return 'reauth'; }
    if (fresh(g.checkedAt)) { await c.query('COMMIT'); return g.installs; } // another request just did it
    const enc = (await c.query('SELECT gh_refresh_enc FROM api_grants WHERE id = $1', [g.id])).rows[0].gh_refresh_enc;
    let installs: number[];
    try {
      const t = await gh.refresh(decrypt(enc));
      // Saved before the next call: the old refresh token is already spent.
      await c.query('UPDATE api_grants SET gh_refresh_enc = $2 WHERE id = $1', [g.id, encrypt(t.refresh)]);
      installs = await gh.installations(t.access);
    } catch (e) {
      if (e instanceof GitHubError && e.rejected) {
        await c.query(`UPDATE api_grants SET state = 'reauth' WHERE id = $1`, [g.id]);
        await c.query('COMMIT');
        return 'reauth';
      }
      await c.query('COMMIT'); // keep a rotated refresh token if we got one
      console.error('api grant refresh failed', (e as Error).message);
      return 'github_unavailable';
    }
    await c.query('UPDATE api_grants SET installs = $2, installs_checked_at = $3 WHERE id = $1', [g.id, installs, now]);
    await c.query('COMMIT');
    return installs;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function listTokens(db: pg.Pool, userId: number): Promise<TokenInfo[]> {
  const { rows } = await db.query(
    `SELECT t.id, t.prefix, t.name, t.created_at, t.last_used_at FROM api_tokens t JOIN api_grants g ON g.id = t.grant_id
      WHERE g.user_id = $1 AND t.revoked_at IS NULL ORDER BY t.created_at DESC`, [userId]);
  return rows.map((r) => ({
    id: Number(r.id), prefix: r.prefix, name: r.name, createdAt: new Date(r.created_at).toISOString(),
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  }));
}

/** Revoke one of this user's tokens. False when it isn't theirs or is already revoked. */
export async function revokeToken(db: pg.Pool, userId: number, tokenId: number, now: Date): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE api_tokens SET revoked_at = $3 WHERE id = $1 AND revoked_at IS NULL AND grant_id IN (SELECT id FROM api_grants WHERE user_id = $2)`,
    [tokenId, userId, now],
  );
  return rowCount === 1;
}
