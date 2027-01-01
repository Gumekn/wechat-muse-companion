#!/usr/bin/env python3
"""Timed-reminder claim/send protocol shared by front.py and the
independent fallback hook, so exactly one of them sends each reminder.

State machine per reminder:
  pending --claim(lock)--> claimed{claim_token, claimed_by, lease_until}
  claimed --send ok-----> done{sent_at, sent_by}
  claimed --send fail---> pending{attempts+1, next_retry}  (1/5/15 min)
  claimed --lease expiry> pending (reclaimable; sender died mid-send)
  attempts exhausted ----> failed + reminder-alert.json

Anti-duplicate, three layers:
  1. Claim is taken under an exclusive file lock (fcntl) on
     reminders.lock; only the claim holder sends.
  2. Send carries idempotency key remind-<id>; ilink's send ledger
     dedupes a resend after a crash between send and finalize.
  3. Finalize only applies if claim_token still matches, so a stale
     sender cannot overwrite a newer claim's outcome.
"""
import fcntl
import json
import os
import pathlib
import subprocess
import sys
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

HOME = pathlib.Path.home()
FRONT = HOME / "workspace/wechat-bridge/front"
REMINDERS = pathlib.Path(os.environ.get("REMINDERS_FILE", FRONT / "reminders.json"))
LOCK = REMINDERS.with_suffix(".lock")
LEASE_SECS = 180
RETRY_DELAYS_MIN = [1, 5, 15]
LATE_LABEL_MIN = 10


def now():
    return datetime.now(ZoneInfo("Asia/Shanghai"))


def parse_iso(s):
    try:
        d = datetime.fromisoformat(str(s))
        return d if d.tzinfo else d.replace(tzinfo=ZoneInfo("Asia/Shanghai"))
    except Exception:
        return None


def _atomic_write(path, text):
    # fsync file + parent dir: a claimed/done transition lost to a
    # power cut would resurrect the reminder (idempotency key still
    # dedupes the resend, but attempts/lease state would rewind).
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    with open(tmp, "w") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)
    try:
        dfd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass


class _Locked:
    def __enter__(self):
        LOCK.parent.mkdir(parents=True, exist_ok=True)
        self.f = open(LOCK, "a+")
        # Bounded wait: holders only do short read-modify-writes, so
        # >10s means a wedged holder; fail this round (caller retries
        # next tick) instead of hanging front's main loop forever.
        import time as _time
        deadline = _time.time() + 10
        while True:
            try:
                fcntl.flock(self.f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if _time.time() >= deadline:
                    self.f.close()
                    raise TimeoutError("reminders.lock held >10s")
                _time.sleep(0.05)
        return self

    def __exit__(self, *a):
        fcntl.flock(self.f, fcntl.LOCK_UN)
        self.f.close()


def _load():
    # Missing file = no reminders. Corrupt file must NOT read as
    # empty: the next _save would silently wipe every reminder.
    # Quarantine it verbatim + alert, then proceed empty (the
    # quarantined copy is recoverable by hand).
    if not REMINDERS.exists():
        return []
    try:
        d = json.loads(REMINDERS.read_text())
        if not isinstance(d, dict) or not isinstance(
                d.get("reminders"), list):
            raise ValueError("reminders shape")
        return d["reminders"]
    except Exception:
        import time as _time
        iso = REMINDERS.with_name(
            f"{REMINDERS.name}.corrupt-{int(_time.time())}-{os.getpid()}")
        try:
            REMINDERS.replace(iso)
            _atomic_write(FRONT / "reminder-alert.json", json.dumps(
                {"ts": now().isoformat(), "id": "corrupt",
                 "text": f"reminders.json corrupt, quarantined as {iso.name}"},
                ensure_ascii=False))
        except Exception:
            pass
        return []


def _save(items):
    _atomic_write(REMINDERS, json.dumps({"reminders": items},
                                         ensure_ascii=False, indent=1))


def claim_due(sender):
    """Claim all due timed reminders. Returns list of claimed dicts."""
    t = now()
    claimed = []
    with _Locked():
        items = _load()
        changed = False
        for r in items:
            if r.get("kind") != "timed":
                continue
            if r.get("status") == "claimed":
                lease = parse_iso(r.get("lease_until"))
                if lease and lease > t:
                    continue
                r["status"] = "pending"  # lease expired: sender died
                changed = True
            if r.get("status") != "pending":
                continue
            due = parse_iso(r.get("due"))
            if not due or due > t:
                continue
            nxt = parse_iso(r.get("next_retry"))
            if nxt and nxt > t:
                continue
            r["status"] = "claimed"
            r["claim_token"] = uuid.uuid4().hex
            r["claimed_by"] = sender
            r["lease_until"] = (t + timedelta(seconds=LEASE_SECS)).isoformat()
            claimed.append(dict(r))
            changed = True
        if changed:
            _save(items)
    return claimed


def finalize(rid, token, ok, sender):
    t = now()
    with _Locked():
        items = _load()
        for r in items:
            if r.get("id") != rid:
                continue
            if r.get("claim_token") != token:
                return "stale"
            r.pop("claim_token", None)
            r.pop("lease_until", None)
            if ok:
                r["status"] = "done"
                r["sent_at"] = t.isoformat()
                r["sent_by"] = sender
                _save(items)
                return "done"
            r["attempts"] = int(r.get("attempts", 0)) + 1
            if r["attempts"] > len(RETRY_DELAYS_MIN):
                r["status"] = "failed"
                try:
                    _atomic_write(FRONT / "reminder-alert.json", json.dumps(
                        {"ts": t.isoformat(), "id": rid, "text": r.get("text", "")},
                        ensure_ascii=False))
                except Exception:
                    pass
                _save(items)
                return "failed"
            r["status"] = "pending"
            r["next_retry"] = (t + timedelta(
                minutes=RETRY_DELAYS_MIN[r["attempts"] - 1])).isoformat()
            _save(items)
            return "retry"
    return "missing"


def send_text(text, key):
    if os.environ.get("REMINDER_MOCK_SEND"):
        log_path = os.environ.get("REMINDER_MOCK_LOG", "/tmp/reminder-mock.log")
        with open(log_path, "a") as f:
            f.write(json.dumps({"key": key, "text": text}) + "\n")
        return os.environ["REMINDER_MOCK_SEND"] == "ok"
    owner = json.loads((HOME / "workspace/wechat-bridge/data/owner.json")
                       .read_text())["owner_id"]
    env = {**os.environ,
           "PYTHONPATH": str(HOME / "workspace/wechat-bridge/.venv/lib/python3.12/site-packages"),
           "ILINK_DATA_DIR": str(HOME / "workspace/wechat-bridge/data")}
    try:
        res = subprocess.run(
            [sys.executable, str(HOME / "workspace/wechat-bridge/ilink.py"),
             "proactive", owner, "-", "--key", key],
            input=text, text=True, capture_output=True, env=env, timeout=60)
    except Exception:
        return False
    if res.returncode == 0:
        # keep chatlog history consistent with front-sent reminders
        ts = now().strftime("%Y-%m-%d %H:%M")
        subprocess.run(
            [sys.executable, str(HOME / "workspace/wechat-bridge/ilink.py"),
             "append-chatlog"],
            input=f"[{ts}] ds: {text}", text=True,
            capture_output=True, env=env, timeout=30)
    return res.returncode == 0


def run_once(sender):
    """Claim and send all due reminders. Returns list of (id, outcome)."""
    out = []
    for r in claim_due(sender):
        due = parse_iso(r.get("due"))
        late_min = (now() - due).total_seconds() / 60 if due else 0
        text = (f"这条提醒迟到了，提醒你：{r['text']}"
                if late_min > LATE_LABEL_MIN else f"提醒你：{r['text']}")
        ok = send_text(text, f"remind-{r['id']}")
        out.append((r["id"], finalize(r["id"], r["claim_token"], ok, sender),
                    int(late_min)))
    return out


if __name__ == "__main__":
    sender = sys.argv[1] if len(sys.argv) > 1 else "fallback"
    for rid, outcome, late in run_once(sender):
        print(f"REMINDER {outcome} id={rid} late={late}m by={sender}")
