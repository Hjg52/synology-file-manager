-- Per-user bookmarks. A favourite is only a saved path: opening it still goes
-- through DSM with the user's own session, so it never grants access.
CREATE TABLE favourites (
  username TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  is_dir INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (username, path)
);
