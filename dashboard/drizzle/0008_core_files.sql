CREATE TABLE core_files (
  id integer PRIMARY KEY AUTOINCREMENT,
  sort integer NOT NULL,
  key text NOT NULL UNIQUE,
  name text NOT NULL,
  status text NOT NULL DEFAULT '',
  updated_label text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  content text NOT NULL DEFAULT '',
  sync_state text NOT NULL DEFAULT 'none',
  synced_at integer
);
--> statement-breakpoint
ALTER TABLE status_meta ADD COLUMN last_core_check_at integer;
