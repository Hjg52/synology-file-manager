-- Per-user password locks on folders (an in-app privacy screen; DSM still
-- decides who may read what). The folder path and the name shown while
-- locked are AES-256-GCM encrypted under a key kept outside this database
-- (DATA_DIR/folder-locks.key); the password is stored only as a scrypt hash.
CREATE TABLE folder_locks (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  path_enc TEXT NOT NULL,
  disguise_enc TEXT,
  pw_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX folder_locks_user_idx ON folder_locks (username);
