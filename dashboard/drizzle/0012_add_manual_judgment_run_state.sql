ALTER TABLE status_meta ADD COLUMN judgment_state TEXT NOT NULL DEFAULT 'idle';
--> statement-breakpoint
ALTER TABLE status_meta ADD COLUMN judgment_started_at INTEGER;
--> statement-breakpoint
ALTER TABLE status_meta ADD COLUMN judgment_finished_at INTEGER;
--> statement-breakpoint
ALTER TABLE status_meta ADD COLUMN judgment_note TEXT NOT NULL DEFAULT '';
