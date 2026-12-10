-- Phase 3: live web research (run this file ONCE; ALTER TABLE fails if repeated)
ALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'run';
ALTER TABLE subtasks ADD COLUMN sources TEXT;

CREATE TABLE IF NOT EXISTS search_cache (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Emails or domains the user already contacted: agents must skip them.
CREATE TABLE IF NOT EXISTS contacted (
  value TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
