-- Two-factor (authenticator app, TOTP) for owner and council accounts. The secret is stored encrypted
-- (AES-GCM, key derived from SESSION_SECRET); last_counter blocks reuse of a code.
CREATE TABLE IF NOT EXISTS staff_totp (
  user_id      TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  secret_enc   TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  last_counter INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  enabled_at   TEXT
);
