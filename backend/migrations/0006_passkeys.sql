-- Passkey sign-in (TD-031). One row per passkey. `secret_enc` holds the
-- account's DSM password and DSM trusted-device token, encrypted with a key
-- derived from the passkey's PRF output (never stored) plus SESSION_SECRET:
-- the database alone, or the server alone, can't open it.
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  name TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  secret_enc TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX passkeys_user_idx ON passkeys (username);
