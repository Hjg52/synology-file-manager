-- Browsers allowed to use passkey sign-in (TD-032). A row is added when a
-- browser signs in with password (+ 2-step code); the panic button deletes
-- all of an account's rows, so every device needs password + code again.
CREATE TABLE trusted_browsers (
  id_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE INDEX trusted_browsers_user_idx ON trusted_browsers (username);
