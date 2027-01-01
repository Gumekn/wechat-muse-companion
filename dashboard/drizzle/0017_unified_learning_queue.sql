ALTER TABLE learning_entries ADD COLUMN experiment TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_config ADD COLUMN queue_migrated INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN origin TEXT NOT NULL DEFAULT 'recommendation';
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN raw_topic TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN planned_rounds INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN remaining_rounds INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE learning_recommendations ADD COLUMN queue_order REAL NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE learning_recommendations SET origin = 'adopted' WHERE status IN ('adopted', 'completed', 'cancelled');
