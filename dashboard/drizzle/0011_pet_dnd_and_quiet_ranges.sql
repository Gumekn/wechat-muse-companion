ALTER TABLE pet_state ADD COLUMN dnd INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE pet_state ADD COLUMN quiet_ranges TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
UPDATE pet_state SET quiet_ranges = CASE WHEN quiet_start <> quiet_end THEN json_array(json_object('start', quiet_start, 'end', quiet_end)) ELSE '[]' END;
--> statement-breakpoint
UPDATE pet_state SET silence_base_hours = MAX(0.5, silence_base_hours + (50 - proactivity) / 25.0) WHERE proactivity <> 50;
