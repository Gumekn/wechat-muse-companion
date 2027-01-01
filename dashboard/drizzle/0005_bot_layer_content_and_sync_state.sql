ALTER TABLE bot_layers ADD COLUMN content TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE bot_layers ADD COLUMN sync_state TEXT NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE bot_layers ADD COLUMN synced_at INTEGER;
--> statement-breakpoint
UPDATE bot_layers SET sort = sort + 1 WHERE sort >= 2 AND NOT EXISTS (SELECT 1 FROM bot_layers WHERE key = 'proposals');
--> statement-breakpoint
INSERT INTO bot_layers (sort, key, group_name, name, status, updated_label, summary)
SELECT 2, 'proposals', '灵魂', '人设提案', '无待批提案', '', '人设修改提案会出现在这里，你批准后才会写进灵魂。'
WHERE NOT EXISTS (SELECT 1 FROM bot_layers WHERE key = 'proposals');
