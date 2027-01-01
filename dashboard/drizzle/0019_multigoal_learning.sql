CREATE TABLE learning_goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  line TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  interval_days INTEGER NOT NULL DEFAULT 1,
  times_per_day INTEGER NOT NULL DEFAULT 1,
  time TEXT NOT NULL DEFAULT '11:31',
  paused INTEGER NOT NULL DEFAULT 0,
  anchor TEXT NOT NULL DEFAULT '',
  budget_scale REAL NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  sync_state TEXT NOT NULL DEFAULT 'none',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN standing_goal_id INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE learning_config ADD COLUMN last_goal_code TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_entries ADD COLUMN standing_goal_code TEXT NOT NULL DEFAULT '';
