-- Model router: per-provider cool-down after quota / auth / server errors
CREATE TABLE IF NOT EXISTS provider_state (
  provider TEXT PRIMARY KEY,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  strikes INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
