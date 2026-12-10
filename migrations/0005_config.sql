-- Settings saved from the /setup page or /setkey (used when the same name is not set as a Cloudflare Secret)
CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
