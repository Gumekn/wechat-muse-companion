#!/usr/bin/env bash
# 微信bot唯一巡检入口（长驻轮询版，2026-12-30 user 要求断连恢复优化十倍）。
#
# 根因（日志实测）：heal 本身中位数 4.3 秒就能拉起 front，慢的不是脚本，
# 是 Muse 云电脑在无 agent 活动时被系统替换/休眠，hook 根本不被调度：
# hook 活跃段高度对齐 heartbeat（每30分 :29/:59）与 cron 唤醒窗口，
# 窗口外一停就是约28分钟，front 进程与 /etc unit 一起没。
# 对策：单轮 hook 不再跑一轮就退出，而是在脚本超时（600秒）内循环调用
# 原入口 ilink-watch-2.sh（front判活/自愈+消息长轮询，逻辑不变），
# 把一次外部唤醒撑成约9分钟的持续轮询；轮询链若能被运行时接续调度，
# 断连窗口从约28分钟压到分钟级。零模型调用，不耗额度。
# wake（新消息/报警）立即透传退出，不被循环拖住；dry-run 只跑一轮。
set -uo pipefail
source "$HATCH_HOOK_RUNTIME"
STATE_DIR="$HOME/hooks/state"; mkdir -p "$STATE_DIR"
# hook 环境不带代理变量时 poll 直连 ilinkai 会被拦截(Remote end closed),
# 与 wechat-front unit 一致走无凭证 egress 代理; 已有代理变量则不覆盖。
export https_proxy="${https_proxy:-http://proxy.internal.example:3128}"
export http_proxy="${http_proxy:-http://proxy.internal.example:3128}"
export HTTPS_PROXY="${HTTPS_PROXY:-$https_proxy}"
export HTTP_PROXY="${HTTP_PROXY:-$http_proxy}"
# 单实例：已有长驻轮询在跑时本轮直接静默退出，防唤醒突发叠出多条链。
# 锁 fd 在调用子脚本时关闭（9>&-），防 setsid 的 keeper/front 继承后
# 长时间占锁、把后续所有轮次挡在门外。
exec 9>"$STATE_DIR/.ilink-loop.lock"
if ! flock -n 9; then
  silent "loop already running"
fi
LOOP_SECS=540
[ "${HATCH_HOOK_DRY_RUN:-0}" = "1" ] && LOOP_SECS=0
deadline=$(( $(date +%s) + LOOP_SECS ))
while :; do
  out=$(bash "$HOME/hooks/scripts/ilink-watch-entry.sh" 9>&-)
  line=$(printf '%s\n' "$out" | grep '^HATCH_HOOK_RESULT:' | tail -n 1 || true)
  if [ -n "$line" ]; then
    json=${line#HATCH_HOOK_RESULT:}
    decision=$(printf '%s' "$json" | jq -r '.decision // "silent"' 2>/dev/null || echo silent)
    if [ "$decision" = "wake" ]; then
      reason=$(printf '%s' "$json" | jq -r '.reason // "wake"')
      payload=$(printf '%s' "$json" | jq -c '.payload // {}')
      if [ "$(printf '%s' "$json" | jq -r '.disable_after_run // false')" = "true" ]; then
        disable_after_run
      fi
      wake "$reason" "$payload"
    fi
  else
    # 子入口没给出决策（崩溃/被杀）：记日志，循环内下一轮重试，
    # 不把一次子进程失败放大成整轮 hook 失败。
    printf '[%s] LOOP sub-entry no decision, retrying\n' "$(date '+%F %T')" \
      >> "$STATE_DIR/keeper-alerts.log"
  fi
  now=$(date +%s)
  # 剩余时间不够再跑一轮长轮询（约35秒）加自愈（约25秒）就收尾，
  # 避免撞上 600 秒脚本超时被运行时硬杀、决策丢失。
  if [ $((deadline - now)) -lt 90 ]; then
    silent "loop deadline reached"
  fi
  sleep 1
done
