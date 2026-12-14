CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL,
  dsm_session_enc TEXT NOT NULL,
  edge_identity TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);
CREATE INDEX sessions_username_idx ON sessions (username);

CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  outcome TEXT NOT NULL,
  username TEXT,
  ip TEXT,
  detail TEXT
);
CREATE INDEX audit_at_idx ON audit_events (at);
