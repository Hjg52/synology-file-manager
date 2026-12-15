-- Per-user recently opened files (display only). Moved off browser storage so
-- file names don't linger on a shared computer after sign-out.
CREATE TABLE recents (
  username TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  modified_at INTEGER,
  opened_at INTEGER NOT NULL,
  PRIMARY KEY (username, path)
);
CREATE INDEX recents_user_idx ON recents (username, opened_at);
