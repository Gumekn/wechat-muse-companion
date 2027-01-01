#!/usr/bin/env bash
# 微信bot唯一巡检入口（5秒轮询）：消息转交唤醒 + 节流子任务
# - 每轮: front判活/自愈(ilink-front-heal.sh 唯一实现), exec ilink-watch 消息轮询
# - 每30秒: 定点提醒兜底 (reminder_send.py fallback)
# - 每120秒: keeper看守 (后台跑不堵消息)。pending看门狗不在这里跑:
#   它是纯告警、输出在hook里只有日志没人看, 还会吃掉1小时节流状态,
#   让独立通道(heartbeat + 4h dispatch)反而报不出来。
# front保活报警: 自愈失败/长间隔恢复在本入口前台wake报警(节流防刷);
# keeper那条路输出只进日志, 不能当报警通道(2026-12-28事故)。
# 本入口每5秒一轮且与上一轮的长轮询(最长35秒)重叠运行, 所以节流戳与
# front-health 状态的读-改-写都必须加锁: 旧版无锁, 并发轮次能同时通过
# 节流(重复跑提醒/自愈), 且慢轮次会用旧 now 覆盖新轮次的 last_ok/
# last_alert, 造成告警被吞或重复。heal 本身在锁外跑(最长约25秒),
# 状态更新前后各加一次短锁并重读。
# 本文件是长驻轮询包装器(hooks保存的ilink-watch-2.sh)每轮调用的子入口,
# 直接改本文件下一轮即生效; 包装器本身改动须走 hooks.update。
export PYTHONPATH="$HOME/workspace/wechat-bridge/.venv/lib/python3.12/site-packages${PYTHONPATH:+:$PYTHONPATH}"
export ILINK_DATA_DIR="$HOME/workspace/wechat-bridge/data"
export ILINK_CLIENT="$HOME/workspace/wechat-bridge/ilink.py"
export ILINK_HOOK_STATE_DIR="$HOME/hooks/state"
FRONT_DIR="$HOME/workspace/wechat-bridge/front"
STATE_DIR="$HOME/hooks/state"; mkdir -p "$STATE_DIR"
HEAL="$HOME/hooks/scripts/ilink-front-heal.sh"

throttle() { # $1=名字 $2=间隔秒; 原子地抢节流窗口, 抢不到=别轮在跑
  local f="$STATE_DIR/.throttle-$1" last=0 now fd
  now=$(date +%s)
  exec {fd}>"$f.lock"
  if ! flock -n "$fd"; then exec {fd}>&-; return 1; fi
  [ -f "$f" ] && last=$(cat "$f" 2>/dev/null || echo 0)
  case "$last" in ''|*[!0-9]*) last=0 ;; esac
  if [ $((now-last)) -ge "$2" ]; then
    printf '%s\n' "$now" > "$f.tmp.$$" && mv "$f.tmp.$$" "$f"
    flock -u "$fd"; exec {fd}>&-
    return 0
  fi
  flock -u "$fd"; exec {fd}>&-
  return 1
}

if throttle reminder 30; then
  python3 "$FRONT_DIR/reminder_send.py" fallback >> "$STATE_DIR/reminder-fallback.log" 2>&1 || true
fi
if throttle keeper 120; then
  # setsid 脱离 hook 进程组: wake/silent 后运行时杀进程组时, keeper
  # 不能被杀在"已杀孤儿、还没 start"的半路。keeper 自带单实例锁,
  # 这里不再叠一层 merge 锁。输出只进日志(报警走下面的 front 状态机)。
  setsid bash -c '
    out=$(bash "$1" 2>&1)
    [ -n "$out" ] && printf "[%s] %s\n" "$(date "+%F %T")" "$out" >> "$2"
  ' _ "$HOME/hooks/scripts/ilink-keeper.sh" "$STATE_DIR/keeper-alerts.log" \
    < /dev/null > /dev/null 2>&1 &
fi

# --- front 健康状态机 -------------------------------------------------------
# last_down_alert / last_recovered_alert 分开记: 旧版共用 last_alert,
# 刚报过 recovered 就把随后真正的 front_down 压住 30 分钟。
HEALTH="$STATE_DIR/front-health.json"
h_read() { # 锁内读字段到全局变量（含报警合并账）
  local v
  v=$(jq -r '"\(.last_ok // 0) \(.down_since // 0) \(.last_down_alert // .last_alert // 0) \(.last_recovered_alert // 0) \(.rec_pending_count // 0) \(.rec_pending_gap // 0) \(.rec_pending_since // 0) \(.rec_pending_max // 0)"' \
        "$HEALTH" 2>/dev/null || echo "0 0 0 0 0 0 0 0")
  read -r H_LAST_OK H_DOWN_SINCE H_LAST_DOWN H_LAST_REC H_REC_N H_REC_GAP H_REC_SINCE H_REC_MAX <<< "$v"
  for _v in H_LAST_OK H_DOWN_SINCE H_LAST_DOWN H_LAST_REC H_REC_N H_REC_GAP H_REC_SINCE H_REC_MAX; do
    case "${!_v}" in ''|*[!0-9]*) printf -v "$_v" 0 ;; esac
  done
}
h_write() {
  printf '{"last_ok":%s,"down_since":%s,"last_down_alert":%s,"last_recovered_alert":%s,"rec_pending_count":%s,"rec_pending_gap":%s,"rec_pending_since":%s,"rec_pending_max":%s}\n' \
    "$H_LAST_OK" "$H_DOWN_SINCE" "$H_LAST_DOWN" "$H_LAST_REC" \
    "$H_REC_N" "$H_REC_GAP" "$H_REC_SINCE" "$H_REC_MAX" \
    > "$HEALTH.tmp.$$" && mv "$HEALTH.tmp.$$" "$HEALTH"
}
# 在健康锁内执行 "$@"(函数名), 拿不到锁就跳过本轮记账(下轮5秒后重试),
# 绝不因此堵住后面的消息轮询。
h_locked() {
  local fd
  exec {fd}>"$STATE_DIR/.front-health.lock"
  if flock -w 5 "$fd"; then
    h_read; "$@"; h_write
    flock -u "$fd"
  fi
  exec {fd}>&-
}
front_alert() { # category=alarm; $1=kind $2=gap秒 $3=合并次数 $4=合并总gap
  printf '[%s] FRONT_ALERT category=alarm %s gap=%ss count=%s total_gap=%ss\n' \
    "$(date '+%F %T')" "$1" "$2" "${3:-1}" "${4:-$2}" \
    >> "$STATE_DIR/keeper-alerts.log"
  if [ -n "${HATCH_HOOK_RUNTIME:-}" ] && [ -r "${HATCH_HOOK_RUNTIME:-}" ]; then
    source "$HATCH_HOOK_RUNTIME"
    wake "$1" "{\"category\":\"alarm\",\"gap_secs\":$2,\"count\":${3:-1},\"total_gap_secs\":${4:-$2}}"
  fi
}
_mark_ok() {
  # 报警合并：首次恢复立即报；2小时内再恢复只攒账（次数+总gap），
  # 窗口到期后合并报一条，不再每次换机一条。
  local now gap=0
  now=$(date +%s)
  [ "$H_LAST_OK" -gt 0 ] && gap=$((now - H_LAST_OK))
  H_LAST_OK=$now; H_DOWN_SINCE=0
  if [ "$gap" -ge 180 ]; then
    if [ $((now - H_LAST_REC)) -ge 7200 ] && [ "$H_REC_N" -eq 0 ]; then
      H_LAST_REC=$now; ALERT_KIND="front_recovered"; ALERT_GAP=$gap
      ALERT_COUNT=1; ALERT_TOTAL=$gap
    else
      [ "$H_REC_N" -eq 0 ] && H_REC_SINCE=$now
      H_REC_N=$((H_REC_N + 1)); H_REC_GAP=$((H_REC_GAP + gap)); [ "$gap" -gt "$H_REC_MAX" ] && H_REC_MAX=$gap
    fi
  fi
  if [ "$H_REC_N" -gt 0 ] && [ $((now - H_LAST_REC)) -ge 7200 ]; then
    # gap_secs 报单次最长断连, total_gap_secs 才是合并累计:
    # 旧版把累计当单次报, 4 次约 25 分钟被报成一次 98 分钟。
    ALERT_KIND="front_recovered"; ALERT_GAP=$H_REC_MAX
    [ "$ALERT_GAP" -eq 0 ] && ALERT_GAP=$H_REC_GAP
    ALERT_COUNT=$H_REC_N; ALERT_TOTAL=$H_REC_GAP
    H_LAST_REC=$now; H_REC_N=0; H_REC_GAP=0; H_REC_SINCE=0; H_REC_MAX=0
  fi
}
status=$(bash "$HEAL" check 2>/dev/null); check_rc=$?
ALERT_KIND=""; ALERT_GAP=0; ALERT_COUNT=1; ALERT_TOTAL=0
if [ "$check_rc" -eq 2 ]; then
  # front-off(有意维护)或未配置: 不自愈、不告警, 清掉 down 计时,
  # 免得维护结束一恢复就按维护时长误报 recovered/down。
  _clear_down() { H_DOWN_SINCE=0; }
  h_locked _clear_down
elif [ "$check_rc" -eq 0 ]; then
  h_locked _mark_ok
else
  _mark_down() {
    local now; now=$(date +%s)
    [ "$H_DOWN_SINCE" -eq 0 ] && H_DOWN_SINCE=$now
  }
  h_locked _mark_down
  if throttle front-restart 5; then  # 长驻轮询下每轮约20秒, 节流30秒会白等一轮
    heal_out=$(bash "$HEAL" heal 2>&1)
    case "$heal_out" in
      FRONT_OK) ;;
      *) printf '[%s] %s\n' "$(date '+%F %T')" "$heal_out" \
           >> "$STATE_DIR/keeper-alerts.log" ;;
    esac
  fi
  status=$(bash "$HEAL" check 2>/dev/null); check_rc=$?
  if [ "$check_rc" -eq 0 ]; then
    h_locked _mark_ok
  elif [ "$check_rc" -ne 2 ]; then
    _maybe_down_alert() {
      local now; now=$(date +%s)
      [ "$H_DOWN_SINCE" -eq 0 ] && H_DOWN_SINCE=$now
      if [ $((now - H_DOWN_SINCE)) -ge 120 ] \
         && [ $((now - H_LAST_DOWN)) -ge 7200 ]; then
        H_LAST_DOWN=$now
        ALERT_KIND="front_down"; ALERT_GAP=$((now - H_DOWN_SINCE))
      fi
    }
    h_locked _maybe_down_alert
  fi
fi
# wake 放在 exec 消息轮询之前: 本轮消息延迟到下一轮(5秒), 报警优先。
# 注意告警戳在 wake 前已落盘, wake 投递失败要等 30 分钟复报——与
# ilink-watch 其它告警同一取舍(先记账防刷屏), heartbeat 是独立兜底。
[ -n "$ALERT_KIND" ] && front_alert "$ALERT_KIND" "$ALERT_GAP" "$ALERT_COUNT" "$ALERT_TOTAL"
exec bash "$HOME/hooks/scripts/ilink-watch.sh"
