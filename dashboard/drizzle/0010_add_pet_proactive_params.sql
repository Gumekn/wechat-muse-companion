ALTER TABLE pet_state ADD COLUMN silence_base_hours REAL NOT NULL DEFAULT 3;
--> statement-breakpoint
ALTER TABLE pet_state ADD COLUMN backoff_hours REAL NOT NULL DEFAULT 4;
--> statement-breakpoint
ALTER TABLE pet_state ADD COLUMN max_unanswered INTEGER NOT NULL DEFAULT 3;
