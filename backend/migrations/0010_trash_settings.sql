-- Optional auto-empty timer for Recently deleted (TD-043). No row = off.
CREATE TABLE trash_settings (
  username TEXT PRIMARY KEY,
  days INTEGER NOT NULL,
  last_run_at INTEGER NOT NULL
);
