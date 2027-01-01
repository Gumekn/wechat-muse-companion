ALTER TABLE learning_config ADD COLUMN rounds INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE learning_config ADD COLUMN last_learned_date TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_config ADD COLUMN last_result TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_config ADD COLUMN progress_state TEXT NOT NULL DEFAULT 'pending';
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN rounds INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN last_learned_date TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN last_result TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN progress_state TEXT NOT NULL DEFAULT 'pending';
--> statement-breakpoint
ALTER TABLE learning_entries ADD COLUMN queue_kind TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_entries ADD COLUMN queue_topic TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_entries ADD COLUMN recommendation_id INTEGER;
