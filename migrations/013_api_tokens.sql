-- CLI and agent access (/api/v1). A grant is one GitHub user's CLI login: their GitHub refresh token, encrypted
-- (AES-256-GCM, TOKEN_ENC_KEY), so the install list can be re-checked hourly, the same promise as the 1 h web session.
-- GitHub rotates refresh tokens on every use, so a user has exactly one grant and all their tokens share it.
CREATE TABLE api_grants (
  id                   bigserial PRIMARY KEY,
  user_id              bigint NOT NULL UNIQUE,
  login                text NOT NULL,
  gh_refresh_enc       text NOT NULL,
  installs             bigint[] NOT NULL DEFAULT '{}',
  installs_checked_at  timestamptz NOT NULL,
  -- reauth: GitHub refused the refresh token (revoked on GitHub, or unused for 6 months); `cronkick login` again.
  state                text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'reauth')),
  created_at           timestamptz NOT NULL DEFAULT now()
);

-- Only a SHA-256 of the token is kept; `prefix` is the first characters, so a user can tell their tokens apart.
CREATE TABLE api_tokens (
  id            bigserial PRIMARY KEY,
  grant_id      bigint NOT NULL REFERENCES api_grants(id) ON DELETE CASCADE,
  token_hash    bytea NOT NULL UNIQUE,
  prefix        text NOT NULL,
  name          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
CREATE INDEX api_tokens_grant ON api_tokens (grant_id);
