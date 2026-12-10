-- Natural chat agent: actions that change something wait for a button press, and short-lived CV links for Zapier
CREATE TABLE IF NOT EXISTS pending_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','running','done','failed','cancelled')),
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS file_links (
  token TEXT PRIMARY KEY,
  lang TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
