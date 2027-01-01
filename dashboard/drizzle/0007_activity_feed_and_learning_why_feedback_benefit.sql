CREATE TABLE activity_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  time_label TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '任务',
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE learning_entries ADD COLUMN why TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_entries ADD COLUMN feedback TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_entries ADD COLUMN benefit TEXT NOT NULL DEFAULT '';
