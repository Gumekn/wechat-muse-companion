#!/usr/bin/env python3
"""DeepSeek front-desk for the WeChat bridge.

Maintains the warm marker so the hook lands batches without waking Muse,
claims pending batches, answers casual chat with DeepSeek Flash using the
persona/profile/memory files, and escalates task-like messages back to the
pending queue for the Muse worker (by letting the warm marker go stale).
"""
import json
import os
import pathlib
import re
import subprocess
import sys
import time

import requests

HOME = pathlib.Path.home()
FRONT = HOME / "workspace/wechat-bridge/front"
STATE = HOME / "hooks/state"
PENDING = STATE / "ilink-pending.json"
PROCESSING = STATE / "ilink-processing.json"
WARM = STATE / "ilink-warm.json"
ESCALATED = FRONT / ".escalated.json"
CHATLOG = HOME / "workspace/wechat-bridge/data/chatlog.md"
SUMMARY = FRONT / "summary.md"
LOG = FRONT / "front.log"

ENV = {
    **os.environ,
    "PYTHONPATH": str(HOME / "workspace/wechat-bridge/.venv/lib/python3.12/site-packages"),
    "ILINK_DATA_DIR": str(HOME / "workspace/wechat-bridge/data"),
}
ILINK = [sys.executable, str(HOME / "workspace/wechat-bridge/ilink.py")]


import threading as _threading
_FILE_LOCK = _threading.RLock()

def log(msg):
    # Locked + atomic rotation: log() is called from worker threads;
    # unlocked truncate-rotate could interleave with another append.
    try:
        with _FILE_LOCK:
            if LOG.exists() and LOG.stat().st_size > 1_000_000:
                atomic_write(LOG, LOG.read_text()[-200_000:])
            with LOG.open("a") as f:
                f.write(f"[{time.strftime('%F %T')}] {msg}\n")
    except Exception:
        pass

def load_jsonl(path):
    """Skip corrupt lines instead of letting one bad line kill a layer."""
    out = []
    try:
        for l in path.read_text().splitlines():
            if l.strip():
                try:
                    out.append(json.loads(l))
                except Exception:
                    log(f"skipped corrupt line in {path.name}")
    except Exception:
        pass
    return out

def atomic_write(path, text, mode=None):
    # Unique tmp per writer: threads/processes writing the same path
    # must not clobber each other's tmp file mid-write. fsync file +
    # parent dir (like ilink.py _atomic_write): rename alone does not
    # survive a power cut / VM replacement, and several of these files
    # (claim attempts, escalated state, reminders) are recovery state.
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}.{_threading.get_ident()}")
    try:
        with open(tmp, "w") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        if mode is not None:
            os.chmod(tmp, mode)
        tmp.replace(path)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except Exception:
            pass
        raise
    try:
        dfd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass

def append_jsonl(path, obj):
    with _FILE_LOCK:
        with path.open("a") as f:
            f.write(json.dumps(obj, ensure_ascii=False) + "\n")
            f.flush()
            os.fsync(f.fileno())


import contextlib as _contextlib

@_contextlib.contextmanager
def _flock_file(lock_path, timeout=10):
    """Bounded inter-process flock for short read-modify-writes.
    On timeout proceed unlocked (logged) rather than wedge the main
    loop: holders never do network I/O inside these sections."""
    import fcntl
    f = None
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        f = open(lock_path, "a+")
        deadline = time.time() + timeout
        while True:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.time() >= deadline:
                    log(f"flock timeout {lock_path.name}; proceeding unlocked")
                    break
                time.sleep(0.05)
    except Exception:
        pass
    try:
        yield
    finally:
        if f is not None:
            try:
                fcntl.flock(f, fcntl.LOCK_UN)
            except Exception:
                pass
            f.close()


def queue_lock():
    # Shared with ilink-watch.sh landing/recycle/quarantine and the
    # Muse worker's claim mv (hook prompt): every pending-queue
    # read-modify-write serializes here, so a batch landing during
    # an escalation rewrite is merged, never overwritten/lost.
    return _flock_file(STATE / "ilink-queue.lock")


def load_key():
    # Missing/corrupt key must not crash-loop the daemon: deepseek()
    # fails and batches escalate to Muse instead.
    try:
        for line in (FRONT / ".env").read_text().splitlines():
            if line.startswith("DEEPSEEK_API_KEY="):
                return line.split("=", 1)[1].strip()
    except Exception:
        pass
    return ""


KEY = load_key()  # compat only; call sites must load_key() fresh (key rotation
# without a daemon restart is the whole point of item 8).

AUTH_ALERT = FRONT / "deepseek-alert.json"


def _alert_auth(status, source):
    """One-time alert file for the maintenance layer to report (402
    balance / 401-403 auth). Written once per incident: while the file
    exists we neither rewrite it nor spam the log; a later success
    clears it so the next incident alerts again. Maintenance may also
    delete it after reporting, which re-arms the alert."""
    if AUTH_ALERT.exists():
        return
    try:
        atomic_write(AUTH_ALERT, json.dumps(
            {"ts": int(time.time()), "status": status,
             "kind": "balance" if status == 402 else "auth",
             "source": source, "reported": False}, ensure_ascii=False))
        log(f"deepseek auth/balance HTTP {status} ({source}); alert file written")
    except Exception:
        pass


def _clear_auth_alert():
    try:
        if AUTH_ALERT.exists():
            AUTH_ALERT.unlink()
            log("deepseek recovered; auth/balance alert cleared")
    except Exception:
        pass



# Egress: this VM's direct TLS is intercepted (SSL WRONG_VERSION_NUMBER
# on every https host, verified 2026-12-29); outbound https must go via
# the runtime egress proxy. The systemd unit has no proxy env (and the
# env proxy URL carries credentials that must not be baked into the
# unit), so default to the credential-free proxy address here -- it
# accepts unauthenticated requests from inside the VM. If the proxy
# path fails at transport level, retry once direct (and vice versa
# when env already supplied a proxy), so a changed network layout
# self-heals instead of SSLError-looping for hours.
_DEFAULT_PROXY = "http://proxy.internal.example:3128"

def _proxy_candidates():
    env_proxy = (os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY")
                 or os.environ.get("all_proxy") or os.environ.get("ALL_PROXY"))
    first = env_proxy or _DEFAULT_PROXY
    return [{"http": first, "https": first}, {"http": None, "https": None}]

def egress_post(url, **kw):
    last = None
    for proxies in _proxy_candidates():
        try:
            # Session with trust_env off: explicit proxies must not be
            # merged/overridden by env (requests merges env proxies
            # into per-request proxies, which silently undid the
            # direct fallback in testing).
            sess = requests.Session()
            sess.trust_env = False
            return sess.post(url, proxies=proxies, **kw)
        except (requests.exceptions.SSLError,
                requests.exceptions.ProxyError,
                requests.exceptions.ConnectionError) as e:
            last = e
            continue
    raise last

def deepseek_post(payload, timeout=25, source="deepseek"):
    """Single DeepSeek entry point: fresh key per call, auth/balance
    alerting, raise_for_status for every caller (reply/classifier/
    distill/core alike) so an HTTP error can never be parsed as data."""
    key = load_key()
    if not key:
        raise RuntimeError("no deepseek key")
    r = egress_post(
        "https://api.deepseek.com/chat/completions",
        headers={"Authorization": f"Bearer {key}"},
        json=payload, timeout=timeout)
    if r.status_code in (401, 402, 403):
        _alert_auth(r.status_code, source)
        raise RuntimeError(f"deepseek auth/balance HTTP {r.status_code}")
    r.raise_for_status()
    _clear_auth_alert()
    return r


def read(p, limit=6000):
    try:
        return p.read_text()[-limit:]
    except Exception:
        return ""


def warm_heartbeat():
    # atomic_write's unique tmp: the old fixed ilink-warm.tmp could
    # collide with ilink-warm-wait.sh writing the same marker.
    now = int(time.time())
    atomic_write(WARM, json.dumps(
        {"since": now, "activity": now, "heartbeat": now,
         "until": now + 86400}), mode=0o600)


def ilink(*args, stdin=None):
    # Every caller (send/ack/proactive/chatlog/wait-notice) already
    # branches on returncode; a timeout must surface as rc=124 there,
    # not as an exception that kills the batch/loop mid-flight.
    try:
        return subprocess.run(ILINK + list(args), input=stdin, text=True,
                              capture_output=True, env=ENV, timeout=60)
    except subprocess.TimeoutExpired:
        log(f"ilink timeout: {args[0] if args else ''}")
        return subprocess.CompletedProcess(args, 124, "", "timeout")
    except OSError as e:
        log(f"ilink spawn failed: {type(e).__name__}")
        return subprocess.CompletedProcess(args, 127, "", type(e).__name__)


def log_chat(who, text):
    from datetime import datetime
    from zoneinfo import ZoneInfo
    ts = datetime.now(ZoneInfo("Asia/Shanghai")).strftime("%Y-%m-%d %H:%M")
    res = ilink("append-chatlog", stdin=f"[{ts}] {who}: {text.replace(chr(10), ' ')}")
    if res.returncode != 0:
        log(f"chatlog append failed rc={res.returncode}")


def system_prompt(user_text=''):
    from datetime import datetime
    from zoneinfo import ZoneInfo
    dt = datetime.now(ZoneInfo("Asia/Shanghai"))  # daemon env may be UTC
    weekday = "一二三四五六日"[dt.weekday()]
    hour = dt.hour
    period = ("凌晨" if hour < 6 else "早上" if hour < 11 else "中午" if hour < 14
              else "下午" if hour < 18 else "晚上" if hour < 23 else "深夜")
    state = (f"# 现在（北京时间）\n{dt.year}年{dt.month}月{dt.day}日 星期{weekday} "
             f"{period}{hour}点{dt.minute:02d}分。你自己的状态："
             + ("有点困，话少" if hour >= 23 or hour < 7 else
                "刚醒没多久，慢慢热起来" if hour < 10 else "正常，偶尔走神"))
    mood, doing = daily_state()
    state += f"；今天{mood}，{doing}"
    try:
        _sc = json.loads((FRONT / "search-cache.json").read_text())
        if _sc.get("date") == dt.strftime("%Y-%m-%d") and _sc.get("count", 0) >= 35:
            state += f"；今日搜索已用{_sc['count']}/50次，接近免费额度，只搜真正必要的，合并子问题一次搜准"
    except Exception:
        pass
    # Static prefix first (persona+profile) so DeepSeek prefix cache hits;
    # dynamic bits (time/mood/recall) go last. Budgets per LivingMemory-style caps.
    parts = [(FRONT / "persona.md").read_text()[:6000] if (FRONT / "persona.md").exists() else "",
             (FRONT / "profile-core.md").read_text()[:2000] if (FRONT / "profile-core.md").exists() else ""]
    episodes = recall(user_text) if user_text else []
    if episodes:
        parts.append("# 你记得的之前聊过的事（自然提，别念出来）\n" + "\n".join(
            f"- {e['ts'][:10]}：{e['summary']}" +
            (f"（待跟进：{'；'.join(e['open'])}）" if e.get("open") else "")
            for e in episodes)[:600])
    try:
        from datetime import datetime as _dt
        from zoneinfo import ZoneInfo as _ZI
        _now = _dt.now(_ZI("Asia/Shanghai"))
        atoms = []
        for a in load_jsonl(FRONT / "atoms.jsonl"):
            if not a.get("superseded") and (_now - _dt.fromisoformat(a["ts"])).days <= a.get("ttl_days", 30):
                atoms.append(a["text"])
        if atoms:
            parts.append("# 关于 user 的具体事（自然用，别念）\n" +
                         "\n".join(f"- {t}" for t in atoms[-8:]))
    except Exception:
        pass
    style = read(FRONT / "style.md", 300)
    if style:
        parts.append("# user 的表达习惯（偶尔自然镜像，别学舌）\n" + style)
    parts.append(state)
    snap = read(STATE / "shared-context.md", 1050)  # tail incl. learning section
    if snap:
        parts.append("# 主聊天近况快照\n" + snap)
    summ = read(SUMMARY, 3000)
    if summ:
        parts.append("# 微信聊天摘要\n" + summ)
    parts.append(
        "# 回复边界\n"
        "你是 ds。系统已在后台判断这条消息由谁处理，你只管把回复写好，不要输出任何路由标记，"
        "不要在正文里宣告转交大哥。能用记忆、常识、推理答的直接答；"
        "若消息需要你没有的能力（查账号、办事、看图文件、长成果），不要硬答也不要只道歉，"
        "简短说明你这边做不到，系统会补转交。带联网搜索结果时基于结果综合一次答完所有子问题，简短标注来源。\n"
        "# 输出格式\n不要 JSON、不要代码块，直接写回复正文。"
        "【主动记忆，重要】只要 user 说了值得长期记住的新事实（计划/习惯/偏好/重要事件/明确说记住），必须"
        "在正文之前另起一行加隐藏标记 [remember:类型:内容]，类型取 plan/event/preference/habit/fact，"
        "内容一句话。没有新事实就不加。"
        "【纠正信号】只要 user 指出你这个 bot 本身的任何问题——语气/回复方式/内容质量/记错事/忘事/路由转交不对/事实错误/重复/不像人等任何层面——"
        "必须在正文之前另起一行加隐藏标记 [signal:类别:一句话概括问题]，类别取 tone/content/memory/routing/fact/other，这是硬性格式要求，道歉不能代替标记。不是指出你的问题就不加。"
        "【事项关闭】user 表明之前提过的事已经做完/取消/过期/被新情况取代时，另起一行加 [resolved:一句话事项]，让旧待跟进关闭。")
    return "\n\n".join(p for p in parts if p)


def recent_history(n=30):
    lines = [l for l in read(CHATLOG, 20000).splitlines() if l.strip()]
    msgs = []
    for line in lines[-n:]:
        # format: [YYYY-MM-DD HH:MM] Name: text
        try:
            rest = line.split("] ", 1)[1]
            who, text = rest.split(": ", 1)
        except Exception:
            continue
        who = who.strip()
        if who in ("Muse", "ds"):
            msgs.append({"role": "assistant", "content": f"[{who}] {text}"})
        else:
            msgs.append({"role": "user", "content": text})
    return msgs


MEMORY = FRONT / "memory.jsonl"      # episodic summaries, one JSON per line
STATE_FILE = FRONT / "state.json"    # mood / proactive bookkeeping
PET_CONFIG = FRONT / "pet-config.json"  # ds proactive settings (pet tab)


def load_pet_config():
    # Silence is the single rhythm control (the old "proactivity"
    # slider only scaled the silence gate, so it was merged away).
    # daily_cap: -1 = unlimited, 0 = never, >0 = cap (no upper bound).
    # quiet_ranges: list of [start, end] "HH:MM" pairs, may wrap
    # past midnight; empty = no quiet hours. dnd = do-not-disturb:
    # while on, never speak first (enabled stays the master switch).
    default = {"enabled": True, "dnd": False, "daily_cap": 2,
               "quiet_ranges": [["22:00", "10:00"]],
               "silence_base_hours": 3, "backoff_hours": 4,
               "max_unanswered": 3}
    try:
        cfg = json.loads(PET_CONFIG.read_text())
        if not isinstance(cfg, dict):
            return default
    except Exception:
        if PET_CONFIG.exists():
            log("pet-config unreadable; using defaults")
        return default
    out = {**default, **cfg}
    # Legacy config compatibility: fold the old proactivity slider
    # into the silence gate so the effective threshold is preserved,
    # and turn the single quiet_start/quiet_end pair into one range.
    if "proactivity" in cfg:
        try:
            eff = float(out["silence_base_hours"]) + (50 - float(cfg["proactivity"])) / 25
            out["silence_base_hours"] = round(max(0.5, eff), 2)
        except Exception:
            pass
        out.pop("proactivity", None)
    if "quiet_ranges" not in cfg and "quiet_start" in cfg and "quiet_end" in cfg:
        qs, qe = str(cfg["quiet_start"]), str(cfg["quiet_end"])
        out["quiet_ranges"] = [[qs, qe]] if qs != qe else []
    out.pop("quiet_start", None)
    out.pop("quiet_end", None)
    # Sanitize numerics: a hand/status-tool edit with a string or a
    # negative backoff must not crash the gate or invert it.
    def _num(v, default, lo, hi):
        try:
            x = float(v)
        except Exception:
            return default
        return max(lo, min(hi, x)) if x == x and abs(x) != float("inf") else default
    cap = out.get("daily_cap")
    out["daily_cap"] = None if cap is None else int(_num(cap, 2, -1, 10**6))
    out["silence_base_hours"] = _num(out.get("silence_base_hours"), 3, 0.5, 24)
    out["backoff_hours"] = _num(out.get("backoff_hours"), 4, 0, 24)
    out["max_unanswered"] = int(_num(out.get("max_unanswered"), 3, 1, 10**6))
    out["enabled"] = bool(out.get("enabled", True))
    out["dnd"] = bool(out.get("dnd", False))
    if out.get("daily_cap") is None:  # null also means unlimited
        out["daily_cap"] = -1
    if not isinstance(out.get("quiet_ranges"), list):
        out["quiet_ranges"] = default["quiet_ranges"]
    return out


def _bigrams(t):
    t = "".join(c for c in t if c.isalnum())
    return {t[i:i+2] for i in range(len(t)-1)}


def recall(user_text, k=3):
    """Keyword-overlap retrieval over episodic memories (no vector DB needed
    for one user; bigram overlap works well on Chinese)."""
    entries = load_jsonl(MEMORY)[-50:]
    q = _bigrams(user_text)
    from datetime import datetime
    from zoneinfo import ZoneInfo
    now = datetime.now(ZoneInfo("Asia/Shanghai"))
    scored = []
    for e in entries:
        score = len(q & _bigrams(e.get("summary", "") + " ".join(e.get("facts", []))))
        if score:
            try:  # forgetting: 14-day half-life, recalled memories resist it
                age = (now - datetime.fromisoformat(e["ts"])).days
                score *= 0.5 ** (age / 14) * (1 + 0.3 * e.get("hits", 0))
            except Exception:
                pass
            scored.append((score, e))
    scored.sort(key=lambda x: -x[0])
    picked = [e for _, e in scored[:k]]
    if entries and entries[-1] not in picked:
        picked.append(entries[-1])  # always carry the most recent episode
    return picked


def daily_state():
    """Mood/activity seeded by date: same all day, different tomorrow."""
    import hashlib, random
    from datetime import datetime
    from zoneinfo import ZoneInfo
    dt = datetime.now(ZoneInfo("Asia/Shanghai"))
    rng = random.Random(hashlib.md5(dt.strftime("%F").encode()).hexdigest())
    mood = rng.choice(["心情不错", "有点懒", "好奇心旺盛", "平平的", "想找人说话", "有点蔫"])
    doing = rng.choice(["在翻之前存的东西", "在发呆", "在整理记忆", "在看窗外发呆",
                        "刚睡醒没多久" if dt.hour < 10 else "在小房间里晃悠"])
    return mood, doing



def _bigrams(t):
    t="".join(str(t).split())
    return {t[i:i+2] for i in range(len(t)-1)} or {t}

def _match(a,b):
    A,B=_bigrams(a),_bigrams(b)
    return len(A&B)/max(1,min(len(A),len(B)))>=0.35

def close_open_topics(resolved):
    """Mark open topics resolved (done/expired/superseded): remove from
    open so they stop being injected/proactively raised; keep audit."""
    if not resolved or not MEMORY.exists(): return 0
    n=0; out=[]
    for e in load_jsonl(MEMORY):
        keep=[]
        for o in e.get("open",[]):
            if any(_match(o,r) for r in resolved):
                e.setdefault("resolved",[]).append(o); n+=1
            else: keep.append(o)
        e["open"]=keep; out.append(json.dumps(e,ensure_ascii=False))
    if n:
        with _FILE_LOCK: atomic_write(MEMORY, "\n".join(out)+"\n")
    return n

def supersede_atoms(texts):
    """New fact replaces old: mark matching atoms superseded, stop injecting."""
    f=FRONT/"atoms.jsonl"
    if not texts or not f.exists(): return 0
    n=0; out=[]
    for a in load_jsonl(f):
        if not a.get("superseded") and any(_match(a.get("text",""),t) for t in texts):
            a["superseded"]=True; n+=1
        out.append(json.dumps(a,ensure_ascii=False))
    if n:
        with _FILE_LOCK: atomic_write(f, "\n".join(out)+"\n")
    return n

_summarize_lock = None
_summarize_last_attempt = 0.0

def maybe_summarize():
    """Distill an episode in a background thread. Dual trigger: ~20 new
    chatlog lines, or >=4 new lines when the last episode is >3h old.
    One chunk at a time (max 20 lines) so a backlog drains in bounded
    pieces instead of one huge prompt whose JSON output truncates;
    in-flight guard + failure backoff stop every reply from spawning
    a competing retry (the 2026-12-27 evening failure loop)."""
    import threading
    global _summarize_lock, _summarize_last_attempt
    if _summarize_lock is None:
        _summarize_lock = threading.Lock()
    if time.time() - _summarize_last_attempt < 600:
        return
    try:
        lines = [l for l in CHATLOG.read_text().splitlines() if l.strip()]
        done = 0; last_ts = None
        if MEMORY.exists():
            entries = load_jsonl(MEMORY)[-50:]
            if entries:
                done = entries[-1].get("upto", 0)
                last_ts = entries[-1].get("ts")
        new = len(lines) - done
        stale = False
        if not last_ts and new >= 4:
            # No episode yet: the >3h leg must still fire, else a short
            # first conversation never distills. Chatlog mtime = last msg.
            try:
                stale = time.time() - CHATLOG.stat().st_mtime > 3 * 3600
            except Exception:
                pass
        if last_ts and new >= 4:
            from datetime import datetime
            from zoneinfo import ZoneInfo
            try:
                age = (datetime.now(ZoneInfo("Asia/Shanghai"))
                       - datetime.fromisoformat(last_ts)).total_seconds()
                stale = age > 3 * 3600
            except Exception:
                pass
        if new < 20 and not stale:
            return
        if not _summarize_lock.acquire(blocking=False):
            return
        chunk = "\n".join(lines[done:done + 20])
        upto = done + min(new, 20)
        prior_open=[]
        if MEMORY.exists():
            for e in load_jsonl(MEMORY):
                prior_open += e.get("open",[])
    except Exception:
        return

    def work():
        global _summarize_last_attempt
        try:
            r = deepseek_post(
                {"model": "deepseek-flash", "thinking": {"type": "disabled"}, "temperature": 0.3, "max_tokens": 1400,
                      "messages": [
                          {"role": "system", "content":
                           "把这段微信聊天蒸馏成情景记忆。只输出 JSON："
                           '{"summary":"两三句话概括聊了什么、用户的状态和情绪",'
                           '"facts":["值得长期记住的事实，最多3条"],'
                           '"atoms":[{"type":"plan|event|preference|habit|fact",'
                           '"text":"细粒度事实，如作息/习惯/计划"}],'
                           '"style":["用户的口头禅或表达习惯，最多2条"],'
                           '"diary":"以你自己的口吻写一句今天的日记",'
                           '"open":["未聊完/待跟进的话题，最多2条"],'
                           '"resolved":["已完成/取消/过期/被取代的旧待跟进事项"],'
                           '"supersedes":["被新事实取代的旧事实一句话"]}'
                           "只记对话里真实出现的，不推断。事项已做完就放 resolved 不要再放 open。"},
                          {"role": "user", "content": ("旧待跟进：" + "；".join(prior_open[-6:]) + "\n\n" + chunk)}]},
                timeout=60, source="distill")
            content = (r.json()["choices"][0]["message"]["content"] or "").strip()
            # Tolerate fences/prose around the JSON and truncated tails:
            # take the outermost {...} span; if it still won't parse,
            # retry once asking for bare JSON only.
            def parse_json(text):
                text = text.strip().strip("`").removeprefix("json").strip()
                start, end = text.find("{"), text.rfind("}")
                if start < 0 or end <= start:
                    raise ValueError("no json object")
                return json.loads(text[start:end + 1])
            try:
                data = parse_json(content)
            except Exception:
                r2 = deepseek_post(
                    {"model": "deepseek-flash", "thinking": {"type": "disabled"}, "temperature": 0.1,
                          "max_tokens": 1400,
                          "messages": [
                              {"role": "system", "content":
                               "把下面内容改写成严格 JSON，只输出 JSON 本身，"
                               "不要代码块、不要解释。字段：summary(str), "
                               "facts(list), atoms(list), style(list), "
                               "diary(str), open(list), resolved(list), supersedes(list)。"},
                              {"role": "user", "content": content or chunk}]},
                    timeout=60, source="distill-repair")
                data = parse_json(
                    r2.json()["choices"][0]["message"]["content"] or "")
            from datetime import datetime
            from zoneinfo import ZoneInfo
            entry = {"ts": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(),
                     "upto": upto, "summary": data.get("summary", ""),
                     "facts": data.get("facts", [])[:3], "open": data.get("open", [])[:2]}
            with MEMORY.open("a") as f:
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")
            close_open_topics(data.get("resolved",[])[:5])
            supersede_atoms(data.get("supersedes",[])[:5])
            ttl = {"plan": 2, "event": 7, "preference": 60, "habit": 90, "fact": 180}
            _live = {x.get("text", "").strip()
                     for x in load_jsonl(FRONT / "atoms.jsonl")}
            with (FRONT / "atoms.jsonl").open("a") as f:
                for a in data.get("atoms", [])[:5]:
                    if isinstance(a, dict) and a.get("text") \
                            and a["text"].strip() not in _live:
                        _live.add(a["text"].strip())
                        f.write(json.dumps({"ts": entry["ts"], "type": a.get("type", "fact"),
                                            "text": a["text"],
                                            "ttl_days": ttl.get(a.get("type"), 30)},
                                           ensure_ascii=False) + "\n")
            style_file = FRONT / "style.md"
            existing = style_file.read_text() if style_file.exists() else ""
            for phrase in data.get("style", [])[:2]:
                if phrase and phrase not in existing:
                    existing += f"- {phrase}\n"
            atomic_write(style_file, "\n".join(existing.splitlines()[-20:]) + "\n")
            if data.get("diary"):
                with (FRONT / "diary.md").open("a") as f:
                    f.write(f"\n## {entry['ts'][:10]}\n{data['diary']}\n")
            for fact in entry["facts"]:
                with (STATE / "memory-events.jsonl").open("a") as f:
                    f.write(json.dumps({"ts": entry["ts"], "source": "wechat-front",
                                        "type": "fact", "content": fact,
                                        "ref": "episode", "status": "new"},
                                       ensure_ascii=False) + "\n")
            log("episode summarized")
            _summarize_last_attempt = 0.0
            # Backlog remains: chain the next bounded chunk right away.
            threading.Timer(2, maybe_summarize).start()
        except Exception as e:
            _summarize_last_attempt = time.time()
            log(f"summarize failed: {type(e).__name__}: {str(e)[:120]}")
        finally:
            _summarize_lock.release()

    threading.Thread(target=work, daemon=True).start()


_core_lock=None
_core_last_failure=0.0
def maybe_refresh_core():
    """The lock must cover the background work, not just the spawn:
    releasing at spawn let every reply launch another core refresh
    racing the same card. Ownership passes to the work thread, which
    releases in its finally; no-spawn paths release here."""
    global _core_lock
    import threading as _t
    if _core_lock is None: _core_lock=_t.Lock()
    if not _core_lock.acquire(blocking=False): return
    spawned=False
    try:
        spawned=_maybe_refresh_core_inner()
    finally:
        if not spawned:
            _core_lock.release()

def _maybe_refresh_core_inner():
    """Event-driven: fold new episodes into the core card (backup first).
    Persona stays stable; only facts about user evolve. LivingMemory-style:
    supersede, never silently delete."""
    import threading
    global _core_last_failure
    if time.time() - _core_last_failure < 3600:
        return False  # failure backoff: don't hammer a failing refresh
    core = FRONT / "profile-core.md"
    try:
        age = time.time() - core.stat().st_mtime
        if age < 2 * 86400:  # never churn the card more than every 2 days
            return False
        entries = load_jsonl(MEMORY)[-50:] \
            if MEMORY.exists() else []
        fresh = [e for e in entries
                 if e.get("ts", "") > time.strftime("%Y-%m-%d", time.localtime(core.stat().st_mtime))]
        # event-driven: enough new episodes, or card is simply stale
        if len(fresh) < 5 and age < 14 * 86400:
            return False
        episodes = MEMORY.read_text()[-4000:]
        if not episodes:
            return False
    except Exception:
        return False

    def work():
        global _core_last_failure
        try:
            r = deepseek_post(
                {"model": "deepseek-flash", "thinking": {"type": "disabled"}, "temperature": 0.2, "max_tokens": 600,
                      "messages": [
                          {"role": "system", "content":
                           "更新这张用户核心卡：保留仍然成立的事实，加入情景记忆里的新事实，"
                           "过时的改掉。只写对话证据支持的，不推断性格。300字以内，"
                           "保持原有结构，只输出卡片正文。"},
                          {"role": "user", "content":
                           "现卡：\n" + core.read_text() + "\n\n情景记忆：\n" + episodes}]},
                timeout=60, source="core")
            new = r.json()["choices"][0]["message"]["content"].strip()
            if len(new) < 100:
                _core_last_failure = time.time()
                log("core refresh: implausibly short card; backing off")
                return
            atomic_write(FRONT / "profile-core.bak.md", core.read_text())
            atomic_write(core, new + "\n")
            log("core card refreshed")
        except Exception as e:
            _core_last_failure = time.time()
            log(f"core refresh failed: {type(e).__name__}: {str(e)[:120]}")
        finally:
            _core_lock.release()

    threading.Thread(target=work, daemon=True).start()
    return True


# ------------------------------------------------------------------
# Proactive messages v2 (user confirmed 2026-12-28, expert design):
# three channels that never share a budget --
#   A timed reminders: task, fire at due time, DND/quiet/cap exempt
#   B conditional reminders: task, brought up on user's next message
#   C random proactive: companionship, silence gate + probability,
#     type rotation with dynamic weights + feedback, goal pool inside
# Four message categories by SOURCE (never model-guessed, user 2026-12-29):
#   task: timed/conditional reminders + user-commissioned completion;
#     must-send, DND/quiet/cap exempt, no companion quota/silence reset
#   sync: learning/mechanism/soul/memory/profile status; theme+conclusion
#     only, pooled+deduped, sent as ONE merged message once the oldest
#     pooled item has waited 4h (user 2026-12-30: never mentioned
#     opportunistically after a reply); no companion quota, but counts
#     on the disturbance ledger (companion delayed 1h)
#   companion: channel C random proactive below; quota + silence gate
#   alarm: front down/recovered from the heal state machine; merged and
#     throttled there, only the gap is reported. 待学习回访 stays in C.
# Data files (status-tool 大肥鱼 tab edits the same files, bot re-reads
# them every check so edits take effect without restart):
#   proactive-weights.json / reminders.json / goals.json / proactive-log.jsonl
# ------------------------------------------------------------------
PRO_WEIGHTS = FRONT / "proactive-weights.json"
REMINDERS = FRONT / "reminders.json"
GOALS_FILE = FRONT / "goals.json"
PRO_LOG = FRONT / "proactive-log.jsonl"
PRO_TYPES = ("followup", "goal", "share", "greeting", "event")
PRO_INITIAL = {"followup": 30, "goal": 25, "share": 20, "greeting": 15, "event": 10}
INTENT_ADJUST_ENABLED = True  # user authorized 2026-12-28 after isolated negative tests (delta whitelist/idempotency/clamp/undo/audit)
PRO_LABELS = {"followup": "回访旧事", "goal": "目标反馈", "share": "分享搭话",
              "greeting": "问候状态", "event": "事件提醒"}
# 目标反馈只剩待学习回访（成果分享已移同步池，不占轮换；状态工具
# 权重卡同步移除成果分享滑杆，旧文件里的 result 读入时丢弃）。
GOAL_SUB_DEFAULT = {"revisit": 25}
GOAL_SUB_LABELS = {"revisit": "待学习回访"}
MSG_CATEGORIES = ("task", "sync", "companion", "alarm")


def _now():
    from datetime import datetime
    from zoneinfo import ZoneInfo
    return datetime.now(ZoneInfo("Asia/Shanghai"))


def _parse_iso(s):
    from datetime import datetime
    from zoneinfo import ZoneInfo
    try:
        d = datetime.fromisoformat(str(s))
        return d if d.tzinfo else d.replace(tzinfo=ZoneInfo("Asia/Shanghai"))
    except Exception:
        return None


def _load_json_file(path, default):
    try:
        d = json.loads(path.read_text())
        return d if isinstance(d, dict) else default
    except Exception:
        if path.exists():
            log(f"{path.name} unreadable; using defaults")
        return json.loads(json.dumps(default))


def _clamp_weight(t, v):
    hi = 25 if t == "greeting" else 50
    return round(max(3.0, min(float(hi), float(v))), 2)


def _finite(v, default):
    import math
    try:
        x = float(v)
        return x if math.isfinite(x) else default
    except Exception:
        return default


def load_weights():
    d = _load_json_file(PRO_WEIGHTS, {})
    raw_w = d.get("weights") if isinstance(d.get("weights"), dict) else {}
    raw_i = d.get("initial") if isinstance(d.get("initial"), dict) else {}
    w = {t: _clamp_weight(t, _finite(raw_w.get(t), PRO_INITIAL[t]))
         for t in PRO_TYPES}
    init = {t: _clamp_weight(t, _finite(raw_i.get(t), PRO_INITIAL[t]))
            for t in PRO_TYPES}
    counts = d.get("counts") if isinstance(d.get("counts"), dict) else {}
    counts = {t: int(_finite(counts.get(t), 0)) for t in PRO_TYPES
              if t in counts}
    halved = d.get("halved_until") if isinstance(d.get("halved_until"), dict) else {}
    # Inside the goal （目标反馈） weight only: 成果分享 vs 待学习回访 split.
    # Proportions, not extra budget -- goal's top-level weight is unchanged.
    raw_sub = d.get("goal_sub") if isinstance(d.get("goal_sub"), dict) else {}
    goal_sub = {s: round(max(3.0, min(25.0, _finite(raw_sub.get(s), v))), 2)
                for s, v in GOAL_SUB_DEFAULT.items()}
    raw_sub_i = d.get("goal_sub_initial") \
        if isinstance(d.get("goal_sub_initial"), dict) else {}
    goal_sub_initial = {
        s: round(max(3.0, min(25.0, _finite(raw_sub_i.get(s), v))), 2)
        for s, v in GOAL_SUB_DEFAULT.items()}
    return {"weights": w, "initial": init, "counts": counts,
            "goal_sub": goal_sub, "goal_sub_initial": goal_sub_initial,
            "halved_until": {k: v for k, v in halved.items() if k in PRO_TYPES},
            "last_decay": d.get("last_decay") or _now().strftime("%F"),
            "paused_until": d.get("paused_until") or "",
            "last_intents": d.get("last_intents") if isinstance(
                d.get("last_intents"), list) else [],
            "labels": dict(PRO_LABELS)}


def save_weights(d):
    atomic_write(PRO_WEIGHTS, json.dumps(d, ensure_ascii=False, indent=1))


def adjust_weight(t, delta, reason, manual=False):
    """Dynamic weight feedback. Cold start (<5 sent of that type) halves
    feedback deltas; manual intent adjustments apply in full."""
    if t not in PRO_TYPES or not delta:
        return None
    with _FILE_LOCK:
        d = load_weights()
        eff = _finite(delta, 0)
        if not manual and int(d["counts"].get(t, 0)) < 5:
            eff *= 0.5
        d["weights"][t] = _clamp_weight(t, d["weights"][t] + eff)
        if manual:  # explicit preference moves the decay baseline too
            d["initial"][t] = _clamp_weight(t, d["initial"][t] + eff)
        save_weights(d)
    log(f"proactive weight {t} {eff:+.1f} -> {d['weights'][t]} ({reason})")
    return d["weights"][t]


def _prune(items, cap, droppable):
    """Trim to cap dropping oldest droppable entries first; live
    entries (pending/claimed reminders, active/queued goals) are
    never silently truncated away."""
    items = list(items)
    while len(items) > cap:
        i = next((i for i, x in enumerate(items) if droppable(x)), None)
        if i is None:
            break
        items.pop(i)
    return items


def load_reminders():
    return _load_json_file(REMINDERS, {"reminders": []}).get("reminders") or []


def save_reminders(items):
    atomic_write(REMINDERS, json.dumps({"reminders": items},
                                       ensure_ascii=False, indent=1))


def _load_reminders_locked():
    """Caller holds reminders.lock. Corrupt file quarantines verbatim
    instead of reading as empty and being wiped by the next save."""
    if not REMINDERS.exists():
        return []
    try:
        d = json.loads(REMINDERS.read_text())
        if not isinstance(d, dict) or not isinstance(
                d.get("reminders"), list):
            raise ValueError("reminders shape")
        return d["reminders"]
    except Exception:
        iso = REMINDERS.with_name(
            f"{REMINDERS.name}.corrupt-{int(time.time())}-{os.getpid()}")
        try:
            REMINDERS.replace(iso)
            log(f"reminders.json corrupt; quarantined as {iso.name}")
        except Exception:
            pass
        return []


def add_reminder(kind, text, due="", source="wechat"):
    import uuid
    # Same lock reminder_send.py claims under: unlocked add/mark here
    # could overwrite a claim/done transition with a stale copy
    # (double-send attempt / lost reminder).
    with _flock_file(REMINDERS.with_suffix(".lock")):
        return _add_reminder_locked(kind, text, due, source)


def _add_reminder_locked(kind, text, due="", source="wechat"):
    import uuid
    items = _load_reminders_locked()
    # Dedupe: same pending kind+text is the same reminder, not a new one.
    for r in items:
        if r.get("status") == "pending" and r.get("kind") == kind \
                and _match(r.get("text", ""), text):
            return r, False
    r = {"id": uuid.uuid4().hex[:12], "kind": kind, "text": text[:200],
         "due": due or "", "created": _now().isoformat(), "source": source,
         "status": "pending", "attempts": 0, "next_retry": ""}
    items.append(r)
    save_reminders(_prune(items, 200, lambda x: x.get("status")
                          in ("done", "cancelled", "failed")))
    log(f"reminder added kind={kind} due={due or '-'}")
    return r, True


def load_goals():
    return _load_json_file(GOALS_FILE, {"goals": []}).get("goals") or []


def save_goals(items):
    atomic_write(GOALS_FILE, json.dumps({"goals": items},
                                        ensure_ascii=False, indent=1))


def add_goal(text, source="wechat"):
    import uuid
    with _FILE_LOCK:
        items = load_goals()
        for g in items:
            if g.get("status") in ("active", "queued") \
                    and _match(g.get("text", ""), text):
                return g, False
        active = sum(1 for g in items if g.get("status") == "active")
        # Respect the pool cap immediately; sync_learning_goals then
        # promotes by priority (self > manual > adopted) and demotes
        # the overflow to queued, so a manual goal still wins its slot.
        g = {"id": uuid.uuid4().hex[:12], "text": text[:200],
             "source": source, "created": _now().isoformat(),
             "last_mentioned": "", "last_progress": "",
             "status": "active" if active < GOAL_POOL_CAP else "queued",
             "mentions": 0, "no_progress": 0}
        items.append(g)
        save_goals(_prune(items, 80, lambda x: x.get("status")
                          in ("done", "expired")))
    log("goal added to pool")
    return g, True


LEARNING_QUEUE = HOME / "workspace/learning/QUEUE.md"
GOAL_POOL_CAP = 5          # active goals in proactive rotation


def _parse_cycle(text):
    """QUEUE.md 周期行 -> frequency dict. 每天/每两天（锚点日期）/
    每天2次/每天3次/每周周X/每月1日/暂停；unknown -> daily 11:31."""
    import re as _re
    t = _re.search(r"(\d{2}:\d{2})", text)
    cyc = {"kind": "daily", "time": t.group(1) if t else "11:31",
           "weekday": 0, "anchor": "", "rounds": 1, "label": text,
           "interval": 1}
    # multigoal frequency: 每天M轮 · HH:MM / 每N天学M轮 · HH:MM
    # （锚点 YYYY-MM-DD）· 预算Xx；legacy 每N天 · 每天M次 also accepted
    m = _re.match(r"每(\d+)天学(\d+)轮", text) or \
        _re.match(r"每(\d+)天\s*·\s*每天(\d+)次", text)
    if m:
        cyc["kind"] = "interval"
        cyc["interval"] = max(1, int(m.group(1)))
        cyc["rounds"] = max(1, int(m.group(2)))
        a = _re.search(r"锚点\s*(\d{4}-\d{2}-\d{2})", text)
        cyc["anchor"] = a.group(1) if a else ""
        return cyc
    m = _re.match(r"每天(\d+)轮", text)
    if m:
        cyc["kind"] = "interval"
        cyc["interval"] = 1
        cyc["rounds"] = max(1, int(m.group(1)))
        return cyc
    if text.startswith("暂停"):
        cyc["kind"] = "paused"
    elif text.startswith("每两天"):
        cyc["kind"] = "every2"
        a = _re.search(r"锚点\s*(\d{4}-\d{2}-\d{2})", text)
        cyc["anchor"] = a.group(1) if a else ""
    elif text.startswith("每天2次"):
        cyc["kind"], cyc["rounds"] = "daily2", 2
    elif text.startswith("每天3次"):
        cyc["kind"], cyc["rounds"] = "daily3", 3
    elif text.startswith("每周"):
        cyc["kind"] = "weekly"
        days = "日一二三四五六"
        m = _re.search(r"每周周([日一二三四五六])", text)
        cyc["weekday"] = days.index(m.group(1)) if m else 0
    elif text.startswith("每月"):
        cyc["kind"] = "monthly"
    return cyc

def _cycle_eta(cyc, rounds_ahead):
    """约轮到 label for an entry `rounds_ahead` queue rounds behind
    the head, at the line's saved frequency (每天2/3次 consume
    2/3 rounds per run; 每两天 steps 48h from its anchor)."""
    if not cyc:
        return ""
    if cyc["kind"] == "paused":
        return "已暂停"
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo
    tz = ZoneInfo("Asia/Shanghai")
    now = datetime.now(tz)
    hh, mm = (int(x) for x in cyc["time"].split(":"))
    runs_ahead = rounds_ahead // max(1, cyc["rounds"])
    cand = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    if cyc["kind"] == "weekly":
        # python weekday Mon=0; QUEUE weekday Sun=0
        target = (cyc["weekday"] + 6) % 7
        while cand <= now or cand.weekday() != target:
            cand += timedelta(days=1)
        cand += timedelta(days=7 * runs_ahead)
    elif cyc["kind"] == "monthly":
        cand = cand.replace(day=1)
        while cand <= now:
            cand = (cand.replace(day=28) + timedelta(days=4)).replace(day=1)
        for _ in range(runs_ahead):
            cand = (cand.replace(day=28) + timedelta(days=4)).replace(day=1)
    elif cyc["kind"] in ("every2", "interval") and cyc["anchor"]:
        step = cyc.get("interval", 2) if cyc["kind"] == "interval" else 2
        y, mo, d = (int(x) for x in cyc["anchor"].split("-"))
        cand = datetime(y, mo, d, hh, mm, tzinfo=tz)
        while cand <= now:
            cand += timedelta(days=step)
        cand += timedelta(days=step * runs_ahead)
    else:
        step = cyc.get("interval", 1) if cyc["kind"] == "interval" else \
            (2 if cyc["kind"] == "every2" else 1)
        if cand <= now:
            cand += timedelta(days=step)
        cand += timedelta(days=step * runs_ahead)
    diff = (cand.date() - now.date()).days
    day = "今天" if diff == 0 else "明天" if diff == 1 else \
        f"{cand.month}月{cand.day}日"
    return (f"下次{day}{cyc['time']}学" if rounds_ahead == 0
            else f"约{day}{cyc['time']}轮到")

def _parse_learning_queue():
    """Parse QUEUE.md unified queue -> (entries, completed_text).
    Per line （主线/自修/探索）: 常驻目标/周期 lines are config, not
    entries; queue items look like
    `1. [自定·剩余1/总2次] 主题｜条目目标：...｜添加：2026-12-28`
    with source 自定/采纳/自选 in one ordered queue, head first.
    entries carry line/kind/theme/goal/date/remaining/total/pos."""
    import hashlib
    entries, completed = [], ""
    try:
        text = LEARNING_QUEUE.read_text()
    except Exception:
        return entries, completed
    kind_map = {"自定": "self", "采纳": "adopted", "自选": "chosen"}
    line_name, section = "", ""
    pos = {}  # (line, goal_code) -> position in that goal's queue
    cycles = {}  # (line, goal_code) -> frequency of that goal
    rounds_ahead = {}  # (line, goal_code) -> rounds before next entry
    goal_code, goal_text = "", ""
    goal_seq = {}  # line -> count of goals seen (for 目标N label)
    item_re = re.compile(
        r"^\d+[.、]\s*\[(自定|采纳|自选)·剩余(\d+)/总(\d+)次\]\s*(.*)$")
    for raw in text.splitlines():
        s = raw.strip()
        if s.startswith("## "):
            line_name = s[3:].strip()
            section = "done" if line_name == "已完成" else ""
            goal_code, goal_text = "", ""
            continue
        if s.startswith("### "):
            section = s[4:].strip()
            # ### 常驻目标 <code>：<text> starts a goal block; its
            # 频率 line and queue belong to that goal.
            gm = re.match(r"常驻目标\s+(\S+)：(.*)$", section)
            if gm and line_name in ("主线", "自修", "探索"):
                goal_code = gm.group(1)
                goal_text = gm.group(2).strip()
                goal_seq[line_name] = goal_seq.get(line_name, 0) + 1
            continue
        if s.startswith("#### "):
            continue
        if section == "done":
            completed += s + "\n"
            continue
        if line_name not in ("主线", "自修", "探索"):
            continue
        if s.startswith("- 周期：") or s.startswith("- 频率："):
            key = (line_name, goal_code)
            cycles[key] = _parse_cycle(s.split("：", 1)[1].strip())
            continue
        m = item_re.match(s)
        if not m:
            continue  # 常驻目标/周期/说明行不是队列条目
        label, remaining, total, body = m.groups()
        theme, _, rest = body.partition("｜条目目标：")
        goal, _, rest2 = rest.partition("｜所属目标：")
        if rest2:
            owner, _, added = rest2.partition("｜添加：")
            owner = owner.strip()
        else:
            goal, _, added = rest.partition("｜添加：")
            owner = goal_code
        date_m = re.search(r"\d{4}-\d{2}-\d{2}", added)
        key = (line_name, owner or goal_code)
        ahead = rounds_ahead.get(key, 0)
        entries.append({
            "line": line_name, "kind": kind_map[label], "label": label,
            "theme": theme.strip(),
            "goal": goal.strip().rstrip("。"),
            "standing_goal": owner or goal_code,
            "standing_goal_text": goal_text,
            "goal_no": goal_seq.get(line_name, 1),
            "date": date_m.group(0) if date_m else "",
            "remaining": int(remaining), "total": int(total),
            "pos": pos.get(key, 0),
            "eta": _cycle_eta(cycles.get(key) or cycles.get((line_name, "")), ahead)})
        pos[key] = pos.get(key, 0) + 1
        rounds_ahead[key] = ahead + max(1, int(remaining))
    # order = pool priority rank: each goal's head first (pos 0 in
    # its own queue), then by queue position across goals/lines.
    ranked = [e for _, e in sorted(enumerate(entries),
                                    key=lambda p: (p[1]["pos"], p[0]))]
    for rank, e in enumerate(ranked):
        e["order"] = rank
    for e in entries:
        e["key"] = "learning:{}:{}:{}".format(
            e["line"], e["kind"],
            hashlib.md5((e["date"] + e["theme"]).encode()).hexdigest()[:10])
        e["text"] = (f"【{e['line']}·目标{e.get('goal_no', 1)}·{e['label']}·"
                     f"剩余{e['remaining']}/{e['total']}次"
                     + (f"·{e['eta']}" if e.get("eta") else "")
                     + f"】{e['theme']}"
                     + (f"（条目目标：{e['goal']}）" if e["goal"]
                        and not e["goal"].startswith("<") else ""))
        e["text"] = e["text"][:200]
    return entries, completed

def sync_learning_goals(now=None):
    """Unified queue -> proactive goal pool, no conflict: each line's
    queue head wins a slot first, manual goals next, remaining queue
    items by queue position; active pool capped at GOAL_POOL_CAP, the
    rest wait as status=queued and are promoted when a slot frees.
    Closure: an entry leaving the queue (learned up / removed by user)
    -> done; a single round landing in 已完成 does NOT close a
    multi-round entry still in the queue; user says done (goal_done
    intent, status done) is never resurrected. No TTL expiry: queued
    entries wait their turn however long the queue is. Progress and
    mentions are preserved, including across the 2026-12-28 format
    migration (old self-theme keys had no date; adopt by theme)."""
    from datetime import timedelta
    now = now or _now()
    entries, completed = _parse_learning_queue()
    if not entries and not LEARNING_QUEUE.exists():
        return load_goals()  # unreadable queue: never mass-close
    # readable queue with zero entries: all learning goals close below
    with _FILE_LOCK:
        goals = load_goals()
        before = json.dumps(goals, ensure_ascii=False, sort_keys=True)
        by_key = {g.get("learning_key"): g for g in goals
                  if g.get("learning_key")}
        seen = set()
        for e in entries:
            seen.add(e["key"])
            g = by_key.get(e["key"])
            if g is None:
                # format-migration adoption: same line/kind/theme under
                # an old key (pre-unified self themes keyed dateless)
                g = next((x for x in goals
                          if x.get("source") == "learning"
                          and x.get("learning_key") not in seen
                          and x.get("line") == e["line"]
                          and x.get("kind") == e["kind"]
                          and e["theme"] in x.get("text", "")), None)
                if g is not None:
                    g["learning_key"] = e["key"]
                    by_key[e["key"]] = g
            if g is None:
                import uuid
                g = {"id": uuid.uuid4().hex[:12], "text": e["text"],
                     "source": "learning", "learning_key": e["key"],
                     "line": e["line"], "kind": e["kind"],
                     "created": (e["date"] + "T00:00:00+08:00")
                     if e["date"] else now.isoformat(),
                     "last_mentioned": "", "last_progress": "",
                     "status": "queued", "mentions": 0, "no_progress": 0}
                goals.append(g)
                by_key[e["key"]] = g
            if g.get("status") in ("done", "expired"):
                continue  # user/learning closure is final, never resurrect
            g["text"], g["line"], g["kind"] = e["text"], e["line"], e["kind"]
            g["order"] = e["order"]
            g["pos"] = e["pos"]
            g["theme"] = e["theme"]
            g["standing_goal"] = e.get("standing_goal", "")
            g["remaining"], g["total"] = e["remaining"], e["total"]
            g["eta"] = e.get("eta", "")
            # still in queue = still to learn: a finished round in
            # 已完成 must not close a multi-round entry early
        # entry left the queue (learned up / removed) -> close pool entry
        for g in goals:
            if g.get("source") == "learning" \
                    and g.get("learning_key") not in seen \
                    and g.get("status") in ("active", "queued"):
                g["status"], g["close_reason"] = "done", "replaced"
        # capacity + priority: each goal's queue head (pos 0) >
        # manual > rest of queue by position. order already encodes
        # pos-major rank across goals, so learning entries sort by
        # it; manual goals slot after the goal heads.
        def prio(g):
            if g.get("source") != "learning":
                return (1, 0)
            return (0, g.get("order", 0)) if g.get("pos", 99) == 0 \
                else (2, g.get("order", 0))
        live = sorted((g for g in goals
                       if g.get("status") in ("active", "queued")),
                      key=prio)
        for i, g in enumerate(live):
            g["status"] = "active" if i < GOAL_POOL_CAP else "queued"
        goals = _prune(goals, 80, lambda x: x.get("status")
                       in ("done", "expired"))
        # Change-only write: this runs every proactive check; rewriting
        # identical goals churns mtime and widens the status-tool
        # merge race for no benefit.
        if json.dumps(goals, ensure_ascii=False, sort_keys=True) != before:
            save_goals(goals)
        return goals


def _owner_id():
    return json.loads((HOME / "workspace/wechat-bridge/data/owner.json")
                      .read_text())["owner_id"]


def _proactive_bubbles(reply):
    """Proactive text -> 1-2 bubbles, one per line (user 2026-12-29: two
    clauses squeezed into one comma-joined sentence reads mechanical;
    split them into two bubbles like a normal reply). A line over 60
    chars is not chat rhythm -- fall back to the first line only,
    the pre-split behavior."""
    lines = [b.strip() for b in (reply or "").splitlines() if b.strip()]
    if not lines:
        return []
    bubbles = lines[:2]
    if any(len(b) > 60 for b in bubbles):
        return [lines[0]]
    return bubbles


def _send_proactive_text_status(text, key):
    """'ok' | 'mismatch' | 'fail'. Mismatch means the ledger refused
    before any API call because this key was first bound to different
    text -- retrying the same key with recomposed text can never
    succeed, so callers that recompose must hear about it."""
    res = ilink("proactive", _owner_id(), "-", "--key", key, stdin=text)
    if res.returncode == 0:
        log_chat("ds", text)
        return "ok"
    log(f"proactive send failed rc={res.returncode} key={key}")
    if "KEY_BINDING_MISMATCH" in (res.stdout or ""):
        return "mismatch"
    return "fail"


def _send_proactive_text(text, key):
    return _send_proactive_text_status(text, key) == "ok"


def reminders_check():
    """Channel A via shared claim protocol (reminder_send.py): front and
    the independent fallback hook race to claim under a file lock, only
    the holder sends, idempotency key remind-<id> prevents duplicates."""
    import reminder_send
    for rid, outcome, late in reminder_send.run_once("front"):
        log(f"category=task timed reminder {outcome} id={rid} late={late}m by=front")


def conditional_pending():
    return [r for r in load_reminders()
            if r.get("status") == "pending" and r.get("kind") == "conditional"]


def mark_conditional_done(ids):
    with _flock_file(REMINDERS.with_suffix(".lock")):
        _mark_conditional_done_locked(ids)


def _mark_conditional_done_locked(ids):
    items = _load_reminders_locked()
    changed = False
    for r in items:
        if r.get("id") in ids and r.get("status") == "pending":
            r["status"] = "done"
            r["sent_at"] = _now().isoformat()
            changed = True
    if changed:
        save_reminders(items)
        log(f"category=task conditional reminder delivered x{len(ids)}")


def _pro_log_entries():
    return load_jsonl(PRO_LOG)


def _pro_log_rewrite(entries):
    with _FILE_LOCK:
        atomic_write(PRO_LOG, "".join(
            json.dumps(e, ensure_ascii=False) + "\n" for e in entries[-500:]))


_NEG_PROACTIVE = re.compile(
    r"(别|不要|少).{0,4}(主动|发消息|找我|烦)|太烦|好烦|烦死了|别发了|"
    r"主动.{0,4}(太|好)(多|烦|频繁)|刷屏", re.I)
_PROGRESS = re.compile(r"做完了|完成了|搞定了|有进展|进展|推进了|写完了|跑通了|交了")


def proactive_feedback_on_user_message(text):
    """Judge the most recent pending proactive message by user's reply:
    related within 2h +2, other reply +0.5, goal progress +3,
    explicit complaint -6 + type halved 7d + all paused 24h."""
    try:
        entries = _pro_log_entries()
        pend = [e for e in entries if e.get("result") == "pending"]
        if not pend:
            return
        e = pend[-1]
        # Older pending entries were superseded by this one: user's reply
        # (or silence) judges the latest; the rest must not later be
        # swept as "ignored" and punish their types a second time.
        for old in pend[:-1]:
            old["result"] = "superseded"
        sent = _parse_iso(e.get("ts"))
        if not sent:
            return
        age_h = (_now() - sent).total_seconds() / 3600
        if age_h > 24:
            _pro_log_rewrite(entries)
            return  # ignored sweep handles the latest
        t = e.get("type")
        if _NEG_PROACTIVE.search(text or ""):
            e["result"] = "negative"
            adjust_weight(t, -6, "negative feedback")
            adjust_goal_sub(e.get("subtype"), -2, "negative feedback")
            d = load_weights()
            from datetime import timedelta
            d["halved_until"][t] = (_now() + timedelta(days=7)).isoformat()
            d["paused_until"] = (_now() + timedelta(hours=24)).isoformat()
            save_weights(d)
            log("proactive negative feedback: paused 24h")
        elif t == "goal" and _PROGRESS.search(text or ""):
            e["result"] = "goal_progress"
            adjust_weight(t, 3, "goal progress")
            goals = load_goals()
            adjust_goal_sub(e.get("subtype"), 1, "goal progress")
            for g in goals:
                if "goal:" + str(g.get("id")) == e.get("material_id"):
                    g["last_progress"] = (text or "")[:150]
                    g["no_progress"] = 0
            save_goals(goals)
        elif age_h <= 2 and _match(e.get("text", ""), text or ""):
            e["result"] = "replied_related"
            adjust_weight(t, 2, "replied related")
            adjust_goal_sub(e.get("subtype"), 1, "replied related")
        else:
            e["result"] = "replied_other"
            adjust_weight(t, 0.5, "replied other topic")
        _pro_log_rewrite(entries)
    except Exception as ex:
        log(f"proactive feedback failed: {type(ex).__name__}")


def _sweep_ignored_and_decay():
    from datetime import datetime
    entries = _pro_log_entries()
    changed = False
    for e in entries:
        if e.get("result") == "pending":
            sent = _parse_iso(e.get("ts"))
            if sent and (_now() - sent).total_seconds() > 24 * 3600:
                e["result"] = "ignored"
                adjust_weight(e.get("type"), -1, "ignored 24h")
                adjust_goal_sub(e.get("subtype"), -0.5, "ignored 24h")
                changed = True
    if changed:
        _pro_log_rewrite(entries)
    d = load_weights()
    last = _parse_iso(d.get("last_decay"))
    if last and (_now() - last).days >= 7:
        for t in PRO_TYPES:  # weekly 10% regression toward initial
            d["weights"][t] = _clamp_weight(
                t, d["weights"][t] * 0.9 + d["initial"][t] * 0.1)
        for sub in GOAL_SUB_DEFAULT:  # same regression inside goal
            d["goal_sub"][sub] = round(max(3.0, min(25.0,
                d["goal_sub"][sub] * 0.9
                + d["goal_sub_initial"][sub] * 0.1)), 2)
        d["last_decay"] = _now().strftime("%F")
        save_weights(d)
        log("proactive weights weekly decay applied")


def _hour_coefficient(dt):
    """Learn user's active hours from the last 14 days of chatlog."""
    from datetime import timedelta
    counts = [0] * 24
    cutoff = dt - timedelta(days=14)
    try:
        for line in CHATLOG.read_text().splitlines():
            m = re.match(r"\[(\d{4}-\d{2}-\d{2}) (\d{2}):\d{2}\] user:", line)
            if not m:
                continue
            d = _parse_iso(f"{m.group(1)}T{m.group(2)}:00:00+08:00")
            if d and d >= cutoff:
                counts[int(m.group(2))] += 1
    except Exception:
        return 1.0
    peak = max(counts) or 1
    coeff = 0.4 + 1.1 * (counts[dt.hour] / peak)
    if dt.hour >= 23 or dt.hour < 6:
        coeff = min(coeff, 0.35)
    return round(max(0.3, min(1.6, coeff)), 2)


def _explicit_material_date(text, now):
    """First explicit calendar date in material text, or None."""
    from datetime import date
    m = re.search(r"(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})", text or "")
    if m:
        y, mo, da = int(m.group(1)), int(m.group(2)), int(m.group(3))
    else:
        m2 = re.search(r"(?<!\d)(\d{1,2})月(\d{1,2})[日号]", text or "")
        if not m2:
            return None
        y, mo, da = now.year, int(m2.group(1)), int(m2.group(2))
    try:
        return date(y, mo, da)
    except Exception:
        return None


def _material_date_score(text, now):
    """Time score from an explicit date in the material; expired -> None.

    The bonus is for a date coming due, so a date already past earns
    nothing: a yesterday-dated atom is an occurrence record, not an
    imminent plan (2026-12-29: a test-reminder atom dated the day
    before scored +40 and outranked user's trip plans)."""
    from datetime import datetime
    from zoneinfo import ZoneInfo
    d = _explicit_material_date(text, now)
    if d is None:
        return 0
    due = datetime(d.year, d.month, d.day, 23, 59,
                   tzinfo=ZoneInfo("Asia/Shanghai"))
    days = (due - now).total_seconds() / 86400
    if days < -1:
        return None  # expired: never raise it proactively
    if days < 0:
        return 0  # past date: no imminence bonus
    return 40 if days <= 1 else 25 if days <= 3 else 10 if days <= 7 else 0


def _repeat_penalty(material_id):
    hits = [e for e in _pro_log_entries()
            if e.get("material_id") == material_id]
    unreplied = sum(1 for e in hits if e.get("result") in ("pending", "ignored"))
    replied = sum(1 for e in hits if str(e.get("result", "")).startswith("replied"))
    if unreplied >= 2:
        return 60
    return 25 * unreplied + 10 * replied


LEARNING_DIR = HOME / "workspace/learning"
LEARNING_DB = HOME / "workspace/ts-spaces/muse-zhuang-tai/app.db"
LEARNING_SHARED = FRONT / "learning-shared.json"  # 已分享/基线记录，防重复
SHARED_CONTEXT_FILE = STATE / "shared-context.md"
RESULT_FRESH_DAYS = 7  # 成果产出后一周内没轮上分享就过期，不翻旧账
_learning_ctx_last = 0


def _clean_learning_title(t):
    t = re.sub(r"^\d{4}-\d{2}-\d{2}\s*·\s*", "", (t or "").strip())
    t = re.sub(r"^(进修记录\s*)?\d{4}-\d{2}-\d{2}\s*·\s*", "", t)
    t = re.sub(r"^(主线|自修|探索)[：:]\s*", "", t)
    return t.strip()


def _same_learning_title(a, b):
    """Stricter than _match: file/db records of one成果 share most of
    the title; generic overlap （成果/标题） must not merge two成果
    (a swallowed new entry would never be shared)."""
    A, B = _bigrams(a), _bigrams(b)
    return len(A & B) / max(1, min(len(A), len(B))) >= 0.6


def _learning_candidates():
    """All learning成果 from both sources, merged: dated records in
    ~/workspace/learning + status-tool learning_entries (app.db, ro).
    Same成果 in both (title match) merges into one candidate carrying
    both source ids, so sharing once covers both. Newest first."""
    cands = []
    try:
        records = sorted(LEARNING_DIR.glob("[0-9]*.md"), reverse=True)[:30]
    except Exception:
        records = []
    for path in records:
        m = re.match(r"(\d{4}-\d{2}-\d{2})-", path.name)
        if not m:
            continue
        try:
            text = path.read_text()
        except Exception:
            continue
        title, point, in_points = "", "", False
        for line in text.splitlines():
            ls = line.strip()
            if not title and line.startswith("# "):
                title = _clean_learning_title(line[2:])
            elif ls.startswith("## 学了什么"):
                in_points = True
            elif in_points and re.match(r"1[.、]", ls):
                point = re.sub(r"^1[.、]\s*", "", ls)[:160]
                break
            elif in_points and ls.startswith("## "):
                break
        if not title:
            continue
        lm = re.search(r"(主线|自修|探索)", title)
        try:
            seq = path.stat().st_mtime
        except Exception:
            seq = 0
        cands.append({"ids": ["file:" + path.name], "title": title[:120],
                      "point": point, "date": m.group(1), "seq": seq,
                      "line": lm.group(1) if lm else "",
                      "sources": ["file"]})
    try:
        import sqlite3
        conn = sqlite3.connect(f"file:{LEARNING_DB}?mode=ro", uri=True,
                               timeout=2)
        try:
            rows = conn.execute(
                "select id,date,title,points,category,created_at from "
                "learning_entries order by id desc limit 30").fetchall()
        finally:
            conn.close()
    except Exception:
        rows = []
    for rid, date, title, points, category, created in rows:
        title = _clean_learning_title(title)
        if not title:
            continue
        point = ""
        try:
            pts = json.loads(points or "[]")
            if isinstance(pts, list) and pts:
                point = re.sub(r"^\[[^\]]{0,20}\]\s*", "",
                               str(pts[0]))[:160]
        except Exception:
            pass
        cd = _parse_iso(created)
        cand = {"ids": [f"db:{rid}"], "title": title[:120],
                "point": point, "date": str(date or "")[:10],
                "seq": cd.timestamp() if cd else float(rid or 0),
                "line": category or "", "sources": ["db"]}
        hit = next((c for c in cands
                    if _same_learning_title(c["title"], title)), None)
        if hit:  # same成果, two records: one candidate, both ids
            hit["ids"] += cand["ids"]
            hit["sources"] += ["db"]
            if point:
                hit["point"] = point  # db points are pre-distilled
            hit["line"] = hit["line"] or cand["line"]
            hit["date"] = max(hit["date"], cand["date"])
            hit["seq"] = max(hit.get("seq", 0), cand["seq"])
        else:
            cands.append(cand)
    cands.sort(key=lambda c: (c["date"], c.get("seq", 0)), reverse=True)
    return cands


def _load_learning_shared(cands=None):
    """已分享记录. First run seeds every existing成果 as baseline:
    only成果 produced after this feature lands get proactively
    shared, the back catalogue never floods user. A lost/corrupt
    record re-baselines the same way (fail quiet, never spam)."""
    try:
        d = json.loads(LEARNING_SHARED.read_text())
        if isinstance(d, dict) and isinstance(d.get("shared"), list):
            return d
        raise ValueError("bad shape")
    except Exception:
        if LEARNING_SHARED.exists():
            log("learning-shared unreadable; re-baselining")
        cands = _learning_candidates() if cands is None else cands
        d = {"version": 1, "baseline_at": _now().isoformat(),
             "shared": [{"ids": c["ids"], "title": c["title"],
                         "ts": _now().isoformat(), "via": "baseline"}
                        for c in cands]}
        with _FILE_LOCK:
            atomic_write(LEARNING_SHARED,
                         json.dumps(d, ensure_ascii=False, indent=1))
        log(f"learning share baseline seeded: {len(cands)} existing成果")
        return d


def pending_learning_results(now=None):
    """Unshared, still-fresh成果, newest first."""
    now = now or _now()
    cands = _learning_candidates()
    done = {i for r in _load_learning_shared(cands)["shared"]
            for i in r.get("ids", [])}
    # A share that sent but crashed/failed before mark_learning_shared
    # is still in the proactive log: never share the same成果 twice.
    for e in _pro_log_entries():
        mid = str(e.get("material_id") or "")
        if mid.startswith("learning-result:"):
            done.add(mid.split(":", 1)[1])
    out = []
    for c in cands:
        if any(i in done for i in c["ids"]):
            continue
        d = _parse_iso(c["date"] + "T12:00:00+08:00")
        if not d:
            continue
        age = (now - d).total_seconds() / 86400
        if -1 <= age <= RESULT_FRESH_DAYS:
            out.append(c)
    return out


def mark_learning_shared(cand, text, via="learning-channel"):
    with _FILE_LOCK:
        d = _load_learning_shared()
        d["shared"] = (d["shared"] + [{
            "ids": cand.get("ids", []), "title": cand.get("title", ""),
            "ts": _now().isoformat(), "via": via,
            "text": (text or "")[:150]}])[-200:]
        atomic_write(LEARNING_SHARED,
                     json.dumps(d, ensure_ascii=False, indent=1))
    log(f"learning成果 shared: {cand.get('title', '')[:40]}")


def adjust_goal_sub(sub, delta, reason):
    """Feedback moves only the split inside goal's weight."""
    if sub not in GOAL_SUB_DEFAULT or not delta:
        return None
    with _FILE_LOCK:
        d = load_weights()
        d["goal_sub"][sub] = round(max(3.0, min(
            25.0, d["goal_sub"][sub] + _finite(delta, 0))), 2)
        save_weights(d)
    log(f"goal sub {sub} {delta:+.1f} -> {d['goal_sub'][sub]} ({reason})")
    return d["goal_sub"][sub]


def _learning_queue_status():
    """Muse-side state of the three lines, for revisit + snapshot:
    queue-head theme per line, pool active/queued counts, latest
    completion."""
    goals = load_goals()
    learn = [g for g in goals if g.get("source") == "learning"
             and g.get("status") in ("active", "queued")]
    themes = {}
    for g in sorted(learn, key=lambda x: x.get("order", 99)):
        # queue head per line = lowest pos-major rank for that line
        if g.get("line", "") not in themes:
            themes[g.get("line", "")] = re.sub(
                r"^【[^】]+】", "", g.get("text", "")).split("（条目目标")[0]
    active = sum(1 for g in learn if g.get("status") == "active")
    queued = sum(1 for g in learn if g.get("status") == "queued")
    _, completed = _parse_learning_queue()
    done = [l[2:].strip() for l in completed.splitlines()
            if l.strip().startswith("- ")]
    return {"themes": themes, "active": active, "queued": queued,
            "latest_done": done[0][:80] if done else ""}


def sync_learning_context(force=False):
    """学习成果 + 待学习三线状态同步进 shared-context 的标记段，
    ds（system_prompt 读尾部）与 Muse（维护轮读快照）都能自然提。
    只换标记段、其余原样；内容没变不写；10 分钟节流。"""
    global _learning_ctx_last
    if not force and time.time() - _learning_ctx_last < 600:
        return False
    _learning_ctx_last = time.time()
    try:
        sync_learning_goals()
    except Exception:
        pass
    cands = _learning_candidates()
    _load_learning_shared(cands)  # baseline on first run
    latest = "；".join(
        f"{c['date'][5:]} {c['line']}《{c['title'][:60]}》"
        + (f"要点：{c['point'][:70]}" if c["point"] else "")
        for c in cands[:2]) or "暂无"
    q = _learning_queue_status()
    themes = "、".join(f"{k}「{v}」" for k, v in q["themes"].items()) \
        or "待 user 定"
    section = (
        "<!-- learning-results:start -->\n"
        f"- 学习成果（Muse 学的，ds 与 Muse 都可自然提、别念报告；"
        f"已主动分享过的别再主动重复提）：{latest}\n"
        f"- 待学习三线（队首）：{themes}；目标池活跃 {q['active']}、"
        f"排队 {q['queued']}"
        + (f"；最近完成：{q['latest_done']}" if q["latest_done"] else "")
        + "。回访可问一嘴、聊相关话题、或提学到哪/队列状态，别催。\n"
        "<!-- learning-results:end -->")
    try:
        cur = SHARED_CONTEXT_FILE.read_text()
    except Exception:
        cur = ""
    if "<!-- learning-results:start -->" in cur:
        new = re.sub(r"<!-- learning-results:start -->.*?"
                     r"<!-- learning-results:end -->", section, cur,
                     flags=re.S)
    else:
        new = cur.rstrip() + "\n" + section + "\n"
    if new == cur:
        return False
    with _FILE_LOCK:
        atomic_write(SHARED_CONTEXT_FILE, new)
    log("shared-context learning section synced")
    return True



# ------------------------------------------------------------------
# Sync pool (category=sync): status user only wants theme + conclusion.
# Sources tag themselves -- learning results, watched soul/memory/
# profile files, and sync-events.jsonl lines appended by maintenance/
# mechanism work ({"id","topic","conclusion","source"}). Distinct
# changes to the same topic/file all stay pending (user 2026-12-29:
# five different mechanisms added to one file must all be reported);
# only exact duplicates -- or a revision of the same keyed event --
# merge. Delivery (user 2026-12-30): no opportunistic mention after a
# normal reply; only one merged message once the oldest item has
# waited 4h, and never more than one sync send per 4h. Never
# companion quota/silence, but the disturbance ledger delays
# companion proactive 1h after a sync.
# ------------------------------------------------------------------
SYNC_POOL = FRONT / "sync-pool.json"
SYNC_EVENTS = FRONT / "sync-events.jsonl"
SYNC_SNAPSHOTS = FRONT / "sync-watch-snapshots.json"
SYNC_WAIT_HOURS = 4
SYNC_DAILY_CAP = 8
# Watched files keep a text snapshot so a change enqueues the concrete
# diff (what actually changed), not a generic "记了点新东西". The
# clause here is only the fallback when no diff can be extracted.
SYNC_WATCH = {
    "persona": (FRONT / "persona.md", "灵魂/人设", "调了调说话方式"),
    "profile-core": (FRONT / "profile-core.md", "画像核心卡",
                     "对你的了解补了一点"),
    "profile": (FRONT / "profile.md", "完整画像", "对你的了解补了一点"),
    "memory": (FRONT / "memory.jsonl", "情景记忆", "记了点新东西"),
    "atoms": (FRONT / "atoms.jsonl", "原子事实", "记了点新东西"),
    "soul": (HOME / "SOUL.md", "本体灵魂", "我这边小调了一下"),
    "long-memory": (HOME / "MEMORY.md", "长期记忆", "记了点新东西"),
    "user-profile": (HOME / "USER.md", "你的画像", "对你的了解补了一点"),
}
_sync_last_collect = 0


def _sync_default():
    return {"pending": [], "sent": [], "watched": {},
            "last_sent": "", "sent_day": "", "sent_count": 0,
            "retry_due": "", "fail_streak": 0, "composed": {}}


def _load_sync_pool():
    d = _load_json_file(SYNC_POOL, _sync_default())
    out = _sync_default()
    out.update({k: d[k] for k in out if k in d})
    if not isinstance(out["pending"], list):
        out["pending"] = []
    if not isinstance(out["sent"], list):
        out["sent"] = []
    if not isinstance(out["watched"], dict):
        out["watched"] = {}
    if not isinstance(out.get("composed"), dict):
        out["composed"] = {}
    return out


def _save_sync_pool(d):
    # Pending holds distinct unsent changes -- trimming it would
    # silently drop changes user never heard about, so keep room for
    # a busy stretch. Sent must outlast the sync-events recollect
    # window (last 200 lines) or old events would re-enqueue.
    d["pending"] = d["pending"][-60:]
    d["sent"] = d["sent"][-400:]
    atomic_write(SYNC_POOL, json.dumps(d, ensure_ascii=False, indent=1))


def _sync_lock():
    return _flock_file(SYNC_POOL.with_suffix(".lock"))


def enqueue_sync(topic, conclusion, source, key="", learning_ids=None,
                 now=None):
    """Add one sync item. Returns True if pool changed.

    Merge rule (user 2026-12-29): distinct changes to the same
    topic/file each stay pending and all get reported -- the old
    same-topic overwrite kept only the newest conclusion, so five
    different mechanisms added to one file collapsed into one.
    Only duplicates merge: an exact topic+conclusion repeat, a
    conclusion already contained in (or containing) a pending one
    from the same source, or a revision of the same keyed event
    (same event id / learning ids / file digest re-collected with
    updated wording), where the newest wording wins."""
    now = now or _now()
    topic = re.sub(r"\s+", " ", str(topic or "")).strip()[:56]
    conclusion = re.sub(r"\s+", " ", str(conclusion or "")).strip()[:640]
    if not topic:
        return False
    key = str(key or f"{source}:{topic}:{conclusion}")[:160]
    with _sync_lock():
        d = _load_sync_pool()
        if any((x.get("key") == key and
                x.get("conclusion") == conclusion) or
               (x.get("topic") == topic and
                x.get("conclusion") == conclusion)
               for x in d["sent"]):
            return False
        hit = next((x for x in d["pending"] if x.get("key") == key),
                   None)
        if hit:
            if hit.get("conclusion") == conclusion:
                return False
            hit.update({"conclusion": conclusion, "source": source,
                        "updated": now.isoformat()})
            if learning_ids:
                hit["learning_ids"] = learning_ids
        elif any(x.get("topic") == topic and
                 x.get("conclusion") == conclusion
                 for x in d["pending"]):
            return False
        elif conclusion and any(
                x.get("source") == source and
                x.get("topic") == topic and x.get("conclusion") and
                conclusion in x["conclusion"]
                for x in d["pending"]):
            return False  # already covered by a pending change
        else:
            # A pending change fully contained in this one is the
            # same change reported with less detail: supersede it
            # instead of reporting both.
            if conclusion:
                d["pending"] = [
                    x for x in d["pending"]
                    if not (x.get("source") == source and
                            x.get("topic") == topic and
                            x.get("conclusion") and
                            x["conclusion"] in conclusion)]
            item = {"key": key, "topic": topic,
                    "conclusion": conclusion, "source": source,
                    "category": "sync", "created": now.isoformat(),
                    "updated": now.isoformat()}
            if learning_ids:
                item["learning_ids"] = learning_ids
            # Same topic reported recently: hold the new conclusion in
            # the pool until the topic cooldown passes (merged, not lost).
            last_topic = max((x.get("ts", "") for x in d["sent"]
                              if x.get("topic") == topic), default="")
            lt = _parse_iso(last_topic)
            if lt and (now - lt).total_seconds() < SYNC_WAIT_HOURS * 3600:
                from datetime import timedelta
                item["not_before"] = (lt + timedelta(
                    hours=SYNC_WAIT_HOURS)).isoformat()
            d["pending"].append(item)
        _save_sync_pool(d)
    log(f"category=sync enqueued source={source} topic={topic[:40]}")
    return True



_SYNC_GENERIC = {"记了点新东西", "对你的了解补了一点", "调了调说话方式",
                 "我这边小调了一下", "长期记忆已更新", "人设小改已生效",
                 "核心卡已更新"}
# Short object name user recognises + verb, per watched file. Every sync
# line must carry BOTH the object that changed (人设/核心卡/长期记忆…)
# and the concrete content -- content alone ("回一句就停") left user
# unable to tell which file/mechanism moved.
_SYNC_OBJECT = {
    "persona": "人设", "profile-core": "核心卡", "profile": "完整画像",
    "memory": "情景记忆", "atoms": "原子事实", "soul": "本体灵魂",
    "long-memory": "长期记忆", "user-profile": "你的画像",
}
_SYNC_VERB = {
    "persona": "调了", "soul": "调了", "profile-core": "补了",
    "profile": "补了", "user-profile": "补了", "memory": "记了",
    "atoms": "记了", "long-memory": "记了",
}
_SYNC_GENERIC_CLAUSE = {
    "persona": "人设小调了一下", "soul": "本体灵魂小调了一下",
    "profile-core": "核心卡更新了", "profile": "完整画像更新了",
    "user-profile": "你的画像更新了", "memory": "情景记忆多了新条目",
    "atoms": "原子事实多了新条目", "long-memory": "长期记忆更新了",
}
# Vague prefixes older pool entries carry instead of the object name.
_SYNC_VAGUE_PREFIX = ("记下了：", "说话方式调了：", "对你的了解补了：",
                      "我这边调整了：", "更新了：")


def _clean_diff_line(line):
    t = re.sub(r"^[#\-*>\s]+", "", str(line or "")).strip()
    t = t.replace("**", "").replace("`", "")
    # Provenance notes ("（user 2026-12-29 纠正：…）") are audit trail
    # for the file, not news for user -- quoting them verbatim made
    # one sync line a wall of text (2026-12-29 screenshot).
    t = re.sub(r"[（(]user\s*\d{4}-\d{2}-\d{2}[^）)]*[）)]", "", t)
    t = re.sub(r"\s+", " ", t).strip(" 。；，、")
    return t


def _watch_detail(name, old_text, new_text, fallback):
    """Concrete brief of what changed in a watched file: new jsonl
    entries' text/facts, or added markdown lines. Falls back to the
    generic clause only when nothing extractable changed."""
    bits = []
    if name in ("memory", "atoms"):
        old_lines = set((old_text or "").splitlines())
        for line in (new_text or "").splitlines():
            if not line.strip() or line in old_lines:
                continue
            try:
                e = json.loads(line)
            except Exception:
                continue
            if name == "atoms":
                if e.get("text"):
                    bits.append(str(e["text"]))
            else:
                facts = [str(f) for f in e.get("facts") or [] if f]
                bits.extend(facts or
                            ([str(e["summary"])] if e.get("summary")
                             else []))
    else:
        old_lines = {_clean_diff_line(x)
                     for x in (old_text or "").splitlines()}
        for line in (new_text or "").splitlines():
            t = _clean_diff_line(line)
            if len(t) < 6 or t in old_lines or t in bits:
                continue
            if t.startswith(("http", "---", "claim:", "```")):
                continue
            bits.append(t)
    # One edit can add several distinct mechanisms at once; report
    # them all (user 2026-12-29), not just the first two lines. The
    # cap only guards a wholesale rewrite flooding one sync line,
    # and the overflow is stated instead of silently dropped.
    bits = [b[:110].rstrip("，。；") for b in bits if b.strip()]
    if name in ("memory", "atoms") and bits:
        # Memory/atoms sync reports what was learned about user.
        # Bot-operation entries (a test reminder it sent, an
        # investigation it owes, a reply it is waiting on) are
        # internal incident log, not news for user -- reporting them
        # repeats the disturbance that created them (2026-12-29).
        # Persona/mechanism changes still sync via their own files.
        bits = [b for b in bits if not _is_bot_self_material(b)]
        if not bits:
            return ""  # nothing user-facing changed; enqueue nothing
    if len(bits) > 6:
        bits = bits[:6] + [f"另外还有{len(bits) - 6}处更新"]
    if not bits:
        return fallback
    obj = _SYNC_OBJECT.get(name, "这边")
    return f"{obj}里{_SYNC_VERB.get(name, '更新了')}：" + "、".join(bits)


def _load_sync_snapshots():
    d = _load_json_file(SYNC_SNAPSHOTS, {})
    return d if isinstance(d, dict) else {}


def collect_sync_sources(now=None, force=False):
    """Pull every sync source into the pool (throttled 55s). Watched
    files baseline silently on first sight -- no back-catalogue flood."""
    global _sync_last_collect
    if not force and time.time() - _sync_last_collect < 55:
        return
    _sync_last_collect = time.time()
    now = now or _now()
    try:
        for cand in pending_learning_results(now):
            enqueue_sync(cand.get("title", ""),
                         cand.get("point") or "学完了",
                         "learning",
                         key="learning:" + "|".join(cand.get("ids", [])),
                         learning_ids=cand.get("ids", []), now=now)
    except Exception as e:
        log(f"sync collect learning failed: {type(e).__name__}")
    try:
        for e in load_jsonl(SYNC_EVENTS)[-200:]:
            if e.get("category", "sync") != "sync":
                continue
            enqueue_sync(e.get("topic", ""), e.get("conclusion", ""),
                         str(e.get("source") or "mechanism"),
                         key=str(e.get("id") or ""), now=now)
    except Exception as e:
        log(f"sync collect events failed: {type(e).__name__}")
    try:
        import hashlib
        with _sync_lock():
            d = _load_sync_pool()
            watched, changed = dict(d["watched"]), False
            snaps = _load_sync_snapshots()
            snaps_changed = False
            updates = []
            for name, (path, label, conclusion) in SYNC_WATCH.items():
                try:
                    raw = path.read_bytes()
                    digest = hashlib.sha1(raw).hexdigest()
                    text = raw.decode("utf-8", "replace")
                except Exception:
                    continue
                if name not in watched:
                    watched[name] = digest
                    snaps[name] = text
                    changed = snaps_changed = True
                elif watched[name] != digest:
                    detail = _watch_detail(name, snaps.get(name, ""),
                                           text, conclusion)
                    watched[name] = digest
                    snaps[name] = text
                    changed = snaps_changed = True
                    updates.append((name, label, detail, digest))
                elif name not in snaps:
                    # Seed snapshot silently so the next change can
                    # report its concrete diff.
                    snaps[name] = text
                    snaps_changed = True
            if changed:
                d["watched"] = watched
                _save_sync_pool(d)
            if snaps_changed:
                atomic_write(SYNC_SNAPSHOTS,
                             json.dumps(snaps, ensure_ascii=False),
                             mode=0o600)
        for name, label, detail, digest in updates:
            if not detail:
                continue  # only bot-internal entries changed
            enqueue_sync(label, detail, f"watch:{name}",
                         key=f"watch:{name}:{digest[:16]}", now=now)
    except Exception as e:
        log(f"sync collect watched failed: {type(e).__name__}")


def _sync_eligible(now):
    d = _load_sync_pool()
    retry = _parse_iso(d.get("retry_due"))
    if retry and retry > now:
        return d, []
    if d.get("sent_day") == now.strftime("%F") and \
            int(d.get("sent_count", 0)) >= SYNC_DAILY_CAP:
        return d, []
    items = [x for x in d["pending"]
             if not _parse_iso(x.get("not_before")) or
             _parse_iso(x.get("not_before")) <= now]
    items.sort(key=lambda x: x.get("created", ""))
    # One delivery carries up to 8 distinct changes so a burst of
    # same-file edits goes out together as complete sentences;
    # anything beyond stays pending for the next 4h sync round.
    return d, items[:8]


def _sync_part(topic, conclusion):
    """One non-watch item as '主题：结论', minus restatement: when the
    conclusion already carries the topic (or vice versa), say it once."""
    topic = str(topic or "").strip()
    conclusion = str(conclusion or "").strip()
    for sep in ("：", ":"):
        if conclusion.startswith(topic + sep):
            conclusion = conclusion[len(topic) + 1:].strip()
            break
    if not conclusion or conclusion == topic:
        return topic
    if not topic or topic in conclusion:
        return conclusion
    if conclusion in topic:
        return topic
    return f"{topic}：{conclusion}"


def _watch_parse(x):
    """(object, verb, concrete-rest-or-None) for one watched-file item.
    Legacy pool entries carry vague prefixes ("记下了：…") or generic
    clauses with the object only in topic/source -- recover it here so
    old pending items also report object + content."""
    name = str(x.get("source") or "")[6:]
    obj = _SYNC_OBJECT.get(name) or str(x.get("topic") or "这边")
    verb = _SYNC_VERB.get(name, "更新了")
    c = str(x.get("conclusion") or "").strip()
    if not c or c in _SYNC_GENERIC:
        return name, obj, verb, None
    for pre in _SYNC_VAGUE_PREFIX:
        if c.startswith(pre):
            c = c[len(pre):].strip()
            break
    for pre in (f"{obj}里{verb}：", f"{obj}：", f"{x.get('topic')}："):
        if pre and c.startswith(pre):
            c = c[len(pre):].strip()
            break
    return name, obj, verb, (c or None)


def _sync_parts(items):
    """One '对象里动词：具体内容' part per distinct change. Same
    concrete content landing in several objects merges the objects
    ("情景记忆和原子事实里都记了：…") instead of repeating the
    content; generic-only changes still name their objects. Never a
    per-file log list like "长期记忆：长期记忆已更新"."""
    watch = [x for x in items
             if str(x.get("source") or "").startswith("watch:")]
    rest = [x for x in items if x not in watch]
    parts = []
    for x in rest:
        if x.get("source") == "learning":
            topic = f"学了《{x['topic']}》"
            conclusion = str(x.get("conclusion") or "").strip()
            parts.append(topic if not conclusion
                         or conclusion in topic
                         or x["topic"] in conclusion
                         else f"{topic}：{conclusion}")
        else:
            # Mechanism/other events: topic IS the object/mechanism.
            parts.append(_sync_part(x.get("topic"), x.get("conclusion")))
    deduped = []
    for p in parts:
        if p and not any(p == q or p in q for q in deduped):
            deduped = [q for q in deduped if q not in p]
            deduped.append(p)
    parts = deduped
    groups = []          # [rest, [obj...], {verb...}]
    generic_objs = []
    for x in watch:
        name, obj, verb, rest_c = _watch_parse(x)
        if rest_c is None:
            if obj not in generic_objs:
                generic_objs.append(obj)
            continue
        hit = next((g for g in groups if g[0] == rest_c), None)
        if hit:
            if obj not in hit[1]:
                hit[1].append(obj)
            hit[2].add(verb)
        else:
            groups.append([rest_c, [obj], {verb}])
    for rest_c, objs, verbs in groups:
        verb = verbs.pop() if len(verbs) == 1 else "更新了"
        who = "和".join(objs) if len(objs) <= 2 else "、".join(objs)
        both = "都" if len(objs) > 1 else ""
        part = f"{who}里{both}{verb}：{rest_c}"
        if not any(part == p or rest_c in p and
                   all(o in p for o in objs) for p in parts):
            parts.append(part)
    # A generic-only note for an object that also has concrete
    # changes in this batch adds nothing -- the concrete sentences
    # already say that object changed, and how.
    concrete_objs = {o for _, objs, _ in groups for o in objs}
    generic_objs = [o for o in generic_objs if o not in concrete_objs]
    if generic_objs:
        if len(generic_objs) == 1:
            name = next((n for n, o in _SYNC_OBJECT.items()
                         if o == generic_objs[0]), "")
            clause = _SYNC_GENERIC_CLAUSE.get(
                name, f"{generic_objs[0]}更新了")
        else:
            clause = "、".join(generic_objs) + "都更新了"
        if not any(clause in p for p in parts):
            parts.append(clause)
    return parts


def _sync_required_names(items):
    """Object/topic names a composed sync line must retain verbatim;
    ds dropping one falls back to the deterministic wording."""
    names = []
    for x in items:
        if str(x.get("source") or "").startswith("watch:"):
            n = _SYNC_OBJECT.get(str(x.get("source"))[6:])
        else:
            n = str(x.get("topic") or "").strip()
        if n and n not in names:
            names.append(n)
    return names


_SYNC_VERB_FULL = {"调了": "调整", "补了": "补充", "记了": "记录",
                   "更新了": "更新"}


def _sync_sentences(items):
    """Deterministic sync wording as complete sentences. user
    2026-12-29: concise means no filler, NOT compressed sentence
    structure or clipped vocabulary -- "人设里调了：回应一句就停；"
    "核心卡里补了：3号19点…" reads as telegraphic fragments, so
    every part gets a subject, a predicate and its connectives back,
    even on the fallback path ds never touches."""
    out = []
    for part in _sync_parts(items):
        part = part.strip().rstrip("。；，")
        m = re.match(r"^(.+?)里(都)?(调了|补了|记了|更新了)：(.+)$", part)
        if m:
            who, both, verb, rest = m.groups()
            rest = rest.replace("他的", "你的").replace("他刚", "你刚")
            if both:
                out.append(f"我刚刚在{who}里都{_SYNC_VERB_FULL[verb]}了"
                           f"同一条信息，具体的内容是：{rest}。")
            else:
                out.append(f"我刚刚在{who}里{_SYNC_VERB_FULL[verb]}了"
                           f"一处内容，具体的内容是：{rest}。")
            continue
        m = re.match(r"^学了《(.+?)》：(.+)$", part)
        if m:
            out.append(f"我刚刚学完了《{m.group(1)}》这个主题，"
                       f"得到的结论是：{m.group(2)}。")
            continue
        m = re.match(r"^学了《(.+?)》$", part)
        if m:
            out.append(f"我刚刚学完了《{m.group(1)}》这个主题。")
            continue
        m = re.match(r"^(.+?)多了新条目$", part)
        if m:
            out.append(f"我刚刚在{m.group(1)}里记录了新的条目。")
            continue
        m = re.match(r"^(.+?)小调了一下$", part)
        if m:
            out.append(f"我刚刚对{m.group(1)}做了一处小的调整。")
            continue
        m = re.match(r"^(.+?)(?:都)?更新了$", part)
        if m and "：" not in part:
            out.append(f"我刚刚更新了{m.group(1)}里的内容。")
            continue
        if "：" in part:
            topic, conclusion = part.split("：", 1)
            out.append(f"关于「{topic}」，我刚刚完成了一处更新，"
                       f"更新的结果是：{conclusion}。")
            continue
        out.append(part + "。")
    return out


_SYNC_CATEGORY = {
    "persona": "人设与说话方式", "soul": "人设与说话方式",
    "profile-core": "画像", "profile": "画像",
    "user-profile": "画像", "memory": "记忆", "atoms": "记忆",
    "long-memory": "记忆",
}


def _sync_category(x):
    """Natural category a sync item belongs to, for the grouped
    numbered layout user asked for (2026-12-29): category heading,
    then 1. 2. 3. points under it, instead of one wall of text."""
    src = str(x.get("source") or "")
    if src.startswith("watch:"):
        return _SYNC_CATEGORY.get(src[6:], "其他更新")
    if src == "learning":
        return "学习"
    return "机制"


def _condense_rest(rest):
    """Fallback point text: first complete sentence of the raw diff,
    provenance stripped, so the deterministic path never quotes a
    whole persona paragraph back at user."""
    t = re.sub(r"[（(]user\s*\d{4}-\d{2}-\d{2}[^）)]*[）)]", "",
               str(rest or ""))
    t = re.sub(r"\s+", " ", t).strip()
    first = re.split(r"(?<=。)", t)[0].strip() if t else ""
    if len(first) > 90:
        cut = max(first.rfind("，", 0, 90), first.rfind("、", 0, 90))
        first = (first[:cut] if cut > 30 else first[:90]).rstrip("，、")
    return first.rstrip("。") + "。" if first else ""


def _format_sync(items, prefix):
    """Grouped numbered layout: intro line, then per natural
    category a heading and numbered complete-sentence points.
    Duplicate items collapse first (same change twice = one point)."""
    seen, uniq = set(), []
    for x in items:
        k = (x.get("source"), x.get("topic"), x.get("conclusion"))
        if k not in seen:
            seen.add(k)
            uniq.append(x)
    groups, order = {}, []
    for x in uniq:
        cat = _sync_category(x)
        if cat not in groups:
            groups[cat] = []
            order.append(cat)
        for s in _sync_sentences([x]):
            # Condense the quoted raw diff inside the sentence.
            m = re.match(r"^(我刚刚在.+?一处内容，具体的内容是：)(.+)$", s)
            if m:
                s = m.group(1) + _condense_rest(m.group(2))
            if s not in groups[cat]:
                groups[cat].append(s)
    groups = {c: v for c, v in groups.items() if v}
    if not groups:
        return ""
    total = sum(len(v) for v in groups.values())
    intro = ("对了，刚才有几处更新，我分开跟你说。"
             if total > 1 else "对了，刚才有一处更新，我跟你说一下。")
    if prefix and "对了" not in prefix:
        intro = prefix + intro
    lines = [intro]
    for cat in order:
        if cat not in groups:
            continue
        lines.append(f"{cat}：")
        lines.extend(f"{i}. {s}" for i, s in enumerate(groups[cat], 1))
    text = "\n".join(lines)
    if len(text) > 1200:
        cut = text.rfind("。", 0, 1200)
        text = text[:cut + 1] if cut > 0 else text[:1200]
    return text


def _sync_sentence_ok(text, briefs, categories=()):
    """Structural guard for ds-composed sync: grouped numbered
    layout (user 2026-12-29) or deterministic fallback. Requires a
    category heading per category present and numbered points,
    each point one complete sentence; rejects telegraphic
    compression, semicolon stacking and raw-diff walls. No
    shrinkage test versus briefs any more: briefs quote raw file
    lines, and summarising them into one sentence per point is
    exactly the job -- the old ratio forced the wall back in."""
    if not text or len(text) > 900:
        return False
    if text[-1] not in "。！？":
        return False
    if "；" in text or ";" in text:
        return False
    if re.search(r"里(调了|补了|记了|更新了)：", text):
        return False
    if "记了点新东西" in text or "同步一下" in text:
        return False
    if re.search(r"[（(]user\s*\d{4}-\d{2}-\d{2}", text):
        return False  # provenance note quoted verbatim
    lines = [x.strip() for x in text.splitlines() if x.strip()]
    points = [x for x in lines if re.match(r"^\d+[.、]\s*\S", x)]
    if not points:
        return False
    # Numbering restarts per category: each run must start at 1
    # and count up without gaps.
    expect = 1
    for line in lines:
        m = re.match(r"^(\d+)[.、]\s*(.+)$", line)
        if m:
            if int(m.group(1)) != expect:
                return False
            expect += 1
            body = m.group(2)
            if len(body) < 10 or body[-1] not in "。！？":
                return False
            if len(body) > 110:
                return False  # one point, one sentence, not a wall
        elif line.endswith("："):
            expect = 1
    for cat in categories:
        if not any(line == f"{cat}：" for line in lines):
            return False
    return True


def _mark_sync_sent(items, text, via, now):
    with _sync_lock():
        d = _load_sync_pool()
        keys = {x.get("key") for x in items}
        d["pending"] = [x for x in d["pending"]
                        if x.get("key") not in keys]
        for x in items:
            d["sent"].append({"key": x.get("key"), "topic": x.get("topic"),
                              "conclusion": x.get("conclusion"),
                              "source": x.get("source"),
                              "ts": now.isoformat(), "via": via})
        today = now.strftime("%F")
        d["sent_count"] = int(d.get("sent_count", 0)) + 1 \
            if d.get("sent_day") == today else 1
        d["sent_day"] = today
        d["last_sent"] = now.isoformat()
        d["retry_due"] = ""
        d["fail_streak"] = 0
        d["composed"] = {}
        _save_sync_pool(d)
    append_jsonl(PRO_LOG, {"ts": now.isoformat(), "category": "sync",
                           "type": "sync", "via": via,
                           "material_id": "sync:" + ",".join(
                               str(x.get("key")) for x in items)[:180],
                           "text": text[:180], "result": "sent"})
    for x in items:
        if x.get("source") == "learning" and x.get("learning_ids"):
            try:
                mark_learning_shared(
                    {"ids": x["learning_ids"], "title": x["topic"]},
                    text, via="sync-pool")
            except Exception as e:
                log(f"mark learning shared failed: {type(e).__name__}")
    log(f"category=sync sent via={via} items={len(items)}")


def _sync_backoff(now):
    from datetime import timedelta
    with _sync_lock():
        d = _load_sync_pool()
        fails = int(d.get("fail_streak", 0)) + 1
        mins = min(30, 5 * (3 ** (fails - 1)))
        d["fail_streak"] = fails
        d["retry_due"] = (now + timedelta(minutes=mins)).isoformat()
        _save_sync_pool(d)
    log(f"category=sync send failed streak={fails} retry_in={mins}m")



def _sync_item_brief(x):
    src = str(x.get("source") or "")
    if src.startswith("watch:"):
        name, obj, verb, rest = _watch_parse(x)
        return f"{obj}里{verb}：{rest}" if rest else f"{obj}更新了"
    return _sync_part(x.get("topic"), x.get("conclusion"))


def _sync_group_items(items):
    """Semantic grouping before composing (user 2026-12-29): five
    revisions of ONE mechanism should report only the final version,
    while five DIFFERENT mechanisms added to the same file must all
    be reported. Text dedupe cannot tell those apart, so ds judges
    grouping only -- it returns index groups, never wording; code
    picks the latest item of each iteration group as the sole
    representative, so the reported final version is always a real
    pooled item, not model-invented text.

    Conservative by design, because dropping a distinct change is
    worse than one extra sentence:
    - only same-source items can group (different watched objects
      are different information -- the object itself matters);
    - uncertain / partial-overlap / earlier item still carries
      other valid content -> distinct, keep all (prompt rule);
    - any failure or invalid grouping -> keep everything;
    - a generic-only final item never swallows concrete earlier
      ones. Grouping affects wording only: callers still mark ALL
      original items sent, so iterations never re-report later.
    Skipped entirely unless two items share a source, so the common
    learning+persona+core sync pays no extra model call."""
    if len(items) < 2:
        return items
    sources = [str(x.get("source") or "") for x in items]
    if len(set(sources)) == len(sources):
        return items
    try:
        briefs = [_sync_item_brief(x) for x in items]
        lines = "\n".join(
            f"{i}. [{sources[i]}] {briefs[i]}"
            for i in range(len(items)))
        n = len(items)
        prompt = (
            f"下面是后台同步池里待汇报的更新，共 {n} 条，按时间"
            f"从旧到新编号 0 到 {n - 1}。合法编号只有 0 到 "
            f"{n - 1}，不许输出这个范围之外的编号。"
            "你要判断哪些是同一件事的多次迭代、哪些是不同的事，"
            "只做分组判断，不写汇报文字。\n"
            "分组规则：\n"
            "1. 同一机制、同一条规则或同一个事实被反复修改、"
            "推翻、细化或补充定义，后面的版本明确取代或完整"
            "包含了前面的版本，只报最终版就够了，这几条分成"
            "一组，kind 写 iteration。例如回复长度从三十字改到"
            "五十字、又改成不限字数但要简洁、又把简洁定义成"
            "不说废话且句子结构完整、最后定成传递信息要用完整"
            "的句子不能压缩成短词，这是同一条规则一路细化下来"
            "的几个版本，最终版已经包含了前面的原则，全部只分"
            "一组。\n"
            "2. 不同的机制、功能或事实，即使改的是同一个文件，"
            "也要分别汇报，每条单独一组，kind 写 distinct。"
            "例如人设里新增完整句子规则、又新增主动消息分类、"
            "又新增同步合并规则，这是三种不同机制，分三组。\n"
            "3. 同一机制的不同侧面，只要互相独立、最终版没有"
            "完整包含前面的内容、都需要分别知道，就是不同的事，"
            "分别汇报。例如同步池的合并规则和同步的发送时机"
            "互不包含，是两个独立侧面，分两组。\n"
            "4. 较早一条里除了被修改的那部分，还包含其他仍然"
            "成立的内容（例外、条件、独立信息），就不能和后面"
            "合并：较早一条和较新一条都各自单独一组 distinct，"
            "不要把较早一条放进 iteration 组，也不要让同一编号"
            "出现在两个组里。每个编号只能出现一次。\n"
            "5. 例外、条件或独立内容，后面的版本没有明确说它"
            "取消，就不能假设它被取消了。例如先说同步等待四"
            "小时、报警类例外立即发，后说同步等待最终改成两"
            "小时，后一条没说报警例外取消，例外仍然成立，两条"
            "分别汇报。\n"
            "6. 不同机制即使共享同一个时间、次数、参数或关键词，"
            "也不是同一件事，必须分别汇报。例如陪伴主动沉默"
            "半小时后触发，和同步整池每四小时发一次不需要等沉默半小时，"
            "是两个不同机制，只是都提到了半小时，分两组。\n"
            "7. 后一条只是扩大适用范围、增加例外或补充一个"
            "侧面，而没有完整包含前一条时，不是迭代，分别"
            "汇报。例如先说闲聊时回复要简洁，后说传递信息时"
            "要用完整句子，这是范围扩大，两条分别汇报；只有"
            "后一条把前一条的原则完整写进去、单独看就能说明"
            "全部最终状态时，才按第 1 条分一组。\n"
            "8. 后一条用了「还要、另外、补充、同时、再加」这类"
            "追加说法，只是在前一条基础上多加一条要求，没有把"
            "前一条的原有要求重新完整说出来，就不是迭代，分别"
            "汇报。例如先说同步合并同主题，后说同步合并还要保留"
            "不同变更，后一条是追加的新要求，前一条的同主题合并"
            "仍然成立，两条分别汇报。较早一条里用分号或顿号列了"
            "几项要求，后一条只改了其中一项、没提其他项，其他项"
            "仍然成立，两条分别汇报。例如先说回应一句就停、不要"
            "客服腔，后说回应一句就停、别复述他的话，不要客服腔"
            "没有被取消，两条分别汇报。\n"
            "9. 只有当一组里最后一条单独拿出来就能完整说明最终"
            "状态时才能分 iteration 组；最后一条只是增量碎片、"
            "离开前面就说不清的，分别汇报。\n"
            "10. 来源不同的更新不要分到一组，不同对象即使内容"
            "相近也是不同的信息。\n"
            "11. 拿不准就分别汇报。宁可多报一条，也不要把不同"
            "的机制误判成同一件事的迭代而漏报。\n"
            "输出格式：只输出 JSON，不要解释。结构是 "
            '{"groups":[{"items":[编号,...],"kind":"iteration或'
            'distinct","reason":"不超过20字的理由"}]}。'
            "这里的编号是占位说明，不要照抄任何示例编号，"
            f"只能用本次的 0 到 {n - 1}。每个编号必须恰好出现"
            "一次，不许重复、不许遗漏、不许编造。单条一组只能"
            "写 distinct；iteration 组至少包含两条。\n"
            "更新列表：\n" + lines)
        r = deepseek_post(
            {"model": "deepseek-flash",
             "thinking": {"type": "disabled"},
             "messages": [{"role": "user", "content": prompt}],
             "max_tokens": 600, "temperature": 0},
            timeout=10, source="sync-group")
        content = (r.json()["choices"][0]["message"]["content"]
                   or "").strip()
        start, end = content.find("{"), content.rfind("}")
        if start < 0 or end <= start:
            raise ValueError("no json object")
        data = json.loads(content[start:end + 1])
        groups = data.get("groups")
        if not isinstance(groups, list) or not groups:
            raise ValueError("groups missing")
        seen, parsed = [], []
        for g in groups:
            if not isinstance(g, dict):
                raise ValueError("group not object")
            idx = g.get("items")
            if not isinstance(idx, list) or not idx or any(
                    not isinstance(i, int) or isinstance(i, bool)
                    or i < 0 or i >= len(items) for i in idx):
                raise ValueError("group indices invalid")
            if len(set(idx)) != len(idx):
                raise ValueError("group indices duplicated")
            parsed.append((sorted(idx), str(g.get("kind") or ""),
                           str(g.get("reason") or "")[:80]))
            seen.extend(idx)
        if sorted(seen) != list(range(len(items))):
            raise ValueError("indices not covered exactly once")
        reps, dropped = [], []
        for idx, kind, reason in parsed:
            # Deterministic guards over the model judgment: only a
            # same-source iteration group collapses, and a generic
            # final item never swallows concrete earlier changes.
            collapse = (
                kind == "iteration" and len(idx) > 1
                and len({sources[i] for i in idx}) == 1)
            if collapse:
                rep = items[idx[-1]]
                rep_generic = (
                    str(rep.get("conclusion") or "").strip()
                    in _SYNC_GENERIC
                    or (sources[idx[-1]].startswith("watch:")
                        and _watch_parse(rep)[3] is None))
                earlier_concrete = any(
                    str(items[i].get("conclusion") or "").strip()
                    not in _SYNC_GENERIC for i in idx[:-1])
                if rep_generic and earlier_concrete:
                    collapse = False
            if collapse:
                reps.append(items[idx[-1]])
                dropped.extend(idx[:-1])
                log(f"sync group iteration {idx} -> final {idx[-1]}"
                    f" ({reason})")
            else:
                reps.extend(items[i] for i in idx)
        if dropped:
            log(f"sync semantic grouping: {len(items)} items -> "
                f"{len(reps)} reported, iterations dropped {dropped}")
        # Keep chronological order of the representatives.
        order = {id(x): i for i, x in enumerate(items)}
        reps.sort(key=lambda x: order[id(x)])
        return reps
    except Exception as e:
        log(f"sync grouping fallback keep-all: {type(e).__name__}")
        return items


def _compose_sync(items):
    """ds turns pooled sync items (with concrete diffs) into one or
    two short human lines -- brief about what actually changed, no
    fixed template. Any failure falls back to _format_sync, which
    still carries the concrete details. Semantic grouping runs
    first so iterations of one mechanism report only the final
    version while distinct mechanisms all report; callers mark the
    ORIGINAL items sent regardless of grouping."""
    items = _sync_group_items(items)
    fallback = _format_sync(items, "对了，刚才")
    try:
        # Briefs already carry object + content ("人设里调了：…",
        # "核心卡里补了：…", mechanism topic, learning title).
        briefs = _sync_parts(items)
        required = _sync_required_names(items)
        categories = []
        for x in items:
            c = _sync_category(x)
            if c not in categories:
                categories.append(c)
        tagged = []
        for x in items:
            for b in _sync_parts([x]):
                b = re.sub(r"[（(]user\s*\d{4}-\d{2}-\d{2}[^）)]*[）)]",
                           "", b)
                tagged.append(f"[{_sync_category(x)}] {b}")
        budget = min(700, 120 + 90 * max(1, len(tagged)))
        prompt = (
            "你是 ds，user 的微信小弟。刚才后台有几处更新，你跟 user "
            "汇报一下。结构必须分点列清楚，不要写成一大段：先用一句"
            "完整的话开头，比如「对了，刚才有几处更新，我分开跟你说。」"
            "然后按自然分类分组，每类先单独一行写分类名加冒号，分类名"
            "只能用这几个：" + "、".join(categories) +
            "。每类下面用 1. 2. 3. 编号分点，每类编号从 1 重新开始。"
            "每个编号点只写一处更新，用一句完整的话概括它改了什么、"
            "以后会怎么做，主语谓语连接词都要完整，词汇用完整说法，"
            "不要压缩成短词，也不要照抄简报原文。简报是文件原文，"
            "里面有括号里的出处说明和举例，那些不要写进汇报，只概括"
            "最终的规则或事实本身。每点不超过 80 个字。有几条简报就"
            "至少写几个编号点，同一类的不同更新逐点列清，不能只说"
            "最后一处，也不能把不同更新合并成一句泛称。每点里要能"
            "看出改的是哪个对象，对象名原样保留：" + "、".join(required) +
            "。称呼 user 用「你」，简报里的「他」指的是 user。"
            "时间地名机构名用完整说法，比如「3号19点」说成"
            "「周五晚上7点」，「市博」说成「市博物馆」。"
            "不要用分号，不要套话，不要说「记了点新东西」「同步一下」。"
            "全文不超过" + str(budget) + "字，只输出要发的话。\n"
            "格式示例：\n对了，刚才有几处更新，我分开跟你说。\n"
            "人设与说话方式：\n"
            "1. 我调整了人设里关于回应长度的规则，以后回应你的时候"
            "说一句就停下来，不再复述你刚说的话来凑完整。\n"
            "记忆：\n"
            "1. 我在核心卡里记下了你的行程，你 3 号晚上 7 点从"
            "周五晚乘车返程。\n更新内容：\n"
            + "\n".join(f"- {b}" for b in tagged))
        r = deepseek_post(
            {"model": "deepseek-flash",
             "thinking": {"type": "disabled"},
             "messages": [{"role": "user", "content": prompt}],
             "max_tokens": 900, "temperature": 0.7},
            timeout=12, source="sync-compose")
        text = (r.json()["choices"][0]["message"]["content"]
                or "").strip().strip("\"「」")
        text = re.sub(r"^(ds|muse)[:：]\s*", "", text, flags=re.I)
        text = "\n".join(x.strip() for x in text.splitlines()
                         if x.strip())
        if not _sync_sentence_ok(text, briefs, categories):
            log("sync compose not complete sentences, using fallback")
            return fallback
        # Object guard: ds paraphrasing an object away ("刚调了下…")
        # is exactly what user flagged -- deterministic wording instead.
        if any(n not in text for n in required):
            log("sync compose dropped object, using fallback")
            return fallback
        return text
    except Exception as e:
        log(f"sync compose fallback: {type(e).__name__}")
        return fallback


def _in_quiet_or_dnd(dt):
    cfg = load_pet_config()
    if not cfg.get("enabled", True) or cfg.get("dnd", False):
        return True
    cur = dt.hour * 60 + dt.minute
    for rng in cfg.get("quiet_ranges") or []:
        try:
            qs = int(str(rng[0]).split(":")[0]) * 60 + \
                int(str(rng[0]).split(":")[1])
            qe = int(str(rng[1]).split(":")[0]) * 60 + \
                int(str(rng[1]).split(":")[1])
        except Exception:
            continue
        if qs != qe and ((qs <= cur < qe) if qs < qe
                         else (cur >= qs or cur < qe)):
            return True
    return False


def _sync_due(now, pool, items):
    """The only sync trigger (user 2026-12-30): the oldest pooled item
    has waited >=4h, and no sync went out in the last 4h. The second
    condition keeps an over-cap remainder (>8 items) from sending a
    second sync minutes after the first; it waits for the next round.
    Speaking to the bot never makes sync due."""
    if not items:
        return False
    oldest = _parse_iso(items[0].get("created"))
    if not oldest or (now - oldest).total_seconds() < \
            SYNC_WAIT_HOURS * 3600:
        return False
    last_sent = _parse_iso((pool or {}).get("last_sent"))
    if last_sent and (now - last_sent).total_seconds() < \
            SYNC_WAIT_HOURS * 3600:
        return False
    return True


def _ledger_key_status(key):
    """Send-ledger status for a key ('intent'/'sent'/...), '' if
    unknown. Read-only; only used to decide whether a mismatched
    sync key may rotate without risking a duplicate delivery."""
    try:
        led = _load_json_file(
            HOME / "workspace/wechat-bridge/data/send_ledger.json", {})
        return str((led.get(key) or {}).get("status") or "")
    except Exception:
        return ""


def sync_check():
    """Minute tick: collect sources; send one merged sync only when
    _sync_due. Quiet/DND holds it in the pool (task/alarm exempt,
    sync is not)."""
    collect_sync_sources()
    now = _now()
    pool, items = _sync_eligible(now)
    if _in_quiet_or_dnd(now) or not _sync_due(now, pool, items):
        return
    import hashlib
    sig = hashlib.sha1(
        "|".join(str(x.get("key")) for x in items).encode()
    ).hexdigest()[:16]
    base_key = "sync-" + sig
    # Compose ONCE and persist text+key before the first attempt:
    # the send ledger binds a key to its first text, so a retry that
    # recomposes (LLM wording varies) is refused forever with
    # KEY_BINDING_MISMATCH. Retries reuse the stored text verbatim.
    with _sync_lock():
        d = _load_sync_pool()
        comp = d.get("composed") or {}
        if comp.get("sig") != sig or not comp.get("text"):
            comp = {"sig": sig, "key": base_key, "gen": 0,
                    "text": _compose_sync(items)}
            d["composed"] = comp
            _save_sync_pool(d)
    text, key = comp["text"], comp.get("key") or base_key
    try:
        status = _send_proactive_text_status(text, key)
    except Exception:
        status = "fail"
    if status == "mismatch" and _ledger_key_status(key) != "sent":
        # Legacy pool composed before text was persisted: the bound
        # text is unrecoverable and the ledger shows it never went
        # out, so rotate to a fresh key generation once and retry
        # with the stored text. A 'sent' ledger entry never rotates
        # (that would duplicate a delivered sync).
        gen = int(comp.get("gen", 0)) + 1
        key = f"{base_key}-r{gen}"
        with _sync_lock():
            d = _load_sync_pool()
            if (d.get("composed") or {}).get("sig") == sig:
                d["composed"] = {"sig": sig, "key": key, "gen": gen,
                                 "text": text}
                _save_sync_pool(d)
        log(f"category=sync key rotated gen={gen} after mismatch")
        try:
            status = _send_proactive_text_status(text, key)
        except Exception:
            status = "fail"
    if status != "ok":
        _sync_backoff(now)
        return
    _mark_sync_sent(items, text, "merged-4h", now)


def learning_result_check():
    """Back-compat alias: learning results now enter the sync pool."""
    sync_check()


_BOT_ACTOR = re.compile(
    r"(?<![a-z])(ds|deepseek|muse|bot)(?![a-z])|机器人|微信\s*bot|"
    r"大哥|前台|系统", re.I)
_BOT_OPS = re.compile(
    r"发(了|过|出|送)?.{0,8}(提醒|消息|推送)|定点提醒|主动(消息|推送)|"
    r"排查|调度|转交|回复|回了|尚未回复|还没回|未回复|未回应|没回应|"
    r"断连|断线|保活|同步池|人设|核心卡|画像更新|记忆.{0,6}更新|"
    r"等待通知|报警|搜(索|到)|问.{0,12}(还在|忙|没回|未回)|"
    r"测试.{0,8}(提醒|消息|发送|准时|到达|链路|bot|微信)|"
    r"(提醒|消息).{0,6}(准时|到达)", re.I)
# Mechanism-as-subject (no user actor): belongs to the sync channel,
# not companion chat. Not applied to goal material, where the same
# words can be a legitimate learning topic about agents.
_MECHANISM_SUBJECT = re.compile(
    r"^(主动消息|同步池|转交|人设|核心卡|等待通知|报警|保活|"
    r"微信\s*bot|机器人).{0,12}(机制|规则|过滤|合并|分类|待|是否|怎么)")


def _is_bot_self_material(text, strict_mechanism=True):
    """First principle: companion proactive cares about user's life.
    Material whose actor is the bot and whose action is bot
    operations (sending, investigating, replying, mechanisms)
    belongs to task/sync/alarm channels, never companion chat.
    user's own work mentioning 测试/agent/muse stays eligible:
    the subject and the action decide, not keywords."""
    t = str(text or "").strip()
    if not t:
        return True
    if _BOT_ACTOR.search(t) and _BOT_OPS.search(t):
        # user as actor evaluating/working, bot only the object:
        # "user 明天测试 muse 的回复质量" is user's work, keep it.
        if re.match(r"\s*(user|他|你).{0,10}(测试|评测|评估|研究|做|参加|去)",
                    t, re.I) and not re.search(
                        r"(让|叫|喊|等).{0,6}(ds|muse|大哥|bot)", t, re.I):
            return False
        return True
    # Pure delivery-test meta even without naming the bot.
    if re.search(r"测试.{0,8}(提醒|消息|发送|准时|到达|链路)|"
                 r"(提醒|消息).{0,6}能否准时", t):
        return True
    if strict_mechanism and _MECHANISM_SUBJECT.search(t):
        return True
    return False


def _proactive_materials(now):
    """Qualified material per type by importance score (>=10)."""
    mats = {}
    # followup: open topics from episodic memory, deduped
    opens = []
    for e in load_jsonl(MEMORY):
        for o in e.get("open", []):
            if o and not any(_match(o, x) for x in opens):
                opens.append(o)
    best = None
    for o in opens[-12:]:
        if _is_bot_self_material(o):
            continue
        ts = _material_date_score(o, now)
        if ts is None:
            continue
        mid = "open:" + o[:40]
        score = 15 + ts - _repeat_penalty(mid)
        if best is None or score > best[0]:
            best = (score, mid, o)
    if best and best[0] >= 10:
        mats["followup"] = best
    # goal: active pool <=5 by score, same goal at least 1 day apart;
    # learning queue syncs in first (line heads > manual > queue)
    try:
        sync_learning_goals(now)
    except Exception as e:
        log(f"learning goal sync failed: {type(e).__name__}")
    goals = [g for g in load_goals() if g.get("status") == "active"]
    best = None
    for g in goals:
        if _is_bot_self_material(g.get("text", ""),
                                 strict_mechanism=False):
            continue
        last = _parse_iso(g.get("last_mentioned"))
        if last and (now - last).total_seconds() < 86400:
            continue
        days = (now - last).days if last else 7
        ts = _material_date_score(g.get("text", ""), now)
        if ts is None:
            continue
        score = 20 + min(days, 10) * 3 + (ts or 0) \
            + (15 if g.get("kind") == "self" else 0) \
            - _repeat_penalty("goal:" + g["id"]) \
            - (10 if int(g.get("no_progress", 0)) >= 3 else 0)
        if best is None or score > best[0]:
            best = (score, "goal:" + g["id"], g)
    # 目标反馈 = 待学习回访 only. 学习成果走独立通道 D
    # (learning_result_check): 必发、不占随机主动额度。
    if best and best[0] >= 10:
        mats["goal"] = (best[0], "", {"revisit": best})
    # event: recent plan/event atoms, unexpired, not superseded
    best = None
    for a in load_jsonl(FRONT / "atoms.jsonl"):
        if a.get("superseded") or a.get("type") not in ("plan", "event"):
            continue
        # Subject decides, not keywords: user's 智驾测试 stays,
        # bot-operation atoms leave companion material (2026-12-29).
        if _is_bot_self_material(a.get("text", "")):
            continue
        ts0 = _parse_iso(a.get("ts"))
        # ttl in real elapsed time: .days truncation kept a 2-day
        # lunch plan eligible into its third day.
        if not ts0 or (now - ts0).total_seconds() > \
                a.get("ttl_days", 30) * 86400:
            continue
        # A plan whose explicit date has passed is done by default
        # (state migration, not a topic to raise again).
        _d = _explicit_material_date(a.get("text", ""), now)
        if a.get("type") == "plan" and _d and _d < now.date():
            continue
        ts = _material_date_score(a.get("text", ""), now)
        if ts is None:
            continue
        mid = "atom:" + a.get("text", "")[:40]
        # Recency decay: without it a two-day-old plan ties today's
        # plan at the base score and wins by file order.
        age_days = max(0.0, (now - ts0).total_seconds() / 86400)
        score = (20 if a.get("type") == "plan" else 15) + ts \
            - min(15.0, age_days * 5) - _repeat_penalty(mid)
        if best is None or score > best[0]:
            best = (score, mid, a.get("text", ""))
    if best and best[0] >= 10:
        mats["event"] = best
    return mats


def _state_coefficient(now, mats):
    if any(m[0] >= 50 for m in mats.values()):
        coeff = 1.5  # something time-near is pending
    else:
        coeff = 1.0
    try:  # user recently said busy / don't disturb -> back off hard
        from datetime import timedelta
        for line in CHATLOG.read_text().splitlines()[-40:]:
            m = re.match(r"\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\] user: (.*)", line)
            if m and re.search(r"别烦|别打扰|很忙|忙死了|没空", m.group(2)):
                ts = _parse_iso(m.group(1).replace(" ", "T") + ":00+08:00")
                if ts and now - ts < timedelta(hours=24):
                    return 0.2
    except Exception:
        pass
    return coeff


_PRO_PROMPTS = {
    "followup": "回访一件之前聊过、还没聊完的事：{m}。自然问一句进展或感受，别像催办。",
    "goal": "跟进 user 的一个长期目标：{m}。带上次进展（{p}）问新进展，或给一句具体反馈，别空催。",
    "share": "分享你自己的状态或随口搭个话，可以提今天的心情、在做的事，短短的就好。",
    "greeting": "简单打个招呼，可以问在干嘛、忙不忙，别连环问；不确定他的状态就短问一句（如「起了吗」），别揣测着下判断（如「刚起来没多久吧」）。",
    "event": "提一件近期和 user 有关的事：{m}。像朋友惦记着随口提一句，别像系统提醒。",
}


def _reset_unanswered():
    """user spoke: unanswered streak ends and any stale generation-
    failure retry is dropped (it must not bypass the probability
    roll after a fresh conversation + silence). Fresh read-merge so
    a concurrent proactive bookkeeping write is not reverted."""
    try:
        with _FILE_LOCK:
            st = _load_json_file(STATE_FILE, {})
            st["unanswered"] = 0
            st.pop("pro_retry_due", None)
            st["pro_fail_streak"] = 0
            atomic_write(STATE_FILE, json.dumps(st, ensure_ascii=False))
    except Exception:
        pass


def proactive_check():
    """Channel C: random companionship. Silence gate + probability with
    hour/state coefficients, weighted type rotation, dynamic weights."""
    import random
    dt = _now()
    try:  #成果/三线状态进 shared-context (throttled, change-only)
        sync_learning_context()
    except Exception as e:
        log(f"learning context sync failed: {type(e).__name__}")
    try:
        _sweep_ignored_and_decay()
    except Exception:
        pass
    cfg = load_pet_config()
    if not cfg.get("enabled", True) or cfg.get("dnd", False):
        return
    # Disturbance ledger: a sync just went out -> companion waits 1h,
    # so status reporting and companionship never stack into spam.
    _last_sync = _parse_iso(_load_sync_pool().get("last_sent"))
    if _last_sync and (dt - _last_sync).total_seconds() < 3600:
        return
    wdoc = load_weights()
    paused = _parse_iso(wdoc.get("paused_until"))
    if paused and paused > dt:
        return
    def _mins(s):
        h, m = str(s).split(":")
        return int(h) * 60 + int(m)
    cur = dt.hour * 60 + dt.minute
    for rng in cfg.get("quiet_ranges") or []:
        try:
            qs, qe = _mins(rng[0]), _mins(rng[1])
        except Exception:
            continue
        if qs == qe:
            continue
        if (qs <= cur < qe) if qs < qe else (cur >= qs or cur < qe):
            return
    st = _load_json_file(STATE_FILE, {})
    today = dt.strftime("%F")
    if st.get("day") != today:  # keep other keys across day rollover
        st = {**st, "day": today, "sent": 0}
    # Anti-duplicate circuit: a send attempt is stamped BEFORE sending
    # (below), so a crash/restart between send and bookkeeping cannot
    # re-fire within 30 min. Generation failures don't stamp, so the
    # SSL retry path is unaffected.
    _last_attempt = _parse_iso(st.get("last_proactive_attempt"))
    if _last_attempt and (dt - _last_attempt).total_seconds() < 1800:
        return
    cap = cfg.get("daily_cap", 2)
    if (cap is not None and cap >= 0 and st.get("sent", 0) >= cap) \
            or st.get("unanswered", 0) >= cfg.get("max_unanswered", 3):
        return
    try:
        # Silence = time since user last spoke. ds replies, proactive
        # messages and fixed reminders must not reset it, otherwise a
        # reminder at noon pushes companionship out by the full gate.
        lines = [l for l in CHATLOG.read_text().splitlines()
                 if "] user:" in l]
        from datetime import datetime
        from zoneinfo import ZoneInfo
        last = datetime.strptime(lines[-1][1:17], "%Y-%m-%d %H:%M").replace(
            tzinfo=ZoneInfo("Asia/Shanghai"))
        silence_h = (dt - last).total_seconds() / 3600
    except Exception:
        return
    need = max(0.5, cfg.get("silence_base_hours", 3)) \
        + st.get("unanswered", 0) * cfg.get("backoff_hours", 4)
    if silence_h < need:
        return
    # A generation failure (e.g. SSLError) schedules a short-interval
    # retry that bypasses the probability roll once due; failures
    # never count toward sent/unanswered quota.
    retry_due = _parse_iso(st.get("pro_retry_due"))
    if retry_due and retry_due > dt:
        return  # SSL backoff window
    mats = _proactive_materials(dt)
    p = float(cfg.get("base_prob", 0.02)) * _hour_coefficient(dt) \
        * _state_coefficient(dt, mats)
    if not retry_due and random.random() > p:
        return
    # Weighted type pick; types without qualified material sit out,
    # last type is damped so the same kind never fires twice in a row.
    weights = {}
    for t in PRO_TYPES:
        if t in ("followup", "goal", "event") and t not in mats:
            continue
        w = wdoc["weights"][t]
        halved = _parse_iso(wdoc["halved_until"].get(t))
        if halved and halved > dt:
            w *= 0.5
        if st.get("last_proactive_type") == t:
            w *= 0.3
        weights[t] = w
    if not weights:
        return
    total = sum(weights.values())
    pick, acc = random.random() * total, 0
    ptype = next(iter(weights))
    for t, w in weights.items():
        acc += w
        if pick <= acc:
            ptype = t
            break
    material_id, material_text, progress, mat, subtype = "", "", "", None, ""
    if ptype == "goal":
        # 类内分配：按 goal_sub 比例在有素材的子类间抽，顶层权重不变
        options = mats["goal"][2]
        subw = {k: wdoc["goal_sub"][k] for k in options}
        pick, acc = random.random() * sum(subw.values()), 0
        subtype = next(iter(subw))
        for k, w in subw.items():
            acc += w
            if pick <= acc:
                subtype = k
                break
        _, material_id, mat = options[subtype]
        if True:
            material_text = mat.get("text", "")
            progress = mat.get("last_progress") or "还没聊过进展"
            if mat.get("source") == "learning":
                # 待学习回访三形式轮换：问一嘴/聊相关话题/提状态进展
                q = _learning_queue_status()
                cands = _learning_candidates()
                learned = next((c for c in cands
                                if c["line"] == mat.get("line")), None)
                status = (
                    f"目标池活跃 {q['active']}、排队 {q['queued']}"
                    + (f"；{mat.get('line', '')}最近学完《"
                       f"{learned['title'][:50]}》" if learned else "")
                    + (f"；最近完成：{q['latest_done']}"
                       if q["latest_done"] else ""))
                angle = int(mat.get("mentions", 0)) % 3
                instruction = [
                    f"就 user 的待学习事项突然问一嘴：{material_text}。"
                    f"带上次进展（{progress}），问他最近有没有新想法或"
                    "好奇点，像朋友随口聊起，别催进度、别像检查汇报。",
                    f"聊一个和 user 待学习事项相关的话题：{material_text}。"
                    "抛一个具体观点或问题跟他讨论、接他的话往下聊，"
                    "别讲课、别汇报、别直接催进度。",
                    f"提一句 user 待学习事项在 Muse 这边的状态："
                    f"{material_text}；现在的状态是{status}；上次进展"
                    f"（{progress}）。说清学到哪、队列排到哪，顺带问他"
                    "想不想先聊聊或调整顺序，一句就好。",
                ][angle]
            else:
                instruction = _PRO_PROMPTS["goal"].format(
                    m=material_text, p=progress)
    elif ptype in mats:
        _, material_id, mat = mats[ptype]
        material_text = str(mat)
        instruction = _PRO_PROMPTS[ptype].format(m=material_text, p=progress)
    else:
        instruction = _PRO_PROMPTS[ptype].format(m="", p="")
    text = ""
    last_err = None
    for attempt, wait in enumerate((0, 2, 5)):  # SSL/conn retry w/ backoff
        if wait:
            time.sleep(wait)
        try:
            out = deepseek(
                "（系统提示：user 已经一阵子没说话了，你想主动找他说话。"
                + instruction
                + "一到两条短的，每条单独占一行，两个分句别用逗号"
                "挤在一行里，像朋友随口说话，不要催回复。"
                "直接输出这两行。）",
                source="proactive")
            text = "\n".join(_proactive_bubbles(out.get("reply")))
            if text and out.get("action") != "escalate":
                break
            last_err = RuntimeError("empty/escalate proactive reply")
        except Exception as e:
            last_err = e
            if type(e).__name__ not in ("SSLError", "ConnectionError",
                                        "Timeout", "ConnectTimeout",
                                        "ReadTimeout", "ChunkedEncodingError"):
                break  # auth/balance etc: no point retrying inline
    if not text:
        # Failure: no quota consumed; short-interval retrigger with
        # growing SSL backoff (5 -> 15 -> 30 min cap).
        from datetime import timedelta
        # Fresh merge: user may have spoken during generation; do not
        # revert their unanswered reset with our stale snapshot.
        with _FILE_LOCK:
            st = _load_json_file(STATE_FILE, {})
            if st.get("day") != dt.strftime("%F"):
                st = {**st, "day": dt.strftime("%F"), "sent": 0}
            fails = int(st.get("pro_fail_streak", 0)) + 1
            backoff_min = min(30, 5 * (3 ** (fails - 1)))
            st["pro_fail_streak"] = fails
            st["pro_retry_due"] = (dt + timedelta(
                minutes=backoff_min)).isoformat()
            atomic_write(STATE_FILE, json.dumps(st, ensure_ascii=False))
        log(f"proactive failed: {type(last_err).__name__} "
            f"streak={fails} retry_in={backoff_min}m")
        return
    with _FILE_LOCK:  # fresh merge, same reason as success path
        st = _load_json_file(STATE_FILE, {})
        if st.get("day") != dt.strftime("%F"):
            st = {**st, "day": dt.strftime("%F"), "sent": 0}
        st["last_proactive_attempt"] = dt.isoformat()
        atomic_write(STATE_FILE, json.dumps(st, ensure_ascii=False))
    # One bubble per line, like a normal reply; suffixed idempotency
    # keys so bubble 2 is never suppressed as a duplicate of bubble 1.
    bubbles = _proactive_bubbles(text)
    base_key = f"pro-{int(time.time())}"
    sent = 0
    for i, bubble in enumerate(bubbles):
        if i:
            time.sleep(min(2.5, 0.5 + len(bubble) * 0.06))
        try:
            ok = _send_proactive_text(bubble, f"{base_key}-{i + 1}")
        except Exception as e:
            log(f"proactive send failed: {type(e).__name__}")
            ok = False
        if not ok:
            break
        sent += 1
    if not sent:
        return  # send missed is missed; generation already succeeded
    if sent < len(bubbles):
        # Partial delivery still counts as this proactive (below):
        # user saw a bubble, so quota/unanswered bookkeeping must run.
        log(f"proactive partial send {sent}/{len(bubbles)} key={base_key}")
    # Fresh merge onto current state: generation took seconds, user may
    # have replied meanwhile (unanswered reset) or the day rolled.
    # This send counts once against today's cap and is one unanswered
    # until user next speaks -- never old_snapshot+1.
    with _FILE_LOCK:
        st = _load_json_file(STATE_FILE, {})
        if st.get("day") != dt.strftime("%F"):
            st = {**st, "day": dt.strftime("%F"), "sent": 0}
        st.pop("pro_retry_due", None)
        st["pro_fail_streak"] = 0
        st["sent"] = int(st.get("sent", 0)) + 1
        st["unanswered"] = int(st.get("unanswered", 0)) + 1
        st["last_proactive"] = dt.isoformat()
        st["last_proactive_type"] = ptype
        atomic_write(STATE_FILE, json.dumps(st, ensure_ascii=False))
    wdoc = load_weights()
    wdoc["counts"][ptype] = int(wdoc["counts"].get(ptype, 0)) + 1
    save_weights(wdoc)
    append_jsonl(PRO_LOG, {"ts": dt.isoformat(), "category": "companion",
                           "type": ptype,
                           "subtype": subtype,
                           "material_id": material_id, "text": text[:150],
                           "result": "pending"})
    if ptype == "goal" and subtype == "revisit" \
            and material_id.startswith("goal:"):
        goals = load_goals()
        for g in goals:
            if "goal:" + g.get("id", "") == material_id:
                g["last_mentioned"] = dt.isoformat()
                g["mentions"] = int(g.get("mentions", 0)) + 1
                g["no_progress"] = int(g.get("no_progress", 0)) + 1
        save_goals(goals)
    log(f"category=companion proactive sent type={ptype}"
        f"{'/' + subtype if subtype else ''} p={p:.3f}")


def apply_proactive_intent(intent, joined, batch_key=""):
    """user's explicit intent from chat: reminders, goals, weight/frequency
    adjustment. Returns (handled, hint_for_reply_generation)."""
    if not isinstance(intent, dict):
        return False, ""
    kind = intent.get("kind") or "none"
    text = str(intent.get("text") or "").strip()
    if kind == "remind_timed":
        due = str(intent.get("due") or "").strip()
        if intent.get("vague") or not _parse_iso(due):
            return True, ("（系统：user 想让你提醒，但时间模糊没定点。"
                          "自然追问一句具体几点提醒，别自己定时间。）")
        add_reminder("timed", text or joined[:100], due=due)
        return True, (f"（系统：已记下定点提醒 {due}「{text}」，到点会发，"
                      "勿扰也照发。自然确认一句，报清时间和事。）")
    if kind == "remind_conditional":
        add_reminder("conditional", text or joined[:100])
        return True, ("（系统：已记下条件提醒，下次 user 说话时你会带出。"
                      "自然确认一句。）")
    if kind == "goal":
        add_goal(text or joined[:100])
        return True, ("（系统：已把这件事放进目标池，会在主动消息里"
                      "定期跟进。自然确认一句。）")
    if kind == "goal_done":
        with _FILE_LOCK:
            goals = load_goals()
            # Queued (adopted) goals count too -- "别提了" must close
            # them before promotion. Close exactly one (active first):
            # similar learning themes must not all die on one sentence.
            hit = next((g for g in goals if g.get("status") == "active"
                        and _match(g.get("text", ""), text or joined)), None) \
                or next((g for g in goals if g.get("status") == "queued"
                         and _match(g.get("text", ""), text or joined)), None)
            if hit:
                hit["status"] = "done"
                save_goals(goals)
        return True, ("（系统：目标已标记完成/不再跟进。自然确认一句。）"
                      if hit else "（系统：没找到对应目标，自然问一句是哪个。）")
    if kind in ("adjust", "adjust_undo"):
        atype = str(intent.get("adjust_type") or "")
        delta = _finite(intent.get("adjust_delta"), 0)
        audit = {"ts": _now().isoformat(), "kind": kind,
                 "text": (joined or "")[:150], "adjust_type": atype,
                 "delta": delta, "batch_key": str(batch_key)}
        # delta whitelist: reject, never clamp-swallow a wild model value
        if kind == "adjust" and delta not in (5, 10, -5, -10):
            audit["result"] = "rejected_delta"
            append_jsonl(FRONT / "intent-audit.jsonl", audit)
            return True, "（系统：调整幅度没听清，自然问一句是多一点还是少一点。）"
        # idempotency: same type+direction within 10min applies once
        # (covers split batches, context leak, claim retries)
        d = load_weights()
        idem = f"{kind}:{atype}:{1 if delta > 0 else -1 if delta < 0 else 0}"
        now_ts = time.time()
        recent = [x for x in d["last_intents"]
                  if now_ts - _finite(x.get("ts"), 0) < 600]
        if any(x.get("key") == idem for x in recent):
            audit["result"] = "duplicate_skipped"
            append_jsonl(FRONT / "intent-audit.jsonl", audit)
            return True, "（系统：刚才已经记过这个调整了，自然确认一句不用重复。）"
        old_w = d["weights"].get(atype)
        if not INTENT_ADJUST_ENABLED:
            # shadow mode: record what would happen, change nothing
            audit.update({"result": "shadow", "old": old_w,
                          "would": _clamp_weight(atype, old_w + delta)
                          if atype in PRO_TYPES else None})
            append_jsonl(FRONT / "intent-audit.jsonl", audit)
            d["last_intents"] = (recent + [{"key": idem, "ts": now_ts}])[-20:]
            save_weights(d)
            return True, ("（系统：user 想调整主动消息参数，这套机制在 shadow "
                          "核查期、只记录不生效。自然说明一句先记下了、"
                          "核查完开通，别假装已调整。）")
        d["last_intents"] = (recent + [{"key": idem, "ts": now_ts}])[-20:]
        save_weights(d)
        if kind == "adjust_undo":
            entries = load_jsonl(FRONT / "intent-audit.jsonl")
            prev = next((e for e in reversed(entries)
                         if e.get("result") == "applied"
                         and e.get("adjust_type") in PRO_TYPES), None)
            if prev:
                dd = load_weights()
                dd["weights"][prev["adjust_type"]] = _clamp_weight(
                    prev["adjust_type"], _finite(prev.get("old"),
                                                 PRO_INITIAL[prev["adjust_type"]]))
                save_weights(dd)
                audit.update({"result": "applied", "undo_of": prev.get("ts")})
                append_jsonl(FRONT / "intent-audit.jsonl", audit)
                return True, "（系统：已撤销上一次权重调整。自然确认一句。）"
            return True, "（系统：没有可撤销的调整，自然说明一句。）"
        if atype in PRO_TYPES:
            new = adjust_weight(atype, delta, "user intent", manual=True)
            if delta > 0:  # "多发" also lifts pause/halving for that type
                dd = load_weights()
                dd["paused_until"] = ""
                dd["halved_until"].pop(atype, None)
                save_weights(dd)
            audit.update({"result": "applied", "old": old_w, "new": new})
            append_jsonl(FRONT / "intent-audit.jsonl", audit)
            paused_note = ""
            return True, (f"（系统：已调整主动消息「{PRO_LABELS[atype]}」权重 "
                          f"{old_w}→{new}{paused_note}。自然确认一句，报清变化。）")
        if atype == "frequency":
            cfg = load_pet_config()
            raw = _load_json_file(PET_CONFIG, {})
            cap = cfg.get("daily_cap", 5)
            silence = _finite(cfg.get("silence_base_hours"), 0.5)
            if delta > 0:
                if cap is not None and cap >= 0:
                    raw["daily_cap"] = min(10, int(cap) + 2)
                raw["silence_base_hours"] = max(0.5, silence - 0.25)
            else:
                if cap is not None and cap >= 0:
                    raw["daily_cap"] = max(0, int(cap) - 2)
                raw["silence_base_hours"] = min(12, silence + 0.5)
            atomic_write(PET_CONFIG, json.dumps(raw, ensure_ascii=False))
            audit.update({"result": "applied", "old": cap,
                          "new": raw.get("daily_cap", cap)})
            append_jsonl(FRONT / "intent-audit.jsonl", audit)
            cap_note = "每天不限条数不变、只调沉默门槛" if cap is not None and cap < 0 else f"每天上限 {raw.get('daily_cap')} 条"
            return True, (f"（系统：已调整主动频率（{cap_note}、沉默门槛 "
                          f"{raw['silence_base_hours']} 小时）。自然确认一句。）")
    return False, ""


ROUTING_LOG = FRONT / "routing.jsonl"


def log_route(decision, reason, user_text, source="wechat"):
    """Append one routing decision for later misroute review."""
    try:
        from datetime import datetime
        from zoneinfo import ZoneInfo
        ts = datetime.now(ZoneInfo("Asia/Shanghai")).isoformat()
        with ROUTING_LOG.open("a") as f:
            f.write(json.dumps({"ts": ts, "decision": decision,
                                "reason": (reason or "")[:120],
                                "text": (user_text or "")[:100],
                                "source": source}, ensure_ascii=False) + "\n")
    except Exception:
        pass


# user complaining about routing itself: record as a signal for the
# judgment layer to review the criterion in batch, never patch on the spot.
import re as _re
ROUTING_COMPLAINT = _re.compile(
    r"(为啥|为什么|怎么|咋).{0,8}(muse|大哥).{0,6}(回|处理|来|出面)"
    r"|(这也要|这还用|不用|别|不要|没必要).{0,4}转交"
    r"|转交.{0,6}(干嘛|干什么|没必要)"
    r"|你(自己)?回(就)?(行|好|可以)了?"
    r"|这么简单.{0,8}(转交|muse|大哥)", _re.I)


def record_signals(joined):
    """Persona + routing correction signals, recorded before routing so
    they land even when the reply itself gets escalated."""
    kinds = []
    if any(w in joined for w in ("太假", "好假", "冷漠", "客服", "人机", "不像人", "敷衍", "套话")):
        kinds.append("tone")
    if any(w in joined for w in ("没干货", "太空了", "内容太", "回复太长", "回复太短", "答非所问", "没回答", "重复了", "老重复")):
        kinds.append("content")
    if any(w in joined for w in ("记错", "你忘了", "不是说过", "我说过", "记性")):
        kinds.append("memory")
    if any(w in joined for w in ("说错了", "不对吧", "事实", "瞎编", "编的")):
        kinds.append("fact")
    if ROUTING_COMPLAINT.search(joined):
        kinds.append("routing")
    for kind in kinds:
        with (FRONT / "signals.jsonl").open("a") as f:
            f.write(json.dumps({"ts": time.time(), "type": kind,
                                "text": joined[:100]}, ensure_ascii=False) + "\n")
        log(f"{kind} correction signal recorded")
    return kinds


def record_classifier_signal(sig, joined, already=()):
    """Explicit correction must land regardless of route (direct/search/
    escalate): the judgment-layer gate runs unconditionally on it, so it
    cannot depend on the (possibly discarded) pregenerated reply's marker.
    Deduped against keyword signals from the same batch."""
    if not sig or sig.get("kind") in (None, "none") or sig["kind"] in already:
        return False
    with (FRONT / "signals.jsonl").open("a") as f:
        f.write(json.dumps({"ts": time.time(), "type": sig["kind"],
                            "text": (sig.get("text") or joined)[:150],
                            "source": "classifier"}, ensure_ascii=False) + "\n")
    log(f"{sig['kind']} correction signal recorded (classifier)")
    return True


# Deterministic escalation backstops. The route marker is model output and
# models sometimes announce escalation in prose without emitting it
# (2026-12-28 01:19: ds said "我喊大哥 Muse 来处理" with no marker, the
# reply defaulted to direct, and nothing was ever escalated). Intent that
# is explicit in either the user's words or ds's own announcement must not
# depend on marker compliance.
_EXPLICIT_ESCALATE = _re.compile(
    r"(问|喊|叫|找|让|请).{0,6}(你)?(大哥|muse)"
    r"|(转交|交给|交到).{0,4}(大哥|muse)"
    r"|(大哥|muse).{0,4}(来|帮我|处理|回答|看看)", _re.I)
_ESCALATE_VETO = _re.compile(
    r"(别|不用|不要|没必要|为啥|为什么|怎么|咋).{0,8}(喊|问|叫|找|转交).{0,6}(大哥|muse)"
    r"|(这也要|这么简单).{0,8}(转交|大哥|muse)", _re.I)
_ANNOUNCE_ESCALATE = _re.compile(
    r"(喊|叫|问|找|请).{0,6}(大哥|muse).{0,8}(来|处理|帮忙|确认|看看)"
    r"|转交(给)?(大哥|muse)", _re.I)


def explicit_escalation(text):
    """User explicitly designated Muse as executor (capability-boundary
    rule: naming Muse = designated executor), unless they are
    complaining about / vetoing escalation."""
    t = text or ""
    return bool(_EXPLICIT_ESCALATE.search(t)) and not _ESCALATE_VETO.search(t)


def announced_escalation(reply):
    """ds announced escalation in prose; treat as escalation even when
    the route marker is missing."""
    return bool(_ANNOUNCE_ESCALATE.search(reply or ""))

# ds stating it cannot do/see/know something is an escalation, not an
# answer. Capability-scoped on purpose: bare 不能/无法 in chat ("不能这么
# 说") must not escalate, so each alternative names a capability object
# or an unambiguous inability phrase.
_INABILITY = _re.compile(
    r"(我|这边|ds).{0,4}(做不到|处理不了|帮不了|没这个能力|没有这个能力"
    r"|没有.{0,6}(权限|能力|办法)|没法(查|看|打开|处理|操作|访问|读|发|预订|创建|修改|下载|生成)"
    r"|无法(查|看|打开|处理|操作|访问|读|发|预订|创建|修改|下载|生成|确认)"
    r"|不能(查|看|打开|处理|操作|访问|读|发|预订|创建|修改|下载|生成)"
    r"|看不到(图|图片|文件|附件|你的|账号)|看不了(图|图片|文件|附件)"
    r"|查不到你的|查不了你的|接不上(账号|邮箱|日历|系统))", _re.I)


def inability_reply(reply):
    return bool(_INABILITY.search(reply or ""))


CLASSIFIER_PROMPT = """你是微信 bot 的路由分类器，只做分类，不回复用户。
前台 ds 的能力：语言聊天、记忆/人设、常识推理、联网搜索公开信息。
ds 没有：账号私人数据（邮箱/日历/订单/快递/文件系统）、执行动作（发送/预订/创建修改/付款；但给 user 自己设提醒、记目标、调主动消息参数 ds 现在能做，见 intent）、感知图片文件、产出长篇深度成果（PPT/报告/方案/调研/生图）。
后端 Muse 有以上全部能力。
判据只问一个问题：满足最后一条用户消息，是否需要 ds 没有的能力？
- direct：聊天、情绪、观点、记忆、身份关系、日常知识、讨论想法、抱怨 bot 本身、让他记住/记信号。知识类用已有知识答即可的不算实时。
- search：需要公开实时/最新信息（天气、新闻、价格、赛程、发布、公开资料核实），且搜索能满足。子问题合并，query 具体带实体/地点/日期，一次搜准。账号私人数据不是 search。
- escalate：需要账号数据、执行动作、看图/文件、长成果，或用户点名大哥/Muse 处理，或 ds 回不了。能力不确定宁可 escalate/search；聊天意图不确定 direct。
结合上下文理解指代（"这个""刚才那个"）。
另外识别 user 对主动消息/提醒/目标的明确意图 intent（没有就 none），这类一律 route=direct，ds 自己能办，不要 escalate：
- remind_timed：让 bot 在具体时间提醒他某事。due 按当前北京时间算成 ISO（如 2026-12-29T09:00:00+08:00）；只有日期没钟点或时间模糊时 vague=true、due 留空（要追问，不能自己定）。
- remind_conditional：下次说话/下次聊天时提醒他某事。
- goal：长期目标或持续跟进事项，要 bot 定期提醒反馈进展。
- goal_done：某目标完成了或别再提了。
- adjust：想多发/少发某类主动消息或调整频率。adjust_type 取 followup(回访旧事)/goal(目标反馈，待学习回访)/share(分享搭话)/greeting(问候在干嘛)/event(事件提醒)/frequency(整体频率)；adjust_delta 多发 +5、少发 -5、明确说很多/很少才 ±10。
- adjust_undo：撤销刚才的调整/恢复默认权重。
注意：讨论机制、假设（如果让你多发会怎样）、抱怨别家 bot、转述引用，都不是指令，intent=none；只有 user 明确要求你现在调整才算 adjust。
text 填提醒/目标事项本身一句话。
signal：user 明确指出 bot 本身任何层面的问题（语气/内容/记忆/路由/事实/机械假等）时填类别 tone|content|memory|routing|fact|other 并一句话概括，否则 kind=none。抱怨别的事/别家 bot 不是 signal。
只输出 JSON：{"route":"direct|search|escalate","reason":"一句话","query":"search时具体搜索词，否则空","signal":{"kind":"none|tone|content|memory|routing|fact|other","text":""},"intent":{"kind":"none|remind_timed|remind_conditional|goal|goal_done|adjust|adjust_undo","text":"","due":"","vague":false,"adjust_type":"","adjust_delta":0}}"""

_classifier_degraded_streak = 0
_CLASSIFIER_BREAKER_AT = 3


def _classifier_degraded(reason, ms):
    """Consecutive classifier failures must not silently default to
    direct forever (that re-creates the missed-escalation bug class):
    after 3 in a row the breaker trips and routing escalates until a
    classification succeeds again."""
    global _classifier_degraded_streak
    _classifier_degraded_streak += 1
    if _classifier_degraded_streak >= _CLASSIFIER_BREAKER_AT:
        log(f"classifier breaker tripped streak={_classifier_degraded_streak}; escalating")
        return {"route": "escalate",
                "reason": f"classifier breaker x{_classifier_degraded_streak}: {reason}",
                "query": "", "ms": ms, "degraded": True}
    return {"route": "direct", "reason": reason, "query": "",
            "ms": ms, "degraded": True}


def classify_route(user_text):
    """Independent routing classifier; 3s timeout, degrade direct+log,
    escalate once the consecutive-degrade breaker trips."""
    import time as _t
    global _classifier_degraded_streak
    t0=_t.time()
    if not load_key():
        return _classifier_degraded("classifier no key degrade", 0)
    hist=recent_history(6)
    ctx="\n".join(f"{m['role']}: {m['content'][:200]}" for m in hist)
    _budget_note=""
    try:
        _sc=json.loads((FRONT/"search-cache.json").read_text())
        from datetime import datetime as _d, timezone as _tz, timedelta as _td
        if _sc.get("date")==_d.now(_tz(_td(hours=8))).strftime("%Y-%m-%d") and _sc.get("count",0)>=35:
            _budget_note=f"\n今日搜索已用{_sc['count']}/50次：非真正实时必要的问题优先 direct 用已有知识答，search 时子问题合并一次搜准。"
    except Exception:
        pass
    msgs=[{"role":"system","content":CLASSIFIER_PROMPT+_budget_note},
          {"role":"user","content":f"当前北京时间:{_now().isoformat()}\n最近对话:\n{ctx}\n\n最后一条用户消息:\n{user_text[:500]}"}]
    try:
        r=deepseek_post({"model":"deepseek-flash","thinking":{"type":"disabled"},"messages":msgs,
                  "max_tokens":220,"temperature":0},timeout=4,source="classifier")
        content=(r.json()["choices"][0]["message"]["content"] or "").strip()
        a,b=content.find("{"),content.rfind("}")
        d=json.loads(content[a:b+1])
        route=d.get("route") if d.get("route") in ("direct","search","escalate") else "direct"
        intent=d.get("intent") if isinstance(d.get("intent"),dict) else {}
        if intent.get("kind") not in ("remind_timed","remind_conditional","goal","goal_done","adjust","adjust_undo"):
            intent={"kind":"none"}
        if intent.get("kind") in ("remind_timed","remind_conditional","goal","goal_done") and route=="escalate":
            route="direct"  # ds records these itself; adjust keeps route (rest may still need Muse)
        sig=d.get("signal") if isinstance(d.get("signal"),dict) else {}
        if sig.get("kind") not in ("tone","content","memory","routing","fact","other"):
            sig={"kind":"none","text":""}
        _classifier_degraded_streak = 0
        return {"route":route,"reason":str(d.get("reason",""))[:120],
                "query":str(d.get("query",""))[:72],"intent":intent,"signal":sig,
                "ms":int((_t.time()-t0)*1000)}
    except Exception as e:
        log(f"classifier failed degrade: {type(e).__name__}")
        return _classifier_degraded(f"classifier degrade {type(e).__name__}",
                                    int((_t.time()-t0)*1000))


def _commit_markers(markers):
    """Persist parsed reply markers once, deduped: same atom text already
    live in atoms.jsonl is not appended again (distill + remember marker
    otherwise double-record the same fact)."""
    if not markers:
        return
    for cat, text in markers.get("signals", []):
        with (FRONT / "signals.jsonl").open("a") as f:
            f.write(json.dumps({"ts": time.time(), "type": cat, "text": text,
                                "source": "ds-marker"}, ensure_ascii=False) + "\n")
        log(f"{cat} correction signal recorded (marker)")
    for text in markers.get("resolved", []):
        close_open_topics([text]); supersede_atoms([text])
        log("open topic resolved via marker")
    ttl = {"plan": 2, "event": 7, "preference": 60, "habit": 90, "fact": 180}
    live = {a.get("text", "").strip() for a in load_jsonl(FRONT / "atoms.jsonl")}
    for typ, text in markers.get("remember", []):
        if not text or text in live:
            continue
        live.add(text)
        from datetime import datetime
        from zoneinfo import ZoneInfo
        ts = datetime.now(ZoneInfo("Asia/Shanghai")).isoformat()
        with (FRONT / "atoms.jsonl").open("a") as f:
            f.write(json.dumps({"ts": ts, "type": typ, "text": text,
                                "ttl_days": ttl.get(typ, 30)}, ensure_ascii=False) + "\n")
        with (STATE / "memory-events.jsonl").open("a") as f:
            f.write(json.dumps({"ts": ts, "source": "wechat-front", "type": "fact",
                                "content": text, "ref": "remember",
                                "status": "new"}, ensure_ascii=False) + "\n")
        log("active memory saved")


def deepseek(user_text, source="wechat", commit=True):
    if not load_key():
        raise RuntimeError("no deepseek key")
    msgs = [{"role": "system", "content": system_prompt(user_text)}]
    msgs += recent_history()
    msgs.append({"role": "user", "content": user_text})
    r = deepseek_post(
        {"model": "deepseek-flash", "thinking": {"type": "disabled"}, "messages": msgs,
         "max_tokens": 450, "temperature": 0.7},
        timeout=25, source="reply")
    data = r.json()
    usage = data.get("usage") or {}
    if usage:
        log(f"tokens in={usage.get('prompt_tokens')} out={usage.get('completion_tokens')} "
            f"cache_hit={usage.get('prompt_cache_hit_tokens')}")
    content = (data["choices"][0]["message"]["content"] or "").strip()
    if not content:  # DeepSeek occasionally returns empty; retry once
        r = deepseek_post(
            {"model": "deepseek-flash", "thinking": {"type": "disabled"}, "messages": msgs,
             "max_tokens": 450, "temperature": 0.7},
            timeout=25, source="reply-retry")
        content = (r.json()["choices"][0]["message"]["content"] or "").strip()
    if not content:
        raise ValueError("empty content")
    import re
    action = "reply"
    route_reason = ""
    search_query = ""
    m = re.search(r"\[route:(direct|escalate|search)[:：]([^\]]*)\]", content)
    if m:
        action = {"escalate": "escalate", "search": "search"}.get(m.group(1), "reply")
        route_reason = m.group(2).strip()
        if action == "search":
            search_query = route_reason or user_text[:72]
        content = re.sub(r"\[route:(?:direct|escalate|search)[:：][^\]]*\]", "", content).strip()
    if "[escalate]" in content:  # legacy marker, still honored
        action = "escalate"
        route_reason = route_reason or "legacy escalate marker"
        content = content.replace("[escalate]", "").strip()
    if action == "reply" and source == "wechat" \
            and "[联网搜索结果" not in user_text \
            and announced_escalation(content):
        # Prose announced escalation but marker missing: honor the intent
        # deterministically instead of defaulting to direct.
        action = "escalate"
        route_reason = "announced escalation in prose; marker missing, backstop"
    if action == "reply" and source == "wechat" \
            and "[联网搜索结果" not in user_text \
            and inability_reply(content):
        # ds says it cannot do/see/know: that is an escalation, not an answer.
        action = "escalate"
        route_reason = "ds inability reply; backstop escalate"
    if not route_reason:
        route_reason = route_reason or "reply generation (routing decided by classifier)"
    content = content.replace("[reply]", "").strip()
    # Strip identity prefixes the model sometimes copies from chatlog
    # speaker tags (e.g. "[Muse] 真去了啊"); ds never signs bubbles.
    content = re.sub(r"(?m)^\s*\[(?:Muse|ds|user)\]\s*", "", content).strip()
    _c = re.sub(r"^\s*\[(?:Muse|ds|user)[:：]\s*", "", content)
    if _c != content and _c.rstrip().endswith("]"):
        _c = _c.rstrip()[:-1]
    content = _c.strip()
    content = re.sub(r"^\s*(?:Muse|ds)\s*[:：]\s*", "", content).strip()
    # Markers are side effects: a pregenerated reply that routing then
    # discards (search/escalate/regenerate) must not write atoms/signals
    # or close topics. Parse always, commit only for the reply sent.
    markers = {"signals": [], "resolved": [], "remember": []}
    if source != "proactive":
        markers["signals"] = [(c if c in ("tone","content","memory","routing","fact","other") else "other",
                               t.strip()[:150])
                              for c, t in re.findall(r"\[signal:(\w+):([^\]]+)\]", content)]
        markers["resolved"] = [t.strip() for t in re.findall(r"\[resolved:([^\]]+)\]", content)]
        markers["remember"] = [(t, x.strip()) for t, x in
                               re.findall(r"\[remember:(\w+):([^\]]+)\]", content)]
    content = re.sub(r"\[signal:\w+:[^\]]+\]", "", content).strip()
    content = re.sub(r"\[resolved:[^\]]+\]", "", content).strip()
    content = re.sub(r"\[remember:\w+:[^\]]+\]", "", content).strip()
    if commit:
        _commit_markers(markers)
    return {"action": action, "reply": content, "facts": [],
            "route_reason": route_reason, "search_query": search_query,
            "markers": markers}


SEARCH_KEY_FILE = FRONT / "search-key.txt"
SEARCH_URL = "https://qianfan.baidubce.com/v2/ai_search/web_search"

SEARCH_CACHE = FRONT / "search-cache.json"
SEARCH_DAILY_BUDGET = 50  # Baidu free daily gift; beyond is paid

def _norm_q(q):
    return re.sub(r"[\s\W_]+", "", (q or "").lower())

def _q_similar(a, b):
    if not a or not b:
        return False
    if (a in b or b in a) and min(len(a), len(b)) >= 6 \
            and min(len(a), len(b)) / max(len(a), len(b)) >= 0.6:
        return True
    ga = {a[i:i+2] for i in range(len(a) - 1)}
    gb = {b[i:i+2] for i in range(len(b) - 1)}
    return min(len(ga), len(gb)) >= 3 and len(ga & gb) / min(len(ga), len(gb)) >= 0.6

def _search_cache_load(today):
    try:
        d = json.loads(SEARCH_CACHE.read_text())
        if d.get("date") == today:
            return d
    except Exception:
        pass
    return {"date": today, "count": 0, "entries": []}

def _qianfan_search(query):
    """Direct Qianfan call; key read from file, never logged. Returns refs list."""
    key = SEARCH_KEY_FILE.read_text().strip()
    if not key:
        return []
    body = {
        "messages": [{"role": "user", "content": query[:72]}],
        "search_source": "baidu_search_v2",
        "resource_type_filter": [{"type": "web", "top_k": 8}],
    }
    r = egress_post(SEARCH_URL, json=body, timeout=20,
                      headers={"Content-Type": "application/json",
                               "Authorization": f"Bearer {key}"})
    if r.status_code != 200:
        log(f"web search http {r.status_code}")
        return []
    data = r.json()
    refs = data.get("references") if isinstance(data, dict) else None
    return refs or []

def web_search(query):
    """Baidu Qianfan search direct; returns text or None.
    Saving: same-day cache reuse for same/near queries, daily budget cap."""
    import datetime
    today = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).strftime("%Y-%m-%d")
    cache = _search_cache_load(today)
    nq = _norm_q(query)
    for e in cache.get("entries", []):
        if _q_similar(nq, e.get("nq", "")):
            log(f"web search cache hit q={query[:40]}")
            return e.get("text")
    # Every real API attempt counts against the daily budget, including
    # failures and the retry: counting only successes let retries/failures
    # spend past the 50/day free gift uncounted. From 35/day, tighten:
    # no retry on empty/failure (cache reuse above still free).
    def attempt():
        if cache.get("count", 0) >= SEARCH_DAILY_BUDGET:
            log("web search daily budget reached; skip")
            return None
        cache["count"] = cache.get("count", 0) + 1
        try:
            atomic_write(SEARCH_CACHE, json.dumps(cache, ensure_ascii=False))
        except Exception:
            pass
        return _qianfan_search(query)
    try:
        try:
            results = attempt()
        except Exception as e:
            log(f"web search failed: {type(e).__name__}")
            results = []
        if results is None:
            return None
        if not results and cache.get("count", 0) < 35:
            log("web search empty/fail; retry once")
            time.sleep(1)
            results = attempt() or []
        if not results:
            log("web search empty/fail after retry" if cache.get("count", 0) < 35
                else "web search empty/fail; no retry past 35/day")
            return None
        lines = []
        for i, it in enumerate(results[:6], 1):
            lines.append(f"{i}. {it.get('title','')} {it.get('date','')}\n{str(it.get('content',''))[:300]}\n{it.get('url','')}")
        log(f"web search ok q={query[:40]} n={len(results)}")
        text = "\n".join(lines)
        try:
            cache.setdefault("entries", []).append({"nq": nq, "text": text})
            cache["entries"] = cache["entries"][-50:]
            atomic_write(SEARCH_CACHE, json.dumps(cache, ensure_ascii=False))
        except Exception:
            pass
        return text
    except Exception as e:
        log(f"web search failed: {type(e).__name__}")
        return None

def handle_batch(batch, _split=True, _hint=None, _esc_append=False):
    msgs = batch.get("msgs", [])
    if not msgs:
        return
    first = msgs[0]
    to = first["from_user_id"]
    ctx = first.get("context_token", "")
    key = str(first.get("message_id", int(time.time())))

    # Non-text or subscription keywords go to Muse.
    texts = [m.get("text", "") for m in msgs]
    joined = "\n".join(t for t in texts if t).strip()
    if not joined or any(m.get("kind") not in (None, "text") for m in msgs) \
            or joined in ("订阅", "订阅更新", "取消订阅"):
        log_route("escalate", "non-text or subscription keyword: needs perception/backend",
                  joined or "(non-text)")
        _reset_unanswered()  # user spoke, even if it was a photo
        proactive_feedback_on_user_message(joined)
        escalate(batch, ack=None, append_only=_esc_append)
        return

    # No burst merge: unrelated messages must route independently.
    # Messages arriving during processing stay in PENDING as their own
    # batch (classifier/reply already carry recent-history context).

    _kw_signals = record_signals(joined) or []
    _reset_unanswered()
    # Per-message routing for multi-message batches: a search/direct
    # message must not be dragged into escalation by a sibling that
    # needs Muse (and vice versa). ds answers its part first, only
    # the escalate part goes to Muse.
    if _split and len(msgs) > 1 and all(m.get("text") for m in msgs):
        from concurrent.futures import ThreadPoolExecutor as _TPE
        def _route_one(m):
            t = m.get("text", "")
            if m.get("_esc_failed"):
                return ("direct", "", None)
            if explicit_escalation(t):
                return ("escalate", "", None)
            c = classify_route(t)
            record_classifier_signal(c.get("signal"), t, _kw_signals)
            return (c.get("route", "direct"), c.get("query") or t,
                    c.get("intent"))
        with _TPE(max_workers=min(4, len(msgs))) as _ex:
            routes = list(_ex.map(_route_one, msgs))
        ds_msgs = [m for m, r in zip(msgs, routes) if r[0] != "escalate"]
        esc_msgs = [m for m, r in zip(msgs, routes) if r[0] == "escalate"]
        if ds_msgs and esc_msgs:
            log_route("split", f"batch split ds={len(ds_msgs)} esc={len(esc_msgs)}", joined)
            if not any(r[2] and r[2].get("kind") in ("adjust", "adjust_undo")
                       for r in routes):
                proactive_feedback_on_user_message(joined)
            hint_route = "search" if any(r[0] == "search" for r in routes) else "direct"
            hint_queries = [r[1] for r in routes if r[0] == "search"]
            hint_intents = [r[2] for r in routes
                            if r[0] != "escalate" and r[2]
                            and r[2].get("kind") not in (None, "none")]
            handle_batch({"msgs": ds_msgs}, _split=False,
                         _hint=(hint_route, hint_queries, hint_intents))
            escalate({"msgs": esc_msgs},
                     ack="好，我喊大哥 Muse 来处理，稍等。",
                     to=to, ctx=ctx, key=key + "-esc", append_only=_esc_append)
            return
    if explicit_escalation(joined) and not any(
            m.get("_esc_failed") for m in msgs):
        # user named Muse as executor: deterministic escalation, no model
        # call to talk itself out of it.
        log_route("escalate", "user explicitly designated Muse", joined)
        proactive_feedback_on_user_message(joined)
        escalate({"msgs": msgs}, ack="好，我喊大哥 Muse 来处理，稍等。",
                 to=to, ctx=ctx, key=key, append_only=_esc_append,
                 cond=conditional_pending())
        return
    # Classifier + direct-reply pregeneration in parallel: direct uses
    # the pregenerated reply (zero added latency); search/escalate
    # discard it and ack/escalate immediately.
    from concurrent.futures import ThreadPoolExecutor
    esc_failed = any(m.get("_esc_failed") for m in msgs)
    _cond_before = conditional_pending()
    if _hint:
        route, hint_queries = _hint[0], _hint[1]
        cls = {"route": route, "query": hint_queries[0] if hint_queries else joined,
               "queries": hint_queries, "reason": "per-message split hint", "ms": 0,
               "intents": _hint[2] if len(_hint) > 2 else []}
        out, rep_err = None, None
        if route == "direct" and not cls["intents"] and not _cond_before:
            try:
                out = deepseek(joined, commit=False)
            except Exception as e:
                rep_err = e
    else:
        ex = ThreadPoolExecutor(max_workers=2)
        f_cls = ex.submit(classify_route, joined)
        f_rep = ex.submit(deepseek, joined, commit=False)
        cls = f_cls.result()
        route = cls.get("route", "direct")
        if route == "direct":
            try:
                out = f_rep.result()
                rep_err = None
            except Exception as e:
                out, rep_err = None, e
            ex.shutdown(wait=False)
        else:
            # escalate/search discard the pregenerated reply: the ack
            # must go out now, never wait on pregeneration (it can run
            # 25s+). shutdown(wait=False) is the point — a with-block
            # would join the reply thread before acking.
            out, rep_err = None, None
            f_rep.cancel()
            ex.shutdown(wait=False, cancel_futures=True)
    log_route(route, f"classifier {cls.get('ms')}ms: {cls.get('reason','')}", joined)
    if not _hint:  # split path already recorded per-message signals
        record_classifier_signal(cls.get("signal"), joined, _kw_signals)
    # Proactive intent (reminder/goal/adjust) + conditional reminders:
    # apply deterministically, then regenerate the reply with a system
    # hint so the confirmation reflects what actually landed.
    _intents = cls.get("intents") or ([cls.get("intent")]
               if cls.get("intent") and cls["intent"].get("kind") != "none" else [])
    _extra_hints, _cond_ids = [], []
    # explicit adjust intent overrides implicit feedback inference:
    # one sentence must not be punished twice
    if _split and not any(i.get("kind") in ("adjust", "adjust_undo")
                          for i in _intents):
        proactive_feedback_on_user_message(joined)
    for _it in _intents:
        try:
            _handled, _hint_text = apply_proactive_intent(
                _it, joined, batch_key=key)
        except Exception as _e:  # intent failure must never poison the batch
            log(f"apply_proactive_intent failed: {type(_e).__name__}")
            _handled, _hint_text = False, ""
        if _handled:
            _extra_hints.append(_hint_text)
    if _extra_hints and route != "search":
        # escalate keeps its route for the rest of the message; the
        # intent already landed and is audit-logged
        if route == "direct":
            pass
        elif _intents and all(i.get("kind") in ("adjust", "adjust_undo")
                              for i in _intents):
            pass  # ack goes out as usual; shadow/applied is in audit log
        else:
            route = "direct"
    if route in ("direct", "search") and _cond_before:
        _cond_ids = [r["id"] for r in _cond_before]
        _extra_hints.append(
            "（系统：user 之前让你下次说话时提醒他："
            + "；".join(r["text"] for r in _cond_before)
            + "。在回复里自然带出这件事，一次说清。）")
    if _extra_hints and route == "direct":
        try:
            out = deepseek(joined + "\n\n" + "\n".join(_extra_hints), commit=False)
            if out.get("action") in ("escalate", "search"):
                out = {"action": "reply", "reply": out.get("reply") or "记下了。"}
            rep_err = None
        except Exception:
            out = {"action": "reply", "reply": "记下了，我会按你说的办。"}
            rep_err = None
    if route == "escalate" and not esc_failed:
        escalate({"msgs": msgs}, ack="好，我喊大哥 Muse 来处理，稍等。",
                 to=to, ctx=ctx, key=key, append_only=_esc_append,
                 cond=_cond_before)
        return
    if route == "search" and not esc_failed:
        _qs = cls.get("queries") or [cls.get("query") or joined]
        _parts = [web_search(q) for q in _qs]
        results = "\n".join(x for x in _parts if x) or None
        if results:
            try:
                out = deepseek(joined + "\n\n[联网搜索结果，请基于结果综合一次答完所有子问题，简短标注来源，不要再搜索或转交；结果明显缺失才说明缺什么]\n" + results
                               + ("\n\n" + "\n".join(_extra_hints) if _extra_hints else ""), commit=False)
                if out.get("action") in ("search", "escalate"):
                    out = {"action": "reply", "reply": out.get("reply") or "我查到的信息不太全，先把查到的告诉你，细节我喊大哥确认。"}
            except Exception:
                out = {"action": "escalate", "reply": ""}
        else:
            out = {"action": "escalate", "reply": "我查了一下没查到，我喊大哥 Muse 来处理，稍等。"}
    elif out is None:
        # Pregeneration failed on direct route: retry once, then escalate.
        if rep_err is not None and ("auth/balance" in str(rep_err) or "no deepseek key" in str(rep_err)):
            log_route("escalate", f"front model unavailable ({rep_err})", joined)
            escalate({"msgs": msgs}, ack="我这边卡了一下，我喊大哥 Muse 来，稍等。", to=to, ctx=ctx, key=key, append_only=_esc_append)
            return
        try:
            out = deepseek(joined, commit=False)
        except Exception as e:
            log(f"deepseek failed: {type(e).__name__}; escalating")
            log_route("escalate", f"front model unavailable ({type(e).__name__})", joined)
            escalate({"msgs": msgs}, ack="我这边卡了一下，我喊大哥 Muse 来，稍等。", to=to, ctx=ctx, key=key, append_only=_esc_append)
            return
    # Inability/announced backstop on pregenerated direct reply.
    if route == "direct" and out.get("action") == "escalate" and not esc_failed:
        log_route("escalate", f"inability backstop: {out.get('route_reason','')}", joined)
        escalate({"msgs": msgs}, ack="好，我喊大哥 Muse 来处理，稍等。",
                 to=to, ctx=ctx, key=key, append_only=_esc_append)
        return
    if esc_failed and out.get("action") == "escalate":
        out = {"action": "reply",
               "reply": (out.get("reply") or "").strip() or "大哥那边一直没接上，我先自己答你，细节等他回来再确认。"}
    reply = (out.get("reply") or "").strip()
    if out.get("action") in ("escalate", "search"):
        escalate({"msgs": msgs}, ack=reply or "好，我喊大哥 Muse 来处理，稍等。", to=to, ctx=ctx, key=key, append_only=_esc_append, cond=_cond_before if _cond_ids else None)
        return

    if not reply:
        reply = "嗯，我在听。"
    # Human-like rhythm: short lines go out as separate bubbles.
    bubbles = [b.strip() for b in reply.splitlines() if b.strip()]
    if len(bubbles) > 4 or any(len(b) > 60 for b in bubbles):
        bubbles = [reply]
    import random
    time.sleep(random.uniform(0.3, 1.2))  # notice + think, not instant
    for i, bubble in enumerate(bubbles):
        if i:
            time.sleep(min(2.5, 0.5 + len(bubble) * random.uniform(0.04, 0.09)))
        res = ilink("send", to, ctx, "-", "--key", f"{key}-{i + 1}", stdin=bubble)
        if res.returncode != 0:
            # Same idempotency key: a retry can never double-send.
            log(f"send failed rc={res.returncode} err={(res.stderr or '')[:120]}; retry once")
            time.sleep(1)
            res = ilink("send", to, ctx, "-", "--key", f"{key}-{i + 1}", stdin=bubble)
        if res.returncode != 0:
            log(f"send failed after retry rc={res.returncode}; degrading to escalation")
            log_chat("user", joined)  # keep history even if delivery failed
            log_route("escalate", "direct bubble send failed after retry", joined)
            escalate({"msgs": msgs},
                     ack="我这边发送有点问题，我喊大哥 Muse 来处理，稍等。",
                     to=to, ctx=ctx, key=key, append_only=_esc_append)
            return
    _commit_markers(out.get("markers"))
    log_chat("user", joined)
    log_chat("ds", reply)
    if _cond_ids:
        mark_conditional_done(_cond_ids)
    facts = [f for f in (out.get("facts") or []) if isinstance(f, str) and f.strip()][:2]
    if facts:
        with (STATE / "memory-events.jsonl").open("a") as f:
            for fact in facts:
                f.write(json.dumps({
                    "ts": time.strftime("%Y-%m-%dT%H:%M:%S+08:00"),
                    "source": "wechat-front", "type": "fact",
                    "content": fact, "ref": key, "status": "new"},
                    ensure_ascii=False) + "\n")
    _reset_unanswered()
    maybe_summarize()
    maybe_refresh_core()
    log(f"replied key={key} facts={len(facts)}")


def escalate(batch, ack, to=None, ctx=None, key=None, append_only=False,
             cond=None):
    msgs = batch.get("msgs", [])
    if to:
        ack = (ack or "").strip()
        if len(ack) < 4:
            ack = "收到，我喊大哥 Muse 来处理，稍等一下。"
        if cond:
            ack += "\n对了，提醒你：" + "；".join(r["text"] for r in cond)
        res = ilink("send", to, ctx or "", "-", "--key", (key or "esc") + "-ack", stdin=ack)
        log(f"ack send rc={res.returncode}")
        if res.returncode != 0:
            time.sleep(1)
            res = ilink("send", to, ctx or "", "-", "--key", (key or "esc") + "-ack", stdin=ack)
            log(f"ack send retry rc={res.returncode}")
        if res.returncode == 0:
            log_chat("ds", ack)
            if cond:
                mark_conditional_done([r["id"] for r in cond])
    # Put batch back for Muse and stop heartbeating so hook wakes it.
    # Pending may hold newer independent messages: keep them queued
    # alongside (main loop partitions by msg id while waiting), never
    # merge them into this escalated batch's identity.
    esc_ids = [str(m.get("message_id", "")) for m in msgs]
    with queue_lock():
        queued = []
        if PENDING.exists():
            try:
                queued = json.loads(PENDING.read_text()).get("msgs", [])
                if not isinstance(queued, list):
                    raise ValueError("pending shape")
            except Exception:
                # Never overwrite a corrupt queue blind: quarantine
                # verbatim for manual recovery (hook alert path).
                iso = PENDING.with_name(
                    f"{PENDING.name}.corrupt-{int(time.time())}-{os.getpid()}")
                try:
                    PENDING.replace(iso)
                    log(f"pending corrupt at escalate; quarantined {iso.name}")
                except Exception:
                    pass
                queued = []
        rest = [m for m in queued
                if str(m.get("message_id", "")) not in esc_ids]
        atomic_write(PENDING, json.dumps({"msgs": msgs + rest},
                                         ensure_ascii=False), mode=0o600)
    if append_only:
        # Already waiting on Muse: just add to the queue, keep the
        # original ESCALATED clock/identity.
        try:
            esc = load_escalated()  # also repairs a corrupt file in place
            esc.pop("corrupt", None)
            esc["msg_ids"] = list(dict.fromkeys(esc.get("msg_ids", []) + esc_ids))
            atomic_write(ESCALATED, json.dumps(esc), mode=0o600)
        except Exception:
            pass
        log("escalated to Muse (appended to waiting batch)")
        return
    atomic_write(ESCALATED, json.dumps(
        {"ts": int(time.time()), "to": to or "", "ctx": ctx or "",
         "key": key or "esc", "notified": False, "msg_ids": esc_ids}),
        mode=0o600)
    try:
        WARM.unlink()
    except FileNotFoundError:
        pass
    log("escalated to Muse")


def load_escalated():
    """Parse ESCALATED; a corrupt file must still age out. Timing from
    the file mtime (not 'now' on every loop, which waited forever)."""
    try:
        esc = json.loads(ESCALATED.read_text())
        if isinstance(esc, dict):
            return esc
        raise ValueError("escalated not an object")
    except Exception:
        try:
            ts = int(ESCALATED.stat().st_mtime)
        except Exception:
            ts = int(time.time())
        return {"ts": ts, "to": "", "ctx": "", "key": "esc",
                "notices": 0, "msg_ids": [], "corrupt": True}


MAX_CLAIM_ATTEMPTS = 3
DEAD_LETTER = FRONT / "dead-letter"


def dead_letter_claim(claim, batch, error):
    """Isolate a poison batch instead of letting it block the queue
    forever; preserved verbatim for manual replay/inspection."""
    DEAD_LETTER.mkdir(parents=True, exist_ok=True)
    name = f"{time.strftime('%Y%m%d-%H%M%S')}-{os.getpid()}.json"
    payload = batch if isinstance(batch, dict) else {"raw": str(batch)[:4000]}
    payload = {**payload, "_dead_letter": {
        "ts": int(time.time()), "error": str(error)[:300],
        "attempts": payload.get("_front_attempts", MAX_CLAIM_ATTEMPTS)}}
    atomic_write(DEAD_LETTER / name,
                 json.dumps(payload, ensure_ascii=False), mode=0o600)
    claim.unlink(missing_ok=True)
    log(f"poison claim dead-lettered -> dead-letter/{name}: {str(error)[:120]}")
    return DEAD_LETTER / name


def smoke_check():
    """Cheap startup self-check: every routing backstop regex exists
    and behaves on samples. A missing definition (the _INABILITY
    NameError class) must fail loudly at boot, not per-message."""
    assert inability_reply("这个我这边做不到")
    assert inability_reply("我看不到图片")
    assert not inability_reply("不能这么说，我陪你聊")
    assert explicit_escalation("喊大哥 Muse 来处理")
    assert announced_escalation("我喊大哥 Muse 来处理")
    assert load_key() is not None
    assert set(load_weights()["weights"]) == set(PRO_TYPES)
    assert _clamp_weight("greeting", 99) == 25
    assert _clamp_weight("share", 0) == 3
    assert isinstance(load_reminders(), list)
    assert isinstance(load_goals(), list)
    assert set(load_weights()["goal_sub"]) == set(GOAL_SUB_DEFAULT)
    assert sum(GOAL_SUB_DEFAULT.values()) == PRO_INITIAL["goal"]
    assert MSG_CATEGORIES == ("task", "sync", "companion", "alarm")
    assert "我刚刚学完了《x》这个主题，得到的结论是：结论。" in \
        _format_sync([{"topic": "x", "conclusion": "结论",
                       "source": "learning"}], "")
    assert "我刚刚在原子事实里记录了一处内容" in _format_sync(
        [{"topic": "原子事实", "conclusion": "记下了：用户不去市博",
          "source": "watch:atoms"}], "")
    assert _watch_detail(
        "atoms", "", '{"text": "用户中午吃了面"}', "记了点新东西"
    ) == "原子事实里记了：用户中午吃了面"
    assert not _sync_sentence_ok("人设里调了：回应一句就停", ["x"])
    assert not _sync_sentence_ok(
        "我刚刚调整了人设里的一条规则，以后回应你的时候说一句就停下来",
        ["x"])  # no terminal punctuation
    assert _sync_sentence_ok(
        "对了，刚才有一处更新，我跟你说一下。\n人设与说话方式：\n"
        "1. 我调整了人设里的一条规则，以后回应你的时候说一句"
        "就停下来，不再复述你刚说的话来凑完整。",
        ["人设里调了：回应一句就停"], ["人设与说话方式"])
    assert not _sync_sentence_ok(
        "我刚刚调整了人设里的一条规则，以后回应你的时候说一句"
        "就停下来，不再复述你刚说的话来凑完整。",
        ["x"], ["人设与说话方式"])  # no category/numbering
    _sync_sample = _format_sync([
        {"topic": "灵魂/人设", "source": "watch:persona",
         "conclusion": "说话方式调了：回应一句就停，别复述"},
        {"topic": "画像核心卡", "source": "watch:profile-core",
         "conclusion": "对你的了解补了：周五19点乘车返程"},
        {"topic": "长期记忆", "source": "watch:long-memory",
         "conclusion": "长期记忆已更新"}], "对了，刚才")
    assert "人设与说话方式：" in _sync_sample and "1. 我刚刚在人设里调整了一处内容" in _sync_sample
    assert "回应一句就停" in _sync_sample
    assert "我刚刚在核心卡里补充了一处内容" in _sync_sample
    assert "周五19点乘车返程" in _sync_sample
    assert "我刚刚更新了长期记忆里的内容。" in _sync_sample
    assert "；" not in _sync_sample and _sync_sample.endswith("。")
    assert _sync_required_names(
        [{"topic": "灵魂/人设", "source": "watch:persona"}]) == ["人设"]
    # Distinct changes to the same file all survive merging
    # (user 2026-12-29); only exact duplicates collapse.
    _five = [{"topic": "灵魂/人设", "source": "watch:persona",
              "conclusion": f"人设里调了：第{i}种机制的具体规则说明"}
             for i in range(1, 6)]
    _five_text = _format_sync(_five, "对了，刚才")
    assert all(f"第{i}种机制" in _five_text for i in range(1, 6))
    assert _five_text.count("。") == 6  # intro + five points and "；" not in _five_text
    _dup_text = _format_sync(_five[:1] + _five[:1], "")
    assert _dup_text.count("第1种机制") == 1
    # Semantic grouping: no model call for a single item or for
    # all-distinct sources (different objects never collapse).
    assert _sync_group_items(_five[:1]) == _five[:1]
    _distinct_src = [
        {"topic": "灵魂/人设", "source": "watch:persona",
         "conclusion": "人设里调了：回应要用完整句子"},
        {"topic": "画像核心卡", "source": "watch:profile-core",
         "conclusion": "核心卡里补了：3号晚上7点回北京"}]
    assert _sync_group_items(_distinct_src) == _distinct_src
    _detail = _watch_detail(
        "persona", "旧行\n",
        "旧行\n" + "\n".join(f"新增的第{i}种机制规则说明文字"
                             for i in range(1, 6)),
        "调了调说话方式")
    assert all(f"第{i}种机制" in _detail for i in range(1, 6))
    assert isinstance(_learning_candidates(), list)
    # Companion material: subject decides, not keywords.
    assert _is_bot_self_material("ds 说昨天那条定点提醒是自己发的，想测试能否准时到达。")
    assert _is_bot_self_material("昨天 DS 发了提醒")
    assert _is_bot_self_material("muse 排查昨天定点提醒由哪条调度发出，尚未回复。")
    assert _is_bot_self_material("主动消息四分类机制待验证")
    assert not _is_bot_self_material("user 明天要去智驾测试场")
    assert not _is_bot_self_material("user 明天参加 benchmark 测试")
    assert not _is_bot_self_material("user 明天测试 muse 的回复质量")
    assert not _is_bot_self_material("和 ds 聊到摄影，约好周末去拍照")
    assert not _is_bot_self_material(
        "personal agent 主动消息的打扰成本", strict_mechanism=False)
    assert _is_bot_self_material(
        "2026-12-28 22:00 ds 问 user 十点了还在弄啥，user 未回应")
    assert _is_bot_self_material("Muse 确认记忆今天已更新，不用再跑维护")
    assert not _is_bot_self_material(
        "示例三日旅行，周五11点多到达，周日晚7点返程")
    # Past explicit date earns no imminence bonus; future date does.
    _now0 = _now()
    from datetime import timedelta as _td
    _y = (_now0 - _td(days=1)).strftime("%Y-%m-%d")
    _t = (_now0 + _td(days=1)).strftime("%Y-%m-%d")
    # Yesterday earns no bonus: 0, or None once it is >1 day past its
    # 23:59 due time (i.e. in the last minute of today) -- expired.
    assert _material_date_score(f"{_y} ds 发了一条测试定点提醒", _now0) in (0, None)
    assert _material_date_score(f"{_t} 去旅行", _now0) > 0
    # Memory/atoms sync: bot-internal entries enqueue nothing,
    # user-facing facts in the same batch still report.
    assert _watch_detail(
        "atoms", "",
        '{"text": "ds 发了一条测试定点提醒"}\n', "记了点新东西") == ""
    _mixed = _watch_detail(
        "memory", "",
        '{"facts": ["muse 排查定点提醒尚未回复", '
        '"user 周末去旅行"]}\n', "记了点新东西")
    assert "user 周末去旅行" in _mixed and "排查" not in _mixed
    # Sync trigger (user 2026-12-30): no opportunistic mention; only
    # the 4h whole-pool round. Young pool never due, old pool due,
    # and a sync sent <4h ago blocks the next round.
    _old_item = [{"created": (_now0 - _td(hours=5)).isoformat()}]
    _young_item = [{"created": (_now0 - _td(hours=1)).isoformat()}]
    assert not _sync_due(_now0, {"last_sent": ""}, _young_item)
    assert _sync_due(_now0, {"last_sent": ""}, _old_item)
    assert _sync_due(
        _now0,
        {"last_sent": (_now0 - _td(hours=5)).isoformat()}, _old_item)
    assert not _sync_due(
        _now0,
        {"last_sent": (_now0 - _td(hours=1)).isoformat()}, _old_item)
    assert not _sync_due(_now0, {"last_sent": ""}, [])
    assert "deliver_sync_opportunity" not in globals()
    return True


def main():
    # Single instance: systemd and the hook self-heal may race after a
    # VM replacement; the loser exits quietly instead of double-replying.
    import fcntl
    lock = (FRONT / ".front.lock").open("w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("another front instance holds the lock; exiting")
        return
    atomic_write(FRONT / ".front.pid", str(os.getpid()))
    smoke_check()
    log("front started (smoke ok)")
    last_beat = 0
    last_proactive = 0
    last_reminder = 0
    while True:
        try:
            if ESCALATED.exists():
                # Wait until Muse claimed and finished the escalated batch.
                # Warm marker must never block the hook wake while an
                # escalated batch waits — delete it every round (covers
                # restart races where a fresh heartbeat landed first).
                WARM.unlink(missing_ok=True)
                # Newer independent messages must not sit behind the
                # escalation wait: partition pending by escalated ids
                # and handle the rest now (ds part answered, escalate
                # part appended to the waiting queue).
                if PENDING.exists():
                    try:
                        _new = []
                        with queue_lock():
                            _esc0 = load_escalated()
                            _ids = set(_esc0.get("msg_ids", []))
                            _pend = json.loads(
                                PENDING.read_text()).get("msgs", [])
                            _new = [m for m in _pend
                                    if str(m.get("message_id", ""))
                                    not in _ids]
                            if _new and _ids:
                                _keep = [m for m in _pend
                                         if str(m.get("message_id", ""))
                                         in _ids]
                                if _keep:
                                    atomic_write(
                                        PENDING,
                                        json.dumps({"msgs": _keep},
                                                   ensure_ascii=False),
                                        mode=0o600)
                                else:
                                    PENDING.unlink(missing_ok=True)
                            else:
                                _new = []
                        if _new:
                            handle_batch({"msgs": _new}, _esc_append=True)
                            continue
                    except Exception as e:
                        log(f"escalation-wait partition error: {type(e).__name__}")
                if not PENDING.exists() and not PROCESSING.exists():
                    ESCALATED.unlink()
                    log("escalation done, resuming front")
                else:
                    esc = load_escalated()
                    waited = int(time.time()) - int(esc.get("ts", 0))
                    if waited > 300:
                        # Timeout fallback: tell user once instead of silent
                        # waiting, but keep the batch queued for Muse —
                        # front must not steal and re-handle it (that
                        # loops ack -> re-escalate). Reset the clock so
                        # the next fallback is another 5 minutes out.
                        # Count the notice even with no `to` (corrupt
                        # ESCALATED / non-text escalation): otherwise
                        # notices never reach 3 and the wait never ends.
                        esc["notices"] = int(esc.get("notices", 0)) + 1
                        # Exactly-once delivery, not exactly-one attempt:
                        # retry on later timeouts until one send lands,
                        # then never repeat it. Stable key dedupes a
                        # send that landed despite a failure report.
                        if esc.get("to") and not esc.get("wait_notice_sent"):
                            note = "大哥那边还没回，我先记下了，他一回来就处理，你别干等。"
                            res = ilink("send", esc["to"], esc.get("ctx", ""), "-",
                                        "--key", f"{esc.get('key', 'esc')}-wait",
                                        stdin=note)
                            log(f"escalation wait notice rc={res.returncode}")
                            if res.returncode == 0:
                                esc["wait_notice_sent"] = True
                                log_chat("ds", note)
                        esc["ts"] = int(time.time())
                        esc["notified"] = True
                        if int(esc.get("notices", 0)) >= 3:
                            # ~15 min, Muse never claimed: final fallback.
                            # Flag the batch so front answers it itself
                            # instead of re-escalating in a loop.
                            try:
                                with queue_lock():
                                    pend = json.loads(PENDING.read_text())
                                    for m in pend.get("msgs", []):
                                        m["_esc_failed"] = True
                                    atomic_write(
                                        PENDING,
                                        json.dumps(pend, ensure_ascii=False),
                                        mode=0o600)
                            except Exception:
                                pass
                            ESCALATED.unlink(missing_ok=True)
                            log("escalation abandoned after 3 notices; front fallback")
                        else:
                            atomic_write(ESCALATED, json.dumps(esc), mode=0o600)
                            log("escalation timeout round "
                                f"{esc['notices']}; wait notice "
                                f"{'sent' if esc.get('wait_notice_sent') else 'pending retry'}"
                                "; still queued for Muse")
                if time.time() - last_reminder > 60:
                    last_reminder = time.time()
                    try:
                        reminders_check()
                        sync_check()
                    except Exception as e:
                        log(f"reminders_check failed: {type(e).__name__}")
                time.sleep(2)
                continue
            now = time.time()
            if now - last_beat > 10:
                warm_heartbeat()
                last_beat = now
            if now - last_proactive > 60:
                last_proactive = now
                reminders_check()  # timed reminders: DND/quiet exempt
                try:
                    sync_check()  # sync pool: 4h merged, no quota
                except Exception as e:
                    log(f"learning_result_check failed: {type(e).__name__}")
                proactive_check()
                # Dual-trigger distill must fire even if user stops talking
                # or only escalates: check on the minute tick, not only
                # after a direct reply. Cheap: bounded file reads, and
                # failure backoff inside maybe_summarize.
                maybe_summarize()
            claim = FRONT / ".front-processing.json"
            if claim.exists() or PENDING.exists():
                if not claim.exists():
                    try:
                        PENDING.replace(claim)
                    except FileNotFoundError:
                        continue
                # Claim survives until handled: a crash mid-batch is
                # recovered next loop instead of losing the message
                # (send idempotency keys prevent duplicate bubbles).
                try:
                    batch = json.loads(claim.read_text())
                    if not isinstance(batch, dict):
                        raise ValueError("claim not an object")
                except Exception as e:
                    dead_letter_claim(claim, {"raw": read(claim, 4000)},
                                      f"corrupt claim: {type(e).__name__}")
                    continue
                attempts = int(batch.get("_front_attempts", 0)) + 1
                if attempts > MAX_CLAIM_ATTEMPTS:
                    dead_letter_claim(claim, batch,
                                      f"attempts exhausted ({MAX_CLAIM_ATTEMPTS})")
                    continue
                batch["_front_attempts"] = attempts
                atomic_write(claim, json.dumps(batch, ensure_ascii=False),
                             mode=0o600)
                try:
                    handle_batch(batch)
                except Exception as e:
                    # Poison batch: bounded retries, then isolation —
                    # never head-of-line block every later message.
                    log(f"handle_batch failed attempt {attempts}/{MAX_CLAIM_ATTEMPTS}: "
                        f"{type(e).__name__}: {str(e)[:120]}")
                    if attempts >= MAX_CLAIM_ATTEMPTS:
                        dead_letter_claim(claim, batch,
                                          f"{type(e).__name__}: {e}")
                    else:
                        time.sleep(2)
                    continue
                claim.unlink(missing_ok=True)
                last_beat = 0
            else:
                time.sleep(1)
        except Exception as e:
            log(f"loop error: {type(e).__name__}: {e}")
            time.sleep(3)


if __name__ == "__main__":
    if "--smoke" in sys.argv:
        smoke_check()
        print("smoke ok")
    else:
        main()
