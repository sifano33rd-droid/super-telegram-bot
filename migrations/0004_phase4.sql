-- Phase 4: email outbox (send only after approval) and saved CVs
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT 'en',
  status TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','cancelled')),
  with_cv INTEGER NOT NULL DEFAULT 0,
  request TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status);
CREATE INDEX IF NOT EXISTS idx_outbox_to ON outbox(to_addr);

-- CV files sent to the bot as PDF with the caption /cv en (or fr, de, it). Stored as base64 (max ~1.4 MB file).
CREATE TABLE IF NOT EXISTS cvs (
  lang TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
