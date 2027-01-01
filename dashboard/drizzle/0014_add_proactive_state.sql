CREATE TABLE proactive_state (
  id integer PRIMARY KEY,
  weights_json text NOT NULL DEFAULT '{"weights":{"followup":30,"goal":25,"share":20,"greeting":15,"event":10},"initial":{"followup":30,"goal":25,"share":20,"greeting":15,"event":10},"counts":{},"halved_until":{},"paused_until":""}',
  reminders_json text NOT NULL DEFAULT '{"items":[],"deleted_ids":[]}',
  goals_json text NOT NULL DEFAULT '{"items":[],"deleted_ids":[]}',
  sync_state text NOT NULL DEFAULT 'none',
  synced_at integer,
  checked_at integer
);
