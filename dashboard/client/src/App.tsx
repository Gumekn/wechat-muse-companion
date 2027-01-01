import { Component, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import whaleImg from "./assets/whale-girl.webp";

const FIELDS = actionFields<typeof Actions>();

type Status = ApiResponse<typeof api, "getStatus">;
type Learning = Status["learning"][number];
type Layer = Status["layers"][number];
type BotLayer = Status["botLayers"][number];
type CoreFile = Status["coreFiles"][number];
type Outcome = Status["outcomes"][number];
type Activity = Status["activity"][number];

type Line = "主线" | "自修" | "探索";
type Filter = "全部" | Line;
type ActivityCat = "记忆" | "学习" | "工具" | "任务" | "bot";
type ActivityFilter = "全部" | ActivityCat;
const ACTIVITY_FILTERS: ActivityFilter[] = ["全部", "记忆", "学习", "工具", "任务", "bot"];
const ACTIVITY_LABEL: Record<string, string> = {
  "记忆": "记忆", "学习": "学习", "工具": "工具", "任务": "任务", bot: "Bot",
};
type Tab = "overview" | "learning" | "bot" | "pet" | "outcomes";
type Detail =
  | { kind: "core"; key: string }
  | { kind: "bot"; key: string }
  | { kind: "learning"; id: number }
  | { kind: "outcome"; id: number }
  | { kind: "activity"; id: number };

const FILTERS: Filter[] = ["全部", "主线", "自修", "探索"];
const EDITABLE = new Set(["persona", "profile-core", "profile", "style", "diary"]);
const ENTRY_LAYERS = new Set(["memory", "atoms", "signals"]);
const ATOM_TYPES: Array<{ value: "plan" | "event" | "preference" | "habit" | "fact"; label: string; ttl: string }> = [
  { value: "fact", label: "事实", ttl: "180 天" },
  { value: "preference", label: "偏好", ttl: "60 天" },
  { value: "habit", label: "习惯", ttl: "90 天" },
  { value: "event", label: "事件", ttl: "7 天" },
  { value: "plan", label: "计划", ttl: "2 天" },
];
/* One-line mechanism shown on each Bot layer card; the full mechanism text
   (from the memory_layers rows, kept fresh by the refresh agent) shows at
   the top of the detail page. */
const MECHANISM: Record<string, string> = {
  persona: "纠正攒够生成提案，你点头才改。",
  proposals: "人设改动先提案、后批准；没点头，灵魂不动。",
  "profile-core": "常驻注入；攒够量才更新，先备份。",
  profile: "核心卡的底稿，不直接注入。",
  memory: "每 20 条蒸馏一条，保留最近 50 条。",
  atoms: "即时写入、下一条生效，过期退出。",
  chatlog: "实时记录，回复带最近 30 条。",
  sync: "事实与近况双向同步。",
  style: "跟着蒸馏学，保留最近 20 条习惯。",
  diary: "每天一句，保持连续性。",
  signals: "满 3 条触发人设提案。",
  mood: "心情同日稳定；在「大肥鱼」页看和管。",
  runtime: "ds 回复，脚本蒸馏同步，我 4 小时整合。",
};
/* Bot key -> memory_layers row holding the full mechanism text. */
const MECHANISM_LAYER: Record<string, string> = {
  persona: "人设", proposals: "人设", "profile-core": "核心卡", profile: "完整画像",
  memory: "情景记忆", atoms: "原子事实", chatlog: "聊天记录",
  sync: "事实回写 ＋ 主聊天快照", style: "表达风格 ＋ 日记", diary: "表达风格 ＋ 日记",
  mood: "每日心情 ＋ 主动推送",
};
/* Muse 本体 files: one-line mechanism per card + full text in detail.
   Kept clearly separate from the WeChat bot （大哥 vs ds 小弟）. */
const CORE_MECHANISM: Record<string, string> = {
  soul: "本体的人格与相处方式，我维护，你也能改。",
  memory: "事实、偏好、承诺；日常记录，变化进动态。",
  user: "身份、方向、偏好；新的一面慢慢补。",
  identity: "名字与身份，一眼确认谁是大哥。",
};
const CORE_FULL_MECHANISM: Record<string, string> = {
  soul: "这是 Muse 本体（大哥）的灵魂，和微信 ds 小弟的人设是两份、互不覆盖。我在日常协作里自己维护它，你在这里改完会备份 .bak、写回 ~/SOUL.md 并回读确认，下一轮对话就按新的来。所有写入都会记进动态。",
  memory: "本体长期记忆：事实、偏好、承诺和细节文件索引都在这份文件里。我在聊天、每日积累里自己记录更新；打开页面或手动刷新时检测发现文件变化，就会往动态里记一条「本体长期记忆已更新」。你也可以在这里手动改，写回 ~/MEMORY.md。含个人信息，只在这个工具里展示。",
  user: "本体画像：你是谁、怎么称呼、方向与偏好。我观察到新的一面会慢慢补，工作模式只是一面、不套全部生活。你在这里改完写回 ~/USER.md，下一轮就生效，写入记进动态。含个人信息，只在这个工具里展示。",
  identity: "本体的身份卡：名字、是什么。改完写回 ~/IDENTITY.md 并回读确认，写入记进动态。",
};

/* Layers with no Bot file to manage here: read-only summary cards so every
   mechanism has its card in the merged list. */
const READONLY_KEYS = new Set(["chatlog", "sync", "mood"]);
const READONLY_LAYERS: Array<{ layer: BotLayer }> = [
  {
    layer: {
      id: -1, key: "chatlog", groupName: "记忆", name: "聊天记录", status: "实时",
      updatedLabel: "", summary: "微信对话逐条记录，原文不进这个页面。",
      hasContent: false, syncState: "readonly", syncedAt: null, fileLabel: "",
    },
  },
  {
    layer: {
      id: -2, key: "sync", groupName: "记忆", name: "事实回写 ＋ 主聊天快照", status: "双向同步",
      updatedLabel: "", summary: "同步的是事实和状态，不是对话记录本身。",
      hasContent: false, syncState: "readonly", syncedAt: null, fileLabel: "",
    },
  },
  {
    layer: {
      id: -3, key: "mood", groupName: "状态", name: "每日心情 ＋ 主动推送", status: "天天换",
      updatedLabel: "", summary: "点开去大肥鱼页：看心情与主动性，参数都能调。",
      hasContent: false, syncState: "readonly", syncedAt: null, fileLabel: "",
    },
  },
];
function mergedBotLayers(botLayers: BotLayer[]): BotLayer[] {
  const out: BotLayer[] = [];
  for (const item of botLayers) {
    out.push(item);
    if (item.key === "atoms") {
      out.push(...READONLY_LAYERS.filter((r) => r.layer.groupName === "记忆").map((r) => r.layer));
    }
    if (item.key === "signals") {
      out.push(...READONLY_LAYERS.filter((r) => r.layer.key === "mood").map((r) => r.layer));
    }
  }
  return out;
}

function lineOf(item: Learning): Line {
  return item.category === "自修" || item.category === "探索" ? item.category : "主线";
}
function fmtDate(iso: string) {
  const [y = "", m = "", d = ""] = iso.split("-");
  return `${y} 年 ${Number(m)} 月 ${Number(d)} 日`;
}
/* List rows use the short form; the year only matters in detail. */
function fmtShortDate(iso: string) {
  const [, m = "", d = ""] = iso.split("-");
  return m && d ? `${Number(m)}月${Number(d)}日` : iso;
}
function fmtUpdated(iso: string | null) {
  if (!iso) return "";
  return new Date(iso).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
function fmtCheck(iso: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay
    ? d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
    : d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
/* Relative freshness ("刚刚更新 / 12秒前更新"), ticking on its own
 * 15s clock so only this little label re-renders — the page around it
 * never moves. Fed by the last detection stamp: detection runs once
 * on open and on manual refresh only (no auto polling), so this
 * label honestly ages until user taps refresh. */
function RelativeCheck({ at }: { at: string | null }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), 15000);
    return () => window.clearInterval(id);
  }, []);
  if (!at) return <>还没检测过</>;
  const secs = Math.max(0, Math.floor((Date.now() - new Date(at).getTime()) / 1000));
  if (secs < 10) return <>刚刚更新</>;
  if (secs < 60) return <>{secs}秒前更新</>;
  if (secs < 3600) return <>{Math.floor(secs / 60)}分钟前更新</>;
  return <>{fmtCheck(at)} 更新</>;
}
function fmtEntryTs(ts: unknown): string {
  if (typeof ts === "number") {
    return new Date(ts * 1000).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }
  if (typeof ts === "string" && ts) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    }
    return ts.slice(0, 16).replace("T", " ");
  }
  return "";
}

/* Activity details often end with a 来源：… sentence that repeats
 * what the category + title already say. Drop that trailing
 * sentence on display (the stored record is untouched). */
function stripSource(detail: string): string {
  return detail
    .replace(/[。；;]?\s*来源[:：][^。；;]*[。；;]?\s*$/, "")
    .replace(/^来源[:：][^。；;]*[。；;]\s*/, "")
    .trim();
}

/* Bot layer names/statuses as stored use internal shorthand
 * （原子事实/核心卡/纠正信号…); show plain words instead. The
 * stored names stay as-is — this is display only. */
const LAYER_DISPLAY_NAME: Record<string, string> = {
  proposals: "人设改动待确认",
  "profile-core": "核心印象",
  memory: "聊天沉淀",
  atoms: "一条条记下的事",
  style: "说话风格",
  signals: "你纠正过的话",
};
function layerName(layer: BotLayer): string {
  return LAYER_DISPLAY_NAME[layer.key] ?? layer.name;
}
const LAYER_DISPLAY_STATUS: Record<string, string> = {
  "无待批提案": "没有待确认的改动",
  "常驻注入": "每条回复都带着",
  "待生成": "还没生成",
};
function layerStatus(layer: BotLayer): string {
  return LAYER_DISPLAY_STATUS[layer.status] ?? layer.status;
}

/* ---------------- motion primitives ---------------- */

/* Entrance motion is a first-paint courtesy only. After the first
 * moments the root gets .enter-done and every list/card entrance is
 * disabled for good: tab switches, filter changes and data landings
 * must never replay rise/fade (that replay was half the 闪屏/切屏花屏). */
let entranceDone = false;

function Reveal({ children, delay = 0 }: { children: ReactNode; delay?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) { setInView(true); io.disconnect(); }
      },
      { threshold: 0.02, rootMargin: "0px 0px 10% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  if (entranceDone) return <div>{children}</div>;
  return (
    <div ref={ref} className={`reveal ${inView ? "is-in" : ""}`} style={{ animationDelay: `${delay}ms` }}>
      {children}
    </div>
  );
}

function ChevronRight() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={`h-4 w-4 ${spinning ? "spin" : ""}`} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
    </svg>
  );
}

/* ---------------- shared bits ---------------- */

/* One tag language everywhere: accent = active/attention,
 * seg = neutral state, danger = failed/destructive. */
function Chip({ children, tone = "soft" }: {
  children: ReactNode; tone?: "soft" | "seg" | "danger";
}) {
  const cls = tone === "soft"
    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
    : tone === "danger"
      ? "bg-red-500/10 text-red-500"
      : "bg-[var(--seg)] text-[var(--dim)]";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ${cls}`}>
      {children}
    </span>
  );
}

/* One button language everywhere: ink = primary action,
 * accent = adopt/confirm-positive, seg = secondary,
 * danger-soft = destructive. Same height, radius, weight. */
const btnPrimary = "press rounded-full bg-[var(--ink)] px-4 py-2 text-sm font-semibold text-[var(--on-ink)] disabled:opacity-50";
const btnAccent = "press rounded-full bg-[var(--accent)] px-4 py-2 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50";
const btnSoft = "press rounded-full bg-[var(--seg)] px-4 py-2 text-sm font-medium text-[var(--text)] disabled:opacity-50";
const btnDangerSoft = "press inline-flex min-w-11 items-center justify-center px-2 py-2 text-sm font-medium text-red-500 disabled:opacity-50";
const btnSmall = "press inline-flex min-w-11 shrink-0 items-center justify-center px-2 py-1.5 text-center text-[13px] font-medium text-[var(--accent)] disabled:opacity-50";
const btnSmallDanger = "press inline-flex min-w-11 shrink-0 items-center justify-center px-2 py-1.5 text-center text-[13px] font-medium text-red-500 disabled:opacity-50";
/* Buttons whose label lengthens while working （刷新状态 → 正在检测……)
 * reserve their widest width up front so neighbours never jump. */
const btnStable = "min-w-[7.5rem] justify-center text-center";
const fieldCls = "field w-full rounded-xl bg-[var(--surface-2)] px-3.5 py-2.5 text-[15px] text-[var(--text)]";

/* Detail folding: one line stays visible, the long explanation
 * opens in place. Used for mechanism text and card intros so
 * lists stay scannable without losing the full story. */
function Fold({ label = "展开说明", children }: { label?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button" aria-expanded={open} aria-label={open ? "收起说明" : label}
        onClick={() => setOpen((o) => !o)}
        className="press inline-flex items-center gap-1 text-[13px] font-medium text-[var(--dim)]"
      >
        {open ? "收起" : label}
        <span aria-hidden className={`chev ${open ? "open" : ""}`}>
          <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </span>
      </button>
      {open && <div className="rise mt-2">{children}</div>}
    </div>
  );
}

function MechanismBox({ short, full }: { short: string; full?: string }) {
  const showFold = full && full !== short;
  return (
    <div className="mt-3 max-w-xl">
      <p className="text-sm leading-relaxed text-[var(--dim)]">
        <span className="font-semibold text-[var(--text)]">机制 · </span>
        {short}
      </p>
      {showFold && (
        <div className="mt-1.5">
          <Fold label="展开机制">
            <p className="text-sm leading-relaxed text-[var(--dim)]">{full}</p>
          </Fold>
        </div>
      )}
    </div>
  );
}

/* Local-update pattern (from the 采纳 fix, now everywhere):
 * a save patches only its own slice of the status cache
 * optimistically and never invalidates ["status"] — a full
 * refetch re-rendered every keep-alive tab and read as 卡+闪屏.
 * The server pushes exactly once when the write-back confirms,
 * and structural sharing keeps unchanged rows identical. */
function usePatchStatus() {
  const queryClient = useQueryClient();
  const patch = useCallback((fn: (old: Status) => Status) => {
    queryClient.setQueryData<Status>(["status"], (old) => (old ? fn(old) : old));
  }, [queryClient]);
  const snapshot = useCallback(
    () => queryClient.getQueryData<Status>(["status"]), [queryClient]);
  const restore = useCallback((prev: Status | undefined) => {
    if (prev) queryClient.setQueryData(["status"], prev);
  }, [queryClient]);
  return { queryClient, patch, snapshot, restore };
}

function SyncBadge({ layer, target = "微信 Bot" }: { layer: { syncState: string; syncedAt: string | null }; target?: string }) {
  if (layer.syncState === "pending") {
    return (
      <Chip tone="seg">
        <span aria-hidden className="pulse-dot h-1.5 w-1.5 rounded-full bg-[var(--faint)]" />
        同步到{target}中…
      </Chip>
    );
  }
  if (layer.syncState === "failed") return <Chip tone="danger">同步失败，内容还在</Chip>;
  if (layer.syncState === "synced" && layer.syncedAt) {
    return <span className="tnum text-xs text-[var(--faint)]">已同步 · {fmtUpdated(layer.syncedAt)}</span>;
  }
  return <span className="text-xs text-[var(--faint)]">还没拉取</span>;
}

/** Minimal, safe markdown-lite rendering: headings, bullets, paragraphs. */
function DocText({ content }: { content: string }) {
  const blocks: ReactNode[] = [];
  let bullets: string[] = [];
  const flush = (key: string) => {
    if (bullets.length) {
      const items = bullets;
      blocks.push(
        <ul key={key} className="space-y-1.5">
          {items.map((b, i) => (
            <li key={i} className="flex gap-2.5 text-[15px] leading-relaxed">
              <span aria-hidden className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-[var(--faint)]" />
              <span>{b}</span>
            </li>
          ))}
        </ul>,
      );
      bullets = [];
    }
  };
  content.split("\n").forEach((raw, i) => {
    const t = raw.trim();
    if (!t) { flush(`b${i}`); return; }
    if (t.startsWith("- ") || t.startsWith("* ")) { bullets.push(t.slice(2)); return; }
    flush(`b${i}`);
    if (t.startsWith("### ")) blocks.push(<h4 key={i} className="display pt-2 text-[16px] font-semibold">{t.slice(4)}</h4>);
    else if (t.startsWith("## ")) blocks.push(<h3 key={i} className="display pt-3 text-[18px] font-semibold">{t.slice(3)}</h3>);
    else if (t.startsWith("# ")) blocks.push(<h3 key={i} className="display pt-2 text-[20px] font-semibold">{t.slice(2)}</h3>);
    else blocks.push(<p key={i} className="text-[15px] leading-relaxed">{t}</p>);
  });
  flush("end");
  return <div className="space-y-3">{blocks}</div>;
}

function ConfirmModal({ title, body, confirmLabel, danger, busy, onConfirm, onCancel }: {
  title: string; body: string; confirmLabel: string; danger?: boolean; busy?: boolean;
  onConfirm: () => void; onCancel: () => void;
}) {
  // Backdrop tap / Escape always dismiss (unless a save is in
  // flight): a modal that cannot be dismissed is a frozen page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/35 p-4 sm:items-center"
      role="dialog" aria-modal="true" aria-label={title}
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onCancel(); }}
    >
      <div className="glass rise w-full max-w-[400px] rounded-[24px] p-5 shadow-[var(--shadow-lg)]">
        <h2 className="display text-lg font-semibold">{title}</h2>
        <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">{body}</p>
        <div className="mt-5 grid grid-cols-2 gap-2.5">
          <button type="button" onClick={onCancel} disabled={busy} className="press rounded-full bg-[var(--seg)] py-2.5 text-sm font-medium">先不</button>
          <button
            type="button" onClick={onConfirm} disabled={busy}
            className={`press rounded-full py-2.5 text-sm font-semibold disabled:opacity-60 ${danger ? "bg-red-500 text-white" : "bg-[var(--ink)] text-[var(--on-ink)]"}`}
          >
            {busy ? "处理中…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/* A render throw must never take the whole page down (blank,
 * 点不动划不动, host reloads it back to the top). The boundary
 * wraps only the page content — the tab bar stays alive outside
 * it, and switching tab (resetKey change) or tapping retry
 * recovers in place without a reload. */
class ContentBoundary extends Component<
  { children: ReactNode; resetKey: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.failed) {
      this.setState({ failed: false });
    }
  }
  render() {
    if (this.state.failed) {
      return (
        <div className="pt-14">
          <h1 className="display text-3xl font-semibold">这一页卡了一下</h1>
          <p className="mt-2 text-[var(--dim)]">不用重开，点下面就能接着看；底部导航也还能用。</p>
          <button
            type="button"
            onClick={() => this.setState({ failed: false })}
            className={`${btnPrimary} mt-5`}
          >
            恢复这一页
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function DetailHeader({ eyebrow, title, onBack, children }: {
  eyebrow: string; title: string; onBack: () => void; children?: ReactNode;
}) {
  return (
    <div className="pt-8 sm:pt-10">
      <button type="button" onClick={onBack} aria-label="返回上一页" className="press -ml-1 flex items-center gap-1 text-sm font-medium text-[var(--accent)]">
        <svg aria-hidden viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="m15 6-6 6 6 6" />
        </svg>
        返回
      </button>
      <p className="mt-5 text-[13px] font-medium text-[var(--faint)]">{eyebrow}</p>
      <h1 className="display mt-1 text-[26px] font-semibold leading-snug sm:text-[30px]">{title}</h1>
      {children}
    </div>
  );
}

/* ---------------- 多目标队列：每线多常驻目标 ----------------
 * Each line holds several standing goals; every goal owns its
 * queue, its frequency (one quiet line, tap to open the drawer
 * with interval-days / times-per-day steppers + time) and its
 * per-round budget slider with a live cost estimate. Rounds
 * rotate across goals; recommendations are per goal. 添加/收起/
 * 编辑 toggles all share one button style. */

type PlanLine = Status["learningPlan"][number];
type LearningGoal = Status["learningGoals"][number];
type Recommendation = Status["recommendations"][number];
const ORIGIN_LABEL: Record<string, string> = {
  self: "你定的", adopted: "你选的", auto: "我挑的",
};
const LINE_ORDER: Line[] = ["主线", "自修", "探索"];
/* One style for every 添加/收起/编辑 toggle on the learning page. */
/* min-w reserves the wider 添加 label so toggling to 收起 never
 * shifts the row; height comes from the 44px base rule. */
const toggleBtn = "press inline-flex min-h-11 min-w-[6.75rem] shrink-0 items-center justify-center gap-1 rounded-full bg-[var(--seg)] px-3 text-center text-[13px] font-medium text-[var(--accent)] disabled:opacity-50";

function budgetOf(g: { intervalDays: number; timesPerDay: number; budgetScale: number }) {
  const halved = g.timesPerDay / Math.max(1, g.intervalDays) >= 2;
  const eff = g.budgetScale * (halved ? 0.5 : 1);
  return {
    halved, eff,
    search: Math.min(4, Math.max(1, Math.round(4 * eff))),
    sources: Math.min(6, Math.max(2, Math.round(6 * eff))),
    forumVideoMin: Math.min(20, Math.max(5, Math.round(20 * eff))),
    tokensWan: Math.round(2.4 * eff * 10) / 10,
    minutes: Math.round(16 * eff + 4),
  };
}
function freqLine(g: LearningGoal): string {
  if (g.paused) return `已暂停 · 投入 ${g.budgetScale.toFixed(1)} 倍`;
  const freq = g.intervalDays <= 1
    ? `每天学 ${g.timesPerDay} 次`
    : `每 ${g.intervalDays} 天学 ${g.timesPerDay} 次`;
  return `${freq} · ${g.time} · 投入 ${g.budgetScale.toFixed(1)} 倍${budgetOf(g).halved ? " 减半" : ""} · 下次${goalNextLabel(g)}`;
}
function shanghaiNowWall(): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "numeric",
    day: "numeric", hour: "numeric", minute: "numeric", hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => Number(parts.find((x) => x.type === t)?.value ?? 0);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"));
}
function goalNextLabel(g: LearningGoal, offsetRounds = 0): string {
  if (g.paused) return "已暂停";
  const nowWall = shanghaiNowWall();
  const [hh = 11, mm = 31] = g.time.split(":").map(Number);
  let cand: number;
  if (g.anchor) {
    const [ay = 2026, am = 1, ad = 1] = g.anchor.split("-").map(Number);
    cand = Date.UTC(ay, am - 1, ad, hh, mm);
    const step = Math.max(1, g.intervalDays) * 86400_000;
    while (cand <= nowWall) cand += step;
  } else {
    const d0 = new Date(nowWall);
    cand = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate(), hh, mm);
    if (cand <= nowWall) cand += Math.max(1, g.intervalDays) * 86400_000;
  }
  cand += Math.floor(offsetRounds / Math.max(1, g.timesPerDay))
    * Math.max(1, g.intervalDays) * 86400_000;
  const d = new Date(cand);
  const todayWall = Math.floor(nowWall / 86400_000) * 86400_000;
  const dayDiff = Math.round(
    (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - todayWall) / 86400_000);
  const dayLabel = dayDiff === 0 ? "今天" : dayDiff === 1 ? "明天" : `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
  return `${offsetRounds > 0 ? "约" : ""}${dayLabel} ${g.time}`;
}

function LearnStepper({ label, value, min, max, unit, onChange }: {
  label: string; value: number; min: number; max: number; unit: string;
  onChange: (n: number) => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <span className="shrink-0 whitespace-nowrap text-[13px] text-[var(--dim)]">{label}</span>
      <div className="flex shrink-0 items-center gap-1" role="group" aria-label={label}>
        <button
          type="button" aria-label={`${label}减少`} disabled={value <= min}
          onClick={() => onChange(Math.max(min, value - 1))}
          className="press flex h-11 w-11 items-center justify-center rounded-full bg-[var(--seg)] text-base disabled:opacity-40"
        >−</button>
        <span className="tnum w-11 shrink-0 whitespace-nowrap text-center text-sm font-medium">{value} {unit}</span>
        <button
          type="button" aria-label={`${label}增加`} disabled={value >= max}
          onClick={() => onChange(Math.min(max, value + 1))}
          className="press flex h-11 w-11 items-center justify-center rounded-full bg-[var(--seg)] text-base disabled:opacity-40"
        >+</button>
      </div>
    </div>
  );
}

type GoalDraft = {
  text: string; intervalDays: number; timesPerDay: number;
  time: string; paused: boolean; budgetScale: number;
};

const LearningPlan = memo(function LearningPlan({ plan, goals, recommendations, notify }: {
  plan: PlanLine[] | undefined;
  goals: LearningGoal[] | undefined;
  recommendations: Recommendation[] | undefined;
  notify: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const allGoals = goals ?? [];
  const goalsOf = (line: string) => allGoals.filter((g) => g.line === line)
    .sort((a, b) => a.sort - b.sort || a.id - b.id);
  const [openFreq, setOpenFreq] = useState<number | null>(null);
  const [draft, setDraft] = useState<GoalDraft | null>(null);
  const [confirmDeleteGoal, setConfirmDeleteGoal] = useState<number | null>(null);
  const [addGoalLine, setAddGoalLine] = useState<string | null>(null);
  const [newGoalText, setNewGoalText] = useState("");
  const [addGoalId, setAddGoalId] = useState<number | null>(null);
  const [addTopic, setAddTopic] = useState("");
  const [addItemGoal, setAddItemGoal] = useState("");
  const [addGoalDraft, setAddGoalDraft] = useState(false);
  const [addRounds, setAddRounds] = useState(1);
  const [addError, setAddError] = useState("");
  const [openItem, setOpenItem] = useState<number | null>(null);
  const [editItem, setEditItem] = useState<number | null>(null);
  const [editTopic, setEditTopic] = useState("");
  const [editGoal, setEditGoal] = useState("");
  const [confirmAction, setConfirmAction] = useState<{ id: number; kind: "complete" | "cancel" } | null>(null);

  const patchStatus = useCallback((fn: (old: Status) => Status) => {
    queryClient.setQueryData<Status>(["status"], (old) => (old ? fn(old) : old));
  }, [queryClient]);

  const saveGoal = useMutation({
    mutationFn: (v: { id?: number; line: Line } & GoalDraft) => api.saveLearningGoal(v),
    onSuccess: (r) => {
      if (r.goal) {
        const goal = r.goal;
        patchStatus((old) => ({
          ...old,
          learningGoals: [...old.learningGoals.filter((g) => g.id !== goal.id), goal]
            .sort((a, b) => LINE_ORDER.indexOf(a.line as Line) - LINE_ORDER.indexOf(b.line as Line)
              || a.sort - b.sort || a.id - b.id),
        }));
      }
      setOpenFreq(null); setDraft(null); setAddGoalLine(null); setNewGoalText("");
      notify(r.message);
    },
    onError: (e) => notify(e instanceof Error ? e.message : "没存上，再试一次。"),
  });

  const deleteGoal = useMutation({
    mutationFn: (id: number) => api.deleteLearningGoal({ id }),
    onMutate: (id) => {
      const prev = queryClient.getQueryData<Status>(["status"]);
      patchStatus((old) => {
        const line = old.learningGoals.find((x) => x.id === id)?.line;
        const siblings = old.learningGoals
          .filter((g) => g.line === line)
          .sort((a, b) => a.sort - b.sort || a.id - b.id);
        const idx = siblings.findIndex((g) => g.id === id);
        const heir = siblings[idx + 1] ?? siblings[idx - 1];
        return {
          ...old,
          learningGoals: old.learningGoals.filter((g) => g.id !== id),
          recommendations: old.recommendations.map((r) => (r.standingGoalId === id
            ? { ...r, standingGoalId: heir?.id ?? 0 } : r)),
        };
      });
      setConfirmDeleteGoal(null); setOpenFreq(null); setDraft(null);
      return { prev };
    },
    onSuccess: (r, _v, ctx) => {
      if (!r.ok && ctx?.prev) queryClient.setQueryData(["status"], ctx.prev);
      notify(r.message);
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["status"], ctx.prev);
      notify(e instanceof Error ? e.message : "没关上，再试一次。");
    },
  });

  const suggestGoalMut = useMutation({
    mutationFn: (v: { line: Line; topic: string; standingGoalId: number }) => api.suggestItemGoal(v),
    onSuccess: (r) => {
      setAddTopic(r.topic); setAddItemGoal(r.goal);
      setAddGoalDraft(true); setAddError("");
    },
    onError: (e) => setAddError(e instanceof Error ? e.message : "没生成出来，自己写一句验收标准也行。"),
  });

  const addTopicMut = useMutation({
    mutationFn: (v: { line: Line; topic: string; plannedRounds: number; itemGoal: string; standingGoalId: number }) =>
      api.addLearningTopic({ ...v, origin: "self" }),
    onSuccess: (r) => {
      if (r.item) {
        const item = r.item;
        patchStatus((old) => ({
          ...old,
          recommendations: [...old.recommendations.filter((x) => x.id !== item.id), item],
        }));
      }
      setAddTopic(""); setAddItemGoal(""); setAddGoalDraft(false);
      setAddRounds(1); setAddError(""); setAddGoalId(null);
      notify(r.message);
    },
    onError: (e) => notify(e instanceof Error ? e.message : "没加上，再试一次。"),
  });

  const request = useMutation({
    mutationFn: () => api.requestRecommendations({}),
    onSuccess: (r) => notify(r.message),
    onError: (e) => notify(e instanceof Error ? e.message : "没能开始，再试一次。"),
  });

  const decide = useMutation({
    mutationFn: (v: { id: number; decision: "adopt" | "ignore" | "cancel" | "complete" }) => api.decideRecommendation(v),
    onMutate: (v) => {
      const prev = queryClient.getQueryData<Status>(["status"]);
      patchStatus((old) => {
        if (v.decision !== "adopt") {
          return { ...old, recommendations: old.recommendations.filter((r) => r.id !== v.id) };
        }
        const row = old.recommendations.find((r) => r.id === v.id);
        const tail = Math.max(0, ...old.recommendations
          .filter((r) => r.status === "adopted" && r.standingGoalId === row?.standingGoalId)
          .map((r) => r.queueOrder)) + 10;
        return {
          ...old,
          recommendations: old.recommendations.map((r) => (r.id === v.id
            ? {
              ...r, status: "adopted", origin: "adopted", syncState: "pending",
              plannedRounds: 1, remainingRounds: 1, queueOrder: tail,
              rounds: 0, lastLearnedDate: "", lastResult: "",
              progressState: "synced", adoptedAt: new Date().toISOString(),
            }
            : r)),
        };
      });
      return { prev };
    },
    onSuccess: (r, _v, ctx) => {
      if (!r.ok && ctx?.prev) queryClient.setQueryData(["status"], ctx.prev);
      setConfirmAction(null);
      notify(r.message);
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["status"], ctx.prev);
      notify(e instanceof Error ? e.message : "没处理上，再试一次。");
    },
  });
  const decidingId = decide.isPending ? decide.variables?.id : undefined;

  const updateItem = useMutation({
    mutationFn: (v: { id: number; moveToHead?: boolean; remainingRounds?: number; topic?: string; goal?: string }) =>
      api.updateQueueItem({
        id: v.id, moveToHead: v.moveToHead ?? false,
        remainingRounds: v.remainingRounds, topic: v.topic, goal: v.goal,
      }),
    onMutate: (v) => {
      const prev = queryClient.getQueryData<Status>(["status"]);
      patchStatus((old) => {
        const row = old.recommendations.find((r) => r.id === v.id);
        const head = Math.min(0, ...old.recommendations
          .filter((r) => r.status === "adopted" && r.standingGoalId === row?.standingGoalId)
          .map((r) => r.queueOrder)) - 10;
        return {
          ...old,
          recommendations: old.recommendations.map((r) => {
            if (r.id !== v.id) return r;
            const remaining = v.remainingRounds ?? r.remainingRounds;
            return {
              ...r, syncState: "pending",
              topic: v.topic ?? r.topic,
              goal: v.goal ?? r.goal,
              remainingRounds: remaining,
              plannedRounds: Math.max(remaining, r.plannedRounds + (remaining - r.remainingRounds)),
              queueOrder: v.moveToHead ? head : r.queueOrder,
            };
          }),
        };
      });
      return { prev };
    },
    onSuccess: (r, _v, ctx) => {
      if (!r.ok && ctx?.prev) queryClient.setQueryData(["status"], ctx.prev);
      notify(r.message);
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["status"], ctx.prev);
      notify(e instanceof Error ? e.message : "没改上，再试一次。");
    },
  });

  const syncProgress = useMutation({
    mutationFn: () => api.syncLearningProgress({}),
    onSuccess: (r) => notify(r.message),
    onError: (e) => notify(e instanceof Error ? e.message : "没能开始对齐，再试一次。"),
  });

  const pending = (recommendations ?? []).filter((r) => r.status === "pending");
  const queueOfGoal = (goalId: number) => (recommendations ?? [])
    .filter((r) => r.status === "adopted" && r.standingGoalId === goalId)
    .sort((a, b) => (a.queueOrder ?? 0) - (b.queueOrder ?? 0)
      || (a.adoptedAt ?? "").localeCompare(b.adoptedAt ?? "") || a.id - b.id);
  const progressPending = (recommendations ?? []).some((r) =>
    r.status === "adopted" && (r.progressState === "pending" || typeof r.rounds !== "number"));
  const inputCls = "field w-full rounded-xl bg-[var(--surface-2)] px-3.5 py-2.5 text-[15px]";
  const smallBtn = toggleBtn;

  const submitAdd = (line: Line, goalId: number) => {
    if (!addTopic.trim()) { setAddError("先写主题。"); return; }
    setAddError("");
    if (!addItemGoal.trim()) {
      setAddError("先拟一个学完的标准，你确认或改完再添加。");
      suggestGoalMut.mutate({ line, topic: addTopic.trim(), standingGoalId: goalId });
      return;
    }
    addTopicMut.mutate({
      line, topic: addTopic.trim(), plannedRounds: addRounds,
      itemGoal: addItemGoal.trim(), standingGoalId: goalId,
    });
  };

  const openDrawer = (g: LearningGoal) => {
    if (openFreq === g.id) { setOpenFreq(null); setDraft(null); return; }
    setOpenFreq(g.id);
    setDraft({
      text: g.text, intervalDays: g.intervalDays, timesPerDay: g.timesPerDay,
      time: g.time, paused: g.paused, budgetScale: g.budgetScale,
    });
    setConfirmDeleteGoal(null);
  };

  return (
    <section aria-label="接下来学什么" className="card mt-5 px-5 py-4 sm:px-6" style={{ borderRadius: 24 }}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="display text-[17px] font-semibold">接下来学什么</h2>
        {progressPending && (
          <button
            type="button" disabled={syncProgress.isPending}
            onClick={() => syncProgress.mutate()}
            className={toggleBtn}
          >
            {syncProgress.isPending ? "对齐中…" : "对齐进展"}
          </button>
        )}
      </div>

      {LINE_ORDER.map((line) => {
        const lineGoals = goalsOf(line);
        const linePlan = plan?.find((p) => p.line === line);
        return (
          <div key={line} className="mt-4 border-t border-[var(--hairline)] pt-4 first:mt-2 first:border-t-0 first:pt-1">
            <div className="flex items-center gap-2.5">
              <h3 className="display text-[16px] font-semibold">{line}</h3>
              <span className="tnum text-[13px] text-[var(--faint)]">{lineGoals.length} 个长期方向</span>
              <button
                type="button"
                aria-label={`${addGoalLine === line ? "收起" : "添加"}${line}长期方向`}
                aria-expanded={addGoalLine === line}
                onClick={() => { setAddGoalLine(addGoalLine === line ? null : line); setNewGoalText(""); }}
                className={`${toggleBtn} ml-auto`}
              >
                {addGoalLine === line ? "收起" : "＋ 添加长期方向"}
              </button>
            </div>

            {addGoalLine === line && (
              <div className="rise mt-3 space-y-2.5 rounded-2xl bg-[var(--surface-2)] px-4 py-3.5">
                <div>
                  <label htmlFor={`new-goal-${line}`} className="text-[13px] font-medium text-[var(--dim)]">
                    长期方向（一直往这个方向学）
                  </label>
                </div>
                <textarea
                  id={`new-goal-${line}`}
                  aria-label={`${line}新长期方向`}
                  {...FIELDS.saveLearningGoal.text}
                  rows={2}
                  placeholder="如：掌握智驾仿真测试的指标体系"
                  value={newGoalText} onChange={(e) => setNewGoalText(e.target.value)}
                  className="field w-full resize-none rounded-xl bg-[var(--surface)] px-3.5 py-2.5 text-[15px] leading-relaxed"
                />
                <p className="tnum text-[13px] leading-relaxed text-[var(--faint)]">添加后每天学 1 次，一次约 {budgetOf({ intervalDays: 1, timesPerDay: 1, budgetScale: 1 }).tokensWan} 万 token · 约 {budgetOf({ intervalDays: 1, timesPerDay: 1, budgetScale: 1 }).minutes} 分钟</p>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => { setAddGoalLine(null); setNewGoalText(""); }}
                    className={toggleBtn}
                  >
                    取消
                  </button>
                  <button
                    type="button" disabled={saveGoal.isPending || !newGoalText.trim()}
                    aria-label={`确认添加${line}长期方向`}
                    onClick={() => saveGoal.mutate({
                      line, text: newGoalText.trim(), intervalDays: 1, timesPerDay: 1,
                      time: linePlan?.time ?? "11:31", paused: false, budgetScale: 1,
                    })}
                    className="press min-h-11 shrink-0 rounded-full bg-[var(--accent)] px-4 text-[13px] font-medium text-[var(--on-accent)] disabled:opacity-50"
                  >
                    {saveGoal.isPending ? "添加中…" : "确认添加"}
                  </button>
                </div>
              </div>
            )}

            {lineGoals.length === 0 && (
              <p className="mt-2.5 text-sm text-[var(--faint)]">还没定，添加一个，我按它挑要学的事。</p>
            )}

            {lineGoals.map((g, gi) => {
              const queue = queueOfGoal(g.id);
              let roundsAhead = 0;
              const drawerOpen = openFreq === g.id && draft;
              const b = budgetOf(draft ?? g);
              return (
                <div key={g.id} className={gi > 0 ? "mt-4 border-t border-[var(--hairline)] pt-3.5" : "mt-3.5"}>
                  <div className="flex items-center gap-3">
                    <p className="min-w-0 flex-1 text-[12px] font-medium text-[var(--faint)]">长期方向 {gi + 1}</p>
                    <button
                      type="button"
                      aria-label={`${addGoalId === g.id ? "收起" : "添加"}要学的事到${line}长期方向${gi + 1}最前面`}
                      aria-expanded={addGoalId === g.id}
                      onClick={() => {
                        const opening = addGoalId !== g.id;
                        setAddGoalId(opening ? g.id : null);
                        if (opening) { setAddItemGoal(""); setAddGoalDraft(false); }
                        setAddError("");
                      }}
                      className={toggleBtn}
                    >
                      {addGoalId === g.id ? "收起" : "＋ 添加要学的事"}
                    </button>
                  </div>
                  {/* 标题+频率整行可点，点开抽屉调 */}
                  <button
                    type="button"
                    aria-label={`设置${line}长期方向${gi + 1}学习频率与投入，当前${freqLine(g)}`}
                    aria-expanded={Boolean(drawerOpen)}
                    onClick={() => openDrawer(g)}
                    className="press mt-1 flex w-full items-center gap-2 py-1.5 text-left"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-[15px] font-medium leading-snug">
                        {g.text || <span className="text-[var(--faint)]">待你定，我按它挑要学的事</span>}
                      </span>
                      <span className="tnum mt-0.5 block truncate text-[13px] text-[var(--faint)]">{freqLine(g)}</span>
                    </span>
                    <span aria-hidden className={`chev shrink-0 text-[var(--faint)] ${drawerOpen ? "open" : ""}`}><ChevronRight /></span>
                  </button>

                  {drawerOpen && draft && (
                    <div className="rise mt-2 space-y-3.5 rounded-2xl bg-[var(--surface-2)] px-4 py-3.5">
                      <div>
                        <label htmlFor={`goal-text-${g.id}`} className="text-[13px] font-medium text-[var(--dim)]">
                          长期方向（一直往这个方向学）
                        </label>
                        <textarea
                          id={`goal-text-${g.id}`}
                          aria-label={`${line}长期方向${gi + 1}`}
                          {...FIELDS.saveLearningGoal.text}
                          rows={2}
                          placeholder="长期方向"
                          value={draft.text}
                          onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                          className="field mt-1.5 w-full resize-none rounded-xl bg-[var(--surface)] px-3.5 py-2.5 text-[15px] leading-relaxed"
                        />
                      </div>
                      <div className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-2.5">
                        <LearnStepper
                          label="间隔" value={draft.intervalDays} min={1} max={30} unit="天"
                          onChange={(n) => setDraft({ ...draft, intervalDays: n })}
                        />
                        <label className="flex items-center justify-end text-[13px] text-[var(--dim)]">
                          <span className="sr-only">时间</span>
                          <input
                            type="time" aria-label={`${line}长期方向${gi + 1}时间`} value={draft.time}
                            onChange={(e) => setDraft({ ...draft, time: e.target.value || draft.time })}
                            className="field tnum min-h-11 rounded-full bg-[var(--seg)] px-3 text-[13px]"
                          />
                        </label>
                        <LearnStepper
                          label="次数" value={draft.timesPerDay} min={1} max={5} unit="次"
                          onChange={(n) => setDraft({ ...draft, timesPerDay: n })}
                        />
                        <button
                          type="button" aria-pressed={draft.paused}
                          aria-label={`${draft.paused ? "恢复" : "暂停"}${line}长期方向${gi + 1}学习`}
                          onClick={() => setDraft({ ...draft, paused: !draft.paused })}
                          className={`${toggleBtn} justify-self-end`}
                        >
                          {draft.paused ? "已暂停，点恢复" : "暂停"}
                        </button>
                      </div>
                      <div>
                        <div className="flex items-baseline justify-between gap-3">
                          <label htmlFor={`budget-${g.id}`} className="text-[13px] font-medium text-[var(--dim)]">
                            一次学多少（预算）
                          </label>
                          <span className="tnum text-[13px] text-[var(--faint)]">
                            {draft.budgetScale.toFixed(1)}x{b.halved ? " · 高频减半" : ""}
                          </span>
                        </div>
                        <input
                          id={`budget-${g.id}`} type="range" min={0.5} max={2} step={0.1}
                          aria-label={`${line}长期方向${gi + 1}一次学多少（预算）`}
                          value={draft.budgetScale}
                          onChange={(e) => setDraft({ ...draft, budgetScale: Number(e.target.value) })}
                          className="mt-1.5 w-full accent-[var(--accent)]"
                        />
                        <div className="tnum mt-1 space-y-0.5 text-[13px] leading-relaxed" aria-live="polite">
                          <p className="text-[var(--dim)]">
                            {draft.paused
                              ? "已暂停，不消耗"
                              : `一次约 ${b.tokensWan} 万 token · 约 ${b.minutes} 分钟 · 每周约 ${Math.round(b.tokensWan * draft.timesPerDay * 7 / Math.max(1, draft.intervalDays) * 10) / 10} 万`}
                          </p>
                          <p className="text-[var(--faint)]">
                            搜索 ≤{b.search} · 来源 ≤{b.sources} · 论坛/视频 ≤{b.forumVideoMin} 分钟
                            {b.halved ? " · 高频减半" : ""}
                          </p>
                        </div>
                      </div>
                      {confirmDeleteGoal === g.id ? (
                        <div className="space-y-2.5">
                          <p className="text-[13px] leading-relaxed text-[var(--dim)]">
                            下面的要学的事会移到下一个长期方向，不会删。
                          </p>
                          <div className="flex items-center justify-end gap-2">
                            <button type="button" onClick={() => setConfirmDeleteGoal(null)} className={toggleBtn}>取消</button>
                            <button
                              type="button" disabled={deleteGoal.isPending}
                              aria-label={`确认关闭${line}长期方向${gi + 1}`}
                              onClick={() => deleteGoal.mutate(g.id)}
                              className="press min-h-11 rounded-full bg-[var(--ink)] px-4 text-[13px] font-medium text-[var(--on-ink)] disabled:opacity-60"
                            >
                              {deleteGoal.isPending ? "关闭中…" : "确认关闭"}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <button
                            type="button" disabled={saveGoal.isPending}
                            aria-label={`保存${line}长期方向${gi + 1}频率与投入`}
                            onClick={() => saveGoal.mutate({ id: g.id, line, ...draft })}
                            className="press min-h-11 rounded-full bg-[var(--ink)] px-4 text-[13px] font-medium text-[var(--on-ink)] disabled:opacity-50"
                          >
                            {saveGoal.isPending ? "保存中…" : "保存"}
                          </button>
                          <button type="button" onClick={() => openDrawer(g)} className={toggleBtn}>收起</button>
                          <button
                            type="button"
                            aria-label={`关闭${line}长期方向${gi + 1}：${g.text || "待定"}`}
                            onClick={() => setConfirmDeleteGoal(g.id)}
                            className={`${toggleBtn} ml-auto`}
                          >
                            关闭长期方向
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {addGoalId === g.id && (
                    <div className="rise mt-3 space-y-3 rounded-2xl bg-[var(--surface-2)] px-4 py-3.5">
                      <div>
                        <p className="text-[14px] font-semibold">给长期方向 {gi + 1} 添加要学的事</p>
                      </div>
                      <div>
                        <label htmlFor={`add-topic-${g.id}`} className="text-[13px] font-medium text-[var(--dim)]">
                          主题
                        </label>
                        <input
                          id={`add-topic-${g.id}`}
                          aria-label={`${line}长期方向${gi + 1}新主题`}
                          {...FIELDS.addLearningTopic.topic}
                          placeholder="想学什么？写一句就行"
                          value={addTopic} onChange={(e) => setAddTopic(e.target.value)}
                          className="field mt-1.5 w-full rounded-xl bg-[var(--surface)] px-3.5 py-2.5 text-[15px]"
                        />
                      </div>
                      <div>
                        <label htmlFor={`add-goal-${g.id}`} className="text-[13px] font-medium text-[var(--dim)]">
                          学完的标准<span className="font-normal text-[var(--faint)]">（可不填，我来拟）</span>
                        </label>
                        <input
                          id={`add-goal-${g.id}`}
                          aria-label={`${line}长期方向${gi + 1}新要学的事的学完的标准`}
                          {...FIELDS.addLearningTopic.itemGoal}
                          placeholder="学完要能做到什么？"
                          value={addItemGoal}
                          onChange={(e) => { setAddItemGoal(e.target.value); setAddGoalDraft(false); }}
                          className="field mt-1.5 w-full rounded-xl bg-[var(--surface)] px-3.5 py-2.5 text-[15px]"
                        />
                      </div>
                      {addGoalDraft && (
                        <p className="text-[13px] leading-relaxed text-[var(--dim)]">
                          按这个长期方向拟的，可直接改。
                        </p>
                      )}
                      <p className="tnum text-[13px] text-[var(--faint)]" aria-live="polite">
                        连续学 {addRounds} 次共约 {Math.round(budgetOf(g).tokensWan * addRounds * 10) / 10} 万 token · 约 {budgetOf(g).minutes * addRounds} 分钟
                      </p>
                      <div className="flex items-center gap-3">
                        <LearnStepper
                          label="连续学" value={addRounds} min={1} max={30} unit="次"
                          onChange={setAddRounds}
                        />
                        <button
                          type="button" disabled={addTopicMut.isPending || suggestGoalMut.isPending}
                          aria-label={addItemGoal.trim()
                            ? `确认添加要学的事到${line}长期方向${gi + 1}最前面，连续学 ${addRounds} 次`
                            : `按${line}长期方向${gi + 1}生成学完的标准`}
                          onClick={() => submitAdd(line, g.id)}
                          className="press ml-auto min-h-11 min-w-[8.5rem] shrink-0 rounded-full bg-[var(--accent)] px-4 text-center text-[13px] font-medium text-[var(--on-accent)] disabled:opacity-60"
                        >
                          {addTopicMut.isPending ? "排进去…"
                            : suggestGoalMut.isPending ? "拟学完的标准…"
                              : addItemGoal.trim() ? "确认排到最前面" : "生成学完的标准"}
                        </button>
                      </div>
                      {addError && <p className="text-[13px] text-red-500" role="alert">{addError}</p>}
                    </div>
                  )}

                  {queue.length === 0 ? (
                    <p className="mt-2 text-sm text-[var(--faint)]">还没排要学的事，添加一个，或选下面的推荐。</p>
                  ) : (
                    <ol className="mt-1 divide-y divide-[var(--hairline)]">
                      {queue.map((r, i) => {
                        const offset = roundsAhead;
                        roundsAhead += Math.max(1, r.remainingRounds ?? 1);
                        const open = openItem === r.id;
                        const busy = decidingId === r.id || (updateItem.isPending && updateItem.variables?.id === r.id);
                        return (
                          <li key={r.id} className="py-1">
                            <button
                              type="button" aria-expanded={open}
                              aria-label={`${open ? "收起" : "展开"}${line}长期方向${gi + 1}第 ${i + 1} 个：${r.topic}`}
                              onClick={() => setOpenItem(open ? null : r.id)}
                              className="press w-full py-2.5 text-left"
                            >
                              <span className="flex items-start gap-3">
                                <span className="tnum w-5 shrink-0 pt-0.5 text-right text-[13px] font-semibold text-[var(--faint)]">
                                  {i + 1}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className={`block text-[15px] font-medium leading-snug ${open ? "" : "truncate"}`}>{r.topic}</span>
                                  <span className="tnum mt-0.5 block truncate text-[13px] text-[var(--faint)]">
                                    {ORIGIN_LABEL[r.origin] ?? "你选的"} · 剩 {r.remainingRounds}/{r.plannedRounds} 次
                                    {r.rounds > 0 ? ` · 已学 ${r.rounds} 次` : ""}
                                    {` · ${i === 0 || g.paused ? goalNextLabel(g, offset) : `${goalNextLabel(g, offset)} 轮到`}`}
                                  </span>
                                </span>
                                <span aria-hidden className={`chev mt-1 shrink-0 text-[var(--faint)] ${open ? "open" : ""}`}>
                                  <ChevronRight />
                                </span>
                              </span>
                            </button>
                            {open && (
                              <div className="rise user-3 pl-8 pt-0.5 text-sm leading-relaxed text-[var(--dim)]">
                                {r.rawTopic && r.rawTopic !== r.topic && <p>你原话：{r.rawTopic}</p>}
                                {r.goal && <p>学完的标准：{r.goal}</p>}
                                {r.angle && r.origin === "adopted" && <p>角度：{r.angle}</p>}
                                {r.lastResult && <p>最近：{r.lastLearnedDate ? `${fmtShortDate(r.lastLearnedDate)} ` : ""}{r.lastResult}</p>}
                                {r.syncState === "failed" && (
                                  <p className="mt-1 text-red-500">写进学习文件没完成，按页面顺序学。</p>
                                )}
                                {confirmAction?.id === r.id ? (
                                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                                    <span className="text-[13px]">
                                      {confirmAction.kind === "cancel" ? "删掉后 14 天内不再推。" : "学完的标准达成了？"}
                                    </span>
                                    <span className="ml-auto flex items-center gap-2">
                                      <button type="button" onClick={() => setConfirmAction(null)} className={smallBtn}>取消</button>
                                      <button
                                        type="button" disabled={busy}
                                        aria-label={confirmAction.kind === "cancel" ? `确认删除这条：${r.topic}` : `确认学完关闭这条：${r.topic}`}
                                        onClick={() => decide.mutate({ id: r.id, decision: confirmAction.kind })}
                                        className="press min-h-11 min-w-[5.5rem] rounded-full bg-[var(--ink)] px-4 text-center text-[13px] font-medium text-[var(--on-ink)] disabled:opacity-60"
                                      >
                                        {busy ? "处理中…" : confirmAction.kind === "cancel" ? "确认删除" : "确认关闭"}
                                      </button>
                                    </span>
                                  </div>
                                ) : (
                                  <div className="mt-2.5 flex items-center gap-1">
                                    <button
                                      type="button" disabled={busy}
                                      aria-label={`${editItem === r.id ? "收起" : "修改"}这条：${r.topic}`}
                                      aria-expanded={editItem === r.id}
                                      onClick={() => {
                                        if (editItem === r.id) { setEditItem(null); return; }
                                        setEditItem(r.id);
                                        setEditTopic(r.topic);
                                        setEditGoal(r.goal ?? "");
                                        setConfirmAction(null);
                                      }}
                                      className={smallBtn}
                                    >
                                      {editItem === r.id ? "收起" : "修改"}
                                    </button>
                                    <button
                                      type="button" disabled={busy}
                                      aria-label={`学完关闭这条：${r.topic}`}
                                      onClick={() => { setEditItem(null); setConfirmAction({ id: r.id, kind: "complete" }); }}
                                      className={smallBtn}
                                    >
                                      学完了，关闭
                                    </button>
                                    <button
                                      type="button" disabled={busy}
                                      aria-label={`删除这条：${r.topic}`}
                                      onClick={() => { setEditItem(null); setConfirmAction({ id: r.id, kind: "cancel" }); }}
                                      className="press ml-auto inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full bg-[var(--seg)] px-3 text-[13px] font-medium text-[#c0392b] disabled:opacity-60 dark:text-[#ff8a7a]"
                                    >
                                      删除
                                    </button>
                                  </div>
                                )}
                                {editItem === r.id && (
                                  <div className="rise mt-2 space-y-2.5">
                                    <div>
                                      <label htmlFor={`edit-topic-${r.id}`} className="text-[13px] font-medium text-[var(--dim)]">主题</label>
                                      <input
                                        id={`edit-topic-${r.id}`}
                                        aria-label={`修改「${r.topic}」的主题`}
                                        {...FIELDS.updateQueueItem.topic}
                                        placeholder="主题"
                                        value={editTopic} onChange={(e) => setEditTopic(e.target.value)}
                                        className={`${inputCls} mt-1`}
                                      />
                                    </div>
                                    <div>
                                      <label htmlFor={`edit-goal-${r.id}`} className="text-[13px] font-medium text-[var(--dim)]">学完的标准</label>
                                      <input
                                        id={`edit-goal-${r.id}`}
                                        aria-label={`修改「${r.topic}」的学完的标准`}
                                        {...FIELDS.updateQueueItem.goal}
                                        placeholder="学完要能做到什么"
                                        value={editGoal} onChange={(e) => setEditGoal(e.target.value)}
                                        className={`${inputCls} mt-1`}
                                      />
                                    </div>
                                    <div className="flex flex-wrap items-center gap-3">
                                      <LearnStepper
                                        label="剩余" value={r.remainingRounds} min={1} max={30} unit="次"
                                        onChange={(n) => { if (!busy) updateItem.mutate({ id: r.id, remainingRounds: n }); }}
                                      />
                                      {i > 0 && (
                                        <button
                                          type="button" disabled={busy}
                                          aria-label={`把「${r.topic}」提前到本长期方向最前面`}
                                          onClick={() => updateItem.mutate({ id: r.id, moveToHead: true })}
                                          className={smallBtn}
                                        >
                                          提前到最前面
                                        </button>
                                      )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                      <button
                                        type="button" disabled={busy || !editTopic.trim()}
                                        aria-label={`保存对「${r.topic}」的修改`}
                                        onClick={() => updateItem.mutate(
                                          { id: r.id, topic: editTopic.trim(), goal: editGoal.trim() },
                                          { onSuccess: (res) => { if (res.ok) setEditItem(null); } },
                                        )}
                                        className="press min-h-11 rounded-full bg-[var(--ink)] px-4 text-[13px] font-medium text-[var(--on-ink)] disabled:opacity-50"
                                      >
                                        {busy ? "保存中…" : "保存修改"}
                                      </button>
                                      <span className="tnum text-[13px] text-[var(--faint)]">
                                        剩 {r.remainingRounds} 次共约 {Math.round(budgetOf(g).tokensWan * r.remainingRounds * 10) / 10} 万 token
                                      </span>
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </div>
              );
            })}
          </div>
        );
      })}

      {/* 推荐：按常驻目标逐个生成，采纳排所属目标最后面 */}
      <div className="mt-5 border-t border-[var(--hairline)] pt-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[15px] font-semibold">
            推荐{pending.length > 0 && <span className="tnum text-[var(--faint)]"> {pending.length}</span>}
          </p>
          <button
            type="button" disabled={request.isPending} onClick={() => request.mutate()}
            aria-label="让我按每个长期方向再挑一批要学的事，会跑一轮整理并消耗少量额度"
            className={toggleBtn}
          >
            {request.isPending ? "在想…" : pending.length ? "再推荐一批" : "让我推荐"}
          </button>
        </div>
        {pending.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--faint)]" role="status">
            {request.isPending ? "正在按每个长期方向挑，稍等一下…" : "现在没有待选的推荐。"}
          </p>
        ) : (
          LINE_ORDER.map((line) => {
            const items = pending.filter((r) => r.line === line);
            if (items.length === 0) return null;
            return (
              <div key={line} className="mt-3">
                <p className="text-[13px] font-semibold text-[var(--dim)]">{line}</p>
                <div className="divide-y divide-[var(--hairline)]">
                  {items.map((r) => {
                    const owner = allGoals.find((g) => g.id === r.standingGoalId);
                    const ownerIdx = owner ? goalsOf(line).findIndex((g) => g.id === owner.id) : -1;
                    const open = openItem === r.id;
                    const deciding = decidingId === r.id;
                    return (
                      <div key={r.id} className="py-1.5">
                        <button
                          type="button" aria-expanded={open}
                          aria-label={`${open ? "收起" : "展开"}推荐详情：${r.topic}`}
                          onClick={() => setOpenItem(open ? null : r.id)}
                          className="press w-full py-1.5 text-left"
                        >
                          <span className="block truncate text-[12px] font-medium text-[var(--faint)]">
                            {owner ? `长期方向 ${ownerIdx + 1}${owner.text ? ` · ${owner.text}` : ""}` : "未归长期方向"}
                            {r.angle ? ` · ${r.angle}` : ""}
                          </span>
                          <span className={`mt-0.5 block text-[15px] font-medium leading-snug ${open ? "" : "line-clamp-2"}`}>{r.topic}</span>
                          {r.goal && (
                            <span className={`mt-1.5 block text-sm leading-relaxed text-[var(--dim)] ${open ? "" : "line-clamp-1"}`}>
                              学完的标准：{r.goal}
                            </span>
                          )}
                          {r.reason && (
                            <span className={`mt-0.5 block text-sm leading-relaxed text-[var(--faint)] ${open ? "" : "line-clamp-1"}`}>
                              {r.reason}
                            </span>
                          )}
                        </button>
                        <div className="mt-2.5 flex items-center gap-2">
                          <button
                            type="button" disabled={deciding}
                            aria-label={`选这个要学的事并排到${line}所属长期方向最后面：${r.topic}`}
                            onClick={() => decide.mutate({ id: r.id, decision: "adopt" })}
                            className="press min-h-11 min-w-[6rem] rounded-full bg-[var(--accent)] px-4 text-center text-[13px] font-medium text-[var(--on-accent)] disabled:opacity-60"
                          >
                            {deciding ? "排进去…" : "就学这个"}
                          </button>
                          <button
                            type="button" disabled={deciding}
                            aria-label={`不学这个推荐：${r.topic}`}
                            onClick={() => decide.mutate({ id: r.id, decision: "ignore" })}
                            className={smallBtn}
                          >
                            不学这个
                          </button>
                          {owner && (
                            <span className="tnum ml-auto text-[13px] text-[var(--faint)]">
                              学 1 次约 {budgetOf(owner).tokensWan} 万 token
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
});

function PageTitle({ eyebrow, title }: { eyebrow?: string; title: string }) {
  return (
    <div className="pt-8 sm:pt-10">
      {eyebrow && <p className="text-[13px] font-medium text-[var(--faint)]">{eyebrow}</p>}
      <h1 className="display mt-0.5 text-[28px] font-semibold leading-tight sm:text-[32px]">{title}</h1>
    </div>
  );
}

/* ---------------- bot layer detail / management ---------------- */

type ConfirmState =
  | { kind: "delete-entry"; line: string; label: string }
  | { kind: "proposal"; decision: "approve" | "reject" }
  | null;

function parseEntries(content: string): Array<{ line: string; obj: Record<string, unknown> | null }> {
  return content
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((line) => {
      try {
        const v: unknown = JSON.parse(line);
        return { line, obj: v && typeof v === "object" ? (v as Record<string, unknown>) : null };
      } catch {
        return { line, obj: null };
      }
    });
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/* Entry sub-lists （记下的事实 / 未聊完）: first 3 visible, rest fold. */
function EntryList({ label, items }: { label: string; items: string[] }) {
  const [open, setOpen] = useState(false);
  const shown = open ? items : items.slice(0, 3);
  return (
    <div className="mt-3">
      <p className="text-[13px] font-semibold text-[var(--dim)]">
        {label} <span className="tnum font-normal text-[var(--faint)]">{items.length}</span>
      </p>
      <ul className="mt-1.5 space-y-1.5">
        {shown.map((f, i) => <li key={i} className="text-sm leading-relaxed text-[var(--dim)]">· {f}</li>)}
      </ul>
      {items.length > 3 && (
        <button
          type="button" aria-expanded={open}
          aria-label={`${open ? "收起" : "展开"}${label}全部 ${items.length} 条`}
          onClick={() => setOpen((o) => !o)}
          className="press mt-1 text-[13px] font-medium text-[var(--dim)]"
        >
          {open ? "收起" : `还有 ${items.length - 3} 条，展开`}
        </button>
      )}
    </div>
  );
}

function BotDetail({ layer, fullMechanism, botStatus, onBack, notify }: { layer: BotLayer; fullMechanism: string; botStatus?: string; onBack: () => void; notify: (msg: string) => void }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [visibleEntries, setVisibleEntries] = useState(20);
  const [atomText, setAtomText] = useState("");
  const [atomType, setAtomType] = useState<(typeof ATOM_TYPES)[number]["value"]>("fact");

  // Full text loads lazily here, not in getStatus: shipping every
  // file's text on page open was the multi-second freeze.
  const readOnlyLayer = READONLY_KEYS.has(layer.key);
  const doc = useQuery({
    queryKey: ["doc", "bot", layer.key],
    queryFn: () => api.getDocContent({ kind: "bot", key: layer.key }),
    enabled: !readOnlyLayer,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 1,
  });
  const content = doc.data?.content ?? "";
  const docLoading = !readOnlyLayer && doc.isPending;
  // A failed lazy load must never read as "empty file": editing from
  // an empty draft could overwrite the real text. Error state shows
  // a retry and keeps edit/save/delete disabled until text arrives.
  const docError = !readOnlyLayer && doc.isError && !doc.data;
  // A detection/write-back landing changes syncedAt/updatedLabel on
  // the status row; pull the fresh text then (never while editing —
  // the draft must not move under user).
  const docStamp = `${layer.syncedAt ?? ""}|${layer.updatedLabel}`;
  const seenDocStamp = useRef(docStamp);
  useEffect(() => {
    if (seenDocStamp.current === docStamp) return;
    seenDocStamp.current = docStamp;
    if (!editing && !readOnlyLayer) void doc.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docStamp]);

  /* Local updates only: patch this layer's row + its doc cache,
   * never invalidate ["status"] (see usePatchStatus). The
   * write-back confirm pushes once when it lands. */
  const { patch, snapshot, restore } = usePatchStatus();
  const docKey = ["doc", "bot", layer.key] as const;
  const patchLayer = (p: Partial<BotLayer>, nextContent?: string) => {
    patch((old) => ({
      ...old,
      botLayers: old.botLayers.map((b) => (b.key === layer.key ? { ...b, ...p } : b)),
    }));
    if (nextContent !== undefined) {
      queryClient.setQueryData(docKey, (old: { content: string; syncState: string; syncedAt: string | null } | undefined) =>
        old ? { ...old, content: nextContent, syncState: "pending" } : old);
    }
  };
  const snapAll = () => ({
    prev: snapshot(),
    prevDoc: queryClient.getQueryData(docKey),
  });
  const restoreAll = (ctx: { prev: Status | undefined; prevDoc: unknown } | undefined) => {
    restore(ctx?.prev);
    if (ctx?.prevDoc) queryClient.setQueryData(docKey, ctx.prevDoc);
  };
  const pull = useMutation({
    mutationFn: () => api.pullBotFiles({ force: true }),
    onSuccess: (r) => {
      notify(r.message);
      // Detection landing pushes once; only a throttled/failed
      // start needs one fetch of current state.
      if (r.throttled || !r.started) {
        void queryClient.invalidateQueries({ queryKey: ["status"] });
        void queryClient.invalidateQueries({ queryKey: docKey });
      }
    },
    onError: () => notify("检测没发出去，稍后再试。"),
  });
  const save = useMutation({
    mutationFn: (content: string) =>
      api.saveBotDoc({ key: layer.key as "persona" | "profile-core" | "profile" | "style" | "diary", content }),
    onMutate: (next) => {
      const ctx = snapAll();
      patchLayer({ syncState: "pending", hasContent: next.trim() !== "" }, next);
      return ctx;
    },
    onSuccess: (r, _v, ctx) => {
      notify(r.message);
      if (r.ok) setEditing(false);
      else restoreAll(ctx);
    },
    onError: (_e, _v, ctx) => { restoreAll(ctx); notify("保存没发出去，内容还在编辑框里，稍后再试。"); },
  });
  const deleteEntry = useMutation({
    mutationFn: (line: string) =>
      api.deleteBotEntry({ key: layer.key as "memory" | "atoms" | "signals", line }),
    onMutate: (line) => {
      const ctx = snapAll();
      const lines = content.split("\n").filter((l) => l.trim() !== "" && l !== line);
      patchLayer({ syncState: "pending", hasContent: lines.length > 0 },
        lines.length ? `${lines.join("\n")}\n` : "");
      return ctx;
    },
    onSuccess: (r, _v, ctx) => { notify(r.message); setConfirm(null); if (!r.ok) restoreAll(ctx); },
    onError: (_e, _v, ctx) => { restoreAll(ctx); notify("删除没发出去，稍后再试。"); setConfirm(null); },
  });
  const addAtom = useMutation({
    mutationFn: () => api.addAtom({ text: atomText.trim(), type: atomType }),
    onMutate: () => {
      const ctx = snapAll();
      const ttl: Record<string, number> = { plan: 2, event: 7, preference: 60, habit: 90, fact: 180 };
      const line = JSON.stringify({
        ts: new Date().toISOString(), type: atomType,
        text: atomText.trim(), ttl_days: ttl[atomType] ?? 30,
      });
      patchLayer({ syncState: "pending", hasContent: true },
        `${content.trim() ? `${content.trimEnd()}\n` : ""}${line}\n`);
      return ctx;
    },
    onSuccess: (r, _v, ctx) => {
      notify(r.message);
      if (r.ok) setAtomText("");
      else restoreAll(ctx);
    },
    onError: (_e, _v, ctx) => { restoreAll(ctx); notify("添加没发出去，稍后再试。"); },
  });
  const decide = useMutation({
    mutationFn: (decision: "approve" | "reject") => api.decideProposal({ decision }),
    onMutate: () => { const ctx = snapAll(); patchLayer({ syncState: "pending" }); return ctx; },
    onSuccess: (r, _v, ctx) => { notify(r.message); setConfirm(null); if (!r.ok) restoreAll(ctx); },
    onError: (_e, _v, ctx) => { restoreAll(ctx); notify("决定没发出去，稍后再试。"); setConfirm(null); },
  });
  const retry = useMutation({
    mutationFn: () =>
      api.retryBotSync({
        key: layer.key as "persona" | "proposals" | "profile-core" | "profile" | "memory" | "atoms" | "style" | "diary" | "signals" | "runtime",
      }),
    onMutate: () => { const ctx = snapAll(); patchLayer({ syncState: "pending" }); return ctx; },
    onSuccess: (r, _v, ctx) => { notify(r.message); if (!r.ok) restoreAll(ctx); },
    onError: (_e, _v, ctx) => { restoreAll(ctx); notify("重试没发出去，稍后再试。"); },
  });

  const readOnly = readOnlyLayer;
  const entries = ENTRY_LAYERS.has(layer.key) ? parseEntries(content) : [];
  const isProposal = layer.key === "proposals";
  const hasContent = doc.data ? content.trim() !== "" : layer.hasContent;
  const busy = save.isPending || deleteEntry.isPending || decide.isPending || docError;

  return (
    <>
      <DetailHeader eyebrow={`${layer.groupName} · 微信 Bot`} title={layerName(layer)} onBack={onBack}>
        <div className="tnum mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[var(--faint)]">
          <span>{layerStatus(layer)}</span>
          {layer.fileLabel && <span>· {layer.fileLabel}</span>}
          {layer.updatedLabel && <span>· {layer.updatedLabel} 更新</span>}
          {readOnly ? <span>· 只读</span> : <SyncBadge layer={layer} />}
        </div>
        <MechanismBox short={MECHANISM[layer.key] || fullMechanism} full={fullMechanism} />
        <div className="mt-4 flex flex-wrap items-center gap-2.5">
          {EDITABLE.has(layer.key) && !editing && (
            <button
              type="button" disabled={docLoading || docError}
              onClick={() => { setDraft(content); setEditing(true); }}
              className={`${btnPrimary} ${btnStable}`}
            >
              {docLoading ? "翻开中…" : docError ? "全文没翻开" : "编辑"}
            </button>
          )}
          {!readOnly && (
          <button
            type="button" onClick={() => pull.mutate()} disabled={pull.isPending}
            aria-label="拉取最新，读一遍文件并消耗少量额度"
            className="press flex min-w-[7rem] items-center justify-center gap-1.5 px-1.5 py-2 text-sm font-medium text-[var(--accent)] disabled:opacity-60"
          >
            <RefreshIcon spinning={pull.isPending} />
            {pull.isPending ? "拉取中…" : "拉取最新"}
          </button>
          )}
          {layer.syncState === "failed" && (
            <button
              type="button" onClick={() => retry.mutate()} disabled={retry.isPending}
              className={btnDangerSoft}
            >
              重试同步
            </button>
          )}
        </div>
      </DetailHeader>

      {layer.key === "runtime" && botStatus && (
        <section aria-label="运行状态全文" className="card mt-6 px-5 py-5" style={{ borderRadius: 24 }}>
          <h2 className="display text-[16px] font-semibold">运行状态</h2>
          <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">{botStatus}</p>
        </section>
      )}

      {isProposal && hasContent && (
        <section aria-label="人设提案处理" className="card mt-6 px-5 py-5" style={{ borderRadius: 24 }}>
          <h2 className="display text-[16px] font-semibold">这份提案等你点头</h2>
          <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">
            批准后下一条回复生效；驳回则人设不动。
          </p>
          <div className="mt-4 grid grid-cols-2 gap-2.5">
            <button
              type="button" disabled={busy}
              onClick={() => setConfirm({ kind: "proposal", decision: "reject" })}
              className={`${btnSoft} disabled:opacity-60`}
            >
              驳回
            </button>
            <button
              type="button" disabled={busy}
              onClick={() => setConfirm({ kind: "proposal", decision: "approve" })}
              className={`${btnPrimary} disabled:opacity-60`}
            >
              批准并写入灵魂
            </button>
          </div>
        </section>
      )}

      {editing ? (
        <section aria-label={`编辑${layer.name}`} className="card mt-6 px-5 py-5" style={{ borderRadius: 24 }}>
          <label htmlFor="bot-doc-editor" className="text-[13px] font-semibold text-[var(--dim)]">
            编辑 {layer.fileLabel}
          </label>
          <textarea
            {...FIELDS.saveBotDoc.content}
            id="bot-doc-editor"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={20}
            className="field mt-3 w-full resize-y rounded-2xl bg-[var(--surface-2)] p-4 text-[15px] leading-relaxed text-[var(--text)]"
          />
          <p className="tnum mt-2 text-[13px] text-[var(--faint)]">
            {draft.length} 字 · 保存先备份 .bak，写回后回读确认
          </p>
          <div className="mt-4 flex gap-2.5">
            <button
              type="button" disabled={save.isPending || draft === content}
              onClick={() => save.mutate(draft)}
              className={`${btnPrimary} flex-1`}
            >
              {save.isPending ? "保存中…" : "保存并同步到 Bot"}
            </button>
            <button type="button" disabled={save.isPending} onClick={() => setEditing(false)} className={btnSoft}>
              取消
            </button>
          </div>
        </section>
      ) : ENTRY_LAYERS.has(layer.key) ? (
        <>
          {layer.key === "atoms" && (
            <section aria-label="手动记一条小事" className="card mt-6 px-5 py-5" style={{ borderRadius: 24 }}>
              <h2 className="display text-[16px] font-semibold">记一条小事</h2>
              <p className="mt-1 text-sm text-[var(--dim)]">下一条回复就用上。</p>
              <label htmlFor="atom-text" className="sr-only">小事内容</label>
              <input
                {...FIELDS.addAtom.text}
                id="atom-text" value={atomText} onChange={(e) => setAtomText(e.target.value)}
                placeholder="比如：最近在准备开题，周末也去工位"
                className="field mt-3 w-full rounded-2xl bg-[var(--surface-2)] px-4 py-3 text-[15px] text-[var(--text)]"
              />
              <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="事实类型">
                {ATOM_TYPES.map((t) => (
                  <button
                    key={t.value} type="button" aria-pressed={atomType === t.value} onClick={() => setAtomType(t.value)}
                    className={`press rounded-full px-3 py-1.5 text-[13px] ${atomType === t.value ? "bg-[var(--ink)] font-semibold text-[var(--on-ink)]" : "bg-[var(--seg)] text-[var(--dim)]"}`}
                  >
                    {t.label} · {t.ttl}
                  </button>
                ))}
                <button
                  type="button" disabled={!atomText.trim() || addAtom.isPending}
                  onClick={() => addAtom.mutate()}
                  className={`${btnPrimary} ml-auto`}
                >
                  {addAtom.isPending ? "添加中…" : "添加并同步"}
                </button>
              </div>
            </section>
          )}
          <div className="card mt-4 divide-y divide-[var(--hairline)] px-5 py-1" style={{ borderRadius: 24 }}>
            {docLoading && (
              <div className="py-8 text-center" aria-label="正在翻开条目">
                <p className="text-sm text-[var(--dim)]">正在翻开条目……</p>
              </div>
            )}
            {docError && (
              <div className="py-8 text-center">
                <p className="display text-lg font-semibold">条目没翻开</p>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--dim)]">网络抖了一下，内容还在 Bot 那边，没丢。</p>
                <button type="button" onClick={() => void doc.refetch()} className={`${btnPrimary} mt-4`}>再翻一次</button>
              </div>
            )}
            {!docLoading && !docError && entries.length === 0 && (
              <div className="py-8 text-center">
                <p className="display text-lg font-semibold">{hasContent ? "这里还没有条目" : "还没拉取到内容"}</p>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--dim)]">
                  {layer.key === "memory"
                    ? "每攒 20 条对话蒸馏一条，沉淀了会出现在这里。"
                    : layer.key === "atoms"
                      ? "记下的小事会落到这里，也可以上面手动记。"
                      : "你纠正过的话记在这里，攒够了会提人设改动。"}
                </p>
                {!hasContent && (
                  <button type="button" onClick={() => pull.mutate()} disabled={pull.isPending} className={`${btnPrimary} mt-4`}>
                    从 Bot 拉取
                  </button>
                )}
              </div>
            )}
            {[...entries].reverse().slice(0, visibleEntries).map((entry, ri) => {
              const obj = entry.obj ?? {};
              const facts = strList(obj.facts);
              const open = strList(obj.open);
              const summary = typeof obj.summary === "string" ? obj.summary : "";
              const text = typeof obj.text === "string" ? obj.text : "";
              const typeLabel = ATOM_TYPES.find((t) => t.value === obj.type)?.label;
              return (
                <article key={`${ri}-${entry.line.slice(0, 40)}`} className="rise-enter py-4" style={{ animationDelay: `${Math.min(ri, 6) * 60}ms` }}>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="tnum text-[12px] font-medium text-[var(--faint)]">
                      {fmtEntryTs(obj.ts)}{typeLabel ? ` · ${typeLabel}` : ""}{typeof obj.ttl_days === "number" ? ` · 保留 ${obj.ttl_days} 天` : ""}
                    </span>
                    <button
                      type="button" disabled={busy}
                      aria-label={`删除这条${layerName(layer)}`}
                      onClick={() => setConfirm({ kind: "delete-entry", line: entry.line, label: summary || text || entry.line.slice(0, 60) })}
                      className={`${btnSmallDanger} ml-auto`}
                    >
                      删除
                    </button>
                  </div>
                  {summary && <p className="mt-2.5 text-[15px] leading-relaxed">{summary}</p>}
                  {text && <p className="mt-2.5 text-[15px] leading-relaxed">{text}</p>}
                  {!summary && !text && <p className="mt-2.5 break-all text-sm leading-relaxed text-[var(--dim)]">{entry.line}</p>}
                  {facts.length > 0 && (
                    <div className="border-t border-[var(--hairline)] pt-1">
                      <EntryList label="记下的事实" items={facts} />
                    </div>
                  )}
                  {open.length > 0 && <EntryList label="未聊完" items={open} />}
                </article>
              );
            })}
            {entries.length > visibleEntries && (
              <button
                type="button" onClick={() => setVisibleEntries((n) => n + 30)}
                className="press w-full py-3 text-sm font-medium text-[var(--accent)]"
              >
                再显示 30 条（共 {entries.length} 条）
              </button>
            )}
          </div>
        </>
      ) : (
        <section aria-label={`${layerName(layer)}全文`} className="card mt-6 px-5 py-5 sm:px-6" style={{ borderRadius: 24 }}>
          {docLoading ? (
            <p className="py-4 text-center text-sm text-[var(--dim)]">正在翻开全文……</p>
          ) : docError ? (
            <div className="py-4 text-center">
              <p className="display text-lg font-semibold">全文没翻开</p>
              <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--dim)]">网络抖了一下，内容还在 Bot 那边，没丢。</p>
              <button type="button" onClick={() => void doc.refetch()} className={`${btnPrimary} mt-4`}>再翻一次</button>
            </div>
          ) : hasContent ? (
            <DocText content={content} />
          ) : (
            <div className="py-4 text-center">
              <p className="display text-lg font-semibold">
                {readOnly ? "这一层只读" : isProposal ? "现在没有待批提案" : layer.key === "runtime" ? "还没拉取运行摘要" : "这一层还没生成"}
              </p>
              <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--dim)]">
                {layer.key === "chatlog"
                  ? "原文留在 Bot 那边，这里只看机制和状态。"
                  : layer.key === "sync"
                    ? "自动完成，不用手动管。"
                    : layer.key === "mood"
                      ? "在「大肥鱼」页看心情、管主动性。"
                      : isProposal
                        ? "信号攒够了，提案会出现在这里等你点头。"
                        : layer.key === "runtime"
                          ? "拉取后显示运行摘要，不含 id 和密钥。"
                          : "生成后拉取一次，全文出现在这里。"}
              </p>
              {!readOnly && (
                <button type="button" onClick={() => pull.mutate()} disabled={pull.isPending} className={`${btnPrimary} mt-4`}>
                  {pull.isPending ? "拉取中…" : "从 Bot 拉取"}
                </button>
              )}
            </div>
          )}
          {layer.key === "runtime" && hasContent && (
            <p className="mt-5 border-t border-[var(--hairline)] pt-4 text-[13px] leading-relaxed text-[var(--faint)]">
              这里只显示运行摘要，日志原文里的 id 和密钥不会进页面。
            </p>
          )}
        </section>
      )}

      {confirm?.kind === "delete-entry" && (
        <ConfirmModal
          title={`删除这条${layerName(layer)}？`}
          body="同步回微信 Bot 后，它就不再记得这一条。原文件会先备份。"
          confirmLabel="删除并同步"
          danger
          busy={deleteEntry.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => deleteEntry.mutate(confirm.line)}
        />
      )}
      {confirm?.kind === "proposal" && (
        <ConfirmModal
          title={confirm.decision === "approve" ? "批准这份人设改动？" : "驳回这份人设改动？"}
          body={
            confirm.decision === "approve"
              ? "下一条回复就按新的人设来。原文件会先备份。"
              : "人设不动。原文件会先备份。"
          }
          confirmLabel={confirm.decision === "approve" ? "批准" : "驳回"}
          danger={confirm.decision === "reject"}
          busy={decide.isPending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => decide.mutate(confirm.decision)}
        />
      )}
    </>
  );
}

/* ---------------- Muse 本体 file detail / management ---------------- */

function CoreDetail({ file, onBack, notify }: { file: CoreFile; onBack: () => void; notify: (m: string) => void }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // Full text loads lazily here, not in getStatus (see BotDetail).
  const doc = useQuery({
    queryKey: ["doc", "core", file.key],
    queryFn: () => api.getDocContent({ kind: "core", key: file.key }),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 1,
  });
  const content = doc.data?.content ?? "";
  const docLoading = doc.isPending;
  const docError = doc.isError && !doc.data;
  const docStamp = `${file.syncedAt ?? ""}|${file.updatedLabel}`;
  const seenDocStamp = useRef(docStamp);
  useEffect(() => {
    if (seenDocStamp.current === docStamp) return;
    seenDocStamp.current = docStamp;
    if (!editing) void doc.refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docStamp]);
  /* Local updates only (see usePatchStatus). */
  const { patch, snapshot, restore } = usePatchStatus();
  const docKey = ["doc", "core", file.key] as const;
  const patchFile = (p: Partial<CoreFile>, nextContent?: string) => {
    patch((old) => ({
      ...old,
      coreFiles: old.coreFiles.map((f) => (f.key === file.key ? { ...f, ...p } : f)),
    }));
    if (nextContent !== undefined) {
      queryClient.setQueryData(docKey, (old: { content: string; syncState: string; syncedAt: string | null } | undefined) =>
        old ? { ...old, content: nextContent, syncState: "pending" } : old);
    }
  };
  const snapAll = () => ({ prev: snapshot(), prevDoc: queryClient.getQueryData(docKey) });
  const restoreAll = (ctx: { prev: Status | undefined; prevDoc: unknown } | undefined) => {
    restore(ctx?.prev);
    if (ctx?.prevDoc) queryClient.setQueryData(docKey, ctx.prevDoc);
  };
  const pull = useMutation({
    mutationFn: () => api.pullBotFiles({ force: true }),
    onSuccess: (r) => {
      notify(r.message);
      if (r.throttled || !r.started) {
        void queryClient.invalidateQueries({ queryKey: ["status"] });
        void queryClient.invalidateQueries({ queryKey: docKey });
      }
    },
    onError: () => notify("检测没发出去，稍后再试。"),
  });
  const save = useMutation({
    mutationFn: (content: string) =>
      api.saveCoreDoc({ key: file.key as "soul" | "memory" | "user" | "identity", content }),
    onMutate: (next) => {
      const ctx = snapAll();
      patchFile({ syncState: "pending", hasContent: next.trim() !== "" }, next);
      return ctx;
    },
    onSuccess: (r, _v, ctx) => {
      notify(r.message);
      if (r.ok) setEditing(false);
      else restoreAll(ctx);
    },
    onError: (_e, _v, ctx) => { restoreAll(ctx); notify("保存没发出去，内容还在编辑框里，稍后再试。"); },
  });
  const retry = useMutation({
    mutationFn: () => api.retryCoreSync({ key: file.key as "soul" | "memory" | "user" | "identity" }),
    onMutate: () => { const ctx = snapAll(); patchFile({ syncState: "pending" }); return ctx; },
    onSuccess: (r, _v, ctx) => { notify(r.message); if (!r.ok) restoreAll(ctx); },
    onError: (_e, _v, ctx) => { restoreAll(ctx); notify("重试没发出去，稍后再试。"); },
  });
  const hasContent = doc.data ? content.trim() !== "" : file.hasContent;
  return (
    <>
      <DetailHeader eyebrow="Muse 本体 · 大哥" title={file.name} onBack={onBack}>
        <div className="tnum mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[var(--faint)]">
          <span>{file.status}</span>
          <span>· ~/{file.fileLabel}</span>
          {file.updatedLabel && <span>· {file.updatedLabel} 更新</span>}
          <SyncBadge layer={file} target="本体文件" />
        </div>
        <MechanismBox
          short={CORE_MECHANISM[file.key] ?? ""}
          full={CORE_FULL_MECHANISM[file.key]}
        />
        <div className="mt-4 flex flex-wrap items-center gap-2.5">
          {!editing && (
            <button
              type="button" disabled={docLoading || docError}
              onClick={() => { setDraft(content); setEditing(true); }}
              className={`${btnPrimary} ${btnStable}`}
            >
              {docLoading ? "翻开中…" : docError ? "全文没翻开" : "编辑"}
            </button>
          )}
          <button
            type="button" onClick={() => pull.mutate()} disabled={pull.isPending}
            aria-label="拉取最新，读一遍文件并消耗少量额度"
            className="press flex min-w-[7rem] items-center justify-center gap-1.5 px-1.5 py-2 text-sm font-medium text-[var(--accent)] disabled:opacity-60"
          >
            <RefreshIcon spinning={pull.isPending} />
            {pull.isPending ? "拉取中…" : "拉取最新"}
          </button>
          {file.syncState === "failed" && (
            <button
              type="button" onClick={() => retry.mutate()} disabled={retry.isPending}
              className={btnDangerSoft}
            >
              重试同步
            </button>
          )}
        </div>
      </DetailHeader>

      {editing ? (
        <section aria-label={`编辑本体${file.name}`} className="card mt-6 px-5 py-5" style={{ borderRadius: 24 }}>
          <label htmlFor="core-doc-editor" className="text-[13px] font-semibold text-[var(--dim)]">
            编辑 ~/{file.fileLabel}
          </label>
          <textarea
            {...FIELDS.saveCoreDoc.content}
            id="core-doc-editor"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={20}
            className="field mt-3 w-full resize-y rounded-2xl bg-[var(--surface-2)] p-4 text-[15px] leading-relaxed text-[var(--text)]"
          />
          <p className="tnum mt-2 text-[13px] text-[var(--faint)]">
            {draft.length} 字 · 保存先备份 .bak，写回后回读确认，记进动态
          </p>
          <div className="mt-4 flex gap-2.5">
            <button
              type="button" disabled={save.isPending || draft === content}
              onClick={() => save.mutate(draft)}
              className={`${btnPrimary} flex-1`}
            >
              {save.isPending ? "保存中…" : "保存并写回本体"}
            </button>
            <button type="button" disabled={save.isPending} onClick={() => setEditing(false)} className={btnSoft}>
              取消
            </button>
          </div>
        </section>
      ) : (
        <section aria-label={`本体${file.name}全文`} className="card mt-6 px-5 py-5 sm:px-6" style={{ borderRadius: 24 }}>
          {docLoading ? (
            <p className="py-4 text-center text-sm text-[var(--dim)]">正在翻开全文……</p>
          ) : docError ? (
            <div className="py-4 text-center">
              <p className="display text-lg font-semibold">全文没翻开</p>
              <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--dim)]">网络抖了一下，内容还在本体文件里，没丢。</p>
              <button type="button" onClick={() => void doc.refetch()} className={`${btnPrimary} mt-4`}>再翻一次</button>
            </div>
          ) : hasContent ? (
            <DocText content={content} />
          ) : (
            <div className="py-4 text-center">
              <p className="display text-lg font-semibold">还没拉取到全文</p>
              <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--dim)]">
                手动拉取一次，全文就会出现在这里。
              </p>
              <button type="button" onClick={() => pull.mutate()} disabled={pull.isPending} className={`${btnPrimary} mt-4`}>
                {pull.isPending ? "拉取中…" : "从本体拉取"}
              </button>
            </div>
          )}
        </section>
      )}
    </>
  );
}

/* ---------------- other detail pages ---------------- */

function LearningDetail({ item, onBack, notify }: { item: Learning; onBack: () => void; notify: (m: string) => void }) {
  const { patch, snapshot, restore } = usePatchStatus();
  const [confirming, setConfirming] = useState(false);
  const del = useMutation({
    mutationFn: () => api.deleteLearning({ id: item.id }),
    onMutate: () => {
      const prev = snapshot();
      patch((old) => ({ ...old, learning: old.learning.filter((x) => x.id !== item.id) }));
      return { prev };
    },
    onSuccess: () => { notify("这条学习记录删掉了。"); onBack(); },
    onError: (_e, _v, ctx) => { restore(ctx?.prev); notify("删除没发出去，稍后再试。"); },
  });
  return (
    <>
      <DetailHeader eyebrow={`${lineOf(item)} · 学习记录`} title={item.title} onBack={onBack}>
        <p className="tnum mt-2 text-[13px] text-[var(--faint)]">
          {lineOf(item)} · {item.source} · {fmtDate(item.date)}
        </p>
      </DetailHeader>
      {(item.why || item.feedback || item.benefit || item.experiment) && (
        <section aria-label="为什么学、怎么反馈、对你的帮助" className="card mt-6 divide-y divide-[var(--hairline)] px-5 sm:px-6" style={{ borderRadius: 24 }}>
          {(
            [
              ["为什么学", item.why],
              ["怎么反馈到我", item.feedback],
              ["对你的帮助", item.benefit],
              ["可做实验", item.experiment],
            ] as const
          )
            .filter(([, text]) => text)
            .map(([label, text]) => (
              <div key={label} className="py-4">
                <p className="text-[13px] font-semibold text-[var(--dim)]">{label}</p>
                <p className="mt-1.5 text-[15px] leading-relaxed">{text}</p>
              </div>
            ))}
        </section>
      )}
      <section aria-label="学习要点" className="card mt-4 px-5 py-5 sm:px-6" style={{ borderRadius: 24 }}>
        <p className="mb-4 text-[13px] font-semibold text-[var(--dim)]">学到了什么</p>
        <ol className="space-y-4">
          {item.points.map((p, i) => (
            <li key={i} className="flex gap-3.5 text-[15px] leading-relaxed">
              <span className="tnum w-5 shrink-0 pt-px text-right text-[13px] font-semibold text-[var(--faint)]">{i + 1}</span>
              <span>{p}</span>
            </li>
          ))}
        </ol>
        {item.note && (
          <p className="mt-6 rounded-2xl bg-[var(--surface-2)] p-4 text-sm leading-relaxed text-[var(--dim)]">{item.note}</p>
        )}
      </section>
      <button
        type="button" onClick={() => setConfirming(true)}
        className={`${btnDangerSoft} mt-5`}
      >
        删除这条记录
      </button>
      {confirming && (
        <ConfirmModal
          title="删除这条学习记录？" body="删掉后不再出现在学习页。"
          confirmLabel="删除" danger busy={del.isPending}
          onCancel={() => setConfirming(false)} onConfirm={() => del.mutate()}
        />
      )}
    </>
  );
}

function OutcomeDetail({ item, onBack, notify }: { item: Outcome; onBack: () => void; notify: (m: string) => void }) {
  const { patch, snapshot, restore } = usePatchStatus();
  const [confirming, setConfirming] = useState(false);
  const del = useMutation({
    mutationFn: () => api.deleteOutcome({ id: item.id }),
    onMutate: () => {
      const prev = snapshot();
      patch((old) => ({ ...old, outcomes: old.outcomes.filter((x) => x.id !== item.id) }));
      return { prev };
    },
    onSuccess: () => { notify("这条成果删掉了。"); onBack(); },
    onError: (_e, _v, ctx) => { restore(ctx?.prev); notify("删除没发出去，稍后再试。"); },
  });
  return (
    <>
      <DetailHeader eyebrow="成果" title={item.title} onBack={onBack}>
        <p className="tnum mt-3 text-[13px] text-[var(--faint)]">{fmtDate(item.date)}</p>
      </DetailHeader>
      <section aria-label="成果详情" className="card mt-6 px-5 py-5 sm:px-6" style={{ borderRadius: 24 }}>
        <p className="text-[16px] leading-relaxed">{item.detail}</p>
      </section>
      <button
        type="button" onClick={() => setConfirming(true)}
        className={`${btnDangerSoft} mt-5`}
      >
        删除这条成果
      </button>
      {confirming && (
        <ConfirmModal
          title="删除这条成果？" body="删掉后不再出现在成果页。"
          confirmLabel="删除" danger busy={del.isPending}
          onCancel={() => setConfirming(false)} onConfirm={() => del.mutate()}
        />
      )}
    </>
  );
}

function ActivityDetail({ item, onBack, notify }: { item: Activity; onBack: () => void; notify: (m: string) => void }) {
  const { patch, snapshot, restore } = usePatchStatus();
  const [confirming, setConfirming] = useState(false);
  const del = useMutation({
    mutationFn: () => api.deleteActivity({ id: item.id }),
    onMutate: () => {
      const prev = snapshot();
      patch((old) => ({ ...old, activity: old.activity.filter((x) => x.id !== item.id) }));
      return { prev };
    },
    onSuccess: () => { notify("这条动态删掉了。"); onBack(); },
    onError: (_e, _v, ctx) => { restore(ctx?.prev); notify("删除没发出去，稍后再试。"); },
  });
  return (
    <>
      <DetailHeader eyebrow="动态" title={item.title} onBack={onBack}>
        <p className="tnum mt-2 text-[13px] text-[var(--faint)]">
          {ACTIVITY_LABEL[item.category] ?? item.category} · {fmtDate(item.date)}{item.timeLabel ? ` ${item.timeLabel}` : ""}
        </p>
      </DetailHeader>
      <section aria-label="动态详情" className="card mt-6 px-5 py-5 sm:px-6" style={{ borderRadius: 24 }}>
        <p className="text-[16px] leading-relaxed">{stripSource(item.detail) || "就这一句，细节在对应的学习或 Bot 页里。"}</p>
      </section>
      <button
        type="button" onClick={() => setConfirming(true)}
        className={`${btnDangerSoft} mt-5`}
      >
        删除这条动态
      </button>
      {confirming && (
        <ConfirmModal
          title="删除这条动态？" body="删掉后不再出现在动态流。"
          confirmLabel="删除" danger busy={del.isPending}
          onCancel={() => setConfirming(false)} onConfirm={() => del.mutate()}
        />
      )}
    </>
  );
}

/** One report-feed row: category chip, time, one-line title + detail. */
function ActivityRowInner({ item, onOpen }: { item: Activity; first?: boolean; onOpen: () => void }) {
  return (
    <button
      type="button" onClick={onOpen}
      aria-label={`打开动态详情：${item.title}`}
      className="press flex w-full items-start gap-3 py-3.5 text-left"
    >
      <span aria-hidden className="mt-[7px] h-[7px] w-[7px] shrink-0 rounded-full bg-[var(--border)]" />
      <span className="min-w-0 flex-1">
        <span className="tnum block text-[11px] text-[var(--faint)]">
          {ACTIVITY_LABEL[item.category] ?? item.category} · {fmtShortDate(item.date)}{item.timeLabel ? ` ${item.timeLabel}` : ""}
        </span>
        <span className="mt-0.5 line-clamp-2 text-[15px] font-semibold leading-snug">{item.title}</span>
        {stripSource(item.detail) && (
          <span className="mt-0.5 line-clamp-2 text-sm leading-relaxed text-[var(--dim)]">
            {stripSource(item.detail)}
          </span>
        )}
      </span>
      <span className="mt-1 shrink-0 text-[var(--faint)]"><ChevronRight /></span>
    </button>
  );
}
/* Memoized on item identity (structural sharing keeps unchanged
 * rows identical across refetches): a detection landing elsewhere
 * must not re-render/repaint the whole feed — that repaint was the
 * visible flash. onOpen is ignored in the compare; it only captures
 * item.id, which is fixed while item identity holds. */
const ActivityRow = memo(ActivityRowInner, (a, b) => a.item === b.item && a.first === b.first);

/* ---------------- 大肥鱼 (ds 鲸鱼娘) ----------------
 * 形象直接用 user 给的原图（裁水印、真彩 RGBA 透明抠图，
 * assets/whale-girl.png），不再代码重建。动画柔和：呼吸漂浮、
 * 轻跳、跑动移动转身，戳部位出台词和爱心。没有挤压形变，
 * 眼睛脸型永不变形，戳脸也不会眯眯眼。点按灰框是 SDK 给
 * [role=button]:active 的整块灰背景，theme.css 已覆盖。
 * 总览小图用同一张图。 */
type Pet = Status["pet"];

const PET_LINES: Record<string, string[]> = {
  "心情不错": ["今天状态不错，陪你聊聊？", "嘿嘿，被你摸到了。", "微信那边我守着呢，放心。"],
  "有点懒": ["有点懒……但你叫我我就醒。", "再躺五分钟，就五分钟。", "懒是懒，记性不懒。"],
  "好奇心旺盛": ["今天好奇心爆棚，问我点啥？", "刚翻到之前存的东西，有意思。", "脑子转得飞快。"],
  "平平的": ["平平淡淡的一天，也挺好。", "我在呢，不吵你。", "有事喊我，没事我自己晃悠。"],
  "想找人说话": ["正想找你说话呢，你就来了。", "憋了一肚子话。", "陪我聊两句嘛。"],
  "有点蔫": ["有点蔫，摸摸就好一点。", "今天电量低，但还在岗。", "陪我待一会儿吧。"],
};
const PET_LINES_DEFAULT = ["我在呢。", "微信那边我守着。", "摸摸头，今天也辛苦了。"];
type PetZone = "head" | "face" | "belly" | "skirt" | "tail" | "feet" | "hair";
const PET_ZONE_LINES: Record<PetZone, string[]> = {
  head: ["嗯……呆毛都翘起来了。", "摸头可以，多摸两下。", "嘿嘿，头顶暖暖的。"],
  face: ["别、别一直盯着脸看啦。", "脸要被戳红了。", "唔，痒。"],
  belly: ["肚子是软的，不许笑。", "咯咯……别戳了别戳了。", "这是攒的力气，不是胖。"],
  skirt: ["裙子不能掀！", "转个圈给你看还不行嘛。", "哎哎哎，站稳了。"],
  tail: ["尾巴不能乱戳，会甩你一身水。", "尾巴自己会动，不怪我。", "戳尾巴的下场是被我跑掉。"],
  feet: ["跳起来啦！", "脚底痒痒的。", "看我蹦多高。"],
  hair: ["头发乱了啦。", "这缕是蓝的，好看吧。", "别把蝴蝶结戳掉了。"],
};
const PET_COME_LINES = ["来啦来啦。", "叫我干嘛，跑过来了。", "这边这边，我在。"];
const PET_FEED_LINES = ["小鱼干！这个我可以。", "啊呜，好吃。", "再来一条也不是不行。"];

function FishIcon({ className }: { className: string }) {
  return (
    <svg aria-hidden viewBox="0 0 48 32" className={className}>
      <ellipse cx="20" cy="16" rx="16" ry="10" fill="#f0a35e" />
      <path d="M34 16 46 7v18Z" fill="#e08a3c" />
      <path d="M14 9q5 7 0 14" fill="none" stroke="#d97e33" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="13" cy="14" r="2.2" fill="#5a3a1a" />
    </svg>
  );
}

type PetFields = {
  enabled: boolean; dnd: boolean; dailyCap: number;
  quietRanges: { start: string; end: string }[];
  silenceBaseHours: number; backoffHours: number; maxUnanswered: number;
};
function fieldsOf(pet: Pet): PetFields {
  return {
    enabled: pet.proactiveEnabled, dnd: pet.dnd, dailyCap: pet.dailyCap,
    quietRanges: pet.quietRanges.map((r) => ({ ...r })),
    silenceBaseHours: pet.silenceBaseHours, backoffHours: pet.backoffHours,
    maxUnanswered: pet.maxUnanswered,
  };
}
function quietSummary(ranges: { start: string; end: string }[]): string {
  const first = ranges[0];
  if (!first) return "没有";
  return ranges.length === 1
    ? `${first.start}–${first.end}`
    : `${first.start}–${first.end} 等 ${ranges.length} 段`;
}

function ParamRow({ label, value, hint, open, onToggle, children }: {
  label: string; value: string; hint: string; open: boolean;
  onToggle: () => void; children: ReactNode;
}) {
  return (
    <div className="border-b border-[var(--hairline)] last:border-b-0">
      <button
        type="button" onClick={onToggle} aria-expanded={open}
        aria-label={`${open ? "收起" : "调整"}${label}，当前 ${value}`}
        className="press flex w-full items-center gap-3 py-4 text-left"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-medium">{label}</span>
        </span>
        <span className="tnum shrink-0 text-[15px] font-medium text-[var(--dim)]">{value}</span>
        <span aria-hidden className={`chev shrink-0 text-[var(--faint)] ${open ? "open" : ""}`}>
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </span>
      </button>
      {open && (
        <div className="rise user-5">
          <p className="mb-3 text-[13px] leading-relaxed text-[var(--dim)]">{hint}</p>
          {children}
        </div>
      )}
    </div>
  );
}

function Stepper({ label, value, min, max, onChange }: {
  label: string; value: number; min: number; max?: number; onChange: (n: number) => void;
}) {
  return (
    <div className="flex items-center justify-center gap-3">
      <button
        type="button" aria-label={`减少${label}`} disabled={value <= min}
        onClick={() => onChange(Math.max(min, value - 1))}
        className="press flex h-11 w-11 items-center justify-center rounded-full bg-[var(--seg)] text-xl font-medium disabled:opacity-40"
      >−</button>
      <span className="tnum display w-12 text-center text-2xl font-semibold" aria-label={`${label} ${value}`}>{value}</span>
      <button
        type="button" aria-label={`增加${label}`} disabled={max !== undefined && value >= max}
        onClick={() => onChange(max === undefined ? value + 1 : Math.min(max, value + 1))}
        className="press flex h-11 w-11 items-center justify-center rounded-full bg-[var(--seg)] text-xl font-medium disabled:opacity-40"
      >＋</button>
    </div>
  );
}

type Particle = { id: number; kind: "heart" | "bubble" | "sparkle"; x: number; y: number; delay: number; size: number };

type Judgment = Status["judgment"];

/* ---------------- 主动消息管理：主动聊什么的比例 / 提醒 / 目标池 ----------------
 * Mirrors proactive-weights.json / reminders.json / goals.json.
 * Edits save to the mirror, then merge into the bot files (bot-added
 * entries preserved); sync state shows under the cards. Drafts are
 * never overwritten by a refresh while user is editing. */
type Proactive = Status["proactive"];
type ReminderItem = Proactive["reminders"][number];
type GoalItem = Proactive["goals"][number];

function fmtDue(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace("T", " ");
  return d.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
function isFutureIso(iso: string): boolean {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  return !Number.isNaN(t) && t > Date.now();
}
function useSessionFlag(key: string): [boolean, (v: boolean | ((o: boolean) => boolean)) => void] {
  const [open, setOpen] = useState(() => {
    try { return window.sessionStorage.getItem(key) === "1"; } catch { return false; }
  });
  const set = useCallback((v: boolean | ((o: boolean) => boolean)) => {
    setOpen((o) => {
      const next = typeof v === "function" ? (v as (o: boolean) => boolean)(o) : v;
      try { window.sessionStorage.setItem(key, next ? "1" : "0"); } catch { /* ignore */ }
      return next;
    });
  }, [key]);
  return [open, set];
}

function ManageCard({ title, summary, badge, open, onToggle, children }: {
  title: string; summary: string; badge?: string;
  open: boolean; onToggle: () => void; children: ReactNode;
}) {
  return (
    <section aria-label={title} className="card mt-4 overflow-hidden" style={{ borderRadius: 24 }}>
      <button
        type="button" onClick={onToggle} aria-expanded={open}
        aria-label={`${open ? "收起" : "打开"}${title}管理，${summary}`}
        className="press flex w-full items-center gap-3 px-5 py-4 text-left"
      >
        <span className="min-w-0 flex-1">
          <span className="display block text-[16px] font-semibold">{title}</span>
          <span className="tnum mt-0.5 line-clamp-1 text-[13px] text-[var(--dim)]">{summary}</span>
        </span>
        {badge && <Chip tone={badge === "同步失败" ? "danger" : "seg"}>{badge}</Chip>}
        <span aria-hidden className={`chev shrink-0 text-[var(--faint)] ${open ? "open" : ""}`}>
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </span>
      </button>
      {open && <div className="rise px-5 user-5">{children}</div>}
    </section>
  );
}

const smallBtn = btnSmall;
const inputCls = fieldCls;

function ProactiveCards({ proactive, notify }: { proactive: Proactive; notify: (m: string) => void }) {
  const { patch, snapshot, restore } = usePatchStatus();
  const [weightsOpen, setWeightsOpen] = useSessionFlag("proactive-weights-open");
  const [remindersOpen, setRemindersOpen] = useSessionFlag("proactive-reminders-open");
  const [goalsOpen, setGoalsOpen] = useSessionFlag("proactive-goals-open");
  const [showDoneReminders, setShowDoneReminders] = useState(false);
  const [showDoneGoals, setShowDoneGoals] = useState(false);
  const [confirmId, setConfirmId] = useState("");

  /* Local updates only: each action patches its own slice of the
   * proactive mirror optimistically (syncState → pending) and
   * never invalidates ["status"]; the merge confirm pushes once.
   * Only the clicked control shows 处理中； the rest stay put.
   * Mutations still serialize (busy disables siblings) because
   * the server mirror is read-modify-write. */
  type ActVars = {
    key: string;
    run: () => Promise<{ ok: boolean; message: string }>;
    apply?: (old: Proactive) => Proactive;
  };
  const act = useMutation({
    mutationFn: async (v: ActVars) => v.run(),
    onMutate: (v) => {
      const prev = snapshot();
      patch((old) => ({
        ...old,
        proactive: { ...(v.apply ? v.apply(old.proactive) : old.proactive), syncState: "pending" },
      }));
      return { prev };
    },
    onSuccess: (r, _v, ctx) => {
      if (!r.ok) restore(ctx?.prev);
      notify(r.message);
    },
    onError: (_e, _v, ctx) => {
      restore(ctx?.prev);
      notify("没发出去，内容还在页面里，稍后再试。");
    },
  });
  const busy = act.isPending;
  const busyKey = act.isPending ? act.variables?.key ?? "" : "";
  const busyLabel = (key: string, label: string) => (busyKey === key ? "处理中…" : label);
  const syncBadge = proactive.syncState === "pending" ? "同步中…"
    : proactive.syncState === "failed" ? "同步失败" : undefined;

  /* ---- weights draft (touched guard, like the pet form) ---- */
  const serverWeights: Record<string, number> = {};
  for (const w of proactive.weights) serverWeights[w.key] = w.weight;
  const serverWeightsKey = JSON.stringify(serverWeights);
  const [draft, setDraft] = useState<Record<string, number>>(() => ({ ...serverWeights }));
  const draftTouched = useRef(false);
  useEffect(() => {
    if (!draftTouched.current) setDraft(JSON.parse(serverWeightsKey) as Record<string, number>);
  }, [serverWeightsKey]);
  // 目标反馈内只剩待学习回访；学习成果走同步池，不再有成果分享
  // 滑杆。过滤掉旧缓存里可能残留的 result，永远不显示它。
  const goalSubs = (proactive.goalSub ?? []).filter((g) => g.key === "revisit");
  const serverSub: Record<string, number> = {};
  for (const g of goalSubs) serverSub[g.key] = g.value;
  const serverSubKey = JSON.stringify(serverSub);
  const [subDraft, setSubDraft] = useState<Record<string, number>>(() => ({ ...serverSub }));
  useEffect(() => {
    if (!draftTouched.current) setSubDraft(JSON.parse(serverSubKey) as Record<string, number>);
  }, [serverSubKey]);
  const setSub = (key: string, n: number) => {
    draftTouched.current = true;
    setSubDraft((d) => ({ ...d, [key]: Math.max(3, Math.min(22, Math.round(n))) }));
  };
  const weightsDirty = JSON.stringify(draft) !== serverWeightsKey
    || JSON.stringify(subDraft) !== serverSubKey;
  const draftTotal = proactive.weights.reduce((s, w) => s + (draft[w.key] ?? w.weight), 0) || 1;
  const setWeight = (key: string, n: number) => {
    draftTouched.current = true;
    const max = key === "greeting" ? 25 : 50;
    setDraft((d) => ({ ...d, [key]: Math.max(3, Math.min(max, Math.round(n))) }));
  };
  const paused = isFutureIso(proactive.pausedUntil);

  /* ---- reminder add/edit ---- */
  const tomorrow9 = (() => {
    const d = new Date(Date.now() + 24 * 3600_000);
    d.setHours(9, 0, 0, 0);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T09:00`;
  })();
  const [newKind, setNewKind] = useState<"timed" | "conditional">("timed");
  const [newText, setNewText] = useState("");
  const [newDue, setNewDue] = useState(tomorrow9);
  const [newError, setNewError] = useState("");
  const [editId, setEditId] = useState("");
  const [editText, setEditText] = useState("");
  const [editDue, setEditDue] = useState("");
  const [editKind, setEditKind] = useState<"timed" | "conditional">("timed");

  const pendingReminders = proactive.reminders.filter(
    (r) => r.status === "pending" || r.status === "claimed");
  const timedPending = pendingReminders.filter((r) => r.kind === "timed");
  const condPending = pendingReminders.filter((r) => r.kind === "conditional");
  const doneReminders = proactive.reminders.filter(
    (r) => r.status !== "pending" && r.status !== "claimed");
  const nearest = timedPending.find((r) => r.due);

  const addReminder = () => {
    if (!newText.trim()) { setNewError("先写提醒内容。"); return; }
    if (newKind === "timed" && !newDue) { setNewError("定点提醒要选日期时间。"); return; }
    setNewError("");
    const text = newText.trim();
    act.mutate(
      {
        key: "add-reminder",
        run: () => api.upsertReminder({ kind: newKind, text, due: newKind === "timed" ? newDue : "" }),
        apply: (old) => ({
          ...old,
          reminders: [...old.reminders, {
            id: `tmp-${Date.now()}`, kind: newKind, text,
            due: newKind === "timed" ? `${newDue}:00+08:00` : "",
            created: new Date().toISOString(), source: "manual",
            status: "pending", attempts: 0,
          }],
        }),
      },
      { onSuccess: (r) => { if (r.ok) setNewText(""); } },
    );
  };
  const startEditReminder = (r: ReminderItem) => {
    setEditId(r.id); setEditText(r.text);
    setEditKind(r.kind === "conditional" ? "conditional" : "timed");
    setEditDue(r.due ? r.due.slice(0, 16) : tomorrow9);
    setConfirmId("");
  };

  /* ---- goal add/edit ---- */
  const [goalText, setGoalText] = useState("");
  const [goalError, setGoalError] = useState("");
  const [editGoalId, setEditGoalId] = useState("");
  const [editGoalText, setEditGoalText] = useState("");
  const [editGoalProgress, setEditGoalProgress] = useState("");
  const activeGoals = proactive.goals.filter((g) => g.status === "active");
  const queuedGoals = proactive.goals.filter((g) => g.status === "queued");
  const mutedGoals = proactive.goals.filter((g) => g.status === "muted");
  const doneGoals = proactive.goals.filter(
    (g) => g.status === "done" || g.status === "expired");

  const addGoal = () => {
    if (!goalText.trim()) { setGoalError("先写目标内容。"); return; }
    setGoalError("");
    const text = goalText.trim();
    act.mutate(
      {
        key: "add-goal",
        run: () => api.upsertGoal({ text, lastProgress: "" }),
        apply: (old) => ({
          ...old,
          goals: [...old.goals, {
            id: `tmp-${Date.now()}`, text, source: "manual",
            created: new Date().toISOString(), lastMentioned: "",
            lastProgress: "", status: "active", mentions: 0, line: "", kind: "",
          }],
        }),
      },
      { onSuccess: (r) => { if (r.ok) setGoalText(""); } },
    );
  };

  const reminderRow = (r: ReminderItem) => (
    <li key={r.id} className="border-b border-[var(--hairline)] py-3.5 last:border-b-0">
      {editId === r.id ? (
        <div className="space-y-2.5">
          <label className="block">
            <span className="text-[13px] text-[var(--dim)]">提醒内容</span>
            <input {...FIELDS.upsertReminder.text} value={editText} onChange={(e) => setEditText(e.target.value)}
              aria-label="编辑提醒内容" className={`${inputCls} mt-1`} />
          </label>
          <div className="flex gap-2" role="group" aria-label="提醒类型">
            {([["timed", "定点"], ["conditional", "条件"]] as const).map(([k, label]) => (
              <button key={k} type="button" aria-pressed={editKind === k}
                aria-label={`改为${label}提醒`} onClick={() => setEditKind(k)}
                className={`press flex-1 rounded-full py-2 text-sm font-medium ${editKind === k ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--seg)]"}`}>
                {label}提醒
              </button>
            ))}
          </div>
          {editKind === "timed" && (
            <label className="block">
              <span className="text-[13px] text-[var(--dim)]">提醒时间</span>
              <input type="datetime-local" value={editDue} onChange={(e) => setEditDue(e.target.value)}
                aria-label="编辑提醒时间" className={`${inputCls} tnum mt-1`} />
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || !editText.trim() || (editKind === "timed" && !editDue)}
              aria-label={`保存提醒「${r.text}」的修改`}
              onClick={() => act.mutate(
                {
                  key: `edit-reminder-${r.id}`,
                  run: () => api.upsertReminder({ id: r.id, kind: editKind, text: editText.trim(), due: editKind === "timed" ? editDue : "" }),
                  apply: (old) => ({
                    ...old,
                    reminders: old.reminders.map((x) => x.id === r.id
                      ? { ...x, kind: editKind, text: editText.trim(), due: editKind === "timed" ? `${editDue}:00+08:00` : "", status: "pending" }
                      : x),
                  }),
                },
                { onSuccess: (res) => { if (res.ok) setEditId(""); } },
              )}
              className={btnPrimary}>
              {busyLabel(`edit-reminder-${r.id}`, "保存")}
            </button>
            <button type="button" aria-label="取消编辑提醒" onClick={() => setEditId("")} className={smallBtn}>不改了</button>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-3">
          <button
            type="button" disabled={busy || r.status === "claimed"}
            aria-label={r.status === "pending" ? `编辑提醒「${r.text}」` : `恢复提醒「${r.text}」`}
            onClick={() => (r.status === "pending" ? startEditReminder(r) : act.mutate({
              key: `reminder-${r.id}`,
              run: () => api.setReminderStatus({ id: r.id, status: "pending" }),
              apply: (old) => ({ ...old, reminders: old.reminders.map((x) => x.id === r.id ? { ...x, status: "pending" } : x) }),
            }))}
            className="press min-w-0 flex-1 py-1 text-left disabled:opacity-60"
          >
            <span className="block text-[15px] leading-relaxed">{r.text}</span>
            <span className="tnum mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[var(--faint)]">
              <span>{r.kind === "timed" ? "定点" : "条件"}{r.status === "done" ? " · 已提醒" : r.status === "cancelled" ? " · 已取消" : ""}{r.source === "wechat" ? " · 微信里定的" : ""}</span>
              {r.status === "claimed" && <Chip tone="seg">发送中</Chip>}
              {r.status === "failed" && <Chip tone="danger">没发出去</Chip>}
              <span>
                {r.kind === "timed"
                  ? `${fmtDue(r.due)}${r.due && !isFutureIso(r.due) && r.status === "pending" ? " · 已过点，等它发" : ""}`
                  : "下次你说话时提"}
              </span>
            </span>
          </button>
          <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
            {r.status === "claimed" ? null : r.status === "pending" ? (
              <>
                <button type="button" disabled={busy} aria-label={`编辑提醒「${r.text}」`}
                  onClick={() => startEditReminder(r)} className={smallBtn}>改</button>
                <button type="button" disabled={busy} aria-label={`取消提醒「${r.text}」`}
                  onClick={() => act.mutate({
                    key: `reminder-${r.id}`,
                    run: () => api.setReminderStatus({ id: r.id, status: "cancelled" }),
                    apply: (old) => ({ ...old, reminders: old.reminders.map((x) => x.id === r.id ? { ...x, status: "cancelled" } : x) }),
                  })}
                  className={smallBtn}>{busyLabel(`reminder-${r.id}`, "取消")}</button>
              </>
            ) : (
              <>
                <button type="button" disabled={busy} aria-label={`恢复提醒「${r.text}」`}
                  onClick={() => act.mutate({
                    key: `reminder-${r.id}`,
                    run: () => api.setReminderStatus({ id: r.id, status: "pending" }),
                    apply: (old) => ({ ...old, reminders: old.reminders.map((x) => x.id === r.id ? { ...x, status: "pending" } : x) }),
                  })}
                  className={smallBtn}>{busyLabel(`reminder-${r.id}`, "恢复")}</button>
                {confirmId === r.id ? (
                  <button type="button" disabled={busy} aria-label={`确认删除提醒「${r.text}」`}
                    onClick={() => { setConfirmId(""); act.mutate({
                      key: `reminder-${r.id}`,
                      run: () => api.deleteReminder({ id: r.id }),
                      apply: (old) => ({ ...old, reminders: old.reminders.filter((x) => x.id !== r.id) }),
                    }); }}
                    className="press shrink-0 rounded-full bg-red-500 px-3.5 py-1.5 text-[13px] font-medium text-white disabled:opacity-50">
                    确认删除
                  </button>
                ) : (
                  <button type="button" disabled={busy} aria-label={`删除提醒「${r.text}」`}
                    onClick={() => setConfirmId(r.id)} className={smallBtn}>删除</button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </li>
  );

  const goalRow = (g: GoalItem) => (
    <li key={g.id} className="border-b border-[var(--hairline)] py-3.5 last:border-b-0">
      {editGoalId === g.id ? (
        <div className="space-y-2.5">
          <label className="block">
            <span className="text-[13px] text-[var(--dim)]">目标</span>
            <input {...FIELDS.upsertGoal.text} value={editGoalText} onChange={(e) => setEditGoalText(e.target.value)}
              aria-label="编辑目标内容" className={`${inputCls} mt-1`} />
          </label>
          <label className="block">
            <span className="text-[13px] text-[var(--dim)]">上次进展（它下次会带着这个问）</span>
            <input {...FIELDS.upsertGoal.lastProgress} value={editGoalProgress} onChange={(e) => setEditGoalProgress(e.target.value)}
              aria-label="编辑目标上次进展" className={`${inputCls} mt-1`} />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || !editGoalText.trim()}
              aria-label={`保存目标「${g.text}」的修改`}
              onClick={() => act.mutate(
                {
                  key: `edit-goal-${g.id}`,
                  run: () => api.upsertGoal({ id: g.id, text: editGoalText.trim(), lastProgress: editGoalProgress.trim() }),
                  apply: (old) => ({
                    ...old,
                    goals: old.goals.map((x) => x.id === g.id
                      ? { ...x, text: editGoalText.trim(), lastProgress: editGoalProgress.trim() || x.lastProgress }
                      : x),
                  }),
                },
                { onSuccess: (res) => { if (res.ok) setEditGoalId(""); } },
              )}
              className={btnPrimary}>
              {busyLabel(`edit-goal-${g.id}`, "保存")}
            </button>
            <button type="button" aria-label="取消编辑目标" onClick={() => setEditGoalId("")} className={smallBtn}>不改了</button>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-3">
          <button
            type="button" disabled={busy}
            aria-label={(g.status === "active" || g.status === "queued") ? `编辑目标「${g.text}」` : `恢复目标「${g.text}」`}
            onClick={() => ((g.status === "active" || g.status === "queued")
              ? (() => { setEditGoalId(g.id); setEditGoalText(g.text); setEditGoalProgress(g.lastProgress); setConfirmId(""); })()
              : act.mutate({
                key: `goal-${g.id}`,
                run: () => api.setGoalStatus({ id: g.id, status: "active" }),
                apply: (old) => ({ ...old, goals: old.goals.map((x) => x.id === g.id ? { ...x, status: "active" } : x) }),
              }))}
            className="press min-w-0 flex-1 py-1 text-left disabled:opacity-60"
          >
            <span className="block text-[15px] leading-relaxed">{g.text}</span>
            <span className="tnum mt-1 block text-[13px] leading-relaxed text-[var(--faint)]">
              <span>{g.status === "queued" ? "排队中 · " : g.status === "muted" ? "别提了 · " : g.status === "done" ? "已完成 · " : g.status === "expired" ? "已过期 · " : ""}{g.source === "wechat" ? "微信里定的 · " : ""}
                {g.lastProgress ? `进展：${g.lastProgress}` : "还没记录进展"}
                {g.mentions > 0 ? ` · 提过 ${g.mentions} 次` : ""}
              </span>
            </span>
          </button>
          <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
            {(g.status === "active" || g.status === "queued") && (
              <>
                <button type="button" disabled={busy} aria-label={`编辑目标「${g.text}」`}
                  onClick={() => { setEditGoalId(g.id); setEditGoalText(g.text); setEditGoalProgress(g.lastProgress); setConfirmId(""); }}
                  className={smallBtn}>改</button>
                <button type="button" disabled={busy} aria-label={`标记目标「${g.text}」完成`}
                  onClick={() => act.mutate({
                    key: `goal-${g.id}`,
                    run: () => api.setGoalStatus({ id: g.id, status: "done" }),
                    apply: (old) => ({ ...old, goals: old.goals.map((x) => x.id === g.id ? { ...x, status: "done" } : x) }),
                  })}
                  className={smallBtn}>{busyLabel(`goal-${g.id}`, "完成")}</button>
                <button type="button" disabled={busy} aria-label={`目标「${g.text}」别提了`}
                  onClick={() => act.mutate({
                    key: `goal-${g.id}`,
                    run: () => api.setGoalStatus({ id: g.id, status: "muted" }),
                    apply: (old) => ({ ...old, goals: old.goals.map((x) => x.id === g.id ? { ...x, status: "muted" } : x) }),
                  })}
                  className={smallBtn}>{busyLabel(`goal-${g.id}`, "别提了")}</button>
              </>
            )}
            {(g.status === "muted" || g.status === "done" || g.status === "expired") && (
              <button type="button" disabled={busy} aria-label={`恢复目标「${g.text}」`}
                onClick={() => act.mutate({
                  key: `goal-${g.id}`,
                  run: () => api.setGoalStatus({ id: g.id, status: "active" }),
                  apply: (old) => ({ ...old, goals: old.goals.map((x) => x.id === g.id ? { ...x, status: "active" } : x) }),
                })}
                className={smallBtn}>{busyLabel(`goal-${g.id}`, "恢复")}</button>
            )}
            {confirmId === g.id ? (
              <button type="button" disabled={busy} aria-label={`确认删除目标「${g.text}」`}
                onClick={() => { setConfirmId(""); act.mutate({
                  key: `goal-${g.id}`,
                  run: () => api.deleteGoal({ id: g.id }),
                  apply: (old) => ({ ...old, goals: old.goals.filter((x) => x.id !== g.id) }),
                }); }}
                className="press shrink-0 rounded-full bg-red-500 px-3.5 py-1.5 text-[13px] font-medium text-white disabled:opacity-50">
                确认删除
              </button>
            ) : (
              <button type="button" disabled={busy} aria-label={`删除目标「${g.text}」`}
                onClick={() => setConfirmId(g.id)} className={smallBtn}>删除</button>
            )}
          </div>
        </div>
      )}
    </li>
  );

  return (
    <>
      <ManageCard
        title="主动聊什么的比例"
        summary={paused
          ? `主动暂停中，至 ${fmtDue(proactive.pausedUntil)}`
          : proactive.weights.map((w) => `${w.label} ${w.pct}%`).join(" · ")}
        badge={syncBadge}
        open={weightsOpen} onToggle={() => setWeightsOpen((o) => !o)}
      >
        
        <Fold label="比例怎么变">
          <p className="text-sm leading-relaxed text-[var(--dim)]">
            想最近多发哪类就调高哪类；你接话、忽略、说烦了，它也会自己慢慢增减，手动定的值是新基准。
          </p>
        </Fold>
        {paused && (
          <div className="mt-4 flex items-center justify-between gap-3 rounded-2xl bg-[var(--surface-2)] p-4">
            <p className="tnum text-sm leading-relaxed">
              <span className="font-semibold">主动暂停中</span>，至 {fmtDue(proactive.pausedUntil)}。提醒照发。
            </p>
            <button type="button" disabled={busy} aria-label="解除主动消息暂停"
              onClick={() => act.mutate({
                key: "clear-pause",
                run: () => api.clearProactivePause({}),
                apply: (old) => ({ ...old, pausedUntil: "" }),
              })}
              className={`${btnAccent} shrink-0`}>
              {busyLabel("clear-pause", "解除暂停")}
            </button>
          </div>
        )}
        <div className="mt-2 divide-y divide-[var(--hairline)]">
          {proactive.weights.map((w) => {
            const value = draft[w.key] ?? w.weight;
            const pct = Math.round((value / draftTotal) * 1000) / 10;
            const max = w.key === "greeting" ? 25 : 50;
            return (
              <div key={w.key} className="py-4">
                <div className="flex items-baseline justify-between gap-3">
                  <p className="flex flex-wrap items-center gap-2 text-[15px] font-medium">
                    {w.label}
                    <span className="tnum text-[13px] font-normal text-[var(--dim)]">已发 {w.count} 条</span>
                    {isFutureIso(w.halvedUntil) && <Chip tone="danger">减半至 {fmtDue(w.halvedUntil)}</Chip>}
                  </p>
                  <p className="tnum shrink-0 text-[15px] font-semibold">{pct}%</p>
                </div>
                <div className="mt-2.5 flex items-center gap-2.5">
                  <input type="range" min={3} max={max} step={1} value={value}
                    onChange={(e) => setWeight(w.key, Number(e.target.value))}
                    aria-label={`${w.label}比例，当前 ${value} 分，占 ${pct}%`}
                    className="min-w-0 flex-1 accent-[var(--accent)]" />
                  <button type="button" disabled={value >= max} aria-label={`最近多发点${w.label}`}
                    onClick={() => setWeight(w.key, value + 5)} className={smallBtn}>多发点</button>
                  <button type="button" disabled={value <= 3} aria-label={`最近少发点${w.label}`}
                    onClick={() => setWeight(w.key, value - 5)} className={smallBtn}>少发点</button>
                </div>
                {w.key === "goal" && goalSubs.length > 0 && (
                  <div className="ml-3 mt-3 space-y-3 border-l border-[var(--hairline)] pl-3.5">
                    <p className="text-[13px] text-[var(--faint)]">其中：</p>
                    {goalSubs.map((g) => {
                      const subValue = subDraft[g.key] ?? g.value;
                      return (
                        <div key={g.key}>
                          <div className="flex items-baseline justify-between gap-3">
                            <p className="text-sm">{g.label}</p>
                            <p className="tnum shrink-0 text-sm font-semibold">{subValue} 分</p>
                          </div>
                          <div className="mt-1.5 flex items-center gap-2.5">
                            <input type="range" min={3} max={22} step={1} value={subValue}
                              onChange={(e) => setSub(g.key, Number(e.target.value))}
                              aria-label={`${g.label}比例，当前 ${subValue} 分`}
                              className="min-w-0 flex-1 accent-[var(--accent)]" />
                            <button type="button" disabled={subValue >= 22} aria-label={`最近多发点${g.label}`}
                              onClick={() => setSub(g.key, subValue + 3)} className={smallBtn}>多发点</button>
                            <button type="button" disabled={subValue <= 3} aria-label={`最近少发点${g.label}`}
                              onClick={() => setSub(g.key, subValue - 3)} className={smallBtn}>少发点</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="mt-4 flex gap-2.5">
          <button type="button" disabled={!weightsDirty || busy}
            aria-label="保存主动聊什么的比例并同步到微信"
            onClick={() => act.mutate(
              {
                key: "save-weights",
                run: () => api.saveProactiveWeights({
                  weights: {
                    followup: draft.followup ?? 30, goal: draft.goal ?? 25,
                    share: draft.share ?? 20, greeting: draft.greeting ?? 15,
                    event: draft.event ?? 10,
                  },
                  goalSub: {
                    revisit: subDraft.revisit ?? 10,
                  },
                }),
                apply: (old) => {
                  const total = old.weights.reduce((sum, w) => sum + (draft[w.key] ?? w.weight), 0) || 1;
                  return {
                    ...old,
                    weights: old.weights.map((w) => {
                      const weight = draft[w.key] ?? w.weight;
                      return { ...w, weight, pct: Math.round((weight / total) * 1000) / 10 };
                    }),
                    goalSub: (old.goalSub ?? [])
                      .filter((g) => g.key === "revisit")
                      .map((g) => ({ ...g, value: subDraft[g.key] ?? g.value, pct: 100 })),
                  };
                },
              },
              { onSuccess: (r) => { if (r.ok) draftTouched.current = false; } },
            )}
            className={`${btnPrimary} flex-1 py-3`}>
            {busyLabel("save-weights", weightsDirty ? "保存并同步到微信" : "已是当前比例")}
          </button>
          <button type="button" aria-label="恢复初始比例"
            onClick={() => {
              draftTouched.current = true;
              const init: Record<string, number> = {};
              for (const w of proactive.weights) init[w.key] = w.initial;
              setDraft(init);
              const subInit: Record<string, number> = {};
              for (const g of goalSubs) subInit[g.key] = g.initial ?? 10;
              setSubDraft(subInit);
            }}
            className={`${btnSoft} shrink-0 py-3`}>
            恢复初始
          </button>
          {weightsDirty && (
            <button type="button" aria-label="还原比例修改"
              onClick={() => { draftTouched.current = false; setDraft({ ...serverWeights }); setSubDraft({ ...serverSub }); }}
              className={`${btnSoft} shrink-0 py-3`}>
              还原
            </button>
          )}
        </div>
      </ManageCard>

      <ManageCard
        title="提醒"
        summary={pendingReminders.length === 0
          ? "没有待提醒的，微信里跟它说也能定"
          : `定点 ${timedPending.length} 条 · 条件 ${condPending.length} 条待提醒${nearest ? `，最近 ${fmtDue(nearest.due)}` : ""}`}
        badge={syncBadge}
        open={remindersOpen} onToggle={() => setRemindersOpen((o) => !o)}
      >
        <Fold label="提醒怎么来">
          <p className="text-sm leading-relaxed text-[var(--dim)]">
            不占主动额度，勿扰也照发。定点到时间发，条件等你下次说话时说；微信里说「提醒我……」也会进这里，时间模糊它先追问。
          </p>
        </Fold>
        <h3 className="display mt-5 text-[15px] font-semibold">定点提醒</h3>
        {timedPending.length > 0
          ? <ul>{timedPending.map(reminderRow)}</ul>
          : <p className="py-3 text-sm text-[var(--dim)]">还没有定点提醒。</p>}
        <h3 className="display mt-4 text-[15px] font-semibold">条件提醒</h3>
        {condPending.length > 0
          ? <ul>{condPending.map(reminderRow)}</ul>
          : <p className="py-3 text-sm text-[var(--dim)]">还没有条件提醒。</p>}
        {doneReminders.length > 0 && (
          <div className="mt-2">
            <button type="button" aria-expanded={showDoneReminders}
              aria-label={`${showDoneReminders ? "收起" : "展开"}已提醒和已取消的 ${doneReminders.length} 条`}
              onClick={() => setShowDoneReminders((o) => !o)}
              className="press text-sm font-medium text-[var(--accent)]">
              已提醒 / 已取消 {doneReminders.length} 条 {showDoneReminders ? "收起" : "展开"}
            </button>
            {showDoneReminders && <ul>{doneReminders.map(reminderRow)}</ul>}
          </div>
        )}
        <div className="mt-5 border-t border-[var(--hairline)] pt-4">
          <p className="text-[15px] font-medium">加一条提醒</p>
          <div className="mt-3 flex gap-2" role="group" aria-label="新提醒类型">
            {([["timed", "定点提醒"], ["conditional", "条件提醒"]] as const).map(([k, label]) => (
              <button key={k} type="button" aria-pressed={newKind === k}
                aria-label={`新提醒选${label}`} onClick={() => setNewKind(k)}
                className={`press flex-1 rounded-full py-2 text-sm font-medium ${newKind === k ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--seg)]"}`}>
                {label}
              </button>
            ))}
          </div>
          <label className="mt-3 block">
            <span className="text-[13px] text-[var(--dim)]">提醒内容</span>
            <input {...FIELDS.upsertReminder.text} value={newText} onChange={(e) => setNewText(e.target.value)}
              placeholder="比如：交材料" aria-label="新提醒内容" className={`${inputCls} mt-1`} />
          </label>
          {newKind === "timed" ? (
            <label className="mt-3 block">
              <span className="text-[13px] text-[var(--dim)]">提醒时间</span>
              <input type="datetime-local" value={newDue} onChange={(e) => setNewDue(e.target.value)}
                aria-label="新提醒时间" className={`${inputCls} tnum mt-1`} />
            </label>
          ) : (
            <p className="mt-3 text-[13px] text-[var(--dim)]">不用选时间，你下次在微信说话时它会提。</p>
          )}
          {newError && <p className="mt-2 text-[13px] text-red-500" role="alert">{newError}</p>}
          <button type="button" disabled={busy} aria-label="添加提醒并同步到微信"
            onClick={addReminder}
            className={`${btnPrimary} mt-4 w-full py-3`}>
            {busyLabel("add-reminder", "添加提醒")}
          </button>
        </div>
      </ManageCard>

      <ManageCard
        title="要回访的目标"
        summary={activeGoals.length === 0
          ? "还没有活跃目标，定了它会定期回访进展"
          : `活跃 ${activeGoals.length}/5${queuedGoals.length ? ` · 排队 ${queuedGoals.length}` : ""} · ${activeGoals[0]?.text ?? ""}`}
        badge={syncBadge}
        open={goalsOpen} onToggle={() => setGoalsOpen((o) => !o)}
      >
        {activeGoals.length > 0
          ? <ul className="mt-2">{activeGoals.map(goalRow)}</ul>
          : <p className="py-3 text-sm text-[var(--dim)]">还没有活跃目标。</p>}
        {queuedGoals.length > 0 && (
          <>
            <h3 className="display mt-4 text-[15px] font-semibold">排队中（活跃满 5 个，空位自动递补）</h3>
            <ul>{queuedGoals.map(goalRow)}</ul>
          </>
        )}
        {mutedGoals.length > 0 && (
          <>
            <h3 className="display mt-4 text-[15px] font-semibold">别提了</h3>
            <ul>{mutedGoals.map(goalRow)}</ul>
          </>
        )}
        {doneGoals.length > 0 && (
          <div className="mt-2">
            <button type="button" aria-expanded={showDoneGoals}
              aria-label={`${showDoneGoals ? "收起" : "展开"}已完成的 ${doneGoals.length} 个目标`}
              onClick={() => setShowDoneGoals((o) => !o)}
              className="press text-sm font-medium text-[var(--accent)]">
              已完成 {doneGoals.length} 个 {showDoneGoals ? "收起" : "展开"}
            </button>
            {showDoneGoals && <ul>{doneGoals.map(goalRow)}</ul>}
          </div>
        )}
        <div className="mt-5 border-t border-[var(--hairline)] pt-4">
          <p className="tnum text-[15px] font-medium">加一个目标 <span className="text-[13px] font-normal text-[var(--dim)]">活跃 {activeGoals.length}/5</span></p>
          <label className="mt-3 block">
            <span className="text-[13px] text-[var(--dim)]">目标内容</span>
            <input {...FIELDS.upsertGoal.text} value={goalText} onChange={(e) => setGoalText(e.target.value)}
              placeholder="比如：把论文复现跑通" aria-label="新目标内容" className={`${inputCls} mt-1`} />
          </label>
          {goalError && <p className="mt-2 text-[13px] text-red-500" role="alert">{goalError}</p>}
          <button type="button" disabled={busy} aria-label="添加目标并同步到微信"
            onClick={addGoal}
            className={`${btnPrimary} mt-4 w-full py-3`}>
            {busyLabel("add-goal", "添加目标")}
          </button>
        </div>
      </ManageCard>

      <p className="tnum mt-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-center text-[13px] leading-relaxed text-[var(--faint)]" role="status">
        <span>
          {proactive.syncState === "pending"
            ? "同步到微信 Bot 中…"
            : proactive.syncState === "failed"
              ? "同步没确认，数据还在页面里。"
              : proactive.syncedAt
                ? `已与微信同步 · ${fmtUpdated(proactive.syncedAt)}`
                : "保存后下一分钟生效。"}
        </span>
        {proactive.syncState === "failed" && (
          <button type="button" disabled={busy} aria-label="重试同步主动消息管理"
            onClick={() => act.mutate({ key: "retry-proactive", run: () => api.retryProactiveSync({}) })}
            className="press font-medium text-[var(--accent)]">
            重试同步
          </button>
        )}
      </p>
    </>
  );
}

function PetPageInner({ pet, proactive, judgment, lastCheckAt, onDetect, detecting, silentDetecting, notify }: {
  pet: Pet;
  proactive: Proactive;
  judgment: Judgment;
  lastCheckAt: string | null;
  onDetect: () => void;
  detecting: boolean;
  silentDetecting: boolean;
  notify: (m: string) => void;
}) {
  const [line, setLine] = useState("");
  const particleLayerRef = useRef<HTMLDivElement | null>(null);
  const [feeding, setFeeding] = useState(0);
  const [fields, setFields] = useState<PetFields>(() => fieldsOf(pet));
  const [manageOpen, setManageOpen] = useState(() => {
    try { return window.sessionStorage.getItem("pet-manage-open") === "1"; } catch { return false; }
  });
  useEffect(() => {
    try { window.sessionStorage.setItem("pet-manage-open", manageOpen ? "1" : "0"); } catch { /* ignore */ }
  }, [manageOpen]);
  const [openParam, setOpenParam] = useState<string>("");
  const touched = useRef(false);
  const feedTimer = useRef<number | undefined>(undefined);
  // Physics stage: she runs, hops and dodges on her own (no rolls,
  // no jelly squash — user found those flattened her face); all
  // motion is transform-only, driven by one rAF loop writing to refs
  // (no re-render per frame). x = offset from stage centre, y = height
  // above the floor.
  const stageRef = useRef<HTMLElement | null>(null);
  const moverRef = useRef<HTMLDivElement | null>(null);
  const tiltRef = useRef<HTMLDivElement | null>(null);
  const flipRef = useRef<HTMLDivElement | null>(null);
  const shadowRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const bubbleWidth = useRef(220);
  const phys = useRef((() => {
    // Restore where she was standing so a host remount does not
    // visibly teleport her back to centre (read as "page refreshed").
    let x = 0; let facing: 1 | -1 = 1;
    try {
      const saved = JSON.parse(window.sessionStorage.getItem("pet-pos") ?? "null") as { x?: number; facing?: number } | null;
      if (saved && typeof saved.x === "number") x = Math.max(-160, Math.min(160, saved.x));
      if (saved?.facing === -1) facing = -1;
    } catch { /* ignore */ }
    return {
    x, y: 0, vx: 0, vy: 0,
    dip: 0, dipV: 0, facing, shownFacing: facing,
    mode: "idle" as "idle" | "run" | "drag", targetX: 0,
    nextThink: 0, dragX: 0, dragY: 0, lastPoke: 0,
    };
  })());
  const savePos = useCallback(() => {
    try {
      window.sessionStorage.setItem("pet-pos", JSON.stringify({ x: Math.round(phys.current.x), facing: phys.current.facing }));
    } catch { /* ignore */ }
  }, []);
  const energyRef = useRef(0.9);
  const sleepyRef = useRef(false);
  // Tap vs scroll vs drag: a poke fires on pointerup only if it was
  // a short, still tap. Vertical movement is left to the page
  // (touch-action: pan-y) so scrolling from her body always works;
  // dragging starts only on a clear horizontal move or a long press.
  const press = useRef<{
    px: number; py: number; startX: number; startY: number; t0: number;
    zone: PetZone; cx: number; cy: number; side: number;
    dragging: boolean; cancelled: boolean; longTimer: number;
  } | null>(null);
  const stagePress = useRef<{ px: number; py: number; t0: number } | null>(null);
  const stageVisible = useRef(true);
  // Cached via ResizeObserver: reading clientWidth every animation
  // frame forces layout work on the main thread for no reason.
  const stageWidth = useRef(0);

  // Server refreshes (open/manual detection) update the form only while user hasn't
  // touched it — an in-progress edit is never overwritten or reset.
  const serverFields = fieldsOf(pet);
  const serverKey = JSON.stringify(serverFields);
  useEffect(() => {
    if (!touched.current) setFields(JSON.parse(serverKey) as PetFields);
  }, [serverKey]);

  // A failed sync should be visible without hunting for it.
  useEffect(() => {
    if (pet.syncState === "failed") setManageOpen(true);
  }, [pet.syncState]);

  const setField = <K extends keyof PetFields>(key: K, value: PetFields[K]) => {
    touched.current = true;
    setFields((f) => ({ ...f, [key]: value }));
  };
  const dirty = JSON.stringify(fields) !== serverKey;

  /* Local updates only (see usePatchStatus): patch pet/judgment
   * slices optimistically; App's bounded pending check and the
   * server confirm push deliver the landing without a refetch
   * on every tap. */
  const { patch, snapshot, restore } = usePatchStatus();
  const save = useMutation({
    mutationFn: () => api.savePetConfig(fields),
    onMutate: () => {
      const prev = snapshot();
      patch((old) => ({
        ...old,
        pet: {
          ...old.pet,
          proactiveEnabled: fields.enabled, dnd: fields.dnd,
          dailyCap: fields.dailyCap, quietRanges: fields.quietRanges,
          silenceBaseHours: fields.silenceBaseHours,
          backoffHours: fields.backoffHours,
          maxUnanswered: fields.maxUnanswered,
          syncState: "pending",
        },
      }));
      return { prev };
    },
    onSuccess: (r, _v, ctx) => {
      notify(r.message);
      if (r.ok) touched.current = false;
      else restore(ctx?.prev);
    },
    onError: (_e, _v, ctx) => { restore(ctx?.prev); notify("保存没发出去，设置还在页面里，稍后再试。"); },
  });
  const retry = useMutation({
    mutationFn: () => api.retryPetSync({}),
    onMutate: () => {
      const prev = snapshot();
      patch((old) => ({ ...old, pet: { ...old.pet, syncState: "pending" } }));
      return { prev };
    },
    onSuccess: (r, _v, ctx) => { notify(r.message); if (!r.ok) restore(ctx?.prev); },
    onError: (_e, _v, ctx) => { restore(ctx?.prev); notify("重试没发出去，稍后再试。"); },
  });
  // 立即更新微信 Bot: start one judgment-layer pass now instead of
  // waiting for the 4-hour maintenance round. Server refuses repeat
  // taps while a run is in flight; the button state comes from
  // getStatus (judgment), so it survives remounts, and App polls
  // our DB while running so completion + the 动态 entry appear
  // without another tap.
  const runJudgment = useMutation({
    mutationFn: () => api.runJudgmentNow({}),
    onMutate: () => {
      const prev = snapshot();
      patch((old) => ({
        ...old,
        judgment: {
          state: "running", startedAt: new Date().toISOString(),
          finishedAt: null, note: "",
        },
      }));
      return { prev };
    },
    onSuccess: (r, _v, ctx) => {
      notify(r.message);
      if (!r.running) restore(ctx?.prev);
    },
    onError: (_e, _v, ctx) => { restore(ctx?.prev); notify("没发出去，稍后再试。"); },
  });
  const judgmentRunning = judgment.state === "running" || runJudgment.isPending;

  const lines = PET_LINES[pet.mood] ?? PET_LINES_DEFAULT;
  const sleepy = pet.mood === "有点懒" || pet.mood === "有点蔫";
  const bright = pet.mood === "好奇心旺盛" || pet.mood === "想找人说话";
  energyRef.current = sleepy ? 0.42 : bright ? 1.3 : 0.92;
  sleepyRef.current = sleepy;
  useEffect(() => {
    if (performance.now() / 1000 - phys.current.lastPoke > 6) {
      setLine((lines[0] ?? PET_LINES_DEFAULT[0]) as string);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pet.mood]);
  useEffect(() => {
    const el = bubbleRef.current?.firstElementChild as HTMLElement | null;
    if (el && el.offsetWidth > 0) bubbleWidth.current = el.offsetWidth;
  }, [line]);
  const needNow = Math.max(0.5, fields.silenceBaseHours);
  const quietInvalid = fields.quietRanges.some((r) => !r.start || !r.end || r.start === r.end);
  const lastCap = useRef(fields.dailyCap > 0 ? fields.dailyCap : 5);
  if (fields.dailyCap > 0) lastCap.current = fields.dailyCap;
  const fmtH = (h: number) => (Number.isInteger(h) ? `${h}` : h.toFixed(1));
  // Silence = time since user last spoke on WeChat (front.py's gate;
  // her proactive sends/replies don't reset it). Recomputed live
  // from lastChatAt on a minute tick — the stored snapshot value
  // froze at detection time and read as wrong hours later.
  const [, setSilenceTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setSilenceTick((t) => t + 1), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const silenceHoursLive = pet.lastChatAt
    ? Math.max(0, (Date.now() - new Date(pet.lastChatAt).getTime()) / 3600_000)
    : pet.silenceHours;
  const fmtSilence = (h: number) => h < 1
    ? `${Math.max(1, Math.round(h * 60))} 分钟`
    : h < 48
      ? `${h.toFixed(1)} 小时`
      : `${(h / 24).toFixed(1)} 天`;
  const silenceText = silenceHoursLive < 0 ? "" : `你沉默 ${fmtSilence(silenceHoursLive)}`;

  // Particles are plain DOM nodes animated by CSS and removed on
  // animationend — never React state, so poking her (or her blowing
  // bubbles on her own) re-renders nothing and cannot make the page
  // feel like it refreshed or stutter.
  const spawnParticles = (kind: Particle["kind"], cx: number, cy: number, n: number) => {
    const layer = particleLayerRef.current;
    if (!layer) return;
    while (layer.childElementCount > 26) layer.firstElementChild?.remove();
    for (let i = 0; i < n; i++) {
      const size = 12 + Math.random() * 13;
      const el = document.createElement("span");
      el.setAttribute("aria-hidden", "true");
      el.className = `pointer-events-none absolute ${
        kind === "heart" ? "whale-heart text-[#f28ba8]"
        : kind === "sparkle" ? "whale-heart text-[#7db8f0]"
        : "whale-bubble-pop"
      }`;
      el.style.left = `${cx + (Math.random() - 0.5) * 90 - size / 2}px`;
      el.style.top = `${cy + (Math.random() - 0.5) * 36 - size / 2}px`;
      el.style.width = `${size}px`;
      el.style.height = `${size}px`;
      el.style.animationDelay = `${i * 80}ms`;
      el.innerHTML = kind === "heart"
        ? '<svg viewBox="0 0 24 24" width="100%" height="100%" fill="currentColor"><path d="M12 21s-7.5-4.7-10-9.3C.4 8.6 2.3 5 5.7 5c2 0 3.4 1.1 4.3 2.4h4C15 6.1 16.3 5 18.3 5c3.4 0 5.3 3.6 3.7 6.7C19.5 16.3 12 21 12 21Z"/></svg>'
        : kind === "sparkle"
          ? `<span style="display:block;text-align:center;line-height:1;font-size:${size}px">✦</span>`
          : '<span style="display:block;width:100%;height:100%;border-radius:9999px;border:2px solid rgba(125,184,240,0.7);background:rgba(255,255,255,0.3)"></span>';
      el.addEventListener("animationend", () => el.remove(), { once: true });
      layer.appendChild(el);
    }
  };

  const say = (pool: string[]) => {
    phys.current.lastPoke = performance.now() / 1000;
    setLine((cur) => {
      const next = pool[Math.floor(Math.random() * pool.length)] ?? pool[0] ?? cur;
      return next === cur && pool.length > 1
        ? (pool[(pool.indexOf(next) + 1) % pool.length] as string)
        : next;
    });
  };

  // Poke her body: each zone answers with a line, particles and a
  // gentle hop/dodge/dart. No squash, no squint — her face and
  // eyes never deform. cx/cy are stage-relative px for particles.
  const poke = (zone: PetZone, cx: number, cy: number, side: number) => {
    const p = phys.current;
    const e = energyRef.current;
    if (zone === "face" && Math.random() < 0.3) {
      say(PET_FEED_LINES);
      setFeeding((n) => n + 1);
      window.clearTimeout(feedTimer.current);
      feedTimer.current = window.setTimeout(() => setFeeding(0), 1400);
      spawnParticles("heart", cx, cy, 6);
      p.dipV += 16;
      if (p.y === 0) p.vy = 140 * e;
      return;
    }
    say(PET_ZONE_LINES[zone]);
    const away = side >= 0 ? -1 : 1;
    switch (zone) {
      case "head":
        p.dipV += 20; if (p.y === 0) p.vy = 190 * e;
        spawnParticles("heart", cx, cy, 7); break;
      case "face":
        p.vx += away * 120 * e; p.dipV += 14;
        spawnParticles("heart", cx, cy, 6); break;
      case "belly":
        p.dipV += 26; if (p.y === 0) p.vy = 110 * e;
        spawnParticles("bubble", cx, cy, 6);
        spawnParticles("heart", cx, cy - 24, 3); break;
      case "skirt":
        p.vx += away * 130 * e; if (p.y === 0) p.vy = 200 * e; p.dipV += 12;
        spawnParticles("sparkle", cx, cy, 6); break;
      case "tail":
        p.vx += -230 * e; p.facing = -1; if (p.y === 0) p.vy = 170 * e;
        spawnParticles("bubble", cx, cy, 8); break;
      case "feet":
        if (p.y === 0) p.vy = 420 * Math.max(0.7, e); p.dipV += 8;
        spawnParticles("sparkle", cx, cy, 7); break;
      case "hair":
        p.dipV += 12; p.vx += away * 70 * e; if (p.y === 0) p.vy = 120 * e;
        spawnParticles("bubble", cx, cy, 5); break;
    }
  };

  const comeTo = (stageX: number) => {
    const stage = stageRef.current;
    if (!stage) return;
    const p = phys.current;
    const bound = Math.max(0, stage.clientWidth / 2 - Math.min(131, stage.clientWidth * 0.33) - 6);
    p.targetX = Math.max(-bound, Math.min(bound, stageX - stage.clientWidth / 2));
    p.mode = "run";
    if (p.y === 0) p.vy = 180;
    say(PET_COME_LINES);
  };

  // Autonomous life: think every couple of seconds, then run / hop /
  // wave / blow bubbles / idle, weighted by today's mood energy.
  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    let last = performance.now();
    const tick = (nowMs: number) => {
      raf = requestAnimationFrame(tick);
      // Calm idle (standing, grounded, barely moving) only needs
      // ~30fps for a 2px breathing bob; running/dragging/airborne
      // keep full rate. Halves her compositing cost while reading.
      const calm = phys.current.mode === "idle" && phys.current.y === 0
        && Math.abs(phys.current.vx) < 8;
      if (calm && nowMs - last < 32) return;
      // Clamp both ways: a negative or huge frame delta (clock
      // weirdness, tab wake-up) must never integrate the springs
      // into an exploded pose.
      const dt = Math.max(0, Math.min(0.033, (nowMs - last) / 1000));
      last = nowMs;
      // Scrolled past the stage (or tab hidden): do no work at all,
      // so page scrolling never competes with her animation loop.
      if (!stageVisible.current || document.hidden) return;
      const now = nowMs / 1000;
      const stage = stageRef.current;
      const mover = moverRef.current;
      if (!stage || !mover) return;
      const p = phys.current;
      const e = reduced ? 0.18 : energyRef.current;
      const stageW = stageWidth.current || stage.clientWidth;
      const bound = Math.max(0, stageW / 2 - Math.min(131, stageW * 0.33) - 6);

      if (p.mode !== "drag" && p.y === 0 && now >= p.nextThink) {
        p.nextThink = now + (1.7 + Math.random() * 2.8) / Math.max(0.35, e);
        savePos();
        const r = Math.random();
        if (!reduced && r < 0.44 * e) {
          p.targetX = (Math.random() * 2 - 1) * bound;
          if (Math.abs(p.targetX - p.x) < 50) p.targetX = -p.targetX;
          p.mode = "run";
        } else if (!reduced && r < 0.44 * e + 0.2 * e) {
          p.vy = (300 + Math.random() * 120) * Math.max(0.65, e);
          p.vx += (Math.random() - 0.5) * 100 * e;
        } else if (!reduced && r < 0.44 * e + 0.32 * e) {
          // 开心小跳，顺带冒几个泡泡。
          p.vy = 260 * Math.max(0.65, e);
          const rect = mover.getBoundingClientRect();
          const sRect = stage.getBoundingClientRect();
          spawnParticles("heart", rect.left - sRect.left + rect.width / 2,
            rect.top - sRect.top + rect.height * 0.22, 3);
        } else if (r < 0.86) {
          const rect = mover.getBoundingClientRect();
          const sRect = stage.getBoundingClientRect();
          spawnParticles("bubble", rect.left - sRect.left + rect.width * (0.3 + Math.random() * 0.4),
            rect.top - sRect.top + rect.height * 0.3, 4);
          // No autonomous line changes: the speech bubble only
          // changes when user pokes her, so nothing on screen moves
          // by itself while reading (that read as auto-refresh).
        }
      }

      if (p.mode === "drag") {
        const ax = (p.dragX - p.x) * 110 - p.vx * 15;
        const ay = (p.dragY - p.y) * 110 - p.vy * 15;
        p.vx += ax * dt; p.vy += ay * dt;
        p.x += p.vx * dt; p.y = Math.max(0, p.y + p.vy * dt);
      } else {
        if (p.mode === "run") {
          const dx = p.targetX - p.x;
          const want = Math.max(-185 * e, Math.min(185 * e, dx * 4.5));
          p.vx += (want - p.vx) * Math.min(1, dt * 7);
          if (p.y === 0 && Math.abs(p.vx) > 80 && Math.random() < dt * 2.2) {
            p.vy = 150 + Math.random() * 65;
          }
          if (Math.abs(dx) < 9 && Math.abs(p.vx) < 46) { p.mode = "idle"; p.vx *= 0.4; }
        } else if (p.y === 0) {
          p.vx *= Math.exp(-5.5 * dt);
        }
        p.x += p.vx * dt;
        if (p.x < -bound) { p.x = -bound; p.vx = Math.abs(p.vx) * 0.55; if (p.mode === "run") p.targetX = bound * 0.6; }
        if (p.x > bound) { p.x = bound; p.vx = -Math.abs(p.vx) * 0.55; if (p.mode === "run") p.targetX = -bound * 0.6; }
        if (p.y > 0 || p.vy !== 0) {
          p.vy -= 1500 * dt;
          p.y += p.vy * dt;
          if (p.y <= 0) {
            p.y = 0;
            const impact = Math.abs(p.vy);
            p.dipV += Math.min(46, impact * 0.11);
            p.vy = impact > 520 ? impact * 0.22 : 0;
            if (p.vy > 0) p.y = 0.01;
          }
        }
      }
      if (Math.abs(p.vx) > 26) p.facing = p.vx > 0 ? 1 : -1;

      // Landing dip: a few px of downward travel on a spring.
      // No scale/squash anywhere — her face and eyes never deform.
      p.dipV = Math.max(-160, Math.min(160, p.dipV + (-p.dip * 190 - p.dipV * 17) * dt));
      p.dip = Math.max(-5, Math.min(9, p.dip + p.dipV * dt));

      const idleBob = p.mode === "idle" && p.y === 0
        ? Math.sin(now * (sleepyRef.current ? 1.3 : 2.3)) * 2.2 * Math.max(0.3, e)
        : 0;
      const sway = Math.sin(now * 1.7) * 1.2 * Math.max(0.3, e) * (p.mode === "idle" ? 1 : 0.35);
      const tilt = Math.max(-7, Math.min(7, p.vx * 0.028)) + sway;

      mover.style.transform = `translate(calc(-50% + ${p.x.toFixed(1)}px), ${(-(p.y + idleBob) + p.dip).toFixed(1)}px)`;
      if (tiltRef.current) {
        tiltRef.current.style.transform = `rotate(${tilt.toFixed(2)}deg)`;
      }
      // 转身是瞬时镜像，不穿过 scaleX=0 的压扁过程。
      if (flipRef.current && p.shownFacing !== p.facing) {
        p.shownFacing = p.facing;
        flipRef.current.style.transform = `scaleX(${p.facing})`;
        p.dipV += 6;
      }

      if (shadowRef.current) {
        const h = Math.min(1, p.y / 130);
        shadowRef.current.style.transform =
          `translate(calc(-50% + ${p.x.toFixed(1)}px), 0) scaleX(${(1 - h * 0.42).toFixed(3)})`;
        shadowRef.current.style.opacity = `${(0.5 - h * 0.3).toFixed(2)}`;
      }
      if (bubbleRef.current) {
        // Clamp by the bubble's real width: the old bound*0.72 let
        // a wide bubble slide past the stage edge and get clipped.
        const maxBx = Math.max(0, stageW / 2 - bubbleWidth.current / 2 - 10);
        const bx = Math.max(-maxBx, Math.min(maxBx, p.x * 0.62));
        bubbleRef.current.style.transform = `translate(calc(-50% + ${bx.toFixed(1)}px), 0)`;
      }
    };
    raf = requestAnimationFrame(tick);
    const stageEl = stageRef.current;
    if (stageEl) stageWidth.current = stageEl.clientWidth;
    const ro = stageEl && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          const w = stageEl.clientWidth;
          if (w > 0) {
            stageWidth.current = w;
            const b = Math.max(0, w / 2 - Math.min(131, w * 0.33) - 6);
            phys.current.x = Math.max(-b, Math.min(b, phys.current.x));
          }
        })
      : null;
    if (ro && stageEl) ro.observe(stageEl);
    const io = stageEl
      ? new IntersectionObserver(
          (entries) => {
            stageVisible.current = entries.some((en) => en.isIntersecting);
            // Pause the ambient bubble CSS animations too while the
            // stage is off-screen — infinite animations keep the
            // compositor (and GPU memory) busy for nothing.
            stageEl.classList.toggle("whale-paused", !stageVisible.current);
          },
          { rootMargin: "80px 0px" },
        )
      : null;
    if (io && stageEl) io.observe(stageEl);
    return () => { cancelAnimationFrame(raf); io?.disconnect(); ro?.disconnect(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => {
    window.clearTimeout(feedTimer.current);
    if (press.current) window.clearTimeout(press.current.longTimer);
    savePos();
  }, [savePos]);

  // Self-heal transient touch state: if a gesture is interrupted
  // (host gesture, notification, bfcache restore, tab hidden
  // mid-drag) pointerup/cancel may never arrive, leaving her stuck
  // in drag mode with pointer capture held — the page then feels
  // frozen. Any of these signals resets press/drag to idle.
  useEffect(() => {
    const reset = () => {
      if (press.current) window.clearTimeout(press.current.longTimer);
      press.current = null;
      stagePress.current = null;
      const p = phys.current;
      if (p.mode === "drag") {
        p.mode = "idle";
        p.vx = 0;
        p.vy = Math.min(p.vy, 0);
      }
    };
    const onVis = () => { if (document.hidden) reset(); };
    window.addEventListener("blur", reset);
    window.addEventListener("pageshow", reset);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("blur", reset);
      window.removeEventListener("pageshow", reset);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  const toggleParam = (key: string) => setOpenParam((cur) => (cur === key ? "" : key));

  return (
    <>
      <PageTitle title="大肥鱼" />

      {/* 形象舞台：她自己跑跳，戳身体分区反应，点舞台她跑过来；竖滑放行页面滚动 */}
      <section
        ref={stageRef}
        aria-label="大肥鱼舞台"
        className="whale-stage relative mt-5 h-[432px] touch-pan-y select-none overflow-hidden rounded-[32px] sm:h-[462px]"
        onPointerDown={(ev) => {
          // No preventDefault here or on her body: in iOS webviews it
          // can swallow the scroll gesture starting on the stage
          // (the biggest touch target on this tab), which reads as
          // 划不动. touch-pan-y + select-none + callout-none already
          // cover selection/drag-ghost; tap detection is on release.
          if ((ev.target as Element).closest("[data-whale]")) return;
          stagePress.current = { px: ev.clientX, py: ev.clientY, t0: performance.now() };
        }}
        onPointerUp={(ev) => {
          const sp = stagePress.current;
          stagePress.current = null;
          if (!sp || (ev.target as Element).closest("[data-whale]")) return;
          const isTap = performance.now() - sp.t0 < 500
            && Math.hypot(ev.clientX - sp.px, ev.clientY - sp.py) < 12;
          if (!isTap) return;
          const rect = stageRef.current?.getBoundingClientRect();
          if (rect) comeTo(ev.clientX - rect.left);
        }}
        onPointerCancel={() => { stagePress.current = null; }}
        onDragStart={(ev) => ev.preventDefault()}
        onContextMenu={(ev) => ev.preventDefault()}
      >
        <span aria-hidden className="whale-ambient" style={{ left: "12%", animationDelay: "0s" }} />
        <span aria-hidden className="whale-ambient" style={{ left: "82%", animationDelay: "5.5s" }} />

        {/* speech bubble drifts after her, clamped inside the stage */}
        <div ref={bubbleRef} className="pointer-events-none absolute left-1/2 top-5 z-20" style={{ transform: "translate(-50%, 0)" }}>
          <p
            key={line}
            role="status"
            className="rise w-max max-w-[248px] rounded-[22px] bg-white/90 px-5 py-2.5 text-center text-[15px] font-medium leading-relaxed text-[#1d2b3f] shadow-[0_4px_16px_rgba(47,111,208,0.10)] dark:bg-[#22344d]/90 dark:text-[#eaf3ff]"
          >
            {pet.mood ? line : "正在检测它今天的状态…"}
          </p>
        </div>

        {/* soft ground ellipse only — no image shadow, no drag ghost */}
        <div
          ref={shadowRef} aria-hidden
          className="absolute bottom-[28px] left-1/2 h-3 w-32 rounded-[50%]"
          style={{ background: "radial-gradient(closest-side, rgba(47,111,208,0.16), rgba(47,111,208,0))", opacity: 0.5 }}
        />

        <div
          ref={moverRef}
          data-whale
          role="button" tabIndex={0}
          aria-label="大肥鱼，戳她的头、脸、肚子、尾巴或脚会有不同反应，也可以拖动她"
          className="absolute bottom-[34px] left-1/2 z-10 w-[min(252px,64vw)] touch-pan-y select-none will-change-transform"
          style={{ transform: "translate(-50%, 0)" }}
          onPointerDown={(ev) => {
            const stage = stageRef.current;
            const mover = moverRef.current;
            if (!stage || !mover) return;
            const sRect = stage.getBoundingClientRect();
            const mRect = mover.getBoundingClientRect();
            const p = phys.current;
            let u = (ev.clientX - mRect.left) / Math.max(1, mRect.width);
            const v = (ev.clientY - mRect.top) / Math.max(1, mRect.height);
            if (p.facing === -1) u = 1 - u;
            const zone: PetZone =
              v < 0.3 ? (u > 0.24 && u < 0.76 ? "head" : "hair")
              : v < 0.52 ? (u > 0.3 && u < 0.7 ? "face" : "hair")
              : v < 0.86 ? (u > 0.8 ? "tail" : u > 0.32 && u < 0.68 ? "belly" : "skirt")
              : u > 0.76 ? "tail" : "feet";
            const pointerId = ev.pointerId;
            // Long press picks her up; a plain tap pokes on release;
            // a vertical swipe belongs to page scrolling (pan-y).
            const longTimer = window.setTimeout(() => {
              const pr = press.current;
              if (!pr || pr.cancelled || pr.dragging) return;
              pr.dragging = true;
              phys.current.mode = "drag";
              phys.current.dragX = phys.current.x;
              phys.current.dragY = phys.current.y;
              // The pointer may already be gone (interrupted
              // gesture); capturing a dead pointer throws in some
              // webviews — never let that break the page.
              try { moverRef.current?.setPointerCapture?.(pointerId); } catch { /* pointer gone */ }
            }, 380);
            press.current = {
              px: ev.clientX, py: ev.clientY,
              startX: p.x, startY: p.y, t0: performance.now(),
              zone, cx: ev.clientX - sRect.left, cy: ev.clientY - sRect.top,
              side: u - 0.5, dragging: false, cancelled: false, longTimer,
            };
          }}
          onPointerMove={(ev) => {
            const pr = press.current;
            const stage = stageRef.current;
            if (!pr || !stage || pr.cancelled) return;
            const dx = ev.clientX - pr.px;
            const dy = ev.clientY - pr.py;
            if (!pr.dragging) {
              if (Math.abs(dy) > 14 && Math.abs(dy) >= Math.abs(dx)) {
                // Vertical intent: this is page scrolling. Stand down
                // completely — no poke, no drag, no capture.
                pr.cancelled = true;
                window.clearTimeout(pr.longTimer);
                return;
              }
              if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                pr.dragging = true;
                window.clearTimeout(pr.longTimer);
                phys.current.mode = "drag";
                try { moverRef.current?.setPointerCapture?.(ev.pointerId); } catch { /* pointer gone */ }
              } else {
                return;
              }
            }
            const p = phys.current;
            const bound = Math.max(0, stage.clientWidth / 2 - Math.min(131, stage.clientWidth * 0.33) - 6);
            p.dragX = Math.max(-bound, Math.min(bound, pr.startX + dx));
            p.dragY = Math.max(0, Math.min(150, pr.startY - dy));
          }}
          onPointerUp={(ev) => {
            try {
              if (ev.currentTarget.hasPointerCapture?.(ev.pointerId)) {
                ev.currentTarget.releasePointerCapture(ev.pointerId);
              }
            } catch { /* already released */ }
            const pr = press.current;
            press.current = null;
            if (!pr) return;
            window.clearTimeout(pr.longTimer);
            if (pr.dragging) {
              const p = phys.current;
              p.mode = "idle";
              p.vx = Math.max(-420, Math.min(420, p.vx));
              p.vy = Math.max(-80, Math.min(440, p.vy));
              if (p.y > 0 && p.vy <= 0) p.vy = -40;
              p.nextThink = performance.now() / 1000 + 2.2;
            } else if (!pr.cancelled
              && performance.now() - pr.t0 < 500
              && Math.hypot(ev.clientX - pr.px, ev.clientY - pr.py) < 12) {
              poke(pr.zone, pr.cx, pr.cy, pr.side);
            }
          }}
          onPointerCancel={() => {
            const pr = press.current;
            if (pr) window.clearTimeout(pr.longTimer);
            press.current = null;
            if (phys.current.mode === "drag") {
              phys.current.mode = "idle";
              phys.current.vx = 0;
              phys.current.vy = Math.min(phys.current.vy, 0);
            }
          }}
          onLostPointerCapture={() => {
            // Capture lost without an up/cancel (host took the
            // gesture): end any drag so nothing stays captured.
            if (press.current) window.clearTimeout(press.current.longTimer);
            press.current = null;
            if (phys.current.mode === "drag") {
              phys.current.mode = "idle";
              phys.current.vx = 0;
              phys.current.vy = Math.min(phys.current.vy, 0);
            }
          }}
          onKeyDown={(ev) => {
            const p = phys.current;
            const stage = stageRef.current;
            if (ev.key === "Enter" || ev.key === " ") {
              ev.preventDefault();
              const rect = moverRef.current?.getBoundingClientRect();
              const sRect = stage?.getBoundingClientRect();
              poke("head",
                rect && sRect ? rect.left - sRect.left + rect.width / 2 : 160,
                rect && sRect ? rect.top - sRect.top + 40 : 160, 0);
            } else if ((ev.key === "ArrowLeft" || ev.key === "ArrowRight") && stage) {
              ev.preventDefault();
              const bound = Math.max(0, stage.clientWidth / 2 - Math.min(131, stage.clientWidth * 0.33) - 6);
              p.targetX = Math.max(-bound, Math.min(bound, p.x + (ev.key === "ArrowLeft" ? -110 : 110)));
              p.mode = "run";
            }
          }}
        >
          <div ref={tiltRef} style={{ transformOrigin: "50% 92%" }}>
            <div ref={flipRef}>
              <div className="relative">
                {/* user 给的原图，透明抠图；不可拖拽、无图片阴影 */}
                <img
                  src={whaleImg}
                  alt={`大肥鱼，蓝发鲸鱼娘女仆装，今天${pet.mood || "状态待检测"}`}
                  width={640} height={664} decoding="async"
                  draggable={false}
                  className="pointer-events-none block w-full select-none"
                  style={pet.mood === "有点蔫" ? { filter: "saturate(0.72)" } : undefined}
                />
                {sleepy && (
                  <span aria-hidden className="whale-zzz absolute right-[2%] top-[2%] text-lg font-bold text-[#4a90d9]">Z z</span>
                )}
                {bright && (
                  <>
                    <span aria-hidden className="whale-sparkle absolute left-[0%] top-[14%] text-[#7db8f0]">✦</span>
                    <span aria-hidden className="whale-sparkle absolute right-[-2%] top-[36%] text-[#7db8f0]" style={{ animationDelay: "0.9s" }}>✦</span>
                  </>
                )}
                {feeding > 0 && (
                  <span key={feeding} aria-hidden className="whale-feed-fish pointer-events-none absolute left-1/2 top-[46%]">
                    <FishIcon className="h-8 w-12" />
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        <div ref={particleLayerRef} aria-hidden className="pointer-events-none absolute inset-0 z-30" />
      </section>
      <p className="mt-3 text-center text-[12px] text-[var(--faint)]">
        戳戳她，或者点一下舞台，她会跑过来
      </p>

      {/* 心情一句话 */}
      <div className="mt-8 text-center">
        <p className="display text-[22px] font-semibold leading-snug">
          {pet.mood ? `今天${pet.mood}` : "正在检测状态…"}
          {pet.doing && <span className="text-[var(--dim)]">，{pet.doing}</span>}
        </p>
        <p className="tnum mt-2 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[13px] text-[var(--faint)]">
          <span>{silentDetecting && !detecting ? "正在悄悄检测…" : <RelativeCheck at={pet.checkedAt ?? lastCheckAt} />}</span>
          <button
            type="button" onClick={onDetect} disabled={detecting}
            aria-label="立即检测一次大肥鱼状态，会读一遍 Bot 文件并消耗少量额度"
            className="press inline-flex min-w-[5.5rem] items-center justify-center gap-1 font-medium text-[var(--accent)] disabled:opacity-60"
          >
            <RefreshIcon spinning={detecting} />
            {detecting ? "检测中" : "刷新"}
          </button>
        </p>
      </div>

      {/* 立即更新：不等 4 小时维护，手动起一次判断层 */}
      <section aria-label="现在整理一次记忆" className="card mt-6 px-5 py-4" style={{ borderRadius: 24 }}>
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="display text-[16px] font-semibold">现在整理一次记忆</h2>
            <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--dim)]">跑一轮整理，约几分钟到十几分钟，会耗额度。平时每 4 小时自动跑。</p>
          </div>
          <button
            type="button" disabled={judgmentRunning}
            onClick={() => runJudgment.mutate()}
            aria-label={judgmentRunning ? "正在整理微信 Bot 的记忆" : "现在整理一次微信 Bot 的记忆"}
            className={`${btnSoft} ${btnStable} flex shrink-0 items-center gap-1.5`}
          >
            <RefreshIcon spinning={judgmentRunning} />
            {judgmentRunning ? "整理中…" : "现在整理"}
          </button>
        </div>
        {(judgmentRunning || judgment.state === "done" || judgment.state === "failed" || judgment.state === "timeout") && (
          <p className="tnum mt-2.5 text-[13px] leading-relaxed text-[var(--faint)]" role="status">
            {judgmentRunning
              ? `正在整理${judgment.startedAt ? ` · ${fmtUpdated(judgment.startedAt)} 开始` : ""}，不用重复点。`
              : judgment.state === "done" && judgment.finishedAt
                ? `上次手动整理 ${fmtUpdated(judgment.finishedAt)} 完成${judgment.note ? `：${judgment.note}` : "。"}`
                : judgment.state === "failed"
                  ? `上次没跑完${judgment.note ? `：${judgment.note}` : "。"}可以再点一次。`
                  : "上次超过半小时没回报，按没跑完处理，可以再点一次。"}
          </p>
        )}
      </section>

      {/* 主动性：一行状态，点开管理 */}
      <section aria-label="主动性" className="card mt-4 overflow-hidden" style={{ borderRadius: 24 }}>
        <button
          type="button" onClick={() => setManageOpen((o) => !o)} aria-expanded={manageOpen}
          aria-label={`${manageOpen ? "收起" : "打开"}主动性管理，今天已主动 ${pet.sentToday} 次`}
          className="press flex w-full items-center gap-3 px-5 py-4 text-left"
        >
          <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${pet.syncState === "failed" ? "bg-red-500" : "bg-[var(--faint)]"}`} />
          <span className="min-w-0 flex-1">
            <span className="display block text-[16px] font-semibold">主动性</span>
            <span className="tnum mt-0.5 block truncate text-[13px] text-[var(--dim)]">
              {!pet.proactiveEnabled
                ? "关着，只回消息，不先开口"
                : pet.dnd
                  ? "勿扰中，只回消息，不先开口"
                  : `今天主动 ${pet.sentToday} / ${pet.dailyCap < 0 ? "不限" : pet.dailyCap} 次${silenceText ? ` · ${silenceText}` : ""}`}
            </span>
          </span>
          {pet.syncState === "pending" && <span className="shrink-0 text-xs font-medium text-[var(--dim)]">同步中…</span>}
          {pet.syncState === "failed" && <span className="shrink-0 text-xs font-medium text-red-500">同步失败</span>}
          <span aria-hidden className={`chev shrink-0 text-[var(--faint)] ${manageOpen ? "open" : ""}`}>
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </span>
        </button>

        {manageOpen && (
          <div className="rise px-5 user-5">
            <p className="text-sm leading-relaxed text-[var(--dim)]">
              <span className="font-semibold text-[var(--text)]">下次可能主动 · </span>
              {pet.nextCondition}
            </p>
            <dl className="mt-2 divide-y divide-[var(--hairline)]">
              {(
                [
                  ["它上次主动", pet.lastProactiveLabel || "还没主动过"],
                  ["你上次说话（沉默从这时算）", pet.lastChatLabel ? `${pet.lastChatLabel}${silenceText ? ` · ${silenceText}` : ""}` : "还没检测到"],
                  ["沉默门槛", `你沉默满 ${fmtH(pet.needHours)} 小时才可能开口`],
                  ["没回的退避", pet.unanswered === 0
                    ? "正常"
                    : pet.unanswered >= pet.maxUnanswered
                      ? `连续 ${pet.unanswered} 次没回，已暂停`
                      : `连续 ${pet.unanswered} 次没回，下次等更久`],
                ] as const
              ).map(([k, v]) => (
                <div key={k} className="flex items-baseline justify-between gap-4 py-3">
                  <dt className="shrink-0 text-sm text-[var(--dim)]">{k}</dt>
                  <dd className="tnum text-right text-sm font-medium">{v}</dd>
                </div>
              ))}
            </dl>

            {([
              { key: "enabled" as const, label: "主动找你说话", hint: "总开关，关掉只回消息。" },
              { key: "dnd" as const, label: "勿扰模式", hint: "开着绝不主动。" },
            ]).map((row) => (
              <button
                key={row.key} type="button" role="switch" aria-checked={fields[row.key]}
                aria-label={`${row.label}开关`}
                onClick={() => setField(row.key, !fields[row.key])}
                className="press mt-2 flex w-full items-center justify-between gap-4 border-b border-[var(--hairline)] py-4 text-left"
              >
                <span>
                  <span className="block text-[15px] font-medium">{row.label}</span>
                  <span className="mt-0.5 block text-[13px] text-[var(--dim)]">{row.hint}</span>
                </span>
                <span
                  aria-hidden
                  className={`relative h-8 w-[52px] shrink-0 rounded-full ${fields[row.key] ? "bg-[var(--accent)]" : "bg-[var(--seg)]"}`}
                >
                  <span
                    className="tab-pill absolute left-1 top-1 h-6 w-6 rounded-full bg-white shadow-[var(--shadow-sm)]"
                    style={{ transform: `translateX(${fields[row.key] ? 20 : 0}px)` }}
                  />
                </span>
              </button>
            ))}

            <ParamRow
              label="沉默多久才主动" value={`${fmtH(fields.silenceBaseHours)} 小时`}
              hint="你多久没说话它才可能开口，唯一的节奏控制。"
              open={openParam === "silence"} onToggle={() => toggleParam("silence")}
            >
              <input
                type="range" min={0.5} max={12} step={0.5} value={fields.silenceBaseHours}
                onChange={(e) => setField("silenceBaseHours", Number(e.target.value))}
                aria-label="沉默多久才主动（小时）"
                className="w-full accent-[var(--accent)]"
              />
              <div className="flex justify-between text-[13px] text-[var(--faint)]">
                <span>半小时</span><span>3 小时</span><span>12 小时</span>
              </div>
              <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
                你沉默约 {fmtH(needNow)} 小时后它才可能开口，带随机，不是到点必发。
              </p>
            </ParamRow>

            <ParamRow
              label="每天主动几次" value={fields.dailyCap < 0 ? "不限" : `${fields.dailyCap} 次`}
              hint="一天最多先开口几次；0 等于不主动。"
              open={openParam === "dailyCap"} onToggle={() => toggleParam("dailyCap")}
            >
              {fields.dailyCap < 0 ? (
                <p className="display text-center text-2xl font-semibold" aria-label="每天主动次数不限">不限</p>
              ) : (
                <Stepper label="每天主动几次" value={fields.dailyCap} min={0}
                  onChange={(n) => setField("dailyCap", n)} />
              )}
              <div className="mt-3 flex justify-center">
                <button
                  type="button" aria-pressed={fields.dailyCap < 0} aria-label="每天主动次数不限开关"
                  onClick={() => setField("dailyCap", fields.dailyCap < 0 ? lastCap.current : -1)}
                  className={`press rounded-full px-5 py-2 text-sm font-medium ${fields.dailyCap < 0 ? "bg-[var(--accent)] text-[var(--on-accent)]" : "bg-[var(--seg)]"}`}
                >
                  不限
                </button>
              </div>
            </ParamRow>

            <ParamRow
              label="安静时段" value={quietSummary(fields.quietRanges)}
              hint="这些时间绝不主动，可多段、可跨夜。"
              open={openParam === "quiet"} onToggle={() => toggleParam("quiet")}
            >
              <div className="space-y-3">
                {fields.quietRanges.map((range, i) => (
                  <div key={i} className="flex items-end gap-2.5">
                    <label className="block min-w-0 flex-1">
                      <span className="text-[13px] text-[var(--dim)]">从</span>
                      <input
                        type="time" value={range.start}
                        onChange={(e) => setField("quietRanges", fields.quietRanges.map((r, j) => j === i ? { ...r, start: e.target.value } : r))}
                        aria-label={`安静时段 ${i + 1} 开始`}
                        className="field tnum mt-1 w-full rounded-2xl bg-[var(--surface-2)] px-3 py-2.5 text-[15px] text-[var(--text)]"
                      />
                    </label>
                    <label className="block min-w-0 flex-1">
                      <span className="text-[13px] text-[var(--dim)]">到</span>
                      <input
                        type="time" value={range.end}
                        onChange={(e) => setField("quietRanges", fields.quietRanges.map((r, j) => j === i ? { ...r, end: e.target.value } : r))}
                        aria-label={`安静时段 ${i + 1} 结束`}
                        className="field tnum mt-1 w-full rounded-2xl bg-[var(--surface-2)] px-3 py-2.5 text-[15px] text-[var(--text)]"
                      />
                    </label>
                    <button
                      type="button" aria-label={`删除安静时段 ${i + 1}（${range.start}–${range.end}）`}
                      onClick={() => setField("quietRanges", fields.quietRanges.filter((_, j) => j !== i))}
                      className="press flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--seg)] text-[var(--dim)]"
                    >
                      <svg aria-hidden viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                        <path d="M6 6l12 12M18 6L6 18" />
                      </svg>
                    </button>
                  </div>
                ))}
                {fields.quietRanges.length === 0 && (
                  <p className="text-center text-sm text-[var(--dim)]">没有安静时段。</p>
                )}
                <button
                  type="button" aria-label="添加一段安静时段"
                  onClick={() => setField("quietRanges", [...fields.quietRanges, { start: "22:00", end: "23:00" }])}
                  className="press w-full rounded-full border border-dashed border-[var(--border)] py-2.5 text-sm font-medium text-[var(--accent)]"
                >
                  ＋ 添加一段
                </button>
                {quietInvalid && (
                  <p className="text-center text-[13px] text-red-500">有一段起止相同，改一下才能保存。</p>
                )}
              </div>
            </ParamRow>

            <ParamRow
              label="没等到回复" value={`每次多等 ${fmtH(fields.backoffHours)} 小时`}
              hint="没回下次多等这么久；0 不多等。"
              open={openParam === "backoff"} onToggle={() => toggleParam("backoff")}
            >
              <input
                type="range" min={0} max={12} step={0.5} value={fields.backoffHours}
                onChange={(e) => setField("backoffHours", Number(e.target.value))}
                aria-label="没等到回复每次多等几小时"
                className="w-full accent-[var(--accent)]"
              />
              <div className="flex justify-between text-[13px] text-[var(--faint)]">
                <span>不多等</span><span>4 小时（默认）</span><span>12 小时</span>
              </div>
            </ParamRow>

            <ParamRow
              label="连续没回就暂停" value={`${fields.maxUnanswered} 次`}
              hint="连续没回这么多次就暂停，回一句解除。"
              open={openParam === "maxUnanswered"} onToggle={() => toggleParam("maxUnanswered")}
            >
              <Stepper label="连续没回暂停次数" value={fields.maxUnanswered} min={1} max={10}
                onChange={(n) => setField("maxUnanswered", n)} />
            </ParamRow>

            <div className="mt-5 flex gap-2.5">
              <button
                type="button" disabled={!dirty || quietInvalid || save.isPending || pet.syncState === "pending"}
                onClick={() => save.mutate()}
                className={`${btnPrimary} flex-1 py-3`}
              >
                {save.isPending ? "保存中…" : dirty ? "保存并同步到微信" : "已是当前设置"}
              </button>
              {dirty && (
                <button
                  type="button"
                  onClick={() => { touched.current = false; setFields(serverFields); }}
                  className={`${btnSoft} py-3`}
                >
                  还原
                </button>
              )}
              {pet.syncState === "failed" && (
                <button
                  type="button" disabled={retry.isPending} onClick={() => retry.mutate()}
                  className={`${btnDangerSoft} py-3`}
                >
                  重试同步
                </button>
              )}
            </div>
            <p className="tnum mt-3 text-center text-[13px] leading-relaxed text-[var(--faint)]">
              {pet.syncState === "synced" && pet.syncedAt
                ? `已与微信同步 · ${fmtUpdated(pet.syncedAt)}`
                : "保存后下一分钟生效。"}
              {!pet.frontPatched && "第一次保存会自动接进它的程序。"}
            </p>
          </div>
        )}
      </section>

      {/* 主动消息管理：主动聊什么的比例 / 提醒 / 目标池 */}
      <ProactiveCards proactive={proactive} notify={notify} />

      {/* 日记一句 + 记得多少，一行带过 */}
      <div className="mt-9 user-2 text-center">
        {pet.diaryLine && (
          <p className="mx-auto max-w-md text-[15px] leading-relaxed">
            「{pet.diaryLine}」
            <span className="text-[13px] text-[var(--faint)]"> —— 它最近的日记</span>
          </p>
        )}
        <p className="tnum mt-3 text-[13px] text-[var(--faint)]">
          今天聊了 {pet.chatsToday} 条 · 记着 {pet.memoryCount} 段聊天沉淀、{pet.atomsCount} 条小事
        </p>
      </div>
    </>
  );
}


/* Memoized: a status refetch that changes nothing about the pet
 * (or only other tabs' data) must not re-render her stage — that
 * re-render, with the old layered images, was a visible hitch. */
const PetPage = memo(PetPageInner, (a, b) =>
  a.detecting === b.detecting && a.silentDetecting === b.silentDetecting
  && JSON.stringify(a.judgment) === JSON.stringify(b.judgment)
  // lastCheckAt is only a fallback label when pet.checkedAt is null;
  // comparing it unconditionally re-rendered her stage on every
  // detection stamp even when nothing about her changed.
  && (a.pet.checkedAt ?? a.lastCheckAt) === (b.pet.checkedAt ?? b.lastCheckAt)
  && JSON.stringify(a.pet) === JSON.stringify(b.pet)
  && JSON.stringify(a.proactive) === JSON.stringify(b.proactive));

/* ---------------- tab bar ---------------- */

const TABS: Array<{ id: Tab; label: string; icon: ReactNode }> = [
  {
    id: "overview", label: "总览",
    icon: (
      <svg aria-hidden viewBox="0 0 24 24" className="h-[22px] w-[22px]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3.5" y="3.5" width="7" height="7" rx="2" /><rect x="13.5" y="3.5" width="7" height="7" rx="2" />
        <rect x="3.5" y="13.5" width="7" height="7" rx="2" /><rect x="13.5" y="13.5" width="7" height="7" rx="2" />
      </svg>
    ),
  },
  {
    id: "learning", label: "学习",
    icon: (
      <svg aria-hidden viewBox="0 0 24 24" className="h-[22px] w-[22px]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4a2 2 0 0 0-2-2H6.5A2.5 2.5 0 0 0 4 4.5v15Z" />
        <path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5" />
      </svg>
    ),
  },
  {
    id: "bot", label: "灵魂记忆",
    icon: (
      <svg aria-hidden viewBox="0 0 24 24" className="h-[22px] w-[22px]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z" />
      </svg>
    ),
  },
  {
    id: "pet", label: "大肥鱼",
    icon: (
      <svg aria-hidden viewBox="0 0 24 24" className="h-[22px] w-[22px]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 13.5c2.8-4.6 7.4-7 11.8-6.4 1.9.3 3.4 1.2 4.4 2.6l1.8-2.2c.5 2.8-.3 5.6-2 7.7-2.5 3-6.7 4.4-10.6 3.5C6.4 18 4.4 16 3 13.5Z" />
        <circle cx="8.6" cy="12.4" r="0.6" fill="currentColor" />
        <path d="M6 19.5c2 1.2 4 1.2 6 0 2 1.2 4 1.2 6 0" />
      </svg>
    ),
  },
  {
    id: "outcomes", label: "动态",
    icon: (
      <svg aria-hidden viewBox="0 0 24 24" className="h-[22px] w-[22px]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="9" /><path d="m8.5 12.2 2.4 2.4 4.6-5" />
      </svg>
    ),
  },
];

/* ---------------- app ---------------- */

/* Navigation persistence: the host shell can reload/remount this page
 * (that was the "自己刷新回首页" bug — tab/detail/scroll lived only in
 * memory, so any remount landed back on 总览). Persist nav state and
 * restore it on mount; data refreshes never touch it. */
const NAV_KEY = "muse-zhuang-tai-nav-v1";
type SavedNav = {
  tab: Tab; detail: Detail | null; filter: Filter; activityFilter: ActivityFilter;
  scroll: Record<string, number>; at: number;
};
function loadNav(): Partial<SavedNav> {
  try {
    const raw = window.localStorage.getItem(NAV_KEY) ?? window.sessionStorage.getItem(NAV_KEY);
    if (!raw) return {};
    const v = JSON.parse(raw) as SavedNav;
    if (!v || typeof v !== "object" || Date.now() - (v.at ?? 0) > 24 * 3600_000) return {};
    const tabs: Tab[] = ["overview", "learning", "bot", "pet", "outcomes"];
    return {
      tab: tabs.includes(v.tab) ? v.tab : "overview",
      detail: v.detail && typeof v.detail === "object" && "kind" in v.detail ? v.detail : null,
      filter: FILTERS.includes(v.filter) ? v.filter : "全部",
      activityFilter: ACTIVITY_FILTERS.includes(v.activityFilter) ? v.activityFilter : "全部",
      scroll: v.scroll && typeof v.scroll === "object" ? v.scroll : {},
    };
  } catch {
    return {};
  }
}
function saveNav(nav: SavedNav) {
  try {
    const raw = JSON.stringify(nav);
    window.localStorage.setItem(NAV_KEY, raw);
    window.sessionStorage.setItem(NAV_KEY, raw);
  } catch { /* storage unavailable in some webviews; in-memory nav still works */ }
}

/* First paint from the last known data: reopening used to sit on a
 * skeleton (then freeze) while getStatus + the open detection raced
 * the first render. The slim status payload (no file full texts) is
 * cached locally and rendered immediately — scrollable at once —
 * while fresh data swaps in place behind it. */
// v7: v6 caches predate learningGoals (multigoal queues) and would
// render the learning page without goals on first paint. v6 added
// pet.lastChatAt (live silence).
// Bump the key
// whenever getStatus gains fields the first paint renders, and
// validate those fields below so a stale shape is dropped.
const STATUS_CACHE_KEY = "muse-zhuang-tai-status-v7";
function loadCachedStatus(): Status | undefined {
  try {
    const raw = window.localStorage.getItem(STATUS_CACHE_KEY);
    if (!raw || raw.length > 512_000) return undefined;
    const v = JSON.parse(raw) as Status;
    if (!v || typeof v !== "object" || typeof v.summary !== "string"
      || !Array.isArray(v.activity) || !Array.isArray(v.learning)
      || !Array.isArray(v.botLayers) || !Array.isArray(v.coreFiles)
      || !Array.isArray(v.learningPlan) || !Array.isArray(v.learningGoals)
      || v.learningGoals.some((g) => typeof g?.code !== "string"
        || typeof g?.intervalDays !== "number"
        || typeof g?.timesPerDay !== "number"
        || typeof g?.budgetScale !== "number")
      || !Array.isArray(v.recommendations)
      || v.learningPlan.some((l) => typeof l?.goal !== "string"
        || typeof l?.cycle !== "string"
        || typeof l?.freqAnchor !== "string")
      || v.recommendations.some((r) => typeof r?.rounds !== "number"
        || typeof r?.origin !== "string"
        || typeof r?.plannedRounds !== "number"
        || typeof r?.remainingRounds !== "number"
        || typeof r?.queueOrder !== "number"
        || typeof r?.standingGoalId !== "number")
      || !v.pet || typeof v.pet !== "object"
      || !("lastChatAt" in v.pet)
      || !v.proactive || typeof v.proactive !== "object"
      || !Array.isArray(v.proactive.weights)) return undefined;
    return v;
  } catch {
    return undefined;
  }
}
function cacheStatus(data: Status) {
  try {
    const raw = JSON.stringify(data);
    if (raw.length <= 512_000) window.localStorage.setItem(STATUS_CACHE_KEY, raw);
  } catch { /* storage full/unavailable; next open just fetches */ }
}

export function App() {
  const queryClient = useQueryClient();
  const pendingSince = useRef(0);
  const landingPoll = useRef(0);
  const [cachedStatus] = useState(loadCachedStatus);
  const status = useQuery({
    queryKey: ["status"],
    queryFn: () => api.getStatus({}),
    // Render last time's data immediately (scrollable at once);
    // initialDataUpdatedAt 0 marks it stale so the mount refetch
    // below brings the fresh copy in behind it.
    initialData: cachedStatus,
    initialDataUpdatedAt: 0,
    // Two different freshness costs, kept apart (2027-01-01 fix):
    // getStatus reads only our own DB — no agent, no quota — so it
    // refetches once on mount / return-to-page / reconnect whenever
    // it is stale (staleTime below still guards remount churn, and
    // structural sharing means identical data swaps nothing). The
    // expensive part, detecting 本体/Bot files via an agent task,
    // stays exactly as user set it: once silently on open, then
    // manual only, no polling. Before this split, refetchOnMount
    // was false, so a cached page never re-read the DB on open:
    // learning records already in the DB (12-30/12-31) stayed
    // invisible behind the 12-29 cache until the detection agent
    // happened to land and push an invalidation — minutes later,
    // or never if user closed the page first.
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchOnMount: true,
    retry: 1,
    staleTime: 5 * 60_000,
    gcTime: 30 * 60_000,
    refetchInterval: (query) => {
      const d = query.state.data;
      if (!d) return false;
      const pending = d.botLayers.some((b) => b.syncState === "pending")
        || d.coreFiles.some((b) => b.syncState === "pending")
        || d.pet.syncState === "pending"
        || d.proactive?.syncState === "pending";
      // learningPlan/recommendations deliberately excluded: their
      // sync landing is silent (no push, no poll) so adopting a
      // topic never flashes the page; state shows on manual refresh.
      if (pending) {
        // Bounded: a write-back that never confirms must not poll
        // (and re-render) forever. After 3 minutes stop; the
        // confirm action's own invalidation still delivers a late
        // result, and a manual refresh re-checks.
        if (!pendingSince.current) pendingSince.current = Date.now();
        if (Date.now() - pendingSince.current < 180_000) return 4000;
      } else {
        pendingSince.current = 0;
      }
      // A manual judgment-layer run user started from the 大肥鱼 tab:
      // check our own DB every 6s so the button flips to done and
      // the result lands in 动态 without another tap. Bounded by
      // the run's start (server calls it stale after 30min); the
      // confirm action's invalidation also delivers it.
      if (d.judgment?.state === "running" && d.judgment.startedAt) {
        if (Date.now() - new Date(d.judgment.startedAt).getTime() < 25 * 60_000) return 6000;
      }
      return false;
    },
  });
  const [notice, setNotice] = useState("");
  const [initialNav] = useState(loadNav);
  const [filter, setFilter] = useState<Filter>(initialNav.filter ?? "全部");
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>(initialNav.activityFilter ?? "全部");
  const [tab, setTab] = useState<Tab>(initialNav.tab ?? "overview");
  // Keep-alive: a tab pane, once visited, stays mounted (hidden
  // while inactive) instead of unmounting on every switch. The old
  // conditional render + key={viewKey} remounted the whole tree per
  // switch — entrance animations replayed, the whale image
  // re-decoded, pet physics and form drafts reset: 切屏花屏.
  const [visited, setVisited] = useState<ReadonlySet<Tab>>(
    () => new Set<Tab>([initialNav.tab ?? "overview"]),
  );
  const [detail, setDetail] = useState<Detail | null>(initialNav.detail ?? null);
  const [visibleLearningCount, setVisibleLearningCount] = useState(20);
  const [visibleOutcomeCount, setVisibleOutcomeCount] = useState(20);
  const scrollPositions = useRef<Record<string, number>>(initialNav.scroll ?? {});
  const scrollElement = useRef<Element | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);
  const autoPulled = useRef(false);

  // Pre-decode 大肥鱼's image once, off the interaction path, so
  // switching to her tab (or back to 总览's thumbnail) never waits
  // on a decode — that wait read as 切屏花屏.
  useEffect(() => {
    const img = new Image();
    img.src = whaleImg;
    if (typeof img.decode === "function") img.decode().catch(() => { /* stage img will load it */ });
    const id = window.setTimeout(() => {
      entranceDone = true;
      document.documentElement.classList.add("enter-done");
    }, 1600);
    return () => window.clearTimeout(id);
  }, []);

  const notify = useCallback((msg: string) => {
    setNotice(msg);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(""), 7000);
  }, []);
  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);

  // Detection lands atomically server-side (saveDetectionSnapshot)
  // and pushes exactly one invalidation at the end — the client
  // does NOT poll for it. The old 4s poll rendered every
  // intermediate save (core, then pet, then bot) as a whole-tree
  // re-render: that was the 刷新闪屏. All that remains is a single
  // fallback check long after the push should have arrived, in
  // case the push was missed (page hidden, socket flap): one
  // refetch, only if the stamp still hasn't moved.
  const startLandingCheck = useCallback((startStamp: string | null, delayMs: number) => {
    window.clearTimeout(landingPoll.current);
    landingPoll.current = window.setTimeout(() => {
      const d = queryClient.getQueryData<Status>(["status"]);
      if (d && d.lastBotCheckAt !== startStamp) return; // push already landed
      void queryClient.refetchQueries({ queryKey: ["status"] });
    }, delayMs);
  }, [queryClient]);
  useEffect(() => () => window.clearTimeout(landingPoll.current), []);

  const refresh = useMutation({
    mutationFn: () => api.refreshStatus({}),
    onSuccess: (r) => notify(r.message),
    onError: () => notify("这次没发出去，稍后再试。"),
    // No invalidation: nothing changed yet, and the accumulation
    // tasks push once when their records land.
  });
  // Bot detection: once silently on open, then only when user taps
  // 刷新/立即检测/刷新状态. Each pull spawns an agent task that reads
  // the bot + core files, so it costs quota — user chose manual-only
  // over the old 30s auto-pull. The open pull is silent (no button
  // state or notice; server throttles it if we detected <5min ago,
  // e.g. a host remount); a manual tap forces a fresh detection and
  // shows 检测中. The result lands atomically and pushes once.
  // Silent open-detection gets a light "正在悄悄检测…" hint instead
  // of looking like nothing is happening (or like empty data).
  const [silentDetecting, setSilentDetecting] = useState(false);
  const pull = useMutation({
    mutationFn: (vars: { force: boolean; silent: boolean }) => api.pullBotFiles({ force: vars.force }),
    // A manual detection supersedes the deferred open detection.
    onMutate: (vars) => {
      if (!vars.silent) autoPulled.current = true;
      else setSilentDetecting(true);
    },
    onSuccess: (r, vars) => { if (!vars.silent) notify(r.message); },
    onError: (_e, vars) => { if (!vars.silent) notify("检测没发出去，稍后再试。"); },
    onSettled: (r, _e, vars) => {
      // Throttled (detected recently, e.g. a host remount): no
      // snapshot is coming, so no fallback check either.
      if (r && !r.throttled && r.started) {
        startLandingCheck(r.checkStamp, vars.silent ? 75_000 : 90_000);
      }
      // No invalidation when a detection started: its start changed
      // nothing visible, and refetching now just re-rendered the
      // page (the flash). The atomic landing pushes once at the
      // end; the single fallback check above covers a missed push.
      // When throttled/failed no snapshot is coming, so fetch the
      // current DB state once instead of sitting on the cache.
      if (!r || r.throttled || !r.started) {
        setSilentDetecting(false);
        queryClient.invalidateQueries({ queryKey: ["status"] });
      }
    },
  });
  const pullSilent = pull.mutate;
  const detectPet = useCallback(() => pullSilent({ force: true, silent: false }), [pullSilent]);
  const manualDetecting = pull.isPending && pull.variables?.silent === false;

  const data = status.data;
  const lastCheckStamp = data?.lastBotCheckAt ?? null;
  const seenCheckStamp = useRef<string | null>(null);
  useEffect(() => {
    if (seenCheckStamp.current === null) { seenCheckStamp.current = lastCheckStamp; return; }
    if (lastCheckStamp !== seenCheckStamp.current) {
      seenCheckStamp.current = lastCheckStamp;
      setSilentDetecting(false);
    }
  }, [lastCheckStamp]);
  useEffect(() => {
    if (!silentDetecting) return;
    const id = window.setTimeout(() => setSilentDetecting(false), 90_000);
    return () => window.clearTimeout(id);
  }, [silentDetecting]);
  const dataRef = useRef(data);
  dataRef.current = data;

  // Keep the first-paint cache fresh, written off the interaction
  // path (idle callback) so it never competes with scrolling. Keyed
  // on data identity only — deliberately NOT status.dataUpdatedAt:
  // accessing it made App re-render on every refetch tick even when
  // the data was byte-identical (structural sharing kept the data
  // reference, but the tracked timestamp changed). That whole-tree
  // re-render every few seconds was the 闪屏.
  useEffect(() => {
    if (!data || data === cachedStatus) return;
    const write = () => cacheStatus(data);
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(write, { timeout: 4000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(write, 1200);
    return () => window.clearTimeout(id);
  }, [data, cachedStatus]);

  // The one automatic detection: once after the page opens — but
  // deferred until the first paint has settled and user isn't
  // touching/scrolling. It used to fire on mount, racing getStatus
  // and the first render; the mutation + invalidation + snapshot
  // landing re-rendered the page under his finger ("打开卡好多秒，
  // 划不动"). Now: data renders first (cache or fetch), detection
  // waits for an idle moment a few seconds in, runs silently, and
  // only changed text swaps in place. A manual tap cancels the wait
  // (autoPulled is set by any pull) and detects immediately.
  const hasStatusData = Boolean(data);
  useEffect(() => {
    if (autoPulled.current || !hasStatusData) return;
    let cancelled = false;
    let timer = 0;
    let idleId = 0;
    let lastInteract = 0;
    const startedAt = Date.now();
    const mark = () => { lastInteract = Date.now(); };
    const events = ["pointerdown", "touchstart", "wheel"] as const;
    for (const e of events) window.addEventListener(e, mark, { passive: true, capture: true });
    document.addEventListener("scroll", mark, { passive: true, capture: true });
    const cleanup = () => {
      window.clearTimeout(timer);
      if (idleId && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idleId);
      for (const e of events) window.removeEventListener(e, mark, { capture: true });
      document.removeEventListener("scroll", mark, { capture: true });
    };
    const attempt = () => {
      if (cancelled || autoPulled.current) { cleanup(); return; }
      const waited = Date.now() - startedAt;
      const busy = document.hidden || Date.now() - lastInteract < 1500;
      // Keep deferring while user is actively using the page, but
      // never past ~25s visible — detection still happens once.
      if (busy && (document.hidden || waited < 25_000)) {
        timer = window.setTimeout(attempt, 1600);
        return;
      }
      cleanup();
      autoPulled.current = true;
      pullSilent({ force: false, silent: true });
    };
    // Minimum settle time after first data, then idle if available.
    timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(attempt, { timeout: 3000 });
      } else {
        attempt();
      }
    }, 3000);
    return () => { cancelled = true; cleanup(); };
  }, [hasStatusData, pullSilent]);

  const mergedBot = mergedBotLayers(data?.botLayers ?? []);
  const botGroups: Array<{ name: string; items: BotLayer[] }> = [];
  // Runtime has its own 运行状态 card above the groups; listing it
  // again as a 微信前台 row at the bottom duplicated the same detail.
  for (const item of mergedBot.filter((b) => b.key !== "runtime")) {
    const g = botGroups.find((x) => x.name === item.groupName);
    if (g) g.items.push(item);
    else botGroups.push({ name: item.groupName, items: [item] });
  }

  const countFor = (f: Filter) =>
    f === "全部" ? (data?.learning.length ?? 0) : (data?.learning.filter((i) => lineOf(i) === f).length ?? 0);
  // Newest first, guaranteed here as well as in getStatus's
  // ORDER BY date/id DESC: a first-paint cache written by an older
  // build must never present its stored order as current.
  const visibleLearning = (data?.learning ?? [])
    .filter((i) => filter === "全部" || lineOf(i) === filter)
    .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  const runtime = data?.botLayers.find((b) => b.key === "runtime");
  const memory = data?.botLayers.find((b) => b.key === "memory");
  const pendingCount =
    (data?.botLayers.filter((b) => b.syncState === "pending").length ?? 0) +
    (data?.coreFiles.filter((b) => b.syncState === "pending").length ?? 0);

  const viewKey = detail ? `detail-${detail.kind}-${"key" in detail ? detail.key : detail.id}` : tab;
  // Track each view's scroll position continuously (passive listener),
  // then restore it when the view changes — including after a host
  // remount/reload, which must land exactly where user left off, never
  // back at the top. Layout effect, not passive: cleanup must detach
  // the old listener synchronously in the commit, before the browser
  // clamps scroll for a shorter page and fires a scroll event that
  // would overwrite the old view's saved position.
  const restoredFor = useRef<string>("");
  const mainRef = useRef<HTMLElement | null>(null);
  const navRef = useRef({ tab, detail, filter, activityFilter });
  navRef.current = { tab, detail, filter, activityFilter };
  const hasData = Boolean(data);
  useLayoutEffect(() => {
    if (!hasData) return; // skeleton first; restoring against it clamps to top
    // Aim at the ONE real scroller: the nearest ancestor of <main>
    // that actually scrolls (host container), else the document.
    // The old code wrote scrollTop to three guessed targets
    // (document, remembered element, window) — when the guess was
    // wrong the page visibly jumped, then jumped again.
    const findScroller = (): Element => {
      let el: HTMLElement | null = mainRef.current?.parentElement ?? null;
      while (el && el !== document.body) {
        const oy = window.getComputedStyle(el).overflowY;
        if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 4) return el;
        el = el.parentElement;
      }
      return document.scrollingElement ?? document.documentElement;
    };
    const scroller = findScroller();
    scrollElement.current = scroller;
    const changedAt = performance.now();
    let userMoved = false;
    const markUser = () => { userMoved = true; };
    if (restoredFor.current !== viewKey) {
      restoredFor.current = viewKey;
      const target = scrollPositions.current[viewKey] ?? 0;
      // Keep-alive panes: the active pane's height is already final
      // in this layout effect, so one write lands exactly. Only if
      // the target is still unreachable (height settling) retry a
      // few frames; any touch/wheel/key cancels instantly.
      scroller.scrollTop = target;
      let tries = 0;
      const retry = () => {
        if (userMoved || tries++ > 14) return;
        const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (target > max + 4) requestAnimationFrame(retry);
        else if (Math.abs(scroller.scrollTop - target) > 4) {
          scroller.scrollTop = target;
          requestAnimationFrame(retry);
        }
      };
      if (target > 0) requestAnimationFrame(retry);
    }
    // Persisting nav on every scroll event meant a synchronous
    // JSON + two storage writes per scroll tick — scroll jank on
    // iOS. Track in a ref, write storage once scrolling settles
    // (and on hide). flushSave reads navRef, so cleanup can never
    // persist the previous tab over the current one.
    let saveTimer: number | undefined;
    const flushSave = () => {
      window.clearTimeout(saveTimer);
      saveNav({ ...navRef.current, scroll: scrollPositions.current, at: Date.now() });
    };
    const onScroll = (e: Event) => {
      if (!userMoved && performance.now() - changedAt < 700) return;
      const el = e.target instanceof Element ? e.target : scroller;
      // Only the real page scroller counts. Inner scrollers (the
      // doc editor textarea!) must never overwrite the page
      // position — that persisted a near-top value and the next
      // remount "refreshed back to the top".
      if (el !== scroller && el !== document.documentElement && el !== document.body) return;
      scrollPositions.current[viewKey] = scroller.scrollTop;
      window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(flushSave, 350);
    };
    const onHide = () => { if (document.hidden) flushSave(); };
    document.addEventListener("scroll", onScroll, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", flushSave);
    window.addEventListener("pointerdown", markUser, { passive: true, capture: true });
    window.addEventListener("touchstart", markUser, { passive: true, capture: true });
    window.addEventListener("wheel", markUser, { passive: true, capture: true });
    window.addEventListener("keydown", markUser, { capture: true });
    return () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", flushSave);
      window.removeEventListener("pointerdown", markUser, { capture: true });
      window.removeEventListener("touchstart", markUser, { capture: true });
      window.removeEventListener("wheel", markUser, { capture: true });
      window.removeEventListener("keydown", markUser, { capture: true });
      flushSave();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey, hasData]);
  useEffect(() => {
    saveNav({ tab, detail, filter, activityFilter, scroll: scrollPositions.current, at: Date.now() });
  }, [tab, detail, filter, activityFilter]);
  const [paneMotion, setPaneMotion] = useState(false);
  const go = (next: Tab) => {
    if (next !== tab) setPaneMotion(true);
    setVisited((v) => (v.has(next) ? v : new Set(v).add(next)));
    setTab(next);
    setDetail(null);
  };
  const openDetail = (d: Detail) => { setPaneMotion(true); setDetail(d); };
  const closeDetail = () => setDetail(null);

  const detailCore = detail?.kind === "core" ? data?.coreFiles.find((f) => f.key === detail.key) : undefined;
  const detailBot = detail?.kind === "bot" ? mergedBot.find((b) => b.key === detail.key) : undefined;
  const detailMechanism = detailBot
    ? (data?.layers.find((l: Layer) => l.name === MECHANISM_LAYER[detailBot.key])?.mechanism ?? "")
    : "";
  const detailLearning = detail?.kind === "learning" ? data?.learning.find((i) => i.id === detail.id) : undefined;
  const detailOutcome = detail?.kind === "outcome" ? data?.outcomes.find((o) => o.id === detail.id) : undefined;
  const detailActivity = detail?.kind === "activity" ? data?.activity.find((a) => a.id === detail.id) : undefined;
  const visibleActivity = (data?.activity ?? []).filter(
    (a) => activityFilter === "全部" || a.category === activityFilter,
  );
  // A restored detail whose item no longer exists (deleted, or data
  // changed across a remount) would render an empty page — looks
  // exactly like a freeze. Fall back to the tab instead.
  /* 待办: only things that actually need user or are next up.
   * Empty list = the whole section hides. */
  type Todo = { key: string; label: string; detail: string; urgent?: boolean; go: () => void };
  const todos: Todo[] = [];
  if (data) {
    const proposals = data.botLayers.find((b) => b.key === "proposals");
    if (proposals?.hasContent) {
      todos.push({
        key: "proposals", label: "人设改动等你确认", detail: "批准或驳回，点开看",
        urgent: true, go: () => openDetail({ kind: "bot", key: "proposals" }),
      });
    }
    for (const f of data.coreFiles.filter((x) => x.syncState === "failed")) {
      todos.push({
        key: `core-failed-${f.key}`, label: `本体${f.name}同步失败`, detail: "内容还在，点开重试",
        urgent: true, go: () => openDetail({ kind: "core", key: f.key }),
      });
    }
    for (const b of data.botLayers.filter((x) => x.syncState === "failed")) {
      todos.push({
        key: `bot-failed-${b.key}`, label: `${layerName(b)}同步失败`, detail: "内容还在，点开重试",
        urgent: true, go: () => openDetail({ kind: "bot", key: b.key }),
      });
    }
    if (data.pet.syncState === "failed" || data.proactive?.syncState === "failed") {
      todos.push({
        key: "pet-failed", label: "大肥鱼设置同步失败", detail: "设置还在页面里，点开重试",
        urgent: true, go: () => go("pet"),
      });
    }
    if (data.judgment?.state === "failed" || data.judgment?.state === "timeout") {
      todos.push({
        key: "judgment-failed", label: "上次整理记忆没跑完", detail: "去大肥鱼页再点一次",
        urgent: true, go: () => go("pet"),
      });
    }
    const timed = (data.proactive?.reminders ?? [])
      .filter((r) => r.kind === "timed" && r.status === "pending" && r.due)
      .sort((a, b) => a.due.localeCompare(b.due));
    const nearestReminder = timed[0];
    if (nearestReminder) {
      todos.push({
        key: "reminder", label: `最近提醒：${nearestReminder.text}`,
        detail: fmtDue(nearestReminder.due), go: () => go("pet"),
      });
    }
    // Next learning item per line: head of each goal's queue,
    // earliest scheduled first, at most one per line.
    for (const line of LINE_ORDER) {
      const heads = data.learningGoals
        .filter((g) => g.line === line && !g.paused)
        .map((g) => ({
          goal: g,
          head: data.recommendations
            .filter((r) => r.status === "adopted" && r.standingGoalId === g.id)
            .sort((a, b) => a.queueOrder - b.queueOrder || a.id - b.id)[0],
        }))
        .filter((x) => x.head);
      const first = heads[0];
      if (first?.head) {
        todos.push({
          key: `queue-${line}`, label: `${line}下一步：${first.head.topic}`,
          detail: goalNextLabel(first.goal), go: () => go("learning"),
        });
      }
    }
  }
  const detailMissing = Boolean(data && detail
    && !detailCore && !detailBot && !detailLearning && !detailOutcome && !detailActivity);
  useEffect(() => {
    if (detailMissing) setDetail(null);
  }, [detailMissing]);

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim variant="solid" backgroundColor="var(--bg)" />
      <div className="hero-glow pointer-events-none absolute inset-x-0 top-0 h-[480px]" aria-hidden />

      <main ref={mainRef} className="relative mx-auto w-full max-w-[780px] px-5 user-36 sm:px-6">
        <ContentBoundary resetKey={viewKey}>
        {status.isPending && !data ? (
          <div className="min-h-[70vh] space-y-3 pt-14" aria-label="正在加载">
            <div className="h-9 w-4/5 animate-pulse rounded-xl bg-[var(--seg)]" />
            <div className="h-9 w-3/5 animate-pulse rounded-xl bg-[var(--seg)]" />
            <p className="pt-2 text-sm text-[var(--dim)]">翻开看看……</p>
          </div>
        ) : status.error && !data ? (
          <div className="pt-14">
            <h1 className="display text-3xl font-semibold">这会儿没翻开</h1>
            <p className="mt-2 text-[var(--dim)]">可能是网络抖了一下。</p>
            <button type="button" onClick={() => status.refetch()} className={`${btnPrimary} mt-5`}>
              再试一次
            </button>
          </div>
        ) : data ? (
          <>
            {/* Detail replaces the panes visually; panes stay mounted
                underneath (hidden) so returning never remounts. */}
            {detailCore && <div className="detail-enter"><CoreDetail file={detailCore} onBack={closeDetail} notify={notify} /></div>}
            {detailBot && <div className="detail-enter"><BotDetail layer={detailBot} fullMechanism={detailMechanism} botStatus={data.botStatus} onBack={closeDetail} notify={notify} /></div>}
            {detailLearning && <div className="detail-enter"><LearningDetail item={detailLearning} onBack={closeDetail} notify={notify} /></div>}
            {detailOutcome && <div className="detail-enter"><OutcomeDetail item={detailOutcome} onBack={closeDetail} notify={notify} /></div>}
            {detailActivity && <div className="detail-enter"><ActivityDetail item={detailActivity} onBack={closeDetail} notify={notify} /></div>}

            {visited.has("overview") && (
              <div hidden={Boolean(detail) || tab !== "overview"} className={paneMotion ? "tab-pane" : undefined}>
                <header className="pt-8 sm:pt-10">
                  <h1 className="display line-clamp-2 text-[21px] font-semibold leading-[1.45] [text-wrap:pretty] sm:text-[24px]">{data.summary}</h1>
                  <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
                    <button
                      type="button" onClick={() => pull.mutate({ force: true, silent: false })} disabled={manualDetecting}
                      aria-label="刷新状态，读一遍本体与微信 Bot 文件并消耗少量额度"
                      className={`${btnSoft} ${btnStable} flex items-center gap-1.5`}
                    >
                      <RefreshIcon spinning={manualDetecting} />
                      {manualDetecting ? "正在检测……" : "刷新状态"}
                    </button>
                    <span className="tnum text-[13px] text-[var(--faint)]" role="status">
                      {manualDetecting
                        ? "正在检测本体与微信 Bot…"
                        : silentDetecting
                          ? "正在悄悄检测…"
                          : <RelativeCheck at={data.lastBotCheckAt} />}
                    </span>
                  </div>
                </header>

                {todos.length > 0 && (
                  <section aria-label="待办" className="mt-6">
                    <h2 className="section-label">待办</h2>
                    <div className="card mt-2.5 divide-y divide-[var(--hairline)] px-2" style={{ borderRadius: 24 }}>
                      {todos.slice(0, 6).map((t) => (
                        <button
                          key={t.key} type="button" onClick={t.go}
                          aria-label={`${t.label}，${t.detail}`}
                          className="press flex w-full items-center gap-3 px-3 py-3 text-left"
                        >
                          <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${t.urgent ? "bg-red-500" : "bg-[var(--border)]"}`} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[15px] font-medium">{t.label}</span>
                            <span className="tnum mt-0.5 block truncate text-[13px] text-[var(--faint)]">{t.detail}</span>
                          </span>
                          <span className="shrink-0 text-[var(--faint)]"><ChevronRight /></span>
                        </button>
                      ))}
                    </div>
                  </section>
                )}

                <section aria-label="最近动态" className="mt-7">
                  <div className="flex items-baseline justify-between gap-3 px-1">
                    <h2 className="display text-[17px] font-semibold">最近动态</h2>
                    <button
                      type="button" onClick={() => go("outcomes")}
                      className="press inline-flex min-w-11 items-center justify-center text-[13px] font-medium text-[var(--accent)]"
                      aria-label="查看完整动态时间线"
                    >
                      全部 ›
                    </button>
                  </div>
                  {data.activity.length === 0 ? (
                    <p className="card mt-3 p-6 text-sm text-[var(--dim)]" style={{ borderRadius: 24 }} role="status">
                      {silentDetecting || manualDetecting
                        ? "正在检测，动态稍后出现在这里。"
                        : "还没记下动态。做了事、学了东西，就会汇报到这里。"}
                    </p>
                  ) : (
                    <ol className="card mt-3 divide-y divide-[var(--hairline)] px-5 py-1" style={{ borderRadius: 24 }}>
                      {data.activity.slice(0, 5).map((a, i) => (
                        <li key={a.id}>
                          <Reveal delay={Math.min(i, 5) * 50}>
                            <ActivityRow item={a} first={i === 0} onOpen={() => openDetail({ kind: "activity", id: a.id })} />
                          </Reveal>
                        </li>
                      ))}
                    </ol>
                  )}
                  <div className="tnum mt-3 flex flex-wrap items-center gap-x-1 px-1 text-[13px] text-[var(--faint)]">
                    {(
                      [
                        [`学习 ${data.learning.length} 条`, () => go("learning")],
                        [`记忆 ${data.layers.length} 层`, () => go("bot")],
                        [`动态 ${data.activity.length} 条`, () => go("outcomes")],
                      ] as const
                    ).map(([label, onClick], i) => (
                      <span key={label} className="flex items-center">
                        {i > 0 && <span aria-hidden className="px-1">·</span>}
                        <button
                          type="button" onClick={onClick} aria-label={`查看${label}`}
                          className="press px-1 py-1 font-medium text-[var(--dim)]"
                        >
                          {label}
                        </button>
                      </span>
                    ))}
                  </div>
                </section>

                <div className="card mt-4 divide-y divide-[var(--hairline)] px-5 py-1" style={{ borderRadius: 24 }}>
                  <button
                    type="button" onClick={() => go("bot")}
                    className="press flex w-full items-center gap-3 py-4 text-left"
                    aria-label="查看 Muse 本体灵魂与记忆"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="display block text-[16px] font-semibold">Muse 本体</span>
                      <span className="mt-0.5 block truncate text-sm text-[var(--dim)]">灵魂、记忆、画像、身份</span>
                    </span>
                    <span className="shrink-0 text-[var(--faint)]"><ChevronRight /></span>
                  </button>
                  <button
                    type="button" onClick={() => go("bot")}
                    className="press flex w-full items-center gap-3 py-4 text-left"
                    aria-label="查看微信 Bot 状态"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="display block text-[16px] font-semibold">微信 Bot</span>
                      <span className="mt-0.5 block truncate text-sm text-[var(--dim)]">
                        {runtime ? `${runtime.status} · ` : ""}{memory ? `聊天沉淀 ${memory.status.replace("已沉淀 ", "")}` : "每层点进去看和管理"}
                      </span>
                    </span>
                    <span className="shrink-0 text-[var(--faint)]"><ChevronRight /></span>
                  </button>
                  <button
                    type="button" onClick={() => go("pet")}
                    className="press flex w-full items-center gap-3 py-3 text-left"
                    aria-label="打开大肥鱼页，看 ds 的心情与主动性并管理参数"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="display block text-[16px] font-semibold">大肥鱼</span>
                      <span className="tnum mt-0.5 block truncate text-sm text-[var(--dim)]">
                        {data.pet.mood ? `今天${data.pet.mood} · ` : ""}{data.pet.dnd ? "勿扰中" : `主动 ${data.pet.sentToday} / ${data.pet.dailyCap < 0 ? "不限" : data.pet.dailyCap} 次`}
                      </span>
                    </span>
                    <span aria-hidden className="block w-[52px] shrink-0 select-none">
                      <img src={whaleImg} alt="" width={640} height={664} decoding="async" draggable={false} className="pointer-events-none block h-auto w-full select-none" />
                    </span>
                    <span className="shrink-0 text-[var(--faint)]"><ChevronRight /></span>
                  </button>
                </div>
              </div>
            )}

            {visited.has("learning") && (
              <div hidden={Boolean(detail) || tab !== "learning"} className={paneMotion ? "tab-pane" : undefined}>
                <PageTitle title="学了什么" />
                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <button
                    type="button" onClick={() => refresh.mutate()} disabled={refresh.isPending}
                    aria-label="现在学一轮主线，并做一次日常积累；会跑学习任务并消耗额度"
                    className="press flex min-w-[7rem] items-center justify-center gap-1.5 px-1 py-1 text-[13px] font-medium text-[var(--accent)] disabled:opacity-60"
                  >
                    <RefreshIcon spinning={refresh.isPending} />
                    {refresh.isPending ? "正在启动…" : "现在学一轮"}
                  </button>
                  <span className="text-[13px] text-[var(--faint)]">跑一轮学习任务，耗额度</span>
                  {data.updatedAt && <span className="tnum text-[13px] text-[var(--faint)]">上次 {fmtUpdated(data.updatedAt)}</span>}
                </div>
                <LearningPlan plan={data.learningPlan} goals={data.learningGoals} recommendations={data.recommendations} notify={notify} />
                <div role="group" aria-label="按学习线筛选" className="relative mt-6 grid grid-cols-4 rounded-full bg-[var(--seg)] p-1">
                  <span
                    aria-hidden
                    className="seg-thumb absolute inset-y-1 left-1 rounded-full bg-[var(--seg-thumb)] shadow-[var(--shadow-sm)]"
                    style={{ width: "calc((100% - 8px) / 4)", transform: `translateX(${FILTERS.indexOf(filter) * 100}%)` }}
                  />
                  {FILTERS.map((f) => (
                    <button
                      key={f} type="button" aria-pressed={filter === f} onClick={() => { setFilter(f); setVisibleLearningCount(20); }}
                      className={`press relative z-10 rounded-full py-2 text-sm ${filter === f ? "font-semibold text-[var(--text)]" : "text-[var(--dim)]"}`}
                    >
                      {f}
                    </button>
                  ))}
                </div>
                <div className="card mt-4 divide-y divide-[var(--hairline)] px-5 py-1" style={{ borderRadius: 24 }}>
                  {visibleLearning.length === 0 && (
                    <div className="rise-enter py-8 text-center">
                      <p className="display text-[16px] font-semibold">这条线还没记下什么</p>
                      <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-[var(--dim)]">
                        {filter === "自修" ? "每周进修回来记在这里。" : "聊到、分析到就记在这里。"}
                      </p>
                    </div>
                  )}
                  {visibleLearning.slice(0, visibleLearningCount).map((item, i) => (
                    <button
                      key={item.id} type="button"
                      onClick={() => openDetail({ kind: "learning", id: item.id })}
                      aria-label={`打开学习记录：${item.title}`}
                      className="press rise-enter flex w-full items-start gap-3 py-4 text-left"
                      style={{ animationDelay: `${Math.min(i, 6) * 70}ms` }}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="tnum block text-[12px] font-medium text-[var(--faint)]">
                          {lineOf(item)} · {fmtShortDate(item.date)}
                        </span>
                        <span className="mt-0.5 line-clamp-2 text-[15px] font-semibold leading-snug">{item.title}</span>
                        {item.benefit && (
                          <span className="mt-0.5 line-clamp-2 text-sm leading-relaxed text-[var(--dim)]">
                            {item.benefit}
                          </span>
                        )}
                      </span>
                      <span className="mt-1 shrink-0 text-[var(--faint)]"><ChevronRight /></span>
                    </button>
                  ))}
                  {visibleLearning.length > visibleLearningCount && (
                    <button
                      type="button" onClick={() => setVisibleLearningCount((n) => n + 30)}
                      className="press w-full py-3 text-sm font-medium text-[var(--accent)]"
                    >
                      再显示 30 条（共 {visibleLearning.length} 条）
                    </button>
                  )}
                </div>
              </div>
            )}

            {visited.has("bot") && (
              <div hidden={Boolean(detail) || tab !== "bot"} className={paneMotion ? "tab-pane" : undefined}>
                <PageTitle title="灵魂与记忆" />
                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <button
                    type="button" onClick={() => pull.mutate({ force: true, silent: false })} disabled={manualDetecting}
                    aria-label="检测一次，读一遍本体与微信 Bot 文件并消耗少量额度"
                    className="press flex min-w-[6.5rem] items-center justify-center gap-1.5 px-1 py-1 text-[13px] font-medium text-[var(--accent)] disabled:opacity-60"
                  >
                    <RefreshIcon spinning={manualDetecting} />
                    {manualDetecting ? "检测中…" : "检测一次"}
                  </button>
                  <span className="tnum text-[13px] text-[var(--faint)]" role="status">
                    {manualDetecting
                      ? "正在检测…"
                      : silentDetecting
                        ? "正在悄悄检测…"
                        : <RelativeCheck at={data.lastBotCheckAt} />}
                  </span>
                  {pendingCount > 0 && (
                    <span className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--dim)]">
                      <span aria-hidden className="pulse-dot h-2 w-2 rounded-full bg-[var(--faint)]" />
                      {pendingCount} 层正在同步…
                    </span>
                  )}
                </div>

                <section aria-label="Muse 本体文件" className="mt-7">
                  <h2 className="section-label">Muse 本体 · 大哥</h2>
                  <div className="card mt-2.5 divide-y divide-[var(--hairline)] px-2" style={{ borderRadius: 24 }}>
                    {data.coreFiles.map((file) => (
                      <button
                        key={file.key} type="button"
                        onClick={() => openDetail({ kind: "core", key: file.key })}
                        aria-label={`打开本体${file.name}详情`}
                        className="press flex w-full items-center gap-3 px-3 py-3.5 text-left"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span className="display text-[15px] font-semibold">{file.name}</span>
                            {file.syncState === "pending" && <Chip tone="seg">同步中…</Chip>}
                            {file.syncState === "failed" && <Chip tone="danger">同步失败</Chip>}
                            {file.updatedLabel && <span className="tnum ml-auto shrink-0 text-[12px] text-[var(--faint)]">{file.updatedLabel}</span>}
                          </span>
                          <span className="mt-0.5 line-clamp-1 text-sm text-[var(--dim)]">{file.summary}</span>
                        </span>
                        <span className="shrink-0 text-[var(--faint)]"><ChevronRight /></span>
                      </button>
                    ))}
                  </div>
                </section>

                <h2 className="section-label mt-8">微信 Bot · ds 小弟</h2>
                {/* One concise line here; the full status text lives
                    in the runtime detail. This card used to dump the
                    whole botStatus clamped to 2 lines with no way in. */}
                <button
                  type="button"
                  onClick={() => openDetail({ kind: "bot", key: "runtime" })}
                  aria-label="打开运行状态详情"
                  className="card press mt-2.5 flex w-full items-center gap-3 px-5 py-4 text-left"
                  style={{ borderRadius: 24 }}
                >
                  <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${data.botStatus.includes("未确认") ? "bg-red-500" : "bg-[var(--faint)]"}`} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="display text-[15px] font-semibold">运行状态</span>
                      <span className="shrink-0 text-[13px] text-[var(--dim)]">{data.botStatus.includes("未确认") ? "实时状态未确认" : (runtime?.status ?? "运行中")}</span>
                      {runtime?.updatedLabel && <span className="tnum ml-auto shrink-0 text-[12px] text-[var(--faint)]">{runtime.updatedLabel}</span>}
                    </span>
                    <span className="tnum mt-0.5 line-clamp-1 text-sm text-[var(--dim)]">
                      {(data.botStatus.split(/[；。]/)[0] ?? data.botStatus).trim()}
                    </span>
                  </span>
                  <span className="shrink-0 text-[var(--faint)]"><ChevronRight /></span>
                </button>

                {botGroups.map((g) => (
                  <section key={g.name} aria-label={`${g.name}层状态`} className="mt-7">
                    <h2 className="section-label">{g.name}</h2>
                    <div className="card mt-2.5 divide-y divide-[var(--hairline)] px-2" style={{ borderRadius: 24 }}>
                      {g.items.map((item) => {
                        const pending = item.status === "待生成";
                        return (
                          <button
                            key={item.key} type="button"
                            onClick={() => (item.key === "mood" ? go("pet") : openDetail({ kind: "bot", key: item.key }))}
                            aria-label={item.key === "mood" ? "打开大肥鱼页看心情与主动性" : `打开${layerName(item)}详情`}
                            className={`press flex w-full items-center gap-3 px-3 py-3.5 text-left ${pending ? "opacity-60" : ""}`}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="flex items-baseline gap-2">
                                <span className="display text-[15px] font-semibold">{layerName(item)}</span>
                                <span className="shrink-0 text-[12px] font-medium text-[var(--faint)]">{layerStatus(item)}</span>
                                {item.syncState === "pending" && <Chip tone="seg">同步中…</Chip>}
                                {item.syncState === "failed" && <Chip tone="danger">同步失败</Chip>}
                                {item.updatedLabel && <span className="tnum ml-auto shrink-0 text-[12px] text-[var(--faint)]">{item.updatedLabel}</span>}
                              </span>
                              <span className="mt-0.5 line-clamp-1 text-sm text-[var(--dim)]">{item.summary}</span>
                            </span>
                            <span className="shrink-0 text-[var(--faint)]"><ChevronRight /></span>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                ))}

              </div>
            )}

            {visited.has("pet") && (
              <div hidden={Boolean(detail) || tab !== "pet"} className={paneMotion ? "tab-pane" : undefined}>
              <PetPage
                pet={data.pet}
                proactive={data.proactive}
                judgment={data.judgment ?? { state: "idle", startedAt: null, finishedAt: null, note: "" }}
                lastCheckAt={data.lastBotCheckAt}
                detecting={manualDetecting}
                silentDetecting={silentDetecting}
                onDetect={detectPet}
                notify={notify}
              />
              </div>
            )}

            {visited.has("outcomes") && (
              <div hidden={Boolean(detail) || tab !== "outcomes"} className={paneMotion ? "tab-pane" : undefined}>
                <PageTitle title="动态" />
                <div className="mt-4 flex flex-wrap gap-1.5" role="group" aria-label="按动态分类筛选">
                  {ACTIVITY_FILTERS.map((f) => (
                    <button
                      key={f} type="button" aria-pressed={activityFilter === f}
                      onClick={() => { setActivityFilter(f); setVisibleOutcomeCount(20); }}
                      className={`press rounded-full px-3 py-1.5 text-[13px] ${activityFilter === f ? "bg-[var(--ink)] font-semibold text-[var(--on-ink)]" : "bg-[var(--seg)] text-[var(--dim)]"}`}
                    >
                      {f === "bot" ? "Bot" : f}
                    </button>
                  ))}
                </div>
                <ol className="card mt-4 divide-y divide-[var(--hairline)] px-5 py-1" style={{ borderRadius: 24 }}>
                  {visibleActivity.slice(0, visibleOutcomeCount).map((a, i) => (
                    <li key={a.id}>
                      <Reveal delay={Math.min(i, 5) * 50}>
                        <ActivityRow item={a} first={i === 0} onOpen={() => openDetail({ kind: "activity", id: a.id })} />
                      </Reveal>
                    </li>
                  ))}
                  {visibleActivity.length === 0 && (
                    <li className="py-6 text-center text-sm text-[var(--dim)]">
                      {activityFilter === "全部" ? "还没记动态，做了事就来汇报。" : `「${activityFilter === "bot" ? "Bot" : activityFilter}」类还没记下动态。`}
                    </li>
                  )}
                </ol>
                {visibleActivity.length > visibleOutcomeCount && (
                  <button
                    type="button" onClick={() => setVisibleOutcomeCount((n) => n + 30)}
                    className="press mt-2 w-full py-3 text-sm font-medium text-[var(--accent)]"
                  >
                    再显示 30 条（共 {visibleActivity.length} 条）
                  </button>
                )}
              </div>
            )}
          </>
        ) : null}
        </ContentBoundary>
      </main>

      {notice && (
        <div className="bottom-safe-offset-24 pointer-events-none fixed inset-x-0 z-40 flex justify-center px-4" role="status">
          <p className="glass rise max-w-[440px] rounded-full px-5 py-3 text-center text-sm leading-snug shadow-[var(--shadow-lg)]">{notice}</p>
        </div>
      )}

      <nav aria-label="分页导航" className="bottom-safe-offset-4 pointer-events-none fixed inset-x-0 z-30 flex justify-center px-4">
        <div className="glass tabbar pointer-events-auto relative grid w-full max-w-[480px] grid-cols-5 rounded-[26px] p-1.5 shadow-[var(--shadow-md)]">
          <span
            aria-hidden
            className="tab-pill absolute inset-y-1.5 left-1.5 rounded-[22px] bg-[var(--accent-soft)]"
            style={{
              width: "calc((100% - 12px) / 5)",
              transform: `translateX(${Math.max(0, TABS.findIndex((t) => t.id === tab)) * 100}%)`,
            }}
          />
          {TABS.map((t) => {
            const active = tab === t.id;
            return (
              <button
                key={t.id} type="button" aria-pressed={active} aria-label={t.label} onClick={() => go(t.id)}
                className={`press tab-btn relative z-10 flex flex-col items-center gap-0.5 rounded-[22px] py-2 ${active ? "text-[var(--accent)]" : "text-[var(--dim)]"}`}
              >
                {t.icon}
                <span className={`text-[11px] leading-tight ${active ? "font-semibold" : "font-medium"}`}>{t.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
