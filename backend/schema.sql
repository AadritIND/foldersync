-- FolderSync rooms table (Neon Postgres).
-- The backend creates this table automatically on first start.
-- You can also paste this file into the Neon SQL editor and run it.

CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  host_token TEXT NOT NULL,
  host_name TEXT,
  folder_name TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS rooms_expires_idx ON rooms (expires_at);
