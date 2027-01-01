#!/usr/bin/env bash
# 微信 ds front 唯一保活实现（2026-12-28 审计合并）。
#
# 此前 watch-2 入口与 keeper 各写了一份 front 自愈，判据与兜底不一致：
# watch-2 在 systemctl start 后只等 1 秒就 nohup 抢跑（systemd 的 front
# 还没拿到单实例锁时 nohup 先赢，systemd 实例 exit 0 且 Restart=on-failure
# 不拉起，留下无监管孤儿）；keeper 在 unit 备份缺失时即使 /etc unit 还在
# 也走 nohup；两边都只在 unit 文件缺失时恢复，unit 内容漂移/被 disable/
# 被 mask 都看不见；systemctl 调用无超时，dbus 卡住会堵死 5 秒 hook。
# 现在两条路径都只调本脚本：
#   ilink-front-heal.sh check   只判活，不动任何东西
#   ilink-front-heal.sh heal    对账 unit + 收养孤儿/拉起/兜底（默认）
# 输出恒为一行状态词，退出码：0 健康或有人在服务，1 front down，
# 2 未配置/有意停用，3 自愈锁超时（不再静默跳过，调用方必须落日志）。
#
# 健康判据（三者全中才算）：pid 文件进程活着且 cmdline 是本 front.py、
# systemd unit active、MainPID 与 pid 文件一致。只活着但无监管 = 孤儿，
# 服务在但状态词报 FRONT_ORPHAN*，watch-2 的 down 告警照常计时，不掩盖。
#
# 有意停用：touch $STATE_DIR/front-off（维护 front.py 时用，与
# ilink-daemon-off 对称）；存在时 heal 不拉起、check 报 FRONT_OFF，
# watch-2 不告警。删掉即恢复保活。没有这个开关时 systemctl stop
# 会在 30 秒内被自愈拉回，维护只能和保活打架。
#
# 环境变量（默认即生产值，沙盒测试时覆盖）：
#   ILINK_HOOK_STATE_DIR / ILINK_BRIDGE_DIR / ILINK_FRONT_DIR
#   ILINK_FRONT_UNIT_PATH / ILINK_FRONT_SERVICE / ILINK_SYSTEMCTL
#   ILINK_FRONT_SCRIPT    front 入口（默认 $FRONT_DIR/front.py）
#   FRONT_HEAL_WAIT_SECS  start 后等健康的秒数（默认 10）
#   FRONT_HEAL_LOCK_WAIT  自愈锁等待秒数（默认 20）
#   ILINK_FRONT_NOHUP_THROTTLE_SEC  nohup 兜底间隔（默认 120，两路共享）
set -uo pipefail
umask 077

STATE_DIR=${ILINK_HOOK_STATE_DIR:-${ILINK_HOOK_STATE:-$HOME/hooks/state}}
BRIDGE=${ILINK_BRIDGE_DIR:-$HOME/workspace/wechat-bridge}
FRONT_DIR=${ILINK_FRONT_DIR:-"$BRIDGE/front"}
FRONT_SCRIPT=${ILINK_FRONT_SCRIPT:-"$FRONT_DIR/front.py"}
UNIT=${ILINK_FRONT_UNIT_PATH:-/etc/systemd/system/wechat-front.service}
SERVICE=${ILINK_FRONT_SERVICE:-wechat-front}
SRC="$FRONT_DIR/wechat-front.service"
SYSTEMCTL=${ILINK_SYSTEMCTL:-systemctl}
WAIT_SECS=${FRONT_HEAL_WAIT_SECS:-10}
LOCK_WAIT=${FRONT_HEAL_LOCK_WAIT:-20}
NOHUP_THROTTLE=${ILINK_FRONT_NOHUP_THROTTLE_SEC:-120}
# systemd start 刚失败过时，孤儿正在服务就别杀它再试（杀了又 start
# 失败、nohup 还被节流挡住 = 自制断服）。失败后 300 秒内只报孤儿，
# 过了再重试收养一次，抖动上限从每 30 秒一次降到每 5 分钟一次。
ADOPT_COOLDOWN=${FRONT_HEAL_ADOPT_COOLDOWN:-300}
MODE=${1:-heal}
NOW=$(date +%s)
mkdir -p "$STATE_DIR"
NOTE=""

have_systemctl() { command -v "$SYSTEMCTL" >/dev/null 2>&1; }
# 所有 systemctl 调用带超时：dbus/systemd 卡住时宁可本轮失败告警，
# 不能无限堵住 5 秒一轮的 hook（消息轮询在它后面）。
# 9>&- : 自愈锁 fd 绝不能被子进程继承。nohup 兜底的 front 若继承了
# 它, 孤儿活多久锁就 held 多久, 后续所有 heal 全部锁超时、永远收养不了
# (沙盒实测抓到; 旧 keeper/watch-2 的 nohup 同样继承各自的锁 fd)。
sctl() { timeout 15 "$SYSTEMCTL" "$@" 2>/dev/null 9>&-; }

pid_alive_front() { # $1=pid -> cmdline 确为本 front.py 才算活（防 pid 复用）
  local pid=$1 cmd
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  kill -0 "$pid" 2>/dev/null || return 1
  cmd=$(tr '\0' ' ' 2>/dev/null < "/proc/$pid/cmdline") || return 1
  case "$cmd" in *"$FRONT_SCRIPT"*) return 0 ;; *) return 1 ;; esac
}
front_pid() { cat "$FRONT_DIR/.front.pid" 2>/dev/null || echo ""; }
main_pid() { sctl show "$SERVICE" -p MainPID --value || echo 0; }
is_active() { have_systemctl && timeout 5 "$SYSTEMCTL" is-active -q "$SERVICE" 2>/dev/null 9>&-; }

healthy() {
  local pid
  pid=$(front_pid)
  pid_alive_front "$pid" || return 1
  have_systemctl || return 0          # 无 systemd 环境：活着即健康（孤儿模式）
  [ -f "$UNIT" ] || return 1          # unit 丢了但进程还在 = 无监管，不算健康
  is_active || return 1
  [ "$pid" = "$(main_pid)" ]
}

if [ "$MODE" = "check" ]; then
  if [ -f "$STATE_DIR/front-off" ]; then echo "FRONT_OFF"; exit 2; fi
  if [ ! -f "$FRONT_DIR/.env" ]; then echo "FRONT_NO_ENV"; exit 2; fi
  if healthy; then echo "FRONT_OK"; exit 0; fi
  if pid_alive_front "$(front_pid)"; then echo "FRONT_ORPHAN"; exit 1; fi
  echo "FRONT_DOWN"; exit 1
fi

# --- heal -------------------------------------------------------------------
exec 9>"$STATE_DIR/.front-heal.lock"
if ! flock -w "$LOCK_WAIT" 9; then
  echo "FRONT_HEAL_LOCK_TIMEOUT waited=${LOCK_WAIT}s"
  exit 3
fi
if [ -f "$STATE_DIR/front-off" ]; then echo "FRONT_OFF"; exit 2; fi
if [ ! -f "$FRONT_DIR/.env" ]; then echo "FRONT_NO_ENV"; exit 2; fi

# unit 对账：缺失、内容漂移（旧版 Restart 策略等）、被 disable/mask
# 都在这一处修，不再只认"文件不见了"。cp 走同目录 tmp+mv 原子落地。
reconcile_unit() {
  have_systemctl || return 0
  if [ -f "$SRC" ] && { [ ! -f "$UNIT" ] || ! cmp -s "$SRC" "$UNIT"; }; then
    if cp "$SRC" "$UNIT.tmp.$$" 2>/dev/null && mv "$UNIT.tmp.$$" "$UNIT" 2>/dev/null; then
      sctl daemon-reload || true
      NOTE="${NOTE} unit-restored"
    else
      rm -f "$UNIT.tmp.$$" 2>/dev/null
      NOTE="${NOTE} unit-restore-failed"
    fi
  fi
  if [ -f "$UNIT" ]; then
    local st
    st=$(sctl is-enabled "$SERVICE" || true)
    case "$st" in
      masked) sctl unmask "$SERVICE" || true
              NOTE="${NOTE} unit-unmasked" ;;
      enabled|enabled-runtime|static|indirect|generated|transient) ;;
      *)      NOTE="${NOTE} unit-enabled" ;;
    esac
    # enable 幂等且补齐当前 WantedBy 的 wants 链接: unit 内容刚对账过
    # (如 WantedBy 变更)时 is-enabled 仍报 enabled(旧链接还在), 只看
    # 状态会漏掉新链接, 下次开机不拉起。每次 heal 都 enable 一次。
    sctl enable "$SERVICE" >/dev/null || true
  fi
}

wait_healthy() { # $1=秒数上限；轮询等 pid 文件与 MainPID 对齐，不抢跑
  local deadline=$(( $(date +%s) + $1 ))
  while :; do
    healthy && return 0
    [ "$(date +%s)" -ge "$deadline" ] && return 1
    sleep 0.5
  done
}

kill_orphan() { # 收养前停掉孤儿；kill 前复核身份，防 pid 复用误杀
  local pid=$1 i
  pid_alive_front "$pid" || return 0
  [ "$(front_pid)" = "$pid" ] || return 0
  kill "$pid" 2>/dev/null || true
  for i in 1 2 3 4 5; do pid_alive_front "$pid" || return 0; sleep 1; done
  pid_alive_front "$pid" && kill -9 "$pid" 2>/dev/null
  for i in 1 2; do pid_alive_front "$pid" || return 0; sleep 1; done
  return 0
}

nohup_front() { # 最后兜底：共享节流戳，setsid 脱离 hook 进程组防被连带杀
  local stamp="$FRONT_DIR/.front-nohup-last" last=0
  last=$(cat "$stamp" 2>/dev/null || echo 0)
  case "$last" in ''|*[!0-9]*) last=0 ;; esac
  if [ $((NOW - last)) -lt "$NOHUP_THROTTLE" ]; then
    echo "FRONT_DOWN nohup-throttled${NOTE}"; return 1
  fi
  printf '%s\n' "$NOW" > "$stamp" 2>/dev/null || true
  PYTHONPATH="$BRIDGE/.venv/lib/python3.12/site-packages${PYTHONPATH:+:$PYTHONPATH}" \
  ILINK_DATA_DIR="$BRIDGE/data" ILINK_HOOK_STATE_DIR="$STATE_DIR" \
    setsid nohup python3 "$FRONT_SCRIPT" >> "$FRONT_DIR/front.log" 2>&1 < /dev/null 9>&- &
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    pid_alive_front "$(front_pid)" && { echo "FRONT_ORPHAN_STARTED via=nohup${NOTE}"; return 0; }
    sleep 0.5
  done
  echo "FRONT_DOWN nohup-died${NOTE}"; return 1
}

reconcile_unit
if healthy; then
  if [ -n "$NOTE" ]; then echo "FRONT_HEALED${NOTE}"; else echo "FRONT_OK"; fi
  exit 0
fi

# 无 systemd、或 unit 与备份都没了：systemd 路径不存在，只能孤儿模式。
if ! have_systemctl || { [ ! -f "$UNIT" ] && [ ! -f "$SRC" ]; }; then
  if pid_alive_front "$(front_pid)"; then echo "FRONT_ORPHAN no-systemd-path${NOTE}"; exit 0; fi
  nohup_front; exit $?
fi

FAIL_STAMP="$STATE_DIR/.front-systemd-fail-last"
attempt=0
while [ "$attempt" -lt 2 ]; do
  attempt=$((attempt + 1))
  if is_active; then
    # active 但不健康：多半 pid 文件陈旧（MainPID 是真 front）或
    # MainPID 不是 front。先等几秒对齐（刚 start 时 pid 文件稍晚），
    # 再按 MainPID 身份处置，绝不按陈旧 pid 文件乱杀。
    wait_healthy 3 && { echo "FRONT_HEALED${NOTE} waited"; exit 0; }
    mp=$(main_pid)
    if pid_alive_front "$mp"; then
      printf '%s' "$mp" > "$FRONT_DIR/.front.pid.tmp.$$" \
        && mv "$FRONT_DIR/.front.pid.tmp.$$" "$FRONT_DIR/.front.pid"
      healthy && { echo "FRONT_HEALED${NOTE} pidfile-repaired"; exit 0; }
    fi
    sctl restart "$SERVICE" || true
    wait_healthy "$WAIT_SECS" && { echo "FRONT_HEALED${NOTE} restarted"; exit 0; }
  else
    opid=$(front_pid)
    if pid_alive_front "$opid"; then
      last_fail=$(cat "$FAIL_STAMP" 2>/dev/null || echo 0)
      case "$last_fail" in ''|*[!0-9]*) last_fail=0 ;; esac
      if [ $((NOW - last_fail)) -lt "$ADOPT_COOLDOWN" ]; then
        echo "FRONT_ORPHAN adopt-cooldown${NOTE}"; exit 0
      fi
      kill_orphan "$opid"
    fi
    sctl reset-failed "$SERVICE" || true   # StartLimit 耗尽后 start 会被拒
    if sctl start "$SERVICE"; then
      # start 返回成功只代表 fork 了（Type=simple），必须等到健康
      # 判据全中才算拉起；等待期内绝不 nohup 抢单实例锁。
      wait_healthy "$WAIT_SECS" && { echo "FRONT_HEALED${NOTE} started"; exit 0; }
      # 进程 exit 0 输掉单实例锁而孤儿还活着：下一轮走收养。
      if pid_alive_front "$(front_pid)" && ! is_active; then continue; fi
    fi
    printf '%s\n' "$(date +%s)" > "$FAIL_STAMP" 2>/dev/null || true
    break
  fi
done

# systemd 路径失败：有人在服务就报孤儿（告警计时不掩盖），
# 没人服务才 nohup 兜底（共享节流，收养冷却防反复杀孤儿）。
if pid_alive_front "$(front_pid)"; then
  echo "FRONT_ORPHAN systemd-failed${NOTE}"; exit 0
fi
nohup_front; exit $?
