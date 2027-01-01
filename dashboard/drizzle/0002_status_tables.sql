DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE learning_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  points TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE memory_layers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sort INTEGER NOT NULL,
  group_name TEXT NOT NULL,
  name TEXT NOT NULL,
  mechanism TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE TABLE outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE status_meta (
  id INTEGER PRIMARY KEY,
  summary TEXT NOT NULL,
  bot_status TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
