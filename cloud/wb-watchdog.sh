#!/bin/bash
# wb-watchdog.sh — WorkBoard 办公电脑守护脚本（udocker 容器版）
# 作用：每 5 分钟健康检查；挂掉自动拉起；每次闪退自动记录退出码/日志现场/内核 OOM/内存水位
# 用法：nohup bash wb-watchdog.sh >/dev/null 2>&1 &   （或交给 .desktop 开机自启）
# 退出码含义：137=被内核 OOM 杀掉  139=段错误  143=被信号终止  0=正常退出

APP=/adhome/lanjian/projects/个人项目集
LOG=$APP/log/wb-watch.log
APP_LOG=$APP/log/wb-run.log
PIDFILE=$APP/log/wb-watchdog.pid
PORT=4174
INTERVAL=300
UDOCKER="$(command -v udocker)"   # 若 which udocker 结果不同，请手动改成完整路径

mkdir -p "$APP/log"
# 单实例：已有活着的看门狗就直接退出（不要用 pgrep -f，会自匹配）
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then
  exit 0
fi
echo $$ > "$PIDFILE"

log() { echo "[$(date '+%F %T')] $*" >> "$LOG"; }

# 日志超过 1MB 轮转一次
if [ -f "$LOG" ] && [ "$(stat -c%s "$LOG" 2>/dev/null || echo 0)" -gt 1000000 ]; then
  mv "$LOG" "$LOG.old"
fi

log "=== 看门狗启动 (pid $$, 每 ${INTERVAL}s 巡检) ==="

start_server() {
  log "拉起容器..."
  date +%s > "$APP/log/.wb-last-start"
  (
    "$UDOCKER" run \
      --env PORT=4174 --env HOST=127.0.0.1 \
      --env NODE_OPTIONS=--max-old-space-size=512 \
      -v /adhome/lanjian/projects/个人项目集/data:/app/data \
      -v /adhome/lanjian/.npm-global/:/root/.npm-global/ \
      -v /adhome/lanjian/.ai:/root/.ai \
      -v /adhome/lanjian/.config/PAOffice/localCache/email:/adhome/lanjian/.config/PAOffice/localCache/email \
      -v /adhome/lanjian/.config/unity-happypa/localCache/email:/adhome/lanjian/.config/unity-happypa/localCache/email \
      wb >> "$APP_LOG" 2>&1
    code=$?
    echo "$code" > "$APP/log/.wb-exit-code"
    log "容器进程退出，code=$code（137=OOM被杀 139=段错误 143=收到信号 0=正常）"
  ) &
}

healthy() {
  curl -s --max-time 3 "http://127.0.0.1:$PORT/api/health" 2>/dev/null | grep -q '"ok"'
}

while true; do
  if healthy; then
    log "健康 ✓  $(free -m | awk 'NR==2{print "内存 "$3"MB / 共 "$2"MB"}')"
  else
    log "✗ 服务不可用，开始处置（现场证据如下）"
    # 1) 留现场：应用日志尾部（JS 崩溃栈会在这）+ 内核 OOM 记录 + 上次退出码
    [ -f "$APP_LOG" ] && tail -30 "$APP_LOG" >> "$LOG"
    code=$(cat "$APP/log/.wb-exit-code" 2>/dev/null)
    [ -n "$code" ] && log "上次退出码: $code"
    dmesg -T 2>/dev/null | grep -iE "oom|killed process" | tail -5 >> "$LOG"
    # 2) 端口若被僵死进程占用（进程在但服务无响应），先清掉再拉
    pid=$(ss -lntp 2>/dev/null | grep ":$PORT" | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1)
    if [ -n "$pid" ]; then
      log "端口 $PORT 被 pid=$pid 占用（疑似僵死），kill 后重启"
      kill "$pid" 2>/dev/null; sleep 2
      kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
    fi
    # 3) 防抖：刚拉起不到 8 分钟先等它完成启动（proot 启动较慢），不重复拉
    last=$(cat "$APP/log/.wb-last-start" 2>/dev/null || echo 0)
    now=$(date +%s)
    if [ $((now - last)) -lt 480 ]; then
      log "距上次拉起不足 8 分钟，等待其完成启动"
    else
      start_server
    fi
  fi
  sleep "$INTERVAL"
done
