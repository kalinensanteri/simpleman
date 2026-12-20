-- Simpleman waitlist submissions
CREATE TABLE IF NOT EXISTS waitlist (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  based         TEXT,
  about         TEXT,
  people        TEXT,
  anything_else TEXT,
  email         TEXT    NOT NULL,
  country       TEXT,
  user_agent    TEXT
);

CREATE INDEX IF NOT EXISTS waitlist_created_at ON waitlist (created_at);

-- Messages from the contact page form (the worker also creates this table on first use)
CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  name         TEXT,
  organisation TEXT,
  email        TEXT NOT NULL,
  message      TEXT NOT NULL,
  country      TEXT,
  user_agent   TEXT
);
