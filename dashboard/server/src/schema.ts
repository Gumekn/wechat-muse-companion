import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const learningEntries = sqliteTable("learning_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(),
  source: text("source").notNull(),
  title: text("title").notNull(),
  points: text("points").notNull(),
  note: text("note").notNull().default(""),
  category: text("category", { enum: ["主线", "自修", "探索"] }).notNull().default("自修"),
  // Report framing for user: why this was learned, how it fed back into
  // Muse (mechanism/memory changed), and how it helps user.
  why: text("why").notNull().default(""),
  feedback: text("feedback").notNull().default(""),
  benefit: text("benefit").notNull().default(""),
  // One small experiment user can actually run within a week; part of
  // the result feedback, so a round is not just a report.
  experiment: text("experiment").notNull().default(""),
  // Which queue item this round belonged to: self = user added it,
  // adopted = he adopted a recommendation, auto = Muse picked it
  // from the line's standing goal because the queue was empty.
  // Empty = not a queue round (daily accumulation).
  queueKind: text("queue_kind").notNull().default(""),
  queueTopic: text("queue_topic").notNull().default(""),
  // Which standing goal (learning_goals.code) this round served;
  // drives per-goal rounds-done-today and the rotation pointer.
  standingGoalCode: text("standing_goal_code").notNull().default(""),
  recommendationId: integer("recommendation_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// The report feed: what Muse actually did lately — memory/SOUL/USER
// updates, learning, tools built, tasks done, bot changes. Overview
// shows the latest slice; the 动态 tab is the full timeline.
export const activityEntries = sqliteTable("activity_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(),
  timeLabel: text("time_label").notNull().default(""),
  category: text("category", { enum: ["记忆", "学习", "工具", "任务", "bot"] }).notNull().default("任务"),
  title: text("title").notNull(),
  detail: text("detail").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const memoryLayers = sqliteTable("memory_layers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sort: integer("sort").notNull(),
  groupName: text("group_name").notNull(),
  name: text("name").notNull(),
  mechanism: text("mechanism").notNull(),
  status: text("status").notNull().default(""),
});

export const outcomes = sqliteTable("outcomes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(),
  title: text("title").notNull(),
  detail: text("detail").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const statusMeta = sqliteTable("status_meta", {
  id: integer("id").primaryKey(),
  summary: text("summary").notNull(),
  botStatus: text("bot_status").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  // Last real-time detection of the WeChat bot files: set when a pull
  // starts and again when its snapshot lands. Status is detected live
  // on page open / every 60s, never by the daily cron.
  lastBotCheckAt: integer("last_bot_check_at", { mode: "timestamp_ms" }),
  // Same real-time detection for Muse 本体 files (SOUL/MEMORY/USER/
  // IDENTITY); one combined pull stamps both.
  lastCoreCheckAt: integer("last_core_check_at", { mode: "timestamp_ms" }),
  // Manual judgment-layer run (大肥鱼页「立即更新微信 Bot」): user can
  // start one consolidation pass without waiting for the 4-hour
  // maintenance round. state: idle | running | done | failed.
  // running older than 30min with no confirm counts as stale and a
  // new run may start (the old task presumably died).
  judgmentState: text("judgment_state").notNull().default("idle"),
  judgmentStartedAt: integer("judgment_started_at", { mode: "timestamp_ms" }),
  judgmentFinishedAt: integer("judgment_finished_at", { mode: "timestamp_ms" }),
  judgmentNote: text("judgment_note").notNull().default(""),
});

// Muse 本体 files (~/SOUL.md etc.), mirrored like bot_layers so user can
// view and edit them beside the WeChat bot (ds 小弟) layers. Content is
// pulled by agent task, never hard-coded; edits write back with .bak.
export const coreFiles = sqliteTable("core_files", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sort: integer("sort").notNull(),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  status: text("status").notNull().default(""),
  updatedLabel: text("updated_label").notNull().default(""),
  summary: text("summary").notNull().default(""),
  content: text("content").notNull().default(""),
  syncState: text("sync_state").notNull().default("none"),
  syncedAt: integer("synced_at", { mode: "timestamp_ms" }),
});

// 小宠物 (ds) state: mood/activity from front.py's date-seeded
// daily_state(), proactive bookkeeping from state.json, chat activity
// counts (never message content), and the proactive config mirrored
// from pet-config.json which front.py reads on every proactive check.
export const petState = sqliteTable("pet_state", {
  id: integer("id").primaryKey(),
  mood: text("mood").notNull().default(""),
  doing: text("doing").notNull().default(""),
  moodDate: text("mood_date").notNull().default(""),
  diaryLine: text("diary_line").notNull().default(""),
  sentToday: integer("sent_today").notNull().default(0),
  unanswered: integer("unanswered").notNull().default(0),
  lastProactiveLabel: text("last_proactive_label").notNull().default(""),
  lastChatLabel: text("last_chat_label").notNull().default(""),
  silenceHours: real("silence_hours").notNull().default(-1),
  chatsToday: integer("chats_today").notNull().default(0),
  chats7d: integer("chats_7d").notNull().default(0),
  memoryCount: integer("memory_count").notNull().default(0),
  atomsCount: integer("atoms_count").notNull().default(0),
  proactiveEnabled: integer("proactive_enabled").notNull().default(1),
  // 勿扰模式：on = never speak first, master switch untouched.
  dnd: integer("dnd").notNull().default(0),
  // -1 = unlimited, 0 = never, >0 = daily cap (no upper bound).
  dailyCap: integer("daily_cap").notNull().default(2),
  // JSON [{start,end}] quiet ranges (may wrap past midnight).
  quietRanges: text("quiet_ranges").notNull().default("[]"),
  // Legacy single-range / proactivity-slider columns, kept only so
  // migration 0011 could fold them into quietRanges/silence; unused.
  quietStart: text("quiet_start").notNull().default("22:00"),
  quietEnd: text("quiet_end").notNull().default("10:00"),
  proactivity: integer("proactivity").notNull().default(50),
  silenceBaseHours: real("silence_base_hours").notNull().default(3),
  backoffHours: real("backoff_hours").notNull().default(4),
  maxUnanswered: integer("max_unanswered").notNull().default(3),
  frontPatched: integer("front_patched").notNull().default(0),
  syncState: text("sync_state").notNull().default("none"),
  syncedAt: integer("synced_at", { mode: "timestamp_ms" }),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
});

export const botLayers = sqliteTable("bot_layers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sort: integer("sort").notNull(),
  key: text("key").notNull().unique(),
  groupName: text("group_name").notNull(),
  name: text("name").notNull(),
  status: text("status").notNull().default(""),
  updatedLabel: text("updated_label").notNull().default(""),
  summary: text("summary").notNull().default(""),
  // Full file content mirrored from ~/workspace/wechat-bridge/front/.
  // syncState: none (never pulled) | pending (write-back in flight) |
  // synced (matches the file) | failed (write-back did not confirm).
  content: text("content").notNull().default(""),
  syncState: text("sync_state").notNull().default("none"),
  syncedAt: integer("synced_at", { mode: "timestamp_ms" }),
});

// Per-line standing goal + schedule （主线/自修/探索）. The goal is
// set separately from topics and stays resident: recommendations
// and queue-empty self-selection both follow it, and it never
// closes when a topic finishes. Topics live in the unified queue
// (learning_recommendations rows with status=adopted). The legacy
// topic/rounds columns below only carry the pre-unification
// self-set topic until ensureUnifiedQueue folds it into the queue
// once (queue_migrated=1), then topic is cleared.
export const learningConfig = sqliteTable("learning_config", {
  line: text("line").primaryKey(),
  topic: text("topic").notNull().default(""),
  goal: text("goal").notNull().default(""),
  // daily | every2 （每两天，48h interval) | daily2/daily3 （每天连学
  // 2/3 轮） | weekly | monthly (legacy) | paused.
  cycle: text("cycle", { enum: ["daily", "every2", "daily2", "daily3", "weekly", "monthly", "paused"] }).notNull().default("daily"),
  weekday: integer("weekday").notNull().default(0),
  time: text("time").notNull().default("11:31"),
  // every2 anchor date (Asia/Shanghai YYYY-MM-DD of a run day):
  // the 48h cron interval and every 约轮到 estimate align to it.
  freqAnchor: text("freq_anchor").notNull().default(""),
  rounds: integer("rounds").notNull().default(0),
  lastLearnedDate: text("last_learned_date").notNull().default(""),
  lastResult: text("last_result").notNull().default(""),
  progressState: text("progress_state").notNull().default("pending"),
  queueMigrated: integer("queue_migrated").notNull().default(0),
  // Rotation pointer: code of the standing goal learned last on
  // this line; the next batch starts after it (按目标轮换).
  lastGoalCode: text("last_goal_code").notNull().default(""),
  // One-time fold of the legacy single goal into learning_goals;
  // once 1, a line with zero goals stays zero (user closed them all)
  // instead of resurrecting the legacy goal on every read.
  goalsMigrated: integer("goals_migrated").notNull().default(0),
  syncState: text("sync_state").notNull().default("none"),
  syncedAt: integer("synced_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// One table, two roles. status=pending rows are Muse's
// recommendations awaiting user's decision. status=adopted rows are
// THE unified per-line queue stack: user-added topics (origin=self)
// and adopted recommendations (origin=adopted) in one queue,
// ordered by queue_order (head first). The head item is learned
// consecutively until remaining_rounds reaches 0, then it closes
// and disappears — no weight comparison, no alternation. A newly
// added self topic goes to the head, so its planned rounds run
// consecutively next even if older items still have rounds left;
// adopting appends to the tail. QUEUE.md mirrors this stack for
// the learning tasks and the WeChat bot (sync_state tracks it).
export const learningRecommendations = sqliteTable("learning_recommendations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  line: text("line", { enum: ["主线", "自修", "探索"] }).notNull(),
  // self = user added it himself; adopted = he adopted a
  // recommendation; auto = Muse picked it from the standing
  // goal (queue empty / no suitable recommendation);
  // recommendation = still pending his decision.
  origin: text("origin", { enum: ["self", "adopted", "auto", "recommendation"] }).notNull().default("recommendation"),
  // Short angle label （评测方法/智驾测试/摄影…) so a batch's diversity
  // is visible and enforceable: one batch, one angle per line at most.
  angle: text("angle").notNull().default(""),
  topic: text("topic").notNull(),
  // user's original wording before Muse polished it into `topic`
  // (self-added rows only; empty when unchanged).
  rawTopic: text("raw_topic").notNull().default(""),
  goal: text("goal").notNull().default(""),
  reason: text("reason").notNull().default(""),
  // Planned consecutive rounds (default 1) and rounds still left.
  // remaining hits 0 -> completed, out of the stack.
  plannedRounds: integer("planned_rounds").notNull().default(1),
  remainingRounds: integer("remaining_rounds").notNull().default(1),
  queueOrder: real("queue_order").notNull().default(0),
  // cancelled = removed from the queue （取消采纳/删除自定）: row is
  // deleted from user's view (never back to pending) but kept as a
  // tombstone so the same topic stays in a 14-day recommendation
  // cooldown (decidedAt = cancel time).
  // ignored = never recommended again. Adopted angles also feed
  // back: saveRecommendations drops new same-line same-angle items
  // while an adopted one is in the queue.
  // completed = learned / goal reached, closed out of the queue
  // (decidedAt = close time); never recommended again.
  status: text("status", { enum: ["pending", "adopted", "ignored", "cancelled", "completed"] }).notNull().default("pending"),
  rounds: integer("rounds").notNull().default(0),
  lastLearnedDate: text("last_learned_date").notNull().default(""),
  lastResult: text("last_result").notNull().default(""),
  progressState: text("progress_state").notNull().default("pending"),
  syncState: text("sync_state").notNull().default("none"),
  // Owning standing goal (learning_goals.id); 0 = not yet assigned
  // (pre-multigoal rows get folded onto the line's first goal).
  standingGoalId: integer("standing_goal_id").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  decidedAt: integer("decided_at", { mode: "timestamp_ms" }),
});

// Standing goals, several per line (2026-12-29 multigoal). Each
// goal owns its queue (learning_recommendations.standing_goal_id),
// its frequency (intervalDays / timesPerDay / time / paused) and
// its per-round budget scale. Learning rounds rotate across the
// line's goals; recommendations are generated per goal. `code` is
// the stable handle written into QUEUE.md and cron args
// (main-g1 / self-g1 / explore-g1, then -g2, -g3…).
export const learningGoals = sqliteTable("learning_goals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  code: text("code").notNull().unique(),
  line: text("line", { enum: ["主线", "自修", "探索"] }).notNull(),
  text: text("text").notNull().default(""),
  intervalDays: integer("interval_days").notNull().default(1),
  timesPerDay: integer("times_per_day").notNull().default(1),
  time: text("time").notNull().default("11:31"),
  paused: integer("paused").notNull().default(0),
  // Anchor date (Asia/Shanghai) of a run day; interval steps from it.
  anchor: text("anchor").notNull().default(""),
  // Per-round budget multiplier 0.5–2.0 (slider). High frequency
  // (avg >=2 rounds/day) halves the effective budget at run time.
  budgetScale: real("budget_scale").notNull().default(1),
  sort: integer("sort").notNull().default(0),
  syncState: text("sync_state").notNull().default("none"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Proactive-message management mirror （大肥鱼 tab): rotation weights
// (proactive-weights.json), timed/conditional reminders
// (reminders.json) and the goal pool (goals.json) in
// ~/workspace/wechat-bridge/front/, re-read by front.py every minute.
// JSON mirrors keep the file shapes; reminders/goals wrappers also
// carry deleted_ids tombstones so a delete survives the merge with
// entries the bot added since the last pull. Edits save here first,
// then an agent task merges them into the files and confirms back.
export const proactiveState = sqliteTable("proactive_state", {
  id: integer("id").primaryKey(),
  weightsJson: text("weights_json").notNull().default('{"weights":{"followup":30,"goal":25,"share":20,"greeting":15,"event":10},"initial":{"followup":30,"goal":25,"share":20,"greeting":15,"event":10},"counts":{},"halved_until":{},"paused_until":""}'),
  remindersJson: text("reminders_json").notNull().default('{"items":[],"deleted_ids":[]}'),
  goalsJson: text("goals_json").notNull().default('{"items":[],"deleted_ids":[]}'),
  syncState: text("sync_state").notNull().default("none"),
  syncedAt: integer("synced_at", { mode: "timestamp_ms" }),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
});
