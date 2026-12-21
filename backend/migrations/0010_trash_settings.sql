-- Optional auto-empty timer for Recently deleted (TD-039). No row = off.
CREATE TABLE trash_settings (
  username TEXT PRIMARY KEY,
  days INTEGER NOT NULL,
  last_run_at INTEGER NOT NULL
);
