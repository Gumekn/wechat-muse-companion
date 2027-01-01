CREATE TABLE learning_config (
  line TEXT PRIMARY KEY,
  topic TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT '',
  cycle TEXT NOT NULL DEFAULT 'daily',
  weekday INTEGER NOT NULL DEFAULT 0,
  time TEXT NOT NULL DEFAULT '11:31',
  sync_state TEXT NOT NULL DEFAULT 'none',
  synced_at INTEGER,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE learning_recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line TEXT NOT NULL,
  topic TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  sync_state TEXT NOT NULL DEFAULT 'none',
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
